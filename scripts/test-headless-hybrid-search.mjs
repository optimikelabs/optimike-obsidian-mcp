import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import workerThreads from "node:worker_threads";
import { sealGeneration, sourceLine, vectorFiles } from "./semantic-index/generation.mjs";
import { semanticVaultBinding } from "../dist/services/semanticVaultBinding.js";
import { smartModelFingerprint, smartTextHash } from "../dist/services/smartEnvV3.js";

const sha256 = content => createHash("sha256").update(content).digest("hex");
const noMatch = "zzqxw";
const dates = { sinceDate: null, untilDate: null };
const model = { provider_key: "ollama", model_key: "synthetic", dimensions: 2 };
const fingerprint = smartModelFingerprint(model);
const files = vectorFiles(fingerprint);
const collisions = [
  ["Décision : option A retenue", "Décision : option Ł retenue"],
  ["采用方案甲", "采用方案2"],
];

const docs = Array.from({ length: 130 }, (_, i) => {
  const name = "Note-" + String(i).padStart(3, "0");
  const content = "# " + name + "\nSynthetic common phrase.\n## Second\nAnother common phrase.\n";
  const sectionScores = i === 128 ? [-0.95, 1] : [(131 - i) / 140, -0.99];
  return { path: "Notes/" + name + ".md", content, noteScore: (130 - i) / 140,
    sectionScores, scale: i === 122 ? 100 : 1 };
});
docs[0].content = "\uFEFF# Note-000\r\nSynthetic common phrase.\r\n## Second\r\nAnother common phrase.\r\n";
const changed = collisions.map(([before, after], i) => ({
  path: "Decisions/Choice-" + i + ".md", content: before, after, noteScore: 0.99 - i / 10, sectionScores: [1],
}));
const traps = [".hidden", "Excluded"].map(folder => ({
  path: folder + "/Trap.md", content: "Synthetic common phrase.", noteScore: 1, sectionScores: [1],
}));

function row(score, scale = 1) {
  const buffer = Buffer.alloc(8);
  buffer.writeFloatLE(score * scale);
  buffer.writeFloatLE(Math.sqrt(1 - score ** 2) * scale, 4);
  return buffer;
}

async function generation(root, vaultBinding, id, indexed, { legacy = false, importSection = false } = {}) {
  const directory = path.join(root, "generations", id);
  for (const folder of ["smart_sources", "smart_blocks", "embedding_models"]) {
    await mkdir(path.join(directory, folder), { recursive: true });
  }
  const sources = {};
  const noteRows = [];
  const sectionRows = [];
  const records = indexed.map(doc => {
    const lines = doc.content.split("\n");
    const note = { row: noteRows.length, readHash: smartTextHash(doc.content) };
    noteRows.push(row(doc.noteScore, doc.scale));
    const blocks = {};
    for (const [i, score] of doc.sectionScores.entries()) {
      const start = i === 0 ? 1 : 3;
      const end = doc.sectionScores.length === 1 ? lines.length : start + 1;
      blocks["#Part" + i] = {
        row: sectionRows.length, lines: [start, end], readHash: smartTextHash(lines.slice(start - 1, end).join("\n")),
        ...(importSection && i === 0 && { provenance: "sc-hash32" }),
      };
      sectionRows.push(row(score));
    }
    const source = { sha256: sha256(doc.content), note, blocks };
    sources[doc.path] = source;
    return sourceLine(doc.path, source, fingerprint);
  });
  await writeFile(path.join(directory, files.notes), Buffer.concat(noteRows));
  await writeFile(path.join(directory, files.sections), Buffer.concat(sectionRows));
  await writeFile(path.join(directory, "smart_sources/smart_sources.ajson"), records.join(""));
  await sealGeneration(directory, {
    model, fingerprint, builtAt: new Date().toISOString(), generation: id, vaultBinding,
    stats: { notes: noteRows.length, sections: sectionRows.length },
    coverage: { indexedNotes: noteRows.length, indexedSections: sectionRows.length, candidateNotes: noteRows.length },
    ...(!legacy && { sources }),
  });
  return directory;
}

// Reference order from #246: three truncated lists, reciprocal rank sum and top_k.
// This fixture uses strictly ordered cosine scores except for a deliberate path tie.
function referenceOrder(lexical, indexed) {
  const by = score => indexed.toSorted((a, b) => score(b) - score(a) || (a.path < b.path ? -1 : 1))
    .map(doc => doc.path);
  const ranks = new Map();
  for (const list of [lexical, by(doc => doc.noteScore), by(doc => Math.max(...doc.sectionScores))]) {
    list.slice(0, 100).forEach((name, i) => ranks.set(name, (ranks.get(name) ?? 0) + 1 / (21 + i)));
  }
  return [...ranks].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).slice(0, 100).map(([name]) => name);
}

test("semantic grace is bounded even when the worker never replies", async () => {
  const { beginHybridSearch } = await import("../dist/services/headlessHybridSearch.js");
  const { port1, port2 } = new workerThreads.MessageChannel();
  const read = beginHybridSearch(port1);
  try {
    port2.postMessage("encoding");
    await once(port1, "message");
    const reply = await Promise.race([read.finish(), delay(1_000, null, { ref: false })]);
    assert.equal(reply?.semanticStatus, "slow");
    assert.match(reply.reason, /loading/);
  } finally {
    read.close();
    port2.close();
  }
});

test("lexical fallback skips the grace period when vector loading is announced", async () => {
  const { beginHybridSearch } = await import("../dist/services/headlessHybridSearch.js");
  for (const alreadyLoading of [false, true]) {
    const { port1, port2 } = new workerThreads.MessageChannel();
    const read = beginHybridSearch(port1);
    try {
      const ready = once(port1, "message");
      const waiting = alreadyLoading ? undefined : read.finish();
      port2.postMessage("loading");
      await ready;
      const reply = await Promise.race([waiting ?? read.finish(), nextTurn(null)]);
      assert.equal(reply?.semanticStatus, "slow");
    } finally {
      read.close();
      port2.close();
    }
  }
});

test("a responsive encoder can complete within the semantic grace period", async () => {
  const { beginHybridSearch } = await import("../dist/services/headlessHybridSearch.js");
  const { port1, port2 } = new workerThreads.MessageChannel();
  const read = beginHybridSearch(port1);
  try {
    port2.postMessage("encoding");
    await once(port1, "message");
    const result = { mode: "lexical", semanticStatus: "unavailable", reason: "Encoder failed." };
    const [reply] = await Promise.all([read.finish(), delay(20).then(() => port2.postMessage(result))]);
    assert.deepEqual(reply, result);
  } finally {
    read.close();
    port2.close();
  }
});

test("headless hybrid ranking, generation validation and lexical fallback", { timeout: 90_000 }, async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "headless-fusion-")));
  const vault = path.join(root, "vault");
  const pointer = path.join(root, "CURRENT");
  const activate = id => writeFile(pointer, id + "\n");
  const indexed = [...traps, ...docs, ...changed];
  const put = async doc => {
    const file = path.join(vault, doc.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, doc.content);
  };
  let beforeReply;
  let mode = "ok";
  let embeds = 0;
  const encoder = createServer(async (_req, res) => {
    embeds++;
    const action = beforeReply;
    beforeReply = undefined;
    await action?.();
    if (mode === "fail") res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ embeddings: [mode === "incompatible" ? [1] : [1, 0]] }));
  });
  encoder.listen(0, "127.0.0.1");
  await once(encoder, "listening");
  const NativeWorker = workerThreads.Worker;
  let semanticStarts = 0;
  let lexicalStarts = 0;
  let semanticPosts = 0;
  const hold = new Int32Array(new SharedArrayBuffer(4));
  workerThreads.Worker = class extends NativeWorker {
    constructor(url, options) {
      if (!url.href.endsWith("/headlessHybridSearchWorker.js")) {
        lexicalStarts++;
        super(url, options);
        return;
      }
      semanticStarts++;
      // A synchronous stall in the semantic worker models a cold vector load.
      super([
        "const { workerData } = require('node:worker_threads');",
        "Atomics.wait(workerData.hold, 0, 0, 15_000);",
        "import(workerData.url);",
      ].join("\n"), { ...options, eval: true, workerData: { hold, url: url.href } });
      this.semantic = true;
    }

    postMessage(...args) {
      if (this.semantic) semanticPosts++;
      return super.postMessage(...args);
    }
  };
  syncBuiltinESMExports();
  try {
    for (const doc of indexed) await put(doc);
    const binding = semanticVaultBinding(vault, await lstat(vault, { bigint: true }));
    const first = await generation(root, binding, "first", indexed);
    const reversed = docs.map(doc => ({ ...doc, noteScore: -doc.noteScore,
      sectionScores: doc.sectionScores.map(score => -score) }));
    await generation(root, binding, "second", [...traps, ...reversed, ...changed]);
    await generation(root, binding, "legacy", indexed, { legacy: true });
    await generation(root, binding, "imported", changed, { importSection: true });
    await generation(root, binding, "notes-only", changed.map(doc => ({ ...doc, sectionScores: [] })));
    const oversized = await generation(root, binding, "oversized", changed);
    const manifestFile = path.join(oversized, "generation.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    manifest.vectors.notes.count = manifest.coverage.indexedNotes = manifest.coverage.candidateNotes = 60_001;
    await truncate(path.join(oversized, files.notes), 60_001 * 8);
    await writeFile(manifestFile, JSON.stringify(manifest));
    await activate("first");
    Object.assign(process.env, {
      OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_HEADLESS_SEARCH: "true",
      OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true", OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Excluded/",
      OBSIDIAN_VAULT: vault, SMART_ENV_GENERATION_POINTER: pointer,
      SMART_ENV_QUERY_FINGERPRINT: fingerprint, QUERY_EMBEDDER: "ollama",
      QUERY_EMBEDDER_MODEL: model.model_key, ENABLE_QUERY_EMBEDDING: "true",
      OLLAMA_BASE_URL: "http://127.0.0.1:" + encoder.address().port,
    });
    const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
    const run = (extra = {}) => searchHeadless({
      query: noMatch, mode: "ranked", responseMode: "compact", page: 1, pageSize: 100,
      maxMatchesPerFile: 3, contextLength: 100, freshRead: true, ...extra,
    }, dates);
    const settled = async (extra = {}) => {
      for (let attempt = 0; attempt < 30; attempt++) {
        const outcome = await run(extra);
        if (outcome.hybridSearch.semanticStatus !== "slow") return outcome;
        await delay(50);
      }
      assert.fail("Semantic preparation never settled");
    };
    const lexical = async args => {
      process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH = "false";
      try {
        return await run(args);
      } finally {
        process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH = "true";
      }
    };
    const order = result => result.results.map(hit => hit.path);
    const decisionScope = { searchInPath: "Decisions" };
    const cold = await Promise.race([run(decisionScope), delay(5_000, null, { ref: false })]);
    assert.equal(cold?.hybridSearch.semanticStatus, "slow", "Lexical response must finish during a blocking cold load");
    assert.equal(cold.totalFilesFound, 0);
    assert.equal(embeds, 0);
    assert.equal(semanticStarts, 1);
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    assert.equal(semanticPosts, 1, "A loading worker must not queue a second query");
    Atomics.store(hold, 0, 1);
    Atomics.notify(hold, 0);

    const lexicalOnly = await lexical({ query: "common phrase" });
    assert.equal(lexicalOnly.totalFilesFound, 130);
    assert.equal(lexicalOnly.hybridSearch, undefined);
    const ranked = await settled({ query: "common phrase" });
    assert.equal(ranked.hybridSearch.semanticStatus, "ready");
    assert.equal(ranked.hybridSearch.freshness, "sha256");
    assert.deepEqual(order(ranked), referenceOrder(order(lexicalOnly), [...docs, ...changed]));
    const moreLexical = await lexical({ query: "common phrase", page: 2 });
    assert.equal(moreLexical.results.length, 30);
    assert.equal(moreLexical.totalFilesFound, 130);
    const none = await settled();
    assert.equal(none.totalFilesFound, 100);
    assert.equal(none.totalMatchesFound, 0);
    assert.deepEqual(order(none), referenceOrder([], [...docs, ...changed]));
    assert.equal((await lexical()).totalFilesFound, 0);
    const page1 = await settled({ pageSize: 50 });
    const page2 = await settled({ page: 2, pageSize: 50 });
    assert.deepEqual([...order(page1), ...order(page2)], order(none));
    assert.equal((await settled({ page: 3, pageSize: 50 })).results.length, 0);

    // Check that the short-lived lexical slot comes back without restarting semantics.
    const lexicalBefore = lexicalStarts;
    await delay(10_600);
    const afterIdle = await settled(decisionScope);
    assert.equal(afterIdle.hybridSearch.semanticStatus, "ready");
    assert.ok(lexicalStarts > lexicalBefore);
    assert.equal(semanticStarts, 1);

    const unindexed = { path: "Decisions/New.md", content: "Not indexed." };
    await put(unindexed);
    const partial = await settled(decisionScope);
    assert.equal(partial.hybridSearch.semanticStatus, "partial");
    assert.equal(partial.hybridSearch.staleNotes, 0);
    assert.match(partial.hybridSearch.reason, /cover/);
    await rm(path.join(vault, unindexed.path));

    const lexicalOrder = await lexical({ query: "common phrase", searchInPath: "Notes" });
    beforeReply = () => activate("second");
    const replaced = await settled({ query: "common phrase", searchInPath: "Notes" });
    assert.equal(replaced.hybridSearch.mode, "lexical");
    assert.equal(replaced.hybridSearch.semanticStatus, "stale");
    assert.match(replaced.hybridSearch.reason, /changed/);
    assert.deepEqual(replaced.results, lexicalOrder.results);
    const reloaded = await settled({ searchInPath: "Notes" });
    assert.equal(reloaded.hybridSearch.generationId, "second");
    assert.deepEqual(order(reloaded), referenceOrder([], reversed));

    await activate("first");
    for (const doc of changed) {
      assert.equal(smartTextHash(doc.content), smartTextHash(doc.after));
      await put({ ...doc, content: doc.after });
    }
    const stale = await settled(decisionScope);
    assert.equal(stale.hybridSearch.semanticStatus, "stale");
    assert.deepEqual(stale.results, []);
    const mixed = await settled();
    assert.equal(mixed.hybridSearch.semanticStatus, "partial");
    assert.equal(mixed.hybridSearch.staleNotes, 2);
    assert.ok(changed.every(doc => !order(mixed).includes(doc.path)));
    await activate("legacy");
    const approximate = await settled(decisionScope);
    assert.equal(approximate.hybridSearch.semanticStatus, "partial");
    assert.equal(approximate.hybridSearch.freshness, "approximate");
    assert.match(approximate.hybridSearch.reason, /32-bit/);
    assert.equal(approximate.totalFilesFound, 2);
    await activate("imported");
    for (const doc of changed) await put(doc);
    const imported = await settled(decisionScope);
    assert.equal(imported.hybridSearch.semanticStatus, "partial");
    assert.equal(imported.hybridSearch.freshness, "approximate");
    await activate("notes-only");
    const notesOnly = await settled(decisionScope);
    assert.equal(notesOnly.hybridSearch.semanticStatus, "partial");
    assert.equal(notesOnly.hybridSearch.freshness, "sha256");
    assert.match(notesOnly.hybridSearch.reason, /no verified sections/);
    await activate("oversized");
    const budget = await settled(decisionScope);
    assert.equal(budget.hybridSearch.semanticStatus, "unavailable");
    assert.match(budget.hybridSearch.reason, /memory budget/);

    await activate("first");
    mode = "incompatible";
    assert.match((await settled(decisionScope)).hybridSearch.reason, /incompatible/);
    mode = "fail";
    const failed = await settled(decisionScope);
    assert.equal(failed.hybridSearch.semanticStatus, "unavailable");
    assert.match(failed.hybridSearch.reason, /encoder failed/);
    mode = "ok";
    const firstManifest = path.join(first, "generation.json");
    const goodManifest = await readFile(firstManifest, "utf8");
    await writeFile(firstManifest, JSON.stringify({ ...JSON.parse(goodManifest), fingerprint: "mf_incompatible" }));
    const wrongFingerprint = await settled(decisionScope);
    assert.equal(wrongFingerprint.hybridSearch.semanticStatus, "unavailable");
    assert.match(wrongFingerprint.hybridSearch.reason, /validation/);
    await writeFile(firstManifest, goodManifest);
    const record = path.join(first, "smart_sources/smart_sources.ajson");
    const original = await readFile(record, "utf8");
    await writeFile(record, original + "\n");
    const corruptMetadata = await settled(decisionScope);
    assert.equal(corruptMetadata.hybridSearch.semanticStatus, "unavailable");
    assert.match(corruptMetadata.hybridSearch.reason, /validation/);
    await writeFile(record, original);
    await writeFile(path.join(first, files.notes), Buffer.alloc(indexed.length * 8));
    const corrupt = await settled(decisionScope);
    assert.equal(corrupt.hybridSearch.semanticStatus, "unavailable");
    assert.match(corrupt.hybridSearch.reason, /validation/);
  } finally {
    Atomics.store(hold, 0, 1);
    Atomics.notify(hold, 0);
    workerThreads.Worker = NativeWorker;
    syncBuiltinESMExports();
    encoder.closeAllConnections();
    await new Promise(resolve => encoder.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
