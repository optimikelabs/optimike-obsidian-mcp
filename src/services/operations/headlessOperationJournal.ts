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
export type BeforeWrite = { id: string; relativePath: string; stageName: string; before: Uint8Array; after: Uint8Array; mode: number };
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
type HeadlessProof = { planDigest: string; beforeHash?: string; afterHash?: string };

function journalFull() {
  return new McpError(BaseErrorCode.CONFLICT, "The headless operation journal reached its 8 MiB limit.",
    { reasonCode: "headless_operation_journal_full", retryable: false });
}

export type HeadlessPhase = "planned" | "applying" | "committed" | "conflict" | "rejected" | "abandoned";
export type HeadlessRow = {
  id: string; key: string; phase: HeadlessPhase; payload: HeadlessProof; reason?: string; createdAt: string; updatedAt: string;
  postflightVerified?: boolean;
};

/** Durable admission and one pending reservation per physical vault. */
export class HeadlessOperationJournal {
  constructor(private readonly authority: Pick<FilesystemWriteAuthority, "root" | "journal" | "binding">) {}

  private recoveryPath(): string {
    return path.join(path.dirname(this.authority.journal), "recovery", this.authority.binding, "images.sqlite");
  }

  /** Called under the vault lock after SQLite has refused to read an image. */
  discardCorruptRecovery(id: string, failure: unknown): boolean {
    const sqliteCorruption = (error: unknown) => [11, 26].includes(((error as { errcode?: number })?.errcode ?? 0) % 256);
    if (!sqliteCorruption(failure)) return false;
    const requested = this.recoveryPath();
    if (filesystemJournalPath(this.authority.root, requested) !== requested) return false;
    const entry = lstatSync(requested, { throwIfNoEntry: false });
    if (!entry || !entry.isFile() || entry.nlink !== 1) return false;

    // Prove the fault belongs to the private image DB before discarding it.
    // A corrupt metadata journal must never cause us to erase healthy images.
    const recovery = new DatabaseSync(requested, { readOnly: true });
    try {
      recovery.prepare("SELECT * FROM before_write WHERE id=?").get(id);
      return false;
    } catch (error) {
      if (!sqliteCorruption(error)) return false;
    } finally { recovery.close(); }

    const current = lstatSync(requested, { throwIfNoEntry: false });
    if (!current || current.dev !== entry.dev || current.ino !== entry.ino || current.nlink !== 1) return false;
    // SQLite already attempted its own hot-journal recovery. Remove only
    // private regular files. Do not follow a replacement path or a link.
    const files = [requested + "-journal", requested + "-wal", requested + "-shm", requested];
    const entries = files.filter(file => {
      const item = lstatSync(file, { throwIfNoEntry: false });
      if (!item) return false;
      if (!item.isFile() || item.nlink !== 1) throw failure;
      return true;
    });
    for (const file of entries) unlinkSync(file);
    return true;
  }

  transaction<R>(work: (tx: HeadlessJournalTransaction) => R, withRecovery = false): R {
    const { root, journal, binding } = this.authority;
    if (filesystemJournalPath(root, journal) !== journal) {
      throw new McpError(BaseErrorCode.CONFLICT, "The headless operation journal path changed.");
    }
    mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 });
    if (filesystemJournalPath(root, journal) !== journal) {
      throw new McpError(BaseErrorCode.CONFLICT, "The headless operation journal path changed.");
    }
    try {
      const current = lstatSync(journal);
      if (!current.isFile() || current.nlink !== 1) {
        throw new McpError(BaseErrorCode.CONFLICT, "The headless operation journal is not an ordinary file.");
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
        const invalidRecoveryPath = () => new McpError(BaseErrorCode.CONFLICT, "The private before-write journal path changed or is not private.");
        if (filesystemJournalPath(root, requested) !== requested) throw invalidRecoveryPath();
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (filesystemJournalPath(root, requested) !== requested
          || (process.platform !== "win32" && (lstatSync(directory).mode & 0o077) !== 0)) throw invalidRecoveryPath();
        const entry = lstatSync(requested, { throwIfNoEntry: false });
        if (entry && (!entry.isFile() || entry.nlink !== 1
          || (process.platform !== "win32" && (entry.mode & 0o077) !== 0))) throw invalidRecoveryPath();
        if (!entry) closeSync(openSync(requested, "wx", 0o600));
        // SQLite atomically commits across attached databases in rollback-journal mode.
        db.prepare("ATTACH DATABASE ? AS recovery").run(requested);
        if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete"
          || db.prepare("PRAGMA recovery.journal_mode").get()?.journal_mode !== "delete") {
          throw new McpError(BaseErrorCode.CONFLICT, "Headless recovery requires SQLite rollback-journal mode.");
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
        CREATE INDEX IF NOT EXISTS idx_headless_file_phase ON headless_file_operations(binding, phase);
        ${headlessWriteHistorySchema}
        ${headlessRelocationHistoryTriggers}
        `);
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
        if (((error as { errcode?: number }).errcode ?? 0) % 256 === 13) throw journalFull();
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

  pending(): string | undefined {
    return this.db.prepare("SELECT operation_id FROM headless_file_reservations WHERE binding=?")
      .get(this.binding)?.operation_id as string | undefined;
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
