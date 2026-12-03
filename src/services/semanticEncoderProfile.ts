import { createHash } from "node:crypto";
import { z } from "zod/v3";

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const nonempty = z.string().min(1);
const context = z.number().int().positive().safe();
const encodingRole = z.object({
  prefix: z.string(),
  prefixApplications: z.number().int().nonnegative().safe(),
  context,
  truncation: nonempty,
  weightsSha256: sha256Schema,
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

const generationIdentitySchema = z.object({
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
    queryDevice: z.enum(["cpu", "cuda"]),
    documentDevice: z.enum(["cpu", "cuda"]),
    gpuModelSha256: sha256Schema.nullable(),
  }),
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
  const { model, identity, lockHash } = parsed.data;
  if (lockHash !== semanticEncoderSha256(JSON.stringify({
    model: raw.model, identity: raw.identity, chunking: raw.chunking,
  }))) return undefined;

  const { gpuModelSha256, modelSha256, queryDevice, documentDevice } = identity;
  const documentWeights = documentDevice === "cuda" ? gpuModelSha256 : modelSha256;
  const queryWeights = queryDevice === "cuda" ? gpuModelSha256 : modelSha256;
  if (!documentWeights || !queryWeights) return undefined;

  return {
    version: 1,
    provider: model.provider_key,
    model: model.model_key,
    dimensions: model.dimensions,
    revision: identity.revision,
    modelSha256,
    tokenizer: identity.tokenizer,
    pooling: identity.pooling,
    normalization: identity.normalization,
    document: {
      prefix: identity.documentPrefix,
      prefixApplications: 0,
      context: model.max_tokens,
      truncation: "reject",
      weightsSha256: documentWeights,
    },
    query: {
      prefix: identity.queryPrefix,
      prefixApplications: 1,
      context: identity.queryContext,
      truncation: "reject",
      weightsSha256: queryWeights,
    },
  };
}
