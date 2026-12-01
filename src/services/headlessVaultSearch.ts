import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { config } from "../config/index.js";
import type {
  ObsidianGlobalSearchInput, ObsidianGlobalSearchResponse,
} from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { directVaultFreshness } from "./headlessVaultReader.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { headlessSearchError, MAX_QUERY_CHARS, queryPlan, SearchStop, searchStopError } from "./headlessSearchQuery.js";
import type { SemanticJob } from "./headlessHybridSearchWorker.js";
import type { SearchJob, SearchReply } from "./headlessVaultSearchWorker.js";

export { headlessSearchError };

const SEARCH_TIMEOUT_MS = 30_000;
const SEARCH_STOP_GRACE_MS = 1_500;
const SEARCH_IDLE_MS = 10_000;
const slots: Array<{ worker?: Worker; busy: boolean; idle?: NodeJS.Timeout }> =
  [{ busy: false }, { busy: false }];

// One independently retained generation for both lexical slots. A busy
// semantic worker never queues extra work behind an in-flight load or encoder.
const SEMANTIC_IDLE_MS = 60_000;
let semanticWorker: Worker | undefined;
let semanticBusy = false;
let semanticIdle: NodeJS.Timeout | undefined;

function startSemanticSearch(query: string, scope: string): MessagePort | null | undefined {
  let worker = semanticWorker;
  if (!worker) {
    try {
      worker = new Worker(new URL("./headlessHybridSearchWorker.js", import.meta.url), {
        resourceLimits: { maxOldGenerationSizeMb: 256 },
      });
    } catch {
      return null;
    }
    const created = worker;
    created.on("message", () => { if (semanticWorker === created) semanticBusy = false; });
    created.on("error", () => {});
    created.once("exit", () => {
      if (semanticWorker !== created) return;
      semanticWorker = undefined;
      semanticBusy = false;
    });
    created.unref();
    semanticWorker = created;
  }
  clearTimeout(semanticIdle);
  const active = worker;
  semanticIdle = setTimeout(() => {
    if (semanticWorker !== active) return;
    semanticBusy = true;
    active.terminate().catch(() => {});
  }, SEMANTIC_IDLE_MS).unref();
  if (semanticBusy) return undefined;
  const { port1, port2 } = new MessageChannel();
  const work: SemanticJob = { query, scope, port: port2 };
  try {
    worker.postMessage(work, [port2]);
    semanticBusy = true;
    return port1;
  } catch {
    port1.close();
    port2.close();
    return null;
  }
}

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
  clearTimeout(slot.idle);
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
    const hybrid = !!(headlessSearchEnabled() && plan.terms && process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH === "true");
    const semanticPort = hybrid ? startSemanticSearch(params.query, normalizeVaultPathIdentity(scope)) : undefined;
    const job: SearchJob = {
      vault, scope, params, dates, plan, scanStartedAt: Date.now(),
      ...(hybrid && { hybrid: true, semanticPort }),
      excludePatterns: config.obsidianVaultExcludePatterns,
      stop: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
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
    return { ...reply.response, headlessRead: directVaultFreshness(await sync, reply.cachedRead) };
  } finally {
    // A cooperative stop can keep the validated prefix for an immediate retry.
    // After an idle interval even a fully populated cache gives its heap back.
    const idleWorker = slot.worker;
    if (idleWorker) {
      slot.idle = setTimeout(() => {
        if (slot.worker !== idleWorker || slot.busy) return;
        // Hold the slot while exiting so a new worker cannot overlap this one.
        slot.busy = true;
        idleWorker.terminate().catch(() => {}).finally(() => { slot.busy = false; });
      }, SEARCH_IDLE_MS).unref();
    }
    slot.busy = false;
  }
}

function runJob(worker: Worker, job: SearchJob, signal?: AbortSignal): Promise<SearchReply> {
  return new Promise((resolve, reject) => {
    let grace: NodeJS.Timeout | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(grace);
      worker.off("message", complete);
      worker.off("error", failed);
      worker.off("exit", failed);
      signal?.removeEventListener("abort", cancelled);
    };
    const complete = (reply: SearchReply) => {
      cleanup();
      const reason = Atomics.load(job.stop, 0);
      resolve(reason ? { error: searchStopError(reason) } : reply);
    };
    const fail = (error: McpError) => {
      cleanup();
      reject(error);
    };
    const failed = () => fail(headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable"));
    const stop = (reason: SearchStop) => {
      if (Atomics.compareExchange(job.stop, 0, SearchStop.Running, reason) !== SearchStop.Running) return;
      grace = setTimeout(() => fail(searchStopError(reason)), SEARCH_STOP_GRACE_MS);
    };
    const cancelled = () => stop(SearchStop.Cancelled);
    const timer = setTimeout(() => stop(SearchStop.Timeout), SEARCH_TIMEOUT_MS);
    worker.once("message", complete);
    worker.once("error", failed);
    worker.once("exit", failed);
    signal?.addEventListener("abort", cancelled, { once: true });
    if (signal?.aborted) cancelled();
    try {
      worker.postMessage(job, job.semanticPort ? [job.semanticPort] : []);
    } catch {
      job.semanticPort?.close();
      failed();
    }
  });
}
