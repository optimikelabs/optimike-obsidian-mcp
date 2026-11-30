#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mock } from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

const tempParent = path.join(process.cwd(), ".tmp");
await mkdir(tempParent, { recursive: true });
const root = await mkdtemp(path.join(tempParent, "doctor-timeout-"));
const sockets = new Set();
const atomicRoute = "/extensions/obsidian-atomic-write-bridge/status";
const basesRoute = "/extensions/obsidian-bases-bridge/atomic/status";
const operonRoute = "/extensions/optimike-operon-bridge/v1/status";
const operonPayload = {
  ok: true,
  contractVersion: "1",
  bridge: { id: "fixture", version: "0.9.9", mode: "read-write", mutationsEnabled: true },
  operon: { present: true, compatible: true, version: "4.6.0", supportedRange: "*", testedAgainst: "4.6.0" },
  index: { ready: true, generation: 1, taskCount: 0, duplicateConflictCount: 0 },
  settingsSignature: null,
  capabilities: {
    status: true, configuration: true, list: true, get: true, query: true,
    validate: true, create: true, update: true, transition: true, convert: true,
  },
  source: "operon-runtime",
  stale: false,
  limitations: [],
};
const bridgePayload = {
  ok: true,
  contractVersion: 1,
  plugin: { version: "1.2.2" },
  backend: { atomicCas: true, writeEnabled: true },
};
const healthy = new Map([
  ["/", { body: { authenticated: true } }],
  [atomicRoute, { body: bridgePayload }],
  [basesRoute, { body: bridgePayload }],
  [operonRoute, { body: operonPayload }],
]);
let responses = new Map();
const server = createServer((request, response) => {
  const result = responses.get(request.url);
  if (!result) return; // Leave the request open until the probe reaches its deadline.
  response.writeHead(result.status ?? 200, { "content-type": "application/json" });
  response.end(JSON.stringify(result.body ?? {}));
});
server.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    server.off("error", reject);
    resolve();
  });
});
const address = server.address();
assert.ok(address && typeof address === "object");

process.env.OBSIDIAN_RUNTIME_MODE = "live";
process.env.OBSIDIAN_BASE_URL = `http://127.0.0.1:${address.port}`;
process.env.OBSIDIAN_API_KEY = "capability-probe-timeout-fixture";
process.env.OBSIDIAN_VERIFY_SSL = "false";
process.env.OBSIDIAN_ENABLE_CACHE = "false";
process.env.OBSIDIAN_SHARED_CACHE_DB_PATH = path.join(root, "cache.sqlite");
process.env.LOGS_DIR = path.join(root, "logs");
await mkdir(process.env.LOGS_DIR, { recursive: true });
process.env.MCP_LOG_LEVEL = "error";
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const { ObsidianRestApiService } = await import(
  "../dist/services/obsidianRestAPI/service.js"
);
const { OperonService } = await import("../dist/services/operon/service.js");
const { collectCapabilityManifest } = await import("../dist/services/capabilityManifest.js");
const context = {
  requestId: "capability-probe-timeout",
  timestamp: new Date(0).toISOString(),
  operation: "capabilityProbeTimeout",
};
const rest = new ObsidianRestApiService();
const operon = new OperonService();

async function assertBounded(label, operation) {
  const started = performance.now();
  await operation();
  const elapsed = performance.now() - started;
  assert.ok(
    elapsed < 1_250,
    `${label} ignored the bounded probe timeout (${Math.round(elapsed)} ms)`,
  );
}

const manifestOptions = {
  profile: "full",
  registrationMode: "live",
  runtimeStatus: {},
  obsidianService: rest,
  vaultCacheAvailable: false,
  governedRuntimes: { note: true, canvas: true, base: true, asset: false },
};

async function collect() {
  const result = await collectCapabilityManifest(manifestOptions);
  return new Map(result.capabilities.map((capability) => [capability.id, capability]));
}

try {
  await assertBounded("Local REST status", async () => {
    await assert.rejects(() => rest.checkStatus(context, 40));
  });
  await assertBounded("Atomic Write status", async () => {
    await assert.rejects(() => rest.getAtomicWriteStatus(context, 40));
  });
  await assertBounded("Bases Atomic status", async () => {
    await assert.rejects(() => rest.getBaseAtomicStatus(context, 40));
  });
  await assertBounded("Operon status", async () => {
    const result = await operon.status(false, 40);
    assert.equal(result.source, "unavailable");
    assert.equal(result.ok, false);
  });

  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  responses = new Map([[operonRoute, healthy.get(operonRoute)]]);
  const status = await operon.status();
  assert.equal(status.ok, true);
  assert.equal(status.source, "operon-live");

  responses = new Map();
  const targets = ["operon-read", "operon-write", "governed-base-rows", "governed-base-write"];
  const slow = await collect();
  for (const id of targets) {
    const cap = slow.get(id);
    assert.equal(cap.state, "degraded", id);
    assert.equal(cap.reasonCode, "bridge_probe_timed_out", id);
    assert.equal(cap.authorized, false, id);
    if (id.startsWith("operon-")) {
      assert.equal(cap.available, true, id);
      assert.equal(cap.lastSuccessAt, new Date().toISOString(), id);
    } else {
      assert.equal(cap.available, false, id);
      assert.equal(cap.lastSuccessAt, undefined, id);
    }
  }
  assert.ok(slow.get("operon-write").operations.every((operation) => !operation.authorized));

  responses = new Map(healthy);
  const ready = await collect();
  for (const id of targets) assert.equal(ready.get(id).available, true, id);
  responses = new Map();
  const recent = await collect();
  for (const id of targets) {
    assert.equal(recent.get(id).available, true, id);
    assert.equal(recent.get(id).lastSuccessAt, new Date().toISOString(), id);
  }

  // A missing Bases Bridge wins even while the Atomic Write probe is pending.
  // A real Operon denial must take precedence over its recent usable status.
  responses = new Map([
    ["/", healthy.get("/")],
    [basesRoute, { status: 404 }],
    [operonRoute, { status: 403 }],
  ]);
  const failed = await collect();
  for (const id of targets) {
    assert.equal(failed.get(id).state, "unavailable", id);
    assert.equal(failed.get(id).lastSuccessAt, undefined, id);
  }
  assert.equal(failed.get("governed-base-rows").reasonCode, "bridge_unavailable");
  assert.equal(failed.get("operon-read").reasonCode, "local_rest_unauthorized");

  responses = new Map(healthy);
  responses.delete(operonRoute);
  const afterDenial = (await collect()).get("operon-read");
  assert.equal(afterDenial.state, "degraded");
  assert.equal(afterDenial.available, false);
  assert.equal(afterDenial.lastSuccessAt, undefined);

  responses = new Map(healthy);
  responses.set(operonRoute, { body: { ...operonPayload, contractVersion: "incompatible" } });
  const incompatible = await collect();
  assert.equal(incompatible.get("operon-read").state, "unavailable");
  assert.equal(incompatible.get("operon-read").reasonCode, "operon_incompatible");

  // An old success remains reportable as history but no longer establishes availability.
  const lastSuccessAt = new Date().toISOString();
  mock.timers.tick(60_001);
  responses = new Map();
  const expired = await collect();
  for (const id of targets) {
    assert.equal(expired.get(id).state, "degraded", id);
    assert.equal(expired.get(id).available, false, id);
    assert.equal(expired.get(id).lastSuccessAt, id.startsWith("governed-") ? lastSuccessAt : undefined, id);
  }

  // Stop the endpoint itself to exercise connection refusal with recent proof.
  responses = new Map(healthy);
  await collect();
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  const closed = await collect();
  for (const id of targets) assert.equal(closed.get(id).state, "unavailable", id);
} finally {
  mock.timers.reset();
  for (const socket of sockets) socket.destroy();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}

console.log("Capability probe timeout contract passed.");
