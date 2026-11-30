import assert from "node:assert/strict";

process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
process.env.MCP_WRITE_MODE = "full";
process.env.OBSIDIAN_VAULT = process.cwd();
process.env.ENABLE_QUERY_EMBEDDING = "true";
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const { collectCapabilityManifest } = await import("../dist/services/capabilityManifest.js");
const options = {
  profile: "full",
  registrationMode: "live",
  runtimeStatus: { semanticCache: { enabled: true } },
  obsidianService: undefined,
  vaultCacheAvailable: false,
  governedRuntimes: { note: true, canvas: true, base: true, asset: false },
};
const probeResponses = {
  localRest: { authenticated: true },
  atomicWrite: { ok: true, contractVersion: 1, plugin: { version: "0.10.1" }, backend: { atomicCas: true } },
  baseAtomicWrite: { ok: true, contractVersion: 1, backend: { atomicCas: true } },
  operon: { live: { ok: true, operon: { present: true, compatible: true }, index: { ready: true },
    capabilities: { list: true, query: true } } },
  semanticIndex: { vectorCount: 4, embedderReady: true },
};
const started = new Set();
const allStarted = Promise.withResolvers();
const release = Promise.withResolvers();
const delayedProbes = Object.fromEntries(Object.entries(probeResponses).map(([name, value]) => [
  name,
  async () => {
    started.add(name);
    if (started.size === Object.keys(probeResponses).length) allStarted.resolve();
    await release.promise;
    return value;
  },
]));
const currentProbes = Object.fromEntries(Object.entries(probeResponses).map(([name, value]) => [
  name, async () => value,
]));
const lookup = (manifest, id) => manifest.capabilities.find((capability) => capability.id === id);

// Keep the unref'd probe timer alive until the first receipt has settled.
const keepAlive = setInterval(() => {}, 1_000);
try {
  const pending = collectCapabilityManifest({ ...options, probes: delayedProbes });
  assert.ok(await Promise.race([
    allStarted.promise.then(() => true),
    pending.then(() => false),
  ]), "every probe must start while the other probes are still in flight");

  const current = await collectCapabilityManifest({ ...options, probes: currentProbes });
  const slow = await pending;
  for (const id of ["local-rest", "governed-note-write", "governed-base-write", "operon-read", "semantic-search"]) {
    assert.equal(lookup(current, id).available, true, id);
    const cap = lookup(slow, id);
    assert.equal(cap.state, "degraded", id);
    assert.equal(cap.reasonCode, "probe_slow", id);
    assert.equal(cap.available, false, id);
    assert.equal(cap.authorized, false, id);
  }

  const receipt = structuredClone(slow);
  release.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(slow, receipt, "late replies cannot change a returned manifest");
} finally {
  release.resolve();
  clearInterval(keepAlive);
}

console.log("PASS parallel probes and overlapping manifests keep independent receipts");
