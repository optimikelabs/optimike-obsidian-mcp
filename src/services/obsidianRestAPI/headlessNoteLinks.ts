import { Worker } from "node:worker_threads";
import type { CacheIdentity, LinkIndexProgress, LinkIndexSetup, LinkIndexWork, LinkIndexWorkResult } from "./headlessLinkIndexWorker.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import type { NoteLinkObservation } from "../obsidianRestAPI/types.js";
import { NEWER_INDEX } from "./headlessLinkIndexSchema.js";

type FilesystemLink = Omit<NoteLinkObservation, "provenance" | "resolution"> & {
  provenance: "filesystem-cache";
  resolution: NoteLinkObservation["resolution"] | { status: "ambiguous" | "non_markdown_target_unindexed" } | { status: "attachment"; targetPath: string };
};
type Coverage = { available: true; total: number; returned: number; truncated: boolean };

export type HeadlessNoteLinksResponse = {
  ok: true;
  contractVersion: 1;
  path: string;
  backend: { kind: "filesystem" };
  cache: {
    available: true;
    consistency: "best_effort_non_atomic_snapshot";
    freshness: { status: "unknown"; observedAt: string; observedFileMtimeMs: number; reason: "filesystem_cache_may_lag_disk" };
  };
  provenance: {
    sourceMetadata: "filesystem";
    resolution: "filesystem";
    subpath: "unavailable";
    backlinks: "filesystem";
    unresolved: "filesystem";
  };
  outgoing: FilesystemLink[];
  unresolved: { linkText: string; count: number }[];
  backlinks: { sourcePath: string; count: number }[];
  coverage: { outgoing: Coverage; unresolved: Coverage; backlinks: Coverage };
  indexFreshness: { status: "current" | "lagging" | "degraded"; lagNotes: number; relativeTo: "filesystem_cache"; cacheRefreshState: string };
  indexCoverage: {
    sourceComplete: boolean;
    backlinksComplete: boolean;
    incompleteSources: { path: string; reason: string }[];
    incompleteSourcesTotal: number;
  };
};

export type LinkSnapshotQuery = LinkIndexSetup & { path: string; limit: number };
export type LinkSnapshotResult = HeadlessNoteLinksResponse | { error: "missing" | "collision" | "unavailable" | "corrupt" | "capacity" | "building" | "newer" };

const pending = new Map<string, Promise<HeadlessNoteLinksResponse>>();
let last = Promise.resolve();
const MAX_PENDING = 8;

function unavailable(reasonCode = "link_snapshot_unavailable", retryable = true) {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The filesystem link index could not answer this request.",
    { reasonCode, retryable });
}

export function readHeadlessNoteLinks(query: LinkSnapshotQuery): Promise<HeadlessNoteLinksResponse> {
  const key = JSON.stringify([query.databasePath, query.vaultRoot, query.excludePatterns, query.path, query.limit]);
  const existing = pending.get(key);
  if (existing) return existing;
  if (pending.size >= MAX_PENDING) return Promise.reject(unavailable("link_snapshot_busy"));
  const result = last.then(() => runSnapshot(query)).finally(() => pending.delete(key));
  pending.set(key, result);
  last = result.then(() => undefined, () => undefined);
  return result;
}


/** A single request at a time per worker. Ref only while a caller awaits work. */
class LinkWorker {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  constructor(private readonly url: URL, private readonly data: object, private readonly idleMs: number) {}

  async request<T>(message: object, timeoutMs?: number, onProgress?: (message: LinkIndexProgress) => void): Promise<T> {
    clearTimeout(this.idle);
    const running = this.worker ??= this.start();
    running.ref();
    return new Promise<T>((resolve, reject) => {
      let workerError: Error | undefined;
      const cleanup = () => {
        running.off("message", received);
        running.off("error", failed);
        running.off("exit", exited);
        clearTimeout(deadline);
        running.unref();
      };
      const received = (result: (T & object) | LinkIndexProgress) => {
        if ("parsing" in result) {
          onProgress?.(result);
          return;
        }
        cleanup();
        this.idle = setTimeout(() => { void this.close(); }, this.idleMs).unref();
        resolve(result);
      };
      const failed = (error: Error) => { workerError = error; };
      const exited = () => {
        // Node delivers posted messages before exit, including the last source being parsed.
        cleanup();
        reject(workerError ?? unavailable());
      };
      const deadline = timeoutMs === undefined ? undefined : setTimeout(() => {
        cleanup();
        void this.close();
        reject(unavailable("link_snapshot_timeout", false));
      }, timeoutMs);
      running.on("message", received);
      running.once("error", failed);
      running.once("exit", exited);
      running.postMessage(message);
    });
  }

  private start() {
    const running = new Worker(this.url, {
      workerData: this.data,
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 8 },
    });
    const forget = () => { if (this.worker === running) this.worker = undefined; };
    running.on("error", forget);
    running.once("exit", forget);
    return running;
  }

  async close() {
    clearTimeout(this.idle);
    const running = this.worker;
    this.worker = undefined;
    await running?.terminate();
  }
}

export class HeadlessLinkIndexer {
  private readonly worker: LinkWorker;
  private running?: Promise<LinkIndexWorkResult>;
  private queued = false;
  private scanFiles = false;
  private paths?: Set<string>;
  private closed = false;
  private refreshFailed = false;

  get lastRefreshFailed(): boolean { return this.refreshFailed; }

  constructor(setup: LinkIndexSetup) {
    this.worker = new LinkWorker(new URL("./headlessLinkIndexWorker.js", import.meta.url), { ...setup, role: "index" }, 15_000);
  }

  refresh(scanFiles: boolean, changedPath?: string): Promise<LinkIndexWorkResult> {
    if (this.closed) return Promise.reject(unavailable());
    // Complete refreshes subsume queued file updates. An event burst beyond
    // this set's bound becomes one complete reconciliation.
    if (!this.queued) this.paths = changedPath ? new Set([changedPath]) : undefined;
    else if (changedPath && this.paths && this.paths.size < 256) this.paths.add(changedPath);
    else this.paths = undefined;
    this.queued = true;
    this.scanFiles ||= scanFiles;
    return this.running ??= this.drain();
  }

  private async drain(): Promise<LinkIndexWorkResult> {
    try {
      const total = { indexedNotes: 0, elapsedMs: 0 };
      while (this.queued && !this.closed) {
        this.queued = false;
        const scanFiles = this.scanFiles;
        this.scanFiles = false;
        const changedPaths = this.paths && [...this.paths];
        const result = await this.refreshWork({ scanFiles, changedPaths });
        total.indexedNotes += result.indexedNotes;
        total.elapsedMs += result.elapsedMs;
      }
      this.refreshFailed = false;
      return total;
    } catch (error) {
      this.refreshFailed = true;
      throw error;
    } finally { this.running = undefined; }
  }

  private async refreshWork(work: LinkIndexWork): Promise<LinkIndexWorkResult> {
    const began = performance.now();
    const skipped = new Map<string, string>();
    let indexedNotes = 0;
    while (!this.closed) {
      const progress: { source?: CacheIdentity; indexedNotes: number } = { indexedNotes: 0 };
      try {
        const result = await this.worker.request<LinkIndexWorkResult | { failed: true; code?: string }>(work, undefined, message => {
          progress.source = message.parsing ?? undefined;
          if (message.parsing === null) progress.indexedNotes = message.indexedNotes;
        });
        if ("failed" in result) {
          throw result.code === NEWER_INDEX ? unavailable(NEWER_INDEX, false) : unavailable("link_index_refresh_failed");
        }
        return { indexedNotes: indexedNotes + result.indexedNotes, elapsedMs: performance.now() - began };
      } catch (error) {
        const source = progress.source;
        if ((error as NodeJS.ErrnoException).code !== "ERR_WORKER_OUT_OF_MEMORY" ||
          !source || skipped.get(source.path) === source.hash) throw error;
        skipped.set(source.path, source.hash);
        indexedNotes += progress.indexedNotes;
        work = { ...work, failedSource: source };
      }
    }
    throw unavailable("link_index_refresh_failed");
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.worker.close();
    await this.running?.catch(() => undefined);
  }
}

let queryWorker: { databasePath: string; worker: LinkWorker } | undefined;

export async function closeHeadlessLinkQueries(databasePath: string) {
  if (queryWorker?.databasePath !== databasePath) return;
  const { worker } = queryWorker;
  queryWorker = undefined;
  await worker.close();
}

async function runSnapshot(query: LinkSnapshotQuery): Promise<HeadlessNoteLinksResponse> {
  try {
    if (queryWorker && queryWorker.databasePath !== query.databasePath) {
      await closeHeadlessLinkQueries(queryWorker.databasePath);
    }
    queryWorker ??= {
      databasePath: query.databasePath,
      worker: new LinkWorker(new URL("./headlessLinkSnapshotWorker.js", import.meta.url), { role: "query" }, 30_000),
    };
    const result = await queryWorker.worker.request<LinkSnapshotResult>(query, 8_000);
    return requireLinkSnapshot(result);
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw unavailable();
  }
}

export function requireLinkSnapshot(result: LinkSnapshotResult): HeadlessNoteLinksResponse {
  if (!("error" in result)) return result;
  if (result.error === "building") {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The filesystem link index is building.",
      { reasonCode: "link_index_building", retryable: true, indexFreshness: { status: "building", relativeTo: "filesystem_cache" } });
  }
  if (result.error === "newer") throw unavailable(NEWER_INDEX, false);
  if (result.error === "missing") {
    throw new McpError(BaseErrorCode.NOT_FOUND, "The note is absent from the filesystem index.");
  }
  if (result.error === "collision") {
    throw new McpError(BaseErrorCode.CONFLICT, "Multiple paths share the note's filesystem identity.");
  }
  if (result.error === "capacity") {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The filesystem link index inventory exceeds its limit of 50,000 notes or 8 MiB of paths.",
      { reasonCode: "link_snapshot_capacity", retryable: false });
  }
  if (result.error === "corrupt") throw unavailable("link_snapshot_corrupt", false);
  throw unavailable();
}
