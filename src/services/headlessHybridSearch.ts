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

export type SemanticInput = {
  generation: SemanticGenerationObservation;
  notes: { path: string; readHash?: string; sha256?: string; imported?: boolean; score: number }[];
  sections: { path: string; lineStart: number; lineEnd: number; readHash: string;
    imported?: boolean; score: number }[];
};
export type SemanticReply = SemanticInput | Fallback;
const SEMANTIC_GRACE_MS = 150;
const TOP_K = 100;
const CANDIDATE_DEPTH = Math.min(100, Math.max(60, 3 * TOP_K));
const observedHashes = new WeakMap<Document, string>();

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
  return {
    finish: async () => {
      if (result) return result;
      // Waiting for an index load would penalize every cold lexical fallback.
      if (phase === "loading") return waiting();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          task, ...(phase === "preparing" ? [loading] : []), new Promise<Fallback>(resolve => { timer = setTimeout(() => resolve(waiting()), SEMANTIC_GRACE_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => port.close(),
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

// #246: reciprocal rank fusion of the lexical list and one dense list (best of note and section).
// A fixed top_k keeps the order and total stable across pagination requests.
export function fuseHybrid<T extends Document>(
  documents: T[], lexical: Hit<T>[], semantic: SemanticInput, checkStop: () => void,
): { hits: Hit<T>[]; provenance: HybridSearchProvenance } {
  const { notes, sections, generation } = semantic;
  const visible = new Map(documents.map(doc => [doc.path, doc]));
  const noteScores = new Map<string, number>();
  const sectionScores = new Map<string, number>();
  let approximate = false;
  let staleNotes = 0;
  for (const item of notes) {
    checkStop();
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
  }
  let staleSections = 0;
  const linesByPath = new Map<string, string[]>();
  for (const ref of sections) {
    checkStop();
    if (!noteScores.has(ref.path)) continue;
    let lines = linesByPath.get(ref.path);
    if (!lines) {
      lines = visible.get(ref.path)!.content.split("\n");
      linesByPath.set(ref.path, lines);
    }
    if (ref.lineEnd > lines.length ||
        smartTextHash(lines.slice(ref.lineStart - 1, ref.lineEnd).join("\n")) !== ref.readHash) {
      staleSections++;
      continue;
    }
    approximate ||= ref.imported === true;
    if (ref.score > (sectionScores.get(ref.path) ?? -Infinity)) sectionScores.set(ref.path, ref.score);
  }
  if (!noteScores.size) return {
    hits: lexical,
    provenance: staleNotes
      ? fallback("stale", "Indexed content differs from the text observed for this search.")
      : fallback("empty", "The semantic generation has no candidates in the search scope."),
  };

  // One vote per signal family. The note line and its best section are two views of the same
  // dense signal: a note ranks by the better of the two, so dense agreement no longer outvotes lexical.
  const scores = new Map<string, number>();
  const add = (path: string, rank: number) => scores.set(path, (scores.get(path) ?? 0) + 1 / (20 + rank + 1));
  lexical.slice(0, CANDIDATE_DEPTH).forEach(({ document }, rank) => add(document.path, rank));
  [...noteScores].map(([path, score]) => [path, Math.max(score, sectionScores.get(path) ?? -Infinity)] as const)
    .sort(([a, x], [b, y]) => y - x || comparePaths(a, b)).slice(0, CANDIDATE_DEPTH)
    .forEach(([path], rank) => add(path, rank));
  const lexicalByPath = new Map(lexical.map(hit => [hit.document.path, hit]));
  const hits = [...scores].sort(([a, x], [b, y]) => y - x || comparePaths(a, b)).slice(0, TOP_K)
    .map(([path, score]) => ({
      document: visible.get(path)!, matchCount: lexicalByPath.get(path)?.matchCount ?? 0, score,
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
