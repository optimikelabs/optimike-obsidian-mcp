#!/usr/bin/env node

import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SignJWT } from "jose";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jwtSecret =
  "headless-multiclient-test-secret-must-be-at-least-32-characters";
const receiptIdentity = {
  version: 3, clientBinding: createHash("sha256").update("synthetic-http-sync-client").digest("hex"),
};
const newestMarkdownMtime = 1_700_000_001;
const conflictNote = "Projects/Pilot (Conflicted copy FixtureDevice 202501010800).md";
const additionalConflicts = Array.from({ length: 101 }, (_, index) =>
  `Fixture ${index} (Conflicted copy FixtureDevice 202501010800).md`);
const nearMatch = "Projects/Pilot (Conflicted copy FixtureDevice sometime).md";

async function hashDirectory(root) {
  const hash = createHash("sha256");
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      const relative = path.relative(root, candidate).replaceAll("\\", "/");
      hash.update(entry.isDirectory() ? `d:${relative}\n` : `f:${relative}\n`);
      if (entry.isDirectory()) await walk(candidate);
      else hash.update(await readFile(candidate));
    }
  }
  await walk(root);
  return hash.digest("hex");
}

async function readAllLogs(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const chunks = [];
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) chunks.push(await readAllLogs(candidate));
    else chunks.push(await readFile(candidate, "utf8").catch(() => ""));
  }
  return chunks.join("\n");
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function signToken(clientId) {
  return new SignJWT({ cid: clientId, scp: ["vault:read"] })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("https://headless-pilot.optimike.test")
    .setSubject(clientId)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(new TextEncoder().encode(jwtSecret));
}

function parseProtocolPayload(text, contentType, expectedId) {
  if (contentType.includes("application/json")) return JSON.parse(text);
  const candidates = [];
  for (const block of text.split(/\r?\n\r?\n/u)) {
    const data = block
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      candidates.push(JSON.parse(data));
    } catch {
      // Ignore keepalive and non-JSON events.
    }
  }
  return (
    candidates.find((candidate) => candidate?.id === expectedId) ??
    candidates[0] ??
    null
  );
}

async function protocolRequest({
  baseUrl,
  token,
  body,
  sessionId,
  requestBody,
}) {
  // This broad multiclient runtime test exercises the complete headless surface.
  // The unqualified /mcp standard default is covered by profile-route tests.
  const response = await fetch(new URL("/mcp/full", baseUrl), {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: requestBody ?? JSON.stringify(body),
    ...(requestBody ? { duplex: "half" } : {}),
  });
  const text = await response.text();
  const payload = text
    ? parseProtocolPayload(
        text,
        response.headers.get("content-type") ?? "",
        body?.id,
      )
    : null;
  return { response, payload, text };
}

async function initializeClient(baseUrl, token, name, id) {
  const initialized = await protocolRequest({
    baseUrl,
    token,
    body: {
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name, version: "0" },
      },
    },
  });
  assert.equal(initialized.response.status, 200, initialized.text);
  assert.equal(
    initialized.payload?.result?.serverInfo?.name !== undefined,
    true,
  );
  const sessionId = initialized.response.headers.get("mcp-session-id");
  assert.ok(sessionId, `${name} did not receive an MCP session id`);

  const notification = await protocolRequest({
    baseUrl,
    token,
    sessionId,
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.ok(
    [200, 202, 204].includes(notification.response.status),
    `${name} initialization notification failed: ${notification.response.status} ${notification.text}`,
  );
  return { token, sessionId, nextId: id + 100 };
}

async function call(client, baseUrl, method, params = {}) {
  const id = client.nextId++;
  const result = await protocolRequest({
    baseUrl,
    token: client.token,
    sessionId: client.sessionId,
    body: { jsonrpc: "2.0", id, method, params },
  });
  assert.equal(
    result.response.status,
    200,
    `${method} failed: ${result.response.status} ${result.text}`,
  );
  assert.equal(
    result.payload?.error,
    undefined,
    `${method} returned a JSON-RPC error: ${result.text}`,
  );
  return result.payload;
}

async function callTool(client, baseUrl, name, args = {}) {
  return call(client, baseUrl, "tools/call", {
    name,
    arguments: args,
  });
}

function toolText(payload) {
  return (
    payload?.result?.content
      ?.map((item) => (item?.type === "text" ? item.text : ""))
      .join("\n") ?? ""
  );
}

function assertToolIncludes(payload, expected, label) {
  const text = toolText(payload);
  assert.ok(
    text.includes(expected),
    `${label} did not include ${JSON.stringify(expected)}: ${text}`,
  );
}

async function createPilotVault(sandbox) {
  const vaultPath = path.join(sandbox, "pilot-vault");
  await mkdir(path.join(vaultPath, ".obsidian"), { recursive: true });
  await mkdir(path.join(vaultPath, "Projects"), { recursive: true });
  await writeFile(
    path.join(vaultPath, "Projects", "Pilot.md"),
    [
      "---",
      "type: pilot",
      "status: active",
      "---",
      "",
      "# Headless multi-client pilot",
      "",
      "Search marker: multiclient-headless-proof.",
      "- [ ] Verify concurrent agents #pilot",
      "- [x] Create a disposable vault",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(vaultPath, "Reference.md"),
    [
      "---",
      "type: reference",
      "---",
      "",
      "A second file proves list and Bases queries.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(vaultPath, "Pilot.base"),
    [
      "properties:",
      "  file.name:",
      "    displayName: Name",
      "  type:",
      "    displayName: Type",
      "filters:",
      "  and:",
      "    - 'file.ext == \"md\"'",
      "views:",
      "  - type: table",
      "    name: Pilot",
      "    order:",
      "      - file.name",
      "      - type",
      "",
    ].join("\n"),
    "utf8",
  );
  for (const file of [conflictNote, nearMatch, ...additionalConflicts]) {
    await writeFile(path.join(vaultPath, file), "Conflict-name fixture");
  }
  for (const [file, mtime] of [
    [conflictNote, newestMarkdownMtime - 2],
    [nearMatch, newestMarkdownMtime - 2],
    ...additionalConflicts.map(relative => [relative, newestMarkdownMtime - 2]),
    ["Reference.md", newestMarkdownMtime - 1],
    ["Projects/Pilot.md", newestMarkdownMtime],
    ["Pilot.base", newestMarkdownMtime + 1],
  ]) {
    await utimes(path.join(vaultPath, file), mtime, mtime);
  }
  return vaultPath;
}

async function waitForEndpoint(url, expectedStatus, child, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `headless backend exited with ${child.exitCode}: ${child.stderrText}`,
      );
    }
    try {
      const response = await fetch(url);
      lastStatus = response.status;
      if (response.status === expectedStatus) return response;
    } catch {
      // Backend or filesystem cache is still starting.
    }
    await sleep(75);
  }
  throw new Error(
    `timed out waiting for ${url} to return ${expectedStatus}; last status=${lastStatus}`,
  );
}

async function startBackend(sandbox, vaultPath, overrides = {}) {
  const port = await unusedPort();
  const logDir = path.join(
    process.cwd(),
    ".tmp",
    `headless-multiclient-${port}`,
  );
  const cachePath = path.join(sandbox, "cache", "shared-cache.sqlite");
  await mkdir(logDir, { recursive: true });
  await mkdir(path.dirname(cachePath), { recursive: true });

  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      OBSIDIAN_RUNTIME_MODE: "headless-readonly",
      OBSIDIAN_VAULT: vaultPath,
      OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(sandbox, "sync-heartbeat.json"),
      OBSIDIAN_SHARED_CACHE_DB_PATH: cachePath,
      OBSIDIAN_ENABLE_CACHE: "true",
      MCP_WRITE_MODE: "readonly",
      SEMANTIC_SEARCH_PREWARM: "false",
      MCP_TRANSPORT_TYPE: "http",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_PORT: String(port),
      MCP_HTTP_PORT_RETRIES: "0",
      MCP_LOG_LEVEL: "info",
      LOGS_DIR: logDir,
      MCP_AUTH_MODE: "jwt",
      MCP_AUTH_SECRET_KEY: jwtSecret,
      MCP_ALLOWED_ORIGINS: "",
      MCP_HTTP_LOOPBACK_POLICY: "shared",
      MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: "1000",
      MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "1000",
      MCP_HTTP_PREAUTH_RATE_LIMIT_MAX_KEYS: "100",
      MCP_HTTP_IDENTITY_RATE_LIMIT_MAX_KEYS: "100",
      MCP_HTTP_MAX_IN_FLIGHT: "8",
      MCP_HTTP_MAX_IN_FLIGHT_PER_IDENTITY: "4",
      MCP_HTTP_EXPENSIVE_MAX_IN_FLIGHT: "4",
      MCP_HTTP_EXPENSIVE_MAX_IN_FLIGHT_PER_IDENTITY: "2",
      MCP_HTTP_MUTATION_MAX_IN_FLIGHT: "2",
      MCP_HTTP_MUTATION_MAX_IN_FLIGHT_PER_IDENTITY: "1",
      MCP_HTTP_MAX_QUEUED: "8",
      MCP_HTTP_MAX_QUEUED_PER_IDENTITY: "4",
      MCP_OBSERVABILITY_STALE_AFTER_MS: "60000",
      ...overrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderrText = "";
  child.stdoutText = "";
  child.stdout?.on("data", (chunk) => {
    child.stdoutText += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    child.stderrText += String(chunk);
  });

  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const instance = { baseUrl, child, logDir };
  try {
    await waitForEndpoint(new URL("/healthz", baseUrl), 200, child);
    await waitForEndpoint(new URL("/readyz", baseUrl), 200, child);
    return instance;
  } catch (error) {
    await stopBackend(instance);
    throw error;
  }
}

async function waitForReadiness(baseUrl, matches) {
  const deadline = Date.now() + 8000;
  let snapshot;
  do {
    const response = await fetch(new URL("/readyz", baseUrl));
    assert.equal(response.status, 200);
    snapshot = await response.json();
    if (matches(snapshot)) return snapshot;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.fail(`Readiness did not settle: ${JSON.stringify(snapshot)}`);
}

async function stopBackend(instance) {
  if (instance.child.exitCode === null) instance.child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => {
      if (instance.child.exitCode !== null) return resolve();
      instance.child.once("exit", resolve);
    }),
    sleep(3000),
  ]);
  if (instance.child.exitCode === null) instance.child.kill("SIGKILL");
  await rm(instance.logDir, { recursive: true, force: true });
}

async function status(baseUrl, token) {
  const response = await fetch(new URL("/statusz", baseUrl), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status !== 200) {
    throw new Error(
      `/statusz failed with ${response.status}: ${await response.text()}`,
    );
  }
  return response.json();
}

async function proveConcurrentClients(baseUrl, clientA, clientB, monitorToken) {
  const before = await status(baseUrl, monitorToken);
  const bodyA = {
    jsonrpc: "2.0",
    id: clientA.nextId++,
    method: "tools/list",
    params: {},
  };
  const bodyB = {
    jsonrpc: "2.0",
    id: clientB.nextId++,
    method: "tools/list",
    params: {},
  };
  const [resultA, resultB] = await Promise.all([
    protocolRequest({
      baseUrl,
      token: clientA.token,
      sessionId: clientA.sessionId,
      body: bodyA,
    }),
    protocolRequest({
      baseUrl,
      token: clientB.token,
      sessionId: clientB.sessionId,
      body: bodyB,
    }),
  ]);
  assert.equal(resultA.response.status, 200, resultA.text);
  assert.equal(resultB.response.status, 200, resultB.text);
  assert.ok(Array.isArray(resultA.payload?.result?.tools));
  assert.ok(Array.isArray(resultB.payload?.result?.tools));
  const after = await status(baseUrl, monitorToken);
  assert.ok(
    after.controls?.admission?.admitted >=
      before.controls?.admission?.admitted + 2,
    `parallel requests from the two authenticated clients were not both admitted: ${JSON.stringify(
      {
        before: before.controls?.admission,
        after: after.controls?.admission,
      },
    )}`,
  );
}

const sandbox = await mkdtemp(
  path.join(os.tmpdir(), "optimike-headless-multiclient-pilot-"),
);
let backend;
try {
  const vaultPath = await createPilotVault(sandbox);
  const vaultHashBefore = await hashDirectory(vaultPath);
  backend = await startBackend(sandbox, vaultPath);
  const tokenA = await signToken("headless-client-a");
  const tokenB = await signToken("headless-client-b");
  const monitorToken = await signToken("headless-monitor");
  const [clientA, clientB] = await Promise.all([
    initializeClient(backend.baseUrl, tokenA, "headless-client-a", 1),
    initializeClient(backend.baseUrl, tokenB, "headless-client-b", 2),
  ]);

  const readiness = await fetch(new URL("/readyz", backend.baseUrl));
  assert.equal(readiness.status, 200);
  const readinessBody = await readiness.json();
  assert.equal(readinessBody.ready, true);
  assert.equal(readinessBody.state, "ready");
  assert.equal(readinessBody.provenance.source, "filesystem");
  assert.equal(readinessBody.provenance.readSource, "filesystem");
  assert.equal(readinessBody.provenance.freshnessScope, "local-cache");
  assert.equal(readinessBody.provenance.upstreamSync, "unknown");
  assert.equal(readinessBody.provenance.lastSuccessfulPullAt, null);
  assert.equal(readinessBody.provenance.evidenceSource, "heartbeat-file");
  assert.equal(JSON.stringify(readinessBody).includes(conflictNote), false);
  assert.equal(readinessBody.capabilities.liveObsidianReads, false);
  assert.equal(readinessBody.capabilities.filesystemReads, true);
  assert.equal(readinessBody.capabilities.mutations, false);

  const statusBody = await status(backend.baseUrl, monitorToken);
  assert.equal(statusBody.state, "ready");
  assert.equal(statusBody.runtimeMode, "headless-readonly");
  assert.equal(statusBody.provenance.source, "filesystem");
  assert.equal(statusBody.provenance.upstreamSync, "unknown");
  assert.equal(statusBody.syncConflictFiles.length, 100);
  assert.equal(statusBody.syncConflictCount, 102);
  assert.ok(statusBody.syncConflictFiles.every(name => name === conflictNote || additionalConflicts.includes(name)));
  assert.equal(statusBody.capabilities.mutations, false);
  const serializedStatus = JSON.stringify(statusBody);
  for (const secret of [tokenA, tokenB, monitorToken, jwtSecret, vaultPath]) {
    assert.equal(
      serializedStatus.includes(secret),
      false,
      "authenticated status leaked a token, secret or physical vault path",
    );
  }

  const listedTools = await call(clientA, backend.baseUrl, "tools/list");
  const toolNames = (listedTools.result?.tools ?? []).map((tool) => tool.name);
  const expectedReadTools = [
    "obsidian_list_notes",
    "obsidian_read_note",
    "obsidian_global_search",
    "list_all_tasks",
    "query_tasks",
    "bases_list",
    "bases_get_schema",
    "bases_query",
    "obsidian_runtime_status",
  ];
  for (const name of expectedReadTools) {
    assert.ok(toolNames.includes(name), `missing read tool ${name}`);
  }
  const listedResources = await call(
    clientA,
    backend.baseUrl,
    "resources/list",
  );
  const routingResource = (listedResources.result?.resources ?? []).find(
    (resource) => resource.uri === "optimike://guides/tool-routing",
  );
  assert.equal(routingResource?.mimeType, "text/markdown");
  const readRoutingResource = await call(
    clientB,
    backend.baseUrl,
    "resources/read",
    { uri: "optimike://guides/tool-routing" },
  );
  const routingText = (readRoutingResource.result?.contents ?? [])
    .map((content) => content.text ?? "")
    .join("\n");
  assert.match(routingText, /obsidian_note_replace_plan/u);
  assert.match(routingText, /obsidian_frontmatter_patch_plan/u);
  assert.match(routingText, /bases_formula_patch_plan/u);
  const forbiddenWriteTools = [
    "obsidian_update_note",
    "obsidian_search_replace",
    "obsidian_delete_note",
    "obsidian_manage_frontmatter",
    "obsidian_manage_tags",
    "obsidian_move_note",
    "obsidian_batch_frontmatter",
    "obsidian_admin_filesystem",
    "obsidian_manage_canvas",
    "bases_create",
    "bases_upsert_config",
    "bases_upsert_rows",
  ];
  for (const name of forbiddenWriteTools) {
    assert.equal(
      toolNames.includes(name),
      false,
      `headless-readonly exposed write tool ${name}`,
    );
  }
  // Operon keeps a stable cross-mode registry so clients can inspect one
  // contract, but its mutation handlers require the live Desktop Bridge. Prove
  // that the headless-readonly pilot cannot use that advertised surface.
  const deniedOperonWrite = await callTool(
    clientA,
    backend.baseUrl,
    "operon_create_task",
    {
      idempotencyKey: "headless-write-denial-proof",
      dryRun: false,
      task: {
        source: "inline",
        description: "This must never be created",
        targetPath: "Projects/Pilot.md",
      },
    },
  );
  assert.equal(deniedOperonWrite.result?.isError, true);
  const operonDenial = JSON.parse(toolText(deniedOperonWrite));
  assert.equal(operonDenial.ok, false);
  assert.equal(operonDenial.error?.code, "SERVICE_UNAVAILABLE");
  assert.equal(
    operonDenial.error?.message,
    "The service is temporarily unavailable. Retry later.",
  );
  assert.match(
    operonDenial.error?.details?.requestId ?? "",
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
  );

  const pullAt = new Date().toISOString();
  await writeFile(path.join(sandbox, "sync-heartbeat.json"), JSON.stringify({
    ...receiptIdentity, vaultBinding: await syncVaultBinding(vaultPath), heartbeatAt: pullAt, state: "ok",
    lastSuccessfulPull: { startedAt: pullAt, completedAt: pullAt },
  }));
  const currentReadiness = await waitForReadiness(backend.baseUrl,
    snapshot => snapshot.provenance.lastSuccessfulPullAt === pullAt);
  assert.equal(currentReadiness.provenance.upstreamSync, "current");
  assert.equal((await status(backend.baseUrl, monitorToken)).provenance.lastSuccessfulPullAt, pullAt);
  const runtime = await callTool(
    clientB,
    backend.baseUrl,
    "obsidian_runtime_status",
  );
  assertToolIncludes(runtime, "headless-readonly", "runtime status");
  const runtimeStatus = JSON.parse(toolText(runtime));
  const { lastSuccessfulRefreshStartedAt, lagSecondsUpperBound, ...headlessRead } = runtimeStatus.headlessRead;
  assert.ok(Number.isInteger(lagSecondsUpperBound) && lagSecondsUpperBound >= 0);
  assert.deepEqual(headlessRead, {
    source: "filesystem",
    upstreamSync: "current",
    lastSuccessfulPullAt: pullAt,
    evidenceSource: "heartbeat-file",
    syncConflictFiles: statusBody.syncConflictFiles,
    syncConflictCount: 102,
    refreshOrigin: "process-refresh",
    refreshing: false,
    newestFileMtimeMs: newestMarkdownMtime * 1000,
  });
  assert.ok(runtimeStatus.sharedCache.lastRefreshAt > 0);
  assert.ok(lastSuccessfulRefreshStartedAt > 0);
  assert.ok(lastSuccessfulRefreshStartedAt <= runtimeStatus.sharedCache.lastRefreshAt);

  const notes = await callTool(
    clientA,
    backend.baseUrl,
    "obsidian_list_notes",
    { dirPath: "/", responseMode: "compact" },
  );
  assertToolIncludes(notes, "Projects/Pilot.md", "list notes");

  const note = await callTool(clientB, backend.baseUrl, "obsidian_read_note", {
    filePath: "Projects/Pilot.md",
    format: "markdown",
  });
  assertToolIncludes(note, "Headless multi-client pilot", "read note");

  const search = await callTool(
    clientA,
    backend.baseUrl,
    "obsidian_global_search",
    {
      query: "multiclient-headless-proof",
      page: 1,
      pageSize: 10,
      maxMatchesPerFile: 3,
      responseMode: "compact",
    },
  );
  assertToolIncludes(search, "Projects/Pilot.md", "global search");
  for (const result of [notes, note, search]) {
    const { lagSecondsUpperBound: lag, ...provenance } = JSON.parse(toolText(result)).provenance;
    assert.ok(Number.isInteger(lag) && lag >= 0);
    assert.deepEqual(provenance, {
      source: readinessBody.provenance.readSource,
      upstreamSync: "current",
      lastSuccessfulPullAt: pullAt,
      evidenceSource: "heartbeat-file",
      lastRefreshAt: runtimeStatus.sharedCache.lastRefreshAt,
      lastSuccessfulRefreshStartedAt,
      refreshOrigin: "process-refresh",
    });
  }

  const tasks = await callTool(clientB, backend.baseUrl, "list_all_tasks", {
    path: "/",
    responseFormat: "json",
    responseMode: "compact",
  });
  assertToolIncludes(tasks, "Verify concurrent agents", "list tasks");

  const queriedTasks = await callTool(clientA, backend.baseUrl, "query_tasks", {
    path: "/",
    query: "not done",
    responseFormat: "json",
    responseMode: "compact",
  });
  assertToolIncludes(queriedTasks, "Verify concurrent agents", "query tasks");

  const bases = await callTool(clientB, backend.baseUrl, "bases_list");
  assertToolIncludes(bases, "Pilot.base", "Bases list");
  assertToolIncludes(bases, "local-fallback", "Bases list provenance");

  const schema = await callTool(clientA, backend.baseUrl, "bases_get_schema", {
    base_id: "Pilot.base",
  });
  assertToolIncludes(schema, "file.name", "Bases schema");

  const baseQuery = await callTool(clientB, backend.baseUrl, "bases_query", {
    base_id: "Pilot.base",
    property_only: true,
    filter: { type: "pilot" },
    sort: [{ prop: "file.name", dir: "asc" }],
    limit: 10,
    page: 1,
  });
  assertToolIncludes(baseQuery, "Projects/Pilot.md", "Bases query");

  for (const [tool, result] of [
    ["bases_query", baseQuery], ["bases_list", bases], ["bases_get_schema", schema],
    ["list_all_tasks", tasks], ["query_tasks", queriedTasks],
  ]) {
    const { source, provenance } = JSON.parse(toolText(result));
    assert.equal(provenance?.source, source === "local-fallback" ? source : "filesystem", tool);
    assert.equal(provenance.upstreamSync, "current", tool);
    assert.equal(provenance.lastSuccessfulPullAt, pullAt);
    assert.equal(provenance.evidenceSource, "heartbeat-file");
    assert.ok(Number.isInteger(provenance.lagSecondsUpperBound));
  }
  assert.equal(JSON.parse(toolText(baseQuery)).source, "local-fallback");
  const nativeView = await callTool(clientB, backend.baseUrl, "bases_query", {
    base_id: "Pilot.base", view: "Pilot",
  });
  assert.equal(nativeView.result?.isError, true);
  const refused = JSON.parse(toolText(nativeView));
  assert.equal(refused.error.details.reasonCode, "base_query_requires_obsidian");
  assert.equal(refused.provenance.lastSuccessfulPullAt, pullAt);

  const markdownTasks = await callTool(clientA, backend.baseUrl, "list_all_tasks", {
    path: "/", responseFormat: "markdown",
  });
  assertToolIncludes(markdownTasks, "Verify concurrent agents", "Markdown tasks");
  assert.equal(markdownTasks.result._meta["optimike/provenance"].lastSuccessfulPullAt, pullAt);

  const semantic = await callTool(clientB, backend.baseUrl, "smart_semantic_search", {
    query: "multiclient-headless-proof", hybrid: true,
  });
  assert.equal(semantic.result?.isError, false, toolText(semantic));
  const semanticPayload = JSON.parse(toolText(semantic));
  assert.equal(semanticPayload.provenance.mode, "lexical");
  assert.equal(semanticPayload.provenance.lastSuccessfulPullAt, pullAt);

  await proveConcurrentClients(backend.baseUrl, clientA, clientB, monitorToken);

  assert.equal(
    await hashDirectory(vaultPath),
    vaultHashBefore,
    "headless-readonly pilot changed the disposable vault",
  );
  assert.equal(readinessBody.capabilities.mutationsReason, "runtime_readonly");
  const guardedOverrides = {
    OBSIDIAN_RUNTIME_MODE: "headless-guarded",
    MCP_WRITE_MODE: "guarded",
    MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "false",
    OBSIDIAN_SYNC_CURRENT_SECONDS: "180",
    OBSIDIAN_SYNC_STALL_SECONDS: "60",
    OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "20",
    TZ: "UTC",
    OPTIMIKE_VAULT_TIMEZONE: "UTC",
  };
  const guardedSandbox = path.join(sandbox, "guarded");
  const heartbeat = path.join(guardedSandbox, "sync-heartbeat.json");
  const guarded = await startBackend(guardedSandbox, vaultPath, guardedOverrides);
  const probe = async (instance, reason, createReason = reason ?? null, syncState, pullAt) => {
    const ready = await waitForReadiness(instance.baseUrl, snapshot =>
      snapshot.capabilities.mutationFamilies?.noteCreate.reason === (createReason ?? undefined) &&
      (!syncState || snapshot.provenance.upstreamSync === syncState) &&
      (pullAt === undefined || snapshot.provenance.lastSuccessfulPullAt === pullAt));
    for (const { capabilities, dependencies, provenance } of [ready, await status(instance.baseUrl, monitorToken)]) {
      assert.equal(dependencies.obsidianDesktop.required, false);
      assert.equal(dependencies.obsidianDesktop.available, false);
      assert.equal(capabilities.mutations, reason === undefined);
      assert.equal(capabilities.mutationsReason, reason);
      assert.equal(capabilities.temporarilyUnavailable.includes("mutations"), reason !== undefined);
      assert.deepEqual(capabilities.mutationFamilies, {
        noteCreate: createReason ? { available: false, reason: createReason } : { available: true },
        notePatch: reason ? { available: false, reason } : { available: true },
      });
      if (syncState) assert.equal(provenance.upstreamSync, syncState);
      if (pullAt !== undefined) assert.equal(provenance.lastSuccessfulPullAt, pullAt);
    }
    return ready;
  };
  const probeSyncRefusal = (instance, reason, syncState, pullAt) =>
    probe(instance, process.platform === "win32" ? "headless_atomic_exchange_unavailable" : reason,
      reason, syncState, pullAt);
  const fdm = path.join(vaultPath, ".obsidian", "plugins", "frontmatter-date-manager");
  const vaultBinding = await syncVaultBinding(vaultPath);
  const receipt = async (filename, age, state = "ok", heartbeatAge = 0, identity = receiptIdentity) => {
    const now = Date.now();
    const at = seconds => new Date(now - seconds * 1000).toISOString();
    const pull = at(age);
    await writeFile(filename, JSON.stringify({
      ...identity, vaultBinding, heartbeatAt: at(heartbeatAge), state,
      lastSuccessfulPull: { startedAt: pull, completedAt: pull },
    }));
    return pull;
  };
  const rejectedCreation = async (instance, writer, name, readinessReason, refusal, syncState, pullAt) => {
    const ready = await probeSyncRefusal(instance, readinessReason, syncState, pullAt);
    const target = `${name}.md`;
    const plan = await callTool(writer, instance.baseUrl, "obsidian_note_create_plan", {
      path: target, content: "Rejected create fixture.\n", idempotencyKey: name,
    });
    const result = plan.result?.isError ? plan : await callTool(writer, instance.baseUrl, "obsidian_note_create_apply", {
      planRef: JSON.parse(toolText(plan)).planRef, idempotencyKey: name,
    });
    await assert.rejects(readFile(path.join(vaultPath, target)), { code: "ENOENT" },
      `${readinessReason} prevented publishing ${target}`);
    assert.equal(result.result?.isError, true, toolText(result));
    const { error } = JSON.parse(toolText(result));
    assert.equal(error.details.reasonCode, "upstream_sync_write_blocked");
    assert.equal(error.details.syncWriteRefusal, refusal);
    return ready;
  };
  try {
    await probe(guarded, "date_policy_unavailable");
    await mkdir(fdm, { recursive: true });
    await writeFile(path.join(vaultPath, ".obsidian", "community-plugins.json"), '["frontmatter-date-manager"]');
    await writeFile(path.join(fdm, "data.json"), JSON.stringify({
      enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at",
      headerUpdated: "updated_at", dateFormat: "yyyy-MM-dd'T'HH:mm:ss",
      filterRules: "", timezone: "UTC",
    }));
    await probeSyncRefusal(guarded, "sync_evidence_unavailable", "unknown");
    const writer = await initializeClient(guarded.baseUrl, tokenA, "headless-write-readiness", 3);
    const assertToolSync = async (state, pull, minAge) => {
      for (const [name, args] of [
        ["bases_query", { base_id: "Pilot.base", property_only: true, filter: { type: "pilot" } }],
        ["list_all_tasks", { path: "/", responseFormat: "json", responseMode: "compact" }],
      ]) {
        const result = await callTool(writer, guarded.baseUrl, name, args);
        assert.equal(result.result?.isError, false, toolText(result));
        const { provenance } = JSON.parse(toolText(result));
        assert.equal(provenance.upstreamSync, state, name);
        assert.equal(provenance.lastSuccessfulPullAt, pull, name);
        assert.equal(provenance.evidenceSource, "heartbeat-file", name);
        if (minAge === null) assert.equal(provenance.lagSecondsUpperBound, null, name);
        else assert.ok(provenance.lagSecondsUpperBound >= minAge, name);
      }
    };

    await assertToolSync("unknown", null, null);
    await assertToolSync("lagging", await receipt(heartbeat, 300), 300);
    await probeSyncRefusal(guarded, "sync_stale", "lagging");
    // The write-age limit can be stricter than the read-freshness window.
    await receipt(heartbeat, 40);
    const staleReady = await rejectedCreation(guarded, writer, "stale-create", "sync_stale", "pull_too_old", "current");
    if (process.platform === "win32") {
      const target = path.join(vaultPath, "Reference.md");
      const original = await readFile(target, "utf8");
      const refusedPatch = await callTool(writer, guarded.baseUrl, "obsidian_text_patch_plan", {
        path: "Reference.md", operations: [{ op: "append_body", text: "Stale patch fixture.\n" }],
        idempotencyKey: "stale-patch",
      });
      assert.equal(refusedPatch.result?.isError, true, toolText(refusedPatch));
      assert.equal(JSON.parse(toolText(refusedPatch)).error.details.reasonCode,
        staleReady.capabilities.mutationFamilies.notePatch.reason);
      assert.equal(await readFile(target, "utf8"), original);
    }
    await assertToolSync("stalled", await receipt(heartbeat, 75, "ok", 70), 75);
    await rejectedCreation(guarded, writer, "stalled-create", "sync_stalled", "stalled", "stalled");
    await assertToolSync("error", await receipt(heartbeat, 1, "error"), 1);
    await rejectedCreation(guarded, writer, "error-create", "sync_error", "error", "error");

    await receipt(heartbeat, 1, "running");
    await rejectedCreation(guarded, writer, "running-create", "sync_running", "running", "current");
    const legacyPull = await receipt(heartbeat, 1, "ok", 0, { version: 2 });
    await assertToolSync("current", legacyPull, 1);
    await rejectedCreation(guarded, writer, "legacy-create", "sync_evidence_unavailable", "evidence_unavailable", "unknown");

    const freshPull = await receipt(heartbeat, 1);
    const freshReady = await waitForReadiness(guarded.baseUrl,
      snapshot => snapshot.provenance.lastSuccessfulPullAt === freshPull);
    const patchReason = freshReady.capabilities.mutationsReason;
    assert.ok(patchReason === undefined || patchReason === "headless_atomic_exchange_unavailable");
    await probe(guarded, patchReason, null, "current");

    const beforePatch = await readFile(path.join(vaultPath, "Reference.md"), "utf8");
    const patchPlan = await callTool(writer, guarded.baseUrl, "obsidian_text_patch_plan", {
      path: "Reference.md", operations: [{ op: "append_body", text: "Readiness patch fixture.\n" }],
      idempotencyKey: "readiness-patch",
    });
    if (patchPlan.result?.isError) {
      const { error } = JSON.parse(toolText(patchPlan));
      assert.equal(error.details.reasonCode, "headless_atomic_exchange_unavailable");
      assert.equal(freshReady.capabilities.mutationFamilies.notePatch.available, false);
      assert.equal(freshReady.capabilities.mutations, false);
      assert.equal(await readFile(path.join(vaultPath, "Reference.md"), "utf8"), beforePatch);
    } else {
      assert.equal(freshReady.capabilities.mutationFamilies.notePatch.available, true);
      const patch = await callTool(writer, guarded.baseUrl, "obsidian_text_patch_apply", {
        planRef: JSON.parse(toolText(patchPlan)).planRef, idempotencyKey: "readiness-patch",
        completionMode: "verified",
      });
      assert.equal(patch.result?.isError, false, toolText(patch));
      assert.equal(JSON.parse(toolText(patch)).outcome, "committed");
      assert.match(await readFile(path.join(vaultPath, "Reference.md"), "utf8"), /Readiness patch fixture/u);
    }
    const relative = "Readiness-write.md";
    const idempotencyKey = "readiness-write";
    const planned = await callTool(writer, guarded.baseUrl, "obsidian_note_create_plan", {
      path: relative, content: "Synthetic write readiness.\n", idempotencyKey,
    });
    assert.equal(planned.result?.isError, false, toolText(planned));
    const { planRef } = JSON.parse(toolText(planned));
    const applied = await callTool(writer, guarded.baseUrl, "obsidian_note_create_apply", { planRef, idempotencyKey });
    assert.equal(applied.result?.isError, false, toolText(applied));
    const write = JSON.parse(toolText(applied));
    assert.equal(write.outcome, "committed");
    assert.equal(write.postflight.status ?? write.postflight, "verified");
    assert.equal(write.provenance.upstreamSync, "current");
    assert.equal(write.provenance.evidenceSource, "heartbeat-file");
    assert.match(await readFile(path.join(vaultPath, relative), "utf8"), /Synthetic write readiness/u);
    const validPolicy = await readFile(path.join(fdm, "data.json"), "utf8");
    await writeFile(path.join(fdm, "data.json"), "{}");
    await probe(guarded, "date_policy_unavailable");
    await writeFile(path.join(fdm, "data.json"), validPolicy);
  } finally {
    await stopBackend(guarded);
  }
  // One server uses the default write age. The other points at a receipt
  // inside the vault. Both exercise the real governed create admission.
  for (const insideVault of [false, true]) {
    const scenario = insideVault ? "inside-vault" : "default-write-age";
    const scenarioDir = path.join(sandbox, scenario);
    await mkdir(scenarioDir);
    const filename = path.join(insideVault ? vaultPath : scenarioDir, "sync-heartbeat.json");
    const firstPull = await receipt(filename, insideVault ? 1 : 300);
    const instance = await startBackend(scenarioDir, vaultPath, {
      ...guardedOverrides, OBSIDIAN_SYNC_HEARTBEAT_FILE: filename,
      OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: undefined,
    });
    try {
      const writer = await initializeClient(instance.baseUrl, tokenA, scenario, 4);
      if (insideVault) {
        await rejectedCreation(instance, writer, "in-vault-create",
          "sync_evidence_unavailable", "evidence_unavailable", "unknown", null);
      } else {
        await rejectedCreation(instance, writer, "default-age-300", "sync_stale", "pull_too_old", "lagging", firstPull);
        const secondPull = await receipt(filename, 200);
        await rejectedCreation(instance, writer, "default-age-200", "sync_stale", "pull_too_old", "lagging", secondPull);
      }
    } finally {
      await stopBackend(instance);
    }
  }
  const readOnlyGuarded = await startBackend(path.join(sandbox, "guarded-readonly"), vaultPath, {
    ...guardedOverrides, MCP_WRITE_MODE: "readonly",
  });
  try {
    await probe(readOnlyGuarded, "write_policy_readonly");
  } finally {
    await stopBackend(readOnlyGuarded);
  }

  const allLogs = await readAllLogs(backend.logDir);
  const completionLogs = allLogs
    .split(/\r?\n/u)
    .filter((line) => line.includes("HTTP request completed."))
    .join("\n");
  for (const secret of [
    tokenA,
    tokenB,
    monitorToken,
    jwtSecret,
    "Headless multi-client pilot",
  ]) {
    assert.equal(
      allLogs.includes(secret),
      false,
      "server logs leaked a token, authentication secret or note content",
    );
  }
  assert.equal(
    completionLogs.includes(vaultPath),
    false,
    "structured request logs leaked the physical vault path",
  );

  console.log(
    "PASS: a disposable headless-readonly filesystem vault served two distinct authenticated HTTP clients concurrently; the canonical routing resource was listable/readable across sessions; readiness and status reported filesystem provenance without live Obsidian or mutations; notes, search, tasks and Bases reads succeeded; the vault hash stayed unchanged, structured logs disclosed no secrets or content, vault/Bases write tools were absent, and the stable Operon registry denied mutation without its live Desktop Bridge",
  );
} finally {
  if (backend) await stopBackend(backend);
  await rm(sandbox, { recursive: true, force: true });
}
