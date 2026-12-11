import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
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

// Reference order: two truncated lists, one vote per signal family (lexical, and the dense
// list ranked by the better of note and best section), reciprocal rank sum and top_k.
// This fixture uses strictly ordered cosine scores except for a deliberate path tie.
function referenceOrder(lexical, indexed) {
  const by = score => indexed.toSorted((a, b) => score(b) - score(a) || (a.path < b.path ? -1 : 1))
    .map(doc => doc.path);
  const ranks = new Map();
  for (const list of [lexical, by(doc => Math.max(doc.noteScore, ...doc.sectionScores))]) {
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

test("hybrid provenance reports when the generation was built and its age at the reply", async t => {
  const { fuseHybrid } = await import("../dist/services/headlessHybridSearch.js");
  const builtAt = "2026-03-01T10:00:00.000Z";
  const content = "# Note\nBody.\n";
  const documents = [{ path: "Note.md", content }];
  const semantic = { generation: { id: "g-clock", manifest: { builtAt, coverage: { indexedNotes: 1, indexedSections: 0, candidateNotes: 1 } } },
    notes: [{ path: "Note.md", sha256: sha256(content), score: 1 }], sections: [] };
  let clock = 0;
  t.mock.method(Date, "now", () => clock);
  // The clock is controlled: no real wait. Whole seconds, rounded down, never negative.
  for (const [elapsedMs, ageSeconds] of [[90_900, 90], [7_200_000, 7200], [-5_000, 0]]) {
    clock = Date.parse(builtAt) + elapsedMs;
    const { provenance } = fuseHybrid(documents, [], semantic, () => {});
    assert.equal(provenance.generationId, "g-clock");
    assert.equal(provenance.generationBuiltAt, builtAt);
    assert.equal(provenance.generationAgeSeconds, ageSeconds, "elapsed " + elapsedMs + " ms");
  }
});

test("a coverage refusal names its generation and its age is measured when it is served", async t => {
  const { beginHybridSearch, coverageRefusal } = await import("../dist/services/headlessHybridSearch.js");
  const { SemanticGenerationError } = await import("../dist/services/semanticGenerationError.js");
  const builtAt = "2026-03-01T10:00:00.000Z";
  const coverage = { indexedNotes: 2, indexedSections: 2, candidateNotes: 4, coveragePercent: 50,
    minCoveragePercent: 90, defaultMinCoveragePercent: 90, unexplainedExcludedNotes: 2 };
  const refusal = coverageRefusal(new SemanticGenerationError("semantic_coverage_insufficient", "refused",
    { coverage, generation: { id: "g-old", builtAt } }));
  assert.equal(refusal.generationId, "g-old");
  assert.equal(refusal.generationBuiltAt, builtAt);
  assert.match(refusal.reason, /generation g-old indexes 2 of 4/);
  assert.equal(refusal.generationAgeSeconds, undefined, "a remembered refusal carries no age of its own");
  let clock;
  t.mock.method(Date, "now", () => clock);
  // The same remembered refusal, served at two times: its age follows the reply, not the refusal.
  for (const [elapsedMs, ageSeconds] of [[120_900, 120], [7_200_000, 7200]]) {
    clock = Date.parse(builtAt) + elapsedMs;
    const served = await beginHybridSearch(undefined, refusal).finish();
    assert.equal(served.generationId, "g-old");
    assert.equal(served.generationAgeSeconds, ageSeconds);
    assert.deepEqual(served.coverage, coverage);
  }
});

test("coverage report states real coverage, the effective threshold and every unexplained gap", async t => {
  const { fuseHybrid } = await import("../dist/services/headlessHybridSearch.js");
  const { validateGenerationAdmission } = await import("../dist/services/externalSemanticGeneration.js");
  const content = "# Note\nBody.\n";
  const documents = [{ path: "Note.md", content }];
  const report = manifest => fuseHybrid(documents, [], { generation: { id: "g-cover", manifest },
    notes: [{ path: "Note.md", sha256: sha256(content), score: 1 }], sections: [] }, () => {}).provenance.coverage;
  const manifest = (indexedNotes, candidateNotes, skipped) => ({ generation: "g-cover", builtAt: new Date().toISOString(),
    coverage: { indexedNotes, indexedSections: 12, candidateNotes },
    vectors: { notes: { count: indexedNotes }, sections: { count: 12 } }, ...(skipped && { skipped }) });
  const saved = process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT;
  t.after(() => {
    if (saved === undefined) delete process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT;
    else process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = saved;
  });
  delete process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT;
  // More excluded notes than the gap: the surplus shows as a negative number, it is not clamped.
  assert.deepEqual(report(manifest(9, 10, { note_below_min_size: 3 })), {
    indexedNotes: 9, indexedSections: 12, candidateNotes: 10, coveragePercent: 90, minCoveragePercent: 90,
    defaultMinCoveragePercent: 90, excludedNotes: { note_below_min_size: 3 }, unexplainedExcludedNotes: -2 });
  // No exclusion data: no excludedNotes key, and the whole gap is unexplained. The percentage rounds down.
  assert.deepEqual(report(manifest(2, 3)), {
    indexedNotes: 2, indexedSections: 12, candidateNotes: 3, coveragePercent: 66.6, minCoveragePercent: 90,
    defaultMinCoveragePercent: 90, unexplainedExcludedNotes: 1 });
  // A reduced threshold is visible in the answer, and the default is still reported.
  process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = "50";
  const reduced = report(manifest(2, 3));
  assert.equal(reduced.minCoveragePercent, 50);
  assert.equal(reduced.defaultMinCoveragePercent, 90);
  assert.doesNotThrow(() => validateGenerationAdmission(manifest(2, 3)));
  // The threshold that decides is the threshold that is shown: at the default, 89 % is refused and 90 % is served.
  delete process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT;
  assert.throws(() => validateGenerationAdmission(manifest(89, 100)), error => {
    assert.equal(error.coverage.minCoveragePercent, error.coverage.defaultMinCoveragePercent);
    assert.equal(error.coverage.minCoveragePercent, 90);
    return true;
  });
  assert.doesNotThrow(() => validateGenerationAdmission(manifest(90, 100)));
  process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = "95";
  assert.throws(() => validateGenerationAdmission(manifest(94, 100)), error => error.coverage.minCoveragePercent === 95);
  assert.doesNotThrow(() => validateGenerationAdmission(manifest(95, 100)));
  // The typed refusal carries the same object.
  assert.throws(() => validateGenerationAdmission(manifest(9, 10, { note_below_min_size: 1 })), error => {
    assert.equal(error.reasonCode, "semantic_coverage_insufficient");
    assert.deepEqual(error.coverage, report(manifest(9, 10, { note_below_min_size: 1 })));
    assert.equal(error.coverage.minCoveragePercent, 95);
    return true;
  });
});

// Pure fusion fixtures: each note has an optional lexical rank, a note-vector score and section scores.
function fusionInput(notes, builtAt = new Date().toISOString()) {
  const documents = notes.map(({ path }) => ({ path, content: "# " + path + "\nBody.\n" }));
  const lexical = notes.filter(note => note.lexicalRank !== undefined)
    .toSorted((a, b) => a.lexicalRank - b.lexicalRank)
    .map(note => ({ document: documents.find(doc => doc.path === note.path), matchCount: 1, score: 1 }));
  const dense = notes.filter(note => note.noteScore !== undefined);
  const semantic = {
    generation: { id: "g-fusion", manifest: { builtAt,
      coverage: { indexedNotes: dense.length, indexedSections: 0, candidateNotes: notes.length } } },
    notes: dense.map(note => ({ path: note.path,
      sha256: sha256(documents.find(doc => doc.path === note.path).content), score: note.noteScore })),
    sections: dense.flatMap(note => (note.sectionScores ?? []).map(score => ({ path: note.path, lineStart: 1, lineEnd: 1,
      readHash: smartTextHash("# " + note.path), score }))),
  };
  return { documents, lexical, semantic };
}
const fused = (fuseHybrid, { documents, lexical, semantic }) =>
  fuseHybrid(documents, lexical, semantic, () => {}).hits.map(hit => hit.document.path);

test("a note first in lexical and absent from the dense list stays in the top five", async () => {
  const { fuseHybrid } = await import("../dist/services/headlessHybridSearch.js");
  // Five notes found only by meaning, ranked alike by their note vector and their best section,
  // against the lexical winner that has no vector. Two dense views must not outvote the lexical one.
  const input = fusionInput([
    { path: "Lexical/Exact.md", lexicalRank: 0 },
    ...[0.62, 0.61, 0.6, 0.59, 0.58].map((score, i) => ({ path: "Dense/Average-" + i + ".md",
      noteScore: score, sectionScores: [score - 0.01] })),
  ]);
  const order = fused(fuseHybrid, input);
  assert.ok(order.indexOf("Lexical/Exact.md") < 5, "lexical winner at " + order.indexOf("Lexical/Exact.md"));
  // Equal fused score with the first dense note: the path decides, as before.
  assert.deepEqual(order.slice(0, 2), ["Dense/Average-0.md", "Lexical/Exact.md"]);
});

test("without lexical results the order is the dense order, best of note and section", async () => {
  const { fuseHybrid } = await import("../dist/services/headlessHybridSearch.js");
  const input = fusionInput([
    { path: "A.md", noteScore: 0.95, sectionScores: [0] },
    { path: "B.md", noteScore: 0, sectionScores: [0.94] },
    { path: "C.md", noteScore: 0.9, sectionScores: [0.9] },
    { path: "D.md", noteScore: 0.89, sectionScores: [0.89, 0.1] },
  ]);
  const { hits, provenance } = fuseHybrid(input.documents, [], input.semantic, () => {});
  assert.deepEqual(hits.map(hit => hit.document.path), ["A.md", "B.md", "C.md", "D.md"]);
  // One dense vote each: 1 / (20 + rank + 1). A note agreeing with itself is not counted twice.
  assert.deepEqual(hits.map(hit => hit.score), [1 / 21, 1 / 22, 1 / 23, 1 / 24]);
  assert.deepEqual(hits.map(hit => hit.matchCount), [0, 0, 0, 0]);
  assert.equal(provenance.mode, "hybrid");
  assert.equal(provenance.lexicalTotal, 0);
  assert.equal(provenance.lexicalTruncated, false);
});

test("fusion ties are broken by path and the order does not depend on input order", async () => {
  const { fuseHybrid } = await import("../dist/services/headlessHybridSearch.js");
  const notes = [
    { path: "b/Same.md", noteScore: 0.7 },
    { path: "a/Same.md", noteScore: 0.7 },
    { path: "c/Lexical.md", lexicalRank: 0 },
    { path: "d/Both.md", lexicalRank: 1, noteScore: 0.5, sectionScores: [0.2] },
  ];
  const expected = fused(fuseHybrid, fusionInput(notes));
  // a/Same and b/Same tie on the dense score: path order. a/Same and c/Lexical tie on the fused score: path order.
  assert.deepEqual(expected, ["d/Both.md", "a/Same.md", "c/Lexical.md", "b/Same.md"]);
  for (const permutation of [notes.toReversed(), [notes[2], notes[0], notes[3], notes[1]]]) {
    const input = fusionInput(permutation);
    input.semantic.notes.reverse();
    input.semantic.sections.reverse();
    input.documents.reverse();
    assert.deepEqual(fused(fuseHybrid, input), expected);
  }
});

test("an empty or stale dense list keeps the lexical fallback unchanged", async () => {
  const { fuseHybrid } = await import("../dist/services/headlessHybridSearch.js");
  const input = fusionInput([{ path: "One.md", lexicalRank: 0 }, { path: "Two.md", lexicalRank: 1 }]);
  const empty = fuseHybrid(input.documents, input.lexical, input.semantic, () => {});
  assert.equal(empty.hits, input.lexical, "the lexical hits are returned as they are");
  assert.equal(empty.provenance.semanticStatus, "empty");
  const stale = { ...input.semantic, notes: [{ path: "One.md", sha256: sha256("other text"), score: 1 }] };
  const refused = fuseHybrid(input.documents, input.lexical, stale, () => {});
  assert.equal(refused.hits, input.lexical);
  assert.equal(refused.provenance.semanticStatus, "stale");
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
  let encoded;
  const encoder = createServer(async (req, res) => {
    embeds++;
    let body = "";
    for await (const chunk of req) body += chunk;
    encoded = JSON.parse(body).input;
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
  let semanticHeapMb;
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
      semanticHeapMb = options?.resourceLimits?.maxOldGenerationSizeMb;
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
    const rewriteManifest = async (id, edit) => {
      const file = path.join(root, "generations", id, "generation.json");
      await writeFile(file, JSON.stringify(edit(JSON.parse(await readFile(file, "utf8")))));
    };
    // Two of four candidate notes: 50 %, below the default 90 % minimum.
    await generation(root, binding, "low-coverage", changed);
    await rewriteManifest("low-coverage", value => ({ ...value, coverage: { ...value.coverage, candidateNotes: 4 } }));
    // The same manifest under another pointer id: the pointer, not the manifest, names the refused generation.
    await cp(path.join(root, "generations", "low-coverage"), path.join(root, "generations", "renamed"), { recursive: true });
    // Candidates = indexed + 4. Three distinct notes are excluded with a reason; the duplicate entry and the
    // two section entries are not notes. One candidate stays unexplained.
    const gap = [indexed.length + 4, indexed.length];
    await generation(root, binding, "excluded", indexed);
    await rewriteManifest("excluded", value => ({ ...value, coverage: { ...value.coverage, candidateNotes: gap[0] }, skipped: [
      { path: "Gone/A.md", reason: "invalid_note_path" },
      { path: "Gone/B.md", reason: "note_below_min_size" },
      { path: "Gone/B.md", reason: "note_below_min_size" },
      { path: "Gone/C.md", reason: "document_too_long" },
      { path: docs[0].path, reason: "document_too_long", blockKey: "#Part1" },
      { path: docs[1].path, reason: "document_too_long", blockKey: "#Part0" },
    ] }));
    // A malformed exclusion list never changes admission: the generation is served, the whole gap is unexplained.
    await generation(root, binding, "bad-skipped", indexed);
    await rewriteManifest("bad-skipped", value => ({ ...value, coverage: { ...value.coverage, candidateNotes: gap[0] },
      skipped: [{ path: 1, reason: "x" }] }));
    await generation(root, binding, "too-old", changed);
    await rewriteManifest("too-old", value => ({ ...value, builtAt: new Date(Date.now() - 2 * 86_400_000).toISOString() }));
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
    assert.equal(semanticHeapMb, 256, "the default heap budget is unchanged");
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
    const builtAt = JSON.parse(await readFile(path.join(first, "generation.json"), "utf8")).builtAt;
    assert.equal(ranked.hybridSearch.generationBuiltAt, builtAt, "the producer's build time, as recorded");
    const ceiling = Math.ceil((Date.now() - Date.parse(builtAt)) / 1000);
    assert.ok(ranked.hybridSearch.generationAgeSeconds >= 0 && ranked.hybridSearch.generationAgeSeconds <= ceiling,
      "age " + ranked.hybridSearch.generationAgeSeconds + " must be measured at the reply");
    assert.deepEqual(ranked.hybridSearch.coverage, { indexedNotes: indexed.length,
      indexedSections: indexed.reduce((sum, doc) => sum + doc.sectionScores.length, 0), candidateNotes: indexed.length,
      coveragePercent: 100, minCoveragePercent: 90, defaultMinCoveragePercent: 90, unexplainedExcludedNotes: 0 });
    assert.equal(ranked.hybridSearch.lexicalTotal, 130);
    assert.equal(ranked.hybridSearch.lexicalTruncated, true);
    assert.deepEqual(order(ranked), referenceOrder(order(lexicalOnly), [...docs, ...changed]));
    // Sentence punctuation is accepted, ranks like the bare words and reaches the encoder unchanged.
    const sentence = "« Common, phrase ? »";
    const punctuated = await settled({ query: sentence });
    assert.equal(punctuated.hybridSearch.semanticStatus, "ready");
    assert.equal(encoded, sentence);
    assert.deepEqual(punctuated.results, ranked.results);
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
    assert.equal(budget.hybridSearch.reasonCode, undefined);
    const expectReason = async reason => {
      const result = await settled(decisionScope);
      assert.equal(result.hybridSearch.semanticStatus, "unavailable");
      assert.match(result.hybridSearch.reason, reason);
      return result;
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

    // Both settings are read when a worker starts. After they change, the first worker started gets the configured
    // heap, and the raised row cap admits the generation above 60,000 rows to loading. A copy under its own id is
    // used, since the refusal above is remembered for the oversized generation itself.
    await cp(oversized, path.join(root, "generations", "oversized-raised"), { recursive: true });
    await rewriteManifest("oversized-raised", value => ({ ...value, generation: "oversized-raised" }));
    Object.assign(process.env, { SMART_ENV_GENERATION_MAX_ROWS: "88000", OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: "640" });
    try {
      await stopIdle();
      await activate("oversized-raised");
      const loadsBefore = Atomics.load(loads, 0);
      const raised = await settled(decisionScope);
      assert.equal(semanticHeapMb, 640, "the configured heap budget reaches the first worker started");
      assert.equal(Atomics.load(loads, 0), loadsBefore + 1, "the raised row cap admits the generation to loading");
      assert.doesNotMatch(raised.hybridSearch.reason ?? "", /memory budget/);
    } finally {
      delete process.env.SMART_ENV_GENERATION_MAX_ROWS;
      delete process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB;
    }
    await stopIdle();

    const lowCoverage = JSON.parse(await readFile(path.join(root, "generations", "low-coverage", "generation.json"), "utf8"));
    await activate("low-coverage");
    const refused = await settled(decisionScope);
    assert.equal(refused.hybridSearch.semanticStatus, "unavailable");
    assert.equal(refused.hybridSearch.reasonCode, "semantic_coverage_insufficient");
    assert.deepEqual(refused.hybridSearch.coverage, { indexedNotes: 2, indexedSections: 2, candidateNotes: 4,
      coveragePercent: 50, minCoveragePercent: 90, defaultMinCoveragePercent: 90, unexplainedExcludedNotes: 2 });
    assert.match(refused.hybridSearch.reason, /generation low-coverage indexes 2 of 4 candidate notes, below the 90% minimum/);
    assert.equal(refused.hybridSearch.generationId, "low-coverage");
    assert.equal(refused.hybridSearch.generationBuiltAt, lowCoverage.builtAt);
    assert.ok(refused.hybridSearch.generationAgeSeconds >= 0 &&
      refused.hybridSearch.generationAgeSeconds <= Math.ceil((Date.now() - Date.parse(lowCoverage.builtAt)) / 1000));
    assert.deepEqual(refused.results, (await lexical(decisionScope)).results, "the refusal still serves the lexical answer");

    // While a newer generation loads, the remembered refusal is served as that of its own generation.
    // The load of the new generation waits at the gate until this search has its answer.
    await activate("first");
    const { result: during, loaded: loadedDuring } = await search(decisionScope);
    assert.equal(loadedDuring, true, "the answer was given while the new generation was loading");
    assert.equal(during.hybridSearch.generationId, "low-coverage", "a remembered refusal names the replaced generation");
    assert.equal(during.hybridSearch.generationBuiltAt, lowCoverage.builtAt);
    assert.equal(typeof during.hybridSearch.generationAgeSeconds, "number");
    assert.match(during.hybridSearch.reason, /generation low-coverage indexes 2 of 4/);
    assert.deepEqual(during.hybridSearch.coverage, refused.hybridSearch.coverage);

    await activate("too-old");
    const tooOld = await settled(decisionScope);
    assert.equal(tooOld.hybridSearch.reason, "The external semantic generation failed validation.");
    assert.equal(tooOld.hybridSearch.reasonCode, undefined, "only the coverage refusal is typed");
    assert.equal(tooOld.hybridSearch.coverage, undefined);

    await activate("renamed");
    const renamed = await settled(decisionScope);
    assert.equal(renamed.hybridSearch.reason, "The external semantic generation failed validation.",
      "a manifest the pointer did not select is never refused under its own name");
    assert.equal(renamed.hybridSearch.reasonCode, undefined);
    assert.equal(renamed.hybridSearch.generationId, undefined);

    // The exclusion counts come from the manifest as the server reads it: no worker, no waiting.
    const { resolveExternalSemanticGeneration, semanticCoverage } = await import("../dist/services/externalSemanticGeneration.js");
    const coverageOf = async id => { await activate(id); return semanticCoverage((await resolveExternalSemanticGeneration()).manifest); };
    const excluded = await coverageOf("excluded");
    assert.deepEqual(excluded, { indexedNotes: indexed.length,
      indexedSections: indexed.reduce((sum, doc) => sum + doc.sectionScores.length, 0), candidateNotes: gap[0],
      coveragePercent: 97.1, minCoveragePercent: 90, defaultMinCoveragePercent: 90,
      excludedNotes: { invalid_note_path: 1, note_below_min_size: 1, document_too_long: 1 }, unexplainedExcludedNotes: 1 });
    assert.ok(!JSON.stringify(excluded).includes("Gone/"), "counts only, never paths");
    const malformed = await coverageOf("bad-skipped");
    assert.equal("excludedNotes" in malformed, false);
    assert.equal(malformed.unexplainedExcludedNotes, 4);
    assert.equal(malformed.candidateNotes, gap[0]);

    await activate("missing-proof");
    assert.equal((await expectReason(/validation/)).hybridSearch.reasonCode, undefined);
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
