#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { connect } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";

process.env.OBSIDIAN_RUNTIME_MODE ??= "headless-readonly";
process.env.OBSIDIAN_VAULT ??= process.cwd();
process.env.OBSIDIAN_CACHE_SOURCE ??= "filesystem";
process.env.OBSIDIAN_ENABLE_CACHE ??= "false";
process.env.MCP_WRITE_MODE ??= "readonly";
process.env.SEMANTIC_SEARCH_PREWARM ??= "false";

const {
  AdmissionRejectedError,
  FairAdmissionController,
  createHttpBackpressureMiddleware,
  createHttpRequestBodyGuardMiddleware,
  httpBackpressureConfig,
} = await import("../dist/mcp-server/transports/httpBackpressure.js");
const { getHttpRequestState } = await import(
  "../dist/mcp-server/transports/httpRequestState.js"
);

function controller(overrides = {}) {
  return new FairAdmissionController({
    maxInFlight: 2,
    maxInFlightPerIdentity: 1,
    expensiveMaxInFlight: 1,
    expensiveMaxInFlightPerIdentity: 1,
    mutationMaxInFlight: 1,
    mutationMaxInFlightPerIdentity: 1,
    maxQueued: 10,
    maxQueuedPerIdentity: 4,
    queueWaitTimeoutMs: 100,
    retryAfterSeconds: 1,
    ...overrides,
  });
}

function testGovernedStateChangesUseMutationBackpressureByDefault() {
  const governedStateChanges = [
    "external_move_apply",
    "external_move_rollback",
    "obsidian_note_replace_plan",
    "obsidian_note_replace_apply",
    "obsidian_note_replace_recover",
    "obsidian_text_patch_plan",
    "obsidian_text_patch_apply",
    "obsidian_text_patch_recover",
    "obsidian_frontmatter_patch_plan",
    "obsidian_frontmatter_patch_apply",
    "obsidian_frontmatter_patch_recover",
    "bases_formula_patch_plan",
    "bases_formula_patch_apply",
    "bases_formula_patch_recover",
    "obsidian_canvas_patch_plan",
    "obsidian_canvas_patch_apply",
    "obsidian_canvas_patch_recover",
    "operon_create_periodic_task",
    "operon_update_periodic_scheduling",
  ];
  for (const toolName of governedStateChanges) {
    assert.equal(
      httpBackpressureConfig.mutationTools.has(toolName),
      true,
      `${toolName} must use mutation backpressure by default`,
    );
  }
}

async function expectReason(promise, reason) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof AdmissionRejectedError);
    assert.equal(error.reason, reason);
    return true;
  });
}

async function testGlobalAndPerIdentityLimits() {
  const admission = controller();
  const a = await admission.acquire({
    identityKey: "a",
    operationClass: "standard",
  });
  const queuedA = admission.acquire({
    identityKey: "a",
    operationClass: "standard",
  });
  const b = await admission.acquire({
    identityKey: "b",
    operationClass: "standard",
  });
  assert.equal(admission.getSnapshot().inFlight, 2);
  assert.equal(admission.getSnapshot().queued, 1);

  let queuedAResolved = false;
  queuedA.then(() => {
    queuedAResolved = true;
  });
  b.release();
  await sleep(0);
  assert.equal(
    queuedAResolved,
    false,
    "identity A remains capped while A is active",
  );
  a.release();
  const a2 = await queuedA;
  assert.equal(a2.queued, true);
  assert.ok(a2.waitMs >= 0);
  a2.release();
  assert.equal(admission.getSnapshot().inFlight, 0);
}

async function testExpensiveAndMutationLimits() {
  const admission = controller({ maxInFlight: 3, maxInFlightPerIdentity: 2 });
  const expensiveA = await admission.acquire({
    identityKey: "a",
    operationClass: "expensive",
  });
  const expensiveBPromise = admission.acquire({
    identityKey: "b",
    operationClass: "expensive",
  });

  // An unrelated standard operation can still use remaining global capacity
  // while the expensive pool is saturated.
  const standardC = await admission.acquire({
    identityKey: "c",
    operationClass: "standard",
  });
  assert.equal(admission.getSnapshot().expensiveInFlight, 1);
  assert.equal(admission.getSnapshot().inFlight, 2);

  expensiveA.release();
  const expensiveB = await expensiveBPromise;
  assert.equal(admission.getSnapshot().expensiveInFlight, 1);
  standardC.release();
  expensiveB.release();

  const mutationA = await admission.acquire({
    identityKey: "a",
    operationClass: "mutation",
  });
  const mutationBPromise = admission.acquire({
    identityKey: "b",
    operationClass: "mutation",
  });
  assert.equal(admission.getSnapshot().mutationInFlight, 1);
  mutationA.release();
  const mutationB = await mutationBPromise;
  mutationB.release();
  assert.equal(admission.getSnapshot().mutationInFlight, 0);
}

async function testQueueBoundsTimeoutAndCancellation() {
  const bounded = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    maxQueued: 1,
    maxQueuedPerIdentity: 1,
    queueWaitTimeoutMs: 30,
  });
  const held = await bounded.acquire({
    identityKey: "a",
    operationClass: "standard",
  });
  const queuedTimeout = expectReason(
    bounded.acquire({
      identityKey: "a",
      operationClass: "standard",
    }),
    "timeout",
  );
  await expectReason(
    bounded.acquire({ identityKey: "b", operationClass: "standard" }),
    "queue-full",
  );
  await sleep(40);
  await queuedTimeout;
  assert.equal(bounded.getSnapshot().timedOut, 1);

  const abortController = new AbortController();
  const cancelled = bounded.acquire({
    identityKey: "b",
    operationClass: "standard",
    signal: abortController.signal,
  });
  abortController.abort();
  await expectReason(cancelled, "cancelled");
  assert.equal(bounded.getSnapshot().cancelled, 1);
  held.release();
  held.release();
  assert.equal(bounded.getSnapshot().inFlight, 0, "release is idempotent");
}

async function testRemovalRedispatchesSameIdentityQueue() {
  const admission = controller({
    maxInFlight: 2,
    maxInFlightPerIdentity: 2,
    expensiveMaxInFlight: 1,
    expensiveMaxInFlightPerIdentity: 1,
    queueWaitTimeoutMs: 30,
  });
  const expensiveA = await admission.acquire({
    identityKey: "a",
    operationClass: "expensive",
  });
  const blockedExpensiveB = admission.acquire({
    identityKey: "b",
    operationClass: "expensive",
  });
  // Give the item behind the blocked head a later deadline. If both are
  // enqueued in the same timer bucket, a fast Linux runner can expire both
  // before the timeout removal has a chance to redispatch the queue.
  await sleep(10);
  const standardBehindIt = admission.acquire({
    identityKey: "b",
    operationClass: "standard",
  });

  const blockedTimeout = expectReason(blockedExpensiveB, "timeout");
  await sleep(40);
  await blockedTimeout;
  // The watchdog only fails a queue that never redispatches; it is cancelled
  // once the race settles so no timer outlives this case.
  const redispatchWatchdog = new AbortController();
  let standardB;
  try {
    standardB = await Promise.race([
      standardBehindIt,
      sleep(200, undefined, { signal: redispatchWatchdog.signal }).then(() => {
        throw new Error("queue did not redispatch after the timed-out head item");
      }),
    ]);
  } finally {
    redispatchWatchdog.abort();
  }
  assert.equal(standardB.queued, true);
  standardB.release();
  expensiveA.release();
  assert.equal(admission.getSnapshot().queued, 0);
  assert.equal(admission.getSnapshot().inFlight, 0);
}

async function testRoundRobinFairness() {
  const admission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    maxQueued: 10,
    maxQueuedPerIdentity: 5,
  });
  const held = await admission.acquire({
    identityKey: "holder",
    operationClass: "standard",
  });
  const order = [];
  const a1Promise = admission
    .acquire({ identityKey: "a", operationClass: "standard" })
    .then((lease) => {
      order.push("a1");
      return lease;
    });
  const a2Promise = admission
    .acquire({ identityKey: "a", operationClass: "standard" })
    .then((lease) => {
      order.push("a2");
      return lease;
    });
  const b1Promise = admission
    .acquire({ identityKey: "b", operationClass: "standard" })
    .then((lease) => {
      order.push("b1");
      return lease;
    });

  held.release();
  const a1 = await a1Promise;
  a1.release();
  const b1 = await b1Promise;
  b1.release();
  const a2 = await a2Promise;
  a2.release();
  assert.deepEqual(order, ["a1", "b1", "a2"]);
}

async function testReleaseAfterError() {
  const admission = controller({ maxInFlight: 1 });
  const run = async () => {
    const lease = await admission.acquire({
      identityKey: "a",
      operationClass: "standard",
    });
    try {
      throw new Error("synthetic downstream failure");
    } finally {
      lease.release();
    }
  };
  await assert.rejects(run(), /synthetic downstream failure/u);
  assert.equal(admission.getSnapshot().inFlight, 0);
  const next = await admission.acquire({
    identityKey: "b",
    operationClass: "standard",
  });
  next.release();
}

async function testDeterministicLoad() {
  const admission = controller({
    maxInFlight: 6,
    maxInFlightPerIdentity: 2,
    expensiveMaxInFlight: 2,
    expensiveMaxInFlightPerIdentity: 1,
    mutationMaxInFlight: 1,
    mutationMaxInFlightPerIdentity: 1,
    maxQueued: 200,
    maxQueuedPerIdentity: 30,
    queueWaitTimeoutMs: 5000,
  });
  let active = 0;
  let expensiveActive = 0;
  let mutationActive = 0;
  const activeByIdentity = new Map();

  const tasks = Array.from({ length: 120 }, (_, index) => {
    const identityKey = `client-${index % 8}`;
    const operationClass =
      index % 17 === 0
        ? "mutation"
        : index % 5 === 0
          ? "expensive"
          : "standard";
    return (async () => {
      const lease = await admission.acquire({ identityKey, operationClass });
      active += 1;
      activeByIdentity.set(
        identityKey,
        (activeByIdentity.get(identityKey) ?? 0) + 1,
      );
      if (operationClass !== "standard") expensiveActive += 1;
      if (operationClass === "mutation") mutationActive += 1;
      assert.ok(active <= 6);
      assert.ok((activeByIdentity.get(identityKey) ?? 0) <= 2);
      assert.ok(expensiveActive <= 2);
      assert.ok(mutationActive <= 1);
      await sleep((index % 3) + 1);
      active -= 1;
      activeByIdentity.set(identityKey, activeByIdentity.get(identityKey) - 1);
      if (operationClass !== "standard") expensiveActive -= 1;
      if (operationClass === "mutation") mutationActive -= 1;
      lease.release();
    })();
  });

  await Promise.all(tasks);
  const snapshot = admission.getSnapshot();
  assert.equal(snapshot.inFlight, 0);
  assert.equal(snapshot.queued, 0);
  assert.equal(snapshot.admitted, 120);
  assert.ok(snapshot.maxObservedInFlight <= 6);
  assert.ok(snapshot.maxObservedQueued > 0);
}

function attachTestIdentity(c, key) {
  getHttpRequestState(c.req.raw).identity = {
    key,
    pseudonym: `client_${key}`,
    clientId: key,
    subject: key,
    issuer: "test",
    source: "claims",
  };
}

async function testRealMiddlewareResponses() {
  const admission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    expensiveMaxInFlight: 1,
    expensiveMaxInFlightPerIdentity: 1,
    mutationMaxInFlight: 1,
    mutationMaxInFlightPerIdentity: 1,
    maxQueued: 2,
    maxQueuedPerIdentity: 1,
    queueWaitTimeoutMs: 250,
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    attachTestIdentity(c, c.req.header("x-test-identity") ?? "anonymous");
    await next();
  });
  app.use("/mcp", createHttpBackpressureMiddleware(admission));
  app.post("/mcp", async (c) => {
    await sleep(Number(c.req.header("x-test-delay-ms") ?? "0"));
    return c.json({ ok: true });
  });

  const mutationBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "obsidian_update_note", arguments: {} },
  });
  const request = (identity, delay) =>
    app.request("http://test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-identity": identity,
        "x-test-delay-ms": String(delay),
      },
      body: mutationBody,
    });

  const first = request("a", 80);
  await sleep(5);
  const second = request("a", 0);
  await sleep(5);
  const rejected = await request("a", 0);
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get("retry-after"), "1");
  assert.equal(
    rejected.headers.get("x-optimike-backpressure"),
    "identity-queue-full",
  );
  const rejectedBody = await rejected.json();
  assert.equal(rejectedBody.error.code, -32015);
  assert.equal(rejectedBody.error.data.applicationCode, "SERVICE_UNAVAILABLE");
  assert.equal(rejectedBody.error.data.retryable, true);
  assert.equal(
    rejectedBody.error.message,
    "The service is temporarily unavailable. Retry later.",
  );
  // Settle the first two requests before the independent witness below, so a
  // failure there leaves none of their handler timers running.
  const admittedFirst = await first;
  assert.equal(admittedFirst.status, 200);
  await admittedFirst.arrayBuffer();
  const admittedSecond = await second;
  assert.equal(admittedSecond.status, 200);
  assert.equal(
    admittedSecond.headers.get("x-optimike-operation-class"),
    "mutation",
  );
  await admittedSecond.arrayBuffer();

  // A request cancelled while it waits for admission gets a final answer:
  // retryable false, no Retry-After, and no "retry later" in the message.
  // Ordered by events only: the first request holds its slot until released,
  // and the second is aborted once the controller reports it queued.
  {
    const held = controller({
      maxInFlight: 1,
      maxInFlightPerIdentity: 1,
      mutationMaxInFlight: 1,
      mutationMaxInFlightPerIdentity: 1,
      maxQueued: 1,
      maxQueuedPerIdentity: 1,
      queueWaitTimeoutMs: 600_000,
    });
    let markHolding;
    const holding = new Promise((resolve) => { markHolding = resolve; });
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    let markQueued;
    const queued = new Promise((resolve) => { markQueued = resolve; });
    const acquire = held.acquire.bind(held);
    held.acquire = (input) => {
      const lease = acquire(input);
      if (held.getSnapshot().queued > 0) markQueued();
      return lease;
    };
    const heldApp = new Hono();
    heldApp.use("*", async (c, next) => {
      attachTestIdentity(c, c.req.header("x-test-identity") ?? "anonymous");
      await next();
    });
    heldApp.use("/mcp", createHttpBackpressureMiddleware(held));
    heldApp.post("/mcp", async (c) => {
      markHolding();
      await released;
      return c.json({ ok: true });
    });
    const send = (identity, signal) =>
      heldApp.request("http://test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-identity": identity },
        body: mutationBody,
        ...(signal ? { signal } : {}),
      });
    // A bounded watchdog fails a hung fixture and names the step that stalled;
    // it orders nothing (docs/testing.md rule 6).
    let phase = "starting";
    let watchdog;
    const hung = new Promise((_, reject) => {
      watchdog = setTimeout(
        () => reject(new Error(`cancelled-admission witness hung while ${phase}`)),
        30_000,
      );
    });
    hung.catch(() => {});
    const step = (label, promise) => {
      phase = label;
      return Promise.race([promise, hung]);
    };
    const abort = new AbortController();
    try {
      const holder = send("a");
      await step(
        "waiting for the first request to hold its slot",
        Promise.race([
          holding,
          holder.then(() => {
            throw new Error("the first request settled before it held its slot");
          }),
        ]),
      );
      const waiting = send("b", abort.signal);
      const firstEvent = await step(
        "waiting for the second request to be queued",
        Promise.race([queued.then(() => "queued"), waiting.then(() => "settled")]),
      );
      assert.equal(
        firstEvent,
        "queued",
        "the second request settled before the controller reported it queued",
      );
      abort.abort();
      const cancelled = await step("waiting for the cancelled request to answer", waiting);
      release();
      const admitted = await step("waiting for the first request to finish", holder);
      assert.equal(admitted.status, 200);
      await step("reading the first response body", admitted.arrayBuffer());
      assert.equal(cancelled.status, 503);
      assert.equal(cancelled.headers.get("retry-after"), null);
      assert.equal(cancelled.headers.get("x-optimike-backpressure"), "cancelled");
      const cancelledBody = await step("reading the cancelled response body", cancelled.json());
      assert.equal(cancelledBody.error.data.admission, "cancelled");
      assert.equal(cancelledBody.error.data.retryable, false);
      assert.equal(
        cancelledBody.error.message,
        "The request was cancelled before the server admitted it; it was not run.",
      );
      assert.doesNotMatch(cancelledBody.error.message, /retry later/iu);
    } finally {
      clearTimeout(watchdog);
      release();
      abort.abort();
    }
  }
}

async function testOperonPeriodicToolsUseMutationSaturation() {
  for (const [index, toolName] of [
    "operon_create_periodic_task",
    "operon_update_periodic_scheduling",
  ].entries()) {
    const admission = controller({
      maxInFlight: 2,
      maxInFlightPerIdentity: 2,
      mutationMaxInFlight: 1,
      mutationMaxInFlightPerIdentity: 1,
      maxQueued: 0,
      maxQueuedPerIdentity: 0,
    });
    const app = new Hono();
    app.use("*", async (c, next) => {
      attachTestIdentity(c, c.req.header("x-test-identity") ?? "anonymous");
      await next();
    });
    app.use("/mcp", createHttpBackpressureMiddleware(admission));
    app.post("/mcp", async (c) => {
      await sleep(Number(c.req.header("x-test-delay-ms") ?? "0"));
      return c.json({ ok: true });
    });
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 100 + index,
      method: "tools/call",
      params: { name: toolName, arguments: {} },
    });
    const request = (identity, delay) =>
      app.request("http://test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-identity": identity,
          "x-test-delay-ms": String(delay),
        },
        body,
      });

    const held = request("periodic-a", 60);
    await sleep(5);
    assert.equal(admission.getSnapshot().mutationInFlight, 1);
    const rejected = await request("periodic-b", 0);
    assert.equal(rejected.status, 503);
    assert.equal(
      rejected.headers.get("x-optimike-operation-class"),
      "mutation",
      `${toolName} must be classified from its JSON-RPC envelope as a mutation`,
    );
    const completed = await held;
    assert.equal(completed.status, 200);
    assert.equal(
      completed.headers.get("x-optimike-operation-class"),
      "mutation",
    );
    await completed.arrayBuffer();
    assert.equal(admission.getSnapshot().mutationInFlight, 0);
  }
}

async function testInvalidEnvelopeIdIsNotReflectedAfterReclassification() {
  const admission = controller({
    maxInFlight: 2,
    maxInFlightPerIdentity: 2,
    mutationMaxInFlight: 1,
    mutationMaxInFlightPerIdentity: 1,
    maxQueued: 0,
    maxQueuedPerIdentity: 0,
  });
  const app = new Hono();
  let signalFirstHandler;
  const firstHandlerEntered = new Promise((resolve) => {
    signalFirstHandler = resolve;
  });
  let releaseFirstHandler;
  const firstHandlerGate = new Promise((resolve) => {
    releaseFirstHandler = resolve;
  });
  app.use("*", async (c, next) => {
    attachTestIdentity(c, "invalid-envelope-client");
    await next();
  });
  app.use("/mcp", createHttpBackpressureMiddleware(admission));
  app.post("/mcp", async (c) => {
    signalFirstHandler();
    await firstHandlerGate;
    return c.json({ ok: true });
  });

  const validMutation = app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: { name: "obsidian_update_note", arguments: {} },
    }),
  });
  await firstHandlerEntered;

  const secretId = "INVALID-JSONRPC-ID-MUST-NOT-BE-REFLECTED";
  const rejected = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "1.0",
      id: secretId,
      method: "tools/call",
      params: { name: "obsidian_update_note", arguments: {} },
    }),
  });
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get("x-optimike-operation-class"), "mutation");
  const rejectedBody = await rejected.json();
  assert.equal(rejectedBody.id, null);
  assert.equal(JSON.stringify(rejectedBody).includes(secretId), false);
  assert.equal(rejectedBody.error.code, -32015);

  releaseFirstHandler();
  const completed = await validMutation;
  assert.equal(completed.status, 200);
  await completed.arrayBuffer();
}

async function testDownstreamAdmissionErrorIsNotReclassified() {
  const app = new Hono();
  app.use("*", async (c, next) => {
    attachTestIdentity(c, "downstream");
    await next();
  });
  app.use("/mcp", createHttpBackpressureMiddleware(controller()));
  app.onError((error, c) => c.json({ downstreamErrorName: error.name }, 599));
  app.post("/mcp", () => {
    throw new AdmissionRejectedError("queue-full", 1);
  });

  const response = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  assert.equal(response.status, 599);
  assert.equal(
    (await response.json()).downstreamErrorName,
    "AdmissionRejectedError",
  );
}

async function testRequestBodyParsingIsBoundedAndAdmitted() {
  const admission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    maxQueued: 0,
    maxQueuedPerIdentity: 0,
  });
  const app = new Hono();
  let handlerCalls = 0;
  app.use("*", async (c, next) => {
    attachTestIdentity(c, "bounded-body");
    await next();
  });
  app.use("/mcp", createHttpBackpressureMiddleware(admission));
  app.post("/mcp", (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });

  const oversized = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(httpBackpressureConfig.maxRequestBodyBytes + 1),
  });
  assert.equal(oversized.status, 413);
  assert.equal(handlerCalls, 0);
  assert.equal(admission.getSnapshot().inFlight, 0);

  let oversizedStreamCancelled;
  const oversizedStreamWasCancelled = new Promise((resolve) => {
    oversizedStreamCancelled = resolve;
  });
  let oversizedChunkSent = false;
  const oversizedChunkedRequest = new Request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      pull(streamController) {
        if (oversizedChunkSent) return;
        oversizedChunkSent = true;
        streamController.enqueue(
          new Uint8Array(httpBackpressureConfig.maxRequestBodyBytes + 1),
        );
      },
      cancel() {
        oversizedStreamCancelled();
      },
    }),
    duplex: "half",
  });
  const oversizedChunkedResponse = await app.request(oversizedChunkedRequest);
  assert.equal(oversizedChunkedResponse.status, 413);
  await oversizedStreamWasCancelled;
  assert.equal(handlerCalls, 0);
  assert.equal(admission.getSnapshot().inFlight, 0);

  let bodyStarted;
  const started = new Promise((resolve) => {
    bodyStarted = resolve;
  });
  let continueBody;
  const bodyGate = new Promise((resolve) => {
    continueBody = resolve;
  });
  let emitted = false;
  const request = new Request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      async pull(streamController) {
        if (emitted) return;
        emitted = true;
        bodyStarted();
        await bodyGate;
        streamController.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
          ),
        );
        streamController.close();
      },
    }),
    duplex: "half",
  });
  const responsePromise = app.request(request);
  await started;
  assert.equal(
    admission.getSnapshot().inFlight,
    1,
    "request-body parsing was not covered by admission",
  );
  continueBody();
  const response = await responsePromise;
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.equal(admission.getSnapshot().inFlight, 0);
}

async function testBodyGuardHasBoundedGlobalAdmission() {
  const guardAdmission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    maxQueued: 0,
    maxQueuedPerIdentity: 0,
  });
  const app = new Hono();
  app.use(
    "/mcp",
    createHttpRequestBodyGuardMiddleware(
      { maxBytes: 1024, readTimeoutMs: 500 },
      guardAdmission,
    ),
  );
  app.post("/mcp", (c) => c.json({ error: "synthetic_auth_rejection" }, 401));

  const firstPromise = app.request(
    slowJsonRequest({ jsonrpc: "2.0", id: 18, method: "ping" }, 80),
  );
  await sleep(10);
  assert.equal(guardAdmission.getSnapshot().inFlight, 1);

  const rejected = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 19, method: "ping" }),
  });
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get("x-optimike-backpressure"), "queue-full");

  const first = await firstPromise;
  assert.equal(first.status, 401);
  await first.arrayBuffer();
  assert.equal(guardAdmission.getSnapshot().inFlight, 0);
}

function testOneSidedZeroQueueConfigurationIsRejected() {
  const moduleUrl = new URL(
    "../dist/mcp-server/transports/httpBackpressure.js",
    import.meta.url,
  ).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `await import(${JSON.stringify(moduleUrl)})`,
    ],
    {
      env: {
        ...process.env,
        MCP_HTTP_MAX_QUEUED: "1",
        MCP_HTTP_MAX_QUEUED_PER_IDENTITY: "0",
      },
      encoding: "utf8",
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid HTTP backpressure configuration/u);
  assert.doesNotMatch(
    result.stderr,
    /MCP_HTTP_MAX_QUEUED_PER_IDENTITY/u,
    "bootstrap validation must not echo configuration field names or values",
  );
}

function stalledJsonRequest(prefix = '{"jsonrpc":"2.0"') {
  let emitted = false;
  return new Request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      pull(streamController) {
        if (!emitted) {
          emitted = true;
          streamController.enqueue(new TextEncoder().encode(prefix));
          return;
        }
        return new Promise(() => {});
      },
    }),
    duplex: "half",
  });
}

async function testStalledRequestBodyTimesOutAndReleasesLease() {
  const admission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    maxQueued: 0,
    maxQueuedPerIdentity: 0,
  });
  const app = new Hono();
  let handlerCalls = 0;
  app.use("*", async (c, next) => {
    attachTestIdentity(c, "stalled-body");
    await next();
  });
  app.use(
    "/mcp",
    createHttpBackpressureMiddleware(admission, {
      maxBytes: 1024,
      readTimeoutMs: 40,
    }),
  );
  app.post("/mcp", (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });

  const response = await app.request(stalledJsonRequest());
  assert.equal(response.status, 504);
  const body = await response.json();
  assert.equal(body.error.code, -32001);
  assert.equal(body.error.data.applicationCode, "TIMEOUT");
  assert.equal(body.error.data.readTimeoutMs, 40);
  assert.equal(body.error.data.retryable, true);
  assert.equal(handlerCalls, 0);
  assert.equal(
    admission.getSnapshot().inFlight,
    0,
    "stalled body retained its parsing lease after server timeout",
  );

  const recovered = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "ping" }),
  });
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  assert.equal(admission.getSnapshot().inFlight, 0);
}

async function testBodyGuardRunsBeforeBodyReadingRejections() {
  const app = new Hono();
  let rejectionMiddlewareCalls = 0;
  app.use(
    "/mcp",
    createHttpRequestBodyGuardMiddleware({
      maxBytes: 128,
      readTimeoutMs: 40,
    }),
  );
  app.use("/mcp", async (c) => {
    rejectionMiddlewareCalls += 1;
    await c.req.raw.clone().json();
    return c.json({ error: "synthetic_auth_rejection" }, 401);
  });

  const oversized = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 21,
      method: "ping",
      padding: "x".repeat(256),
    }),
  });
  assert.equal(oversized.status, 413);
  assert.equal(rejectionMiddlewareCalls, 0);

  const stalled = await app.request(stalledJsonRequest());
  assert.equal(stalled.status, 504);
  assert.equal(rejectionMiddlewareCalls, 0);

  const bounded = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "ping" }),
  });
  assert.equal(bounded.status, 401);
  assert.equal(rejectionMiddlewareCalls, 1);
}

async function testRefusedBodyLeavesTheConnectionUsable() {
  // On a real socket: a refused body left unread blocks the kept-alive
  // connection until the server closes it under the client's next request.
  const full = controller({ maxInFlight: 1, maxInFlightPerIdentity: 1, maxQueued: 0, maxQueuedPerIdentity: 0 });
  const held = await full.acquire({ identityKey: "holder", operationClass: "standard" });
  const limits = { maxBytes: 1024 * 1024, readTimeoutMs: 5_000 };
  const app = new Hono();
  app.use("/mcp", createHttpRequestBodyGuardMiddleware(limits, controller()));
  app.use("/full", createHttpRequestBodyGuardMiddleware(limits, full));
  let handled = 0;
  app.post("/mcp", async (c) => {
    handled += 1;
    return c.json({ length: (await c.req.text()).length });
  });
  // The HTTP server routes a copy of the request to the profile it names.
  const fetch = (incoming) => app.fetch(new Request(incoming.url, incoming));
  const server = serve({ fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const request = (path, length) =>
    `POST ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: ${length}\r\n\r\n${"x".repeat(length)}`;
  try {
    for (const [path, length, status] of [["/mcp", 2_900_000, 413], ["/full", 900_000, 503]]) {
      const socket = connect(server.address().port, "127.0.0.1");
      let received = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => { received += chunk; });
      socket.on("error", () => {});
      const closed = once(socket, "close").then(() => "closed");
      const until = async (text) => {
        while (!received.includes(text)) {
          const event = await Promise.race([once(socket, "data").catch(() => "closed"), closed]);
          assert.notEqual(event, "closed", `${status}: connection closed before ${text}`);
        }
      };
      socket.write(request(path, length));
      await until(`HTTP/1.1 ${status} `);
      socket.write(request("/mcp", 10));
      await until('{"length":10}');
      socket.destroy();
      await closed;
    }
    assert.equal(handled, 2, "a refused body never reaches the handler");
  } finally {
    held.release();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function testJsonRpcBatchesAreRejectedFailClosed() {
  const admission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    maxQueued: 0,
    maxQueuedPerIdentity: 0,
  });
  const app = new Hono();
  let handlerCalls = 0;
  app.use("*", async (c, next) => {
    attachTestIdentity(c, "batch-client");
    await next();
  });
  app.use("/mcp", createHttpBackpressureMiddleware(admission));
  app.post("/mcp", (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });

  const response = await app.request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 10, method: "ping" },
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "obsidian_update_note", arguments: {} },
      },
    ]),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, -32600);
  assert.equal(body.error.data.applicationCode, "VALIDATION_ERROR");
  assert.equal(body.error.data.batchSupported, false);
  assert.equal(body.error.data.maxEnvelopesPerRequest, 1);
  assert.equal(body.error.message, "The request could not be validated.");
  assert.equal(handlerCalls, 0);
  assert.equal(admission.getSnapshot().inFlight, 0);
}

function slowJsonRequest(body, delayMs) {
  let emitted = false;
  return new Request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      async pull(streamController) {
        if (emitted) return;
        emitted = true;
        await sleep(delayMs);
        streamController.enqueue(
          new TextEncoder().encode(JSON.stringify(body)),
        );
        streamController.close();
      },
    }),
    duplex: "half",
  });
}

async function testReclassificationPreservesDeadlineAndCumulativeWait() {
  const mutationBody = {
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "obsidian_update_note", arguments: {} },
  };

  const cumulativeAdmission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    queueWaitTimeoutMs: 150,
  });
  const cumulativeApp = new Hono();
  cumulativeApp.use("*", async (c, next) => {
    attachTestIdentity(c, "cumulative-client");
    await next();
  });
  cumulativeApp.use(
    "/mcp",
    createHttpBackpressureMiddleware(cumulativeAdmission),
  );
  cumulativeApp.post("/mcp", (c) => c.json({ ok: true }));

  const admitted = await cumulativeApp.request(
    slowJsonRequest(mutationBody, 35),
  );
  assert.equal(admitted.status, 200);
  const cumulativeWaitMs = Number(
    admitted.headers.get("x-optimike-queue-wait-ms"),
  );
  assert.ok(
    cumulativeWaitMs >= 20,
    `reclassified admission lost parsing wait: ${cumulativeWaitMs}ms`,
  );
  await admitted.arrayBuffer();
  assert.equal(cumulativeAdmission.getSnapshot().inFlight, 0);

  const deadlineAdmission = controller({
    maxInFlight: 2,
    maxInFlightPerIdentity: 1,
    expensiveMaxInFlight: 1,
    expensiveMaxInFlightPerIdentity: 1,
    mutationMaxInFlight: 1,
    mutationMaxInFlightPerIdentity: 1,
    queueWaitTimeoutMs: 80,
  });
  const held = await deadlineAdmission.acquire({
    identityKey: "holder",
    operationClass: "expensive",
  });
  const deadlineApp = new Hono();
  let handlerCalls = 0;
  deadlineApp.use("*", async (c, next) => {
    attachTestIdentity(c, "deadline-client");
    await next();
  });
  deadlineApp.use("/mcp", createHttpBackpressureMiddleware(deadlineAdmission));
  deadlineApp.post("/mcp", (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });

  const releaseHolder = sleep(110).then(() => held.release());
  const timedOut = await deadlineApp.request(slowJsonRequest(mutationBody, 50));
  assert.equal(timedOut.status, 503);
  assert.equal(timedOut.headers.get("x-optimike-backpressure"), "timeout");
  assert.equal(handlerCalls, 0);
  await timedOut.arrayBuffer();
  await releaseHolder;
  assert.equal(deadlineAdmission.getSnapshot().inFlight, 0);
}

async function testStreamingResponseRetainsLease() {
  const admission = controller({
    maxInFlight: 1,
    maxInFlightPerIdentity: 1,
    maxQueued: 0,
    maxQueuedPerIdentity: 0,
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    attachTestIdentity(c, "stream-owner");
    await next();
  });
  app.use("/mcp", createHttpBackpressureMiddleware(admission));
  app.post(
    "/mcp",
    () =>
      new Response(
        new ReadableStream({
          start(streamController) {
            streamController.enqueue(new TextEncoder().encode("open"));
          },
        }),
      ),
  );

  const request = () =>
    app.request("http://test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    });

  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(admission.getSnapshot().inFlight, 1);
  const rejected = await request();
  assert.equal(rejected.status, 503);
  await first.body.cancel();
  assert.equal(admission.getSnapshot().inFlight, 0);

  const recovered = await request();
  assert.equal(recovered.status, 200);
  await recovered.body.cancel();
  assert.equal(admission.getSnapshot().inFlight, 0);
}

await testGlobalAndPerIdentityLimits();
testGovernedStateChangesUseMutationBackpressureByDefault();
await testExpensiveAndMutationLimits();
await testQueueBoundsTimeoutAndCancellation();
await testRemovalRedispatchesSameIdentityQueue();
await testRoundRobinFairness();
await testReleaseAfterError();
await testDeterministicLoad();
await testRealMiddlewareResponses();
await testOperonPeriodicToolsUseMutationSaturation();
await testInvalidEnvelopeIdIsNotReflectedAfterReclassification();
await testDownstreamAdmissionErrorIsNotReclassified();
await testRequestBodyParsingIsBoundedAndAdmitted();
await testBodyGuardHasBoundedGlobalAdmission();
testOneSidedZeroQueueConfigurationIsRejected();
await testStalledRequestBodyTimesOutAndReleasesLease();
await testBodyGuardRunsBeforeBodyReadingRejections();
await testRefusedBodyLeavesTheConnectionUsable();
await testJsonRpcBatchesAreRejectedFailClosed();
await testReclassificationPreservesDeadlineAndCumulativeWait();
await testStreamingResponseRetainsLease();

console.log(
  "PASS: HTTP admission is globally bounded, isolates verified identities, bounds raw body reads before authentication, rejects one-sided zero queue configuration, guards request bodies before body-reading rejection paths, keeps a connection usable after a refused body, times out stalled uploads and releases their leases, rejects JSON-RPC batches fail-closed, preserves one deadline and cumulative wait through request classification, separately protects expensive operations and mutations, bounds request-body parsing, retains leases through response streaming, uses a bounded fair queue, redispatches after timeout and cancellation, preserves downstream errors, returns deterministic retry semantics, and remains bounded under deterministic load",
);
