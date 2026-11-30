import { Worker } from "node:worker_threads";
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
  indexCoverage: { sourceComplete: boolean; backlinksComplete: boolean };
};

export type LinkSnapshotQuery = { databasePath: string; vaultRoot?: string; path: string; limit: number };
export type LinkSnapshotResult = HeadlessNoteLinksResponse | { error: "missing" | "collision" | "unavailable" | "capacity" };

const pending = new Map<string, Promise<HeadlessNoteLinksResponse>>();
let last = Promise.resolve();
const MAX_PENDING = 8;

function unavailable(reasonCode = "link_snapshot_unavailable", retryable = true) {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The bounded filesystem link snapshot is unavailable.",
    { reasonCode, retryable });
}

export function readHeadlessNoteLinks(query: LinkSnapshotQuery): Promise<HeadlessNoteLinksResponse> {
  const key = JSON.stringify([query.databasePath, query.vaultRoot, query.path, query.limit]);
  const existing = pending.get(key);
  if (existing) return existing;
  if (pending.size >= MAX_PENDING) return Promise.reject(unavailable("link_snapshot_busy"));
  const result = last.then(() => runSnapshot(query)).finally(() => pending.delete(key));
  pending.set(key, result);
  last = result.then(() => undefined, () => undefined);
  return result;
}

async function runSnapshot(query: LinkSnapshotQuery): Promise<HeadlessNoteLinksResponse> {
  let worker: Worker | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const running = new Worker(new URL("./headlessLinkSnapshotWorker.js", import.meta.url), {
      workerData: query,
      resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    worker = running;
    const result = await new Promise<LinkSnapshotResult>((resolve, reject) => {
      running.once("message", resolve);
      running.once("error", () => reject(unavailable()));
      running.once("exit", () => reject(unavailable()));
      deadline = setTimeout(() => reject(unavailable("link_snapshot_timeout", false)), 8_000);
    });
    if (!("error" in result)) return result;
    if (result.error === "missing") {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The note is absent from the filesystem snapshot.");
    }
    if (result.error === "collision") {
      throw new McpError(BaseErrorCode.CONFLICT, "Multiple paths share the note's filesystem identity.");
    }
    if (result.error === "capacity") {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The filesystem link index supports at most 12,000 cached Markdown notes.",
        { reasonCode: "link_snapshot_capacity", retryable: false });
    }
    throw unavailable();
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw unavailable();
  } finally {
    clearTimeout(deadline);
    await worker?.terminate();
  }
}
