import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isSyncConflictPath } from "../upstreamSyncEvidence.js";
import { readdirSync } from "node:fs";
import { alertFindings, alertIdentity, alertNotePath, citedLines, classifyCitations, disappearances, groupedInIncident, incidentIdentity,
  isAlertNoteName, isAlertNoteWrite, renderAlertNote, restrictedFinding, syncHeldLines, type SyncHeld, type AlertNoteWriter, type AlertRow, type AlertState,
  type DelayEvidence, type IncidentReason, type LostCitation } from "./alerts.js";
import type { DetectionInput, Finding, HistoryVersion, LedgerWrite } from "./detect.js";
import { inlineRunner, type DetectionRunner } from "./detectRunner.js";
import type { HistorySource } from "./historyClient.js";
import { counts } from "./merge3.js";
import { normalizeText } from "./serverContent.js";
import { LEDGER_TEXT_LIMIT, SyncReconcilerLedger, type AlertInput, type OperationReconciliation, type ProposalRow,
  type WatchRow } from "./ledger.js";

export type SyncReconcilerOptions = {
  vaultRoot: string;
  ledger: SyncReconcilerLedger;
  history: HistorySource;
  /** Sync device names used by this server's own Sync client. */
  serverDevices: string[];
  /** Window during which another device may not have received a version yet. */
  deltaMs?: number;
  /** Age after which a write absent from every version counts as never published. */
  unpublishedGraceMs?: number;
  /** Delays of the checks scheduled after each write, then repeated with the last one. */
  scheduleMs?: number[];
  /** How long a written path stays watched after its last write. */
  watchMs?: number;
  /** How often local changes of watched paths are polled. */
  pollMs?: number;
  /** History older than the first tracked write minus this margin is ignored. */
  historyMarginMs?: number;
  /** Where detection runs; a worker keeps the MCP event loop free. Inline by default. */
  runner?: DetectionRunner;
  /** Minimum delay between two checks of the same note triggered by local changes. */
  minCheckIntervalMs?: number;
  /** Clock that never goes back, for the observed time of surveillances (default: `now` when given, else performance.now()). */
  monotonicNow?: () => number;
  /** Bounds of one check: newest versions kept and total bytes read. */
  maxVersions?: number;
  maxHistoryBytes?: number;
  /** Governed writes whose inscription failed, kept by the governed journal until imported. */
  pending?: PendingPublications;
  /** Separates alert identifiers of test fixtures sharing a process (production: none; the ledger is the vault's own). */
  vaultKey?: string;
  /** Writes the alert notes (none: alerts stay recorded and readable through MCP only). */
  alertWriter?: AlertNoteWriter;
  /**
   * A writer will be set after construction (`setAlertWriter`): the Sync delay incident is kept meanwhile. Without a
   * writer and without this, delivery is disabled from construction on, before anything reads the alerts.
   */
  alertWriterPending?: boolean;
  /** Observed time an alert stays open before its note is written (default 30 minutes). */
  alertStableMs?: number;
  now?: () => number;
};

/** Publications recorded by the governed journal and not yet in the reconciler's ledger. */
export type PendingPublications = {
  /** `settled`: an unconfirmed intent whose plan is settled, so no confirmation will follow. */
  list(): (LedgerWrite & { settled?: boolean })[];
  done(operationId: string): void;
};

export type SyncReconcilerStatus = {
  enabled: true;
  historyClient: ReturnType<HistorySource["state"]>;
  serverDevices: string[];
  deltaSeconds: number;
  watchedPaths: number;
  trackedWrites: number;
  openProposals: number;
  openConflicts: number;
  checks: number;
  failedChecks: number;
  truncatedChecks: number;
  /** Pending publications whose import failed (each retried on the next pass, the others still imported). */
  pendingImportErrors: number;
  /** The last import error of a publication still pending (kept until it is imported). */
  lastPendingImportError: string | null;
  lastCheckAt: string | null;
  lastError: string | null;
  /** Alerts recorded and still open; alerts whose note was written (open or closed). */
  openAlerts: number;
  alertNotesWritten: number;
  /** Where alert notes are written (null: not configured), and after how long an open alert is written. */
  alertNotes: { folder: string | null; stableMinutes: number; folderMissing?: boolean; otherEntries?: number };
  applyPolicy: "never_automatic";
};

export type CheckOutcome = {
  path: string;
  headUid: number | null;
  findings: Finding[];
  proposalId?: string;
  proposalStatus?: ProposalRow["status"];
  error?: string;
  truncated?: true;
  /** Writes of the note whose upload Sync has not shown yet (and no later write's either). */
  awaitingUpload?: LedgerWrite[];
};

// Checks back off to 30 minutes at most: a loss only Sync shows (the server's disk never receives it) is cited at most
// 30 minutes after it, with at most two history reads per hour and watched note.
const DEFAULT_SCHEDULE = [15_000, 45_000, 120_000, 300_000, 900_000, 1_800_000];
/** Longest wait before a failed check is tried again. */
const FAILED_CHECK_RETRY_MAX_MS = 30 * 60_000;
/** Longest surveillance of a write whose upload Sync never shows; then it is abandoned, and that is notified. */
const UPLOAD_WAIT_MAX_MS = 30 * 24 * 3_600_000;
/** How much earlier than an in-flight write's time an upload may be and still end "in flight" (clock tolerance): an
 * earlier version with its bytes existed before it and shows nothing. */
const UNCONFIRMED_UPLOAD_LEAD_MS = 30_000;
/** An alert is written in its note once it stayed open this long (observed time): a passing finding is never a note. */
export const ALERT_NOTE_STABLE_MS = 30 * 60_000;
/** Largest elapsed time counted between two passes: a jump of either clock never counts as more. */
const OBSERVED_STEP_MAX_MS = 3_600_000;
/** A difference between the wall and monotonic elapsed times above this is a jump of the wall clock. */
const CLOCK_JUMP_MIN_MS = 5_000;

class HistoryAccessError extends Error {}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/**
 * Watches the notes this server wrote through governed operations and reads
 * their Sync history to find overwrites in both directions. A finding produces
 * a repair proposal (three-way merge) or a conflict. Nothing is ever applied.
 */
export class SyncReconciler {
  private readonly deltaMs: number;
  private readonly graceMs: number;
  private readonly schedule: number[];
  private readonly watchMs: number;
  private readonly pollMs: number;
  private readonly marginMs: number;
  private readonly now: () => number;
  private readonly servers: Set<string>;
  private timer?: NodeJS.Timeout;
  private busy?: Promise<unknown>;
  private checks = 0;
  private failedChecks = 0;
  private truncatedChecks = 0;
  private readonly runner: DetectionRunner;
  private readonly minIntervalMs: number;
  private readonly maxVersions: number;
  private readonly maxBytes: number;
  private readonly longestIntervalMs: number;
  private readonly failedRetryMaxMs: number;
  private readonly monotonicNow: () => number;
  private lastClocks?: { mono: number; wall: number };
  /** How far this server's wall clock is ahead of Sync's, as far as the jumps this process saw tell (0 at start). */
  private skewMs = 0;
  private lastCheckAt: number | null = null;
  private lastError: string | null = null;
  private pending?: PendingPublications;
  private pendingErrors = 0;
  /** The last import error of each pending publication, kept until that publication is imported. */
  private readonly pendingImportErrorsByOperation = new Map<string, string>();
  private readonly vaultKey: string | null;
  private alertWriter?: AlertNoteWriter;
  /** active: a writer delivers notes. pending: a writer is expected. disabled: no notes, hence no Sync delay incident. */
  private alertDelivery: "active" | "pending" | "disabled";
  private delayDisabledReconciled = false;
  private readonly alertStableMs: number;
  /** Per note, the cited lines a Sync version of its last complete check held (rule 1, condition 3). */
  private readonly syncHeld = new Map<string, SyncHeld>();

  constructor(private readonly options: SyncReconcilerOptions) {
    this.deltaMs = options.deltaMs ?? 12_000;
    this.graceMs = options.unpublishedGraceMs ?? 60_000;
    this.schedule = options.scheduleMs?.length ? options.scheduleMs : DEFAULT_SCHEDULE;
    this.watchMs = options.watchMs ?? 7 * 24 * 3_600_000;
    this.pollMs = options.pollMs ?? 2_000;
    this.marginMs = options.historyMarginMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
    this.servers = new Set(options.serverDevices);
    this.runner = options.runner ?? inlineRunner;
    this.minIntervalMs = options.minCheckIntervalMs ?? 10_000;
    this.maxVersions = options.maxVersions ?? 400;
    this.maxBytes = options.maxHistoryBytes ?? 16 * 1024 * 1024;
    this.pending = options.pending;
    this.monotonicNow = options.monotonicNow ?? options.now ?? (() => performance.now());
    this.longestIntervalMs = Math.max(...this.schedule);
    this.failedRetryMaxMs = Math.min(this.longestIntervalMs, FAILED_CHECK_RETRY_MAX_MS);
    this.vaultKey = options.vaultKey ?? null;
    this.alertWriter = options.alertWriter;
    this.alertStableMs = options.alertStableMs ?? ALERT_NOTE_STABLE_MS;
    this.alertDelivery = options.alertWriter ? "active" : options.alertWriterPending ? "pending" : "disabled";
    // Applied before the reconciler is exposed to MCP: a restart without an alert folder never lists stale grouping.
    this.reconcileDisabledDelay();
  }

  /** Where alert notes are written; the reconciler never watches that folder (its own notes would alert on themselves). */
  setAlertWriter(writer: AlertNoteWriter | undefined): void {
    this.alertWriter = writer;
    this.alertDelivery = writer ? "active" : "disabled";
    this.delayDisabledReconciled = false;
    this.reconcileDisabledDelay();
  }

  /** One page of alerts after a paging key (see the ledger's `alertsPage`). */
  alertsPage(state: AlertState | "all", after: number, limit: number): { rows: AlertRow[]; last: number | null } {
    return this.options.ledger.alertsPage({ ...(state !== "all" ? { state } : {}), after, limit });
  }

  /** The identity of the alert ledger: an alert cursor resumes only in the ledger that issued it. */
  alertLedgerId(): number {
    return this.options.ledger.ledgerId();
  }

  /** One alert by its note identifier, irrespective of its current state. */
  alert(alertId: string): AlertRow | undefined {
    return this.options.ledger.alert(alertId);
  }

  /** Alerts recorded, newest first: open ones by default. */
  alerts(state: AlertState | "all" = "open", limit?: number): AlertRow[] {
    return this.options.ledger.alerts({ ...(state !== "all" ? { state } : {}), ...(limit ? { limit } : {}) });
  }

  /**
   * The alerts of a note follow its open proposal and the most recent check failure. Each line an alert cites is late
   * or has disappeared (rule 1, `classifyCitations`): the late part of an alert joins the Sync delay incident under that
   * part's own identifier, and lines that disappeared belong to a disappearance (rule 2, `disappearances`: one
   * identifier and one note per disappearance, written at detection for a real loss). An alert that cites no line has
   * its own identifier; a failed history read with no operation is grouped into the vault's history incident. Without
   * alert notes, nothing is judged late: every cited line belongs to a disappearance.
   */
  private async refreshAlerts(notePath: string, now: number, failedCheck?: Finding): Promise<void> {
    this.reconcileDisabledDelay();
    const open = this.options.ledger.openProposal(notePath);
    const findings = open?.findings ?? [];
    // An already unverified proposal is kept on failure. Keep its findings and reflect the current failed check.
    const current = failedCheck ? [...findings.filter(f => !f.checkFailure), failedCheck] : findings;
    const rows = new Map<string, AlertInput>();
    const citing = alertFindings(current).filter(finding => citedLines(finding).length > 0);
    for (const finding of alertFindings(current)) {
      if (citedLines(finding).length) continue;
      const alertId = alertIdentity(this.vaultKey, finding);
      if (!rows.has(alertId)) rows.set(alertId, { alertId, finding, grouping: groupedInIncident(finding) ? 1 : 0 });
    }
    const known = this.options.ledger.knownDisappearances(notePath);
    const copy = citing.length || known.length ? await this.localAlertLines(notePath) : undefined;
    const judging = this.alertDelivery !== "disabled";
    const evidence: DelayEvidence | undefined = judging ? {
      last: this.lastGovernedLines(notePath), copy, syncHeld: this.syncHeld.get(notePath),
      wasLate: new Set(this.options.ledger.delayLines(notePath)), disappeared: new Set(known.filter(d => d.open).flatMap(d => d.lines)),
    } : undefined;
    const lost: LostCitation[] = [];
    const late = new Set<string>();
    for (const finding of citing) {
      if (!evidence) {
        lost.push({ finding, lines: citedLines(finding) });
        continue;
      }
      const verdict = classifyCitations(finding, evidence);
      if (verdict.late.length) {
        for (const line of verdict.late) late.add(line);
        const part = restrictedFinding(finding, verdict.late);
        const alertId = alertIdentity(this.vaultKey, part);
        if (!rows.has(alertId)) rows.set(alertId, { alertId, finding: part, grouping: 3 });
      }
      if (verdict.lost.length) {
        lost.push({ finding, lines: verdict.lost, proven: verdict.proven, localLoss: verdict.localLoss, syncLoss: verdict.syncLoss });
      }
    }
    const cited = new Set(lost.flatMap(c => c.lines));
    // Content is back only once the server's copy holds it too (a copy that cannot be read proves nothing), unless a
    // governed write of the server removed the line itself.
    const local = copy ? counts(copy) : undefined;
    const removed = this.governedRemovals(notePath);
    const established = (line: string) => (local?.has(line) ?? false) || removed.has(line);
    for (const d of disappearances(this.vaultKey, notePath, known, lost, cited, established)) {
      const proved = (pick: (c: LostCitation) => string[] | undefined) => d.members.some(c => (pick(c) ?? []).some(line => d.lines.includes(line)));
      rows.set(d.alertId, { alertId: d.alertId, finding: d.finding, grouping: 5, provenLoss: proved(c => c.proven),
        localLoss: proved(c => c.localLoss), syncLoss: proved(c => c.syncLoss) });
    }
    this.options.ledger.syncAlerts(notePath, [...rows.values()], now);
    this.options.ledger.syncLateLines(notePath, late);
    this.syncAlertIncident(now, "history_unreachable");
    if (judging) {
      this.syncAlertIncident(now, "sync_delayed");
      this.syncAlertIncident(now, "sync_delay_exceeded");
    }
  }

  private reconcileDisabledDelay(): void {
    if (this.alertDelivery !== "disabled" || this.delayDisabledReconciled) return;
    this.options.ledger.clearDelayGrouping();
    this.syncAlertIncident(this.now(), "sync_delayed");
    this.syncAlertIncident(this.now(), "sync_delay_exceeded");
    this.delayDisabledReconciled = true;
  }

  private syncAlertIncident(now: number, reason: IncidentReason): void {
    this.options.ledger.syncIncident(now, (startedAtMs, collision) =>
      incidentIdentity(this.vaultKey, startedAtMs, collision, reason), reason);
  }

  /** The lines of the server's copy, in order; empty for a missing file, undefined when it cannot be read. */
  private async localAlertLines(notePath: string): Promise<string[] | undefined> {
    const file = path.join(this.options.vaultRoot, notePath);
    try {
      if ((await stat(file)).size > LEDGER_TEXT_LIMIT) return undefined;
      const bytes = await readFile(file);
      const text = bytes.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(bytes)) return undefined;
      return textLines(text);
    } catch (error) {
      // A missing file proves absence. A file we cannot read never proves presence or loss.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
    }
  }

  /** The note as the server's last governed write left it (rule 1's reference), when the ledger kept its text. */
  private lastGovernedLines(notePath: string): string[] | undefined {
    const last = this.options.ledger.writesFor(notePath).filter(w => w.afterText !== null).at(-1);
    return last ? textLines(last.afterText!) : undefined;
  }

  /**
   * What Sync held of the lines a check's alerts cite (rule 1, condition 3), from that check's versions; forgotten when
   * the history was not read in full (the line then stays late only if it already was).
   */
  private recordSyncHeld(notePath: string, versions: readonly HistoryVersion[] | undefined, findings: readonly Finding[]): void {
    if (!versions) {
      this.syncHeld.delete(notePath);
      return;
    }
    const texts = [...versions].sort((a, b) => a.uid - b.uid).map(v => v.deleted || v.text === null ? null : textLines(v.text));
    this.syncHeld.set(notePath, syncHeldLines(this.lastGovernedLines(notePath), texts, findings.flatMap(citedLines)));
  }

  /** Lines a governed write of the note removed itself (its result holds fewer than the bytes it started from). */
  private governedRemovals(notePath: string): Set<string> {
    const removed = new Set<string>();
    for (const write of this.options.ledger.writesFor(notePath)) {
      if (write.beforeText === null || write.afterText === null) continue;
      const after = counts(textLines(write.afterText));
      for (const [line, n] of counts(textLines(write.beforeText))) if ((after.get(line) ?? 0) < n) removed.add(line);
    }
    return removed;
  }

  /**
   * Between checks of a note, rule 1 is applied again to the alerts of every note with a Sync delay member or an
   * unproven disappearance without a note, on its copy as it is now: a line the copy loses leaves the delay incident in
   * the same pass, and a disappearance the copy now proves real is written at once, even while the history read is in
   * backoff. The six-hour incident follows observed time.
   */
  private async settleSyncDelay(): Promise<void> {
    for (const notePath of this.options.ledger.pathsToJudge()) {
      await this.refreshAlerts(notePath, this.now(), this.options.ledger.openCheckFailure(notePath));
    }
    this.syncAlertIncident(this.now(), "sync_delay_exceeded");
  }

  /**
   * Write the notes of alerts whose loss episode lasted `alertStableMs`, and the state of written notes whose alert
   * changed. Every write goes through the governed path, keyed by the alert identifier (its revision for a state, and
   * the attempt after a failure): a retry, a restart or a crash between the governed commit and this ledger's update
   * returns the same operation, and the exclusive creation by path never writes a second note. A key that ended without
   * a commit is never reused: the next attempt (backoff up to 30 minutes) plans again on the note as it is.
   */
  async deliverAlerts(): Promise<void> {
    const writer = this.alertWriter;
    if (!writer) {
      this.reconcileDisabledDelay();
      return;
    }
    await this.settleSyncDelay();
    for (const alert of this.options.ledger.alertsDueForNote(this.alertStableMs)) {
      const notePath = alert.notePath ?? alertNotePath(writer.folder, alert.alertId);
      const attempt = alert.noteKeySeq ? `:a${alert.noteKeySeq}` : "";
      try {
        const receipt = alert.noteState === "none"
          ? await writer.create(notePath, renderAlertNote(alert), `${alert.alertId}${attempt}`, alert.alertId)
          : await writer.setState(notePath, alert.state, alert.state === "closed" && alert.closedAtMs !== null
            ? new Date(alert.closedAtMs).toISOString() : "", `${alert.alertId}:r${alert.revision}${attempt}`);
        if (receipt.outcome === "committed" || receipt.outcome === "existing") {
          const state = alert.noteState === "none" ? "open" : alert.state;
          this.options.ledger.markAlertNote(alert.alertId, { notePath, state, revision: alert.revision, operationId: receipt.operationId,
            atMs: this.now(), receipt: receipt.outcome === "committed" ? "governed" : "existing" });
        } else if (receipt.outcome === "missing") {
          // A person removed the note: it counts as handled, and is not written again unless the loss comes back.
          this.options.ledger.markAlertNote(alert.alertId, { notePath, state: "gone", revision: alert.revision, operationId: receipt.operationId,
            atMs: this.now(), receipt: null });
        } else {
          this.options.ledger.markAlertNoteFailure(alert.alertId, receipt.outcome === "pending" && receipt.reason ? receipt.reason
            : `alert_note_${receipt.outcome}${receipt.reason ? `: ${receipt.reason}` : ""}`, receipt.outcome === "failed");
        }
      } catch (error) {
        // A thrown attempt may have planned under its key: the next attempt uses a new one.
        this.options.ledger.markAlertNoteFailure(alert.alertId, String((error as Error)?.message ?? error), true);
      }
    }
  }

  /** Entries of the alert folder that are not alert notes (the folder should hold alert notes only), or missing. */
  private alertFolderState(): { folderMissing?: boolean; otherEntries?: number } {
    const folder = this.alertWriter?.folder;
    if (!folder) return {};
    try {
      const entries = readdirSync(path.join(this.options.vaultRoot, folder));
      return { otherEntries: entries.filter(name => !name.startsWith(".") && !isAlertNoteName(name)).length };
    } catch { return { folderMissing: true }; }
  }

  /** Where publications whose inscription failed are recovered from (the governed journal). */
  setPendingSource(source: PendingPublications | undefined): void {
    this.pending = source;
  }

  /** Import the publications the governed journal kept because their inscription here failed. */
  private importPending(): void {
    if (!this.pending) return;
    let writes: (LedgerWrite & { settled?: boolean })[];
    try { writes = this.pending.list(); } catch (error) {
      this.lastError = `pending_list_failed: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
      return;
    }
    for (const write of writes) {
      try {
        // A publication already inscribed is not watched again (an acknowledgement that keeps failing never extends
        // the surveillance); a confirmation of one inscribed as unconfirmed upgrades it and schedules a check.
        // An intent in flight whose operation stopped (no longer in flight) is inscribed again, to be judged.
        const known = this.options.ledger.known(write.operationId);
        if (!known || (known.unconfirmed && !write.unconfirmed) || (known.inFlight && !write.inFlight)) this.recordWrite(write);
        // An unconfirmed intent stays in the governed journal until its publication is settled: its later confirmation
        // (published, or a verified commit by the recovery) reaches the inscription on a next pass.
        if (!write.unconfirmed || write.settled) this.pending.done(write.operationId);
        this.pendingImportErrorsByOperation.delete(write.operationId);
      } catch (error) {
        // Left pending (retried next pass) and exposed until it is imported; the next publications are still imported.
        this.pendingErrors++;
        const message = `pending_import_failed ${write.operationId}: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
        this.pendingImportErrorsByOperation.set(write.operationId, message);
        this.lastError = message;
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.options.history.close();
    this.runner.close();
  }

  /** Called once a governed write is published on the local disk. */
  recordWrite(write: Omit<LedgerWrite, "committedAtMs"> & { committedAtMs?: number }): void {
    // The server's own alert notes are not watched (an alert note never alerts on itself); any other note is, wherever it lives.
    if (isAlertNoteWrite(this.alertWriter?.folder, write.path, write.afterText)) return;
    const at = write.committedAtMs ?? this.now();
    // The observed clock starts counting from here, so the new surveillance's observed time runs from its start.
    const observedNow = this.observe();
    // The commit time on Sync's clock: the wall time corrected by the jumps this process saw, never after now. When the
    // clocks disagree, the earlier reading wins: a learned skew may move a write back, never ahead of its wall time.
    const syncAtMs = Math.min(at - this.skewMs, at, this.now() - this.skewMs, this.now());
    this.options.ledger.recordWrite({ ...write, committedAtMs: at, syncAtMs, seenObservedMs: observedNow });
    // A write stamped ahead of this reader's clock (a clock that went back, a writer's clock ahead) is first checked
    // from this reader's time, not an hour later.
    this.options.ledger.watch(write.path, at + this.watchMs, Math.min(at, this.now()) + this.schedule[0], this.now());
  }

  operation(operationId: string): OperationReconciliation | undefined {
    return this.options.ledger.operation(operationId);
  }

  proposals(state: ProposalRow["state"] | undefined = "open"): ProposalRow[] {
    return this.options.ledger.proposals(state ? { state } : {})
      .map(row => ({ ...row, findings: publicFindings(row.findings) }));
  }

  /** Proposals that triggered a notification (at most one per note and per day). */
  notifiedProposals(): Set<string> {
    return this.options.ledger.notifiedProposals();
  }

  watched(): WatchRow[] {
    return this.options.ledger.watched();
  }

  status(): SyncReconcilerStatus {
    return {
      enabled: true,
      historyClient: this.options.history.state(),
      serverDevices: [...this.servers],
      deltaSeconds: this.deltaMs / 1000,
      ...this.options.ledger.counts(),
      checks: this.checks,
      failedChecks: this.failedChecks,
      truncatedChecks: this.truncatedChecks,
      pendingImportErrors: this.pendingErrors,
      lastPendingImportError: [...this.pendingImportErrorsByOperation.values()].at(-1) ?? null,
      lastCheckAt: this.lastCheckAt === null ? null : new Date(this.lastCheckAt).toISOString(),
      lastError: this.lastError,
      alertNotes: { folder: this.alertWriter?.folder ?? null, stableMinutes: this.alertStableMs / 60_000, ...this.alertFolderState() },
      applyPolicy: "never_automatic",
    };
  }

  /** Check every watched path now, after any check already running. */
  async checkAll(): Promise<CheckOutcome[]> {
    return this.exclusive(async () => {
      this.observe();
      this.importPending();
      const results: CheckOutcome[] = [];
      for (const row of this.options.ledger.watched()) results.push(await this.check(row));
      return results;
    });
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    await this.exclusive(async () => {
      const observed = this.observe();
      this.importPending();
      const now = this.now();
      for (const row of this.options.ledger.watched()) {
        const failing = row.lastError !== null && row.lastError !== "history_truncated";
        // A due time further away than any interval, or a last check (or start) after now, comes from a wall clock that
        // went back: the check is due now.
        const due = row.nextCheckMs <= now || row.nextCheckMs - now > (failing ? this.failedRetryMaxMs : this.longestIntervalMs) ||
          (row.lastCheckedMs ?? row.wallStartMs ?? -Infinity) > now;
        if (this.ended(row, now, observed) && row.nextCheckMs > row.untilMs) {
          // A surveillance ends only after a last check that completed: not failed, not truncated, not stale. While the
          // history is unavailable it goes on, so a loss is cited as soon as it can be. A note still waiting for an upload
          // goes through a last check, which abandons it and notifies.
          if (row.lastCheckedMs !== null && row.lastCheckedMs >= row.untilMs && row.lastError === null && !row.awaitingUpload) {
            this.options.ledger.unwatch(row.path);
            continue;
          }
          // A failed or truncated check is tried again at its due time, not on every pass.
          if (row.lastError !== null && !due) continue;
          const final = await this.check(row);
          // The window runs from the first upload Sync shows (a server that stayed off sends late): a check that saw it
          // later than the write, or that still waits for it, extends the surveillance instead of ending it.
          const after = this.options.ledger.watched().find(w => w.path === row.path);
          if (!final.error && !final.truncated && !(after && !this.ended(after, now, observed))) {
            // At the bound, a write whose upload Sync never showed is abandoned: that is notified, with its lines.
            if (final.awaitingUpload?.length) {
              this.abandonWithoutUpload(row.path, final.awaitingUpload, now);
              await this.refreshAlerts(row.path, now);
            }
            this.options.ledger.unwatch(row.path);
          }
          continue;
        }
        const stamp = await this.localStamp(row.path);
        // A failing path waits for its own backoff, local change or not (its last check time does not move on a failure).
        const changed = !failing && row.lastCheckedMs !== null && stamp !== row.lastLocalStamp &&
          (now - row.lastCheckedMs >= this.minIntervalMs || row.lastCheckedMs > now);
        if (due || changed) await this.check(row, stamp);
      }
      await this.deliverAlerts();
      // Pruned on the earlier of the wall clock and Sync's clock as estimated: a clock that jumped ahead, seen or not,
      // never removes recent proposals or notices.
      this.options.ledger.prune(Math.min(now, now - this.skewMs) - this.watchMs - 7 * 24 * 3_600_000, this.watchMs + 7 * 24 * 3_600_000);
    });
  }

  /**
   * Advance the observed clock by the time both clocks saw pass since the last pass, at most an hour: a jump of the wall
   * clock (either way) or of the monotonic one never counts. Downtime is not counted: a surveillance only gets longer.
   */
  private observe(): number {
    const mono = this.monotonicNow(), wall = this.now();
    const last = this.lastClocks;
    this.lastClocks = { mono, wall };
    if (!last) {
      this.options.ledger.settleObservedWall(wall);
      return this.options.ledger.observedNow();
    }
    // A wall clock that moved more than the monotonic one jumped: the difference is how far it moved from Sync's clock.
    const jump = (wall - last.wall) - (mono - last.mono);
    if (Math.abs(jump) > CLOCK_JUMP_MIN_MS) this.skewMs += jump;
    const step = Math.min(mono - last.mono, wall - last.wall, OBSERVED_STEP_MAX_MS);
    // Bounded again by the ledger: other processes sharing it may already have counted part of this time.
    return this.options.ledger.advanceObservedShared(step, wall);
  }

  /** A surveillance ends when both the wall clock and the observed time reached its end. */
  private ended(row: WatchRow, now: number, observed: number): boolean {
    if (row.untilMs >= now) return false;
    if (row.wallStartMs == null || row.observedStartMs == null) return true;
    // At least the window itself must have been observed (a write recorded during a jump has a wall window already due).
    return observed - row.observedStartMs >= Math.max(row.untilMs - row.wallStartMs, this.watchMs);
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    while (this.busy) await this.busy.catch(() => undefined);
    const running = work();
    this.busy = running;
    try { return await running; } finally { if (this.busy === running) this.busy = undefined; }
  }

  private async localStamp(notePath: string): Promise<string | null> {
    try {
      const info = await stat(path.join(this.options.vaultRoot, notePath), { bigint: true });
      return `${info.ino}:${info.mtimeNs}:${info.size}`;
    } catch { return null; }
  }

  /** Date keys that Frontmatter Date Manager rewrites on every save in this vault. */
  private async managedKeys(): Promise<string[]> {
    try {
      const raw = JSON.parse(await readFile(path.join(this.options.vaultRoot, ".obsidian/plugins/frontmatter-date-manager/data.json"), "utf8")) as Record<string, unknown>;
      const keys = [raw.headerCreated ?? "created", raw.headerUpdated ?? "updated",
        ...(raw.enableLastViewed ? [raw.headerLastViewed ?? "viewed"] : []), ...(raw.headerUpdateCount ? [raw.headerUpdateCount] : [])];
      return keys.filter((key): key is string => typeof key === "string" && key.trim().length > 0);
    } catch {
      return [];
    }
  }

  /** Newest versions within the count and byte bounds; older ones are dropped. */
  private bound(versions: HistoryVersion[]): HistoryVersion[] {
    const sorted = [...versions].sort((a, b) => b.uid - a.uid);
    const kept: HistoryVersion[] = [];
    let bytes = 0;
    for (const v of sorted) {
      bytes += Buffer.byteLength(v.text ?? "", "utf8");
      if (kept.length >= this.maxVersions || bytes > this.maxBytes) break;
      kept.push(v);
    }
    return kept.reverse();
  }

  /** Other notes of the folder, read only when the watched note was deleted or moved upstream. */
  /**
   * Other notes of the folder (at most 200, each at most 1 MiB). With `aroundMs`, only notes modified
   * within 10 minutes of that time: a rename made right after a server write.
   */
  private async siblingTexts(notePath: string, aroundMs?: number): Promise<string[]> {
    const directory = path.posix.dirname(notePath);
    let names: string[] = [];
    try { names = await readdir(path.join(this.options.vaultRoot, directory)); } catch { return []; }
    const texts: string[] = [];
    const self = path.posix.basename(notePath);
    for (const name of names.filter(n => n.endsWith(".md") && n !== self).slice(0, 200)) {
      try {
        const file = path.join(this.options.vaultRoot, directory, name);
        const info = await stat(file);
        if (aroundMs !== undefined && Math.abs(info.mtimeMs - aroundMs) > 600_000) continue;
        if (info.size <= 1024 * 1024) texts.push(await readFile(file, "utf8"));
      } catch { /* removed meanwhile */ }
    }
    return texts;
  }

  private async readHistory(notePath: string, since: number) {
    try {
      return await this.options.history.list(notePath, since);
    } catch (error) {
      throw new HistoryAccessError(String((error as Error)?.message ?? error), { cause: error });
    }
  }

  private async conflictCopies(notePath: string, since: number) {
    const directory = path.posix.dirname(notePath);
    const stem = path.posix.basename(notePath, ".md");
    let names: string[] = [];
    try { names = await readdir(path.join(this.options.vaultRoot, directory)); } catch { return []; }
    const copies = [];
    for (const name of names) {
      const relative = directory === "." ? name : `${directory}/${name}`;
      if (!name.startsWith(`${stem} (Conflicted copy `) || !isSyncConflictPath(relative)) continue;
      let localText: string | null = null;
      try { localText = await readFile(path.join(this.options.vaultRoot, relative), "utf8"); } catch { /* removed meanwhile */ }
      const { versions } = await this.readHistory(relative, since);
      copies.push({ path: relative, versions, localText });
    }
    return copies;
  }

  /** Run detection for one path, record its proposal and operation states, then its alerts. */
  async check(row: WatchRow, stamp?: string | null): Promise<CheckOutcome> {
    const outcome = await this.checkPath(row, stamp);
    await this.refreshAlerts(row.path, this.now(), outcome.findings.find(f => f.checkFailure));
    return { ...outcome, findings: publicFindings(outcome.findings) };
  }

  private async checkPath(row: WatchRow, stamp?: string | null): Promise<CheckOutcome> {
    const now = this.now();
    const step = Math.min(row.step + 1, this.schedule.length - 1);
    const localStamp = stamp === undefined ? await this.localStamp(row.path) : stamp;
    try {
      // Sync stamps versions with its own clock: every time compared with a version is taken on Sync's clock, as estimated
      // from the jumps this process saw, never later than the wall time or than what the observed time since the
      // inscription allows. When the readings disagree, the earliest wins: it reads more history and judges sooner.
      const syncNow = now - this.skewMs;
      const observedNow = this.options.ledger.observedNow();
      const elapsed = (w: LedgerWrite) => Math.max(0, observedNow - (w.seenObservedMs ?? observedNow));
      let inscribed = this.options.ledger.writesFor(row.path).map(w => ({ ...w,
        committedAtMs: Math.min(w.syncAtMs ?? w.committedAtMs, w.committedAtMs, syncNow - elapsed(w), now - elapsed(w)) }));
      const wallCommit = new Map(this.options.ledger.writesFor(row.path).map(w => [w.operationId, w.committedAtMs]));
      // The ledger is in publication order, not clock order: the earliest commit time bounds the history read.
      let since = (inscribed.length ? Math.min(...inscribed.map(w => w.committedAtMs)) : syncNow) - this.marginMs;
      let listed = await this.readHistory(row.path, since);
      const local = await this.localCopy(row.path);
      let full: { versions: HistoryVersion[]; complete: boolean } | undefined;
      const fullHistory = async () => (full ??= await this.readHistory(row.path, 0));
      // The whole history is read when Sync shows nothing since the writes although the note changed after the last one,
      // or when a write past its grace has no upload in what was read: this server's clock may be ahead of Sync's (a jump
      // it did not see). The writes are then dated by Sync: moved back to the newest change when everything is older,
      // and to their own upload when Sync shows it (the first server upload of their bytes after the previous write's;
      // a time is only ever moved back, so a wrong match can only widen the history read).
      // Each write is dated by its own upload when Sync shows it (the first server upload of its bytes after the previous
      // write's): a time is only ever moved back, so a wrong match can only widen the history read. That date orders the
      // write for detection; it never proves an unconfirmed write (whether the upload is its own is the very question):
      // its proof uses the time it had before any dating by an upload.
      const proofAt = new Map(inscribed.map(w => [w.operationId, w.committedAtMs]));
      const datedByUploads = (list: HistoryVersion[]) => {
        const ordered = [...list].sort((a, b) => a.uid - b.uid);
        const bytes = (v: HistoryVersion, w: LedgerWrite) => !v.deleted && this.servers.has(v.device) &&
          (v.sha256 === w.afterSha256 || (v.text !== null && sha256(v.text) === w.afterSha256));
        let after = -Infinity;
        for (const w of inscribed) {
          const own = ordered.find(v => v.uid > after && bytes(v, w));
          if (own && own.ts < w.committedAtMs) {
            w.committedAtMs = own.ts;
            this.options.ledger.correctSyncAt(w.operationId, w.committedAtMs);
          }
          if (own) after = Math.max(after, ...ordered.filter(v => bytes(v, w)).map(v => v.uid));
        }
      };
      const latest = inscribed.at(-1);
      const graceOver = (w: LedgerWrite) => w.committedAtMs <= syncNow - this.graceMs || elapsed(w) >= this.graceMs;
      const localChanged = !!latest && (typeof local.localText !== "string" || sha256(local.localText) !== latest.afterSha256);
      const uploadHidden = inscribed.some(w => !w.inFlight && graceOver(w) && !listed.versions.some(v => this.carries(v, w)));
      if (latest && ((!listed.versions.length && localChanged) || uploadHidden)) {
        const whole = await fullHistory();
        const newest = whole.versions.length ? Math.max(...whole.versions.map(v => v.ts)) : undefined;
        if (newest !== undefined && newest < since && localChanged) {
          const shift = latest.committedAtMs - newest;
          inscribed = inscribed.map(w => ({ ...w, committedAtMs: w.committedAtMs - shift }));
        }
        datedByUploads(whole.versions);
        since = Math.min(...inscribed.map(w => w.committedAtMs)) - this.marginMs;
        listed = { versions: whole.versions.filter(v => v.ts >= since), complete: whole.complete };
      }
      else datedByUploads(listed.versions);
      // An intent in flight ends it only on bytes that did not exist before it anywhere Sync shows: the whole history is
      // read for it (rare: a producer that has not returned past the in-flight delay).
      const known = inscribed.some(w => w.unconfirmed && w.inFlight) ? (await fullHistory()).versions : undefined;
      const versions = this.bound(listed.versions);
      const all = this.judgePublished(inscribed, versions, local, known ?? versions, proofAt);
      const awaitingUpload = this.extendFromUpload(row.path, all, versions, syncNow, wallCommit);
      // An intent still in flight (its operation alive) is watched but not judged until its publication is proven.
      const ledger = all.filter(w => !w.inFlight);
      const truncated = !listed.complete || versions.length < listed.versions.length;
      if (truncated) this.truncatedChecks++;
      const last = [...versions].sort((a, b) => a.uid - b.uid).at(-1);
      const input: DetectionInput = {
        path: row.path, versions, conflictCopies: await this.conflictCopies(row.path, since), ledger,
        serverDevices: this.servers, deltaMs: this.deltaMs, unpublishedBeforeMs: syncNow - this.graceMs,
        managedKeys: await this.managedKeys(),
        // A deleted head, a deletion Sync undid, or a head the server uploaded right after its write (a rename
        // may have left a duplicate) is judged against the other notes of the folder.
        ...(versions.some(v => v.deleted) ? { siblingTexts: await this.siblingTexts(row.path) }
          : last && this.servers.has(last.device) && ledger.some(w => Math.abs(last.ts - w.committedAtMs) <= 60_000)
            ? { siblingTexts: await this.siblingTexts(row.path, last.ts) } : {}),
        ...local,
        repairShas: this.options.ledger.proposals({ path: row.path }).filter(p => p.text).map(p => sha256(p.text)),
        ...(last?.deleted && last.relatedpath ? await this.renamedTo(last.relatedpath, since) : {}),
      };
      const detection = await this.runner.run(input);
      if (truncated) {
        detection.findings.push({ kind: "check_unverified", path: row.path, missingLines: [], revivedLines: [], certainty: "unknown",
          severity: "alert", reason: "history_truncated" });
      }
      this.recordSyncHeld(row.path, truncated ? undefined : versions, detection.findings);
      const head = detection.head;
      const outcome: CheckOutcome = { path: row.path, headUid: head?.uid ?? null, findings: detection.findings, ...(truncated ? { truncated: true as const } : {}),
        ...(awaitingUpload.length ? { awaitingUpload } : {}) };
      // A check that saw an older head than one already recorded is stale: it never replaces the newer state.
      const recorded = this.options.ledger.watched().find(w => w.path === row.path);
      if (head && recorded?.lastHeadUid != null && head.uid < recorded.lastHeadUid) {
        return { ...outcome, error: "stale_check" };
      }
      // A proven loss this check no longer sees was restored: its episode closes, and losing it again notifies again.
      // Only a complete check that could judge the note closes an episode. A write whose publication is not confirmed is
      // a judgement about that write, not a check that could not judge: it never keeps another episode open.
      if (!truncated && !detection.findings.some(f => f.kind === "check_unverified" && f.reason !== "publication_unconfirmed")) {
        this.options.ledger.keepProven(row.path, detection.findings.filter(f => (f.severity ?? "alert") === "alert" &&
          (provenLoss(f) || unconfirmedLoss(f))).flatMap(provenSignatures));
      }
      const open = this.options.ledger.openProposal(row.path);
      let proposal: ProposalRow | undefined;
      // Every finding gets a proposal: without a repair text, an unverified one (nothing to apply, still visible).
      // An incomplete history gives no repair text: what it hides may change the repair.
      const repair = detection.repair && truncated ? { ...detection.repair, status: "unverified" as const, text: "" } : detection.repair;
      const prepared = detection.findings.length ? repair ??
        { headUid: head?.uid ?? 0, headSha256: head?.sha256 ?? null, status: "unverified" as const, text: "" } : undefined;
      if (!detection.findings.length) {
        if (open) this.options.ledger.settleProposals(row.path, "cleared", now);
      } else if (open && open.headUid === (head?.uid ?? 0) && sameFindings(open.findings, detection.findings) &&
        open.status === prepared!.status && open.text === prepared!.text) {
        proposal = open;
      } else {
        // The proposal and its notification are recorded together: a crash cannot leave a proposal never notified.
        const created: ProposalRow | undefined = prepared ? {
          id: randomUUID(), path: row.path, headUid: prepared.headUid, headSha256: prepared.headSha256,
          status: prepared.status, state: "open", text: prepared.text, findings: detection.findings,
          createdAtMs: now, updatedAtMs: now,
        } : undefined;
        this.options.ledger.transaction(() => {
          if (open) this.options.ledger.settleProposals(row.path, "superseded", now);
          if (created) {
            this.options.ledger.insertProposal(created);
            this.notify(created, now);
          }
        });
        proposal = created;
      }
      if (proposal) Object.assign(outcome, { proposalId: proposal.id, proposalStatus: proposal.status });
      this.recordOperations(ledger, new Set(detection.publishedOperations), detection.findings, versions, now, proposal?.id);
      const settled = head?.uid === row.lastHeadUid;
      // A write recorded while this check ran brought its own earlier due time: it is kept.
      const current = this.options.ledger.watched().find(w => w.path === row.path);
      const rescheduled = current && current.nextCheckMs < row.nextCheckMs ? current : undefined;
      const next = now + this.schedule[settled ? step : Math.min(row.step, 1)];
      this.options.ledger.updateWatch({
        ...row, untilMs: Math.max(row.untilMs, current?.untilMs ?? row.untilMs), lastCheckedMs: now, lastHeadUid: head?.uid ?? null,
        lastHeadSha256: head?.sha256 ?? null, lastLocalStamp: localStamp, lastError: truncated ? "history_truncated" : null, retrySpent: false,
        awaitingUpload: awaitingUpload.length > 0,
        // A moving head is checked again soon; a quiet one backs off.
        step: rescheduled ? 0 : settled ? step : Math.min(row.step, 1),
        nextCheckMs: rescheduled ? Math.min(rescheduled.nextCheckMs, next) : next,
      });
      this.checks++;
      this.lastCheckAt = now;
      this.lastError = null;
      // The history answers again: checks that failed are due now, so a loss is cited without waiting for their backoff.
      this.options.ledger.retryFailedChecks(now);
      return outcome;
    } catch (error) {
      const message = String((error as Error)?.message ?? error).slice(0, 300);
      this.failedChecks++;
      this.lastError = message;
      // A check that keeps failing backs off along the schedule, capped at 30 minutes: a loss is cited at most 30 minutes
      // after the history returns, with at most two attempts per hour and path. Any check that succeeds brings the
      // failed ones due at once (see retryFailedChecks).
      const failStep = row.lastError !== null && row.lastError !== "history_truncated" ? Math.min(row.step + 1, this.schedule.length - 1) : 0;
      this.options.ledger.updateWatch({ ...row, lastError: message, step: failStep, retrySpent: undefined, awaitingUpload: undefined,
        nextCheckMs: now + Math.min(this.schedule[failStep], FAILED_CHECK_RETRY_MAX_MS) });
      // A check that cannot judge is visible as an unverified proposal, never silent.
      const finding: Finding = { kind: "check_unverified", path: row.path, missingLines: [], revivedLines: [], certainty: "unknown",
        severity: "alert", reason: message, checkFailure: error instanceof HistoryAccessError ? "history" : "other" };
      const open = this.options.ledger.openProposal(row.path);
      if (!open || open.status !== "unverified") {
        if (open) this.options.ledger.settleProposals(row.path, "superseded", now);
        const proposal: ProposalRow = { id: randomUUID(), path: row.path, headUid: open?.headUid ?? 0, headSha256: open?.headSha256 ?? null,
          status: "unverified", state: "open", text: "", findings: [...(open?.findings ?? []), finding], createdAtMs: now, updatedAtMs: now };
        this.options.ledger.insertProposal(proposal);
        this.notify(proposal, now);
      }
      return { path: row.path, headUid: null, findings: [finding], error: message };
    }
  }

  /**
   * Unconfirmed writes whose publication shows in their bytes (a Sync version uploaded by a server device, or the note on
   * disk, holds exactly the write's bytes) end "in flight": they are judged at once. Bytes never confirm a write: a tool
   * of the server's device, outside the governed journal, uploads and leaves the very same bytes, and the history that
   * could tell them apart may be purged or silent. Only the governed journal confirms (the producer's return, the
   * publication acknowledgement, or the recovery that checks the published file's identity); a write left unconfirmed
   * has its losses notified as `publication_unconfirmed`: noise, never silence. When another write of the note left the
   * same bytes, or Sync shows them before this write, only the order of versions (a server upload of these bytes after
   * the last upload of the write just before this one) ends "in flight".
   */
  private judgePublished(writes: LedgerWrite[], versions: HistoryVersion[], local: Pick<DetectionInput, "localText" | "localUnreadable">,
    known: HistoryVersion[] = versions, proofAt: Map<string, number> = new Map()): LedgerWrite[] {
    return writes.map((write, index) => {
      if (!write.unconfirmed || !write.inFlight || write.beforeSha256 === write.afterSha256) return write;
      const at = proofAt.get(write.operationId) ?? write.committedAtMs;
      // Bytes another write left, or bytes an earlier write found (a revert puts them back; a tool can restore them), may
      // come from elsewhere; so may bytes any device other than a server uploaded, or a server uploaded before this write.
      const same = writes.filter((other, at) => other !== write &&
        (other.afterSha256 === write.afterSha256 || (at < index && other.beforeSha256 === write.afterSha256)));
      const existed = known.some(v => !v.deleted && (v.sha256 === write.afterSha256 || (v.text !== null && sha256(v.text) === write.afterSha256)) &&
        (!this.servers.has(v.device) || v.ts < at - UNCONFIRMED_UPLOAD_LEAD_MS));
      let shown: boolean;
      if (!same.length && !existed) {
        shown = versions.some(v => this.carries(v, write) && v.ts >= at - UNCONFIRMED_UPLOAD_LEAD_MS) ||
          (typeof local.localText === "string" && !local.localUnreadable && sha256(local.localText) === write.afterSha256);
      } else {
        const prior = writes[index - 1];
        const afterPrior = prior && !same.some(other => writes.indexOf(other) > index) ? this.lastUploadUid(prior, versions) : undefined;
        shown = afterPrior !== undefined && versions.some(v => v.uid > afterPrior && this.carries(v, write));
      }
      if (!shown) return write;
      const { inFlight: _inFlight, ...judged } = write;
      return judged;
    });
  }

  /** A version a server device uploaded with exactly this write's bytes, not older than the write. */
  private carries(v: HistoryVersion, write: LedgerWrite): boolean {
    return !v.deleted && this.servers.has(v.device) && v.ts >= write.committedAtMs - this.marginMs &&
      (v.sha256 === write.afterSha256 || (v.text !== null && sha256(v.text) === write.afterSha256));
  }

  /** The first version a server device uploaded with exactly this write's bytes, not older than the write. */
  private firstUpload(write: LedgerWrite, versions: HistoryVersion[]): HistoryVersion | undefined {
    return [...versions].sort((a, b) => a.uid - b.uid).find(v => this.carries(v, write));
  }

  /** The newest server upload of this write's bytes, if Sync shows one. */
  private lastUploadUid(write: LedgerWrite, versions: HistoryVersion[]): number | undefined {
    const uids = versions.filter(v => this.carries(v, write)).map(v => v.uid);
    return uids.length ? Math.max(...uids) : undefined;
  }

  /**
   * The surveillance window runs from the write, or from its first upload Sync shows when that came later (the server
   * stayed off, with its Sync client): never beyond the current time plus the window. While Sync shows no upload of a
   * write (nor of a later one), the surveillance stays open, up to 30 days after that write. Returns those writes.
   */
  private extendFromUpload(notePath: string, writes: LedgerWrite[], versions: HistoryVersion[], syncNow: number,
    wallCommit: Map<string, number>): LedgerWrite[] {
    let until = 0;
    const awaiting: LedgerWrite[] = [];
    let laterUploaded = false;
    for (const write of [...writes].reverse()) {
      const upload = this.firstUpload(write, versions);
      if (upload) {
        laterUploaded = true;
        // Times on Sync's clock; the surveillance's end is kept on this server's wall clock.
        if (upload.ts > write.committedAtMs) until = Math.max(until, Math.min(upload.ts, syncNow) + this.skewMs + this.watchMs);
      } else if (!laterUploaded) {
        awaiting.push(write);
        until = Math.max(until, (wallCommit.get(write.operationId) ?? write.committedAtMs) + Math.max(this.watchMs, UPLOAD_WAIT_MAX_MS));
      }
    }
    if (until) this.options.ledger.extendWatch(notePath, until);
    return awaiting.reverse();
  }

  /** The surveillance of writes whose upload Sync never showed ends: a notified finding cites their lines. */
  private abandonWithoutUpload(notePath: string, writes: LedgerWrite[], now: number): void {
    const findings: Finding[] = writes.map(write => ({ kind: "check_unverified", path: notePath, operationId: write.operationId,
      missingLines: addedLines(write.beforeText, write.afterText), revivedLines: [], certainty: "unknown", severity: "alert",
      reason: "watch_abandoned_without_upload" }));
    const open = this.options.ledger.openProposal(notePath);
    const proposal: ProposalRow = { id: randomUUID(), path: notePath, headUid: open?.headUid ?? 0, headSha256: open?.headSha256 ?? null,
      status: "unverified", state: "open", text: "", findings: [...(open?.findings ?? []), ...findings], createdAtMs: now, updatedAtMs: now };
    this.options.ledger.transaction(() => {
      if (open) this.options.ledger.settleProposals(notePath, "superseded", now);
      this.options.ledger.insertProposal(proposal);
      this.notify(proposal, now);
    });
  }

  /** The server's copy of the note: its text, or why it cannot stand for its bytes. */
  private async localCopy(notePath: string): Promise<Pick<DetectionInput, "localText" | "localUnreadable">> {
    const bytes = await readFile(path.join(this.options.vaultRoot, notePath)).catch(() => null);
    if (!bytes) return { localText: null };
    const text = bytes.toString("utf8");
    return Buffer.from(text, "utf8").equals(bytes) ? { localText: text } : { localText: text, localUnreadable: true };
  }

  /**
   * The end of a note's rename links: each related path's Sync head is read first (a deleted head with a related
   * path is followed, up to RENAME_HOPS links), then its file when Sync has no history for it. A loop, a chain too
   * long or an unreadable end gives a reason instead of a text (the check reports it as not verified).
   */
  private async renamedTo(first: string, since: number): Promise<Pick<DetectionInput, "relatedText" | "relatedDeleted" | "relatedReason">> {
    const seen = new Set<string>();
    let current = first;
    for (let hop = 0; hop < RENAME_HOPS; hop++) {
      if (seen.has(current)) return { relatedReason: "rename_chain_loop" };
      seen.add(current);
      const { versions, complete } = await this.readHistory(current, since);
      // An incomplete history may hide the destination's real head: not verifiable.
      if (!complete) return { relatedReason: "related_history_incomplete" };
      const head = [...versions].sort((a, b) => a.uid - b.uid).at(-1);
      if (head?.deleted) {
        if (!head.relatedpath) return { relatedDeleted: true };
        current = head.relatedpath;
        continue;
      }
      if (head && head.text !== null) {
        const exact = !head.sha256 || !/^[0-9a-f]{64}$/u.test(head.sha256) || sha256(head.text) === head.sha256;
        return exact ? { relatedText: head.text } : { relatedReason: "related_bytes_unreadable" };
      }
      const text = await this.relatedText(current);
      return text === null ? { relatedReason: "renamed_target_unknown" } : { relatedText: text };
    }
    return { relatedReason: "rename_chain_too_long" };
  }

  /** The note at the path a rename gave it (inside the vault, at most 8 MiB), when it can be read. */
  private async relatedText(related: string): Promise<string | null> {
    const file = path.resolve(this.options.vaultRoot, related);
    const relative = path.relative(path.resolve(this.options.vaultRoot), file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    try {
      const info = await stat(file);
      if (info.size > 8 * 1024 * 1024) return null;
      const bytes = await readFile(file);
      const text = bytes.toString("utf8");
      return Buffer.from(text, "utf8").equals(bytes) ? text : null;
    } catch { return null; }
  }

  /** One notification per note and per day; digest-only proposals do not notify. */
  private notify(proposal: ProposalRow, now: number): void {
    const alerts = proposal.findings.filter(f => (f.severity ?? "alert") === "alert");
    if (!alerts.length) return;
    // Uncertain findings of a note are grouped: one notification per note and per day. A proven loss
    // not notified yet always notifies, even if the note was notified earlier that day; so does a loss of a write whose
    // publication is not confirmed (it may be real: nothing proves it false).
    const proven = alerts.filter(f => provenLoss(f) || unconfirmedLoss(f)).flatMap(provenSignatures);
    const already = this.options.ledger.provenNotified(proposal.path);
    const fresh = proven.filter(signature => !already.has(signature));
    const last = this.options.ledger.notice(proposal.path);
    // An abandoned surveillance always notifies.
    const abandoned = alerts.some(f => f.reason === "watch_abandoned_without_upload");
    if (last && now - last.notifiedAtMs < 24 * 3_600_000 && !fresh.length && !abandoned) return;
    this.options.ledger.recordNotice(proposal.path, now, proposal.id);
    this.options.ledger.recordProven(proposal.path, fresh, now);
  }

  private recordOperations(ledger: LedgerWrite[], published: Set<string>, findings: Finding[], versions: HistoryVersion[], now: number, proposalId?: string) {
    const lostServerShas = new Set(findings.filter(f => f.lostUid !== undefined && f.lostDevice && this.servers.has(f.lostDevice))
      .map(f => versions.find(v => v.uid === f.lostUid)?.sha256).filter(Boolean));
    const never = new Set(findings.filter(f => f.kind === "server_write_never_published").map(f => f.operationId));
    const missingContent = new Set(findings.filter(f => f.kind === "server_content_missing" || f.kind === "deleted_after_server_write")
      .map(f => f.operationId));
    const overwroteOthers = findings.some(f => f.kind === "server_overwrote_other");
    for (const write of ledger) {
      let state: OperationReconciliation["state"] = published.has(write.operationId) ? "uploaded" : "awaiting_upload";
      if (never.has(write.operationId)) state = "never_published";
      else if (lostServerShas.has(write.afterSha256)) state = "overwritten";
      else if (missingContent.has(write.operationId)) state = "content_missing";
      const involved = state === "never_published" || state === "overwritten" || state === "content_missing" ||
        (overwroteOthers && findings.some(f => f.kind === "server_overwrote_other" &&
          versions.find(v => v.uid === f.overwriterUid)?.sha256 === write.afterSha256));
      this.options.ledger.setOperationState(write.operationId, state, now, involved ? proposalId : undefined);
    }
  }
}

/** Reasons that leave a finding uncertain: it may not be a loss of the server's content. */
/** Rename links followed before a check reports the chain as not verifiable. */
const RENAME_HOPS = 8;

const UNCERTAIN_REASONS = new Set(["ambiguous_occurrence", "reception_not_proven", "place_not_found", "kept_in_conflict_copy",
  "raw_floor_ambiguous", "raw_floor_restored", "raw_floor_deleted", "format_equivalent", "plausible_retouch",
  "ledger_invariant_restored", "ledger_invariant_deleted", "ledger_invariant_ambiguous", "server_copy_differs_from_sync_head", "local_copy_missing", "local_copy_unreadable",
  "local_copy_order_differs"]);

/** Identities of a proven loss for notifications: one per occurrence (kind, write, line, occurrence number). */
function provenSignatures(f: Finding): string[] {
  const seen = new Map<string, number>();
  return f.missingLines.map(line => {
    const n = (seen.get(line) ?? 0) + 1;
    seen.set(line, n);
    return `${f.kind}|${f.operationId ?? ""}|${line}|${n}`;
  });
}

/** Body lines a write added (with their repetitions), for a finding that cites a write's lines. */
function addedLines(before: string | null, after: string | null): string[] {
  if (after === null) return [];
  const held = new Map<string, number>();
  for (const line of (before ?? "").split(/\r?\n/u)) held.set(line, (held.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of after.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const n = held.get(line) ?? 0;
    if (n > 0) held.set(line, n - 1); else added.push(line);
  }
  return added;
}

/** A loss of server lines whose publication is not confirmed: notified like a proven loss, never grouped. */
function unconfirmedLoss(f: Finding): boolean {
  return f.reason === "publication_unconfirmed" && f.missingLines.length > 0;
}

/** A loss the bytes prove: not a check that could not judge, not an uncertain reading. */
function provenLoss(f: Finding): boolean {
  if (f.kind === "check_unverified" || f.kind === "deleted_note_restored" || f.certainty === "unknown") return false;
  return !UNCERTAIN_REASONS.has(f.reason ?? "");
}

/** The failed stage is internal alert metadata; the check and proposal API already exposes the reason. */
function publicFindings(findings: Finding[]): Finding[] {
  return findings.map(({ checkFailure: _, ...finding }) => finding);
}

function sameFindings(left: Finding[], right: Finding[]): boolean {
  // Reason, severity and certainty are part of a finding: a loss that becomes proven is a new finding.
  const key = (items: Finding[]) => items.map(f => `${f.kind}:${f.path}:${f.lostUid}:${f.overwriterUid}:${f.operationId}:${f.reason ?? ""}:${f.checkFailure ?? ""}:${f.severity ?? "alert"}:${f.certainty ?? ""}:${[...f.missingLines].sort().join("\n")}:${[...f.revivedLines].sort().join("\n")}`).sort().join("\u0001");
  return key(left) === key(right);
}

export function contentSha256(text: string): string {
  return sha256(text);
}

/** A text's lines as the reconciler compares them (normalized line endings, no final empty line). */
function textLines(text: string): string[] {
  const lines = normalizeText(text).split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
