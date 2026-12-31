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
  /** More snippet text than this for one note stops the search. */
  maxSnippetChars: number;
  /** Index of the next file to read, shared by the workers of one search. */
  next: Int32Array;
};
export type ScannedNote = {
  path: string;
  numericMtime: number;
  ctime: number;
  matchCount: number;
  matches: { context: string; matchText: string; position: number }[];
};
type Outcome = { candidate: boolean; note?: ScannedNote };
/** What a worker found since its last message. The last message has `done`. */
export type ScanBatch = { read: number; candidates: number; notes: ScannedNote[]; done?: true; outOfMemory?: true };

const { files, pattern, flags, literal, words, snippets, contextLength, maxSnippetChars, next } = workerData as VaultScanJob;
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
  // One byte is enough at either end. A leading "+" would try every start of a long run without ASCII.
  return new RegExp(text.replace(/[^\x00-\x7f]+|[.*+?^${}()|[\]\\]/gu, (part, offset: number) => part.charCodeAt(0) <= 0x7f ? "\\" + part
    : offset === 0 || offset + part.length === text.length ? "[\\x80-\\xff]" : "[\\x80-\\xff]+"), flags.replace("g", ""));
}
// Several words: Obsidian proposes notes that hold them all, wherever they are.
const severalWords = words !== undefined && words.length !== 1;
// Not for the lower-case words: U+212A and U+0130 become ASCII letters there, and other bytes.
const byteFilters = literal === undefined ? [] : [byteFilter(literal)];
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

const outOfMemory = new Error("The snippets of one note exceed the memory limit.");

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
  let chars = 0;
  return {
    candidate: true,
    note: {
      path: notePath,
      // Rounded as Obsidian does.
      numericMtime: Math.round(stat.mtimeMs),
      ctime: Math.round(stat.birthtimeMs),
      matchCount,
      matches: spans.map(({ index, length }) => {
        const start = Math.max(0, index - contextLength);
        const end = Math.min(content.length, index + length + contextLength);
        chars += end - start + length;
        if (chars > maxSnippetChars) throw outOfMemory;
        return {
          context: content.substring(start, end),
          matchText: content.substring(index, index + length),
          position: index - start,
        };
      }),
    },
  };
}

const pause = new Int32Array(new SharedArrayBuffer(4));
const recent: number[] = [];
let batch: ScanBatch = { read: 0, candidates: 0, notes: [] };

function send(last?: Pick<ScanBatch, "done" | "outOfMemory">): void {
  parentPort!.postMessage({ ...batch, ...last });
  batch = { read: 0, candidates: 0, notes: [] };
}

function scan(index: number, lastRead: boolean): void {
  const { path, diskPath } = files[index]!;
  let read = readNote(diskPath);
  if (read.stat.mtimeMs >= Date.now() - RECENT_MS) {
    if (!lastRead) {
      recent.push(index);
      return;
    }
    // Emptied a moment ago: most likely a write in place whose text is on its way.
    for (let waits = 1; !read.stat.size && waits < MAX_READS; waits++) {
      Atomics.wait(pause, 0, 0, EMPTIED_WAIT_MS);
      read = readNote(diskPath);
    }
  }
  const { candidate, note } = search(path, read);
  batch.read++;
  if (candidate) batch.candidates++;
  if (note) batch.notes.push(note);
}

try {
  for (let start; (start = Atomics.add(next, 0, BATCH)) < files.length;) {
    for (let index = start; index < Math.min(start + BATCH, files.length); index++) scan(index, false);
    send();
  }
  for (const [count, index] of recent.entries()) {
    scan(index, true);
    if (count % BATCH === BATCH - 1) send();
  }
  send({ done: true });
} catch (error) {
  if (error !== outOfMemory) throw error;
  send({ outOfMemory: true });
}
