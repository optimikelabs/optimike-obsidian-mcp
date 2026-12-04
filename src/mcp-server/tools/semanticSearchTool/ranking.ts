import { normalizeVaultPathIdentity } from "../../../services/vaultPathIdentity.js";

/**
 * Smart Connections block sub-keys chain headings with `#` (`##A#B`) and mark
 * content blocks under a heading `#{n}`. Best effort: a heading whose text
 * contains `#` is split; `block_key` stays the exact identifier.
 */
export function headingPath(blockKey: string): string[] {
  return blockKey
    .split("#")
    .map((segment) => segment.trim())
    .filter((segment) => segment && !/^\{\d+\}$/u.test(segment));
}

/** A folder matches whole path segments: "A" covers "A/x.md", not "AB/x.md". */
function inFolder(notePath: string, folder: string): boolean {
  const prefix = normalizeVaultPathIdentity(folder.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, ""));
  return !prefix || normalizeVaultPathIdentity(notePath).startsWith(prefix + "/");
}

export function matchesFilters(
  input: { folders?: string[]; tags?: string[] },
  notePath: string,
  tags: readonly string[] | undefined,
): boolean {
  const folderOk =
    !input.folders || input.folders.some((folder) => inFolder(notePath, folder));
  const tagsOk =
    !input.tags || (tags ?? []).some((tag) => input.tags?.includes(tag));
  return folderOk && tagsOk;
}

// Above this many ranks, sorting every score is cheaper than inserting.
function insertRankedTopK<T>(
  ranked: Array<{ item: T; score: number }>,
  candidate: { item: T; score: number },
  limit: number,
): void {
  if (ranked.length >= limit && candidate.score <= ranked[ranked.length - 1]!.score)
    return;
  const insertAt = ranked.findIndex((entry) => candidate.score > entry.score);
  if (insertAt === -1) {
    if (ranked.length < limit) {
      ranked.push(candidate);
    }
    return;
  }

  ranked.splice(insertAt, 0, candidate);
  if (ranked.length > limit) {
    ranked.pop();
  }
}

const INSERTION_RANK_LIMIT = 256;

/** The best `limit` entries, ties kept in input order. */
export function bestRanked<T>(
  scored: Array<{ item: T; score: number }>,
  limit: number,
): Array<{ item: T; score: number }> {
  if (limit > INSERTION_RANK_LIMIT || limit >= scored.length)
    return [...scored].sort((left, right) => right.score - left.score).slice(0, limit);
  const ranked: Array<{ item: T; score: number }> = [];
  for (const candidate of scored) insertRankedTopK(ranked, candidate, limit);
  return ranked;
}

// Rank notes and sections together (notes win exact ties). Check candidates
// in score order and backfill withheld results from lower ranks.
export async function collectRanked<N, S>(
  notes: Array<{ item: N; score: number }>,
  sections: Array<{ item: S; score: number }>,
  top_k: number,
  authorized: (candidate: { kind: "note"; item: N; score: number } |
    { kind: "section"; item: S; score: number }) => Promise<boolean>,
) {
  type Candidate = { kind: "note"; item: N; score: number } | { kind: "section"; item: S; score: number };
  // One list, best score first: notes and sections share the query model.
  const rankCandidates = (limit: number): Candidate[] =>
    [
      ...bestRanked(notes, limit).map((entry) => ({ kind: "note" as const, ...entry })),
      ...bestRanked(sections, limit).map((entry) => ({ kind: "section" as const, ...entry })),
    ]
      .sort((left, right) => right.score - left.score)
      .slice(0, limit);
  const topK = Math.floor(top_k);
  let merged: Candidate[] = [];
  let excludedResults = 0;
  for (let limit = topK; ; limit *= 4) {
    const candidates = rankCandidates(limit);
    merged = [];
    excludedResults = 0;
    for (let next = 0; next < candidates.length && merged.length < topK; ) {
      const batch = candidates.slice(next, next + topK - merged.length);
      next += batch.length;
      const allowed = await Promise.all(batch.map(authorized));
      batch.forEach((entry, index) => {
        if (allowed[index]) merged.push(entry);
        else excludedResults += 1;
      });
    }
    if (merged.length >= topK || candidates.length < limit) break;
  }
  return { merged, excludedResults };
}
