export type SearchSpan = { index: number; length: number };
export type ExactMatches = { matchCount: number; spans: SearchSpan[] };
export type ExactSearchWork = { pattern: string; flags: string; texts: string[]; snippets: number };

export function exactMatches(work: ExactSearchWork, checkStop?: () => void): ExactMatches[] {
  const { pattern, flags, texts, snippets } = work;
  const regex = new RegExp(pattern, flags);
  return texts.map((content): ExactMatches => {
    checkStop?.();
    regex.lastIndex = 0;
    let matchCount = 0;
    const spans: SearchSpan[] = [];
    let match;
    while ((match = regex.exec(content)) !== null) {
      if ((matchCount & 4095) === 0) checkStop?.();
      matchCount++;
      const length = match[0].length;
      if (spans.length < snippets) spans.push({ index: match.index, length });
      if (length === 0) regex.lastIndex++;
    }
    return { matchCount, spans };
  });
}
