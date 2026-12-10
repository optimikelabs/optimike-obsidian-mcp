import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import workerThreads from "node:worker_threads";
import { sealGeneration, sourceLine, vectorFiles } from "./semantic-index/generation.mjs";
import { activateGeneration } from "./fixtures/semantic-generation-pointer.mjs";
import { semanticVaultBinding } from "../dist/services/semanticVaultBinding.js";
import { smartModelFingerprint, smartTextHash } from "../dist/services/smartEnvV3.js";
import { readBitNetHealthProfile } from "../dist/services/semanticEncoderProfile.js";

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
      ]).concat("import(url);").join("\n"), { ...options, eval: true, workerData: { url: url.href, flags } });
      if (semantic) semanticWorkers.push(Object.assign(this, { exited: once(this, "exit") }));
      this.semantic = semantic;
    }

    postMessage(...args) {
      if (this.semantic) {
        const worker = this;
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
    // One search, then the end of the last semantic job posted for it: the next search finds the worker idle.
    const search = async () => {
      const { hybridSearch } = await searchHeadless({ query: "zzqxw", mode: "ranked", responseMode: "compact", page: 1,
        pageSize: 10, maxMatchesPerFile: 1, contextLength: 50, freshRead: true }, { sinceDate: null, untilDate: null });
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
    await semanticWorkers[0].exited; // the worker that used its query encoder stops
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
