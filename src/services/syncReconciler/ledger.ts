import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AlertGrouping, AlertNoteState, AlertRow, AlertState, IncidentReason } from "./alerts.js";
import type { Finding, LedgerWrite, RepairProposal } from "./detect.js";

/**
 * Largest note body kept (above the 5 MiB Sync accepts for a note). A larger write keeps its hashes only, and
 * every check of that note then reports it as not verified (`ledger_body_missing`), never as checked.
 */
export const LEDGER_TEXT_LIMIT = 8 * 1024 * 1024;

export type WatchRow = {
  path: string;
  untilMs: number;
  nextCheckMs: number;
  step: number;
  lastCheckedMs: number | null;
  lastHeadUid: number | null;
  lastHeadSha256: string | null;
  lastLocalStamp: string | null;
  lastError: string | null;
  /** The one early retry a successful check elsewhere may give a failing path, spent until the path succeeds again
   * (left unchanged by an update that does not set it). */
  retrySpent?: boolean;
  /** Wall time and observed time when the surveillance started (null for a surveillance older than the observed clock). */
  wallStartMs?: number | null;
  observedStartMs?: number | null;
  /** The last complete check still waited for an upload of a write: the surveillance ends only through a last check. */
  awaitingUpload?: boolean;
};

export type ProposalRow = {
  id: string;
  path: string;
  headUid: number;
  headSha256: string | null;
  status: RepairProposal["status"];
  state: "open" | "superseded" | "cleared";
  text: string;
  findings: Finding[];
  createdAtMs: number;
  updatedAtMs: number;
};

export type OperationReconciliation = {
  state: "awaiting_upload" | "uploaded" | "overwritten" | "never_published" | "content_missing";
  checkedAt?: string;
  proposalId?: string;
};

/**
 * Add a column if it is missing, safely when several processes open the same database at once: the column is read
 * again inside an immediate transaction (which serializes the migrations), and a column another process added
 * first counts as success.
 */
function ensureColumn(db: DatabaseSync, table: string, column: string, sql: string): void {
  const present = () => db.prepare(`PRAGMA table_info(${table})`).all().some(row => String(row.name) === column);
  if (present()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!present()) {
      try { db.exec(sql); } catch (error) {
        if (!/duplicate column name/iu.test(String((error as Error)?.message ?? error))) throw error;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const ALERT_REOPEN_GRACE_MS = 30 * 60_000;
const SYNC_DELAY_STABLE_MS = 30 * 60_000;
const SYNC_DELAY_LIMIT_MS = 6 * 3_600_000;
const LEDGER_BUSY_TIMEOUT_MS = 5_000;
const LEDGER_OPEN_RETRY_MS = 15_000;

function alertRow(row: Record<string, unknown>): AlertRow {
  const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
  return {
    alertId: String(row.alert_id), path: String(row.path), kind: String(row.kind) as Finding["kind"],
    finding: JSON.parse(String(row.finding_json)) as AlertRow["finding"], state: row.state as AlertState, revision: Number(row.revision),
    createdAtMs: Number(row.created_at_ms), openedObservedMs: Number(row.opened_observed_ms),
    closedAtMs: row.closed_at_ms === null ? null : Number(row.closed_at_ms), grouping: Number(row.grouping) as AlertGrouping, localLoss: row.local_loss === 1,
    notePath: text(row.note_path), noteState: row.note_state as AlertNoteState,
    noteRevision: Number(row.note_revision), noteOperationId: text(row.note_operation_id),
    noteReceipt: text(row.note_receipt) as AlertRow["noteReceipt"],
    noteWrittenAtMs: row.note_written_at_ms === null ? null : Number(row.note_written_at_ms),
    noteError: text(row.note_error), noteAttempts: Number(row.note_attempts), noteFailures: Number(row.note_failures),
    noteKeySeq: Number(row.note_key_seq), noteNextAttemptObservedMs: Number(row.note_next_attempt_observed_ms),
  };
}

/** A lock held by another connection or process (SQLITE_BUSY, SQLITE_LOCKED). */
function busySqlite(error: unknown): boolean {
  const e = error as { errcode?: number; message?: string } | undefined;
  const code = (e?.errcode ?? 0) & 0xff;
  return code === 5 || code === 6 || /database is locked|database table is locked|SQLITE_BUSY/iu.test(String(e?.message ?? error));
}

const pause = new Int32Array(new SharedArrayBuffer(4));
function waitFor(milliseconds: number): void {
  Atomics.wait(pause, 0, 0, milliseconds);
}

/** Private reconciler state, stored next to the governed journal (outside the vault). */
export class SyncReconcilerLedger {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    // Every statement of this connection waits for another process's lock (up to 5 s) instead of failing at once.
    this.db.exec(`PRAGMA busy_timeout = ${LEDGER_BUSY_TIMEOUT_MS}`);
    // Opening, switching to WAL and migrating can still meet another process's lock (several processes opening one
    // database at once): retried within a bounded delay; beyond it, a clear error. The migration is transactional.
    const deadline = Date.now() + LEDGER_OPEN_RETRY_MS;
    for (;;) {
      try { this.initialize(); break; } catch (error) {
        if (!busySqlite(error) || Date.now() >= deadline) {
          this.db.close();
          throw error;
        }
        waitFor(20 + Math.floor(Math.random() * 30));
      }
    }
    for (const file of [filename, `${filename}-wal`, `${filename}-shm`]) {
      if (!existsSync(file)) continue;
      try { chmodSync(file, 0o600); } catch { /* Windows ACLs apply. */ }
    }
  }

  private initialize(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS sync_reconciler_writes (
        operation_id TEXT PRIMARY KEY, path TEXT NOT NULL, before_sha256 TEXT NOT NULL, after_sha256 TEXT NOT NULL,
        before_text TEXT, after_text TEXT, committed_at_ms INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'awaiting_upload', checked_at_ms INTEGER, proposal_id TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_sync_reconciler_writes_path ON sync_reconciler_writes(path, committed_at_ms);
      CREATE TABLE IF NOT EXISTS sync_reconciler_watch (
        path TEXT PRIMARY KEY, until_ms INTEGER NOT NULL, next_check_ms INTEGER NOT NULL, step INTEGER NOT NULL,
        last_checked_ms INTEGER, last_head_uid INTEGER, last_head_sha256 TEXT, last_local_stamp TEXT, last_error TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_reconciler_proposals (
        id TEXT PRIMARY KEY, path TEXT NOT NULL, head_uid INTEGER NOT NULL, head_sha256 TEXT,
        status TEXT NOT NULL, state TEXT NOT NULL, text TEXT NOT NULL, findings_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_sync_reconciler_proposals_open ON sync_reconciler_proposals(state, path);
      CREATE TABLE IF NOT EXISTS sync_reconciler_notices (
        path TEXT PRIMARY KEY, notified_at_ms INTEGER NOT NULL, proposal_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_reconciler_proven_notices (
        path TEXT NOT NULL, signature TEXT NOT NULL, notified_at_ms INTEGER NOT NULL, PRIMARY KEY (path, signature)
      ) STRICT;
    `);
    // The publication rank given by the governed journal before the note changed, and whether that publication
    // was confirmed (a crash between intent and confirmation leaves it unconfirmed).
    ensureColumn(this.db, "sync_reconciler_writes", "publication_rank", "ALTER TABLE sync_reconciler_writes ADD COLUMN publication_rank INTEGER");
    ensureColumn(this.db, "sync_reconciler_writes", "unconfirmed", "ALTER TABLE sync_reconciler_writes ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0");
    // An unconfirmed intent whose writing operation is still alive: watched, silent until its bytes show it published (they never confirm it).
    ensureColumn(this.db, "sync_reconciler_writes", "in_flight", "ALTER TABLE sync_reconciler_writes ADD COLUMN in_flight INTEGER NOT NULL DEFAULT 0");
    // The commit time on Sync's clock as estimated at inscription, and the observed time of the inscription.
    ensureColumn(this.db, "sync_reconciler_writes", "sync_at_ms", "ALTER TABLE sync_reconciler_writes ADD COLUMN sync_at_ms INTEGER");
    ensureColumn(this.db, "sync_reconciler_writes", "seen_observed_ms", "ALTER TABLE sync_reconciler_writes ADD COLUMN seen_observed_ms INTEGER");
    ensureColumn(this.db, "sync_reconciler_watch", "retry_spent", "ALTER TABLE sync_reconciler_watch ADD COLUMN retry_spent INTEGER NOT NULL DEFAULT 0");
    ensureColumn(this.db, "sync_reconciler_watch", "wall_start_ms", "ALTER TABLE sync_reconciler_watch ADD COLUMN wall_start_ms INTEGER");
    ensureColumn(this.db, "sync_reconciler_watch", "observed_start_ms", "ALTER TABLE sync_reconciler_watch ADD COLUMN observed_start_ms INTEGER");
    ensureColumn(this.db, "sync_reconciler_watch", "awaiting_upload", "ALTER TABLE sync_reconciler_watch ADD COLUMN awaiting_upload INTEGER NOT NULL DEFAULT 0");
    // The observed time of a proposal's last change: pruning needs both clocks to call it old.
    ensureColumn(this.db, "sync_reconciler_proposals", "observed_at_ms", "ALTER TABLE sync_reconciler_proposals ADD COLUMN observed_at_ms INTEGER");
    // Observed time: the elapsed time the reconciler saw pass, on both clocks, across restarts (downtime not counted).
    this.db.exec(`CREATE TABLE IF NOT EXISTS sync_reconciler_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT`);
    // Every notification, by proposal (the notice table keeps only the last one of a note).
    this.db.exec(`CREATE TABLE IF NOT EXISTS sync_reconciler_notifications (
      proposal_id TEXT NOT NULL, path TEXT NOT NULL, notified_at_ms INTEGER NOT NULL, PRIMARY KEY (proposal_id, notified_at_ms)) STRICT`);
    // Earlier builds marked young intents whose bytes Sync showed elsewhere, to guard a confirmation by bytes; bytes
    // never confirm now, so the table is dead (the ambiguity column they added to the writes stays, unread). A write those
    // builds confirmed on equal bytes stays confirmed: the ledger never recorded how a write was confirmed.
    this.db.exec(`DROP TABLE IF EXISTS sync_reconciler_ambiguous_intents`);
    // One row per alert identifier: the same alert seen again never adds a row. The note columns record its delivery.
    this.db.exec(`CREATE TABLE IF NOT EXISTS sync_reconciler_alerts (
      alert_id TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, finding_json TEXT NOT NULL,
      state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, opened_observed_ms INTEGER NOT NULL,
      closed_at_ms INTEGER, note_path TEXT, note_state TEXT NOT NULL DEFAULT 'none', note_revision INTEGER NOT NULL DEFAULT -1,
      note_operation_id TEXT, note_written_at_ms INTEGER, note_error TEXT, note_attempts INTEGER NOT NULL DEFAULT 0
    ) STRICT`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_reconciler_alerts_path ON sync_reconciler_alerts(path, state)`);
    for (const [column, ddl] of [
      ["grouping", "INTEGER NOT NULL DEFAULT 0"], ["closed_observed_ms", "INTEGER"],
      ["local_loss", "INTEGER NOT NULL DEFAULT 0"], ["delay_since_observed_ms", "INTEGER"], ["note_receipt", "TEXT"], ["note_failures", "INTEGER NOT NULL DEFAULT 0"],
      ["note_key_seq", "INTEGER NOT NULL DEFAULT 0"], ["note_next_attempt_observed_ms", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) ensureColumn(this.db, "sync_reconciler_alerts", column, `ALTER TABLE sync_reconciler_alerts ADD COLUMN ${column} ${ddl}`);
    // Paging keys: `open_seq` grows each time an alert opens (or reopens), `closed_seq` each time one closes. A walk by
    // one of them is stable: alerts that open or close meanwhile take new, larger keys, and never move an alert already
    // behind the cursor nor hide one ahead of it.
    ensureColumn(this.db, "sync_reconciler_alerts", "open_seq", "ALTER TABLE sync_reconciler_alerts ADD COLUMN open_seq INTEGER");
    ensureColumn(this.db, "sync_reconciler_alerts", "closed_seq", "ALTER TABLE sync_reconciler_alerts ADD COLUMN closed_seq INTEGER");
    this.db.exec(`UPDATE sync_reconciler_alerts SET open_seq = rowid WHERE open_seq IS NULL`);
    this.db.exec(`UPDATE sync_reconciler_alerts SET closed_seq = rowid WHERE closed_seq IS NULL AND state = 'closed'`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_reconciler_alerts_group ON sync_reconciler_alerts(grouping, state)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_reconciler_alerts_open_seq ON sync_reconciler_alerts(open_seq)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_reconciler_alerts_closed_seq ON sync_reconciler_alerts(closed_seq)`);
  }

  close(): void { this.db.close(); }

  /**
   * The alerts a note has now (from its open proposal). A new identifier is inserted open; a closed one seen again is
   * reopened (one revision more); an open alert of the note no longer seen is closed. The delay before a note follows
   * the loss episode, not the identifier: an alert that replaces, in the same pass, an alert of the note sharing its
   * governed operation or some of its lost lines (a part of the lines restored) keeps that alert's start. So does
   * an unwritten individual alert that reopens within 30 observed minutes. A reopened alert whose note a person
   * deleted gets a new note (a new episode). Returns the identifiers opened.
   */
  syncAlerts(notePath: string, alerts: {
    alertId: string; finding: Finding; grouped?: boolean; delayed?: boolean; localLoss?: boolean;
  }[], nowMs: number): string[] {
    const opened: string[] = [];
    this.transaction(() => {
      const observed = this.observedNow();
      const keepIds = new Set(alerts.map(a => a.alertId));
      // Alerts of the note that this pass closes: an alert continuing one of them keeps its episode's start.
      const closing = this.db.prepare(`SELECT alert_id, finding_json, opened_observed_ms FROM sync_reconciler_alerts WHERE path = ? AND state = 'open'`)
        .all(notePath).filter(row => !keepIds.has(String(row.alert_id)))
        .map(row => ({ finding: JSON.parse(String(row.finding_json)) as Finding, opened: Number(row.opened_observed_ms) }));
      const episodeStart = (finding: Finding): number => {
        const lines = new Set(finding.missingLines);
        const continued = closing.filter(c => (finding.operationId && c.finding.operationId === finding.operationId) ||
          c.finding.missingLines.some(line => lines.has(line)));
        return Math.min(observed, ...continued.map(c => c.opened));
      };
      for (const { alertId, finding, grouped, delayed, localLoss } of alerts) {
        const start = episodeStart(finding);
        const row = this.db.prepare(`SELECT state, note_state, note_attempts, opened_observed_ms, closed_observed_ms,
          grouping, local_loss, delay_since_observed_ms FROM sync_reconciler_alerts WHERE alert_id = ?`).get(alertId);
        const resumes = !grouped && row?.state === "closed" && row.note_state === "none" && row.closed_observed_ms != null &&
          observed - Number(row.closed_observed_ms) < ALERT_REOPEN_GRACE_MS;
        const openedAt = row?.state === "open" ? Number(row.opened_observed_ms)
          : resumes ? Math.min(start, Number(row.opened_observed_ms)) : start;
        // A pending write may already have reached the vault. Keep its individual delivery and idempotency key.
        const eligible = delayed && (row === undefined || (row.note_state === "none" && row.note_attempts === 0)) &&
          observed - openedAt < SYNC_DELAY_LIMIT_MS;
        const grouping = grouped ? 1 : eligible ? 3 : 0;
        const enteringDelay = grouping === 3 && (row?.grouping !== 3 || row.state === "closed");
        const previousDelay = row?.state === "open" || resumes ? row?.delay_since_observed_ms ?? null : null;
        const delaySince = enteringDelay ? observed : previousDelay;
        const loss = localLoss ? 1 : 0;
        if (row && (row.grouping !== grouping || row.local_loss !== loss || row.delay_since_observed_ms !== delaySince)) {
          this.db.prepare(`UPDATE sync_reconciler_alerts SET grouping = ?, local_loss = ?, delay_since_observed_ms = ?,
            finding_json = CASE WHEN note_attempts = 0 AND grouping = 1 AND ? != 1 THEN ? ELSE finding_json END WHERE alert_id = ?`)
            .run(grouping, loss, delaySince, grouping, JSON.stringify(finding), alertId);
        }
        if (!row) {
          this.db.prepare(`INSERT INTO sync_reconciler_alerts (alert_id, path, kind, finding_json, state, created_at_ms,
            opened_observed_ms, grouping, local_loss, delay_since_observed_ms, open_seq)
            VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(open_seq), 0) + 1 FROM sync_reconciler_alerts))`)
            .run(alertId, notePath, finding.kind, JSON.stringify(finding), nowMs, openedAt, grouping, loss, delaySince);
          opened.push(alertId);
        } else if (row.state === "closed") {
          // A note a person deleted counted as handled; the loss is back: a new note, under a new key (the old one committed).
          const renew = row.note_state === "gone";
          this.db.prepare(`UPDATE sync_reconciler_alerts SET state = 'open', revision = revision + 1, closed_at_ms = NULL,
            closed_observed_ms = NULL, opened_observed_ms = ?,
            open_seq = (SELECT COALESCE(MAX(open_seq), 0) + 1 FROM sync_reconciler_alerts)
            ${renew ? ", note_state = 'none', note_revision = -1, note_path = NULL, note_key_seq = note_key_seq + 1, note_failures = 0, note_next_attempt_observed_ms = 0" : ""}
            WHERE alert_id = ?`).run(openedAt, alertId);
          opened.push(alertId);
        }
      }
      for (const row of this.db.prepare(`SELECT alert_id FROM sync_reconciler_alerts WHERE path = ? AND state = 'open'`).all(notePath)) {
        if (keepIds.has(String(row.alert_id))) continue;
        this.db.prepare(`UPDATE sync_reconciler_alerts SET state = 'closed', revision = revision + 1, closed_at_ms = ?, closed_observed_ms = ?,
          closed_seq = (SELECT COALESCE(MAX(closed_seq), 0) + 1 FROM sync_reconciler_alerts) WHERE alert_id = ?`).run(nowMs, observed, row.alert_id);
      }
    });
    return opened;
  }

  /**
   * Each incident is open while it has active members. Its affected paths are updated until the first write attempt,
   * so a retry renders the same bytes.
   */
  syncIncident(nowMs: number, identify: (startedAtMs: number, collision: number) => string,
    reason: IncidentReason = "history_unreachable"): AlertRow | undefined {
    return this.transaction(() => {
      const delayed = reason === "sync_delayed";
      const grouping = delayed ? 4 : 2;
      if (delayed) this.db.prepare(`UPDATE sync_reconciler_alerts SET grouping = 0 WHERE grouping = 3 AND state = 'open'
        AND opened_observed_ms <= ?`).run(this.observedNow() - SYNC_DELAY_LIMIT_MS);
      const members = this.db.prepare(`SELECT path FROM sync_reconciler_alerts WHERE grouping = ? AND state = 'open'
        ORDER BY path`).all(delayed ? 3 : 1);
      const open = this.db.prepare(`SELECT * FROM sync_reconciler_alerts WHERE grouping = ? AND state = 'open'`).get(grouping);
      if (!members.length) {
        if (open) this.db.prepare(`UPDATE sync_reconciler_alerts SET state = 'closed', revision = revision + 1, closed_at_ms = ?,
          closed_seq = (SELECT COALESCE(MAX(closed_seq), 0) + 1 FROM sync_reconciler_alerts) WHERE alert_id = ?`).run(nowMs, open.alert_id);
        return undefined;
      }
      const affected = [...new Set(members.map(m => String(m.path)))];
      const finding = { kind: "check_unverified", path: "", missingLines: [], revivedLines: [], certainty: "unknown", severity: "alert",
        reason, affected };
      if (!open) {
        // A wall-clock correction can repeat the opening time of a past incident.
        let collision = 0;
        let alertId = identify(nowMs, collision);
        const exists = this.db.prepare(`SELECT 1 FROM sync_reconciler_alerts WHERE alert_id = ?`);
        while (exists.get(alertId)) alertId = identify(nowMs, ++collision);
        this.db.prepare(`INSERT INTO sync_reconciler_alerts (alert_id, path, kind, finding_json, state, created_at_ms, opened_observed_ms, grouping, open_seq)
          VALUES (?, '', 'check_unverified', ?, 'open', ?, ?, ?, (SELECT COALESCE(MAX(open_seq), 0) + 1 FROM sync_reconciler_alerts))`).run(
          alertId, JSON.stringify(finding), nowMs, this.observedNow(), grouping);
        return this.alert(alertId);
      }
      if (open.note_state === "none" && Number(open.note_attempts) === 0) {
        this.db.prepare(`UPDATE sync_reconciler_alerts SET finding_json = ? WHERE alert_id = ?`).run(JSON.stringify(finding), open.alert_id);
      }
      return this.alert(String(open.alert_id));
    });
  }

  /** Clear presentation metadata when delivery is disabled; the original alerts and past notes remain recorded. */
  clearDelayGrouping(): void {
    this.db.prepare(`UPDATE sync_reconciler_alerts SET grouping = CASE WHEN grouping = 3 THEN 0 ELSE grouping END,
      local_loss = 0, delay_since_observed_ms = NULL
      WHERE grouping = 3 OR local_loss != 0 OR delay_since_observed_ms IS NOT NULL`).run();
  }

  delayMembers(): AlertRow[] {
    return this.db.prepare(`SELECT * FROM sync_reconciler_alerts WHERE grouping = 3 AND state = 'open' ORDER BY path`)
      .all().map(alertRow);
  }

  /** Revalidate a grouped alert between history reads. Leaving never resets its episode start. */
  releaseDelay(alertId: string, localLoss: boolean): void {
    this.db.prepare(`UPDATE sync_reconciler_alerts SET grouping = 0, local_loss = ?
      WHERE alert_id = ? AND grouping = 3 AND state = 'open'`).run(localLoss ? 1 : 0, alertId);
  }

  alerts(filter: { state?: AlertState; limit?: number } = {}): AlertRow[] {
    const rows = filter.state
      ? this.db.prepare(`SELECT * FROM sync_reconciler_alerts WHERE state = ? ORDER BY created_at_ms DESC, alert_id LIMIT ?`).all(filter.state, filter.limit ?? -1)
      : this.db.prepare(`SELECT * FROM sync_reconciler_alerts ORDER BY created_at_ms DESC, alert_id LIMIT ?`).all(filter.limit ?? -1);
    return rows.map(alertRow);
  }

  /**
   * One page of alerts after a paging key: open ones by `open_seq`, closed ones by `closed_seq`, all of them by
   * `open_seq`. Returns the page and the key of its last row, or null when nothing follows.
   */
  alertsPage(filter: { state?: AlertState; after: number; limit: number }): { rows: AlertRow[]; last: number | null } {
    const key = filter.state === "closed" ? "closed_seq" : "open_seq";
    const rows = filter.state
      ? this.db.prepare(`SELECT *, ${key} AS page_key FROM sync_reconciler_alerts WHERE state = ? AND ${key} > ? ORDER BY ${key} LIMIT ?`)
        .all(filter.state, filter.after, filter.limit + 1)
      : this.db.prepare(`SELECT *, ${key} AS page_key FROM sync_reconciler_alerts WHERE ${key} > ? ORDER BY ${key} LIMIT ?`)
        .all(filter.after, filter.limit + 1);
    const page = rows.slice(0, filter.limit);
    return { rows: page.map(alertRow), last: rows.length > filter.limit ? Number(page.at(-1)!.page_key) : null };
  }

  alert(alertId: string): AlertRow | undefined {
    const row = this.db.prepare(`SELECT * FROM sync_reconciler_alerts WHERE alert_id = ?`).get(alertId);
    return row ? alertRow(row) : undefined;
  }

  /**
   * Alerts whose note is behind, once their backoff is over: an open alert never written whose loss episode lasted
   * `stableMs` of observed time, and a written note whose alert changed state since. Alerts grouped into the incident
   * have no note of their own. A note a person removed is not written again within the same episode.
   */
  alertsDueForNote(stableMs: number): AlertRow[] {
    const observed = this.observedNow();
    return this.db.prepare(`SELECT * FROM sync_reconciler_alerts WHERE grouping NOT IN (1, 3) AND note_state != 'gone'
      AND note_next_attempt_observed_ms <= ? AND (
        (note_state IN ('open', 'closed') AND note_revision < revision) OR
        (note_state = 'none' AND state = 'open' AND (
          (grouping != 4 AND opened_observed_ms <= CASE WHEN delay_since_observed_ms IS NULL THEN ? ELSE ? END) OR
          (grouping = 4 AND EXISTS (SELECT 1 FROM sync_reconciler_alerts member WHERE member.grouping = 3
            AND member.state = 'open' AND member.delay_since_observed_ms <= ?))
        ))
      ) ORDER BY created_at_ms, alert_id`).all(observed, observed - stableMs,
        observed - Math.min(stableMs, SYNC_DELAY_STABLE_MS), observed - SYNC_DELAY_STABLE_MS).map(alertRow);
  }

  /** The governed operation that wrote the note is committed (or the note already bore this identifier). */
  markAlertNote(alertId: string, update: { notePath: string; state: AlertNoteState; revision: number; operationId: string | null; atMs: number;
    receipt: "governed" | "existing" | null }): void {
    this.db.prepare(`UPDATE sync_reconciler_alerts SET note_path = ?, note_state = ?, note_revision = ?, note_operation_id = ?, note_receipt = ?,
      note_written_at_ms = ?, note_error = NULL, note_attempts = note_attempts + 1, note_failures = 0, note_next_attempt_observed_ms = 0
      WHERE alert_id = ?`).run(update.notePath, update.state, update.revision, update.operationId, update.receipt, update.atMs, alertId);
  }

  /**
   * An attempt failed. `spent`: its key ended without a commit, so the next attempt uses a new key. The next attempt
   * waits 30 s, doubling with each consecutive failure, at most 30 minutes: retried for as long as the alert needs it.
   */
  markAlertNoteFailure(alertId: string, error: string, spent: boolean): void {
    const row = this.db.prepare(`SELECT note_failures FROM sync_reconciler_alerts WHERE alert_id = ?`).get(alertId);
    const failures = Number(row?.note_failures ?? 0) + 1;
    const wait = Math.min(30_000 * 2 ** (failures - 1), 30 * 60_000);
    this.db.prepare(`UPDATE sync_reconciler_alerts SET note_error = ?, note_attempts = note_attempts + 1, note_failures = ?,
      note_next_attempt_observed_ms = ?, note_key_seq = note_key_seq + ? WHERE alert_id = ?`)
      .run(error.slice(0, 300), failures, this.observedNow() + wait, spent ? 1 : 0, alertId);
  }

  recordWrite(write: LedgerWrite): void {
    const keep = (text: string | null) => (text !== null && Buffer.byteLength(text, "utf8") <= LEDGER_TEXT_LIMIT ? text : null);
    // A confirmed inscription replaces an earlier "unconfirmed" one (an intent imported too early), and an intent whose
    // operation stopped replaces one in flight; nothing else changes, and neither ever goes back.
    this.db.prepare(`INSERT INTO sync_reconciler_writes
      (operation_id, path, before_sha256, after_sha256, before_text, after_text, committed_at_ms, publication_rank, unconfirmed, in_flight,
       sync_at_ms, seen_observed_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET unconfirmed = MIN(sync_reconciler_writes.unconfirmed, excluded.unconfirmed),
        in_flight = MIN(sync_reconciler_writes.in_flight, excluded.in_flight),
        publication_rank = COALESCE(sync_reconciler_writes.publication_rank, excluded.publication_rank),
        sync_at_ms = COALESCE(sync_reconciler_writes.sync_at_ms, excluded.sync_at_ms),
        seen_observed_ms = COALESCE(sync_reconciler_writes.seen_observed_ms, excluded.seen_observed_ms)`)
      .run(write.operationId, write.path, write.beforeSha256, write.afterSha256, keep(write.beforeText), keep(write.afterText), write.committedAtMs,
        write.sequence ?? null, write.unconfirmed ? 1 : 0, write.unconfirmed && write.inFlight ? 1 : 0,
        write.syncAtMs ?? null, write.seenObservedMs ?? null);
  }

  /** Correct a write's commit time on Sync's clock (only ever earlier): Sync's own history showed it earlier. */
  correctSyncAt(operationId: string, syncAtMs: number): void {
    this.db.prepare(`UPDATE sync_reconciler_writes SET sync_at_ms = min(COALESCE(sync_at_ms, ?), ?) WHERE operation_id = ?`)
      .run(syncAtMs, syncAtMs, operationId);
  }

  writesFor(notePath: string): LedgerWrite[] {
    // Publication order: the rank the governed journal gave each publication before it changed the note (kept
    // through a crash and a late import); for writes recorded without one, the order of inscription. Never the clock.
    const rows = this.db.prepare(`SELECT rowid AS inscription, * FROM sync_reconciler_writes WHERE path = ? ORDER BY rowid`).all(notePath);
    // Entries without a rank predate ranks (migration): they come first, in inscription order. Ranked entries keep
    // their rank order, whatever the order of their inscription. A single legacy entry never reorders the others.
    const legacy = rows.filter(row => row.publication_rank === null);
    const ranked = rows.filter(row => row.publication_rank !== null).sort((a, b) => Number(a.publication_rank) - Number(b.publication_rank));
    return [...legacy, ...ranked].map((row, position) => ({
      operationId: String(row.operation_id), path: String(row.path),
      beforeSha256: String(row.before_sha256), afterSha256: String(row.after_sha256),
      beforeText: row.before_text as string | null, afterText: row.after_text as string | null,
      committedAtMs: Number(row.committed_at_ms), sequence: position + 1,
      ...(Number(row.unconfirmed) ? { unconfirmed: true } : {}),
      ...(Number(row.unconfirmed) && Number(row.in_flight) ? { inFlight: true } : {}),
      ...(row.sync_at_ms === null || row.sync_at_ms === undefined ? {} : { syncAtMs: Number(row.sync_at_ms) }),
      ...(row.seen_observed_ms === null || row.seen_observed_ms === undefined ? {} : { seenObservedMs: Number(row.seen_observed_ms) }),
    }));
  }

  /** Whether an operation is already inscribed, whether it is still unconfirmed, and whether it is still in flight. */
  known(operationId: string): { unconfirmed: boolean; inFlight: boolean } | undefined {
    const row = this.db.prepare(`SELECT unconfirmed, in_flight FROM sync_reconciler_writes WHERE operation_id = ?`).get(operationId);
    return row ? { unconfirmed: Number(row.unconfirmed) === 1, inFlight: Number(row.unconfirmed) === 1 && Number(row.in_flight) === 1 } : undefined;
  }

  setOperationState(operationId: string, state: OperationReconciliation["state"], checkedAtMs: number, proposalId?: string): void {
    this.db.prepare(`UPDATE sync_reconciler_writes SET state = ?, checked_at_ms = ?, proposal_id = ? WHERE operation_id = ?`)
      .run(state, checkedAtMs, proposalId ?? null, operationId);
  }

  operation(operationId: string): OperationReconciliation | undefined {
    const row = this.db.prepare(`SELECT state, checked_at_ms, proposal_id FROM sync_reconciler_writes WHERE operation_id = ?`).get(operationId);
    if (!row) return undefined;
    return {
      state: row.state as OperationReconciliation["state"],
      ...(row.checked_at_ms === null ? {} : { checkedAt: new Date(Number(row.checked_at_ms)).toISOString() }),
      ...(row.proposal_id === null ? {} : { proposalId: String(row.proposal_id) }),
    };
  }

  watch(notePath: string, untilMs: number, nextCheckMs: number, wallNowMs?: number): void {
    // A new surveillance records when it started, on the wall clock and on the observed clock.
    this.db.prepare(`INSERT INTO sync_reconciler_watch (path, until_ms, next_check_ms, step, wall_start_ms, observed_start_ms) VALUES (?, ?, ?, 0, ?, ?)
      ON CONFLICT(path) DO UPDATE SET until_ms = max(until_ms, excluded.until_ms), next_check_ms = min(next_check_ms, excluded.next_check_ms), step = 0`)
      .run(notePath, untilMs, nextCheckMs, wallNowMs ?? null, wallNowMs === undefined ? null : this.observedNow());
  }

  /** The observed clock (ms): elapsed time the reconciler saw pass, never advanced by a clock jump. */
  observedNow(): number {
    const row = this.db.prepare(`SELECT value FROM sync_reconciler_meta WHERE key = 'observed_ms'`).get();
    return row ? Number(row.value) : 0;
  }

  /** Advance the observed clock by an elapsed time already bounded by the caller. */
  advanceObserved(deltaMs: number): number {
    this.db.prepare(`INSERT INTO sync_reconciler_meta (key, value) VALUES ('observed_ms', ?)
      ON CONFLICT(key) DO UPDATE SET value = value + excluded.value`).run(Math.max(0, Math.floor(deltaMs)));
    return this.observedNow();
  }

  watched(): WatchRow[] {
    return this.db.prepare(`SELECT * FROM sync_reconciler_watch ORDER BY next_check_ms`).all().map(row => ({
      path: String(row.path), untilMs: Number(row.until_ms), nextCheckMs: Number(row.next_check_ms), step: Number(row.step),
      lastCheckedMs: row.last_checked_ms === null ? null : Number(row.last_checked_ms),
      lastHeadUid: row.last_head_uid === null ? null : Number(row.last_head_uid),
      lastHeadSha256: row.last_head_sha256 as string | null,
      lastLocalStamp: row.last_local_stamp as string | null,
      lastError: row.last_error as string | null,
      retrySpent: Number(row.retry_spent) === 1,
      wallStartMs: row.wall_start_ms === null || row.wall_start_ms === undefined ? null : Number(row.wall_start_ms),
      observedStartMs: row.observed_start_ms === null || row.observed_start_ms === undefined ? null : Number(row.observed_start_ms),
      awaitingUpload: Number(row.awaiting_upload) === 1,
    }));
  }

  updateWatch(row: WatchRow): void {
    this.db.prepare(`UPDATE sync_reconciler_watch SET next_check_ms = ?, step = ?, last_checked_ms = ?, last_head_uid = ?,
      last_head_sha256 = ?, last_local_stamp = ?, last_error = ?, retry_spent = COALESCE(?, retry_spent),
      awaiting_upload = COALESCE(?, awaiting_upload) WHERE path = ?`)
      .run(row.nextCheckMs, row.step, row.lastCheckedMs, row.lastHeadUid, row.lastHeadSha256, row.lastLocalStamp, row.lastError,
        row.retrySpent === undefined ? null : row.retrySpent ? 1 : 0,
        row.awaitingUpload === undefined ? null : row.awaitingUpload ? 1 : 0, row.path);
  }

  /** Extend a surveillance to `untilMs` (never shortens it). */
  extendWatch(notePath: string, untilMs: number): void {
    this.db.prepare(`UPDATE sync_reconciler_watch SET until_ms = max(until_ms, ?) WHERE path = ?`).run(untilMs, notePath);
  }

  /**
   * Bring every watch whose last check failed (not a truncated history) due now, once per failure episode: a path that
   * fails alone is not tried again on every success elsewhere, only along its own backoff.
   */
  retryFailedChecks(nowMs: number): void {
    this.db.prepare(`UPDATE sync_reconciler_watch SET next_check_ms = ?, retry_spent = 1
      WHERE last_error IS NOT NULL AND last_error <> 'history_truncated' AND next_check_ms > ? AND retry_spent = 0`).run(nowMs, nowMs);
  }

  unwatch(notePath: string): void {
    this.db.prepare(`DELETE FROM sync_reconciler_watch WHERE path = ?`).run(notePath);
  }

  openProposal(notePath: string): ProposalRow | undefined {
    return this.proposals({ path: notePath, state: "open" })[0];
  }

  proposals(filter: { path?: string; state?: ProposalRow["state"] } = {}): ProposalRow[] {
    const rows = this.db.prepare(`SELECT * FROM sync_reconciler_proposals
      WHERE (? IS NULL OR path = ?) AND (? IS NULL OR state = ?) ORDER BY created_at_ms DESC LIMIT 500`)
      .all(filter.path ?? null, filter.path ?? null, filter.state ?? null, filter.state ?? null);
    return rows.map(row => ({
      id: String(row.id), path: String(row.path), headUid: Number(row.head_uid), headSha256: row.head_sha256 as string | null,
      status: row.status as ProposalRow["status"], state: row.state as ProposalRow["state"], text: String(row.text),
      findings: JSON.parse(String(row.findings_json)) as Finding[],
      createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  /** Last notification for a note (one per note and per day). */
  notice(notePath: string): { notifiedAtMs: number; proposalId: string } | undefined {
    const row = this.db.prepare(`SELECT notified_at_ms, proposal_id FROM sync_reconciler_notices WHERE path = ?`).get(notePath);
    return row ? { notifiedAtMs: Number(row.notified_at_ms), proposalId: String(row.proposal_id) } : undefined;
  }

  recordNotice(notePath: string, atMs: number, proposalId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO sync_reconciler_notifications VALUES (?, ?, ?)`).run(proposalId, notePath, atMs);
    this.db.prepare(`INSERT INTO sync_reconciler_notices VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET notified_at_ms = excluded.notified_at_ms, proposal_id = excluded.proposal_id`).run(notePath, atMs, proposalId);
  }

  /** Proven losses of a note already notified, by signature. */
  /** Run `work` in one SQLite transaction: all of it is durable, or none of it. */
  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Close a note's loss episode: its proven losses may notify again. */
  clearProven(notePath: string): void {
    this.db.prepare(`DELETE FROM sync_reconciler_proven_notices WHERE path = ?`).run(notePath);
  }

  /** Close the episodes of the proven losses a check no longer sees (restored): if lost again, they notify again. */
  keepProven(notePath: string, current: readonly string[]): void {
    const keep = new Set(current);
    for (const signature of this.provenNotified(notePath)) {
      if (!keep.has(signature)) this.db.prepare(`DELETE FROM sync_reconciler_proven_notices WHERE path = ? AND signature = ?`).run(notePath, signature);
    }
  }

  provenNotified(notePath: string): Set<string> {
    return new Set(this.db.prepare(`SELECT signature FROM sync_reconciler_proven_notices WHERE path = ?`).all(notePath)
      .map(row => String(row.signature)));
  }

  recordProven(notePath: string, signatures: readonly string[], atMs: number): void {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO sync_reconciler_proven_notices VALUES (?, ?, ?)`);
    for (const signature of signatures) insert.run(notePath, signature, atMs);
  }

  notifiedProposals(): Set<string> {
    return new Set(this.db.prepare(`SELECT proposal_id FROM sync_reconciler_notifications UNION SELECT proposal_id FROM sync_reconciler_notices`)
      .all().map(row => String(row.proposal_id)));
  }

  insertProposal(row: ProposalRow): void {
    this.db.prepare(`INSERT INTO sync_reconciler_proposals
      (id, path, head_uid, head_sha256, status, state, text, findings_json, created_at_ms, updated_at_ms, observed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.path, row.headUid, row.headSha256, row.status, row.state, row.text, JSON.stringify(row.findings), row.createdAtMs, row.updatedAtMs,
        this.observedNow());
  }

  settleProposals(notePath: string, state: "superseded" | "cleared", nowMs: number): void {
    this.db.prepare(`UPDATE sync_reconciler_proposals SET state = ?, updated_at_ms = ?, observed_at_ms = ? WHERE path = ? AND state = 'open'`)
      .run(state, nowMs, this.observedNow(), notePath);
  }

  counts(): { watchedPaths: number; openProposals: number; openConflicts: number; openUnverified: number; trackedWrites: number;
    openAlerts: number; alertNotesWritten: number } {
    const one = (sql: string) => Number(this.db.prepare(sql).get()!.n);
    return {
      openAlerts: one(`SELECT count(*) AS n FROM sync_reconciler_alerts WHERE state = 'open'`),
      alertNotesWritten: one(`SELECT count(*) AS n FROM sync_reconciler_alerts WHERE note_state IN ('open', 'closed')`),
      watchedPaths: one(`SELECT count(*) AS n FROM sync_reconciler_watch`),
      openProposals: one(`SELECT count(*) AS n FROM sync_reconciler_proposals WHERE state = 'open' AND status = 'proposed'`),
      openConflicts: one(`SELECT count(*) AS n FROM sync_reconciler_proposals WHERE state = 'open' AND status = 'conflict'`),
      openUnverified: one(`SELECT count(*) AS n FROM sync_reconciler_proposals WHERE state = 'open' AND status = 'unverified'`),
      trackedWrites: one(`SELECT count(*) AS n FROM sync_reconciler_writes`),
    };
  }

  /**
   * Forget writes no longer watched, keeping open proposals. A settled proposal goes only when both the wall clock and
   * the observed time (`retainedObservedMs`) call it old: a wall clock that jumped never removes a recent one.
   */
  prune(olderThanMs: number, retainedObservedMs?: number): void {
    this.db.prepare(`DELETE FROM sync_reconciler_writes WHERE committed_at_ms < ? AND path NOT IN (SELECT path FROM sync_reconciler_watch)`)
      .run(olderThanMs);
    this.db.prepare(`DELETE FROM sync_reconciler_proposals WHERE state <> 'open' AND updated_at_ms < ?
      AND (? IS NULL OR observed_at_ms IS NULL OR observed_at_ms < ?)`)
      .run(olderThanMs, retainedObservedMs ?? null, this.observedNow() - (retainedObservedMs ?? 0));
    this.db.prepare(`DELETE FROM sync_reconciler_proven_notices WHERE notified_at_ms < ?`).run(olderThanMs);
  }
}
