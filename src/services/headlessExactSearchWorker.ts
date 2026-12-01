import { parentPort, workerData } from "node:worker_threads";

export type SearchSpan = { index: number; length: number };
export type ExactMatches = { matchCount: number; spans: SearchSpan[] };
export type ExactSearchWork = { pattern: string; flags: string; texts: string[]; snippets: number };

const { pattern, flags, texts, snippets } = workerData as ExactSearchWork;
const regex = new RegExp(pattern, flags);
const results = texts.map((content): ExactMatches => {
  regex.lastIndex = 0;
  let matchCount = 0;
  const spans: SearchSpan[] = [];
  let match;
  while ((match = regex.exec(content)) !== null) {
    matchCount++;
    const length = match[0].length;
    if (spans.length < snippets) spans.push({ index: match.index, length });
    if (length === 0) regex.lastIndex++;
  }
  return { matchCount, spans };
});
parentPort!.postMessage(results);
