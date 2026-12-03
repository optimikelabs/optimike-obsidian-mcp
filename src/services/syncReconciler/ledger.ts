import { randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { alertsLinked, citedLines, type AlertGrouping, type AlertNoteState, type AlertRow, type AlertState, type IncidentReason,
  type KnownDisappearance } from "./alerts.js";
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

/**
 * An alert episode survives a closure shorter than this (observed time): an alert that reopens, or a new alert of the
 * note that continues it, keeps the episode's start and deadlines. After a closure this long, a new episode starts.
 */
const ALERT_EPISODE_GRACE_MS = 30 * 60_000;
/** A Sync delay incident is due once one of its members' episodes lasted this long. */
export const SYNC_DELAY_STABLE_MS = 30 * 60_000;
/**
 * A line still late this long after it was first found late opens the vault's "late for more than six hours" incident;
 * its alert stays in the delay incident (no note of its own, no burst).
 */
export const SYNC_DELAY_LIMIT_MS = 6 * 3_600_000;
const LEDGER_BUSY_TIMEOUT_MS = 5_000;
const LEDGER_OPEN_RETRY_MS = 15_000;

/**
 * One alert of a note in a pass: its identifier, the finding its note is rendered from, its grouping (rule 1 and rule 2
 * in `alerts.ts`), and for a disappearance what the bytes proved.
 */
export type AlertInput = { alertId: string; finding: AlertRow["finding"]; grouping: AlertGrouping; provenLoss?: boolean;
  localLoss?: boolean; syncLoss?: boolean };

/** Alert rows with their episode's start (`a.*` first, so the row keeps the alert's own columns). */
const ALERT_COLUMNS = "a.*, e.started_observed_ms AS episode_started_observed_ms";
const ALERTS = "sync_reconciler_alerts a LEFT JOIN sync_reconciler_alert_episodes e ON e.episode_id = a.episode_id";

function alertRow(row: Record<string, unknown>): AlertRow {
  const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
  return {
    alertId: String(row.alert_id), path: String(row.path), kind: String(row.kind) as Finding["kind"],
    finding: JSON.parse(String(row.finding_json)) as AlertRow["finding"], state: row.state as AlertState, revision: Number(row.revision),
    createdAtMs: Number(row.created_at_ms),
    // The episode's start sets every deadline; a row an older build wrote without an episode keeps its own start.
    openedObservedMs: Number(row.episode_started_observed_ms ?? row.opened_observed_ms),
    episodeId: row.episode_id === null || row.episode_id === undefined ? null : Number(row.episode_id),
    closedAtMs: row.closed_at_ms === null ? null : Number(row.closed_at_ms), grouping: Number(row.grouping) as AlertGrouping,
    localLoss: Number(row.local_loss ?? 0) === 1, syncLoss: Number(row.sync_loss ?? 0) === 1, provenLoss: Number(row.proven_loss ?? 0) === 1,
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
  /** Statements compiled once per connection: the same SQL reuses its statement (each use runs to completion). */
  private readonly statements = new Map<string, StatementSync>();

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
      ["grouping", "INTEGER NOT NULL DEFAULT 0"], ["closed_observed_ms", "INTEGER"], ["note_receipt", "TEXT"], ["note_failures", "INTEGER NOT NULL DEFAULT 0"],
      ["note_key_seq", "INTEGER NOT NULL DEFAULT 0"], ["note_next_attempt_observed_ms", "INTEGER NOT NULL DEFAULT 0"],
      ["local_loss", "INTEGER NOT NULL DEFAULT 0"], ["sync_loss", "INTEGER NOT NULL DEFAULT 0"], ["proven_loss", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) ensureColumn(this.db, "sync_reconciler_alerts", column, `ALTER TABLE sync_reconciler_alerts ADD COLUMN ${column} ${ddl}`);
    // All states share one permanent paging key. Legacy rows keep their insertion order, independent of any later
    // open_seq or closed_seq. Store the key explicitly so even a SQLite VACUUM cannot change a cursor's meaning.
    ensureColumn(this.db, "sync_reconciler_alerts", "created_seq", `
      ALTER TABLE sync_reconciler_alerts ADD COLUMN created_seq INTEGER;
      UPDATE sync_reconciler_alerts SET created_seq = rowid;
      CREATE UNIQUE INDEX idx_sync_reconciler_alerts_created_seq ON sync_reconciler_alerts(created_seq);
    `);
    // An alert episode carries the start that every deadline counts from. Alerts point to it, so a new identifier for
    // the same loss (other citations, a reopening) joins the episode instead of copying its start.
    this.db.exec(`CREATE TABLE IF NOT EXISTS sync_reconciler_alert_episodes (
      episode_id INTEGER PRIMARY KEY, started_observed_ms INTEGER NOT NULL) STRICT`);
    // Each line of a note found late (rule 1), since when (observed): the six-hour bound counts per line, never per
    // episode, so a steady delay shorter than six hours never reaches it.
    this.db.exec(`CREATE TABLE IF NOT EXISTS sync_reconciler_late_lines (
      path TEXT NOT NULL, line TEXT NOT NULL, since_observed_ms INTEGER NOT NULL, PRIMARY KEY (path, line)) STRICT`);
    ensureColumn(this.db, "sync_reconciler_alerts", "episode_id", "ALTER TABLE sync_reconciler_alerts ADD COLUMN episode_id INTEGER");
    // Whether the episode ever joined the Sync delay incident: its own note is then due 30 minutes after its start.
    ensureColumn(this.db, "sync_reconciler_alert_episodes", "sync_delay",
      "ALTER TABLE sync_reconciler_alert_episodes ADD COLUMN sync_delay INTEGER NOT NULL DEFAULT 0");
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_reconciler_alerts_group ON sync_reconciler_alerts(grouping, state)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_reconciler_alerts_episode ON sync_reconciler_alerts(episode_id)`);
    this.transaction(() => {
      // The database assigns the paging key, so a process of any version that inserts an alert (one started before this
      // migration, an older build sharing the ledger) still gives it one, after every existing row.
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS sync_reconciler_alerts_created_seq AFTER INSERT ON sync_reconciler_alerts
        WHEN NEW.created_seq IS NULL BEGIN
          UPDATE sync_reconciler_alerts SET created_seq = (SELECT COALESCE(MAX(created_seq), 0) + 1 FROM sync_reconciler_alerts)
            WHERE rowid = NEW.rowid;
        END`);
      // Rows inserted without a key before the trigger existed (an older process kept running across the migration).
      const assign = this.db.prepare(`UPDATE sync_reconciler_alerts SET created_seq = (SELECT COALESCE(MAX(created_seq), 0) + 1
        FROM sync_reconciler_alerts) WHERE rowid = ?`);
      for (const row of this.db.prepare(`SELECT rowid FROM sync_reconciler_alerts WHERE created_seq IS NULL ORDER BY rowid`).all()) {
        assign.run(row.rowid as number);
      }
      for (const row of this.db.prepare(`SELECT alert_id FROM sync_reconciler_alerts WHERE episode_id IS NULL`).all()) {
        this.attachEpisode(String(row.alert_id));
      }
      // Members of a Sync delay incident recorded before episodes existed (`delay_since_observed_ms` was their mark).
      const delayMark = this.db.prepare(`PRAGMA table_info(sync_reconciler_alerts)`).all()
        .some(row => String(row.name) === "delay_since_observed_ms") ? " OR delay_since_observed_ms IS NOT NULL" : "";
      this.db.exec(`UPDATE sync_reconciler_alert_episodes SET sync_delay = 1 WHERE sync_delay = 0 AND episode_id IN
        (SELECT episode_id FROM sync_reconciler_alerts WHERE grouping IN (3, 4)${delayMark})`);
      // Cursors name the ledger that issued them: a cursor of another ledger is refused instead of resuming at its offset.
      this.db.prepare(`INSERT OR IGNORE INTO sync_reconciler_meta (key, value) VALUES ('ledger_id', ?)`).run(randomInt(1, 2 ** 47));
    });
  }

  /** An alert without an episode (migrated, or inserted by an older build) gets one from its recorded start. */
  private attachEpisode(alertId: string): number {
    const row = this.prepare(`SELECT episode_id, opened_observed_ms FROM sync_reconciler_alerts WHERE alert_id = ?`).get(alertId);
    if (row?.episode_id !== null && row?.episode_id !== undefined) return Number(row.episode_id);
    const episode = this.newEpisode(Number(row?.opened_observed_ms ?? this.observedNow()));
    this.prepare(`UPDATE sync_reconciler_alerts SET episode_id = ? WHERE alert_id = ?`).run(episode, alertId);
    return episode;
  }

  private newEpisode(startedObservedMs: number): number {
    return Number(this.prepare(`INSERT INTO sync_reconciler_alert_episodes (started_observed_ms) VALUES (?)`).run(startedObservedMs).lastInsertRowid);
  }

  private episodeStart(episode: number): number {
    return Number(this.prepare(`SELECT started_observed_ms FROM sync_reconciler_alert_episodes WHERE episode_id = ?`).get(episode)!.started_observed_ms);
  }

  /** The identity of this ledger, carried by alert cursors. */
  ledgerId(): number {
    return Number(this.prepare(`SELECT value FROM sync_reconciler_meta WHERE key = 'ledger_id'`).get()!.value);
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql));
    return statement;
  }

  /**
   * The alerts a note has now (from its open proposal). A new identifier is inserted open; a closed one seen again is
   * reopened (one revision more); an open alert of the note no longer seen is closed. Deadlines follow the alert's
   * episode, never its identifier (see `assignEpisodes`); a disappearance (grouping 5) has its own episode, kept while it
   * is open or reopens within 30 observed minutes. The grouping is rule 1's verdict (late: 3), never decided here. What
   * the bytes proved about a disappearance (`provenLoss`, `localLoss`, `syncLoss`) stays recorded while its row lives:
   * a real loss stays one. Returns the identifiers opened.
   */
  syncAlerts(notePath: string, alerts: AlertInput[], nowMs: number): string[] {
    const opened: string[] = [];
    this.transaction(() => {
      const observed = this.observedNow();
      const keepIds = new Set(alerts.map(a => a.alertId));
      const rows = new Map(alerts.map(({ alertId }) => [alertId, this.prepare(`SELECT state, note_state, closed_observed_ms,
        grouping, episode_id FROM sync_reconciler_alerts WHERE alert_id = ?`).get(alertId)]));
      const episodes = this.assignEpisodes(notePath, alerts.filter(a => a.grouping !== 5), rows, observed);
      for (const a of alerts) if (a.grouping === 5) episodes.set(a.alertId, this.ownEpisode(a.alertId, rows.get(a.alertId), observed));
      for (const { alertId, finding, grouping, provenLoss, localLoss, syncLoss } of alerts) {
        const row = rows.get(alertId);
        const episode = episodes.get(alertId)!;
        const start = this.episodeStart(episode);
        const [proven, local, sync] = [provenLoss, localLoss, syncLoss].map(flag => flag ? 1 : 0);
        if (row && row.grouping !== grouping) {
          this.prepare(`UPDATE sync_reconciler_alerts SET grouping = ?,
            finding_json = CASE WHEN note_attempts = 0 THEN ? ELSE finding_json END WHERE alert_id = ?`)
            .run(grouping, JSON.stringify(finding), alertId);
        }
        if (row) {
          // Only a flag that rises is written: a pass that proves nothing new leaves the ledger untouched.
          this.prepare(`UPDATE sync_reconciler_alerts SET proven_loss = MAX(proven_loss, ?), local_loss = MAX(local_loss, ?),
            sync_loss = MAX(sync_loss, ?) WHERE alert_id = ? AND (proven_loss < ? OR local_loss < ? OR sync_loss < ?)`)
            .run(proven, local, sync, alertId, proven, local, sync);
        }
        if (!row) {
          // opened_observed_ms mirrors the episode's start for older builds reading the same ledger.
          this.prepare(`INSERT INTO sync_reconciler_alerts (alert_id, path, kind, finding_json, state, created_at_ms, opened_observed_ms,
            grouping, local_loss, sync_loss, proven_loss, episode_id) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`)
            .run(alertId, notePath, finding.kind, JSON.stringify(finding), nowMs, start, grouping, local, sync, proven, episode);
          opened.push(alertId);
        } else if (row.state === "closed") {
          // A note a person deleted counted as handled; the loss is back: a new note, under a new key (the old one committed).
          const renew = row.note_state === "gone";
          this.prepare(`UPDATE sync_reconciler_alerts SET state = 'open', revision = revision + 1, closed_at_ms = NULL,
            closed_observed_ms = NULL, opened_observed_ms = ?, episode_id = ?
            ${renew ? ", note_state = 'none', note_revision = -1, note_path = NULL, note_key_seq = note_key_seq + 1, note_failures = 0, note_next_attempt_observed_ms = 0" : ""}
            WHERE alert_id = ?`).run(start, episode, alertId);
          opened.push(alertId);
        } else if (Number(row.episode_id) !== episode) {
          this.prepare(`UPDATE sync_reconciler_alerts SET episode_id = ?, opened_observed_ms = ? WHERE alert_id = ?`).run(episode, start, alertId);
        }
        // A disappearance not yet noted takes the lines found lost with its own (its note is rendered from this finding).
        if (row && grouping === 5) {
          const json = JSON.stringify(finding);
          this.prepare(`UPDATE sync_reconciler_alerts SET finding_json = ? WHERE alert_id = ? AND note_attempts = 0 AND note_state = 'none'
            AND finding_json IS NOT ?`).run(json, alertId, json);
        }
      }
      for (const row of this.prepare(`SELECT alert_id FROM sync_reconciler_alerts WHERE path = ? AND state = 'open'`).all(notePath)) {
        if (keepIds.has(String(row.alert_id))) continue;
        this.prepare(`UPDATE sync_reconciler_alerts SET state = 'closed', revision = revision + 1, closed_at_ms = ?, closed_observed_ms = ?
          WHERE alert_id = ?`).run(nowMs, observed, row.alert_id);
      }
    });
    return opened;
  }

  /** A disappearance's own episode: kept while it is open or closed less than 30 observed minutes ago, else a new one. */
  private ownEpisode(alertId: string, row: Record<string, unknown> | undefined, observed: number): number {
    if (row && (row.state === "open" || (row.note_state !== "gone" && row.closed_observed_ms !== null && row.closed_observed_ms !== undefined &&
      observed - Number(row.closed_observed_ms) < ALERT_EPISODE_GRACE_MS))) {
      return row.episode_id === null || row.episode_id === undefined ? this.attachEpisode(alertId) : Number(row.episode_id);
    }
    return this.newEpisode(observed);
  }

  /**
   * The note's disappearances a pass may keep or reopen: open ones, and ones closed less than 30 observed minutes ago
   * (not after a person deleted the note). An open alert of an earlier build that cites lines (one row per finding) is
   * one too: its note covers those lines and stays until they are back.
   */
  knownDisappearances(notePath: string): KnownDisappearance[] {
    const observed = this.observedNow();
    return this.prepare(`SELECT alert_id, finding_json, state, note_attempts, note_state FROM sync_reconciler_alerts WHERE path = ? AND grouping IN (0, 5)
        AND (state = 'open' OR (note_state != 'gone' AND closed_observed_ms > ?)) ORDER BY created_seq, alert_id`)
      .all(notePath, observed - ALERT_EPISODE_GRACE_MS)
      .map(row => {
        const finding = JSON.parse(String(row.finding_json)) as AlertRow["finding"];
        return { alertId: String(row.alert_id), finding, lines: citedLines(finding), open: row.state === "open",
          noted: Number(row.note_attempts) > 0 || row.note_state !== "none" };
      })
      .filter(d => d.lines.length > 0);
  }

  /**
   * Episodes still alive on a note before this pass: one of its alerts is open, or closed less than 30 observed minutes
   * ago (unless a person deleted that alert's note: the loss coming back is then a new episode).
   */
  private liveEpisodes(notePath: string, observed: number): { alertId: string; finding: Finding; episode: number; start: number }[] {
    for (const row of this.prepare(`SELECT alert_id FROM sync_reconciler_alerts WHERE path = ? AND episode_id IS NULL`).all(notePath)) {
      this.attachEpisode(String(row.alert_id));
    }
    return this.prepare(`SELECT a.alert_id, a.finding_json, a.episode_id, e.started_observed_ms FROM sync_reconciler_alerts a
        JOIN sync_reconciler_alert_episodes e ON e.episode_id = a.episode_id
        WHERE a.path = ? AND a.grouping != 5 AND (a.state = 'open' OR (a.note_state != 'gone' AND a.closed_observed_ms > ?))`)
      .all(notePath, observed - ALERT_EPISODE_GRACE_MS)
      .map(row => ({ alertId: String(row.alert_id), finding: JSON.parse(String(row.finding_json)) as Finding,
        episode: Number(row.episode_id), start: Number(row.started_observed_ms) }));
  }

  /**
   * The episode of each alert of the note in this pass, the one rule every deadline relies on:
   * - an open alert stays in its episode;
   * - an alert that reopens less than 30 observed minutes after it closed continues its episode (not after a person
   *   deleted its note: the loss coming back is then a new episode);
   * - the other alerts of the pass that are linked (sharing the governed operation or a cited line, lost or revived)
   *   form one group, whatever order they come in; the group joins the earliest live episode of the note that one of
   *   them is linked to (an alert open, or closed less than 30 observed minutes ago: a part of the lines restored,
   *   other citations, another kind, a server line more), or starts one episode now.
   */
  private assignEpisodes(notePath: string, alerts: { alertId: string; finding: Finding }[],
    rows: Map<string, Record<string, unknown> | undefined>, observed: number): Map<string, number> {
    const result = new Map<string, number>();
    const pending: { alertId: string; finding: Finding }[] = [];
    for (const alert of alerts) {
      const row = rows.get(alert.alertId);
      if (row) {
        const own = row.episode_id === null || row.episode_id === undefined ? this.attachEpisode(alert.alertId) : Number(row.episode_id);
        if (row.state === "open" || (row.note_state !== "gone" && row.closed_observed_ms !== null && row.closed_observed_ms !== undefined &&
          observed - Number(row.closed_observed_ms) < ALERT_EPISODE_GRACE_MS)) {
          result.set(alert.alertId, own);
          continue;
        }
      }
      pending.push(alert);
    }
    if (!pending.length) return result;
    const live = this.liveEpisodes(notePath, observed);
    const parent = pending.map((_, i) => i);
    const root = (i: number): number => parent[i] === i ? i : (parent[i] = root(parent[i]));
    for (let i = 0; i < pending.length; i++) {
      for (let j = i + 1; j < pending.length; j++) if (alertsLinked(pending[i].finding, pending[j].finding)) parent[root(j)] = root(i);
    }
    const groups = new Map<number, { alertId: string; finding: Finding }[]>();
    pending.forEach((alert, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), alert]));
    for (const members of groups.values()) {
      const ids = new Set(members.map(m => m.alertId));
      const continued = live.filter(c => !ids.has(c.alertId) && members.some(m => alertsLinked(m.finding, c.finding)))
        .sort((a, b) => a.start - b.start || a.episode - b.episode);
      const episode = continued.length ? continued[0].episode : this.newEpisode(observed);
      for (const m of members) result.set(m.alertId, episode);
    }
    return result;
  }

  /**
   * The vault's incidents: `history_unreachable` groups failed history reads with no cited lines or operation,
   * `sync_delayed` groups losses explained by a late upload. Each is open while it has open members. An incident that
   * closed less than 30 observed minutes ago reopens instead: same identifier, same episode, same deadline. Its list of
   * notes is kept up to date until the first write attempt, so a retry renders the same bytes.
   */
  syncIncident(nowMs: number, identify: (startedAtMs: number, collision: number) => string,
    reason: IncidentReason = "history_unreachable"): AlertRow | undefined {
    return this.transaction(() => {
      const observed = this.observedNow();
      const [memberGrouping, grouping] = reason === "sync_delayed" ? [3, 4] : reason === "sync_delay_exceeded" ? [3, 6] : [1, 2];
      // The six-hour incident holds the notes with a delay member and a line late for six observed hours or more.
      const members = reason === "sync_delay_exceeded"
        ? this.prepare(`SELECT DISTINCT l.path FROM sync_reconciler_late_lines l WHERE l.since_observed_ms <= ? AND EXISTS (
            SELECT 1 FROM sync_reconciler_alerts a WHERE a.path = l.path AND a.grouping = ? AND a.state = 'open') ORDER BY l.path`)
          .all(observed - SYNC_DELAY_LIMIT_MS, memberGrouping)
        : this.prepare(`SELECT path FROM sync_reconciler_alerts WHERE grouping = ? AND state = 'open' ORDER BY path`).all(memberGrouping);
      const open = this.prepare(`SELECT * FROM sync_reconciler_alerts WHERE grouping = ? AND state = 'open'`).get(grouping);
      if (!members.length) {
        if (open) this.prepare(`UPDATE sync_reconciler_alerts SET state = 'closed', revision = revision + 1, closed_at_ms = ?,
          closed_observed_ms = ? WHERE alert_id = ?`).run(nowMs, observed, open.alert_id);
        return undefined;
      }
      const affected = [...new Set(members.map(m => String(m.path)))];
      const finding = { kind: "check_unverified", path: "", missingLines: [], revivedLines: [], certainty: "unknown", severity: "alert",
        reason, affected };
      let current = open;
      if (!current) {
        const recent = this.prepare(`SELECT * FROM sync_reconciler_alerts WHERE grouping = ? AND state = 'closed' AND note_state != 'gone'
          AND closed_observed_ms > ? ORDER BY closed_observed_ms DESC, created_seq DESC LIMIT 1`).get(grouping, observed - ALERT_EPISODE_GRACE_MS);
        if (recent) {
          const episode = this.attachEpisode(String(recent.alert_id));
          this.prepare(`UPDATE sync_reconciler_alerts SET state = 'open', revision = revision + 1, closed_at_ms = NULL,
            closed_observed_ms = NULL, opened_observed_ms = ? WHERE alert_id = ?`).run(this.episodeStart(episode), recent.alert_id);
          current = recent;
        }
      }
      if (!current) {
        // A wall-clock correction can repeat the opening time of a past incident.
        let collision = 0;
        let alertId = identify(nowMs, collision);
        const exists = this.prepare(`SELECT 1 FROM sync_reconciler_alerts WHERE alert_id = ?`);
        while (exists.get(alertId)) alertId = identify(nowMs, ++collision);
        this.prepare(`INSERT INTO sync_reconciler_alerts (alert_id, path, kind, finding_json, state, created_at_ms, opened_observed_ms,
          grouping, episode_id) VALUES (?, '', 'check_unverified', ?, 'open', ?, ?, ?, ?)`)
          .run(alertId, JSON.stringify(finding), nowMs, observed, grouping, this.newEpisode(observed));
        return this.alert(alertId);
      }
      if (current.note_state === "none" && Number(current.note_attempts) === 0) {
        const json = JSON.stringify(finding);
        this.prepare(`UPDATE sync_reconciler_alerts SET finding_json = ? WHERE alert_id = ? AND finding_json IS NOT ?`).run(json, current.alert_id, json);
      }
      return this.alert(String(current.alert_id));
    });
  }

  /** Delivery disabled: no Sync delay incident, no local loss shown. The alerts and past notes stay recorded. */
  clearDelayGrouping(): void {
    this.prepare(`UPDATE sync_reconciler_alerts SET grouping = CASE WHEN grouping = 3 THEN 0 ELSE grouping END, local_loss = 0
      WHERE grouping = 3 OR local_loss != 0`).run();
    this.prepare(`DELETE FROM sync_reconciler_late_lines`).run();
  }

  /** The lines of a note late now (rule 1): a line keeps the time it was first found late while it stays late. */
  syncLateLines(notePath: string, lines: ReadonlySet<string>): void {
    this.transaction(() => {
      const observed = this.observedNow();
      const kept = new Set<string>();
      for (const row of this.prepare(`SELECT line FROM sync_reconciler_late_lines WHERE path = ?`).all(notePath)) {
        if (lines.has(String(row.line))) kept.add(String(row.line));
        else this.prepare(`DELETE FROM sync_reconciler_late_lines WHERE path = ? AND line = ?`).run(notePath, row.line);
      }
      for (const line of lines) {
        if (kept.has(line)) continue;
        this.prepare(`INSERT OR IGNORE INTO sync_reconciler_late_lines (path, line, since_observed_ms) VALUES (?, ?, ?)`).run(notePath, line, observed);
      }
    });
  }

  /**
   * The notes rule 1 judges again between checks: an open Sync delay member, or an open disappearance not yet proven
   * real and without a note (its copy may now prove it).
   */
  pathsToJudge(): string[] {
    return this.prepare(`SELECT DISTINCT path FROM sync_reconciler_alerts WHERE state = 'open' AND
      (grouping = 3 OR (grouping = 5 AND proven_loss = 0 AND note_state = 'none')) ORDER BY path`).all()
      .map(row => String(row.path));
  }

  /** The lines a note's open Sync delay members cite (rule 1's fallback without a complete history). */
  delayLines(notePath: string): string[] {
    return this.prepare(`SELECT finding_json FROM sync_reconciler_alerts WHERE path = ? AND grouping = 3 AND state = 'open'`).all(notePath)
      .flatMap(row => citedLines(JSON.parse(String(row.finding_json)) as Finding));
  }

  /** The note's open alert for its last failed check, if any (kept when its alerts are judged again between checks). */
  openCheckFailure(notePath: string): Finding | undefined {
    return this.prepare(`SELECT finding_json FROM sync_reconciler_alerts WHERE path = ? AND state = 'open' ORDER BY created_seq`).all(notePath)
      .map(row => JSON.parse(String(row.finding_json)) as Finding).find(finding => finding.checkFailure !== undefined);
  }

  alerts(filter: { state?: AlertState; limit?: number } = {}): AlertRow[] {
    const rows = filter.state
      ? this.prepare(`SELECT ${ALERT_COLUMNS} FROM ${ALERTS} WHERE a.state = ? ORDER BY a.created_at_ms DESC, a.alert_id LIMIT ?`).all(filter.state, filter.limit ?? -1)
      : this.prepare(`SELECT ${ALERT_COLUMNS} FROM ${ALERTS} ORDER BY a.created_at_ms DESC, a.alert_id LIMIT ?`).all(filter.limit ?? -1);
    return rows.map(alertRow);
  }

  /**
   * One page in insertion order, applying the state filter at read time. The database assigns the next key to every
   * insertion, whatever build inserts it. Alert rows are retained, so new records always sort after existing ones.
   */
  alertsPage(filter: { state?: AlertState; after: number; limit: number }): { rows: AlertRow[]; last: number | null } {
    const rows = filter.state
      ? this.prepare(`SELECT ${ALERT_COLUMNS} FROM ${ALERTS} WHERE a.state = ? AND a.created_seq > ? ORDER BY a.created_seq LIMIT ?`)
        .all(filter.state, filter.after, filter.limit + 1)
      : this.prepare(`SELECT ${ALERT_COLUMNS} FROM ${ALERTS} WHERE a.created_seq > ? ORDER BY a.created_seq LIMIT ?`)
        .all(filter.after, filter.limit + 1);
    const page = rows.slice(0, filter.limit);
    return { rows: page.map(alertRow), last: rows.length > filter.limit ? Number(page.at(-1)!.created_seq) : null };
  }

  alert(alertId: string): AlertRow | undefined {
    const row = this.prepare(`SELECT ${ALERT_COLUMNS} FROM ${ALERTS} WHERE a.alert_id = ?`).get(alertId);
    return row ? alertRow(row) : undefined;
  }

  /**
   * Alerts whose note is behind, once their backoff is over: an open alert never written whose episode lasted
   * `stableMs` of observed time, and a written note whose alert changed state since. The deadline counts from the
   * episode's start, whatever identifier the alert has now (30 minutes at most for an episode an older build put in the
   * Sync delay incident). A real loss (a disappearance the bytes prove, rule 1) is due at once. The Sync delay incident
   * is due once a member's episode lasted 30 minutes; the six-hour incident is due as soon as it opens. Alerts grouped
   * into an incident have no note of their own. A note a person removed is not written again within the same episode.
   */
  alertsDueForNote(stableMs: number): AlertRow[] {
    const observed = this.observedNow();
    const delayDue = observed - Math.min(stableMs, SYNC_DELAY_STABLE_MS);
    return this.prepare(`SELECT ${ALERT_COLUMNS} FROM ${ALERTS} WHERE a.grouping NOT IN (1, 3) AND a.note_state != 'gone'
      AND a.note_next_attempt_observed_ms <= ? AND (
        (a.note_state IN ('open', 'closed') AND a.note_revision < a.revision) OR
        (a.note_state = 'none' AND a.state = 'open' AND (
          (a.grouping IN (0, 2, 5) AND COALESCE(e.started_observed_ms, a.opened_observed_ms) <= CASE WHEN e.sync_delay = 1 THEN ? ELSE ? END) OR
          (a.grouping = 5 AND a.proven_loss = 1) OR a.grouping = 6 OR
          (a.grouping = 4 AND EXISTS (SELECT 1 FROM sync_reconciler_alerts m JOIN sync_reconciler_alert_episodes me ON me.episode_id = m.episode_id
            WHERE m.grouping = 3 AND m.state = 'open' AND me.started_observed_ms <= ?))))
      ) ORDER BY a.created_at_ms, a.alert_id`).all(observed, delayDue, observed - stableMs, observed - SYNC_DELAY_STABLE_MS).map(alertRow);
  }

  /** The governed operation that wrote the note is committed (or the note already bore this identifier). */
  markAlertNote(alertId: string, update: { notePath: string; state: AlertNoteState; revision: number; operationId: string | null; atMs: number;
    receipt: "governed" | "existing" | null }): void {
    this.prepare(`UPDATE sync_reconciler_alerts SET note_path = ?, note_state = ?, note_revision = ?, note_operation_id = ?, note_receipt = ?,
      note_written_at_ms = ?, note_error = NULL, note_attempts = note_attempts + 1, note_failures = 0, note_next_attempt_observed_ms = 0
      WHERE alert_id = ?`).run(update.notePath, update.state, update.revision, update.operationId, update.receipt, update.atMs, alertId);
  }

  /**
   * An attempt failed. `spent`: its key ended without a commit, so the next attempt uses a new key. The next attempt
   * waits 30 s, doubling with each consecutive failure, at most 30 minutes: retried for as long as the alert needs it.
   */
  markAlertNoteFailure(alertId: string, error: string, spent: boolean): void {
    const row = this.prepare(`SELECT note_failures FROM sync_reconciler_alerts WHERE alert_id = ?`).get(alertId);
    const failures = Number(row?.note_failures ?? 0) + 1;
    const wait = Math.min(30_000 * 2 ** (failures - 1), 30 * 60_000);
    this.prepare(`UPDATE sync_reconciler_alerts SET note_error = ?, note_attempts = note_attempts + 1, note_failures = ?,
      note_next_attempt_observed_ms = ?, note_key_seq = note_key_seq + ? WHERE alert_id = ?`)
      .run(error.slice(0, 300), failures, this.observedNow() + wait, spent ? 1 : 0, alertId);
  }

  recordWrite(write: LedgerWrite): void {
    const keep = (text: string | null) => (text !== null && Buffer.byteLength(text, "utf8") <= LEDGER_TEXT_LIMIT ? text : null);
    // A confirmed inscription replaces an earlier "unconfirmed" one (an intent imported too early), and an intent whose
    // operation stopped replaces one in flight; nothing else changes, and neither ever goes back.
    this.prepare(`INSERT INTO sync_reconciler_writes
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
    this.prepare(`UPDATE sync_reconciler_writes SET sync_at_ms = min(COALESCE(sync_at_ms, ?), ?) WHERE operation_id = ?`)
      .run(syncAtMs, syncAtMs, operationId);
  }

  writesFor(notePath: string): LedgerWrite[] {
    // Publication order: the rank the governed journal gave each publication before it changed the note (kept
    // through a crash and a late import); for writes recorded without one, the order of inscription. Never the clock.
    const rows = this.prepare(`SELECT rowid AS inscription, * FROM sync_reconciler_writes WHERE path = ? ORDER BY rowid`).all(notePath);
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
    const row = this.prepare(`SELECT unconfirmed, in_flight FROM sync_reconciler_writes WHERE operation_id = ?`).get(operationId);
    return row ? { unconfirmed: Number(row.unconfirmed) === 1, inFlight: Number(row.unconfirmed) === 1 && Number(row.in_flight) === 1 } : undefined;
  }

  setOperationState(operationId: string, state: OperationReconciliation["state"], checkedAtMs: number, proposalId?: string): void {
    this.prepare(`UPDATE sync_reconciler_writes SET state = ?, checked_at_ms = ?, proposal_id = ? WHERE operation_id = ?`)
      .run(state, checkedAtMs, proposalId ?? null, operationId);
  }

  operation(operationId: string): OperationReconciliation | undefined {
    const row = this.prepare(`SELECT state, checked_at_ms, proposal_id FROM sync_reconciler_writes WHERE operation_id = ?`).get(operationId);
    if (!row) return undefined;
    return {
      state: row.state as OperationReconciliation["state"],
      ...(row.checked_at_ms === null ? {} : { checkedAt: new Date(Number(row.checked_at_ms)).toISOString() }),
      ...(row.proposal_id === null ? {} : { proposalId: String(row.proposal_id) }),
    };
  }

  watch(notePath: string, untilMs: number, nextCheckMs: number, wallNowMs?: number): void {
    // A new surveillance records when it started, on the wall clock and on the observed clock.
    this.prepare(`INSERT INTO sync_reconciler_watch (path, until_ms, next_check_ms, step, wall_start_ms, observed_start_ms) VALUES (?, ?, ?, 0, ?, ?)
      ON CONFLICT(path) DO UPDATE SET until_ms = max(until_ms, excluded.until_ms), next_check_ms = min(next_check_ms, excluded.next_check_ms), step = 0`)
      .run(notePath, untilMs, nextCheckMs, wallNowMs ?? null, wallNowMs === undefined ? null : this.observedNow());
  }

  /** The observed clock (ms): elapsed time the reconciler saw pass, never advanced by a clock jump. */
  observedNow(): number {
    const row = this.prepare(`SELECT value FROM sync_reconciler_meta WHERE key = 'observed_ms'`).get();
    return row ? Number(row.value) : 0;
  }

  /**
   * Advance the observed clock by one process's step, already bounded by its own clocks, and never by more than the
   * wall time since any process sharing this ledger last advanced it: two servers on one ledger do not add their steps.
   */
  advanceObservedShared(stepMs: number, wallMs: number): number {
    const inTransaction = (this.db as { isTransaction?: boolean }).isTransaction === true;
    const advance = () => {
      const last = this.prepare(`SELECT value FROM sync_reconciler_meta WHERE key = 'observed_wall_ms'`).get();
      const step = last ? Math.min(stepMs, wallMs - Number(last.value)) : stepMs;
      this.prepare(`INSERT INTO sync_reconciler_meta (key, value) VALUES ('observed_wall_ms', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(Math.floor(wallMs));
      return step > 0 ? this.advanceObserved(step) : this.observedNow();
    };
    return inTransaction ? advance() : this.transaction(advance);
  }

  /**
   * A process's first pass: a shared wall reading ahead of this process's wall clock (the clock moved back while no
   * process ran) is brought back to it, so the next step of this process is not lost.
   */
  settleObservedWall(wallMs: number): void {
    this.prepare(`UPDATE sync_reconciler_meta SET value = ? WHERE key = 'observed_wall_ms' AND value > ?`)
      .run(Math.floor(wallMs), Math.floor(wallMs));
  }

  /** Advance the observed clock by an elapsed time already bounded by the caller. */
  advanceObserved(deltaMs: number): number {
    this.prepare(`INSERT INTO sync_reconciler_meta (key, value) VALUES ('observed_ms', ?)
      ON CONFLICT(key) DO UPDATE SET value = value + excluded.value`).run(Math.max(0, Math.floor(deltaMs)));
    return this.observedNow();
  }

  watched(): WatchRow[] {
    return this.prepare(`SELECT * FROM sync_reconciler_watch ORDER BY next_check_ms`).all().map(row => ({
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
    this.prepare(`UPDATE sync_reconciler_watch SET next_check_ms = ?, step = ?, last_checked_ms = ?, last_head_uid = ?,
      last_head_sha256 = ?, last_local_stamp = ?, last_error = ?, retry_spent = COALESCE(?, retry_spent),
      awaiting_upload = COALESCE(?, awaiting_upload) WHERE path = ?`)
      .run(row.nextCheckMs, row.step, row.lastCheckedMs, row.lastHeadUid, row.lastHeadSha256, row.lastLocalStamp, row.lastError,
        row.retrySpent === undefined ? null : row.retrySpent ? 1 : 0,
        row.awaitingUpload === undefined ? null : row.awaitingUpload ? 1 : 0, row.path);
  }

  /** Extend a surveillance to `untilMs` (never shortens it). */
  extendWatch(notePath: string, untilMs: number): void {
    this.prepare(`UPDATE sync_reconciler_watch SET until_ms = max(until_ms, ?) WHERE path = ?`).run(untilMs, notePath);
  }

  /**
   * Bring every watch whose last check failed (not a truncated history) due now, once per failure episode: a path that
   * fails alone is not tried again on every success elsewhere, only along its own backoff.
   */
  retryFailedChecks(nowMs: number): void {
    this.prepare(`UPDATE sync_reconciler_watch SET next_check_ms = ?, retry_spent = 1
      WHERE last_error IS NOT NULL AND last_error <> 'history_truncated' AND next_check_ms > ? AND retry_spent = 0`).run(nowMs, nowMs);
  }

  unwatch(notePath: string): void {
    this.prepare(`DELETE FROM sync_reconciler_watch WHERE path = ?`).run(notePath);
    this.prepare(`DELETE FROM sync_reconciler_late_lines WHERE path = ?`).run(notePath);
  }

  openProposal(notePath: string): ProposalRow | undefined {
    return this.proposals({ path: notePath, state: "open" })[0];
  }

  proposals(filter: { path?: string; state?: ProposalRow["state"] } = {}): ProposalRow[] {
    const rows = this.prepare(`SELECT * FROM sync_reconciler_proposals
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
    const row = this.prepare(`SELECT notified_at_ms, proposal_id FROM sync_reconciler_notices WHERE path = ?`).get(notePath);
    return row ? { notifiedAtMs: Number(row.notified_at_ms), proposalId: String(row.proposal_id) } : undefined;
  }

  recordNotice(notePath: string, atMs: number, proposalId: string): void {
    this.prepare(`INSERT OR IGNORE INTO sync_reconciler_notifications VALUES (?, ?, ?)`).run(proposalId, notePath, atMs);
    this.prepare(`INSERT INTO sync_reconciler_notices VALUES (?, ?, ?)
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
    this.prepare(`DELETE FROM sync_reconciler_proven_notices WHERE path = ?`).run(notePath);
  }

  /** Close the episodes of the proven losses a check no longer sees (restored): if lost again, they notify again. */
  keepProven(notePath: string, current: readonly string[]): void {
    const keep = new Set(current);
    for (const signature of this.provenNotified(notePath)) {
      if (!keep.has(signature)) this.prepare(`DELETE FROM sync_reconciler_proven_notices WHERE path = ? AND signature = ?`).run(notePath, signature);
    }
  }

  provenNotified(notePath: string): Set<string> {
    return new Set(this.prepare(`SELECT signature FROM sync_reconciler_proven_notices WHERE path = ?`).all(notePath)
      .map(row => String(row.signature)));
  }

  recordProven(notePath: string, signatures: readonly string[], atMs: number): void {
    const insert = this.prepare(`INSERT OR IGNORE INTO sync_reconciler_proven_notices VALUES (?, ?, ?)`);
    for (const signature of signatures) insert.run(notePath, signature, atMs);
  }

  notifiedProposals(): Set<string> {
    return new Set(this.prepare(`SELECT proposal_id FROM sync_reconciler_notifications UNION SELECT proposal_id FROM sync_reconciler_notices`)
      .all().map(row => String(row.proposal_id)));
  }

  insertProposal(row: ProposalRow): void {
    this.prepare(`INSERT INTO sync_reconciler_proposals
      (id, path, head_uid, head_sha256, status, state, text, findings_json, created_at_ms, updated_at_ms, observed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.path, row.headUid, row.headSha256, row.status, row.state, row.text, JSON.stringify(row.findings), row.createdAtMs, row.updatedAtMs,
        this.observedNow());
  }

  settleProposals(notePath: string, state: "superseded" | "cleared", nowMs: number): void {
    this.prepare(`UPDATE sync_reconciler_proposals SET state = ?, updated_at_ms = ?, observed_at_ms = ? WHERE path = ? AND state = 'open'`)
      .run(state, nowMs, this.observedNow(), notePath);
  }

  counts(): { watchedPaths: number; openProposals: number; openConflicts: number; openUnverified: number; trackedWrites: number;
    openAlerts: number; alertNotesWritten: number } {
    const one = (sql: string) => Number(this.prepare(sql).get()!.n);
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
    this.prepare(`DELETE FROM sync_reconciler_writes WHERE committed_at_ms < ? AND path NOT IN (SELECT path FROM sync_reconciler_watch)`)
      .run(olderThanMs);
    this.prepare(`DELETE FROM sync_reconciler_proposals WHERE state <> 'open' AND updated_at_ms < ?
      AND (? IS NULL OR observed_at_ms IS NULL OR observed_at_ms < ?)`)
      .run(olderThanMs, retainedObservedMs ?? null, this.observedNow() - (retainedObservedMs ?? 0));
    this.prepare(`DELETE FROM sync_reconciler_proven_notices WHERE notified_at_ms < ?`).run(olderThanMs);
  }
}
