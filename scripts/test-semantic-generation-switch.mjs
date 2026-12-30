import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import workerThreads from "node:worker_threads";
import { sealGeneration, sourceLine, vectorFiles } from "./semantic-index/generation.mjs";
import { activateGeneration } from "./fixtures/semantic-generation-pointer.mjs";
import { semanticVaultBinding } from "../dist/services/semanticVaultBinding.js";
import { smartModelFingerprint, smartTextHash } from "../dist/services/smartEnvV3.js";
import { readBitNetHealthProfile } from "../dist/services/semanticEncoderProfile.js";
import { fitsSemanticGenerationBudget } from "../dist/services/externalSemanticGeneration.js";
import { semanticGenerationBudget, SemanticGenerationBudgetError } from "../dist/services/semanticGenerationBudget.js";

const sha256 = content => createHash("sha256").update(content).digest("hex");

async function sealedGeneration(root, vault, id, docs, profile) {
  const directory = path.join(root, "generations", id);
  for (const folder of ["smart_sources", "smart_blocks", "embedding_models"]) await mkdir(path.join(directory, folder), { recursive: true });
  const fingerprint = smartModelFingerprint(profile.model);
  const files = vectorFiles(fingerprint);
  const vector = score => Buffer.from(new Float32Array([score, Math.sqrt(1 - score ** 2)]).buffer);
  const sources = {};
  const notes = [];
  const sections = [];
  const records = docs.map(doc => {
    const lines = doc.content.split("\n");
    const source = { sha256: sha256(doc.content), note: { row: notes.length, readHash: smartTextHash(doc.content) },
      blocks: { "#Part": { row: sections.length, lines: [1, lines.length], readHash: smartTextHash(lines.join("\n")) } } };
    notes.push(vector(doc.score));
    sections.push(vector(doc.score));
    sources[doc.path] = source;
    return sourceLine(doc.path, source, fingerprint);
  });
  await writeFile(path.join(directory, files.notes), Buffer.concat(notes));
  await writeFile(path.join(directory, files.sections), Buffer.concat(sections));
  await writeFile(path.join(directory, "smart_sources/smart_sources.ajson"), records.join(""));
  const chunking = { overLength: "skip inputs that exceed the BitNet context" };
  await sealGeneration(directory, {
    ...profile, chunking, lockHash: sha256(JSON.stringify({ model: profile.model, identity: profile.identity, chunking })),
    fingerprint, builtAt: new Date().toISOString(), generation: id,
    vaultBinding: semanticVaultBinding(vault, await lstat(vault, { bigint: true })),
    stats: { notes: notes.length, sections: sections.length }, sources,
    coverage: { indexedNotes: notes.length, indexedSections: sections.length, candidateNotes: notes.length },
  });
  return fingerprint;
}

// A query encoder stays resident in the semantic worker's heap once used. Observing or loading another generation
// next to it can exceed the worker's heap limit, and the process can abort instead of the worker failing alone.
test("a new generation is observed and loaded only in a worker that has not used a query encoder", { timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "generation-switch-")));
  const vault = path.join(root, "vault");
  const model = "synthetic-bitnet";
  const health = { model, model_sha256: "a".repeat(64), dims: 2, max_tokens: 512, query_context: 512,
    document_device: "cpu", query_device: "cpu", runtime: "bitnet.cpp", backend: "cpu", runtime_sha256: "b".repeat(64) };
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") res.end(JSON.stringify(health));
    else res.end(JSON.stringify({ model, results: [{ vector: [1, 0], tokens: 4, truncated: false, prefix_applied: false }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // flags[0] counts, in any semantic worker that has already posted "encoding", the generation manifests it reads
  // and the "loading" notices it posts. The lexical worker's 150 ms grace never expires: a search waits for the
  // semantic reply, or returns at once on the "loading" notice of a cold load.
  const flags = new Int32Array(new SharedArrayBuffer(4));
  const NativeWorker = workerThreads.Worker;
  const semanticWorkers = [];
  let outcome;
  let onSemanticJob;
  workerThreads.Worker = class extends NativeWorker {
    constructor(url, options) {
      const semantic = url.href.endsWith("/headlessHybridSearchWorker.js");
      super((semantic ? [
        "const { MessagePort, workerData: { url, flags } } = require('node:worker_threads');",
        "const fs = require('node:fs');",
        "let encoded = false;",
        "const post = MessagePort.prototype.postMessage;",
        "MessagePort.prototype.postMessage = function(message, ...args) {",
        "  if (message === 'encoding') encoded = true;",
        "  else if (message === 'loading' && encoded) Atomics.add(flags, 0, 1);",
        "  return post.call(this, message, ...args);",
        "};",
        "const read = fs.promises.readFile;",
        "fs.promises.readFile = function(file, ...args) {",
        "  if (encoded && String(file).endsWith('generation.json')) Atomics.add(flags, 0, 1);",
        "  return read.call(this, file, ...args);",
        "};",
      ] : [
        "const { workerData: { url } } = require('node:worker_threads');",
        "const setTimer = globalThis.setTimeout;",
        "globalThis.setTimeout = (callback, ms, ...args) => setTimer(callback, ms === 150 ? 2 ** 31 - 1 : ms, ...args);",
      ]).concat("import(url);").join("\n"), { ...options, eval: true, workerData: { ...options?.workerData, url: url.href, flags } });
      if (semantic) semanticWorkers.push(Object.assign(this, { exited: once(this, "exit"), jobs: 0,
        heapMb: options?.resourceLimits?.maxOldGenerationSizeMb }));
      this.semantic = semantic;
    }

    postMessage(...args) {
      if (this.semantic) {
        const worker = this;
        worker.jobs++;
        onSemanticJob?.(worker);
        outcome = new Promise(resolve => worker.on("message", function report(message) {
          if (message === "encoding") return;
          worker.off("message", report);
          resolve(message);
        }));
      }
      return super.postMessage(...args);
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    workerThreads.Worker = NativeWorker;
    syncBuiltinESMExports();
  });
  try {
    const docs = [{ path: "Notes/A.md", content: "# A\nAlpha.\n", score: 0.9 }, { path: "Notes/B.md", content: "# B\nBeta.\n", score: 0.1 }];
    for (const doc of docs) {
      await mkdir(path.dirname(path.join(vault, doc.path)), { recursive: true });
      await writeFile(path.join(vault, doc.path), doc.content);
    }
    const profile = readBitNetHealthProfile(health, model, "rev-1");
    const fingerprint = await sealedGeneration(root, vault, "one", docs, profile);
    await sealedGeneration(root, vault, "two", docs.map(doc => ({ ...doc, score: 1 - doc.score })), profile);
    const pointer = path.join(root, "CURRENT");
    await activateGeneration(pointer, "one");
    Object.assign(process.env, {
      OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_HEADLESS_SEARCH: "true", OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
      OBSIDIAN_VAULT: vault, SMART_ENV_GENERATION_POINTER: pointer, SMART_ENV_QUERY_FINGERPRINT: fingerprint,
      QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: model, ENABLE_QUERY_EMBEDDING: "true",
      OLLAMA_BASE_URL: "http://127.0.0.1:" + server.address().port,
    });
    const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
    const run = () => searchHeadless({ query: "zzqxw", mode: "ranked", responseMode: "compact", page: 1,
      pageSize: 10, maxMatchesPerFile: 1, contextLength: 50, freshRead: true }, { sinceDate: null, untilDate: null });
    // One search, then the end of the last semantic job posted for it: the next search finds the worker idle.
    const search = async () => {
      const { hybridSearch } = await run();
      return { hybridSearch, report: await outcome };
    };

    assert.equal((await search()).report.failure, undefined, "the cold search loads the first generation");
    const first = await search();
    assert.equal(first.hybridSearch.mode, "hybrid", JSON.stringify(first.hybridSearch));
    assert.equal(first.hybridSearch.generationId, "one");
    assert.equal(semanticWorkers.length, 1);

    await activateGeneration(pointer, "two");
    const switched = await search();
    assert.equal(switched.report.failure, undefined, "the switching job loads the new generation");
    assert.equal(switched.hybridSearch.semanticStatus, "slow", "the switching search answers from its lexical fallback");
    const second = await search();
    assert.equal(second.hybridSearch.mode, "hybrid", JSON.stringify(second.hybridSearch));
    assert.equal(second.hybridSearch.generationId, "two");

    assert.equal(Atomics.load(flags, 0), 0, "no worker observes or loads a generation after using its query encoder");
    assert.equal(semanticWorkers.length, 2, "a fresh worker loads the new generation");
    assert.deepEqual(semanticWorkers.map(worker => worker.heapMb), [256, 256], "the default heap budget is unchanged");
    await semanticWorkers[0].exited; // the worker that used its query encoder stops

    // Same manifest, newer vector file: only the cache key changes, so the check before the index load hands the job on.
    const later = new Date(Date.now() + 60_000);
    await utimes(path.join(root, "generations", "two", vectorFiles(fingerprint).notes), later, later);
    assert.equal((await search()).report.failure, undefined, "the job after a vector file change loads the index");
    const reindexed = await search();
    assert.equal(reindexed.hybridSearch.mode, "hybrid", JSON.stringify(reindexed.hybridSearch));
    assert.equal(reindexed.hybridSearch.generationId, "two");
    assert.equal(Atomics.load(flags, 0), 0, "no index load next to a used query encoder when only the cache key changes");
    assert.equal(semanticWorkers.length, 3, "a fresh worker loads the index of the same manifest");
    await semanticWorkers[1].exited;

    // Same directory, manifest touched in place: its version changes, so the check before the observation hands the job on.
    await utimes(path.join(root, "generations", "two", "generation.json"), later, later);
    assert.equal((await search()).report.failure, undefined, "the job after a manifest change in place loads the generation");
    const reobserved = await search();
    assert.equal(reobserved.hybridSearch.mode, "hybrid", JSON.stringify(reobserved.hybridSearch));
    assert.equal(reobserved.hybridSearch.generationId, "two");
    assert.equal(Atomics.load(flags, 0), 0, "no manifest read next to a used query encoder when its version changes in place");
    assert.equal(semanticWorkers.length, 4, "a fresh worker observes the manifest changed in place");
    await semanticWorkers[2].exited;

    // A search that arrives while the fresh worker loads the handed-on job cold posts no second job to it: the
    // handed-on job holds the single semantic slot with its preparation deadline. Ordered by the dispatch, not by time.
    await activateGeneration(pointer, "one");
    const fresh = semanticWorkers.length;
    const handedOn = new Promise(resolve => {
      onSemanticJob = worker => {
        if (worker !== semanticWorkers[fresh]) return;
        onSemanticJob = undefined;
        resolve("handed on");
      };
    });
    const switching = run();
    assert.equal(await Promise.race([handedOn, switching.then(() => "answered", () => "failed")]), "handed on",
      "the switching job is handed to a fresh worker");
    await run();
    await switching;
    assert.equal(semanticWorkers[fresh].jobs, 1, "a search during the cold load posts no second job to the fresh worker");
    assert.equal((await outcome).failure, undefined, "the handed-on job loads the generation");
    const back = await search();
    assert.equal(back.hybridSearch.mode, "hybrid", JSON.stringify(back.hybridSearch));
    assert.equal(back.hybridSearch.generationId, "one");
    assert.equal(Atomics.load(flags, 0), 0, "no worker observes or loads a generation after using its query encoder");
    assert.equal(semanticWorkers.length, fresh + 1, "one fresh worker per switch");
    await semanticWorkers[3].exited;

    // Both budget settings are read when a worker starts: the next fresh worker gets the configured heap and refuses a
    // generation above the configured row cap with the memory-budget reason, while the search still answers lexically.
    Object.assign(process.env, { OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "320", SMART_ENV_GENERATION_MAX_ROWS: "3" });
    t.after(() => { delete process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB; delete process.env.SMART_ENV_GENERATION_MAX_ROWS; });
    await activateGeneration(pointer, "two");
    const capped = await search();
    assert.equal(semanticWorkers.at(-1).heapMb, 320, "the configured heap budget reaches the fresh worker");
    assert.equal(capped.hybridSearch.mode, "lexical", JSON.stringify(capped.hybridSearch));
    assert.equal(capped.hybridSearch.semanticStatus, "unavailable");
    assert.equal(capped.hybridSearch.reason, "The external semantic generation exceeds the hybrid search memory budget.");
    assert.equal(capped.report.failure.reason, capped.hybridSearch.reason, "the refusal is remembered for its generation");
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("budget settings keep their defaults, accept bounded integers and refuse anything else", async () => {
  assert.deepEqual(semanticGenerationBudget({}), { maxRows: 60_000, heapMb: 256 });
  assert.deepEqual(semanticGenerationBudget({ SMART_ENV_GENERATION_MAX_ROWS: "88000", OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "640" }),
    { maxRows: 88_000, heapMb: 640 });
  for (const [setting, value] of [["SMART_ENV_GENERATION_MAX_ROWS", "88001"], ["SMART_ENV_GENERATION_MAX_ROWS", "0"],
    ["SMART_ENV_GENERATION_MAX_ROWS", "1e5"], ["SMART_ENV_GENERATION_MAX_ROWS", ""], ["OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB", "255"],
    ["OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB", "1025"], ["OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB", " 640"],
    ["OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB", "640.5"]]) {
    assert.throws(() => semanticGenerationBudget({ [setting]: value }),
      error => error instanceof SemanticGenerationBudgetError && error.setting === setting, `${setting}=${value}`);
  }
  // A row limit above the default needs the heap it was qualified with, not the default heap.
  assert.throws(() => semanticGenerationBudget({ SMART_ENV_GENERATION_MAX_ROWS: "60001", OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "639" }),
    error => error.setting === "OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB");
  assert.deepEqual(semanticGenerationBudget({ SMART_ENV_GENERATION_MAX_ROWS: "60001", OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "640" }),
    { maxRows: 60_001, heapMb: 640 });

  // A raised row cap never lifts the byte limits on vectors and metadata.
  const generation = (rows, dimensions, metadataBytes = 0n) => ({ metadataBytes, manifest: { model: { dimensions },
    vectors: { notes: { count: 1 }, sections: { count: rows - 1 } } } });
  assert.equal(fitsSemanticGenerationBudget(generation(60_000, 384)), true);
  assert.equal(fitsSemanticGenerationBudget(generation(60_001, 384)), false, "the default row cap is unchanged");
  assert.equal(fitsSemanticGenerationBudget(generation(88_000, 384), { maxRows: 88_000 }), true);
  assert.equal(fitsSemanticGenerationBudget(generation(88_001, 384), { maxRows: 88_000 }), false);
  assert.equal(fitsSemanticGenerationBudget(generation(50_000, 1024), { maxRows: 88_000 }), false, "160 MiB of vectors");
  assert.equal(fitsSemanticGenerationBudget(generation(10, 384, 48n * 1024n * 1024n + 1n), { maxRows: 88_000 }), false, "48 MiB of metadata");
  assert.equal(fitsSemanticGenerationBudget(generation(10, 4096), { maxRows: 88_000 }), true);
  assert.equal(fitsSemanticGenerationBudget(generation(10, 4097), { maxRows: 88_000 }), false, "4,096 dimensions");

  // The worker and the acquisition pass no limit: the guard reads the raised cap from the settings themselves.
  const raised = { SMART_ENV_GENERATION_MAX_ROWS: "88000", OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "640" };
  const saved = Object.fromEntries(Object.keys(raised).map(name => [name, process.env[name]]));
  Object.assign(process.env, raised);
  try {
    assert.equal(fitsSemanticGenerationBudget(generation(60_001, 384)), true, "the configured row cap is raised");
    assert.equal(fitsSemanticGenerationBudget(generation(88_000, 384)), true);
    assert.equal(fitsSemanticGenerationBudget(generation(88_001, 384)), false);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  // Startup validates both settings and names the setting and its bounds, never the refused value. The headless
  // settings make the budget the only issue, whichever test ran before.
  const loadConfig = settings => promisify(execFile)(process.execPath, ["--input-type=module", "--eval",
    'await import("./dist/config/index.js");'], { env: { ...process.env, OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: os.tmpdir(), ...settings } });
  await loadConfig({ SMART_ENV_GENERATION_MAX_ROWS: "88000", OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "640" });
  await assert.rejects(loadConfig({ SMART_ENV_GENERATION_MAX_ROWS: "120000" }), error =>
    /semantic_budget_invalid: SMART_ENV_GENERATION_MAX_ROWS must be an integer from 1 to 88000\./u.test(error.stderr) &&
    !error.stderr.includes("120000"));
  await assert.rejects(loadConfig({ OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "64" }), error =>
    /semantic_budget_invalid: OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB must be an integer from 256 to 1024\./u.test(error.stderr));
  await assert.rejects(loadConfig({ SMART_ENV_GENERATION_MAX_ROWS: "88000" }), error =>
    /semantic_budget_invalid: OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB must be at least 640 when SMART_ENV_GENERATION_MAX_ROWS exceeds 60000\./u.test(error.stderr));
});
