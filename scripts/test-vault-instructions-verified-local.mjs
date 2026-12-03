#!/usr/bin/env node
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mock } from "node:test";
import { syncBuiltinESMExports } from "node:module";

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "verified-local-")));
const vault = path.join(temp, "served");
const copy = path.join(temp, "copy");
const rootRules = "\uFEFF\uFEFF# Root\r\n";
const relative = "Projects/AGENTS.md";
for (const root of [vault, copy]) {
  await fs.mkdir(path.join(root, "Projects"), { recursive: true });
  await fs.writeFile(path.join(root, "AGENTS.md"), rootRules);
}
await fs.writeFile(path.join(vault, relative), "Local rules\n");
let busy = false;
let probes = 0;
let attestation;
let pauseHandshake;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer fixture") return res.writeHead(401).end();
  if (req.url === "/extensions/obsidian-atomic-write-bridge/status") {
    if (pauseHandshake) {
      pauseHandshake.arrived.resolve();
      await pauseHandshake.release.promise;
    }
    const stat = await fs.lstat(vault, { bigint: true });
    const proof = createHash("sha256").update(JSON.stringify([
      "vault-instructions-root-v1", req.headers["x-optimike-instructions-challenge"],
      os.hostname(), os.userInfo().username, process.geteuid?.(), process.getegid?.(),
      process.getgroups?.().sort((a, b) => a - b), vault, req.socket.remotePort, req.socket.localPort,
      String(stat.dev), String(stat.ino), String(stat.birthtimeNs),
    ])).digest("hex");
    attestation = res;
    res.writeHead(200, { "X-Optimike-Instructions-Proof": proof }).flushHeaders();
    return;
  }
  probes++;
  if (busy) await delay(2600);
  const name = decodeURIComponent(req.url.slice("/vault/".length));
  const content = new Map([["AGENTS.md", rootRules], [relative, "Local rules\n"]]).get(name);
  if (!content) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "text/markdown" }).end(content);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
Object.assign(process.env, {
  NODE_ENV: "test", OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_API_KEY: "fixture",
  OBSIDIAN_BASE_URL: `http://127.0.0.1:${server.address().port}`, OBSIDIAN_VAULT: vault,
  MCP_VAULT_INSTRUCTIONS_SOURCE: "verified-local", MCP_VAULT_INSTRUCTIONS: "enforce",
  MCP_LOG_LEVEL: "error",
});
const { config } = await import("../dist/config/index.js");
const { defaultVaultInstructionsRuntime } = await import("../dist/mcp-server/vaultInstructionsRuntime.js");
const { ObsidianRestApiService } = await import("../dist/services/obsidianRestAPI/service.js");
const core = await import("../dist/services/vaultInstructions.js");
const createRuntime = (cache) => defaultVaultInstructionsRuntime(new ObsidianRestApiService(), cache);
const rules = (runtime) => core.currentInstructionRules(runtime.source, runtime.settings.names,
  [{ path: "Projects/Note.md" }], { limiter: runtime.probeLimiter });
const digest = (runtime, files) => core.vaultInstructionsRulesDigest(runtime.settings.vaultId, runtime.settings.names, files);
const fails = (reason) => error => error instanceof core.VaultInstructionsUnavailableError && error.reason === reason;
let local;
try {
  const selected = config.vaultInstructionsSource;
  config.vaultInstructionsSource = "rest";
  const rest = createRuntime();
  const expected = await rules(rest);
  const restText = await rest.source.read("AGENTS.md");
  assert.deepEqual(expected.files.map(f => f.path), ["AGENTS.md", relative]);
  assert.equal(attestation, undefined, "default REST never requests a disk proof");
  busy = true;
  await assert.rejects(() => rules(rest), fails("timeout"));
  console.log("REST at 2600 ms: timeout");
  config.vaultInstructionsSource = selected;
  let refreshed;
  pauseHandshake = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  local = createRuntime({ async updateCacheForFile(p) { refreshed = p; } });
  if (local.source.prepare) {
    await core.withDeadline(pauseHandshake.arrived.promise, 5000);
    await assert.rejects(() => rules(local), fails("timeout"), "REST stays authoritative during verification");
    pauseHandshake.release.resolve();
    await local.source.prepare();
    pauseHandshake = undefined;
  }
  const before = probes;
  assert.equal(await local.source.read("AGENTS.md"), restText, "match the REST UTF-8 decoder before digesting or counting bytes");
  const observed = await rules(local);
  assert.equal(digest(local, observed.files), digest(rest, expected.files));
  assert.deepEqual(observed, expected);
  await local.refreshCachedInstructionFile(relative);
  assert.equal(refreshed, relative);
  assert.equal(probes, before, "the verified source makes no REST file requests");
  console.log("Verified disk with slow REST: same digest and cache refresh");

  config.obsidianVaultPath = copy;
  const wrong = createRuntime({ async updateCacheForFile() { assert.fail("unverified cache refresh"); } });
  await wrong.source.prepare();
  await assert.rejects(() => rules(wrong), fails("timeout"));
  busy = false;
  assert.deepEqual(await rules(wrong), expected, "identical root rules cannot bind another directory");
  await wrong.refreshCachedInstructionFile(relative);

  config.obsidianVaultPath = vault;
  local = createRuntime();
  await local.source.prepare();
  const source = local.source;
  assert.equal(await source.read("Missing/Nested/AGENTS.md"), null);
  await assert.rejects(() => source.read("../copy/AGENTS.md"), fails("source_error"));
  const accented = "Café".normalize("NFD");
  await fs.mkdir(path.join(vault, accented));
  await fs.writeFile(path.join(vault, accented, "AGENTS.md"), "Accented folder rules");
  const aliases = await core.currentInstructionRules(source, ["AGENTS.md"], [{ path: "Café/Note.md" }]);
  assert.deepEqual(aliases.files.map(f => f.path.normalize("NFC")), ["AGENTS.md", "Café/AGENTS.md"]);
  const file = path.join(vault, relative);
  await fs.writeFile(file, Buffer.alloc(core.VAULT_INSTRUCTIONS_LIMITS.maxFileBytes + 1));
  await assert.rejects(() => source.read(relative), fails("too_large"));
  await fs.unlink(file);
  await fs.mkdir(file);
  await assert.rejects(() => source.read(relative), fails("source_error"));
  await fs.rmdir(file);

  const link = path.join(vault, "Alias");
  await fs.symlink(copy, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(() => source.read("Alias/Missing/AGENTS.md"), fails("source_error"));
  if (process.platform !== "win32") {
    await fs.symlink(path.join(copy, "absent"), file);
    await assert.rejects(() => source.read(relative), fails("source_error"));
    await fs.unlink(file);
  }
  await fs.writeFile(file, "Local rules\n");

  if (process.platform !== "win32" && process.getuid() !== 0) {
    await fs.chmod(file, 0);
    try {
      await assert.rejects(() => source.read(relative), fails("source_error"));
    } finally {
      await fs.chmod(file, 0o600);
    }
  }

  // Inject OS failures on the opened fixture only, including a premature EOF.
  // This also exercises EACCES as root in CI and on hosts without POSIX modes.
  const realOpen = fs.open.bind(fs);
  const pendingCloses = [];
  let fault = "denied";
  let releaseRead;
  const blocked = new Promise(resolve => { releaseRead = resolve; });
  const io = mock.method(fs, "open", async (name, ...args) => {
    if (name !== file) return realOpen(name, ...args);
    if (fault === "denied") throw Object.assign(new Error("denied"), { code: "EACCES" });
    const handle = await realOpen(name, ...args);
    const closed = Promise.withResolvers();
    pendingCloses.push(closed.promise);
    const closeFile = handle.close.bind(handle);
    handle.close = async () => {
      try { await closeFile(); } finally { closed.resolve(); }
    };
    handle.read = async () => {
      if (fault === "stalled") await blocked;
      return { bytesRead: 0 };
    };
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => source.read(relative), fails("source_error"));
    fault = "partial";
    await assert.rejects(() => source.read(relative), fails("source_error"));
    fault = "stalled";
    await checkWriteModes(local);
  } finally {
    releaseRead();
    io.mock.restore();
    syncBuiltinESMExports();
    await Promise.all(pendingCloses);
  }

  const pinned = source.snapshot();
  await fs.rename(vault, path.join(temp, "original"));
  await fs.rename(copy, vault);
  await assert.rejects(() => source.read("Missing/AGENTS.md"), fails("source_error"));
  const socket = Object.values(http.globalAgent.sockets).flat()
    .find(connection => connection.localPort === attestation.socket.remotePort);
  assert.ok(socket, "the loopback fixture owns the client side of the proof stream");
  const disconnected = once(socket, "close");
  attestation.destroy();
  await core.withDeadline(disconnected, 5000);
  assert.throws(() => pinned.confirm(), fails("source_error"), "an evaluation cannot finish under a revoked proof");
  assert.deepEqual(await rules(local), expected, "a revoked binding returns to the REST view");
  console.log("Wrong root, links, I/O failures, mode semantics and revoked proof passed");
} finally {
  pauseHandshake?.release.resolve();
  local?.source.close?.();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await fs.rm(temp, { recursive: true, force: true });
}

async function checkWriteModes(runtime) {
  const { Client } = await import("@modelcontextprotocol/client");
  const { McpServer, InMemoryTransport } = await import("@modelcontextprotocol/server");
  const { z } = await import("zod/v3");
  const { mcpSchema } = await import("../dist/mcp-server/mcpSchema.js");
  const { installMcpToolPublicErrorBoundary } = await import("../dist/mcp-server/toolErrorBoundary.js");
  const { installVaultInstructionsGate } = await import("../dist/mcp-server/vaultInstructionsGate.js");
  const mcp = new McpServer({ name: "fixture", version: "1" });
  installMcpToolPublicErrorBoundary(mcp);
  installVaultInstructionsGate(mcp, runtime);
  let writes = 0;
  mcp.registerTool("obsidian_manage_tags", {
    inputSchema: mcpSchema({ operation: z.literal("add"), filePath: z.string() }),
  }, async () => {
    writes++;
    return { content: [{ type: "text", text: "{}" }] };
  });
  const client = new Client({ name: "fixture", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  await client.connect(b);
  const call = () => client.callTool({ name: "obsidian_manage_tags",
    arguments: { operation: "add", filePath: "Projects/Note.md" } });
  try {
    const refused = await call();
    const details = JSON.parse(refused.content[0].text);
    assert.equal(details.error.details.reasonCode, "vault_instructions_unavailable");
    assert.equal(details.vaultInstructions.unavailableReason, "timeout");
    assert.equal(writes, 0);
    runtime.settings.defaultMode = "advise";
    const allowed = await call();
    const report = JSON.parse(allowed.content[0].text).vaultInstructions;
    assert.equal(report.verified, false);
    assert.equal(report.unavailableReason, "timeout");
    assert.equal(writes, 1);
  } finally {
    await client.close();
    await mcp.close();
  }
}
