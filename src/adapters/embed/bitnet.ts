import {
  SemanticQueryEncoderError, type ExternalSemanticQueryEncoder,
} from "../../services/externalSemanticQueryEncoder.js";

/** The bridge serves both identity and encoding from the same configured origin. */
export function createBitNetQueryEncoder(
  endpoint: string,
  model: string,
  { allowInsecureHttp = false } = {},
): ExternalSemanticQueryEncoder {
  if (!URL.canParse(endpoint))
    throw new SemanticQueryEncoderError("query_encoder_profile_unknown");
  const origin = new URL(endpoint);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash)
    throw new SemanticQueryEncoderError("query_encoder_profile_unknown");
  const loopback = origin.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(origin.hostname);
  if (origin.protocol === "http:" && !loopback && !allowInsecureHttp)
    throw new SemanticQueryEncoderError("query_encoder_profile_unknown");

  async function request(route: string, body?: object) {
    const response = await fetch(new URL(route, origin), {
      ...(body && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(125_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SemanticQueryEncoderError(body && response.status === 409
        ? "query_encoder_profile_mismatch" : "query_encoder_failed");
    }
    return response.json();
  }

  return {
    async readProfile() {
      const health = await request("/health");
      return health?.model === model && health.encoder_profile?.model === model
        ? health.encoder_profile : undefined;
    },
    async encodeQuery(input, expectedProfileSha256) {
      const reply = await request("/bitnet/embed", {
        model, purpose: "query", input, expected_profile_sha256: expectedProfileSha256,
      });
      if (reply?.model !== model || !Array.isArray(reply.results) || reply.results.length !== 1) {
        throw new SemanticQueryEncoderError("query_encoder_failed");
      }
      return reply.results[0];
    },
  };
}
