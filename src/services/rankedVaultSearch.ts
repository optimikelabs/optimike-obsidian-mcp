// BM25F weights, tokenization and packed postings ported from PR #246.
import path from "node:path/posix";
import { CORE_SCHEMA, load } from "js-yaml";
const stopWords = new Set((
  "a ai aux au avec ce ces cet cette cela celui comme comment dans de des du elle en est et eux il ils je la le les leur lui mais me moi mon ne nos notre nous on ou par pas pour quand que quel quelle quels quelles qui sa se ses si son sont sur tes ton tu un une vos votre vous " +
  "an and are as at be by can do does for from had has have how i in is it its of on or our that the their them these they this to was were what when where which who will with you your"
).split(" "));

function fold(word: string): string {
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

type LexicalDocument = { path: string; content: string };
type LexicalHit<T> = { document: T; score: number; matchCount: number };

// Each term's postings are consecutive (document ID, term frequency) pairs.
// The offsets and all pairs for a field share two typed arrays.
type PostingField = { terms: Map<string, number>; offsets: Uint32Array; pairs: Uint32Array };
const fieldCount = 4;

function packPostings(postings: Map<string, number[]>): PostingField {
  const terms = new Map<string, number>();
  const offsets = new Uint32Array(postings.size + 1);
  let length = 0;
  for (const [term, pairs] of postings) {
    offsets[terms.size] = length;
    terms.set(term, terms.size);
    length += pairs.length;
  }
  offsets[terms.size] = length;
  const pairs = new Uint32Array(length);
  for (const [term, rows] of postings) pairs.set(rows, offsets[terms.get(term)!]!);
  return { terms, offsets, pairs };
}

function buildPostings(documents: LexicalDocument[]) {
  const normalizedTerms = new Map<string, string | undefined>();
  const lengths = new Uint32Array(documents.length * fieldCount);
  const postings = Array.from({ length: fieldCount }, () => new Map<string, number[]>());
  for (const [id, document] of documents.entries()) {
    const fields = indexNote(document.content, document.path);
    fields.forEach((content, field) => {
      const terms = new Map<string, number>();
      for (const raw of content.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []) {
        let term = normalizedTerms.get(raw);
        if (term === undefined && !normalizedTerms.has(raw)) {
          term = termOf(raw);
          if (normalizedTerms.size < 32768) normalizedTerms.set(raw, term);
        }
        if (term === undefined) continue;
        lengths[id * fieldCount + field]!++;
        terms.set(term, (terms.get(term) ?? 0) + 1);
      }
      for (const [term, count] of terms) {
        const rows = postings[field]!.get(term);
        if (rows) rows.push(id, count);
        else postings[field]!.set(term, [id, count]);
      }
    });
  }
  return { lengths, fields: postings.map(packPostings) };
}

export function queryTerms(query: string): Set<string> {
  return new Set(tokenize(query));
}

// BM25F: normalize frequency by each field's length, weight it, then
// apply BM25 saturation and inverse document frequency once per term.
const weights = [1, 3, 3, 2];
const lengthNormalization = [0.75, 0.3, 0.3, 0.5];
const saturation = 1.2;

export function rankLexical<T extends LexicalDocument>(
  documents: T[],
  query: Set<string>,
): LexicalHit<T>[] {
  const count = documents.length;
  if (!query.size || !count) return [];
  const { lengths, fields } = buildPostings(documents);
  const totals = weights.map(() => 0);
  for (let id = 0; id < count; id++) {
    for (let field = 0; field < fieldCount; field++) totals[field]! += lengths[id * fieldCount + field]!;
  }
  const averages = totals.map((total) => total / count || 1);
  const scores = new Float64Array(documents.length);
  const matchCounts = new Uint32Array(documents.length);
  const frequencies = new Float64Array(documents.length);
  for (const term of query) {
    const touched: number[] = [];
    for (const [field, { terms, offsets, pairs }] of fields.entries()) {
      const termId = terms.get(term);
      if (termId === undefined) continue;
      const b = lengthNormalization[field]!;
      for (let row = offsets[termId]!; row < offsets[termId + 1]!; row += 2) {
        const id = pairs[row]!;
        if (!frequencies[id]) touched.push(id);
        const raw = pairs[row + 1]!;
        matchCounts[id]! += raw;
        frequencies[id]! += raw * weights[field]! / (1 - b + b * lengths[id * fieldCount + field]! / averages[field]!);
      }
    }
    const idf = Math.log1p((count - touched.length + 0.5) / (touched.length + 0.5));
    for (const id of touched) {
      const frequency = frequencies[id]!;
      scores[id]! += idf * (saturation + 1) * frequency / (saturation + frequency);
      frequencies[id] = 0;
    }
  }
  const hits: LexicalHit<T>[] = [];
  for (const [id, doc] of documents.entries()) {
    if (matchCounts[id]) hits.push({ document: doc, matchCount: matchCounts[id]!, score: scores[id]! });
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
