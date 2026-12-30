import path from "node:path";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { createBitNetQueryEncoder } from "../adapters/embed/bitnet.js";
import { getQueryEmbedder } from "../adapters/embed/index.js";
import { createTransformersQueryEncoder } from "../adapters/embed/transformers.js";
import { SemanticQueryEncoderError, verifyExternalSemanticQueryEncoder } from "./externalSemanticQueryEncoder.js";
import type { SemanticEncoderProfile } from "./semanticEncoderProfile.js";
import {
  fitsSemanticGenerationBudget, readExternalSemanticGeneration, resolveExternalSemanticGeneration, semanticGenerationChanged,
  type SemanticGenerationObservation,
} from "./externalSemanticGeneration.js";
import { coverageRefusal, fallback, type CompactSemanticInput, type Fallback, type SemanticReply, type SemanticStaticMeta } from "./headlessHybridSearch.js";
import { SemanticPhase } from "./headlessSearchQuery.js";
import { validQueryVector } from "./semanticSearchHealth.js";

export type SemanticJob = { query: string; scope: string; port: MessagePort; rejected?: string; knownGenerationKey?: string };
export type SemanticWorkerData = { phase: Int32Array };
export type SemanticFailure = { reason: string; cacheKey?: string; retry?: true; fallback?: Fallback };
export type SemanticWorkerMessage = "encoding" | { failure?: SemanticFailure } | { restart: SemanticJob };
type Index = Awaited<ReturnType<typeof readExternalSemanticGeneration>>;
// Only what scoring reads stays resident: the validated proofs, note entries and
// section references of the index are dropped once the compact metadata exists.
type LoadedGeneration = {
  generation: SemanticGenerationObservation;
  dims: number;
  noteVectors: Float32Array[];
  norms: Float64Array;
  sectionVectors: Index["blocks"]["vectors"];
  sectionNorms: Index["blocks"]["norms"];
  staticMeta: SemanticStaticMeta;
};
let loaded: LoadedGeneration | undefined;
let observed: SemanticGenerationObservation | undefined;
// A query encoder, once used, stays resident in this heap. Reading another
// generation's manifest or index next to it can exceed the heap limit and
// abort the whole process, so a fresh worker observes and loads it instead.
let encoderUsed = false;
const restart = Symbol("restart");
const { phase } = workerData as SemanticWorkerData;

function norm(vector: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]! ** 2;
  return Math.sqrt(sum);
}

function cosine(query: readonly number[], queryNorm: number, vector: Float32Array, offset: number, n: number) {
  let dot = 0;
  const len = query.length;
  for (let i = 0; i < len; i++) dot += query[i]! * vector[offset + i]!;
  return n ? dot / (queryNorm * n) : 0;
}

function buildLoadedGeneration(generation: SemanticGenerationObservation, index: Index): LoadedGeneration {
  const { blocks, sourceProofs } = index;
  const dims = blocks.dimensions;
  const nNotes = index.notes.length;
  // The compact reader already returns views of one packed buffer: keep them, never copy.
  const noteVectors = new Array<Float32Array>(nNotes);
  const norms = new Float64Array(nNotes);
  const notePaths = new Array<string>(nNotes);
  const noteReadHashes = new Array<string | undefined>(nNotes);
  const noteSha256s = new Array<string | undefined>(nNotes);
  const noteImported = new Uint8Array(nNotes);
  const noteIndexByPath = new Map<string, number>();

  for (let row = 0; row < nNotes; row++) {
    const item = index.notes[row]!;
    noteVectors[row] = item.vec instanceof Float32Array ? item.vec : Float32Array.from(item.vec);
    norms[row] = norm(item.vec);
    notePaths[row] = item.notePath;
    noteReadHashes[row] = item.readHash;
    const proof = sourceProofs?.get(item.notePath);
    noteSha256s[row] = proof?.sha256;
    noteImported[row] = proof?.note.provenance === "sc-hash32" ? 1 : 0;
    noteIndexByPath.set(item.notePath, row);
  }

  const nSecs = blocks.refs.length;
  const secNoteIdx = new Uint32Array(nSecs);
  const secLineStarts = new Uint32Array(nSecs);
  const secLineEnds = new Uint32Array(nSecs);
  const secReadHashes = new Array<string>(nSecs);
  const secImported = new Uint8Array(nSecs);
  for (let row = 0; row < nSecs; row++) {
    const ref = blocks.refs[row]!;
    const idx = noteIndexByPath.get(ref.notePath);
    secNoteIdx[row] = idx === undefined ? 0xffffffff : idx;
    // Lines are validated safe integers from 1. A value beyond 32 bits cannot
    // match any note line, so it saturates instead of wrapping into a valid one.
    secLineStarts[row] = Math.min(ref.lineStart, 0xffffffff);
    secLineEnds[row] = Math.min(ref.lineEnd, 0xffffffff);
    secReadHashes[row] = ref.readHash;
    secImported[row] = sourceProofs?.get(ref.notePath)?.blocks[ref.blockKey]?.provenance === "sc-hash32" ? 1 : 0;
  }

  return {
    generation,
    dims,
    noteVectors,
    norms,
    sectionVectors: blocks.vectors,
    sectionNorms: blocks.norms,
    staticMeta: {
      cacheKey: generation.cacheKey,
      notePaths,
      noteReadHashes,
      noteSha256s,
      noteImported,
      secNoteIdx,
      secLineStarts,
      secLineEnds,
      secReadHashes,
      secImported,
    },
  };
}

async function prepare({ query, scope, port, rejected, knownGenerationKey }: SemanticJob): Promise<CompactSemanticInput | SemanticFailure | typeof restart> {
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
      loaded = buildLoadedGeneration(observed, index);
    }
  } catch (error) {
    loaded = undefined;
    const refusal = coverageRefusal(error);
    if (refusal) return { reason: refusal.reason, fallback: refusal };
    return { reason: "The external semantic generation failed validation.", cacheKey: generation?.cacheKey };
  }
  const { model } = generation.manifest;
  // Stopped meanwhile: terminate() is on its way, so no native call may start.
  if (Atomics.compareExchange(phase, 0, SemanticPhase.Idle, SemanticPhase.Encoding) !== SemanticPhase.Idle) process.exit();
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
    const { dims, noteVectors, norms, sectionVectors, sectionNorms, staticMeta } = loaded;
    const queryNorm = norm(vector);
    const nNotes = staticMeta.notePaths.length;
    const noteScores = new Float64Array(nNotes);
    const scopePrefix = scope ? scope + "/" : "";
    for (let row = 0; row < nNotes; row++) {
      if (scopePrefix && !staticMeta.notePaths[row]!.startsWith(scopePrefix)) {
        noteScores[row] = Number.NaN;
        continue;
      }
      noteScores[row] = cosine(vector, queryNorm, noteVectors[row]!, 0, norms[row]!);
    }
    const secNoteIdx = staticMeta.secNoteIdx;
    const nSecs = secNoteIdx.length;
    const sectionScores = new Float64Array(nSecs);
    for (let row = 0; row < nSecs; row++) {
      const ni = secNoteIdx[row]!;
      if (ni === 0xffffffff || (scopePrefix && Number.isNaN(noteScores[ni]!))) {
        sectionScores[row] = Number.NaN;
        continue;
      }
      sectionScores[row] = cosine(vector, queryNorm, sectionVectors, row * dims, sectionNorms[row]!);
    }
    const needMeta = knownGenerationKey !== loaded.generation.cacheKey;
    return {
      generation: loaded.generation,
      scope,
      ...(needMeta && { meta: staticMeta }),
      noteScores,
      sectionScores,
    };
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

parentPort!.on("message", async (job: SemanticJob | "stop") => {
  if (job === "stop") process.exit();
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
    if ("reason" in outcome) {
      port.postMessage((outcome.fallback ?? fallback("unavailable", outcome.reason)) satisfies SemanticReply);
    } else {
      port.postMessage(outcome satisfies SemanticReply, [outcome.noteScores.buffer, outcome.sectionScores.buffer]);
    }
  } finally {
    Atomics.compareExchange(phase, 0, SemanticPhase.Encoding, SemanticPhase.Idle);
    port.close();
  }
});
