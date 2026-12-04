import {
  queryEncoderError, SemanticQueryEncoderError, type ExternalSemanticQueryEncoder,
} from "../../services/externalSemanticQueryEncoder.js";
import {
  bitNetQueryPrefix, projectBitNetEncoderProfile, readBitNetHealthProfile,
} from "../../services/semanticEncoderProfile.js";

/** Both the health probe and the encoding request use the same configured origin. */
export function createBitNetQueryEncoder(
  endpoint: string,
  model: string,
  { revision, allowInsecureHttp = false }: { revision?: string; allowInsecureHttp?: boolean } = {},
): ExternalSemanticQueryEncoder {
  if (!URL.canParse(endpoint) || !revision)
    throw new SemanticQueryEncoderError("query_encoder_profile_unknown");
  const origin = new URL(endpoint);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash)
    throw new SemanticQueryEncoderError("query_encoder_profile_unknown");
  const loopback = origin.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(origin.hostname);
  if (origin.protocol === "http:" && !loopback && !allowInsecureHttp)
    throw new SemanticQueryEncoderError("query_encoder_profile_unknown");

  async function request(route: string, body?: object) {
    const fallback = body ? "query_encoder_response_invalid" : "query_encoder_profile_unknown";
    try {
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
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 429 || response.status === 503)
          throw new SemanticQueryEncoderError("query_encoder_unavailable", `BitNet returned HTTP ${response.status}`);
        throw new SemanticQueryEncoderError(fallback, `BitNet returned HTTP ${response.status}`);
      }
      return await response.json();
    } catch (error) {
      throw queryEncoderError(error, fallback);
    }
  }

  return {
    async readProfile() {
      const healthProfile = readBitNetHealthProfile(await request("/health"), model, revision);
      return projectBitNetEncoderProfile(healthProfile);
    },
    async encodeQuery(input) {
      const reply = await request("/bitnet/embed", { model, input: bitNetQueryPrefix + input });
      if (reply?.model !== model || !Array.isArray(reply.results) || reply.results.length !== 1)
        throw new SemanticQueryEncoderError("query_encoder_response_invalid");
      return reply.results[0];
    },
  };
}
