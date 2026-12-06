import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

async function createCache(t, vectorsJson) {
  const root = await mkdtemp(path.join(os.tmpdir(), "semantic-vector-encoding-"));
  const source = path.join(root, "source");
  const db = path.join(root, "cache.sqlite");
  let service;
  t.after(async () => {
    service?.db.close();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(source);
  await writeFile(path.join(source, "vectors.json"), vectorsJson, "utf8");
  Object.assign(process.env, {
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: source,
    OBSIDIAN_SHARED_CACHE_DB_PATH: db,
    MCP_LOG_LEVEL: "error",
    SEMANTIC_SEARCH_PREWARM: "false",
  });
  const { SemanticCacheService } = await import("../dist/services/semanticCache.js");
  service = new SemanticCacheService(source, db, 60_000);
  return { service, source };
}

test("semantic cache preserves vector encodings and recovers unreadable rows", async (t) => {
  const vec = [Math.PI, Number.MIN_VALUE, -0, 0.1, 1e100, -1e100, 1 / 3, 1.0000000000000002];
  const { service } = await createCache(
    t,
    '[{"path":"Note ✅.md","embedding":[3.141592653589793,5e-324,-0,0.1,1e100,-1e100,0.3333333333333333,1.0000000000000002]}]',
  );
  assert.deepEqual((await service.getSnapshot()).items[0].vec, vec);
  const readRow = service.db.prepare("SELECT note_path, vec_json FROM semantic_vectors");
  const row = readRow.get();
  const writeVector = service.db.prepare("UPDATE semantic_vectors SET vec_json = ? WHERE note_path = ?");
  const encoded = JSON.parse(row.vec_json);
  assert.equal(encoded.encoding, "float64le-base64-v1");
  assert.equal(encoded.length, 8);
  assert.equal(Buffer.from(encoded.data, "base64").length, 64);

  service.forceRefresh();
  const reloaded = await service.getSnapshot();
  assert.deepEqual(reloaded.items[0].vec, vec);
  assert.equal(Object.is(reloaded.items[0].vec[2], -0), true);

  const manifest = service.getStats().manifest;
  service.forceRefresh();
  assert.equal((await service.probeReadiness()).vectorCount, 1);
  assert.deepEqual(service.getStats().manifest, manifest, "observational readiness never rewrites the cache");
  for (const bad of [
    { ...encoded, encoding: "unknown" },
    { ...encoded, length: 7 },
    { ...encoded, data: encoded.data.slice(0, 4) },
    { ...encoded, data: "not-base64!" },
  ]) {
    writeVector.run(JSON.stringify(bad), row.note_path);
    service.forceRefresh();
    const rebuilt = await service.getSnapshot();
    assert.deepEqual(rebuilt.items[0].vec, vec, "an unreadable cache row is rebuilt from the source");
    assert.equal(JSON.parse(readRow.get().vec_json).encoding, "float64le-base64-v1",
      "the rebuilt row is persisted in the current encoding");
  }
  writeVector.run('{"encoding":"unknown"}', row.note_path);
  service.forceRefresh();
  assert.equal((await service.probeReadiness()).vectorCount, 1, "readiness reads the source when the cache is unreadable");
  assert.equal(readRow.get().vec_json, '{"encoding":"unknown"}', "readiness never rewrites the cache");

  writeVector.run("[null]", row.note_path);
  service.forceRefresh();
  await assert.rejects(
    () => service.probeReadiness(),
    (error) => error.message.includes("no valid vectors"),
    "a matching cache without any finite vectors cannot be certified from its manifest or a different source read",
  );

  const legacy = vec.map((value) => Object.is(value, -0) ? 0 : value);
  writeVector.run(JSON.stringify(legacy), row.note_path);
  service.forceRefresh();
  assert.deepEqual((await service.getSnapshot()).items[0].vec, legacy, "legacy numeric-array rows are still readable");
});

test("semantic cache worker reads cached rows across garbage collection", async (t) => {
  const vectors = [
    { path: "A.md", embedding: [0.25, 0.75] },
    { path: "B.md", embedding: [0.75, 0.25] },
  ];
  const { service, source } = await createCache(t, JSON.stringify(vectors));
  const { sourceSignature } = await service.getSnapshot();

  assert.equal(typeof globalThis.gc, "function", "run this test with --expose-gc");
  const timeoutMs = 10_000;
  const collectBetweenRows = new URL("./fixtures/semantic-cache-collect-between-rows.mjs", import.meta.url);
  const worker = new Worker(new URL("../dist/services/semanticCacheReadWorker.js", import.meta.url), {
    execArgv: ["--import", collectBetweenRows.href],
    workerData: {
      kind: "cacheSnapshot",
      dbPath: service.dbPath,
      smartEnvDir: source,
      signature: sourceSignature,
      deadlineAt: Date.now() + timeoutMs,
    },
  });
  try {
    const [snapshot] = await once(worker, "message", { signal: AbortSignal.timeout(timeoutMs) });
    assert.ok(snapshot, "expected a snapshot from the persisted cache");
    assert.deepEqual(
      snapshot.items.map(({ notePath, vec }) => [notePath, [...vec]]),
      vectors.map(({ path, embedding }) => [path, embedding]),
    );
  } finally {
    await worker.terminate();
  }
});
