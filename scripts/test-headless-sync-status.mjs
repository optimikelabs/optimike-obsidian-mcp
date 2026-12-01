import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";

const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-sync-status-"));
const vault = path.join(scratch, "vault");
const receiptPath = path.join(scratch, "sync-receipt.json");
let client;
let server;
let logs;
try {
  await mkdir(vault);
  delete process.env.OBSIDIAN_RUNTIME_MODE;
  delete process.env.OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS;
  process.env.OBSIDIAN_SYNC_HEARTBEAT_FILE = receiptPath;
  process.env.OBSIDIAN_VAULT = vault;
  process.env.OBSIDIAN_API_KEY = "local-fixture-key";
  process.env.OBSIDIAN_BASE_URL = "http://127.0.0.1:1";
  process.env.OBSIDIAN_SHARED_CACHE_DB_PATH = path.join(scratch, "cache.sqlite");
  const logsBase = path.resolve("logs");
  await mkdir(logsBase, { recursive: true });
  logs = await mkdtemp(path.join(logsBase, "headless-sync-status-"));
  process.env.LOGS_DIR = logs;
  process.env.SEMANTIC_SEARCH_PREWARM = "false";
  process.env.MCP_TOOL_PROFILE = "full";

  const { config } = await import("../dist/config/index.js");
  const { registerRuntimeTools } = await import("../dist/mcp-server/tools/runtimeTools/registration.js");
  assert.equal(config.obsidianRuntimeMode, "live");
  assert.equal(config.upstreamSyncHeartbeatFile, receiptPath);

  const vaultBinding = await syncVaultBinding(vault);
  const completed = new Date(Date.now() - 10_000).toISOString();
  const receipt = {
    version: 3,
    vaultBinding,
    clientBinding: "a".repeat(64),
    heartbeatAt: new Date().toISOString(),
    state: "running",
    lastSuccessfulPull: { startedAt: completed, completedAt: completed },
  };
  await writeFile(receiptPath, JSON.stringify(receipt), "utf8");

  server = new McpServer({ name: "sync-status-fixture", version: "1" });
  await registerRuntimeTools(server, undefined, undefined, undefined, undefined, undefined);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "sync-status-fixture-client", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  async function status() {
    const reply = await client.callTool({ name: "obsidian_runtime_status", arguments: {} });
    assert.equal(Boolean(reply.isError), false);
    return JSON.parse(reply.content[0].text);
  }

  const writeCapabilities = (result) => result.capabilityManifest.capabilities
    .filter(({ id }) => /write|create|move|delete|patch/u.test(id))
    .map(({ id, state, available, reasonCode }) => ({ id, state, available, reasonCode }));

  for (const mode of ["live", "hybrid", "headless-readonly", "headless-guarded", "headless-filesystem"]) {
    config.obsidianRuntimeMode = mode;
    config.mcpWriteMode = mode === "headless-readonly" ? "readonly"
      : mode === "headless-guarded" ? "guarded" : "full";
    config.upstreamSyncHeartbeatFile = undefined;
    const baseline = await status();
    assert.equal("headlessRead" in baseline, false, mode);

    config.upstreamSyncHeartbeatFile = receiptPath;
    const configured = await status();
    if (mode.startsWith("headless-")) {
      assert.equal(configured.headlessRead.upstreamSync, "current", mode);
      assert.equal(configured.headlessRead.lastSuccessfulPullAt, completed);
      assert.deepEqual(Object.keys(configured.headlessRead).sort(),
        ["evidenceSource", "lagSecondsUpperBound", "lastSuccessfulPullAt", "upstreamSync"]);
    } else {
      assert.equal("headlessRead" in configured, false, mode);
    }
    assert.deepEqual(configured.writePolicy, baseline.writePolicy, mode);
    assert.deepEqual(writeCapabilities(configured), writeCapabilities(baseline), mode);
  }

  await writeFile(receiptPath, JSON.stringify({ ...receipt, vaultBinding: "0".repeat(64) }), "utf8");
  await assert.rejects(stat(path.join(isolatedStateDirectory, "optimike-mcp", "headless")), { code: "ENOENT" },
    "status in all five modes leaves filesystem write authority dormant without opt-in");
  const unknown = {
    upstreamSync: "unknown", lastSuccessfulPullAt: null, lagSecondsUpperBound: null, evidenceSource: "heartbeat-file",
  };
  assert.deepEqual((await status()).headlessRead, unknown, "reject a receipt bound elsewhere");

  const inside = path.join(vault, "sync-receipt.json");
  await writeFile(inside, JSON.stringify(receipt), "utf8");
  config.upstreamSyncHeartbeatFile = inside;
  assert.deepEqual((await status()).headlessRead, unknown, "reject a receipt inside the vault");

  config.upstreamSyncHeartbeatFile = receiptPath;
  await writeFile(receiptPath, JSON.stringify({ ...receipt, version: 2, state: "ok",
    lastSuccessfulPull: {
      startedAt: new Date(Date.now() - 240_000).toISOString(),
      completedAt: completed,
    },
  }), "utf8");
  const legacy = await status();
  assert.equal(legacy.headlessRead.upstreamSync, "lagging");
  assert.ok(legacy.headlessRead.lagSecondsUpperBound >= 240);
  await writeFile(receiptPath, JSON.stringify({ ...receipt, heartbeatAt: new Date(Date.now() + 60_000).toISOString() }), "utf8");
  assert.deepEqual((await status()).headlessRead, unknown, "reject a receipt from the future");
  console.log("PASS: optional headless Sync status, bound and redacted receipt, and unchanged write policy.");
} finally {
  await client?.close();
  await server?.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  if (logs) await rm(logs, { recursive: true, force: true, maxRetries: 3 });
}
