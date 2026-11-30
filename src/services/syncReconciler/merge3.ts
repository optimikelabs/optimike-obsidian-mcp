/**
 * Line-based three-way merge used to prepare (never apply) Sync repairs.
 *
 * The merge keeps every line that one side added when the other side did not
 * touch it. When both sides inserted lines at the same place (an empty or
 * shared base), it keeps both insertions. Any other overlapping change stays a
 * conflict, rendered with diff3 markers for a person to resolve.
 */

const MAX_LCS_CELLS = 4_000_000;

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
  if (n * m > MAX_LCS_CELLS) return undefined;
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  if (n > 0 && m > 0) {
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

function regions(ours: string[], base: string[], theirs: string[]): Region[] | undefined {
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
    else if (same(t, b) || same(o, t)) out.push({ kind: "stable", lines: o });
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
