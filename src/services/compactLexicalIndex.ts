// Compact per-note BM25F lexical index backed by a single packed ArrayBuffer.
// Each non-empty note stores its four fields (body, filename, aliases, headings)
// as sorted unique UTF-8 terms with uint32 byte offsets and raw term counts,
// eliminating per-note JS Map instances and duplicated string key storage.
import { comparePaths, indexLexicalNote, type LexicalIndex } from "./rankedVaultSearch.js";

const FIELD_COUNT = 4;
// Header layout in Uint32 words (followed by UTF-8 key bytes at keysStart):
//   [0..3]                               : field lengths (total occurrences per field)
//   [4..8]                               : field term ranges F[0..4] (F[4] = termCount)
//   [9 .. 9 + termCount]                 : absolute byte offsets of each key in `bytes`
//   [10 + termCount .. 9 + 2*termCount]  : raw uint32 frequency of each term
const LENGTHS_BASE = 0;
const FIELD_RANGE_BASE = FIELD_COUNT;
const KEY_OFFSETS_BASE = FIELD_RANGE_BASE + FIELD_COUNT + 1;
const HEADER_FIXED_WORDS = KEY_OFFSETS_BASE + 1;
const INDEX_WRAPPER_OVERHEAD_BYTES = 128;

const encoder = new TextEncoder();
const nonAscii = /[^\x00-\x7f]/;

export type CompactLexicalIndex = {
  readonly u32: Uint32Array;
  readonly bytes: Uint8Array;
  readonly termCount: number;
};

// Shared singleton for empty notes: zero ArrayBuffer allocation.
export const EMPTY_COMPACT_LEXICAL_INDEX: CompactLexicalIndex = Object.freeze({
  u32: new Uint32Array(KEY_OFFSETS_BASE),
  bytes: new Uint8Array(0),
  termCount: 0,
});

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function compareSliceToKey(
  pool: Uint8Array,
  start: number,
  end: number,
  key: Uint8Array,
): number {
  const sliceLen = end - start;
  const len = sliceLen < key.length ? sliceLen : key.length;
  for (let i = 0; i < len; i++) {
    const diff = pool[start + i]! - key[i]!;
    if (diff !== 0) return diff;
  }
  return sliceLen - key.length;
}

type PreparedField =
  | { kind: "empty" }
  | { kind: "ascii"; terms: string[]; frequencies: Map<string, number> }
  | { kind: "utf8"; entries: Array<{ bytes: Uint8Array; count: number }> };

/**
 * Packs a four-field LexicalIndex into a single contiguous ArrayBuffer with
 * sorted unique UTF-8 keys per field. Exact BM25F counts and field lengths are
 * preserved, including non-ASCII and supplementary-plane Unicode.
 */
export function compactIndexFromLexical(fields: LexicalIndex): CompactLexicalIndex {
  if (fields.length !== FIELD_COUNT) {
    throw new RangeError(`Expected ${FIELD_COUNT} lexical fields, received ${fields.length}.`);
  }
  const prepared: PreparedField[] = new Array(FIELD_COUNT);
  let termCount = 0;
  let totalKeyBytes = 0;

  for (let f = 0; f < FIELD_COUNT; f++) {
    const frequencies = fields[f]!.frequencies;
    const size = frequencies.size;
    if (size === 0) {
      prepared[f] = { kind: "empty" };
      continue;
    }
    // Fast zero-allocation path when every term in the field is pure ASCII:
    // UTF-16 code-unit order and UTF-8 byte order are identical.
    let allAscii = true;
    let asciiBytes = 0;
    const terms: string[] = new Array(size);
    let idx = 0;
    for (const term of frequencies.keys()) {
      terms[idx++] = term;
      if (allAscii) {
        if (nonAscii.test(term)) {
          allAscii = false;
        } else {
          asciiBytes += term.length;
        }
      }
    }
    if (allAscii) {
      terms.sort();
      prepared[f] = { kind: "ascii", terms, frequencies };
      termCount += size;
      totalKeyBytes += asciiBytes;
      continue;
    }
    const entries: Array<{ bytes: Uint8Array; count: number }> = new Array(size);
    for (let i = 0; i < size; i++) {
      const term = terms[i]!;
      entries[i] = { bytes: encoder.encode(term), count: frequencies.get(term)! };
    }
    entries.sort((a, b) => compareBytes(a.bytes, b.bytes));
    // Merge adjacent entries if distinct JS inputs encoded to identical UTF-8 bytes
    // (for example unpaired surrogates normalized to U+FFFD).
    let write = 0;
    for (let read = 0; read < entries.length; read++) {
      const current = entries[read]!;
      if (write > 0 && compareBytes(entries[write - 1]!.bytes, current.bytes) === 0) {
        entries[write - 1]!.count += current.count;
      } else {
        entries[write++] = current;
        totalKeyBytes += current.bytes.length;
      }
    }
    entries.length = write;
    prepared[f] = { kind: "utf8", entries };
    termCount += write;
  }

  if (termCount === 0) return EMPTY_COMPACT_LEXICAL_INDEX;

  const headerWords = HEADER_FIXED_WORDS + termCount * 2;
  const keysStart = headerWords * 4;
  const totalBytes = keysStart + totalKeyBytes;
  if (totalBytes > 0xffff_ffff) {
    throw new RangeError("Compact lexical index exceeds 32-bit offset capacity.");
  }

  const buffer = new ArrayBuffer(totalBytes);
  const u32 = new Uint32Array(buffer, 0, headerWords);
  const bytes = new Uint8Array(buffer);
  const countsBase = KEY_OFFSETS_BASE + termCount + 1;

  let termCursor = 0;
  let byteCursor = keysStart;
  for (let f = 0; f < FIELD_COUNT; f++) {
    u32[LENGTHS_BASE + f] = fields[f]!.length;
    u32[FIELD_RANGE_BASE + f] = termCursor;
    const field = prepared[f]!;
    if (field.kind === "ascii") {
      const { terms, frequencies } = field;
      for (let i = 0; i < terms.length; i++) {
        const term = terms[i]!;
        u32[KEY_OFFSETS_BASE + termCursor] = byteCursor;
        u32[countsBase + termCursor] = frequencies.get(term)!;
        for (let j = 0; j < term.length; j++) bytes[byteCursor++] = term.charCodeAt(j);
        termCursor++;
      }
    } else if (field.kind === "utf8") {
      const { entries } = field;
      for (let i = 0; i < entries.length; i++) {
        const { bytes: key, count } = entries[i]!;
        u32[KEY_OFFSETS_BASE + termCursor] = byteCursor;
        u32[countsBase + termCursor] = count;
        bytes.set(key, byteCursor);
        byteCursor += key.length;
        termCursor++;
      }
    }
  }
  u32[FIELD_RANGE_BASE + FIELD_COUNT] = termCursor;
  u32[KEY_OFFSETS_BASE + termCursor] = byteCursor;

  return { u32, bytes, termCount };
}

/**
 * Tokenizes a Markdown note with the canonical BM25F tokenizer and packs it
 * directly into a compact UTF-8 representation.
 */
export function indexCompactLexicalNote(text: string, notePath: string): CompactLexicalIndex {
  return compactIndexFromLexical(indexLexicalNote(text, notePath));
}

/**
 * Conservative memory accounting in bytes for one compact lexical index.
 * Empty notes share EMPTY_COMPACT_LEXICAL_INDEX and occupy 0 extra bytes.
 */
export function compactLexicalIndexBytes(index: CompactLexicalIndex): number {
  return index.bytes.byteLength === 0 ? 0 : INDEX_WRAPPER_OVERHEAD_BYTES + index.bytes.byteLength;
}

export function compactIndexFieldLength(index: CompactLexicalIndex, field: number): number {
  return index.u32[LENGTHS_BASE + field]!;
}

export function compactIndexTermCount(index: CompactLexicalIndex, field: number): number {
  return index.u32[FIELD_RANGE_BASE + field + 1]! - index.u32[FIELD_RANGE_BASE + field]!;
}

/**
 * Binary-searches a pre-encoded UTF-8 term inside one field of a compact index.
 * Returns the raw term frequency, or 0 when absent.
 */
export function compactIndexLookupKey(
  index: CompactLexicalIndex,
  field: number,
  keyUtf8: Uint8Array,
): number {
  if (index.termCount === 0) return 0;
  const { u32, bytes, termCount } = index;
  let lo = u32[FIELD_RANGE_BASE + field]!;
  let hi = u32[FIELD_RANGE_BASE + field + 1]!;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const start = u32[KEY_OFFSETS_BASE + mid]!;
    const end = u32[KEY_OFFSETS_BASE + mid + 1]!;
    const diff = compareSliceToKey(bytes, start, end, keyUtf8);
    if (diff === 0) return u32[KEY_OFFSETS_BASE + termCount + 1 + mid]!;
    if (diff < 0) lo = mid + 1;
    else hi = mid;
  }
  return 0;
}

export function compactIndexLookupTerm(
  index: CompactLexicalIndex,
  field: number,
  term: string,
): number {
  return compactIndexLookupKey(index, field, encoder.encode(term));
}

// BM25F scoring parameters — must match rankedVaultSearch.ts identically.
const weights = [1, 3, 3, 2];
const lengthNormalization = [0.75, 0.3, 0.3, 0.5];
const saturation = 1.2;

type Posting = { ids: Int32Array; counts: Uint32Array; frequencies: Float64Array };
type Corpus = { count: number; averages: number[]; postings: Map<string, Posting> };
const corpora = new WeakMap<CompactLexicalIndex[], Corpus>();
const MAX_CACHED_TERMS = 64;

function corpusOf(indexes: CompactLexicalIndex[], count: number): Corpus {
  let corpus = corpora.get(indexes);
  if (!corpus || corpus.count !== count) {
    const averages = weights.map((_, field) => {
      let total = 0;
      for (let i = 0; i < indexes.length; i++) total += indexes[i]!.u32[LENGTHS_BASE + field]!;
      return total / count || 1;
    });
    corpus = { count, averages, postings: new Map() };
    corpora.set(indexes, corpus);
  }
  return corpus;
}

function postingOf(corpus: Corpus, indexes: CompactLexicalIndex[], term: string): Posting {
  const cached = corpus.postings.get(term);
  if (cached) return cached;
  const key = encoder.encode(term);
  const { averages } = corpus;
  const ids: number[] = [];
  const counts: number[] = [];
  const frequencies: number[] = [];
  for (let id = 0; id < indexes.length; id++) {
    const index = indexes[id]!;
    if (index.termCount === 0) continue;
    let count = 0;
    let frequency = 0;
    for (let field = 0; field < FIELD_COUNT; field++) {
      const raw = compactIndexLookupKey(index, field, key);
      if (raw === 0) continue;
      const length = index.u32[LENGTHS_BASE + field]!;
      const b = lengthNormalization[field]!;
      count += raw;
      frequency += raw * weights[field]! / (1 - b + b * length / averages[field]!);
    }
    if (count === 0) continue;
    ids.push(id);
    counts.push(count);
    frequencies.push(frequency);
  }
  const posting: Posting = {
    ids: Int32Array.from(ids),
    counts: Uint32Array.from(counts),
    frequencies: Float64Array.from(frequencies),
  };
  if (corpus.postings.size >= MAX_CACHED_TERMS) {
    corpus.postings.delete(corpus.postings.keys().next().value!);
  }
  corpus.postings.set(term, posting);
  return posting;
}

export type CompactLexicalHit<T> = { document: T; score: number; matchCount: number };

/**
 * Ranks documents using the exact BM25F formula and tie-breaking of
 * rankedVaultSearch.rankLexical over compact per-note indexes.
 */
export function rankCompactLexical<T extends { path: string }>(
  documents: T[],
  indexes: CompactLexicalIndex[],
  query: Set<string>,
  checkStop?: () => void,
): CompactLexicalHit<T>[] {
  const count = documents.length;
  if (count === 0) return [];
  const corpus = corpusOf(indexes, count);
  const scores = new Float64Array(count);
  const matchCounts = new Uint32Array(count);
  const hitIds: number[] = [];
  for (const term of query) {
    checkStop?.();
    const { ids, counts, frequencies } = postingOf(corpus, indexes, term);
    const idf = Math.log1p((count - ids.length + 0.5) / (ids.length + 0.5));
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      if (matchCounts[id] === 0) hitIds.push(id);
      matchCounts[id]! += counts[i]!;
      const frequency = frequencies[i]!;
      scores[id]! += idf * (saturation + 1) * frequency / (saturation + frequency);
    }
  }
  const hits: CompactLexicalHit<T>[] = new Array(hitIds.length);
  for (let i = 0; i < hitIds.length; i++) {
    const id = hitIds[i]!;
    hits[i] = { document: documents[id]!, matchCount: matchCounts[id]!, score: scores[id]! };
  }
  return hits.sort((a, b) => b.score - a.score || comparePaths(a.document.path, b.document.path));
}
