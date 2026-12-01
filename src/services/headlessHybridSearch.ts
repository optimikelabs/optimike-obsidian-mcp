import { getQueryEmbedder } from "../adapters/embed/index.js";
import {
  readExternalSemanticGeneration, resolveExternalSemanticGeneration,
  type ExternalSemanticGeneration,
} from "./externalSemanticGeneration.js";
import { comparePaths } from "./rankedVaultSearch.js";
import { validQueryVector } from "./semanticSearchHealth.js";
import { smartTextHash } from "./smartEnvV3.js";

type Index = Awaited<ReturnType<typeof readExternalSemanticGeneration>>;
type Document = { path: string; content: string };
type Hit<T> = { document: T; matchCount: number; score: number | undefined };
export type HybridSearchProvenance =
  | { mode: "hybrid"; semanticStatus: "ready" | "partial"; generationId: string; staleNotes: number }
  | { mode: "lexical"; semanticStatus: "slow" | "unavailable" | "stale" | "empty"; reason: string };

type Fallback = Extract<HybridSearchProvenance, { mode: "lexical" }>;
const fallback = (semanticStatus: Fallback["semanticStatus"], reason: string): Fallback =>
  ({ mode: "lexical", semanticStatus, reason });

let loaded: { key: string; index: Index } | undefined;
type SemanticInput = { generation: ExternalSemanticGeneration; index: Index; vector: number[] };
let pending: Promise<SemanticInput | Fallback> | undefined;
const SEMANTIC_GRACE_MS = 150;

// Each lexical worker holds at most one generation and one in-flight embedding.
// The existing worker idle timeout releases both the index and provider heap.
export function beginHybridSearch(query: string) {
  const slow = () => fallback("slow", "The semantic index or query embedding is still loading.");
  if (pending) return { peek: slow, finish: async () => slow() };
  let result: SemanticInput | Fallback | undefined;
  const task = prepare(query).then(value => { result = value; return value; })
    .finally(() => { pending = undefined; });
  pending = task;
  return {
    peek: () => result ?? slow(),
    finish: async () => {
      if (result) return result;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          task, new Promise<Fallback>(resolve => { timer = setTimeout(() => resolve(slow()), SEMANTIC_GRACE_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function prepare(query: string): Promise<SemanticInput | Fallback> {
  const env = process.env;
  if ((env.ENABLE_QUERY_EMBEDDING ?? "true").toLowerCase() !== "true")
    return fallback("unavailable", "Semantic query embedding is disabled.");
  let generation: ExternalSemanticGeneration | undefined;
  try {
    generation = await resolveExternalSemanticGeneration();
    if (!generation) return fallback("unavailable", "No external semantic index is configured.");
    if (loaded?.key !== generation.cacheKey) {
      loaded = undefined;
      loaded = { key: generation.cacheKey, index: await readExternalSemanticGeneration(generation) };
    }
  } catch {
    loaded = undefined;
    return fallback("unavailable", "The external semantic generation failed validation.");
  }
  const { model } = generation.manifest;
  try {
    const selection = await getQueryEmbedder({
      vaultProvider: model.provider_key, vaultModel: model.model_key, dimension: model.dimensions,
      ollamaBaseUrl: env.OLLAMA_BASE_URL, openaiApiKey: env.OPENAI_API_KEY,
      openaiBaseUrl: env.OPENAI_BASE_URL,
      openaiDimensions: env.OPENAI_EMBEDDING_DIMENSIONS ? Number(env.OPENAI_EMBEDDING_DIMENSIONS) : undefined,
    });
    const vector = await selection.embed(query);
    if (!validQueryVector(vector, model.dimensions))
      return fallback("unavailable", "The query embedding is incompatible with the external generation.");
    return { generation, index: loaded.index, vector };
  } catch {
    return fallback("unavailable", "The configured semantic query encoder failed.");
  }
}

function cosine(query: readonly number[], queryNorm: number, vector: ArrayLike<number>, offset: number, norm: number) {
  let dot = 0;
  for (let i = 0; i < query.length; i++) dot += query[i]! * vector[offset + i]!;
  return norm ? dot / (queryNorm * norm) : 0;
}

// #246: distinct note and best-section lists and reciprocal
// rank fusion. The lexical worker's observed inventory is the only eligibility list.
export function fuseHybrid<T extends Document>(
  documents: T[], lexical: Hit<T>[], semantic: SemanticInput, checkStop: () => void,
): { hits: Hit<T>[]; provenance: HybridSearchProvenance } {
  const { index, vector, generation } = semantic;
  const visible = new Map(documents.map(doc => [doc.path, doc]));
  const verified = new Set<string>();
  const noteScores = new Map<string, number>();
  const sectionScores = new Map<string, number>();
  const queryNorm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  let staleNotes = 0;
  for (const item of index.notes) {
    checkStop();
    const document = visible.get(item.notePath);
    if (!document) continue;
    if (!item.readHash || smartTextHash(document.content) !== item.readHash) {
      staleNotes++;
      continue;
    }
    verified.add(item.notePath);
    const norm = Math.sqrt(item.vec.reduce((sum, value) => sum + value * value, 0));
    noteScores.set(item.notePath, cosine(vector, queryNorm, item.vec, 0, norm));
  }
  const blocks = index.blocks;
  let staleSections = 0;
  const linesByPath = new Map<string, string[]>();
  if (blocks) for (const [row, ref] of blocks.refs.entries()) {
    checkStop();
    if (!verified.has(ref.notePath)) continue;
    let lines = linesByPath.get(ref.notePath);
    if (!lines) {
      lines = visible.get(ref.notePath)!.content.split("\n");
      linesByPath.set(ref.notePath, lines);
    }
    if (ref.lineEnd > lines.length ||
        smartTextHash(lines.slice(ref.lineStart - 1, ref.lineEnd).join("\n")) !== ref.readHash) {
      staleSections++;
      continue;
    }
    const score = cosine(vector, queryNorm, blocks.vectors, row * blocks.dimensions, blocks.norms[row]!);
    if (score > (sectionScores.get(ref.notePath) ?? -Infinity)) sectionScores.set(ref.notePath, score);
  }
  if (!verified.size) return {
    hits: lexical,
    provenance: staleNotes
      ? fallback("stale", "Indexed content differs from the text observed for this search.")
      : fallback("empty", "The semantic generation has no candidates in the search scope."),
  };

  const scores = new Map<string, number>();
  const add = (path: string, rank: number) => scores.set(path, (scores.get(path) ?? 0) + 1 / (20 + rank + 1));
  lexical.forEach(({ document }, rank) => add(document.path, rank));
  for (const list of [noteScores, sectionScores]) {
    [...list].sort(([a, x], [b, y]) => y - x || comparePaths(a, b))
      .forEach(([path], rank) => add(path, rank));
  }
  const lexicalByPath = new Map(lexical.map(hit => [hit.document.path, hit]));
  const hits = [...scores].sort(([a, x], [b, y]) => y - x || comparePaths(a, b))
    .map(([path, score]) => ({
      document: visible.get(path)!, matchCount: lexicalByPath.get(path)?.matchCount ?? 0, score,
    }));
  return {
    hits,
    provenance: { mode: "hybrid", semanticStatus: staleNotes || staleSections || verified.size < documents.length ? "partial" : "ready",
      generationId: generation.id, staleNotes },
  };
}

export async function hybridGenerationStillCurrent(generation: ExternalSemanticGeneration): Promise<boolean> {
  try {
    return (await resolveExternalSemanticGeneration())?.cacheKey === generation.cacheKey;
  } catch {
    return false;
  }
}
