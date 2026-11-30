/**
 * Detects Obsidian Sync overwrites from a note's version history.
 *
 * A Sync upload carries no parent version, so each version's base must be
 * inferred. The server's own versions use its write ledger, which records the
 * exact bytes each governed write replaced. Versions from other devices use a
 * time window: a version that reached the Sync server more than `deltaMs`
 * before V is assumed received by V's author, and the base is the closest by
 * content among the last such version and those inside the window.
 *
 * A version U is overwritten by V when U is newer than V's base and V lacks
 * U's additions or brings back U's deletions. Only what is still missing from
 * the current head (and from the note's conflict copies) is reported.
 */
import { counts, lineDistance, merge3, splitLines } from "./merge3.js";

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
  | "conflict_copy_overwritten";

export type Finding = {
  kind: FindingKind;
  path: string;
  lostUid?: number;
  lostDevice?: string;
  overwriterUid?: number;
  overwriterDevice?: string;
  operationId?: string;
  missingLines: string[];
  revivedLines: string[];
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
  /**
   * Frontmatter keys rewritten automatically on each save (managed dates). Their
   * values are never a lost edit, and a repair keeps the current value.
   */
  managedKeys?: readonly string[];
};

function managedMatcher(keys: readonly string[] | undefined) {
  const names = (keys ?? []).map(key => key.trim()).filter(Boolean);
  if (!names.length) return () => false;
  const escaped = names.map(key => key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const pattern = new RegExp(`^(?:${escaped.join("|")})\\s*:`, "u");
  return (line: string) => pattern.test(line);
}

/** Give managed lines of `text` the value they have in `current` (or drop them when absent there). */
function alignManaged(text: string, current: string, isManaged: (line: string) => boolean): string {
  const values = new Map<string, string>();
  for (const line of splitLines(current)) if (isManaged(line)) values.set(line.slice(0, line.indexOf(":")).trim(), line);
  const out: string[] = [];
  for (const line of splitLines(text)) {
    if (!isManaged(line)) { out.push(line); continue; }
    out.push(values.get(line.slice(0, line.indexOf(":")).trim()) ?? line);
  }
  return out.join("\n");
}

export type Detection = {
  findings: Finding[];
  head: HistoryVersion | undefined;
  bases: Map<number, HistoryVersion | null>;
  /** Ledger operations whose published bytes appear in the history. */
  publishedOperations: Set<string>;
};

const usable = (v: HistoryVersion) => !v.deleted && v.text !== null;
const linesOf = (v: HistoryVersion | null | undefined) => (v?.text == null ? [] : splitLines(v.text));

function inferBases(group: HistoryVersion[], input: DetectionInput, independent: boolean) {
  const bases = new Map<number, HistoryVersion | null>();
  for (let i = 0; i < group.length; i++) {
    const v = group[i];
    const prior = group.slice(0, i).filter(usable);
    if (independent || !prior.length) { bases.set(v.uid, null); continue; }
    if (input.serverDevices.has(v.device) && v.sha256) {
      const exact = ledgerBase(v, prior, input.ledger);
      if (exact !== undefined) { bases.set(v.uid, exact); continue; }
    }
    const cutoff = v.ts - input.deltaMs;
    const old = prior.filter(u => u.ts <= cutoff);
    const candidates = [...(old.length ? [old[old.length - 1]] : []), ...prior.filter(u => u.ts > cutoff)];
    const own = linesOf(v);
    let best: HistoryVersion | null = null;
    let bestDistance = Infinity;
    for (const candidate of candidates) {
      const distance = lineDistance(linesOf(candidate), own);
      if (distance < bestDistance || (distance === bestDistance && best && candidate.uid > best.uid)) {
        best = candidate;
        bestDistance = distance;
      }
    }
    bases.set(v.uid, best);
  }
  return bases;
}

/** Exact base of a server version: the version whose bytes the governed write replaced. */
function ledgerBase(v: HistoryVersion, prior: HistoryVersion[], ledger: LedgerWrite[]): HistoryVersion | null | undefined {
  let write = latestWrite(ledger, w => w.afterSha256 === v.sha256);
  for (let depth = 0; write && depth < 16; depth++) {
    const source = write.beforeSha256;
    const match = [...prior].reverse().find(u => u.sha256 === source);
    if (match) return match;
    // The replaced bytes were an earlier server write that never reached Sync.
    write = latestWrite(ledger, w => w.afterSha256 === source && w.committedAtMs <= write!.committedAtMs);
  }
  return undefined;
}

function latestWrite(ledger: LedgerWrite[], accept: (w: LedgerWrite) => boolean) {
  let found: LedgerWrite | undefined;
  for (const write of ledger) if (accept(write) && (!found || write.committedAtMs >= found.committedAtMs)) found = write;
  return found;
}

function kindFor(lost: HistoryVersion, overwriter: HistoryVersion, servers: ReadonlySet<string>): FindingKind {
  const lostServer = servers.has(lost.device);
  const overServer = servers.has(overwriter.device);
  if (lostServer && overServer) return "server_overwrote_server";
  if (lostServer) return "other_overwrote_server";
  if (overServer) return "server_overwrote_other";
  return "other_overwrote_other";
}

type RawAlert = { path: string; kind: FindingKind; lost: HistoryVersion; overwriter: HistoryVersion; adds: string[]; dels: string[] };

function overwrites(path: string, group: HistoryVersion[], bases: Map<number, HistoryVersion | null>, servers: ReadonlySet<string>, independent: boolean): RawAlert[] {
  const alerts: RawAlert[] = [];
  for (let i = 0; i < group.length; i++) {
    const v = group[i];
    if (!usable(v)) continue;
    const base = bases.get(v.uid) ?? null;
    const vCount = counts(linesOf(v));
    for (const u of group.slice(0, i)) {
      if (!usable(u) || (base && u.uid <= base.uid)) continue;
      const uBase = bases.get(u.uid) ?? null;
      const uCount = counts(linesOf(u));
      const bCount = counts(linesOf(uBase));
      const adds: string[] = [];
      const dels: string[] = [];
      for (const [line, n] of uCount) {
        if (n > (bCount.get(line) ?? 0) && line.trim() && !vCount.has(line)) adds.push(line);
      }
      for (const [line, n] of bCount) {
        if (n > (uCount.get(line) ?? 0) && line.trim() && (vCount.get(line) ?? 0) >= n) dels.push(line);
      }
      if (adds.length || dels.length) {
        alerts.push({ path, kind: independent ? "conflict_copy_overwritten" : kindFor(u, v, servers), lost: u, overwriter: v, adds, dels });
      }
    }
  }
  return alerts;
}

export function detectOverwrites(input: DetectionInput): Detection {
  const isManaged = managedMatcher(input.managedKeys);
  const stripText = (text: string | null) => (text === null ? null : splitLines(text).filter(line => !isManaged(line)).join("\n"));
  const strip = (v: HistoryVersion): HistoryVersion => ({ ...v, text: stripText(v.text) });
  const view: DetectionInput = {
    ...input,
    versions: input.versions.map(strip),
    conflictCopies: input.conflictCopies?.map(copy => ({ ...copy, versions: copy.versions.map(strip), localText: stripText(copy.localText) })),
    ledger: input.ledger.map(write => ({ ...write, beforeText: stripText(write.beforeText), afterText: stripText(write.afterText) })),
  };
  const original = new Map<number, HistoryVersion>();
  for (const v of input.versions) original.set(v.uid, v);
  for (const copy of input.conflictCopies ?? []) for (const v of copy.versions) original.set(v.uid, v);
  const detection = detectOn(view);
  const bases = new Map<number, HistoryVersion | null>();
  for (const [uid, base] of detection.bases) bases.set(uid, base ? original.get(base.uid) ?? base : null);
  return { ...detection, bases, head: detection.head ? original.get(detection.head.uid) : undefined };
}

function detectOn(input: DetectionInput): Detection {
  const group = [...input.versions].sort((a, b) => a.uid - b.uid);
  const head = group.length ? group[group.length - 1] : undefined;
  const bases = inferBases(group, input, false);
  const published = new Set<string>();
  for (const write of input.ledger) {
    if (group.some(v => v.sha256 === write.afterSha256 && input.serverDevices.has(v.device))) published.add(write.operationId);
  }
  // A note deleted or moved upstream is a deliberate act this check cannot judge.
  if (!head || !usable(head)) return { findings: [], head, bases, publishedOperations: published };

  const present = new Set(linesOf(head));
  const mainPresent = new Set(linesOf(head));
  const copies = input.conflictCopies ?? [];
  for (const copy of copies) {
    for (const line of splitLines(copy.localText ?? "")) present.add(line);
    const last = [...copy.versions].sort((a, b) => a.uid - b.uid).filter(usable).at(-1);
    for (const line of linesOf(last)) present.add(line);
  }

  const raw = overwrites(input.path, group, bases, input.serverDevices, false);
  for (const copy of copies) {
    const copyGroup = [...copy.versions].sort((a, b) => a.uid - b.uid);
    raw.push(...overwrites(copy.path, copyGroup, inferBases(copyGroup, input, true), input.serverDevices, true));
  }

  const findings = new Map<string, Finding>();
  for (const alert of raw) {
    const missing = alert.adds.filter(line => !present.has(line));
    const revived = alert.dels.filter(line => mainPresent.has(line));
    if (!missing.length && !revived.length) continue;
    const key = `${alert.path}\u0000${alert.lost.uid}\u0000${alert.overwriter.uid}`;
    findings.set(key, {
      kind: alert.kind, path: alert.path,
      lostUid: alert.lost.uid, lostDevice: alert.lost.device,
      overwriterUid: alert.overwriter.uid, overwriterDevice: alert.overwriter.device,
      ...(alert.kind === "other_overwrote_server" || alert.kind === "server_overwrote_server"
        ? { operationId: latestWrite(input.ledger, w => w.afterSha256 === alert.lost.sha256)?.operationId } : {}),
      missingLines: missing, revivedLines: revived,
    });
  }

  // A server write whose added lines reached no version at all never left the server.
  const seen = new Set<string>();
  for (const v of group) for (const line of linesOf(v)) seen.add(line);
  for (const copy of copies) for (const v of copy.versions) for (const line of linesOf(v)) seen.add(line);
  for (const write of input.ledger) {
    if (write.committedAtMs > input.unpublishedBeforeMs || write.beforeText === null || write.afterText === null) continue;
    const before = counts(splitLines(write.beforeText));
    const missing: string[] = [];
    for (const [line, n] of counts(splitLines(write.afterText))) {
      if (n > (before.get(line) ?? 0) && line.trim() && !seen.has(line) && !present.has(line)) missing.push(line);
    }
    if (missing.length) {
      findings.set(`never\u0000${write.operationId}`, {
        kind: "server_write_never_published", path: input.path, operationId: write.operationId,
        missingLines: missing, revivedLines: [],
      });
    }
  }
  return { findings: [...findings.values()], head, bases, publishedOperations: published };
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
 * Prepare a repair of the head: merge back every overwritten version (and every
 * unpublished server write) with the three-way rule. The proposal is data; it is
 * never written to the vault by this module.
 */
export function prepareRepair(input: DetectionInput, detection: Detection): RepairProposal | undefined {
  const { head, findings, bases } = detection;
  if (!head || head.text === null || !findings.length) return undefined;
  const byUid = new Map<number, HistoryVersion>();
  for (const v of input.versions) byUid.set(v.uid, v);
  for (const copy of input.conflictCopies ?? []) for (const v of copy.versions) byUid.set(v.uid, v);
  const isManaged = managedMatcher(input.managedKeys);
  let current = head.text;
  let unresolved = 0;
  let insertionRuleUsed = false;
  const apply = (base: string, theirs: string) => {
    const merged = merge3(current, alignManaged(base, current, isManaged), alignManaged(theirs, current, isManaged));
    current = merged.text;
    unresolved += merged.unresolved;
    insertionRuleUsed ||= merged.insertionRuleUsed;
  };
  const pairs = findings.filter(f => f.lostUid !== undefined).sort((a, b) => a.lostUid! - b.lostUid!);
  const done = new Set<number>();
  for (const finding of pairs) {
    const lost = byUid.get(finding.lostUid!);
    if (!lost?.text || done.has(lost.uid)) continue;
    done.add(lost.uid);
    if (finding.kind === "conflict_copy_overwritten") {
      apply("", lost.text);
      continue;
    }
    const candidates = [bases.get(lost.uid), bases.get(finding.overwriterUid!)].filter((b): b is HistoryVersion => !!b);
    const ancestor = candidates.sort((a, b) => a.uid - b.uid)[0];
    apply(ancestor?.text ?? "", lost.text);
  }
  for (const finding of findings) {
    if (finding.kind !== "server_write_never_published") continue;
    const write = input.ledger.find(w => w.operationId === finding.operationId);
    if (write && write.beforeText !== null && write.afterText !== null) apply(write.beforeText, write.afterText);
    else unresolved++;
  }
  return {
    path: input.path, headUid: head.uid, headSha256: head.sha256,
    status: unresolved ? "conflict" : "proposed", text: current, insertionRuleUsed, unresolved,
  };
}
