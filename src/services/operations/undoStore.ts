import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { deflateSync, inflateSync } from "node:zlib";
import { rowsOf } from "../sqliteRows.js";
import { diskFullRefusal, isDiskFull } from "./diskFull.js";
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
  /** One digest per form the write may leave, separated by a space. */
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

const sqliteCode = (error: unknown): number => (error as { errcode?: number })?.errcode ?? 0;
/** SQLITE_CORRUPT and SQLITE_NOTADB, whatever their extended code, and SQLITE_IOERR_SHORT_READ: a file shorter than it says. */
const isDamaged = (error: unknown): boolean => [11, 26].includes(sqliteCode(error) % 256) || sqliteCode(error) === 522;
const isBusy = (error: unknown): boolean => sqliteCode(error) % 256 === 5;

function change(row: Record<string, unknown>): StoredChange {
  return { ...row, otherPaths: JSON.parse(String(row.otherPaths)), dateKeys: JSON.parse(String(row.dateKeys)) } as StoredChange;
}

/**
 * The texts replaced by governed writes, in a file of this server, never in the vault.
 *
 * Several servers may share the file (WAL, short transactions). A text is durable before `putChange` returns. Texts are
 * compressed, not encrypted; erased pages are overwritten.
 *
 * A damaged file must never block the writes of the vault. When the damage is still there after closing and opening
 * again, the store goes on in the next file of the series (`x.sqlite`, `x.sqlite.r2`, `x.sqlite.r3`…). Nothing is
 * renamed: a server that meets the same damage joins the new file instead of replacing it, and Windows refuses to
 * rename a file another server holds. The damaged file keeps its bytes and leaves with the retention time.
 */
export class UndoStore {
  private connection: DatabaseSync | undefined;
  private generation: number;
  private readonly firstGeneration: number;
  private healing = false;
  private waits = true;
  private erasesDamaged = false;
  private readonly now: () => number;
  private readonly busyTimeoutMs: number;
  private nextPurgeAt = 0;
  private closed = false;

  constructor(readonly file: string, private readonly options: UndoStoreOptions) {
    this.now = options.now ?? Date.now;
    this.busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.generation = this.firstGeneration = Math.max(1, ...this.generations());
    try { this.purge(); } catch (error) { this.disconnect(); throw error; }
  }

  private get db(): DatabaseSync {
    if (!this.connection) throw new Error("The undo store is closed.");
    return this.connection;
  }
  private fileOf(generation: number): string { return generation === 1 ? this.file : `${this.file}.r${generation}`; }
  /** The files of the series present on disk. */
  private generations(): number[] {
    const base = path.basename(this.file);
    return readdirSync(path.dirname(this.file)).flatMap((name) => name === base ? [1]
      : name.startsWith(`${base}.r`) && /^[2-9]\d*$|^1\d+$/u.test(name.slice(base.length + 2)) ? [Number(name.slice(base.length + 2))] : []);
  }
  /** How many damaged files this server had to leave since it opened the store. */
  get replacements(): number { return this.generation - this.firstGeneration; }
  /** A damaged file is still there: changes of its time cannot be undone any more. */
  get earlierLost(): boolean {
    return this.healed(() => this.generations().some((generation) => generation < this.generation) || this.db.prepare("SELECT 1 FROM lost LIMIT 1").get() !== undefined);
  }

  /**
   * Some folders are closed to the AI: a damaged file may hold texts of theirs that `forget` cannot reach, so it leaves now
   * and at each hourly purge instead of with the retention time. To call after `forget`, which can be what finds the damage.
   */
  eraseDamaged(): void {
    this.erasesDamaged = true;
    this.removeDamaged(Infinity);
  }
  private removeDamaged(cutoff: number): void {
    // Read again: `healed` may have left another file since.
    for (const generation of this.generations()) {
      if (generation >= this.generation) continue;
      const files = ["-wal", "-shm", ""].map((suffix) => this.fileOf(generation) + suffix);
      const written = Math.max(...files.map((file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0));
      if (written >= cutoff) continue;
      // "Changes made before can no longer be undone" stays true, and is told, once the file is gone.
      if (cutoff === Infinity) this.healed(() => this.db.prepare("INSERT OR IGNORE INTO lost(generation, at) VALUES(?, ?)").run(generation, written));
      // Another server may still hold it: the next purge tries again.
      try { for (const file of files) rmSync(file, { force: true }); } catch { /* Tried again in an hour. */ }
    }
  }

  /**
   * For work nobody asked for (timers, outcomes learned later). SQLite waits synchronously, so a file held by another
   * server would stop every request of this one: here a busy file answers false at once, and the caller tries again.
   */
  withoutWaiting(work: () => void): boolean {
    this.waits = false;
    try {
      this.connection?.exec("PRAGMA busy_timeout=0");
      work();
      return true;
    } catch (error) {
      if (isBusy(error)) return false;
      throw error;
    } finally {
      this.waits = true;
      try { this.connection?.exec(`PRAGMA busy_timeout=${this.busyTimeoutMs}`); } catch { /* The next operation opens it again. */ }
    }
  }

  /** Runs one operation on a file that answers. The operations are transactions: one that failed left nothing behind. */
  private healed<T>(work: () => T): T {
    if (this.healing) return work();
    if (this.closed) throw new Error("The undo store is closed.");
    this.healing = true;
    try {
      // Another server left the file this one still uses.
      while (existsSync(this.fileOf(this.generation + 1))) { this.disconnect(); this.generation += 1; }
      const until = this.waits ? Date.now() + this.busyTimeoutMs : 0;
      for (let failures = 0; ; failures++) {
        try {
          this.connection ??= this.open();
          return work();
        } catch (error) {
          // Several servers may start the same new file at once, and SQLite does not always wait by itself there.
          if (!this.connection && isBusy(error) && Date.now() < until) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
            failures -= 1;
            continue;
          }
          if (isDiskFull(error, this.file)) throw diskFullRefusal(false);
          if (!isDamaged(error) || failures === 5) throw error;
          this.disconnect();
          // First failure: open again. Second one: the damage is real.
          if (failures % 2 === 1) this.generation += 1;
        }
      }
    } finally { this.healing = false; }
  }
  private disconnect(): void {
    try { this.connection?.close(); } catch { /* Already closed. */ }
    this.connection = undefined;
  }

  private open(): DatabaseSync {
    const file = this.fileOf(this.generation), db = new DatabaseSync(file);
    try {
      db.exec(`PRAGMA busy_timeout=${this.waits ? this.busyTimeoutMs : 0}`);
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
        CREATE INDEX IF NOT EXISTS runs_change ON runs(change_ref);
        CREATE TABLE IF NOT EXISTS lost(generation INTEGER PRIMARY KEY, at INTEGER NOT NULL);`);
    } catch (error) { db.close(); throw error; }
    for (const name of [file, `${file}-wal`, `${file}-shm`])
      if (existsSync(name)) try { chmodSync(name, 0o600); } catch { /* Windows ACLs remain authoritative. */ }
    return db;
  }

  get keepsTexts(): boolean { return this.options.retentionDays > 0; }

  close(): void {
    this.closed = true;
    this.disconnect();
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
    this.healed(() => this.writeChange(input, images));
    this.maybePurge();
  }

  private writeChange(input: NewChange, images: readonly ChangeImage[]): void {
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
    this.healed(() => {
      this.db.exec(`PRAGMA busy_timeout=${this.waits ? BOOKKEEPING_TIMEOUT_MS : 0}; PRAGMA synchronous=NORMAL`);
      try { work(); } finally { this.db.exec(`PRAGMA synchronous=FULL; PRAGMA busy_timeout=${this.waits ? this.busyTimeoutMs : 0}`); }
    });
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
    const row = this.healed(() => this.db.prepare(`SELECT ${CHANGE_COLUMNS} FROM changes WHERE operation_id = ?`).get(operationId));
    return row && change(row);
  }

  changesOfRun(runId: string): StoredChange[] {
    return this.healed(() => this.db.prepare(`SELECT ${CHANGE_COLUMNS} FROM changes WHERE run_id = ? ORDER BY seq`).all(runId).map(change));
  }

  /** Newest first. Read by pages: no statement stays open while the caller works. */
  *changes(): IterableIterator<StoredChange> {
    for (let before = Number.MAX_SAFE_INTEGER; ;) {
      const page = this.healed(() => this.db.prepare(`SELECT ${CHANGE_COLUMNS} FROM changes WHERE seq < ? ORDER BY seq DESC LIMIT 100`).all(before).map(change));
      yield* page;
      if (page.length < 100) return;
      before = page[99].seq;
    }
  }

  /** Paths and roles of the texts kept for a change. */
  imagePaths(operationId: string): Array<{ path: string; role: ChangeImage["role"] }> {
    return this.healed(() => this.db.prepare("SELECT path, role FROM images WHERE operation_id = ? ORDER BY path").all(operationId)) as never;
  }

  /** Undefined when erased, or when the kept bytes no longer match their SHA-256. */
  imageText(operationId: string, notePath: string): string | undefined {
    const row = this.healed(() => this.db.prepare("SELECT sha256, body FROM images WHERE operation_id = ? AND path = ?").get(operationId, notePath)) as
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
    return this.healed(() => {
      this.db.prepare(`INSERT INTO runs(run_id, kind, key_digest, intent_digest, change_ref, steps, state, owner, lease_until, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?) ON CONFLICT(key_digest) DO NOTHING`)
        .run(run.runId, run.kind, run.keyDigest, run.intentDigest, run.changeRef, run.steps, run.state, now, now);
      return this.runByKey(run.keyDigest)!;
    });
  }

  private run(where: string, value: SQLInputValue): StoredRun | undefined {
    return this.healed(() => this.db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE ${where} = ?`).get(value)) as StoredRun | undefined;
  }
  getRun(runId: string): StoredRun | undefined { return this.run("run_id", runId); }
  runByKey(keyDigest: string): StoredRun | undefined { return this.run("key_digest", keyDigest); }
  /** Newest first. */
  runsOfChange(changeRef: string): StoredRun[] {
    return this.healed(() => this.db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE change_ref = ? ORDER BY created_at DESC, rowid DESC`).all(changeRef)) as never;
  }

  /** One executor at a time, across processes. */
  claimRun(runId: string, owner: string, leaseMs: number): boolean {
    const now = this.now();
    return this.healed(() => Number(this.db.prepare("UPDATE runs SET owner = ?, lease_until = ? WHERE run_id = ? AND (owner IS NULL OR owner = ? OR lease_until <= ?)")
      .run(owner, now + leaseMs, runId, owner, now).changes) === 1);
  }
  releaseRun(runId: string, owner: string): void {
    try { this.healed(() => this.db.prepare("UPDATE runs SET owner = NULL, lease_until = 0 WHERE run_id = ? AND owner = ?").run(runId, owner)); }
    catch { /* The lease ends by itself. */ }
  }
  /** False once another executor took the run over: the caller stops there. */
  saveRun(runId: string, owner: string, steps: string, state: string, leaseMs: number): boolean {
    const now = this.now();
    return this.healed(() => Number(this.db.prepare("UPDATE runs SET steps = ?, state = ?, updated_at = ?, lease_until = ? WHERE run_id = ? AND owner = ?")
      .run(steps, state, now, now + leaseMs, runId, owner).changes) === 1);
  }

  // --- Erasing ----------------------------------------------------------------------------------------------------

  maybePurge(): void {
    try { this.purgeIfDue(); } catch { /* Busy: the next change tries again. */ }
  }
  /** For a timer: a server that writes nothing must erase on time too. */
  purgeIfDue(): void { if (this.now() >= this.nextPurgeAt) this.purge(); }

  private purge(): void {
    const now = this.now();
    const cutoff = this.options.retentionDays > 0 ? now - this.options.retentionDays * DAY_MS : now + 1;
    const removed = this.healed(() => this.transaction(() => {
      this.db.prepare("DELETE FROM images WHERE operation_id IN (SELECT operation_id FROM changes WHERE at < ?)").run(cutoff);
      const changes = this.db.prepare("DELETE FROM changes WHERE at < ?").run(cutoff).changes;
      // A batch of moves is an operation in progress, not a kept text: switching the texts off leaves it readable.
      const runs = this.db.prepare("DELETE FROM runs WHERE updated_at < ? AND (kind = 'undo' OR updated_at < ?)").run(cutoff, now - 30 * DAY_MS).changes;
      this.db.prepare("DELETE FROM lost WHERE at < ?").run(cutoff);
      return Number(changes) + Number(runs);
    }));
    if (removed > 0) this.eraseLog();
    // A damaged file still holds readable texts: it leaves when the last one it received is too old.
    this.removeDamaged(this.erasesDamaged ? Infinity : cutoff);
    this.nextPurgeAt = now + PURGE_INTERVAL_MS;
  }

  /** Erases everything kept about paths the server may no longer read. */
  forget(denied: (path: string) => boolean): void {
    const removed = this.healed(() => this.transaction(() => {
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
          .flatMap(({ step }) => [step.path, step.from, step.to, ...Array.isArray(step.affects) ? step.affects : []]).filter((value): value is string => typeof value === "string");
        if (paths.some(denied)) count += Number(this.db.prepare("DELETE FROM runs WHERE run_id = ?").run(row.runId).changes);
      }
      return count;
    }));
    if (removed > 0) this.eraseLog();
  }

  /** Erased texts must not linger in the write-ahead log. Best effort: another server may be reading. */
  private eraseLog(): void {
    try { this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); } catch { /* The next checkpoint does it. */ }
  }
}
