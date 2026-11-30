import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";

const root = await mkdtemp(path.join(os.tmpdir(), "semantic-readiness-loop-"));
const source = path.join(root, ".smart-env");
const sources = path.join(source, "smart_sources");
const models = path.join(source, "embedding_models");
const dbPath = path.join(root, "cache.sqlite");
const vectorCount = 7_335;
const dimension = 640;
// Fingerprint of the fixture's selected model and dimension.
const fingerprint = "mf_rj5l98";
const resolution = 5;
// Allow some host scheduling jitter in CI. The isolated-server performance
// target in profiling is tighter than this regression ceiling.
const maxDelayMs = 150;

process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
process.env.OBSIDIAN_VAULT = root;
process.env.OBSIDIAN_SHARED_CACHE_DB_PATH = dbPath;
process.env.SEMANTIC_SEARCH_PREWARM = "false";
process.env.MCP_LOG_LEVEL = "error";

const { SemanticCacheService } = await import(
  "../dist/services/semanticCache.js"
);

async function observe(service) {
  const delay = monitorEventLoopDelay({ resolution });
  delay.enable();
  try {
    // Install the first libuv sample, then include one sample after readiness.
    await setTimeout(3 * resolution);
    delay.reset();
    const result = await service.probeReadiness();
    await setTimeout(3 * resolution);
    assert.equal(result.vectorCount, vectorCount);
    assert.equal(result.dominantDimension, dimension);
    return delay.max / 1e6;
  } finally {
    delay.disable();
  }
}

try {
  await mkdir(sources, { recursive: true });
  await mkdir(models, { recursive: true });
  const key = "ollama#qwen";
  await writeFile(
    path.join(source, "smart_env.json"),
    JSON.stringify({
      embedding_models: { default_model_key: key },
    }),
    "utf8",
  );
  await writeFile(
    path.join(models, "embedding_models.ajson"),
    JSON.stringify("embedding_models:" + key) +
      ": " +
      JSON.stringify({
        provider_key: "ollama",
        model_key: "qwen3-embedding:0.6b",
        dims: dimension,
      }),
    "utf8",
  );
  const records = Array.from({ length: vectorCount }, (_, index) => {
    const notePath = "Fixture-" + index + ".md";
    return (
      JSON.stringify("smart_sources:" + notePath) +
      ": " +
      JSON.stringify({
        path: notePath,
        last_read: { hash: "fixture" },
        embedding: {
          default: {
            [fingerprint]: {
              file: fingerprint,
              file_i: index,
              read_hash: "fixture",
            },
          },
        },
      })
    );
  });
  await writeFile(
    path.join(sources, "smart_sources.ajson"),
    records.join(",\n"),
    "utf8",
  );
  await writeFile(
    path.join(sources, fingerprint),
    Buffer.alloc(vectorCount * dimension * 4, Buffer.from([0, 0, 128, 62])),
  );

  const initial = new SemanticCacheService(source, dbPath, 60_000);
  let sourceDelay;
  try {
    sourceDelay = await observe(initial);
    assert.equal(
      initial.getStats().manifest,
      null,
      "readiness must not persist the source",
    );
    await initial.getSnapshot();
  } finally {
    initial.db.close();
  }
  const reopened = new SemanticCacheService(source, dbPath, 60_000);
  let cacheDelay;
  try {
    cacheDelay = await observe(reopened);
  } finally {
    reopened.db.close();
  }

  const evidence = `source ${sourceDelay.toFixed(1)} ms, SQLite ${cacheDelay.toFixed(1)} ms`;
  assert.ok(
    Math.max(sourceDelay, cacheDelay) < maxDelayMs,
    `cold semantic readiness blocked the event loop (${evidence}, ceiling ${maxDelayMs} ms)`,
  );
  console.log(
    `PASS cold semantic readiness keeps the event loop responsive (${evidence})`,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
