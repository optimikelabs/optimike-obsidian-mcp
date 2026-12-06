import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const {
  buildQueryCompatibilityContext,
  evaluateVectorCompatibility,
  readCachedCanary,
  storeCachedCanary,
  verifyCanaryCompatibility,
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

test("a cached witness verdict is not reused when the encoder reports another document device", async () => {
  const smartEnvDir = await mkdtemp(path.join(os.tmpdir(), "canary-device-"));
  await writeFile(path.join(smartEnvDir, "smart_env.json"), "{}", "utf8");
  const originalFetch = globalThis.fetch;
  const routes = [];
  // CPU and CUDA routes return orthogonal vectors: only a fresh witness can tell them apart.
  globalThis.fetch = async (url) => {
    const pathname = new URL(url).pathname;
    routes.push(pathname);
    return Response.json({ results: [{ vector: pathname.endsWith("-batch") ? [0, 1] : [1, 0] }] });
  };
  try {
    const fingerprint = smartModelFingerprint({ provider_key: "ollama", model_key: "synthetic", dims: 2, max_tokens: 512 });
    const options = {
      enabled: true,
      smartEnvDir,
      sourceSignature: "device-switch",
      ttlMs: 600_000,
      storeModel: { fingerprint, maxTokens: 512 },
      items: [{ modelFingerprint: fingerprint, readHash: "abc", notePath: "Doc.md", vec: [1, 0] }],
      dimension: 2,
      identities: { isPolicyAllowedNotePath: () => true, observeReadableNotePath: async () => ({}) },
      readNote: async () => ({ verified: true, text: "Witness", hash: "abc" }),
      selection: { provider: "ollama", model: "synthetic" },
      health: {
        model: "synthetic", dims: 2, maxTokens: 512,
        modelSha256: "a".repeat(64), gpuModelSha256: "b".repeat(64), runtimeSha256: "c".repeat(64),
        queryDevice: "cpu", documentDevice: "cpu",
      },
      ollamaBaseUrl: "http://127.0.0.1:1",
    };
    const cpu = await verifyCanaryCompatibility(options);
    assert.equal(cpu.status, "matched");
    const cuda = await verifyCanaryCompatibility({ ...options, health: { ...options.health, documentDevice: "cuda" } });
    assert.equal(cuda.status, "mismatched", "the CPU verdict must not attest the CUDA route");
    assert.equal(routes.length, 2, `each device must be encoded once: ${routes.join(", ")}`);
    const ctx = buildQueryCompatibilityContext({ ...options, canary: cuda });
    const verdict = evaluateVectorCompatibility(ctx, { fingerprint, model: "synthetic", dim: 2 });
    assert.equal(verdict.status, "incompatible");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(smartEnvDir, { recursive: true, force: true });
  }
});

test("a zero TTL never caches a canary verdict", () => {
  const key = "canary-no-cache-test";
  storeCachedCanary(key, { status: "mismatched", cosine: 0 }, 0, 0);
  assert.equal(readCachedCanary(key, 0), undefined);
});
