import { createHash } from "node:crypto";
import { isMainThread } from "node:worker_threads";
import { z } from "zod/v3";

/**
 * Disable ONNX Runtime's native C++ telemetry before any worker thread loads
 * `onnxruntime-node`. Setting `ORT_DISABLE_TELEMETRY` inside a worker thread
 * only mutates that worker's JS `process.env` clone and is invisible to the
 * process-level C `environ` read by `onnxruntime_binding.node`.
 */
export function disableOnnxRuntimeTelemetry(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ORT_DISABLE_TELEMETRY === undefined || env.ORT_DISABLE_TELEMETRY.trim() === "") {
    env.ORT_DISABLE_TELEMETRY = "1";
    return isMainThread;
  }
  return false;
}

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const nonempty = z.string().min(1);
const context = z.number().int().positive().safe();
const device = z.enum(["cpu", "cuda"]);
export const bitNetQueryPrefix = "Instruct: Given a search query, retrieve relevant documents that answer the query\nQuery: ";
const bitNetOverLength = "skip inputs that exceed the BitNet context";
export const transformersOverLength = "skip inputs that exceed the model context";

// In-process Transformers.js encoders that a producer generation may seal.
// Each entry pins the files loaded from a local model directory.
export const sealedTransformersModels: Record<string, {
  revision: string; weightsFile: string; weightsSha256: string; tokenizerSha256: string; dtype: string;
  dimensions: number; maxTokens: number; pooling: "mean" | "cls"; documentPrefix: string; queryPrefix: string;
}> = {
  "Xenova/multilingual-e5-small": {
    revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    weightsFile: "onnx/model_quantized.onnx",
    weightsSha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
    tokenizerSha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
    dtype: "q8", dimensions: 384, maxTokens: 512, pooling: "mean", documentPrefix: "", queryPrefix: "query: ",
  },
};

const bitNetHealth = z.object({
  model: nonempty,
  model_sha256: sha256Schema,
  dims: context.max(65536),
  max_tokens: context,
  query_context: context,
  document_device: device,
  query_device: device,
  runtime: nonempty,
  backend: nonempty,
}).passthrough();

// Keep the producer's lockHash field order and the CLI-provided revision.
export function readBitNetHealthProfile(raw: unknown, model: string, revision: string) {
  const parsed = bitNetHealth.safeParse(raw);
  if (!parsed.success || parsed.data.model !== model) return undefined;
  const health = parsed.data;
  const devices = [health.document_device, health.query_device];
  if ((devices.includes("cuda") &&
       (!sha256Schema.safeParse(health.gpu_worker_sha256).success ||
        !sha256Schema.safeParse(health.gpu_model_sha256).success)) ||
      (devices.includes("cpu") && !sha256Schema.safeParse(health.runtime_sha256).success)) return undefined;

  return {
    model: { provider_key: "ollama", model_key: model, dimensions: health.dims, max_tokens: health.max_tokens },
    identity: {
      revision,
      modelSha256: health.model_sha256,
      tokenizer: "GGUF Gemma 3 vocabulary, llama_tokenize with special tokens, BOS and EOS",
      documentPrefix: "",
      queryPrefix: bitNetQueryPrefix,
      pooling: "last causal token (EOS)",
      normalization: "L2",
      runtime: health.runtime,
      backend: health.backend,
      queryDevice: health.query_device,
      queryContext: health.query_context,
      documentDevice: health.document_device,
      gpuWorkerSha256: health.gpu_worker_sha256 ?? null,
      gpuModelSha256: health.gpu_model_sha256 ?? null,
      cpuRuntimeSha256: health.runtime_sha256 ?? null,
      cpuBlasSha256: health.openblas_dll_sha256 ?? null,
      threads: health.threads ?? null,
      computeBatch: health.compute_batch ?? null,
      flashAttention: health.flash_attention ?? null,
      blasAttention: health.blas_attention ?? null,
      clearKvData: health.clear_kv_data ?? null,
    },
  };
}

const encodingRuntime = z.object({
  runtime: nonempty,
  backend: nonempty,
  device,
  binarySha256: sha256Schema,
  blasSha256: sha256Schema.nullable(),
  flashAttention: z.boolean().nullable(),
  blasAttention: z.boolean().nullable(),
}).strict();
const encodingRole = z.object({
  prefix: z.string(),
  prefixApplications: z.number().int().nonnegative().safe(),
  context,
  truncation: nonempty,
  weightsSha256: sha256Schema,
  runtime: encodingRuntime,
}).strict();

export const semanticEncoderProfileSchema = z.object({
  version: z.literal(1),
  provider: z.enum(["ollama", "transformers"]),
  model: nonempty,
  dimensions: context.max(65536),
  revision: nonempty,
  modelSha256: sha256Schema,
  tokenizer: nonempty,
  pooling: nonempty,
  normalization: nonempty,
  document: encodingRole,
  query: encodingRole,
}).strict();

export type SemanticEncoderProfile = z.infer<typeof semanticEncoderProfileSchema>;

const producerProfileSchema = z.object({
  model: z.object({
    provider_key: z.literal("ollama"),
    model_key: nonempty,
    dimensions: context.max(65536),
    max_tokens: context,
  }),
  identity: z.object({
    revision: nonempty,
    modelSha256: sha256Schema,
    tokenizer: nonempty,
    documentPrefix: z.literal(""),
    queryPrefix: nonempty,
    pooling: nonempty,
    normalization: z.literal("L2"),
    queryContext: context,
    runtime: nonempty,
    backend: nonempty,
    queryDevice: device,
    documentDevice: device,
    gpuModelSha256: z.unknown(),
    gpuWorkerSha256: z.unknown(),
    cpuRuntimeSha256: z.unknown(),
    cpuBlasSha256: z.unknown(),
    flashAttention: z.boolean().nullish(),
    blasAttention: z.boolean().nullish(),
  }),
});

const transformersProfileSchema = z.object({
  model: producerProfileSchema.shape.model.extend({ provider_key: z.literal("transformers") }),
  identity: z.object({
    revision: nonempty,
    modelSha256: sha256Schema,
    tokenizerSha256: sha256Schema,
    dtype: nonempty,
    documentPrefix: z.string(),
    queryPrefix: nonempty,
    pooling: z.enum(["mean", "cls"]),
    normalization: z.literal("L2"),
    queryContext: context,
    runtime: nonempty,
    backend: nonempty,
    queryDevice: z.literal("cpu"),
    documentDevice: z.literal("cpu"),
    cpuRuntimeSha256: sha256Schema,
  }).strict(),
});
export type TransformersProducerProfile = z.infer<typeof transformersProfileSchema>;

const generationSealSchema = z.object({
  model: z.object({ provider_key: z.string() }).passthrough(),
  chunking: z.object({ overLength: z.string() }).passthrough(),
  lockHash: sha256Schema,
}).passthrough();

export function semanticEncoderSha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// Project the existing producer seal onto the fields that define the two
// encoding roles. Keep the seal check on the original JSON field order.
export function readGenerationEncoderProfile(raw: Record<string, unknown>): SemanticEncoderProfile | undefined {
  const parsed = generationSealSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { lockHash, model, chunking } = parsed.data;
  const local = model.provider_key === "transformers";
  if (chunking.overLength !== (local ? transformersOverLength : bitNetOverLength) ||
      lockHash !== semanticEncoderSha256(JSON.stringify({
        model: raw.model, identity: raw.identity, chunking: raw.chunking,
      }))) return undefined;

  return local ? projectTransformersEncoderProfile(raw) : projectBitNetEncoderProfile(raw);
}

export function projectTransformersEncoderProfile(raw: unknown): SemanticEncoderProfile | undefined {
  const parsed = transformersProfileSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { model, identity } = parsed.data;
  const runtime = {
    runtime: identity.runtime, backend: `${identity.backend} dtype=${identity.dtype}`, device: "cpu" as const,
    binarySha256: identity.cpuRuntimeSha256, blasSha256: null, flashAttention: null, blasAttention: null,
  };
  const role = (prefix: string, roleContext: number) => ({
    prefix, prefixApplications: prefix ? 1 : 0, context: roleContext, truncation: "reject",
    weightsSha256: identity.modelSha256, runtime,
  });
  return {
    version: 1,
    provider: "transformers",
    model: model.model_key,
    dimensions: model.dimensions,
    revision: identity.revision,
    modelSha256: identity.modelSha256,
    tokenizer: `tokenizer.json sha256:${identity.tokenizerSha256}`,
    pooling: identity.pooling,
    normalization: identity.normalization,
    document: role(identity.documentPrefix, model.max_tokens),
    query: role(identity.queryPrefix, identity.queryContext),
  };
}

export function projectBitNetEncoderProfile(raw: unknown): SemanticEncoderProfile | undefined {
  const parsed = producerProfileSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  return projectEncoderProfile(parsed.data);
}

function projectEncoderProfile({ model, identity }: z.infer<typeof producerProfileSchema>): SemanticEncoderProfile | undefined {
  function roleRuntime(roleDevice: "cpu" | "cuda") {
    const binary = sha256Schema.safeParse(roleDevice === "cuda" ? identity.gpuWorkerSha256 : identity.cpuRuntimeSha256);
    const blas = sha256Schema.nullable().safeParse(roleDevice === "cpu" ? identity.cpuBlasSha256 ?? null : null);
    if (!binary.success || !blas.success) return undefined;
    return {
      runtime: identity.runtime,
      backend: identity.backend,
      device: roleDevice,
      binarySha256: binary.data,
      blasSha256: blas.data,
      flashAttention: identity.flashAttention ?? null,
      blasAttention: identity.blasAttention ?? null,
    };
  }

  const documentRuntime = roleRuntime(identity.documentDevice);
  const queryRuntime = roleRuntime(identity.queryDevice);
  const documentWeights = sha256Schema.safeParse(identity.documentDevice === "cuda" ? identity.gpuModelSha256 : identity.modelSha256);
  const queryWeights = sha256Schema.safeParse(identity.queryDevice === "cuda" ? identity.gpuModelSha256 : identity.modelSha256);
  if (!documentRuntime || !queryRuntime || !documentWeights.success || !queryWeights.success) return undefined;

  return {
    version: 1,
    provider: model.provider_key,
    model: model.model_key,
    dimensions: model.dimensions,
    revision: identity.revision,
    modelSha256: identity.modelSha256,
    tokenizer: identity.tokenizer,
    pooling: identity.pooling,
    normalization: identity.normalization,
    document: {
      prefix: identity.documentPrefix,
      prefixApplications: 0,
      context: model.max_tokens,
      truncation: "reject",
      weightsSha256: documentWeights.data,
      runtime: documentRuntime,
    },
    query: {
      prefix: identity.queryPrefix,
      prefixApplications: 1,
      context: identity.queryContext,
      truncation: "reject",
      weightsSha256: queryWeights.data,
      runtime: queryRuntime,
    },
  };
}
