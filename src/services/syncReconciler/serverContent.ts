/**
 * Tracks every line occurrence a governed server write inserted, at its place.
 *
 * A count by section or a presence test lets the same text written by a person
 * hide a lost server line. Each inserted occurrence is anchored instead by the
 * nearest lines above and below it in the bytes the server wrote (ignoring
 * blank lines and copies of the same text). It is still there when the target
 * text holds that line between the same anchors.
 */
import { lcsPairs, splitLines } from "./merge3.js";

export type Occurrence = { line: string; prev: string | null; next: string | null; writeId: string };

/** CRLF and a leading BOM are encoding, not content. */
export function normalizeText(text: string): string;
export function normalizeText(text: string | null): string | null;
export function normalizeText(text: string | null): string | null {
  return text === null ? null : text.replace(/^﻿/u, "").replace(/\r\n/gu, "\n");
}

function anchors(lines: readonly string[], index: number, line: string) {
  let prev: string | null = null;
  for (let i = index - 1; i >= 0; i--) if (lines[i].trim() && lines[i] !== line) { prev = lines[i]; break; }
  let next: string | null = null;
  for (let i = index + 1; i < lines.length; i++) if (lines[i].trim() && lines[i] !== line) { next = lines[i]; break; }
  return { prev, next };
}

/**
 * Occurrences the server inserted and never removed itself, replaying its writes
 * in order. A removal by a later governed write releases the matching occurrence.
 */
export function ownedOccurrences(writes: ReadonlyArray<{ operationId: string; beforeText: string; afterText: string }>,
  isContent: (line: string) => boolean): Occurrence[] {
  const owned: Occurrence[] = [];
  for (const write of writes) {
    const before = splitLines(write.beforeText);
    const after = splitLines(write.afterText);
    const pairs = lcsPairs(before, after);
    if (!pairs) continue;
    const keptBefore = new Set(pairs.map(([b]) => b));
    const keptAfter = new Set(pairs.map(([, a]) => a));
    before.forEach((line, index) => {
      if (keptBefore.has(index) || !isContent(line)) return;
      const slot = anchors(before, index, line);
      let at = owned.findIndex(o => o.line === line && o.prev === slot.prev && o.next === slot.next);
      if (at < 0) at = owned.findIndex(o => o.line === line);
      if (at >= 0) owned.splice(at, 1);
    });
    after.forEach((line, index) => {
      if (keptAfter.has(index) || !isContent(line)) return;
      owned.push({ line, ...anchors(after, index, line), writeId: write.operationId });
    });
  }
  return owned;
}

/** Occurrences of `line` between the anchors in `text`; undefined when the anchors are not there. */
export function slotCount(text: string, occurrence: Pick<Occurrence, "line" | "prev" | "next">): number | undefined {
  const lines = splitLines(text);
  const starts = occurrence.prev === null ? [-1] : lines.flatMap((l, i) => (l === occurrence.prev ? [i] : []));
  let best: number | undefined;
  for (const start of starts) {
    let count = 0;
    let closed = occurrence.next === null;
    for (let i = start + 1; i < lines.length; i++) {
      if (occurrence.next !== null && lines[i] === occurrence.next) { closed = true; break; }
      if (lines[i] === occurrence.line) count++;
    }
    if (closed) best = Math.max(best ?? 0, count);
  }
  if (best !== undefined) return best;
  // One neighbour changed: count the run of the line right after the upper anchor or right before
  // the lower one. Only when neither anchor is left is the place unknown.
  const run = (from: number, step: number) => {
    let count = 0;
    for (let i = from; i >= 0 && i < lines.length; i += step) {
      if (!lines[i].trim()) continue;
      if (lines[i] !== occurrence.line) break;
      count++;
    }
    return count;
  };
  const after = occurrence.prev === null ? [] : lines.flatMap((l, i) => (l === occurrence.prev ? [run(i + 1, 1)] : []));
  const before = occurrence.next === null ? [] : lines.flatMap((l, i) => (l === occurrence.next ? [run(i - 1, -1)] : []));
  if (!after.length && !before.length) return undefined;
  return Math.max(0, ...after, ...before);
}

export type MissingOccurrence = Occurrence & { count: number; need: number };

/**
 * Owned occurrences no target holds at their place. When `strict`, a target
 * without the anchors never counts (another note of the folder must be a
 * renamed copy of this one to hold the line).
 */
export function missingOccurrences(owned: readonly Occurrence[], targets: readonly string[], strict = false): MissingOccurrence[] {
  const groups = new Map<string, Occurrence[]>();
  for (const o of owned) {
    const key = `${o.line}\u0000${o.prev}\u0000${o.next}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const textCounts = targets.map(text => {
    const c = new Map<string, number>();
    for (const line of splitLines(text)) c.set(line, (c.get(line) ?? 0) + 1);
    return c;
  });
  const out: MissingOccurrence[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    const need = group.length;
    let have = 0;
    targets.forEach((text, i) => {
      // Anchors gone (a person rewrote the surroundings): fall back to the count in the whole text.
      const anywhere = textCounts[i].get(first.line) ?? 0;
      const slot = slotCount(text, first);
      if (slot !== undefined) have = Math.max(have, Math.min(slot, need));
      else if (!strict) have = Math.max(have, Math.min(anywhere, need));
    });
    if (have < need) out.push({ ...first, count: need - have, need });
  }
  return out;
}
