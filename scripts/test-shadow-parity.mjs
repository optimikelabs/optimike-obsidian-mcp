import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { envelope, fixture as httpRuntime, raw, token } from "./fixtures/mcp-2026/runtime.mjs";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { compareShadow, responseShape } from "../dist/services/shadowParity/compare.js";
import { appendShadowRecord, shadowReport } from "../dist/services/shadowParity/journal.js";

const native = typeof DatabaseSync.prototype.setAuthorizer === "function";
const executable = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const trace = new URL("./test-support/shadow-spawn-trace.mjs", import.meta.url).href;
const note = "Private Fiçtive Title.md";
const markdown = "---\nlabel: private-property-value\n---\nPrivate Markdown content 🧪\n";
const different = markdown.replace("Private Markdown content", "Different Desktop bytes");
const base = "Selection.base";
const read = { name: "obsidian_read_note", arguments: { filePath: note } };
const readKey = { name: "obsidian_get_frontmatter", arguments: { filePath: note, key: "label" } };
const list = { name: "obsidian_list_notes", arguments: { dirPath: "/", responseMode: "compact" } };
const tasks = { name: "operon_list_tasks", arguments: {} };
const links = { name: "obsidian_note_links", arguments: { filePath: note } };
const search = { name: "obsidian_global_search", arguments: { query: "missing-from-both", responseMode: "compact" } };
const query = { name: "bases_query", arguments: { base_id: base, view: "Select" } };
const missing = { name: read.name, arguments: { filePath: "Missing On Disk.md" } };
const profiles = ["standard", "authoring", "tasks", "full", "operational"];
const modes = ["live", "hybrid", "headless-readonly", "headless-guarded", "headless-filesystem"];
const covered = { available: true, total: 0, returned: 0, truncated: false };

async function temporary(t, prefix) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return root;
}

async function tree(root, dir = root) {
  const files = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(dir, entry.name);
    const info = await stat(child);
    const hash = entry.isFile() ? createHash("sha256").update(await readFile(child)).digest("hex") : null;
    files.push([path.relative(root, child), info.mtimeMs, hash]);
    if (entry.isDirectory()) files.push(...await tree(root, child));
  }
  return files;
}

async function bench(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "optimike-shadow-")));
  const cleanup = [];
  const vault = path.join(root, "vault");
  await mkdir(vault);
  await writeFile(path.join(vault, note), markdown);
  await writeFile(path.join(vault, base), `filters: 'file.ext == "md"'\nproperties:\n  note.label: {}\nviews:\n  - type: table\n    name: Select\n    order: [note.label]\n`);
  const calls = [];
  let content = different;
  const rest = createServer((req, res) => {
    const url = decodeURIComponent(req.url.split("?")[0]);
    calls.push([req.method, url]);
    const send = value => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (url === "/") return send({ service: "Obsidian Local REST API", authenticated: true,
      versions: { obsidian: "fixture", self: "fixture" } });
    if (url === "/vault/") return send({ files: [note, base] });
    if (url === "/vault/" + note || url === "/vault/Missing On Disk.md") {
      const stat = { size: Buffer.byteLength(content), mtime: 1, ctime: 1 };
      if (req.headers.accept === "text/markdown") {
        res.setHeader("content-type", "text/markdown; charset=utf-8");
        return res.end(content);
      }
      return send({ path: note, content, stat, frontmatter: { label: "private-property-value" }, tags: [] });
    }
    if (url === "/extensions/obsidian-atomic-write-bridge/notes/links") return send({
      ok: true, contractVersion: 1, path: note,
      backend: { kind: "obsidian-metadata-cache" }, cache: { available: true },
      outgoing: [], unresolved: [], backlinks: [], coverage: { outgoing: covered, unresolved: covered, backlinks: covered },
    });
    if (url === `/bases/${base}/query`) return send({
      source: "engine", total: 1, page: 1, evaluate: true, rows: [
        { file: { path: note, name: note.slice(0, -3) }, props: { "note.label": "private-property-value" } },
      ],
    });
    if (url === "/search/simple/") return send([]);
    if (url.endsWith("/tasks/query")) return send({ ok: true, source: "operon-live", contractVersion: "1",
      stale: false, generation: 1, settingsSignature: "fixture", limitations: [],
      cursor: "0", hasMore: false, tasks: [], count: 0, total: 0 });
    if (url.endsWith("/validate")) return send({ ok: true, contractVersion: "1", source: "operon-runtime",
      stale: false, generation: 1, settingsSignature: "fixture", limitations: [], taskCount: 0,
      summary: { P0: 0, P1: 0, P2: 0 }, violations: [] });
    if (url.endsWith("/configuration")) return send({ ok: true, contractVersion: "1", source: "operon-runtime",
      stale: false, settingsSignature: "fixture", limitations: [], operonVersion: "4.6.0", bridgeVersion: "0.9.9",
      configuration: {
        language: "auto", workflow: { language: "auto", defaultPipelineName: "", pipelines: [] },
        priorities: { defaultPriority: null, items: [] }, keys: [],
        creation: { fileTasksFolder: "", inlineTaskSaveMode: "", inlineTaskUseDailyNote: false,
          inlineTaskTargetFile: "", inlineTaskHeading: "", inlineTaskDailyNoteAddStartDate: false,
          inlineTaskDailyNoteAddScheduledDate: false, taskCreatorDefaultToFileTask: false,
          taskCreatorDefaultFileTemplateId: null, fileTaskTemplateFolder: "", fileTaskParentInlineTargetMode: "",
          fileTaskParentFileTargetMode: "", availableFileTaskTemplates: [] },
        automation: { autoCompleteParentWhenAllChildrenTerminal: false, cascadeCancelToDescendants: false,
          fileTaskAutoArchiveEnabled: false, fileTaskArchiveFolder: "", fileTaskArchiveDelaySeconds: 0,
          fileTaskArchiveOnlyFromFileTasksFolder: false, fileRepeatDestination: "", fileRepeatCustomFolder: "" },
        indexing: { excludedFolders: [], fullReindexOnStartup: false, indexEventDebounceMs: 0 },
        docs: { folder: "", autoUpdateEnabled: false }, views: { filters: [] },
      },
    });
    if (url.endsWith("/status")) return send({ ok: true, contractVersion: "1", source: "operon-runtime",
      stale: false, generation: 1, settingsSignature: "fixture", limitations: [],
      bridge: { id: "optimike-operon-bridge", version: "0.9.9", mode: "read-only" },
      operon: { present: true, version: "4.6.0", compatible: true, testedAgainst: "4.6.0", supportedRange: "4.6.0" },
      index: { ready: true, generation: 1, taskCount: 0, duplicateConflictCount: 0 },
      capabilities: { status: true, configuration: true, list: true, get: true, query: true, validate: true,
        finder: true, relationships: true, filterQuery: true, create: false, update: false, convert: false, transition: false },
    });
    res.statusCode = 404;
    return send({});
  }).listen(0, "127.0.0.1");
  await once(rest, "listening");
  t.after(async () => {
    await Promise.all(cleanup.map(fn => fn()));
    rest.closeAllConnections();
    await new Promise(resolve => rest.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  let run = 0;
  return {
    root, vault, calls, cleanup, setContent(value) { content = value; },
    environment(overrides = {}) {
      const state = path.join(root, "report-" + run);
      const observed = path.join(root, "trace-" + run++);
      return { state, observed, env: {
        ...isolatedStateEnv(), SystemRoot: process.env.SystemRoot, APPDATA: root,
        NODE_OPTIONS: "--import=" + trace, SHADOW_TEST_TRACE: observed,
        OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_VAULT: vault,
        OBSIDIAN_API_KEY: "fixture-loopback", OBSIDIAN_BASE_URL: `http://127.0.0.1:${rest.address().port}`,
        OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_STARTUP_BLOCKING: "false", OBSIDIAN_CACHE_EVENTS_ENABLED: "false",
        OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "live-cache.sqlite"),
        MCP_WRITE_MODE: "readonly", MCP_TOOL_PROFILE: "full", MCP_TRANSPORT_TYPE: "stdio", MCP_PROTOCOL_MODE: "legacy",
        MCP_EXTERNAL_ROOTS_FILE: "", MCP_SKILLS_CONFIG_FILE: "", MCP_LOG_LEVEL: "error",
        SEMANTIC_SEARCH_PREWARM: "false", ENABLE_QUERY_EMBEDDING: "false",
        MCP_SHADOW_STATE_DIR: state, MCP_SHADOW_SAMPLE_RATE: "1", MCP_SHADOW_MIN_INTERVAL_MS: "0",
        ...overrides,
      } };
    },
  };
}

async function stdio(t, fixture, overrides = {}) {
  const scope = fixture.environment(overrides);
  const child = spawn(process.execPath, [executable], { cwd: fixture.root, env: scope.env,
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const exit = once(child, "exit");
  let error = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { error = (error + chunk).slice(-2000); });
  async function close() {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
  fixture.cleanup.push(close);
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = output[Symbol.asyncIterator]();
  async function exchange(body) {
    child.stdin.write(JSON.stringify(body) + "\n");
    const deadline = AbortSignal.timeout(30_000);
    for (;;) {
      const next = await Promise.race([lines.next(), once(deadline, "abort").then(() => ({ done: true }))]);
      assert.equal(next.done, false, `MCP fixture did not respond for ${body.method}: ${error}`);
      const message = JSON.parse(next.value);
      if (message.id === body.id) return { text: next.value, message };
    }
  }
  const initialized = await exchange({ jsonrpc: "2.0", id: 0, method: "initialize", params: {
    protocolVersion: "2025-03-26", clientInfo: { name: "shadow-test", version: "1" }, capabilities: {},
  } });
  assert.ok(initialized.message.result, initialized.text);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return { ...scope, close, exchange,
    call: (params, id = 1) => exchange({ jsonrpc: "2.0", id, method: "tools/call", params }),
  };
}

async function journal(state, count = 1) {
  const target = path.join(state, "shadow.jsonl");
  const deadline = performance.now() + 45_000;
  for (;;) {
    const text = await readFile(target, "utf8").catch(() => "");
    const lines = text.split("\n").slice(0, -1);
    if (lines.length >= count) return { text, records: lines.map(line => JSON.parse(line)) };
    if (performance.now() > deadline) assert.fail(`Expected ${count} journal rows, received ${text}`);
    await delay(20);
  }
}

async function noWork(run) {
  await assert.rejects(stat(run.observed), { code: "ENOENT" });
  await assert.rejects(stat(run.state), { code: "ENOENT" });
}

test("inert across the five profiles and five modes without both opt-ins", async t => {
  const rest = await bench(t);
  const activeProfiles = process.env.SHADOW_MUTATION_FAST === "1" ? ["full"] : profiles;
  const activeModes = process.env.SHADOW_MUTATION_FAST === "1" ? ["live"] : modes;
  for (const [index, profile] of activeProfiles.entries()) {
    const run = await stdio(t, rest, { MCP_TOOL_PROFILE: profile });
    await run.call(read);
    // Leave the live child time to start even a slow mirror after a dispatch.
    if (index === 0) await delay(400);
    await noWork(run);
    await run.close();
  }
  for (const mode of activeModes) {
    const run = await stdio(t, rest, { OBSIDIAN_RUNTIME_MODE: mode, MCP_SHADOW_PARITY: "true",
      MCP_SHADOW_SAMPLE_RATE: mode === "live" ? undefined : "1" });
    await run.call(read);
    if (mode === "live") await delay(400);
    await noWork(run);
    await run.close();
  }
});

test("same stdio wire bytes, real differences, missing reads and redaction", { skip: !native }, async t => {
  const rest = await bench(t);
  const original = await tree(rest.vault);
  const off = await stdio(t, rest);
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true" });
  const plain = await off.call(read);
  const sampled = await on.call(read);
  assert.equal(plain.text, sampled.text);
  assert.equal(JSON.parse(sampled.message.result.content[0].text).content, different);
  await journal(on.state);
  const absent = await on.call(missing, 2);
  assert.equal(absent.message.result.isError, false);
  const { text, records } = await journal(on.state, 2);
  assert.deepEqual(records[0].categories, ["value"]);
  assert.deepEqual(records[0].shapes, ["markdown", "markdown"]);
  assert.equal(records[0].paths.length, 1);
  assert.match(records[0].paths[0], /^[a-f0-9]{64}$/u);
  assert.match(records[0].argumentsHash, /^[a-f0-9]{64}$/u);
  assert.equal(records[1].comparable, false);
  assert.deepEqual(records[1].categories, ["missing"]);
  const report = await shadowReport(on.state);
  assert.deepEqual(report.tools[read.name], { samples: 2, comparable: 1, agreements: 0,
    inconclusive: 1, status: "compared", agreementRate: 0 });
  for (const marker of [note, markdown.trim(), "Missing On Disk.md", rest.root, "Private Markdown", "private-property-value", "Different Desktop bytes"]) {
    assert.ok(!text.includes(marker) && !JSON.stringify(report).includes(marker), "redaction retained a fixture marker");
  }
  assert.deepEqual(await tree(rest.vault), original);
  assert.ok(!rest.calls.some(([method]) => ["PUT", "PATCH", "DELETE"].includes(method)));
  await assert.rejects(stat(path.join(rest.root, "live-cache.sqlite")), { code: "ENOENT" });
});

test("public parity covers properties, refreshes the link inventory and runs search and Bases", { skip: !native }, async t => {
  const rest = await bench(t);
  rest.setContent(markdown);
  const settings = path.join(rest.vault, ".obsidian", "plugins", "operon");
  await mkdir(settings, { recursive: true });
  await writeFile(path.join(settings, "data.json"), JSON.stringify({
    schemaVersion: 3, taxonomy: { pipelines: { pipelines: [] } },
  }));
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true", OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_SOURCE: "filesystem" });
  let id = 0;
  for (const params of [read, readKey, links, search, query, tasks, list]) {
    const { message } = await on.call(params, ++id);
    assert.equal(message.result?.isError, false, JSON.stringify({ message, requests: rest.calls }));
    const { records } = await journal(on.state, id);
    assert.equal(records.at(-1).tool, params.name);
    assert.ok(records.at(-1).shapes, JSON.stringify(records.at(-1)));
    if (params !== list) assert.ok(records.at(-1).categories.includes("agreement"), JSON.stringify(records.at(-1)));
  }
  await on.call({ ...query, arguments: { ...query.arguments, sort: [{ prop: "file.name" }] } }, ++id);
  const refused = (await journal(on.state, id)).records.at(-1);
  assert.equal(refused.comparable, false);
  assert.deepEqual(refused.categories, ["refusal"]);
  // Main's link reader consumes an index of the shared note cache. A link added
  // after the first sample must be visible to the next shadow replay.
  await writeFile(path.join(rest.vault, "New Note.md"), `[[${note.slice(0, -3)}]]\n`);
  await on.call(links, ++id);
  const { records } = await journal(on.state, id);
  assert.ok(records.at(-1).categories.includes("value"), JSON.stringify(records.at(-1)));
});

for (const [fault, reason] of [["block", "budget"], ["crash", "worker"]]) {
  test(`${fault} cannot change a response or report agreement`, { skip: !native }, async t => {
    const rest = await bench(t);
    const off = await stdio(t, rest);
    const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true", SHADOW_TEST_FAULT: fault,
      MCP_SHADOW_COLD_BUDGET_MS: "1200" });
    const plain = await off.call(read);
    assert.equal((await on.call(read)).text, plain.text);
    if (fault === "block") await assert.rejects(stat(path.join(on.state, "shadow.jsonl")), { code: "ENOENT" });
    const { records } = await journal(on.state);
    assert.equal(records[0].reason, reason);
    assert.equal((await shadowReport(on.state)).inconclusive[reason], 1);
    assert.equal(records[0].comparable, false);
    assert.deepEqual(records[0].categories, ["error"]);
  });
}

test("a replica requires an available and current Sync receipt bound to that copy", { skip: !native }, async t => {
  const rest = await bench(t);
  rest.setContent(markdown);
  const replica = path.join(rest.root, "replica");
  const heartbeat = path.join(rest.root, "heartbeat.json");
  await mkdir(replica);
  await writeFile(path.join(replica, note), markdown);
  const completed = new Date(Date.now() - 3_000).toISOString();
  const receipt = { version: 3, vaultBinding: await syncVaultBinding(replica), clientBinding: "a".repeat(64),
    state: "running", lastSuccessfulPull: { startedAt: completed, completedAt: completed } };
  const writeReceipt = (state, vaultBinding = receipt.vaultBinding) => writeFile(heartbeat, JSON.stringify({
    ...receipt, state, vaultBinding, heartbeatAt: new Date().toISOString(),
  }));
  await writeReceipt("running");
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true", MCP_SHADOW_REPLICA: replica,
    OBSIDIAN_SYNC_HEARTBEAT_FILE: heartbeat, OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
    OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_SOURCE: "filesystem" });
  await on.call(read);
  assert.equal((await journal(on.state)).records[0].reason, "sync");
  await writeReceipt("ok", "b".repeat(64));
  await on.call(read, 2);
  assert.equal((await journal(on.state, 2)).records[1].reason, "sync");
  await writeReceipt("ok");
  await on.call(read, 3);
  const { records } = await journal(on.state, 3);
  assert.deepEqual(records[2].categories, ["agreement"], JSON.stringify(records[2]));
  assert.equal(records[2].replica.upstreamSync, "current");
  await on.call({ ...search, arguments: { ...search.arguments, mode: "ranked" } }, 4);
  assert.equal((await journal(on.state, 4)).records[3].reason, "hybrid");
  assert.deepEqual(await readdir(replica), [note]);
});

test("modern HTTP compares the actual public response without changing wire bytes", { skip: !native }, async t => {
  const rest = await bench(t);
  const request = envelope("tools/call", read, 19);
  const bearer = await token();
  const responses = [];
  for (const enabled of [false, true]) {
    const scope = rest.environment({ MCP_SHADOW_PARITY: String(enabled) });
    const { MCP_TRANSPORT_TYPE, MCP_PROTOCOL_MODE, ...env } = scope.env;
    const f = await httpRuntime(env);
    try {
      const reply = await raw(f.base, request, bearer);
      assert.equal(reply.response.status, 200);
      assert.equal(JSON.parse(reply.payload.result.content[0].text).content, different);
      responses.push(reply.text);
      if (enabled) {
        const { records } = await journal(scope.state);
        assert.deepEqual(records[0].categories, ["value"], JSON.stringify(records[0]));
      }
      else await noWork(scope);
    } finally { await f.close(); }
  }
  assert.equal(responses[0], responses[1]);
});

test("only complete public shapes are compared and the served order matters", () => {
  assert.equal(responseShape(read.name, { provenance: { partial: true }, content: "partial" }), undefined);
  assert.equal(responseShape(read.name, { content: {} }), undefined);
  assert.equal(responseShape(readKey.name, { success: true }), undefined);
  assert.equal(responseShape(search.name, { totalFilesFound: 0 }), undefined);
  assert.equal(responseShape(search.name, { totalFilesFound: 0, totalMatchesFound: 0, results: [] }), "lexical-search");
  const page = { total: 0, tasks: [], source: "operon-live", stale: false };
  assert.equal(responseShape(tasks.name, page), "operon-page");
  assert.equal(responseShape(tasks.name, { ...page, stale: true }), undefined);
  assert.equal(responseShape(tasks.name, { ...page, source: "filesystem", capabilities: { configuration: false } }), undefined);
  const results = [{ path: "A.md" }, { path: "B.md" }];
  const a = { totalFilesFound: 2, totalMatchesFound: 2, results };
  const b = { ...a, results: [...results].reverse() };
  assert.deepEqual(compareShadow(search.name, a, b, {}).categories, ["order"]);
  assert.deepEqual(compareShadow(read.name, { content: "line\r\n" }, { content: "line\n" }, {}).categories, ["value"]);
  assert.deepEqual(compareShadow(search.name, a, { ...b, results: [{ path: "A.md" }, { path: "C.md" }] }, {}).categories,
    ["missing", "extra"]);
});

test("the journal report never counts an incomplete sample as agreement", async t => {
  const state = await temporary(t, "optimike-shadow-count-");
  const base = { tool: read.name, at: "2026-01-01T00:00:00.000Z", paths: [], argumentsHash: null,
    replica: { lastRefreshAt: null, upstreamSync: "unknown", lagMsUpperBound: null } };
  for (const record of [
    { categories: ["agreement"] },
    { categories: ["error"], comparable: false, reason: "budget" },
    { categories: ["missing"], comparable: false, reason: "headless-error" },
    { categories: ["value"] },
  ]) await appendShadowRecord(state, { ...base, ...record });
  const report = await shadowReport(state);
  assert.deepEqual(report.tools[read.name], { samples: 4, comparable: 2, agreements: 1,
    inconclusive: 2, status: "compared", agreementRate: 0.5 });
  assert.deepEqual(report.inconclusive, { budget: 1, "headless-error": 1 });
  assert.deepEqual(report.differences, { value: 1 });
});

test("SQLite guard isolates native storage and does not expose database methods", async t => {
  const root = await temporary(t, "optimike-shadow-sqlite-");
  const project = fileURLToPath(new URL("../", import.meta.url));
  const guard = new URL("../dist/services/shadowParity/sqliteGuard.js", import.meta.url).href;
  const env = { SystemRoot: process.env.SystemRoot, MCP_SHADOW_INTERNAL_WORKER: "1",
    MCP_SHADOW_INTERNAL_FIXTURE: native ? undefined : "1" };
  const permission = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";
  const script = `import assert from 'node:assert/strict';
    import { DatabaseSync, backup } from 'node:sqlite';
    assert.equal(process.permission.has('fs.write'), false);
    assert.throws(() => new DatabaseSync(${JSON.stringify(path.join(root, "shared.sqlite"))}), /unavailable/);
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE sample (n); INSERT INTO sample VALUES (42)');
    assert.equal(db.prepare('SELECT n FROM sample').get().n, 42);
    assert.throws(() => db.createTagStore(), /unavailable/);
    assert.throws(() => db.prepare('SELECT n FROM sample').setAllowBareNamedParameters(true), /unavailable/);
    assert.throws(() => backup(db, 'fixture.sqlite'), /unavailable/);
    db.close();`;
  await promisify(execFile)(process.execPath, [permission, "--allow-fs-read=" + project,
    "--allow-fs-read=" + root, "--import", guard, "--input-type=module", "-e", script], { cwd: root, env });
  assert.deepEqual(await readdir(root), []);
});
