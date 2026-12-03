import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { filesystemJournalPath, type FilesystemWriteAuthority } from "./headlessWriteAuthority.js";
import { headlessRelocationHistoryTriggers, headlessWriteHistorySchema } from "./headlessWriteHistory.js";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/u;
/** Reason of a publication settled once its cleanup kept failing on filesystem
 * errors: the bound of `headless_transient_filesystem_error`. A witness with
 * this reason may carry an empty digest: its entry could not be read. */
export const HEADLESS_TRANSIENT_FILESYSTEM_LIMIT = "headless_transient_filesystem_limit";
/**
 * Reasons of an unconfirmed publication that no later proof may turn into
 * `committed`: a removal that may have removed a foreign file renamed onto its
 * name, a foreign file kept as a witness, a cleanup stopped at its bound with
 * entries kept, a folder of the path replaced during the effect. The exact
 * bytes in the note do not undo any of these: the outcome stays `failed`.
 */
export const UNCONFIRMABLE_PUBLICATION_REASONS: ReadonlySet<string> = new Set([
  "removal_raced_external_change", "displaced_external_change", HEADLESS_TRANSIENT_FILESYSTEM_LIMIT, "headless_parent_directory_changed",
]);
export const MAX_RECOVERY_NOTE_BYTES = 2 * 1024 * 1024;
export type BeforeWrite = { id: string; relativePath: string; stageName: string; before: Uint8Array; after: Uint8Array; mode: number };
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
type HeadlessProof = { planDigest: string; beforeHash?: string; afterHash?: string };

/** Durable publication intent, ranked before the note can change.
 * `not_published` is recorded only when the publishing worker itself failed
 * before its exchange or link. Every later or recovery settlement that cannot
 * prove publication keeps the intent as `unconfirmed`. */
export type HeadlessPublicationState = "intent" | "published" | "unconfirmed" | "not_published";
export type HeadlessPublicationIntent = {
  rank: number; operationId: string; path: string; kind: "replace" | "create" | "remove";
  beforeSha256: string | null; afterSha256: string | null; state: HeadlessPublicationState; recordedAt: string; updatedAt: string;
  /** Identity of the stage file created by the worker, recorded before any byte
   * is written to it. Only a note with this identity is attributed to the MCP.
   * For a removal, the identity of the note moved under the stage name. */
  stageIdentity: string | null;
  /** The Sync receipt admitted at the last check before the exchange or link. */
  syncReceiptFingerprint: string | null;
  /** True when that receipt is newer than the one the seal recorded. */
  syncReceiptRenewed: boolean;
  /** Identity of the note a replacement displaces (null for a creation). */
  baseIdentity: string | null;
  /** Why the intent settled as it did. `matching_bytes_unattributed`: the note
   * holds the sealed bytes but is not the file this worker staged; the MCP may
   * have published before another writer rewrote the same bytes. Treat it as
   * possibly published. */
  reason: string | null;
};
/** A vault entry left by a publication that holds bytes this journal did not
 * write, kept as evidence until a governed restoration or the sweep accounts for it. */
export type HeadlessPublicationWitness = {
  operationId: string; name: string; sha256: string; identity: string; reason: string;
  state: "retained" | "cleared"; recordedAt: string; updatedAt: string;
};
export type NewHeadlessPublication = Pick<HeadlessPublicationIntent, "path" | "kind" | "beforeSha256" | "afterSha256" | "baseIdentity">;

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
  prepareWrite(row: HeadlessRow, image: BeforeWrite, publication?: NewHeadlessPublication, trackDispatch = false): HeadlessRow {
    const prepare = () => this.transaction(tx => tx.prepareWrite(row, image, publication, trackDispatch), true);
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
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;");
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
        db.exec(`PRAGMA recovery.synchronous = FULL; PRAGMA recovery.secure_delete = ON;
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
        CREATE TABLE IF NOT EXISTS headless_file_revision (
          id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO headless_file_revision VALUES (1, 0);
        CREATE TABLE IF NOT EXISTS headless_recovery_maintenance (
          id INTEGER PRIMARY KEY CHECK(id=1), last_discarded_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_headless_file_phase ON headless_file_operations(binding, phase);
        CREATE TABLE IF NOT EXISTS headless_markdown_publications (
          rank INTEGER PRIMARY KEY AUTOINCREMENT,
          operation_id TEXT NOT NULL UNIQUE,
          path TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('replace', 'create', 'remove')),
          before_sha256 TEXT,
          after_sha256 TEXT CHECK((kind = 'remove') = (after_sha256 IS NULL)),
          state TEXT NOT NULL CHECK(state IN ('intent', 'published', 'unconfirmed', 'not_published')),
          recorded_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          stage_identity TEXT,
          sync_receipt_fingerprint TEXT,
          sync_receipt_renewed INTEGER NOT NULL DEFAULT 0,
          reason TEXT,
          base_identity TEXT
        );
        CREATE TABLE IF NOT EXISTS headless_publication_dispatch (
          operation_id TEXT PRIMARY KEY, dispatched INTEGER NOT NULL CHECK(dispatched IN (0, 1)), updated_at TEXT NOT NULL,
          effected INTEGER NOT NULL DEFAULT 0 CHECK(effected IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS headless_publication_transient_failures (
          operation_id TEXT PRIMARY KEY, failures INTEGER NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS headless_publication_witnesses (
          operation_id TEXT NOT NULL, name TEXT NOT NULL, sha256 TEXT NOT NULL, identity TEXT NOT NULL, reason TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('retained', 'cleared')), recorded_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY(operation_id, name)
        );
        ${headlessWriteHistorySchema}
        ${headlessRelocationHistoryTriggers}
        `);
        // Journals created by an earlier build of this table: add each missing
        // column inside this BEGIN IMMEDIATE transaction, after checking it.
        const columns = new Set((db.prepare("PRAGMA table_info(headless_markdown_publications)").all() as { name: string }[])
          .map(column => column.name));
        for (const [name, definition] of [["stage_identity", "TEXT"], ["sync_receipt_fingerprint", "TEXT"],
          ["sync_receipt_renewed", "INTEGER NOT NULL DEFAULT 0"], ["reason", "TEXT"], ["base_identity", "TEXT"]] as const) {
          if (!columns.has(name)) db.exec(`ALTER TABLE headless_markdown_publications ADD COLUMN ${name} ${definition}`);
        }
        // A dispatch table from an earlier build has no effect mark: none is proven.
        if (!(db.prepare("PRAGMA table_info(headless_publication_dispatch)").all() as { name: string }[]).some(column => column.name === "effected")) {
          db.exec("ALTER TABLE headless_publication_dispatch ADD COLUMN effected INTEGER NOT NULL DEFAULT 0 CHECK(effected IN (0, 1))");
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
    for (const table of ["headless_file_reasons", "headless_file_postflight", "headless_file_publications", "headless_file_operations"]) {
      this.db.exec(`DELETE FROM ${table} WHERE id IN (SELECT id FROM expired_operation_ids)`);
    }
    this.db.exec(`
      DELETE FROM headless_write_history WHERE family='relocation' AND operation_id IN (SELECT id FROM expired_operation_ids);
      DROP TABLE expired_operation_ids;
    `);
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

  beforeWrite(id: string): BeforeWrite | undefined {
    return this.db.prepare("SELECT * FROM recovery.before_write WHERE id=?").get(id) as BeforeWrite | undefined;
  }

  prepareWrite(row: HeadlessRow, image: BeforeWrite, publication?: NewHeadlessPublication, trackDispatch = false): HeadlessRow {
    if (image.before.byteLength > MAX_RECOVERY_NOTE_BYTES || image.after.byteLength > MAX_RECOVERY_NOTE_BYTES) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Headless recovery supports at most 2 MiB per file image.");
    }
    const reserved = this.claim(row);
    this.db.prepare("INSERT INTO headless_file_settlement_reserve VALUES (?, zeroblob(65536))").run(row.id);
    this.db.prepare("INSERT INTO recovery.before_write VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, image.relativePath, image.stageName, image.before, image.after, image.mode);
    // Same transaction as the reservation and images: no effect can follow
    // unless this ranked intent is durable.
    if (publication) this.recordPublicationIntent(row.id, publication);
    // A tracked intent proves later that its exchange or link was never called.
    if (publication && trackDispatch) {
      this.db.prepare("INSERT INTO headless_publication_dispatch (operation_id, dispatched, updated_at) VALUES (?, 0, ?)").run(row.id, new Date().toISOString());
    }
    return reserved;
  }

  /** Durable before the exchange or link. Without this row, nothing is proven. */
  markDispatched(id: string): void {
    this.db.prepare("UPDATE headless_publication_dispatch SET dispatched = 1, updated_at = ? WHERE operation_id = ?")
      .run(new Date().toISOString(), id);
  }

  /** Durable right after the exchange or link returned: the sealed file took
   * the note's name in this run. Recorded after the call, never before it, so a
   * stop between the dispatch and the call leaves it unset. */
  markEffected(id: string): void {
    this.db.prepare("UPDATE headless_publication_dispatch SET effected = 1, updated_at = ? WHERE operation_id = ? AND dispatched = 1")
      .run(new Date().toISOString(), id);
  }

  /** Durable before an exchange is undone: the note is about to lose the sealed file. */
  clearEffected(id: string): void {
    this.db.prepare("UPDATE headless_publication_dispatch SET effected = 0, updated_at = ? WHERE operation_id = ?")
      .run(new Date().toISOString(), id);
  }

  effected(id: string): boolean {
    return this.db.prepare("SELECT effected FROM headless_publication_dispatch WHERE operation_id = ?").get(id)?.effected === 1;
  }

  /** One more cleanup of this reserved publication stopped by a filesystem
   * error. Returns the count and the time of the first one. */
  recordTransientFailure(id: string): { failures: number; firstAt: number } {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO headless_publication_transient_failures VALUES (?, 1, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET failures = failures + 1, last_at = excluded.last_at`).run(id, now, now);
    const row = this.db.prepare("SELECT failures, first_at FROM headless_publication_transient_failures WHERE operation_id = ?").get(id)!;
    return { failures: Number(row.failures), firstAt: Date.parse(String(row.first_at)) };
  }

  dispatchState(id: string): "unsent" | "sent" | undefined {
    const row = this.db.prepare("SELECT dispatched FROM headless_publication_dispatch WHERE operation_id = ?").get(id);
    return row === undefined ? undefined : row.dispatched === 1 ? "sent" : "unsent";
  }

  retainWitness(id: string, witness: Pick<HeadlessPublicationWitness, "name" | "sha256" | "identity" | "reason">): void {
    // A kept file stays under the stage name or under its derived quarantine name.
    // An empty digest only for an entry the bounded settlement could not read.
    if (!/^\.optimike-[0-9a-f-]{36}\.(?:tmp|quarantine)$/u.test(witness.name)
      || !(DIGEST.test(witness.sha256) || (witness.sha256 === "" && witness.reason === HEADLESS_TRANSIENT_FILESYSTEM_LIMIT))
      || !/^[a-z][a-z0-9_]{0,95}$/u.test(witness.reason) || typeof witness.identity !== "string" || witness.identity.length > 256) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid headless publication witness.");
    }
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO headless_publication_witnesses VALUES (?, ?, ?, ?, ?, 'retained', ?, ?)
      ON CONFLICT(operation_id, name) DO UPDATE SET sha256 = excluded.sha256, identity = excluded.identity,
        reason = excluded.reason, state = 'retained', updated_at = excluded.updated_at`)
      .run(id, witness.name, witness.sha256, witness.identity, witness.reason, now, now);
  }

  witnesses(id?: string): HeadlessPublicationWitness[] {
    return (id === undefined
      ? this.db.prepare("SELECT * FROM headless_publication_witnesses ORDER BY recorded_at, operation_id, name").all()
      : this.db.prepare("SELECT * FROM headless_publication_witnesses WHERE operation_id = ? ORDER BY name").all(id)).map(row => ({
      operationId: String(row.operation_id), name: String(row.name), sha256: String(row.sha256), identity: String(row.identity),
      reason: String(row.reason), state: row.state as HeadlessPublicationWitness["state"],
      recordedAt: String(row.recorded_at), updatedAt: String(row.updated_at),
    }));
  }

  /** Resume of a publication proven unsent: its next stage is a new file. */
  reopenPublicationStage(id: string): void {
    this.db.prepare(`UPDATE headless_markdown_publications SET stage_identity = NULL, sync_receipt_fingerprint = NULL,
      sync_receipt_renewed = 0, updated_at = ? WHERE operation_id = ? AND state = 'intent'`).run(new Date().toISOString(), id);
  }

  /** Durable before the moved note is deleted: the removal was verified as this one. */
  recordRemovalVerified(id: string): void {
    const changes = this.db.prepare(`UPDATE headless_markdown_publications SET reason = 'removal_verified', updated_at = ?
      WHERE operation_id = ? AND state = 'intent' AND kind = 'remove' AND stage_identity IS NOT NULL`).run(new Date().toISOString(), id).changes;
    if (Number(changes) !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The verified removal could not be recorded.");
  }

  /** Late proof of the exact published bytes: the intent and its row are
   * confirmed. A digest alone cannot tell the producer's file from another
   * writer's copy of the same bytes: without `attributed` (the caller saw the
   * very file the worker staged), it confirms only a publication whose
   * effect is journaled: the mark recorded right after the exchange or link
   * returned, and withdrawn before an exchange is undone. The dispatch mark,
   * recorded before the call, is not enough: a stop right after it leaves the
   * note untouched, and another writer may then bring the same bytes. */
  confirmPublication(id: string, observedSha256: string | null, attributed = false): boolean {
    const current = this.publication(id);
    if (!current || current.afterSha256 !== observedSha256 || !["unconfirmed", "published"].includes(current.state)) return false;
    // A possible foreign loss, or a foreign file kept, is never confirmed away.
    if (current.state !== "published" && (UNCONFIRMABLE_PUBLICATION_REASONS.has(current.reason ?? "")
      || this.witnesses(id).length > 0)) return false;
    if (!attributed && current.state !== "published" && !this.effected(id)) return false;
    if (current.state !== "published") {
      this.db.prepare("UPDATE headless_markdown_publications SET state = 'published', reason = 'late_confirmation', updated_at = ? WHERE operation_id = ?")
        .run(new Date().toISOString(), id);
    }
    const { changes } = this.db.prepare(`UPDATE headless_file_operations SET phase = 'committed', updated_at = ?
      WHERE binding = ? AND id = ? AND phase IN ('conflict', 'abandoned')`).run(new Date().toISOString(), this.binding, id);
    if (changes === 1) {
      this.db.exec("UPDATE headless_file_revision SET revision=revision+1 WHERE id=1");
      this.db.prepare("INSERT OR REPLACE INTO headless_file_reasons VALUES (?, 'late_confirmation')").run(id);
    }
    return true;
  }

  private recordPublicationIntent(id: string, publication: NewHeadlessPublication): void {
    const { path: relative, kind, beforeSha256, afterSha256, baseIdentity } = publication;
    if ((afterSha256 === null ? kind !== "remove" : !DIGEST.test(afterSha256) || kind === "remove")
      || (beforeSha256 !== null && !DIGEST.test(beforeSha256))
      || (kind === "create") !== (beforeSha256 === null) || (kind === "create") !== (baseIdentity === null)
      || typeof relative !== "string" || !relative || relative.length > 1024) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid headless publication intent.");
    }
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO headless_markdown_publications
      (operation_id, path, kind, before_sha256, after_sha256, state, recorded_at, updated_at, base_identity)
      VALUES (?, ?, ?, ?, ?, 'intent', ?, ?, ?)`)
      .run(id, relative, kind, beforeSha256, afterSha256, now, now, baseIdentity);
  }

  publication(id: string): HeadlessPublicationIntent | undefined {
    const row = this.db.prepare("SELECT * FROM headless_markdown_publications WHERE operation_id = ?").get(id);
    return row ? publicationRow(row) : undefined;
  }

  /** An intent only moves forward. A published intent is never downgraded,
   * and an unconfirmed one can only be confirmed by later proof. */
  setPublicationState(id: string, state: Exclude<HeadlessPublicationState, "intent">, reason?: string): void {
    const current = this.publication(id);
    if (!current || current.state === state || current.state === "published" || current.state === "not_published") return;
    if (current.state === "unconfirmed" && state !== "published") return;
    this.db.prepare("UPDATE headless_markdown_publications SET state = ?, reason = ?, updated_at = ? WHERE operation_id = ?")
      .run(state, reason ?? null, new Date().toISOString(), id);
  }

  /** Durable before the first byte of the stage: the identity of the file this
   * worker created. Recorded once, only while the intent is open. */
  recordPublicationStage(id: string, stageIdentity: string): void {
    const changes = this.db.prepare(`UPDATE headless_markdown_publications SET stage_identity = ?, updated_at = ?
      WHERE operation_id = ? AND state = 'intent' AND stage_identity IS NULL`).run(stageIdentity, new Date().toISOString(), id).changes;
    if (Number(changes) !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The publication stage could not be recorded.");
  }

  /** Durable before the exchange or link: the Sync receipt admitted last. */
  recordPublicationSync(id: string, fingerprint: string, renewed: boolean): void {
    if (!DIGEST.test(fingerprint)) throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid Sync receipt fingerprint.");
    const changes = this.db.prepare(`UPDATE headless_markdown_publications SET sync_receipt_fingerprint = ?, sync_receipt_renewed = ?,
      updated_at = ? WHERE operation_id = ? AND state = 'intent' AND stage_identity IS NOT NULL`)
      .run(fingerprint, renewed ? 1 : 0, new Date().toISOString(), id).changes;
    if (Number(changes) !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The admitted Sync receipt could not be recorded.");
  }

  publications(afterRank: number, limit: number): HeadlessPublicationIntent[] {
    return this.db.prepare("SELECT * FROM headless_markdown_publications WHERE rank > ? ORDER BY rank LIMIT ?")
      .all(afterRank, limit).map(publicationRow);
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

function publicationRow(row: Record<string, unknown>): HeadlessPublicationIntent {
  return {
    rank: Number(row.rank), operationId: String(row.operation_id), path: String(row.path),
    kind: row.kind as HeadlessPublicationIntent["kind"],
    beforeSha256: row.before_sha256 === null ? null : String(row.before_sha256),
    afterSha256: row.after_sha256 === null ? null : String(row.after_sha256),
    state: row.state as HeadlessPublicationState, recordedAt: String(row.recorded_at), updatedAt: String(row.updated_at),
    stageIdentity: row.stage_identity == null ? null : String(row.stage_identity),
    syncReceiptFingerprint: row.sync_receipt_fingerprint == null ? null : String(row.sync_receipt_fingerprint),
    syncReceiptRenewed: Number(row.sync_receipt_renewed) === 1,
    baseIdentity: row.base_identity == null ? null : String(row.base_identity),
    reason: row.reason == null ? null : String(row.reason),
  };
}

/**
 * Read-only hook for a future Sync reconciler: Markdown publication intents in
 * rank order. Rows are written before any note changes and are never removed by
 * this journal's retention. `intent` with a pending reservation is in flight;
 * `unconfirmed` must be treated as possibly published. `published` means the
 * note was observed as the very file the worker staged (`stageIdentity`). An
 * `unconfirmed` intent with reason `matching_bytes_unattributed` holds the
 * sealed bytes in a file the worker did not stage: either another writer such
 * as Sync brought them, or the MCP published and another writer then rewrote
 * the same bytes. Treat it as possibly published.
 */
export function readHeadlessPublicationIntents(
  authority: Pick<FilesystemWriteAuthority, "root" | "journal" | "binding">, afterRank = 0, limit = 500,
): HeadlessPublicationIntent[] {
  if (!Number.isSafeInteger(afterRank) || afterRank < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid publication intent page.");
  }
  return new HeadlessOperationJournal(authority).transaction(tx => tx.publications(afterRank, limit));
}

/** Read-only hook for the journal sweep: witnesses retained by publications. */
export function readHeadlessPublicationWitnesses(
  authority: Pick<FilesystemWriteAuthority, "root" | "journal" | "binding">, operationId?: string,
): HeadlessPublicationWitness[] {
  return new HeadlessOperationJournal(authority).transaction(tx => tx.witnesses(operationId));
}

/**
 * Hook for the Sync reconciler: a version whose fingerprint is exactly the
 * written one proves the publication, once the journal shows that the worker's
 * exchange or link returned (its effect is recorded, with
 * OBSIDIAN_HEADLESS_MARKDOWN_RECOVERY=true) and was not undone. Only that exact digest confirms an
 * intent; anything else, including the same bytes brought by another writer
 * before any dispatch, leaves it unchanged. Returns whether it is confirmed.
 */
export function confirmHeadlessPublication(
  authority: Pick<FilesystemWriteAuthority, "root" | "journal" | "binding">, operationId: string, observedSha256: string,
): boolean {
  if (!DIGEST.test(operationId) || !DIGEST.test(observedSha256)) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid publication confirmation.");
  }
  return new HeadlessOperationJournal(authority).transaction(tx => tx.confirmPublication(operationId, observedSha256));
}
