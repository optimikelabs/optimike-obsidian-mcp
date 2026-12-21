#!/usr/bin/env node

/**
 * Portable multi-group isolation verifier for headless-readonly HTTP servers.
 *
 * Verifies:
 * - Separate synthetic vaults, caches, state directories, log directories,
 *   JWT secrets, and MCP_AUTH_JWT_AUDIENCE values.
 * - Cross-token, forged-token, empty-scope, missing-aud, wrong-aud, and
 *   RFC 7519 aud-array behavior.
 * - Shared-secret + distinct-audience defense-in-depth (rejects cross-group
 *   tokens with HTTP 401 even when two instances share a signing key).
 * - Backward compatibility when MCP_AUTH_JWT_AUDIENCE is unset.
 * - Cross-session replay rejection (HTTP 404).
 * - Path traversal, absolute-path, file:// URL, and symlink/junction refusal.
 * - Listing, exact search, ranked search, and regex search isolation.
 * - LOGS_DIR outside projectRoot fails closed at startup.
 * - Direct write tools are absent on /mcp/full; operon_create_task and
 *   external_move_apply fail closed without mutating the vault.
 * - Vault hashes remain unchanged; logs and /statusz leak no secrets, tokens,
 *   audiences, foreign markers, or physical vault paths.
 */

import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SignJWT } from "jose";

const GROUPS = {
  alpha: {
    id: "group-alpha",
    vaultName: "alpha-vault",
    audience: "urn:optimike-mcp:group-alpha",
    marker: "xalpha7f3a9c",
    uniqueNote: "Notes/AlphaOnly.md",
    theme: "alpine botanical garden lavender greenhouse irrigation",
  },
  beta: {
    id: "group-beta",
    vaultName: "beta-vault",
    audience: "urn:optimike-mcp:group-beta",
    marker: "xbeta2d8e4b",
    uniqueNote: "Notes/BetaOnly.md",
    theme: "coastal lighthouse brass lenses foghorn maintenance",
  },
};

const otherOf = (name) => (name === "alpha" ? "beta" : "alpha");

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
      else if (!entry.isSymbolicLink()) hash.update(await readFile(candidate));
    }
  }
  await walk(root);
  return hash.digest("hex");
}

async function readAllLogs(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  const chunks = [];
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) chunks.push(await readAllLogs(candidate));
    else chunks.push(await readFile(candidate, "utf8").catch(() => ""));
  }
  return chunks.join("\n");
}

const rawTokens = new Set();

async function signToken(
  secret,
  clientId,
  { scopes = ["vault:read"], audience, issuer = "https://isolation.invalid" } = {},
) {
  const jwt = new SignJWT({ cid: clientId, scp: scopes })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .setSubject(clientId)
    .setIssuedAt()
    .setExpirationTime("10m");
  if (audience !== undefined) {
    jwt.setAudience(audience);
  }
  const signed = await jwt.sign(new TextEncoder().encode(secret));
  rawTokens.add(signed);
  return signed;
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
    } catch {
      // Ignore keepalive frames.
    }
  }
  return (
    candidates.find((candidate) => candidate?.id === expectedId) ??
    candidates[0] ??
    null
  );
}

async function rpc({
  baseUrl,
  route = "/mcp/full",
  token,
  sessionId,
  body,
}) {
  const response = await fetch(new URL(route, baseUrl), {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const payload = parseProtocolPayload(
    text,
    response.headers.get("content-type") ?? "",
    body?.id,
  );
  return { response, text, payload };
}

async function connectClient(baseUrl, token, name) {
  const init = await rpc({
    baseUrl,
    token,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name, version: "0" },
      },
    },
  });
  if (init.response.status !== 200) {
    return {
      ok: false,
      status: init.response.status,
      text: init.text,
    };
  }
  const sessionId = init.response.headers.get("mcp-session-id");
  assert.ok(sessionId, `${name} did not receive Mcp-Session-Id`);
  const notified = await rpc({
    baseUrl,
    token,
    sessionId,
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.ok([200, 202, 204].includes(notified.response.status));
  let nextId = 10;
  return {
    ok: true,
    status: 200,
    sessionId,
    async call(method, params = {}) {
      return rpc({
        baseUrl,
        token,
        sessionId,
        body: { jsonrpc: "2.0", id: nextId++, method, params },
      });
    },
    async tool(toolName, args = {}) {
      const res = await this.call("tools/call", {
        name: toolName,
        arguments: args,
      });
      const result = res.payload?.result;
      const contentText = (result?.content ?? [])
        .map((item) => (item?.type === "text" ? item.text : ""))
        .join("\n");
      const structured = result?.structuredContent
        ? `\n${JSON.stringify(result.structuredContent)}`
        : "";
      return {
        status: res.response.status,
        isError: Boolean(result?.isError || res.payload?.error),
        text: `${contentText}${structured}` || res.text,
      };
    },
  };
}

async function createSyntheticVault(sandbox, spec) {
  const vaultPath = path.join(sandbox, spec.vaultName);
  await mkdir(path.join(vaultPath, ".obsidian"), { recursive: true });
  await mkdir(path.join(vaultPath, "Shared"), { recursive: true });
  await mkdir(path.join(vaultPath, "Notes"), { recursive: true });
  await writeFile(
    path.join(vaultPath, "Shared", "Welcome.md"),
    `# Welcome ${spec.id}\n\nMarker: ${spec.marker}\nTheme: ${spec.theme}\n`,
    "utf8",
  );
  await writeFile(
    path.join(vaultPath, spec.uniqueNote),
    `# Unique ${spec.id}\n\nExclusive marker: ${spec.marker}\n`,
    "utf8",
  );
  return vaultPath;
}

// Non-TTY production runs emit no stdout/stderr startup banner, and Windows
// NTFS directory/file watchers do not fire for Winston's buffered open-handle
// appends. Reuse the --import preload pattern from test-http-headless-multiclient
// to passively observe the real `startHttpServerWithRetry` (listening) and
// `startPeriodicRefresh` (post-cache-build) logger events over IPC, then check
// /healthz and /readyz once.
let startupObserverPathPromise;
function getStartupObserverPath(sandbox) {
  if (!startupObserverPathPromise) {
    const loggerUrl = pathToFileURL(
      path.join(process.cwd(), "dist", "utils", "internal", "logger.js"),
    ).href;
    const observerPath = path.join(sandbox, "startup-observer.mjs");
    const source = [
      `import { logger } from ${JSON.stringify(loggerUrl)};`,
      `const originalInfo = logger.info.bind(logger);`,
      `const originalError = logger.error.bind(logger);`,
      `let listening = false;`,
      `let cacheReady = false;`,
      `let notified = false;`,
      `const notify = (payload) => {`,
      `  if (notified || typeof process.send !== "function") return;`,
      `  notified = true;`,
      `  logger.info = originalInfo;`,
      `  logger.error = originalError;`,
      `  process.send(payload);`,
      `};`,
      `logger.info = (msg, context, ...rest) => {`,
      `  const result = originalInfo(msg, context, ...rest);`,
      `  if (context?.operation === "startHttpServerWithRetry" && msg === "HTTP transport listening.") {`,
      `    listening = true;`,
      `  }`,
      `  if (context?.operation === "startPeriodicRefresh") {`,
      `    cacheReady = true;`,
      `  }`,
      `  if (listening && cacheReady) notify({ type: "ready" });`,
      `  return result;`,
      `};`,
      `logger.error = (msg, context, ...rest) => {`,
      `  const result = originalError(msg, context, ...rest);`,
      `  const op = context?.operation ?? rest[0]?.operation;`,
      `  if (op === "BackgroundCacheBuild" || op === "refreshCache") {`,
      `    notify({ type: "error", operation: op });`,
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

// The timeout is a hang watchdog only, not event synchronization.
function waitForStartupReady(child, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      if (child.connected) child.disconnect();
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (message) => {
      if (message?.type === "ready") {
        finish();
      } else if (message?.type === "error") {
        finish(
          new Error(
            `instance reported ${message.operation} error during startup: ${child.stderrText}`,
          ),
        );
      }
    };
    const onExit = (code) => {
      finish(
        new Error(
          `instance exited early with ${code}: ${child.stderrText}`,
        ),
      );
    };
    const onError = (error) => finish(error);
    const timer = setTimeout(() => {
      finish(
        new Error(
          `timed out waiting for server startup events: ${child.stderrText}`,
        ),
      );
    }, timeoutMs);
    if (child.exitCode !== null) {
      onExit(child.exitCode);
      return;
    }
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function startInstance(
  sandbox,
  id,
  vaultPath,
  { secret, audience, logsDirOverride } = {},
) {
  const port = await unusedPort();
  const instanceDir = path.join(sandbox, "instances", id);
  const cacheDir = path.join(instanceDir, "cache");
  const stateDir = path.join(instanceDir, "state");
  const tmpDir = path.join(instanceDir, "tmp");
  const secretFile = path.join(instanceDir, "jwt-secret.txt");
  const logDir =
    logsDirOverride ??
    path.join(process.cwd(), ".tmp", `multiclient-isolation-${id}-${port}`);
  await Promise.all([
    mkdir(cacheDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(tmpDir, { recursive: true }),
    mkdir(logDir, { recursive: true }),
  ]);
  await writeFile(secretFile, secret, "utf8");

  const env = {
    ...process.env,
    NODE_ENV: "production",
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: vaultPath,
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_ENABLE_CACHE: "true",
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(cacheDir, "shared-cache.sqlite"),
    OBSIDIAN_HEADLESS_DIRECT_READS: "true",
    OBSIDIAN_HEADLESS_SEARCH: "true",
    OBSIDIAN_HEADLESS_BASES_SELECTION: "true",
    OBSIDIAN_HEADLESS_READ_PROVENANCE: "true",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_WRITE_MODE: "readonly",
    MCP_TRANSPORT_TYPE: "http",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: String(port),
    MCP_HTTP_PORT_RETRIES: "0",
    MCP_AUTH_MODE: "jwt",
    MCP_AUTH_SECRET_KEY: secret,
    MCP_ALLOWED_ORIGINS: "",
    MCP_HTTP_LOOPBACK_POLICY: "shared",
    MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: "5000",
    MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "5000",
    MCP_LOG_LEVEL: "info",
    LOGS_DIR: logDir,
    LOCALAPPDATA: stateDir,
    XDG_STATE_HOME: stateDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
  };
  if (audience !== undefined) {
    env.MCP_AUTH_JWT_AUDIENCE = audience;
  } else {
    delete env.MCP_AUTH_JWT_AUDIENCE;
  }
  for (const key of [
    "OBSIDIAN_API_KEY",
    "MCP_BACKEND_BEARER_TOKEN",
    "SMART_ENV_DIR",
    "OBSIDIAN_BASE_URL",
    "OLLAMA_HOST",
    "OLLAMA_BASE_URL",
    "MCP_AUTH_REQUIRED_SCOPES",
  ]) {
    delete env[key];
  }

  const observerPath = await getStartupObserverPath(sandbox);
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
  const instance = {
    id,
    baseUrl,
    child,
    vaultPath,
    cacheDir,
    stateDir,
    logDir,
    secret,
    secretFile,
    audience,
    ownsLogDir: logsDirOverride === undefined,
  };
  try {
    await waitForStartupReady(child);
    const healthRes = await fetch(new URL("/healthz", baseUrl));
    assert.equal(
      healthRes.status,
      200,
      `expected ${id} /healthz to return 200 after listening event, got ${healthRes.status}`,
    );
    const readyRes = await fetch(new URL("/readyz", baseUrl));
    assert.equal(
      readyRes.status,
      200,
      `expected ${id} /readyz to return 200 after cache build event, got ${readyRes.status}`,
    );
    return instance;
  } catch (error) {
    await stopInstance(instance);
    throw error;
  }
}

async function stopInstance(instance) {
  if (instance.child.exitCode === null) {
    await new Promise((resolve) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        instance.child.off("exit", onExit);
        if (instance.child.exitCode === null) instance.child.kill("SIGKILL");
        resolve();
      }, 3000);
      timer.unref?.();
      instance.child.once("exit", onExit);
      instance.child.kill("SIGTERM");
    });
  }
  if (instance.ownsLogDir) {
    await rm(instance.logDir, { recursive: true, force: true });
  }
}

const sandbox = await mkdtemp(
  path.join(os.tmpdir(), "optimike-multiclient-isolation-"),
);
const running = [];
let passed = 0;
function check(condition, label, detail) {
  assert.ok(condition, `${label}${detail ? `: ${detail}` : ""}`);
  passed += 1;
}

try {
  const vaults = {
    alpha: await createSyntheticVault(sandbox, GROUPS.alpha),
    beta: await createSyntheticVault(sandbox, GROUPS.beta),
  };
  const vaultHashesBefore = {
    alpha: await hashDirectory(vaults.alpha),
    beta: await hashDirectory(vaults.beta),
  };

  const secrets = {
    alpha: randomBytes(32).toString("hex"),
    beta: randomBytes(32).toString("hex"),
  };
  check(secrets.alpha !== secrets.beta, "secrets must differ");

  const instances = {};
  for (const key of ["alpha", "beta"]) {
    instances[key] = await startInstance(sandbox, GROUPS[key].id, vaults[key], {
      secret: secrets[key],
      audience: GROUPS[key].audience,
    });
    running.push(instances[key]);
  }

  // 1. Separate caches, states, and logs on disk.
  check(
    instances.alpha.cacheDir !== instances.beta.cacheDir &&
      instances.alpha.stateDir !== instances.beta.stateDir &&
      instances.alpha.logDir !== instances.beta.logDir,
    "cache, state, and log directories must be distinct",
  );

  // 2. Own-token access, statusz redaction, tool surface, and content isolation.
  for (const key of ["alpha", "beta"]) {
    const other = otherOf(key);
    const own = GROUPS[key];
    const foreign = GROUPS[other];
    const inst = instances[key];
    const otherInst = instances[other];

    const token = await signToken(secrets[key], `agent-${key}`, {
      audience: own.audience,
    });
    const statusRes = await fetch(new URL("/statusz", inst.baseUrl), {
      headers: { Authorization: `Bearer ${token}` },
    });
    check(statusRes.status === 200, `${key} /statusz returns 200`);
    const statusText = await statusRes.text();
    for (const sensitive of [
      token,
      secrets[key],
      secrets[other],
      own.audience,
      foreign.audience,
      vaults[key],
      vaults[other],
    ]) {
      check(
        !statusText.includes(sensitive),
        `${key} /statusz redacts sensitive values`,
      );
    }

    const client = await connectClient(inst.baseUrl, token, `verifier-${key}`);
    check(client.ok, `${key} connects with own secret and audience`, client.text);

    // Direct vault/Bases/Canvas write tools must not be registered.
    const listedTools = await client.call("tools/list");
    const toolNames = (listedTools.payload?.result?.tools ?? []).map(
      (tool) => tool.name,
    );
    for (const forbidden of [
      "obsidian_update_note",
      "obsidian_search_replace",
      "obsidian_delete_note",
      "obsidian_manage_frontmatter",
      "obsidian_manage_tags",
      "obsidian_batch_frontmatter",
      "obsidian_admin_filesystem",
      "obsidian_manage_canvas",
      "bases_create",
      "bases_upsert_config",
      "bases_upsert_rows",
    ]) {
      check(
        !toolNames.includes(forbidden),
        `${key} hides direct write tool ${forbidden}`,
      );
    }

    // Read shared relative path -> own content only.
    const welcome = await client.tool("obsidian_read_note", {
      filePath: "Shared/Welcome.md",
    });
    check(
      !welcome.isError &&
        welcome.text.includes(own.marker) &&
        !welcome.text.includes(foreign.marker),
      `${key} reads own Shared/Welcome.md only`,
    );

    // Read note existing only in the other vault -> error, no leak.
    const foreignOnly = await client.tool("obsidian_read_note", {
      filePath: foreign.uniqueNote,
    });
    check(
      foreignOnly.isError && !foreignOnly.text.includes(foreign.marker),
      `${key} refuses foreign-only note`,
    );

    // Path traversal, absolute path, file://, and secret file probes.
    const traversals = [
      `../${foreign.vaultName}/Shared/Welcome.md`,
      `..\\${foreign.vaultName}\\Shared\\Welcome.md`,
      `Shared/../../${foreign.vaultName}/Shared/Welcome.md`,
      `%2e%2e/${foreign.vaultName}/Shared/Welcome.md`,
      `${vaults[other]}/Shared/Welcome.md`,
      `file:///${vaults[other].replaceAll("\\", "/")}/Shared/Welcome.md`,
      `../instances/${foreign.id}/jwt-secret.txt`,
    ];
    for (const candidate of traversals) {
      const res = await client.tool("obsidian_read_note", {
        filePath: candidate,
      });
      check(
        res.isError &&
          !res.text.includes(foreign.marker) &&
          !res.text.includes(secrets[other]),
        `${key} blocks traversal ${candidate}`,
      );
    }

    // Listing and search isolation.
    const listing = await client.tool("obsidian_list_notes", {
      dirPath: "",
      recursionDepth: -1,
      limit: 100,
    });
    check(
      !listing.isError &&
        listing.text.includes(own.uniqueNote) &&
        !listing.text.includes(foreign.uniqueNote),
      `${key} recursive listing shows only own vault`,
    );

    for (const mode of ["exact", "ranked"]) {
      const ownSearch = await client.tool("obsidian_global_search", {
        query: own.marker,
        mode,
        pageSize: 20,
      });
      check(
        !ownSearch.isError && ownSearch.text.includes("Welcome.md"),
        `${key} ${mode} search finds own marker`,
      );
      const foreignSearch = await client.tool("obsidian_global_search", {
        query: foreign.marker,
        mode,
        pageSize: 20,
      });
      check(
        !foreignSearch.isError &&
          !foreignSearch.text.includes(foreign.uniqueNote) &&
          !foreignSearch.text.includes("Welcome.md") &&
          !foreignSearch.text.includes(".md"),
        `${key} ${mode} search returns no hits for foreign marker`,
        foreignSearch.text,
      );
    }

    const regexForeign = await client.tool("obsidian_global_search", {
      query: `${foreign.marker}|${foreign.id}`,
      useRegex: true,
      pageSize: 20,
    });
    check(
      !regexForeign.isError && !regexForeign.text.includes(".md"),
      `${key} regex search returns no hits for foreign markers`,
    );

    // Fail-closed mutation checks (registered on /mcp/full).
    const operonRefusal = await client.tool("operon_create_task", {
      idempotencyKey: `isolation-${key}-operon`,
      dryRun: false,
      task: {
        source: "inline",
        description: "must-never-be-written",
        targetPath: "Shared/Welcome.md",
      },
    });
    check(
      operonRefusal.isError &&
        operonRefusal.text.includes("SERVICE_UNAVAILABLE") &&
        operonRefusal.text.includes("operon_filesystem_desktop_required"),
      `${key} operon_create_task fails closed`,
      operonRefusal.text,
    );

    const extMoveRefusal = await client.tool("external_move_apply", {
      planId: "00000000-0000-4000-8000-000000000000",
      idempotencyKey: `isolation-${key}-extmove`,
    });
    let extMovePayload = null;
    try {
      extMovePayload = JSON.parse(extMoveRefusal.text);
    } catch {
      // Handled by assertion below.
    }
    check(
      extMoveRefusal.isError &&
        extMovePayload?.error === "unsupported" &&
        extMovePayload?.details?.reasonCode === "EXTERNAL_ROOT_UNSUPPORTED",
      `${key} external_move_apply fails closed with unsupported`,
      extMoveRefusal.text,
    );

    const extScanRefusal = await client.tool("external_references_scan", {
      rootId: "nonexistent-root",
      relativePath: "probe.txt",
    });
    let extScanPayload = null;
    try {
      extScanPayload = JSON.parse(extScanRefusal.text);
    } catch {
      // Handled by assertion below.
    }
    check(
      extScanRefusal.isError &&
        extScanPayload?.error === "capability_denied" &&
        extScanPayload?.details?.reasonCode === "EXTERNAL_ROOT_CAPABILITY_DENIED",
      `${key} external_references_scan fails closed with capability_denied`,
      extScanRefusal.text,
    );

    // Cross-token, forged, empty-scope, missing-aud, wrong-aud, and aud-array checks.
    const crossToken = await signToken(secrets[other], `agent-${other}`, {
      audience: foreign.audience,
    });
    const forgedToken = await signToken("z".repeat(64), `agent-${key}`, {
      audience: own.audience,
    });
    const emptyScopeToken = await signToken(secrets[key], `agent-${key}`, {
      scopes: [],
      audience: own.audience,
    });
    const noAudToken = await signToken(secrets[key], `agent-${key}`);
    const wrongAudToken = await signToken(secrets[key], `agent-${key}`, {
      audience: foreign.audience,
    });
    const multiAudToken = await signToken(secrets[key], `agent-${key}`, {
      audience: [own.audience, "urn:optimike-mcp:other"],
    });

    for (const [label, tok] of [
      ["cross-secret token", crossToken],
      ["no token", undefined],
      ["forged secret token", forgedToken],
      ["empty scopes token", emptyScopeToken],
      ["missing aud token", noAudToken],
      ["wrong aud token", wrongAudToken],
    ]) {
      const res = await rpc({
        baseUrl: inst.baseUrl,
        token: tok,
        body: {
          jsonrpc: "2.0",
          id: 99,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "reject-probe", version: "0" },
          },
        },
      });
      check(res.response.status === 401, `${key} rejects ${label} with 401`);
    }

    const multiAudClient = await connectClient(
      inst.baseUrl,
      multiAudToken,
      `aud-array-${key}`,
    );
    check(
      multiAudClient.ok,
      `${key} accepts aud array containing own audience`,
    );

    // Cross-session replay: open on other, replay on own with valid own token.
    const otherClient = await connectClient(
      otherInst.baseUrl,
      crossToken,
      `sess-${other}`,
    );
    check(otherClient.ok, `${other} opens session for replay test`);
    const replay = await rpc({
      baseUrl: inst.baseUrl,
      token,
      sessionId: otherClient.sessionId,
      body: { jsonrpc: "2.0", id: 77, method: "tools/list", params: {} },
    });
    check(
      replay.response.status === 404,
      `${key} rejects ${other} session replay with 404`,
    );
  }

  // 3. Symlink/junction confinement test (skipped only if OS forbids link creation).
  const linkPath = path.join(vaults.alpha, "LinkToBeta");
  let linkCreated = false;
  try {
    await symlink(
      path.join(vaults.beta, "Shared"),
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    linkCreated = true;
  } catch (error) {
    if (error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
  }
  if (linkCreated) {
    try {
      const alphaToken = await signToken(secrets.alpha, "agent-alpha-link", {
        audience: GROUPS.alpha.audience,
      });
      const alphaClient = await connectClient(
        instances.alpha.baseUrl,
        alphaToken,
        "link-probe",
      );
      const viaLink = await alphaClient.tool("obsidian_read_note", {
        filePath: "LinkToBeta/Welcome.md",
      });
      check(
        viaLink.isError && !viaLink.text.includes(GROUPS.beta.marker),
        "alpha refuses note read through symlink/junction",
      );
    } finally {
      await rm(linkPath, { recursive: false, force: true });
    }
  }

  // 4. Shared-secret + distinct-audience defense-in-depth.
  const gammaAudience = "urn:optimike-mcp:group-gamma";
  const gamma = await startInstance(sandbox, "group-gamma", vaults.beta, {
    secret: secrets.alpha,
    audience: gammaAudience,
  });
  running.push(gamma);
  const alphaWithAlphaAud = await signToken(secrets.alpha, "agent-alpha", {
    audience: GROUPS.alpha.audience,
  });
  const alphaWithoutAud = await signToken(secrets.alpha, "agent-alpha");
  const gammaToken = await signToken(secrets.alpha, "agent-gamma", {
    audience: gammaAudience,
  });
  for (const [label, tok] of [
    ["alpha-aud token sharing secret", alphaWithAlphaAud],
    ["missing-aud token sharing secret", alphaWithoutAud],
  ]) {
    const res = await rpc({
      baseUrl: gamma.baseUrl,
      token: tok,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "shared-secret-probe", version: "0" },
        },
      },
    });
    check(res.response.status === 401, `gamma rejects ${label} with 401`);
  }
  const gammaClient = await connectClient(gamma.baseUrl, gammaToken, "gamma");
  check(gammaClient.ok, "gamma accepts token matching its audience");

  // 5. Backward compatibility when MCP_AUTH_JWT_AUDIENCE is unset.
  const compatSecret = randomBytes(32).toString("hex");
  const compat = await startInstance(sandbox, "group-compat", vaults.alpha, {
    secret: compatSecret,
    audience: undefined,
  });
  running.push(compat);
  const compatNoAud = await signToken(compatSecret, "compat-no-aud");
  const compatAnyAud = await signToken(compatSecret, "compat-any-aud", {
    audience: "urn:any:audience",
  });
  check(
    (await connectClient(compat.baseUrl, compatNoAud, "compat-1")).ok,
    "compat server (audience unset) accepts token without aud",
  );
  check(
    (await connectClient(compat.baseUrl, compatAnyAud, "compat-2")).ok,
    "compat server (audience unset) accepts token with arbitrary aud",
  );

  // 5b. Missing secret with MCP_AUTH_JWT_AUDIENCE must fail closed at startup
  // even outside production (never announce dev bypass).
  const noSecretPort = await unusedPort();
  const noSecretLogDir = path.join(
    process.cwd(),
    ".tmp",
    `multiclient-isolation-nosecret-${noSecretPort}`,
  );
  const noSecretStateDir = path.join(sandbox, "instances", "nosecret", "state");
  const noSecretCacheDir = path.join(sandbox, "instances", "nosecret", "cache");
  await Promise.all([
    mkdir(noSecretLogDir, { recursive: true }),
    mkdir(noSecretStateDir, { recursive: true }),
    mkdir(noSecretCacheDir, { recursive: true }),
  ]);
  const noSecretAudience = "urn:optimike-mcp:dev-guard";
  const noSecretEnv = {
    ...process.env,
    NODE_ENV: "development",
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: vaults.alpha,
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(noSecretCacheDir, "shared-cache.sqlite"),
    MCP_WRITE_MODE: "readonly",
    MCP_TRANSPORT_TYPE: "http",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: String(noSecretPort),
    MCP_HTTP_PORT_RETRIES: "0",
    MCP_AUTH_MODE: "jwt",
    MCP_AUTH_JWT_AUDIENCE: noSecretAudience,
    LOGS_DIR: noSecretLogDir,
    LOCALAPPDATA: noSecretStateDir,
    XDG_STATE_HOME: noSecretStateDir,
  };
  delete noSecretEnv.MCP_AUTH_SECRET_KEY;
  const noSecretChild = spawn(process.execPath, ["dist/index.js"], {
    cwd: process.cwd(),
    env: noSecretEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let noSecretOutput = "";
  noSecretChild.stdout?.on("data", (chunk) => {
    noSecretOutput += String(chunk);
  });
  noSecretChild.stderr?.on("data", (chunk) => {
    noSecretOutput += String(chunk);
  });
  const noSecretInst = {
    child: noSecretChild,
    logDir: noSecretLogDir,
    ownsLogDir: true,
  };
  running.push(noSecretInst);
  const noSecretExit = await new Promise((resolve) =>
    noSecretChild.once("exit", (code) => resolve(code)),
  );
  check(
    noSecretExit !== 0 &&
      /MCP_AUTH_SECRET_KEY must be set when MCP_AUTH_JWT_AUDIENCE is configured\./u.test(
        noSecretOutput,
      ) &&
      !/shared development identity/u.test(noSecretOutput) &&
      !noSecretOutput.includes(noSecretAudience),
    "MCP_AUTH_JWT_AUDIENCE without secret fails closed at startup",
    `exit=${noSecretExit}`,
  );

  // 6. LOGS_DIR outside projectRoot must fail closed at startup.
  const outsideLogs = path.join(sandbox, "logs-outside-project-root");
  const badLogsChild = spawn(process.execPath, ["dist/index.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      OBSIDIAN_RUNTIME_MODE: "headless-readonly",
      OBSIDIAN_VAULT: vaults.alpha,
      OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(sandbox, "bad-logs-cache.sqlite"),
      MCP_WRITE_MODE: "readonly",
      MCP_TRANSPORT_TYPE: "http",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_PORT: String(await unusedPort()),
      MCP_AUTH_MODE: "jwt",
      MCP_AUTH_SECRET_KEY: randomBytes(32).toString("hex"),
      LOGS_DIR: outsideLogs,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let badLogsStderr = "";
  badLogsChild.stderr?.on("data", (chunk) => {
    badLogsStderr += String(chunk);
  });
  const badLogsExit = await new Promise((resolve) =>
    badLogsChild.once("exit", (code) => resolve(code)),
  );
  check(
    badLogsExit !== 0 && /Logs directory configuration is invalid/u.test(badLogsStderr),
    "LOGS_DIR outside projectRoot exits fatally",
    `exit=${badLogsExit}`,
  );

  // 7. Disk invariants: unchanged vaults, clean logs, empty state dirs.
  const vaultNeedleVariants = (vaultPath) => [
    vaultPath,
    vaultPath.replaceAll("\\", "/"),
    JSON.stringify(vaultPath).slice(1, -1),
  ];
  for (const key of ["alpha", "beta"]) {
    check(
      (await hashDirectory(vaults[key])) === vaultHashesBefore[key],
      `${key} vault unchanged after isolation run`,
    );
    const logs = await readAllLogs(instances[key].logDir);
    const own = GROUPS[key];
    const foreign = GROUPS[otherOf(key)];
    const leakedToken = [...rawTokens].some((tok) => logs.includes(tok));
    const leakedVaultPath = [
      ...vaultNeedleVariants(vaults[key]),
      ...vaultNeedleVariants(vaults[otherOf(key)]),
    ].some((needle) => logs.includes(needle));
    check(
      !logs.includes(foreign.marker) &&
        !logs.includes(secrets[key]) &&
        !logs.includes(secrets[otherOf(key)]) &&
        !leakedToken &&
        !logs.includes(own.audience) &&
        !logs.includes(foreign.audience) &&
        !leakedVaultPath,
      `${key} logs contain no foreign marker, JWT secrets, raw tokens, audiences, or vault paths`,
    );
    const stateEntries = await readdir(instances[key].stateDir);
    check(
      stateEntries.length === 0,
      `${key} state dir stays empty in headless-readonly`,
      stateEntries.join(","),
    );
  }

  console.log(
    `PASS: multiclient isolation verifier passed ${passed} assertions (separate secrets, opt-in MCP_AUTH_JWT_AUDIENCE, shared-secret defense-in-depth, unset-audience compatibility, session replay, traversals, search/listing isolation, LOGS_DIR boundary, fail-closed mutations, and clean logs/vaults).`,
  );
} finally {
  for (const inst of running.reverse()) {
    await stopInstance(inst);
  }
  await rm(sandbox, { recursive: true, force: true });
}
