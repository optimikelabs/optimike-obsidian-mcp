#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer } from "node:http";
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
  backend: { atomicCas: true, writeEnabled: true, canvasAtomicCas: true, canvasWriteEnabled: true },
  noteCreate: { supported: true, exclusiveCreate: true, enabled: true },
  baseCreate: { supported: true, exclusiveCreate: true, enabled: true },
  canvasCreate: { supported: true, exclusiveCreate: true, enabled: true },
  nativeMove: { supported: true, preferenceReadable: true, enabled: true },
  noteDelete: { supported: true, permanentDeletion: false, enabled: true, trashPreference: "local" },
};
const healthy = new Map([
  ["/", { body: { authenticated: true } }],
  [atomicRoute, { body: bridgePayload }],
  [basesRoute, { body: bridgePayload }],
  [operonRoute, { body: operonPayload }],
]);
let responses = new Map();
let preflightRequests;
const server = createServer((request, response) => {
  preflightRequests?.push(request.url);
  const result = responses.get(request.url) ?? (preflightRequests ? { status: 404 } : null);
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
process.env.MCP_WRITE_MODE = "full";
process.env.OPERON_MUTATIONS_ENABLED = "true";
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

  const targets = [
    "local-rest", "vault-read", "governed-note-write", "governed-note-create",
    "governed-note-delete", "governed-native-move", "governed-frontmatter-write",
    "governed-base-create", "governed-base-rows", "governed-base-write",
    "governed-canvas-create", "governed-canvas-write", "operon-read", "operon-write",
  ];
  responses = new Map(healthy);
  const ready = await collect();
  for (const id of targets) assert.equal(ready.get(id).available, true, id);

  // Simulate a frozen Obsidian immediately after the verified responses.
  responses = new Map();
  const frozen = await collect();
  for (const id of targets) {
    const cap = frozen.get(id);
    assert.equal(cap.state, "degraded", id);
    assert.equal(cap.reasonCode, "probe_slow", id);
    assert.equal(cap.available, false, id);
    assert.equal(cap.authorized, false, id);
  }
  assert.ok(frozen.get("operon-write").operations.every(
    (operation) => !operation.available && !operation.authorized,
  ));

  // A missing Bases Bridge wins even while the Atomic Write probe is pending.
  responses = new Map([
    ["/", healthy.get("/")],
    [basesRoute, { status: 404 }],
    [operonRoute, { status: 403 }],
  ]);
  const failed = await collect();
  for (const id of ["governed-base-rows", "governed-base-write", "operon-read", "operon-write"]) {
    assert.equal(failed.get(id).state, "unavailable", id);
  }
  assert.equal(failed.get("governed-base-rows").reasonCode, "bridge_unavailable");
  assert.equal(failed.get("operon-read").reasonCode, "local_rest_unauthorized");

  responses = new Map(healthy);
  responses.set(operonRoute, { body: { ...operonPayload, contractVersion: "incompatible" } });
  const incompatible = await collect();
  assert.equal(incompatible.get("operon-read").state, "unavailable");
  assert.equal(incompatible.get("operon-read").reasonCode, "operon_incompatible");

  for (const status of [401, 403]) {
    responses = new Map(healthy);
    responses.set("/", { status });
    const rest = (await collect()).get("local-rest");
    assert.equal(rest.state, "blocked");
    assert.equal(rest.authorized, false);
    assert.equal(rest.reasonCode, "local_rest_unauthorized");
  }

  // A failed root status must stop the real Bases write path before dispatch.
  const { processBasesUpsertRows } = await import("../dist/mcp-server/tools/basesUpsertRowsTool/logic.js");
  responses = new Map([["/", { status: 503 }]]);
  preflightRequests = [];
  const write = await processBasesUpsertRows({
    base_id: "Fixture.base",
    operations: [{ file: "Fixture.md", set: { marker: true } }],
    continueOnError: false,
    chunkSize: 1,
    delayMs: 0,
    maxRetries: 0,
    retryBackoffMs: 0,
    requestTimeoutMs: 1_000,
    dryRun: false,
  }, context, rest);
  assert.equal(write.ok, false);
  assert.equal(write.results[0].error.code, "local_rest_unreachable");
  assert.deepEqual(preflightRequests, ["/"]);
  preflightRequests = undefined;

  // Stop the endpoint itself to exercise connection refusal.
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  const closed = await collect();
  for (const id of targets) assert.equal(closed.get(id).state, "unavailable", id);
} finally {
  for (const socket of sockets) socket.destroy();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}

console.log("Capability probe timeout contract passed.");
