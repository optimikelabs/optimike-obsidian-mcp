import {
  semanticEncoderProfileSchema, semanticEncoderSha256,
  type SemanticEncoderProfile,
} from "./semanticEncoderProfile.js";

export type SemanticQueryEncoderReasonCode =
  | "generation_encoder_profile_unknown"
  | "query_encoder_profile_unknown"
  | "query_encoder_profile_mismatch"
  | "query_encoder_failed"
  | "query_encoder_prefix_mismatch"
  | "query_encoder_truncated"
  | "query_vector_invalid";

export class SemanticQueryEncoderError extends Error {
  constructor(readonly reasonCode: SemanticQueryEncoderReasonCode) {
    super(reasonCode);
    this.name = "SemanticQueryEncoderError";
  }
}

export type ExternalSemanticQueryEncoder = {
  readProfile(): Promise<unknown>;
  encodeQuery(input: string, expectedProfileSha256: string): Promise<unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkedVector(vector: unknown, dimensions: number): number[] {
  if (!Array.isArray(vector) || vector.length !== dimensions)
    throw new SemanticQueryEncoderError("query_vector_invalid");
  let sum = 0;
  for (const value of vector) {
    if (typeof value !== "number" || !Number.isFinite(value))
      throw new SemanticQueryEncoderError("query_vector_invalid");
    sum += value * value;
  }
  if (Math.abs(Math.sqrt(sum) - 1) > 1e-5)
    throw new SemanticQueryEncoderError("query_vector_invalid");
  return vector;
}

export async function verifyExternalSemanticQueryEncoder(
  generationProfile: SemanticEncoderProfile | undefined,
  encoder: ExternalSemanticQueryEncoder | undefined,
): Promise<(query: string) => Promise<number[]>> {
  const expected = semanticEncoderProfileSchema.safeParse(generationProfile);
  if (!expected.success || expected.data.normalization !== "L2" ||
      expected.data.document.prefix !== "" || expected.data.document.prefixApplications !== 0 ||
      expected.data.document.truncation !== "reject" || expected.data.query.prefix === "" ||
      expected.data.query.prefixApplications !== 1 || expected.data.query.truncation !== "reject")
    throw new SemanticQueryEncoderError("generation_encoder_profile_unknown");
  if (!encoder) throw new SemanticQueryEncoderError("query_encoder_profile_unknown");

  let declaration: unknown;
  try {
    declaration = await encoder.readProfile();
  } catch {
    throw new SemanticQueryEncoderError("query_encoder_profile_unknown");
  }
  const declared = semanticEncoderProfileSchema.safeParse(declaration);
  if (!declared.success) throw new SemanticQueryEncoderError("query_encoder_profile_unknown");
  // Parsing gives both profiles the same field order for hashing and comparison.
  const expectedSha256 = semanticEncoderSha256(JSON.stringify(expected.data));
  if (semanticEncoderSha256(JSON.stringify(declared.data)) !== expectedSha256)
    throw new SemanticQueryEncoderError("query_encoder_profile_mismatch");

  const { query, dimensions } = expected.data;
  return async input => {
    let response: unknown;
    try {
      response = await encoder.encodeQuery(input, expectedSha256);
    } catch (error) {
      if (error instanceof SemanticQueryEncoderError) throw error;
      throw new SemanticQueryEncoderError("query_encoder_failed");
    }
    if (!isRecord(response)) throw new SemanticQueryEncoderError("query_encoder_failed");
    if (response.profile_sha256 !== expectedSha256)
      throw new SemanticQueryEncoderError("query_encoder_profile_mismatch");
    const { tokens } = response;
    if (response.truncated !== false || typeof tokens !== "number" ||
        !Number.isSafeInteger(tokens) || tokens < 1 || tokens > query.context)
      throw new SemanticQueryEncoderError("query_encoder_truncated");
    if (response.prefix_applied !== true ||
        response.encoded_input_sha256 !== semanticEncoderSha256(query.prefix + input))
      throw new SemanticQueryEncoderError("query_encoder_prefix_mismatch");
    return checkedVector(response.vector, dimensions);
  };
}
