import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import type { Finding } from "./detect.js";

/**
 * An alert is one finding of severity `alert`, identified by what defines it inside its vault: the note's identity,
 * the kind, the governed operation involved, the lines it cites, and for an overwrite the two Sync versions. The ledger and the alert notes
 * belong to one vault, so no spelling of the vault's path enters the identifier: a link, another drive-letter case or
 * a moved vault give the same identifier. The same alert seen again (a restart, a retry, a second pass) has the same
 * identifier, in the ledger, in the alert note and through MCP.
 */
export type AlertState = "open" | "closed";

/** What the alert note says now: never written, written open, written closed, or removed by a person. */
export type AlertNoteState = "none" | "open" | "closed" | "gone";

/**
 * 0: an alert with its own note (it cites no line). 1/2: history outage member/incident. 3/4: Sync delay member (the
 * late part of an alert, rule 1 in `classifyCitations`)/incident. 5: a disappearance, with its own note (rule 2 in
 * `disappearances`). 6: the incident of a Sync delay longer than six hours (its members stay in the delay incident).
 */
export type AlertGrouping = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type IncidentReason = "history_unreachable" | "sync_delayed" | "sync_delay_exceeded";
/** The incidents' groupings: vault-wide rows, without a note path of their own. */
export const INCIDENT_GROUPINGS: readonly AlertGrouping[] = [2, 4, 6];

export type AlertRow = {
  alertId: string;
  /** The note the alert is about ("" for an incident, which concerns the vault). */
  path: string;
  kind: Finding["kind"];
  /**
   * The finding as first recorded: the note is rendered from it, so a retry renders the very same bytes. For a
   * disappearance, `constats` lists the kinds of alert that cited its lines when it was recorded.
   */
  finding: Finding & { affected?: string[]; constats?: Finding["kind"][] };
  state: AlertState;
  /** Each change of state adds one; the note follows the revisions. */
  revision: number;
  createdAtMs: number;
  /** Observed time (both clocks, downtime not counted) when the alert's episode began: every deadline counts from it. */
  openedObservedMs: number;
  /** The episode the alert belongs to (null only for a row an older build inserted, until the next pass). */
  episodeId: number | null;
  closedAtMs: number | null;
  grouping: AlertGrouping;
  /** A cited occurrence was found missing from the server's copy (in its place). */
  localLoss: boolean;
  /** A Sync version held a cited line in its place and the newest no longer does: the loss was made in Sync. */
  syncLoss: boolean;
  /** A real loss: the bytes prove it (rule 1); its note is written at detection. */
  provenLoss: boolean;
  notePath: string | null;
  noteState: AlertNoteState;
  noteRevision: number;
  noteOperationId: string | null;
  /** `governed`: the receipt of the governed write. `existing`: a note already there bore this identifier. */
  noteReceipt: "governed" | "existing" | null;
  noteWrittenAtMs: number | null;
  noteError: string | null;
  noteAttempts: number;
  /** Consecutive failed attempts for the note's current target; reset by a committed write. */
  noteFailures: number;
  /** Each failed attempt moves to a new idempotency key: a key that ended without a commit is never reused. */
  noteKeySeq: number;
  /** Observed time before which no new attempt is made (backoff after a failure). */
  noteNextAttemptObservedMs: number;
};

/** Writes alert notes through the governed path (plan, apply, receipt), idempotent by key. */
export type AlertNoteWriter = {
  /** Vault-relative folder that holds the alert notes. */
  readonly folder: string;
  /** Exclusive creation of the alert note; a retry with the same key returns the same operation. */
  create(notePath: string, content: string, idempotencyKey: string, alertId: string): Promise<AlertNoteReceipt>;
  /** Frontmatter patch of the alert's state only; the rest of the note, and a person's edits, are kept. */
  setState(notePath: string, state: AlertState, closedAtIso: string, idempotencyKey: string): Promise<AlertNoteReceipt>;
};

/**
 * `committed`: the governed operation is committed. `existing`: a note already at this path bears this alert's
 * identifier (an earlier attempt whose receipt was lost). `missing`: the note no longer exists. `pending`: the operation
 * is still running elsewhere. `failed`: the operation ended without a commit (conflict, rejection): its key is spent.
 */
export type AlertNoteReceipt = { operationId: string | null; outcome: "committed" | "existing" | "missing" | "pending" | "failed"; reason?: string };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/**
 * Kinds whose Sync versions define the event (one version replaced another). Other findings cite the current head,
 * which moves with every upload while the loss stays the same: their versions never enter the identifier.
 */
const VERSIONED_KINDS = new Set<Finding["kind"]>(["server_overwrote_other", "other_overwrote_server", "server_overwrote_server", "other_overwrote_other"]);
const ALERT_NOTE_NAME = /^sra-[0-9a-f]{24}\.md$/u;

/** Stable identifier of an alert finding (`scope` only separates test fixtures; production leaves it empty). */
export function alertIdentity(scope: string | null, finding: Finding): string {
  const lines = (values: string[]) => [...values].sort();
  const defining = {
    v: 2,
    ...(scope ? { scope } : {}),
    note: normalizeVaultPathIdentity(finding.path),
    kind: finding.kind,
    operationId: finding.operationId ?? null,
    ...(VERSIONED_KINDS.has(finding.kind) ? { lostUid: finding.lostUid ?? null, overwriterUid: finding.overwriterUid ?? null } : {}),
    ...(finding.checkFailure === "history" ? { historyAccessFailure: true } : {}),
    missing: lines(finding.missingLines),
    revived: lines(finding.revivedLines),
  };
  return "sra-" + sha256(JSON.stringify(defining)).slice(0, 24);
}

/** The incident's reason separates independently open incidents in the same vault. */
export function incidentIdentity(scope: string | null, startedAtMs: number, collision = 0, incident: IncidentReason = "history_unreachable"): string {
  return "sra-" + sha256(JSON.stringify({ v: 2, ...(scope ? { scope } : {}), incident, startedAtMs,
    ...(collision ? { collision } : {}) })).slice(0, 24);
}

/** The alert findings of a proposal: digests are summaries, not alerts. */
export function alertFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter(f => f.severity !== "digest");
}

/**
 * The lines an alert cites that a late upload could explain (condition 1 of rule 1): the lost lines of a server write
 * Sync never showed or of server content missing with unknown intent, the lines only the server's copy has while it is
 * ahead of the Sync head, or the lines whose order differs between the server's copy and the Sync head.
 */
export function delayCapableLines(finding: Finding): string[] {
  if (finding.kind === "server_write_never_published" ||
    (finding.kind === "server_content_missing" && finding.certainty === "intent_unknown")) return finding.missingLines;
  if (finding.kind === "local_copy_diverged" && finding.reason === "server_copy_differs_from_sync_head") return finding.revivedLines;
  if (finding.kind === "local_copy_diverged" && finding.reason === "local_copy_order_differs") return finding.missingLines;
  return [];
}

/** Two alerts of a note continue one loss when they share the governed operation or a cited line, lost or revived. */
export function alertsLinked(a: Finding, b: Finding): boolean {
  if (a.operationId && a.operationId === b.operationId) return true;
  const lines = new Set([...a.missingLines, ...a.revivedLines]);
  return [...b.missingLines, ...b.revivedLines].some(line => lines.has(line));
}

/** The occurrence keys of a text's non-blank lines: the k-th occurrence of a line is `line` NUL `k`. */
function occurrenceKeys(lines: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return lines.filter(line => line.trim()).map(line => {
    const k = (seen.get(line) ?? 0) + 1;
    seen.set(line, k);
    return `${line}\u0000${k}`;
  });
}

/**
 * For each position of `a`, whether every longest common subsequence of `a` and `b` matches it (to any equal line of
 * `b`): the common length drops without it. Forward lengths row by row, backward rows recomputed per block from
 * checkpoints, so memory stays near (2 sqrt(n) + 2) rows of `b` whatever the sizes.
 */
function matchedInEveryLcs(a: readonly string[], b: readonly string[]): boolean[] {
  const n = a.length, m = b.length, width = m + 1;
  const backRow = (next: Int32Array, i: number, out: Int32Array) => {
    out[m] = 0;
    for (let j = m - 1; j >= 0; j--) out[j] = a[i] === b[j] ? next[j + 1] + 1 : Math.max(next[j], out[j + 1]);
  };
  const block = Math.max(1, Math.ceil(Math.sqrt(n)));
  // checkpoints[c] is the backward row at i = c * block (and the last at i = n).
  const checkpoints = new Map<number, Int32Array>();
  let row = new Int32Array(width);
  checkpoints.set(n, row);
  for (let i = n - 1; i >= 0; i--) {
    const out = new Int32Array(width);
    backRow(row, i, out);
    row = out;
    if (i % block === 0) checkpoints.set(i, row);
  }
  const total = row[0];
  const essential = new Array<boolean>(n).fill(false);
  let forward = new Int32Array(width);
  for (let start = 0; start < n; start += block) {
    const stop = Math.min(n, start + block);
    // Backward rows start + 1 .. stop, from the checkpoint at stop.
    const rows = new Array<Int32Array>(stop - start);
    let cur = checkpoints.get(stop)!;
    rows[stop - start - 1] = cur;
    for (let i = stop - 1; i > start; i--) {
      const out = new Int32Array(width);
      backRow(cur, i, out);
      cur = out;
      rows[i - start - 1] = cur;
    }
    for (let i = start; i < stop; i++) {
      const after = rows[i - start];
      let without = 0;
      for (let j = 0; j <= m; j++) if (forward[j] + after[j] > without) without = forward[j] + after[j];
      essential[i] = without < total;
      const next = new Int32Array(width);
      for (let j = 1; j <= m; j++) next[j] = a[i] === b[j - 1] ? forward[j - 1] + 1 : Math.max(forward[j], next[j - 1]);
      forward = next;
    }
  }
  return essential;
}

/**
 * The occurrences of `reference` that `copy` holds certainly in their place: present in the copy, and in every longest
 * common subsequence of the two (blank lines aside), an occurrence of the reference matched to any equal line of the
 * copy. Lines added or removed elsewhere leave the others in place, even a copy of a line added before it; a changed
 * order takes at least one of the lines it moves out of every such subsequence. Read line by line (`heldInPlace`: all
 * the occurrences of a line): the common prefix and suffix, and the lines only one side has, do not change that
 * reading, so the table covers only what remains.
 */
export function occurrencesInPlace(reference: readonly string[], copy: readonly string[]): Set<string> {
  const keys = occurrenceKeys(reference);
  const inCopy = new Set(copy);
  const ref = reference.filter(line => line.trim());
  const refAt = ref.map((_, i) => i).filter(i => inCopy.has(ref[i]));
  const inRef = new Set(ref);
  const b = copy.filter(line => line.trim() && inRef.has(line));
  const a = refAt.map(i => ref[i]);
  let lo = 0, hi = a.length, end = b.length;
  while (lo < hi && lo < end && a[lo] === b[lo]) lo++;
  while (hi > lo && end > lo && a[hi - 1] === b[end - 1]) { hi--; end--; }
  const middle = matchedInEveryLcs(a.slice(lo, hi), b.slice(lo, end));
  const placed = new Set<string>();
  refAt.forEach((at, i) => { if (i < lo || i >= hi || middle[i - lo]) placed.add(keys[at]); });
  return placed;
}

/** Whether `copy` holds every occurrence `reference` has of `line`, each in its place (and the line is in `reference`). */
function heldInPlace(line: string, reference: readonly string[], placed: ReadonlySet<string>): boolean {
  const need = line.trim() ? reference.filter(l => l === line).length : 0;
  if (!need) return false;
  for (let k = 1; k <= need; k++) if (!placed.has(`${line}\u0000${k}`)) return false;
  return true;
}

/** What Sync held of the cited lines, from the versions of a complete history read (rule 1). */
export type SyncHeld = {
  /** Lines a version held (condition 3): Sync received them, they are not late. */
  held: Set<string>;
  /** Lines a version held that the newest version no longer holds: a loss made in Sync, even before the server receives it. */
  lost: Set<string>;
};

/**
 * What Sync held of the cited lines: a line of the server's last governed result held in its place, any other line held
 * at all. `versions` are oldest first; a deleted version (null) holds nothing.
 */
export function syncHeldLines(last: readonly string[] | undefined, versions: readonly (readonly string[] | null)[], lines: Iterable<string>): SyncHeld {
  const wanted = [...new Set(lines)];
  const holds = (version: readonly string[] | null): Set<string> => {
    if (!version) return new Set();
    const placed = last ? occurrencesInPlace(last, version) : undefined;
    const present = new Set(version);
    return new Set(wanted.filter(line => last && placed && last.includes(line) ? heldInPlace(line, last, placed) : present.has(line)));
  };
  const held = new Set<string>();
  for (const version of versions) for (const line of holds(version)) held.add(line);
  const newest = versions.length ? holds(versions[versions.length - 1]) : new Set<string>();
  return { held, lost: new Set([...held].filter(line => !newest.has(line))) };
}

/** Readings that prove no loss by themselves: a check that could not judge, an occurrence it could not place. */
const UNJUDGED_REASONS = new Set(["ambiguous_occurrence", "reception_not_proven", "place_not_found", "kept_in_conflict_copy",
  "raw_floor_ambiguous", "raw_floor_restored", "raw_floor_deleted", "format_equivalent", "plausible_retouch",
  "ledger_invariant_restored", "ledger_invariant_deleted", "ledger_invariant_ambiguous", "local_copy_missing", "local_copy_unreadable",
  "publication_unconfirmed"]);

/** Whether an alert can prove a loss: not a check that could not judge, not an uncertain reading. */
export function judgesLoss(finding: Finding): boolean {
  if (finding.kind === "check_unverified" || finding.kind === "deleted_note_restored" || finding.certainty === "unknown") return false;
  return !UNJUDGED_REASONS.has(finding.reason ?? "");
}

/** What rule 1 reads about a note, besides the alert. */
export type DelayEvidence = {
  /** The note as the server's last governed write left it (its lines); undefined when no write is known. */
  last?: readonly string[];
  /** The server's copy now (its lines); undefined when it cannot be read. */
  copy?: readonly string[];
  /** What the Sync versions of the last complete check held of the cited lines (`syncHeldLines`); undefined without one. */
  syncHeld?: Readonly<SyncHeld>;
  /** Lines of the note's open Sync delay members: without a complete history, a line stays late only if it was. */
  wasLate: ReadonlySet<string>;
  /** Lines of the note's open disappearances: a loss never turns back into a delay. */
  disappeared: ReadonlySet<string>;
};
/** Rule 1's verdict on one alert: its late lines, its lost lines, and among these the ones the bytes prove lost. */
export type CitationVerdict = { late: string[]; lost: string[]; proven: string[]; localLoss: string[]; syncLoss: string[] };

/**
 * Rule 1, the only place it is decided: is each line an alert cites late (Sync has not received it) or has it
 * disappeared? A line is late only when (1) the alert can come from a late upload (`delayCapableLines`), (2) the
 * server's copy still holds it in its place, every occurrence of the server's last governed result in every longest
 * common subsequence (order kept, not only the count), (3) no Sync version of a complete check held it there (without
 * one, only if it was late already), and (4) no open disappearance holds it. Otherwise it disappeared: a lost line
 * order, a loss made in Sync, a line the copy lost. A disappeared line is proven lost when the copy lost it in its
 * place or Sync lost it (a version held it there, the newest no longer does), and the alert can judge (`judgesLoss`):
 * a real loss, noted at detection. A line both the copy and the newest Sync version hold is not proven lost.
 */
export function classifyCitations(finding: Finding, evidence: DelayEvidence): CitationVerdict {
  const capable = new Set(delayCapableLines(finding));
  const placed = evidence.last && evidence.copy ? occurrencesInPlace(evidence.last, evidence.copy) : undefined;
  const verdict: CitationVerdict = { late: [], lost: [], proven: [], localLoss: [], syncLoss: [] };
  for (const line of citedLines(finding)) {
    const kept = placed !== undefined && heldInPlace(line, evidence.last!, placed);
    const lostLocally = placed !== undefined && !kept && evidence.last!.includes(line) && line.trim() !== "";
    const lostInSync = evidence.syncHeld?.lost.has(line) ?? false;
    const neverInSync = evidence.syncHeld ? !evidence.syncHeld.held.has(line) : evidence.wasLate.has(line);
    if (capable.has(line) && kept && neverInSync && !evidence.disappeared.has(line)) {
      verdict.late.push(line);
      continue;
    }
    verdict.lost.push(line);
    if (lostLocally) verdict.localLoss.push(line);
    if (lostInSync) verdict.syncLoss.push(line);
    if ((lostLocally || lostInSync) && judgesLoss(finding)) verdict.proven.push(line);
  }
  return verdict;
}

/** An alert restricted to some of the lines it cites (each kept with its own repetitions). */
export function restrictedFinding(finding: Finding, lines: readonly string[]): Finding {
  const keep = new Set(lines);
  return { ...finding, missingLines: finding.missingLines.filter(line => keep.has(line)),
    revivedLines: finding.revivedLines.filter(line => keep.has(line)) };
}

/** A failed history read with no cited lines or operation belongs to the vault's incident. */
export function groupedInIncident(finding: Finding): boolean {
  return finding.kind === "check_unverified" && finding.checkFailure === "history" &&
    finding.missingLines.length === 0 && finding.revivedLines.length === 0 && !finding.operationId;
}

/** The lines an alert cites, lost or revived, each once, in the order it cites them. */
export function citedLines(finding: Finding): string[] {
  return [...new Set([...finding.missingLines, ...finding.revivedLines])];
}

/** Identifier of a disappearance: the note's identity and the lines it holds as first recorded, nothing else. */
export function disappearanceIdentity(scope: string | null, notePath: string, lines: readonly string[]): string {
  return "sra-" + sha256(JSON.stringify({ v: 2, ...(scope ? { scope } : {}), note: normalizeVaultPathIdentity(notePath),
    disappearance: [...new Set(lines)].sort() })).slice(0, 24);
}

/**
 * A disappearance of the note a pass may keep (open) or reopen (closed less than 30 observed minutes ago); `noted` once
 * its note was attempted.
 */
export type KnownDisappearance = { alertId: string; finding: AlertRow["finding"]; lines: string[]; open: boolean; noted: boolean };
/** Lost lines an alert of this pass cites, with what rule 1 proved about them. */
export type LostCitation = { finding: Finding; lines: string[]; proven?: string[]; localLoss?: string[]; syncLoss?: string[] };
export type Disappearance = { alertId: string; finding: AlertRow["finding"]; lines: string[]; members: LostCitation[] };

/** The kind a new disappearance's note leads with when several alerts cite its lines (the most specific first). */
const KIND_ORDER: Finding["kind"][] = ["server_content_missing", "other_overwrote_server", "server_overwrote_server", "deleted_after_server_write",
  "server_overwrote_other", "other_overwrote_other", "server_write_never_published", "conflict_copy_overwritten", "conflict_copy_pending",
  "overlapping_edit", "deleted_note_restored", "local_copy_diverged", "check_unverified"];
const kindRank = (kind: Finding["kind"]) => (KIND_ORDER.indexOf(kind) + KIND_ORDER.length + 1) % (KIND_ORDER.length + 1);

/**
 * Rule of identity of a disappearance, the only place it is decided. A disappearance is the content of one note found
 * lost together: lost lines cited together by one alert, or by alerts of the same write, in one pass (transitively). Its
 * identifier comes
 * from the note's identity and its lines when first recorded (`disappearanceIdentity`), never from the kind of alert,
 * a Sync version or the lines still missing later. Every later alert citing one of its lines belongs to it (another
 * kind, another overwriting version, part of the lines restored); until its note is written, lines cited together with
 * its own join it (one removal seen in stages stays one note); after, they are a new disappearance with its own note.
 * It stays open while an alert of the note (`cited`: every line the note's alerts cite in this pass) cites one of its
 * lines, or while one of its lost lines is not `established` (back on the server's copy, unless the server's own
 * writes removed it): it closes only when all its content is back. A disappearance closed less than 30 observed
 * minutes ago reopens when lines of it alone are lost again. One disappearance, one identifier, one note.
 */
export function disappearances(scope: string | null, notePath: string, known: readonly KnownDisappearance[],
  lost: readonly LostCitation[], cited: ReadonlySet<string>, established: (line: string) => boolean): Disappearance[] {
  const kept: KnownDisappearance[] = [];
  const held = new Set<string>();
  for (const d of known) {
    const own = new Set(d.lines);
    const keep = d.open
      ? d.lines.some(line => cited.has(line)) || d.finding.missingLines.some(line => !established(line))
      : lost.some(c => c.lines.some(line => own.has(line)) && c.lines.every(line => own.has(line)));
    if (!keep) continue;
    kept.push(d);
    for (const line of d.lines) held.add(line);
  }
  // Lines no disappearance holds, joined when one alert cites them together; a kept open disappearance whose note was
  // never attempted joins its group and takes its lines.
  const parent = new Map<string, string>();
  for (const c of lost) for (const line of c.lines) if (!held.has(line)) parent.set("l:" + line, "l:" + line);
  const absorbing = kept.filter(d => d.open && !d.noted);
  for (const d of absorbing) parent.set("d:" + d.alertId, "d:" + d.alertId);
  const root = (node: string): string => parent.get(node) === node ? node : root(parent.get(node)!);
  const rank = (node: string) => node.startsWith("d:") ? absorbing.findIndex(d => "d:" + d.alertId === node) : absorbing.length;
  const operations = [...new Set(lost.map(c => c.finding.operationId).filter(op => op !== undefined))];
  const together = [...lost.map(c => c.lines), ...operations.map(op => lost.filter(c => c.finding.operationId === op).flatMap(c => c.lines))];
  for (const lines of together) {
    const nodes = [...lines.filter(line => !held.has(line)).map(line => "l:" + line),
      ...absorbing.filter(d => d.lines.some(line => lines.includes(line))).map(d => "d:" + d.alertId)];
    for (const node of nodes.slice(1)) {
      // The oldest disappearance stays the root of its group.
      const [a, b] = [root(node), root(nodes[0])].sort((x, y) => rank(x) - rank(y));
      if (a !== b) parent.set(b, a);
    }
  }
  const extra = new Map<string, string[]>();
  for (const node of parent.keys()) {
    if (!node.startsWith("l:")) continue;
    const r = root(node);
    extra.set(r, [...(extra.get(r) ?? []), node.slice(2)]);
  }
  const membersOf = (lines: readonly string[]) => lost.filter(c => c.lines.some(line => lines.includes(line)));
  const result: Disappearance[] = kept.map(d => {
    const added = extra.get("d:" + d.alertId) ?? [];
    extra.delete("d:" + d.alertId);
    const lines = [...d.lines, ...added];
    const members = membersOf(lines);
    return { alertId: d.alertId, lines, members, finding: added.length ? extendedFinding(d.finding, added, members) : d.finding };
  });
  for (const [r, lines] of extra) {
    if (r.startsWith("d:")) continue;
    const members = membersOf(lines);
    result.push({ alertId: disappearanceIdentity(scope, notePath, lines), finding: disappearanceFinding(notePath, lines, members), lines, members });
  }
  return result;
}

/** How many times the alerts of a disappearance cite a line at most, as lost or revived. */
function multiplicity(members: readonly LostCitation[], pick: (f: Finding) => string[], line: string): number {
  return Math.max(0, ...members.map(m => pick(m.finding).filter(l => l === line).length));
}

/** A disappearance not yet noted, with lines cited together with its own: its facts stay, the lines are added. */
function extendedFinding(finding: AlertRow["finding"], added: string[], members: LostCitation[]): AlertRow["finding"] {
  const missing = added.filter(line => multiplicity(members, f => f.missingLines, line) > 0);
  const revived = added.filter(line => !missing.includes(line));
  const constats = [...new Set([...(finding.constats ?? [finding.kind]), ...members.map(m => m.finding.kind)])].sort((a, b) => kindRank(a) - kindRank(b));
  return {
    ...finding,
    missingLines: [...finding.missingLines, ...missing.flatMap(line => Array<string>(multiplicity(members, f => f.missingLines, line)).fill(line))],
    revivedLines: [...finding.revivedLines, ...revived.flatMap(line => Array<string>(multiplicity(members, f => f.revivedLines, line)).fill(line))],
    ...(constats.length > 1 ? { constats } : {}),
  };
}

/** What a new disappearance's note says: the leading alert's facts, restricted to the disappearance's lines. */
function disappearanceFinding(notePath: string, lines: string[], members: LostCitation[]): AlertRow["finding"] {
  const lead = [...members].sort((a, b) => kindRank(a.finding.kind) - kindRank(b.finding.kind))[0].finding;
  const missingLines = lines.flatMap(line => Array<string>(multiplicity(members, f => f.missingLines, line)).fill(line));
  const revivedLines = lines.filter(line => !missingLines.includes(line)).flatMap(line => Array<string>(multiplicity(members, f => f.revivedLines, line)).fill(line));
  const constats = [...new Set(members.map(m => m.finding.kind))].sort((a, b) => kindRank(a) - kindRank(b));
  const { missingLines: _m, revivedLines: _r, checkFailure: _c, ...facts } = lead;
  return { ...facts, path: notePath, missingLines, revivedLines, ...(constats.length > 1 ? { constats } : {}) };
}

function folderOf(folder: string): string {
  return folder.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
}

/** Vault-relative path of the alert note, named by its identifier. */
export function alertNotePath(folder: string, alertId: string): string {
  return path.posix.join(folderOf(folder), `${alertId}.md`);
}

/** Whether a name is an alert note's name (`sra-` and 24 hex digits). */
export function isAlertNoteName(name: string): boolean {
  return ALERT_NOTE_NAME.test(name);
}

/**
 * Whether a governed write is one of the server's alert notes: directly in the alert folder, named by an identifier,
 * and bearing that identifier in its frontmatter. Any other note of that folder stays watched.
 */
export function isAlertNoteWrite(folder: string | undefined, notePath: string, afterText: string | null | undefined): boolean {
  if (!folder) return false;
  const target = normalizeVaultPathIdentity(notePath.replace(/\\/gu, "/").replace(/^\/+/u, ""));
  const dir = path.posix.dirname(target), name = path.posix.basename(target);
  if (normalizeVaultPathIdentity(folderOf(folder)).toLowerCase() !== dir.toLowerCase() || !isAlertNoteName(name)) return false;
  return typeof afterText === "string" && new RegExp(`^sync_alert_id: "?${name.slice(0, -3)}"?$`, "mu").test(afterText);
}

const MEANING: Record<string, string> = {
  server_overwrote_other: "Le serveur a envoyé une version qui a remplacé celle d'un autre appareil, qu'il n'avait pas reçue : des lignes de cette version ne sont plus dans la note.",
  other_overwrote_server: "Un autre appareil a envoyé une version qui a remplacé celle du serveur : des lignes écrites par le serveur ne sont plus dans la note.",
  server_content_missing: "Des lignes ajoutées par une écriture gouvernée du serveur ne sont plus dans la note.",
  server_write_never_published: "Une écriture gouvernée du serveur n'est jamais arrivée dans Sync.",
  overlapping_edit: "Le serveur et un autre appareil ont modifié les mêmes lignes.",
  conflict_copy_overwritten: "Une copie de conflit a été écrasée.",
  conflict_copy_pending: "Des lignes ne survivent que dans une copie de conflit.",
  deleted_after_server_write: "La note a été supprimée après une écriture gouvernée du serveur.",
  local_copy_diverged: "La copie de la note sur le serveur diffère de la dernière version Sync.",
  check_unverified: "La note n'a pas pu être contrôlée : une perte ne peut pas être exclue.",
  deleted_note_restored: "Une note supprimée a été restaurée.",
};

const MAX_LINES = 40;
const MAX_LINE_CHARS = 300;

function quoted(lines: string[]): string[] {
  const shown = lines.slice(0, MAX_LINES).map(line => "> " + (line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + " …" : line).replace(/\s+$/u, ""));
  if (lines.length > MAX_LINES) shown.push(`> … et ${lines.length - MAX_LINES} lignes de plus`);
  return shown;
}

/** Wikilink target for a note path (no extension for Markdown). */
function link(notePath: string): string {
  return notePath.replace(/\.md$/iu, "").replace(/[[\]|#^]/gu, " ");
}

function frontmatter(alert: Pick<AlertRow, "alertId" | "kind" | "createdAtMs">): string[] {
  return ["---", `sync_alert_id: ${alert.alertId}`, "sync_alert_state: open", `sync_alert_kind: ${alert.kind}`,
    `sync_alert_since: "${new Date(alert.createdAtMs).toISOString()}"`, "---"];
}

/** The alert note as first written. It depends only on the stored alert, so a retry renders the same bytes. */
export function renderAlertNote(alert: Pick<AlertRow, "alertId" | "path" | "kind" | "finding" | "createdAtMs" | "grouping">): string {
  if (INCIDENT_GROUPINGS.includes(alert.grouping)) return renderIncidentNote(alert);
  const f = alert.finding;
  const since = new Date(alert.createdAtMs).toISOString();
  const lines = [
    ...frontmatter(alert),
    `Alerte Sync sur [[${link(alert.path)}]] (\`${alert.path.replace(/`/gu, "'")}\`).`,
    "",
    MEANING[alert.kind] ?? `Constat : ${alert.kind}.`,
    ...(f.constats && f.constats.length > 1 ? ["", `Une même disparition, citée par plusieurs constats : ${f.constats.join(", ")}.`] : []),
    "",
    "## Depuis quand",
    "",
    `Enregistrée par le réconciliateur du serveur le ${since}.`,
  ];
  if (f.lostUid !== undefined) lines.push(`Version perdue : version Sync ${f.lostUid}${f.lostDevice ? ` de ${f.lostDevice}` : ""}.`);
  if (f.overwriterUid !== undefined) lines.push(`Remplacée par : version Sync ${f.overwriterUid}${f.overwriterDevice ? ` de ${f.overwriterDevice}` : ""}.`);
  if (f.operationId) lines.push(`Opération gouvernée : ${f.operationId}.`);
  if (f.missingLines.length) lines.push("", "## Ce qui a disparu", "", ...quoted(f.missingLines));
  if (f.revivedLines.length) lines.push("", "## Ce qui est revenu", "", ...quoted(f.revivedLines));
  lines.push(
    "",
    "## Comment récupérer",
    "",
    "- Rien n'a été modifié dans la note : le serveur n'applique jamais une réparation de lui-même.",
    `- Le serveur garde une proposition de réparation pour cette note. Lisez-la avec l'outil MCP \`obsidian_sync_alerts\` (alerte \`${alert.alertId}\`), ou avec \`GET /sync-reconciler\`.`,
    f.lostUid !== undefined
      ? `- La version perdue est aussi dans l'historique des versions Sync de la note (version ${f.lostUid}).`
      : "- Les versions antérieures sont dans l'historique des versions Sync de la note et dans la récupération de fichiers.",
    "- Quand tout ce contenu est de nouveau dans la note, le contrôle suivant ferme cette alerte : son état passe à « closed » ici. Un retour partiel la laisse ouverte.",
    "- Supprimer cette note vaut traitement : elle n'est pas réécrite, sauf si la perte revient plus tard.",
    "",
  );
  return lines.join("\n");
}

/** The vault's incident note (history unreadable, Sync late, Sync late for more than six hours), with its notes. */
function renderIncidentNote(alert: Pick<AlertRow, "alertId" | "kind" | "finding" | "createdAtMs">): string {
  const since = new Date(alert.createdAtMs).toISOString();
  const affected = alert.finding.affected ?? [];
  const reason = alert.finding.reason as IncidentReason | undefined;
  const text = reason === "sync_delayed" ? {
    title: "Incident Sync : Sync en retard.",
    meaning: "Sync ne présente pas encore certaines lignes conservées à leur place dans la copie du serveur. L'outil MCP liste chaque alerte et ses lignes.",
    todo: ["- Suivre les alertes dans `obsidian_sync_alerts`. Une ligne perdue (copie du serveur, ou perte faite dans Sync) en sort aussitôt et a sa propre note.",
      "- L'incident se ferme quand Sync a reçu toutes ses lignes : son état passe à « closed » ici."],
  } : reason === "sync_delay_exceeded" ? {
    title: "Incident Sync : Sync en retard depuis plus de six heures.",
    meaning: "Six heures après, Sync ne présente toujours pas certaines lignes conservées à leur place dans la copie du serveur. Elles restent dans l'incident « Sync en retard » et l'outil MCP liste chaque alerte.",
    todo: ["- Vérifier que le client Sync du serveur envoie bien ses modifications.",
      "- L'incident se ferme quand plus aucune ligne n'attend depuis six heures : son état passe à « closed » ici."],
  } : {
    title: "Incident Sync : l'historique Sync ne peut pas être lu.",
    meaning: "Les contrôles des notes écrites par le serveur sont en attente : une perte ne peut pas être exclue tant que l'historique ne répond pas.",
    todo: ["- Au retour de l'historique, les notes sont contrôlées aussitôt ; une perte trouvée aura sa propre note d'alerte.",
      "- Quand l'historique répond de nouveau, cet incident se ferme : son état passe à « closed » ici."],
  };
  return [
    ...frontmatter(alert),
    text.title,
    "",
    text.meaning,
    "",
    "## Depuis quand",
    "",
    `Depuis le ${since}.`,
    "",
    "## Notes concernées",
    "",
    ...(affected.length ? affected.map(p => `- [[${link(p)}]]`) : ["- (liste à jour dans l'outil MCP `obsidian_sync_alerts`)"]),
    "",
    "## Que faire",
    "",
    "- Vérifier la connexion du serveur et son client Sync.",
    ...text.todo,
    "",
  ].join("\n");
}
