#!/usr/bin/env node

import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

const { safelyReadUntrustedErrorField, safelySnapshotUntrustedErrorArray } =
  await import("../dist/utils/security/safeErrorField.js");
// The server's own encoder reads the configuration at import.
process.env.OBSIDIAN_API_KEY ??= "fixture-only";
const { earlyJsonRpcErrorResponse } = await import(
  "../dist/mcp-server/transports/httpJsonRpcError.js"
);
const { McpError: ServerError } = await import("../dist/types-global/errors.js");

// The stdio proxy's backend failure redaction uses this boundary for code,
// causes and aggregate errors. A hostile thrown value must be classified as
// unknown, never crash the proxy while it tries to log a redacted failure.
const hostileBackendFailure = new Proxy(
  {},
  {
    get() {
      throw new Error("stdio-proxy-hostile-backend-marker");
    },
  },
);
for (const field of ["code", "cause", "errors"]) {
  assert.equal(
    safelyReadUntrustedErrorField(hostileBackendFailure, field),
    undefined,
  );
}

const { proxy: revokedAggregateErrors, revoke } = Proxy.revocable([], {});
revoke();
assert.equal(
  safelySnapshotUntrustedErrorArray(revokedAggregateErrors),
  undefined,
  "a revoked aggregate-errors Proxy must be treated as opaque, not crash classification",
);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const GLOBAL_WATCHDOG_MS = Number(
  process.env.STDIO_PROXY_FIXTURE_GLOBAL_TIMEOUT_MS ?? "60000",
);
const DEFERRED_WATCHDOG_MS = Number(
  process.env.STDIO_PROXY_FIXTURE_DEFERRED_TIMEOUT_MS ?? "5000",
);

function awaitDeferred(latch, label) {
  let timeout;
  return Promise.race([
    latch.promise,
    new Promise((_, reject) => {
      timeout = setTimeout(
        () =>
          reject(
            new Error(
              `Fixture watchdog expired waiting for ${label} after ${DEFERRED_WATCHDOG_MS}ms`,
            ),
          ),
        DEFERRED_WATCHDOG_MS,
      );
    }),
  ]).finally(() => clearTimeout(timeout));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(response, status, body, headers = {}) {
  response.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

const admissionErrorsObserved = deferred();
const releaseAdmissionSuccesses = deferred();
const invalidationRequests = deferred();
const drainSiblingStarted = deferred();
const releaseDrainSibling = deferred();
const replacementInitialized = deferred();
const staleToolsListStarted = deferred();
const releaseStaleToolsList = deferred();
const retiredGenerationClosed = deferred();
const drainTimeoutSiblingStarted = deferred();
const releaseDrainTimeoutSibling = deferred();
const drainTimeoutConnectionClosed = deferred();
const RECONNECT_FAILURE_SECRET = "fixture-reconnect-secret";
const SESSION_REPLAY_SECRET = "fixture-session-replay-secret";
const APPLICATION_404_BODY_MARKER = "fixture-application-404-body-marker";
const APPLICATION_503_BODY_MARKER = "fixture-application-503-body-marker";
const ADMISSION_REQUEST_ID = "fd369d0a-631a-4d48-8a8a-dba7f9a3ed19";
const ADMISSION_REQUEST_ID_SECRET = "fixture-admission-request-id-secret";
const ADMISSION_MESSAGE =
  "The service is temporarily unavailable. Retry later.";
// A cancelled admission is final: its message never asks for a retry.
const ADMISSION_CANCELLED_MESSAGE =
  "The request was cancelled before the server admitted it; it was not run.";
const ADMISSION_CASES = [
  {
    reason: "queue-full",
    retryable: true,
    message: ADMISSION_MESSAGE,
  },
  {
    reason: "identity-queue-full",
    retryable: true,
    message: ADMISSION_MESSAGE,
  },
  {
    reason: "timeout",
    retryable: true,
    message: ADMISSION_MESSAGE,
  },
  {
    reason: "cancelled",
    retryable: false,
    message: ADMISSION_CANCELLED_MESSAGE,
  },
];

function assertProjectedAdmission(error, admission) {
  assert.ok(error instanceof McpError);
  assert.equal(error.code, -32015);
  assert.equal(error.message, `MCP error -32015: ${admission.message}`);
  assert.deepEqual(error.data, {
    applicationCode: "SERVICE_UNAVAILABLE",
    admission: admission.reason,
    retryable: admission.retryable,
  });
}
const GOVERNED_ADMISSION_SCENARIOS = {
  "queue-full": ["queue-full"],
  stopping: ["stopping"],
  "session-invalid": ["session-invalid", "queue-full"],
  "lost-then-refused": ["lost", "queue-full"],
  malformed: ["malformed"],
};
const state = {
  governedAdmission: {},
  cutStream: {},
  initializeAttempts: 0,
  initializeCount: 0,
  failedReplacementInitializations: 0,
  admissionRequests: 0,
  admissionErrors: 0,
  invalidationRequests: 0,
  readNetworkRequests: 0,
  mutationRequests: 0,
  mutationReconnectFailureRequests: 0,
  readReconnectFailureRequests: 0,
  drainTimeoutMutationRequests: 0,
  drainTimeoutTriggerRequests: 0,
  generationFenceRequests: 0,
  sessionInvalidMutationReplayRequests: 0,
  sessionInvalidApplicationRequests: 0,
  failNextInitialize: false,
  deferStaleToolsList: false,
  staleToolsListSessionId: undefined,
  invalidationSessionId: undefined,
  expectedReplacementInitializeCount: undefined,
  sessions: new Set(),
  invalidSessions: new Set(),
  initialSessionId: undefined,
};

const backend = createServer(async (request, response) => {
  if (request.url === "/healthz") {
    response.writeHead(200).end();
    return;
  }
  if (request.method !== "POST" || request.url !== "/mcp/full") {
    response.writeHead(404).end();
    return;
  }

  const message = await readJson(request);
  if (message.method === "initialize") {
    state.initializeAttempts += 1;
    if (state.failNextInitialize) {
      state.failNextInitialize = false;
      state.failedReplacementInitializations += 1;
      json(response, 503, {
        error: `replacement initialization failed: ${RECONNECT_FAILURE_SECRET}`,
      });
      return;
    }
    state.initializeCount += 1;
    const sessionId = `session-${state.initializeCount}`;
    state.sessions.add(sessionId);
    state.latestSessionId = sessionId;
    state.initialSessionId ??= sessionId;
    if (state.initializeCount === state.expectedReplacementInitializeCount) {
      replacementInitialized.resolve();
    }
    json(
      response,
      200,
      rpcResult(message.id, {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "stdio-proxy-reliability-fixture", version: "0" },
      }),
      { "mcp-session-id": sessionId },
    );
    return;
  }
  if (message.method === "notifications/initialized") {
    response.writeHead(202).end();
    return;
  }
  if (message.method === "tools/list") {
    const sessionId = request.headers["mcp-session-id"];
    if (
      state.deferStaleToolsList &&
      sessionId === state.staleToolsListSessionId
    ) {
      state.deferStaleToolsList = false;
      staleToolsListStarted.resolve();
      await awaitDeferred(releaseStaleToolsList, "release stale tools/list");
    }
    json(
      response,
      200,
      rpcResult(message.id, {
        tools: [
          {
            name: "read_probe",
            description: "deterministic read fixture",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: "mutation_probe",
            description: "deterministic mutation fixture",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: false },
          },
          { name: "obsidian_text_patch_apply", description: "governed mutation fixture", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },
          { name: "obsidian_frontmatter_patch_apply", description: "governed mutation fixture", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },
          {
            name: "generation_probe",
            description: "generation-bound annotation fixture",
            inputSchema: { type: "object", properties: {} },
            annotations: {
              readOnlyHint: sessionId === state.initialSessionId,
            },
          },
        ],
      }),
    );
    return;
  }
  if (message.method !== "tools/call") {
    response.writeHead(202).end();
    return;
  }

  const sessionId = request.headers["mcp-session-id"];
  if (!state.sessions.has(sessionId) || state.invalidSessions.has(sessionId)) {
    response.writeHead(404).end("session not found");
    return;
  }

  const args = message.params?.arguments ?? {};
  if (args.sessionInvalidThenReplayNetworkLoss) {
    state.sessionInvalidMutationReplayRequests += 1;
    if (state.sessionInvalidMutationReplayRequests === 1) {
      json(response, 404, {
        jsonrpc: "2.0",
        error: { code: -32012, message: "The requested resource was not found.", data: { applicationCode: "NOT_FOUND", transportReason: "mcp_session_invalid", requestId: "12345678-1234-4123-8123-123456789abc" } },
        id: message.id,
      });
      return;
    }
    if (state.sessionInvalidMutationReplayRequests === 2) {
      response.destroy(
        Object.assign(new Error(SESSION_REPLAY_SECRET), {
          code: "ECONNRESET",
        }),
      );
      return;
    }
  }
  if (args.sessionInvalidThenApplication503) {
    state.sessionInvalidApplicationRequests += 1;
    if (state.sessionInvalidApplicationRequests === 1) {
      json(response, 404, {
        jsonrpc: "2.0",
        error: { code: -32012, message: "The requested resource was not found.", data: { applicationCode: "NOT_FOUND", transportReason: "mcp_session_invalid", requestId: "12345678-1234-4123-8123-123456789abc" } },
        id: message.id,
      });
      return;
    }
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: APPLICATION_503_BODY_MARKER }));
    return;
  }
  if (args.admissionError) {
    state.admissionRequests += 1;
    state.admissionErrors += 1;
    if (state.admissionErrors === 2) admissionErrorsObserved.resolve();
    const admission = ADMISSION_CASES.find(
      (candidate) => candidate.reason === args.admissionReason,
    );
    assert.ok(admission, "admission fixture received an unknown reason");
    json(response, 503, {
      jsonrpc: "2.0",
      error: {
        code: -32015,
        // A backend from before the cancelled-admission message sends the
        // generic one for every reason.
        message: args.legacyAdmissionMessage
          ? ADMISSION_MESSAGE
          : admission.message,
        data: {
          applicationCode: "SERVICE_UNAVAILABLE",
          admission: admission.reason,
          retryable: admission.retryable,
          requestId: ADMISSION_REQUEST_ID,
        },
      },
      id: message.id,
    });
    return;
  }
  if (args.malformedAdmissionError) {
    response.writeHead(503, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32015,
          message: ADMISSION_MESSAGE,
          data: {
            applicationCode: "SERVICE_UNAVAILABLE",
            admission: "queue-full",
            retryable: true,
            requestId: ADMISSION_REQUEST_ID,
            privateMarker: ADMISSION_REQUEST_ID_SECRET,
          },
        },
        id: message.id,
      }),
    );
    return;
  }
  if (args.admissionSuccess) {
    state.admissionRequests += 1;
    await awaitDeferred(
      releaseAdmissionSuccesses,
      "release admitted sibling calls",
    );
    json(
      response,
      200,
      rpcResult(message.id, { content: [{ type: "text", text: "ok" }] }),
    );
    return;
  }
  if (args.invalidateSession && sessionId === state.invalidationSessionId) {
    state.invalidationRequests += 1;
    if (state.invalidationRequests === 2) {
      state.invalidSessions.add(sessionId);
      invalidationRequests.resolve();
    }
    await awaitDeferred(invalidationRequests, "both session invalidations");
    json(response, 404, {
      jsonrpc: "2.0",
      error: { code: -32012, message: "The requested resource was not found.", data: { applicationCode: "NOT_FOUND", transportReason: "mcp_session_invalid", requestId: "12345678-1234-4123-8123-123456789abc" } },
      id: message.id,
    });
    return;
  }
  if (args.application404) {
    response.writeHead(404).end(APPLICATION_404_BODY_MARKER);
    return;
  }
  if (args.networkLossRead) {
    state.readNetworkRequests += 1;
    if (state.readNetworkRequests === 1) {
      response.destroy(
        Object.assign(new Error("fixture read network loss"), {
          code: "ECONNRESET",
        }),
      );
      return;
    }
  }
  if (args.generationFenceNetworkLoss) {
    state.generationFenceRequests += 1;
    response.destroy(
      Object.assign(new Error("fixture generation fence network loss"), {
        code: "ECONNRESET",
      }),
    );
    return;
  }
  if (args.governedAdmission) {
    // What this server saw of each governed write: only an admitted one runs.
    const calls = (state.governedAdmission[args.governedAdmission] ??= []);
    const step = GOVERNED_ADMISSION_SCENARIOS[args.governedAdmission][calls.length] ?? "run";
    calls.push(step);
    if (step === "lost") {
      response.destroy(Object.assign(new Error("PRIVATE_BACKEND_MESSAGE"), { code: "ECONNRESET" }));
    } else if (step === "session-invalid") {
      json(response, 404, {
        jsonrpc: "2.0",
        error: { code: -32012, message: "The requested resource was not found.", data: { applicationCode: "NOT_FOUND", transportReason: "mcp_session_invalid", requestId: "12345678-1234-4123-8123-123456789abc" } },
        id: message.id,
      });
    } else if (step === "stopping") {
      // The exact call of the HTTP server while it stops, encoded by the server itself.
      const refusal = earlyJsonRpcErrorResponse(
        new Request("http://127.0.0.1/mcp/full", { method: "POST" }),
        new ServerError("SERVICE_UNAVAILABLE", "The server is stopping."),
        { operation: "httpServerStopping", status: 503, details: { retryable: true, admission: "timeout" } },
      );
      response.writeHead(refusal.status, { "content-type": "application/json" });
      response.end(await refusal.text());
    } else if (step === "run") {
      json(response, 200, rpcResult(message.id, { content: [{ type: "text", text: "applied" }] }));
    } else {
      json(response, 503, {
        jsonrpc: "2.0",
        error: { code: -32015, message: ADMISSION_MESSAGE, data: {
          applicationCode: "SERVICE_UNAVAILABLE", admission: "queue-full", retryable: true, requestId: ADMISSION_REQUEST_ID,
          ...(step === "malformed" ? { privateMarker: ADMISSION_REQUEST_ID_SECRET } : {}),
        } },
        id: message.id,
      });
    }
    return;
  }
  if (args.failedAfterRun) {
    // The write ran, then the server failed to deliver its result.
    json(response, args.failedAfterRun, {
      jsonrpc: "2.0",
      error: { code: args.failedAfterRun === 400 ? -32602 : -32603, message: "PRIVATE_BACKEND_MESSAGE" },
      id: message.id,
    });
    return;
  }
  if (args.governedLoss) {
    state.governedLossRequests = (state.governedLossRequests ?? 0) + 1;
    response.destroy(Object.assign(new Error("PRIVATE_BACKEND_MESSAGE"), { code: "ECONNRESET" }));
    return;
  }
  if (args.cutStream) {
    // The real server opens the reply stream at once and answers later.
    const calls = (state.cutStream[args.cutStream] ??= []);
    calls.push(message.params.name);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": open\n\n");
    const slow = args.cutStream.startsWith("slow");
    if (slow) backend.emit("slowCall");
    if (calls.length > 1 || slow) {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 2_000));
      const answer = rpcResult(message.id, { content: [{ type: "text", text: "answered" }] });
      response.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
    } else if (args.cutStream.startsWith("ended")) {
      response.end();
    } else {
      setTimeout(() => response.destroy(), 50);
    }
    return;
  }
  if (args.networkLoss) {
    state.mutationRequests += 1;
    // Destroy only this response stream after the request arrived: this is a
    // transport failure with an outcome that could be unknown to the caller.
    response.destroy(
      Object.assign(new Error("fixture network loss"), { code: "ECONNRESET" }),
    );
    return;
  }
  if (args.networkLossReconnectFailure) {
    if (message.params?.name === "mutation_probe") {
      state.mutationReconnectFailureRequests += 1;
    } else {
      state.readReconnectFailureRequests += 1;
    }
    state.failNextInitialize = true;
    response.destroy(
      Object.assign(
        new Error("fixture network loss before reconnect failure"),
        {
          code: "ECONNRESET",
        },
      ),
    );
    return;
  }
  if (args.drainTimeoutSibling) {
    state.drainTimeoutMutationRequests += 1;
    drainTimeoutSiblingStarted.resolve();
    await awaitDeferred(
      releaseDrainTimeoutSibling,
      "release drain-timeout sibling call",
    );
  }
  if (args.drainTimeoutTrigger) {
    state.drainTimeoutTriggerRequests += 1;
    if (state.drainTimeoutTriggerRequests === 1) {
      response.destroy(
        Object.assign(new Error("fixture drain-timeout trigger"), {
          code: "ECONNRESET",
        }),
      );
      return;
    }
  }
  if (args.drainSibling) {
    drainSiblingStarted.resolve();
    await awaitDeferred(releaseDrainSibling, "release retired sibling call");
  }
  json(
    response,
    200,
    rpcResult(message.id, { content: [{ type: "text", text: "ok" }] }),
  );
});

const proxyStderr = [];
let transport;
let client;
let fixtureVault;
let fixtureStage = "runtime scenarios";
const globalWatchdog = setTimeout(() => {
  console.error(
    `Fixture watchdog expired during ${fixtureStage} after ${GLOBAL_WATCHDOG_MS}ms; a backend/proxy latch was not released.`,
  );
  process.exit(1);
}, GLOBAL_WATCHDOG_MS);

try {
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const address = backend.address();
  assert.ok(address && typeof address === "object");
  fixtureVault = await mkdtemp(join(tmpdir(), "optimike-stdio-proxy-"));
  const proxyEntryPath = fileURLToPath(
    new URL("../dist/stdio-proxy.js", import.meta.url),
  );

  const proxyEnv = {
    ...isolatedStateEnv(),
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: fixtureVault,
    OBSIDIAN_ENABLE_CACHE: "false",
    MCP_WRITE_MODE: "readonly",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_TRANSPORT_TYPE: "stdio",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: String(address.port),
    MCP_TOOL_PROFILE: "full",
    MCP_LOG_LEVEL: "error",
    MCP_PROXY_START_TIMEOUT_MS: "5000",
    MCP_PROXY_RETIRED_DRAIN_TIMEOUT_MS: "1000",
    MCP_PROXY_REQUIRE_EXISTING_BACKEND: "true",
  };

  transport = new StdioClientTransport({
    command: process.execPath,
    args: [proxyEntryPath, "--tool-profile", "full"],
    // Keep dotenv discovery and runtime inputs independent from a developer's
    // checkout. The proxy still targets the explicit fixture backend below.
    cwd: fixtureVault,
    stderr: "pipe",
    env: proxyEnv,
  });
  transport.stderr?.on("data", (chunk) => {
    const output = String(chunk);
    proxyStderr.push(output);
    if (output.includes("backend generation 1 closed after drained")) {
      retiredGenerationClosed.resolve();
    }
    if (output.includes("closed after drain-timeout")) {
      drainTimeoutConnectionClosed.resolve();
    }
  });
  client = new Client({ name: "stdio-proxy-reliability-test", version: "0" });
  fixtureStage = "initial client connection";
  await client.connect(transport);
  const backendEndpointMarker = `http://127.0.0.1:${address.port}/mcp/full`;
  assert.equal(
    proxyStderr.join("").includes(backendEndpointMarker),
    false,
    "stdio proxy connection stderr must not publish the backend endpoint",
  );
  fixtureStage = "initial tools/list";
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 5);

  fixtureStage = "generation-fence replay";
  await assert.rejects(
    client.callTool({
      name: "generation_probe",
      arguments: { generationFenceNetworkLoss: true },
    }),
    /backend_outcome_unknown/u,
  );
  assert.equal(
    state.generationFenceRequests,
    1,
    "a tool that changes from read-only to mutation must not replay on the replacement generation",
  );
  assert.equal(
    state.initializeCount,
    2,
    "the generation-fence fixture must rotate the backend exactly once",
  );
  const admissionStderrStart = proxyStderr.join("").length;

  fixtureStage = "admission backpressure";
  const admissionSuccesses = Array.from({ length: 8 }, () =>
    client.callTool({
      name: "read_probe",
      arguments: { admissionSuccess: true },
    }),
  );
  const admissionErrors = await Promise.allSettled(
    ADMISSION_CASES.slice(0, 2).map((admission) =>
      client.callTool({
        name: "read_probe",
        arguments: {
          admissionError: true,
          admissionReason: admission.reason,
        },
      }),
    ),
  );
  await awaitDeferred(
    admissionErrorsObserved,
    "two propagated admission errors",
  );
  assert.equal(admissionErrors.length, 2);
  assert.equal(
    admissionErrors.filter((result) => result.status === "rejected").length,
    2,
  );
  assert.equal(
    admissionErrors.some(
      (result) =>
        result.status === "rejected" &&
        /Connection closed/u.test(String(result.reason)),
    ),
    false,
  );
  for (const [index, result] of admissionErrors.entries()) {
    const admission = ADMISSION_CASES[index];
    assert.equal(result.status, "rejected");
    assert.ok(admission);
    assertProjectedAdmission(result.reason, admission);
  }
  assert.equal(
    proxyStderr
      .join("")
      .slice(admissionStderrStart)
      .includes("reconnecting once"),
    false,
    "503 admission outcomes must not retire the shared backend transport",
  );
  releaseAdmissionSuccesses.resolve();
  const admissionSuccessResults = await Promise.allSettled(admissionSuccesses);
  assert.equal(
    admissionSuccessResults.filter((result) => result.status === "fulfilled")
      .length,
    8,
  );
  assert.equal(
    admissionSuccessResults.some(
      (result) =>
        result.status === "rejected" &&
        /Connection closed/u.test(String(result.reason)),
    ),
    false,
  );
  await client.callTool({ name: "read_probe", arguments: {} });

  const initializeBeforeRemainingAdmissionCatalog = state.initializeCount;
  for (const admission of ADMISSION_CASES.slice(2)) {
    let failure;
    try {
      await client.callTool({
        name: "read_probe",
        arguments: {
          admissionError: true,
          admissionReason: admission.reason,
        },
      });
      assert.fail(`${admission.reason} admission fixture must reject`);
    } catch (error) {
      failure = error;
    }
    assertProjectedAdmission(failure, admission);
  }
  // An older backend's generic message for a cancellation is still read as a
  // cancelled admission, and the proxy gives the client the final message.
  let legacyCancelledFailure;
  try {
    await client.callTool({
      name: "read_probe",
      arguments: {
        admissionError: true,
        admissionReason: "cancelled",
        legacyAdmissionMessage: true,
      },
    });
    assert.fail("legacy cancelled admission fixture must reject");
  } catch (error) {
    legacyCancelledFailure = error;
  }
  assertProjectedAdmission(legacyCancelledFailure, ADMISSION_CASES[3]);
  assert.equal(
    state.initializeCount,
    initializeBeforeRemainingAdmissionCatalog,
    "every catalogued admission reason must remain an application outcome without reconnecting",
  );

  let malformedAdmissionFailure;
  try {
    await client.callTool({
      name: "read_probe",
      arguments: { malformedAdmissionError: true },
    });
    assert.fail("a malformed HTTP admission envelope must reject");
  } catch (error) {
    malformedAdmissionFailure = error;
  }
  assert.match(
    String(malformedAdmissionFailure),
    /MCP backend rejected the request \(status=503\)/u,
  );
  assert.equal(
    malformedAdmissionFailure?.code,
    -32603,
    "a malformed admission envelope must remain the proxy's status-only application failure",
  );
  assert.equal(malformedAdmissionFailure?.data, undefined);
  assert.equal(
    String(malformedAdmissionFailure).includes(ADMISSION_REQUEST_ID_SECRET),
    false,
    "the HTTP request id must never be reflected through stdio",
  );

  const initializeBeforeApplication404 = state.initializeCount;
  let application404Failure;
  try {
    await client.callTool({
      name: "read_probe",
      arguments: { application404: true },
    });
    assert.fail("the application 404 must reject");
  } catch (error) {
    application404Failure = error;
  }
  assert.match(
    String(application404Failure),
    /MCP backend rejected the request \(status=404\)/u,
  );
  assert.doesNotMatch(
    String(application404Failure),
    /fixture-application-404-body-marker/u,
    "an HTTP 404 body must not be reflected to the stdio client",
  );
  assert.equal(
    state.initializeCount,
    initializeBeforeApplication404,
    "an application 404 must not reconnect the shared transport",
  );

  fixtureStage = "concurrent session invalidation and retired-generation drain";
  const initializeBeforeInvalidation = state.initializeCount;
  state.staleToolsListSessionId = state.latestSessionId;
  state.invalidationSessionId = state.latestSessionId;
  state.expectedReplacementInitializeCount = state.initializeCount + 1;
  state.deferStaleToolsList = true;
  const staleToolsList = client.listTools();
  await awaitDeferred(staleToolsListStarted, "old-generation tools/list");
  const sibling = client.callTool({
    name: "read_probe",
    arguments: { drainSibling: true },
  });
  await awaitDeferred(drainSiblingStarted, "retired sibling call admission");
  const invalidationResults = await Promise.all([
    client.callTool({
      name: "read_probe",
      arguments: { invalidateSession: true },
    }),
    client.callTool({
      name: "read_probe",
      arguments: { invalidateSession: true },
    }),
  ]);
  await awaitDeferred(
    replacementInitialized,
    "single-flight replacement initialization",
  );
  releaseStaleToolsList.resolve();
  const toolsAfterStaleList = await staleToolsList;
  assert.equal(
    toolsAfterStaleList.tools.find((tool) => tool.name === "generation_probe")
      ?.annotations?.readOnlyHint,
    false,
    "a stale generation tools/list result must be discarded and refreshed",
  );
  releaseDrainSibling.resolve();
  await sibling;
  await awaitDeferred(
    retiredGenerationClosed,
    "retired generation 1 transport close after drain",
  );
  assert.equal(invalidationResults.length, 2);
  assert.equal(
    state.initializeCount,
    initializeBeforeInvalidation + 1,
    "concurrent 404 session invalidations must single-flight one initialization",
  );

  fixtureStage = "read replay after network loss";
  const initializeBeforeReadNetworkLoss = state.initializeCount;
  await client.callTool({
    name: "read_probe",
    arguments: { networkLossRead: true },
  });
  assert.equal(
    state.readNetworkRequests,
    2,
    "a proven read-only call may replay once",
  );
  assert.equal(state.initializeCount, initializeBeforeReadNetworkLoss + 1);

  await assert.rejects(
    client.callTool({
      name: "mutation_probe",
      arguments: { networkLoss: true },
    }),
    /backend_outcome_unknown/u,
  );
  assert.equal(
    state.mutationRequests,
    1,
    "mutations must not be replayed after network loss",
  );
  await client.callTool({ name: "read_probe", arguments: {} });

  let sessionInvalidMutationReplayFailure;
  try {
    await client.callTool({
      name: "mutation_probe",
      arguments: { sessionInvalidThenReplayNetworkLoss: true },
    });
    assert.fail(
      "a mutation whose session-invalid retry loses the network must reject",
    );
  } catch (error) {
    sessionInvalidMutationReplayFailure = error;
  }
  assert.match(
    String(sessionInvalidMutationReplayFailure),
    /backend_outcome_unknown/u,
  );
  assert.equal(
    String(sessionInvalidMutationReplayFailure).includes(SESSION_REPLAY_SECRET),
    false,
    "the replay network failure must remain redacted",
  );
  assert.equal(
    state.sessionInvalidMutationReplayRequests,
    2,
    "an exact session-invalid mutation may retry once, but a network failure on that replay must never cause a third execution",
  );
  await client.callTool({ name: "read_probe", arguments: {} });

  let sessionInvalidApplicationFailure;
  try {
    await client.callTool({
      name: "read_probe",
      arguments: { sessionInvalidThenApplication503: true },
    });
    assert.fail("the application 503 after a session retry must reject");
  } catch (error) {
    sessionInvalidApplicationFailure = error;
  }
  assert.match(
    String(sessionInvalidApplicationFailure),
    /MCP backend rejected the request \(status=503\)/u,
  );
  assert.doesNotMatch(
    String(sessionInvalidApplicationFailure),
    /fixture-application-503-body-marker/u,
    "an HTTP 503 body must not be reflected after session retry",
  );
  assert.doesNotMatch(
    String(sessionInvalidApplicationFailure),
    /backend_unreachable|backend_outcome_unknown/u,
    "an application outcome on the permitted retry must propagate unchanged",
  );
  assert.equal(
    state.sessionInvalidApplicationRequests,
    2,
    "the application outcome must not trigger a third execution",
  );

  const initializeAttemptsBeforeMutationReconnectFailure =
    state.initializeAttempts;
  let mutationReconnectFailure;
  try {
    await client.callTool({
      name: "mutation_probe",
      arguments: { networkLossReconnectFailure: true },
    });
    assert.fail("mutation with a failed reconnect must reject");
  } catch (error) {
    mutationReconnectFailure = error;
  }
  assert.match(String(mutationReconnectFailure), /backend_outcome_unknown/u);
  assert.match(String(mutationReconnectFailure), /reconnect=failed/u);
  assert.equal(
    String(mutationReconnectFailure).includes(RECONNECT_FAILURE_SECRET),
    false,
    "reconnect failure details must be redacted",
  );
  assert.equal(state.mutationReconnectFailureRequests, 1);
  assert.equal(
    state.initializeAttempts,
    initializeAttemptsBeforeMutationReconnectFailure + 1,
    "the proxy must attempt one best-effort replacement initialization",
  );
  assert.equal(state.failedReplacementInitializations, 1);
  await client.callTool({ name: "read_probe", arguments: {} });

  let readReconnectFailure;
  try {
    await client.callTool({
      name: "read_probe",
      arguments: { networkLossReconnectFailure: true },
    });
    assert.fail("read with a failed reconnect must reject");
  } catch (error) {
    readReconnectFailure = error;
  }
  assert.match(
    String(readReconnectFailure),
    /MCP backend is unreachable after retry/u,
  );
  assert.doesNotMatch(String(readReconnectFailure), /backend_outcome_unknown/u);
  assert.equal(
    String(readReconnectFailure).includes(RECONNECT_FAILURE_SECRET),
    false,
    "read-only reconnect failures must redact backend response details",
  );
  assert.equal(state.readReconnectFailureRequests, 1);
  assert.equal(state.failedReplacementInitializations, 2);
  await client.callTool({ name: "read_probe", arguments: {} });

  fixtureStage = "forced retired-generation drain timeout";
  const drainTimeoutSibling = client.callTool({
    name: "mutation_probe",
    arguments: { drainTimeoutSibling: true },
  });
  await awaitDeferred(
    drainTimeoutSiblingStarted,
    "drain-timeout sibling admission",
  );
  await client.callTool({
    name: "read_probe",
    arguments: { drainTimeoutTrigger: true },
  });
  assert.equal(
    state.drainTimeoutTriggerRequests,
    2,
    "the proven read-only trigger may replay after replacing the generation",
  );
  await awaitDeferred(
    drainTimeoutConnectionClosed,
    "forced retired-generation close after drain timeout",
  );
  assert.match(
    proxyStderr.join(""),
    /exceeded the 1000ms retired drain; aborting 1 in-flight call\(s\)/u,
  );
  releaseDrainTimeoutSibling.resolve();
  await assert.rejects(
    drainTimeoutSibling,
    /backend_outcome_unknown/u,
    "a write that got no answer may have run: it is never reported as rejected",
  );
  assert.equal(
    state.drainTimeoutMutationRequests,
    1,
    "the blocked mutation must not replay after forced retirement",
  );
  await client.callTool({ name: "read_probe", arguments: {} });

  // A dropped reply after a governed apply must return a status instruction,
  // preserve only the validated plan reference, and never replay the mutation.
  for (const [name, prefix] of [["obsidian_text_patch_apply", "obsidian-text-patch:v1:"], ["obsidian_frontmatter_patch_apply", "obsidian-frontmatter-patch:v1:"]]) {
    const planRef = prefix + "30414766-9f49-4a61-9842-ddf6fc7574e8";
    const result = await client.callTool({ name, arguments: { planRef, governedLoss: true, secret: "PRIVATE_NOTE" } });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(result.isError, true);
    assert.equal(payload.error.details.mutationMayHaveApplied, true);
    assert.equal(payload.error.details.planRef, planRef);
    assert.equal(payload.error.details.nextAction, name.replace(/_apply$/, "_status"));
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NOTE|PRIVATE_BACKEND_MESSAGE/);
  }
  assert.equal(state.governedLossRequests, 2);

  // A write the server never admitted has not run: the client gets that
  // refusal as it is, and the same call can be sent again.
  fixtureStage = "governed write refused before admission";
  const governedWrite = (scenario) => client.callTool({
    name: "obsidian_text_patch_apply",
    arguments: { planRef: "obsidian-text-patch:v1:30414766-9f49-4a61-9842-ddf6fc7574e8", governedAdmission: scenario },
  });
  for (const [scenario, reason, requests] of [
    ["queue-full", "queue-full", ["queue-full"]],
    ["stopping", "timeout", ["stopping"]],
    ["session-invalid", "queue-full", ["session-invalid", "queue-full"]],
  ]) {
    const refusal = await governedWrite(scenario).then(
      (result) => assert.fail(`${scenario}: ${JSON.stringify(result)}`),
      (error) => error,
    );
    assertProjectedAdmission(refusal, ADMISSION_CASES.find((admission) => admission.reason === reason));
    assert.deepEqual(state.governedAdmission[scenario], requests, `${scenario}: nothing ran`);
    assert.equal((await governedWrite(scenario)).content[0].text, "applied");
  }
  // Without that proof the outcome stays unknown. After a lost reply the write
  // may have run: it is never sent again, so no later refusal can hide it.
  for (const scenario of ["lost-then-refused", "malformed"]) {
    const result = await governedWrite(scenario);
    const { error } = JSON.parse(result.content[0].text);
    assert.equal(result.isError, true, scenario);
    assert.equal(error.code, "OUTCOME_UNKNOWN", scenario);
    assert.equal(error.details.mutationMayHaveApplied, true, scenario);
    assert.equal(error.details.nextAction, "obsidian_text_patch_status", scenario);
    assert.equal(state.governedAdmission[scenario].length, 1, `${scenario}: never sent again`);
  }

  // A direct write has no plan to check: a server failure must not read as a
  // refusal, which would invite the caller to send it again.
  for (const status of [200, 499, 500, 504]) {
    await assert.rejects(
      client.callTool({ name: "mutation_probe", arguments: { failedAfterRun: status } }),
      (error) => /backend_outcome_unknown/u.test(String(error)) && !/rejected|PRIVATE/u.test(String(error)),
      `${status}: the write may have run`,
    );
  }
  await assert.rejects(
    client.callTool({ name: "mutation_probe", arguments: { failedAfterRun: 400 } }),
    /MCP backend rejected the request \(status=400\)/u,
    "a refusal is still reported as one",
  );

  // A server that dies after it opened the reply stream: the caller learns it
  // at once, not at the 60 s request timeout, and a write is never sent again.
  fixtureStage = "reply stream cut before the answer";
  const cutCall = async (name, cutStream) => {
    const started = performance.now();
    const result = await client.callTool({ name, arguments: {
      cutStream, planRef: "obsidian-text-patch:v1:30414766-9f49-4a61-9842-ddf6fc7574e8",
    } }, undefined, { timeout: 10_000 }).catch((error) => error);
    return { result, elapsedMs: performance.now() - started };
  };
  for (const cut of ["killed", "ended"]) {
    const { result } = await cutCall("obsidian_text_patch_apply", `${cut}-governed`);
    assert.ok(!(result instanceof Error), `${cut}: ${result}`);
    const { error } = JSON.parse(result.content[0].text);
    assert.equal(error.code, "OUTCOME_UNKNOWN", cut);
    assert.equal(error.details.mutationMayHaveApplied, true, cut);
    assert.match(String((await cutCall("mutation_probe", `${cut}-write`)).result), /backend_outcome_unknown/u);
    assert.equal((await cutCall("read_probe", `${cut}-read`)).result.content?.[0].text, "answered");
    assert.deepEqual(
      ["governed", "write", "read"].map((kind) => state.cutStream[`${cut}-${kind}`].length),
      [1, 1, 2],
      `${cut}: only the read is sent again`,
    );
  }
  // A slow answer on a live stream is still waited for.
  const slow = await cutCall("obsidian_text_patch_apply", "slow");
  assert.equal(slow.result.content?.[0].text, "answered");
  assert.ok(slow.elapsedMs >= 1_900);
  assert.equal(state.cutStream.slow.length, 1);

  // Another call's cut stream retires the connection of a live write. With the
  // default drain that write still gets its answer. The long delays of this
  // proxy run 20 times faster, so the 2 s answer stands for 40 s: after a 30 s
  // drain, before the 60 s request timeout.
  fixtureStage = "live write on a retired connection, default drain";
  const fasterDelays = `const real = globalThis.setTimeout;
    globalThis.setTimeout = (run, ms, ...rest) => real(run, ms >= 30_000 ? ms / 20 : ms, ...rest);`;
  const { MCP_PROXY_RETIRED_DRAIN_TIMEOUT_MS: _, ...defaultDrainEnv } = proxyEnv;
  const defaultDrainClient = new Client({ name: "stdio-proxy-default-drain", version: "0" });
  try {
    await defaultDrainClient.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", `data:text/javascript,${encodeURIComponent(fasterDelays)}`, proxyEntryPath, "--tool-profile", "full"],
      cwd: fixtureVault,
      stderr: "ignore",
      env: defaultDrainEnv,
    }));
    const call = (name, cutStream) => defaultDrainClient.callTool({ name, arguments: { cutStream } });
    const initializeBeforeCut = state.initializeCount;
    const writeArrived = once(backend, "slowCall");
    const liveWrite = call("mutation_probe", "slow-retired").catch((error) => error);
    await writeArrived;
    assert.equal((await call("read_probe", "ended-sibling")).content[0].text, "answered");
    assert.equal(state.initializeCount, initializeBeforeCut + 1, "the cut stream retired the connection");
    assert.equal((await liveWrite).content?.[0].text, "answered", "the live write was cut by the drain");
    assert.equal(state.cutStream["slow-retired"].length, 1);
  } finally {
    await defaultDrainClient.close().catch(() => undefined);
  }

  // Bootstrap failures must not dump the caught error, which can contain a
  // private configured path. The deliberately missing config path is the
  // sentinel; the only accepted stderr is the fixed bootstrap category.
  const bootstrapSentinel = "stdio-proxy-bootstrap-private-sentinel";
  const bootstrapProbe = spawn(process.execPath, [proxyEntryPath], {
    cwd: fixtureVault,
    env: {
      ...process.env,
      OBSIDIAN_RUNTIME_MODE: "headless-readonly",
      OBSIDIAN_VAULT: fixtureVault,
      OBSIDIAN_ENABLE_CACHE: "false",
      MCP_WRITE_MODE: "readonly",
      MCP_TOOL_PROFILE: "full",
      MCP_EXTERNAL_ROOTS_FILE: join(
        fixtureVault,
        bootstrapSentinel,
        "external-roots.json",
      ),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const bootstrapStderr = [];
  bootstrapProbe.stderr.on("data", (chunk) =>
    bootstrapStderr.push(String(chunk)),
  );
  const [bootstrapExitCode] = await once(bootstrapProbe, "exit");
  assert.equal(bootstrapExitCode, 1);
  assert.match(bootstrapStderr.join(""), /stdio proxy failed to start\./u);
  assert.equal(
    bootstrapStderr.join("").includes(bootstrapSentinel),
    false,
    "stdio proxy bootstrap stderr must not reflect the caught configuration error",
  );

  console.log("stdio proxy reliability fixture passed");
} catch (error) {
  const stderr = proxyStderr.join("").trim();
  console.error(
    `Fixture failed during ${fixtureStage}; state=${JSON.stringify({
      initializeAttempts: state.initializeAttempts,
      initializeCount: state.initializeCount,
      readNetworkRequests: state.readNetworkRequests,
      invalidationRequests: state.invalidationRequests,
    })}`,
  );
  if (stderr) {
    console.error(`Captured stdio proxy stderr:\n${stderr}`);
  }
  throw error;
} finally {
  fixtureStage = "cleanup: release drain-timeout sibling";
  releaseDrainTimeoutSibling.resolve();
  fixtureStage = "cleanup: client.close";
  await client?.close().catch(() => undefined);
  fixtureStage = "cleanup: transport.close";
  await transport?.close().catch(() => undefined);
  fixtureStage = "cleanup: backend.close";
  backend.closeAllConnections?.();
  await new Promise((resolve) => backend.close(resolve));
  fixtureStage = "cleanup: disposable vault removal";
  if (fixtureVault) {
    await rm(fixtureVault, { recursive: true, force: true });
  }
  clearTimeout(globalWatchdog);
}
