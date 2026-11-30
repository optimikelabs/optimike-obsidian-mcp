import { HttpBindings } from "@hono/node-server";
import { Context, Next } from "hono";
import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { z } from "zod/v3";
import { config } from "../../config/index.js";
import type { VaultCacheService } from "../../services/obsidianRestAPI/vaultCache/index.js";
import { logger, requestContextService } from "../../utils/index.js";
import { httpAdmissionController } from "./httpBackpressure.js";
import {
  authenticatedIdentityLimiter,
  preAuthSourceLimiter,
} from "./httpProtection.js";
import { httpErrorHandler } from "./httpErrorHandler.js";
import { getHttpRequestState } from "./httpRequestState.js";
import {
  evaluateHeadlessSyncWrite, readHeadlessSyncWriteSample, readUpstreamSyncSample,
  unknownUpstreamSync, type UpstreamSyncEvidence, type UpstreamSyncSample,
} from "../../services/upstreamSyncEvidence.js";
import type { AtomicWriteStatusResponse } from "../../services/obsidianRestAPI/types.js";
import { McpError } from "../../types-global/errors.js";
import { externalSemanticGenerationConfigured } from "../../services/externalSemanticGeneration.js";
import { readSemanticIndexStatus } from "../../services/semanticIndexStatus.js";

export type ReadinessState = "ready" | "degraded" | "critical";
export type ResponseProvenance =
  | "live-obsidian"
  | "filesystem"
  | "cache"
  | "snapshot"
  | "unknown";

export type HealthDependency = {
  required: boolean;
  available: boolean | null;
  reason?: string;
};

export type HealthSnapshot = {
  schemaVersion: "1";
  state: ReadinessState;
  ready: boolean;
  degraded: boolean;
  critical: boolean;
  timestamp: string;
  processStartedAt: string;
  runtimeMode: string;
  provenance: Partial<UpstreamSyncEvidence> & {
    source: ResponseProvenance;
    origin: "obsidian_api" | "filesystem" | "cache" | "snapshot" | "unknown";
    observedAt: string | null;
    freshnessMs: number | null;
    stale: boolean;
    freshnessKnown: boolean;
    readSource?: "filesystem";
    freshnessScope?: "local-cache";
  };
  dependencies: {
    obsidianDesktop: HealthDependency;
    filesystemVault: HealthDependency;
    sharedCache: HealthDependency;
  };
  capabilities: {
    liveObsidianReads: boolean;
    filesystemReads: boolean;
    cacheReads: boolean;
    mutations: boolean;
    mutationsReason?: HeadlessMutationRefusal;
    mutationFamilies?: {
      noteCreate: MutationAvailability;
      notePatch: MutationAvailability;
    };
    temporarilyUnavailable: string[];
  };
  reasons: string[];
};

export type HttpSessionStats = {
  active: number;
  pendingInitializations: number;
  activeRequests: number;
  maxSessions: number;
};

type CacheStatsLike = {
  status?: unknown;
  ready?: unknown;
  building?: unknown;
  lastRefreshAt?: unknown;
  lastRefreshError?: unknown;
  refreshSource?: unknown;
  configuredRefreshSource?: unknown;
  totalFiles?: unknown;
  files?: unknown;
  cachedFileCount?: unknown;
  inMemoryFileCount?: unknown;
  error?: unknown;
  lastError?: unknown;
};

export type LiveApiObservation = {
  available: boolean | null;
  observedAt?: number | string | Date;
};

type HeadlessMutationRefusal =
  | "runtime_readonly"
  | "write_policy_readonly"
  | "vault_unavailable"
  | "write_backend_unavailable"
  | "date_policy_unavailable"
  | "headless_atomic_exchange_unavailable"
  | "write_probe_timeout"
  | "sync_evidence_unavailable"
  | "sync_stale"
  | "sync_stalled"
  | "sync_running"
  | "sync_error";

type MutationAvailability = { available: boolean; reason?: HeadlessMutationRefusal };

type HealthOptions = {
  getFilesystemWriteStatus?: () => Promise<AtomicWriteStatusResponse>;
  vaultAvailable?: boolean;
  vaultCacheService?: VaultCacheService;
  getLiveApiObservation?: () => LiveApiObservation;
  getSessionStats?: () => HttpSessionStats;
  now?: () => number;
  runtimeMode?: string;
  vaultPath?: string;
  cacheSource?: string;
  writeMode?: string;
  staleAfterMs?: number;
};

const ObservabilityEnvSchema = z.object({
  MCP_OBSERVABILITY_STALE_AFTER_MS: z.preprocess(
    (value) =>
      value === undefined || value === null || value === ""
        ? 15 * 60 * 1000
        : value,
    z.coerce
      .number()
      .int()
      .min(1000)
      .max(30 * 24 * 60 * 60 * 1000),
  ),
});

const parsedObservabilityEnv = ObservabilityEnvSchema.safeParse(process.env);
if (!parsedObservabilityEnv.success) {
  // Do not serialize Zod issues: coercion/validation errors may include raw
  // environment values in process startup output.
  throw new Error("Invalid HTTP observability configuration.");
}
const observabilityEnv = parsedObservabilityEnv.data;
export const HTTP_OBSERVABILITY_STALE_AFTER_MS =
  observabilityEnv.MCP_OBSERVABILITY_STALE_AFTER_MS;

const PROCESS_STARTED_AT = new Date().toISOString();
const MAX_OBSERVATION_FUTURE_SKEW_MS = 5000;
const SAFE_EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SAFE_OPERATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const KNOWN_HTTP_ROUTES = new Set([
  "/external-handoff",
  "/healthz",
  "/mcp",
  "/readyz",
  "/statusz",
]);
const KNOWN_HTTP_METHODS = new Set(["DELETE", "GET", "OPTIONS", "POST"]);

export function sanitizeExternalCorrelationId(
  value: string | undefined,
): string | undefined {
  const candidate = value?.trim();
  return candidate && SAFE_EXTERNAL_ID.test(candidate) ? candidate : undefined;
}

export function sanitizeLoggedOperationName(
  value: string | undefined,
): string | undefined {
  const candidate = value?.trim();
  return candidate && SAFE_OPERATION_NAME.test(candidate)
    ? candidate
    : undefined;
}

function safeHttpRoute(path: string): string {
  return KNOWN_HTTP_ROUTES.has(path) ? path : "unmatched-route";
}

function safeHttpMethod(method: string): string {
  const normalized = method.toUpperCase();
  return KNOWN_HTTP_METHODS.has(normalized) ? normalized : "HTTP";
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.getTime();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function readCacheStats(service: VaultCacheService | undefined): {
  stats?: CacheStatsLike;
  error?: string;
} {
  if (!service || typeof service.getStats !== "function") return {};
  try {
    const value = service.getStats() as unknown;
    if (!value || typeof value !== "object" || value instanceof Promise) {
      return { error: "cache_stats_unavailable" };
    }
    return { stats: value as CacheStatsLike };
  } catch (error) {
    return {
      error: error instanceof Error ? error.name : "cache_stats_failed",
    };
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveFileCount(stats: CacheStatsLike | undefined): boolean {
  const candidate =
    stats?.cachedFileCount ??
    stats?.inMemoryFileCount ??
    stats?.totalFiles ??
    stats?.files;
  if (typeof candidate === "number") return candidate > 0;
  if (Array.isArray(candidate)) return candidate.length > 0;
  return false;
}

function normalizeRuntimeMode(value: string | undefined): string {
  return (value ?? "live").trim().toLowerCase();
}

function normalizeCacheOrigin(
  refreshSource: string | undefined,
  configuredSource: string | undefined,
): HealthSnapshot["provenance"]["origin"] {
  const source = `${refreshSource ?? configuredSource ?? ""}`
    .trim()
    .toLowerCase();
  if (source === "rest" || source.includes("obsidian")) return "obsidian_api";
  if (source.includes("filesystem")) return "filesystem";
  if (source.includes("snapshot")) return "snapshot";
  if (source.includes("cache") || source.includes("sqlite")) return "cache";
  return "unknown";
}

function cacheIsReady(stats: CacheStatsLike | undefined): boolean {
  const status = nonEmptyString(stats?.status)?.toLowerCase();
  return stats?.ready === true || status === "ready";
}

function statusFailed(stats: CacheStatsLike | undefined): boolean {
  const status = nonEmptyString(stats?.status)?.toLowerCase();
  return Boolean(
    status &&
      ["error", "failed", "critical", "unavailable", "invalid"].includes(
        status,
      ),
  );
}

export function buildHealthSnapshot(
  options: HealthOptions = {},
): HealthSnapshot {
  const now = options.now?.() ?? Date.now();
  const runtimeMode = normalizeRuntimeMode(
    options.runtimeMode ?? process.env.OBSIDIAN_RUNTIME_MODE,
  );
  const headless = runtimeMode.startsWith("headless");
  const vaultPath = options.vaultPath ?? process.env.OBSIDIAN_VAULT;
  const cacheSource =
    options.cacheSource ?? process.env.OBSIDIAN_CACHE_SOURCE ?? "";
  const writeMode = (options.writeMode ?? config.mcpWriteMode).toLowerCase();
  const staleAfterMs =
    options.staleAfterMs ?? HTTP_OBSERVABILITY_STALE_AFTER_MS;
  const cacheResult = readCacheStats(options.vaultCacheService);
  const stats = cacheResult.stats;
  const rawCacheObservedAtMs = parseTimestamp(stats?.lastRefreshAt);
  const cacheTimestampInvalid =
    rawCacheObservedAtMs !== undefined &&
    rawCacheObservedAtMs - now > MAX_OBSERVATION_FUTURE_SKEW_MS;
  const cacheObservedAtMs = cacheTimestampInvalid
    ? undefined
    : rawCacheObservedAtMs;
  const cacheFreshnessMs =
    cacheObservedAtMs === undefined
      ? null
      : Math.max(0, now - cacheObservedAtMs);
  const cacheStale =
    cacheTimestampInvalid ||
    (cacheFreshnessMs !== null && cacheFreshnessMs > staleAfterMs);
  let liveApiObservation: LiveApiObservation = { available: null };
  try {
    liveApiObservation =
      options.getLiveApiObservation?.() ?? liveApiObservation;
  } catch {
    liveApiObservation = { available: null };
  }
  const rawLiveApiObservedAtMs = parseTimestamp(
    liveApiObservation.observedAt,
  );
  const liveApiTimestampInvalid =
    rawLiveApiObservedAtMs !== undefined &&
    rawLiveApiObservedAtMs - now > MAX_OBSERVATION_FUTURE_SKEW_MS;
  const liveApiObservedAtMs = liveApiTimestampInvalid
    ? undefined
    : rawLiveApiObservedAtMs;
  const liveApiFreshnessMs =
    liveApiObservedAtMs === undefined
      ? null
      : Math.max(0, now - liveApiObservedAtMs);
  const liveApiStale =
    liveApiTimestampInvalid ||
    (liveApiFreshnessMs !== null && liveApiFreshnessMs > staleAfterMs);
  const origin = normalizeCacheOrigin(
    nonEmptyString(stats?.refreshSource),
    nonEmptyString(stats?.configuredRefreshSource) ?? cacheSource,
  );
  const vaultAvailable = options.vaultAvailable ?? Boolean(vaultPath && existsSync(vaultPath));
  const cacheHasData = Boolean(
    stats && (positiveFileCount(stats) || cacheObservedAtMs),
  );
  const cacheReady = cacheIsReady(stats);
  const cacheRefreshFailed = Boolean(
    nonEmptyString(stats?.lastRefreshError) ?? nonEmptyString(stats?.lastError),
  );
  const cacheLiveObserved =
    origin === "obsidian_api" &&
    cacheReady &&
    cacheFreshnessMs !== null &&
    !cacheStale &&
    !cacheRefreshFailed;
  const directLiveObserved =
    liveApiObservation.available === true &&
    liveApiFreshnessMs !== null &&
    !liveApiStale;
  const directLiveKnown =
    liveApiObservation.available !== null &&
    liveApiFreshnessMs !== null &&
    !liveApiStale;
  // A recent direct probe is stronger evidence than a cache whose last
  // successful refresh came from REST. In particular, a fresh failed probe
  // must immediately withdraw live-read and mutation capability.
  const liveObserved =
    !headless && (directLiveKnown ? directLiveObserved : cacheLiveObserved);
  const filesystemObserved =
    origin === "filesystem" ||
    headless ||
    cacheSource.toLowerCase().includes("filesystem");
  const filesystemReads = filesystemObserved && vaultAvailable && cacheReady;
  const usableFallback =
    cacheReady &&
    (cacheHasData ||
      (filesystemObserved && vaultAvailable) ||
      origin === "snapshot");

  let provenance: ResponseProvenance = "unknown";
  if (liveObserved) provenance = "live-obsidian";
  else if (cacheReady && cacheStale && cacheHasData) provenance = "snapshot";
  else if (cacheReady && origin === "filesystem" && vaultAvailable) {
    provenance = "filesystem";
  } else if (cacheReady && cacheHasData) provenance = "cache";
  else if (cacheReady && origin === "snapshot") provenance = "snapshot";

  const reasons: string[] = [];
  let state: ReadinessState;

  if (headless) {
    if (!vaultAvailable) {
      state = "critical";
      reasons.push("headless_vault_and_cache_unavailable");
    } else if (!cacheReady) {
      state = "critical";
      reasons.push("headless_cache_unavailable");
    } else if (
      cacheStale ||
      cacheRefreshFailed ||
      statusFailed(stats) ||
      cacheResult.error
    ) {
      state = "degraded";
      reasons.push(
        cacheStale
          ? "fallback_data_stale"
          : cacheRefreshFailed
            ? "cache_refresh_failed"
            : (cacheResult.error ?? "cache_degraded"),
      );
    } else {
      state = "ready";
    }
  } else if (liveObserved) {
    state = "ready";
  } else if (usableFallback) {
    state = "degraded";
    reasons.push(
      cacheStale
        ? "live_obsidian_unavailable_using_stale_fallback"
        : "live_obsidian_unverified_using_fallback",
    );
  } else {
    state = "critical";
    reasons.push("no_verified_live_or_fallback_source");
  }

  if (cacheResult.error && !reasons.includes(cacheResult.error)) {
    reasons.push(cacheResult.error);
  }
  if (statusFailed(stats) && !reasons.includes("cache_status_failed")) {
    reasons.push("cache_status_failed");
  }
  if (cacheRefreshFailed && !reasons.includes("cache_refresh_failed")) {
    reasons.push("cache_refresh_failed");
    if (state === "ready") state = "degraded";
  }
  if (
    cacheTimestampInvalid &&
    !reasons.includes("cache_observation_timestamp_invalid")
  ) {
    reasons.push("cache_observation_timestamp_invalid");
    if (state === "ready") state = "degraded";
  }
  if (
    liveApiTimestampInvalid &&
    !reasons.includes("live_observation_timestamp_invalid")
  ) {
    reasons.push("live_observation_timestamp_invalid");
    if (state === "ready") state = "degraded";
  }

  const liveRequired = !headless;
  const mutationsReason = !headless ? undefined
    : runtimeMode === "headless-readonly" ? "runtime_readonly"
    : writeMode === "readonly" ? "write_policy_readonly"
    : !vaultAvailable ? "vault_unavailable"
    : "write_backend_unavailable";
  const mutationCapable = !headless && writeMode !== "readonly" && liveObserved;
  const unavailable: string[] = [];
  if (!liveObserved) unavailable.push("live-obsidian-reads");
  if (!filesystemReads) unavailable.push("filesystem-reads");
  if (!cacheReady) unavailable.push("cache-reads");
  if (!mutationCapable) unavailable.push("mutations");
  const selectDirectProvenance = !headless &&
    (directLiveObserved || (liveApiTimestampInvalid && !cacheHasData));
  const selectedObservedAtMs = selectDirectProvenance
    ? liveApiObservedAtMs
    : cacheObservedAtMs;
  const selectedFreshnessMs = selectDirectProvenance
    ? liveApiFreshnessMs
    : cacheFreshnessMs;
  const selectedStale = selectDirectProvenance ? liveApiStale : cacheStale;

  return {
    schemaVersion: "1",
    state,
    ready: state !== "critical",
    degraded: state === "degraded",
    critical: state === "critical",
    timestamp: new Date(now).toISOString(),
    processStartedAt: PROCESS_STARTED_AT,
    runtimeMode,
    provenance: {
      source: provenance,
      origin: selectDirectProvenance ? "obsidian_api" : origin,
      observedAt:
        selectedObservedAtMs === undefined
          ? null
          : new Date(selectedObservedAtMs).toISOString(),
      freshnessMs: selectedFreshnessMs,
      stale: selectedStale,
      freshnessKnown: selectedFreshnessMs !== null,
      ...(headless ? {
        readSource: "filesystem",
        freshnessScope: "local-cache",
        ...unknownUpstreamSync,
      } : {}),
    },
    dependencies: {
      obsidianDesktop: {
        required: liveRequired,
        available: liveObserved
          ? true
          : liveRequired
            ? liveApiTimestampInvalid
              ? null
              : liveApiObservation.available
            : false,
        reason: liveObserved
          ? undefined
          : liveRequired
            ? liveApiTimestampInvalid
              ? "live_dependency_observation_invalid"
              : liveApiObservation.available === false
                ? "live_dependency_unavailable"
                : "live_dependency_not_verified"
            : "not_required_by_headless_profile",
      },
      filesystemVault: {
        required: headless,
        available: vaultAvailable,
        reason: vaultAvailable ? undefined : "configured_vault_unavailable",
      },
      sharedCache: {
        required: headless,
        available: cacheReady,
        reason: cacheReady
          ? undefined
          : (cacheResult.error ??
            (stats?.building === true
              ? "cache_building"
              : "cache_not_initialized")),
      },
    },
    capabilities: {
      liveObsidianReads: liveObserved,
      filesystemReads,
      cacheReads: cacheReady,
      mutations: mutationCapable,
      ...(mutationsReason && { mutationsReason }),
      temporarilyUnavailable: unavailable,
    },
    reasons,
  };
}

function summarizeResult(status: number): string {
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  if (status >= 300) return "redirect";
  return "success";
}

type ResponseCompletion = "response" | "cancelled" | "exception";

export function wrapResponseForCompletion(
  response: Response,
  onComplete: (completion: ResponseCompletion) => void,
): Response {
  let completed = false;
  const complete = (completion: ResponseCompletion) => {
    if (completed) return;
    completed = true;
    onComplete(completion);
  };

  if (!response.body) {
    complete("response");
    return response;
  }

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          complete("response");
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        complete("exception");
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        complete("cancelled");
      }
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

type FilesystemWriteStatus = AtomicWriteStatusResponse["backend"] | HeadlessMutationRefusal;

async function observeFilesystemWriteStatus(
  status: NonNullable<HealthOptions["getFilesystemWriteStatus"]>,
): Promise<FilesystemWriteStatus> {
  try {
    const { backend } = await status();
    return backend?.writeEnabled ? backend : "write_backend_unavailable";
  } catch (error) {
    return error instanceof McpError && error.details?.reasonCode === "headless_date_policy_unavailable"
      ? "date_policy_unavailable" : "write_backend_unavailable";
  }
}

const syncMutationReasons = {
  evidence_unavailable: "sync_evidence_unavailable",
  pull_too_old: "sync_stale",
  stalled: "sync_stalled",
  running: "sync_running",
  error: "sync_error",
} as const;

const HEADLESS_PROBE_TTL_MS = 2000;
const HEADLESS_PROBE_TIMEOUT_MS = 750;

type HeadlessHealthObservation = {
  vaultAvailable: boolean;
  sync: UpstreamSyncSample;
  writeStatus: FilesystemWriteStatus;
};

function createHeadlessHealthProbe(options: HealthOptions, mode: string) {
  const now = options.now ?? Date.now;
  const vaultPath = options.vaultPath ?? process.env.OBSIDIAN_VAULT;
  const canProbeWrites = mode !== "headless-readonly" &&
    (options.writeMode ?? config.mcpWriteMode).toLowerCase() !== "readonly";
  let cached: { value: HeadlessHealthObservation; expiresAt: number } | undefined;
  let vaultObservation: { available: boolean; expiresAt: number } | undefined;
  let inFlight: Promise<HeadlessHealthObservation> | undefined;

  return {
    lastVaultAvailable: () => {
      if (inFlight) return vaultObservation?.available ?? false;
      return vaultObservation && now() < vaultObservation.expiresAt ? vaultObservation.available : undefined;
    },
    read() {
      if (inFlight) return inFlight;
      if (cached && now() < cached.expiresAt) return Promise.resolve(cached.value);

      // Keep the slot occupied until the underlying I/O settles, even when
      // requests already received the timeout. A stalled disk cannot fan out
      // one filesystem read per public request.
      const expiresAt = now() + HEADLESS_PROBE_TTL_MS;
      let vaultAvailable = options.vaultAvailable ?? vaultObservation?.available ?? false;
      let sync: UpstreamSyncSample = () => unknownUpstreamSync;
      const timeout = (): HeadlessHealthObservation => ({
        vaultAvailable, sync, writeStatus: "write_probe_timeout",
      });
      const observe = async (): Promise<HeadlessHealthObservation> => {
        const syncRead = Promise.resolve().then(() => canProbeWrites
          ? readHeadlessSyncWriteSample(vaultPath) : readUpstreamSyncSample(false, vaultPath))
          .then(sample => { sync = sample; return true; }, () => false);
        vaultAvailable = options.vaultAvailable ?? Boolean(vaultPath &&
          await access(vaultPath).then(() => true, () => false));
        vaultObservation = { available: vaultAvailable, expiresAt };
        const backend: FilesystemWriteStatus | Promise<FilesystemWriteStatus> =
          vaultAvailable && canProbeWrites && options.getFilesystemWriteStatus
          ? observeFilesystemWriteStatus(options.getFilesystemWriteStatus)
          : "write_backend_unavailable";
        const [writeStatus, syncReadable] = await Promise.all([backend, syncRead]);
        return { vaultAvailable, sync, writeStatus: syncReadable ? writeStatus : "date_policy_unavailable" };
      };
      inFlight = new Promise(resolve => {
        const timer = setTimeout(() => resolve(timeout()), HEADLESS_PROBE_TIMEOUT_MS);
        void observe().then(value => {
          cached = { value, expiresAt };
          resolve(value);
        }, () => resolve(timeout())).finally(() => {
          clearTimeout(timer);
          inFlight = undefined;
        });
      });
      return inFlight;
    },
  };
}

export function createHttpObservability(options: HealthOptions = {}) {
  const mode = normalizeRuntimeMode(options.runtimeMode ?? process.env.OBSIDIAN_RUNTIME_MODE);
  const headlessProbe = mode.startsWith("headless-") ? createHeadlessHealthProbe(options, mode) : undefined;
  const healthSnapshot = () => buildHealthSnapshot({
    ...options, vaultAvailable: headlessProbe?.lastVaultAvailable() ?? options.vaultAvailable,
  });

  const requestLoggingMiddleware = async (
    c: Context<{ Bindings: HttpBindings }>,
    next: Next,
  ): Promise<void | Response> => {
    const state = getHttpRequestState(c.req.raw);
    state.correlationId = sanitizeExternalCorrelationId(
      c.req.header("x-correlation-id"),
    );
    state.incidentId = sanitizeExternalCorrelationId(
      c.req.header("x-incident-id"),
    );
    const logCompletion = (completion: ResponseCompletion, status: number) => {
      const snapshot = healthSnapshot();
      const durationMs = Math.max(0, Date.now() - state.startedAt);
      const httpMethod = safeHttpMethod(c.req.method);
      const httpRoute = safeHttpRoute(c.req.path);
      const operation =
        sanitizeLoggedOperationName(state.admission?.operationName) ??
        `${httpMethod} ${httpRoute}`;
      logger.info(
        "HTTP request completed.",
        requestContextService.createRequestContext({
          requestId: state.requestId,
          operation,
          clientIdentity: state.identity?.pseudonym,
          transport: "streamable-http",
          httpMethod,
          httpRoute,
          durationMs,
          result:
            completion === "response" ? summarizeResult(status) : completion,
          // A body-stream failure happens after the response status may already
          // be on the wire. Preserve that status and use result=exception to
          // represent the later stream failure.
          httpStatus: status,
          quotaStatus: state.quotas.map((quota) => ({
            scope: quota.scope,
            outcome: quota.outcome,
            remaining: quota.remaining,
          })),
          backpressureStatus: state.admission?.outcome,
          operationClass: state.admission?.operationClass,
          queueWaitMs: state.admission?.waitMs,
          provenance: snapshot.provenance.source,
          stale: snapshot.provenance.stale,
          correlationId: state.correlationId,
          incidentId: state.incidentId,
        }),
      );
    };

    try {
      await next();
      const response = c.res;
      c.res = wrapResponseForCompletion(response, (completion) =>
        logCompletion(completion, response.status),
      );
    } catch (error) {
      // Hono's top-level onError hook runs after middleware unwinds. Map the
      // error here so its actual wire response follows the same body-completion
      // lifecycle and reports the mapped status instead of a premature 500.
      const response = await httpErrorHandler(
        error instanceof Error
          ? error
          : new Error("Unknown HTTP transport error."),
        c,
      );
      const wrapped = wrapResponseForCompletion(response, (completion) =>
        logCompletion(completion, response.status),
      );
      c.res = wrapped;
      return wrapped;
    }
  };

  const livenessHandler = (c: Context) =>
    c.json({
      ok: true,
      status: "healthy",
      state: "live",
      timestamp: new Date().toISOString(),
      transport: "streamable-http",
      endpoint: "/mcp",
    });

  const observedSnapshot = async () => {
    if (!headlessProbe) return healthSnapshot();
    const observation = await headlessProbe.read();
    const snapshot = buildHealthSnapshot({ ...options, vaultAvailable: observation.vaultAvailable });
    const { evidence, refusal: syncRefusal } = evaluateHeadlessSyncWrite(
      observation.sync, (options.now ?? Date.now)(),
    );
    Object.assign(snapshot.provenance, evidence);
    const { capabilities } = snapshot;
    const { writeStatus } = observation;
    let refusal = capabilities.mutationsReason;
    if (refusal === "write_backend_unavailable") {
      refusal = typeof writeStatus === "string" ? writeStatus
        : syncRefusal && syncMutationReasons[syncRefusal];
    }
    const availability = (reason: HeadlessMutationRefusal | undefined): MutationAvailability =>
      reason ? { available: false, reason } : { available: true };
    const replacement = typeof writeStatus === "string" ? undefined : writeStatus.headlessReplacement;
    // Patch planning checks replacement support before Sync admission.
    const patchRefusal = typeof writeStatus !== "string" &&
      replacement !== "exchange" && replacement !== "transient-absence"
      ? "headless_atomic_exchange_unavailable" : refusal;
    capabilities.mutationFamilies = {
      noteCreate: availability(refusal),
      notePatch: availability(patchRefusal),
    };
    capabilities.mutations = patchRefusal === undefined;
    if (patchRefusal) capabilities.mutationsReason = patchRefusal;
    else {
      delete capabilities.mutationsReason;
      capabilities.temporarilyUnavailable = capabilities.temporarilyUnavailable.filter(
        capability => capability !== "mutations",
      );
    }
    return snapshot;
  };

  const readinessHandler = async (c: Context) => {
    const snapshot = await observedSnapshot();
    return snapshot.ready ? c.json(snapshot, 200) : c.json(snapshot, 503);
  };

  const statusHandler = async (c: Context) => {
    const snapshot = await observedSnapshot();
    const controls = {
      sessions: options.getSessionStats?.() ?? null,
      admission: httpAdmissionController.getSnapshot(),
      rateLimits: {
        sourceAddresses: preAuthSourceLimiter.getStats(),
        clientIdentities: authenticatedIdentityLimiter.getStats(),
      },
    };
    return c.json({
      ...snapshot,
      ...(snapshot.runtimeMode.startsWith("headless-") && {
        ...(options.vaultCacheService?.getSyncConflicts() ?? { syncConflictFiles: [], syncConflictCount: 0 }),
      }),
      ...(externalSemanticGenerationConfigured() && { semanticIndex: await readSemanticIndexStatus() }),
      controls,
    });
  };

  return {
    healthSnapshot,
    requestLoggingMiddleware,
    livenessHandler,
    readinessHandler,
    statusHandler,
  };
}
