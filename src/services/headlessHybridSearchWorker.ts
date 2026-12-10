import path from "node:path";
import { parentPort, type MessagePort } from "node:worker_threads";
import { createBitNetQueryEncoder } from "../adapters/embed/bitnet.js";
import { getQueryEmbedder } from "../adapters/embed/index.js";
import { createTransformersQueryEncoder } from "../adapters/embed/transformers.js";
import { SemanticQueryEncoderError, verifyExternalSemanticQueryEncoder } from "./externalSemanticQueryEncoder.js";
import type { SemanticEncoderProfile } from "./semanticEncoderProfile.js";
import {
  fitsSemanticGenerationBudget, readExternalSemanticGeneration, resolveExternalSemanticGeneration, semanticGenerationChanged,
  type SemanticGenerationObservation,
} from "./externalSemanticGeneration.js";
import { coverageRefusal, fallback, type Fallback, type SemanticInput, type SemanticReply } from "./headlessHybridSearch.js";
import { validQueryVector } from "./semanticSearchHealth.js";

export type SemanticJob = { query: string; scope: string; port: MessagePort; rejected?: string };
export type SemanticFailure = { reason: string; cacheKey?: string; retry?: true; fallback?: Fallback };
export type SemanticWorkerMessage = "encoding" | { failure?: SemanticFailure } | { restart: SemanticJob };
type Index = Awaited<ReturnType<typeof readExternalSemanticGeneration>>;
let loaded: { generation: SemanticGenerationObservation; index: Index; norms: Float64Array } | undefined;
let observed: SemanticGenerationObservation | undefined;
// A query encoder, once used, stays resident in this heap. Reading another
// generation's manifest or index next to it can exceed the heap limit and
// abort the whole process, so a fresh worker observes and loads it instead.
let encoderUsed = false;
const restart = Symbol("restart");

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

async function prepare({ query, scope, port, rejected }: SemanticJob): Promise<SemanticInput | SemanticFailure | typeof restart> {
  const env = process.env;
  if ((env.ENABLE_QUERY_EMBEDDING ?? "true").toLowerCase() !== "true")
    return { reason: "Semantic query embedding is disabled.", retry: true };
  let generation;
  try {
    if (encoderUsed && await semanticGenerationChanged(observed)) return restart;
    generation = await resolveExternalSemanticGeneration(observed);
    if (!generation) {
      loaded = undefined;
      observed = undefined;
      return { reason: "No external semantic index is configured." };
    }
    const { id, directory, cacheKey, manifest, manifestDigest, manifestVersion } = generation;
    if (env.MCP_SHADOW_INTERNAL_WORKER === "1" && process.permission &&
        !process.permission.has("fs.write") && (!env.MCP_SHADOW_MODEL_ROOT ||
          !["transformers", "xenova"].includes(manifest.model.provider_key))) {
      return { reason: "The shadow worker requires an offline Transformers model." };
    }
    observed = { id, directory, cacheKey, manifest, manifestDigest, manifestVersion };
    if (loaded?.generation.cacheKey !== generation.cacheKey) {
      loaded = undefined;
      if (!fitsSemanticGenerationBudget(generation))
        return { reason: "The external semantic generation exceeds the hybrid search memory budget.", cacheKey };
      if (rejected === cacheKey) {
        return { reason: "The external semantic generation failed validation.", cacheKey };
      }
      if (encoderUsed) return restart;
      port.postMessage("loading");
      const index = await readExternalSemanticGeneration(generation);
      loaded = { generation: observed,
        index, norms: Float64Array.from(index.notes, item => norm(item.vec)) };
    }
  } catch (error) {
    loaded = undefined;
    const refusal = coverageRefusal(error);
    if (refusal) return { reason: refusal.reason, fallback: refusal };
    return { reason: "The external semantic generation failed validation.", cacheKey: generation?.cacheKey };
  }
  const { model } = generation.manifest;
  parentPort!.postMessage("encoding" satisfies SemanticWorkerMessage);
  port.postMessage("encoding");
  encoderUsed = true;
  try {
    const sealed = generation.manifest.encoderProfile;
    const vector = sealed === undefined ? await (await getQueryEmbedder({
      vaultProvider: model.provider_key, vaultModel: model.model_key, dimension: model.dimensions,
      ollamaBaseUrl: env.OLLAMA_BASE_URL, openaiApiKey: env.OPENAI_API_KEY,
      openaiBaseUrl: env.OPENAI_BASE_URL,
      openaiDimensions: env.OPENAI_EMBEDDING_DIMENSIONS ? Number(env.OPENAI_EMBEDDING_DIMENSIONS) : undefined,
    })).embed(query) : await (await sealedQueryEncoder(sealed, model.model_key))(query);
    if (!validQueryVector(vector, model.dimensions))
      return { reason: "The query embedding is incompatible with the external generation.", retry: true };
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
  } catch (error) {
    return { reason: error instanceof SemanticQueryEncoderError
      ? `The semantic query encoder was refused (${error.reasonCode}${
        error.message === error.reasonCode ? "" : ": " + error.message}).`
      : "The configured semantic query encoder failed.", retry: true };
  }
}

// A sealed generation accepts only a query encoder that declares the same
// profile. A local model is verified once per directory and profile.
const verifiedLocal = new Map<string, Promise<(query: string) => Promise<number[]>>>();
function sealedQueryEncoder(profile: SemanticEncoderProfile | null, model: string) {
  const env = process.env;
  if (profile?.provider !== "transformers") {
    return verifyExternalSemanticQueryEncoder(profile ?? undefined, profile && env.OLLAMA_BASE_URL
      ? createBitNetQueryEncoder(env.OLLAMA_BASE_URL, model, { revision: profile.revision }) : undefined);
  }
  const directory = env.TRANSFORMERS_MODEL_DIR;
  if (!directory || !path.isAbsolute(directory))
    return Promise.reject(new SemanticQueryEncoderError("query_encoder_profile_unknown"));
  const key = JSON.stringify([directory, profile]);
  let verified = verifiedLocal.get(key);
  if (!verified) {
    verified = verifyExternalSemanticQueryEncoder(profile, createTransformersQueryEncoder(directory, model));
    verifiedLocal.set(key, verified);
    verified.catch(() => verifiedLocal.delete(key));
  }
  return verified;
}

parentPort!.on("message", async (job: SemanticJob) => {
  const { port } = job;
  try {
    const outcome = await prepare(job);
    if (outcome === restart) {
      parentPort!.postMessage({ restart: job } satisfies SemanticWorkerMessage, [port]);
      return;
    }
    const failure = "reason" in outcome ? outcome : undefined;
    // The lexical request may already have closed its port. The supervisor
    // needs the outcome even after the caller received its lexical fallback.
    parentPort!.postMessage({ failure } satisfies SemanticWorkerMessage);
    port.postMessage(("reason" in outcome ? outcome.fallback ?? fallback("unavailable", outcome.reason) : outcome) satisfies SemanticReply);
  } finally {
    port.close();
  }
});
