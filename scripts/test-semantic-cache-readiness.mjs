#!/usr/bin/env node

import assert from "node:assert/strict";
import { mock } from "node:test";
import { mkdtemp, mkdir, rm, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

const root = await mkdtemp(path.join(os.tmpdir(), "semantic-readiness-"));
const source = path.join(root, ".smart-env");
const dbPath = path.join(root, "cache.sqlite");
await mkdir(source, { recursive: true });
const vectorFile = path.join(source, "vectors.json");
await writeFile(
  vectorFile,
  JSON.stringify([{ path: "Fixture.md", embedding: [0.25, 0.75] }]),
  "utf8",
);

process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
process.env.OBSIDIAN_VAULT = root;
process.env.OBSIDIAN_SHARED_CACHE_DB_PATH = dbPath;
process.env.LOGS_DIR = path.join(process.cwd(), "logs");
process.env.MCP_LOG_LEVEL = "error";
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const { SemanticCacheService } = await import(
  "../dist/services/semanticCache.js"
);
const { runSemanticWorker, SEMANTIC_WORKER_TIMEOUT_MS } = await import(
  "../dist/services/semanticCacheReads.js"
);
const { getQueryEmbedder } = await import("../dist/adapters/embed/index.js");
const service = new SemanticCacheService(source, dbPath, 60_000);

try {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = runSemanticWorker("source", { smartEnvDir: source });
    const timedOut = assert.rejects(pending, {
      code: "TIMEOUT",
      message: "Semantic worker did not finish within 30 seconds.",
    });
    mock.timers.tick(SEMANTIC_WORKER_TIMEOUT_MS);
    await timedOut;
  } finally {
    mock.timers.reset();
  }

  service.db.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(runSemanticWorker("persistNotes", {
      ...service.cacheWriteInput("synthetic", service.refreshGeneration),
      items: [],
      fileCount: 0,
    }), {
      code: "TIMEOUT",
      message: "The SQLite lock for the semantic cache did not clear.",
    });
  } finally {
    service.db.exec("ROLLBACK");
  }

  let validations = 0;
  const validate = service.validateReadiness.bind(service);
  service.validateReadiness = async () => { validations += 1; await new Promise(resolve => setTimeout(resolve, 20)); return validate(); };
  const concurrentProbes = await Promise.all(Array.from({length: 8}, () => service.probeReadiness()));
  assert.ok(concurrentProbes.every(result => result.vectorCount === 1));
  assert.equal(validations, 1, "concurrent read-only probes share one source scan");
  const observed = await service.probeReadiness();
  assert.equal(observed.vectorCount, 1);
  assert.equal(validations, 1, "a recently completed probe answers without repeating the scan");
  assert.equal(observed.dominantDimension, 2);
  observed.vectorCount = 0;
  assert.equal((await service.probeReadiness()).vectorCount, 1, "callers cannot mutate the cached readiness observation");
  assert.equal(
    service.getStats().manifest,
    null,
    "the read-only readiness probe must not persist or refresh a manifest",
  );

  // A 3 s cold read loses the 2.5 s capability race but keeps running; its
  // late success answers the next probe at once, still without persisting.
  service.forceRefresh();
  const actualLoad = service.loadSource.bind(service);
  service.loadSource = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return actualLoad(...args);
  };
  const race = () =>
    Promise.race([
      service.probeReadiness().then(() => "ready"),
      new Promise((resolve) => setTimeout(() => resolve("timed_out"), 2_500)),
    ]);
  assert.equal(await race(), "timed_out", "a slow cold read is abandoned at the deadline");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const retryStart = performance.now();
  assert.equal(await race(), "ready", "the abandoned probe's late success answers the retry");
  assert.ok(performance.now() - retryStart < 100, "the retry is served from the observation, not a new read");
  service.loadSource = actualLoad;
  assert.equal(service.getStats().manifest, null, "a late probe still never persists");

  await assert.rejects(
    () =>
      getQueryEmbedder({
        provider: "openai",
        vaultModel: observed.dominantModel,
        dimension: observed.dominantDimension,
      }),
    /OPENAI_API_KEY/u,
    "embedder setup must reject a missing required credential without a network call",
  );
  await assert.rejects(
    () =>
      getQueryEmbedder({
        provider: "auto",
        vaultModel: "sentence-transformers/all-MiniLM-L6-v2",
        dimension: 384,
      }),
    /Unsupported Smart Connections built-in model/u,
    "auto selection must refuse a built-in model without a known query profile",
  );

  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.vectorCount, 1);
  assert.equal(service.getStats().manifest.vectorCount, 1);

  const sourceStat = await stat(vectorFile);
  const oldSignature = createHash("sha1").update(JSON.stringify([
    { path: "vectors.json", mtimeMs: sourceStat.mtimeMs, size: sourceStat.size },
  ])).digest("hex");
  service.db.prepare("UPDATE semantic_manifest SET source_signature = ?, vector_count = 0").run(oldSignature);
  service.db.exec("DELETE FROM semantic_vectors");
  service.forceRefresh();
  const migrated = await service.getSnapshot();
  assert.equal(migrated.vectorCount, 1, "unchanged vault files must not reuse a snapshot from the old reader contract");
  assert.notEqual(migrated.sourceSignature, oldSignature);

  service.forceRefresh();
  assert.equal(service.readiness, null);
  await writeFile(vectorFile, "{ malformed semantic source", "utf8");
  await assert.rejects(
    () => service.probeReadiness(),
    /No embeddings found/u,
    "a stale persisted manifest must not make a malformed current source ready",
  );
  assert.equal(
    service.getStats().manifest.vectorCount,
    1,
    "the failed readiness probe must not rewrite the persisted cache",
  );
} finally {
  service.db.close();
  await rm(root, { recursive: true, force: true });
}

console.log(
  "Semantic cache readiness probe validates the current source without mutation.",
);
