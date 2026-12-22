#!/usr/bin/env node

import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SignJWT } from "jose";
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernStreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  chatgptCompatibleResult,
  shouldApplyHttpChatgptResultCompat,
} from "../dist/mcp-server/transports/chatgptResultCompat.js";

const jwtSecret = "http-chatgpt-compat-test-secret-at-least-32-characters";
const noteBody = "# Sample\n\nHTTP ChatGPT result compat test body.\n";

// ---------------------------------------------------------------------------
// 1. Unit tests for the shared helper and client detection rules
// ---------------------------------------------------------------------------
{
  const sample = {
    content: [
      {
        type: "text",
        text: '{\n  "before": 1,\n  "content": "bonjour",\n  "stats": {"content": "nested"}\n}',
      },
      { type: "text", text: "plain text" },
      { type: "text", text: '{"other":1}' },
      { type: "text", text: '[{"content":"nested"}]' },
      { type: "text", text: '{"content":' },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
    isError: false,
  };
  const expected = structuredClone(sample);
  expected.content[0].text = expected.content[0].text.replace(
    '"content": "bonjour"',
    '"note_content": "bonjour"',
  );
  assert.deepEqual(chatgptCompatibleResult(sample), expected);

  const errorResult = {
    content: [{ type: "text", text: '{"content":"error"}' }],
    structuredContent: { content: "error" },
    isError: true,
  };
  assert.equal(chatgptCompatibleResult(errorResult), errorResult);

  const collision = {
    content: [{ type: "text", text: '{"content":"a","note_content":"b"}' }],
    structuredContent: { content: "a", note_content: "b" },
  };
  assert.equal(chatgptCompatibleResult(collision), collision);

  const duplicate = {
    content: [{ type: "text", text: '{"content":"a","content":"b"}' }],
  };
  assert.equal(chatgptCompatibleResult(duplicate), duplicate);

  const structured = {
    content: [{ type: "text", text: '{"content":"ok","nested":{"content":"keep"}}' }],
    structuredContent: {
      before: 1,
      content: "ok",
      nested: { content: "keep" },
    },
    isError: false,
  };
  const renamedStructured = chatgptCompatibleResult(structured);
  assert.deepEqual(
    JSON.parse(renamedStructured.content[0].text),
    { note_content: "ok", nested: { content: "keep" } },
  );
  assert.deepEqual(Object.keys(renamedStructured.structuredContent), [
    "before",
    "note_content",
    "nested",
  ]);
  assert.equal(renamedStructured.structuredContent.note_content, "ok");
  assert.deepEqual(renamedStructured.structuredContent.nested, { content: "keep" });

  // Mode gating & client detection
  assert.equal(
    shouldApplyHttpChatgptResultCompat("off", {
      clientName: "openai-mcp",
      userAgent: "openai-mcp/1.0.0",
    }),
    false,
  );
  assert.equal(
    shouldApplyHttpChatgptResultCompat("always", {
      clientName: "claude-ai",
      userAgent: "claude-ai/1.0.0",
    }),
    true,
  );
  for (const client of [
    { clientName: "openai-mcp", userAgent: "node" },
    { clientName: "ChatGPT", userAgent: "Mozilla/5.0" },
    { clientName: "generic-client", userAgent: "openai-mcp/1.0.0" },
    { clientName: "generic-client", userAgent: "ChatGPT-User/1.0" },
    { userAgent: "openai-mcp/1.0.0" },
  ]) {
    assert.equal(
      shouldApplyHttpChatgptResultCompat("auto", client),
      true,
      `expected auto match for ${JSON.stringify(client)}`,
    );
  }
  for (const client of [
    { clientName: "claude-ai", userAgent: "claude-ai/1.0.0" },
    { clientName: "claude-ai", userAgent: "openai-mcp/1.0.0" },
    { clientName: "claude", userAgent: "node" },
    { clientName: "anthropic-mcp", userAgent: "anthropic/1.0" },
    { clientName: "codex", userAgent: "codex/1.0" },
    { clientName: "openai-codex", userAgent: "openai-mcp/1.0.0" },
    { clientName: "antigravity", userAgent: "antigravity/1.0" },
    { clientName: "standard-mcp-client", userAgent: "mcp-client/2.0" },
    {},
  ]) {
    assert.equal(
      shouldApplyHttpChatgptResultCompat("auto", client),
      false,
      `expected auto exclusion for ${JSON.stringify(client)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers for live Streamable HTTP integration tests
// ---------------------------------------------------------------------------
async function unusedPort() {
  const server = createNetServer();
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

async function signHs256Token(clientId) {
  return new SignJWT({ cid: clientId, scp: ["vault:read"] })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("https://jwt-mode.example.test")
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

async function protocolRequest({ baseUrl, token, body, sessionId, userAgent }) {
  const response = await fetch(new URL("/mcp", baseUrl), {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      ...(userAgent ? { "User-Agent": userAgent } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const payload = parseProtocolPayload(
    text,
    response.headers.get("content-type") ?? "",
    body?.id,
  );
  return { response, payload, text };
}

let startupObserverPathPromise;
function getStartupObserverPath(dir) {
  if (!startupObserverPathPromise) {
    const loggerUrl = pathToFileURL(
      path.join(process.cwd(), "dist", "utils", "internal", "logger.js"),
    ).href;
    const observerPath = path.join(dir, "startup-observer.mjs");
    const source = [
      `import { logger } from ${JSON.stringify(loggerUrl)};`,
      `const originalInfo = logger.info.bind(logger);`,
      `let listeningSent = false;`,
      `logger.info = (msg, context, ...rest) => {`,
      `  const result = originalInfo(msg, context, ...rest);`,
      `  if (!listeningSent && context?.operation === "startHttpServerWithRetry") {`,
      `    listeningSent = true;`,
      `    if (typeof process.send === "function") process.send({ type: "listening" });`,
      `  }`,
      `  return result;`,
      `};`,
      ``,
    ].join("\n");
    startupObserverPathPromise = writeFile(observerPath, source, "utf8").then(
      () => observerPath,
    );
  }
  return startupObserverPathPromise;
}

// Synchronizes on the server's real HTTP listening event over IPC (no polling
// loop, sleep, or fs.watch), then performs one /healthz check.
async function waitForServerStartup(baseUrl, child, timeoutMs = 25_000) {
  await new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (message) => {
      if (message?.type === "listening") finish();
    };
    const onExit = (code, signal) => {
      finish(
        new Error(
          `backend exited before listening (code=${code}, signal=${signal}): ${child.stderrText}`,
        ),
      );
    };
    const onError = (error) => finish(error);
    timer = setTimeout(
      () =>
        finish(
          new Error(
            `timed out waiting for HTTP listening event at ${baseUrl}: ${child.stderrText}`,
          ),
        ),
      timeoutMs,
    );
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    if (child.exitCode !== null) onExit(child.exitCode, child.signalCode);
  });

  const response = await fetch(new URL("/healthz", baseUrl));
  assert.equal(
    response.status,
    200,
    `single /healthz check after listening event failed with ${response.status}`,
  );
}

async function startServer(sandbox, vaultPath, envOverrides = {}) {
  const port = await unusedPort();
  const logDir = path.join(process.cwd(), ".tmp", `http-chatgpt-compat-${port}`);
  await mkdir(logDir, { recursive: true });
  const observerPath = await getStartupObserverPath(sandbox);
  const env = {
    ...process.env,
    NODE_ENV: "test",
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: vaultPath,
    OBSIDIAN_HEADLESS_DIRECT_READS: "true",
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_ENABLE_CACHE: "false",
    MCP_WRITE_MODE: "readonly",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_TRANSPORT_TYPE: "http",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: String(port),
    MCP_HTTP_PORT_RETRIES: "0",
    MCP_AUTH_MODE: "jwt",
    MCP_AUTH_SECRET_KEY: jwtSecret,
    MCP_LOG_LEVEL: "error",
    LOGS_DIR: logDir,
    MCP_ALLOWED_ORIGINS: "",
    MCP_HTTP_LOOPBACK_POLICY: "shared",
    MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: "500",
    MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "500",
    ...envOverrides,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  const child = spawn(
    process.execPath,
    ["--import", pathToFileURL(observerPath).href, "dist/index.js"],
    {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  child.stderrText = "";
  child.stderr?.on("data", (chunk) => {
    child.stderrText += String(chunk);
  });
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const instance = { baseUrl, child, logDir };
  try {
    await waitForServerStartup(baseUrl, child);
    return instance;
  } catch (error) {
    await stopServer(instance);
    throw error;
  }
}

async function stopServer(instance) {
  if (!instance) return;
  if (instance.child.connected) instance.child.disconnect();
  if (instance.child.exitCode === null) {
    const exit = new Promise((resolve) => {
      if (instance.child.exitCode !== null) return resolve();
      instance.child.once("exit", resolve);
    });
    instance.child.kill("SIGTERM");
    let timer;
    await Promise.race([
      exit,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 3000);
      }),
    ]);
    clearTimeout(timer);
    if (instance.child.exitCode === null && instance.child.signalCode === null) {
      instance.child.kill("SIGKILL");
      await exit;
    }
  }
  await rm(instance.logDir, { recursive: true, force: true });
}

async function readNoteViaHttpSession({
  baseUrl,
  clientId,
  clientName,
  initUserAgent,
  callUserAgent,
}) {
  const token = await signHs256Token(clientId);
  const init = await protocolRequest({
    baseUrl,
    token,
    userAgent: initUserAgent,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: clientName, version: "1.0.0" },
      },
    },
  });
  assert.equal(init.response.status, 200, `initialize failed: ${init.text}`);
  const sessionId = init.response.headers.get("mcp-session-id");
  assert.ok(sessionId, "initialize must return Mcp-Session-Id");

  const read = await protocolRequest({
    baseUrl,
    token,
    sessionId,
    userAgent: callUserAgent,
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "obsidian_read_note",
        arguments: { filePath: "Sample.md" },
      },
    },
  });
  assert.equal(read.response.status, 200, `tools/call failed: ${read.text}`);
  assert.equal(read.payload?.result?.isError, false, `unexpected tool error: ${read.text}`);
  const textBlock = read.payload?.result?.content?.find((b) => b?.type === "text");
  assert.ok(textBlock, `missing text block: ${read.text}`);
  return JSON.parse(textBlock.text);
}

// ---------------------------------------------------------------------------
// 2. End-to-end Streamable HTTP tests for off (default), auto, and always
// ---------------------------------------------------------------------------
const sandbox = await mkdtemp(path.join(os.tmpdir(), "optimike-http-chatgpt-compat-"));
let server;
try {
  const vaultPath = path.join(sandbox, "vault");
  await mkdir(vaultPath, { recursive: true });
  await writeFile(path.join(vaultPath, "Sample.md"), noteBody, "utf8");

  // Default (unset => off): ChatGPT client still gets root "content"
  server = await startServer(sandbox, vaultPath, {
    MCP_HTTP_CHATGPT_RESULT_COMPAT: undefined,
  });
  const offPayload = await readNoteViaHttpSession({
    baseUrl: server.baseUrl,
    clientId: "client-off-openai",
    clientName: "openai-mcp",
    initUserAgent: "openai-mcp/1.0.0",
    callUserAgent: "openai-mcp/1.0.0",
  });
  assert.equal(Object.hasOwn(offPayload, "content"), true);
  assert.equal(Object.hasOwn(offPayload, "note_content"), false);
  assert.equal(offPayload.content, noteBody);
  await stopServer(server);
  server = undefined;

  // auto: ChatGPT/OpenAI sessions get "note_content"; claude-ai & codex stay "content"
  server = await startServer(sandbox, vaultPath, {
    MCP_HTTP_CHATGPT_RESULT_COMPAT: "auto",
  });
  const autoByClientName = await readNoteViaHttpSession({
    baseUrl: server.baseUrl,
    clientId: "client-auto-name",
    clientName: "openai-mcp",
    initUserAgent: "standard-http/1.0",
    callUserAgent: "standard-http/1.0",
  });
  assert.equal(Object.hasOwn(autoByClientName, "content"), false);
  assert.equal(Object.hasOwn(autoByClientName, "note_content"), true);
  assert.equal(autoByClientName.note_content, noteBody);

  const autoByInitUserAgent = await readNoteViaHttpSession({
    baseUrl: server.baseUrl,
    clientId: "client-auto-init-ua",
    clientName: "generic-client",
    initUserAgent: "openai-mcp/1.0.0",
    callUserAgent: "standard-http/1.0",
  });
  assert.equal(Object.hasOwn(autoByInitUserAgent, "content"), false);
  assert.equal(Object.hasOwn(autoByInitUserAgent, "note_content"), true);
  assert.equal(autoByInitUserAgent.note_content, noteBody);

  const autoByCallUserAgent = await readNoteViaHttpSession({
    baseUrl: server.baseUrl,
    clientId: "client-auto-call-ua",
    clientName: "generic-client",
    initUserAgent: "standard-http/1.0",
    callUserAgent: "openai-mcp/1.0.0",
  });
  assert.equal(Object.hasOwn(autoByCallUserAgent, "content"), false);
  assert.equal(Object.hasOwn(autoByCallUserAgent, "note_content"), true);
  assert.equal(autoByCallUserAgent.note_content, noteBody);

  const autoClaude = await readNoteViaHttpSession({
    baseUrl: server.baseUrl,
    clientId: "client-auto-claude",
    clientName: "claude-ai",
    initUserAgent: "claude-ai/1.0",
    callUserAgent: "claude-ai/1.0",
  });
  assert.equal(Object.hasOwn(autoClaude, "content"), true);
  assert.equal(Object.hasOwn(autoClaude, "note_content"), false);
  assert.equal(autoClaude.content, noteBody);

  const autoCodex = await readNoteViaHttpSession({
    baseUrl: server.baseUrl,
    clientId: "client-auto-codex",
    clientName: "codex",
    initUserAgent: "codex/1.0",
    callUserAgent: "codex/1.0",
  });
  assert.equal(Object.hasOwn(autoCodex, "content"), true);
  assert.equal(Object.hasOwn(autoCodex, "note_content"), false);
  assert.equal(autoCodex.content, noteBody);
  await stopServer(server);
  server = undefined;

  // always: even claude-ai receives "note_content"
  server = await startServer(sandbox, vaultPath, {
    MCP_HTTP_CHATGPT_RESULT_COMPAT: "always",
  });
  const alwaysClaude = await readNoteViaHttpSession({
    baseUrl: server.baseUrl,
    clientId: "client-always-claude",
    clientName: "claude-ai",
    initUserAgent: "claude-ai/1.0",
    callUserAgent: "claude-ai/1.0",
  });
  assert.equal(Object.hasOwn(alwaysClaude, "content"), false);
  assert.equal(Object.hasOwn(alwaysClaude, "note_content"), true);
  assert.equal(alwaysClaude.note_content, noteBody);
  await stopServer(server);
  server = undefined;

  // Modern protocol (MCP_PROTOCOL_MODE=dual, 2026-07-28): auto & always
  async function readNoteViaModernHttp({ baseUrl, clientId, userAgent }) {
    const token = await signHs256Token(clientId);
    const transport = new ModernStreamableHTTPClientTransport(
      new URL("/mcp/standard", baseUrl),
      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${token}`,
            "User-Agent": userAgent,
          },
        },
      },
    );
    const client = new ModernClient(
      { name: "modern-compat-client", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(transport);
    try {
      assert.equal(client.getProtocolEra(), "modern");
      const result = await client.callTool({
        name: "obsidian_read_note",
        arguments: { filePath: "Sample.md" },
      });
      return JSON.parse(result.content[0].text);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  server = await startServer(sandbox, vaultPath, {
    MCP_PROTOCOL_MODE: "dual",
    MCP_HTTP_CHATGPT_RESULT_COMPAT: "auto",
  });
  const modernAutoChatgpt = await readNoteViaModernHttp({
    baseUrl: server.baseUrl,
    clientId: "client-modern-auto-chatgpt",
    userAgent: "openai-mcp/1.0.0",
  });
  assert.equal(Object.hasOwn(modernAutoChatgpt, "content"), false);
  assert.equal(Object.hasOwn(modernAutoChatgpt, "note_content"), true);
  assert.equal(modernAutoChatgpt.note_content, noteBody);

  const modernAutoClaude = await readNoteViaModernHttp({
    baseUrl: server.baseUrl,
    clientId: "client-modern-auto-claude",
    userAgent: "claude-ai/1.0",
  });
  assert.equal(Object.hasOwn(modernAutoClaude, "content"), true);
  assert.equal(Object.hasOwn(modernAutoClaude, "note_content"), false);
  assert.equal(modernAutoClaude.content, noteBody);
  await stopServer(server);
  server = undefined;

  server = await startServer(sandbox, vaultPath, {
    MCP_PROTOCOL_MODE: "dual",
    MCP_HTTP_CHATGPT_RESULT_COMPAT: "always",
  });
  const modernAlwaysClaude = await readNoteViaModernHttp({
    baseUrl: server.baseUrl,
    clientId: "client-modern-always-claude",
    userAgent: "claude-ai/1.0",
  });
  assert.equal(Object.hasOwn(modernAlwaysClaude, "content"), false);
  assert.equal(Object.hasOwn(modernAlwaysClaude, "note_content"), true);
  assert.equal(modernAlwaysClaude.note_content, noteBody);
  await stopServer(server);
  server = undefined;

  console.log("HTTP ChatGPT result compatibility: PASS");
} finally {
  await stopServer(server);
  await rm(sandbox, { recursive: true, force: true });
}
