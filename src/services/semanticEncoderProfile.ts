import { createHash } from "node:crypto";
import { z } from "zod/v3";

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const nonempty = z.string().min(1);
const context = z.number().int().positive().safe();
const device = z.enum(["cpu", "cuda"]);
// Native BitNet publishes the configured mode as a string. Preserve it in
// the sealed profile, including "auto", which is distinct from an absent flag.
const flashAttention = z.union([z.boolean(), z.enum(["auto", "on", "off"])]);
export const bitNetQueryPrefix = "Instruct: Given a search query, retrieve relevant documents that answer the query\nQuery: ";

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
  flashAttention: flashAttention.nullable(),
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
  provider: z.literal("ollama"),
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
    flashAttention: flashAttention.nullish(),
    blasAttention: z.boolean().nullish(),
  }),
});

const generationIdentitySchema = producerProfileSchema.extend({
  chunking: z.object({ overLength: z.literal("skip inputs that exceed the BitNet context") }),
  lockHash: sha256Schema,
}).passthrough();

export function semanticEncoderSha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// Project the existing producer seal onto the fields that define the two
// encoding roles. Keep the seal check on the original JSON field order.
export function readGenerationEncoderProfile(raw: Record<string, unknown>): SemanticEncoderProfile | undefined {
  const parsed = generationIdentitySchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { lockHash } = parsed.data;
  if (lockHash !== semanticEncoderSha256(JSON.stringify({
    model: raw.model, identity: raw.identity, chunking: raw.chunking,
  }))) return undefined;

  return projectEncoderProfile(parsed.data);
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
