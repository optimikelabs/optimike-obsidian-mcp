// Canonical AJSON written by the standalone producer and attested by its manifest.
type Part = { row: number; readHash: string };
type Source = { note: Part; tags: string[]; blocks: Record<string, Part & { lines: number[] }> };

export function sourceRecord(relative: string, source: Source, fingerprint: string) {
  function metadata(part: Part) {
    return {
      last_read: { hash: part.readHash },
      embedding: { default: { [fingerprint]: {
        file: fingerprint, file_i: part.row, read_hash: part.readHash,
      } } },
    };
  }
  return {
    path: relative,
    metadata: { tags: source.tags },
    ...metadata(source.note),
    blocks_data: Object.fromEntries(Object.entries(source.blocks).map(([key, block]) => [
      key, { lines: block.lines, ...metadata(block) },
    ])),
  };
}

export function sourceLine(relative: string, source: Source, fingerprint: string): string {
  return JSON.stringify("smart_sources:" + relative) + ": " +
    JSON.stringify(sourceRecord(relative, source, fingerprint)) + ",\n";
}
