import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { deflateSync, inflateSync } from "node:zlib";
import { rowsOf } from "../sqliteRows.js";
import type { ChangeImage, ChangeKind, ChangeOutcome, RunKind } from "./undoContract.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A write waits this long for another server on the same profile, then is refused before its effect. */
const BUSY_TIMEOUT_MS = 2_000;
/** Bookkeeping that a later read can redo never makes a caller wait. */
const BOOKKEEPING_TIMEOUT_MS = 100;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;

export const textSha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** Deletions and moves seal what `Vault.read` returns, which drops one leading BOM; a kept text has every byte. */
export const sealsText = (sealed: string, text: string): boolean =>
  textSha256(text) === sealed || (text.startsWith("\uFEFF") && textSha256(text.slice(1)) === sealed);

export type StoredChange = {
  seq: number;
  operationId: string;
  changeRef: string | null;
  kind: ChangeKind;
  tool: string;
  path: string | null;
  newPath: string | null;
  /** Every path of a change that is not undoable; empty for the others. */
  otherPaths: string[];
  at: number;
  connection: string | null;
  client: string | null;
  runId: string | null;
  runIndex: number | null;
  outcome: ChangeOutcome;
  binding: string | null;
  dateKeys: string[];
  afterUndatedSha256: string | null;
  unavailableReason: string | null;
};
export type NewChange = Omit<StoredChange, "seq" | "at">;
export type StoredRun = {
  runId: string;
  kind: RunKind;
  keyDigest: string;
  intentDigest: string;
  changeRef: string | null;
  steps: string;
  state: string;
  owner: string | null;
  leaseUntil: number;
  createdAt: number;
  updatedAt: number;
};
export type UndoStoreOptions = {
  /** 0 switches the kept texts off and erases those already kept. */
  retentionDays: number;
  maxBytes: number;
  now?: () => number;
  busyTimeoutMs?: number;
};

const CHANGE_COLUMNS = `seq, operation_id AS operationId, change_ref AS changeRef, kind, tool, path, new_path AS newPath,
  other_paths AS otherPaths, at, connection, client, run_id AS runId, run_index AS runIndex, outcome, binding,
  date_keys AS dateKeys, after_undated_sha256 AS afterUndatedSha256, unavailable_reason AS unavailableReason`;
const RUN_COLUMNS = `run_id AS runId, kind, key_digest AS keyDigest, intent_digest AS intentDigest, change_ref AS changeRef,
  steps, state, owner, lease_until AS leaseUntil, created_at AS createdAt, updated_at AS updatedAt`;

function change(row: Record<string, unknown>): StoredChange {
  return { ...row, otherPaths: JSON.parse(String(row.otherPaths)), dateKeys: JSON.parse(String(row.dateKeys)) } as StoredChange;
}

/**
 * The texts replaced by governed writes, in a file of this server, never in the vault.
 *
 * Several servers may share the file (WAL, short transactions). A text is durable before `putChange` returns. Texts are
 * compressed, not encrypted; erased pages are overwritten.
 */
export class UndoStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly busyTimeoutMs: number;
  private nextPurgeAt = 0;
  private closed = false;

  constructor(readonly file: string, private readonly options: UndoStoreOptions) {
    this.now = options.now ?? Date.now;
    this.busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = this.open();
    for (const name of [file, `${file}-wal`, `${file}-shm`]) {
      if (!existsSync(name)) continue;
      try { chmodSync(name, 0o600); } catch { /* Windows ACLs remain authoritative. */ }
    }
    this.purge();
  }

  private open(): DatabaseSync {
    for (let attempt = 0; ; attempt++) {
      const db = new DatabaseSync(this.file);
      try {
        db.exec(`PRAGMA busy_timeout=${this.busyTimeoutMs}`);
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON");
        db.exec(`
          CREATE TABLE IF NOT EXISTS changes(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL UNIQUE, change_ref TEXT, kind TEXT NOT NULL,
            tool TEXT NOT NULL, path TEXT, new_path TEXT, other_paths TEXT NOT NULL, at INTEGER NOT NULL, connection TEXT,
            client TEXT, run_id TEXT, run_index INTEGER, outcome TEXT NOT NULL, binding TEXT, date_keys TEXT NOT NULL,
            after_undated_sha256 TEXT, unavailable_reason TEXT);
          CREATE INDEX IF NOT EXISTS changes_run ON changes(run_id);
          CREATE INDEX IF NOT EXISTS changes_at ON changes(at);
          CREATE TABLE IF NOT EXISTS images(
            operation_id TEXT NOT NULL, path TEXT NOT NULL, role TEXT NOT NULL, sha256 TEXT NOT NULL,
            stored INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(operation_id, path));
          CREATE INDEX IF NOT EXISTS images_size ON images(operation_id, stored);
          CREATE TABLE IF NOT EXISTS runs(
            run_id TEXT PRIMARY KEY, kind TEXT NOT NULL, key_digest TEXT NOT NULL UNIQUE, intent_digest TEXT NOT NULL,
            change_ref TEXT, steps TEXT NOT NULL, state TEXT NOT NULL, owner TEXT, lease_until INTEGER NOT NULL,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS runs_change ON runs(change_ref);`);
        return db;
      } catch (error) {
        db.close();
        // A damaged file must not block every write of the vault: set it aside once, keep its bytes, start again.
        const code = (error as { errcode?: number }).errcode;
        if (attempt > 0 || (code !== 11 && code !== 26)) throw error;
        const aside = `${this.file}.damaged-${this.now()}`;
        for (const suffix of ["-wal", "-shm", ""])
          if (existsSync(this.file + suffix)) renameSync(this.file + suffix, aside + suffix);
      }
    }
  }

  get keepsTexts(): boolean { return this.options.retentionDays > 0; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* The failed COMMIT already ended it. */ }
      throw error;
    }
  }

  /** Durable on return. The same operation written again (its recovery) replaces its first record. */
  putChange(input: NewChange, images: readonly ChangeImage[]): void {
    const bodies = images.map((image) => ({ ...image, sha256: textSha256(image.text), body: deflateSync(Buffer.from(image.text, "utf8"), { level: 1 }) }));
    let evicted = false;
    this.transaction(() => {
      this.db.prepare("DELETE FROM images WHERE operation_id = ?").run(input.operationId);
      this.db.prepare(`INSERT INTO changes(operation_id, change_ref, kind, tool, path, new_path, other_paths, at, connection, client,
          run_id, run_index, outcome, binding, date_keys, after_undated_sha256, unavailable_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(operation_id) DO UPDATE SET outcome = excluded.outcome, date_keys = excluded.date_keys,
          after_undated_sha256 = excluded.after_undated_sha256, unavailable_reason = excluded.unavailable_reason`)
        .run(input.operationId, input.changeRef, input.kind, input.tool, input.path, input.newPath, JSON.stringify(input.otherPaths),
          this.now(), input.connection, input.client, input.runId, input.runIndex, input.outcome, input.binding,
          JSON.stringify(input.dateKeys), input.afterUndatedSha256, input.unavailableReason);
      const insert = this.db.prepare("INSERT INTO images(operation_id, path, role, sha256, stored, body) VALUES (?, ?, ?, ?, ?, ?)");
      for (const image of bodies) insert.run(input.operationId, image.path, image.role, image.sha256, image.body.length, image.body);
      if (bodies.length) evicted = this.evict(input.operationId);
    });
    if (evicted) this.eraseLog();
    this.maybePurge();
  }

  /** Oldest texts first, never those of `keep`: the write that is about to happen stays undoable. */
  private evict(keep: string): boolean {
    let total = Number((this.db.prepare("SELECT coalesce(sum(stored), 0) AS total FROM images").get() as { total: number }).total);
    if (total <= this.options.maxBytes) return false;
    const oldest = [...rowsOf<{ operationId: string; stored: number }>(this.db.prepare(`SELECT i.operation_id AS operationId, sum(i.stored) AS stored
      FROM images i JOIN changes c ON c.operation_id = i.operation_id WHERE i.operation_id <> ? GROUP BY i.operation_id ORDER BY c.seq`), keep)];
    for (const { operationId, stored } of oldest) {
      if (total <= this.options.maxBytes) break;
      this.db.prepare("DELETE FROM images WHERE operation_id = ?").run(operationId);
      this.db.prepare("UPDATE changes SET unavailable_reason = 'undo_text_expired' WHERE operation_id = ?").run(operationId);
      total -= Number(stored);
    }
    return true;
  }

  /** Not flushed to disk: after a power cut the operation journal still answers. */
  setOutcome(operationId: string, outcome: ChangeOutcome): void {
    this.bookkeeping(() => this.db.prepare("UPDATE changes SET outcome = ? WHERE operation_id = ?").run(outcome, operationId));
  }

  private bookkeeping(work: () => void): void {
    this.db.exec(`PRAGMA busy_timeout=${BOOKKEEPING_TIMEOUT_MS}; PRAGMA synchronous=NORMAL`);
    try { work(); } finally { this.db.exec(`PRAGMA synchronous=FULL; PRAGMA busy_timeout=${this.busyTimeoutMs}`); }
  }

  /** `operationId` already known: a replayed call wrote nothing new, only its outcome may be better known. */
  putOther(input: NewChange): void {
    this.bookkeeping(() => this.db.prepare(`INSERT INTO changes(operation_id, change_ref, kind, tool, path, new_path, other_paths, at,
        connection, client, run_id, run_index, outcome, binding, date_keys, after_undated_sha256, unavailable_reason)
      VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, NULL, ?, NULL, '[]', NULL, ?)
      ON CONFLICT(operation_id) DO UPDATE SET outcome = excluded.outcome WHERE kind = 'other'`)
      .run(input.operationId, input.changeRef, input.kind, input.tool, JSON.stringify(input.otherPaths), this.now(), input.connection,
        input.client, input.outcome, input.unavailableReason));
  }

  getChange(operationId: string): StoredChange | undefined {
    const row = this.db.prepare(`SELECT ${CHANGE_COLUMNS} FROM changes WHERE operation_id = ?`).get(operationId);
    return row && change(row);
  }

  changesOfRun(runId: string): StoredChange[] {
    return this.db.prepare(`SELECT ${CHANGE_COLUMNS} FROM changes WHERE run_id = ? ORDER BY seq`).all(runId).map(change);
  }

  /** Newest first. */
  changes(): IterableIterator<StoredChange> {
    const rows = rowsOf(this.db.prepare(`SELECT ${CHANGE_COLUMNS} FROM changes ORDER BY seq DESC`));
    return (function* () { for (const row of rows) yield change(row); })();
  }

  /** Paths and roles of the texts kept for a change. */
  imagePaths(operationId: string): Array<{ path: string; role: ChangeImage["role"] }> {
    return this.db.prepare("SELECT path, role FROM images WHERE operation_id = ? ORDER BY path").all(operationId) as never;
  }

  /** Undefined when erased, or when the kept bytes no longer match their SHA-256. */
  imageText(operationId: string, notePath: string): string | undefined {
    const row = this.db.prepare("SELECT sha256, body FROM images WHERE operation_id = ? AND path = ?").get(operationId, notePath) as
      { sha256: string; body: Uint8Array } | undefined;
    if (!row) return undefined;
    try {
      const text = inflateSync(row.body).toString("utf8");
      return textSha256(text) === row.sha256 ? text : undefined;
    } catch { return undefined; }
  }

  // --- Runs -------------------------------------------------------------------------------------------------------

  /** The run of this key: the one just stored, or the earlier one. */
  putRun(run: Omit<StoredRun, "owner" | "leaseUntil" | "createdAt" | "updatedAt">): StoredRun {
    const now = this.now();
    this.db.prepare(`INSERT INTO runs(run_id, kind, key_digest, intent_digest, change_ref, steps, state, owner, lease_until, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?) ON CONFLICT(key_digest) DO NOTHING`)
      .run(run.runId, run.kind, run.keyDigest, run.intentDigest, run.changeRef, run.steps, run.state, now, now);
    return this.runByKey(run.keyDigest)!;
  }

  private run(where: string, value: SQLInputValue): StoredRun | undefined {
    return this.db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE ${where} = ?`).get(value) as StoredRun | undefined;
  }
  getRun(runId: string): StoredRun | undefined { return this.run("run_id", runId); }
  runByKey(keyDigest: string): StoredRun | undefined { return this.run("key_digest", keyDigest); }
  /** Newest first. */
  runsOfChange(changeRef: string): StoredRun[] {
    return this.db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE change_ref = ? ORDER BY created_at DESC, rowid DESC`).all(changeRef) as never;
  }

  /** One executor at a time, across processes. */
  claimRun(runId: string, owner: string, leaseMs: number): boolean {
    const now = this.now();
    return Number(this.db.prepare("UPDATE runs SET owner = ?, lease_until = ? WHERE run_id = ? AND (owner IS NULL OR owner = ? OR lease_until <= ?)")
      .run(owner, now + leaseMs, runId, owner, now).changes) === 1;
  }
  releaseRun(runId: string, owner: string): void {
    try { this.db.prepare("UPDATE runs SET owner = NULL, lease_until = 0 WHERE run_id = ? AND owner = ?").run(runId, owner); }
    catch { /* The lease ends by itself. */ }
  }
  /** False once another executor took the run over: the caller stops there. */
  saveRun(runId: string, owner: string, steps: string, state: string, leaseMs: number): boolean {
    const now = this.now();
    return Number(this.db.prepare("UPDATE runs SET steps = ?, state = ?, updated_at = ?, lease_until = ? WHERE run_id = ? AND owner = ?")
      .run(steps, state, now, now + leaseMs, runId, owner).changes) === 1;
  }

  // --- Erasing ----------------------------------------------------------------------------------------------------

  /** Also called by a timer: a server that writes nothing must erase on time too. */
  maybePurge(): void {
    if (this.now() < this.nextPurgeAt) return;
    try { this.purge(); } catch { /* Busy: the next change tries again. */ }
  }

  private purge(): void {
    const now = this.now();
    const cutoff = this.options.retentionDays > 0 ? now - this.options.retentionDays * DAY_MS : now + 1;
    const removed = this.transaction(() => {
      this.db.prepare("DELETE FROM images WHERE operation_id IN (SELECT operation_id FROM changes WHERE at < ?)").run(cutoff);
      const changes = this.db.prepare("DELETE FROM changes WHERE at < ?").run(cutoff).changes;
      // A batch of moves is an operation in progress, not a kept text: switching the texts off leaves it readable.
      const runs = this.db.prepare("DELETE FROM runs WHERE updated_at < ? AND (kind = 'undo' OR updated_at < ?)").run(cutoff, now - 30 * DAY_MS).changes;
      return Number(changes) + Number(runs);
    });
    if (removed > 0) this.eraseLog();
    // A damaged file set aside still holds readable texts: same lifetime, counted from the day it was set aside.
    const prefix = `${path.basename(this.file)}.damaged-`, folder = path.dirname(this.file);
    for (const name of readdirSync(folder))
      if (name.startsWith(prefix) && Number.parseInt(name.slice(prefix.length), 10) < cutoff) rmSync(path.join(folder, name), { force: true });
    this.nextPurgeAt = now + PURGE_INTERVAL_MS;
  }

  /** Erases everything kept about paths the server may no longer read. */
  forget(denied: (path: string) => boolean): void {
    const removed = this.transaction(() => {
      let count = 0;
      const drop = (operationId: string) => {
        this.db.prepare("DELETE FROM images WHERE operation_id = ?").run(operationId);
        count += Number(this.db.prepare("DELETE FROM changes WHERE operation_id = ?").run(operationId).changes);
      };
      for (const item of [...this.changes()])
        if ([item.path, item.newPath, ...item.otherPaths].some((value) => value !== null && denied(value))) drop(item.operationId);
      for (const row of this.db.prepare("SELECT DISTINCT path FROM images").all() as Array<{ path: string }>)
        if (denied(row.path)) count += Number(this.db.prepare("DELETE FROM images WHERE path = ?").run(row.path).changes);
      for (const row of this.db.prepare("SELECT run_id AS runId, steps FROM runs").all() as Array<{ runId: string; steps: string }>) {
        const paths = (JSON.parse(row.steps) as Array<{ step: Record<string, unknown> }>)
          .flatMap(({ step }) => [step.path, step.from, step.to]).filter((value): value is string => typeof value === "string");
        if (paths.some(denied)) count += Number(this.db.prepare("DELETE FROM runs WHERE run_id = ?").run(row.runId).changes);
      }
      return count;
    });
    if (removed > 0) this.eraseLog();
  }

  /** Erased texts must not linger in the write-ahead log. Best effort: another server may be reading. */
  private eraseLog(): void {
    try { this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); } catch { /* The next checkpoint does it. */ }
  }
}
