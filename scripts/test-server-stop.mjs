// SIGTERM while clients are connected: the shared HTTP server must answer its
// running calls, close its journals and exit within the 10 seconds of
// `docker stop`. DIST=<directory> runs the same tests on another build.
import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";

const DIST = path.resolve(process.env.DIST ?? "dist");
const DOCKER_STOP_MS = 10_000;
const NOTE = "Fixture/Stop.md";
const BEFORE = "---\ncréation: 2026-08-13\n---\nbefore\n", AFTER = "---\ncréation: 2026-08-13\n---\nafter\n";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (condition, label, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await condition()); await wait(25)) assert.ok(Date.now() < end, `not reached within ${ms} ms: ${label}`);
};

/** A loopback Obsidian whose write waits for `release()`, then happens even if the caller has gone. */
async function startObsidian() {
  const binding = sha("server-stop-fixture");
  let release, content = BEFORE;
  const released = new Promise((done) => { release = done; });
  const site = { writes: 0, arrived: 0, release, content: () => content };
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {}, route = request.url.replace("/extensions/obsidian-atomic-write-bridge", "");
    const send = (status, payload) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    if (route === "/") return send(200, { service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "5.0.2" } });
    if (route === "/status") return send(200, { ok: true, contractVersion: 1, plugin: { id: "obsidian-atomic-write-bridge", version: "0.10.1" },
      frontmatterFormat: { contractVersion: 1, supported: true }, limits: { markdownOnly: true },
      backend: { kind: "obsidian-vault-process", bindingFingerprint: binding, atomicCas: true, writeEnabled: true } });
    if (route === "/frontmatter/format") return send(200, await nativeFormatFixture(binding).inspectFrontmatterFormat(body.yaml));
    if (route === "/notes/read") return send(200, { ok: true, contractVersion: 1, path: NOTE, content, sha256: sha(content), size: Buffer.byteLength(content), bindingFingerprint: binding });
    if (route === "/notes/cas") {
      site.arrived += 1;
      await released;
      const beforeSha256 = sha(content);
      assert.equal(body.expectedSha256, beforeSha256);
      content = body.nextContent;
      site.writes += 1;
      return send(200, { ok: true, contractVersion: 1, path: NOTE, beforeSha256, afterSha256: sha(content), size: Buffer.byteLength(content), bindingFingerprint: binding });
    }
    return send(404, { error: "not_found" });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  site.baseUrl = `http://127.0.0.1:${server.address().port}`;
  site.close = () => { release(); server.closeAllConnections(); return new Promise((done) => server.close(done)); };
  return site;
}

let sites = 0;
async function withServer(mode, use) {
  const root = path.join(isolatedStateDirectory, `stop-${++sites}`), cleanups = [];
  fs.mkdirSync(root, { recursive: true });
  // The server only logs inside its own project.
  const logs = path.join(DIST, "../.tmp", `server-stop-${process.pid}-${sites}`);
  cleanups.push(() => fs.rmSync(logs, { recursive: true, force: true }));
  const obsidian = await startObsidian();
  const port = await new Promise((done) => { const probe = http.createServer().listen(0, "127.0.0.1", () => { const { port: free } = probe.address(); probe.close(() => done(free)); }); });
  const env = { PATH: process.env.PATH, HOME: root, ...isolatedStateEnv(), NODE_ENV: "test", MCP_PROTOCOL_MODE: mode, MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(port), MCP_HTTP_PORT_RETRIES: "0",
    MCP_LOG_LEVEL: "error", MCP_WRITE_MODE: "full", MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: path.join(root, "journal.sqlite"), LOGS_DIR: logs,
    OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_BASE_URL: obsidian.baseUrl, OBSIDIAN_API_KEY: "fixture-only", OBSIDIAN_VERIFY_SSL: "false", OBSIDIAN_ENABLE_CACHE: "false",
    OBSIDIAN_STARTUP_MAX_RETRIES: "1", OBSIDIAN_STARTUP_RETRY_DELAY_MS: "1", SEMANTIC_SEARCH_PREWARM: "false", ENABLE_QUERY_EMBEDDING: "false" };
  const connect = async (transport) => {
    const client = new Client({ name: "server-stop", version: "1" });
    cleanups.push(() => client.close().catch(() => undefined));
    await client.connect(transport);
    return async (name, args = {}) => {
      const answer = await client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });
      const text = answer.content.map((item) => item.text ?? "").join("\n");
      return { isError: answer.isError === true, body: JSON.parse(text) };
    };
  };
  const start = async () => {
    const child = spawn(process.execPath, [path.join(DIST, "index.js")], { env: { ...env, MCP_TRANSPORT_TYPE: "http" }, stdio: "ignore" });
    const exited = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal, at: Date.now() })));
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
    await until(() => assert.equal(child.exitCode, null, "the server did not start") ?? fetch(`http://127.0.0.1:${port}/healthz`).then((answer) => answer.ok, () => false), "the server answers /healthz", 60_000);
    // The signal handlers are the last step of the start, just after the port opens.
    await wait(300);
    return {
      signal: () => child.kill("SIGTERM"),
      async stopped(since) {
        const end = await Promise.race([exited, wait(since + DOCKER_STOP_MS - Date.now())]);
        assert.ok(end, `the server is still running ${DOCKER_STOP_MS} ms after SIGTERM`);
        assert.deepEqual({ code: end.code, signal: end.signal }, { code: 0, signal: null });
        // An open journal keeps its write-ahead log beside it.
        assert.deepEqual(fs.readdirSync(root).filter((name) => /-(?:wal|shm)$/u.test(name)), [], "the journal is closed");
        return end.at - since;
      },
    };
  };
  try {
    return await use({ obsidian, start,
      http: () => connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))),
      relay: () => connect(new StdioClientTransport({ command: process.execPath, args: [path.join(DIST, "stdio-proxy.js")], stderr: "ignore",
        env: { ...env, MCP_TRANSPORT_TYPE: "stdio", MCP_PROXY_REQUIRE_EXISTING_BACKEND: "true" } })) });
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await obsidian.close();
  }
}

/** A sealed plan, and its write held inside Obsidian. */
async function heldWrite({ obsidian, http: open }) {
  const call = await open(), other = await open();
  const plan = (await call("obsidian_note_replace_plan", { path: NOTE, nextContent: AFTER, idempotencyKey: "stop" })).body;
  assert.equal(plan.phase, "planned", JSON.stringify(plan));
  const answer = call("obsidian_note_replace_apply", { planRef: plan.planRef, idempotencyKey: "stop" }).catch((error) => ({ lost: error }));
  await until(() => obsidian.arrived === 1, "the write reaches Obsidian");
  return { plan, answer, other };
}

// On Windows, kill() ends the process at once: no signal reaches the server.
const options = { skip: process.platform === "win32" && "SIGTERM cannot be handled on Windows", timeout: 90_000 };

for (const mode of ["legacy", "dual"]) test(`an idle relay and an idle application do not hold the stop (${mode})`, options, () => withServer(mode, async (site) => {
  const server = await site.start();
  const relay = await site.relay(), application = await site.http();
  for (const call of [relay, application]) assert.equal((await call("obsidian_runtime_status")).isError, false);
  const since = Date.now();
  server.signal();
  const elapsed = await server.stopped(since);
  assert.ok(elapsed < 3_000, `nothing was running, yet the stop took ${elapsed} ms`);
  console.log(`stop (${mode}, idle clients): ${elapsed} ms`);
  await site.start();
  assert.equal((await relay("obsidian_runtime_status")).isError, false, "the relay finds the next server");
}));

for (const signals of [1, 2]) test(`a running write is answered before the exit (${signals} SIGTERM)`, options, () => withServer("legacy", async (site) => {
  const server = await site.start();
  const { plan, answer, other } = await heldWrite(site);
  const since = Date.now();
  server.signal();
  await wait(300);
  if (signals === 2) server.signal();
  // An application already connected gets no further answer from the old server.
  await assert.rejects(other("obsidian_runtime_status"), "a new request is refused");
  await wait(1_200);
  site.obsidian.release();
  const result = await answer;
  assert.equal(result.body?.outcome, "committed", String(result.lost ?? JSON.stringify(result.body)));
  console.log(`stop (write of 1.5 s, ${signals} SIGTERM): ${await server.stopped(since)} ms`);
  assert.equal(site.obsidian.writes, 1);
  await site.start();
  const status = (await (await site.http())("obsidian_note_replace_status", { planRef: plan.planRef })).body;
  assert.equal(status.outcome, "committed", JSON.stringify(status));
}));

test("a write longer than the limit is cut, never reported as done or as not done", options, () => withServer("legacy", async (site) => {
  const server = await site.start();
  const { plan, answer } = await heldWrite(site);
  const since = Date.now();
  server.signal();
  console.log(`stop (write without an end): ${await server.stopped(since)} ms`);
  const result = await answer;
  assert.ok(result.lost, `the client got an answer: ${JSON.stringify(result.body)}`);
  await site.start();
  const call = await site.http(), status = async () => (await call("obsidian_note_replace_status", { planRef: plan.planRef })).body;
  // Obsidian has not written yet, and still can.
  const pending = await status();
  console.log(`status before the write: ${pending.phase}/${pending.outcome}`);
  assert.ok(!["committed", "not_applied", "rejected"].includes(pending.outcome) && pending.phase !== "planned", JSON.stringify(pending));
  site.obsidian.release();
  await until(() => site.obsidian.writes === 1, "Obsidian finishes the write");
  await until(async () => (await status()).outcome === "committed", "the status finds the write", 45_000);
  assert.equal(site.obsidian.content(), AFTER);
}));
