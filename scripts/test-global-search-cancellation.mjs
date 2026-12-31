import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpServer } from "@modelcontextprotocol/server";
import { SignJWT } from "jose";
import { fileURLToPath } from "node:url";

const host = "127.0.0.1";
const root = await mkdtemp(path.join(os.tmpdir(), "optimike-search-cancellation-"));
const vault = path.join(root, "vault");
await mkdir(vault);
const candidates = Array.from({ length: 1_200 }, (_, i) => ({
  filename: `Note-${String(i).padStart(4, "0")}.md`, matches: [], score: 0,
}));
const content = "synthetic needle";
for (const { filename } of candidates) await writeFile(path.join(vault, filename), content, "utf8");

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}
async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

const reservation = createServer();
const port = await listen(reservation);
await close(reservation);

const PARALLEL_READS = 8;
let run;
const rest = createServer((req, res) => {
  const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.url.startsWith("/search/simple/")) return json(candidates);
  const note = { content, stat: { ctime: 1700000000000, mtime: 1700000000000 } };
  // The first note is delivered. The others stay in flight, up to the parallel read limit.
  if (++run.reads === 1) return json(note);
  run.held.add(res);
  res.once("close", () => {
    run.held.delete(res);
    if (!res.writableFinished && !run.held.size) run.closed.resolve();
  });
  if (run.held.size === PARALLEL_READS) run.readStarted.resolve();
});
const restPort = await listen(rest);
after(async () => {
  await close(rest);
  await rm(root, { recursive: true, force: true });
});

const jwtKey = "fixture-only-key-for-local-search-cancellation";
Object.assign(process.env, {
  OBSIDIAN_RUNTIME_MODE: "live",
  OBSIDIAN_HEADLESS_SEARCH: "false",
  OBSIDIAN_HEADLESS_READ_PROVENANCE: "false",
  OBSIDIAN_VAULT: vault,
  OBSIDIAN_API_KEY: "fixture-only-rest-key",
  OBSIDIAN_BASE_URL: `http://${host}:${restPort}`,
  OBSIDIAN_ENABLE_CACHE: "false",
  MCP_WRITE_MODE: "readonly",
  MCP_PROTOCOL_MODE: "legacy",
  MCP_HTTP_HOST: host,
  MCP_HTTP_PORT: String(port),
  MCP_HTTP_PORT_RETRIES: "0",
  MCP_AUTH_MODE: "jwt",
  MCP_AUTH_SECRET_KEY: jwtKey,
  MCP_LOG_LEVEL: "error",
  LOGS_DIR: "logs/global-search-cancellation",
  NO_PROXY: "*",
});
const { ObsidianRestApiService } = await import("../dist/services/obsidianRestAPI/service.js");
const { registerObsidianGlobalSearchTool } = await import("../dist/mcp-server/tools/obsidianGlobalSearchTool/registration.js");
const { startHttpTransport } = await import("../dist/mcp-server/transports/httpTransport.js");
const api = new ObsidianRestApiService();
const context = { requestId: "search-cancellation", timestamp: new Date().toISOString() };
async function buildServer() {
  const server = new McpServer({ name: "search-cancellation-fixture", version: "1" });
  const register = server.registerTool.bind(server);
  const current = run;
  server.registerTool = (name, spec, handler) => register(name, spec, async (...args) => {
    try { return await handler(...args); }
    finally { current.settled.resolve(); }
  });
  await registerObsidianGlobalSearchTool(server, api, undefined);
  return server;
}
const call = { name: "obsidian_global_search", arguments: { query: "needle" } };
const token = await new SignJWT({ cid: "search-test", scp: ["vault:read"] })
  .setProtectedHeader({ alg: "HS256" }).setSubject("synthetic-operator")
  .setIssuedAt().setExpirationTime("5m").sign(new TextEncoder().encode(jwtKey));

function prepareSearch() {
  run = {
    reads: 0,
    held: new Set(),
    readStarted: Promise.withResolvers(),
    closed: Promise.withResolvers(),
    settled: Promise.withResolvers(),
  };
}

async function assertStopped(t, startedAt) {
  const watchdog = new AbortController();
  const closed = await Promise.race([
    run.closed.promise.then(() => true),
    delay(2_000, false, { signal: watchdog.signal }),
  ]);
  watchdog.abort();
  if (!closed) for (const res of run.held) res.destroy();
  await run.settled.promise;
  t.diagnostic(JSON.stringify({ restReadAborted: closed, restReads: run.reads, elapsedMs: Math.round(performance.now() - startedAt) }));
  assert.equal(closed, true, "the already dispatched REST reads should close after the client leaves");
  assert.equal(run.reads, 1 + PARALLEL_READS, "no new work should be dispatched");
}

test("MCP cancellation closes the in-flight REST read and stops the scan", { timeout: 8_000 }, async (t) => {
  prepareSearch();
  const server = await buildServer();
  const client = new Client({ name: "cancellation-fixture", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const controller = new AbortController();
    const cancelled = assert.rejects(client.callTool(call, { signal: controller.signal }));
    await run.readStarted.promise;
    const startedAt = performance.now();
    controller.abort();
    await cancelled;
    await assertStopped(t, startedAt);
  } finally {
    await client.close();
    await server.close();
  }
});

test("closing the HTTP POST closes the in-flight REST read without an MCP notification", { timeout: 8_000 }, async (t) => {
  prepareSearch();
  const mcp = await buildServer();
  const http = await startHttpTransport(async () => mcp, context);
  const url = `http://${host}:${port}/mcp`;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-03-26",
  };
  function rpc(method, params, id) { return JSON.stringify({ jsonrpc: "2.0", method, params, id }); }
  try {
    const init = await fetch(url, { method: "POST", headers, body: rpc("initialize", {
      protocolVersion: "2025-03-26", clientInfo: { name: "fixture", version: "1" }, capabilities: {},
    }, 1) });
    assert.equal(init.status, 200);
    await init.text();
    headers["mcp-session-id"] = init.headers.get("mcp-session-id");
    assert.ok(headers["mcp-session-id"]);
    const initialized = await fetch(url, { method: "POST", headers, body: rpc("notifications/initialized", {}) });
    assert.equal(initialized.status, 202);
    const pending = request(url, { method: "POST", headers });
    pending.on("error", () => {});
    pending.end(rpc("tools/call", call, 2));
    try {
      await run.readStarted.promise;
      const startedAt = performance.now();
      pending.destroy();
      await assertStopped(t, startedAt);
    } finally {
      pending.destroy();
    }
  } finally {
    await close(http);
    await mcp.close();
  }
});

test("the stdio proxy relays MCP cancellation to the backend without replaying the search", { timeout: 12_000 }, async (t) => {
  prepareSearch();
  const mcp = await buildServer();
  const http = await startHttpTransport(async () => mcp, context);
  const proxy = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/stdio-proxy.js", import.meta.url)), "--tool-profile", "full"],
    cwd: vault,
    stderr: "ignore",
    env: {
      ...isolatedStateEnv(),
      TMP: os.tmpdir(), TEMP: os.tmpdir(),
      OBSIDIAN_RUNTIME_MODE: "headless-readonly",
      OBSIDIAN_VAULT: vault,
      OBSIDIAN_ENABLE_CACHE: "false",
      SEMANTIC_SEARCH_PREWARM: "false",
      MCP_WRITE_MODE: "readonly",
      MCP_PROTOCOL_MODE: "legacy",
      MCP_HTTP_HOST: host,
      MCP_HTTP_PORT: String(port),
      MCP_AUTH_MODE: "jwt",
      MCP_AUTH_SECRET_KEY: jwtKey,
      MCP_BACKEND_BEARER_TOKEN: token,
      MCP_PROXY_REQUIRE_EXISTING_BACKEND: "true",
      MCP_PROXY_START_TIMEOUT_MS: "5000",
      MCP_LOG_LEVEL: "error",
      LOGS_DIR: "logs/global-search-proxy-cancellation",
    },
  });
  const client = new Client({ name: "proxy-search-fixture", version: "1" });
  try {
    await client.connect(proxy);
    const controller = new AbortController();
    const cancelled = assert.rejects(client.callTool(call, { signal: controller.signal }));
    await run.readStarted.promise;
    const startedAt = performance.now();
    controller.abort();
    await cancelled;
    await assertStopped(t, startedAt);
  } finally {
    await client.close();
    await close(http);
    await mcp.close();
  }
});
