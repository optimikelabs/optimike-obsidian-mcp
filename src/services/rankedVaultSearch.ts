// BM25F weights and tokenization ported from PR #246.
import path from "node:path/posix";
import { CORE_SCHEMA, load } from "js-yaml";
const stopWords = new Set((
  "a ai aux au avec ce ces cet cette cela celui comme comment dans de des du elle en est et eux il ils je la le les leur lui mais me moi mon ne nos notre nous on ou par pas pour quand que quel quelle quels quelles qui sa se ses si son sont sur tes ton tu un une vos votre vous " +
  "an and are as at be by can do does for from had has have how i in is it its of on or our that the their them these they this to was were what when where which who will with you your"
).split(" "));

const nonAscii = /[^\x00-\x7f]/;
function fold(word: string): string {
  if (!nonAscii.test(word)) return word.toLowerCase();
  return word.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replaceAll("œ", "oe").replaceAll("æ", "ae");
}

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("eaux")) return word.slice(0, -1);
  if (word.length > 4 && /[sx]$/u.test(word) && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function termOf(word: string): string | undefined {
  const folded = fold(word);
  if (folded.length < 2 || stopWords.has(folded)) return undefined;
  return stem(folded);
}

function tokenize(text: string): string[] {
  return (text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [])
    .map(termOf).filter((term): term is string => term !== undefined);
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string");
}

function markdownParts(text: string) {
  const frontmatter = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[^\S\r\n]*(?:\r?\n|$)/mu.exec(text);
  if (frontmatter?.index !== 0) return { body: text, aliases: [] };
  let metadata: { aliases?: unknown; alias?: unknown } | undefined;
  try {
    const parsed = load(frontmatter[1]!, { schema: CORE_SCHEMA });
    if (parsed && typeof parsed === "object") metadata = parsed;
  } catch {
    // A broken metadata block cannot make the Markdown unsearchable.
  }
  return {
    body: text.slice(frontmatter[0].length),
    aliases: [...strings(metadata?.aliases), ...strings(metadata?.alias)],
  };
}

function headings(lines: string[]): Array<{ line: number; level: number; title: string }> {
  const result: Array<{ line: number; level: number; title: string }> = [];
  let fence: string | undefined;
  for (const [line, content] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(content);
    if (marker && !fence) {
      fence = marker[1];
      continue;
    }
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)/u.exec(content);
    if (heading) result.push({
      line, level: heading[1]!.length, title: heading[2]!.trimEnd().replace(/\s+#+$/u, ""),
    });
  }
  return result;
}

function indexNote(text: string, notePath: string) {
  const { body, aliases } = markdownParts(text);
  const lines = body.split(/\r?\n/u);
  const outline = headings(lines);
  const headingLines = new Set(outline.map(({ line }) => line));
  return [
    lines.filter((_, line) => !headingLines.has(line)).join("\n"),
    path.basename(notePath, path.extname(notePath)),
    aliases.join("\n"),
    outline.map(({ title }) => title).join("\n"),
  ];
}

type LexicalHit<T> = { document: T; score: number; matchCount: number };
type LexicalField = { length: number; frequencies: Map<string, number> };
export type LexicalIndex = LexicalField[];
const normalizedTerms = new Map<string, string | undefined>();

// These two character classes are equivalent within the detected alphabet.
// Keep the Unicode tokenizer for combining marks and all other alphabets.
const outsideLatin = /[^\x00-\x7fÀ-ÖØ-öø-ÿŒœ]/u;
const latinTokens = /[A-Za-z0-9À-ÖØ-öø-ÿŒœ]+/g;
const unicodeTokens = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

export function indexLexicalNote(text: string, notePath: string): LexicalIndex {
  return indexNote(text, notePath).map(content => {
    const frequencies = new Map<string, number>();
    const rawCounts = new Map<string, number>();
    for (const raw of content.match(outsideLatin.test(content) ? unicodeTokens : latinTokens) ?? []) {
      rawCounts.set(raw, (rawCounts.get(raw) ?? 0) + 1);
    }
    let length = 0;
    for (const [raw, count] of rawCounts) {
      let term = normalizedTerms.get(raw);
      if (term === undefined && !normalizedTerms.has(raw)) {
        term = termOf(raw);
        if (normalizedTerms.size < 32768 && raw.length < 128) normalizedTerms.set(raw, term);
      }
      if (term === undefined) continue;
      length += count;
      frequencies.set(term, (frequencies.get(term) ?? 0) + count);
    }
    return { length, frequencies };
  });
}

export function queryTerms(query: string): Set<string> {
  return new Set(tokenize(query));
}

// BM25F: normalize frequency by each field's length, weight it, then
// apply BM25 saturation and inverse document frequency once per term.
const weights = [1, 3, 3, 2];
const lengthNormalization = [0.75, 0.3, 0.3, 0.5];
const saturation = 1.2;

// Postings of the terms already queried on one array of indexes. A caller that
// passes the same array again (and never mutates it), as a warm search worker
// does, ranks those terms without scanning every index. Each posting is computed
// with the same expressions, in the same order, as a scan: scores are identical.
// The WeakMap entry lives exactly as long as the caller keeps that array, and the
// postings of an array are bounded by MAX_CACHED_TERMS.
type Posting = { ids: number[]; counts: number[]; frequencies: number[] };
type Corpus = { count: number; averages: number[]; postings: Map<string, Posting> };
const corpora = new WeakMap<LexicalIndex[], Corpus>();
const MAX_CACHED_TERMS = 64;

function corpusOf(indexes: LexicalIndex[], count: number): Corpus {
  let corpus = corpora.get(indexes);
  if (!corpus || corpus.count !== count) {
    const averages = weights.map((_, field) =>
      indexes.reduce((total, index) => total + index[field]!.length, 0) / count || 1);
    corpus = { count, averages, postings: new Map() };
    corpora.set(indexes, corpus);
  }
  return corpus;
}

function postingOf(corpus: Corpus, indexes: LexicalIndex[], term: string): Posting {
  let posting = corpus.postings.get(term);
  if (posting) return posting;
  posting = { ids: [], counts: [], frequencies: [] };
  const { averages } = corpus;
  for (let id = 0; id < indexes.length; id++) {
    const index = indexes[id]!;
    let count = 0;
    let frequency = 0;
    for (let field = 0; field < index.length; field++) {
      const { length, frequencies: terms } = index[field]!;
      const raw = terms.get(term);
      if (raw === undefined) continue;
      const b = lengthNormalization[field]!;
      count += raw;
      frequency += raw * weights[field]! / (1 - b + b * length / averages[field]!);
    }
    if (!count) continue;
    posting.ids.push(id);
    posting.counts.push(count);
    posting.frequencies.push(frequency);
  }
  if (corpus.postings.size >= MAX_CACHED_TERMS) corpus.postings.delete(corpus.postings.keys().next().value!);
  corpus.postings.set(term, posting);
  return posting;
}

export function rankLexical<T extends { path: string }>(
  documents: T[],
  indexes: LexicalIndex[],
  query: Set<string>,
  checkStop?: () => void,
): LexicalHit<T>[] {
  const count = documents.length;
  if (!count) return [];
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
      if (!matchCounts[id]) hitIds.push(id);
      matchCounts[id]! += counts[i]!;
      const frequency = frequencies[i]!;
      scores[id]! += idf * (saturation + 1) * frequency / (saturation + frequency);
    }
  }
  const hits: LexicalHit<T>[] = new Array(hitIds.length);
  for (let i = 0; i < hitIds.length; i++) {
    const id = hitIds[i]!;
    hits[i] = { document: documents[id]!, matchCount: matchCounts[id]!, score: scores[id]! };
  }
  return hits.sort((a, b) => b.score - a.score || comparePaths(a.document.path, b.document.path));
}

export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function lexicalSnippets(text: string, query: Set<string>, limit: number, context: number) {
  const snippets = [];
  for (const match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)) {
    if (!query.has(termOf(match[0]) ?? "")) continue;
    const start = Math.max(0, match.index - context);
    snippets.push({
      context: text.slice(start, match.index + match[0].length + context),
      matchText: match[0],
      position: match.index - start,
    });
    if (snippets.length >= limit) break;
  }
  return snippets;
}
