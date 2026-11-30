#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { syntheticSyncHeartbeat } from "./test-support/synthetic-sync-heartbeat.mjs";

process.env.OBSIDIAN_RUNTIME_MODE ??= "headless-readonly";
process.env.OBSIDIAN_VAULT ??= process.cwd();
const {
  buildHealthSnapshot,
  createHttpObservability,
  sanitizeExternalCorrelationId,
  sanitizeLoggedOperationName,
  wrapResponseForCompletion,
} = await import("../dist/mcp-server/transports/httpObservability.js");
const { jsonRpcCodeForErrorCode, jsonRpcIdFromBody } = await import(
  "../dist/mcp-server/transports/httpJsonRpcError.js"
);
const { BaseErrorCode, McpError } = await import(
  "../dist/types-global/errors.js"
);
const { JSONRPCErrorResponseSchema } = await import(
  "@modelcontextprotocol/core"
);
const { liveApiProbeIntervalMs } = await import(
  "../dist/mcp-server/transports/httpTransport.js"
);

const now = Date.parse("2026-07-29T12:00:00.000Z");
const vaultPath = process.cwd();
const missingVault = path.join(
  process.cwd(),
  ".tmp",
  "observability-missing-vault",
);

const requestEnvelope = (id, extras = {}) => ({
  jsonrpc: "2.0",
  method: "tools/list",
  id,
  ...extras,
});
assert.equal(jsonRpcIdFromBody(requestEnvelope(0)), 0);
assert.equal(jsonRpcIdFromBody(requestEnvelope("request-1")), "request-1");
assert.equal(jsonRpcIdFromBody(requestEnvelope(null)), null);
assert.equal(
  jsonRpcIdFromBody(requestEnvelope({ marker: "do-not-reflect" })),
  null,
);
assert.equal(jsonRpcIdFromBody(requestEnvelope(["do-not-reflect"])), null);
assert.equal(jsonRpcIdFromBody({ id: "malformed-missing-version" }), null);
assert.equal(
  jsonRpcIdFromBody({ jsonrpc: "1.0", method: "tools/list", id: 7 }),
  null,
);
assert.equal(jsonRpcIdFromBody({ jsonrpc: "2.0", id: 8 }), null);
assert.equal(
  jsonRpcIdFromBody(requestEnvelope(9, { params: "not-structured" })),
  null,
);
assert.equal(jsonRpcIdFromBody([requestEnvelope(10)]), null);

for (const applicationCode of Object.values(BaseErrorCode)) {
  assert.equal(
    Number.isInteger(jsonRpcCodeForErrorCode(applicationCode)),
    true,
    `${applicationCode} must map to an integer JSON-RPC code`,
  );
}
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.PARSING_ERROR), -32602);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.VALIDATION_ERROR), -32602);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.INTERNAL_ERROR), -32603);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.TIMEOUT), -32001);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.UNAUTHORIZED), -32010);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.FORBIDDEN), -32011);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.NOT_FOUND), -32012);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.CONFLICT), -32013);
assert.equal(jsonRpcCodeForErrorCode(BaseErrorCode.RATE_LIMITED), -32014);
assert.equal(
  jsonRpcCodeForErrorCode(BaseErrorCode.SERVICE_UNAVAILABLE),
  -32015,
);

const { earlyJsonRpcErrorResponse } = await import(
  "../dist/mcp-server/transports/httpJsonRpcError.js"
);
const boundarySecret = "HTTP-JSON-RPC-DETAIL-MUST-STAY-PRIVATE";
let hostileDetailTrapCount = 0;
const hostileDetails = new Proxy(
  { privatePath: boundarySecret },
  {
    getOwnPropertyDescriptor() {
      hostileDetailTrapCount += 1;
      throw new Error(boundarySecret);
    },
  },
);
const hostileResponse = earlyJsonRpcErrorResponse(
  new Request("http://test/mcp", {
    method: "POST",
    body: JSON.stringify(requestEnvelope(11)),
  }),
  new McpError(BaseErrorCode.CONFLICT, boundarySecret, {
    privatePath: boundarySecret,
    retryable: true,
  }),
  {
    operation: "httpJsonRpcHostileDetails",
    id: 11,
    details: hostileDetails,
  },
);
const hostileBody = await hostileResponse.json();
assert.equal(JSONRPCErrorResponseSchema.safeParse(hostileBody).success, true);
assert.equal(hostileBody.error.code, -32013);
assert.equal(hostileBody.error.data.applicationCode, "CONFLICT");
assert.equal(hostileBody.error.data.privatePath, undefined);
assert.equal(hostileBody.error.data.retryable, undefined);
assert.equal(JSON.stringify(hostileBody).includes(boundarySecret), false);
assert.ok(hostileDetailTrapCount > 0);

const revokedDetails = Proxy.revocable({}, {});
revokedDetails.revoke();
const revokedResponse = earlyJsonRpcErrorResponse(
  new Request("http://test/mcp"),
  new McpError(BaseErrorCode.CONFLICT, boundarySecret),
  {
    operation: "httpJsonRpcRevokedDetails",
    id: 12,
    details: revokedDetails.proxy,
  },
);
const revokedBody = await revokedResponse.json();
assert.equal(JSONRPCErrorResponseSchema.safeParse(revokedBody).success, true);
assert.equal(JSON.stringify(revokedBody).includes(boundarySecret), false);

let hostileGetterCalls = 0;
const getterDetails = {};
Object.defineProperty(getterDetails, "retryable", {
  enumerable: true,
  get() {
    hostileGetterCalls += 1;
    throw new Error(boundarySecret);
  },
});
const getterResponse = earlyJsonRpcErrorResponse(
  new Request("http://test/mcp"),
  new McpError(BaseErrorCode.CONFLICT, boundarySecret),
  {
    operation: "httpJsonRpcGetterDetails",
    id: 13,
    details: getterDetails,
  },
);
const getterBody = await getterResponse.json();
assert.equal(JSONRPCErrorResponseSchema.safeParse(getterBody).success, true);
assert.equal(getterBody.error.data.retryable, undefined);
assert.equal(hostileGetterCalls, 0);
assert.equal(JSON.stringify(getterBody).includes(boundarySecret), false);

const { Hono } = await import("hono");
const { httpErrorHandler } = await import(
  "../dist/mcp-server/transports/httpErrorHandler.js"
);
const unexpectedSecret = "HONO-UNEXPECTED-ERROR-MUST-STAY-PRIVATE";
const errorApp = new Hono();
errorApp.onError(httpErrorHandler);
errorApp.get("/unexpected", () => {
  throw new Error(unexpectedSecret);
});
const unexpectedResponse = await errorApp.request("http://test/unexpected");
assert.equal(unexpectedResponse.status, 500);
const unexpectedBody = await unexpectedResponse.json();
assert.equal(unexpectedBody.error.code, -32603);
assert.equal(unexpectedBody.error.data.applicationCode, "INTERNAL_ERROR");
assert.equal(JSON.stringify(unexpectedBody).includes(unexpectedSecret), false);

function cache(stats) {
  return { getStats: () => stats };
}

const live = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "live",
  vaultPath,
  writeMode: "readwrite",
  staleAfterMs: 60_000,
  vaultCacheService: cache({
    status: "ready",
    lastRefreshAt: new Date(now - 5000).toISOString(),
    refreshSource: "rest",
    configuredRefreshSource: "rest",
    cachedFileCount: 10,
  }),
});
assert.equal(live.state, "ready");
assert.equal(live.provenance.source, "live-obsidian");
assert.equal(live.provenance.origin, "obsidian_api");
assert.equal(live.provenance.stale, false);
assert.equal(live.capabilities.liveObsidianReads, true);
assert.equal(live.capabilities.mutations, true);

const directLiveWithoutCache = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "live",
  vaultPath: missingVault,
  writeMode: "full",
  staleAfterMs: 60_000,
  getLiveApiObservation: () => ({
    available: true,
    observedAt: now - 1000,
  }),
});
assert.equal(directLiveWithoutCache.state, "ready");
assert.equal(directLiveWithoutCache.provenance.source, "live-obsidian");
assert.equal(directLiveWithoutCache.capabilities.liveObsidianReads, true);
assert.equal(directLiveWithoutCache.capabilities.mutations, true);
assert.equal(directLiveWithoutCache.capabilities.cacheReads, false);

const failedProbeOverridesRestCache = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "live",
  vaultPath,
  writeMode: "full",
  staleAfterMs: 60_000,
  getLiveApiObservation: () => ({
    available: false,
    observedAt: now - 1000,
  }),
  vaultCacheService: cache({
    status: "ready",
    ready: true,
    lastRefreshAt: new Date(now - 5000).toISOString(),
    refreshSource: "rest",
    configuredRefreshSource: "rest",
    cachedFileCount: 10,
  }),
});
assert.equal(failedProbeOverridesRestCache.state, "degraded");
assert.equal(failedProbeOverridesRestCache.provenance.source, "cache");
assert.equal(
  failedProbeOverridesRestCache.dependencies.obsidianDesktop.available,
  false,
);
assert.equal(
  failedProbeOverridesRestCache.capabilities.liveObsidianReads,
  false,
);
assert.equal(failedProbeOverridesRestCache.capabilities.mutations, false);

const futureCacheObservation = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "live",
  vaultPath,
  writeMode: "full",
  staleAfterMs: 60_000,
  vaultCacheService: cache({
    status: "ready",
    ready: true,
    lastRefreshAt: new Date(now + 60_000).toISOString(),
    refreshSource: "rest",
    configuredRefreshSource: "rest",
    cachedFileCount: 10,
  }),
});
assert.equal(futureCacheObservation.state, "degraded");
assert.equal(futureCacheObservation.provenance.source, "snapshot");
assert.equal(futureCacheObservation.provenance.stale, true);
assert.equal(futureCacheObservation.capabilities.liveObsidianReads, false);
assert.equal(futureCacheObservation.capabilities.mutations, false);
assert.ok(
  futureCacheObservation.reasons.includes(
    "cache_observation_timestamp_invalid",
  ),
);

const futureDirectObservation = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "live",
  vaultPath: missingVault,
  writeMode: "full",
  staleAfterMs: 60_000,
  getLiveApiObservation: () => ({
    available: true,
    observedAt: now + 60_000,
  }),
});
assert.equal(futureDirectObservation.state, "critical");
assert.equal(futureDirectObservation.provenance.source, "unknown");
assert.equal(futureDirectObservation.provenance.stale, true);
assert.equal(futureDirectObservation.capabilities.liveObsidianReads, false);
assert.equal(futureDirectObservation.capabilities.mutations, false);
assert.equal(
  futureDirectObservation.dependencies.obsidianDesktop.available,
  null,
);
assert.ok(
  futureDirectObservation.reasons.includes(
    "live_observation_timestamp_invalid",
  ),
);

const stale = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "hybrid",
  vaultPath,
  writeMode: "readonly",
  staleAfterMs: 60_000,
  vaultCacheService: cache({
    status: "ready",
    lastRefreshAt: new Date(now - 5 * 60_000).toISOString(),
    refreshSource: "rest",
    configuredRefreshSource: "rest",
    cachedFileCount: 10,
  }),
});
assert.equal(stale.state, "degraded");
assert.equal(stale.ready, true);
assert.equal(stale.provenance.source, "snapshot");
assert.equal(stale.provenance.stale, true);
assert.notEqual(
  stale.provenance.source,
  "live-obsidian",
  "a stale fallback must never be presented as live",
);

const headless = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "headless-readonly",
  vaultPath,
  cacheSource: "filesystem",
  writeMode: "readonly",
  vaultCacheService: cache({
    status: "ready",
    refreshSource: "filesystem",
    configuredRefreshSource: "filesystem",
    cachedFileCount: 3,
  }),
});
assert.equal(headless.state, "ready");
assert.equal(headless.provenance.source, "filesystem");
assert.equal(headless.dependencies.obsidianDesktop.required, false);
assert.equal(headless.capabilities.mutations, false);

const headlessWithRestSnapshot = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "headless-filesystem",
  vaultPath,
  writeMode: "guarded",
  vaultCacheService: cache({
    status: "ready",
    lastRefreshAt: now - 5000,
    refreshSource: "rest",
    cachedFileCount: 3,
  }),
});
assert.equal(headlessWithRestSnapshot.provenance.source, "cache");
assert.equal(headlessWithRestSnapshot.provenance.readSource, "filesystem");
assert.equal(headlessWithRestSnapshot.provenance.freshnessMs, 5000);
assert.equal(headlessWithRestSnapshot.provenance.freshnessScope, "local-cache");
assert.equal(headlessWithRestSnapshot.provenance.upstreamSync, "unknown");
assert.equal(headlessWithRestSnapshot.capabilities.liveObsidianReads, false);
assert.equal(headlessWithRestSnapshot.capabilities.mutations, false);

for (const [configuredPath, reason, status] of [
  [vaultPath, "write_backend_unavailable", 200],
  [missingVault, "vault_unavailable", 503],
]) {
  const app = new Hono();
  const { readinessHandler } = createHttpObservability({
    now: () => now,
    runtimeMode: "headless-guarded",
    vaultPath: configuredPath,
    writeMode: "guarded",
    vaultCacheService: cache({ status: "ready", refreshSource: "filesystem" }),
  });
  app.get("/readyz", readinessHandler);
  const response = await app.request("/readyz");
  assert.equal(response.status, status);
  const { capabilities } = await response.json();
  assert.equal(capabilities.mutations, false);
  assert.equal(capabilities.mutationsReason, reason);
}

// The public probes share the strict receipt and date-policy observations.
// A slow write probe leaves the verified read capabilities available.
{
  const { config } = await import("../dist/config/index.js");
  const { logger } = await import("../dist/utils/index.js");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "optimike-health-probe-"));
  const fixtureVault = path.join(scratch, "vault");
  await mkdir(fixtureVault);
  const heartbeatBefore = config.upstreamSyncHeartbeatFile;
  const maximumAgeBefore = config.upstreamSyncWriteMaxAgeSeconds;
  const dateNow = Date.now;
  const logInfo = logger.info;
  let clock = Date.now();
  let reads = 0;
  let slowProbe;
  const logs = [];
  try {
    const receipt = path.join(scratch, "sync.json");
    config.upstreamSyncHeartbeatFile = await syntheticSyncHeartbeat(fixtureVault, receipt, clock - 19_000);
    config.upstreamSyncWriteMaxAgeSeconds = 20;
    Date.now = () => clock;
    logger.info = (message, context) => {
      if (message === "HTTP request completed.") logs.push(context);
    };
    const app = new Hono();
    const observation = createHttpObservability({
      runtimeMode: "headless-guarded", vaultPath: fixtureVault, writeMode: "guarded",
      now: () => clock,
      vaultCacheService: {
        ...cache({ status: "ready", refreshSource: "filesystem", cachedFileCount: 1 }),
        getSyncConflicts: () => ({ syncConflictFiles: [], syncConflictCount: 0 }),
      },
      getFilesystemWriteStatus: async () => {
        if (++reads === 2) {
          slowProbe = delay(900).then(() => { clock += 900; });
          await slowProbe;
        }
        return { backend: { writeEnabled: true, headlessReplacement: "unavailable" } };
      },
    });
    app.use("*", observation.requestLoggingMiddleware);
    app.get("/livez", observation.livenessHandler);
    app.get("/readyz", observation.readinessHandler);
    app.get("/statusz", observation.statusHandler);
    await (await app.request("/livez")).text();
    assert.equal(logs.at(-1).provenance, "filesystem", "logging before the first readiness probe");
    assert.equal(reads, 0);

    const inspect = async route => {
      const response = await app.request(route);
      assert.equal(response.status, 200, route);
      return response.json();
    };
    const first = await Promise.all([inspect("/readyz"), inspect("/statusz")]);
    for (const { capabilities } of first) {
      assert.equal(capabilities.mutations, false);
      assert.equal(capabilities.mutationFamilies.noteCreate.available, true);
      assert.equal(capabilities.mutationFamilies.notePatch.reason, "headless_atomic_exchange_unavailable");
    }
    assert.equal(reads, 1);
    assert.equal(first[0].provenance.lagSecondsUpperBound, 19);
    clock += 1500;
    for (const snapshot of await Promise.all([inspect("/readyz"), inspect("/statusz")])) {
      assert.equal(snapshot.provenance.lastSuccessfulPullAt, first[0].provenance.lastSuccessfulPullAt);
      assert.equal(snapshot.provenance.lagSecondsUpperBound, 21);
      assert.deepEqual(snapshot.capabilities.mutationFamilies.noteCreate, { available: false, reason: "sync_stale" });
    }
    assert.equal(reads, 1);
    await syntheticSyncHeartbeat(fixtureVault, receipt, clock);
    clock += 2000;
    const probeStartedAt = clock;
    const [timedOut, timedOutStatus] = await Promise.all([inspect("/readyz"), inspect("/statusz")]);
    for (const snapshot of [timedOut, timedOutStatus]) {
      assert.equal(snapshot.ready, true);
      assert.equal(snapshot.dependencies.filesystemVault.available, true);
      assert.equal(snapshot.capabilities.filesystemReads, true);
      assert.equal(snapshot.capabilities.cacheReads, true);
      assert.equal(snapshot.capabilities.mutations, false);
      assert.equal(snapshot.capabilities.mutationsReason, "write_probe_timeout");
      assert.equal(snapshot.capabilities.mutationFamilies.noteCreate.reason, "write_probe_timeout");
      assert.equal(snapshot.capabilities.mutationFamilies.notePatch.reason, "write_probe_timeout");
    }
    assert.equal(reads, 2);
    await slowProbe;
    await setImmediate();
    clock = probeStartedAt + 2001;
    assert.equal((await inspect("/readyz")).capabilities.mutationFamilies.noteCreate.available, true);
    assert.equal(reads, 3, "a late result expires two seconds after the start of its probe");

    await rename(fixtureVault, path.join(scratch, "moved-vault"));
    clock += 2001;
    await (await app.request("/livez")).text();
    assert.equal(logs.at(-1).provenance, "cache", "logging after the vault observation expires");
  } finally {
    await slowProbe;
    logger.info = logInfo;
    config.upstreamSyncHeartbeatFile = heartbeatBefore;
    config.upstreamSyncWriteMaxAgeSeconds = maximumAgeBefore;
    Date.now = dateNow;
    await rm(scratch, { recursive: true, force: true });
  }
}

const degradedCache = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "headless-readonly",
  vaultPath,
  cacheSource: "filesystem",
  staleAfterMs: 60_000,
  vaultCacheService: cache({
    status: "ready",
    lastRefreshAt: new Date(now - 5 * 60_000).toISOString(),
    refreshSource: "filesystem",
    configuredRefreshSource: "filesystem",
    cachedFileCount: 2,
  }),
});
assert.equal(degradedCache.state, "degraded");
assert.equal(degradedCache.critical, false);
assert.ok(degradedCache.reasons.includes("fallback_data_stale"));

const refreshFailed = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "headless-readonly",
  vaultPath,
  cacheSource: "filesystem",
  staleAfterMs: 60_000,
  vaultCacheService: cache({
    status: "ready",
    ready: true,
    lastRefreshAt: new Date(now - 5000).toISOString(),
    lastRefreshError: "SECRET INTERNAL CACHE FAILURE",
    refreshSource: "filesystem",
    configuredRefreshSource: "filesystem",
    cachedFileCount: 2,
  }),
});
assert.equal(refreshFailed.state, "degraded");
assert.ok(refreshFailed.reasons.includes("cache_refresh_failed"));
assert.equal(
  JSON.stringify(refreshFailed).includes("SECRET INTERNAL CACHE FAILURE"),
  false,
);

const headlessWithoutCache = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "headless-readonly",
  vaultPath,
  cacheSource: "filesystem",
  vaultCacheService: undefined,
});
assert.equal(headlessWithoutCache.state, "critical");
assert.equal(headlessWithoutCache.ready, false);
assert.equal(headlessWithoutCache.capabilities.filesystemReads, false);
assert.equal(headlessWithoutCache.capabilities.cacheReads, false);
assert.ok(headlessWithoutCache.reasons.includes("headless_cache_unavailable"));

const headlessBuildingCache = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "headless-readonly",
  vaultPath,
  cacheSource: "filesystem",
  vaultCacheService: cache({
    status: "building",
    building: true,
    configuredRefreshSource: "filesystem",
    cachedFileCount: 0,
  }),
});
assert.equal(headlessBuildingCache.state, "critical");
assert.equal(
  headlessBuildingCache.dependencies.sharedCache.reason,
  "cache_building",
);

const critical = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "headless-readonly",
  vaultPath: missingVault,
  cacheSource: "filesystem",
  vaultCacheService: undefined,
});
assert.equal(critical.state, "critical");
assert.equal(critical.ready, false);
assert.equal(critical.provenance.source, "unknown");
assert.ok(critical.reasons.includes("headless_vault_and_cache_unavailable"));

const liveWithoutProof = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "live",
  vaultPath: missingVault,
  vaultCacheService: undefined,
});
assert.equal(liveWithoutProof.state, "critical");
assert.equal(liveWithoutProof.capabilities.liveObsidianReads, false);

const hybridWithoutSource = buildHealthSnapshot({
  now: () => now,
  runtimeMode: "hybrid",
  vaultPath,
  writeMode: "full",
});
assert.equal(hybridWithoutSource.state, "critical");
assert.equal(hybridWithoutSource.ready, false);
assert.ok(
  hybridWithoutSource.reasons.includes("no_verified_live_or_fallback_source"),
);

assert.equal(
  sanitizeExternalCorrelationId("incident-42:retry.1"),
  "incident-42:retry.1",
);
assert.equal(sanitizeExternalCorrelationId(" contains spaces "), undefined);
assert.equal(sanitizeExternalCorrelationId("Bearer secret"), undefined);
assert.equal(sanitizeExternalCorrelationId("x".repeat(129)), undefined);
assert.equal(sanitizeLoggedOperationName("tools/call"), "tools/call");
assert.equal(
  sanitizeLoggedOperationName("obsidian_read_note"),
  "obsidian_read_note",
);
assert.equal(
  sanitizeLoggedOperationName("SECRET\nDOCUMENT CONTENT"),
  undefined,
);
assert.equal(sanitizeLoggedOperationName("x".repeat(129)), undefined);
assert.equal(liveApiProbeIntervalMs(1000), 500);
assert.equal(liveApiProbeIntervalMs(60_000), 30_000);
assert.equal(liveApiProbeIntervalMs(15 * 60_000), 30_000);

let streamController;
const completionEvents = [];
const wrappedStreamResponse = wrapResponseForCompletion(
  new Response(
    new ReadableStream({
      start(controller) {
        streamController = controller;
      },
    }),
  ),
  (completion) => completionEvents.push(completion),
);
const pendingBody = wrappedStreamResponse.text();
await new Promise((resolve) => setTimeout(resolve, 10));
assert.deepEqual(
  completionEvents,
  [],
  "a response object is not a completed body stream",
);
streamController.enqueue(new TextEncoder().encode("done"));
streamController.close();
assert.equal(await pendingBody, "done");
assert.deepEqual(completionEvents, ["response"]);

const cancellationEvents = [];
const cancellableResponse = wrapResponseForCompletion(
  new Response(new ReadableStream({ pull() {} })),
  (completion) => cancellationEvents.push(completion),
);
await cancellableResponse.body.cancel("test cancellation");
assert.deepEqual(cancellationEvents, ["cancelled"]);

let failingController;
const failureEvents = [];
const failingResponse = wrapResponseForCompletion(
  new Response(
    new ReadableStream({
      start(controller) {
        failingController = controller;
      },
    }),
    { status: 206 },
  ),
  (completion) => failureEvents.push(completion),
);
assert.equal(failingResponse.status, 206);
const failingBody = failingResponse.text();
failingController.error(new Error("synthetic stream failure"));
await assert.rejects(failingBody, /synthetic stream failure/u);
assert.deepEqual(failureEvents, ["exception"]);

for (const snapshot of [
  live,
  stale,
  headless,
  degradedCache,
  refreshFailed,
  headlessWithoutCache,
  headlessBuildingCache,
  critical,
  directLiveWithoutCache,
  failedProbeOverridesRestCache,
  futureCacheObservation,
  futureDirectObservation,
  hybridWithoutSource,
]) {
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(vaultPath), false);
}

console.log(
  "PASS: readiness distinguishes direct live API health from optional cache health, hybrid requires a usable source, refresh failures degrade without leaking details, operation names are bounded, and completion waits for streamed response finish or cancellation",
);
