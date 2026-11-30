import { Worker } from "node:worker_threads";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import type { NoteLinkObservation } from "../obsidianRestAPI/types.js";

type FilesystemLink = Omit<NoteLinkObservation, "provenance"> & { provenance: "filesystem-cache" };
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

export type LinkSnapshotQuery = { databasePath: string; path: string; limit: number };
export type LinkSnapshotResult = HeadlessNoteLinksResponse | { error: "missing" | "collision" | "unavailable" };

let active = false;
function unavailable() {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The bounded filesystem link snapshot is unavailable.");
}

export async function readHeadlessNoteLinks(query: LinkSnapshotQuery): Promise<HeadlessNoteLinksResponse> {
  if (active) throw unavailable();
  active = true;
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
      deadline = setTimeout(() => reject(unavailable()), 8_000);
    });
    if (!("error" in result)) return result;
    if (result.error === "missing") {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The note is absent from the filesystem snapshot.");
    }
    if (result.error === "collision") {
      throw new McpError(BaseErrorCode.CONFLICT, "Multiple paths share the note's filesystem identity.");
    }
    throw unavailable();
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw unavailable();
  } finally {
    clearTimeout(deadline);
    try {
      await worker?.terminate();
    } finally {
      active = false;
    }
  }
}
