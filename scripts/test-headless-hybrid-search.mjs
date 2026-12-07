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
import { activateGeneration } from "./fixtures/semantic-generation-pointer.mjs";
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

async function generation(root, vaultBinding, id, indexed, { legacy = false, importSection = false, importNote = false } = {}) {
  const directory = path.join(root, "generations", id);
  for (const folder of ["smart_sources", "smart_blocks", "embedding_models"]) {
    await mkdir(path.join(directory, folder), { recursive: true });
  }
  const sources = {};
  const noteRows = [];
  const sectionRows = [];
  const records = indexed.map(doc => {
    const lines = doc.content.split("\n");
    const note = { row: noteRows.length, readHash: smartTextHash(doc.content),
      ...(importNote && { provenance: "sc-hash32" }) };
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

// The first matching message of a worker. Listeners added before this one (the supervisor's) have run.
const notice = (worker, matches) => new Promise(resolve => {
  const listener = message => {
    if (!matches(message)) return;
    worker.off("message", listener);
    resolve(message);
  };
  worker.on("message", listener);
});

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

test("a responsive encoder can complete within the semantic grace period", async t => {
  const { beginHybridSearch } = await import("../dist/services/headlessHybridSearch.js");
  const { port1, port2 } = new workerThreads.MessageChannel();
  const read = beginHybridSearch(port1);
  // The test owns the grace clock: the reply comes 1 ms before it would expire, whatever the runner's speed.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    port2.postMessage("encoding");
    await once(port1, "message");
    const result = { mode: "lexical", semanticStatus: "unavailable", reason: "Encoder failed." };
    const reply = read.finish();
    t.mock.timers.tick(149);
    port2.postMessage(result);
    assert.deepEqual(await reply, result);
  } finally {
    read.close();
    port2.close();
  }
});

test("a semantic observation cannot load a rewritten manifest", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "headless-manifest-")));
  try {
    const { readExternalSemanticGeneration } = await import("../dist/services/externalSemanticGeneration.js");
    const directory = await generation(root, sha256("synthetic-vault"), "g1", changed);
    const file = path.join(directory, "generation.json");
    const original = await readFile(file, "utf8");
    const observation = { directory, manifest: JSON.parse(original), manifestDigest: sha256(original),
      sourceFiles: ["smart_sources/smart_sources.ajson"] };
    await writeFile(file, original + "\n");
    await assert.rejects(readExternalSemanticGeneration(observation), /manifest changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("headless hybrid ranking, generation validation and lexical fallback", { timeout: 90_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "headless-fusion-")));
  const vault = path.join(root, "vault");
  const pointer = path.join(root, "CURRENT");
  const activate = id => activateGeneration(pointer, id);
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
    if (mode === "hang") return;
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
  let semanticMode;
  let active;
  let lexicalWorker;
  let outcome;
  let expireJob;
  let expireIdle;
  let expireLexical;
  let clockOffset = 0;
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + clockOffset);
  const nativeTimeout = setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (callback.name === "expireSemanticJob") expireJob = { callback, ms };
    else if (ms === 10_000) expireLexical = callback;
    if (ms === 60_000) expireIdle = callback;
    return nativeTimeout(callback, ms, ...args);
  });
  const advanceRetry = () => { clockOffset += 30_001; };
  const crash = new Int32Array(new SharedArrayBuffer(4));
  // loads[0] counts generation loads; while loads[1] is 1 each load waits at that gate after announcing itself.
  const loads = new Int32Array(new SharedArrayBuffer(8));
  Atomics.store(loads, 1, 1);
  const hold = new Int32Array(new SharedArrayBuffer(4));
  // The 150 ms semantic grace runs in the lexical worker. The test owns it: it never expires unless grace[0] is 1,
  // then it expires at once. grace[1] counts the grace timers armed, to show that the interception still matches.
  const grace = new Int32Array(new SharedArrayBuffer(8));
  workerThreads.Worker = class extends NativeWorker {
    constructor(url, options) {
      if (!url.href.endsWith("/headlessHybridSearchWorker.js")) {
        lexicalStarts++;
        super([
          "const { workerData: { grace, url } } = require('node:worker_threads');",
          "const setTimer = globalThis.setTimeout;",
          "globalThis.setTimeout = (callback, ms, ...args) => {",
          "  if (ms !== 150) return setTimer(callback, ms, ...args);",
          "  Atomics.add(grace, 1, 1);",
          "  return setTimer(callback, Atomics.load(grace, 0) ? 0 : 2 ** 31 - 1, ...args);",
          "};",
          "import(url);",
        ].join("\n"), { ...options, eval: true, workerData: { grace, url: url.href } });
        lexicalWorker = this;
        return;
      }
      semanticStarts++;
      if (semanticMode === "start-failure") throw new Error("Injected worker startup failure");
      // The gates can delay a real vector read or model a stopped worker.
      super([
        "const { MessagePort, parentPort, workerData } = require('node:worker_threads');",
        "const { hold, loads, crash, mode, url } = workerData;",
        "if (mode === 'crash' || mode === 'port-close' || mode === 'stall') {",
        "  parentPort.on('message', ({ port }) => {",
        "    if (mode === 'port-close') { port.close(); return; }",
        "    port.postMessage('loading');",
        "    Atomics.wait(crash, 0, 0, 60_000);",
        "    process.exit(3);",
        "  });",
        "} else {",
        "  Atomics.wait(hold, 0, 0);",
        "  const post = MessagePort.prototype.postMessage;",
        "  MessagePort.prototype.postMessage = function(message, ...args) {",
        // Counted before it is sent: a lexical answer that follows this notice always sees the count.
        "    if (message === 'loading') Atomics.add(loads, 0, 1);",
        "    const sent = post.call(this, message, ...args);",
        "    if (message === 'loading') Atomics.wait(loads, 1, 1);",
        "    return sent;",
        "  };",
        "  import(url);",
        "}",
      ].join("\n"), { ...options, eval: true,
        workerData: { hold, loads, crash, mode: semanticMode, url: url.href } });
      active = this;
      this.semantic = true;
    }

    postMessage(...args) {
      if (this.semantic) {
        semanticPosts++;
        // The job's report to the supervisor, not its "encoding" notice, marks the end of the job.
        if (!semanticMode) outcome = notice(this, message => message !== "encoding");
      }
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
    await generation(root, binding, "imported-section", changed, { importSection: true });
    await generation(root, binding, "imported-note", changed, { importNote: true });
    const missing = await generation(root, binding, "missing-proof", changed);
    const missingFile = path.join(missing, "generation.json");
    const missingManifest = JSON.parse(await readFile(missingFile, "utf8"));
    delete missingManifest.sources[changed[0].path];
    await writeFile(missingFile, JSON.stringify(missingManifest));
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
    // Event ordering, never elapsed time, decides each outcome. With the grace held open, a search that
    // posts a semantic job waits for its reply, or for its "loading" notice when the job must first load a
    // generation; that load waits at the gate. One search, then: open the gate for its load if it started
    // one, and await the job's report to the supervisor, so the next search finds the semantic worker idle.
    const search = async (extra = {}) => {
      const posts = semanticPosts;
      const loadsBefore = Atomics.load(loads, 0);
      const result = await run(extra);
      const loaded = Atomics.load(loads, 0) > loadsBefore;
      if (loaded) {
        Atomics.store(loads, 1, 0);
        Atomics.notify(loads, 1);
      }
      if (semanticPosts > posts) await outcome;
      Atomics.store(loads, 1, 1);
      return { result, loaded };
    };
    // A search that loads a generation answers from its lexical fallback. The next search, ordered after
    // the end of that load, uses the loaded generation and cannot load it again.
    const settled = async (extra = {}) => {
      const first = await search(extra);
      if (!first.loaded) return first.result;
      const { result, loaded } = await search(extra);
      assert.equal(loaded, false, "the loaded generation is reused");
      return result;
    };
    // Generation invalidation: one search, whose encoder request runs `change` before replying, so the
    // generation changes after the search observed it and before its fusion. That search waits for the reply.
    const changedDuringSearch = async (change, extra) => {
      beforeReply = change;
      const { result, loaded } = await search(extra);
      assert.equal(beforeReply, undefined, "the encoder request of this search made the change");
      assert.equal(loaded, false, "the search used the generation already loaded");
      return result;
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
    // The cold worker is held before it can say anything: only the grace can end this search, and it expires.
    const gracesBefore = Atomics.load(grace, 1);
    Atomics.store(grace, 0, 1);
    const cold = await Promise.race([run(decisionScope), delay(5_000, null, { ref: false })]);
    Atomics.store(grace, 0, 0);
    assert.equal(cold?.hybridSearch.semanticStatus, "slow", "Lexical response must finish during a blocking cold load");
    assert.equal(Atomics.load(grace, 1), gracesBefore + 1, "the grace period ended the cold search");
    assert.equal(cold.totalFilesFound, 0);
    assert.equal(embeds, 0);
    assert.equal(semanticStarts, 1);
    const coldJob = outcome;
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    assert.equal(semanticPosts, 1, "A loading worker must not queue a second query");
    // The held job now loads the generation and encodes the cold query; its port is already closed.
    Atomics.store(hold, 0, 1);
    Atomics.notify(hold, 0);
    Atomics.store(loads, 1, 0);
    Atomics.notify(loads, 1);
    await coldJob;
    Atomics.store(loads, 1, 1);
    assert.equal(Atomics.load(loads, 0), 1);

    const lexicalOnly = await lexical({ query: "common phrase" });
    assert.equal(lexicalOnly.totalFilesFound, 130);
    assert.equal(lexicalOnly.hybridSearch, undefined);
    const ranked = await settled({ query: "common phrase" });
    assert.equal(ranked.hybridSearch.semanticStatus, "ready");
    assert.equal(ranked.hybridSearch.freshness, "sha256");
    assert.equal(ranked.hybridSearch.lexicalTotal, 130);
    assert.equal(ranked.hybridSearch.lexicalTruncated, true);
    assert.deepEqual(order(ranked), referenceOrder(order(lexicalOnly), [...docs, ...changed]));
    const moreLexical = await lexical({ query: "common phrase", page: 2 });
    assert.equal(moreLexical.results.length, 30);
    assert.equal(moreLexical.totalFilesFound, 130);
    const none = await settled();
    assert.equal(none.totalFilesFound, 100);
    assert.equal(none.totalMatchesFound, 0);
    assert.equal(none.hybridSearch.lexicalTotal, 0);
    assert.equal(none.hybridSearch.lexicalTruncated, false);
    assert.deepEqual(order(none), referenceOrder([], [...docs, ...changed]));
    assert.equal((await lexical()).totalFilesFound, 0);
    const page1 = await settled({ pageSize: 50 });
    const page2 = await settled({ page: 2, pageSize: 50 });
    assert.deepEqual([...order(page1), ...order(page2)], order(none));
    assert.equal((await settled({ page: 3, pageSize: 50 })).results.length, 0);

    // Check that the short-lived lexical slot comes back without restarting semantics.
    // Its idle expiry is called instead of waited for.
    const lexicalBefore = lexicalStarts;
    const lexicalExit = once(lexicalWorker, "exit", { signal: AbortSignal.timeout(5_000) });
    expireLexical();
    await lexicalExit;
    const afterIdle = await settled(decisionScope);
    assert.equal(afterIdle.hybridSearch.semanticStatus, "ready");
    assert.equal(lexicalStarts, lexicalBefore + 1);
    assert.equal(semanticStarts, 1);

    const unindexed = { path: "Decisions/New.md", content: "Not indexed." };
    await put(unindexed);
    const partial = await settled(decisionScope);
    assert.equal(partial.hybridSearch.semanticStatus, "partial");
    assert.equal(partial.hybridSearch.staleNotes, 0);
    assert.match(partial.hybridSearch.reason, /cover/);
    await rm(path.join(vault, unindexed.path));

    const lexicalOrder = await lexical({ query: "common phrase", searchInPath: "Notes" });
    const replaced = await changedDuringSearch(() => activate("second"), { query: "common phrase", searchInPath: "Notes" });
    assert.equal(replaced.hybridSearch.mode, "lexical");
    assert.equal(replaced.hybridSearch.semanticStatus, "stale");
    assert.match(replaced.hybridSearch.reason, /changed/);
    assert.deepEqual(replaced.results, lexicalOrder.results);
    const reloaded = await settled({ searchInPath: "Notes" });
    assert.equal(reloaded.hybridSearch.generationId, "second");
    assert.deepEqual(order(reloaded), referenceOrder([], reversed));
    const unreadable = await changedDuringSearch(() => writeFile(pointer, "not a valid pointer"),
      { query: "common phrase", searchInPath: "Notes" });
    assert.equal(unreadable.hybridSearch.semanticStatus, "stale");
    assert.deepEqual(unreadable.results, lexicalOrder.results);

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
    for (const doc of changed) await put(doc);
    for (const id of ["imported-section", "imported-note"]) {
      await activate(id);
      const imported = await settled(decisionScope);
      assert.equal(imported.hybridSearch.generationId, id);
      assert.equal(imported.hybridSearch.semanticStatus, "partial");
      assert.equal(imported.hybridSearch.freshness, "approximate");
    }
    await activate("notes-only");
    const notesOnly = await settled(decisionScope);
    assert.equal(notesOnly.hybridSearch.semanticStatus, "partial");
    assert.equal(notesOnly.hybridSearch.freshness, "sha256");
    assert.match(notesOnly.hybridSearch.reason, /no verified sections/);
    await activate("oversized");
    const budget = await settled(decisionScope);
    assert.equal(budget.hybridSearch.semanticStatus, "unavailable");
    assert.match(budget.hybridSearch.reason, /memory budget/);

    const expectReason = async reason => {
      const { hybridSearch } = await settled(decisionScope);
      assert.equal(hybridSearch.semanticStatus, "unavailable");
      assert.match(hybridSearch.reason, reason);
    };
    const expectReady = async () => assert.equal((await settled(decisionScope)).hybridSearch.semanticStatus, "ready");
    const expectFailure = async reason => {
      const { hybridSearch } = await run(decisionScope);
      assert.equal(hybridSearch.semanticStatus, "unavailable");
      assert.match(hybridSearch.reason, reason);
    };
    const workerExit = () => once(active, "exit", { signal: AbortSignal.timeout(5_000) });
    const stopIdle = async () => {
      const exited = workerExit();
      expireIdle();
      await exited;
    };

    await activate("missing-proof");
    await expectReason(/validation/);
    await activate("first");
    mode = "incompatible";
    await expectReason(/incompatible/);
    advanceRetry();
    mode = "fail";
    await expectReason(/encoder failed/);
    advanceRetry();
    mode = "ok";
    const firstManifest = path.join(first, "generation.json");
    const goodManifest = await readFile(firstManifest, "utf8");
    await writeFile(firstManifest, JSON.stringify({ ...JSON.parse(goodManifest), fingerprint: "mf_incompatible" }));
    await expectReason(/validation/);
    await writeFile(firstManifest, goodManifest);
    await expectReady();
    const record = path.join(first, "smart_sources/smart_sources.ajson");
    const original = await readFile(record, "utf8");
    await writeFile(record, original + "\n");
    await expectReason(/validation/);
    await writeFile(record, original);
    await expectReady();

    // The rejection arrives after the lexical request closed its reply port.
    const vectorsFile = path.join(first, files.notes);
    const goodVectors = await readFile(vectorsFile);
    await writeFile(vectorsFile, Buffer.alloc(indexed.length * 8));
    const checksBefore = Atomics.load(loads, 0);
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    const rejection = outcome;
    Atomics.store(loads, 1, 0);
    Atomics.notify(loads, 1);
    await rejection;
    Atomics.store(loads, 1, 1);
    await expectReason(/validation/);
    assert.equal(Atomics.load(loads, 0), checksBefore + 1);
    await stopIdle();
    advanceRetry();
    await expectFailure(/validation/);
    await outcome;
    await expectFailure(/validation/);
    await outcome;
    assert.equal(Atomics.load(loads, 0), checksBefore + 1, "An idle restart must remember the rejected generation");
    await writeFile(vectorsFile, goodVectors);
    await writeFile(firstManifest, goodManifest + "\n");
    await expectReady();

    // A black-holed encoder times out after the lexical request has returned.
    mode = "hang";
    const called = Promise.withResolvers();
    beforeReply = called.resolve;
    const encoding = notice(active, message => message === "encoding");
    Atomics.store(grace, 0, 1);
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    Atomics.store(grace, 0, 0);
    await Promise.all([called.promise, encoding]);
    assert.equal(expireJob?.ms, 10_000);
    const hungCalls = embeds;
    const hungExit = workerExit();
    expireJob.callback();
    await hungExit;
    await expectFailure(/encoder timed out/);
    assert.equal(embeds, hungCalls);
    advanceRetry();
    mode = "ok";
    await expectReady();

    await stopIdle();
    semanticMode = "start-failure";
    await expectFailure(/could not start/);
    const failedStarts = semanticStarts;
    await expectFailure(/could not start/);
    assert.equal(semanticStarts, failedStarts, "Startup failures must also back off");
    advanceRetry();
    semanticMode = "crash";
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "unavailable");
    const crashed = workerExit();
    Atomics.store(crash, 0, 1);
    Atomics.notify(crash, 0);
    assert.deepEqual(await crashed, [3]);
    const crashStarts = semanticStarts;
    await expectFailure(/worker stopped/);
    assert.equal(semanticStarts, crashStarts);
    advanceRetry();
    semanticMode = undefined;
    await expectReady();

    await stopIdle();
    semanticMode = "port-close";
    await expectFailure(/worker stopped/);
    const closed = workerExit();
    expireJob.callback();
    await closed;
    advanceRetry();
    Atomics.store(crash, 0, 0);
    semanticMode = "stall";
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "unavailable");
    const deadline = expireJob;
    assert.equal(deadline?.ms, 30_000);
    const posts = semanticPosts;
    await expectFailure(/timed out preparing/);
    assert.equal(expireJob, deadline, "Traffic must not reset the in-flight deadline");
    assert.equal(semanticPosts, posts);
    const timedOut = workerExit();
    deadline.callback();
    await timedOut;
    await expectFailure(/timed out preparing/);
    advanceRetry();
    semanticMode = undefined;
    await expectReady();
  } finally {
    Atomics.store(hold, 0, 1);
    Atomics.notify(hold, 0);
    Atomics.store(loads, 1, 0);
    Atomics.notify(loads, 1);
    await active?.terminate();
    workerThreads.Worker = NativeWorker;
    syncBuiltinESMExports();
    encoder.closeAllConnections();
    await new Promise(resolve => encoder.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
