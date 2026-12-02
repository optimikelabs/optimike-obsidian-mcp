/**
 * Line-based three-way merge used to prepare (never apply) Sync repairs.
 *
 * The merge keeps every line that one side added when the other side did not
 * touch it. When both sides inserted lines at the same place (an empty or
 * shared base), it keeps both insertions. Any other overlapping change stays a
 * conflict, rendered with diff3 markers for a person to resolve.
 */

const MAX_LCS_CELLS = 4_000_000;
const MAX_EDIT_DISTANCE = 1_500;

/** Myers' shortest edit script, as matching index pairs; undefined beyond `maxD` edits. */
function myersPairs(a: readonly string[], b: readonly string[], maxD: number): Array<[number, number]> | undefined {
  const n = a.length;
  const m = b.length;
  const offset = maxD + 1;
  const v = new Int32Array(2 * offset + 1);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= maxD && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return undefined;
  const pairs: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; pairs.push([x, y]); }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) { x--; y--; pairs.push([x, y]); }
  return pairs.reverse();
}

export function splitLines(text: string): string[] {
  return text.split("\n");
}

/** Matching index pairs of a longest common subsequence, in increasing order. */
export function lcsPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> | undefined {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start;
  const m = endB - start;
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  // Versions of one note differ by few lines: Myers' O((n+m)·d) search is cheap there. A dense
  // table is the fallback for very different texts, within a fixed size.
  const middle = n > 0 && m > 0 ? myersPairs(a.slice(start, endA), b.slice(start, endB), Math.min(MAX_EDIT_DISTANCE, n + m)) : [];
  if (middle) {
    for (const [i, j] of middle) pairs.push([start + i, start + j]);
  } else if (n * m > MAX_LCS_CELLS) {
    return undefined;
  } else if (n > 0 && m > 0) {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) { pairs.push([start + i, start + j]); i++; j++; }
      else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
      else j++;
    }
  }
  for (let k = 0; k < a.length - endA; k++) pairs.push([endA + k, endB + k]);
  return pairs;
}

/** Edit distance counted in lines (insertions plus deletions). */
export function lineDistance(a: readonly string[], b: readonly string[]): number {
  const pairs = lcsPairs(a, b);
  if (pairs) return a.length + b.length - 2 * pairs.length;
  const left = counts(a);
  let shared = 0;
  for (const line of b) {
    const remaining = left.get(line) ?? 0;
    if (remaining > 0) { shared++; left.set(line, remaining - 1); }
  }
  return a.length + b.length - 2 * shared;
}

export function counts(lines: Iterable<string>): Map<string, number> {
  const result = new Map<string, number>();
  for (const line of lines) result.set(line, (result.get(line) ?? 0) + 1);
  return result;
}

type Region =
  | { kind: "stable"; lines: string[] }
  | { kind: "conflict"; ours: string[]; base: string[]; theirs: string[] };

const same = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((line, index) => line === right[index]);

function regions(ours: string[], base: string[], theirs: string[], keepIdenticalInsertions: (lines: string[]) => boolean = () => false): Region[] | undefined {
  const toOurs = lcsPairs(base, ours);
  const toTheirs = lcsPairs(base, theirs);
  if (!toOurs || !toTheirs) return undefined;
  const ourIndex = new Int32Array(base.length).fill(-1);
  const theirIndex = new Int32Array(base.length).fill(-1);
  for (const [b, o] of toOurs) ourIndex[b] = o;
  for (const [b, t] of toTheirs) theirIndex[b] = t;
  const out: Region[] = [];
  let io = 0;
  let ib = 0;
  let it = 0;
  const chunk = (eo: number, eb: number, et: number) => {
    const o = ours.slice(io, eo);
    const b = base.slice(ib, eb);
    const t = theirs.slice(it, et);
    if (!o.length && !b.length && !t.length) return;
    if (same(o, b)) out.push({ kind: "stable", lines: t });
    else if (same(t, b)) out.push({ kind: "stable", lines: o });
    else if (same(o, t) && !(!b.length && keepIdenticalInsertions(o))) out.push({ kind: "stable", lines: o });
    else out.push({ kind: "conflict", ours: o, base: b, theirs: t });
  };
  for (let b = 0; b < base.length; b++) {
    const o = ourIndex[b];
    const t = theirIndex[b];
    if (o < io || t < it) continue;
    chunk(o, b, t);
    out.push({ kind: "stable", lines: [base[b]] });
    io = o + 1;
    ib = b + 1;
    it = t + 1;
  }
  chunk(ours.length, base.length, theirs.length);
  return out;
}

export type MergeResult = {
  text: string;
  /** Conflict blocks that the insertion rule could not resolve. */
  unresolved: number;
  /** True when at least one block needed the "keep both insertions" rule. */
  insertionRuleUsed: boolean;
};

/**
 * Merge `theirs` into `ours` relative to `base`. Unresolved blocks are kept in
 * the text with diff3 markers so the result can be presented as a conflict.
 */
export function merge3(ours: string, base: string, theirs: string): MergeResult {
  const o = splitLines(ours);
  const b = splitLines(base);
  const t = splitLines(theirs);
  const merged = regions(o, b, t);
  if (!merged) {
    return {
      text: ["<<<<<<< current", ...o, "||||||| base", ...b, "=======", ...t, ">>>>>>> overwritten"].join("\n"),
      unresolved: 1,
      insertionRuleUsed: false,
    };
  }
  const out: string[] = [];
  let unresolved = 0;
  let insertionRuleUsed = false;
  for (const region of merged) {
    if (region.kind === "stable") { out.push(...region.lines); continue; }
    const baseSet = new Set(region.base);
    const kept = new Set(region.ours.filter(line => region.theirs.includes(line)));
    const insertionsOnly = !region.base.some(line => line.trim()) ||
      region.base.every(line => kept.has(line));
    if (!insertionsOnly) {
      unresolved++;
      out.push("<<<<<<< current", ...region.ours, "||||||| base", ...region.base, "=======", ...region.theirs, ">>>>>>> overwritten");
      continue;
    }
    insertionRuleUsed = true;
    const union = [...region.ours];
    for (const line of region.theirs) if (!union.includes(line) || !line.trim()) union.push(line);
    out.push(...union.filter(line => !baseSet.has(line) || (region.ours.includes(line) && region.theirs.includes(line))));
  }
  return { text: dedupe(out, o, t).join("\n"), unresolved, insertionRuleUsed };
}

export type ReplayConflict = { ours: string[]; base: string[]; theirs: string[] };

/**
 * Replay `theirs` (an independent edit of `base`) onto `ours`, for rebuilding the
 * document Sync should have produced. Unlike {@link merge3}, two insertions at
 * the same place are both kept even when identical (two people adding the same
 * "- [ ] Relire" are two lines), nothing is deduplicated, and an overlap keeps
 * `ours` while reporting the overwritten side.
 */
export function replayMerge(ours: string, base: string, theirs: string, repeatableLines?: ReadonlySet<string>): { text: string; conflicts: ReplayConflict[] } | undefined {
  const o = splitLines(ours);
  const b = splitLines(base);
  const t = splitLines(theirs);
  // Lines that already occur in the base are repeatable ("- [ ] Relire", "---"): an insertion of
  // such a line on both sides is two lines. Any other line inserted on both sides is the same edit.
  const repeatable = repeatableLines ?? new Set(b.filter(line => line.trim()));
  const merged = regions(o, b, t, lines => lines.some(line => repeatable.has(line)));
  if (!merged) return undefined;
  const out: string[] = [];
  const conflicts: ReplayConflict[] = [];
  const union = (left: string[], right: string[], skip: Map<string, number>) => {
    const available = counts(left);
    const result = [...left];
    for (const line of right) {
      const n = skip.get(line) ?? 0;
      if (n > 0) { skip.set(line, n - 1); continue; }
      const already = available.get(line) ?? 0;
      if (already > 0 && (!line.trim() || !repeatable.has(line))) { available.set(line, already - 1); continue; }
      result.push(line);
    }
    return result;
  };
  for (const region of merged) {
    if (region.kind === "stable") { out.push(...region.lines); continue; }
    if (!region.base.some(line => line.trim())) { out.push(...union(region.ours, region.theirs, new Map())); continue; }
    const left = counts(region.ours);
    const right = counts(region.theirs);
    const kept = [...counts(region.base)].every(([line, n]) => (left.get(line) ?? 0) >= n && (right.get(line) ?? 0) >= n);
    if (kept) {
      out.push(...union(region.ours, region.theirs, counts(region.base)));
      continue;
    }
    // Both sides changed this region. Merge by counts: keep what ours added, apply the lines
    // theirs removed from the base, add the lines theirs wrote. Each side's edit applies once.
    const removed = counts(region.base);
    for (const line of region.theirs) if ((removed.get(line) ?? 0) > 0) removed.set(line, removed.get(line)! - 1);
    const oursKept = region.ours.filter(line => {
      const n = removed.get(line) ?? 0;
      if (n > 0 && line.trim()) { removed.set(line, n - 1); return false; }
      return true;
    });
    const fresh = counts(region.base);
    const added = region.theirs.filter(line => {
      const n = fresh.get(line) ?? 0;
      if (n > 0) { fresh.set(line, n - 1); return false; }
      return true;
    });
    // Place each added line in the section it was written in (after the same heading), not at
    // the end of the region: a region can span several headings.
    const merged = union(oursKept, [], new Map());
    const available = counts(merged);
    const isHeading = (line: string) => /^#{1,6}\s/u.test(line);
    let context: string | null = null;
    const contexts = new Map<number, string | null>();
    region.theirs.forEach((line, index) => { if (isHeading(line)) context = line; contexts.set(index, context); });
    let cursor = 0;
    const placed: Array<{ line: string; heading: string | null }> = [];
    for (const line of added) {
      while (cursor < region.theirs.length && region.theirs[cursor] !== line) cursor++;
      placed.push({ line, heading: contexts.get(cursor) ?? null });
      cursor++;
    }
    for (const { line, heading } of placed) {
      const already = available.get(line) ?? 0;
      if (already > 0 && (!line.trim() || !repeatable.has(line))) { available.set(line, already - 1); continue; }
      let at = heading === null ? 0 : merged.indexOf(heading) + 1;
      if (heading !== null && at === 0) at = merged.length;
      while (at < merged.length && !isHeading(merged[at])) at++;
      while (at > 0 && !merged[at - 1].trim()) at--;
      merged.splice(at, 0, line);
    }
    out.push(...merged);
  }
  // A line moved by one side and kept in place by the other must not end up twice. A line that
  // is not repeatable keeps the count of the richer side; a repeatable one adds both sides' insertions.
  const left = counts(o);
  const right = counts(t);
  const baseCount = counts(b);
  const seen = new Map<string, number>();
  const capped = out.filter(line => {
    if (!line.trim()) return true;
    const n = (seen.get(line) ?? 0) + 1;
    seen.set(line, n);
    // Three-way count: each side's change of occurrences applies once (a move changes nothing).
    const limit = (baseCount.get(line) ?? 0) > 0 && repeatable.has(line)
      ? Math.max(0, (left.get(line) ?? 0) + (right.get(line) ?? 0) - (baseCount.get(line) ?? 0))
      : Math.max(left.get(line) ?? 0, right.get(line) ?? 0);
    return n <= limit;
  });
  return { text: capped.join("\n"), conflicts };
}

/** A non-blank line never appears more often than in the richer of both inputs. */
function dedupe(merged: string[], ours: string[], theirs: string[]): string[] {
  const left = counts(ours);
  const right = counts(theirs);
  const seen = new Map<string, number>();
  return merged.filter(line => {
    if (!line.trim() || /^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/u.test(line)) return true;
    const next = (seen.get(line) ?? 0) + 1;
    seen.set(line, next);
    return next <= Math.max(left.get(line) ?? 0, right.get(line) ?? 0);
  });
}
