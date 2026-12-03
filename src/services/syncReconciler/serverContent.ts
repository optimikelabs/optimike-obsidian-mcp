/**
 * Places of the lines a governed server write inserted.
 *
 * A place is the gap between two neighbouring lines of the text the server
 * wrote, ignoring blank lines and copies of the inserted line itself. The
 * neighbours are widened (more lines above and below, then the file edges)
 * until they identify a single gap in the server's bytes: a repeated template
 * ("## Mardi / ### Matin" under every day) cannot match another day. The
 * expected count at a place is every occurrence the server's bytes hold
 * there, not only the ones it inserted: a copy already present cannot stand
 * in for a lost one.
 */
import { lcsPairs, splitLines } from "./merge3.js";

/** The file edges are explicit anchors. */
const BOF = "\u0000BOF";
const EOF = "\u0000EOF";
/** Anchors per side beyond which a place is reported as not verifiable. */
const MAX_CONTEXT = 64;

export type Place = {
  line: string;
  /** Anchors above, nearest first, ending with the file start when reached. */
  up: string[];
  /** Anchors below, nearest first, ending with the file end when reached. */
  down: string[];
  /** Anchors of one side alone that identify the place in the server's bytes (0: none). */
  upOnly: number;
  downOnly: number;
  /** False when even MAX_CONTEXT anchors per side do not identify a single gap. */
  unique: boolean;
};

/** A document entirely in CRLF, and a leading BOM, are encoding, not content (never line by line). */
export function normalizeText(text: string): string;
export function normalizeText(text: string | null): string | null;
export function normalizeText(text: string | null): string | null {
  if (text === null) return null;
  // Only a leading byte order mark, and CRLF only when the whole document uses it: a CR or a U+FEFF elsewhere, or CRLF
  // lines in an LF document, are bytes of the content.
  const body = text.replace(/^\uFEFF/u, "");
  return /\r\n/u.test(body) && !/(^|[^\r])\n/u.test(body) ? body.replace(/\r\n/gu, "\n") : body;
}

type Skeleton = {
  /** Anchor lines with the edges: gap g lies between full[g] and full[g + 1]. */
  full: string[];
  /** Line index of each anchor (-1 and the line count for the edges). */
  fullIdx: number[];
  /** Occurrences of the line in each gap. */
  gaps: number[];
  /** Line index right after each gap's last occurrence (or its upper anchor): where to insert. */
  ends: number[];
  /** Gap of each line index holding the line. */
  gapOfIndex: Map<number, number>;
};

const cache = new Map<string, { lines: string[]; byLine: Map<string, Skeleton> }>();

function entry(text: string) {
  let e = cache.get(text);
  if (!e) {
    if (cache.size > 256) cache.clear();
    e = { lines: splitLines(text), byLine: new Map() };
    cache.set(text, e);
  }
  return e;
}

/** Lines of `text`, split once per text. */
export function linesOf(text: string): string[] {
  return entry(text).lines;
}

function skeleton(text: string, line: string): Skeleton {
  const e = entry(text);
  const hit = e.byLine.get(line);
  if (hit) return hit;
  const full = [BOF];
  const fullIdx = [-1];
  const gaps = [0];
  const ends = [0];
  const gapOfIndex = new Map<number, number>();
  e.lines.forEach((l, i) => {
    if (!l.trim()) return;
    if (l === line) {
      gaps[gaps.length - 1]++;
      ends[ends.length - 1] = i + 1;
      gapOfIndex.set(i, gaps.length - 1);
      return;
    }
    full.push(l);
    fullIdx.push(i);
    gaps.push(0);
    ends.push(i + 1);
  });
  full.push(EOF);
  fullIdx.push(e.lines.length);
  const sk = { full, fullIdx, gaps, ends, gapOfIndex };
  e.byLine.set(line, sk);
  return sk;
}

/**
 * A place followed from text to text: the line indices of its two neighbours (-1 for the file start,
 * the line count for the file end), and the heading it sits under. Its occurrences are the copies of
 * the line between the neighbours, still under that heading.
 */
export type Anchored = { line: string; up: number; down: number; heading: string | null };

const isHeading = (l: string) => /^#{1,6}\s/u.test(l);

/** The nearest heading above line `index`, or null. */
function headingAbove(lines: readonly string[], index: number): string | null {
  for (let i = index - 1; i >= 0; i--) if (isHeading(lines[i])) return lines[i];
  return null;
}

export function anchorsOfGap(text: string, line: string, gap: number): Anchored {
  const sk = skeleton(text, line);
  const up = sk.fullIdx[gap];
  return { line, up, down: sk.fullIdx[gap + 1], heading: headingAbove(linesOf(text), up + 1) };
}

/** Occurrences between the neighbours; a merge that moved one under another heading does not count. */
export function anchoredCount(text: string, a: Anchored): number {
  const lines = linesOf(text);
  let n = 0;
  for (let i = a.up + 1; i < a.down; i++) if (lines[i] === a.line && headingAbove(lines, i) === a.heading) n++;
  return n;
}

const pairCache = new Map<string, Map<string, Map<number, number> | null>>();

function alignment(from: string, to: string): Map<number, number> | null {
  let byTo = pairCache.get(from);
  if (!byTo) {
    if (pairCache.size > 128) pairCache.clear();
    byTo = new Map();
    pairCache.set(from, byTo);
  }
  if (byTo.has(to)) return byTo.get(to)!;
  const pairs = lcsPairs(linesOf(from), linesOf(to));
  const map = pairs ? new Map(pairs) : null;
  byTo.set(to, map);
  return map;
}

const isAnchor = (l: string, line: string) => Boolean(l.trim()) && l !== line;

/**
 * The same place in `to`, by aligning `from` with `to` line by line: each neighbour that kept its line
 * stays a neighbour. When one neighbour changed, the run right after (or before) the other is the place;
 * when both changed, the place is found again by its neighbours in the server's bytes (`fallback`).
 */
export function mapAnchored(from: string, to: string, a: Anchored, fallback: Place): Anchored | undefined {
  const fromLines = linesOf(from);
  const toLines = linesOf(to);
  const map = alignment(from, to);
  const up = a.up < 0 ? -1 : map?.get(a.up);
  const down = a.down >= fromLines.length ? toLines.length : map?.get(a.down);
  if (up !== undefined && down !== undefined && up < down) return { line: a.line, up, down, heading: a.heading };
  if (up !== undefined) {
    let d = up + 1;
    while (d < toLines.length && !isAnchor(toLines[d], a.line)) d++;
    return { line: a.line, up, down: d, heading: a.heading };
  }
  if (down !== undefined) {
    let u = down - 1;
    while (u >= 0 && !isAnchor(toLines[u], a.line)) u--;
    return { line: a.line, up: u, down, heading: a.heading };
  }
  if (!fallback.unique) return undefined;
  const found = lookup(to, fallback);
  if (!found.gaps.length) return undefined;
  const g = found.gaps.reduce((best, x) => (found.sk.gaps[x] < found.sk.gaps[best] ? x : best), found.gaps[0]);
  return { ...anchorsOfGap(to, a.line, g), heading: a.heading };
}

const upAt = (sk: Skeleton, g: number, j: number) => (g - j >= 0 ? sk.full[g - j] : undefined);
const downAt = (sk: Skeleton, g: number, j: number) => (g + 1 + j < sk.full.length ? sk.full[g + 1 + j] : undefined);

function matching(sk: Skeleton, up: readonly string[], down: readonly string[]): number[] {
  const out: number[] = [];
  for (let g = 0; g < sk.gaps.length; g++) {
    if (up.every((a, j) => upAt(sk, g, j) === a) && down.every((a, j) => downAt(sk, g, j) === a)) out.push(g);
  }
  return out;
}

/** The place of the line at `index` in `text`, with the fewest anchors that identify it. */
export function placeAt(text: string, index: number): Place {
  const line = linesOf(text)[index];
  return placeOfGap(text, line, skeleton(text, line).gapOfIndex.get(index) ?? 0);
}

/** The place of a followed position in `text`. */
export function placeOfAnchored(text: string, a: Anchored): Place {
  const sk = skeleton(text, a.line);
  const last = sk.fullIdx.findIndex(i => i >= a.down) - 1;
  let g = Math.max(0, last);
  // A later write may insert other lines inside the anchors' range (its own line right under this one): the range then
  // spans several gaps, and the line's gap is the last of them that holds it, not merely the last one.
  if (!sk.gaps[g]) {
    for (let c = last - 1; c >= 0 && sk.fullIdx[c] >= a.up; c--) if (sk.gaps[c] > 0) { g = c; break; }
  }
  return placeOfGap(text, a.line, g);
}

function placeOfGap(text: string, line: string, g: number): Place {
  const sk = skeleton(text, line);
  const up: string[] = [];
  const down: string[] = [];
  let candidates = sk.gaps.map((_, i) => i);
  let upOnly = 0;
  let downOnly = 0;
  let upCandidates = candidates;
  let downCandidates = candidates;
  let unique = false;
  for (let k = 0; k < MAX_CONTEXT; k++) {
    // Once the place is unique, a side that does not identify it alone keeps growing until it does (or ends): a change
    // on the other side (a person adding a line right next to it) still finds the place by this side. Without it, a
    // place under a repeated line (several copies of a previous write) is lost as soon as its lower neighbour changes.
    const wantUp = !unique || !upOnly, wantDown = !unique || !downOnly;
    if (!wantUp && !wantDown) break;
    const a = wantUp ? upAt(sk, g, k) : undefined;
    const b = wantDown ? downAt(sk, g, k) : undefined;
    if (a === undefined && b === undefined) break;
    if (a !== undefined) {
      up.push(a);
      upCandidates = upCandidates.filter(c => upAt(sk, c, k) === a);
      if (!upOnly && upCandidates.length === 1) upOnly = up.length;
    }
    if (b !== undefined) {
      down.push(b);
      downCandidates = downCandidates.filter(c => downAt(sk, c, k) === b);
      if (!downOnly && downCandidates.length === 1) downOnly = down.length;
    }
    if (!unique) {
      candidates = candidates.filter(c => (a === undefined || upAt(sk, c, k) === a) && (b === undefined || downAt(sk, c, k) === b));
      if (candidates.length === 1) unique = true;
    }
  }
  return { line, up, down, upOnly, downOnly, unique: unique || candidates.length === 1 };
}

function lookup(text: string, place: Place): { gaps: number[]; sk: Skeleton; exact: boolean; side?: number[][] } {
  const sk = skeleton(text, place.line);
  const exact = matching(sk, place.up, place.down);
  if (exact.length) return { gaps: exact, sk, exact: true };
  const side: number[][] = [];
  if (place.upOnly) side.push(matching(sk, place.up.slice(0, place.upOnly), []));
  if (place.downOnly) side.push(matching(sk, [], place.down.slice(0, place.downOnly)));
  return { gaps: side.flat(), sk, exact: false, side: side.filter(s => s.length) };
}

/**
 * Occurrences of the line at its place in `text`; undefined when the place is gone. Several matching
 * gaps count the smallest. When the neighbours changed, the run right after the upper anchors or right
 * before the lower ones counts (the larger of the two: a person may insert lines next to it).
 * With `consecutive`, count the largest run across a split place instead of adding the runs.
 */
export function placeCount(text: string, place: Place, { consecutive = false } = {}): number | undefined {
  const found = lookup(text, place);
  if (found.exact) return Math.min(...found.gaps.map(g => found.sk.gaps[g]));
  // Lines inserted between the two neighbours split the place: when both are still there, in order,
  // every occurrence between them counts.
  if (place.upOnly && place.downOnly) {
    const ups = matching(found.sk, place.up.slice(0, place.upOnly), []);
    const downs = matching(found.sk, [], place.down.slice(0, place.downOnly));
    if (ups.length === 1 && downs.length === 1 && ups[0] <= downs[0]) {
      let n = 0;
      for (let g = ups[0]; g <= downs[0]; g++) {
        const copies = found.sk.gaps[g];
        n = consecutive ? Math.max(n, copies) : n + copies;
      }
      return n;
    }
  }
  if (!found.side?.length) return undefined;
  return Math.max(...found.side.map(gs => Math.min(...gs.map(g => found.sk.gaps[g]))));
}

/** Whether the exact neighbours of the place are still in `text`. */
export function placeIntact(text: string, place: Place): boolean {
  return lookup(text, place).exact;
}

/** Line index where an occurrence of the place belongs in `text`; undefined when the place is gone. */
export function insertionIndex(text: string, place: Place): number | undefined {
  const found = lookup(text, place);
  if (!found.gaps.length) return undefined;
  return found.sk.ends[found.gaps[0]];
}

export type InsertedPlace = { place: Place; gap: number; anchors: Anchored; inserted: number; held: number };

/**
 * Places where one governed write inserted content lines, with the number it inserted there and the
 * number its result holds there. Undefined when the two texts are too different to align.
 */
export function insertedPlaces(beforeText: string, afterText: string,
  isContent: (line: string, index: number, lines: readonly string[]) => boolean): InsertedPlace[] | undefined {
  const after = linesOf(afterText);
  const map = alignment(beforeText, afterText);
  if (!map) return undefined;
  const kept = new Set(map.values());
  const out: InsertedPlace[] = [];
  after.forEach((line, index) => {
    if (kept.has(index) || !isContent(line, index, after)) return;
    const gap = skeleton(afterText, line).gapOfIndex.get(index) ?? 0;
    const same = out.find(p => p.place.line === line && p.gap === gap);
    if (same) { same.inserted++; return; }
    out.push({ place: placeAt(afterText, index), gap, anchors: anchorsOfGap(afterText, line, gap), inserted: 1, held: skeleton(afterText, line).gaps[gap] });
  });
  return out;
}

/** Whether `place` (found in `text`) designates gap `gap` of that text for its line. */
export function samePlace(text: string, place: Place, line: string, gap: number): boolean {
  return place.line === line && matching(skeleton(text, line), place.up, place.down).includes(gap);
}

/** Occurrences of the line anywhere in `text`. */
export function totalCount(text: string, line: string): number {
  return skeleton(text, line).gaps.reduce((a, b) => a + b, 0);
}

export type MissingOccurrence = { line: string; place: Place; count: number; need: number; writeId: string };
