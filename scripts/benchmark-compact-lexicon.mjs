// Reproducible synthetic benchmark comparing legacy Map-based LexicalIndex
// against CompactLexicalIndex (packed sorted UTF-8 ArrayBuffer per note).
// Run with: node --expose-gc scripts/benchmark-compact-lexicon.mjs [noteCount] [uniqueTermsPerNote]
import assert from "node:assert/strict";
import v8 from "node:v8";
import { performance } from "node:perf_hooks";
import { indexLexicalNote, queryTerms, rankLexical } from "../dist/services/rankedVaultSearch.js";
import {
  compactLexicalIndexBytes,
  indexCompactLexicalNote,
  rankCompactLexical,
} from "../dist/services/compactLexicalIndex.js";

const noteCount = Number(process.argv[2] ?? 20_000);
const uniqueTermsPerNote = Number(process.argv[3] ?? 120);
const sharedVocabSize = 5_000;
const MiB = bytes => `${(bytes / 1024 / 1024).toFixed(2)} MiB`;

function legacyEstimatedBytes(index) {
  let bytes = 64;
  for (const field of index) {
    bytes += 128;
    for (const term of field.frequencies.keys()) bytes += 64 + term.length * 2;
  }
  return bytes;
}

function forceGc() {
  if (typeof globalThis.gc === "function") {
    for (let i = 0; i < 4; i++) globalThis.gc();
  }
}

function memSnapshot() {
  forceGc();
  const heap = v8.getHeapStatistics();
  const proc = process.memoryUsage();
  return {
    usedHeap: heap.used_heap_size,
    external: heap.external_memory,
    totalTracked: heap.used_heap_size + heap.external_memory,
    rss: proc.rss,
  };
}

// Deterministic synthetic Markdown corpus (realistic mix of shared + rare terms).
const documents = new Array(noteCount);
for (let i = 0; i < noteCount; i++) {
  const shared = [];
  for (let s = 0; s < Math.floor(uniqueTermsPerNote * 0.7); s++) {
    shared.push(`topic${(i * 31 + s * 17) % sharedVocabSize}`);
  }
  const rare = [];
  for (let r = 0; r < Math.ceil(uniqueTermsPerNote * 0.3); r++) {
    rare.push(`rare${i}x${r}`);
  }
  const marker = i % 50 === 0 ? "benchmarkneedle " : "";
  documents[i] = {
    path: `Folder${i % 40}/Note-${i}.md`,
    content: `# Heading ${i % 200}\n${marker}${shared.join(" ")} ${rare.join(" ")}\n`,
  };
}

const queries = [
  "benchmarkneedle",
  "topic42 topic1337",
  "rare1234x0",
  "benchmarkneedle, topic99!",
];

// --- Legacy benchmark ---
const baseLegacy = memSnapshot();
const t0 = performance.now();
const legacyIndexes = new Array(noteCount);
let legacyBytes = 0;
for (let i = 0; i < noteCount; i++) {
  const idx = indexLexicalNote(documents[i].content, documents[i].path);
  legacyIndexes[i] = idx;
  legacyBytes += legacyEstimatedBytes(idx);
}
const legacyBuildMs = performance.now() - t0;
const afterLegacy = memSnapshot();

const t1 = performance.now();
const legacyResults = queries.map(q =>
  rankLexical(documents, legacyIndexes, queryTerms(q)).map(h => [h.document.path, h.matchCount, h.score]));
const legacyColdMs = performance.now() - t1;

const t2 = performance.now();
for (const q of queries) rankLexical(documents, legacyIndexes, queryTerms(q));
const legacyWarmMs = performance.now() - t2;

// Release legacy indexes before measuring compact indexes.
legacyIndexes.length = 0;
forceGc();

// --- Compact benchmark ---
const baseCompact = memSnapshot();
const t3 = performance.now();
const compactIndexes = new Array(noteCount);
let compactBytes = 0;
for (let i = 0; i < noteCount; i++) {
  const idx = indexCompactLexicalNote(documents[i].content, documents[i].path);
  compactIndexes[i] = idx;
  compactBytes += compactLexicalIndexBytes(idx);
}
const compactBuildMs = performance.now() - t3;
const afterCompact = memSnapshot();

const t4 = performance.now();
const compactResults = queries.map(q =>
  rankCompactLexical(documents, compactIndexes, queryTerms(q)).map(h => [h.document.path, h.matchCount, h.score]));
const compactColdMs = performance.now() - t4;

const t5 = performance.now();
for (const q of queries) rankCompactLexical(documents, compactIndexes, queryTerms(q));
const compactWarmMs = performance.now() - t5;

assert.deepEqual(compactResults, legacyResults, "ranking parity mismatch between legacy and compact indexes");

console.log(JSON.stringify({
  corpus: { noteCount, uniqueTermsPerNote, sharedVocabSize },
  gcExposed: typeof globalThis.gc === "function",
  legacy: {
    estimatedIndexBytes: legacyBytes,
    estimatedIndexMiB: MiB(legacyBytes),
    deltaUsedHeapMiB: MiB(afterLegacy.usedHeap - baseLegacy.usedHeap),
    deltaExternalMiB: MiB(afterLegacy.external - baseLegacy.external),
    deltaTrackedMiB: MiB(afterLegacy.totalTracked - baseLegacy.totalTracked),
    rssAfterMiB: MiB(afterLegacy.rss),
    buildMs: Number(legacyBuildMs.toFixed(1)),
    coldQueriesMs: Number(legacyColdMs.toFixed(2)),
    warmQueriesMs: Number(legacyWarmMs.toFixed(2)),
  },
  compact: {
    accountedIndexBytes: compactBytes,
    accountedIndexMiB: MiB(compactBytes),
    deltaUsedHeapMiB: MiB(afterCompact.usedHeap - baseCompact.usedHeap),
    deltaExternalMiB: MiB(afterCompact.external - baseCompact.external),
    deltaTrackedMiB: MiB(afterCompact.totalTracked - baseCompact.totalTracked),
    rssAfterMiB: MiB(afterCompact.rss),
    buildMs: Number(compactBuildMs.toFixed(1)),
    coldQueriesMs: Number(compactColdMs.toFixed(2)),
    warmQueriesMs: Number(compactWarmMs.toFixed(2)),
  },
  ratios: {
    estimatedBytesReduction: Number((legacyBytes / compactBytes).toFixed(2)),
    trackedMemoryReduction: Number(((afterLegacy.totalTracked - baseLegacy.totalTracked) / Math.max(1, afterCompact.totalTracked - baseCompact.totalTracked)).toFixed(2)),
  },
  parityVerified: true,
}, null, 2));
