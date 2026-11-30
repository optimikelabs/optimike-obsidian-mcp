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
import { counts, lineDistance, replayMerge, splitLines, merge3, type ReplayConflict } from "./merge3.js";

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
  | "local_copy_diverged";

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

export function detectOverwrites(input: DetectionInput): Detection {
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

  // A note deleted or moved upstream right after a server write may have taken the write with it.
  if (head && !usable(head)) {
    const recent = input.ledger.filter(w => w.committedAtMs >= head.ts - input.deltaMs && w.committedAtMs <= head.ts + 1_000);
    for (const write of recent) {
      const before = counts(splitLines(write.beforeText ?? ""));
      const elsewhere = new Set((input.siblingTexts ?? []).flatMap(text => splitLines(text)));
      const added = [...counts(splitLines(write.afterText ?? ""))]
        .filter(([line, n]) => line.trim() && line !== "---" && !isManaged(line) && n > (before.get(line) ?? 0) && !elsewhere.has(line))
        .map(([line]) => line);
      if (!added.length) continue;
      findings.push({ kind: "deleted_after_server_write", path: input.path, operationId: write.operationId, overwriterUid: head.uid,
        overwriterDevice: head.device, missingLines: added, revivedLines: [], certainty: "unknown" });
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
    if (diverged.missingLines.length || diverged.revivedLines.length) findings.push(diverged);
  }
  findings.push(...serverContentWatch(input, head, copies, findings, repeatable, isManaged, extraMerges));
  return { findings, head, expected, conflicts, bases, trace, extraMerges, copyMerges, repeatable, publishedOperations: published };
}

/**
 * Content written by the server is checked against the exact bytes of its own writes, not only
 * against the Sync history: a line the server added and never removed itself must still be in the
 * note (or a conflict copy). Its disappearance is reported even when it may be deliberate
 * (`intent_unknown`, low severity): one extra alert costs a click, a silent loss breaks the promise.
 * For a repeatable line, any drop in its count between one server write's result and the bytes
 * the next server write started from, or the head, is reported.
 */
function serverContentWatch(input: DetectionInput, head: HistoryVersion, copies: NonNullable<DetectionInput["conflictCopies"]>,
  already: Finding[], repeatable: ReadonlySet<string>, isManaged: (line: string) => boolean,
  extraMerges: Array<{ base: string; theirs: string }>): Finding[] {
  // A write younger than the grace period may simply not be uploaded yet.
  const writes = input.ledger.filter(w => w.beforeText !== null && w.afterText !== null && w.committedAtMs <= input.unpublishedBeforeMs).sort((a, b) => a.committedAtMs - b.committedAtMs);
  if (!writes.length) return [];
  const content = (line: string) => line.trim() && line !== "---" && !isManaged(line);
  const reported = new Set(already.flatMap(f => f.missingLines));
  const present = new Set([...splitLines(head.text!), ...copies.flatMap(c => [...splitLines(c.localText ?? ""),
    ...c.versions.filter(usable).slice(-1).flatMap(v => splitLines(v.text!))])]);
  const owned = new Map<string, LedgerWrite>();
  const drops = new Map<string, { line: string; count: number; write: LedgerWrite }>();
  const sectionCounts = (text: string) => keyCounts(keyedLines(text, isManaged));
  let previous: { write: LedgerWrite; after: Map<string, number> } | undefined;
  for (const write of writes) {
    const before = counts(splitLines(write.beforeText!));
    const after = counts(splitLines(write.afterText!));
    for (const [line, n] of after) if (content(line) && n > (before.get(line) ?? 0)) owned.set(line, write);
    for (const [line, n] of before) if (content(line) && n > (after.get(line) ?? 0)) owned.delete(line);
    if (previous) {
      const started = sectionCounts(write.beforeText!);
      for (const [key, n] of previous.after) {
        const line = lineOf(key);
        if (!repeatable.has(line) || !owned.has(line)) continue;
        const lost = n - (started.get(key) ?? 0);
        if (lost > 0) drops.set(`${key}\u0001${write.operationId}`, { line, count: lost, write: previous.write });
      }
    }
    previous = { write, after: sectionCounts(write.afterText!) };
  }
  if (previous) {
    const final = keyCounts(keyedLines(head.text, isManaged));
    for (const [key, n] of previous.after) {
      const line = lineOf(key);
      const lost = n - (final.get(key) ?? 0);
      if (repeatable.has(line) && owned.has(line) && lost > 0) drops.set(`${key}\u0001head`, { line, count: lost, write: previous.write });
    }
  }
  const out = new Map<string, Finding>();
  const finding = (write: LedgerWrite) => {
    let f = out.get(write.operationId);
    if (!f) {
      f = { kind: "server_content_missing", path: input.path, operationId: write.operationId, lostDevice: [...input.serverDevices][0],
        overwriterUid: head.uid, overwriterDevice: head.device, missingLines: [], revivedLines: [], certainty: "intent_unknown" };
      out.set(write.operationId, f);
    }
    return f;
  };
  const merged = new Set<string>();
  for (const [line, write] of owned) {
    if (repeatable.has(line) || present.has(line) || reported.has(line)) continue;
    finding(write).missingLines.push(line);
    // The proposal brings the line back from that write (a repeatable count comes from the replay).
    if (!merged.has(write.operationId)) {
      merged.add(write.operationId);
      extraMerges.push({ base: write.beforeText!, theirs: write.afterText! });
    }
  }
  for (const { line, count, write } of drops.values()) {
    for (let i = 0; i < count; i++) finding(write).missingLines.push(line);
  }
  return [...out.values()].filter(f => f.missingLines.length);
}

export type RepairProposal = {
  path: string;
  headUid: number;
  headSha256: string | null;
  status: "proposed" | "conflict";
  text: string;
  insertionRuleUsed: boolean;
  unresolved: number;
};

/**
 * The repair is the rebuilt document, with the head's managed date values. A
 * replay that hit overlapping edits is presented as a conflict with diff3 blocks
 * appended for each overwritten side. It is data only, never written by this module.
 */
export function prepareRepair(input: DetectionInput, detection: Detection): RepairProposal | undefined {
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
  let text = alignManaged(expected, head.text, isManaged);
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
  if (detection.repeatable) {
    const seen = new Set<string>();
    text = splitLines(text).filter(line => {
      if (!line.trim() || line === "---" || detection.repeatable!.has(line) || isManaged(line)) return true;
      if (seen.has(line)) return false;
      seen.add(line);
      return true;
    }).join("\n");
  }
  const unresolved = detection.conflicts.length + extraUnresolved;
  if (unresolved) {
    text = [text, ...detection.conflicts.flatMap(c => ["<<<<<<< current", ...c.ours, "||||||| base", ...c.base, "=======", ...c.theirs, ">>>>>>> overwritten"])].join("\n");
  }
  return { path: input.path, headUid: head.uid, headSha256: head.sha256, status: unresolved ? "conflict" : "proposed",
    text, insertionRuleUsed: false, unresolved };
}

export { lineDistance };
