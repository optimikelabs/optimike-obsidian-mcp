#!/usr/bin/env node

import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import {
  buildOAuthWwwAuthenticateHeader,
  buildProtectedResourceMetadata,
  protectedResourceMetadataPath,
  protectedResourceMetadataRoutePaths,
  protectedResourceMetadataUrl,
  validateOAuthIssuerUrl,
  validateOAuthResourceUrl,
} from "../dist/mcp-server/transports/auth/strategies/oauth/protectedResourceMetadata.js";

const jwtSecret = "oauth-rfc9728-jwt-mode-secret-must-be-at-least-32-chars";
const noteSecret = "OAUTH-RFC9728-NOTE-CONTENT-MUST-NOT-LEAK";
const configSentinel = "OAUTH-CONFIG-SENTINEL-MUST-NOT-ECHO-9a3f";

// ---------------------------------------------------------------------------
// 1. Unit tests for RFC 9728 URL validation, metadata and WWW-Authenticate
// ---------------------------------------------------------------------------
assert.equal(
  validateOAuthResourceUrl("https://mcp.example.com/mcp"),
  "https://mcp.example.com/mcp",
);
assert.equal(
  validateOAuthResourceUrl("https://MCP.EXAMPLE.COM:443/mcp"),
  "https://mcp.example.com/mcp",
);
assert.equal(
  validateOAuthResourceUrl("https://mcp.example.com"),
  "https://mcp.example.com",
);
assert.equal(
  validateOAuthResourceUrl("https://mcp.example.com/"),
  "https://mcp.example.com/",
);
assert.equal(
  validateOAuthResourceUrl("https://mcp.example.com/mcp/operational"),
  "https://mcp.example.com/mcp/operational",
);
assert.equal(
  validateOAuthResourceUrl("http://127.0.0.1:3010/mcp", { allowLoopbackHttp: true }),
  "http://127.0.0.1:3010/mcp",
);
assert.equal(
  validateOAuthResourceUrl("http://localhost:3010/mcp", { allowLoopbackHttp: true }),
  "http://localhost:3010/mcp",
);
assert.equal(
  validateOAuthResourceUrl("http://[::1]:3010/mcp", { allowLoopbackHttp: true }),
  "http://[::1]:3010/mcp",
);

// Loopback HTTP must be rejected when allowLoopbackHttp is false (production)
for (const loopbackUrl of [
  "http://127.0.0.1:3010/mcp",
  "http://localhost:3010/mcp",
  "http://[::1]:3010/mcp",
]) {
  assert.throws(
    () => validateOAuthResourceUrl(loopbackUrl, { allowLoopbackHttp: false }),
    /Invalid OAUTH_RESOURCE_URL/u,
    `production must reject ${loopbackUrl}`,
  );
}

// Always-invalid URLs (even with allowLoopbackHttp: true)
for (const invalidUrl of [
  "",
  "   ",
  "not-a-url",
  "http://mcp.example.com/mcp",
  "http://192.168.1.10:3010/mcp",
  "http://localhost.example.com/mcp",
  "http://127.0.0.1.nip.io/mcp",
  "ftp://mcp.example.com/mcp",
  "file:///etc/passwd",
  "javascript:alert(1)",
  "https:mcp.example.com/mcp",
  "https://user:pass@mcp.example.com/mcp",
  "https://user@mcp.example.com/mcp",
  "https://@mcp.example.com/mcp",
  "https://mcp.example.com/mcp#section",
  "https://mcp.example.com/mcp#",
  "https://mcp.example.com/mcp?foo=bar",
  "https://mcp.example.com/mcp?",
  "https://mcp.example.com/mcp/../other",
  "https://mcp.example.com/./mcp",
  "https://mcp.example.com//mcp",
  "https://h.test/mcp/:id",
  "https://h.test/*",
  "https://h.test/mcp/*",
  "https://h.test/mcp/{id}",
  "https://h.test/mcp/%2f",
  "https://h.test/mcp/",
  "https://h.test/mcp/operational/",
  'https://mcp.example.com/mcp"injected',
  "https://mcp.example.com/mcp\\back",
  "https://mcp.example.com/mcp\r\nX-Injected: 1",
  " https://mcp.example.com/mcp ",
]) {
  assert.throws(
    () => validateOAuthResourceUrl(invalidUrl, { allowLoopbackHttp: true }),
    /Invalid OAUTH_RESOURCE_URL/u,
    `must reject invalid OAUTH_RESOURCE_URL: ${JSON.stringify(invalidUrl)}`,
  );
}

// Strict OAUTH_ISSUER_URL validation when RFC 9728 PRM is active
assert.equal(
  validateOAuthIssuerUrl("https://idp.example.com"),
  "https://idp.example.com",
);
assert.equal(
  validateOAuthIssuerUrl("https://idp.example.com/"),
  "https://idp.example.com/",
);
assert.equal(
  validateOAuthIssuerUrl("https://IDP.EXAMPLE.COM:443/realms/main"),
  "https://IDP.EXAMPLE.COM:443/realms/main",
);
assert.equal(
  validateOAuthIssuerUrl("https://IDP.EXAMPLE.COM:443"),
  "https://IDP.EXAMPLE.COM:443",
);
assert.deepEqual(
  buildProtectedResourceMetadata({
    resourceUrl: "https://mcp.example.com/mcp",
    issuerUrl: "https://IDP.EXAMPLE.COM:443/realms/main",
  }),
  {
    resource: "https://mcp.example.com/mcp",
    authorization_servers: ["https://IDP.EXAMPLE.COM:443/realms/main"],
    bearer_methods_supported: ["header"],
  },
);
for (const loopbackIssuer of [
  "http://127.0.0.1:8080",
  "http://localhost:8080/realms/dev",
  "http://[::1]:8080",
]) {
  assert.equal(
    validateOAuthIssuerUrl(loopbackIssuer, { allowLoopbackHttp: true }),
    loopbackIssuer,
  );
  assert.throws(
    () => validateOAuthIssuerUrl(loopbackIssuer, { allowLoopbackHttp: false }),
    /Invalid OAUTH_ISSUER_URL/u,
    `production must reject loopback issuer ${loopbackIssuer}`,
  );
}
for (const invalidIssuer of [
  "",
  "   ",
  "not-a-url",
  "http://idp.example.com",
  "http://192.168.1.10:8080",
  "https://user:pass@idp.example.com",
  "https://user@idp.example.com",
  "https://@idp.example.com",
  "https://idp.example.com?foo=bar",
  "https://idp.example.com?",
  "https://idp.example.com#section",
  "https://idp.example.com#",
  "https://idp.example.com/realms/../other",
  "https://idp.example.com//realms/main",
  'https://idp.example.com/realms"injected',
  "https://idp.example.com/realms\\back",
]) {
  assert.throws(
    () => validateOAuthIssuerUrl(invalidIssuer, { allowLoopbackHttp: true }),
    /Invalid OAUTH_ISSUER_URL/u,
    `must reject invalid OAUTH_ISSUER_URL: ${JSON.stringify(invalidIssuer)}`,
  );
}
assert.throws(
  () =>
    buildProtectedResourceMetadata({
      resourceUrl: "https://mcp.example.com/mcp",
      issuerUrl: `http://idp.example.com/${configSentinel}`,
    }),
  (error) =>
    error instanceof Error &&
    /Invalid OAUTH_ISSUER_URL/u.test(error.message) &&
    !error.message.includes(configSentinel),
);

assert.equal(
  protectedResourceMetadataPath("https://mcp.example.com/mcp"),
  "/.well-known/oauth-protected-resource/mcp",
);
assert.equal(
  protectedResourceMetadataPath("https://mcp.example.com"),
  "/.well-known/oauth-protected-resource",
);
assert.equal(
  protectedResourceMetadataPath("https://mcp.example.com/"),
  "/.well-known/oauth-protected-resource",
);
assert.equal(
  protectedResourceMetadataUrl("https://mcp.example.com/mcp"),
  "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
);
assert.deepEqual(
  protectedResourceMetadataRoutePaths("https://mcp.example.com/mcp"),
  [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ],
);
assert.deepEqual(
  protectedResourceMetadataRoutePaths("https://mcp.example.com/mcp/operational"),
  [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-protected-resource/mcp/operational",
  ],
);
assert.deepEqual(
  buildProtectedResourceMetadata({
    resourceUrl: "https://mcp.example.com/mcp",
    issuerUrl: "https://idp.example.com/",
    requiredScopes: ["vault:read", "ops:read"],
  }),
  {
    resource: "https://mcp.example.com/mcp",
    authorization_servers: ["https://idp.example.com/"],
    bearer_methods_supported: ["header"],
    scopes_supported: ["vault:read", "ops:read"],
  },
);
assert.deepEqual(
  buildProtectedResourceMetadata({
    resourceUrl: "https://mcp.example.com/mcp",
    issuerUrl: "https://idp.example.com",
    requiredScopes: [],
  }),
  {
    resource: "https://mcp.example.com/mcp",
    authorization_servers: ["https://idp.example.com"],
    bearer_methods_supported: ["header"],
  },
);
assert.equal(
  buildOAuthWwwAuthenticateHeader({ resourceUrl: "https://mcp.example.com/mcp" }),
  'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
);
assert.equal(
  buildOAuthWwwAuthenticateHeader({
    resourceUrl: "https://mcp.example.com/mcp",
    error: "invalid_token",
  }),
  'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"',
);
assert.equal(
  buildOAuthWwwAuthenticateHeader({
    resourceUrl: "https://mcp.example.com/mcp",
    error: "insufficient_scope",
  }),
  'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error="insufficient_scope"',
);
// RFC 6750 section 3: the Bearer scheme carries at least one parameter.
assert.equal(buildOAuthWwwAuthenticateHeader({}), 'Bearer realm="mcp"');
assert.equal(
  buildOAuthWwwAuthenticateHeader({ error: "invalid_token" }),
  'Bearer error="invalid_token"',
);

// ---------------------------------------------------------------------------
// 2. Startup fail-closed config rejection without echoing rejected values
// ---------------------------------------------------------------------------
function assertConfigRejected(
  envOverrides,
  label,
  expectedCode = /oauth_resource_url_invalid/u,
) {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", 'await import("./dist/config/index.js")'],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: "test",
        OBSIDIAN_RUNTIME_MODE: "headless-readonly",
        OBSIDIAN_VAULT: process.cwd(),
        OBSIDIAN_CACHE_SOURCE: "filesystem",
        OBSIDIAN_ENABLE_CACHE: "false",
        MCP_WRITE_MODE: "readonly",
        SEMANTIC_SEARCH_PREWARM: "false",
        ...envOverrides,
      },
      encoding: "utf8",
    },
  );
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  assert.notEqual(result.status, 0, `${label}: startup must fail closed`);
  assert.match(output, expectedCode, `${label}: expected diagnostic code`);
  assert.equal(
    output.includes(configSentinel),
    false,
    `${label}: startup diagnostics must never echo rejected OAuth config value`,
  );
}

assertConfigRejected(
  { OAUTH_RESOURCE_URL: `http://example.com/${configSentinel}` },
  "non-https remote URL",
);
assertConfigRejected(
  { OAUTH_RESOURCE_URL: `https://user:${configSentinel}@mcp.example.com/mcp` },
  "URL with credentials",
);
assertConfigRejected(
  { OAUTH_RESOURCE_URL: `https://mcp.example.com/mcp#${configSentinel}` },
  "URL with fragment",
);
assertConfigRejected(
  { OAUTH_RESOURCE_URL: `https://mcp.example.com/mcp?secret=${configSentinel}` },
  "URL with query",
);
assertConfigRejected(
  { OAUTH_RESOURCE_URL: `https://h.test/${configSentinel}/` },
  "non-root trailing slash",
);
assertConfigRejected(
  { OAUTH_RESOURCE_URL: `https://h.test/${configSentinel}/:id` },
  "Hono route param segment",
);
assertConfigRejected(
  { NODE_ENV: "production", OAUTH_RESOURCE_URL: `http://127.0.0.1:3010/${configSentinel}` },
  "loopback http in production",
);
assertConfigRejected(
  {
    MCP_AUTH_MODE: "oauth",
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    OAUTH_ISSUER_URL: `http://idp.example.com/${configSentinel}`,
  },
  "non-https issuer when PRM active",
  /oauth_issuer_url_invalid/u,
);
assertConfigRejected(
  {
    MCP_AUTH_MODE: "oauth",
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    OAUTH_ISSUER_URL: `https://user:${configSentinel}@idp.example.com`,
  },
  "issuer with credentials when PRM active",
  /oauth_issuer_url_invalid/u,
);
assertConfigRejected(
  {
    MCP_AUTH_MODE: "oauth",
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    OAUTH_ISSUER_URL: `https://idp.example.com?secret=${configSentinel}`,
  },
  "issuer with query when PRM active",
  /oauth_issuer_url_invalid/u,
);
assertConfigRejected(
  {
    MCP_AUTH_MODE: "oauth",
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    OAUTH_ISSUER_URL: `https://idp.example.com#${configSentinel}`,
  },
  "issuer with fragment when PRM active",
  /oauth_issuer_url_invalid/u,
);
assertConfigRejected(
  {
    NODE_ENV: "production",
    MCP_AUTH_MODE: "oauth",
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    OAUTH_ISSUER_URL: `http://127.0.0.1:8080/${configSentinel}`,
  },
  "loopback http issuer in production when PRM active",
  /oauth_issuer_url_invalid/u,
);

// OAUTH_ALLOWED_SUBJECTS: a list without an account is never read as "unset",
// and a list that the active HTTP mode would ignore is refused.
for (const emptyList of ["", "   ", ",", " ,\n, "]) {
  assertConfigRejected(
    { MCP_AUTH_MODE: "oauth", OAUTH_ALLOWED_SUBJECTS: emptyList },
    `account list without an account: ${JSON.stringify(emptyList)}`,
    /oauth_allowed_subjects_invalid: .*lists no account/u,
  );
}
for (const mode of ["jwt", undefined]) {
  assertConfigRejected(
    {
      MCP_TRANSPORT_TYPE: "http",
      MCP_AUTH_MODE: mode,
      OAUTH_ALLOWED_SUBJECTS: configSentinel,
    },
    `account list in HTTP mode ${mode ?? "none"}`,
    /oauth_allowed_subjects_invalid: .*only when MCP_AUTH_MODE is 'oauth'/u,
  );
}

// ---------------------------------------------------------------------------
// Helpers for live HTTP integration tests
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

async function startJwksServer() {
  const primaryPair = await generateKeyPair("RS256");
  const untrustedPair = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(primaryPair.publicKey);
  const kid = "oauth-rfc9728-test-key";
  publicJwk.kid = kid;
  publicJwk.use = "sig";
  publicJwk.alg = "RS256";

  const server = createHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    jwksUri: `http://127.0.0.1:${address.port}/jwks`,
    sign: (claims, { privateKey = primaryPair.privateKey, issuer, audience, expiresIn = "5m" }) => {
      const builder = new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid })
        .setIssuedAt()
        .setExpirationTime(expiresIn);
      if (issuer !== undefined) builder.setIssuer(issuer);
      if (audience !== undefined) builder.setAudience(audience);
      return builder.sign(privateKey);
    },
    untrustedPrivateKey: untrustedPair.privateKey,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

async function signHs256Token(clientId, scopes) {
  return new SignJWT({ cid: clientId, scp: scopes })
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

async function protocolRequest({ baseUrl, route = "/mcp", token, body, sessionId, extraHeaders = {} }) {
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

// Non-TTY runs emit no stdout/stderr startup banner, and Windows NTFS
// directory watchers do not fire for Winston's buffered open-handle appends.
// Reuse the --import preload pattern from test-http-headless-multiclient and
// test-multiclient-isolation to passively observe the real
// `startHttpServerWithRetry` logger event over IPC, then perform one /healthz
// check.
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
      `  if (typeof process.send === "function" && context?.httpStatus !== undefined && typeof context?.requestId === "string") {`,
      `    process.send({ type: "http_completed", requestId: context.requestId });`,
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
// loop, sleep, or Windows-flaky fs.watch), then performs one /healthz check.
// The timer is only a bounded watchdog to fail a hung child process.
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
      if (message?.type === "listening") {
        finish();
      }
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
    if (child.exitCode !== null) {
      onExit(child.exitCode, child.signalCode);
    }
  });

  const response = await fetch(new URL("/healthz", baseUrl));
  assert.equal(
    response.status,
    200,
    `single /healthz check after listening event failed with ${response.status}`,
  );
}

async function startServer(vaultPath, envOverrides = {}, { port: explicitPort } = {}) {
  const port = explicitPort ?? (await unusedPort());
  const logDir = path.join(process.cwd(), ".tmp", `oauth-rfc9728-${port}`);
  await mkdir(logDir, { recursive: true });
  const observerPath = await getStartupObserverPath(sandbox);
  const env = {
    ...process.env,
    NODE_ENV: "test",
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: vaultPath,
    OBSIDIAN_HEADLESS_DIRECT_READS: "true",
    OBSIDIAN_HEADLESS_SEARCH: "true",
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_ENABLE_CACHE: "false",
    MCP_WRITE_MODE: "readonly",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_TRANSPORT_TYPE: "http",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: String(port),
    MCP_HTTP_PORT_RETRIES: "0",
    MCP_LOG_LEVEL: "info",
    LOGS_DIR: logDir,
    MCP_ALLOWED_ORIGINS: "",
    MCP_HTTP_LOOPBACK_POLICY: "shared",
    MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: "500",
    MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "500",
    ...envOverrides,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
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
  const completedRequestIds = new Set();
  const completionWaiters = new Map();
  child.on("message", (message) => {
    if (message?.type === "http_completed" && typeof message.requestId === "string") {
      completedRequestIds.add(message.requestId);
      const waiters = completionWaiters.get(message.requestId);
      if (waiters) {
        completionWaiters.delete(message.requestId);
        for (const fn of waiters) fn();
      }
    }
  });
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const instance = { baseUrl, port, child, logDir, completedRequestIds, completionWaiters };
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
  if (instance.child.connected) {
    instance.child.disconnect();
  }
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

// The startup line that tells an owner whether the account list is active.
async function accountListStates(instance) {
  const combined = await readFile(path.join(instance.logDir, "combined.log"), "utf8");
  return combined
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.operation === "oauthAccountAllowlist")
    .map((entry) => entry.enabled);
}

async function waitForPersistedCompletion(instance, requestId, timeoutMs = 15_000) {
  if (!instance.completedRequestIds.has(requestId)) {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(
        () => done(new Error("completion event was not observed")),
        timeoutMs,
      );
      const list = instance.completionWaiters.get(requestId) ?? [];
      list.push(() => done());
      instance.completionWaiters.set(requestId, list);
    });
  }
}

const initBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "oauth-rfc9728-test", version: "1" },
  },
};

const sandbox = await mkdtemp(path.join(os.tmpdir(), "optimike-oauth-rfc9728-"));
const jwks = await startJwksServer();
let jwtServer;
let noneServer;
let oauthServer;
let oauthNoResourceServer;
let oauthNoScopesServer;
let oauthAccountsServer;

try {
  const vaultPath = path.join(sandbox, "vault");
  await mkdir(vaultPath, { recursive: true });
  await writeFile(path.join(vaultPath, "Sample.md"), `# Sample\n\n${noteSecret}\n`, "utf8");

  // -------------------------------------------------------------------------
  // 3. Mode jwt: always 404 on PRM routes and no WWW-Authenticate on 401/403
  // -------------------------------------------------------------------------
  jwtServer = await startServer(vaultPath, {
    MCP_AUTH_MODE: "jwt",
    MCP_AUTH_SECRET_KEY: jwtSecret,
    MCP_AUTH_REQUIRED_SCOPES: "vault:read",
    OAUTH_ISSUER_URL: "https://issuer.example.test",
    OAUTH_AUDIENCE: "https://mcp.example.com/mcp",
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
  });
  for (const prmPath of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const res = await fetch(new URL(prmPath, jwtServer.baseUrl));
    assert.equal(res.status, 404, `jwt mode must return 404 for ${prmPath}`);
  }
  const jwtNoToken = await protocolRequest({ baseUrl: jwtServer.baseUrl, body: initBody });
  assert.equal(jwtNoToken.response.status, 401);
  assert.equal(
    jwtNoToken.response.headers.get("www-authenticate"),
    null,
    "jwt mode 401 must not emit WWW-Authenticate",
  );
  const jwtWrongScope = await protocolRequest({
    baseUrl: jwtServer.baseUrl,
    token: await signHs256Token("jwt-client", ["other:scope"]),
    body: initBody,
  });
  assert.equal(jwtWrongScope.response.status, 403);
  assert.equal(
    jwtWrongScope.response.headers.get("www-authenticate"),
    null,
    "jwt mode 403 must not emit WWW-Authenticate",
  );
  await stopServer(jwtServer);
  jwtServer = undefined;

  // -------------------------------------------------------------------------
  // 4. Mode none (unset MCP_AUTH_MODE in development): always 404 on PRM
  // -------------------------------------------------------------------------
  noneServer = await startServer(vaultPath, {
    NODE_ENV: "development",
    MCP_AUTH_MODE: undefined,
    MCP_AUTH_SECRET_KEY: undefined,
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
  });
  for (const prmPath of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const res = await fetch(new URL(prmPath, noneServer.baseUrl));
    assert.equal(res.status, 404, `none mode must return 404 for ${prmPath}`);
  }
  await stopServer(noneServer);
  noneServer = undefined;

  // -------------------------------------------------------------------------
  // 5. Mode oauth with OAUTH_RESOURCE_URL + MCP_AUTH_REQUIRED_SCOPES + JWKS
  // -------------------------------------------------------------------------
  const oauthPort = await unusedPort();
  const issuer = "https://issuer.example.test";
  const resourceUrl = `http://127.0.0.1:${oauthPort}/mcp`;
  const expectedMetadataUrl = `http://127.0.0.1:${oauthPort}/.well-known/oauth-protected-resource/mcp`;
  const allowedOrigin = "https://client.example.test";

  oauthServer = await startServer(
    vaultPath,
    {
      MCP_AUTH_MODE: "oauth",
      OAUTH_ISSUER_URL: issuer,
      OAUTH_AUDIENCE: resourceUrl,
      OAUTH_JWKS_URI: jwks.jwksUri,
      OAUTH_RESOURCE_URL: resourceUrl,
      MCP_AUTH_REQUIRED_SCOPES: "vault:read",
      MCP_ALLOWED_ORIGINS: allowedOrigin,
    },
    { port: oauthPort },
  );

  // 5a. RFC 9728 metadata endpoints (200) on both root and /mcp suffix
  for (const prmPath of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const res = await fetch(new URL(prmPath, oauthServer.baseUrl));
    assert.equal(res.status, 200, `oauth mode must return 200 for ${prmPath}`);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/u);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.match(res.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/u);
    const body = await res.json();
    assert.deepEqual(body, {
      resource: resourceUrl,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["vault:read"],
    });
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(vaultPath), false, "PRM must not leak vault path");
    assert.equal(serialized.includes(noteSecret), false, "PRM must not leak note content");
  }

  // Read-only check: POST on PRM returns 404
  const postPrm = await fetch(
    new URL("/.well-known/oauth-protected-resource", oauthServer.baseUrl),
    { method: "POST" },
  );
  assert.equal(postPrm.status, 404);

  // CORS / Origin enforcement on PRM
  const allowedOriginPrm = await fetch(
    new URL("/.well-known/oauth-protected-resource", oauthServer.baseUrl),
    { headers: { Origin: allowedOrigin } },
  );
  assert.equal(allowedOriginPrm.status, 200);
  assert.equal(allowedOriginPrm.headers.get("access-control-allow-origin"), allowedOrigin);
  assert.match(
    allowedOriginPrm.headers.get("access-control-expose-headers") ?? "",
    /WWW-Authenticate/iu,
  );

  const blockedOriginPrm = await fetch(
    new URL("/.well-known/oauth-protected-resource", oauthServer.baseUrl),
    { headers: { Origin: "https://blocked.example.test" } },
  );
  assert.equal(blockedOriginPrm.status, 403);
  assert.equal(
    blockedOriginPrm.headers.get("www-authenticate"),
    null,
    "origin denial 403 must not emit OAuth WWW-Authenticate",
  );

  // 5b. 401 without token -> WWW-Authenticate with resource_metadata (no error= per RFC 6750 §3.1)
  const noToken = await protocolRequest({ baseUrl: oauthServer.baseUrl, body: initBody });
  assert.equal(noToken.response.status, 401);
  assert.equal(noToken.response.headers.get("cache-control"), "no-store");
  assert.equal(
    noToken.response.headers.get("www-authenticate"),
    `Bearer resource_metadata="${expectedMetadataUrl}"`,
  );
  assert.equal(noToken.payload?.error?.code, -32010);
  assert.equal(noToken.payload?.error?.data?.applicationCode, "UNAUTHORIZED");

  const statuszNoToken = await fetch(new URL("/statusz", oauthServer.baseUrl));
  assert.equal(statuszNoToken.status, 401);
  assert.equal(
    statuszNoToken.headers.get("www-authenticate"),
    `Bearer resource_metadata="${expectedMetadataUrl}"`,
  );

  // 5c. 401 with forged / invalid / untrusted / azp-only / empty-scope tokens -> error="invalid_token"
  const expectedInvalidChallenge = `Bearer resource_metadata="${expectedMetadataUrl}", error="invalid_token"`;
  const fakeTokenRes = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: "not.a.valid.jwt",
    body: initBody,
  });
  assert.equal(fakeTokenRes.response.status, 401);
  assert.equal(fakeTokenRes.response.headers.get("www-authenticate"), expectedInvalidChallenge);

  const untrustedSigToken = await jwks.sign(
    { client_id: "oauth-client-1", sub: "user-1", scope: "vault:read" },
    { privateKey: jwks.untrustedPrivateKey, issuer, audience: resourceUrl },
  );
  const untrustedSigRes = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: untrustedSigToken,
    body: initBody,
  });
  assert.equal(untrustedSigRes.response.status, 401);
  assert.equal(untrustedSigRes.response.headers.get("www-authenticate"), expectedInvalidChallenge);

  // Strict RFC 9068 check: azp-only token without client_id/cid must be rejected
  const azpOnlyToken = await jwks.sign(
    { azp: "oauth-client-azp", sub: "user-1", scope: "vault:read" },
    { issuer, audience: resourceUrl },
  );
  const azpOnlyRes = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: azpOnlyToken,
    body: initBody,
  });
  assert.equal(azpOnlyRes.response.status, 401);
  assert.equal(azpOnlyRes.response.headers.get("www-authenticate"), expectedInvalidChallenge);

  const wrongAudToken = await jwks.sign(
    { client_id: "oauth-client-1", sub: "user-1", scope: "vault:read" },
    { issuer, audience: "https://other.example.test/mcp" },
  );
  const wrongAudRes = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: wrongAudToken,
    body: initBody,
  });
  assert.equal(wrongAudRes.response.status, 401);
  assert.equal(wrongAudRes.response.headers.get("www-authenticate"), expectedInvalidChallenge);

  // 5d. 403 when required scope is missing -> error="insufficient_scope"
  const wrongScopeToken = await jwks.sign(
    { client_id: "oauth-client-1", sub: "user-1", scope: "other:scope" },
    { issuer, audience: resourceUrl },
  );
  const wrongScopeRes = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: wrongScopeToken,
    body: initBody,
  });
  assert.equal(wrongScopeRes.response.status, 403);
  assert.equal(
    wrongScopeRes.response.headers.get("www-authenticate"),
    `Bearer resource_metadata="${expectedMetadataUrl}", error="insufficient_scope"`,
  );
  assert.equal(wrongScopeRes.payload?.error?.code, -32011);
  assert.equal(wrongScopeRes.payload?.error?.data?.applicationCode, "FORBIDDEN");
  assert.equal(JSON.stringify(wrongScopeRes.payload).includes("vault:read"), false);

  // 5e. 200 with valid asymmetric JWKS JWT + session continuity across token refresh
  const validToken1 = await jwks.sign(
    { client_id: "oauth-client-1", sub: "user-1", scope: "vault:read extra:read", jti: "tok-1" },
    { issuer, audience: resourceUrl },
  );
  const okStatusz = await fetch(new URL("/statusz", oauthServer.baseUrl), {
    headers: { Authorization: `Bearer ${validToken1}` },
  });
  assert.equal(okStatusz.status, 200);

  const initOk = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: validToken1,
    body: initBody,
  });
  assert.equal(initOk.response.status, 200, initOk.text);
  const sessionId = initOk.response.headers.get("mcp-session-id");
  assert.ok(sessionId);

  const notified = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: validToken1,
    sessionId,
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.ok([200, 202, 204].includes(notified.response.status));

  // Refreshed access token for the same {iss, client_id, sub} preserves the MCP session
  const validToken2 = await jwks.sign(
    { client_id: "oauth-client-1", sub: "user-1", scope: "vault:read", jti: "tok-2" },
    { issuer, audience: resourceUrl },
  );
  const readNote = await protocolRequest({
    baseUrl: oauthServer.baseUrl,
    token: validToken2,
    sessionId,
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "obsidian_read_note", arguments: { filePath: "Sample.md" } },
    },
  });
  assert.equal(readNote.response.status, 200, readNote.text);
  const readData = JSON.parse(readNote.payload.result.content[0].text);
  assert.match(readData.content, new RegExp(noteSecret, "u"));

  // Log privacy check
  const lastRequestId = readNote.response.headers.get("x-request-id");
  assert.ok(lastRequestId);
  await waitForPersistedCompletion(oauthServer, lastRequestId);
  const logs = await readAllLogs(oauthServer.logDir);
  for (const sensitive of [validToken1, validToken2, wrongScopeToken, azpOnlyToken, noteSecret, vaultPath]) {
    assert.equal(logs.includes(sensitive), false, "OAuth logs leaked sensitive value");
  }
  await stopServer(oauthServer);
  oauthServer = undefined;

  // -------------------------------------------------------------------------
  // 6. Mode oauth without OAUTH_RESOURCE_URL: PRM returns 404, WWW-Authenticate omits resource_metadata
  // -------------------------------------------------------------------------
  oauthNoResourceServer = await startServer(vaultPath, {
    MCP_AUTH_MODE: "oauth",
    OAUTH_ISSUER_URL: issuer,
    OAUTH_AUDIENCE: "api://optimike-no-prm",
    OAUTH_JWKS_URI: jwks.jwksUri,
    OAUTH_RESOURCE_URL: undefined,
    OAUTH_ALLOWED_SUBJECTS: "auth0|Allowed-Account",
  });
  for (const prmPath of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const res = await fetch(new URL(prmPath, oauthNoResourceServer.baseUrl));
    assert.equal(res.status, 404, `oauth mode without OAUTH_RESOURCE_URL must return 404 for ${prmPath}`);
  }
  const noPrm401 = await protocolRequest({ baseUrl: oauthNoResourceServer.baseUrl, body: initBody });
  assert.equal(noPrm401.response.status, 401);
  assert.equal(noPrm401.response.headers.get("www-authenticate"), 'Bearer realm="mcp"');
  const noPrmOtherAccount = await protocolRequest({
    baseUrl: oauthNoResourceServer.baseUrl,
    token: await jwks.sign(
      { client_id: "oauth-client-1", sub: "auth0|Other-Account", scope: "vault:read" },
      { issuer, audience: "api://optimike-no-prm" },
    ),
    body: initBody,
  });
  assert.equal(noPrmOtherAccount.response.status, 403);
  assert.equal(
    noPrmOtherAccount.response.headers.get("www-authenticate"),
    'Bearer realm="mcp"',
  );
  const noPrmInvalid = await protocolRequest({
    baseUrl: oauthNoResourceServer.baseUrl,
    token: "bad.jwt.value",
    body: initBody,
  });
  assert.equal(noPrmInvalid.response.status, 401);
  assert.equal(noPrmInvalid.response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
  await stopServer(oauthNoResourceServer);
  oauthNoResourceServer = undefined;

  // -------------------------------------------------------------------------
  // 7. Mode oauth with OAUTH_RESOURCE_URL and no MCP_AUTH_REQUIRED_SCOPES:
  //    omits scopes_supported and preserves exact configured issuer identifier
  // -------------------------------------------------------------------------
  const exactCasePortIssuer = "https://IDP.EXAMPLE.COM:443/realms/main";
  oauthNoScopesServer = await startServer(vaultPath, {
    MCP_AUTH_MODE: "oauth",
    OAUTH_ISSUER_URL: exactCasePortIssuer,
    OAUTH_AUDIENCE: "https://mcp.example.com/mcp",
    OAUTH_JWKS_URI: jwks.jwksUri,
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    MCP_AUTH_REQUIRED_SCOPES: undefined,
  });
  const noScopesPrm = await fetch(
    new URL("/.well-known/oauth-protected-resource", oauthNoScopesServer.baseUrl),
  );
  assert.equal(noScopesPrm.status, 200);
  const noScopesBody = await noScopesPrm.json();
  assert.equal("scopes_supported" in noScopesBody, false);
  assert.deepEqual(noScopesBody, {
    resource: "https://mcp.example.com/mcp",
    authorization_servers: [exactCasePortIssuer],
    bearer_methods_supported: ["header"],
  });
  const exactIssuerToken = await jwks.sign(
    { client_id: "oauth-client-exact", sub: "user-exact", scope: "vault:read" },
    { issuer: exactCasePortIssuer, audience: "https://mcp.example.com/mcp" },
  );
  const exactIssuerStatusz = await fetch(new URL("/statusz", oauthNoScopesServer.baseUrl), {
    headers: { Authorization: `Bearer ${exactIssuerToken}` },
  });
  assert.equal(
    exactIssuerStatusz.status,
    200,
    "exact configured issuer (uppercase host + explicit :443) must validate",
  );
  const normalizedIssuerToken = await jwks.sign(
    { client_id: "oauth-client-exact", sub: "user-exact", scope: "vault:read" },
    { issuer: "https://idp.example.com/realms/main", audience: "https://mcp.example.com/mcp" },
  );
  const normalizedIssuerStatusz = await fetch(new URL("/statusz", oauthNoScopesServer.baseUrl), {
    headers: { Authorization: `Bearer ${normalizedIssuerToken}` },
  });
  assert.equal(
    normalizedIssuerStatusz.status,
    401,
    "normalized issuer must not replace the exact configured issuer",
  );
  await waitForPersistedCompletion(
    oauthNoScopesServer,
    normalizedIssuerStatusz.headers.get("x-request-id"),
  );
  assert.deepEqual(await accountListStates(oauthNoScopesServer), [false]);
  await stopServer(oauthNoScopesServer);
  oauthNoScopesServer = undefined;

  // -------------------------------------------------------------------------
  // 8. OAUTH_ALLOWED_SUBJECTS: only the listed accounts pass, on every route
  // -------------------------------------------------------------------------
  const accountsPort = await unusedPort();
  const accountsResource = `http://127.0.0.1:${accountsPort}/mcp`;
  const allowedSubjects = [
    "auth0|Allowed-Account",
    "https://idp.example.test/users/42?tenant=a;b",
    "Allowed Account é",
  ];
  oauthAccountsServer = await startServer(
    vaultPath,
    {
      MCP_AUTH_MODE: "oauth",
      OAUTH_ISSUER_URL: issuer,
      OAUTH_AUDIENCE: accountsResource,
      OAUTH_JWKS_URI: jwks.jwksUri,
      OAUTH_RESOURCE_URL: accountsResource,
      MCP_AUTH_REQUIRED_SCOPES: "vault:read",
      OAUTH_ALLOWED_SUBJECTS: ` ${allowedSubjects[0]} , ${allowedSubjects[1]}\n${allowedSubjects[2]},`,
      MCP_LOG_LEVEL: "debug",
    },
    { port: accountsPort },
  );
  const accountsUrl = oauthAccountsServer.baseUrl;
  const accountToken = (claims) =>
    jwks.sign(
      { client_id: "oauth-client-1", scope: "vault:read", ...claims },
      { issuer, audience: accountsResource },
    );
  const statuszFor = async (claims) =>
    fetch(new URL("/statusz", accountsUrl), {
      headers: { Authorization: `Bearer ${await accountToken(claims)}` },
    });

  for (const sub of allowedSubjects) {
    const res = await statuszFor({ sub });
    assert.equal(res.status, 200, `listed account must pass: ${sub}`);
    const text = await res.text();
    for (const subject of allowedSubjects) {
      assert.equal(text.includes(subject), false, "/statusz must not expose the account list");
    }
  }
  const accountChallenge = `Bearer resource_metadata="http://127.0.0.1:${accountsPort}/.well-known/oauth-protected-resource/mcp"`;
  const assertAccountRefused = async (res, label) => {
    const text = await res.text();
    assert.equal(res.status, 403, `${label}: ${text}`);
    // An `error` code here would make MCP clients start a new sign-in.
    assert.equal(res.headers.get("www-authenticate"), accountChallenge, label);
    assert.equal(JSON.parse(text).error.data.applicationCode, "FORBIDDEN", label);
    for (const subject of [...allowedSubjects, "Other-Account"]) {
      assert.equal(text.includes(subject), false, `${label}: response must not name an account`);
    }
  };
  for (const [label, claims] of [
    ["other account", { sub: "auth0|Other-Account" }],
    ["missing sub", {}],
    ["empty sub", { sub: "" }],
    ["numeric sub", { sub: 42 }],
    ["array sub", { sub: [allowedSubjects[0]] }],
    ["other case", { sub: allowedSubjects[0].toLowerCase() }],
    ["prefix", { sub: allowedSubjects[0].slice(0, -1) }],
    ["outer space", { sub: `${allowedSubjects[0]} ` }],
    ["decomposed accent", { sub: allowedSubjects[2].normalize("NFD") }],
    ["other account without the scope", { sub: "auth0|Other-Account", scope: "other:scope" }],
  ]) {
    await assertAccountRefused(await statuszFor(claims), label);
  }

  // Another account of the same client is refused on every route, including on
  // a session that a listed account opened.
  const listedToken = await accountToken({ sub: allowedSubjects[0] });
  const otherToken = await accountToken({ sub: "auth0|Other-Account" });
  const accountInit = await protocolRequest({
    baseUrl: accountsUrl,
    token: listedToken,
    body: initBody,
  });
  assert.equal(accountInit.response.status, 200, accountInit.text);
  const accountSession = accountInit.response.headers.get("mcp-session-id");
  assert.ok(accountSession);
  for (const [method, route, sessionId] of [
    ["POST", "/mcp"],
    ["POST", "/mcp", accountSession],
    ["GET", "/mcp", accountSession],
    ["DELETE", "/mcp", accountSession],
    ["POST", "/mcp/standard"],
    ["POST", "/mcp/full"],
    ["GET", "/external-handoff"],
  ]) {
    const res = await fetch(new URL(route, accountsUrl), {
      method,
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${otherToken}`,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(initBody) } : {}),
    });
    await assertAccountRefused(res, `${method} ${route}${sessionId ? " on an open session" : ""}`);
  }
  const accountStatus = await protocolRequest({
    baseUrl: accountsUrl,
    token: listedToken,
    sessionId: accountSession,
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "obsidian_runtime_status", arguments: {} },
    },
  });
  assert.equal(accountStatus.response.status, 200, accountStatus.text);
  assert.ok(accountStatus.payload?.result?.content?.length, accountStatus.text);

  await waitForPersistedCompletion(
    oauthAccountsServer,
    accountStatus.response.headers.get("x-request-id"),
  );
  assert.deepEqual(await accountListStates(oauthAccountsServer), [true]);
  const accountLogs = await readAllLogs(oauthAccountsServer.logDir);
  assert.match(accountLogs, /"operation":"oauthAccountRejected"/u);
  for (const sensitive of [...allowedSubjects, "Other-Account", listedToken, otherToken]) {
    assert.equal(accountLogs.includes(sensitive), false, "logs must not name an account or a token");
    assert.equal(accountStatus.text.includes(sensitive), false, "runtime status must not name an account");
  }
  await stopServer(oauthAccountsServer);
  oauthAccountsServer = undefined;

  console.log(
    "PASS: RFC 9728 OAuth Protected Resource Metadata, WWW-Authenticate challenges, strict URL validation, RFC 9068 client_id enforcement, JWKS verification, account allowlist, and jwt/none isolation verified",
  );
} finally {
  await stopServer(oauthAccountsServer);
  await stopServer(oauthNoScopesServer);
  await stopServer(oauthNoResourceServer);
  await stopServer(oauthServer);
  await stopServer(noneServer);
  await stopServer(jwtServer);
  await jwks.close();
  await rm(sandbox, { recursive: true, force: true });
}
