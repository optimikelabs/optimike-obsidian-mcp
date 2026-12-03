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
import { createHash } from "node:crypto";
import { counts, lineDistance, replayMerge, splitLines, merge3, type ReplayConflict } from "./merge3.js";
import { frontmatterOf, invalidFrontmatter, restoreFrontmatter, tokenIndex, unparseableFrontmatter, type FrontmatterLoss,
  type TokenIndex } from "./noteTokens.js";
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
  /** For a rename or move: the other path of the note. */
  relatedpath?: string | null;
};

export type LedgerWrite = {
  operationId: string;
  path: string;
  beforeSha256: string;
  afterSha256: string;
  beforeText: string | null;
  afterText: string | null;
  committedAtMs: number;
  /** Publication rank (given by the governed journal before the note changed), else the ledger's inscription order. */
  sequence?: number;
  /** Its publication was journaled as an intent but never confirmed (a crash in between): it may not have happened. */
  unconfirmed?: boolean;
  /** An unconfirmed intent whose writing operation is still alive: watched, but silent until its bytes show it published (they never confirm it). */
  inFlight?: boolean;
  /** Estimated commit time on Sync's clock (the reconciler's wall clock corrected by the jumps it saw), when recorded. */
  syncAtMs?: number;
  /** The reconciler's observed time when it recorded the write. */
  seenObservedMs?: number;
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
  /** The server's copy is not valid UTF-8: its text is not its bytes. */
  localUnreadable?: boolean;
  /** Current text of the note at the end of the head's rename links (its Sync head, else its file), when it could be read. */
  relatedText?: string | null;
  /** The rename links end on a deletion. */
  relatedDeleted?: boolean;
  /** Why the end of the rename links could not be read (`rename_chain_too_long`, `rename_chain_loop`, …). */
  relatedReason?: string;
  /** Current text of the other notes in the same folder: a renamed note keeps the server write there. */
  siblingTexts?: readonly string[];
  /** Hashes of the repair texts this reconciler proposed for the note: a write with one of them applies a repair. */
  repairShas?: readonly string[];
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
  /** Frontmatter values written by the server and missing from the head, to restore at their YAML path. */
  serverMissingFrontmatter?: FrontmatterLoss[];
  /** Body lines only the ledger invariant saw missing (no known place). */
  invariantBody?: string[];
  /** Raw lines only the raw floor saw missing (no structural reading of them). */
  floorLines?: string[];
  /** Cited lines never put back by the repair (changed in place and offered as a choice), with counts. */
  noise?: Map<string, number>;
  /** Changed lines: the server's line and the current line at its place, presented as a choice in the repair. */
  retouchChoices?: Array<{ server: string; current: string }>;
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
    f.kind === "deleted_note_restored" || (f.kind === "local_copy_diverged" && f.reason));
  detection.findings.push(...ledgerInvariant(original, input, detection));
  detection.findings.push(...rawFloor(original, input, detection));
  classifyNoise(original, input, detection);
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
    // Body lines exactly, frontmatter lines except the managed dates and the real delimiters.
    const content = (line: string, index: number, lines: readonly string[]) => Boolean(line.trim()) &&
      !(frontmatterDelimiter(lines, index)) && !(inFrontmatter(lines, index) && isManaged(line));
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
    if (write.unconfirmed || serverShas.has(write.afterSha256) || write.afterText === null || write.committedAtMs > input.unpublishedBeforeMs) continue;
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
  const localDue = head.ts <= input.unpublishedBeforeMs;
  const localFinding = (reason: string, missingLines: string[] = []): Finding => ({ kind: "local_copy_diverged", path: input.path,
    lostDevice: head.device, overwriterUid: head.uid, overwriterDevice: [...servers][0], missingLines, revivedLines: [], reason });
  const ordered = (text: string) => splitLines(text).filter(l => l.trim() && !isManaged(l));
  if (localDue && input.localUnreadable) {
    // Its bytes are not valid UTF-8: the decoded text cannot stand for them.
    findings.push(localFinding("local_copy_unreadable"));
  } else if (localDue && input.localText === null) {
    findings.push(localFinding("local_copy_missing"));
  } else if (input.localText != null && localDue && keyText(input.localText) === keyText(head.text) &&
    ordered(input.localText).join("\n") !== ordered(head.text!).join("\n")) {
    // Same lines, another order: the server's copy is not the Sync head either.
    findings.push(localFinding("local_copy_order_differs", outOfOrder(ordered(head.text!), ordered(input.localText))));
  } else if (input.localText != null && localDue && keyText(input.localText) !== keyText(head.text)) {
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
  const serverMissingFrontmatter: FrontmatterLoss[] = [];
  const watched = [...serverContentWatch(input, head, copies, isManaged, serverMissing),
    ...frontmatterWatch(input, head, copies, serverMissingFrontmatter), ...unconfirmedReceptions(input, head)];
  findings.push(...restoredAfterDelete(input, group, isManaged));
  // Another reading of the same server line follows the server-content verdict: once the history proves a
  // person edited the line, that reading goes to the digest too. Anything else it cites stays an alert.
  const digestLines = new Set(DEVICE_INTENT_DEDUCTION ? watched.filter(f => f.severity === "digest").flatMap(f => f.missingLines) : []);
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
  // A write younger than the grace period may simply not be uploaded yet (unless Sync already shows it).
  const writes = judgedWrites(input);
  if (!writes.length) return [];
  // Frontmatter values are followed by YAML path, not by place (see frontmatterWatch). Every body line counts,
  // including one that looks like a delimiter or a managed date.
  const content = (line: string, index: number, lines: readonly string[]) => Boolean(line.trim()) &&
    !inFrontmatter(lines, index) && !frontmatterDelimiter(lines, index);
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
    deficits: Array<{ writeId: string; n: number }>; released: boolean; emptied?: boolean; writers: string[]; unverifiable?: boolean };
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
      const beforeWrite = seenAt ? anchoredCount(w.beforeText!, seenAt) : 0;
      t.expected = anchoredCount(w.afterText!, next);
      if (beforeWrite > 0 && t.expected === 0) t.emptied = true;
      else if (t.expected > 0) t.emptied = false;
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
    // No intent is deduced from a device's consecutive versions (only the client journal's exact proof could).
    const proven = DEVICE_INTENT_DEDUCTION && versions.some((v, i) => !servers.has(v.device) && v.ts >= first.committedAtMs && versions[i + 1]?.device === v.device &&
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
  const lastPlaces = tracked.filter(t => !t.released && !t.emptied)
    .map(t => ({ place: placeOfAnchored(last.afterText!, t.a), orig: t.place, anchors: t.a }));
  const reported = new Set(missingOut.map(m => m.line));
  for (const loss of mergedInsertions(writes, judgedWrites(input, true), last.afterText!, versions, servers, head.text!, copyTexts,
    input.deltaMs, lastPlaces.filter(tp => !reported.has(tp.place.line)), content, new Set(input.repairShas ?? []))) {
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
 *   nothing since, changed the server line's neighbours or added a run of identical copies there:
 *   reception is not proven, so the person may have inserted the same line, and the place must hold both.
 * The bytes the server last synced are the base of the earliest write of an unbroken chain of writes
 * that started from the previous write's exact result, that previous result never uploaded as is.
 * The lost occurrence may be the person's or the server's (identical text at the same place). When only
 * the person inserted at that place, the shortfall counts unless a later version restored it.
 */
type TrackedPlace = { place: Place; orig: Place; anchors: Anchored };

/** Count occurrences at `p`, falling back to `orig` when a carrier upload changed both neighbours of the line. */
function placeCountOrOrig(text: string, p: Place, orig: Place, opts?: { consecutive?: boolean }): number {
  return placeCount(text, p, opts) ?? (orig !== p ? placeCount(text, orig, opts) : undefined) ?? 0;
}

/**
 * Places inserted by the unbroken chain of writes (confirmed or unconfirmed) ending at `pubText`.
 * Used to judge whether a person's version changed the neighbours of any line carried by that upload.
 */
function carriedChainPlaces(
  ordered: readonly LedgerWrite[],
  fromWrite: LedgerWrite,
  pubText: string,
  versions: readonly HistoryVersion[],
  servers: ReadonlySet<string>,
  content: (line: string, index: number, lines: readonly string[]) => boolean,
): Place[] {
  const from = ordered.indexOf(fromWrite);
  let end = -1;
  for (let i = from >= 0 ? from : 0; i < ordered.length; i++) {
    if (ordered[i].afterText === pubText) { end = i; break; }
  }
  if (end < 0) return [];
  let start = end;
  while (start > 0 && ordered[start].beforeText === ordered[start - 1].afterText &&
    !versions.some(v => servers.has(v.device) && v.text!.length === ordered[start - 1].afterText!.length &&
      v.text === ordered[start - 1].afterText)) start--;
  const synced = ordered[start].beforeText;
  if (synced === null) return [];
  return (insertedPlaces(synced, pubText, content) ?? []).filter(ip => ip.inserted > 0).map(ip => ip.place);
}

function mergedInsertions(writes: LedgerWrite[], allWrites: readonly LedgerWrite[], lastText: string, versions: HistoryVersion[],
  servers: ReadonlySet<string>, headText: string, copyTexts: readonly string[], deltaMs: number, places: TrackedPlace[],
  content: (line: string, index: number, lines: readonly string[]) => boolean, repairShas: ReadonlySet<string> = new Set(),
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
    const mine = (tp: TrackedPlace) => placeCountOrOrig(w.afterText!, tp.place, tp.orig) - placeCountOrOrig(synced, tp.place, tp.orig);
    // The write of this chain that inserted the line at that place (the latest one), else this write.
    const writer = (tp: TrackedPlace) => writes.slice(j, k + 1)
      .filter(x => placeCountOrOrig(x.afterText!, tp.place, tp.orig) > placeCountOrOrig(x.beforeText!, tp.place, tp.orig))
      .at(-1)?.operationId ?? w.operationId;
    // A person's version the server had not received: it adds occurrences to the synced bytes.
    const added = (r: HistoryVersion, tp: TrackedPlace) =>
      Math.max(0, placeCountOrOrig(r.text!, tp.place, tp.orig) - placeCountOrOrig(synced, tp.place, tp.orig));
    // Transpose the tracked places onto the upload a person may have received (the write's own, else a later carrier).
    const transpose = (pubText: string) => places.map(tp => {
      const m = mine(tp);
      if (pubText === lastText) return { p: tp.place, orig: tp.orig, mine: m, tp };
      const at = mapAnchored(lastText, pubText, tp.anchors, tp.place);
      const p = at && anchoredCount(pubText, at) > 0 ? placeOfAnchored(pubText, at) : tp.place;
      return { p, orig: tp.orig, mine: m, tp };
    });
    // If a person's version changed the neighbours of a place where the server inserted the line, an identical
    // insertion may have collapsed. Its previous version is its own last one before the upload, else any person's,
    // else the bytes the server last synced when the history read shows no prior person's version.
    const unproven = (pubText: string, pubUid: number, candidates: HistoryVersion[], hasUploadInWindow = false) => {
      if (!candidates.length) return;
      const active = transpose(pubText);
      const chainPlaces = carriedChainPlaces(allWrites, w, pubText, versions, servers, content);
      for (const v of candidates) {
        const ownText = (versions.filter(x => x.uid < pubUid && x.device === v.device).at(-1) ??
          versions.filter(x => x.uid < pubUid && !servers.has(x.device)).at(-1))?.text ?? synced;
        // A version that changed the neighbours of one of the server's places was made concurrently: every place of the
        // chain it holds while its previous version did not is in doubt, even where its neighbours are unchanged.
        const concurrent = active.some(({ p, mine: m }) => m > 0 && placeIntact(pubText, p) && !placeIntact(v.text!, p)) ||
          chainPlaces.some(p => placeIntact(pubText, p) && !placeIntact(v.text!, p));
        for (const { p, orig, mine: m, tp } of active) {
          if (m <= 0 || !placeIntact(pubText, p)) continue;
          const previous = placeCountOrOrig(ownText, p, orig);
          const current = placeCountOrOrig(v.text!, p, orig);
          const theirs = current - previous;
          const repeated = current > count(pubText, p);
          // A single run within the window may be an independent repeated insertion, even
          // when there is no annotation. Copies split by another line remain ambiguous.
          if (!concurrent && !(repeated && hasUploadInWindow)) continue;
          if (theirs <= 0 || (repeated && (previous > 0 || placeCountOrOrig(v.text!, p, orig, { consecutive: true }) !== current))) continue;
          const want = count(pubText, p) + theirs;
          const headPlace = placeCount(headText, p) !== undefined ? p : orig;
          const have = count(headText, headPlace) + kept(headPlace, headText);
          const lost = Math.min(m, theirs, want - have);
          if (lost > 0) record(headPlace, lost, writer(tp), "reception_not_proven");
        }
      }
    };
    const lostAt = (tp: TrackedPlace, r: HistoryVersion, result: string) => {
      const theirs = added(r, tp);
      const resultPlace = placeCount(result, tp.place) !== undefined ? tp.place : tp.orig;
      const lost = Math.min(theirs, placeCountOrOrig(w.afterText!, tp.place, tp.orig) + theirs - count(result, resultPlace) - kept(resultPlace, result));
      if (lost <= 0) return 0;
      // Both inserted the line here: the merge kept one copy, at most the smaller insertion is lost.
      const m = mine(tp);
      if (m > 0) return Math.min(m, lost);
      // Only the person inserted here and the server's result replaced it: lost unless a later version
      // restored it (beyond what later server writes added at that place).
      // A later write that applies a repair this reconciler proposed restores the person's occurrence: it is not the server's own.
      const later = writes.slice(k + 1).filter(x => !repairShas.has(x.afterSha256))
        .reduce((n, x) => n + Math.max(0, placeCountOrOrig(x.afterText!, tp.place, tp.orig) - placeCountOrOrig(x.beforeText!, tp.place, tp.orig)), 0);
      return placeCountOrOrig(headText, tp.place, tp.orig) - later >= count(result, resultPlace) + theirs ? 0 : lost;
    };
    if (published) {
      const remote = people.filter(v => v.uid < published.uid && v.ts >= writes[j].committedAtMs).at(-1);
      if (remote) {
        for (const tp of places) {
          const lost = lostAt(tp, remote, published.text!);
          if (lost > 0) record(placeCount(headText, tp.place) !== undefined ? tp.place : tp.orig, lost, writer(tp));
        }
      }
      // A person's version right after the server's, from a device that uploaded nothing since: nothing
      // proves it received the server's line.
      unproven(published.text!, published.uid, people.filter(v => v.uid > published.uid && v.ts <= published.ts + deltaMs &&
        !versions.some(x => x.device === v.device && x.uid > published.uid && x.uid < v.uid)), true);
    } else {
      // The write's exact upload is not in what was read. A later server upload holding its places carried its lines:
      // reception is judged from that one. With none (a purged history), nothing can prove that a person's later
      // version received them: the newest one after the write is judged as if it came right after the upload.
      const carrier = versions.find(v => servers.has(v.device) && v.ts >= w.committedAtMs - deltaMs &&
        places.every(tp => mine(tp) <= 0 || placeCountOrOrig(v.text!, tp.place, tp.orig) >= placeCountOrOrig(w.afterText!, tp.place, tp.orig)));
      if (carrier) {
        unproven(carrier.text!, carrier.uid, people.filter(v => v.uid > carrier.uid && v.ts <= carrier.ts + deltaMs &&
          !versions.some(x => x.device === v.device && x.uid > carrier.uid && x.uid < v.uid)), true);
      } else {
        const later = people.filter(v => v.ts >= w.committedAtMs).at(-1);
        if (later) unproven(w.afterText!, later.uid, [later]);
      }
    }
    // The server copy merged a person's version: the next write started from other bytes than this result.
    // A server upload merged only versions that reached Sync before it: one stamped at the same time but after it is not.
    const merged: { text: string; at: number; uid?: number } | undefined = next && next.beforeText !== w.afterText
      ? { text: next.beforeText!, at: next.committedAtMs }
      : !next && !published ? (() => {
        const v = versions.find(x => servers.has(x.device) && x.ts > w.committedAtMs);
        return v ? { text: v.text!, at: v.ts, uid: v.uid } : undefined;
      })() : undefined;
    if (!merged) continue;
    const remote = people.filter(v => v.ts <= merged.at && v.ts >= writes[j].committedAtMs && (!published || v.uid < published.uid) &&
      (merged.uid === undefined || v.uid < merged.uid) &&
      places.every(tp => placeCountOrOrig(v.text!, tp.place, tp.orig) <= placeCountOrOrig(merged.text, tp.place, tp.orig))).at(-1);
    if (!remote) continue;
    for (const tp of places) {
      const lost = lostAt(tp, remote, merged.text);
      if (lost > 0) record(placeCount(headText, tp.place) !== undefined ? tp.place : tp.orig, lost, writer(tp));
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
 * Off: two consecutive versions from one device do not prove that a person meant to remove a server line. Kept as a
 * switch only so the tests can show it stays off.
 */
const DEVICE_INTENT_DEDUCTION = false;

const sha256Of = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const compareOptional = (x: number | undefined, y: number | undefined) =>
  x === y ? 0 : x === undefined ? 1 : y === undefined ? -1 : x - y;

/**
 * Server writes the checks judge, in publication order: those with both bodies, old enough to have reached
 * Sync or already visible in its history (a write still in its grace period but uploaded is judged too).
 * The ledger's durable sequence decides the order, never the clock; without it (a replay of older data), the
 * commit time, then the history's order.
 */
function judgedWrites(input: DetectionInput, withUnconfirmed = false): LedgerWrite[] {
  const firstSeen = new Map<string, number>();
  for (const v of [...input.versions].sort((a, b) => a.uid - b.uid)) if (v.sha256 && !firstSeen.has(v.sha256)) firstSeen.set(v.sha256, v.uid);
  return input.ledger.map((w, index) => ({ w, index }))
    .filter(({ w }) => (withUnconfirmed || !w.unconfirmed) && w.beforeText !== null && w.afterText !== null &&
      (w.committedAtMs <= input.unpublishedBeforeMs || firstSeen.has(w.afterSha256)))
    .sort((a, b) => (a.w.sequence !== undefined && b.w.sequence !== undefined ? a.w.sequence - b.w.sequence : 0) ||
      a.w.committedAtMs - b.w.committedAtMs || compareOptional(firstSeen.get(a.w.afterSha256), firstSeen.get(b.w.afterSha256)) ||
      a.index - b.index)
    .map(({ w }) => w);
}

/** Lines of `a` outside a longest common subsequence with `b` (none when the notes are too large to align). */
function outOfOrder(a: readonly string[], b: readonly string[]): string[] {
  if (a.length * b.length > 4_000_000) return [];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length) {
    if (j < b.length && a[i] === b[j]) { i++; j++; } else if (j < b.length && table[i * width + j + 1] >= table[(i + 1) * width + j]) j++;
    else out.push(a[i++]);
  }
  return out;
}

/** Findings whose cited lines may stand for an occurrence the journal checks count (same note, same head). */
const COVERING = new Set<FindingKind>(["server_overwrote_other", "other_overwrote_server", "other_overwrote_other", "server_overwrote_server",
  "server_write_never_published", "overlapping_edit", "deleted_after_server_write", "server_content_missing"]);

/** Reasons that leave a finding uncertain: such a finding never stands for a loss the journal proves. */
const UNCERTAIN_COVER = new Set(["ambiguous_occurrence", "reception_not_proven", "ledger_invariant_ambiguous", "raw_floor_ambiguous"]);

type FinalState = { text?: string; reason?: string; deleted: boolean };

/**
 * The final state of a note for the journal checks: the Sync head; the note at the end of the rename links
 * (its Sync head, else its file), read by the service; nothing for a deletion; the server's copy when Sync
 * has no history. A state that cannot be read has a reason instead of a text.
 */
function finalState(original: DetectionInput, input: DetectionInput, detection: Detection): FinalState {
  const head = detection.head;
  if (head && usable(head)) {
    const raw = original.versions.find(v => v.uid === head.uid)?.text;
    // The history reader decodes bytes as UTF-8: a text that does not give back the version's hash is not its content.
    if (head.sha256 && /^[0-9a-f]{64}$/u.test(head.sha256) && raw != null && sha256Of(raw) !== head.sha256) {
      return { reason: "head_bytes_unreadable", deleted: false };
    }
    return { text: head.text!, deleted: false };
  }
  if (head && !head.deleted) return { reason: "head_body_missing", deleted: false };
  if (head) {
    if (!head.relatedpath || input.relatedDeleted) return { text: "", deleted: true };
    if (input.relatedText != null) return { text: input.relatedText, deleted: false };
    return { reason: input.relatedReason ?? "renamed_target_unknown", deleted: false };
  }
  if (input.localText != null && !input.localUnreadable) return { text: input.localText, deleted: false };
  return { reason: "final_state_unknown", deleted: false };
}

type JournalIndex = { counts: Map<string, number>; raw: (token: string) => string | undefined };
type JournalLoss = { writer: string; token: string; raw: string; n: number; restored: number; final: boolean; certain: boolean };

/**
 * Follow every occurrence of a token the server's writes added: from each write's result to the bytes the next
 * write started from, then to the final state. A governed write's own removal is intended (the server owns at
 * most what its result holds). Of the occurrences gone, `max(0, owned − remaining)` are certainly the server's;
 * only the rest may be another writer's identical occurrence. A later rise puts lost occurrences back (restored).
 */
function journalLosses(writes: readonly LedgerWrite[], index: (text: string) => JournalIndex, final: string | undefined): JournalLoss[] {
  type Own = { writer: string; n: number };
  const owned = new Map<string, Own[]>();
  const rawOf = new Map<string, string>();
  const losses: JournalLoss[] = [];
  const take = (token: string, n: number): Own[] => {
    const list = owned.get(token) ?? [];
    const got: Own[] = [];
    for (let i = list.length - 1; i >= 0 && n > 0; i--) {
      const k = Math.min(n, list[i].n);
      if (k) { list[i].n -= k; n -= k; got.push({ writer: list[i].writer, n: k }); }
    }
    return got;
  };
  const ownedCount = (token: string) => (owned.get(token) ?? []).reduce((s, o) => s + o.n, 0);
  // Occurrences a governed write removed: if a later server write's base holds them again (a tool put them back), that
  // write carries them, and they are owned again by the write that added them.
  const retired = new Map<string, Own[]>();
  const interval = (from: Map<string, number>, to: Map<string, number>, last: boolean) => {
    for (const [token, n] of to) {
      let rise = n - (from.get(token) ?? 0);
      for (let i = losses.length - 1; i >= 0 && rise > 0; i--) {
        const loss = losses[i];
        if (loss.token !== token || loss.restored >= loss.n) continue;
        const k = Math.min(rise, loss.n - loss.restored);
        loss.restored += k;
        rise -= k;
        owned.set(token, [...(owned.get(token) ?? []), { writer: loss.writer, n: k }]);
      }
    }
    for (const token of owned.keys()) {
      const drop = (from.get(token) ?? 0) - (to.get(token) ?? 0);
      const held = ownedCount(token);
      if (drop <= 0 || !held) continue;
      let certain = Math.max(0, held - (to.get(token) ?? 0));
      for (const g of take(token, drop)) {
        const raw = rawOf.get(`${g.writer}\u0000${token}`) ?? token;
        const c = Math.min(g.n, certain);
        certain -= c;
        if (c) losses.push({ writer: g.writer, token, raw, n: c, restored: 0, final: last, certain: true });
        if (g.n > c) losses.push({ writer: g.writer, token, raw, n: g.n - c, restored: 0, final: last, certain: false });
      }
    }
  };
  let previous: Map<string, number> | undefined;
  for (const w of writes) {
    const before = index(w.beforeText!);
    const after = index(w.afterText!);
    // A write whose publication is not confirmed may never have happened: it does not cut the timeline (its base is a
    // past observation), it only adds what it wrote.
    if (previous && !w.unconfirmed) interval(previous, before.counts, false);
    for (const [token, list] of retired) {
      let back = Math.min((before.counts.get(token) ?? 0) - ownedCount(token), list.reduce((s, o) => s + o.n, 0));
      for (let i = list.length - 1; i >= 0 && back > 0; i--) {
        const k = Math.min(back, list[i].n);
        if (!k) continue;
        list[i].n -= k; back -= k;
        owned.set(token, [...(owned.get(token) ?? []), { writer: list[i].writer, n: k }]);
      }
    }
    // A write whose publication is not confirmed may never have happened: what it removes is never credited to it.
    if (!w.unconfirmed) {
      for (const token of owned.keys()) {
        const excess = ownedCount(token) - (after.counts.get(token) ?? 0);
        if (excess > 0) retired.set(token, [...(retired.get(token) ?? []), ...take(token, excess)]);
      }
    }
    for (const [token, n] of after.counts) {
      // An unconfirmed write only owns what no other write already owns (its base is a past observation): a line it
      // would have put back stays the earlier write's.
      const added = n - Math.max(before.counts.get(token) ?? 0, w.unconfirmed ? ownedCount(token) : 0);
      if (added <= 0) continue;
      owned.set(token, [...(owned.get(token) ?? []), { writer: w.operationId, n: added }]);
      // The line as this write wrote it (a YAML value can be written several ways), for findings and coverage.
      rawOf.set(`${w.operationId}\u0000${token}`, after.raw(token) ?? token);
    }
    // After an unconfirmed write, what it would have removed still counts as present, and what it added is there too.
    if (w.unconfirmed) {
      const kept = new Map(after.counts);
      for (const [token, n] of previous ?? before.counts) kept.set(token, Math.max(n, kept.get(token) ?? 0));
      previous = kept;
    } else previous = after.counts;
  }
  if (final !== undefined && previous) {
    const end = index(final).counts;
    interval(previous, end, true);
    // Bounds over all intervals: of A occurrences lost ambiguously, at most `final − still owned` can survive as
    // another writer's copy; the rest are certainly the server's (4 → 2 → 0 proves both lost).
    const byToken = new Map<string, JournalLoss[]>();
    for (const loss of losses) if (!loss.certain && !loss.restored) byToken.set(loss.token, [...(byToken.get(loss.token) ?? []), loss]);
    for (const [token, list] of byToken) {
      let promote = Math.max(0, list.reduce((s, l) => s + l.n, 0) - Math.max(0, (end.get(token) ?? 0) - ownedCount(token)));
      for (let i = list.length - 1; i >= 0 && promote > 0; i--) {
        const loss = list[i];
        const k = Math.min(promote, loss.n);
        promote -= k;
        if (k === loss.n) { loss.certain = true; continue; }
        loss.n -= k;
        losses.push({ ...loss, n: k, certain: true });
      }
    }
  }
  return losses;
}

type CoverPool = Array<{ op?: string; lines: Map<string, number>; uncertain: boolean }>;

const nfcOf = (s: string) => s.normalize("NFC");

function coverPool(findings: readonly Finding[]): CoverPool {
  return findings.filter(f => COVERING.has(f.kind) || f.reason === "publication_unconfirmed")
    .map(f => ({ op: f.operationId, lines: counts(f.missingLines.map(nfcOf)),
      uncertain: UNCERTAIN_COVER.has(f.reason ?? "") || f.severity === "digest" }));
}

/** Consume `n` cited occurrences of `line`: the same write first, then findings without a write. */
function cover(pool: CoverPool, writer: string, line: string, n: number, uncertainToo: boolean): number {
  let left = n;
  for (const accept of [(op?: string) => op === writer, (op?: string) => op === undefined]) {
    for (const p of pool) {
      if (!accept(p.op) || left <= 0 || (p.uncertain && !uncertainToo)) continue;
      const have = p.lines.get(line) ?? 0;
      const k = Math.min(have, left);
      if (k) { p.lines.set(line, have - k); left -= k; }
    }
  }
  return n - left;
}

/**
 * Report the journal's losses no other finding covers, under `prefix`: a certain loss is covered only by a
 * finding that is not uncertain (it is proven, so it notifies as such); a certain loss an uncertain finding
 * already places is still reported, without a second repair. `repair` receives the occurrences to put back.
 */
function reportJournal(prefix: string, losses: readonly JournalLoss[], pool: CoverPool, input: DetectionInput, head: HistoryVersion | undefined,
  deleted: boolean, repair: (loss: JournalLoss, n: number) => void): Finding[] {
  const out: Finding[] = [];
  const grouped = new Map<string, Finding>();
  // A publication journaled but never confirmed (a crash in between) may not have happened: its losses are cited as
  // not verifiable, and never put back.
  const unconfirmed = new Set(input.ledger.filter(w => w.unconfirmed).map(w => w.operationId));
  // The deletion of a note whose server text reached Sync is deliberate, even when the write that left that text is
  // not confirmed (its bytes may be another write's): its lines go to the digest like any deletion.
  const uploaded = new Set(input.versions.filter(v => !v.deleted && v.sha256 && input.serverDevices.has(v.device)).map(v => v.sha256!));
  const afterOf = new Map(input.ledger.map(w => [w.operationId, w.afterSha256]));
  const finding = (writer: string, why: string, level: "alert" | "digest") => {
    const doubt = unconfirmed.has(writer) && !(why.endsWith("_deleted") && uploaded.has(afterOf.get(writer) ?? ""));
    const reason = doubt ? "publication_unconfirmed" : why;
    const severity = doubt ? "alert" : level;
    const id = `${writer}|${reason}`;
    let f = grouped.get(id);
    if (!f) {
      f = { kind: doubt ? "check_unverified" : "server_content_missing", path: input.path, operationId: writer, lostDevice: [...input.serverDevices][0],
        ...(head ? { overwriterUid: head.uid, overwriterDevice: head.device } : {}), missingLines: [], revivedLines: [],
        certainty: doubt ? "unknown" : "intent_unknown", severity, reason };
      grouped.set(id, f);
      out.push(f);
    }
    return f;
  };
  const add = (f: Finding, line: string, n: number) => { for (let i = 0; i < n; i++) f.missingLines.push(line); };
  for (const loss of losses) {
    const line = nfcOf(loss.raw);
    const unrestored = loss.n - loss.restored;
    // A certain loss is covered only by an alert that is not uncertain; a deletion (itself in the digest) by any finding.
    let open = unrestored - cover(pool, loss.writer, line, unrestored, !loss.certain || (deleted && loss.final));
    if (open > 0 && deleted && loss.final) {
      add(finding(loss.writer, `${prefix}_deleted`, "digest"), loss.raw, open);
      open = 0;
    }
    if (open > 0) {
      add(finding(loss.writer, loss.certain ? prefix : `${prefix}_ambiguous`, "alert"), loss.raw, open);
      // An uncertain finding that already places these occurrences keeps the repair.
      const placed = loss.certain ? cover(pool, loss.writer, line, open, true) : 0;
      if (open > placed && !unconfirmed.has(loss.writer)) repair(loss, open - placed);
    }
    if (loss.restored > 0) {
      const restored = loss.restored - cover(pool, loss.writer, line, loss.restored, true);
      if (restored > 0) add(finding(loss.writer, `${prefix}_restored`, "digest"), loss.raw, restored);
    }
  }
  return out;
}

/**
 * The ledger invariant: exact, from the server's journal alone, never cancelled by the heuristics. Tokens are
 * structural: body lines with their repetitions, frontmatter values by full YAML path and type (aliases decoded,
 * block values decoded, list objects by identity). It reports the losses no other finding covers
 * (`ledger_invariant`, `_ambiguous`, `_restored`, `_deleted`), a final state it cannot read, a body the ledger
 * could not keep, and YAML constructs it does not model, as not verified (with their lines).
 */
function ledgerInvariant(original: DetectionInput, input: DetectionInput, detection: Detection): Finding[] {
  const out: Finding[] = [];
  const unverified = (reason: string, operationId?: string, lines: string[] = []): Finding => ({ kind: "check_unverified", path: input.path,
    ...(operationId ? { operationId } : {}), missingLines: lines, revivedLines: [], certainty: "unknown", severity: "alert", reason });
  const seen = new Set(input.versions.map(v => v.sha256).filter(Boolean));
  for (const w of input.ledger) {
    if ((w.beforeText === null || w.afterText === null) && (w.committedAtMs <= input.unpublishedBeforeMs || seen.has(w.afterSha256))) {
      out.push(unverified("ledger_body_missing", w.operationId));
    }
  }
  const writes = judgedWrites(input, true);
  if (!writes.length) return out;
  const state = finalState(original, input, detection);
  if (state.text === undefined) out.push(unverified(state.reason!, writes.at(-1)!.operationId));

  const managed = input.managedKeys ?? [];
  const cache = new Map<string, TokenIndex>();
  const tokensOf = (text: string) => {
    let i = cache.get(text);
    if (!i) { i = tokenIndex(text, managed); cache.set(text, i); }
    return i;
  };
  const info = new Map<string, NonNullable<ReturnType<TokenIndex["info"]["get"]>>>();
  for (const w of writes) {
    const before = tokensOf(w.beforeText!);
    const after = tokensOf(w.afterText!);
    for (const [k, t] of after.info) if (!info.has(k)) info.set(k, t);
    // A construct the model does not cover, written by the server: not verifiable by structure (the raw floor still counts it).
    const added = [...after.info.values()].filter(t => t.shape === "unmodeled" && (after.counts.get(t.key) ?? 0) > (before.counts.get(t.key) ?? 0));
    if (added.length) out.push(unverified("yaml_unmodeled", w.operationId, added.map(t => t.raw)));
  }
  let losses = journalLosses(writes, text => { const i = tokensOf(text); return { counts: i.counts, raw: k => i.info.get(k)?.raw }; }, state.text);
  // Duplicated keys: a permissive reader picks one value, another reader the other; the effective value cannot be checked.
  if (state.text !== undefined && invalidFrontmatter(state.text) && !unparseableFrontmatter(state.text)) {
    out.push(unverified("yaml_duplicate_keys", writes.at(-1)!.operationId));
  }
  if (state.text !== undefined && unparseableFrontmatter(state.text) && writes.some(w => !unparseableFrontmatter(w.afterText!))) {
    losses = losses.filter(l => !(l.final && info.get(l.token)?.zone === "frontmatter"));
    out.push(unverified("final_yaml_unparseable", writes.at(-1)!.operationId));
  }
  const frontmatterLosses: FrontmatterLoss[] = [];
  const bodyLosses: string[] = [];
  out.push(...reportJournal("ledger_invariant", losses, coverPool(detection.findings), input, detection.head, state.deleted, (loss, n) => {
    const t = info.get(loss.token);
    if (t?.zone === "frontmatter") {
      frontmatterLosses.push({ line: loss.raw, count: n, path: t.path ?? [], item: !!t.item, value: t.value ?? "", src: t.src ?? "", baseValues: [],
        ...(t.shape ? { shape: t.shape } : {}) });
    } else for (let i = 0; i < n; i++) bodyLosses.push(loss.raw);
  }));
  detection.serverMissingFrontmatter = [...(detection.serverMissingFrontmatter ?? []), ...frontmatterLosses];
  detection.invariantBody = bodyLosses;
  return out;
}

/** Raw lines of a note, exactly: every line with at least one character, except the managed date keys of the real frontmatter. */
function rawLines(text: string, managedKeys: readonly string[]): JournalIndex {
  const lines = text.split("\n");
  const fm = frontmatterOf(text);
  const fenced = fencedLines(lines);
  const managed = new Set(managedKeys.map(k => k.trim()).filter(Boolean));
  const out = new Map<string, number>();
  const raw = new Map<string, string>();
  lines.forEach((line, i) => {
    // Every line counts, blank ones included (a paragraph boundary is content); only the end after the last newline does not.
    if (i === lines.length - 1 && !line.length) return;
    let key = line;
    if (fm && i > 0 && i < fm.end) {
      // A managed date (quoted key or not): only its value is left out; a comment next to it still counts.
      const m = /^(["']?)([^"':#\s][^"':]*)\1(\s*:)\s*(?:"[^"]*"|'[^']*'|[^#]*?)(\s+#.*)?$/u.exec(line);
      if (m && managed.has(m[2].trim())) {
        if (!m[4]) return;
        key = `${m[1]}${m[2]}${m[1]}${m[3]} \u0000date${m[4]}`;
      }
    }
    out.set(key, (out.get(key) ?? 0) + 1);
    if (!raw.has(key)) raw.set(key, line);
  });
  return { counts: out, raw: k => raw.get(k) ?? k };
}

/**
 * The raw floor, after everything else: every raw line a governed write added counts by occurrence, whatever
 * its role (YAML, YAML comment, code block, table, indentation). An occurrence missing from the final state
 * always has a finding: one no other finding cites is reported here (`raw_floor`, `_ambiguous`, `_restored`,
 * `_deleted`). Nothing silences it; the structural reading only explains and repairs.
 */
function rawFloor(original: DetectionInput, input: DetectionInput, detection: Detection): Finding[] {
  const writes = judgedWrites(input, true);
  const state = finalState(original, input, detection);
  if (!writes.length || state.text === undefined) return [];
  const managed = input.managedKeys ?? [];
  const cache = new Map<string, JournalIndex>();
  const index = (text: string) => {
    let i = cache.get(text);
    if (!i) { i = rawLines(text, managed); cache.set(text, i); }
    return i;
  };
  const floor: string[] = [];
  const out = reportJournal("raw_floor", journalLosses(writes, index, state.text), coverPool(detection.findings), input, detection.head,
    state.deleted, (loss, n) => { for (let i = 0; i < n; i++) floor.push(loss.raw); });
  detection.floorLines = floor;
  return out;
}

/** Kinds whose cited lines are server content a person may have changed in place. */
const CLASSIFIED = new Set<FindingKind>(["server_content_missing", "other_overwrote_server", "server_overwrote_server"]);

/** Lines inside fenced code blocks (``` or ~~~, also inside a block quote), by index: there, every byte is content. */
function fencedLines(lines: readonly string[]): Set<number> {
  const out = new Set<number>();
  let fence: string | undefined;
  lines.forEach((line, i) => {
    const bare = line.replace(/^(?:\s{0,3}>)+/u, "");
    const m = /^\s{0,3}(`{3,}|~{3,})/u.exec(bare);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !bare.trim().slice(m[1].length).trim()) { fence = undefined; return; }
      out.add(i);
    } else if (m) fence = m[1];
  });
  return out;
}

/** Edit distance of two lines (beyond 400 characters, what their common prefix and suffix leave). */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const longest = Math.max(a.length, b.length);
  if (longest > 400) {
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let q = 0;
    while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
    return longest - p - q;
  }
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** A line changed in place differs by a few characters: at most 2, or a tenth of the line. */
const retouchOf = (a: string, b: string) => editDistance(a, b) <= Math.max(2, Math.floor(Math.max(a.length, b.length) / 10));

const neighbour = (lines: readonly string[], index: number, step: -1 | 1) => {
  for (let i = index + step; i >= 0 && i < lines.length; i += step) if (lines[i].trim()) return lines[i];
  return undefined;
};

/**
 * Where an exact proof from the client save journal (#302) will explain a retouch: a recognized editor save, on
 * a device that held `server` at its place, that wrote `current`. Upload times and device order are no proof of
 * intent, so until that journal exists no retouch is explained and every changed server line notifies.
 */
function retouchExplainedByClientJournal(_input: DetectionInput, _server: string, _current: string): boolean {
  return false;
}

/**
 * No downgrade without exact proof. Every occurrence an alert cites stays an immediate alert: a value, a date, a
 * negation, a task box, a link, a case, spaces, an indentation, a list marker, a rewrapped paragraph. The only
 * equivalences are document-wide line endings (CRLF/LF) and a byte order mark, removed before detection. When a
 * close line stands at the same place, the repair offers the choice between both versions and never puts the old
 * line back beside the new one; only the client journal's proof (not active) may later explain it.
 */
function classifyNoise(original: DetectionInput, input: DetectionInput, detection: Detection): void {
  const state = finalState(original, input, detection);
  if (state.text === undefined || state.deleted) return;
  const finalLines = state.text.split("\n");
  const fm = frontmatterOf(state.text);
  const finalFenced = fencedLines(finalLines);
  const bodyIndex = finalLines.map((_, i) => i).filter(i => !(fm && i <= fm.end) && !finalFenced.has(i));
  const writes = judgedWrites(input, true);
  const byId = new Map(writes.map(w => [w.operationId, w]));
  const serverLines = new Set(writes.flatMap(w => w.afterText!.split("\n")));
  const usedCurrent = new Set<number>();
  const noRestore = new Map<string, number>();
  const choices: Array<{ server: string; current: string }> = [];
  const added: Finding[] = [];
  for (const f of detection.findings) {
    if (!CLASSIFIED.has(f.kind) || (f.severity ?? "alert") !== "alert" || !f.missingLines.length) continue;
    const after = (f.operationId && byId.get(f.operationId)?.afterText) || writes.at(-1)?.afterText;
    if (after == null) continue;
    const afterLines = after.split("\n");
    const afterFm = frontmatterOf(after);
    const afterFenced = fencedLines(afterLines);
    const keep: string[] = [];
    for (const line of f.missingLines) {
      keep.push(line);
      const at = afterLines.findIndex((l, i) => l === line && !(afterFm && i <= afterFm.end));
      if (at < 0 || afterFenced.has(at) || !line.trim()) continue;
      // A changed line at the same place: still an immediate alert; the repair offers the choice between both.
      const up = neighbour(afterLines, at, -1);
      const down = neighbour(afterLines, at, 1);
      const candidate = bodyIndex.find(i => !usedCurrent.has(i) && finalLines[i].trim() && !serverLines.has(finalLines[i]) &&
        (neighbour(finalLines, i, -1) === up || neighbour(finalLines, i, 1) === down) && retouchOf(line, finalLines[i]));
      if (candidate === undefined) continue;
      usedCurrent.add(candidate);
      choices.push({ server: line, current: finalLines[candidate] });
      noRestore.set(line, (noRestore.get(line) ?? 0) + 1);
      if (retouchExplainedByClientJournal(input, line, finalLines[candidate])) {
        // Not reachable yet (see retouchExplainedByClientJournal): an explained retouch will go to the digest here.
        keep.pop();
        added.push({ ...f, missingLines: [line], revivedLines: [finalLines[candidate]], severity: "digest", reason: "retouch_explained" });
      }
    }
    f.missingLines = keep;
  }
  detection.findings = detection.findings.filter(f => f.missingLines.length || f.revivedLines.length || !CLASSIFIED.has(f.kind));
  detection.findings.push(...added);
  detection.noise = noRestore;
  detection.retouchChoices = choices;
}

/** Whether line `index` of `lines` is inside the leading frontmatter block (its delimiters included). */
/**
 * The server-content watch judges confirmed writes only (an unconfirmed write's bytes may be a tool's). Yet a person may
 * have typed the very line an unconfirmed write inserted. We look for changed neighbours or a repeated run within
 * the reception window, as for a confirmed write. If Sync shows no server upload, only the changed-neighbours
 * evidence applies to the newest version after the write. A finding leaves publication unconfirmed.
 * As in mergedInsertions, a person's version is judged against the server upload it may have received: the write's own,
 * else a later one that carried its lines, with the place as that upload holds it. A place a later confirmed governed
 * write emptied is released, as the server-content watch releases it: that removal was the server's decision.
 */
function unconfirmedReceptions(input: DetectionInput, head: HistoryVersion): Finding[] {
  const servers = input.serverDevices;
  const versions = [...input.versions].sort((a, b) => a.uid - b.uid).filter(usable);
  const people = versions.filter(v => !servers.has(v.device));
  const content = (line: string, index: number, lines: readonly string[]) => Boolean(line.trim()) &&
    !inFrontmatter(lines, index) && !frontmatterDelimiter(lines, index);
  const count = (text: string, p: Place) => placeCount(text, p) ?? 0;
  const ordered = judgedWrites(input, true);
  // Whether a later confirmed governed write emptied the place (followed from text to text).
  const released = (w: LedgerWrite, start: Anchored, fallback: Place) => {
    let cur = w.afterText!, a = start;
    for (const x of ordered.slice(ordered.indexOf(w) + 1)) {
      if (x.unconfirmed) continue;
      const seenAt = mapAnchored(cur, x.beforeText!, a, fallback);
      if (!seenAt) return false;
      const atPlace = anchoredCount(x.beforeText!, seenAt);
      const next = mapAnchored(x.beforeText!, x.afterText!, seenAt, fallback);
      if (atPlace > 0 && (next ? anchoredCount(x.afterText!, next) === 0
        : totalCount(x.afterText!, a.line) <= totalCount(x.beforeText!, a.line) - atPlace)) return true;
      if (!next) return false;
      cur = x.afterText!;
      a = next;
    }
    return false;
  };
  const out: Finding[] = [];
  for (const w of ordered) {
    if (!w.unconfirmed || w.beforeText === null || w.afterText === null) continue;
    const inserted = (insertedPlaces(w.beforeText, w.afterText, content) ?? []).filter(ip => ip.inserted > 0)
      .filter(ip => !released(w, ip.anchors, ip.place));
    if (!inserted.length) continue;
    // The write's upload, else the first server upload holding its places (a later write carried its lines).
    const published = versions.find(v => servers.has(v.device) && v.text === w.afterText && v.ts >= w.committedAtMs - input.deltaMs) ??
      versions.find(v => servers.has(v.device) && v.ts >= w.committedAtMs - input.deltaMs &&
        inserted.every(ip => count(v.text!, ip.place) >= count(w.afterText!, ip.place)));
    // The person may have received that upload, not the write's own bytes: compare with what it held.
    const pubText = published?.text ?? w.afterText;
    const places = inserted.map(ip => {
      const mine = count(w.afterText!, ip.place) - count(w.beforeText!, ip.place);
      if (pubText === w.afterText) return { p: ip.place, orig: ip.place, mine };
      const at = mapAnchored(w.afterText!, pubText, ip.anchors, ip.place);
      return { p: at && anchoredCount(pubText, at) > 0 ? placeOfAnchored(pubText, at) : ip.place, orig: ip.place, mine };
    });
    const candidates = published
      ? people.filter(v => v.uid > published.uid && v.ts <= published.ts + input.deltaMs &&
        !versions.some(x => x.device === v.device && x.uid > published.uid && x.uid < v.uid))
      : people.filter(v => v.ts >= w.committedAtMs).slice(-1);
    if (!candidates.length) continue;
    const chainPlaces = carriedChainPlaces(ordered, w, pubText, versions, servers, content);
    for (const v of candidates) {
      const pubUid = published?.uid ?? v.uid;
      const ownText = (versions.filter(x => x.uid < pubUid && x.device === v.device).at(-1) ??
        versions.filter(x => x.uid < pubUid && !servers.has(x.device)).at(-1))?.text ?? w.beforeText;
      const missingLines: string[] = [];
      const concurrent = places.some(({ p, mine }) => mine > 0 && placeIntact(pubText, p) && !placeIntact(v.text!, p)) ||
        chainPlaces.some(p => placeIntact(pubText, p) && !placeIntact(v.text!, p));
      for (const { p, orig, mine } of places) {
        if (mine <= 0 || !placeIntact(pubText, p)) continue;
        const previous = placeCountOrOrig(ownText, p, orig);
        const current = placeCountOrOrig(v.text!, p, orig);
        const theirs = current - previous;
        const repeated = current > count(pubText, p);
        if (!concurrent && !(repeated && published)) continue;
        if (theirs <= 0 || (repeated && (previous > 0 || placeCountOrOrig(v.text!, p, orig, { consecutive: true }) !== current))) continue;
        const lost = Math.min(mine, theirs, count(pubText, p) + theirs - placeCountOrOrig(head.text!, p, orig));
        for (let n = 0; n < lost; n++) missingLines.push(p.line);
      }
      if (missingLines.length) {
        out.push({ kind: "server_content_missing", path: input.path, operationId: w.operationId, missingLines, revivedLines: [],
          certainty: "unknown", severity: "alert", reason: "reception_not_proven" });
        break;
      }
    }
  }
  return out;
}

function inFrontmatter(lines: readonly string[], index: number): boolean {
  if (lines[0] !== "---") return false;
  const end = lines.indexOf("---", 1);
  return end > 0 && index <= end;
}

/** Whether line `index` is one of the two delimiters of the leading frontmatter. */
function frontmatterDelimiter(lines: readonly string[], index: number): boolean {
  if (lines[0] !== "---") return false;
  const end = lines.indexOf("---", 1);
  return end > 0 && (index === 0 || index === end);
}

/**
 * Frontmatter written by the server is checked by YAML path and value, in any order and in any layout: a
 * plugin that sorts the keys or rewrites an inline list as a block loses nothing, a value moved under
 * another key is lost. Each value a governed write added must still be in the next write's starting bytes
 * and in the head (or in a conflict copy), with its repetitions. A loss is an alert.
 */
function frontmatterWatch(input: DetectionInput, head: HistoryVersion, copies: NonNullable<DetectionInput["conflictCopies"]>,
  missingOut: FrontmatterLoss[]): Finding[] {
  const writes = judgedWrites(input);
  if (!writes.length) return [];
  const managed = input.managedKeys ?? [];
  const cache = new Map<string, TokenIndex>();
  const index = (text: string) => {
    let i = cache.get(text);
    if (!i) { i = tokenIndex(text, managed); cache.set(text, i); }
    return i;
  };
  type Tracked = { key: string; expected: number; writer: string; deficits: Array<{ writeId: string; n: number }>; baseValues: string[] };
  const tracked = new Map<string, Tracked>();
  const tokenOf = new Map<string, NonNullable<ReturnType<TokenIndex["info"]["get"]>>>();
  const heal = (t: Tracked, n: number) => {
    for (let d = t.deficits.length - 1; d >= 0 && n > 0; d--) {
      const take = Math.min(n, t.deficits[d].n);
      t.deficits[d].n -= take;
      n -= take;
    }
  };
  for (const w of writes) {
    const before = index(w.beforeText!);
    const after = index(w.afterText!);
    for (const t of tracked.values()) {
      const seen = before.counts.get(t.key) ?? 0;
      if (seen < t.expected) t.deficits.push({ writeId: t.writer, n: t.expected - seen });
      else if (seen > t.expected) heal(t, seen - t.expected);
      t.expected = after.counts.get(t.key) ?? 0;
    }
    for (const [key, n] of after.counts) {
      const token = after.info.get(key)!;
      if (token.zone !== "frontmatter" || n <= (before.counts.get(key) ?? 0)) continue;
      const t = tracked.get(key) ?? { key, expected: 0, writer: w.operationId, deficits: [], baseValues: [] };
      t.writer = w.operationId;
      t.expected = n;
      // The values this key had before the write: a scalar may go back over one of them only.
      t.baseValues = token.item || !token.path ? [] : [...before.info.values()]
        .filter(b => b.zone === "frontmatter" && !b.item && JSON.stringify(b.path) === JSON.stringify(token.path)).map(b => b.value!);
      tracked.set(key, t);
      tokenOf.set(key, token);
    }
  }
  const inHead = index(head.text!);
  const copyCounts = copies.flatMap(c => [c.localText, ...c.versions.filter(usable).slice(-1).map(v => v.text)])
    .filter((t): t is string => t !== null).map(t => index(t).counts);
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
    const have = inHead.counts.get(t.key) ?? 0;
    if (have < t.expected) t.deficits.push({ writeId: t.writer, n: t.expected - have });
    else heal(t, have - t.expected);
    let open = t.deficits.reduce((n, d) => n + d.n, 0);
    if (!open) continue;
    const token = tokenOf.get(t.key)!;
    const kept = Math.min(open, Math.max(0, ...copyCounts.map(c => (c.get(t.key) ?? 0) - have)));
    for (let n = 0; n < kept; n++) finding(t.writer, "kept_in_conflict_copy").missingLines.push(token.raw);
    open -= kept;
    if (!open) continue;
    for (let n = 0; n < open; n++) finding(t.writer, undefined).missingLines.push(token.raw);
    missingOut.push({ line: token.raw, count: open, path: token.path ?? [], item: !!token.item, value: token.value ?? "", src: token.src ?? "",
      baseValues: t.baseValues, ...(token.shape ? { shape: token.shape } : {}) });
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
  if (!proposal) return proposal;
  // Without a readable final state there is nothing safe to propose: the findings stay, without a text.
  if (detection.findings.some(f => f.kind === "check_unverified" && UNREADABLE_FINAL.has(f.reason ?? ""))) {
    return { ...proposal, status: "unverified", text: "", unresolved: proposal.unresolved + 1 };
  }
  // A proposal whose frontmatter is not valid YAML (a duplicated key, say) is not offered, even when the
  // head was already invalid or empty: the finding stays, without a repair.
  if (proposal.text && invalidFrontmatter(proposal.text)) {
    return { ...proposal, status: "unverified", text: "", unresolved: proposal.unresolved + 1 };
  }
  const raw = original.versions.find(v => v.uid === proposal.headUid)?.text;
  return raw == null ? proposal : { ...proposal, text: withEndings(proposal.text, raw) };
}

const UNREADABLE_FINAL = new Set(["head_bytes_unreadable", "renamed_target_unknown", "final_state_unknown", "head_body_missing",
  "rename_chain_too_long", "rename_chain_loop", "related_bytes_unreadable", "related_history_incomplete"]);

/**
 * Give the proposal the head's BOM and, when the head is entirely in CRLF (the only line endings normalized before
 * detection), its CRLF. A head that mixes endings was compared byte for byte: its lines already carry their CR.
 */
function withEndings(text: string, raw: string): string {
  const bom = raw.startsWith("\uFEFF");
  const body = bom ? raw.slice(1) : raw;
  let out = text;
  if (normalizeText(body) !== body) out = text.replace(/\r?\n/gu, "\r\n");
  if (bom && !out.startsWith("\uFEFF")) out = "\uFEFF" + out;
  return out;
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
  const noiseReasons = new Set(["retouch_explained"]);
  if (expected === undefined || findings.some(f => f.certainty === "unknown")) {
    // Nothing to rebuild from (deleted note): present what was written.
    const most = new Map<string, number>();
    for (const f of findings) {
      if (noiseReasons.has(f.reason ?? "")) continue;
      for (const [line, n] of counts(f.missingLines)) most.set(line, Math.max(most.get(line) ?? 0, n));
    }
    const blocks = most.size ? ["<<<<<<< current", "=======", ...[...most].flatMap(([line, n]) => Array<string>(n).fill(line)), ">>>>>>> overwritten"] : [];
    return { path: input.path, headUid: head.uid, headSha256: head.sha256, status: "conflict", text: [head.text, ...blocks].join("\n"),
      insertionRuleUsed: false, unresolved: findings.length };
  }
  // Only server lines gone missing: the head is right otherwise, so restore them there.
  const serverOnly = findings.every(f => f.kind === "server_content_missing" || f.kind === "check_unverified" ||
    f.kind === "deleted_note_restored");
  // Lines a person only reformatted or retouched are never put back.
  const noise = new Map(detection.noise ?? []);
  const take = (line: string, n: number) => {
    const k = Math.min(n, noise.get(line) ?? 0);
    if (k) noise.set(line, (noise.get(line) ?? 0) - k);
    return n - k;
  };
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
  // Frontmatter values the server wrote go back at their YAML path, without removing anything present.
  // When that is not safe (another value took the place of a scalar, a list became a value), a person chooses.
  const frontmatterConflicts: string[] = [];
  // Keys last: a key comes back with its values.
  const fmLosses = [...(detection.serverMissingFrontmatter ?? [])].sort((a, b) => Number(a.shape === "key") - Number(b.shape === "key"));
  for (const loss of fmLosses) {
    const m = { ...loss, count: take(loss.line, loss.count) };
    if (m.count <= 0) continue;
    const restored = restoreFrontmatter(text, m, input.managedKeys ?? []);
    if (restored !== undefined) { text = restored; continue; }
    for (let n = 0; n < m.count; n++) frontmatterConflicts.push(m.line);
    extraUnresolved++;
  }
  // Server occurrences lost at their place go back there.
  for (const missing of detection.serverMissing ?? []) {
    const count = take(missing.line, missing.count);
    if (count <= 0) continue;
    const m = { ...missing, count, need: missing.need - (missing.count - count) };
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
  // Body lines only the ledger invariant saw missing have no known place: they go at the end, for a person to place.
  const invariantBody = (detection.invariantBody ?? []).filter(line => take(line, 1) > 0);
  if (invariantBody.length) {
    const lines = splitLines(text);
    lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, ...invariantBody);
    text = lines.join("\n");
    extraUnresolved++;
  }
  // Raw lines only the floor saw (a YAML comment, an indentation line) have no structural place: a person places them.
  const floorConflicts = (detection.floorLines ?? []).filter(line => take(line, 1) > 0);
  if (floorConflicts.length) extraUnresolved++;
  // A rebuilt proposal never holds a reformatted or retouched server line beside its current form.
  for (const [line, n] of detection.noise ?? []) {
    let excess = Math.min(n, counts(splitLines(text)).get(line) ?? 0) - (counts(splitLines(head.text)).get(line) ?? 0);
    if (excess <= 0) continue;
    const lines = splitLines(text);
    for (let i = lines.length - 1; i >= 0 && excess > 0; i--) if (lines[i] === line) { lines.splice(i, 1); excess--; }
    text = lines.join("\n");
  }
  // A retouch is a choice between the current line and the server's: presented in place, never both kept.
  for (const choice of detection.retouchChoices ?? []) {
    const lines = splitLines(text);
    const at = lines.indexOf(choice.current);
    if (at < 0) continue;
    lines.splice(at, 1, "<<<<<<< current", choice.current, "=======", choice.server, ">>>>>>> server (changed line: choose one)");
    text = lines.join("\n");
    extraUnresolved++;
  }
  const unresolved = detection.conflicts.length + extraUnresolved;
  if (unresolved) {
    text = [text, ...detection.conflicts.flatMap(c => ["<<<<<<< current", ...c.ours, "||||||| base", ...c.base, "=======", ...c.theirs, ">>>>>>> overwritten"]),
      ...(frontmatterConflicts.length ? ["<<<<<<< current", "=======", ...frontmatterConflicts, ">>>>>>> overwritten (frontmatter)"] : []),
      ...(floorConflicts.length ? ["<<<<<<< current", "=======", ...floorConflicts, ">>>>>>> overwritten (raw lines)"] : [])].join("\n");
  }
  // Nothing to apply (only format equivalences): no repair.
  if (!unresolved && text === head.text) return undefined;
  return { path: input.path, headUid: head.uid, headSha256: head.sha256, status: unresolved ? "conflict" : "proposed",
    text, insertionRuleUsed: false, unresolved };
}

export { lineDistance };
