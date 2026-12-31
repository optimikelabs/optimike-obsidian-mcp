import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { ObsidianRestApiService } from "./obsidianRestAPI/index.js";
import type { ScanBatch, ScannedNote, VaultScanJob } from "./vaultFolderScanWorker.js";
import { inspectInstructionsRoot, instructionsRootProof } from "./vaultInstructionsRoot.js";

// On Windows opening a file mostly waits, about a millisecond when an antivirus checks it.
// Each thread also takes 20 to 30 MB: a scan that starts beside another one gets half of them.
const MAX_WORKERS = process.platform === "win32" ? 8 : 4;
const NOTES_PER_WORKER = 256;
// A busy Obsidian answers late, and searching through it would then take longer still.
const PROOF_TIMEOUT_MS = 5_000;
// Snippets kept in memory by one search: their text and their objects.
const MAX_SNIPPET_BYTES = 16 * 1024 * 1024;
// A note renamed or deleted between the listing and its reading fails the first attempt.
const ATTEMPTS = 2;
// For the whole server. Every scan keeps several threads busy, and the server needs its own.
const MAX_SCANS = 2;

/** The folder cannot stand in for Obsidian's own answer: search through Obsidian. */
export class VaultFolderScanUnavailable extends Error {}

export type VaultFolderScan = {
  /** Decides on every note path before the note is opened. */
  accepts: (notePath: string) => boolean;
  /** A directory path ending in "/": false skips the whole directory. */
  entersDirectory: (directoryPath: string) => boolean;
  pattern: string;
  flags: string;
  /** The searched text, unless the pattern is a regex. */
  literal?: string;
  /** Lower-case words Obsidian requires in a note before the exact match; undefined skips that check. */
  words?: string[];
  /** Snippets wanted per note; 0 when the answer shows none. */
  snippets: number;
  contextLength: number;
  /** The modification dates the search is about. */
  keeps: (mtime: number) => boolean;
  /** Order of the results, and how many of the first ones may need their snippets. */
  order: (a: ScannedNote, b: ScannedNote) => number;
  shown: number;
  /** Read when the scan starts, after its turn has come. */
  timeLimitMs: () => number;
};
export type VaultFolderResult = {
  files: number;
  read: number;
  candidates: number;
  notes: ScannedNote[];
  /** Set when the scan stopped before it read every file. */
  stopped?: "time_budget" | "memory_limit";
};

/** The vault-relative path Obsidian gives to a name read from the disk. */
function obsidianName(name: string): string {
  if (name.includes("\\")) throw new VaultFolderScanUnavailable("ambiguous name");
  return name.replace(/[\u00A0\u202F]/gu, " ").normalize("NFC");
}

async function listNotes(root: string, scan: VaultFolderScan, signal: AbortSignal) {
  const notes = new Map<string, string>();
  async function visit(directory: string, prefix: string): Promise<void> {
    signal.throwIfAborted();
    const entries = await readdir(directory, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      // Obsidian indexes nothing below a dot-prefixed name.
      if (entry.name.startsWith(".")) return;
      const notePath = prefix + obsidianName(entry.name);
      const diskPath = path.join(directory, entry.name);
      // Obsidian follows links under rules of its own.
      if (entry.isSymbolicLink()) throw new VaultFolderScanUnavailable("link in the vault");
      if (entry.isDirectory()) {
        if (scan.entersDirectory(notePath + "/")) await visit(diskPath, notePath + "/");
      } else if (entry.isFile() && notePath.toLowerCase().endsWith(".md") && scan.accepts(notePath)) {
        if (notes.has(notePath)) throw new VaultFolderScanUnavailable("two files share one vault path");
        notes.set(notePath, diskPath);
      }
    }));
  }
  await visit(root, "");
  return [...notes].map(([notePath, diskPath]) => ({ path: notePath, diskPath }));
}

let scans = 0;
const waiting: (() => void)[] = [];

/** Waits for one of the MAX_SCANS places, first come first served. An aborted search leaves the line. */
async function takePlace(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (scans < MAX_SCANS) {
    scans++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const enter = () => {
      signal.removeEventListener("abort", leave);
      resolve();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(enter), 1);
      reject(signal.reason);
    };
    waiting.push(enter);
    signal.addEventListener("abort", leave, { once: true });
  });
}

function leavePlace(): void {
  const next = waiting.shift();
  if (next) next();
  else scans--;
}

/** Reads the files in worker threads until all are read or a limit is reached. */
function readNotes(
  workers: Worker[],
  files: { path: string; diskPath: string }[],
  scan: VaultFolderScan,
  signal: AbortSignal,
  timeLimit: AbortSignal,
): Promise<VaultFolderResult> {
  const result: VaultFolderResult = { files: files.length, read: 0, candidates: 0, notes: [] };
  let snippetBytes = 0;

  /** False when the snippets the answer needs are themselves too large. */
  function makeRoom(): boolean {
    result.notes.sort(scan.order);
    for (const note of result.notes.slice(scan.shown)) Object.assign(note, { matches: [], snippetBytes: 0 });
    snippetBytes = result.notes.slice(0, scan.shown).reduce((sum, note) => sum + note.snippetBytes, 0);
    return snippetBytes <= MAX_SNIPPET_BYTES / 2;
  }

  return new Promise<VaultFolderResult>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    timeLimit.addEventListener("abort", () => resolve({ ...result, stopped: "time_budget" }), { once: true });
    const { pattern, flags, literal, words, snippets, contextLength } = scan;
    const counter = () => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const inFlight = counter();
    const job: VaultScanJob = {
      files, pattern, flags, literal, words, snippets, contextLength, maxSnippetBytes: MAX_SNIPPET_BYTES,
      next: counter(), inFlight,
    };
    let running = Math.min(Math.ceil(MAX_WORKERS / scans), Math.max(1, availableParallelism() - 1), Math.ceil(files.length / NOTES_PER_WORKER));
    if (signal.aborted) return cancel();
    if (!running) return resolve(result);
    for (let count = running; count > 0; count--) {
      const worker = new Worker(new URL("./vaultFolderScanWorker.js", import.meta.url), {
        workerData: job, resourceLimits: { maxYoungGenerationSizeMb: 4 },
      });
      workers.push(worker);
      let finished = false;
      worker.on("message", (batch: ScanBatch) => {
        const { read, candidates, notes, done, outOfMemory } = batch;
        Atomics.sub(inFlight, 0, batch.snippetBytes);
        Atomics.notify(inFlight, 0);
        finished = !!done;
        result.read += read;
        result.candidates += candidates;
        for (const note of notes) {
          if (!scan.keeps(note.numericMtime)) continue;
          result.notes.push(note);
          snippetBytes += note.snippetBytes;
        }
        if (outOfMemory || (snippetBytes > MAX_SNIPPET_BYTES && !makeRoom())) resolve({ ...result, stopped: "memory_limit" });
        else if (done && --running === 0) resolve(result);
      });
      worker.once("error", reject);
      worker.once("exit", () => {
        if (!finished) reject(new VaultFolderScanUnavailable("scan worker stopped"));
      });
    }
  }).finally(() => {
    for (const worker of workers) {
      worker.removeAllListeners("message");
      void worker.terminate();
    }
  });
}

/**
 * Searches the Markdown files of the open vault from its folder, reading every
 * note on every call: there is no index and no cache that could be stale.
 *
 * It runs only while the Atomic Write Bridge proves that `configuredRoot` is
 * the vault mounted by the Obsidian that answers this REST service. Anything
 * that could make the folder differ from what Obsidian serves throws, and the
 * caller searches through Obsidian instead. A limit reached does not throw:
 * the result holds what was found, and says why the scan stopped.
 */
export async function scanOpenVaultFolder(
  service: ObsidianRestApiService,
  configuredRoot: string,
  scan: VaultFolderScan,
  signal: AbortSignal,
): Promise<VaultFolderResult> {
  await takePlace(signal);
  const workers: Worker[] = [];
  let timeLimit: AbortSignal | undefined;
  try {
    const timeLimitMs = Math.max(1, Math.floor(scan.timeLimitMs()));
    timeLimit = AbortSignal.timeout(timeLimitMs);
    return await scanProvenFolder(service, configuredRoot, scan, signal, timeLimit, Math.min(PROOF_TIMEOUT_MS, timeLimitMs), workers);
  } catch (error) {
    if (!timeLimit?.aborted) throw error;
    return { files: 0, read: 0, candidates: 0, notes: [], stopped: "time_budget" };
  } finally {
    // The answer does not wait for the threads to end, but the next scan does.
    void Promise.allSettled(workers.map((worker) => worker.terminate())).then(leavePlace);
  }
}

async function scanProvenFolder(
  service: ObsidianRestApiService,
  configuredRoot: string,
  scan: VaultFolderScan,
  signal: AbortSignal,
  timeLimit: AbortSignal,
  proofTimeoutMs: number,
  workers: Worker[],
): Promise<VaultFolderResult> {
  const beforeReading = AbortSignal.any([signal, timeLimit]);
  const { path: root, stat } = await inspectInstructionsRoot(configuredRoot);
  const challenge = randomUUID();
  // This signal ends the lease too: the delay only runs until the proof is there.
  const proving = new AbortController();
  const proofTimer = setTimeout(() => proving.abort(), proofTimeoutMs);
  const lease = await service.attestSearchRoot(challenge, AbortSignal.any([signal, proving.signal]))
    .finally(() => clearTimeout(proofTimer));
  try {
    if (lease.proof !== instructionsRootProof(challenge, root, stat, lease.clientPort, lease.serverPort)) {
      throw new VaultFolderScanUnavailable("vault folder not proven");
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const files = await listNotes(root, scan, beforeReading);
        // Obsidian tells an empty folder from a missing one.
        if (!scan.words && !files.length) throw new VaultFolderScanUnavailable("no note");
        const result = await readNotes(workers, files, scan, signal, timeLimit);
        // Closing or switching the vault ends the lease.
        if (!lease.connected()) throw new VaultFolderScanUnavailable("vault folder no longer proven");
        return result;
      } catch (error) {
        if (attempt === ATTEMPTS || error instanceof VaultFolderScanUnavailable || beforeReading.aborted) throw error;
      }
    }
  } finally {
    lease.close();
  }
}
