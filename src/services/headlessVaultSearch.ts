import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { config } from "../config/index.js";
import type {
  ObsidianGlobalSearchInput, ObsidianGlobalSearchResponse,
} from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { directVaultFreshness } from "./headlessVaultReader.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { semanticGenerationBudget } from "./semanticGenerationBudget.js";
import { headlessSearchError, MAX_QUERY_CHARS, queryPlan, SearchStop, searchStopError } from "./headlessSearchQuery.js";
import type { Fallback } from "./headlessHybridSearch.js";
import type { SemanticFailure, SemanticJob, SemanticWorkerMessage } from "./headlessHybridSearchWorker.js";
import type { SearchJob, SearchReply, SearchWorkerData } from "./headlessVaultSearchWorker.js";

export { headlessSearchError };

const SEARCH_TIMEOUT_MS = 30_000;
const SEARCH_STOP_GRACE_MS = 1_500;
// Estimated budget for the reusable ranked indexes of the primary worker, the
// one a search takes whenever it is free. On an 8,832-note vault copy the
// primary worker held 226.7 MiB of estimated indexes after a warm search
// (Windows 11, worker counter): a 16 MiB budget retokenized most of the corpus
// on each query. The primary worker keeps them for PRIMARY_IDLE_MS after its
// last search. The overflow worker only runs while two searches overlap: it
// keeps the former 16 MiB budget and leaves after OVERFLOW_IDLE_MS, so overlap
// does not double the retained indexes for long.
const PRIMARY_INDEX_BUDGET_BYTES = 256 * 1024 * 1024;
const OVERFLOW_INDEX_BUDGET_BYTES = 16 * 1024 * 1024;
const PRIMARY_IDLE_MS = 60_000;
const OVERFLOW_IDLE_MS = 10_000;
type SearchSlot = {
  worker?: Worker;
  busy: boolean;
  idle?: NodeJS.Timeout;
  // The idle delay ran out while another search was running.
  expired?: boolean;
  indexBudgetBytes: number;
  idleMs: number;
  knownGenerationKey?: string;
};
const slots: SearchSlot[] = [
  { busy: false, indexBudgetBytes: PRIMARY_INDEX_BUDGET_BYTES, idleMs: PRIMARY_IDLE_MS },
  { busy: false, indexBudgetBytes: OVERFLOW_INDEX_BUDGET_BYTES, idleMs: OVERFLOW_IDLE_MS },
];
let runningSearches = 0;

// An idle worker gives its heap back, but never while a search runs: the
// other worker may be busy long enough to outlast the idle delay, and the
// client's next search would then rebuild the indexes this worker holds.
function stopIdleWorker(slot: SearchSlot, worker: Worker) {
  slot.expired = false;
  // Hold the slot while exiting so a new worker cannot overlap this one.
  slot.busy = true;
  worker.terminate().catch(() => {}).finally(() => { slot.busy = false; });
}

function keepIdleWorker(slot: SearchSlot) {
  const idleWorker = slot.worker;
  if (!idleWorker) return;
  slot.idle = setTimeout(function expireIdleSearchWorker() {
    if (slot.worker !== idleWorker || slot.busy) return;
    if (runningSearches) slot.expired = true;
    else stopIdleWorker(slot, idleWorker);
  }, slot.idleMs).unref();
}

function stopExpiredWorkers() {
  for (const slot of slots) {
    if (slot.expired && slot.worker && !slot.busy) stopIdleWorker(slot, slot.worker);
    slot.expired = false;
  }
}

// One independently retained generation for both lexical slots. A busy
// semantic worker never queues extra work behind an in-flight load or encoder.
const SEMANTIC_IDLE_MS = 60_000;
const SEMANTIC_PREPARE_MS = 30_000;
const SEMANTIC_ENCODE_MS = 10_000;
const SEMANTIC_RETRY_MS = 30_000;
type SemanticSlot = {
  worker: Worker;
  idle?: NodeJS.Timeout;
  deadline?: NodeJS.Timeout;
  stopping?: boolean;
};
let semanticSlot: SemanticSlot | undefined;
let semanticFailure: SemanticFailure | undefined;
let semanticRetryAt = 0;
let rejectedGenerationKey: string | undefined;

function rememberSemanticFailure(failure?: SemanticFailure) {
  semanticFailure = failure;
  if (failure?.cacheKey) rejectedGenerationKey = failure.cacheKey;
  semanticRetryAt = failure?.retry ? performance.now() + SEMANTIC_RETRY_MS : 0;
}

function stopSemanticWorker(slot: SemanticSlot) {
  clearTimeout(slot.idle);
  clearTimeout(slot.deadline);
  slot.stopping = true;
  void slot.worker.terminate().catch(() => {});
}

function setSemanticDeadline(slot: SemanticSlot, ms: number, reason: string) {
  clearTimeout(slot.deadline);
  slot.deadline = setTimeout(function expireSemanticJob() {
    rememberSemanticFailure({ reason, retry: true });
    stopSemanticWorker(slot);
  }, ms).unref();
}

function createSemanticSlot(): SemanticSlot {
  const worker = new Worker(new URL("./headlessHybridSearchWorker.js", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: semanticGenerationBudget().heapMb },
  });
  const slot: SemanticSlot = { worker };
  worker.on("message", (message: SemanticWorkerMessage) => {
    if (slot.stopping) return;
    if (message === "encoding") {
      setSemanticDeadline(slot, SEMANTIC_ENCODE_MS, "The configured semantic query encoder timed out.");
      return;
    }
    clearTimeout(slot.deadline);
    slot.deadline = undefined;
    if ("restart" in message) {
      // The job needs a new generation and this worker keeps its query encoder:
      // a fresh worker takes the job and loads the generation cold.
      stopSemanticWorker(slot);
      semanticSlot = undefined;
      const job = message.restart;
      try {
        keepSemanticWorker(semanticSlot = createSemanticSlot());
        dispatchSemanticJob(semanticSlot, job);
      } catch {
        job.port.close();
        rememberSemanticFailure({ reason: "The semantic search worker could not start.", retry: true });
        if (semanticSlot) stopSemanticWorker(semanticSlot);
      }
      return;
    }
    rememberSemanticFailure(message.failure);
  });
  worker.on("error", (error: Error & { code?: string }) => {
    if (slot.stopping) return;
    const reason = error.code === "ERR_WORKER_OUT_OF_MEMORY"
      ? "The semantic search worker exceeded its memory limit."
      : "The semantic search worker failed.";
    rememberSemanticFailure({ reason, retry: true });
    stopSemanticWorker(slot);
  });
  worker.once("exit", () => {
    clearTimeout(slot.idle);
    clearTimeout(slot.deadline);
    if (!slot.stopping) {
      rememberSemanticFailure({ reason: "The semantic search worker stopped.", retry: true });
    }
    if (semanticSlot === slot) semanticSlot = undefined;
  });
  worker.unref();
  return slot;
}

function keepSemanticWorker(slot: SemanticSlot) {
  clearTimeout(slot.idle);
  slot.idle = setTimeout(() => stopSemanticWorker(slot), SEMANTIC_IDLE_MS).unref();
}

function dispatchSemanticJob(slot: SemanticSlot, work: SemanticJob) {
  slot.worker.postMessage(work, [work.port]);
  setSemanticDeadline(slot, SEMANTIC_PREPARE_MS, "The semantic search worker timed out preparing the index.");
}

function startSemanticSearch(query: string, scope: string, knownGenerationKey?: string): { semanticPort?: MessagePort; semanticFallback?: Fallback } {
  const unavailable = () => semanticFailure && {
    semanticFallback: semanticFailure.fallback ??
      { mode: "lexical", semanticStatus: "unavailable", reason: semanticFailure.reason } as const,
  };
  if (performance.now() < semanticRetryAt || semanticSlot?.stopping) return unavailable() ?? {};
  try {
    semanticSlot ??= createSemanticSlot();
  } catch {
    rememberSemanticFailure({ reason: "The semantic search worker could not start.", retry: true });
    return unavailable()!;
  }
  const slot = semanticSlot;
  keepSemanticWorker(slot);
  if (slot.deadline) return unavailable() ?? {};

  const { port1, port2 } = new MessageChannel();
  const work: SemanticJob = { query, scope, port: port2, rejected: rejectedGenerationKey, knownGenerationKey };
  try {
    dispatchSemanticJob(slot, work);
    return { semanticPort: port1, ...unavailable() };
  } catch {
    port1.close();
    port2.close();
    rememberSemanticFailure({ reason: "The semantic search worker could not accept the query.", retry: true });
    stopSemanticWorker(slot);
    return unavailable()!;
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
  slot.expired = false;
  clearTimeout(slot.idle);
  runningSearches++;
  try {
    let worker = slot.worker;
    if (!worker) {
      worker = new Worker(new URL("./headlessVaultSearchWorker.js", import.meta.url), {
        resourceLimits: { maxOldGenerationSizeMb: 640 },
        workerData: { indexBudgetBytes: slot.indexBudgetBytes } satisfies SearchWorkerData,
      });
      const created = worker;
      // Keep worker failures contained even between requests.
      created.on("error", () => {});
      created.once("exit", () => {
        if (slot.worker === created) {
          slot.worker = undefined;
          slot.knownGenerationKey = undefined;
        }
      });
      slot.worker = worker;
      slot.knownGenerationKey = undefined;
    }
    worker.ref();
    const hybrid = !!(headlessSearchEnabled() && plan.terms && process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH === "true");
    const job: SearchJob = {
      vault, scope, params, dates, plan, scanStartedAt: Date.now(),
      ...(hybrid && { hybrid: true, ...startSemanticSearch(params.query, normalizeVaultPathIdentity(scope), slot.knownGenerationKey) }),
      excludePatterns: config.obsidianVaultExcludePatterns,
      stop: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    };
    let reply: SearchReply;
    const sync = readConfiguredHeadlessSync();
    // The job may replace the worker's semantic metadata. Until its reply says
    // which generation the worker holds, the slot claims none, so a later job
    // carries the metadata again whatever happens to this one.
    slot.knownGenerationKey = undefined;
    try {
      reply = await runJob(worker, job, signal);
    } catch (error) {
      slot.worker = undefined;
      await worker.terminate();
      throw error;
    } finally {
      worker.unref();
    }
    // Every reply, a refusal or a stopped search included, names it.
    slot.knownGenerationKey = reply.semanticGenerationKey;
    if ("error" in reply) throw new McpError(reply.error.code, reply.error.message, reply.error.details);
    return { ...reply.response, headlessRead: directVaultFreshness(await sync, reply.cachedRead) };
  } finally {
    // A cooperative stop can keep the validated prefix for an immediate retry.
    // After an idle interval even a fully populated cache gives its heap back.
    runningSearches--;
    keepIdleWorker(slot);
    slot.busy = false;
    if (!runningSearches) stopExpiredWorkers();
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
      resolve(reason ? { error: searchStopError(reason), semanticGenerationKey: reply.semanticGenerationKey } : reply);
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
