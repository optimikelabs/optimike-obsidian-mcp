import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { ObsidianRestApiService } from "./obsidianRestAPI/index.js";
import type { ScannedNote, VaultScanJob } from "./vaultFolderScanWorker.js";
import { inspectInstructionsRoot, instructionsRootProof } from "./vaultInstructionsRoot.js";

// On Windows opening a file mostly waits, about a millisecond when an antivirus checks it.
const MAX_WORKERS = process.platform === "win32" ? 12 : 4;
const NOTES_PER_WORKER = 256;
// A busy Obsidian answers late, and searching through it would then take longer still.
const PROOF_TIMEOUT_MS = 5_000;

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
  snippets: number;
  contextLength: number;
  /** Above this number of candidates the scan gives up. */
  maxCandidates: number;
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

function runWorker(worker: Worker, signal: AbortSignal): Promise<ScannedNote[]> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new VaultFolderScanUnavailable("scan worker stopped")));
    if (signal.aborted) abort();
  });
}

/**
 * Searches the Markdown files of the open vault from its folder, reading every
 * note on every call: there is no index and no cache that could be stale.
 *
 * It runs only while the Atomic Write Bridge proves that `configuredRoot` is
 * the vault mounted by the Obsidian that answers this REST service. Anything
 * that could make the folder differ from what Obsidian serves throws, and the
 * caller searches through Obsidian instead.
 */
export async function scanOpenVaultFolder(
  service: ObsidianRestApiService,
  configuredRoot: string,
  scan: VaultFolderScan,
  signal: AbortSignal,
): Promise<{ candidates: number; notes: ScannedNote[] }> {
  const { path: root, stat } = await inspectInstructionsRoot(configuredRoot);
  const challenge = randomUUID();
  const lease = await service.attestSearchRoot(challenge,
    AbortSignal.any([signal, AbortSignal.timeout(PROOF_TIMEOUT_MS)]));
  const workers: Worker[] = [];
  try {
    if (lease.proof !== instructionsRootProof(challenge, root, stat, lease.clientPort, lease.serverPort)) {
      throw new VaultFolderScanUnavailable("vault folder not proven");
    }
    const files = await listNotes(root, scan, signal);
    // Without words every note is a candidate. Obsidian tells an empty folder from a missing one.
    if (!scan.words && (!files.length || files.length > scan.maxCandidates)) {
      throw new VaultFolderScanUnavailable("no note, or too many");
    }
    const { pattern, flags, literal, words, snippets, contextLength, maxCandidates } = scan;
    const job: VaultScanJob = {
      files, pattern, flags, literal, words, snippets, contextLength, maxCandidates,
      progress: new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT)),
    };
    const count = Math.min(MAX_WORKERS, Math.max(1, availableParallelism() - 1), Math.ceil(files.length / NOTES_PER_WORKER));
    const runs = Array.from({ length: count }, () => {
      const worker = new Worker(new URL("./vaultFolderScanWorker.js", import.meta.url), { workerData: job });
      workers.push(worker);
      return runWorker(worker, signal);
    });
    const notes = (await Promise.all(runs)).flat();
    const candidates = Atomics.load(job.progress, 1);
    if (candidates > maxCandidates) throw new VaultFolderScanUnavailable("too many candidates");
    // Closing or switching the vault ends the lease.
    if (!lease.connected()) throw new VaultFolderScanUnavailable("vault folder no longer proven");
    return { candidates, notes };
  } finally {
    lease.close();
    for (const worker of workers) void worker.terminate();
  }
}
