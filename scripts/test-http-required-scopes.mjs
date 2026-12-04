#!/usr/bin/env node

import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SignJWT } from "jose";
import { parseRequiredScopes } from "../dist/mcp-server/transports/httpProtection.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jwtSecret = "required-scopes-test-secret-must-be-at-least-32-characters";
const noteSecret = "SCOPE-TEST-NOTE-CONTENT-MUST-NOT-LEAK";

// Unit checks on scope parser
assert.deepEqual(parseRequiredScopes(""), []);
assert.deepEqual(parseRequiredScopes("vault:read"), ["vault:read"]);
assert.deepEqual(parseRequiredScopes("vault:read, external:read vault:read"), [
  "vault:read",
  "external:read",
]);
for (const invalid of ["   ", ",,,", "dev-scope", "vault:read invalid!scope", "a".repeat(129)]) {
  assert.throws(() => parseRequiredScopes(invalid), /Invalid required scope/u);
}
assert.throws(
  () => parseRequiredScopes(Array.from({ length: 33 }, (_, i) => `s:${i}`).join(",")),
  /Invalid required scopes/u,
);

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

async function signToken(clientId, scopes) {
  const payload = { cid: clientId, ...(scopes !== undefined ? { scp: scopes } : {}) };
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("https://scopes.optimike.test")
    .setSubject(clientId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode(jwtSecret));
}

function parseProtocolPayload(text, contentType, expectedId) {
  if (!text) return null;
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
    } catch {}
  }
  return (
    candidates.find((candidate) => candidate?.id === expectedId) ??
    candidates[0] ??
    null
  );
}

async function protocolRequest({ baseUrl, route = "/mcp/full", token, body, sessionId, extraHeaders = {} }) {
  const response = await fetch(new URL(route, baseUrl), {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const payload = parseProtocolPayload(text, response.headers.get("content-type") ?? "", body?.id);
  return { response, payload, text };
}

async function waitForHealth(baseUrl, child) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`backend exited with ${child.exitCode}: ${child.stderrText}`);
    }
    try {
      const response = await fetch(new URL("/healthz", baseUrl));
      if (response.ok) return;
    } catch {}
    await sleep(75);
  }
  throw new Error(`timed out waiting for ${baseUrl}/healthz: ${child.stderrText}`);
}

async function startServer(sandbox, vaultPath, envOverrides = {}) {
  const port = await unusedPort();
  const logDir = path.join(process.cwd(), ".tmp", `http-required-scopes-${port}`);
  await mkdir(logDir, { recursive: true });
  const env = {
    ...process.env,
    NODE_ENV: "test",
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: vaultPath,
    OBSIDIAN_HEADLESS_DIRECT_READS: "true",
    OBSIDIAN_HEADLESS_SEARCH: "true",
    OBSIDIAN_HEADLESS_READ_PROVENANCE: "true",
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_ENABLE_CACHE: "false",
    MCP_WRITE_MODE: "readonly",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_TRANSPORT_TYPE: "http",
    MCP_PROTOCOL_MODE: "dual",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: String(port),
    MCP_HTTP_PORT_RETRIES: "0",
    MCP_LOG_LEVEL: "info",
    LOGS_DIR: logDir,
    MCP_AUTH_MODE: "jwt",
    MCP_AUTH_SECRET_KEY: jwtSecret,
    MCP_TOOL_ALLOWLIST: "obsidian_read_note,obsidian_global_search,obsidian_runtime_status",
    MCP_ALLOWED_ORIGINS: "",
    MCP_HTTP_LOOPBACK_POLICY: "shared",
    MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: "500",
    MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "500",
    ...envOverrides,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderrText = "";
  child.stderr?.on("data", (chunk) => {
    child.stderrText += String(chunk);
  });
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const instance = { baseUrl, child, logDir };
  try {
    await waitForHealth(baseUrl, child);
    return instance;
  } catch (error) {
    await stopServer(instance);
    throw error;
  }
}

async function stopServer(instance) {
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

function hasCompletionRecord(logs, requestId) {
  return logs.split(/\r?\n/u).some((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.httpStatus !== undefined && entry.requestId === requestId;
    } catch {
      return false;
    }
  });
}

// Resolves once the completion record of `requestId` is on disk. A file
// transport writes its records in order, and `combined.log` receives every
// record, so all records logged before it are persisted too. The deadline
// only bounds a failure.
async function waitForPersistedCompletion(logDir, requestId, timeoutMs = 15_000) {
  const watcher = watch(logDir, { recursive: true });
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const check = () =>
        readAllLogs(logDir).then((logs) => {
          if (hasCompletionRecord(logs, requestId)) finish();
        }, finish);
      timer = setTimeout(
        () => finish(new Error("completion record was not persisted")),
        timeoutMs,
      );
      watcher.on("change", check);
      watcher.on("error", finish);
      check();
    });
  } finally {
    watcher.close();
  }
}

function assertForbiddenEnvelope(response, payload, privateStrings = []) {
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const requestId = response.headers.get("x-request-id");
  assert.match(requestId ?? "", /^[0-9a-f-]{36}$/u);
  assert.equal(payload?.error?.code, -32011);
  assert.equal(payload?.error?.data?.applicationCode, "FORBIDDEN");
  assert.equal(payload?.error?.data?.requestId, requestId);
  assert.equal(payload?.error?.message, "This request is not authorized.");
  const serialized = JSON.stringify(payload);
  for (const forbidden of privateStrings) {
    assert.equal(serialized.includes(forbidden), false, `403 envelope leaked ${forbidden}`);
  }
}

const sandbox = await mkdtemp(path.join(os.tmpdir(), "optimike-http-required-scopes-"));
let primary;
let devBypass;
try {
  const vaultPath = path.join(sandbox, "vault");
  await mkdir(vaultPath, { recursive: true });
  await writeFile(path.join(vaultPath, "Sample.md"), `# Sample\n\n${noteSecret}\n`, "utf8");

  primary = await startServer(sandbox, vaultPath, {
    MCP_AUTH_REQUIRED_SCOPES: "vault:read,ops:read",
  });

  const initBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "scope-test", version: "1" },
    },
  };

  // 1. Missing bearer -> 401
  const noAuth = await protocolRequest({ baseUrl: primary.baseUrl, body: initBody });
  assert.equal(noAuth.response.status, 401);

  // 2. Empty scopes -> 401
  const emptyScopesToken = await signToken("client-empty", []);
  const emptyScopes = await protocolRequest({
    baseUrl: primary.baseUrl,
    token: emptyScopesToken,
    body: initBody,
  });
  assert.equal(emptyScopes.response.status, 401);

  // 3. Wrong scope -> 403 on /mcp/full, /mcp, /statusz, and modern 2026-07-28
  const wrongScopeToken = await signToken("client-wrong", ["unrelated:scope"]);
  for (const route of ["/mcp/full", "/mcp"]) {
    const res = await protocolRequest({
      baseUrl: primary.baseUrl,
      route,
      token: wrongScopeToken,
      body: initBody,
    });
    assertForbiddenEnvelope(res.response, res.payload, ["vault:read", "ops:read", "unrelated:scope"]);
  }

  const modernWrong = await protocolRequest({
    baseUrl: primary.baseUrl,
    route: "/mcp/full",
    token: wrongScopeToken,
    extraHeaders: { "mcp-protocol-version": "2026-07-28" },
    body: { jsonrpc: "2.0", id: 2, method: "server/discover", params: {} },
  });
  assertForbiddenEnvelope(modernWrong.response, modernWrong.payload, ["vault:read", "ops:read"]);

  const wrongStatusz = await fetch(new URL("/statusz", primary.baseUrl), {
    headers: { Authorization: `Bearer ${wrongScopeToken}` },
  });
  assertForbiddenEnvelope(wrongStatusz, await wrongStatusz.json(), ["vault:read", "ops:read"]);

  // 4. Partial scopes (only 1 of 2 required) -> 403
  const partialToken = await signToken("client-partial", ["vault:read"]);
  const partialRes = await protocolRequest({
    baseUrl: primary.baseUrl,
    token: partialToken,
    body: initBody,
  });
  assertForbiddenEnvelope(partialRes.response, partialRes.payload, ["vault:read", "ops:read"]);

  // 5. All required scopes -> 200 on /statusz and /mcp/full, allowlisted read & search succeed
  const validToken = await signToken("client-valid", ["vault:read", "ops:read", "extra:ok"]);
  const okStatusz = await fetch(new URL("/statusz", primary.baseUrl), {
    headers: { Authorization: `Bearer ${validToken}` },
  });
  assert.equal(okStatusz.status, 200);

  const initOk = await protocolRequest({
    baseUrl: primary.baseUrl,
    token: validToken,
    body: initBody,
  });
  assert.equal(initOk.response.status, 200, initOk.text);
  const sessionId = initOk.response.headers.get("mcp-session-id");
  assert.ok(sessionId);

  const notified = await protocolRequest({
    baseUrl: primary.baseUrl,
    token: validToken,
    sessionId,
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.ok([200, 202, 204].includes(notified.response.status));

  const listed = await protocolRequest({
    baseUrl: primary.baseUrl,
    token: validToken,
    sessionId,
    body: { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
  });
  assert.deepEqual(
    (listed.payload?.result?.tools ?? []).map((t) => t.name).sort(),
    ["obsidian_global_search", "obsidian_read_note", "obsidian_runtime_status"],
  );

  const readNote = await protocolRequest({
    baseUrl: primary.baseUrl,
    token: validToken,
    sessionId,
    body: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "obsidian_read_note", arguments: { filePath: "Sample.md" } },
    },
  });
  assert.equal(readNote.response.status, 200);
  const readData = JSON.parse(readNote.payload.result.content[0].text);
  assert.match(readData.content, new RegExp(noteSecret, "u"));
  assert.equal(readData.headlessRead.source, "filesystem-direct");
  assert.equal(readData.provenance.source, "filesystem");

  const deniedWrite = await protocolRequest({
    baseUrl: primary.baseUrl,
    token: validToken,
    sessionId,
    body: {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "obsidian_update_note", arguments: {} },
    },
  });
  assert.equal(deniedWrite.payload?.result?.isError, true);
  assert.equal(
    JSON.parse(deniedWrite.payload.result.content[0].text).error?.details?.reasonCode,
    "tool_requires_obsidian",
  );

  // Verify logs contain no tokens, secrets, or note content, once the last
  // request's completion record is persisted.
  const lastRequestId = deniedWrite.response.headers.get("x-request-id");
  assert.ok(lastRequestId, "responses carry a request id");
  await waitForPersistedCompletion(primary.logDir, lastRequestId);
  const logs = await readAllLogs(primary.logDir);
  for (const sensitive of [jwtSecret, validToken, wrongScopeToken, partialToken, noteSecret]) {
    assert.equal(logs.includes(sensitive), false, "logs leaked sensitive value");
  }

  // 6. Development bypass (missing MCP_AUTH_SECRET_KEY) must still fail closed with 403 when required scopes are set
  devBypass = await startServer(sandbox, vaultPath, {
    NODE_ENV: "development",
    MCP_AUTH_SECRET_KEY: undefined,
    MCP_AUTH_REQUIRED_SCOPES: "vault:read",
  });
  const devRes = await protocolRequest({
    baseUrl: devBypass.baseUrl,
    body: initBody,
  });
  assertForbiddenEnvelope(devRes.response, devRes.payload, ["vault:read", "dev-scope"]);

  console.log(
    "PASS: MCP_AUTH_REQUIRED_SCOPES enforces required scopes on /mcp, /statusz, legacy and modern HTTP requests, rejects dev bypass and incomplete scopes with closed 403 envelopes, and preserves allowlisted headless reads",
  );
} finally {
  if (devBypass) await stopServer(devBypass);
  if (primary) await stopServer(primary);
  await rm(sandbox, { recursive: true, force: true });
}
