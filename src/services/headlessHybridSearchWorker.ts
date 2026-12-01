import { parentPort, type MessagePort } from "node:worker_threads";
import { getQueryEmbedder } from "../adapters/embed/index.js";
import {
  readExternalSemanticGeneration, resolveExternalSemanticGeneration, type SemanticGenerationObservation,
} from "./externalSemanticGeneration.js";
import { fallback, type SemanticInput, type SemanticReply } from "./headlessHybridSearch.js";
import { validQueryVector } from "./semanticSearchHealth.js";

export type SemanticJob = { query: string; scope: string; port: MessagePort };
type Index = Awaited<ReturnType<typeof readExternalSemanticGeneration>>;
let loaded: { generation: SemanticGenerationObservation; index: Index; norms: Float64Array } | undefined;
let rejected: { generation: SemanticGenerationObservation; retryAfter: number } | undefined;

const MAX_VECTOR_BYTES = 160 * 1024 * 1024;
const MAX_METADATA_BYTES = 48n * 1024n * 1024n;
const MAX_VECTOR_ROWS = 60_000;

function norm(vector: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]! ** 2;
  return Math.sqrt(sum);
}

function cosine(query: readonly number[], queryNorm: number, vector: ArrayLike<number>, offset: number, norm: number) {
  let dot = 0;
  for (let i = 0; i < query.length; i++) dot += query[i]! * vector[offset + i]!;
  return norm ? dot / (queryNorm * norm) : 0;
}

async function prepare(query: string, scope: string, port: MessagePort): Promise<SemanticReply> {
  const env = process.env;
  if ((env.ENABLE_QUERY_EMBEDDING ?? "true").toLowerCase() !== "true")
    return fallback("unavailable", "Semantic query embedding is disabled.");
  let generation;
  const invalid = () => fallback("unavailable", "The external semantic generation failed validation.");
  try {
    generation = await resolveExternalSemanticGeneration(loaded?.generation ?? rejected?.generation);
    if (!generation) {
      loaded = undefined;
      rejected = undefined;
      return fallback("unavailable", "No external semantic index is configured.");
    }
    if (rejected?.generation.cacheKey === generation.cacheKey && Date.now() < rejected.retryAfter) return invalid();
    rejected = undefined;
    if (loaded?.generation.cacheKey !== generation.cacheKey) {
      loaded = undefined;
      const { model, vectors } = generation.manifest;
      const rowCount = vectors.notes.count + vectors.sections.count;
      if (rowCount > MAX_VECTOR_ROWS || model.dimensions > 4096 ||
          rowCount * model.dimensions * 4 > MAX_VECTOR_BYTES ||
          generation.metadataBytes > MAX_METADATA_BYTES)
        return fallback("unavailable", "The external semantic generation exceeds the hybrid search memory budget.");
      port.postMessage("loading");
      const index = await readExternalSemanticGeneration(generation);
      const { id, directory, cacheKey, manifest, manifestDigest, manifestVersion } = generation;
      loaded = { generation: { id, directory, cacheKey, manifest, manifestDigest, manifestVersion },
        index, norms: Float64Array.from(index.notes, item => norm(item.vec)) };
    }
  } catch {
    loaded = undefined;
    // Give a lightweight, scoped retry time to observe the definitive
    // refusal. Transient I/O errors can be checked again after one second.
    rejected = generation && { generation, retryAfter: Date.now() + 1_000 };
    return invalid();
  }
  const { model } = generation.manifest;
  port.postMessage("encoding");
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
    const { index, norms } = loaded;
    const { blocks, sourceProofs } = index;
    const queryNorm = norm(vector);
    const notes: SemanticInput["notes"] = [];
    const sections: SemanticInput["sections"] = [];
    for (const [row, item] of index.notes.entries()) {
      if (scope && !item.notePath.startsWith(scope + "/")) continue;
      const proof = sourceProofs?.get(item.notePath);
      notes.push({
        path: item.notePath, readHash: item.readHash, sha256: proof?.sha256,
        imported: proof?.note.provenance === "sc-hash32",
        score: cosine(vector, queryNorm, item.vec, 0, norms[row]!),
      });
    }
    for (const [row, ref] of blocks.refs.entries()) {
      if (scope && !ref.notePath.startsWith(scope + "/")) continue;
      sections.push({
        path: ref.notePath, lineStart: ref.lineStart, lineEnd: ref.lineEnd, readHash: ref.readHash,
        imported: sourceProofs?.get(ref.notePath)?.blocks[ref.blockKey]?.provenance === "sc-hash32",
        score: cosine(vector, queryNorm, blocks.vectors, row * blocks.dimensions, blocks.norms[row]!),
      });
    }
    return { generation: loaded.generation, notes, sections };
  } catch {
    return fallback("unavailable", "The configured semantic query encoder failed.");
  }
}

parentPort!.on("message", async ({ query, scope, port }: SemanticJob) => {
  try {
    port.postMessage(await prepare(query, scope, port));
  } finally {
    port.close();
    parentPort!.postMessage("settled");
  }
});
