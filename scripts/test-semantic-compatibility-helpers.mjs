import assert from "node:assert/strict";
import { test } from "node:test";

const {
  buildQueryCompatibilityContext,
  evaluateVectorCompatibility,
  readCachedCanary,
  storeCachedCanary,
} = await import("../dist/mcp-server/tools/semanticSearchTool/compatibility.js");
const { smartModelFingerprint } = await import("../dist/services/smartEnvV3.js");

const MODEL = "TaylorAI/bge-micro-v2";

test("a store that records the xenova alias stays compatible with the built-in transformers profile", () => {
  const fingerprint = smartModelFingerprint({ provider_key: "xenova", model_key: MODEL, dims: 384, max_tokens: 512 });
  const ctx = buildQueryCompatibilityContext({
    selection: { provider: "transformers", model: MODEL },
    dimension: 384,
    storeModel: { providerKey: "xenova", modelKey: MODEL, dimensions: 384, maxTokens: 512, fingerprint },
    health: null,
    canary: { status: "unavailable" },
  });
  const verdict = evaluateVectorCompatibility(ctx, { fingerprint, model: MODEL, dim: 384 });
  assert.equal(verdict.status, "compatible", JSON.stringify(verdict));
  assert.equal(verdict.basis, "builtin_profile_fingerprint");
});

test("a different recorded model configuration is still a fingerprint mismatch", () => {
  const fingerprint = smartModelFingerprint({ provider_key: "xenova", model_key: MODEL, dims: 384, max_tokens: 256 });
  const ctx = buildQueryCompatibilityContext({
    selection: { provider: "transformers", model: MODEL },
    dimension: 384,
    storeModel: { providerKey: "xenova", modelKey: MODEL, dimensions: 384, maxTokens: 256, fingerprint },
    health: null,
    canary: { status: "unavailable" },
  });
  const verdict = evaluateVectorCompatibility(ctx, { fingerprint, model: MODEL, dim: 384 });
  assert.equal(verdict.status, "incompatible", JSON.stringify(verdict));
});

test("a cached canary verdict expires, even with a long configured TTL", () => {
  const key = "canary-expiry-test";
  const t0 = 1_000_000;
  storeCachedCanary(key, { status: "matched", cosine: 1 }, 10 * 60_000, t0);
  assert.deepEqual(readCachedCanary(key, t0 + 1_000), { status: "matched", cosine: 1 });
  assert.equal(readCachedCanary(key, t0 + 60_000), undefined, "verdict must expire after at most 60 s");
  assert.equal(readCachedCanary(key, t0 + 1_000), undefined, "an expired verdict is dropped, not resurrected");
});

test("a zero TTL never caches a canary verdict", () => {
  const key = "canary-no-cache-test";
  storeCachedCanary(key, { status: "mismatched", cosine: 0 }, 0, 0);
  assert.equal(readCachedCanary(key, 0), undefined);
});
