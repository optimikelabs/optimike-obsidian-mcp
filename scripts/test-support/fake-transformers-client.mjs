import { createHash } from "node:crypto";

// Same surface as transformersClient (scripts/semantic-index/transformers.mjs), no model: a token is a word
// (plus two specials), the context is 40 tokens, and a row is a unit vector derived from the input's SHA-256.
const dimensions = 4;
const maxTokens = 40;
const documentPrefix = "passage: ";
const tokens = input => input.split(/\s+/u).filter(Boolean).length + 2;

export function transformersClient(modelDir, modelId, revision, modelSha256) {
  return {
    async profile() {
      return {
        model: { provider_key: "transformers", model_key: modelId, dimensions, max_tokens: maxTokens },
        identity: { revision, modelSha256, tokenizerSha256: "e".repeat(64), dtype: "q8", documentPrefix, queryPrefix: "query: ",
          pooling: "mean", normalization: "L2", queryContext: maxTokens, runtime: "onnxruntime-node",
          backend: "@huggingface/transformers", queryDevice: "cpu", documentDevice: "cpu", cpuRuntimeSha256: "d".repeat(64) },
      };
    },
    async tokens(input) { return tokens(input); },
    async encode(parts) {
      return parts.map(({ input }) => {
        if (tokens(documentPrefix + input) > maxTokens) return null;
        const raw = [...createHash("sha256").update(input).digest().subarray(0, dimensions)].map(byte => byte - 127.5);
        const norm = Math.hypot(...raw);
        const row = Buffer.allocUnsafe(dimensions * 4);
        raw.forEach((value, i) => row.writeFloatLE(value / norm, i * 4));
        return row;
      });
    },
  };
}
