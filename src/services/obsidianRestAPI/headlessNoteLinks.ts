import { Worker } from "node:worker_threads";
import type { LinkIndexSetup, LinkIndexWorkResult } from "./headlessLinkIndexWorker.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import type { NoteLinkObservation } from "../obsidianRestAPI/types.js";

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
  indexCoverage: { sourceComplete: boolean; backlinksComplete: boolean; incompleteSources: { path: string; reason: string }[] };
};

export type LinkSnapshotQuery = LinkIndexSetup & { path: string; limit: number };
export type LinkSnapshotResult = HeadlessNoteLinksResponse | { error: "missing" | "collision" | "unavailable" | "capacity" | "building" };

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
  constructor(private readonly url: URL, private readonly data: object) {}

  async request<T>(message: object, timeoutMs?: number): Promise<T> {
    const running = this.worker ??= this.start();
    running.ref();
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        running.off("message", received);
        running.off("error", failed);
        running.off("exit", failed);
        clearTimeout(deadline);
        running.unref();
      };
      const received = (result: T) => { cleanup(); resolve(result); };
      const failed = () => {
        cleanup();
        void this.close();
        reject(unavailable());
      };
      const deadline = timeoutMs === undefined ? undefined : setTimeout(() => {
        cleanup();
        void this.close();
        reject(unavailable("link_snapshot_timeout", false));
      }, timeoutMs);
      running.once("message", received);
      running.once("error", failed);
      running.once("exit", failed);
      running.postMessage(message);
    });
  }

  private start() {
    const running = new Worker(this.url, {
      workerData: this.data,
      resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    const forget = () => { if (this.worker === running) this.worker = undefined; };
    running.on("error", forget);
    running.once("exit", forget);
    return running;
  }

  async close() {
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
    this.worker = new LinkWorker(new URL("./headlessLinkIndexWorker.js", import.meta.url), { ...setup, role: "index" });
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
        const result = await this.worker.request<LinkIndexWorkResult | { failed: true }>({ scanFiles, changedPaths });
        if ("failed" in result) throw unavailable("link_index_refresh_failed");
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
      worker: new LinkWorker(new URL("./headlessLinkSnapshotWorker.js", import.meta.url), { role: "query" }),
    };
    const result = await queryWorker.worker.request<LinkSnapshotResult>(query, 8_000);
    if (!("error" in result)) return result;
    if (result.error === "building") {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The filesystem link index is building.",
        { reasonCode: "link_index_building", retryable: true, indexFreshness: { status: "building", relativeTo: "filesystem_cache" } });
    }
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
    throw unavailable();
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw unavailable();
  }
}
