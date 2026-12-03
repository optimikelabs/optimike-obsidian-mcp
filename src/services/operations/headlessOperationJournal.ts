import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { filesystemJournalPath, type FilesystemWriteAuthority } from "./headlessWriteAuthority.js";
import { headlessRelocationHistoryTriggers, headlessWriteHistorySchema } from "./headlessWriteHistory.js";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/u;
export const MAX_RECOVERY_NOTE_BYTES = 2 * 1024 * 1024;
export const HEADLESS_RECOVERY_DATABASE_BLOCKED = "headless_recovery_database_blocked";
export type BeforeWrite = { id: string; relativePath: string; stageName: string; before: Uint8Array; after: Uint8Array; mode: number };
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
type HeadlessProof = { planDigest: string; beforeHash?: string; afterHash?: string };

/** Durable publication intent, ranked before the note can change.
 * `not_published` is recorded only when the publishing worker itself failed
 * before its exchange or link. Every later or recovery settlement that cannot
 * prove publication keeps the intent as `unconfirmed`. */
export type HeadlessPublicationState = "intent" | "published" | "unconfirmed" | "not_published";
export type HeadlessPublicationIntent = {
  rank: number; operationId: string; path: string; kind: "replace" | "create";
  beforeSha256: string | null; afterSha256: string; state: HeadlessPublicationState; recordedAt: string; updatedAt: string;
  /** Identity of the stage file created by the worker, recorded before any byte
   * is written to it. Only a note with this identity is attributed to the MCP. */
  stageIdentity: string | null;
  /** Version of the written stage (identity, size and modification time in
   * nanoseconds), recorded before the exchange or link. Status and recovery
   * compare a note with it instead of reading the note. */
  stageVersion: string | null;
  observedVaultPath?: string;
  displacementCursor?: string;
  /** The Sync receipt admitted at the last check before the exchange or link. */
  syncReceiptFingerprint: string | null;
  /** True when that receipt is newer than the one the seal recorded. */
  syncReceiptRenewed: boolean;
  /** Identity of the note a replacement displaces (null for a creation). */
  baseIdentity: string | null;
  /** Why the intent settled as it did. Earlier builds recorded
   * `matching_bytes_unattributed` when the note held the sealed bytes in a file
   * this worker did not stage. The worker no longer reads the note, so another
   * file under its name now settles as `aborted_external_change`. Treat both
   * as possibly published. */
  reason: string | null;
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
  return databaseBlocked(filePath, HEADLESS_RECOVERY_DATABASE_BLOCKED, action, cause);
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
  prepareWrite(row: HeadlessRow, image: BeforeWrite, publication?: NewHeadlessPublication): HeadlessRow {
    const prepare = () => this.transaction(tx => tx.prepareWrite(row, image, publication), true);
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
          kind TEXT NOT NULL CHECK(kind IN ('replace', 'create')),
          before_sha256 TEXT,
          after_sha256 TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('intent', 'published', 'unconfirmed', 'not_published')),
          recorded_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          stage_identity TEXT,
          stage_version TEXT,
          sync_receipt_fingerprint TEXT,
          sync_receipt_renewed INTEGER NOT NULL DEFAULT 0,
          reason TEXT,
          base_identity TEXT
        );
        ${headlessWriteHistorySchema}
        ${headlessRelocationHistoryTriggers}
        `);
        // Journals created by an earlier build of this table: add each missing
        // column inside this BEGIN IMMEDIATE transaction, after checking it.
        const columns = new Set((db.prepare("PRAGMA table_info(headless_markdown_publications)").all() as { name: string }[])
          .map(column => column.name));
        for (const [name, definition] of [["stage_identity", "TEXT"], ["sync_receipt_fingerprint", "TEXT"],
          ["sync_receipt_renewed", "INTEGER NOT NULL DEFAULT 0"], ["reason", "TEXT"], ["base_identity", "TEXT"], ["observed_path", "TEXT"], ["displacement_cursor", "TEXT"],
          ["stage_version", "TEXT"]] as const) {
          if (!columns.has(name)) db.exec(`ALTER TABLE headless_markdown_publications ADD COLUMN ${name} ${definition}`);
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

  prepareWrite(row: HeadlessRow, image: BeforeWrite, publication?: NewHeadlessPublication): HeadlessRow {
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
    return reserved;
  }

  private recordPublicationIntent(id: string, publication: NewHeadlessPublication): void {
    const { path: relative, kind, beforeSha256, afterSha256, baseIdentity } = publication;
    if (!DIGEST.test(afterSha256) || (beforeSha256 !== null && !DIGEST.test(beforeSha256))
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

  recordDisplacement(id: string, observedPath?: string) {
    this.db.prepare(`UPDATE headless_markdown_publications SET reason = 'publication_displacement_unresolved',
      observed_path = ?, updated_at = ? WHERE operation_id = ? AND state = 'intent'`)
      .run(observedPath ?? null, new Date().toISOString(), id);
  }

  locateDisplacedPublication(id: string, reason: string, observedPath?: string) {
    this.db.prepare(`UPDATE headless_markdown_publications SET reason = ?, observed_path = ?, updated_at = ?
      WHERE operation_id = ? AND state = 'unconfirmed' AND (reason IS NOT ? OR observed_path IS NOT ?)`)
      .run(reason, observedPath ?? null, new Date().toISOString(), id, reason, observedPath ?? null);
  }

  saveDisplacementCursor(id: string, cursor?: string) {
    this.db.prepare(`UPDATE headless_markdown_publications SET displacement_cursor = ?
      WHERE operation_id = ? AND displacement_cursor IS NOT ?`).run(cursor ?? null, id, cursor ?? null);
  }

  /** An intent only moves forward. A published intent is never downgraded,
   * and an unconfirmed one can only be confirmed by later proof. */
  setPublicationState(id: string, state: Exclude<HeadlessPublicationState, "intent">, reason?: string, observedPath?: string): void {
    const current = this.publication(id);
    if (!current || current.state === state || current.state === "published" || current.state === "not_published") return;
    if (current.state === "unconfirmed" && state !== "published") return;
    this.db.prepare("UPDATE headless_markdown_publications SET state = ?, reason = ?, observed_path = ?, updated_at = ? WHERE operation_id = ?")
      .run(state, reason ?? null, observedPath ?? null, new Date().toISOString(), id);
  }

  /** Durable before the first byte of the stage: the identity of the file this
   * worker created. Recorded once, only while the intent is open. */
  recordPublicationStage(id: string, stageIdentity: string): void {
    const changes = this.db.prepare(`UPDATE headless_markdown_publications SET stage_identity = ?, updated_at = ?
      WHERE operation_id = ? AND state = 'intent' AND stage_identity IS NULL`).run(stageIdentity, new Date().toISOString(), id).changes;
    if (Number(changes) !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The publication stage could not be recorded.");
  }

  /** Durable before the exchange or link: the version of the written stage,
   * which must carry the identity recorded before its first byte. */
  recordPublicationVersion(id: string, stageVersion: string): void {
    const changes = this.db.prepare(`UPDATE headless_markdown_publications SET stage_version = ?, updated_at = ?
      WHERE operation_id = ? AND state = 'intent' AND stage_version IS NULL AND stage_identity IS NOT NULL
      AND substr(?, 1, length(stage_identity) + 1) = stage_identity || ':'`)
      .run(stageVersion, new Date().toISOString(), id, stageVersion).changes;
    if (Number(changes) !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The publication stage version could not be recorded.");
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
    beforeSha256: row.before_sha256 === null ? null : String(row.before_sha256), afterSha256: String(row.after_sha256),
    state: row.state as HeadlessPublicationState, recordedAt: String(row.recorded_at), updatedAt: String(row.updated_at),
    ...(typeof row.observed_path === "string" && { observedVaultPath: row.observed_path }),
    ...(typeof row.displacement_cursor === "string" && { displacementCursor: row.displacement_cursor }),
    stageIdentity: row.stage_identity == null ? null : String(row.stage_identity),
    stageVersion: row.stage_version == null ? null : String(row.stage_version),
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
 * note was observed as the very file the worker staged, at the version it
 * recorded (`stageIdentity`, `stageVersion`); the worker never reads the note
 * to decide. Earlier builds also recorded `matching_bytes_unattributed`: the
 * sealed bytes in a file the worker did not stage. Treat both as possibly
 * published.
 */
export function readHeadlessPublicationIntents(
  authority: Pick<FilesystemWriteAuthority, "root" | "journal" | "binding">, afterRank = 0, limit = 500,
): HeadlessPublicationIntent[] {
  if (!Number.isSafeInteger(afterRank) || afterRank < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid publication intent page.");
  }
  return new HeadlessOperationJournal(authority).transaction(tx => tx.publications(afterRank, limit));
}
