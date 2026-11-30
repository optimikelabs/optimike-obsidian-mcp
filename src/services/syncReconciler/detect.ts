/**
 * Detects Obsidian Sync overwrites from a note's version history.
 *
 * A Sync upload carries no parent version, so the history alone cannot say what
 * each device had when it saved. This module rebuilds the document Sync should
 * have produced: it replays every version onto the previous result with a
 * three-way merge against that version's base, then compares the result with the
 * head. Lines are counted per section and with their repetitions, so losing one
 * of two "- [ ] Relire", or a paragraph that ends up in two sections, is visible.
 *
 * Bases: a server version written through a governed operation uses the exact
 * bytes the write replaced (from the ledger), even when Sync never uploaded them.
 * Another version uses at least its own device's previous version; a version that
 * reached Sync more than `deltaMs` earlier is assumed received; inside that window
 * the closest by content wins. A version that is only the merge of two versions
 * already replayed adds nothing and is skipped.
 */
import { parseDocument } from "yaml";
import { counts, lineDistance, replayMerge, splitLines, merge3, type ReplayConflict } from "./merge3.js";
import { anchoredCount, insertedPlaces, insertionIndex, linesOf, mapAnchored, normalizeText, placeCount, placeIntact, placeOfAnchored,
  totalCount, type Anchored, type MissingOccurrence, type Place } from "./serverContent.js";

export type HistoryVersion = {
  uid: number;
  device: string;
  /** Arrival time on the Sync server, in milliseconds. */
  ts: number;
  deleted: boolean;
  sha256: string | null;
  text: string | null;
};

export type LedgerWrite = {
  operationId: string;
  path: string;
  beforeSha256: string;
  afterSha256: string;
  beforeText: string | null;
  afterText: string | null;
  committedAtMs: number;
};

export type FindingKind =
  | "server_overwrote_other"
  | "other_overwrote_server"
  | "other_overwrote_other"
  | "server_overwrote_server"
  | "server_write_never_published"
  | "conflict_copy_overwritten"
  | "overlapping_edit"
  | "deleted_after_server_write"
  | "conflict_copy_pending"
  | "server_content_missing"
  | "local_copy_diverged"
  | "check_unverified"
  | "deleted_note_restored";

export type Finding = {
  kind: FindingKind;
  path: string;
  /** Version whose content was lost (absent for an unpublished server write). */
  lostUid?: number;
  lostDevice?: string;
  overwriterUid?: number;
  overwriterDevice?: string;
  operationId?: string;
  missingLines: string[];
  revivedLines: string[];
  /** The history cannot settle this case; a person must look. */
  certainty?: "unknown" | "intent_unknown";
  /** `digest`: the history proves a device had the line, then changed it (daily summary, not an alert). */
  severity?: "alert" | "digest";
  /** Why a check could not judge (check_unverified). */
  reason?: string;
};

export type DetectionInput = {
  path: string;
  versions: HistoryVersion[];
  /** Conflict copies of the same note: path, history and current local text. */
  conflictCopies?: Array<{ path: string; versions: HistoryVersion[]; localText: string | null }>;
  ledger: LedgerWrite[];
  serverDevices: ReadonlySet<string>;
  deltaMs: number;
  /** Writes committed after this time are too recent to be judged unpublished. */
  unpublishedBeforeMs: number;
  /** Frontmatter keys rewritten automatically on each save (managed dates). */
  managedKeys?: readonly string[];
  /** The server's own copy of the note, when it may differ from the Sync head (diverged copies). */
  localText?: string | null;
  /** Current text of the other notes in the same folder: a renamed note keeps the server write there. */
  siblingTexts?: readonly string[];
};

export type Detection = {
  findings: Finding[];
  head: HistoryVersion | undefined;
  /** Text Sync should have produced, when the replay succeeded. */
  expected?: string;
  conflicts: ReplayConflict[];
  /** Overwritten versions found only by the pairwise reading, to merge back into the repair. */
  extraMerges?: Array<{ base: string; theirs: string }>;
  /** Server-written occurrences no longer at their place, to restore in the proposal. */
  serverMissing?: MissingOccurrence[];
  /** Frontmatter lines written by the server and missing from the head, to restore by key. */
  serverMissingFrontmatter?: Array<{ line: string; count: number; parent?: string }>;
  /** Conflict copies set aside by Sync, to merge into the proposal. */
  copyMerges?: Array<{ base: string; theirs: string }>;
  /** Lines that may legitimately occur several times (see detectOverwrites). */
  repeatable?: ReadonlySet<string>;
  bases: Map<number, string | null>;
  /** How each version was replayed (for diagnostics). */
  trace: Array<{ uid: number; device: string; ts: number; base: string; action: string; conflicts?: number }>;
  /** Ledger operations whose published bytes appear in the history. */
  publishedOperations: Set<string>;
};

const usable = (v: HistoryVersion) => !v.deleted && v.text !== null;

function managedMatcher(keys: readonly string[] | undefined) {
  const names = (keys ?? []).map(key => key.trim()).filter(Boolean);
  if (!names.length) return () => false;
  const escaped = names.map(key => key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const pattern = new RegExp(`^(?:${escaped.join("|")})\\s*:`, "u");
  return (line: string) => pattern.test(line);
}

type Keyed = { key: string; line: string }[];

/**
 * Content lines keyed by section. Frontmatter lines are one section, where managed
 * date keys are ignored; a heading is keyed by the section above it, so moving a
 * whole section is visible too. Blank lines carry no content.
 */
function keyedLines(text: string | null, isManaged: (line: string) => boolean): Keyed {
  if (text === null) return [];
  const lines = splitLines(text);
  const out: Keyed = [];
  let start = 0;
  if (lines[0]?.replace(/^﻿/u, "") === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        if (!line.trim()) continue;
        // A managed date's value is not content, but its presence shows which version a device had.
        if (isManaged(line)) out.push({ key: `${MANAGED}${line.slice(0, line.indexOf(":")).trim()}`, line: "" });
        else out.push({ key: `fm\u0000${line}`, line });
      }
      start = end + 1;
    }
  }
  let section = "";
  for (const line of lines.slice(start)) {
    if (!line.trim()) continue;
    out.push({ key: `${section}\u0000${line}`, line });
    if (/^#{1,6}\s/u.test(line)) section = line;
  }
  return out;
}

const MANAGED = "managed\u0000";
const reportable = (key: string) => !key.startsWith(MANAGED);

function keyCounts(keyed: Keyed): Map<string, number> {
  return counts(keyed.map(k => k.key));
}

const lineOf = (key: string) => key.slice(key.indexOf("\u0000") + 1);

function sameCounts(a: Map<string, number>, b: Map<string, number>) {
  if (a.size !== b.size) return false;
  for (const [k, n] of a) if (b.get(k) !== n) return false;
  return true;
}

function plus(a: Map<string, number>, b: Map<string, number>, minus?: Map<string, number>) {
  const out = new Map(a);
  for (const [k, n] of b) out.set(k, (out.get(k) ?? 0) + n);
  if (minus) for (const [k, n] of minus) out.set(k, (out.get(k) ?? 0) - n);
  for (const [k, n] of [...out]) if (n === 0) out.delete(k);
  return out;
}

function countDistance(a: Map<string, number>, b: Map<string, number>) {
  let d = 0;
  for (const [k, n] of a) d += Math.abs(n - (b.get(k) ?? 0));
  for (const [k, n] of b) if (!a.has(k)) d += n;
  return d;
}

/** Give managed lines of `text` the value they have in `current`. */
function alignManaged(text: string, current: string, isManaged: (line: string) => boolean): string {
  const values = new Map<string, string>();
  for (const line of splitLines(current)) if (isManaged(line)) values.set(line.slice(0, line.indexOf(":")).trim(), line);
  return splitLines(text).map(line => (isManaged(line) ? values.get(line.slice(0, line.indexOf(":")).trim()) ?? line : line)).join("\n");
}

type Step = { uid: number; device: string; ts: number; text: string; sha256: string | null; operationId?: string; synthetic?: boolean };

function latestWrite(ledger: LedgerWrite[], accept: (w: LedgerWrite) => boolean) {
  let found: LedgerWrite | undefined;
  for (const write of ledger) if (accept(write) && (!found || write.committedAtMs >= found.committedAtMs)) found = write;
  return found;
}

/** Line endings and a BOM are encoding: detection works on LF text (hashes stay those of the bytes). */
function normalizeInput(input: DetectionInput): DetectionInput {
  const version = (v: HistoryVersion): HistoryVersion => ({ ...v, text: normalizeText(v.text) });
  return {
    ...input,
    versions: input.versions.map(version),
    conflictCopies: input.conflictCopies?.map(c => ({ ...c, versions: c.versions.map(version), localText: normalizeText(c.localText) })),
    ledger: input.ledger.map(w => ({ ...w, beforeText: normalizeText(w.beforeText), afterText: normalizeText(w.afterText) })),
    ...(input.localText !== undefined ? { localText: normalizeText(input.localText) } : {}),
    ...(input.siblingTexts ? { siblingTexts: input.siblingTexts.map(t => normalizeText(t)) } : {}),
  };
}

/** The key of a "key: value" line, to recognise a value its author later replaced. */
function valueKey(line: string): string | undefined {
  const at = line.search(/\s?[:：]\s/u);
  return at > 0 ? line.slice(0, at).trim() : undefined;
}

/** Version bytes one check holds in memory; older versions beyond it are not judged. */
export const MAX_DETECTION_BYTES = 16 * 1024 * 1024;

export function detectOverwrites(original: DetectionInput): Detection {
  let input = normalizeInput(original);
  // Keep the newest versions within the byte budget; what is dropped is reported, never silent.
  let dropped = 0;
  {
    const sorted = [...input.versions].sort((a, b) => b.uid - a.uid);
    let bytes = 0;
    const kept = sorted.filter((v, i) => {
      bytes += v.text?.length ?? 0;
      const keep = i < 2 || bytes <= MAX_DETECTION_BYTES;
      if (!keep) dropped++;
      return keep;
    });
    if (dropped) input = { ...input, versions: kept };
  }
  const detection = detectNormalized(input);
  if (dropped) {
    detection.findings.push({ kind: "check_unverified", path: input.path, missingLines: [], revivedLines: [], certainty: "unknown",
      severity: "alert", reason: `history_too_large: ${dropped} older versions not judged` });
  }
  // A value its own author replaced later is not lost (the later value is what that author meant).
  const byUid = new Map(input.versions.map(v => [v.uid, v]));
  const ordered = [...input.versions].sort((a, b) => a.uid - b.uid).filter(usable);
  for (const f of detection.findings) {
    if (f.lostUid === undefined || !f.lostDevice || input.serverDevices.has(f.lostDevice) || f.kind === "conflict_copy_pending") continue;
    const later = ordered.filter(v => v.device === f.lostDevice && v.uid > f.lostUid!);
    if (!later.length || !byUid.get(f.lostUid)) continue;
    // Replaced by its author only when that author's later edit started from a base holding the value
    // and wrote another value for the same key; an edit made on a state that had already lost it is not.
    f.missingLines = f.missingLines.filter(line => {
      const key = valueKey(line);
      if (!key) return true;
      return !later.some(w => {
        const base = detection.bases.get(w.uid);
        const own = splitLines(w.text!);
        return base != null && splitLines(base).includes(line) && !own.includes(line) &&
          own.some(other => other !== line && valueKey(other) === key);
      });
    });
  }
  detection.findings = detection.findings.filter(f => f.missingLines.length || f.revivedLines.length || f.kind === "check_unverified" ||
    f.kind === "deleted_note_restored");
  detection.findings.push(...ledgerInvariant(input, detection));
  return detection;
}

function detectNormalized(input: DetectionInput): Detection {
  const isManaged = managedMatcher(input.managedKeys);
  const group = [...input.versions].sort((a, b) => a.uid - b.uid);
  const head = group.at(-1);
  const servers = input.serverDevices;
  const published = new Set<string>();
  for (const write of input.ledger) {
    if (group.some(v => v.sha256 === write.afterSha256 && servers.has(v.device))) published.add(write.operationId);
  }
  const bases = new Map<number, string | null>();
  const findings: Finding[] = [];

  // A note deleted or moved upstream after a server write that had not reached Sync, or right after
  // one, may have taken the write with it. A renamed copy must hold the lines at their place.
  if (head && !usable(head)) {
    const serverShas = new Set(group.filter(v => servers.has(v.device)).map(v => v.sha256));
    const content = (line: string) => Boolean(line.trim()) && line !== "---" && !isManaged(line);
    const writes = input.ledger.filter(w => w.beforeText !== null && w.afterText !== null && w.committedAtMs <= head.ts + 1_000 &&
      (w.committedAtMs >= head.ts - input.deltaMs || !serverShas.has(w.afterSha256))).sort((a, b) => a.committedAtMs - b.committedAtMs);
    const byWrite = new Map<string, string[]>();
    for (const w of writes) {
      for (const p of insertedPlaces(w.beforeText!, w.afterText!, content) ?? []) {
        const need = placeCount(w.afterText!, p.place) ?? p.held;
        const have = Math.max(0, ...(input.siblingTexts ?? []).map(t => placeCount(t, p.place) ?? 0));
        for (let i = have; i < need && i - have < p.inserted; i++) byWrite.set(w.operationId, [...(byWrite.get(w.operationId) ?? []), p.place.line]);
      }
    }
    for (const [operationId, lines] of byWrite) {
      findings.push({ kind: "deleted_after_server_write", path: input.path, operationId, overwriterUid: head.uid,
        overwriterDevice: head.device, missingLines: lines, revivedLines: [], certainty: "unknown" });
    }
    return { findings, head, conflicts: [], bases, trace: [], publishedOperations: published };
  }
  if (!head) return { findings, head, conflicts: [], bases, trace: [], publishedOperations: published };

  // Steps to replay: usable history versions, plus governed writes that never reached any version.
  const steps: Step[] = [];
  for (const v of group) if (usable(v)) steps.push({ uid: v.uid, device: v.device, ts: v.ts, text: v.text!, sha256: v.sha256 });
  const serverShas = new Set(group.filter(v => servers.has(v.device)).map(v => v.sha256));
  for (const write of input.ledger) {
    if (serverShas.has(write.afterSha256) || write.afterText === null || write.committedAtMs > input.unpublishedBeforeMs) continue;
    if (write.committedAtMs < (steps[0]?.ts ?? 0)) continue;
    const after = steps.findIndex(s => s.ts > write.committedAtMs);
    const uid = after < 0 ? (steps.at(-1)?.uid ?? 0) + 0.5 : (steps[after].uid - 0.5);
    steps.splice(after < 0 ? steps.length : after, 0,
      { uid, device: [...servers][0] ?? "server", ts: write.committedAtMs, text: write.afterText, sha256: write.afterSha256, operationId: write.operationId, synthetic: true });
  }
  if (!steps.length) return { findings, head, conflicts: [], bases, trace: [], publishedOperations: published };

  const keyedOf = new Map<number, Map<string, number>>();
  const keyed = (s: Step) => {
    let c = keyedOf.get(s.uid);
    if (!c) { c = keyCounts(keyedLines(s.text, isManaged)); keyedOf.set(s.uid, c); }
    return c;
  };
  const baseText = new Map<number, string | null>();
  const baseCountCache = new Map<number, Map<string, number>>();
  const baseCountsOf = (uid: number, text: string) => {
    let c = baseCountCache.get(uid);
    if (!c) { c = keyCounts(keyedLines(text, isManaged)); baseCountCache.set(uid, c); }
    return c;
  };

  /** Base of a step: exact for a governed server write, inferred otherwise. */
  let lastBase = "none";
  const trace: Detection["trace"] = [];
  const baseOf = (index: number): string | null => {
    const s = steps[index];
    if (servers.has(s.device)) {
      const write = s.operationId ? input.ledger.find(w => w.operationId === s.operationId)
        : latestWrite(input.ledger, w => w.afterSha256 === s.sha256 && w.committedAtMs <= s.ts + 60_000);
      if (write && write.beforeText !== null) {
        if (!s.operationId) s.operationId = write.operationId;
        lastBase = "ledger";
        return write.beforeText;
      }
    }
    const prior = steps.slice(0, index);
    if (!prior.length) return null;
    const own = [...prior].reverse().find(p => p.device === s.device && !p.synthetic);
    const old = [...prior].reverse().find(p => p.ts <= s.ts - input.deltaMs && !p.synthetic);
    const floor = Math.max(own?.uid ?? -Infinity, old?.uid ?? -Infinity);
    const candidates = prior.filter(p => p.uid >= floor && !p.synthetic);
    const fallback = old ?? [...prior].reverse().find(p => !p.synthetic) ?? prior.at(-1)!;
    if (!candidates.length) { lastBase = `fallback:${fallback.uid}`; return fallback.text; }
    const mine = keyed(s);
    let best = candidates[0];
    let bestDistance = Infinity;
    for (const c of candidates) {
      const d = countDistance(keyed(c), mine);
      if (d < bestDistance || (d === bestDistance && c.uid > best.uid)) { best = c; bestDistance = d; }
    }
    lastBase = `inferred:${best.uid}/${candidates.map(c => c.uid).join(",")}`;
    return best.text;
  };

  // Replay.
  // Lines repeatable by intent: present in the first version, or written twice by a governed write.
  // Any other line counts by presence: Sync itself duplicates lines when it merges on a stale base.
  const repeatable = new Set<string>(splitLines(steps[0].text).filter(line => line.trim()));
  // A governed write makes a line repeatable only when it adds an occurrence of a line already
  // present: a duplicate that Sync left in the server's copy does not count.
  for (const write of input.ledger) {
    const before = counts(splitLines(write.beforeText ?? ""));
    for (const [line, n] of counts(splitLines(write.afterText ?? ""))) {
      if (n > 1 && line.trim() && n > (before.get(line) ?? 0)) repeatable.add(line);
    }
  }
  let expected = steps[0].text;
  let expectedCounts = keyed(steps[0]);
  const contributor = new Map<string, Step>();
  for (const k of expectedCounts.keys()) contributor.set(k, steps[0]);
  const deleted = new Map<string, Step>();
  const conflicts: ReplayConflict[] = [];
  const conflictOwner: Array<{ step: Step; conflict: ReplayConflict }> = [];
  for (let i = 1; i < steps.length; i++) {
    const s = steps[i];
    const base = baseOf(i);
    baseText.set(s.uid, base);
    if (!s.synthetic) bases.set(s.uid, base);
    const mine = keyed(s);
    const note = (action: string, conflicts?: number) => trace.push({ uid: s.uid, device: s.device, ts: s.ts, base: lastBase, action, ...(conflicts ? { conflicts } : {}) });
    if (sameCounts(mine, expectedCounts)) { note("same"); continue; }
    if (base === null) continue;
    const baseCounts = keyCounts(keyedLines(base, isManaged));
    // A pure Sync merge of two earlier versions brings nothing new.
    if (!servers.has(s.device) || !s.operationId) {
      const prior = steps.slice(0, i).filter(p => !p.synthetic);
      const own = [...prior].reverse().find(p => p.device === s.device);
      // Own previous version + a newer version of another device, merged by the Sync client.
      const pureMerge = !!own && prior.some(other => {
        if (other.device === s.device || other.uid <= own.uid) return false;
        if (prior.some(p => p.device === other.device && p.uid > other.uid)) return false;
        const otherBase = baseText.get(other.uid);
        if (otherBase === undefined || otherBase === null) return false;
        return sameCounts(plus(keyed(own), keyed(other), baseCountsOf(other.uid, otherBase)), mine);
      });
      if (pureMerge) { note("pure-merge"); continue; }
    }
    // The server edits only through governed writes: a server version without one is a merge made
    // by its Sync client, whose removals are never intended. They are not replayed.
    let replayBase = base;
    if (servers.has(s.device) && !s.operationId) {
      const keep = counts(splitLines(s.text));
      replayBase = splitLines(base).filter(line => {
        if (!line.trim()) return true;
        const n = keep.get(line) ?? 0;
        if (n > 0) { keep.set(line, n - 1); return true; }
        return false;
      }).join("\n");
    }
    // Managed dates take the current value so that a rewritten timestamp never looks like an edit.
    const replay = replayMerge(expected, alignManaged(replayBase, expected, isManaged), alignManaged(s.text, expected, isManaged), repeatable);
    if (!replay) {
      conflicts.push({ ours: [], base: [], theirs: ["(note too large to replay)"] });
      continue;
    }
    const nextCounts = keyCounts(keyedLines(replay.text, isManaged));
    for (const [k, n] of nextCounts) if (n > (expectedCounts.get(k) ?? 0)) contributor.set(k, s);
    for (const [k, n] of expectedCounts) {
      if (n > (nextCounts.get(k) ?? 0) && (baseCounts.get(k) ?? 0) > (mine.get(k) ?? 0)) deleted.set(k, s);
    }
    // The replay keeps both sides of an overlap. It is only a true conflict when a governed write
    // removed what concurrent edits kept: a person must choose. Otherwise the kept line is reported lost.
    if (s.operationId) for (const c of replay.conflicts) { conflicts.push(c); conflictOwner.push({ step: s, conflict: c }); }
    note(`replay${[...expectedCounts].filter(([k, n]) => n > (nextCounts.get(k) ?? 0)).map(([k]) => ` -${lineOf(k).slice(0, 40)}`).join("")}`, replay.conflicts.length);
    expected = replay.text;
    expectedCounts = nextCounts;
  }

  // Compare with the head; lines kept in a conflict copy are presented, not lost.
  const headCounts = keyCounts(keyedLines(head.text, isManaged));
  const copyCounts = new Map<string, number>();
  const copies = input.conflictCopies ?? [];
  for (const copy of copies) {
    const last = [...copy.versions].sort((a, b) => a.uid - b.uid).filter(usable).at(-1);
    for (const source of [copy.localText, last?.text ?? null]) {
      for (const [k, n] of keyCounts(keyedLines(source, isManaged))) copyCounts.set(k, Math.max(copyCounts.get(k) ?? 0, n));
    }
  }
  const presentLine = new Set<string>();
  for (const k of [...headCounts.keys(), ...copyCounts.keys()]) presentLine.add(k);

  const byStep = new Map<number, Finding>();
  const finding = (s: Step, kind?: FindingKind) => {
    let f = byStep.get(s.uid);
    if (!f) {
      const lostServer = servers.has(s.device);
      const headServer = servers.has(head.device);
      f = {
        kind: kind ?? (s.synthetic ? "server_write_never_published" : lostServer ? (headServer ? "server_overwrote_server" : "other_overwrote_server")
          : headServer ? "server_overwrote_other" : "other_overwrote_other"),
        path: input.path, ...(s.synthetic ? {} : { lostUid: s.uid }), lostDevice: s.device,
        overwriterUid: head.uid, overwriterDevice: head.device,
        ...(s.operationId ? { operationId: s.operationId } : {}),
        missingLines: [], revivedLines: [],
      };
      byStep.set(s.uid, f);
    }
    return f;
  };
  for (const [k, n] of expectedCounts) {
    if (!reportable(k)) continue;
    const available = Math.max(headCounts.get(k) ?? 0, copyCounts.get(k) ?? 0);
    const wanted = repeatable.has(lineOf(k)) ? n : Math.min(n, 1);
    if (wanted > available) {
      const f = finding(contributor.get(k) ?? steps[0]);
      for (let j = 0; j < wanted - available; j++) f.missingLines.push(lineOf(k));
    }
  }
  for (const [k, n] of headCounts) {
    const kept = expectedCounts.get(k) ?? 0;
    if (reportable(k) && deleted.has(k) && (repeatable.has(lineOf(k)) ? n > kept : kept === 0)) {
      const f = finding(deleted.get(k)!);
      for (let j = 0; j < n - (expectedCounts.get(k) ?? 0); j++) f.revivedLines.push(lineOf(k));
    }
  }
  // Overlapping edits the replay could not settle: report the overwritten side when the head lacks it.
  for (const { step, conflict } of conflictOwner) {
    const missing = conflict.theirs.filter(line => line.trim() && line !== "---" && !isManaged(line) && !splitLines(head.text!).includes(line));
    if (missing.length) {
      const f = finding(step);
      for (const line of missing) if (!f.missingLines.includes(line)) f.missingLines.push(line);
    }
  }
  // Second, independent reading (the feasibility study's pairwise comparison): a version V lost the
  // line a version U added when V's base predates U and neither V nor its base has the line. It
  // catches a Sync merge that dropped a line inside a chain the replay above trusted. A device never
  // overwrites its own earlier version, and a line its author replaced later is not lost.
  const extraMerges: Array<{ base: string; theirs: string }> = [];
  {
    const vs = group.filter(usable);
    const lineSet = (text: string | null) => new Set(keyedLines(text, isManaged).filter(k => reportable(k.key)).map(k => k.line));
    const sets = new Map<number, Set<string>>(vs.map(v => [v.uid, lineSet(v.text)]));
    const pairBase = new Map<number, { uid: number; text: string; lines: Set<string> } | null>();
    const pairCountCache = new Map<number, Map<string, number>>();
    const pairCounts = (x: HistoryVersion) => {
      let c = pairCountCache.get(x.uid);
      if (!c) { c = keyCounts(keyedLines(x.text, isManaged)); pairCountCache.set(x.uid, c); }
      return c;
    };
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      const prior = vs.slice(0, i);
      if (!prior.length) { pairBase.set(v.uid, null); continue; }
      const write = servers.has(v.device) ? latestWrite(input.ledger, w => w.afterSha256 === v.sha256) : undefined;
      if (write && write.beforeText !== null) {
        const exact = [...prior].reverse().find(p => p.sha256 === write.beforeSha256);
        pairBase.set(v.uid, exact ? { uid: exact.uid, text: exact.text!, lines: sets.get(exact.uid)! }
          : { uid: -Infinity, text: write.beforeText, lines: lineSet(write.beforeText) });
        continue;
      }
      const old = prior.filter(u => u.ts <= v.ts - input.deltaMs);
      const candidates = [...(old.length ? [old[old.length - 1]] : []), ...prior.filter(u => u.ts > v.ts - input.deltaMs)];
      let best = candidates[0];
      let bestDistance = Infinity;
      for (const c of candidates) {
        const d = countDistance(pairCounts(c), pairCounts(v));
        if (d < bestDistance || (d === bestDistance && c.uid < best.uid)) { best = c; bestDistance = d; }
      }
      pairBase.set(v.uid, { uid: best.uid, text: best.text!, lines: sets.get(best.uid)! });
    }
    const headLines = sets.get(head.uid)!;
    const copyLines = new Set<string>();
    for (const copy of copies) {
      for (const line of lineSet(copy.localText)) copyLines.add(line);
      const last = [...copy.versions].sort((a, b) => a.uid - b.uid).filter(usable).at(-1);
      for (const line of lineSet(last?.text ?? null)) copyLines.add(line);
    }
    const retracted = (u: HistoryVersion, line: string) => vs.some(w => w.device === u.device && w.uid > u.uid &&
      !sets.get(w.uid)!.has(line) && (pairBase.get(w.uid)?.lines.has(line) ?? false));
    const reported = new Set(findings.flatMap(f => f.missingLines).concat([...byStep.values()].flatMap(f => f.missingLines)));
    const revivedReported = new Set([...byStep.values()].flatMap(f => f.revivedLines));
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      const base = pairBase.get(v.uid);
      if (!base) continue;
      const vLines = sets.get(v.uid)!;
      for (const u of vs.slice(0, i)) {
        if (u.device === v.device || u.uid <= base.uid) continue;
        const uBase = pairBase.get(u.uid);
        const uLines = sets.get(u.uid)!;
        for (const line of uLines) {
          if (uBase?.lines.has(line) || vLines.has(line) || base.lines.has(line)) continue;
          if (headLines.has(line) || copyLines.has(line) || reported.has(line) || retracted(u, line)) continue;
          const step = steps.find(st => st.uid === u.uid)!;
          finding(step).missingLines.push(line);
          reported.add(line);
          extraMerges.push({ base: uBase?.text ?? "", theirs: u.text! });
        }
        for (const line of uBase?.lines ?? []) {
          if (uLines.has(line) || !vLines.has(line) || !base.lines.has(line) || !headLines.has(line) || revivedReported.has(line)) continue;
          if (vs.some(w => w.device === u.device && w.uid > u.uid && sets.get(w.uid)!.has(line))) continue;
          const step = steps.find(st => st.uid === u.uid)!;
          finding(step).revivedLines.push(line);
          revivedReported.add(line);
        }
      }
    }
  }
  // A conflict copy holds a version Sync set aside. Its additions are presented by the copy, but
  // the lines it removed are still in the note: report them so a person settles the conflict, and
  // merge the copy into the proposal. Its base is the closest version of the note it can derive from.
  const copyMerges: Array<{ base: string; theirs: string }> = [];
  {
    const mains = group.filter(usable);
    const headLineSet = new Set(splitLines(head.text!));
    for (const copy of copies) {
      const last = [...copy.versions].sort((a, b) => a.uid - b.uid).filter(usable).at(-1);
      if (!last) continue;
      const lastCounts = keyCounts(keyedLines(last.text, isManaged));
      let base: HistoryVersion | undefined;
      let best = Infinity;
      for (const m of mains) {
        if (m.ts > last.ts) continue;
        const dist = countDistance(keyCounts(keyedLines(m.text, isManaged)), lastCounts);
        if (dist < best || (dist === best && base && m.uid > base.uid)) { base = m; best = dist; }
      }
      if (!base) continue;
      const copyLines = new Set(keyedLines(last.text, isManaged).filter(k => reportable(k.key)).map(k => k.line));
      const removed = [...new Set(keyedLines(base.text, isManaged).filter(k => reportable(k.key)).map(k => k.line))]
        .filter(line => !copyLines.has(line) && headLineSet.has(line));
      copyMerges.push({ base: base.text!, theirs: last.text! });
      if (removed.length) {
        findings.push({ kind: "conflict_copy_pending", path: copy.path, lostUid: last.uid, lostDevice: last.device,
          overwriterUid: head.uid, overwriterDevice: head.device, missingLines: [], revivedLines: removed });
      }
    }
  }
  // A conflict copy rewritten in the same minute is a series of independent snapshots.
  const allPresent = new Set<string>([...splitLines(head.text!), ...copies.flatMap(c => splitLines(c.localText ?? ""))]);
  for (const copy of copies) {
    const ordered = [...copy.versions].sort((a, b) => a.uid - b.uid).filter(usable);
    for (const v of ordered.slice(0, -1)) {
      const missing = [...new Set(splitLines(v.text!))].filter(line => line.trim() && !isManaged(line) && !allPresent.has(line) &&
        !splitLines(expected).includes(line));
      if (missing.length) {
        findings.push({ kind: "conflict_copy_overwritten", path: copy.path, lostUid: v.uid, lostDevice: v.device,
          overwriterUid: ordered.at(-1)!.uid, overwriterDevice: ordered.at(-1)!.device, missingLines: missing, revivedLines: [] });
      }
    }
  }
  for (const f of byStep.values()) if (f.missingLines.length || f.revivedLines.length) findings.push(f);
  // The server's own copy can stay different from the Sync head (the conflict strategy does not
  // always converge). Compare it too, once the head is old enough for Sync to have delivered it.
  const keyText = (text: string | null) => keyedLines(text, isManaged).filter(k => reportable(k.key)).map(k => k.key).sort().join("\n");
  if (input.localText != null && head.ts <= input.unpublishedBeforeMs && keyText(input.localText) !== keyText(head.text)) {
    const localCounts = keyCounts(keyedLines(input.localText, isManaged));
    const localLines = new Set([...splitLines(input.localText), ...copies.flatMap(c => splitLines(c.localText ?? ""))]);
    const already = new Set(findings.flatMap(f => [...f.missingLines, ...f.revivedLines]));
    const diverged: Finding = { kind: "local_copy_diverged", path: input.path, lostDevice: head.device, overwriterUid: head.uid,
      overwriterDevice: [...servers][0], missingLines: [], revivedLines: [] };
    for (const [k, n] of expectedCounts) {
      const line = lineOf(k);
      if (!reportable(k) || already.has(line)) continue;
      const missing = repeatable.has(line) ? n - Math.max(localCounts.get(k) ?? 0, copyCounts.get(k) ?? 0) : (localLines.has(line) ? 0 : 1);
      for (let j = 0; j < missing; j++) diverged.missingLines.push(line);
    }
    for (const [k, n] of localCounts) {
      const line = lineOf(k);
      const kept = expectedCounts.get(k) ?? 0;
      if (reportable(k) && !already.has(line) && deleted.has(k) && (repeatable.has(line) ? n > kept : kept === 0)) diverged.revivedLines.push(line);
    }
    if (!diverged.missingLines.length && !diverged.revivedLines.length) {
      // The replay explains nothing, yet the server's copy (which its writes start from) is not the Sync
      // head: report the lines that differ.
      const headCounts = counts(splitLines(head.text!).filter(l => l.trim() && !isManaged(l)));
      const localOnly = counts(splitLines(input.localText).filter(l => l.trim() && !isManaged(l)));
      for (const [line, n] of headCounts) for (let j = localOnly.get(line) ?? 0; j < n; j++) diverged.missingLines.push(line);
      for (const [line, n] of localOnly) for (let j = headCounts.get(line) ?? 0; j < n; j++) diverged.revivedLines.push(line);
      diverged.reason = "server_copy_differs_from_sync_head";
    }
    if (diverged.missingLines.length || diverged.revivedLines.length) findings.push(diverged);
  }
  const serverMissing: MissingOccurrence[] = [];
  const serverMissingFrontmatter: Array<{ line: string; count: number; parent?: string }> = [];
  const watched = [...serverContentWatch(input, head, copies, isManaged, serverMissing),
    ...frontmatterWatch(input, head, copies, isManaged, serverMissingFrontmatter)];
  findings.push(...restoredAfterDelete(input, group, isManaged));
  // Another reading of the same server line follows the server-content verdict: once the history proves a
  // person edited the line, that reading goes to the digest too. Anything else it cites stays an alert.
  const digestLines = new Set(watched.filter(f => f.severity === "digest").flatMap(f => f.missingLines));
  const alertLines = new Set(watched.filter(f => f.severity !== "digest").flatMap(f => f.missingLines));
  for (const f of findings) {
    if (f.kind === "server_write_never_published" || f.kind === "deleted_after_server_write" || f.kind === "check_unverified") continue;
    if (f.missingLines.length && !f.revivedLines.length &&
      f.missingLines.every(line => digestLines.has(line) && !alertLines.has(line))) f.severity = "digest";
  }
  findings.push(...watched);
  return { findings, head, expected, conflicts, bases, trace, extraMerges, copyMerges, repeatable, serverMissing, serverMissingFrontmatter, publishedOperations: published };
}

/**
 * Content written by the server is checked against the exact bytes of its own writes, not only
 * against the Sync history. Every place where a governed write inserted a line is followed through
 * the server's later writes: the next write must start from as many occurrences there as the previous
 * one left (a governed write may change that count itself), and the head must hold as many as the
 * last write left. A copy already present at that place counts in the expected number, so it cannot
 * stand in for a lost one. An occurrence restored later at its place cancels the loss.
 *
 * A disappearance is reported even when it may be deliberate (`intent_unknown`): one extra alert costs
 * a click, a silent loss breaks the promise. It goes to the digest only when the history proves a
 * device had the line at its place and changed it: that device's very next version, with nothing
 * uploaded in between, holds fewer. Content that survives only in a conflict copy is reported too, and
 * a place that can no longer be identified is reported as not verifiable, never as present.
 */
function serverContentWatch(input: DetectionInput, head: HistoryVersion, copies: NonNullable<DetectionInput["conflictCopies"]>,
  isManaged: (line: string) => boolean, missingOut: MissingOccurrence[]): Finding[] {
  // A write younger than the grace period may simply not be uploaded yet.
  const writes = input.ledger.filter(w => w.beforeText !== null && w.afterText !== null && w.committedAtMs <= input.unpublishedBeforeMs)
    .sort((a, b) => a.committedAtMs - b.committedAtMs);
  if (!writes.length) return [];
  // Frontmatter lines are followed by key, not by place (see frontmatterWatch).
  const content = (line: string, index: number, lines: readonly string[]) => Boolean(line.trim()) && line !== "---" &&
    !isManaged(line) && !inFrontmatter(lines, index);
  const servers = input.serverDevices;
  const versions = [...input.versions].sort((a, b) => a.uid - b.uid).filter(usable);
  const copyTexts = copies.flatMap(c => [c.localText, ...c.versions.filter(usable).slice(-1).map(v => v.text)])
    .filter((t): t is string => t !== null);
  const out: Finding[] = [];
  const found = new Map<string, Finding>();
  const finding = (writeId: string, key: string, init: () => Finding) => {
    const id = `${writeId}\u0000${key}`;
    let f = found.get(id);
    if (!f) { f = init(); found.set(id, f); out.push(f); }
    return f;
  };
  const base = (operationId: string, extra: Partial<Finding>): Finding => ({ kind: "server_content_missing", path: input.path, operationId,
    lostDevice: [...servers][0], overwriterUid: head.uid, overwriterDevice: head.device, missingLines: [], revivedLines: [],
    certainty: "intent_unknown", severity: "alert", ...extra });

  // Each place where a write inserted a line is followed from text to text by its two neighbours:
  // the result of a write, then the bytes the next write started from (others' changes), and so on to
  // the head. Places of the same run merge.
  type Tracked = { line: string; a: Anchored; place: Place; from: number; inserted: number; expected: number; held: number;
    deficits: Array<{ writeId: string; n: number }>; released: boolean; writers: string[]; unverifiable?: boolean };
  // A loss belongs to the write that inserted the line there (the latest one when several did): its
  // receipt is the one whose content went missing.
  const tracked: Tracked[] = [];
  const heal = (t: Tracked, n: number) => {
    for (let d = t.deficits.length - 1; d >= 0 && n > 0; d--) {
      const take = Math.min(n, t.deficits[d].n);
      t.deficits[d].n -= take;
      n -= take;
    }
  };
  let cur: string | undefined;
  writes.forEach((w, i) => {
    for (const t of tracked) {
      if (t.released || cur === undefined) continue;
      // Others' changes between the previous result and the bytes this write started from.
      const seenAt = mapAnchored(cur, w.beforeText!, t.a, t.place);
      if (seenAt) {
        const seen = anchoredCount(w.beforeText!, seenAt);
        if (seen < t.expected) t.deficits.push({ writeId: t.writers.at(-1)!, n: t.expected - seen });
        else if (seen > t.expected) heal(t, seen - t.expected);
        t.expected = seen;
      } else {
        // Both neighbours are gone from the bytes this write started from: count the line anywhere there.
        const anywhere = totalCount(w.beforeText!, t.line);
        if (anywhere < t.expected) {
          t.deficits.push({ writeId: t.writers.at(-1)!, n: t.expected - anywhere });
          t.expected = anywhere;
        }
      }
      // This write's own change at that place is governed.
      // Without its neighbours in the starting bytes, the place is never picked up again elsewhere.
      const next = seenAt ? mapAnchored(w.beforeText!, w.afterText!, seenAt, t.place) : undefined;
      if (!next) {
        // The place cannot be followed further. Only a governed removal of the occurrences at that place
        // ends it quietly; otherwise its losses are still reported, or the place is reported as not verifiable.
        const atPlace = seenAt ? anchoredCount(w.beforeText!, seenAt) : 0;
        const removed = atPlace > 0 && totalCount(w.afterText!, t.line) <= totalCount(w.beforeText!, t.line) - atPlace;
        if (!removed && !t.deficits.some(d => d.n > 0) && t.expected > 0) t.unverifiable = true;
        t.released = true;
        continue;
      }
      t.a = next;
      t.expected = anchoredCount(w.afterText!, next);
    }
    const places = insertedPlaces(w.beforeText!, w.afterText!, content);
    if (!places) {
      finding(w.operationId, "unaligned", () => ({ kind: "check_unverified", path: input.path, operationId: w.operationId, missingLines: [],
        revivedLines: [], certainty: "unknown", severity: "alert", reason: "write_too_large_to_align" }));
    }
    for (const p of places ?? []) {
      const same = tracked.find(t => !t.released && t.line === p.place.line && t.a.up === p.anchors.up && t.a.down === p.anchors.down);
      if (same) { same.inserted += p.inserted; same.writers.push(w.operationId); continue; }
      const expected = anchoredCount(w.afterText!, p.anchors);
      tracked.push({ line: p.place.line, a: p.anchors, place: p.place, from: i, inserted: p.inserted, expected, held: expected,
        deficits: [], released: false, writers: [w.operationId] });
    }
    cur = w.afterText!;
  });

  const last = writes.at(-1)!;
  for (const t of tracked) {
    if (t.released) {
      // A place that could not be followed to the head: its losses so far, or a "not verifiable" finding.
      if (t.unverifiable) {
        finding(t.writers.at(-1)!, `place\u0000${t.line}`, () => ({ kind: "check_unverified", path: input.path, operationId: t.writers.at(-1)!,
          missingLines: [], revivedLines: [], certainty: "unknown", severity: "alert", reason: "place_not_found" })).missingLines.push(t.line);
        continue;
      }
      const lostEarlier = t.deficits.filter(d => d.n > 0);
      if (!lostEarlier.length) continue;
      const total = lostEarlier.reduce((n, d) => n + d.n, 0);
      missingOut.push({ line: t.line, place: t.place, count: total, need: total, writeId: lostEarlier[0].writeId });
      for (const d of lostEarlier) {
        const f = finding(d.writeId, `alert\u0000${t.held > t.inserted}`, () => base(d.writeId,
          t.held > t.inserted ? { reason: "ambiguous_occurrence" } : {}));
        for (let n = 0; n < d.n; n++) f.missingLines.push(t.line);
      }
      continue;
    }
    const line = t.line;
    const first = writes[t.from];
    // The place as the server last left it, for the repair and for reading other texts.
    const place = placeOfAnchored(last.afterText!, t.a);
    const inHeadAt = mapAnchored(last.afterText!, head.text!, t.a, place);
    const inHead = inHeadAt ? anchoredCount(head.text!, inHeadAt) : undefined;
    if (inHead === undefined) {
      const anywhere = totalCount(head.text!, line);
      if (anywhere >= t.expected && !t.deficits.some(d => d.n > 0)) {
        finding(t.writers.at(-1)!, `place\u0000${line}`, () => ({ kind: "check_unverified", path: input.path, operationId: t.writers.at(-1)!,
          missingLines: [], revivedLines: [], certainty: "unknown", severity: "alert", reason: "place_not_found" })).missingLines.push(line);
        continue;
      }
      if (anywhere < t.expected) t.deficits.push({ writeId: t.writers.at(-1)!, n: t.expected - anywhere });
    } else if (inHead < t.expected) t.deficits.push({ writeId: t.writers.at(-1)!, n: t.expected - inHead });
    else heal(t, inHead - t.expected);
    // A value is superseded only when a governed write removed it (its own diff), which the expected
    // count already follows: another value for the same key proves nothing.
    // Content kept only in a conflict copy is not lost, but nobody is told unless it is reported.
    const open = t.deficits.reduce((n, d) => n + d.n, 0);
    if (open && inHead !== undefined) {
      const inCopy = Math.max(0, ...copyTexts.map(c => {
        const at = mapAnchored(last.afterText!, c, t.a, place);
        return (at ? anchoredCount(c, at) : 0) - inHead;
      }));
      let kept = Math.min(open, inCopy);
      if (kept) {
        const f = finding(t.writers.at(-1)!, `copy\u0000${line}`, () => base(t.writers.at(-1)!, { reason: "kept_in_conflict_copy" }));
        for (let n = 0; n < kept; n++) f.missingLines.push(line);
      }
      for (let d = t.deficits.length - 1; d >= 0 && kept > 0; d--) {
        const take = Math.min(kept, t.deficits[d].n);
        t.deficits[d].n -= take;
        kept -= take;
      }
    }
    const lost = t.deficits.filter(d => d.n > 0);
    if (!lost.length) continue;
    const total = lost.reduce((n, d) => n + d.n, 0);
    missingOut.push({ line, place, count: total, need: (inHead ?? 0) + total, writeId: lost[0].writeId });
    // Proof that a person changed it: a device's version held the line at its place as the server left it,
    // and that device's very next version, with nothing uploaded in between, holds fewer.
    // The next version must be the device's own edit: a line it adds that another device uploaded before
    // means it merged a version it received late, and the drop may be that merge's.
    const ownEdit = (v: HistoryVersion, next: HistoryVersion) => {
      const had = new Set(linesOf(v.text!));
      const added = linesOf(next.text!).filter(l => l.trim() && !had.has(l) && !isManaged(l));
      return added.every(l => !versions.some(x => x.device !== v.device && x.uid < next.uid && linesOf(x.text!).includes(l)));
    };
    const proven = versions.some((v, i) => !servers.has(v.device) && v.ts >= first.committedAtMs && versions[i + 1]?.device === v.device &&
      (placeCount(v.text!, place) ?? 0) >= t.held && (placeCount(versions[i + 1].text!, place) ?? 0) < (placeCount(v.text!, place) ?? 0) &&
      ownEdit(v, versions[i + 1]));
    // Other occurrences shared the place: the lost one may be a person's.
    const shared = t.held > t.inserted;
    for (const d of lost) {
      const f = finding(d.writeId, `${proven ? "digest" : "alert"}\u0000${shared}`, () => base(d.writeId,
        { severity: proven ? "digest" : "alert", ...(shared ? { reason: "ambiguous_occurrence" } : {}) }));
      for (let n = 0; n < d.n; n++) f.missingLines.push(line);
    }
  }
  const lastPlaces = tracked.filter(t => !t.released).map(t => placeOfAnchored(last.afterText!, t.a));
  const reported = new Set(missingOut.map(m => m.line));
  for (const loss of mergedInsertions(writes, versions, servers, head.text!, copyTexts, input.deltaMs,
    lastPlaces.filter(p => !reported.has(p.line)))) {
    const f = finding(loss.writeId, `merged\u0000${loss.reason}`, () => base(loss.writeId, { reason: loss.reason }));
    for (let n = 0; n < loss.count; n++) f.missingLines.push(loss.line);
    missingOut.push({ line: loss.line, place: loss.place, count: loss.count, need: (placeCount(head.text!, loss.place) ?? 0) + loss.count,
      writeId: loss.writeId });
  }
  return out;
}

/**
 * A Sync merge keeps a single copy of the same line inserted at the same place by two writers. When
 * a server write meets a person's identical insertion, one of the two disappears, and no version shows
 * it. The server's journal and the history still show it, at the places where the server inserted it:
 * - the server copy merged a person's version before the next write (its bytes differ from the last
 *   write's result): that place must hold the last write's count plus what the person added since the
 *   bytes the server last synced;
 * - the server uploaded its result over a person's version it never received: the uploaded version
 *   must hold the server's count plus what the person added since those bytes;
 * - a person's version uploaded within the window after the server's, from a device that uploaded
 *   nothing since, changed the server line's neighbours there: reception is not proven, so the person
 *   may have inserted the same line, and the place must hold both.
 * The bytes the server last synced are the base of the earliest write of an unbroken chain of writes
 * that started from the previous write's exact result, that previous result never uploaded as is.
 * The lost occurrence may be the person's or the server's (identical text at the same place). When only
 * the person inserted at that place, the shortfall counts unless a later version restored it.
 */
function mergedInsertions(writes: LedgerWrite[], versions: HistoryVersion[], servers: ReadonlySet<string>, headText: string,
  copyTexts: readonly string[], deltaMs: number, places: Place[],
): Array<{ line: string; place: Place; count: number; writeId: string; reason: string }> {
  if (!places.length) return [];
  const uploadedOf = new Map<string, HistoryVersion | undefined>();
  const uploaded = (w: LedgerWrite) => {
    if (!uploadedOf.has(w.operationId)) {
      uploadedOf.set(w.operationId, versions.find(v => servers.has(v.device) && v.text!.length === w.afterText!.length && v.text === w.afterText));
    }
    return uploadedOf.get(w.operationId);
  };
  const people = versions.filter(v => !servers.has(v.device));
  const count = (text: string, p: Place) => placeCount(text, p) ?? 0;
  const losses = new Map<string, { line: string; place: Place; count: number; writeId: string; reason: string }>();
  // Two readings of one write may see the same loss (keep the larger); different writes add up.
  const record = (p: Place, n: number, writeId: string, reason = "ambiguous_occurrence") => {
    const id = `${writeId}\u0000${p.line}\u0000${p.up.join("\u0001")}\u0000${p.down.join("\u0001")}`;
    if (n > (losses.get(id)?.count ?? 0)) losses.set(id, { line: p.line, place: p, count: n, writeId, reason });
  };
  const kept = (p: Place, result: string) => Math.max(0, ...copyTexts.map(t => count(t, p) - count(result, p)));
  for (let k = 0; k < writes.length; k++) {
    const w = writes[k];
    const next = writes[k + 1];
    const published = uploaded(w);
    if (!published && next && next.beforeText === w.afterText) continue; // the chain goes on
    let j = k;
    while (j > 0 && writes[j].beforeText === writes[j - 1].afterText && !uploaded(writes[j - 1])) j--;
    const synced = writes[j].beforeText!;
    const mine = (p: Place) => count(w.afterText!, p) - count(synced, p);
    // The write of this chain that inserted the line at that place (the latest one), else this write.
    const writer = (p: Place) => writes.slice(j, k + 1).filter(x => count(x.afterText!, p) > count(x.beforeText!, p)).at(-1)?.operationId ??
      w.operationId;
    // A person's version the server had not received: it adds occurrences to the synced bytes.
    const added = (r: HistoryVersion, p: Place) => Math.max(0, count(r.text!, p) - count(synced, p));
    const lostAt = (p: Place, r: HistoryVersion, result: string) => {
      const theirs = added(r, p);
      const lost = Math.min(theirs, count(w.afterText!, p) + theirs - count(result, p) - kept(p, result));
      if (lost <= 0) return 0;
      // Both inserted the line here: the merge kept one copy, at most the smaller insertion is lost.
      if (mine(p) > 0) return Math.min(mine(p), lost);
      // Only the person inserted here and the server's result replaced it: lost unless a later version
      // restored it (beyond what later server writes added at that place).
      const later = writes.slice(k + 1).reduce((n, x) => n + Math.max(0, count(x.afterText!, p) - count(x.beforeText!, p)), 0);
      return count(headText, p) - later >= count(result, p) + theirs ? 0 : lost;
    };
    if (published) {
      const remote = people.filter(v => v.uid < published.uid && v.ts >= writes[j].committedAtMs).at(-1);
      if (remote) {
        for (const p of places) {
          const lost = lostAt(p, remote, published.text!);
          if (lost > 0) record(p, lost, writer(p));
        }
      }
      // A person's version right after the server's, from a device that uploaded nothing since: nothing
      // proves it received the server's line. If it changed the neighbours of a place where the server
      // inserted the line, holds the line there while its previous version did not, and holds no more of it
      // than the server's version, an identical insertion may have collapsed.
      const after = people.filter(v => v.uid > published.uid && v.ts <= published.ts + deltaMs &&
        !versions.some(x => x.device === v.device && x.uid > published.uid && x.uid < v.uid));
      for (const v of after) {
        const own = versions.filter(x => x.uid < published.uid && x.device === v.device).at(-1) ??
          versions.filter(x => x.uid < published.uid && !servers.has(x.device)).at(-1);
        if (!own) continue;
        for (const p of places) {
          if (mine(p) <= 0 || !placeIntact(published.text!, p) || placeIntact(v.text!, p)) continue;
          const theirs = count(v.text!, p) - count(own.text!, p);
          // Holding more than the server's version means the person received it and added their own.
          if (theirs <= 0 || count(v.text!, p) > count(published.text!, p)) continue;
          const want = count(published.text!, p) + theirs;
          const have = count(headText, p) + kept(p, headText);
          const lost = Math.min(mine(p), theirs, want - have);
          if (lost > 0) record(p, lost, writer(p), "reception_not_proven");
        }
      }
    }
    // The server copy merged a person's version: the next write started from other bytes than this result.
    const merged = next && next.beforeText !== w.afterText ? { text: next.beforeText!, at: next.committedAtMs }
      : !next && !published ? (() => {
        const v = versions.find(x => servers.has(x.device) && x.ts > w.committedAtMs);
        return v ? { text: v.text!, at: v.ts } : undefined;
      })() : undefined;
    if (!merged) continue;
    const remote = people.filter(v => v.ts <= merged.at && v.ts >= writes[j].committedAtMs && (!published || v.uid < published.uid) &&
      places.every(p => count(v.text!, p) <= count(merged.text, p))).at(-1);
    if (!remote) continue;
    for (const p of places) {
      const lost = lostAt(p, remote, merged.text);
      if (lost > 0) record(p, lost, writer(p));
    }
  }
  return [...losses.values()];
}

/**
 * A note deleted or renamed right after a server write can come back: the server's upload recreates
 * the path. The person's intent (delete, rename) is undone silently, and a rename leaves a duplicate.
 */
function restoredAfterDelete(input: DetectionInput, group: HistoryVersion[], isManaged: (line: string) => boolean): Finding[] {
  const keyLines = (text: string) => splitLines(text).filter(l => l.trim() && !isManaged(l));
  const out: Finding[] = [];
  const servers = input.serverDevices;
  for (let i = 1; i < group.length; i++) {
    const v = group[i];
    if (!usable(v) || !servers.has(v.device) || !group[i - 1].deleted) continue;
    const write = input.ledger.filter(w => w.committedAtMs <= v.ts && w.committedAtMs >= group[i - 1].ts - RESTORE_WINDOW_MS).at(-1);
    if (!write) continue;
    const duplicate = (input.siblingTexts ?? []).some(t => keyLines(t).join("\n") === keyLines(v.text!).join("\n"));
    out.push({ kind: "deleted_note_restored", path: input.path, operationId: write.operationId, lostUid: group[i - 1].uid,
      lostDevice: group[i - 1].device, overwriterUid: v.uid, overwriterDevice: v.device, missingLines: [], revivedLines: [],
      certainty: "intent_unknown", severity: "digest", reason: duplicate ? "rename_left_duplicate" : "deletion_undone" });
  }
  // A rename whose deletion never reached Sync: the head is the server's upload right after its write,
  // and another note of the folder holds a version of this one, server lines included.
  const head = group.at(-1);
  if (!out.length && head && usable(head) && servers.has(head.device) && input.siblingTexts?.length) {
    const write = input.ledger.filter(w => w.afterText !== null && Math.abs(head.ts - w.committedAtMs) <= RESTORE_WINDOW_MS).at(-1);
    const serverLines = new Set(input.ledger.flatMap(w => {
      const before = new Set(splitLines(w.beforeText ?? ""));
      return splitLines(w.afterText ?? "").filter(l => l.trim() && !isManaged(l) && !before.has(l));
    }));
    const recent = group.filter(v => usable(v) && write && Math.abs(v.ts - write.committedAtMs) <= RESTORE_WINDOW_MS)
      .map(v => keyLines(v.text!).join("\n"));
    const sibling = write && input.siblingTexts.find(t => {
      const k = keyLines(t);
      return k.some(l => serverLines.has(l)) && recent.includes(k.join("\n"));
    });
    if (write && sibling !== undefined) {
      out.push({ kind: "deleted_note_restored", path: input.path, operationId: write.operationId, overwriterUid: head.uid,
        overwriterDevice: head.device, missingLines: [], revivedLines: [], certainty: "intent_unknown", severity: "digest",
        reason: "rename_left_duplicate" });
    }
  }
  return out;
}

const RESTORE_WINDOW_MS = 60_000;

/**
 * Frontmatter lines as tokens keyed by their parent: a list item or block line carries the key it sits
 * under (`tags` > `  - urgent`), so the same value under another key is not the same token. Order is
 * ignored by counting tokens.
 */
function frontmatterTokens(text: string, isManaged: (line: string) => boolean): string[] {
  const lines = linesOf(text);
  if (lines[0] !== "---") return [];
  const end = lines.indexOf("---", 1);
  if (end < 0) return [];
  const out: string[] = [];
  let parent = "";
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    if (!/^\s/u.test(line)) {
      parent = line;
      if (!isManaged(line)) out.push(line);
      continue;
    }
    out.push(`${parent}\u0001${line}`);
  }
  return out;
}

function fromToken(token: string): { line: string; parent?: string } {
  const at = token.indexOf("\u0001");
  return at < 0 ? { line: token } : { line: token.slice(at + 1), parent: token.slice(0, at) };
}

/**
 * The ledger invariant: exact, from the server's journal alone, and never cancelled by the heuristics.
 * For each note, between the result of server write N and the base of write N+1 (or the head, after the
 * last write), every occurrence of a line the server wrote that is gone must be covered by a finding.
 * Lines are counted exactly with their repetitions; frontmatter lines by parent key. A governed write's
 * own removal is intended and stops counting those occurrences. A loss no other finding covers is
 * reported here (`reason: "ledger_invariant"`); the heuristics may only add context or lower its severity.
 */
function ledgerInvariant(input: DetectionInput, detection: Detection): Finding[] {
  const head = detection.head;
  if (!head || !usable(head)) return [];
  const isManaged = managedMatcher(input.managedKeys);
  const writes = input.ledger.filter(w => w.beforeText !== null && w.afterText !== null && w.committedAtMs <= input.unpublishedBeforeMs)
    .sort((a, b) => a.committedAtMs - b.committedAtMs);
  if (!writes.length) return [];
  const tokens = (text: string): Map<string, number> => {
    const lines = linesOf(text);
    const out = new Map<string, number>();
    lines.forEach((line, index) => {
      if (!line.trim() || line === "---" || isManaged(line) || inFrontmatter(lines, index)) return;
      out.set(line, (out.get(line) ?? 0) + 1);
    });
    for (const token of frontmatterTokens(text, isManaged)) out.set(token, (out.get(token) ?? 0) + 1);
    return out;
  };
  const owned = new Map<string, { n: number; writer: string }>();
  const losses = new Map<string, Map<string, number>>();
  const lose = (token: string, n: number, writer: string) => {
    const byWrite = losses.get(writer) ?? new Map<string, number>();
    byWrite.set(token, (byWrite.get(token) ?? 0) + n);
    losses.set(writer, byWrite);
  };
  const interval = (from: Map<string, number>, to: Map<string, number>) => {
    for (const [token, o] of owned) {
      const drop = (from.get(token) ?? 0) - (to.get(token) ?? 0);
      if (o.n <= 0 || drop <= 0) continue;
      const lost = Math.min(o.n, drop);
      lose(token, lost, o.writer);
      o.n -= lost;
    }
  };
  let previous: Map<string, number> | undefined;
  for (const w of writes) {
    const before = tokens(w.beforeText!);
    const after = tokens(w.afterText!);
    if (previous) interval(previous, before);
    for (const [token, o] of owned) {
      const removed = (before.get(token) ?? 0) - (after.get(token) ?? 0);
      if (removed > 0) o.n -= Math.min(o.n, removed);
    }
    for (const [token, n] of after) {
      const added = n - (before.get(token) ?? 0);
      if (added <= 0) continue;
      const o = owned.get(token) ?? { n: 0, writer: w.operationId };
      o.n += added;
      o.writer = w.operationId;
      owned.set(token, o);
    }
    previous = after;
  }
  const headTokens = tokens(head.text!);
  interval(previous!, headTokens);
  if (!losses.size) return [];
  // Occurrences the findings already cite, by line.
  const cited = new Map<string, number>();
  for (const f of detection.findings) for (const line of f.missingLines) cited.set(line, (cited.get(line) ?? 0) + 1);
  const lastAfter = tokens(writes.at(-1)!.afterText!);
  const out: Finding[] = [];
  for (const [writer, byToken] of losses) {
    const f: Finding = { kind: "server_content_missing", path: input.path, operationId: writer, lostDevice: [...input.serverDevices][0],
      overwriterUid: head.uid, overwriterDevice: head.device, missingLines: [], revivedLines: [], certainty: "intent_unknown",
      severity: "alert", reason: "ledger_invariant" };
    let restored = true;
    for (const [token, n] of byToken) {
      const { line } = fromToken(token);
      const covered = Math.min(n, cited.get(line) ?? 0);
      cited.set(line, (cited.get(line) ?? 0) - covered);
      for (let i = covered; i < n; i++) f.missingLines.push(line);
      if (covered < n && (headTokens.get(token) ?? 0) < (lastAfter.get(token) ?? 0)) restored = false;
    }
    if (!f.missingLines.length) continue;
    // Context only: the head holds every occurrence the server's last result held, so the drop was undone later.
    if (restored) { f.severity = "digest"; f.reason = "ledger_invariant_restored"; }
    out.push(f);
  }
  return out;
}

/** Whether line `index` of `lines` is inside the leading frontmatter block. */
function inFrontmatter(lines: readonly string[], index: number): boolean {
  if (lines[0] !== "---" || index < 1) return false;
  const end = lines.indexOf("---", 1);
  return end > 0 && index < end;
}

/** Whether the leading frontmatter of `text` is not valid YAML (duplicated key, syntax error). */
function invalidFrontmatter(text: string): boolean {
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  if (lines[0] !== "---") return false;
  const end = lines.indexOf("---", 1);
  if (end < 0) return false;
  try {
    return parseDocument(lines.slice(1, end).join("\n"), { uniqueKeys: true }).errors.length > 0;
  } catch {
    return true;
  }
}

/**
 * Frontmatter written by the server is checked by key and value, in any order: a plugin that sorts the
 * keys moves lines without losing anything. Each frontmatter line a governed write added must still be
 * in the frontmatter of the next write's starting bytes and of the head (or of a conflict copy), unless
 * the server itself set that key to another value later. A loss is an alert.
 */
function frontmatterWatch(input: DetectionInput, head: HistoryVersion, copies: NonNullable<DetectionInput["conflictCopies"]>,
  isManaged: (line: string) => boolean, missingOut: Array<{ line: string; count: number; parent?: string }>): Finding[] {
  const writes = input.ledger.filter(w => w.beforeText !== null && w.afterText !== null && w.committedAtMs <= input.unpublishedBeforeMs)
    .sort((a, b) => a.committedAtMs - b.committedAtMs);
  if (!writes.length) return [];
  const fm = (text: string): string[] => frontmatterTokens(text, isManaged);
  const count = (lines: readonly string[], line: string) => lines.reduce((n, l) => n + (l === line ? 1 : 0), 0);
  type Tracked = { line: string; expected: number; writer: string; deficits: Array<{ writeId: string; n: number }> };
  const tracked = new Map<string, Tracked>();
  const heal = (t: Tracked, n: number) => {
    for (let d = t.deficits.length - 1; d >= 0 && n > 0; d--) {
      const take = Math.min(n, t.deficits[d].n);
      t.deficits[d].n -= take;
      n -= take;
    }
  };
  for (const w of writes) {
    const before = fm(w.beforeText!);
    const after = fm(w.afterText!);
    for (const t of tracked.values()) {
      const seen = count(before, t.line);
      if (seen < t.expected) t.deficits.push({ writeId: t.writer, n: t.expected - seen });
      else if (seen > t.expected) heal(t, seen - t.expected);
      t.expected = count(after, t.line);
    }
    for (const line of new Set(after)) {
      if (count(after, line) <= count(before, line)) continue;
      const t = tracked.get(line) ?? { line, expected: 0, writer: w.operationId, deficits: [] };
      t.writer = w.operationId;
      t.expected = count(after, line);
      tracked.set(line, t);
    }
  }
  const inHead = fm(head.text!);
  const copyFms = copies.flatMap(c => [c.localText, ...c.versions.filter(usable).slice(-1).map(v => v.text)])
    .filter((t): t is string => t !== null).map(fm);
  const out: Finding[] = [];
  const found = new Map<string, Finding>();
  const finding = (writeId: string, reason: string | undefined) => {
    const id = `${writeId}\u0000${reason ?? ""}`;
    let f = found.get(id);
    if (!f) {
      f = { kind: "server_content_missing", path: input.path, operationId: writeId, lostDevice: [...input.serverDevices][0],
        overwriterUid: head.uid, overwriterDevice: head.device, missingLines: [], revivedLines: [], certainty: "intent_unknown",
        severity: "alert", ...(reason ? { reason } : {}) };
      found.set(id, f);
      out.push(f);
    }
    return f;
  };
  for (const t of tracked.values()) {
    const have = count(inHead, t.line);
    if (have < t.expected) t.deficits.push({ writeId: t.writer, n: t.expected - have });
    else heal(t, have - t.expected);
    let open = t.deficits.reduce((n, d) => n + d.n, 0);
    if (!open) continue;
    const { line, parent } = fromToken(t.line);
    const kept = Math.min(open, Math.max(0, ...copyFms.map(c => count(c, t.line) - have)));
    for (let n = 0; n < kept; n++) finding(t.writer, "kept_in_conflict_copy").missingLines.push(line);
    open -= kept;
    if (!open) continue;
    for (let n = 0; n < open; n++) finding(t.writer, undefined).missingLines.push(line);
    missingOut.push({ line, count: open, ...(parent ? { parent } : {}) });
  }
  return out;
}

export type RepairProposal = {
  path: string;
  headUid: number;
  headSha256: string | null;
  status: "proposed" | "conflict" | "unverified";
  text: string;
  insertionRuleUsed: boolean;
  unresolved: number;
};

/**
 * The repair is the rebuilt document, with the head's managed date values. A
 * replay that hit overlapping edits is presented as a conflict with diff3 blocks
 * appended for each overwritten side. It is data only, never written by this module.
 */
export function prepareRepair(original: DetectionInput, detection: Detection): RepairProposal | undefined {
  const proposal = prepareNormalized(normalizeInput(original), detection);
  const raw = original.versions.find(v => v.uid === proposal?.headUid)?.text;
  if (!proposal || !raw) return proposal;
  // A proposal whose frontmatter is not valid YAML (a duplicated key, say) is not offered, even when the
  // head was already invalid: the finding stays, without a repair.
  if (proposal.text && invalidFrontmatter(proposal.text)) {
    return { ...proposal, status: "unverified", text: "", unresolved: proposal.unresolved + 1 };
  }
  let text = raw.includes("\r\n") ? proposal.text.replace(/\r?\n/gu, "\r\n") : proposal.text;
  if (raw.startsWith("\uFEFF") && !text.startsWith("\uFEFF")) text = "\uFEFF" + text;
  return { ...proposal, text };
}

function prepareNormalized(input: DetectionInput, detection: Detection): RepairProposal | undefined {
  const { head, findings, expected } = detection;
  if (head && head.text === null && findings.length) {
    // The note was deleted or moved upstream: present the content the server last wrote.
    const last = input.ledger.filter(w => findings.some(f => f.operationId === w.operationId) && w.afterText !== null)
      .sort((a, b) => b.committedAtMs - a.committedAtMs)[0];
    if (last) {
      return { path: input.path, headUid: head.uid, headSha256: null, status: "conflict", text: last.afterText!,
        insertionRuleUsed: false, unresolved: findings.length };
    }
  }
  if (!head || head.text === null || !findings.length) return undefined;
  const isManaged = managedMatcher(input.managedKeys);
  if (expected === undefined || findings.some(f => f.certainty === "unknown")) {
    // Nothing to rebuild from (deleted note): present what was written.
    const blocks = findings.flatMap(f => ["<<<<<<< current", "=======", ...f.missingLines, ">>>>>>> overwritten"]);
    return { path: input.path, headUid: head.uid, headSha256: head.sha256, status: "conflict", text: [head.text, ...blocks].join("\n"),
      insertionRuleUsed: false, unresolved: findings.length };
  }
  // Only server lines gone missing: the head is right otherwise, so restore them there.
  const serverOnly = findings.every(f => f.kind === "server_content_missing" || f.kind === "check_unverified" ||
    f.kind === "deleted_note_restored");
  let text = serverOnly ? head.text : alignManaged(expected, head.text, isManaged);
  let extraUnresolved = 0;
  for (const extra of detection.extraMerges ?? []) {
    const merged = replayMerge(text, alignManaged(extra.base, text, isManaged), alignManaged(extra.theirs, text, isManaged), detection.repeatable);
    if (merged) text = merged.text;
    else extraUnresolved++;
  }
  // A pending conflict copy is merged into the proposal (its edits applied on its own base).
  if (findings.some(f => f.kind === "conflict_copy_pending")) {
    for (const copy of detection.copyMerges ?? []) {
      const merged = replayMerge(text, alignManaged(copy.base, text, isManaged), alignManaged(copy.theirs, text, isManaged), detection.repeatable);
      if (merged) text = merged.text;
      else extraUnresolved++;
    }
  }
  // Overwritten conflict copies are merged back.
  for (const f of findings) {
    if (f.kind !== "conflict_copy_overwritten") continue;
    const merged = merge3(text, "", f.missingLines.join("\n") + "\n");
    text = merged.text;
  }
  // A line that is not repeatable by intent appears once: duplicates made by Sync merges are dropped.
  const restored = new Set((detection.serverMissing ?? []).map(m => m.line));
  if (detection.repeatable && !serverOnly) {
    const seen = new Set<string>();
    text = splitLines(text).filter(line => {
      if (!line.trim() || line === "---" || detection.repeatable!.has(line) || isManaged(line) || restored.has(line)) return true;
      if (seen.has(line)) return false;
      seen.add(line);
      return true;
    }).join("\n");
  }
  // Frontmatter values the server wrote go back under their key (replacing the value that took their
  // place), other frontmatter lines before the closing marker.
  for (const m of detection.serverMissingFrontmatter ?? []) {
    const lines = splitLines(text);
    const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
    if (end < 0) { text = ["---", ...Array(m.count).fill(m.line), "---", ...lines].join("\n"); continue; }
    if (m.parent) {
      // A list item or block line goes back under its parent key, after that key's last nested line.
      let at = lines.slice(1, end).findIndex(l => l === m.parent) + 1;
      if (at > 0) {
        while (at + 1 < end && /^\s/u.test(lines[at + 1])) at++;
        lines.splice(at + 1, 0, ...Array(m.count).fill(m.line));
      } else lines.splice(end, 0, m.parent, ...Array(m.count).fill(m.line));
      text = lines.join("\n");
      continue;
    }
    const key = valueKey(m.line);
    const at = key ? lines.slice(1, end).findIndex(l => !/^\s/u.test(l) && valueKey(l) === key) : -1;
    if (at >= 0) lines[at + 1] = m.line;
    else lines.splice(end, 0, ...Array(m.count).fill(m.line));
    text = lines.join("\n");
  }
  // Server occurrences lost at their place go back there.
  for (const m of detection.serverMissing ?? []) {
    const lines = splitLines(text);
    // A proposal rebuilt by the replay may already hold the line elsewhere: do not add it twice.
    if (!serverOnly && !detection.repeatable?.has(m.line) && lines.includes(m.line)) continue;
    const at = insertionIndex(text, m.place);
    if (at === undefined) {
      // The place is gone: the lines go at the end, and the proposal needs a person to place them.
      const end = lines.at(-1) === "" ? lines.length - 1 : lines.length;
      lines.splice(end, 0, ...Array(m.count).fill(m.line));
      text = lines.join("\n");
      extraUnresolved++;
      continue;
    }
    const add = Math.max(0, Math.min(m.count, m.need - (placeCount(text, m.place) ?? 0)));
    if (add) { lines.splice(at, 0, ...Array(add).fill(m.line)); text = lines.join("\n"); }
  }
  // Losses only the ledger invariant saw have no known place: they go at the end, for a person to place.
  for (const f of findings) {
    if (f.reason !== "ledger_invariant") continue;
    const lines = splitLines(text);
    lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, ...f.missingLines);
    text = lines.join("\n");
    extraUnresolved++;
  }
  const unresolved = detection.conflicts.length + extraUnresolved;
  if (unresolved) {
    text = [text, ...detection.conflicts.flatMap(c => ["<<<<<<< current", ...c.ours, "||||||| base", ...c.base, "=======", ...c.theirs, ">>>>>>> overwritten"])].join("\n");
  }
  return { path: input.path, headUid: head.uid, headSha256: head.sha256, status: unresolved ? "conflict" : "proposed",
    text, insertionRuleUsed: false, unresolved };
}

export { lineDistance };
