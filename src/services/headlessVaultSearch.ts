import { Worker } from "node:worker_threads";
import { config } from "../config/index.js";
import type {
  ObsidianGlobalSearchInput, ObsidianGlobalSearchResponse,
} from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { directVaultFreshness } from "./headlessVaultReader.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { headlessSearchError, MAX_QUERY_CHARS, queryPlan } from "./headlessSearchQuery.js";
import type { SearchJob, SearchReply } from "./headlessVaultSearchWorker.js";

export { headlessSearchError };

const SEARCH_TIMEOUT_MS = 30_000;
const slots: Array<{ worker?: Worker; busy: boolean }> = [{ busy: false }, { busy: false }];

export function headlessSearchEnabled(): boolean {
  return config.obsidianRuntimeMode === "headless-readonly" && config.obsidianHeadlessSearch;
}

export async function searchHeadless(
  params: ObsidianGlobalSearchInput,
  dates: { sinceDate: Date | null; untilDate: Date | null },
  signal?: AbortSignal,
): Promise<ObsidianGlobalSearchResponse> {
  const plan = queryPlan(params);
  const vault = config.obsidianVaultPath;
  if (!vault) throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable");
  const scope = (params.searchInPath ?? "").replace(/^\/+|\/+$/gu, "");
  if (scope.length > MAX_QUERY_CHARS || (scope && scope.split("/").some(part =>
    !part || part === "." || part === ".." || /[:\\\x00-\x1f]/u.test(part)))) {
    throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "invalid_input");
  }
  if (signal?.aborted) throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "cancelled");

  const slot = slots.find(candidate => !candidate.busy);
  if (!slot) throw headlessSearchError(BaseErrorCode.RATE_LIMITED, "busy");
  slot.busy = true;
  try {
    let worker = slot.worker;
    if (!worker) {
      worker = new Worker(new URL("./headlessVaultSearchWorker.js", import.meta.url), {
        resourceLimits: { maxOldGenerationSizeMb: 640 },
      });
      const created = worker;
      // Keep worker failures contained even between requests.
      created.on("error", () => {});
      created.once("exit", () => {
        if (slot.worker === created) slot.worker = undefined;
      });
      slot.worker = worker;
    }
    worker.ref();
    const job: SearchJob = {
      vault, scope, params, dates, plan, scanStartedAt: Date.now(),
      excludePatterns: config.obsidianVaultExcludePatterns,
    };
    let reply: SearchReply;
    const sync = readConfiguredHeadlessSync();
    try {
      reply = await runJob(worker, job, signal);
    } catch (error) {
      slot.worker = undefined;
      await worker.terminate();
      throw error;
    } finally {
      worker.unref();
    }
    if ("error" in reply) throw new McpError(reply.error.code, reply.error.message, reply.error.details);
    return { ...reply.response, headlessRead: directVaultFreshness(await sync) };
  } finally {
    slot.busy = false;
  }
}

function runJob(worker: Worker, job: SearchJob, signal?: AbortSignal): Promise<SearchReply> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      worker.off("message", complete);
      worker.off("error", failed);
      worker.off("exit", failed);
      signal?.removeEventListener("abort", cancelled);
    };
    const complete = (reply: SearchReply) => {
      cleanup();
      resolve(reply);
    };
    const fail = (error: McpError) => {
      cleanup();
      reject(error);
    };
    const failed = () => fail(headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable"));
    const cancelled = () => fail(headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "cancelled"));
    const timer = setTimeout(() => fail(headlessSearchError(BaseErrorCode.TIMEOUT, "scan_timeout")), SEARCH_TIMEOUT_MS);
    worker.once("message", complete);
    worker.once("error", failed);
    worker.once("exit", failed);
    signal?.addEventListener("abort", cancelled, { once: true });
    try {
      worker.postMessage(job);
    } catch {
      failed();
    }
  });
}
