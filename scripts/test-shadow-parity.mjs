import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = await mkdtemp(path.join(os.tmpdir(), "optimike-shadow-test-"));
const vault = path.join(root, "vault");
await mkdir(vault);
Object.assign(process.env, {
  OBSIDIAN_VAULT: vault,
  OBSIDIAN_RUNTIME_MODE: "headless-readonly",
  OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:",
});
const { ShadowRunner } = await import("../dist/services/shadowParity/runner.js");
const { compareShadow } = await import("../dist/services/shadowParity/compare.js");
const { installShadowTransport } = await import("../dist/mcp-server/transports/shadowTransport.js");
const { appendShadowRecord, setShadowPaused, shadowDataPath, shadowReport } =
  await import("../dist/services/shadowParity/journal.js");
const executable = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const job = {
  tool: "obsidian_read_note", args: { filePath: "Fixture.md" },
  live: { content: [{ type: "text", text: JSON.stringify({ content: "live synthetic text" }) }] },
};
const rest = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/") {
    res.end(JSON.stringify({ service: "Obsidian Local REST API", authenticated: true,
      versions: { obsidian: "fixture", self: "fixture" } }));
  } else if (req.url === "/vault/Fixture.md") {
    res.end(JSON.stringify({ path: "Fixture.md", content: "live synthetic text",
      stat: { ctime: 1, mtime: 2, size: 19 }, frontmatter: {}, tags: [] }));
  } else {
    res.statusCode = 404;
    res.end("{}");
  }
});

async function vaultFingerprint() {
  const rows = [];
  for (const file of (await readdir(vault)).sort()) {
    const absolute = path.join(vault, file);
    const data = await readFile(absolute);
    rows.push([file, (await stat(absolute)).mtimeMs, createHash("sha256").update(data).digest("hex")]);
  }
  return rows;
}

async function client(enabled) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [executable], cwd: root, stderr: "ignore",
    env: {
      SystemRoot: process.env.SystemRoot ?? "",
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      OBSIDIAN_RUNTIME_MODE: "live",
      OBSIDIAN_BASE_URL: "http://127.0.0.1:" + rest.address().port,
      OBSIDIAN_API_KEY: "synthetic-credential",
      OBSIDIAN_VAULT: vault,
      OBSIDIAN_ENABLE_CACHE: "false",
      SEMANTIC_SEARCH_PREWARM: "false",
      MCP_WRITE_MODE: "readonly",
      MCP_TRANSPORT_TYPE: "stdio",
      MCP_SHADOW_PARITY: String(enabled),
      MCP_SHADOW_SAMPLE_RATE: "1",
      MCP_SHADOW_BUDGET_MS: "15000",
      MCP_SHADOW_COLD_BUDGET_MS: "15000",
      MCP_SHADOW_MIN_INTERVAL_MS: "1000",
    },
  });
  const connection = new Client({ name: "shadow-test", version: "1" });
  await connection.connect(transport);
  return connection;
}

const request = { name: job.tool, arguments: job.args };
const cleanup = [];
try {
  await writeFile(path.join(vault, "Fixture.md"), "disk synthetic text");
  await writeFile(path.join(vault, "Fixture.base"), "views: []\n");
  const original = await vaultFingerprint();
  await mkdir(shadowDataPath(), { recursive: true });
  await new Promise((resolve, reject) => rest.listen(0, "127.0.0.1", resolve).once("error", reject));
  const plain = await client(false);
  cleanup.push(() => plain.close());
  const mirrored = await client(true);
  cleanup.push(() => mirrored.close());

  const watcher = watch(shadowDataPath(), { signal: AbortSignal.timeout(20_000) });
  const recorded = (async () => {
    for await (const { filename } of watcher) {
      if (filename !== "shadow.jsonl") continue;
      const lines = await readFile(path.join(shadowDataPath(), filename), "utf8");
      if (lines.endsWith("\n")) return JSON.parse(lines.trim().split("\n")[0]);
    }
    throw new Error("No shadow record received.");
  })();
  recorded.catch(() => {});
  const live = await plain.callTool(request);
  const withShadow = await mirrored.callTool(request);
  assert.deepEqual(withShadow, live, "mirror altered the live result");
  const record = await recorded;
  assert.deepEqual(record.categories, ["value"], record.reason);
  assert.deepEqual(record.paths, ["Fixture.md"]);
  assert.match(record.argumentsHash, /^[a-f0-9]{64}$/u);
  assert.equal(record.replica.lagMsUpperBound, null);
  assert.doesNotMatch(JSON.stringify(record), /synthetic text/);
  assert.deepEqual(await vaultFingerprint(), original, "the mirror modified the vault");

  const isolated = path.join(root, "isolated-journal");
  await mkdir(isolated);
  const runner = new ShadowRunner({ vault, roots: [vault], sample: 1, queue: 1, budgetMs: 15_000, intervalMs: 0 });
  cleanup.push(() => runner.close());
  const refusal = await runner.run({
    tool: "bases_query", args: { base_id: "Fixture.base", view: "Native view" },
    live: { content: [{ type: "text", text: JSON.stringify({ rows: [], total: 0 }) }] },
  }, isolated);
  assert.deepEqual(refusal.categories, ["refusal"]);
  const unsupportedFilter = await runner.run({
    tool: "operon_query_saved_filter", args: { filterSetId: "synthetic" },
    live: { content: [{ type: "text", text: JSON.stringify({ tasks: [], total: 0 }) }] },
  }, isolated);
  assert.deepEqual(unsupportedFilter.categories, ["refusal"]);
  await setShadowPaused(isolated, true);
  await appendShadowRecord(isolated, record);
  assert.deepEqual(await readdir(isolated), ["paused"]);
  await setShadowPaused(isolated, false);
  for (let i = 0; i < 3; i++) await appendShadowRecord(isolated, {
    ...record, replica: { ...record.replica, lagMsUpperBound: 1000 },
  }, 420);
  const report = await shadowReport(isolated);
  assert.equal(report.tools.obsidian_read_note.agreementRate, 0);
  assert.equal(report.replicaLagMs.p95, 1000);
  assert.equal((await readdir(isolated)).length, 2, "rotation retains one archive");

  // No timing race against a fast fake job: a cold Node process cannot handle
  // a call before the zero-delay watchdog is armed in the parent.
  const short = new ShadowRunner({ vault, roots: [vault], sample: 1, queue: 1, budgetMs: 0, intervalMs: 0 });
  cleanup.push(() => short.close());
  const timeout = await short.run(job, isolated);
  assert.equal(timeout.reason, "budget");
  assert.deepEqual(await vaultFingerprint(), original);

  const tasks = ["a", "b", "c"].map((operonId, i) => ({ operonId, path: operonId + ".md", line: 1 + i }));
  const groups = new Map(tasks.map((task, i) => [[task.operonId, task.path, task.line].join("\0"), i < 2 ? 0 : 1]));
  function compareOrder(sequence) {
    return compareShadow("operon_query_saved_filter", { tasks: sequence }, { tasks }, {}, groups).categories;
  }
  assert.deepEqual(compareOrder([tasks[1], tasks[0], tasks[2]]), ["agreement"]);
  assert.deepEqual(compareOrder([tasks[2], tasks[1], tasks[0]]), ["order"]);

  let delivered = false;
  let acknowledge;
  const transport = { start: async () => {}, send: () => new Promise(resolve => { acknowledge = resolve; }) };
  installShadowTransport(transport, { reserve: () => true, release: () => {}, delivered: () => { delivered = true; } });
  await transport.start();
  transport.onmessage({ id: 1, method: "tools/call", params: request });
  const sending = transport.send({ id: 1, result: live });
  assert.equal(delivered, false);
  acknowledge();
  await sending;
  assert.equal(delivered, true);

  const measure = async (connection, count) => {
    const timings = [];
    for (let i = 0; i < count; i++) {
      const started = performance.now();
      const answer = await connection.callTool(request);
      assert.equal(answer.isError, false);
      timings.push(performance.now() - started);
    }
    return timings;
  };
  await measure(plain, 10);
  await measure(mirrored, 10);
  const plainTimes = [];
  const mirroredTimes = [];
  for (let batch = 0; batch < 4; batch++) {
    for (const [connection, samples] of batch % 2
      ? [[mirrored, mirroredTimes], [plain, plainTimes]]
      : [[plain, plainTimes], [mirrored, mirroredTimes]]) {
      samples.push(...await measure(connection, 40));
    }
  }
  const percentiles = (values) => {
    const sorted = values.sort((a, b) => a - b);
    return Object.fromEntries([["p50", 0.5], ["p95", 0.95]].map(([p, q]) =>
      [p, Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(3))]));
  };
  console.log(JSON.stringify({ samplesPerArm: plainTimes.length, baselineMs: percentiles(plainTimes),
    shadowMs: percentiles(mirroredTimes) }));
  console.log("PASS: shadow replay, read isolation, budget, refusals, ordering, journal and live delivery");
} finally {
  await Promise.allSettled(cleanup.map(close => close()));
  rest.closeAllConnections();
  await new Promise(resolve => rest.close(resolve));
  await rm(root, { recursive: true, force: true });
}
