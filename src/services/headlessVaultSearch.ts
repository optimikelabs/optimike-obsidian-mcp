import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { config } from "../config/index.js";
import type {
  ObsidianGlobalSearchInput, ObsidianGlobalSearchResponse,
} from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { disableOnnxRuntimeTelemetry } from "./semanticEncoderProfile.js";
import { directVaultFreshness } from "./headlessVaultReader.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { semanticGenerationBudget } from "./semanticGenerationBudget.js";
import { headlessSearchError, MAX_QUERY_CHARS, queryPlan, SearchStop, searchStopError, SemanticPhase } from "./headlessSearchQuery.js";
import type { Fallback } from "./headlessHybridSearch.js";
import type { SemanticFailure, SemanticJob, SemanticWorkerData, SemanticWorkerMessage } from "./headlessHybridSearchWorker.js";
import type { SearchJob, SearchReply, SearchWorkerData } from "./headlessVaultSearchWorker.js";

export { headlessSearchError };

disableOnnxRuntimeTelemetry();

// Counted from admission: a wait for the primary worker is part of it.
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
// A search that finds the primary worker busy first waits for it: up to
// PRIMARY_WAIT_MS behind a warm search, up to COLD_PRIMARY_WAIT_MS behind the
// first search of a new worker, which the overflow worker could only repeat
// cold. A cold overflow worker reads and tokenizes its whole scope next to the
// primary one: on a Linux container with an 8,900-note vault, concurrent hybrid
// searches then raised the container memory by several hundred MiB.
const PRIMARY_INDEX_BUDGET_BYTES = config.obsidianHeadlessLexicalCacheMaxMb * 1024 * 1024;
const OVERFLOW_INDEX_BUDGET_BYTES = Math.min(16 * 1024 * 1024, PRIMARY_INDEX_BUDGET_BYTES);
// Compact indexes are backed by external ArrayBuffers outside the V8 old-space
// heap, so the V8 heap ceiling stays fixed at 640 MiB for both workers.
const SEARCH_WORKER_HEAP_MB = 640;
// 60 seconds unless OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS lengthens it.
const PRIMARY_IDLE_MS = config.obsidianHeadlessSearchIdleMs;
const OVERFLOW_IDLE_MS = 10_000;
const PRIMARY_WAIT_MS = 4_000;
const COLD_PRIMARY_WAIT_MS = 20_000;
type SearchSlot = {
  worker?: Worker;
  busy: boolean;
  // The worker has not answered a search yet.
  cold?: boolean;
  idle?: NodeJS.Timeout;
  // The idle delay ran out while a search was running or held the slot.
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
// The search holding the overflow slot while it waits for the primary slot.
let primaryWaiter: (() => void) | undefined;
// The timer stops a running scan. A blocked event loop can run it after a
// reply or a wait that ended past the deadline, so the monotonic instant `at`
// decides too: before a worker takes the search and when its reply arrives.
type SearchDeadline = { timer: NodeJS.Timeout; at: number; expired: boolean; onExpire?: () => void };

function startSearchDeadline(): SearchDeadline {
  const deadline = { expired: false, at: performance.now() + SEARCH_TIMEOUT_MS } as SearchDeadline;
  deadline.timer = setTimeout(function expireSearchDeadline() {
    deadline.expired = true;
    deadline.onExpire?.();
  }, SEARCH_TIMEOUT_MS);
  return deadline;
}

function searchDeadlinePassed(deadline: SearchDeadline): boolean {
  return deadline.expired || performance.now() >= deadline.at;
}

// Gives a released primary slot to the waiting search, still busy, or frees it.
function releaseSlot(slot: SearchSlot) {
  if (slot === slots[0] && primaryWaiter) primaryWaiter();
  else slot.busy = false;
}

// Resolves true once the primary slot is handed over, false when the wait,
// the search deadline or the caller ends it.
function waitForPrimary(ms: number, deadline: SearchDeadline, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const done = (handedOver: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      deadline.onExpire = undefined;
      primaryWaiter = undefined;
      resolve(handedOver);
    };
    const timer = setTimeout(function stopWaitingForPrimary() { done(false); }, ms);
    const aborted = () => done(false);
    signal?.addEventListener("abort", aborted, { once: true });
    deadline.onExpire = aborted;
    primaryWaiter = () => done(true);
  });
}

// An idle worker gives its heap back, but never while a search runs: the
// other worker may be busy long enough to outlast the idle delay, and the
// client's next search would then rebuild the indexes this worker holds.
function stopIdleWorker(slot: SearchSlot, worker: Worker) {
  slot.expired = false;
  // Hold the slot while exiting so a new worker cannot overlap this one.
  slot.busy = true;
  worker.terminate().catch(() => {}).finally(() => releaseSlot(slot));
}

// Armed when a search ends on the slot's worker. A slot only held by a search
// waiting for the primary worker is not in use: its delay keeps running from
// its last search and, if it ends meanwhile, the worker stops once released.
function keepIdleWorker(slot: SearchSlot) {
  const idleWorker = slot.worker;
  if (!idleWorker) return;
  slot.idle = setTimeout(function expireIdleSearchWorker() {
    if (slot.worker !== idleWorker) return;
    if (slot.busy || runningSearches) slot.expired = true;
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
const SEMANTIC_IDLE_MS = config.obsidianHeadlessSearchIdleMs;
const SEMANTIC_PREPARE_MS = 30_000;
// The first query also loads the model, which can take more than 10 seconds on a
// busy machine. A search does not wait for it beyond its short semantic grace.
const SEMANTIC_ENCODE_MS = 30_000;
const SEMANTIC_RETRY_MS = 30_000;
type SemanticSlot = {
  worker: Worker;
  phase: Int32Array;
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
  if (slot.stopping) return;
  clearTimeout(slot.idle);
  clearTimeout(slot.deadline);
  slot.stopping = true;
  // terminate() inside a native encoder call aborts the whole server: such a
  // worker is asked to leave and keeps the slot, stopping, until that call ends.
  if (Atomics.exchange(slot.phase, 0, SemanticPhase.Stopping) === SemanticPhase.Encoding) slot.worker.postMessage("stop");
  else void slot.worker.terminate().catch(() => {});
}

function setSemanticDeadline(slot: SemanticSlot, ms: number, reason: string) {
  clearTimeout(slot.deadline);
  slot.deadline = setTimeout(function expireSemanticJob() {
    rememberSemanticFailure({ reason, retry: true });
    stopSemanticWorker(slot);
  }, ms).unref();
}

function createSemanticSlot(): SemanticSlot {
  disableOnnxRuntimeTelemetry();
  const phase = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(new URL("./headlessHybridSearchWorker.js", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: semanticGenerationBudget().heapMb },
    workerData: { phase } satisfies SemanticWorkerData,
  });
  const slot: SemanticSlot = { worker, phase };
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
  slot.idle = setTimeout(function expireIdleSemanticWorker() { stopSemanticWorker(slot); }, SEMANTIC_IDLE_MS).unref();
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

let maintenance: { cancel: AbortController; done: Promise<unknown> } | undefined;

/**
 * Opt-in: one maintenance search at startup, then one per period, so that a
 * client search seldom finds the workers stopped. It is skipped while a client
 * searches, a client that arrives cancels it, and a failure waits for the next one.
 */
export function keepHeadlessSearchWarm(): void {
  const period = config.obsidianHeadlessSearchKeepWarmMs;
  if (!period || !headlessSearchEnabled()) return;
  const warmHeadlessSearch = async () => {
    if (!runningSearches) {
      const cancel = new AbortController();
      const done = searchHeadless({ query: "warm", mode: "ranked", responseMode: "compact", page: 1, pageSize: 1,
        maxMatchesPerFile: 1, contextLength: 0 } as ObsidianGlobalSearchInput, { sinceDate: null, untilDate: null }, cancel.signal).catch(() => {});
      maintenance = { cancel, done };
      await done;
      maintenance = undefined;
    }
    setTimeout(warmHeadlessSearch, period).unref();
  };
  void warmHeadlessSearch();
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

  const deadline = startSearchDeadline();
  if (maintenance) {
    // Give its worker back first. The notes it has read stay cached, and its semantic job goes on.
    maintenance.cancel.abort();
    await maintenance.done;
  }
  const free = slots.find(candidate => !candidate.busy);
  if (!free) {
    clearTimeout(deadline.timer);
    throw headlessSearchError(BaseErrorCode.RATE_LIMITED, "busy");
  }
  let slot: SearchSlot = free;
  slot.busy = true;
  runningSearches++;
  // Whether the search ran on the slot's worker, which then stays warm from now on.
  let used = false;
  try {
    const primary = slots[0]!;
    if (slot !== primary &&
        await waitForPrimary(primary.cold ? COLD_PRIMARY_WAIT_MS : PRIMARY_WAIT_MS, deadline, signal)) {
      // The overflow slot was only held for the wait: give it back unused.
      slot.busy = false;
      slot = primary;
    }
    if (signal?.aborted) throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "cancelled");
    if (searchDeadlinePassed(deadline)) throw searchStopError(SearchStop.Timeout);
    used = true;
    slot.expired = false;
    clearTimeout(slot.idle);
    let worker = slot.worker;
    if (!worker) {
      worker = new Worker(new URL("./headlessVaultSearchWorker.js", import.meta.url), {
        resourceLimits: { maxOldGenerationSizeMb: SEARCH_WORKER_HEAP_MB },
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
      slot.cold = true;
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
      reply = await runJob(worker, job, deadline, signal);
    } catch (error) {
      slot.worker = undefined;
      await worker.terminate();
      throw error;
    } finally {
      worker.unref();
      // Count the idle delay from the end of the search, as for the lexical workers.
      if (hybrid && semanticSlot) keepSemanticWorker(semanticSlot);
    }
    // Every reply, a refusal or a stopped search included, names it.
    slot.knownGenerationKey = reply.semanticGenerationKey;
    slot.cold = false;
    if ("error" in reply) throw new McpError(reply.error.code, reply.error.message, reply.error.details);
    return { ...reply.response, headlessRead: directVaultFreshness(await sync, reply.cachedRead) };
  } finally {
    clearTimeout(deadline.timer);
    // A cooperative stop can keep the validated prefix for an immediate retry.
    // After an idle interval even a fully populated cache gives its heap back.
    runningSearches--;
    if (used) keepIdleWorker(slot);
    releaseSlot(slot);
    if (!runningSearches) stopExpiredWorkers();
  }
}

function runJob(worker: Worker, job: SearchJob, deadline: SearchDeadline, signal?: AbortSignal): Promise<SearchReply> {
  return new Promise((resolve, reject) => {
    let grace: NodeJS.Timeout | undefined;
    const cleanup = () => {
      deadline.onExpire = undefined;
      clearTimeout(grace);
      worker.off("message", complete);
      worker.off("error", failed);
      worker.off("exit", failed);
      signal?.removeEventListener("abort", cancelled);
    };
    const complete = (reply: SearchReply) => {
      cleanup();
      // A reply processed after the deadline is a timeout, even before the
      // deadline timer runs; a stop already requested keeps its reason.
      if (searchDeadlinePassed(deadline)) Atomics.compareExchange(job.stop, 0, SearchStop.Running, SearchStop.Timeout);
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
    deadline.onExpire = () => stop(SearchStop.Timeout);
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
