import {
  semanticEncoderProfileSchema, semanticEncoderSha256,
  type SemanticEncoderProfile,
} from "./semanticEncoderProfile.js";

export type SemanticQueryEncoderReasonCode =
  | "generation_encoder_profile_unknown"
  | "query_encoder_profile_unknown"
  | "query_encoder_profile_mismatch"
  | "query_encoder_unavailable"
  | "query_encoder_response_invalid"
  | "query_encoder_prefix_mismatch"
  | "query_encoder_truncated"
  | "query_vector_invalid";

export class SemanticQueryEncoderError extends Error {
  constructor(readonly reasonCode: SemanticQueryEncoderReasonCode, message: string = reasonCode, options?: ErrorOptions) {
    super(message, options);
    this.name = "SemanticQueryEncoderError";
  }

  get retryable(): boolean {
    return this.reasonCode === "query_encoder_unavailable";
  }
}

export type ExternalSemanticQueryEncoder = {
  readProfile(): Promise<unknown>;
  encodeQuery(input: string): Promise<unknown>;
};

const queryProfileSchema = semanticEncoderProfileSchema.omit({ document: true }).strip();
const transientIo = new Set([
  "EMFILE", "EIO", "EAGAIN", "EBUSY", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);

function isTransientIo(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "TimeoutError" || transientIo.has((error as NodeJS.ErrnoException).code ?? ""));
}

export function queryEncoderError(
  error: unknown,
  fallback: "query_encoder_profile_unknown" | "query_encoder_response_invalid",
): SemanticQueryEncoderError {
  if (error instanceof SemanticQueryEncoderError) return error;
  if (isTransientIo(error) || (error instanceof Error && isTransientIo(error.cause))) {
    return new SemanticQueryEncoderError("query_encoder_unavailable", "Query encoder is busy, timed out or temporarily unavailable", { cause: error });
  }
  return new SemanticQueryEncoderError(fallback, undefined, { cause: error });
}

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
  const expected = queryProfileSchema.safeParse(generationProfile);
  if (!expected.success || expected.data.normalization !== "L2" ||
      expected.data.query.prefix === "" || expected.data.query.prefixApplications !== 1 ||
      expected.data.query.truncation !== "reject")
    throw new SemanticQueryEncoderError("generation_encoder_profile_unknown");
  if (!encoder) throw new SemanticQueryEncoderError("query_encoder_profile_unknown");

  let declaration: unknown;
  try {
    declaration = await encoder.readProfile();
  } catch (error) {
    throw queryEncoderError(error, "query_encoder_profile_unknown");
  }
  const declared = queryProfileSchema.safeParse(declaration);
  if (!declared.success) throw new SemanticQueryEncoderError("query_encoder_profile_unknown");
  // The parsed projection follows schema order, including its nested objects.
  const expectedSha256 = semanticEncoderSha256(JSON.stringify(expected.data));
  if (semanticEncoderSha256(JSON.stringify(declared.data)) !== expectedSha256)
    throw new SemanticQueryEncoderError("query_encoder_profile_mismatch");

  const { query, dimensions } = expected.data;
  return async input => {
    let response: unknown;
    try {
      response = await encoder.encodeQuery(input);
    } catch (error) {
      throw queryEncoderError(error, "query_encoder_response_invalid");
    }
    if (!isRecord(response)) throw new SemanticQueryEncoderError("query_encoder_response_invalid");
    if (response.profile_sha256 !== undefined && response.profile_sha256 !== expectedSha256) {
      throw new SemanticQueryEncoderError("query_encoder_profile_mismatch",
        "Query profile digest differs. Hash UTF-8 JSON.stringify in schema order without spaces.");
    }
    const { tokens } = response;
    const responseDevice = response.device === undefined ? "cpu" : response.device;
    if (typeof response.truncated !== "boolean" || typeof tokens !== "number" ||
        !Number.isSafeInteger(tokens) || tokens < 1 || responseDevice !== query.runtime.device)
      throw new SemanticQueryEncoderError("query_encoder_response_invalid");
    if (response.truncated || tokens > query.context)
      throw new SemanticQueryEncoderError("query_encoder_truncated");
    // The native query endpoint applies the sealed prefix. Its worker row may
    // omit audit metadata, which describes the raw input when present.
    if ((response.prefix_applied !== undefined && response.prefix_applied !== true) ||
        (response.input_sha256 !== undefined && response.input_sha256 !== semanticEncoderSha256(input)))
      throw new SemanticQueryEncoderError("query_encoder_prefix_mismatch");
    return checkedVector(response.vector, dimensions);
  };
}
