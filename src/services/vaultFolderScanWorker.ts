import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { exactMatches } from "./headlessExactSearch.js";

const BATCH = 16;
const MAX_READS = 5;
// A note written this recently is read again at the end of the scan: a write in
// place first empties the file, and its timestamp may not move between two writes.
const RECENT_MS = 2_000;
const EMPTIED_WAIT_MS = 10;

export type VaultScanJob = {
  files: { path: string; diskPath: string }[];
  pattern: string;
  flags: string;
  /** The searched text, unless the pattern is a regex. */
  literal?: string;
  words?: string[];
  snippets: number;
  contextLength: number;
  maxCandidates: number;
  /** Next file to read, then candidates found, shared by the workers of one search. */
  progress: Int32Array;
};
export type ScannedNote = {
  path: string;
  mtime: number;
  ctime: number;
  matchCount: number;
  matches: { context: string; matchText: string; position: number }[];
};
type Outcome = { candidate: boolean; note?: ScannedNote };

const { files, pattern, flags, literal, words, snippets, contextLength, maxCandidates, progress } = workerData as VaultScanJob;
// Like Obsidian: invalid UTF-8 is replaced and one leading BOM is dropped.
const decoder = new TextDecoder();

/**
 * Tests the undecoded bytes, one character per byte. Decoding is most of the
 * cost of a scan, and this rules out most notes without ever missing one: with
 * or without the "i" flag, an ASCII character only matches ASCII characters,
 * which are the same single bytes in UTF-8, and any other character only
 * matches characters made of bytes above 0x7f.
 */
function byteFilter(text: string): RegExp {
  return new RegExp(text.replace(/[^\x00-\x7f]+|[.*+?^${}()|[\]\\]/gu, (part) =>
    part.charCodeAt(0) > 0x7f ? "[\\x80-\\xff]+" : "\\" + part), flags.replace("g", ""));
}
// Several words: Obsidian proposes notes that hold them all, wherever they are.
const severalWords = words !== undefined && words.length !== 1;
const byteFilters = severalWords ? words.map(byteFilter) : literal === undefined ? [] : [byteFilter(literal)];
let buffer = Buffer.allocUnsafe(256 * 1024);

function readNote(diskPath: string) {
  const file = openSync(diskPath, "r");
  try {
    for (let reads = 0; reads < MAX_READS; reads++) {
      const before = fstatSync(file);
      if (buffer.length < before.size) buffer = Buffer.allocUnsafe(before.size);
      const bytes = buffer.subarray(0, before.size);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(file, bytes, length, bytes.length - length, length);
        if (!count) break;
        length += count;
      }
      const after = fstatSync(file);
      if (length === after.size && before.size === after.size && before.mtimeMs === after.mtimeMs) {
        return { bytes, stat: after };
      }
    }
  } finally {
    closeSync(file);
  }
  throw new Error("The note kept changing while it was read.");
}

function hasWords(content: string): boolean {
  const text = content.toLowerCase();
  return words!.every((word) => text.includes(word));
}

function search(notePath: string, { bytes, stat }: ReturnType<typeof readNote>): Outcome {
  if (byteFilters.length) {
    const raw = bytes.toString("latin1");
    if (!byteFilters.every((filter) => filter.test(raw))) return { candidate: false };
  }
  const content = decoder.decode(bytes);
  if (severalWords && !hasWords(content)) return { candidate: false };
  const [{ matchCount, spans }] = exactMatches({ pattern, flags, texts: [content], snippets });
  if (!matchCount) return { candidate: severalWords };
  // One word: checked after the match, which rules out nearly every note first.
  if (words?.length === 1 && !hasWords(content)) return { candidate: false };
  return {
    candidate: true,
    note: {
      path: notePath,
      // Rounded as Obsidian does.
      mtime: Math.round(stat.mtimeMs),
      ctime: Math.round(stat.birthtimeMs),
      matchCount,
      matches: spans.map(({ index, length }) => {
        const start = Math.max(0, index - contextLength);
        return {
          context: content.substring(start, Math.min(content.length, index + length + contextLength)),
          matchText: content.substring(index, index + length),
          position: index - start,
        };
      }),
    },
  };
}

const outcomes = new Map<number, Outcome>();
const recent: number[] = [];
const pause = new Int32Array(new SharedArrayBuffer(4));

function scan(index: number): number {
  const { path, diskPath } = files[index]!;
  let read = readNote(diskPath);
  // Emptied a moment ago: most likely a write in place whose text is on its way.
  for (let waits = 1; !read.stat.size && waits < MAX_READS && read.stat.mtimeMs >= Date.now() - RECENT_MS; waits++) {
    Atomics.wait(pause, 0, 0, EMPTIED_WAIT_MS);
    read = readNote(diskPath);
  }
  const outcome = search(path, read);
  const known = outcomes.get(index)?.candidate ?? false;
  if (outcome.candidate !== known) Atomics.add(progress, 1, outcome.candidate ? 1 : -1);
  if (outcome.candidate) outcomes.set(index, outcome);
  else outcomes.delete(index);
  return read.stat.mtimeMs;
}

for (let start; (start = Atomics.add(progress, 0, BATCH)) < files.length;) {
  if (Atomics.load(progress, 1) > maxCandidates) break;
  for (let index = start; index < Math.min(start + BATCH, files.length); index++) {
    if (scan(index) >= Date.now() - RECENT_MS) recent.push(index);
  }
}
recent.forEach(scan);

parentPort!.postMessage([...outcomes.values()].flatMap(({ note }) => note ?? []));
