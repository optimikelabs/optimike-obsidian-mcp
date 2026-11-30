import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import { filesystemJournalPath, type FilesystemWriteAuthority } from "./headlessWriteAuthority.js";
import { headlessRelocationHistoryTriggers, headlessWriteHistorySchema } from "./headlessWriteHistory.js";

const foldedPath = (value: string) => normalizeVaultPathIdentity(value).toLowerCase();

export type HeadlessPhase = "planned" | "applying" | "committed" | "conflict" | "rejected" | "abandoned";
export type HeadlessRow<T> = {
  id: string; key: string; phase: HeadlessPhase; payload: T; reason?: string; createdAt: string; updatedAt: string;
  postflightVerified?: boolean;
};

/** Durable admission and per-path reservations shared by local filesystem operations. */
export class HeadlessOperationJournal<T> {
  constructor(private readonly authority: Pick<FilesystemWriteAuthority, "root" | "journal" | "binding">) {}

  transaction<R>(work: (tx: HeadlessJournalTransaction<T>) => R): R {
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
      db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        BEGIN IMMEDIATE;
      `);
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
          binding TEXT NOT NULL, path TEXT NOT NULL, operation_id TEXT NOT NULL, PRIMARY KEY(binding, path)
        );
        CREATE TABLE IF NOT EXISTS headless_file_attempts (
          id TEXT PRIMARY KEY, pid INTEGER NOT NULL, token TEXT NOT NULL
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
        CREATE INDEX IF NOT EXISTS idx_headless_file_phase ON headless_file_operations(binding, phase);
        ${headlessWriteHistorySchema}
        ${headlessRelocationHistoryTriggers}
        `);
        const result = work(new HeadlessJournalTransaction<T>(db, binding));
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }
}

class HeadlessJournalTransaction<T> {
  constructor(private readonly db: DatabaseSync, private readonly binding: string) {}

  revision(): number {
    return this.db.prepare("SELECT count(*) AS revision FROM headless_file_operations WHERE binding = ? AND phase IN ('committed', 'abandoned')")
      .get(this.binding)!.revision as number;
  }

  read(value: string, byKey = false): HeadlessRow<T> | undefined {
    const row = this.db.prepare(`
      SELECT id, operation_key, phase, payload, created_at, updated_at, reason, verified FROM headless_file_operations
      LEFT JOIN headless_file_reasons USING(id)
      LEFT JOIN headless_file_postflight USING(id)
      WHERE binding = ? AND ${byKey ? "operation_key" : "id"} = ?
    `).get(this.binding, value);
    if (!row) return undefined;
    return {
      id: row.id as string, key: row.operation_key as string, phase: row.phase as HeadlessPhase,
      payload: JSON.parse(row.payload as string) as T, reason: row.reason as string | undefined,
      createdAt: row.created_at as string, updatedAt: row.updated_at as string,
      postflightVerified: row.verified === null ? undefined : row.verified === 1,
    };
  }

  insert(row: HeadlessRow<T>): HeadlessRow<T> {
    this.db.prepare("INSERT INTO headless_file_operations VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, this.binding, row.key, row.phase, JSON.stringify(row.payload), row.createdAt, row.updatedAt);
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

  active(id: string): boolean {
    const owner = this.db.prepare("SELECT pid FROM headless_file_attempts WHERE id = ?").get(id);
    if (!owner) return false;
    try { process.kill(owner.pid as number, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException)?.code !== "ESRCH"; }
  }

  beginAttempt(id: string, token: string): boolean {
    if (this.read(id)?.phase !== "applying" || this.active(id)) return false;
    this.db.prepare("INSERT OR REPLACE INTO headless_file_attempts VALUES (?, ?, ?)").run(id, process.pid, token);
    return true;
  }

  endAttempt(id: string, token: string): void {
    this.db.prepare("DELETE FROM headless_file_attempts WHERE id = ? AND token = ?").run(id, token);
  }

  ensureVaultAvailable(): void {
    // A partial move can change resolution even for disjoint paths.
    if (this.db.prepare("SELECT 1 FROM headless_file_reservations WHERE binding = ? LIMIT 1").get(this.binding)) {
      throw new McpError(BaseErrorCode.CONFLICT, "A headless file operation is pending. Reconcile or recover it before applying another plan.",
        { reasonCode: "headless_operation_pending" });
    }
  }

  claim(row: HeadlessRow<T>, paths: readonly string[]): HeadlessRow<T> {
    this.ensureVaultAvailable();
    const reserve = this.db.prepare("INSERT INTO headless_file_reservations VALUES (?, ?, ?)");
    for (const target of new Set(paths.map(foldedPath))) reserve.run(this.binding, target, row.id);
    return this.settle(row, "applying");
  }

  settle(row: HeadlessRow<T>, phase: HeadlessPhase, reason?: string): HeadlessRow<T> {
    const updatedAt = new Date().toISOString();
    const { changes } = this.db.prepare(
      "UPDATE headless_file_operations SET phase = ?, updated_at = ? WHERE binding = ? AND id = ? AND phase = ?",
    ).run(phase, updatedAt, this.binding, row.id, row.phase);
    if (changes !== 1) throw new McpError(BaseErrorCode.CONFLICT, "The headless operation changed.");
    if (reason) this.db.prepare("INSERT OR REPLACE INTO headless_file_reasons VALUES (?, ?)").run(row.id, reason);
    if (phase !== "applying") {
      this.db.prepare("DELETE FROM headless_file_reservations WHERE binding = ? AND operation_id = ?").run(this.binding, row.id);
    }
    return { ...row, phase, reason, updatedAt };
  }
}
