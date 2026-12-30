import { createHash } from "node:crypto";
import type { MessagePort } from "node:worker_threads";
import { resolveExternalSemanticGeneration, semanticCoverage, type SemanticGenerationObservation } from "./externalSemanticGeneration.js";
import { comparePaths } from "./rankedVaultSearch.js";
import { SemanticGenerationError, type SemanticCoverage } from "./semanticGenerationError.js";
import { smartTextHash } from "./smartEnvV3.js";

type Document = { path: string; content: string };
type Hit<T> = { document: T; matchCount: number; score: number | undefined };
export type HybridSearchProvenance =
  | { mode: "hybrid"; semanticStatus: "ready" | "partial"; generationId: string;
      generationBuiltAt: string; generationAgeSeconds: number; coverage: SemanticCoverage; staleNotes: number;
      freshness: "sha256" | "approximate"; reason?: string; lexicalTotal: number; lexicalTruncated: boolean }
  | { mode: "lexical"; semanticStatus: "slow" | "unavailable" | "stale" | "empty"; reason: string;
      reasonCode?: "semantic_coverage_insufficient"; coverage?: SemanticCoverage;
      generationId?: string; generationBuiltAt?: string; generationAgeSeconds?: number };

export type Fallback = Extract<HybridSearchProvenance, { mode: "lexical" }>;
export const fallback = (semanticStatus: Fallback["semanticStatus"], reason: string): Fallback =>
  ({ mode: "lexical", semanticStatus, reason });

// Only this refusal is typed: its numbers come from the manifest and the policy.
export function coverageRefusal(error: unknown): Fallback | undefined {
  if (!(error instanceof SemanticGenerationError) || error.reasonCode !== "semantic_coverage_insufficient" ||
      !error.coverage || !error.generation) return;
  const { indexedNotes, candidateNotes, minCoveragePercent } = error.coverage;
  const { id, builtAt } = error.generation;
  return { ...fallback("unavailable", `The external semantic generation ${id} indexes ${indexedNotes} of ${candidateNotes} candidate notes, below the ${minCoveragePercent}% minimum.`),
    reasonCode: error.reasonCode, coverage: error.coverage, generationId: id, generationBuiltAt: builtAt };
}
const ageSeconds = (builtAt: string) => Math.max(0, Math.floor((Date.now() - Date.parse(builtAt)) / 1000));

export type SemanticStaticMeta = {
  cacheKey: string;
  notePaths: string[];
  noteReadHashes: (string | undefined)[];
  noteSha256s: (string | undefined)[];
  noteImported: Uint8Array;
  secNoteIdx: Uint32Array;
  secLineStarts: Uint32Array;
  secLineEnds: Uint32Array;
  secReadHashes: string[];
  secImported: Uint8Array;
};
export type CompactSemanticInput = {
  generation: SemanticGenerationObservation;
  scope: string;
  meta?: SemanticStaticMeta;
  noteScores: Float64Array;
  sectionScores: Float64Array;
};
export type SemanticInput = {
  generation: SemanticGenerationObservation;
  notes: { path: string; readHash?: string; sha256?: string; imported?: boolean; score: number }[];
  sections: { path: string; lineStart: number; lineEnd: number; readHash: string;
    imported?: boolean; score: number }[];
};
export type AnySemanticInput = SemanticInput | CompactSemanticInput;
export type SemanticReply = AnySemanticInput | Fallback;
const SEMANTIC_GRACE_MS = 150;
const TOP_K = 100;
const CANDIDATE_DEPTH = Math.min(100, Math.max(60, 3 * TOP_K));
const observedHashes = new WeakMap<Document, string>();

type NoteSectionHashes = {
  lineCount: number;
  hashes: Map<number, string>;
  // Counted in cachedSectionHashes while the entry belongs to sectionHashesBySha.
  counted: boolean;
};
// Line-range hashes are kept for the generation being fused only: its sections
// are the only ranges a search verifies, and a new generation starts empty.
// Within it, at most MAX_CACHED_SECTION_DOCS note texts keyed by SHA-256 and
// MAX_CACHED_SECTION_HASHES ranges in all (about 8 MiB at most), and at most
// MAX_CACHED_HASHES_PER_NOTE ranges for one observed 32-bit note. Past a bound
// a range is hashed without being cached, so a large vault keeps a stable
// cached part instead of evicting what the next search needs.
const MAX_CACHED_SECTION_DOCS = 16_000;
const MAX_CACHED_SECTION_HASHES = 131_072;
const MAX_CACHED_HASHES_PER_NOTE = 4_096;
const sectionHashesBySha = new Map<string, NoteSectionHashes>();
let sectionHashesByDoc = new WeakMap<Document, NoteSectionHashes>();
let cachedSectionHashes = 0;
let sectionHashGeneration: string | undefined;
let cachedStaticMeta: SemanticStaticMeta | undefined;

function keepSectionHashesFor(generationKey: string): void {
  if (sectionHashGeneration === generationKey) return;
  for (const entry of sectionHashesBySha.values()) entry.counted = false;
  sectionHashesBySha.clear();
  sectionHashesByDoc = new WeakMap();
  cachedSectionHashes = 0;
  sectionHashGeneration = generationKey;
}

// Cached note texts and line ranges keyed by SHA-256, for tests and diagnostics.
export function sectionHashCacheStats(): { notes: number; ranges: number } {
  return { notes: sectionHashesBySha.size, ranges: cachedSectionHashes };
}

export function copyObservedSha256(from: Document, to: Document): void {
  const digest = observedHashes.get(from);
  if (digest) observedHashes.set(to, digest);
}

// The generation whose static metadata this worker holds. The supervisor sends
// it with the next job so the semantic worker can omit that metadata.
export function cachedSemanticMetaKey(): string | undefined {
  return cachedStaticMeta?.cacheKey;
}

export function getSectionCache(document: Document, docSha?: string): NoteSectionHashes {
  if (docSha !== undefined) {
    let entry = sectionHashesBySha.get(docSha);
    if (!entry) {
      if (sectionHashesBySha.size >= MAX_CACHED_SECTION_DOCS) {
        const [oldestSha, oldest] = sectionHashesBySha.entries().next().value!;
        sectionHashesBySha.delete(oldestSha);
        cachedSectionHashes -= oldest.hashes.size;
        oldest.counted = false;
      }
      entry = { lineCount: -1, hashes: new Map(), counted: true };
      sectionHashesBySha.set(docSha, entry);
    }
    return entry;
  }
  let entry = sectionHashesByDoc.get(document);
  if (!entry) {
    entry = { lineCount: -1, hashes: new Map(), counted: false };
    sectionHashesByDoc.set(document, entry);
  }
  return entry;
}

// The hash of a line range depends only on the note text. `entry` belongs to
// that exact text (its SHA-256, or the observed document object), so a cached
// hash can never describe another version of the note.
const LINE_KEY_SPAN = 1_048_576;
export function verifySectionHashWithEntry(
  document: Document,
  entry: NoteSectionHashes,
  lineStart: number,
  lineEnd: number,
  expectedReadHash: string,
  linesByPath: Map<string, string[]>,
): boolean {
  if (entry.lineCount !== -1 && lineEnd > entry.lineCount) return false;
  // Integer bounds keep the numeric key injective: one key, one line range.
  const key = Number.isSafeInteger(lineStart) && lineStart >= 0 && lineStart <= 0xffffffff &&
    Number.isSafeInteger(lineEnd) && lineEnd >= 0 && lineEnd < LINE_KEY_SPAN
    ? lineStart * LINE_KEY_SPAN + lineEnd : undefined;
  const cached = key === undefined ? undefined : entry.hashes.get(key);
  if (cached !== undefined) return cached === expectedReadHash;
  let lines = linesByPath.get(document.path);
  if (!lines) {
    lines = document.content.split("\n");
    linesByPath.set(document.path, lines);
    entry.lineCount = lines.length;
  }
  if (lineEnd > lines.length) return false;
  const actual = smartTextHash(lines.slice(lineStart - 1, lineEnd).join("\n"));
  if (key !== undefined && entry.hashes.size < MAX_CACHED_HASHES_PER_NOTE &&
      (!entry.counted || cachedSectionHashes < MAX_CACHED_SECTION_HASHES)) {
    entry.hashes.set(key, actual);
    if (entry.counted) cachedSectionHashes++;
  }
  return actual === expectedReadHash;
}

// Equal to [...list].sort(score desc, path asc).slice(0, k), without sorting the whole list.
export function topKFromMap(list: Map<string, number>, k: number): [string, number][] {
  if (list.size <= k) {
    return [...list].sort(([a, x], [b, y]) => y - x || comparePaths(a, b));
  }
  const top: [string, number][] = [];
  let minScore = -Infinity;
  let minPath = "";
  for (const [docPath, score] of list) {
    if (top.length === k && (score < minScore || (score === minScore && comparePaths(docPath, minPath) >= 0))) {
      continue;
    }
    // Binary search insertion position (descending score, ascending path)
    let lo = 0;
    let hi = top.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const [mp, ms] = top[mid]!;
      if (score > ms || (score === ms && comparePaths(docPath, mp) < 0)) hi = mid;
      else lo = mid + 1;
    }
    if (top.length < k) {
      top.splice(lo, 0, [docPath, score]);
      if (top.length === k) {
        [minPath, minScore] = top[k - 1]!;
      }
    } else if (lo < k) {
      top.splice(lo, 0, [docPath, score]);
      top.pop();
      [minPath, minScore] = top[k - 1]!;
    }
  }
  return top;
}

// The age is measured when the reply is returned, including a remembered refusal.
const aged = (reply: SemanticReply): SemanticReply => "mode" in reply && reply.generationBuiltAt
  ? { ...reply, generationAgeSeconds: ageSeconds(reply.generationBuiltAt) } : reply;
export function beginHybridSearch(port?: MessagePort, previousFailure?: Fallback) {
  const search = beginSearch(port, previousFailure);
  return { ...search, finish: async () => aged(await search.finish()) };
}
function beginSearch(port?: MessagePort, previousFailure?: Fallback) {
  const waiting = () => previousFailure ?? fallback("slow", "The semantic index or query embedding is still loading.");
  if (!port) return {
    finish: async () => waiting(),
    close: () => {},
  };
  let phase: "preparing" | "loading" | "encoding" = "preparing";
  let signalLoading: (reply: Fallback) => void;
  const loading = new Promise<Fallback>(resolve => { signalLoading = resolve; });
  let result: SemanticReply | undefined;
  const task = new Promise<SemanticReply>(resolve => {
    const settle = (reply: SemanticReply) => { result ??= reply; resolve(result); };
    port.on("message", (message: SemanticReply | "loading" | "encoding") => {
      if (message === "loading" || message === "encoding") {
        phase = message;
        if (phase === "loading") signalLoading(waiting());
      } else settle(message);
    });
    port.once("close", () => settle(fallback("unavailable", "The semantic search worker stopped.")));
  });
  // One grace per request, armed once: a search that scans again after a vault change does not wait for the encoder again.
  let grace: Promise<Fallback> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    finish: async () => {
      if (result) return result;
      // Waiting for an index load would penalize every cold lexical fallback.
      if (phase === "loading") return waiting();
      grace ??= new Promise<Fallback>(resolve => { timer = setTimeout(() => resolve(waiting()), SEMANTIC_GRACE_MS); });
      return Promise.race([task, ...(phase === "preparing" ? [loading] : []), grace]);
    },
    close: () => {
      clearTimeout(timer);
      port.close();
    },
  };
}

function observedSha256(document: Document): string {
  let digest = observedHashes.get(document);
  if (!digest) {
    // The disk reader rejects invalid UTF-8 and preserves the BOM. Encoding
    // this observation as UTF-8 recovers the original bytes, including CRLF.
    digest = createHash("sha256").update(document.content, "utf8").digest("hex");
    observedHashes.set(document, digest);
  }
  return digest;
}

// #246: distinct note and best-section lists and reciprocal rank fusion.
// A fixed top_k keeps the order and total stable across pagination requests.
export function fuseHybrid<T extends Document>(
  documents: T[], lexical: Hit<T>[], semantic: AnySemanticInput, checkStop: () => void,
): { hits: Hit<T>[]; provenance: HybridSearchProvenance } {
  const { generation } = semantic;
  const visible = new Map<string, T>();
  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i]!;
    visible.set(doc.path, doc);
  }
  const noteScores = new Map<string, number>();
  const sectionScores = new Map<string, number>();
  let approximate = false;
  let staleNotes = 0;
  let staleSections = 0;
  const linesByPath = new Map<string, string[]>();
  keepSectionHashesFor(generation.cacheKey);

  if ("noteScores" in semantic) {
    if (semantic.meta) cachedStaticMeta = semantic.meta;
    const meta = cachedStaticMeta;
    // Scores are positional: they apply only to the metadata of the same generation and shape.
    if (!meta || meta.cacheKey !== generation.cacheKey ||
        meta.notePaths.length !== semantic.noteScores.length ||
        meta.secNoteIdx.length !== semantic.sectionScores.length) {
      return {
        hits: lexical,
        provenance: fallback("stale", "The external semantic generation metadata is unavailable."),
      };
    }
    const { notePaths, noteReadHashes, noteSha256s, noteImported,
      secNoteIdx, secLineStarts, secLineEnds, secReadHashes, secImported } = meta;
    const nNotes = notePaths.length;
    const noteDocs = new Array<T | undefined>(nNotes);
    const noteShas = new Array<string | undefined>(nNotes);
    const rawNoteScores = semantic.noteScores;
    for (let i = 0; i < nNotes; i++) {
      if ((i & 255) === 0) checkStop();
      const score = rawNoteScores[i]!;
      if (Number.isNaN(score)) continue;
      const p = notePaths[i]!;
      const document = visible.get(p);
      if (!document) continue;
      const sha = noteSha256s[i];
      const matches = sha !== undefined
        ? observedSha256(document) === sha
        : Boolean(noteReadHashes[i] && smartTextHash(document.content) === noteReadHashes[i]);
      if (!matches) {
        staleNotes++;
        continue;
      }
      approximate ||= !sha || noteImported[i] === 1;
      noteScores.set(p, score);
      noteDocs[i] = document;
      noteShas[i] = sha;
    }
    const rawSecScores = semantic.sectionScores;
    const bestSec = new Float64Array(nNotes);
    bestSec.fill(-Infinity);
    const hasSec = new Uint8Array(nNotes);
    const nSecs = secNoteIdx.length;
    let lastNi = -1;
    let lastDoc: T | undefined;
    let lastEntry: NoteSectionHashes | undefined;
    for (let s = 0; s < nSecs; s++) {
      if ((s & 255) === 0) checkStop();
      const score = rawSecScores[s]!;
      if (Number.isNaN(score)) continue;
      const ni = secNoteIdx[s]!;
      if (ni !== lastNi) {
        lastNi = ni;
        lastDoc = noteDocs[ni];
        lastEntry = lastDoc ? getSectionCache(lastDoc, noteShas[ni]) : undefined;
      }
      if (!lastDoc || !lastEntry) continue;
      if (!verifySectionHashWithEntry(lastDoc, lastEntry, secLineStarts[s]!, secLineEnds[s]!, secReadHashes[s]!, linesByPath)) {
        staleSections++;
        continue;
      }
      approximate ||= secImported[s] === 1;
      if (score > bestSec[ni]!) {
        bestSec[ni] = score;
        hasSec[ni] = 1;
      }
    }
    for (let i = 0; i < nNotes; i++) {
      if (hasSec[i]) sectionScores.set(notePaths[i]!, bestSec[i]!);
    }
  } else {
    const { notes, sections } = semantic;
    const verifiedNoteSha = new Map<string, string | undefined>();
    for (let i = 0; i < notes.length; i++) {
      if ((i & 255) === 0) checkStop();
      const item = notes[i]!;
      const document = visible.get(item.path);
      if (!document) continue;
      const matches = item.sha256 !== undefined
        ? observedSha256(document) === item.sha256
        : item.readHash && smartTextHash(document.content) === item.readHash;
      if (!matches) {
        staleNotes++;
        continue;
      }
      approximate ||= !item.sha256 || item.imported === true;
      noteScores.set(item.path, item.score);
      verifiedNoteSha.set(item.path, item.sha256);
    }
    let lastPath = "";
    let lastValid = false;
    let lastDoc: T | undefined;
    let lastEntry: NoteSectionHashes | undefined;
    let lastBestScore = -Infinity;
    for (let i = 0; i < sections.length; i++) {
      if ((i & 255) === 0) checkStop();
      const ref = sections[i]!;
      if (ref.path !== lastPath) {
        if (lastValid && lastBestScore > -Infinity) sectionScores.set(lastPath, lastBestScore);
        lastPath = ref.path;
        lastValid = noteScores.has(lastPath);
        if (lastValid) {
          lastDoc = visible.get(lastPath)!;
          lastEntry = getSectionCache(lastDoc, verifiedNoteSha.get(lastPath));
          lastBestScore = sectionScores.get(lastPath) ?? -Infinity;
        } else {
          lastDoc = undefined;
          lastEntry = undefined;
          lastBestScore = -Infinity;
        }
      }
      if (!lastValid || !lastDoc || !lastEntry) continue;
      if (!verifySectionHashWithEntry(lastDoc, lastEntry, ref.lineStart, ref.lineEnd, ref.readHash, linesByPath)) {
        staleSections++;
        continue;
      }
      approximate ||= ref.imported === true;
      if (ref.score > lastBestScore) lastBestScore = ref.score;
    }
    if (lastValid && lastBestScore > -Infinity) sectionScores.set(lastPath, lastBestScore);
  }

  if (!noteScores.size) return {
    hits: lexical,
    provenance: staleNotes
      ? fallback("stale", "Indexed content differs from the text observed for this search.")
      : fallback("empty", "The semantic generation has no candidates in the search scope."),
  };

  const scores = new Map<string, number>();
  const add = (docPath: string, rank: number) => scores.set(docPath, (scores.get(docPath) ?? 0) + 1 / (20 + rank + 1));
  const lexLimit = Math.min(lexical.length, CANDIDATE_DEPTH);
  for (let rank = 0; rank < lexLimit; rank++) add(lexical[rank]!.document.path, rank);
  for (const list of [noteScores, sectionScores]) {
    const top = topKFromMap(list, CANDIDATE_DEPTH);
    for (let rank = 0; rank < top.length; rank++) add(top[rank]![0], rank);
  }
  const lexicalByPath = new Map<string, Hit<T>>();
  for (let i = 0; i < lexical.length; i++) {
    const hit = lexical[i]!;
    lexicalByPath.set(hit.document.path, hit);
  }
  const topHits = topKFromMap(scores, TOP_K);
  const hits = topHits.map(([docPath, score]) => ({
    document: visible.get(docPath)!, matchCount: lexicalByPath.get(docPath)?.matchCount ?? 0, score,
  }));
  const reason = approximate ? "Some semantic vectors are verified only by the 32-bit Smart Connections hash."
    : staleNotes || staleSections ? "Some indexed notes or sections differ from the observed text."
    : noteScores.size < documents.length ? "The generation does not cover all notes in this search."
    : !sectionScores.size ? "The generation has no verified sections in this search."
    : undefined;
  const returned = new Set(hits.map(hit => hit.document.path));
  return {
    hits,
    provenance: { mode: "hybrid", semanticStatus: reason ? "partial" : "ready",
      generationId: generation.id, generationBuiltAt: generation.manifest.builtAt,
      generationAgeSeconds: ageSeconds(generation.manifest.builtAt),
      coverage: semanticCoverage(generation.manifest), staleNotes, freshness: approximate ? "approximate" : "sha256",
      lexicalTotal: lexical.length, lexicalTruncated: lexical.some(({ document }) => !returned.has(document.path)),
      ...(reason && { reason }) },
  };
}

export async function hybridGenerationStillCurrent(generation: SemanticInput["generation"]): Promise<boolean> {
  try {
    return (await resolveExternalSemanticGeneration(generation))?.cacheKey === generation.cacheKey;
  } catch {
    return false;
  }
}
