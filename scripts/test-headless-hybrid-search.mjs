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
import v8 from "node:v8";
import vm from "node:vm";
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

test("a request that scans again waits for the encoder once in total", async t => {
  const { beginHybridSearch } = await import("../dist/services/headlessHybridSearch.js");
  const { port1, port2 } = new workerThreads.MessageChannel();
  const read = beginHybridSearch(port1);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    port2.postMessage("encoding");
    await once(port1, "message");
    const first = read.finish();
    t.mock.timers.tick(150);
    assert.equal((await first).semanticStatus, "slow");
    // The clock no longer moves: a second grace would never expire.
    const second = await Promise.race([read.finish(), nextTurn(null)]);
    assert.equal(second?.semanticStatus, "slow");
    // An answer that arrives meanwhile still serves the last scan.
    const result = { mode: "lexical", semanticStatus: "unavailable", reason: "Encoder failed." };
    port2.postMessage(result);
    await once(port1, "message");
    assert.deepEqual(await read.finish(), result);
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

// A seeded generator: every run checks the same synthetic corpus.
function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// The fusion of #246 as it was written before the compact transfer: a list of
// notes and a list of sections, verified one by one, then sorted in full.
function referenceFusion(documents, lexical, { notes, sections }) {
  const visible = new Map(documents.map(doc => [doc.path, doc]));
  const noteScores = new Map();
  const sectionScores = new Map();
  let approximate = false;
  let staleNotes = 0;
  let staleSections = 0;
  for (const item of notes) {
    const document = visible.get(item.path);
    if (!document) continue;
    const matches = item.sha256 !== undefined ? sha256(document.content) === item.sha256
      : item.readHash && smartTextHash(document.content) === item.readHash;
    if (!matches) { staleNotes++; continue; }
    approximate ||= !item.sha256 || item.imported === true;
    noteScores.set(item.path, item.score);
  }
  for (const ref of sections) {
    if (!noteScores.has(ref.path)) continue;
    const lines = visible.get(ref.path).content.split("\n");
    if (ref.lineEnd > lines.length ||
        smartTextHash(lines.slice(ref.lineStart - 1, ref.lineEnd).join("\n")) !== ref.readHash) {
      staleSections++;
      continue;
    }
    approximate ||= ref.imported === true;
    if (ref.score > (sectionScores.get(ref.path) ?? -Infinity)) sectionScores.set(ref.path, ref.score);
  }
  const byScore = ([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0);
  const scores = new Map();
  const add = (name, rank) => scores.set(name, (scores.get(name) ?? 0) + 1 / (20 + rank + 1));
  lexical.slice(0, 100).forEach(({ document }, rank) => add(document.path, rank));
  for (const list of [noteScores, sectionScores]) [...list].sort(byScore).slice(0, 100).forEach(([name], rank) => add(name, rank));
  const lexicalByPath = new Map(lexical.map(hit => [hit.document.path, hit]));
  const hits = [...scores].sort(byScore).slice(0, 100)
    .map(([name, score]) => [name, score, lexicalByPath.get(name)?.matchCount ?? 0]);
  return { hits, noteCount: noteScores.size, staleNotes, staleSections, approximate };
}

// Notes with many lines, a generation over them and a lexical list, all with deliberate score ties.
function fusionFixture(random) {
  const pick = values => values[Math.floor(random() * values.length)];
  const documents = Array.from({ length: 260 }, (_, i) => {
    const lines = Array.from({ length: 3 + Math.floor(random() * 6) }, (_, line) => "line " + line + " of " + i + pick(["", " é", " 中"]));
    return { path: "P/n-" + String(i).padStart(3, "0") + ".md", content: lines.join(pick(["\n", "\n"])) };
  });
  const notes = [];
  const sections = [];
  const tie = () => Math.round(random() * 6) / 6;
  for (const [i, doc] of [...documents, { path: "P/absent.md", content: "absent\nnote" }].entries()) {
    const kind = i % 9;
    // 0: stale SHA-256, 1: 32-bit hash only, 2: imported, 3: stale 32-bit hash, others: exact SHA-256.
    notes.push({
      path: doc.path,
      readHash: smartTextHash(kind === 3 ? doc.content + "!" : doc.content),
      sha256: kind === 1 || kind === 3 ? undefined : sha256(kind === 0 ? doc.content + "!" : doc.content),
      imported: kind === 2,
      score: tie(),
    });
    const lines = doc.content.split("\n");
    for (let s = 0; s < 4; s++) {
      const lineStart = 1 + Math.floor(random() * lines.length);
      const lineEnd = s === 3 ? lines.length + 1 : Math.min(lines.length, lineStart + Math.floor(random() * 3));
      const text = lines.slice(lineStart - 1, lineEnd).join("\n");
      sections.push({ path: doc.path, lineStart, lineEnd, readHash: smartTextHash(s === 2 && i % 4 === 0 ? text + "x" : text),
        imported: s === 1 && i % 5 === 0, score: tie() });
    }
  }
  // Sections of a note that the generation does not list, as a producer may write.
  sections.push({ path: "P/orphan.md", lineStart: 1, lineEnd: 1, readHash: "0", score: 1 });
  // Interleave a few sections, so the sections of one note are not always adjacent.
  for (let i = 0; i < 40; i++) {
    const a = Math.floor(random() * sections.length);
    const b = Math.floor(random() * sections.length);
    [sections[a], sections[b]] = [sections[b], sections[a]];
  }
  const lexical = documents.filter(() => random() < 0.6)
    .map(document => ({ document, matchCount: 1 + Math.floor(random() * 3), score: Math.round(random() * 4) / 4 }))
    .sort((a, b) => b.score - a.score || (a.document.path < b.document.path ? -1 : 1));
  return { documents, notes, sections, lexical };
}

// What the semantic worker sends: static metadata once per generation, then positional scores.
function compactOf(generation, { notes, sections }) {
  const index = new Map(notes.map((note, i) => [note.path, i]));
  const secNoteIdx = Uint32Array.from(sections, ref => index.get(ref.path) ?? 0xffffffff);
  return {
    meta: {
      cacheKey: generation.cacheKey,
      notePaths: notes.map(note => note.path),
      noteReadHashes: notes.map(note => note.readHash),
      noteSha256s: notes.map(note => note.sha256),
      noteImported: Uint8Array.from(notes, note => note.imported ? 1 : 0),
      secNoteIdx,
      secLineStarts: Uint32Array.from(sections, ref => ref.lineStart),
      secLineEnds: Uint32Array.from(sections, ref => ref.lineEnd),
      secReadHashes: sections.map(ref => ref.readHash),
      secImported: Uint8Array.from(sections, ref => ref.imported ? 1 : 0),
    },
    noteScores: Float64Array.from(notes, note => note.score),
    sectionScores: Float64Array.from(sections, (ref, i) => secNoteIdx[i] === 0xffffffff ? Number.NaN : ref.score),
  };
}

const fusedHits = result => result.hits.map(hit => [hit.document.path, hit.score, hit.matchCount]);

function assertSameFusion(result, reference, documents, label) {
  assert.deepEqual(fusedHits(result), reference.hits, label);
  const { provenance } = result;
  assert.equal(provenance.staleNotes, reference.staleNotes, label);
  assert.equal(provenance.freshness, reference.approximate ? "approximate" : "sha256", label);
  const reason = reference.approximate ? /32-bit/
    : reference.staleNotes || reference.staleSections ? /differ/
    : reference.noteCount < documents.length ? /cover/ : undefined;
  if (reason) assert.match(provenance.reason, reason, label);
}

test("compact semantic input fuses exactly like the note and section lists, with ties", async () => {
  const { fuseHybrid, cachedSemanticMetaKey } = await import("../dist/services/headlessHybridSearch.js");
  const random = seeded(417);
  const { documents, notes, sections, lexical } = fusionFixture(random);
  const generation = { id: "g-compact", cacheKey: "k-compact", manifest: { builtAt: new Date().toISOString(),
    coverage: { indexedNotes: notes.length, indexedSections: sections.length, candidateNotes: notes.length } } };
  const reference = referenceFusion(documents, lexical, { notes, sections });
  assert.ok(reference.hits.length === 100 && reference.staleNotes > 0 && reference.staleSections > 0, "the fixture covers truncation and stale entries");
  const ties = new Set(reference.hits.map(([, score]) => score));
  assert.ok(ties.size < reference.hits.length, "the fixture covers equal fused scores");

  const listed = fuseHybrid(documents, lexical, { generation, notes, sections }, () => {});
  assertSameFusion(listed, reference, documents, "note and section lists");

  const { meta, noteScores, sectionScores } = compactOf(generation, { notes, sections });
  const withMeta = fuseHybrid(documents, lexical, { generation, scope: "", meta, noteScores, sectionScores }, () => {});
  assertSameFusion(withMeta, reference, documents, "compact input with its metadata");
  assert.equal(cachedSemanticMetaKey(), "k-compact", "the worker remembers the generation whose metadata it holds");

  // The next query of the same generation sends scores only. Fresh document
  // objects with the same text reuse the cached section hashes.
  const again = documents.map(doc => ({ ...doc }));
  const cached = fuseHybrid(again, lexical, { generation, scope: "", noteScores, sectionScores }, () => {});
  assertSameFusion(cached, reference, again, "compact input with cached metadata");

  // Edited notes: new document objects, new text. Cached hashes never vouch for the new text.
  const edited = documents.map((doc, i) => i % 7 === 0 ? { ...doc, content: doc.content.replace("line 1", "line one") } : doc);
  const editedLexical = lexical.map(hit => ({ ...hit, document: edited[documents.indexOf(hit.document)] }));
  const editedReference = referenceFusion(edited, editedLexical, { notes, sections });
  assert.ok(editedReference.staleNotes > reference.staleNotes);
  assertSameFusion(fuseHybrid(edited, editedLexical, { generation, scope: "", noteScores, sectionScores }, () => {}),
    editedReference, edited, "compact input after edits");
  assertSameFusion(fuseHybrid(edited, editedLexical, { generation, notes, sections }, () => {}),
    editedReference, edited, "lists after edits");

  // Scores without metadata of their generation, or of another shape, are never applied.
  for (const [label, semantic] of [
    ["another generation", { generation: { ...generation, cacheKey: "k-other" }, scope: "", noteScores, sectionScores }],
    ["fewer note scores", { generation, scope: "", noteScores: noteScores.subarray(1), sectionScores }],
    ["fewer section scores", { generation, scope: "", noteScores, sectionScores: sectionScores.subarray(1) }],
  ]) {
    const refused = fuseHybrid(documents, lexical, semantic, () => {});
    assert.equal(refused.hits, lexical, label);
    assert.equal(refused.provenance.mode, "lexical", label);
    assert.equal(refused.provenance.semanticStatus, "stale", label);
  }

  // A new generation replaces the cached metadata.
  const next = { ...generation, id: "g-next", cacheKey: "k-next" };
  const reversed = notes.map(note => ({ ...note, score: -note.score }));
  const nextCompact = compactOf(next, { notes: reversed, sections });
  assertSameFusion(fuseHybrid(documents, lexical, { generation: next, scope: "", ...nextCompact }, () => {}),
    referenceFusion(documents, lexical, { notes: reversed, sections }), documents, "a new generation");
  assert.equal(cachedSemanticMetaKey(), "k-next");
  assert.equal(fuseHybrid(documents, lexical, { generation, scope: "", noteScores, sectionScores }, () => {}).hits, lexical,
    "the replaced generation's scores no longer apply");

  // Out-of-scope notes and their sections arrive as NaN and never count.
  const scoped = Float64Array.from(nextCompact.noteScores, (score, i) => i % 2 ? Number.NaN : score);
  const scopedSections = Float64Array.from(nextCompact.sectionScores,
    (score, i) => Number.isNaN(scoped[nextCompact.meta.secNoteIdx[i]] ?? Number.NaN) ? Number.NaN : score);
  const inScope = new Set(reversed.filter((_, i) => i % 2 === 0).map(note => note.path));
  assertSameFusion(fuseHybrid(documents, lexical, { generation: next, scope: "", noteScores: scoped, sectionScores: scopedSections }, () => {}),
    referenceFusion(documents, lexical, { notes: reversed.filter(note => inScope.has(note.path)),
      sections: sections.filter(ref => inScope.has(ref.path)) }), documents, "a scoped query");
});

test("section hashes are cached per note text, never across versions", async () => {
  const { getSectionCache, verifySectionHashWithEntry } = await import("../dist/services/headlessHybridSearch.js");
  // A document that counts how often its text is read.
  const counted = (name, content) => {
    const document = { path: name, reads: 0 };
    Object.defineProperty(document, "content", { get() { document.reads++; return content; } });
    return document;
  };
  const text = "# Title\nfirst line\nsecond line\nthird line";
  const range = (content, start, end) => smartTextHash(content.split("\n").slice(start - 1, end).join("\n"));
  const first = counted("A.md", text);
  const entry = getSectionCache(first, sha256(text));
  assert.equal(verifySectionHashWithEntry(first, entry, 2, 3, range(text, 2, 3), new Map()), true);
  assert.equal(first.reads, 1);

  // Unchanged note, new observation: same entry, no text read.
  const reread = counted("A.md", text);
  assert.equal(getSectionCache(reread, sha256(text)), entry);
  assert.equal(verifySectionHashWithEntry(reread, entry, 2, 3, range(text, 2, 3), new Map()), true);
  assert.equal(reread.reads, 0, "a cached section hash is reused");
  // Another expected hash for the same lines (a newer generation) is still refused.
  assert.equal(verifySectionHashWithEntry(reread, entry, 2, 3, range(text, 2, 3) + "0", new Map()), false);
  // Lines past the end of the known text are refused without reading it.
  assert.equal(verifySectionHashWithEntry(reread, entry, 4, 5, range(text, 4, 4), new Map()), false);
  assert.equal(reread.reads, 0);

  // Edited note: another SHA-256, another entry, recomputed at once.
  const changedText = text.replace("second", "2nd");
  const changed = counted("A.md", changedText);
  const changedEntry = getSectionCache(changed, sha256(changedText));
  assert.notEqual(changedEntry, entry);
  assert.equal(verifySectionHashWithEntry(changed, changedEntry, 2, 3, range(text, 2, 3), new Map()), false);
  assert.equal(changed.reads, 1);
  assert.equal(verifySectionHashWithEntry(changed, changedEntry, 2, 3, range(changedText, 2, 3), new Map()), true);

  // Out-of-range or fractional lines are verified without a cache key.
  const odd = counted("Odd.md", text);
  const oddEntry = getSectionCache(odd, sha256("odd" + text));
  assert.equal(verifySectionHashWithEntry(odd, oddEntry, 1, 2 ** 21, range(text, 1, 4), new Map()), false);
  // As before this cache, a fractional start goes through Array.prototype.slice unchanged.
  assert.equal(verifySectionHashWithEntry(odd, oddEntry, 1.5, 2, range(text, 1, 2), new Map()),
    smartTextHash(text.split("\n").slice(0.5, 2).join("\n")) === range(text, 1, 2));
  assert.equal(oddEntry.hashes.size, 0);

  // An sc-hash32 note has no SHA-256: its cache belongs to the observed document object only,
  // so two texts with the same 32-bit hash never share section hashes.
  const [before, after] = collisions[0];
  assert.equal(smartTextHash(before), smartTextHash(after));
  const imported = counted("Imported.md", before);
  const importedEntry = getSectionCache(imported);
  assert.equal(getSectionCache(imported), importedEntry);
  assert.equal(verifySectionHashWithEntry(imported, importedEntry, 1, 1, smartTextHash(before), new Map()), true);
  const rewritten = counted("Imported.md", after);
  const rewrittenEntry = getSectionCache(rewritten);
  assert.notEqual(rewrittenEntry, importedEntry);
  assert.equal(verifySectionHashWithEntry(rewritten, rewrittenEntry, 1, 1, smartTextHash(before), new Map()), true,
    "the 32-bit hash still collides, as before this cache");
  assert.equal(rewritten.reads, 1, "the rewritten note is hashed again");

  // The SHA-256 cache is bounded: the oldest note text leaves first.
  for (let i = 0; i < 16_000; i++) getSectionCache(first, "filler-" + i);
  assert.notEqual(getSectionCache(first, sha256(text)), entry);
});

test("section hashes are kept for one generation and bounded in total", async () => {
  const { fuseHybrid, getSectionCache, sectionHashCacheStats, verifySectionHashWithEntry } =
    await import("../dist/services/headlessHybridSearch.js");
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const heapUsed = () => {
    for (let i = 0; i < 4; i++) gc();
    return v8.getHeapStatistics().used_heap_size;
  };
  const generationOf = (key, notes, sections) => ({ id: key, cacheKey: key, manifest: { builtAt: new Date().toISOString(),
    coverage: { indexedNotes: notes.length, indexedSections: sections.length, candidateNotes: notes.length } } });
  // Unchanged note texts, each generation with other line ranges: 48 ranges per note and per generation.
  const ranges = 48;
  const generations = 16;
  const corpus = count => {
    const documents = Array.from({ length: count }, (_, i) => ({ path: "Mem/n-" + String(i).padStart(4, "0") + ".md",
      content: Array.from({ length: ranges + generations }, (_, line) => "line " + line + " of note " + i).join("\n") }));
    const notes = documents.map((doc, i) => ({ path: doc.path, readHash: smartTextHash(doc.content),
      sha256: sha256(doc.content), score: 1 - i / count }));
    return { documents, notes };
  };
  const sectionsOf = (documents, g) => documents.flatMap(doc => {
    const lines = doc.content.split("\n");
    return Array.from({ length: ranges }, (_, r) => ({ path: doc.path, lineStart: r + 1, lineEnd: r + 1 + g,
      readHash: smartTextHash(lines.slice(r, r + 1 + g).join("\n")), score: r / ranges }));
  });
  const fuse = (documents, notes, sections, key) => {
    const generation = generationOf(key, notes, sections);
    return fuseHybrid(documents, [], { generation, scope: "", ...compactOf(generation, { notes, sections }) }, () => {});
  };

  // #421: 1,000 notes over 16 generations used to keep 768,000 ranges (+45 MiB of heap after GC).
  const { documents, notes } = corpus(1_000);
  let sections = sectionsOf(documents, 0);
  fuse(documents, notes, sections, "mem-0");
  const afterFirst = heapUsed();
  for (let g = 1; g < generations; g++) {
    sections = sectionsOf(documents, g);
    const result = fuse(documents, notes, sections, "mem-" + g);
    if (g === generations - 1) {
      assertSameFusion(result, referenceFusion(documents, [], { notes, sections }), documents, "the last generation");
    }
  }
  sections = undefined;
  const growth = heapUsed() - afterFirst;
  assert.ok(growth < 4 * 1024 * 1024, "16 generations grew the heap by " + (growth / 1024 / 1024).toFixed(2) + " MiB");
  assert.deepEqual(sectionHashCacheStats(), { notes: 1_000, ranges: 48_000 }, "only the current generation is kept");

  // One generation above the total bound: the excess is verified without being cached, and still fused exactly.
  const large = corpus(3_000);
  const largeSections = sectionsOf(large.documents, 0);
  for (const pass of ["cold", "warm"]) {
    assertSameFusion(fuse(large.documents, large.notes, largeSections, "mem-large"),
      referenceFusion(large.documents, [], { notes: large.notes, sections: largeSections }), large.documents, pass);
    assert.deepEqual(sectionHashCacheStats(), { notes: 3_000, ranges: 131_072 }, pass);
  }

  // An observed 32-bit note keeps at most 4,096 ranges.
  const text = Array.from({ length: 5_000 }, (_, line) => "line " + line).join("\n");
  const imported = { path: "Mem/imported.md", content: text };
  const entry = getSectionCache(imported);
  const lines = text.split("\n");
  for (let line = 1; line <= 5_000; line++) {
    assert.equal(verifySectionHashWithEntry(imported, entry, line, line, smartTextHash(lines[line - 1]), new Map()), true);
  }
  assert.equal(entry.hashes.size, 4_096);
});

test("top-k selection equals a full sort truncated to k, ties included", async () => {
  const { topKFromMap } = await import("../dist/services/headlessHybridSearch.js");
  const random = seeded(100);
  for (const size of [0, 1, 59, 60, 61, 99, 100, 101, 250, 2_000]) {
    for (const levels of [1, 3, 50, 0]) {
      const list = new Map();
      for (let i = 0; i < size; i++) {
        const name = "N/" + Math.floor(random() * 1e9).toString(36) + "-" + i + ".md";
        list.set(name, levels ? Math.floor(random() * levels) / levels : random());
      }
      const sorted = [...list].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
      for (const k of [1, 60, 100]) {
        assert.deepEqual(topKFromMap(list, k), sorted.slice(0, k), `size ${size}, ${levels} levels, k ${k}`);
      }
    }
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
  // The generation whose metadata the lexical worker said it holds, as sent with each semantic job.
  const jobKeys = [];
  let semanticMode;
  let semanticHeapMb;
  let active;
  let lexicalWorker;
  let outcome;
  let expireJob;
  let expireIdle;
  let expireLexical;
  const maintained = Promise.withResolvers();
  // The deadline of each lexical search, in the order the searches started.
  const lexicalDeadlines = [];
  let clockOffset = 0;
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + clockOffset);
  const nativeTimeout = setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (callback.name === "expireSemanticJob") expireJob = { callback, ms };
    else if (callback.name === "expireIdleSearchWorker") expireLexical = callback;
    else if (callback.name === "expireSearchDeadline") lexicalDeadlines.push(callback);
    else if (callback.name === "expireIdleSemanticWorker") expireIdle = { callback, ms };
    else if (callback.name === "warmHeadlessSearch") {
      maintained.resolve();
      return { unref() {} };
    }
    else if (callback.name === "stopWaitingForPrimary" && Atomics.load(replyGate, 2)) {
      // #421 holds the primary worker at its reply gate only to send the next searches to the overflow worker:
      // their wait for it ends at once instead of after 4 seconds.
      return nativeTimeout(callback, 0, ...args);
    }
    return nativeTimeout(callback, ms, ...args);
  });
  const advanceRetry = () => { clockOffset += 30_001; };
  const crash = new Int32Array(new SharedArrayBuffer(4));
  // loads[0] counts generation loads; while loads[1] is 1 each load waits at that gate after announcing itself.
  const loads = new Int32Array(new SharedArrayBuffer(8));
  Atomics.store(loads, 1, 1);
  // While native[0] is 1, an encoder call holds the semantic worker's thread. native[1] is 1 once inside, 2 once out.
  const native = new Int32Array(new SharedArrayBuffer(8));
  const hold = new Int32Array(new SharedArrayBuffer(4));
  // The 150 ms semantic grace runs in the lexical worker. The test owns it: it never expires unless grace[0] is 1,
  // then it expires at once. grace[1] counts the grace timers armed, to show that the interception still matches.
  const grace = new Int32Array(new SharedArrayBuffer(8));
  // While replyGate[0] (primary slot) or replyGate[1] (overflow slot) is 1, that lexical worker stops before posting
  // its reply and sets replyGate[2] or replyGate[3] until the test opens the gate again.
  const replyGate = new Int32Array(new SharedArrayBuffer(16));
  workerThreads.Worker = class extends NativeWorker {
    constructor(url, options) {
      if (!url.href.endsWith("/headlessHybridSearchWorker.js")) {
        lexicalStarts++;
        super([
          "const { parentPort, workerData: { grace, replyGate, url, indexBudgetBytes } } = require('node:worker_threads');",
          "const gate = indexBudgetBytes === 256 * 1024 * 1024 ? 0 : 1;",
          "const post = parentPort.postMessage;",
          "parentPort.postMessage = function (...args) {",
          "  if (Atomics.load(replyGate, gate)) {",
          "    Atomics.store(replyGate, gate + 2, 1);",
          "    Atomics.notify(replyGate, gate + 2);",
          "    Atomics.wait(replyGate, gate, 1);",
          "    Atomics.store(replyGate, gate + 2, 0);",
          "  }",
          "  return post.apply(this, args);",
          "};",
          "const setTimer = globalThis.setTimeout;",
          "globalThis.setTimeout = (callback, ms, ...args) => {",
          "  if (ms !== 150) return setTimer(callback, ms, ...args);",
          "  Atomics.add(grace, 1, 1);",
          "  return setTimer(callback, Atomics.load(grace, 0) ? 0 : 2 ** 31 - 1, ...args);",
          "};",
          "import(url);",
        ].join("\n"), { ...options, eval: true, workerData: { ...options?.workerData, grace, replyGate, url: url.href } });
        lexicalWorker = this;
        return;
      }
      semanticStarts++;
      semanticHeapMb = options?.resourceLimits?.maxOldGenerationSizeMb;
      if (semanticMode === "start-failure") throw new Error("Injected worker startup failure");
      // The gates can delay a real vector read or model a stopped worker.
      super([
        "const { MessagePort, parentPort, workerData } = require('node:worker_threads');",
        "const { hold, loads, crash, native, mode, url } = workerData;",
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
        // Stands for a native call, which holds the thread: ONNX Runtime loads and runs a model that way.
        "    if (message === 'encoding' && Atomics.load(native, 0)) {",
        "      Atomics.store(native, 1, 1);",
        "      Atomics.notify(native, 1);",
        "      Atomics.wait(native, 0, 1);",
        "      Atomics.store(native, 1, 2);",
        "    }",
        "    return sent;",
        "  };",
        "  import(url);",
        "}",
      ].join("\n"), { ...options, eval: true,
        workerData: { ...options.workerData, hold, loads, crash, native, mode: semanticMode, url: url.href } });
      active = this;
      this.semantic = true;
    }

    postMessage(...args) {
      if (this.semantic) {
        semanticPosts++;
        if (args[0] && typeof args[0] === "object" && "port" in args[0]) jobKeys.push(args[0].knownGenerationKey);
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
    const { keepHeadlessSearchWarm, searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
    const { config } = await import("../dist/config/index.js");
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
    assert.equal(jobKeys.at(-1), undefined, "a lexical worker that never fused receives the metadata");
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
    const firstKey = jobKeys.at(-1);
    assert.match(firstKey ?? "", /^[0-9a-f]{64}$/u, "the next job names the generation already held: scores only");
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

    // Check that the primary lexical worker restarts without restarting semantics.
    // Its idle expiry is called instead of waited for.
    const lexicalBefore = lexicalStarts;
    const lexicalExit = once(lexicalWorker, "exit", { signal: AbortSignal.timeout(5_000) });
    expireLexical();
    await lexicalExit;
    // The slot becomes available when the termination promise settles after the exit event.
    await new Promise(resolve => setImmediate(resolve));
    const afterIdle = await settled(decisionScope);
    assert.equal(afterIdle.hybridSearch.semanticStatus, "ready");
    assert.equal(jobKeys.at(-1), undefined, "a restarted lexical worker holds no metadata and receives it again");
    assert.equal(lexicalStarts, lexicalBefore + 1);
    assert.equal(semanticStarts, 1);

    const unindexed = { path: "Decisions/New.md", content: "Not indexed." };
    await put(unindexed);
    const partial = await settled(decisionScope);
    assert.equal(partial.hybridSearch.semanticStatus, "partial");
    assert.equal(partial.hybridSearch.staleNotes, 0);
    assert.match(partial.hybridSearch.reason, /cover/);
    await rm(path.join(vault, unindexed.path));

    // #421: the supervisor must credit a lexical worker with the generation whose metadata it really holds. A
    // worker that fused the metadata of B and then failed (a render refusal, or a search deadline that expires just
    // before its reply is processed) holds B. Back on A, scores sent without metadata would be refused as stale.
    // Each case runs on the primary and on the overflow slot. On the overflow slot, the primary slot reloads A, so the
    // tested worker answers nothing between its failure and the final search. On the primary slot, any search held
    // there answers and names B again: the tested worker reloads A itself, and the key its slot sends with that next
    // hybrid request, before any other reply on the slot, must be B's, not A's, which the failed search was sent with.
    const reachedGate = async gate => {
      while (Atomics.load(replyGate, gate + 2) === 0) await Atomics.waitAsync(replyGate, gate + 2, 0).value;
    };
    const openGate = gate => {
      Atomics.store(replyGate, gate, 0);
      Atomics.notify(replyGate, gate);
    };
    // A lexical search held before its reply keeps the primary slot busy: the next searches take the overflow slot.
    const holdPrimary = async () => {
      Atomics.store(replyGate, 0, 1);
      process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH = "false";
      let holding;
      try {
        holding = run(decisionScope);
      } finally {
        process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH = "true";
      }
      holding.catch(() => {});
      await reachedGate(0);
      return async () => {
        openGate(0);
        assert.equal((await holding).hybridSearch, undefined);
      };
    };
    const budgetNotes = Array.from({ length: 20 }, (_, i) => ({
      path: "Budget/Big-" + String(i).padStart(2, "0") + ".md", content: "budgetword filler text. ".repeat(600) }));
    const failAfterFusion = async (variant, gate) => {
      const posts = semanticPosts;
      if (variant === "render") {
        for (const doc of budgetNotes) await put(doc);
        try {
          await assert.rejects(run({ query: "budgetword", searchInPath: "Budget", responseMode: "detailed",
            maxMatchesPerFile: 20, contextLength: 1000 }), error => error.details?.reasonCode === "headless_search_budget");
        } finally {
          await rm(path.join(vault, "Budget"), { recursive: true, force: true });
        }
      } else {
        const deadlines = lexicalDeadlines.length;
        Atomics.store(replyGate, gate, 1);
        const pending = run(decisionScope);
        pending.catch(() => {});
        await reachedGate(gate);
        assert.equal(lexicalDeadlines.length, deadlines + 1);
        // The fused reply is ready; the deadline expires before the supervisor receives it.
        lexicalDeadlines.at(-1)();
        openGate(gate);
        await assert.rejects(pending, error => error.details?.reasonCode === "headless_search_scan_timeout");
      }
      assert.equal(semanticPosts, posts + 1, "the failed search received the scores of B");
      assert.notEqual(jobKeys.at(-1), undefined, "the tested worker was credited with A");
      await outcome;
      return jobKeys.at(-1);
    };
    for (const overflow of [false, true]) {
      for (const variant of ["render", "timeout"]) {
        const label = (overflow ? "overflow" : "primary") + " slot, " + variant;
        let release = overflow ? await holdPrimary() : undefined;
        let keyOfA;
        try {
          assert.equal((await settled()).hybridSearch.generationId, "first", label);
          await activate("second");
          // B is loaded by a search that answers lexically during the load: it fuses nothing.
          const loadB = await search(decisionScope);
          assert.equal(loadB.loaded, true, label);
          assert.equal(loadB.result.hybridSearch.semanticStatus, "slow", label);
          keyOfA = await failAfterFusion(variant, overflow ? 1 : 0);
        } finally {
          await release?.();
          release = undefined;
        }
        await activate("first");
        const keys = jobKeys.length;
        assert.equal((await search(decisionScope)).loaded, true, label);
        if (!overflow) {
          // A job that must load another generation can be posted again to a fresh semantic worker, with the same key.
          const sent = new Set(jobKeys.slice(keys));
          assert.equal(sent.size, 1, label);
          const [sentKey] = sent;
          assert.notEqual(sentKey, keyOfA, label + ": the worker that fused B was still credited with A");
          assert.notEqual(sentKey, undefined, label + ": the worker that fused B was credited with no generation");
        }
        try {
          if (overflow) release = await holdPrimary();
          const back = await settled();
          assert.notEqual(back.hybridSearch.semanticStatus, "stale", label + ": the worker still holds B");
          assert.equal(back.hybridSearch.generationId, "first", label);
          assert.equal(back.results.length, 100, label);
        } finally {
          await release?.();
          release = undefined;
        }
      }
    }

    const lexicalOrder = await lexical({ query: "common phrase", searchInPath: "Notes" });
    const replaced = await changedDuringSearch(() => activate("second"), { query: "common phrase", searchInPath: "Notes" });
    assert.equal(replaced.hybridSearch.mode, "lexical");
    assert.equal(replaced.hybridSearch.semanticStatus, "stale");
    assert.match(replaced.hybridSearch.reason, /changed/);
    assert.deepEqual(replaced.results, lexicalOrder.results);
    const reloaded = await settled({ searchInPath: "Notes" });
    assert.equal(reloaded.hybridSearch.generationId, "second");
    assert.deepEqual(order(reloaded), referenceOrder([], reversed));
    assert.equal(jobKeys.at(-1), firstKey, "the first job after a generation change still names the old one");
    const unreadable = await changedDuringSearch(() => writeFile(pointer, "not a valid pointer"),
      { query: "common phrase", searchInPath: "Notes" });
    assert.match(jobKeys.at(-1) ?? "", /^[0-9a-f]{64}$/u);
    assert.notEqual(jobKeys.at(-1), firstKey, "the metadata of the new generation replaced the old one");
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
      assert.equal(expireIdle.ms, 60_000, "the semantic worker's default idle delay");
      expireIdle.callback();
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

    // A cold encoder that answers 20 seconds after it started is in time: the next search is semantic. Meanwhile a
    // search is lexical at once: the grace, held open, would keep it waiting.
    const reached = Promise.withResolvers();
    const answer = Promise.withResolvers();
    beforeReply = () => { reached.resolve(); return answer.promise; };
    const loading = notice(active, message => message === "encoding");
    const coldStarts = semanticStarts;
    Atomics.store(grace, 0, 1);
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    Atomics.store(grace, 0, 0);
    await Promise.all([reached.promise, loading]);
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    const encoded20s = outcome;
    if (expireJob.ms <= 20_000) expireJob.callback();
    answer.resolve();
    await Promise.race([encoded20s, once(active, "exit")]);
    await expectReady();
    assert.equal(semanticStarts, coldStarts, "the worker and its encoder stay loaded");

    // A maintenance search on a cold worker, whose model takes 12 seconds to load, makes the first client search
    // semantic. Its next run is captured and never happens.
    await stopIdle();
    const modelLoading = Promise.withResolvers();
    const modelLoaded = Promise.withResolvers();
    beforeReply = () => { modelLoading.resolve(); return modelLoaded.promise; };
    config.obsidianHeadlessSearchKeepWarmMs = 59_000;
    keepHeadlessSearchWarm();
    const maintenanceJob = outcome;
    const maintenanceEncoding = notice(active, message => message === "encoding");
    await maintained.promise;
    Atomics.store(loads, 1, 0);
    Atomics.notify(loads, 1);
    await Promise.all([modelLoading.promise, maintenanceEncoding]);
    Atomics.store(loads, 1, 1);
    if (expireJob.ms <= 12_000) expireJob.callback();
    modelLoaded.resolve();
    await Promise.race([maintenanceJob, once(active, "exit")]);
    const maintenanceStarts = semanticStarts;
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "ready", "the maintenance search did not warm the encoder");
    assert.equal(semanticStarts, maintenanceStarts);

    // A black-holed encoder times out after the lexical request has returned.
    mode = "hang";
    const called = Promise.withResolvers();
    beforeReply = called.resolve;
    const encoding = notice(active, message => message === "encoding");
    Atomics.store(grace, 0, 1);
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    Atomics.store(grace, 0, 0);
    await Promise.all([called.promise, encoding]);
    assert.equal(expireJob?.ms, 30_000);
    const hungCalls = embeds;
    const hungExit = workerExit();
    expireJob.callback();
    await hungExit;
    await expectFailure(/encoder timed out/);
    assert.equal(embeds, hungCalls);
    advanceRetry();
    mode = "ok";
    await expectReady();

    // An encoder call that holds its thread past the deadline ends before its worker does: terminating the
    // worker inside a native ONNX Runtime call aborts the whole server.
    const held = notice(active, message => message === "encoding");
    const inside = Atomics.waitAsync(native, 1, 0).value;
    Atomics.store(native, 0, 1);
    Atomics.store(grace, 0, 1);
    assert.equal((await run(decisionScope)).hybridSearch.semanticStatus, "slow");
    Atomics.store(grace, 0, 0);
    await Promise.all([held, inside]);
    assert.equal(expireJob.ms, 30_000);
    const heldStarts = semanticStarts;
    // The supervisor chooses between "stop" and terminate() inside this callback.
    const terminate = t.mock.method(active, "terminate");
    expireJob.callback();
    assert.equal(terminate.mock.callCount(), 0, "the worker was terminated inside its encoder call");
    advanceRetry();
    await expectFailure(/encoder timed out/);
    assert.equal(semanticStarts, heldStarts, "no second semantic worker starts next to the held one");
    const heldExit = workerExit();
    Atomics.store(native, 0, 0);
    Atomics.notify(native, 0);
    await heldExit;
    assert.equal(Atomics.load(native, 1), 2, "the encoder call returned before its worker left");
    advanceRetry();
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
    Atomics.store(native, 0, 0);
    Atomics.notify(native, 0);
    await active?.terminate();
    workerThreads.Worker = NativeWorker;
    syncBuiltinESMExports();
    encoder.closeAllConnections();
    await new Promise(resolve => encoder.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
