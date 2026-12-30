import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { filesystemJournalPath, type FilesystemWriteAuthority } from "./headlessWriteAuthority.js";
import { headlessRelocationHistoryTriggers, headlessWriteHistorySchema } from "./headlessWriteHistory.js";
import type { StampedDates } from "./filesystemDatePolicy.js";
import type { RefusedPreparations } from "./headlessReplacePublication.js";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/u;
export const MAX_RECOVERY_NOTE_BYTES = 2 * 1024 * 1024;
/** The bytes this server keeps of its own preparations the save journal refused for an error (refusedPreparations): each
 * at most this size, and at most this many. The plans already kept stay: their causes are still active, and evicting one
 * would leave it unattested. A plan refused while they fill every place, or while keeping it would leave the journal less
 * than REFUSED_PLAN_HEADROOM_BYTES free for its operations, is not kept: its cause is decided by a person. A copy is
 * forgotten once its cause is no longer active, or after the retention like the settled operations. */
const MAX_REFUSED_PLAN_BYTES = 1024 * 1024;
const MAX_REFUSED_PLANS = 4;
const REFUSED_PLAN_HEADROOM_BYTES = 1024 * 1024;
export type BeforeWrite = { id: string; relativePath: string; stageName: string; before: Uint8Array; after: Uint8Array; mode: number };
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
type HeadlessProof = { planDigest: string; beforeHash?: string; afterHash?: string };

function journalFull(cause?: unknown) {
  const message = cause
    ? "SQLite could not allocate journal space. Check available disk space and the size limits (8 MiB for metadata, 5 MiB for recovery images)."
    : "The headless operation journal reached its 8 MiB limit.";
  const error = new McpError(BaseErrorCode.CONFLICT, message,
    { reasonCode: "headless_operation_journal_full", retryable: false });
  error.cause = cause;
  return error;
}

function sqliteCorruption(error: unknown): boolean {
  return [11, 26].includes(((error as { errcode?: number })?.errcode ?? 0) % 256);
}

function databaseBlocked(filePath: string, reasonCode: string, action: string, cause?: unknown) {
  const sqliteCode = ((cause as { errcode?: number })?.errcode ?? 0) % 256;
  if (process.platform === "win32" && filePath.length >= 260
    && (sqliteCode === 14 || (cause as NodeJS.ErrnoException)?.code === "ENAMETOOLONG")) {
    action = "SQLite could not open this long Windows path. Use a shorter private state directory.";
  }
  const error = new McpError(BaseErrorCode.CONFLICT, `The headless journal is blocked at "${filePath}". ${action}`,
    { reasonCode, filePath, retryable: false });
  error.cause = cause;
  return error;
}

function recoveryBlocked(filePath: string, action: string, cause?: unknown) {
  return databaseBlocked(filePath, "headless_recovery_database_blocked", action, cause);
}

function recoverySidecars(requested: string): string[] {
  return [requested + "-journal", requested + "-wal", requested + "-shm"].filter(file => {
    const item = lstatSync(file, { throwIfNoEntry: false });
    if (!item) return false;
    if (!item.isFile() || item.nlink !== 1) {
      throw recoveryBlocked(file, "Move the unexpected entry aside without deleting the image database, then run recovery again.");
    }
    return true;
  });
}

/** One creation without Obsidian. `intent`: the staging name is durable;
 * `staged`: the private file is written, synced, and its identity and
 * version are durable; `linking`: the link may run; `link_refused`: the link
 * failed and the private file had no other name; `linked`: the link
 * succeeded; `verified`: the verdict is durable and only private cleanup
 * remains; `settled`: final, the verdict never changes. */
export type NoteCreationState = "intent" | "staged" | "linking" | "link_refused" | "linked" | "verified" | "settled";
export type NoteCreation = {
  id: string; path: string; afterSha256: string; stageName: string; state: NoteCreationState;
  stageIdentity: string | null; stageVersion: string | null; chain: string | null;
  verdict: string | null; reason: string | null; createdAt: string; updatedAt: string;
};

function creationRow(row: Record<string, unknown>): NoteCreation {
  const text = (value: unknown) => value === null || value === undefined ? null : String(value);
  return {
    id: String(row.id), path: String(row.path), afterSha256: String(row.after_sha256), stageName: String(row.stage_name),
    state: row.state as NoteCreationState, stageIdentity: text(row.stage_identity), stageVersion: text(row.stage_version),
    chain: text(row.chain), verdict: text(row.verdict), reason: text(row.reason),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

export type HeadlessPhase = "planned" | "applying" | "committed" | "conflict" | "rejected" | "abandoned";
export type HeadlessRow = {
  id: string; key: string; phase: HeadlessPhase; payload: HeadlessProof; reason?: string; createdAt: string; updatedAt: string;
  postflightVerified?: boolean;
};

/** Durable admission and one pending reservation per physical vault. */
export class HeadlessOperationJournal {
  constructor(private readonly authority: Pick<FilesystemWriteAuthority, "root" | "journal" | "binding">) {}

  recoveryPath(): string {
    return path.join(path.dirname(this.authority.journal), "recovery", this.authority.binding, "images.sqlite");
  }

  /** Called under the vault lock after SQLite has refused to read an image. */
  discardCorruptRecovery(id: string, failure: unknown): boolean {
    if (!sqliteCorruption(failure instanceof McpError ? failure.cause : failure)) return false;
    const requested = this.recoveryPath();
    try {
      if (filesystemJournalPath(this.authority.root, requested) !== requested) return false;
      const entry = lstatSync(requested, { throwIfNoEntry: false });
      if (!entry || !entry.isFile() || entry.nlink !== 1) return false;
      recoverySidecars(requested);

      // A failure in the metadata journal must never erase healthy images.
      try {
        const recovery = new DatabaseSync(requested, { readOnly: true });
        try {
          if (recovery.prepare("SELECT * FROM before_write WHERE id=?").get(id)) return false;
          // With no readable image to protect, a write may have discovered damage
          // elsewhere that the lookup did not encounter.
          const check = recovery.prepare("PRAGMA integrity_check(1)").get()?.integrity_check;
          if (typeof check !== "string" || check === "ok") return false;
        } finally { recovery.close(); }
      } catch (error) {
        if (!sqliteCorruption(error)) return false;
      }

      const current = lstatSync(requested, { throwIfNoEntry: false });
      if (!current || !current.isFile() || current.dev !== entry.dev || current.ino !== entry.ino || current.nlink !== 1
        || filesystemJournalPath(this.authority.root, requested) !== requested) return false;
      // Validate every sidecar before unlinking any of them.
      for (const file of [...recoverySidecars(requested), requested]) unlinkSync(file);
      return true;
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw recoveryBlocked(requested, "Close processes using the database and check its permissions before running recovery again.", error);
    }
  }

  /** Called under the vault lock, before any vault file has been staged. */
  prepareWrite(row: HeadlessRow, image: BeforeWrite): HeadlessRow {
    const prepare = () => this.transaction(tx => tx.prepareWrite(row, image), true);
    try { return prepare(); } catch (error) {
      if (!(error instanceof McpError) || !sqliteCorruption(error.cause)) throw error;
      const discarded = this.transaction(tx => {
        tx.ensureVaultAvailable();
        if (!this.discardCorruptRecovery(row.id, error)) return false;
        tx.recordIdleRecoveryDiscard();
        return true;
      });
      if (!discarded) throw error;
    }
    return prepare();
  }

  /** The bytes of this server's preparations the save journal refused for an error, read and kept each in its own
   * transaction (outside any other one of this journal). */
  refusedPreparations(): RefusedPreparations {
    return {
      keep: (planId, sha256, bytes, journalKey) => this.transaction(tx => tx.keepRefusedPlan(planId, sha256, bytes, journalKey)),
      bytes: planId => this.transaction(tx => tx.refusedPlan(planId)),
      planIds: () => this.transaction(tx => tx.refusedPlanIds()),
      forget: planIds => this.transaction(tx => tx.forgetRefusedPlans(planIds)),
    };
  }

  transaction<R>(work: (tx: HeadlessJournalTransaction) => R, withRecovery = false): R {
    try {
      return this.runTransaction(work, withRecovery);
    } catch (error) {
      if (error instanceof McpError || !(error instanceof Error)
        || (!("errcode" in error) && !/^E[A-Z]+$/u.test((error as NodeJS.ErrnoException).code ?? ""))) throw error;
      if (((error as { errcode?: number }).errcode ?? 0) % 256 === 13) throw journalFull(error);
      if (withRecovery && !(sqliteCorruption(error) && this.metadataIsCorrupt())) {
        throw recoveryBlocked(this.recoveryPath(),
          "Close processes using the database and check its permissions. If it is damaged, preserve it and check the operation journal before running recovery again.", error);
      }
      throw databaseBlocked(this.authority.journal, "headless_metadata_journal_blocked",
        "Close processes using the journal and check its permissions. If it is damaged, preserve it and restore a verified copy before attempting another write.", error);
    }
  }

  /** An attached transaction can report corruption from either database. */
  private metadataIsCorrupt(): boolean {
    const { journal, root } = this.authority;
    try {
      if (filesystemJournalPath(root, journal) !== journal) return false;
      const entry = lstatSync(journal, { throwIfNoEntry: false });
      if (!entry?.isFile() || entry.nlink !== 1) return false;
      const metadata = new DatabaseSync(journal, { readOnly: true });
      try {
        const check = metadata.prepare("PRAGMA quick_check(1)").get()?.quick_check;
        return typeof check === "string" && check !== "ok";
      } finally { metadata.close(); }
    } catch (error) {
      return sqliteCorruption(error);
    }
  }

  private runTransaction<R>(work: (tx: HeadlessJournalTransaction) => R, withRecovery: boolean): R {
    const { root, journal, binding } = this.authority;
    if (filesystemJournalPath(root, journal) !== journal) {
      throw databaseBlocked(journal, "headless_metadata_journal_blocked", "Restore the journal at its original private path before retrying.");
    }
    mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 });
    if (filesystemJournalPath(root, journal) !== journal) {
      throw databaseBlocked(journal, "headless_metadata_journal_blocked", "Restore the journal at its original private path before retrying.");
    }
    try {
      const current = lstatSync(journal);
      if (!current.isFile() || current.nlink !== 1) {
        throw databaseBlocked(journal, "headless_metadata_journal_blocked", "Restore the journal as an ordinary file with only one link before retrying.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    const db = new DatabaseSync(journal);
    try {
      // EXTRA, not FULL: in rollback-journal mode only EXTRA syncs the directory after the rollback journal is deleted, the
      // step that commits. The "staged" mark must survive a power loss that follows the exchange it announces.
      // secure_delete: what this journal deletes or purges (a refused plan's copy once forgotten, terminal records past the
      // retention) is overwritten in the file, not only unlinked from its tables. Set on every connection, before any write.
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = EXTRA; PRAGMA main.secure_delete = ON;");
      const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
      const maximumPages = Math.floor(MAX_JOURNAL_BYTES / pageSize);
      if (Number(db.prepare("PRAGMA page_count").get()?.page_count) > maximumPages) throw journalFull();
      db.exec(`PRAGMA max_page_count = ${maximumPages};`);
      if (withRecovery) {
        const requested = this.recoveryPath();
        const directory = path.dirname(requested);
        const invalidRecoveryPath = (cause?: unknown) => recoveryBlocked(requested,
          "Restore the private directory and database as ordinary entries with no extra links, then run recovery again.", cause);
        const checkRecoveryPath = () => {
          try {
            if (filesystemJournalPath(root, requested) === requested) return;
          } catch (error) { throw invalidRecoveryPath(error); }
          throw invalidRecoveryPath();
        };
        checkRecoveryPath();
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        checkRecoveryPath();
        if (process.platform !== "win32" && (lstatSync(directory).mode & 0o077) !== 0) throw invalidRecoveryPath();
        const entry = lstatSync(requested, { throwIfNoEntry: false });
        if (entry && (!entry.isFile() || entry.nlink !== 1
          || (process.platform !== "win32" && (entry.mode & 0o077) !== 0))) throw invalidRecoveryPath();
        recoverySidecars(requested);
        if (!entry) closeSync(openSync(requested, "wx", 0o600));
        // SQLite atomically commits across attached databases in rollback-journal mode.
        db.prepare("ATTACH DATABASE ? AS recovery").run(requested);
        if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") {
          throw databaseBlocked(journal, "headless_metadata_journal_blocked",
            "Close other SQLite connections and retry. If it persists, restore rollback-journal mode.");
        }
        if (db.prepare("PRAGMA recovery.journal_mode").get()?.journal_mode !== "delete") {
          throw recoveryBlocked(requested,
            "Close other SQLite connections and retry. A remaining WAL sidecar can affect the detected journal mode. If it persists, restore rollback-journal mode.");
        }
        const recoveryPageSize = Number(db.prepare("PRAGMA recovery.page_size").get()?.page_size);
        db.exec(`PRAGMA recovery.synchronous = EXTRA; PRAGMA recovery.secure_delete = ON;
          PRAGMA recovery.max_page_count = ${Math.floor(5 * 1024 * 1024 / recoveryPageSize)};`);
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
        CREATE TABLE IF NOT EXISTS headless_operation_journal_identity (
          id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL
        );
        `);
        db.prepare("INSERT OR IGNORE INTO headless_operation_journal_identity VALUES (1, ?)").run(binding);
        if (db.prepare("SELECT binding FROM headless_operation_journal_identity WHERE id=1").get()?.binding !== binding) {
          throw new McpError(BaseErrorCode.CONFLICT, "The headless operation journal already belongs to another vault.");
        }
        db.exec(`
        CREATE TABLE IF NOT EXISTS headless_file_operations (
          id TEXT PRIMARY KEY, binding TEXT NOT NULL, operation_key TEXT NOT NULL,
          phase TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE(binding, operation_key)
        );
        CREATE TABLE IF NOT EXISTS headless_file_reservations (
          binding TEXT PRIMARY KEY, operation_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS headless_file_settlement_reserve (
          id TEXT PRIMARY KEY, padding BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS headless_file_publications (
          id TEXT PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS headless_file_reasons (
          id TEXT PRIMARY KEY, reason TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS headless_file_postflight (
          id TEXT PRIMARY KEY, verified INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS headless_file_staged (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS headless_applied_dates (id TEXT PRIMARY KEY, stamp TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS headless_refused_preparations (
          plan_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, refused_at TEXT NOT NULL,
          journal_key TEXT
        );
        CREATE TABLE IF NOT EXISTS headless_file_epochs (id TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS headless_file_revision (
          id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO headless_file_revision VALUES (1, 0);
        CREATE TABLE IF NOT EXISTS headless_recovery_maintenance (
          id INTEGER PRIMARY KEY CHECK(id=1), last_discarded_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_headless_file_phase ON headless_file_operations(binding, phase);
        CREATE TABLE IF NOT EXISTS headless_note_creations (
          id TEXT PRIMARY KEY, path TEXT NOT NULL, after_sha256 TEXT NOT NULL, stage_name TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('intent', 'staged', 'linking', 'link_refused', 'linked', 'verified', 'settled')),
          stage_identity TEXT, stage_version TEXT, chain TEXT, verdict TEXT, reason TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        ${headlessWriteHistorySchema}
        ${headlessRelocationHistoryTriggers}
        `);
        const refusedColumns = db.prepare("PRAGMA table_info(headless_refused_preparations)").all() as { name: string }[];
        if (!refusedColumns.some(column => column.name === "journal_key")) {
          db.exec("ALTER TABLE headless_refused_preparations ADD COLUMN journal_key TEXT");
        }
        if (withRecovery) db.exec(`
          CREATE TABLE IF NOT EXISTS recovery.before_write (
            id TEXT PRIMARY KEY, relativePath TEXT NOT NULL, stageName TEXT NOT NULL,
            before BLOB NOT NULL, after BLOB NOT NULL, mode INTEGER NOT NULL
          );
        `);
        const tx = new HeadlessJournalTransaction(db, binding);
        tx.prune(Date.now());
        const result = work(tx);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }
}

class HeadlessJournalTransaction {
  constructor(private readonly db: DatabaseSync, private readonly binding: string) {}

  revision(): number {
    return this.db.prepare("SELECT revision FROM headless_file_revision WHERE id=1").get()!.revision as number;
  }

  prune(now: number): void {
    this.db.exec("CREATE TEMP TABLE expired_operation_ids (id TEXT PRIMARY KEY)");
    this.db.prepare(`
      INSERT INTO expired_operation_ids
      SELECT id FROM headless_file_operations AS operations
      WHERE phase IN ('committed', 'conflict', 'rejected', 'abandoned') AND updated_at < ?
        AND NOT EXISTS (SELECT 1 FROM headless_file_reservations WHERE operation_id = operations.id)
    `).run(new Date(now - RETENTION_MS).toISOString());
    this.db.prepare("DELETE FROM headless_note_creations WHERE state = 'settled' AND updated_at < ?")
      .run(new Date(now - RETENTION_MS).toISOString());
    for (const table of ["headless_file_reasons", "headless_file_postflight", "headless_file_publications", "headless_file_epochs",
      "headless_file_operations"]) {
      this.db.exec(`DELETE FROM ${table} WHERE id IN (SELECT id FROM expired_operation_ids)`);
    }
    this.db.exec(`DELETE FROM headless_applied_dates WHERE id NOT IN (SELECT id FROM headless_file_operations)
      AND id NOT IN (SELECT id FROM headless_note_creations)`);
    this.db.exec(`
      DELETE FROM headless_write_history WHERE family='relocation' AND operation_id IN (SELECT id FROM expired_operation_ids);
      DROP TABLE expired_operation_ids;
    `);
    // A refused plan's copy past the retention: its cause, if still active, is then decided by a person. Recent copies stay.
    this.db.prepare("DELETE FROM headless_refused_preparations WHERE refused_at < ?")
      .run(new Date(now - RETENTION_MS).toISOString());
  }

  read(value: string, byKey = false): HeadlessRow | undefined {
    const row = this.db.prepare(`
      SELECT id, operation_key, phase, payload, created_at, updated_at, reason, verified FROM headless_file_operations
      LEFT JOIN headless_file_reasons USING(id)
      LEFT JOIN headless_file_postflight USING(id)
      WHERE binding = ? AND ${byKey ? "operation_key" : "id"} = ?
    `).get(this.binding, value);
    if (!row) return undefined;
    return {
      id: row.id as string, key: row.operation_key as string, phase: row.phase as HeadlessPhase,
      payload: JSON.parse(row.payload as string) as HeadlessProof, reason: row.reason as string | undefined,
      createdAt: row.created_at as string, updatedAt: row.updated_at as string,
      postflightVerified: row.verified === null ? undefined : row.verified === 1,
    };
  }

  insert(row: HeadlessRow): HeadlessRow {
    const { planDigest, beforeHash, afterHash } = row.payload;
    if (![row.id, row.key, planDigest, ...[beforeHash, afterHash].filter(value => value !== undefined)].every(value => typeof value === "string" && DIGEST.test(value))) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The headless operation journal accepts only opaque SHA-256 proofs.");
    }
    if (![row.createdAt, row.updatedAt].every(value => TIMESTAMP.test(value) && Number.isFinite(Date.parse(value)))) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid headless operation journal timestamp.");
    }
    const proof = { planDigest, beforeHash, afterHash };
    this.db.prepare("INSERT INTO headless_file_operations VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, this.binding, row.key, row.phase, JSON.stringify(proof), row.createdAt, row.updatedAt);
    return row;
  }

  published(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM headless_file_publications WHERE id = ?").get(id);
  }

  markPublished(id: string): void {
    this.db.prepare("INSERT OR IGNORE INTO headless_file_publications VALUES (?)").run(id);
  }

  recordPostflight(id: string, verified: boolean): boolean {
    this.db.prepare("INSERT OR IGNORE INTO headless_file_postflight VALUES (?, ?)").run(id, Number(verified));
    return this.db.prepare("SELECT verified FROM headless_file_postflight WHERE id = ?").get(id)?.verified === 1;
  }

  /** The dates the worker set under the lock for the attempt that publishes `id` (one per row or creation), with
   * the bytes they gave. A replacement's row is then bound to those bytes: recovery checks its images against them. */
  recordDates(id: string, stamp: StampedDates, planDigest?: string): void {
    if (planDigest !== undefined) {
      const row = this.read(id);
      if (!row || row.phase !== "planned" || !DIGEST.test(planDigest)) throw new McpError(BaseErrorCode.CONFLICT, "The headless operation changed.");
      this.db.prepare("UPDATE headless_file_operations SET payload = ? WHERE binding = ? AND id = ? AND phase = 'planned'")
        .run(JSON.stringify({ ...row.payload, planDigest }), this.binding, id);
    }
    this.db.prepare("INSERT INTO headless_applied_dates VALUES (?, ?)").run(id, JSON.stringify(stamp));
  }

  appliedDates(id: string): StampedDates | undefined {
    const row = this.db.prepare("SELECT stamp FROM headless_applied_dates WHERE id = ?").get(id);
    return row ? JSON.parse(row.stamp as string) as StampedDates : undefined;
  }

  /** The fence of a planned row: a worker admitted before the last fence (recover) is refused before any effect. */
  epoch(id: string): number {
    return Number(this.db.prepare("SELECT epoch FROM headless_file_epochs WHERE id = ?").get(id)?.epoch ?? 0);
  }

  bumpEpoch(id: string): number {
    const next = this.epoch(id) + 1;
    this.db.prepare("INSERT OR REPLACE INTO headless_file_epochs VALUES (?, ?)").run(id, next);
    return next;
  }

  /** A published replacement's staging file is complete and its exchange may run from now on. Durable before the
   * exchange: without this mark, the exchange never ran, whatever the files hold. */
  markStaged(id: string): void { this.db.prepare("INSERT OR IGNORE INTO headless_file_staged VALUES (?)").run(id); }

  /** This server is about to remove the staging file of `id`, whose bytes are proven kept. Durable before the removal:
   * without this mark, a missing file was taken away by someone else, and what it held is unknown. A second row of the
   * same table, so a journal written before this mark opens and works as it is. */
  markRemoving(id: string): void { this.markStaged(id + ":removing"); }

  /** The file turned out to hold other bytes: its absence would no longer be this server's removal. */
  unmarkRemoving(id: string): void { this.db.prepare("DELETE FROM headless_file_staged WHERE id=?").run(id + ":removing"); }

  removing(id: string): boolean { return this.staged(id + ":removing"); }

  staged(id: string): boolean { return this.db.prepare("SELECT 1 AS found FROM headless_file_staged WHERE id=?").get(id) !== undefined; }

  beforeWrite(id: string): BeforeWrite | undefined {
    return this.db.prepare("SELECT * FROM recovery.before_write WHERE id=?").get(id) as BeforeWrite | undefined;
  }

  prepareWrite(row: HeadlessRow, image: BeforeWrite): HeadlessRow {
    if (image.before.byteLength > MAX_RECOVERY_NOTE_BYTES || image.after.byteLength > MAX_RECOVERY_NOTE_BYTES) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Headless recovery supports at most 2 MiB per file image.");
    }
    const reserved = this.claim(row);
    this.db.prepare("INSERT INTO headless_file_settlement_reserve VALUES (?, zeroblob(65536))").run(row.id);
    this.db.prepare("INSERT INTO recovery.before_write VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, image.relativePath, image.stageName, image.before, image.after, image.mode);
    return reserved;
  }

  /** Keeps a refused plan's exact bytes when there is a place and room for them, never by evicting another plan's copy
   * (its cause is still active). Checked before the insert, so the journal never grows past what it keeps. */
  keepRefusedPlan(planId: string, sha256: string, bytes: Uint8Array, journalKey?: string): boolean {
    if (!(bytes instanceof Uint8Array) || !DIGEST.test(sha256) || bytes.byteLength > MAX_REFUSED_PLAN_BYTES
      || (journalKey !== undefined && !DIGEST.test(journalKey))
      || createHash("sha256").update(bytes).digest("hex") !== sha256) return false;
    const kept = this.db.prepare("SELECT 1 FROM headless_refused_preparations WHERE plan_id = ?").get(planId);
    if (!kept && Number(this.db.prepare("SELECT count(*) AS n FROM headless_refused_preparations").get()?.n) >= MAX_REFUSED_PLANS) return false;
    const pageSize = Number(this.db.prepare("PRAGMA page_size").get()?.page_size);
    const free = (Number(this.db.prepare("PRAGMA max_page_count").get()?.max_page_count)
      - Number(this.db.prepare("PRAGMA page_count").get()?.page_count)
      + Number(this.db.prepare("PRAGMA freelist_count").get()?.freelist_count)) * pageSize;
    // The row's overflow pages (pageSize - 4 bytes each) and a page for its cell and index entry.
    const needed = (Math.ceil(bytes.byteLength / (pageSize - 4)) + 2) * pageSize;
    if (free - needed < REFUSED_PLAN_HEADROOM_BYTES) return false;
    if (kept) this.db.prepare("DELETE FROM headless_refused_preparations WHERE plan_id = ?").run(planId);
    this.db.prepare("INSERT INTO headless_refused_preparations (plan_id, sha256, bytes, refused_at, journal_key) VALUES (?, ?, ?, ?, ?)")
      .run(planId, sha256, bytes, new Date().toISOString(), journalKey ?? null);
    return true;
  }

  /** The kept copy as stored: a row altered outside this server may hold any SQLite type, checked by its reader. */
  refusedPlan(planId: string): { sha256: unknown; bytes: unknown; journalKey: unknown } | undefined {
    const row = this.db.prepare("SELECT sha256, bytes, journal_key FROM headless_refused_preparations WHERE plan_id = ?").get(planId);
    return row ? { sha256: row.sha256, bytes: row.bytes, journalKey: row.journal_key } : undefined;
  }

  refusedPlanIds(): string[] {
    return this.db.prepare("SELECT plan_id FROM headless_refused_preparations").all().map(row => row.plan_id as string);
  }

  forgetRefusedPlans(planIds: string[]): void {
    const forget = this.db.prepare("DELETE FROM headless_refused_preparations WHERE plan_id = ?");
    for (const planId of planIds) forget.run(planId);
  }

  creation(id: string): NoteCreation | undefined {
    const row = this.db.prepare("SELECT * FROM headless_note_creations WHERE id = ?").get(id);
    return row ? creationRow(row) : undefined;
  }

  /** Creations not yet settled, oldest first. */
  unsettledCreations(limit: number): NoteCreation[] {
    return this.db.prepare("SELECT * FROM headless_note_creations WHERE state <> 'settled' ORDER BY created_at, id LIMIT ?")
      .all(limit).map(creationRow);
  }

  insertCreation(creation: Pick<NoteCreation, "id" | "path" | "afterSha256" | "stageName" | "state" | "chain" | "verdict" | "reason">): void {
    if (!DIGEST.test(creation.id) || !DIGEST.test(creation.afterSha256) || !/^create-[0-9a-f-]{36}\.tmp$/u.test(creation.stageName)) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid headless note creation.");
    }
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO headless_note_creations (id, path, after_sha256, stage_name, state, chain, verdict, reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(creation.id, creation.path, creation.afterSha256, creation.stageName, creation.state,
      creation.chain, creation.verdict, creation.reason, now, now);
  }

  /** Compare-and-set on the state: a creation only moves forward. */
  advanceCreation(id: string, from: NoteCreationState, to: NoteCreationState,
    fields: Partial<Pick<NoteCreation, "stageIdentity" | "stageVersion" | "verdict" | "reason">> = {}): NoteCreation {
    const current = this.creation(id);
    if (!current || current.state !== from) throw new McpError(BaseErrorCode.CONFLICT, "The headless note creation changed.");
    if (fields.reason !== undefined && fields.reason !== null && !/^[a-z][a-z0-9_]{0,95}$/u.test(fields.reason)) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid headless note creation reason code.");
    }
    const next = { ...current, ...fields, state: to, updatedAt: new Date().toISOString() };
    this.db.prepare(`UPDATE headless_note_creations SET state = ?, stage_identity = ?, stage_version = ?, verdict = ?, reason = ?,
      updated_at = ? WHERE id = ? AND state = ?`).run(to, next.stageIdentity, next.stageVersion, next.verdict, next.reason,
      next.updatedAt, id, from);
    return next;
  }

  /** Remove a creation that ended before any link (state `from`), so its
   * identifier can start again. Compare-and-delete on the state. */
  withdrawCreation(id: string, from: NoteCreationState): void {
    const removed = this.db.prepare("DELETE FROM headless_note_creations WHERE id = ? AND state = ?").run(id, from);
    if (removed.changes !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The headless note creation changed.");
  }

  pending(): string | undefined {
    return this.db.prepare("SELECT operation_id FROM headless_file_reservations WHERE binding=?")
      .get(this.binding)?.operation_id as string | undefined;
  }

  recordIdleRecoveryDiscard(): void {
    this.db.prepare("INSERT OR REPLACE INTO headless_recovery_maintenance VALUES (1, ?)").run(new Date().toISOString());
  }

  finishWrite(row: HeadlessRow, phase: "committed" | "abandoned" | "conflict", reason?: string): HeadlessRow {
    this.db.prepare("DELETE FROM headless_file_settlement_reserve WHERE id=?").run(row.id);
    const result = this.settle(row, phase, reason);
    this.db.prepare("DELETE FROM recovery.before_write WHERE id=?").run(row.id);
    this.db.prepare("DELETE FROM headless_file_staged WHERE id=?").run(row.id);
    this.unmarkRemoving(row.id);
    return result;
  }

  ensureVaultAvailable(): void {
    // A partial move can change resolution even for disjoint paths.
    if (this.db.prepare("SELECT 1 FROM headless_file_reservations WHERE binding = ? LIMIT 1").get(this.binding)) {
      throw new McpError(BaseErrorCode.CONFLICT, "A headless file operation is pending. Reconcile or recover it before applying another plan.",
        { reasonCode: "headless_operation_pending" });
    }
  }

  claim(row: HeadlessRow): HeadlessRow {
    this.ensureVaultAvailable();
    this.db.prepare("INSERT INTO headless_file_reservations VALUES (?, ?)").run(this.binding, row.id);
    return this.settle(row, "applying");
  }

  settle(row: HeadlessRow, phase: HeadlessPhase, reason?: string): HeadlessRow {
    const updatedAt = new Date().toISOString();
    const { changes } = this.db.prepare(
      "UPDATE headless_file_operations SET phase = ?, updated_at = ? WHERE binding = ? AND id = ? AND phase = ?",
    ).run(phase, updatedAt, this.binding, row.id, row.phase);
    if (changes !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The headless operation changed.");
    if (phase === "committed" || phase === "abandoned") {
      this.db.exec("UPDATE headless_file_revision SET revision=revision+1 WHERE id=1");
    }
    if (reason && !/^[a-z][a-z0-9_]{0,95}$/u.test(reason)) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid headless operation journal reason code.");
    }
    if (reason) this.db.prepare("INSERT OR REPLACE INTO headless_file_reasons VALUES (?, ?)").run(row.id, reason);
    if (phase !== "applying") {
      this.db.prepare("DELETE FROM headless_file_reservations WHERE binding = ? AND operation_id = ?").run(this.binding, row.id);
    }
    return { ...row, phase, reason, updatedAt };
  }
}
