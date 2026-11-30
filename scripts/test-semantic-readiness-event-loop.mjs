import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";

const root = await mkdtemp(path.join(os.tmpdir(), "semantic-readiness-loop-"));
const source = path.join(root, ".smart-env");
const sources = path.join(source, "smart_sources");
const blocks = path.join(source, "smart_blocks");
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
const maxRefreshDelayMs = 250;

process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
process.env.OBSIDIAN_VAULT = root;
process.env.OBSIDIAN_SHARED_CACHE_DB_PATH = dbPath;
process.env.SEMANTIC_SEARCH_PREWARM = "false";
process.env.MCP_LOG_LEVEL = "error";

const { SemanticCacheService } = await import(
  "../dist/services/semanticCache.js"
);

async function observe(run) {
  const delay = monitorEventLoopDelay({ resolution });
  delay.enable();
  try {
    // Install the first libuv sample, then include one sample after readiness.
    await setTimeout(3 * resolution);
    delay.reset();
    const result = await run();
    await setTimeout(3 * resolution);
    return { result, delayMs: delay.max / 1e6 };
  } finally {
    delay.disable();
  }
}

function assertReady(result) {
  assert.equal(result.vectorCount, vectorCount);
  assert.equal(result.dominantDimension, dimension);
}

try {
  await mkdir(blocks, { recursive: true });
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
  const record = (notePath, index) => {
    const embedding = {
      default: {
        [fingerprint]: {
          file: fingerprint,
          file_i: index,
          read_hash: "fixture",
        },
      },
    };
    return (
      JSON.stringify("smart_sources:" + notePath) +
      ": " +
      JSON.stringify({
        path: notePath,
        last_read: { hash: "fixture" },
        embedding,
        blocks_data: {
          "#Section": {
            lines: [1, 2],
            last_read: { hash: "fixture" },
            embedding,
          },
        },
      })
    );
  };
  const records = Array.from({ length: vectorCount }, (_, index) =>
    record("Fixture-" + index + ".md", index),
  );
  await writeFile(
    path.join(sources, "smart_sources.ajson"),
    records.join(",\n"),
    "utf8",
  );
  await writeFile(
    path.join(sources, fingerprint),
    Buffer.alloc(vectorCount * dimension * 4, Buffer.from([0, 0, 128, 62])),
  );

  await writeFile(
    path.join(blocks, fingerprint),
    Buffer.alloc(vectorCount * dimension * 4, Buffer.from([0, 0, 128, 62])),
  );

  const initial = new SemanticCacheService(source, dbPath, 60_000);
  let sourceDelay;
  let rebuildDelay;
  try {
    const readiness = await observe(() => initial.probeReadiness());
    assertReady(readiness.result);
    sourceDelay = readiness.delayMs;
    assert.equal(
      initial.getStats().manifest,
      null,
      "readiness must not persist the source",
    );
    await initial.getSnapshot();
    // Simulate Smart Connections publishing an updated source signature.
    await appendFile(
      path.join(sources, "smart_sources.ajson"),
      ",\n" +
        '"smart_sources:Fixture-0.md": null,\n' +
        record("Reindexed.md", 0),
      "utf8",
    );
    initial.forceRefresh();
    const rebuild = await observe(() => initial.getSnapshot());
    assert.equal(rebuild.result.vectorCount, vectorCount);
    assert.ok(
      rebuild.result.items.some((item) => item.notePath === "Reindexed.md"),
    );
    assert.ok(
      rebuild.result.items.every((item) => item.notePath !== "Fixture-0.md"),
    );
    assert.equal(
      initial.getStats().manifest.sourceSignature,
      rebuild.result.sourceSignature,
    );
    rebuildDelay = rebuild.delayMs;
  } finally {
    initial.db.close();
  }
  const reopened = new SemanticCacheService(source, dbPath, 60_000);
  let cacheDelay;
  try {
    const readiness = await observe(() => reopened.probeReadiness());
    assertReady(readiness.result);
    cacheDelay = readiness.delayMs;
  } finally {
    reopened.db.close();
  }

  const sectionsDb = path.join(root, "sections.sqlite");
  const sectionSource = new SemanticCacheService(source, sectionsDb, 60_000);
  let sectionSourceDelay;
  let sectionSignature;
  try {
    const sections = await observe(() => sectionSource.getSectionSnapshot());
    assert.equal(sections.result.refs.length, vectorCount);
    assert.equal(sections.result.vectors.length, vectorCount * dimension);
    assert.equal(sections.result.vectors[0], 0.25);
    assert.equal(sectionSource.getStats().manifest.vectorCount, vectorCount);
    sectionSourceDelay = sections.delayMs;
    sectionSignature = sections.result.sourceSignature;
  } finally {
    sectionSource.db.close();
  }
  const sectionCache = new SemanticCacheService(source, sectionsDb, 60_000);
  let sectionCacheDelay;
  try {
    const sections = await observe(() => sectionCache.getSectionSnapshot());
    assert.equal(sections.result.sourceSignature, sectionSignature);
    assert.equal(sections.result.refs.length, vectorCount);
    assert.equal(sections.result.vectors[0], 0.25);
    sectionCacheDelay = sections.delayMs;
  } finally {
    sectionCache.db.close();
  }

  const refreshEvidence = `rebuild ${rebuildDelay.toFixed(1)} ms, cold sections ${sectionSourceDelay.toFixed(1)} ms, cached sections ${sectionCacheDelay.toFixed(1)} ms`;
  assert.ok(
    Math.max(rebuildDelay, sectionSourceDelay, sectionCacheDelay) <
      maxRefreshDelayMs,
    `semantic refresh blocked the event loop (${refreshEvidence}, ceiling ${maxRefreshDelayMs} ms)`,
  );
  console.log(
    `PASS semantic refresh keeps the event loop responsive (${refreshEvidence})`,
  );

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
