import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = await mkdtemp(path.join(os.tmpdir(), "optimike-shadow-test-"));
const vault = path.join(root, "vault");
const replica = path.join(root, "replica");
await mkdir(vault);
await mkdir(replica);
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
const hasNativeAuthorizer = typeof DatabaseSync.prototype.setAuthorizer === "function";
const job = {
  tool: "obsidian_read_note", args: { filePath: "Fixture.md" },
  live: { content: [{ type: "text", text: JSON.stringify({ content: "live synthetic text" }) }] },
};
const sensitive = {
  folder: "Dossier Échantillon",
  title: "Titre Fiçtif",
  target: "Référence Privée",
  text: "fixture-body-456",
  frontmatter: "fixture-property-789",
  query: "requête réservée",
  live: "fixture-live-123",
};
const sensitivePath = sensitive.folder + "/" + sensitive.title + ".md";
const envelope = data => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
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

async function vaultFingerprint(vaultRoot) {
  const rows = [];
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name);
      const info = await lstat(absolute);
      const content = entry.isSymbolicLink() ? await readlink(absolute)
        : entry.isDirectory() ? null : createHash("sha256").update(await readFile(absolute)).digest("hex");
      rows.push([path.relative(vaultRoot, absolute), info.mtimeMs, content]);
      if (entry.isDirectory()) await visit(absolute);
    }
  }
  await visit(vaultRoot);
  return rows;
}

function serverEnv(enabled) {
  return {
    SystemRoot: process.env.SystemRoot ?? "",
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    OBSIDIAN_RUNTIME_MODE: "live",
    OBSIDIAN_BASE_URL: "http://127.0.0.1:" + rest.address().port,
    OBSIDIAN_API_KEY: "synthetic-credential",
    OBSIDIAN_VAULT: vault,
    MCP_SHADOW_REPLICA: replica,
    OBSIDIAN_ENABLE_CACHE: "false",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_WRITE_MODE: "readonly",
    MCP_TRANSPORT_TYPE: "stdio",
    MCP_SHADOW_PARITY: String(enabled),
    MCP_SHADOW_SAMPLE_RATE: "1",
    MCP_SHADOW_BUDGET_MS: "15000",
    MCP_SHADOW_COLD_BUDGET_MS: "15000",
    MCP_SHADOW_MIN_INTERVAL_MS: "1000",
  };
}

async function client(enabled) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [executable], cwd: root, stderr: "ignore",
    env: serverEnv(enabled),
  });
  const connection = new Client({ name: "shadow-test", version: "1" });
  await connection.connect(transport);
  return connection;
}

const request = { name: job.tool, arguments: job.args };
const cleanup = [];
try {
  for (const folder of [vault, replica]) {
    await mkdir(path.join(folder, ".obsidian", "nested"), { recursive: true });
    await writeFile(path.join(folder, ".obsidian", "nested", "settings.json"), "{}");
    await writeFile(path.join(folder, "Fixture.md"), "disk synthetic text [[Other]]");
    await writeFile(path.join(folder, "Other.md"), "linked target");
    await writeFile(path.join(folder, "Fixture.base"), "views: []\n");
  }
  await mkdir(path.join(replica, sensitive.folder));
  await writeFile(path.join(replica, sensitivePath),
    `---\nclient: ${sensitive.frontmatter}\n---\n${sensitive.text} ${sensitive.query} [[${sensitive.target}]]\n`);
  await writeFile(path.join(replica, sensitive.folder, sensitive.target + ".md"), sensitive.text);
  const original = await Promise.all([vaultFingerprint(vault), vaultFingerprint(replica)]);
  const verifyVaults = async () => assert.deepEqual(
    await Promise.all([vaultFingerprint(vault), vaultFingerprint(replica)]),
    original, "the mirror modified a vault or replica",
  );
  const permission = process.allowedNodeEnvironmentFlags.has("--permission")
    ? "--permission" : "--experimental-permission";
  const project = fileURLToPath(new URL("../", import.meta.url));
  const probeVault = path.join(root, "probe-vault");
  const linkTarget = path.join(root, "outside-probe-vault");
  await mkdir(path.join(probeVault, ".obsidian", "nested"), { recursive: true });
  await mkdir(linkTarget);
  await symlink(linkTarget, path.join(probeVault, "linked"), process.platform === "win32" ? "junction" : "dir");
  const bootstrap = new URL("../dist/services/shadowParity/workerBootstrap.js", import.meta.url);
  const earlyEntry = path.join(probeVault, "early-sqlite.mjs");
  await writeFile(earlyEntry, `import "node:sqlite";\nawait import(${JSON.stringify(bootstrap.href)});\n`);
  const probeBefore = await vaultFingerprint(probeVault);
  const workerFlags = [permission, "--allow-fs-read=" + project, "--allow-fs-read=" + probeVault];
  const workerEnv = {
    SystemRoot: process.env.SystemRoot ?? "", OBSIDIAN_VAULT: probeVault, MCP_SHADOW_INTERNAL_WORKER: "1",
  };
  await promisify(execFile)(process.execPath, [
    ...workerFlags, "--import",
    new URL("../dist/services/shadowParity/sqliteGuard.js", import.meta.url).href,
    fileURLToPath(new URL("./test-support/shadow-sqlite-probe.mjs", import.meta.url)),
  ], { cwd: probeVault, env: { ...workerEnv, MCP_SHADOW_INTERNAL_FIXTURE: "1" } });
  if (hasNativeAuthorizer) {
    await promisify(execFile)(process.execPath, [
      ...workerFlags, fileURLToPath(new URL("./test-support/shadow-sqlite-native.mjs", import.meta.url)),
    ], { cwd: probeVault, env: workerEnv });
  }
  const earlySqlite = "data:text/javascript," + encodeURIComponent('import "node:sqlite";');
  for (const entry of [["--import", earlySqlite, fileURLToPath(bootstrap)], [earlyEntry]]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [...workerFlags, ...entry],
        { cwd: probeVault, env: { ...workerEnv, MCP_SHADOW_INTERNAL_FIXTURE: "1" } }),
      error => error.code === 78 && /SQLite guard must load before other modules/u.test(error.stderr),
    );
  }
  assert.deepEqual(await vaultFingerprint(probeVault), probeBefore);
  assert.deepEqual(await readdir(linkTarget), []);
  await verifyVaults();
  await mkdir(shadowDataPath(), { recursive: true });
  await new Promise((resolve, reject) => rest.listen(0, "127.0.0.1", resolve).once("error", reject));
  const plain = await client(false);
  cleanup.push(() => plain.close());
  const live = await plain.callTool(request);
  assert.equal(live.isError, false);
  const mirrored = hasNativeAuthorizer ? await client(true) : undefined;
  let record;
  if (mirrored) {
    cleanup.push(() => mirrored.close());

    const withShadow = await mirrored.callTool(request);
    assert.deepEqual(withShadow, live, "mirror altered the live result");
    // Wait for a complete record on disk. Windows native directory events
    // can abort on the runner's temporary path spelling.
    const journal = path.join(shadowDataPath(), "shadow.jsonl");
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      const lines = await readFile(journal, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      if (lines.endsWith("\n")) {
        record = JSON.parse(lines.split("\n", 1)[0]);
        break;
      }
      await delay(50);
    }
    assert.ok(record, "No shadow record received.");
  } else {
    await assert.rejects(
      promisify(execFile)(process.execPath, [executable], { cwd: root, env: serverEnv(true), timeout: 10_000 }),
      error => error.code === 1 && /Node 24\.10\+ is required for shadow parity/u.test(error.stderr),
    );
  }
  await verifyVaults();

  const isolated = path.join(root, "isolated-journal");
  await mkdir(isolated);
  const runner = new ShadowRunner({
    vault: replica, roots: [vault, replica], sample: 1, queue: 1, budgetMs: 15_000, intervalMs: 0,
  }, true);
  cleanup.push(() => runner.close());
  record ??= await runner.run(job, isolated);
  assert.deepEqual(record.categories, ["value"], record.reason);
  assert.equal(record.paths.length, 1);
  assert.match(record.paths[0], /^[a-f0-9]{64}$/u);
  assert.match(record.argumentsHash, /^[a-f0-9]{64}$/u);
  assert.equal(record.replica.lagMsUpperBound, null);
  assert.doesNotMatch(JSON.stringify(record), /synthetic text/);
  await verifyVaults();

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
  const cases = [
    ["obsidian_get_frontmatter", { filePath: "Fixture.md", key: "title" }],
    ["obsidian_note_links", { filePath: "Fixture.md" }],
    ["obsidian_list_notes", { dirPath: "/", responseMode: "compact" }],
    ["obsidian_global_search", { query: "disk" }],
    ["operon_list_tasks", {}],
    ["operon_find_tasks", {}],
  ];
  for (const [tool, args] of cases) {
    const result = await runner.run({ tool, args,
      live: { content: [{ type: "text", text: "{\"ok\":true}" }] },
    }, isolated);
    assert.ok(result && !result.categories.includes("error") && !result.categories.includes("refusal"),
      tool + " did not reach comparison: " + JSON.stringify(result?.categories));
  }
  const agreeing = await runner.run({ ...job, live: {
    content: [{ type: "text", text: JSON.stringify({ content: "disk synthetic text [[Other]]" }) }],
  } }, isolated);
  assert.deepEqual(agreeing.categories, ["agreement"]);
  assert.deepEqual(agreeing.paths, []);
  assert.notEqual(agreeing.argumentsHash, createHash("sha256").update(JSON.stringify(job.args)).digest("hex"));
  assert.equal((await runner.run(job, isolated)).argumentsHash, agreeing.argumentsHash);

  const privacyJournal = path.join(root, "privacy-journal");
  await mkdir(privacyJournal);
  const privateCases = [
    ["obsidian_read_note", { filePath: sensitivePath }, { content: sensitive.live }],
    ["obsidian_get_frontmatter", { filePath: sensitivePath, key: "client" }, { value: sensitive.live }],
    ["obsidian_note_links", { filePath: sensitivePath }, { outgoing: [] }],
    ["obsidian_list_notes", { dirPath: sensitive.folder }, { files: [] }],
    ["obsidian_global_search", { query: sensitive.query }, { results: [] }],
    ["bases_query", { base_id: "Fixture.base", view: sensitive.title }, { rows: [] }],
  ];
  for (const [tool, args, response] of privateCases) {
    const sample = await runner.run({ tool, args, live: envelope(response) }, privacyJournal);
    assert.ok(sample && !sample.categories.includes("error"), tool);
    if (tool === "obsidian_read_note") assert.match(sample.paths[0], /^[0-9a-f]{64}$/u);
    if (tool === "obsidian_global_search") {
      assert.notEqual(sample.argumentsHash, createHash("sha256").update(JSON.stringify(args)).digest("hex"));
    }
    await appendShadowRecord(privacyJournal, {
      ...sample,
      unexpectedPayload: sensitive.live,
      replica: { ...sample.replica, unexpectedPayload: sensitive.frontmatter },
    }, 750);
  }
  const sharedFiles = (await readdir(privacyJournal)).filter(name => name.endsWith(".jsonl")).sort();
  assert.deepEqual(sharedFiles, ["shadow.1.jsonl", "shadow.jsonl"]);
  for (const output of [
    ...await Promise.all(sharedFiles.map(name => readFile(path.join(privacyJournal, name), "utf8"))),
    JSON.stringify(await shadowReport(privacyJournal)),
  ]) {
    for (const token of [...Object.values(sensitive), sensitivePath]) {
      for (const variant of [token, token.normalize("NFD"), encodeURIComponent(token)]) {
        assert.ok(!output.includes(variant), "shareable output exposed a fixture value");
      }
    }
  }
  await setShadowPaused(isolated, true);
  await appendShadowRecord(isolated, record);
  assert.deepEqual((await readdir(isolated)).sort(), ["fingerprint.key", "paused"]);
  await setShadowPaused(isolated, false);
  for (let i = 0; i < 3; i++) await appendShadowRecord(isolated, {
    ...record, replica: { ...record.replica, lagMsUpperBound: 1000 },
  }, 420);
  const report = await shadowReport(isolated);
  assert.equal(report.tools.obsidian_read_note.agreementRate, 0);
  assert.equal(report.replicaLagMs.p95, 1000);
  assert.equal((await readdir(isolated)).filter(file => file.endsWith(".jsonl")).length, 2);
  assert.equal(report.tools.obsidian_note_links.status, "unsampled");
  await writeFile(path.join(isolated, "journal.lock"), "");
  await appendShadowRecord(isolated, { ...record, categories: ["refusal"], tool: "obsidian_note_links" });
  const recovery = await shadowReport(isolated);
  assert.equal(recovery.lockRecoveries, 1);
  assert.equal(recovery.tools.obsidian_note_links.status, "never-comparable");

  // No timing race against a fast fake job: a cold Node process cannot handle
  // a call before the zero-delay watchdog is armed in the parent.
  const longInterval = 3_600_000;
  const short = new ShadowRunner({ vault, roots: [vault], sample: 1, queue: 1,
    budgetMs: 0, intervalMs: longInterval }, true);
  cleanup.push(() => short.close());
  const timeout = await short.run(job, isolated);
  assert.equal(timeout.reason, "budget");
  assert.ok(short.workStatus().backoffMs >= longInterval, "Backoff cannot shorten the configured interval");
  await verifyVaults();

  const tasks = ["a", "b", "c"].map((operonId, i) => ({ operonId, path: operonId + ".md", line: 1 + i }));
  const groups = new Map(tasks.map((task, i) => [[task.operonId, task.path, task.line].join("\0"), i < 2 ? 0 : 1]));
  function compareOrder(sequence) {
    return compareShadow("operon_query_saved_filter", { tasks: sequence }, { tasks }, {}, groups).categories;
  }
  assert.deepEqual(compareOrder([tasks[1], tasks[0], tasks[2]]), ["agreement"]);
  assert.deepEqual(compareOrder([tasks[2], tasks[1], tasks[0]]), ["order"]);
  const cut = compareShadow("operon_query_saved_filter",
    { tasks: [tasks[0], tasks[2]], total: 3, hasMore: true },
    { tasks: tasks.slice(0, 2), total: 3, hasMore: true }, {}, groups);
  assert.deepEqual(cut.categories, ["agreement"]);
  assert.equal(cut.comparable, false);
  const completeAndCut = compareShadow("operon_query_saved_filter",
    { tasks: [tasks[0], { ...tasks[1], operonId: "different" }, tasks[2]], total: 4, hasMore: true },
    { tasks, total: 4, hasMore: true }, {}, groups, { start: false, end: true });
  assert.deepEqual(completeAndCut.categories, ["missing", "extra"]);
  assert.equal(completeAndCut.comparable, undefined);

  let delivered = false;
  let acknowledge;
  const transport = { start: async () => {}, send: () => new Promise(resolve => { acknowledge = resolve; }) };
  const bounded = new ShadowRunner({ vault, roots: [vault], sample: 1, queue: 4, budgetMs: 1, intervalMs: 0 }, true);
  bounded.delivered = () => { delivered = true; bounded.release(); };
  installShadowTransport(transport, bounded);
  await transport.start();
  for (let id = 2; id < 9; id++) {
    transport.onmessage({ id, method: "tools/call", params: request });
    transport.onmessage({ method: "notifications/cancelled", params: { requestId: id } });
  }
  transport.onmessage({ id: 1, method: "tools/call", params: request });
  const sending = transport.send({ id: 1, result: live });
  assert.equal(delivered, false);
  acknowledge();
  await sending;
  assert.equal(delivered, true);
  for (const id of [1, 1, 99]) {
    transport.onmessage({ method: "notifications/cancelled", params: { requestId: id } });
  }
  let slots = 0;
  while (slots < 5 && bounded.reserve()) slots++;
  assert.equal(slots, 4, "late or duplicate cancellation released a slot twice");
  for (let i = 0; i < slots; i++) bounded.release();
  transport.onmessage({ id: 10, method: "tools/call", params: request });
  transport.onmessage({ method: "notifications/cancelled", params: { requestId: "10" } });
  delivered = false;
  const typedSending = transport.send({ id: 10, result: live });
  acknowledge();
  await typedSending;
  assert.equal(delivered, true, "a string cancellation cancelled a numeric request");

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
  if (mirrored) {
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
  }
  console.log("PASS: shadow replay, read isolation, budget, refusals, ordering, journal and live delivery");
} finally {
  await Promise.allSettled(cleanup.map(close => close()));
  rest.closeAllConnections();
  await new Promise(resolve => rest.close(resolve));
  await rm(root, { recursive: true, force: true });
}
