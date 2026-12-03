#!/usr/bin/env node
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mock } from "node:test";
import { syncBuiltinESMExports } from "node:module";

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "verified-local-")));
const vault = await fs.realpath(await fs.mkdtemp(path.join(temp, "Édition-")));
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
let clientSocket;
let serverEndpoints;
let clientEndpoints;
function endpoints(socket) {
  return {
    localAddress: socket.localAddress, localPort: socket.localPort, remoteAddress: socket.remoteAddress,
    remotePort: socket.remotePort, connecting: socket.connecting, destroyed: socket.destroyed,
  };
}
let servedRoot = vault;
let bridgeState = "open";
let challenges = 0;
let attempts = 0;
const requests = new EventEmitter();
const clientRequests = channel("http.client.request.created");
const captureSocket = ({ request }) => {
  if (!request.hasHeader("x-optimike-instructions-challenge")) return;
  attempts++;
  requests.emit("attempt");
  request.once("response", response => { clientEndpoints = endpoints(response.socket); });
  request.once("socket", socket => {
    clientSocket = socket;
    if (attempts === 1) {
      // The Windows runner returned no remotePort on its connected client socket.
      Object.defineProperty(socket, "remotePort", { value: undefined });
    }
  });
};
clientRequests.subscribe(captureSocket);
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer fixture") return res.writeHead(401).end();
  if (req.url === "/extensions/obsidian-atomic-write-bridge/status") {
    challenges++;
    requests.emit("challenge");
    if (bridgeState === "silent") return;
    if (busy) await delay(2600);
    if (res.destroyed) return;
    const root = await fs.realpath(servedRoot);
    const stat = await fs.lstat(root, { bigint: true });
    const proof = createHash("sha256").update(JSON.stringify([
      "vault-instructions-root-v1", req.headers["x-optimike-instructions-challenge"],
      os.hostname(), os.userInfo().username, process.geteuid?.(), process.getegid?.(),
      process.getgroups?.().sort((a, b) => a - b), root, req.socket.remotePort, req.socket.localPort,
      String(stat.dev), String(stat.ino), String(stat.birthtimeNs),
    ])).digest("hex");
    serverEndpoints = endpoints(req.socket);
    attestation = res;
    res.writeHead(200, { "X-Optimike-Instructions-Proof": proof }).flushHeaders();
    return;
  }
  probes++;
  if (bridgeState === "silent") return;
  if (busy) await delay(2600);
  const name = decodeURIComponent(req.url.slice("/vault/".length));
  const content = new Map([["AGENTS.md", rootRules], [relative, servedRoot === copy ? "Other vault rules" : "Local rules\n"]]).get(name);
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
  busy = false;
  let refreshed;
  const service = new ObsidianRestApiService();
  local = defaultVaultInstructionsRuntime(service, { async updateCacheForFile(p) { refreshed = p; } });
  await local.source.prepare();
  if (local.source.kind !== "filesystem") await diagnoseFixtureProof(service);
  assert.equal(local.source.kind, "filesystem", "the fixture and backend must agree on the initial lease");

  const beforeRestart = challenges;
  await withWriteTool(local, async ({ read, write, writes }) => {
    for (const file of ["AGENTS.md", relative]) await read(file);
    const before = probes;
    busy = true;
    await dropLease();
    await delay(3000); // Replay the requested offset from the observed TCP close.
    const challengesAtWrite = challenges;
    const result = await write();
    assert.equal(result.vaultInstructions.complete, true, JSON.stringify(result));
    assert.equal(writes(), 1);
    assert.equal(challengesAtWrite, beforeRestart + 1, "the challenge preceded the write");
    assert.equal(probes, before, "the first enforce check after restart used disk");
    assert.equal(challenges, beforeRestart + 1, "one fresh challenge, without a file request");
  });
  console.log("Restart + 3 s, REST at 2600 ms: enforce verified both previously served files on disk");

  const before = probes;
  assert.equal(await local.source.read("AGENTS.md"), restText, "match the REST UTF-8 decoder before digesting or counting bytes");
  const observed = await rules(local);
  assert.equal(digest(local, observed.files), digest(rest, expected.files));
  assert.deepEqual(observed, expected);
  await local.refreshCachedInstructionFile(relative);
  assert.equal(refreshed, relative);
  assert.equal(probes, before, "the verified source makes no REST file requests");
  console.log("Verified disk with slow REST: same digest and cache refresh");

  busy = false;
  // A single shared REST socket must remain available, even with the lease held.
  const restLimit = http.globalAgent.maxSockets;
  try {
    http.globalAgent.maxSockets = 1;
    assert.ok(!Object.values(http.globalAgent.sockets).flat().includes(clientSocket));
    const read = await service.readVaultTextBounded("AGENTS.md", { maxBytes: 1024 });
    assert.deepEqual(read, { status: "ok", body: restText });
  } finally {
    http.globalAgent.maxSockets = restLimit;
  }
  assert.equal(challenges, beforeRestart + 1);

  const nextChallenge = () => core.withDeadline(once(requests, "challenge"), 5000);
  bridgeState = "silent";
  const silent = nextChallenge();
  await dropLease();
  await silent;
  const beforeSilent = probes;
  await withWriteTool(local, assertUnavailableModes);
  assert.equal(probes, beforeSilent, "a pending handshake consumed only the evaluation budget");
  local.source.close();

  // Desktop returns on the same port with a different directory and different rules.
  bridgeState = "open";
  local = createRuntime();
  await local.source.prepare();
  servedRoot = copy;
  const changedVault = nextChallenge();
  await dropLease();
  await changedVault;
  await local.source.prepare();
  assert.equal(local.source.kind, "rest");
  assert.equal(await local.source.read(relative), "Other vault rules");
  console.log("Silent restart refused enforce and marked advise unverified; changed vault served its own REST rules");

  servedRoot = vault;
  local = createRuntime();
  await local.source.prepare();
  await checkBackoff(local.source);

  busy = true;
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
    await withWriteTool(local, assertUnavailableModes);
  } finally {
    releaseRead();
    io.mock.restore();
    syncBuiltinESMExports();
    await Promise.all(pendingCloses);
  }

  const pinned = await source.snapshot();
  await fs.rename(vault, path.join(temp, "original"));
  await fs.rename(copy, vault);
  await assert.rejects(() => source.read("Missing/AGENTS.md"), fails("source_error"));
  await dropLease();
  assert.throws(() => pinned.confirm(), fails("source_error"), "an evaluation cannot finish under a revoked proof");
  assert.deepEqual(await rules(local), expected, "a revoked binding returns to the REST view");
  console.log("Wrong root, links, I/O failures, mode semantics and revoked proof passed");
} finally {
  clientRequests.unsubscribe(captureSocket);
  local?.source.close?.();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await fs.rm(temp, { recursive: true, force: true });
}

async function diagnoseFixtureProof(service) {
  const { inspectInstructionsRoot, instructionsRootProof } = await import("../dist/services/vaultInstructionsRoot.js");
  const root = await inspectInstructionsRoot(vault);
  const challenge = "7cdd14a5-43eb-43a7-b89d-04b23710ea19";
  let lease;
  try {
    lease = await service.attestInstructionsRoot(challenge, AbortSignal.timeout(5000));
    assert.ok(lease.connected(), "fixture lease is still open");
    assert.equal(lease.proof, instructionsRootProof(challenge, root.path, root.stat, lease.clientPort, lease.serverPort));
  } finally {
    console.error("Synthetic proof endpoints", { clientEndpoints, serverEndpoints, inodeAvailable: Boolean(root.stat.ino) });
    lease?.close();
  }
}

async function dropLease() {
  assert.equal(clientSocket.localPort, attestation.socket.remotePort);
  const closed = once(clientSocket, "close");
  attestation.destroy();
  await core.withDeadline(closed, 5000);
}

async function checkBackoff(source) {
  const before = attempts;
  const port = server.address().port;
  const watchdog = setTimeout(() => { throw new Error("Offline retry fixture stalled"); }, 10_000);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    mock.timers.tick(60_000);
    await source.prepare();
    assert.equal(attempts, before, "a live lease sends no keepalive challenges");
    const stopped = once(server, "close");
    server.close();
    await dropLease();
    await stopped;
    for (const ms of [1000, 2000, 5000, 15000, 15000, 15000]) {
      const attempted = once(requests, "attempt", { signal: AbortSignal.timeout(5000) });
      mock.timers.tick(ms);
      await attempted;
      await source.prepare(); // Join this outgoing challenge until connection refusal.
    }
    mock.timers.tick(7000);
    await source.prepare();
    assert.equal(attempts - before, 6, "six challenges during a 60-second outage");
    source.close();
    mock.timers.tick(60_000);
    await source.prepare();
    assert.equal(attempts - before, 6);
  } finally {
    mock.timers.reset();
    clearTimeout(watchdog);
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  }
  console.log("Closed listener: six outgoing challenges in 60 simulated seconds");
}

async function withWriteTool(runtime, test) {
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
  mcp.registerTool("obsidian_read_note", {
    inputSchema: mcpSchema({ filePath: z.string() }),
  }, async ({ filePath }) => ({
    content: [{ type: "text", text: JSON.stringify({ content: filePath === relative ? "Local rules\n" : rootRules.slice(1) }) }],
  }));
  const client = new Client({ name: "fixture", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  await client.connect(b);
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  try {
    await test({
      runtime, writes: () => writes,
      read: filePath => call("obsidian_read_note", { filePath }),
      write: () => call("obsidian_manage_tags", { operation: "add", filePath: "Projects/Note.md" }),
    });
  } finally {
    await client.close();
    await mcp.close();
  }
}

async function assertUnavailableModes({ runtime, write, writes }) {
  const refused = await write();
  assert.equal(refused.error.details.reasonCode, "vault_instructions_unavailable");
  assert.equal(refused.vaultInstructions.unavailableReason, "timeout");
  assert.equal(writes(), 0);
  runtime.settings.defaultMode = "advise";
  try {
    const { vaultInstructions } = await write();
    assert.equal(vaultInstructions.verified, false);
    assert.equal(vaultInstructions.unavailableReason, "timeout");
    assert.equal(writes(), 1);
  } finally {
    runtime.settings.defaultMode = "enforce";
  }
}
