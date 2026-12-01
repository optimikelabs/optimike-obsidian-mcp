import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await mkdtemp(path.join(os.tmpdir(), "semantic-probe-loading-"));
const source = path.join(root, "source");
const db = path.join(root, "cache.sqlite");
await mkdir(source);
process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
process.env.OBSIDIAN_VAULT = source;
process.env.OBSIDIAN_SHARED_CACHE_DB_PATH = db;
process.env.MCP_LOG_LEVEL = "error";
process.env.ENABLE_QUERY_EMBEDDING = "true";
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const { collectCapabilityManifest, SEMANTIC_INITIAL_LOAD_GRACE_MS } =
  await import("../dist/services/capabilityManifest.js");
const { SemanticCacheService } = await import(
  "../dist/services/semanticCache.js"
);

function options(
  semanticIndex,
  semanticLoading,
  semanticQueryProvider = async () => "verified",
) {
  return {
    profile: "full",
    registrationMode: "live",
    runtimeStatus: {
      semanticCache: { enabled: true },
      sharedCache: { ready: true },
    },
    obsidianService: undefined,
    vaultCacheAvailable: true,
    governedRuntimes: { note: false, canvas: false, base: false, asset: false },
    probes: {
      localRest: async () => ({ authenticated: true }),
      operon: async () => ({ ok: false }),
      semanticIndex,
      semanticLoading,
      semanticQueryProvider,
    },
  };
}
const slowProbe = () =>
  new Promise((resolve) =>
    setTimeout(() => resolve({ vectorCount: 7459, embedderReady: true }), 3000),
  );
async function semantic(opts) {
  const start = performance.now();
  const manifest = await collectCapabilityManifest(opts);
  return {
    capability: manifest.capabilities.find((c) => c.id === "semantic-search"),
    elapsed: performance.now() - start,
  };
}

async function verifyLegacyTimeoutRecovery() {
  const legacyDbPath = path.join(root, "legacy.sqlite");
  const legacy = new DatabaseSync(legacyDbPath);
  legacy.exec("PRAGMA journal_mode = WAL;");
  const recovery = new SemanticCacheService(source, legacyDbPath, 60_000, 120);
  const vectors = path.join(source, "vectors.json");
  const writeVector = (notePath) =>
    writeFile(vectors, JSON.stringify([{ path: notePath, embedding: [0.2, 0.4] }]));
  try {
    await writeVector("Recovery.md");
    const status = options(
      async () => ({ ...await recovery.probeReadiness(), embedderReady: true }),
      () => recovery.loadInProgress(),
    );
    assert.equal((await semantic(status)).capability.state, "ready");
    assert.equal(recovery.getStats().manifest, null);

    const fallbackStarted = Promise.withResolvers();
    const allowFallback = Promise.withResolvers();
    const readSource = recovery.loadSource.bind(recovery);
    recovery.loadSource = async (...args) => {
      fallbackStarted.resolve();
      await allowFallback.promise;
      return readSource(...args);
    };

    // SQLite keeps the migrant busy until its reduced worker deadline.
    recovery.db.exec("BEGIN IMMEDIATE");
    const rebuilding = recovery.getSnapshot();
    const outcome = rebuilding.catch(() => null);
    try {
      const migrating = (await semantic(status)).capability;
      assert.equal(migrating.state, "degraded");
      assert.equal(migrating.reasonCode, "semantic_index_loading");
      assert.equal(migrating.available, false);
      await Promise.race([
        fallbackStarted.promise,
        rebuilding.then(() => { throw new Error("migration unexpectedly completed"); }),
      ]);
      const fallback = (await semantic(status)).capability;
      assert.equal(fallback.state, "degraded");
      assert.equal(fallback.reasonCode, "semantic_index_loading");
      assert.equal(fallback.available, false);
    } finally {
      recovery.db.exec("ROLLBACK");
      allowFallback.resolve();
      await outcome;
    }

    assert.equal((await rebuilding).items[0].notePath, "Recovery.md");
    assert.equal((await semantic(status)).capability.state, "ready");
    // Make a second query rebuild as well. The legacy file must no longer gate it.
    await writeVector("ReindexedAfterRecovery.md");
    recovery.forceRefresh();
    assert.equal((await recovery.getSnapshot()).items[0].notePath, "ReindexedAfterRecovery.md");
    assert.equal(recovery.db.prepare("PRAGMA user_version").get().user_version, 0,
      "the second search did not retry the abandoned import");
    assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, 0);
    console.log("PASS migration deadline falls back to the source and reports loading until recovery");
  } finally {
    recovery.db.close();
    legacy.close();
  }
}

try {
  await verifyLegacyTimeoutRecovery();
  // A query can join the load of a validated index with a usable provider.
  const loading = await semantic(
    options(slowProbe, () => ({
      startedAt: Date.now(),
      persistedVectorCount: 7459,
    })),
  );
  assert.equal(loading.capability.state, "degraded");
  assert.equal(loading.capability.available, true);
  assert.equal(loading.capability.authorized, true);
  assert.equal(loading.capability.reasonCode, "semantic_index_loading");
  assert.equal(loading.capability.nextAction, "wait_for_semantic_index");
  assert.ok(
    loading.elapsed >= 2400 && loading.elapsed < 2900,
    "the health inspection keeps its bounded wait",
  );

  // A persisted index is not enough: the query provider must be buildable now.
  const noProvider = await semantic(
    options(
      slowProbe,
      () => ({ startedAt: Date.now(), persistedVectorCount: 7459 }),
      async () => "unusable",
    ),
  );
  assert.equal(noProvider.capability.state, "unavailable");
  assert.equal(noProvider.capability.reasonCode, "semantic_embedder_unavailable");
  assert.equal(noProvider.capability.nextAction, "configure_query_embedder");

  // A provider check that does not finish is no evidence either.
  // Probe deadline timers are unref'd; keep the loop alive while they run.
  const keepAlive = setInterval(() => {}, 1_000);
  const unknownProvider = await semantic(
    options(
      slowProbe,
      () => ({ startedAt: Date.now(), persistedVectorCount: 7459 }),
      () => new Promise(() => {}),
    ),
  );
  assert.equal(unknownProvider.capability.state, "unavailable");
  assert.equal(unknownProvider.capability.available, false);
  assert.equal(unknownProvider.capability.reasonCode, "semantic_index_loading");
  assert.equal(unknownProvider.capability.nextAction, "wait_for_semantic_index");
  clearInterval(keepAlive);

  // A buildable provider can serve the validated index once the load finishes.
  const unverified = await semantic(
    options(
      slowProbe,
      () => ({ startedAt: Date.now(), persistedVectorCount: 7459 }),
      async () => "unverified",
    ),
  );
  assert.equal(unverified.capability.state, "degraded");
  assert.equal(unverified.capability.available, true);
  assert.equal(unverified.capability.reasonCode, "semantic_index_loading");

  // A first load with no persisted evidence is named, but not certified.
  const firstLoad = await semantic(
    options(slowProbe, () => ({ startedAt: Date.now(), persistedVectorCount: 0 })),
  );
  assert.equal(firstLoad.capability.state, "unavailable");
  assert.equal(firstLoad.capability.available, false);
  assert.equal(firstLoad.capability.reasonCode, "semantic_index_loading");
  assert.equal(firstLoad.capability.nextAction, "wait_for_semantic_index");

  // A load older than the grace period is a real timeout.
  const stale = await semantic(
    options(slowProbe, () => ({
      startedAt: Date.now() - SEMANTIC_INITIAL_LOAD_GRACE_MS - 1000,
      persistedVectorCount: 7459,
    })),
  );
  assert.equal(stale.capability.state, "degraded");
  assert.equal(stale.capability.reasonCode, "probe_slow");
  assert.equal(stale.capability.available, false);
  assert.equal(stale.capability.authorized, false);

  // Without a load in flight the deadline supplies no availability proof.
  const idle = await semantic(options(slowProbe, () => null));
  assert.equal(idle.capability.reasonCode, "probe_slow");
  assert.equal(idle.capability.available, false);
  assert.equal(idle.capability.authorized, false);

  // Once the cache is loaded the probe answers in time and the capability is ready.
  const loaded = await semantic(
    options(async () => ({ vectorCount: 7459, embedderReady: true }), () => ({
      startedAt: Date.now(),
      persistedVectorCount: 7459,
    })),
  );
  assert.equal(loaded.capability.state, "ready");
  assert.equal(loaded.capability.reasonCode, "ready");

  // The real cache reports an in-flight load and its persisted evidence.
  await writeFile(
    path.join(source, "vectors.json"),
    JSON.stringify([{ path: "Test.md", embedding: [0.1, 0.3] }]),
    "utf8",
  );
  const service = new SemanticCacheService(source, db, 60000);
  try {
    assert.equal(service.loadInProgress(), null, "idle cache reports no load");
    await service.getSnapshot();
    assert.equal(service.loadInProgress(), null, "a finished load is released");

    await writeFile(
      path.join(source, "vectors.json"),
      JSON.stringify([{ path: "Next.md", embedding: [0.2, 0.4] }]),
      "utf8",
    );
    service.forceRefresh();
    const actualLoad = service.loadSource.bind(service);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    service.loadSource = async (...args) => {
      await gate;
      return actualLoad(...args);
    };
    const before = Date.now();
    const probing = service.probeReadiness();
    const inFlight = service.loadInProgress();
    assert.ok(inFlight, "a readiness validation in flight is reported");
    assert.ok(inFlight.startedAt >= before && inFlight.startedAt <= Date.now());
    assert.equal(
      inFlight.persistedVectorCount,
      1,
      "the persisted manifest of the previous load is the evidence",
    );
    release();
    const observed = await probing;
    assert.equal(observed.vectorCount, 1);
    assert.equal(service.loadInProgress(), null, "the load marker is released");
    service.loadSource = actualLoad;

    // Warm database, cold memory (a restart): the startup query and a probe
    // share one cache decode instead of two.
    await service.getSnapshot();
    service.forceRefresh();
    let decodes = 0;
    const decode = service.loadSnapshotFromDb.bind(service);
    service.loadSnapshotFromDb = (manifest) => {
      decodes += 1;
      return decode(manifest);
    };
    const [snapshot, joined] = await Promise.all([
      service.getSnapshot(),
      service.probeReadiness(),
    ]);
    assert.equal(decodes, 1, "the probe joins the in-flight query snapshot");
    assert.equal(joined.vectorCount, snapshot.items.length);
    service.loadSnapshotFromDb = decode;
  } finally {
    service.db.close();
  }

  console.log(
    "PASS semantic probe during a cold cache load: usable semantic_index_loading with a validated index and buildable provider, probe_slow once stale",
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
