import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { chmod, link, symlink, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { envelope, fixture as httpRuntime, raw, token } from "./fixtures/mcp-2026/runtime.mjs";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { compareShadow, compareToolResults, parseToolResult, responseShape } from "../dist/services/shadowParity/compare.js";
import { appendShadowRecord, registerShadowCoordinator, setShadowPaused, shadowDirectory, shadowReport } from "../dist/services/shadowParity/journal.js";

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
  // Whole milliseconds, as Obsidian and the filesystem cache both report them.
  const written = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  await utimes(path.join(vault, note), written, written);
  await writeFile(path.join(vault, base), `filters: 'file.ext == "md"'\nproperties:\n  note.label: {}\nviews:\n  - type: table\n    name: Select\n    order: [note.label]\n`);
  const calls = [];
  let content = different;
  let files = [note, base];
  let linksAvailable = true;
  const rest = createServer(async (req, res) => {
    const url = decodeURIComponent(req.url.split("?")[0]);
    calls.push([req.method, url]);
    const send = value => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (url === "/") return send({ service: "Obsidian Local REST API", authenticated: true,
      versions: { obsidian: "fixture", self: "fixture" } });
    if (url === "/vault/") return send({ files });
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
      backend: { kind: "obsidian-metadata-cache", bindingFingerprint: "f".repeat(64) },
      cache: { available: linksAvailable, consistency: "best_effort_non_atomic_snapshot", freshness: {
        status: linksAvailable ? "unknown" : "unavailable", observedAt: new Date().toISOString(),
        observedFileMtimeMs: (await stat(path.join(vault, note))).mtimeMs,
        reason: linksAvailable ? "public_metadata_cache_exposes_no_cache_timestamp" : "source_metadata_cache_unavailable",
      } },
      provenance: { sourceMetadata: "metadataCache.getFileCache", resolution: "metadataCache.getFirstLinkpathDest",
        subpath: "resolveSubpath", backlinks: "metadataCache.resolvedLinks", unresolved: "metadataCache.unresolvedLinks" },
      outgoing: [], unresolved: [], backlinks: [], coverage: { outgoing: covered, unresolved: covered, backlinks: covered },
    });
    if (url === `/bases/${base}/query`) return send({
      source: "engine", warnings: [], total: 1, page: 1, evaluate: true,
      baseSnapshot: { contractVersion: 1, path: base, bindingFingerprint: "b".repeat(64),
        sha256: createHash("sha256").update(await readFile(path.join(vault, base))).digest("hex") },
      rows: [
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
    setFiles(value) { files = value; },
    setLinksAvailable(value) { linksAvailable = value; },
    environment: (overrides = {}) => liveEnvironment(root, vault, rest, run++, overrides),
  };
}

function liveEnvironment(root, vault, rest, run, overrides) {
  const state = path.join(root, "report-" + run);
  const observed = path.join(root, "trace-" + run);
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
}

async function stdio(t, fixture, overrides = {}) {
  const scope = fixture.environment(overrides);
  const stdio = ["pipe", "pipe", "pipe"];
  if (overrides.SHADOW_TEST_FAULT === "block") stdio.push("ipc");
  const child = spawn(process.execPath, [executable], { cwd: fixture.root, env: scope.env, stdio, windowsHide: true });
  const exit = once(child, "exit");
  const blocked = overrides.SHADOW_TEST_FAULT === "block" ? once(child, "message") : undefined;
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
  return { ...scope, blocked, close, exchange, stderr: () => error, expireReplay: () => child.send("expire shadow replay"),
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

test("activation without the SQLite authorizer leaves the public response unchanged", async t => {
  const rest = await bench(t);
  const off = await stdio(t, rest);
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true", SHADOW_TEST_NO_AUTHORIZER: "1" });
  assert.equal((await on.call(read)).text, (await off.call(read)).text);
  assert.match(on.stderr(), /Shadow parity requires Node 24\.10 or later/u);
  await noWork(on);
});

test("list inventories with unproven scope are inconclusive even when visible files match", { skip: !native }, async t => {
  const rest = await bench(t);
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true" });
  const result = await on.call(list);
  assert.ok(result.text.includes(base));
  rest.setFiles([note]);
  const filtered = await on.call({ ...list, arguments: { ...list.arguments, fileExtensions: [".md"] } }, 2);
  assert.ok(filtered.text.includes(note) && !filtered.text.includes(base));
  const { records } = await journal(on.state, 2);
  for (const record of records) {
    assert.equal(record.reason, "scope");
    assert.equal(record.comparable, false);
    assert.deepEqual(record.categories, ["refusal"]);
  }
  await assert.rejects(stat(on.observed), { code: "ENOENT" });
  const { tools, inconclusive } = await shadowReport(on.state);
  assert.deepEqual(tools[list.name], { samples: 2, comparable: 0, agreements: 0,
    inconclusive: 2, status: "never-comparable", agreementRateAmongComparable: null });
  assert.equal(inconclusive.scope, 2);
});

test("an incomplete public read stays inconclusive through the real worker and report", { skip: !native }, async t => {
  const rest = await bench(t);
  rest.setLinksAvailable(false);
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true", OBSIDIAN_ENABLE_CACHE: "true",
    OBSIDIAN_CACHE_SOURCE: "filesystem" });
  const { message } = await on.call(links);
  assert.equal(message.result.isError, false);
  assert.equal(JSON.parse(message.result.content[0].text).cache.available, false);
  const { records: [record] } = await journal(on.state);
  assert.equal(record.reason, "incomplete");
  assert.equal(record.comparable, false);
  assert.deepEqual(record.categories, ["refusal"]);
  const report = await shadowReport(on.state);
  assert.equal(report.tools[links.name].status, "never-comparable");
  assert.equal(report.tools[links.name].agreements, 0);
});

test("the launched worker cannot read the root dotenv file or inherit REST settings", { skip: !native }, async t => {
  const rest = await bench(t);
  const dotenv = fileURLToPath(new URL("../.env", import.meta.url));
  await writeFile(dotenv, "OBSIDIAN_API_KEY=synthetic-fixture-only\n", { flag: "wx" });
  t.after(() => rm(dotenv));
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true", SHADOW_TEST_FAULT: "permissions" });
  await on.call(read);
  const { records: [record] } = await journal(on.state);
  assert.deepEqual(record.categories, ["agreement"], JSON.stringify(record));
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
  assert.equal(records[1].reason, "temporal");
  const report = await shadowReport(on.state);
  assert.deepEqual(report.tools[read.name], { samples: 2, comparable: 1, agreements: 0,
    inconclusive: 1, status: "compared", agreementRateAmongComparable: 0 });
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
  for (const params of [read, readKey, links, search, query, tasks]) {
    const { message } = await on.call(params, ++id);
    assert.equal(message.result?.isError, false, JSON.stringify({ message, requests: rest.calls }));
    const { records } = await journal(on.state, id);
    assert.equal(records.at(-1).tool, params.name);
    assert.ok(records.at(-1).shapes, JSON.stringify(records.at(-1)));
    assert.deepEqual(records.at(-1).categories, ["value"], JSON.stringify(records.at(-1)));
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
    if (fault === "block") {
      const [outcome] = await Promise.race([on.blocked, once(AbortSignal.timeout(30_000), "abort").then(() => [])]);
      assert.equal(outcome, "worker blocked");
      await assert.rejects(stat(path.join(on.state, "shadow.jsonl")), { code: "ENOENT" });
      const pending = (await shadowReport(on.state)).campaign.totals;
      assert.equal(pending.sampled, 1);
      assert.equal(pending.inconclusive, 1);
      on.expireReplay();
    }
    const { records } = await journal(on.state);
    assert.equal(records[0].reason, reason);
    if (fault === "crash") assert.equal(await readFile(path.join(on.observed, "worker-exit"), "utf8"), "70");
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
  await assert.rejects(stat(on.observed), { code: "ENOENT" });
  await writeReceipt("ok", "b".repeat(64));
  await on.call(read, 2);
  assert.equal((await journal(on.state, 2)).records[1].reason, "sync");
  await writeReceipt("ok");
  await on.call(read, 3);
  const { records } = await journal(on.state, 3);
  assert.deepEqual(records[2].categories, ["value"], JSON.stringify(records[2]));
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

// A vault and a Desktop fixture that make every replayed tool return its
// richest public shape: links, pagination with off-page files, Base rows and
// an Operon task.
const shapeNotes = {
  "Cafe.md": "---\nlabel: fruit\ntags:\n  - hot\n---\nkiwi in [[Kiwi 0]] and [[Nowhere]]\n- [ ] Eat kiwi {{operonId:: k0}}\n",
  "Kiwi 0.md": "---\nlabel: fruit\n---\n# Kiwi 0\nkiwi kiwi [[Cafe]]\n",
  "Kiwi 1.md": "---\nlabel: fruit\n---\nkiwi one\n",
  "Kiwi 2.md": "---\nlabel: fruit\n---\nkiwi two\n",
};

async function shapesBench(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "optimike-shadow-shapes-")));
  const vault = path.join(root, "vault");
  const operon = path.join(vault, ".obsidian", "plugins", "operon");
  await mkdir(operon, { recursive: true });
  const old = new Date("2024-01-02T03:04:05Z");
  for (const [file, text] of Object.entries(shapeNotes)) {
    await writeFile(path.join(vault, file), text);
    await utimes(path.join(vault, file), old, old);
  }
  await writeFile(path.join(vault, base), `filters: 'file.ext == "md"'\nproperties:\n  note.label: {}\nviews:\n  - type: table\n    name: Select\n    order: [note.label]\n`);
  await writeFile(path.join(operon, "data.json"), JSON.stringify({ schemaVersion: 3, taxonomy: { pipelines: { pipelines: [] } },
    views: { filters: { filterIds: ["f1"], itemsById: { f1: { id: "f1", name: "Open", icon: null, rootGroup: { logic: "all", children: [] } } } } } }));
  await writeFile(path.join(operon, "manifest.json"), JSON.stringify({ version: "4.6.0" }));
  const count = n => ({ available: true, total: n, returned: n, truncated: false });
  const task = { operonId: "k0", source: "inline", path: "Cafe.md", description: "Eat kiwi", checkbox: "open", status: null,
    statusId: null, statusLabel: null, pipeline: null, pipelineId: null, priority: null, tags: [], parentTask: null,
    blocking: [], blockedBy: [], dates: { due: null, scheduled: null, started: null, completed: null, cancelled: null,
      datetimeStart: null, datetimeEnd: null, created: null, modified: null },
    fields: { description: "Eat kiwi" }, recurrence: { repeating: false, seriesId: null, occurrenceDate: null }, tier: "warm",
    line: 5, sourceMtime: 0, sourceKind: "operon-index", operonVersion: "4.6.0", bridgeVersion: "0.9.9", revision: "fnv1a32:01234567" };
  const runtime = { ok: true, contractVersion: "1", source: "operon-runtime", stale: false, generation: 1,
    settingsSignature: "fixture", limitations: [] };
  const rest = createServer(async (req, res) => {
    const url = decodeURIComponent(req.url.split("?")[0]);
    const send = value => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (url === "/") return send({ service: "Obsidian Local REST API", authenticated: true,
      versions: { obsidian: "fixture", self: "fixture" } });
    if (url === "/vault/") return send({ files: [...Object.keys(shapeNotes), base] });
    const file = url.slice("/vault/".length);
    if (url.startsWith("/vault/") && Object.hasOwn(shapeNotes, file)) {
      const info = await stat(path.join(vault, file));
      if (req.headers.accept === "text/markdown") {
        res.setHeader("content-type", "text/markdown; charset=utf-8");
        return res.end(shapeNotes[file]);
      }
      return send({ path: file, content: shapeNotes[file],
        stat: { size: Buffer.byteLength(shapeNotes[file]), mtime: info.mtimeMs, ctime: old.getTime() },
        frontmatter: { label: "fruit", ...(file === "Cafe.md" && { tags: ["hot"] }) }, tags: file === "Cafe.md" ? ["hot"] : [] });
    }
    if (url === "/extensions/obsidian-atomic-write-bridge/notes/links") return send({
      ok: true, contractVersion: 1, path: "Cafe.md",
      backend: { kind: "obsidian-metadata-cache", bindingFingerprint: "f".repeat(64) },
      cache: { available: true, consistency: "best_effort_non_atomic_snapshot", freshness: { status: "unknown",
        observedAt: new Date().toISOString(), observedFileMtimeMs: old.getTime(), reason: "public_metadata_cache_exposes_no_cache_timestamp" } },
      provenance: { sourceMetadata: "metadataCache.getFileCache", resolution: "metadataCache.getFirstLinkpathDest",
        subpath: "resolveSubpath", backlinks: "metadataCache.resolvedLinks", unresolved: "metadataCache.unresolvedLinks" },
      outgoing: [{ kind: "link", linkText: "Kiwi 0", original: "[[Kiwi 0]]",
        position: { start: { line: 4, col: 8, offset: 40 }, end: { line: 4, col: 18, offset: 50 } },
        linkPath: "Kiwi 0", subpath: "", resolution: { status: "resolved", targetPath: "Kiwi 0.md" },
        subpathValidation: { status: "not_applicable" }, provenance: "metadataCache.links" }],
      unresolved: [{ linkText: "Nowhere", count: 1 }], backlinks: [{ sourcePath: "Kiwi 0.md", count: 1 }],
      coverage: { outgoing: count(1), unresolved: count(1), backlinks: count(1) },
    });
    if (url === `/bases/${base}/query`) return send({ source: "engine", warnings: [], total: 4, page: 1, evaluate: false,
      baseSnapshot: { contractVersion: 1, path: base, bindingFingerprint: "b".repeat(64),
        sha256: createHash("sha256").update(await readFile(path.join(vault, base))).digest("hex") },
      rows: Object.keys(shapeNotes).map(name => ({ file: { path: name, name: name.slice(0, -3) }, props: { "note.label": "fruit" } })) });
    if (url === "/search/simple/") return send(Object.keys(shapeNotes).map(filename =>
      ({ filename, score: -1, matches: [{ match: { start: 0, end: 4 }, context: "kiwi" }] })));
    if (url.endsWith("/tasks/query") || url.endsWith("/tasks/filter")) return send({ ...runtime, source: "operon-live",
      cursor: "0", hasMore: false, tasks: [task], count: 1, total: 1 });
    if (url.endsWith("/validate")) return send({ ...runtime, taskCount: 1, summary: { P0: 0, P1: 0, P2: 0 }, violations: [] });
    if (url.endsWith("/configuration")) return send({ ...runtime, generation: undefined, operonVersion: "4.6.0", bridgeVersion: "0.9.9",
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
        docs: { folder: "", autoUpdateEnabled: false },
        views: { filters: [{ id: "f1", name: "Open", icon: null, definition: { rootGroup: { logic: "all", children: [] } } }] },
      } });
    if (url.endsWith("/status")) return send({ ...runtime,
      bridge: { id: "optimike-operon-bridge", version: "0.9.9", mode: "read-only" },
      operon: { present: true, version: "4.6.0", compatible: true, testedAgainst: "4.6.0", supportedRange: "4.6.0" },
      index: { ready: true, generation: 1, taskCount: 1, duplicateConflictCount: 0 },
      capabilities: { status: true, configuration: true, list: true, get: true, query: true, validate: true,
        finder: true, relationships: true, filterQuery: true, create: false, update: false, convert: false, transition: false },
    });
    res.statusCode = 404;
    return send({});
  }).listen(0, "127.0.0.1");
  await once(rest, "listening");
  const cleanup = [];
  t.after(async () => {
    await Promise.all(cleanup.map(fn => fn()));
    rest.closeAllConnections();
    await new Promise(resolve => rest.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  let run = 0;
  return { root, vault, cleanup, environment: (overrides = {}) => liveEnvironment(root, vault, rest, run++, overrides) };
}

// Keep each concrete occurrence, including array indexes and both engines.
function* servedLeaves(value, at = []) {
  if (value && typeof value === "object" && Object.keys(value).length) {
    for (const [key, item] of Object.entries(value)) {
      yield* servedLeaves(item, [...at, Array.isArray(value) ? Number(key) : key]);
    }
  } else {
    yield at;
  }
}

function mutateAt(data, at) {
  const copy = structuredClone(data);
  const parent = at.slice(0, -1).reduce((node, key) => node[key], copy);
  const key = at.at(-1);
  const value = parent[key];
  parent[key] = typeof value === "number" && ["scanStartedAt", "observedAt"].includes(key) ? 0 :
    typeof value === "number" ? value + 1 : typeof value === "string" ? value + "~" :
    typeof value === "boolean" ? !value : Array.isArray(value) ? ["~"] : value && typeof value === "object" ? { "~": 1 } : "~";
  return copy;
}

// A JSON response has a JSON value within the first text block. Enumerate
// those leaves and the enclosing MCP result without counting that value twice.
function unpackResult(result) {
  const [first, ...rest] = result.content;
  return { ...result, content: [{ ...first, text: JSON.parse(first.text) }, ...rest] };
}
function packResult(result) {
  const [first, ...rest] = result.content;
  return { ...result, content: [{ ...first, text: JSON.stringify(first.text) }, ...rest] };
}

const agrees = result => result.categories.length === 1 && result.categories[0] === "agreement";

test("every key a replayed tool serves is compared at each concrete occurrence", { skip: !native }, async t => {
  const { shadowTools } = await import("../dist/services/shadowParity/contract.js");
  // The coordinator refuses these before any replay, so they are never compared.
  const neverCompared = new Set(["obsidian_list_notes", "operon_find_tasks"]);
  const calls = [
    ["obsidian_read_note", { filePath: "Cafe.md" }],
    ["obsidian_read_note", { filePath: "Cafe.md", format: "json", includeStat: true }],
    ["obsidian_get_frontmatter", { filePath: "Cafe.md", key: "label" }],
    ["obsidian_note_links", { filePath: "Cafe.md" }],
    ["obsidian_global_search", { query: "kiwi", pageSize: 2, page: 1, responseMode: "detailed" }],
    ["obsidian_global_search", { query: "kiwi", pageSize: 2, page: 2, responseMode: "compact" }],
    ["bases_query", { base_id: base, view: "Select" }],
    ["operon_list_tasks", {}],
    ["operon_query_tasks", { search: "kiwi" }],
    ["operon_query_saved_filter", { filterSetId: "f1" }],
  ];
  const desktop = await shapesBench(t);
  const on = await stdio(t, desktop, { MCP_SHADOW_PARITY: "true", OBSIDIAN_ENABLE_CACHE: "true",
    OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_HEADLESS_OPERON_READS: "true", SHADOW_TEST_FAULT: "capture" });
  const responses = [];
  for (const [index, [name, args]] of calls.entries()) {
    const { message } = await on.call({ name, arguments: args }, index + 1);
    const live = message.result;
    assert.equal(parseToolResult(live).error, false, `${name} live: ${JSON.stringify(message)}`);
    await journal(on.state, index + 1);
    const captured = (await readFile(path.join(on.observed, "capture.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(captured.length, index + 1, `${name} was not replayed`);
    const disk = captured.at(-1).result;
    assert.equal(captured.at(-1).name, name);
    assert.equal(parseToolResult(disk).error, false, `${name} replay: ${JSON.stringify(captured.at(-1))}`);
    responses.push({ tool: name, args, live, disk });
  }
  assert.deepEqual([...shadowTools].filter(tool => !neverCompared.has(tool) && !calls.some(([name]) => name === tool)), []);
  const uncovered = [];
  let total = 0;
  let secondFilename = 0;
  for (const [index, { tool, args, live, disk }] of responses.entries()) {
    for (const [source, result] of [["Desktop", live], ["filesystem", disk]]) {
      const original = parseToolResult(result);
      const unpacked = unpackResult(result);
      assert.ok(agrees(compareToolResults(tool, original, original, args)), `${tool} must agree with itself`);
      for (const at of servedLeaves(unpacked)) {
        total++;
        const location = JSON.stringify(at);
        if (tool === search.name && location === '["content",0,"text","results",1,"filename"]') secondFilename++;
        const changed = parseToolResult(packResult(mutateAt(unpacked, at)));
        if (agrees(compareToolResults(tool, original, changed, args)) ||
            agrees(compareToolResults(tool, changed, original, args))) {
          uncovered.push(`${index} ${source} ${tool} ${location}`);
        }
      }
    }
  }
  t.diagnostic(`${total - uncovered.length}/${total} concrete leaf occurrences covered in both directions`);
  assert.equal(secondFilename, 4, "both paged searches must exercise the second row on both engines");
  assert.deepEqual(uncovered, [], "concrete leaves whose mutation survived in at least one direction");

  let exact = 0;
  let exactWithoutCreationTime = 0;
  let searchResultsExact = 0;
  let searchResultsExactWithoutCreationTime = 0;
  for (const { tool, args, live, disk } of responses) {
    const [a, b] = [live, disk].map(parseToolResult);
    const matches = (a, b) => Number(agrees(compareToolResults(tool, a, b, args)));
    exact += matches(a, b);
    if (tool !== search.name) {
      exactWithoutCreationTime += matches(a, b);
      continue;
    }
    const withoutCreationTime = result => {
      const unpacked = unpackResult(result);
      for (const row of unpacked.content[0].text.results) delete row.createdTime;
      return parseToolResult(packResult(unpacked));
    };
    const [left, right] = [live, disk].map(withoutCreationTime);
    exactWithoutCreationTime += matches(left, right);
    const rowsMatch = (a, b) => Number(agrees(compareShadow(
      tool, { results: a.data.results }, { results: b.data.results }, args,
    )));
    searchResultsExact += rowsMatch(a, b);
    searchResultsExactWithoutCreationTime += rowsMatch(left, right);
  }
  t.diagnostic(`Simulated Desktop full replies: ${exact}/10 exact, ${exactWithoutCreationTime}/10 without search createdTime`);
  t.diagnostic(`Search rows: ${searchResultsExact}/2 exact, ${searchResultsExactWithoutCreationTime}/2 without createdTime`);
  assert.deepEqual([searchResultsExact, searchResultsExactWithoutCreationTime], [0, 2]);
});

const response = data => ({ isError: false, content: [{ type: "text", text: JSON.stringify(data) }] });
const expectValue = categories => assert.deepEqual(categories, ["value"], `expected value, got ${categories.join(", ")}`);

for (const [label, tool, data, change] of [
  ["disk path", search.name, { results: [{ path: "A A.md", diskPath: "A\u00a0A.md" }] },
    data => { data.results[0].diskPath = "B.md"; }],
  ["freshness", search.name, { results: [], headlessRead: { freshness: "local-disk" } },
    data => { data.headlessRead.freshness = "cached"; }],
  ["tag type", read.name, { content: { content: markdown, tags: ["hot", "cold"] } },
    data => { data.content.tags = [["hot"], ["cold"]]; }],
  ["Base binding", query.name, { rows: [], baseSnapshot: { bindingFingerprint: "a".repeat(64) } },
    data => { delete data.baseSnapshot.bindingFingerprint; }],
  ["task revision", tasks.name, { tasks: [{ operonId: "t", revision: "filesystem-sha256:abc" }] },
    data => { delete data.tasks[0].revision; }],
  ["task mtime", tasks.name, { tasks: [{ operonId: "t", sourceMtime: 1704164645000 }] },
    data => { data.tasks[0].sourceMtime = 0; }],
  ["task source kind", tasks.name, { tasks: [{ operonId: "t", sourceKind: "operon-index" }] },
    data => { data.tasks[0].sourceKind = "filesystem-path"; }],
  ["task update capability", tasks.name, { tasks: [], capabilities: { update: false } },
    data => { data.capabilities.update = true; }],
]) {
  test(`public response witness: ${label}`, () => {
    const changed = structuredClone(data);
    change(changed);
    assert.ok(agrees(compareShadow(tool, data, data, {})));
    expectValue(compareShadow(tool, data, changed, {}).categories);
  });
}

test("public response witness: additional MCP block", () => {
  const values = { rows: [{ file: { path: "A.md" } }], total: 1 };
  const clean = response(values);
  const warning = { type: "text", text: "Row selection is incomplete." };
  const multiply = { ...clean, content: [...clean.content, warning] };
  const check = (a, b) => compareToolResults(query.name, parseToolResult(a), parseToolResult(b), {}).categories;
  assert.deepEqual(check(multiply, multiply), ["agreement"]);
  expectValue(check(clean, multiply));
  assert.deepEqual(check(multiply, { ...multiply, content: [clean.content[0], { ...warning, text: "Another warning" }] }), ["value"]);
});

test("public response witness: contradictory structured content", () => {
  const values = { rows: [{ file: { path: "A.md" } }], total: 1 };
  const text = response(values);
  const matching = { ...text, structuredContent: { total: 1, rows: values.rows } };
  const contradictory = { ...text, structuredContent: { total: 0, rows: [] } };
  const check = (a, b) => compareToolResults(query.name, parseToolResult(a), parseToolResult(b), {}).categories;
  assert.deepEqual(check(matching, matching), ["agreement"]);
  expectValue(check(text, contradictory));
  assert.deepEqual(check(text, matching), ["value"]);
  assert.deepEqual(check(contradictory, contradictory), ["value"]);
});

test("the first MCP text block compares exact decimals", () => {
  const numeric = number => parseToolResult({
    content: [{ type: "text", text: '{"content":{"content":"note","frontmatter":{"serial":' + number + '}}}' }],
  });
  const check = (a, b) => compareToolResults(read.name, numeric(a), numeric(b), read.arguments).categories;
  for (const [a, b] of [["1.5", "1.50"], ["15e-1", "1.5"], ["1.50000000000000010", "15.000000000000001e-1"]]) {
    assert.deepEqual(check(a, b), ["agreement"]);
  }
  for (const [a, b] of [["1.5000000000000001", "1.5"], ["9007199254740993", "9007199254740992"],
    ["1e-500", "0"], ["1e400", "2e400"]]) {
    assert.deepEqual(check(a, b), ["value"]);
    assert.deepEqual(check(b, a), ["value"]);
  }
  const roundedStructured = parseToolResult({
    content: [{ type: "text", text: '{"content":{"content":"note","frontmatter":{"serial":1.5000000000000001}}}' }],
    structuredContent: { content: { content: "note", frontmatter: { serial: 1.5 } } },
  });
  assert.equal(roundedStructured.consistent, false);
});

test("note tags preserve string membership and multiplicity", () => {
  const note = tags => ({ content: { content: markdown, tags } });
  const hotCold = note(["hot", "cold"]);
  assert.deepEqual(compareShadow(read.name, hotCold, note(["cold", "hot"]), {}).categories, ["agreement"]);
  assert.deepEqual(compareShadow(read.name, hotCold, note(["cold", "hot", "hot"]), {}).categories, ["value"]);
  assert.deepEqual(compareShadow(read.name, hotCold, note(["warm", "hot"]), {}).categories, ["value"]);
});

test("only complete public shapes are compared and the served order matters", () => {
  assert.equal(responseShape(read.name, { provenance: { partial: true }, content: "partial" }), undefined);
  assert.equal(responseShape(read.name, { content: {} }), undefined);
  assert.equal(responseShape(readKey.name, { success: true }), undefined);
  assert.equal(responseShape(search.name, { totalFilesFound: 0 }), undefined);
  assert.equal(responseShape(search.name, { totalFilesFound: 0, totalMatchesFound: 0, results: [] }), "lexical-search");
  assert.equal(parseToolResult({ isError: true, content: [{ text: '{"content":"looks complete"}' }] }).error, true);
  const page = { total: 0, tasks: [], source: "operon-live", stale: false };
  assert.equal(responseShape(tasks.name, page), "operon-page");
  assert.equal(responseShape(tasks.name, { ...page, stale: true }), undefined);
  assert.equal(responseShape(tasks.name, { ...page, source: "filesystem", capabilities: { configuration: false } }), undefined);
  const results = [{ path: "A.md" }, { path: "B.md" }];
  const a = { totalFilesFound: 2, totalMatchesFound: 2, results };
  const b = { ...a, results: [...results].reverse() };
  const rows = results.map(file => ({ file }));
  assert.deepEqual(compareShadow(query.name, { total: 2, rows },
    { total: 2, rows: [...rows].reverse() }, {}).categories, ["order"]);
  assert.deepEqual(compareShadow(search.name, a, b, {}).categories, ["order"]);
  assert.deepEqual(compareShadow(read.name, { content: "line\r\n" }, { content: "line\n" }, {}).categories, ["value"]);
  assert.deepEqual(compareShadow(search.name, a, { ...b, results: [{ path: "A.md" }, { path: "C.md" }] }, {}).categories,
    ["missing", "extra"]);
});

test("note parity compares the digest, path and each served stat", () => {
  const sha256 = createHash("sha256").update(markdown).digest("hex");
  const stats = { createdTime: "08:00:00 AM | 01-01-2026", modifiedTime: "09:00:00 AM | 01-01-2026", tokenCountEstimate: 14 };
  const md = { content: markdown, sha256, stats };
  const json = { ...md, content: {
    content: markdown, path: note, stat: { ctime: 1, mtime: 2, size: Buffer.byteLength(markdown) },
    frontmatter: { label: "open" }, tags: ["fruit"],
  }};
  const wrong = [
    ["markdown sha256", md, disk => { disk.sha256 = "0".repeat(64); }],
    ["json sha256", json, disk => { delete disk.sha256; }],
    ["note path", json, disk => { disk.content.path = "/another.md"; }],
    ["raw size", json, disk => { disk.content.stat.size++; }],
    ["raw modification time", json, disk => { disk.content.stat.mtime++; }],
    ["raw creation time", json, disk => { delete disk.content.stat.ctime; }],
    ["formatted creation time", json, disk => { disk.stats.createdTime = "N/A"; }],
    ["formatted modification time", md, disk => { disk.stats.modifiedTime = "10:00:00 AM | 01-01-2026"; }],
    ["token estimate", json, disk => { disk.stats.tokenCountEstimate++; }],
    ["local-only creation time presented with the same numeric value", json, disk => {
      disk.statProvenance = { ctime: { source: "filesystem-change-time", reliability: "local-only" } };
    }],
    ["unavailable creation date presented with the same formatted value", json, disk => {
      disk.statProvenance = { createdTime: { source: "unavailable", reason: "missing" } };
    }],
  ];
  for (const live of [md, json]) {
    assert.deepEqual(compareShadow(read.name, live, structuredClone(live), read.arguments).categories, ["agreement"]);
  }
  const missed = wrong.flatMap(([label, live, mutate]) => {
    const disk = structuredClone(live);
    mutate(disk);
    return compareShadow(read.name, live, disk, read.arguments).categories.includes("value") ? [] : [label];
  });
  assert.deepEqual(missed, []);
});

test("search and Bases parity compare pagination, off-page files and the Base snapshot", () => {
  const searchPage = { results: [{ path: note }], totalFilesFound: 12, totalMatchesFound: 27,
    currentPage: 2, pageSize: 1, totalPages: 12, hasMore: true, nextPage: 3,
    alsoFoundInFiles: ["Other.md"], alsoFoundInFilesTotal: 11 };
  const snapshot = { contractVersion: 1, path: base, sha256: "a".repeat(64), bindingFingerprint: "b".repeat(64) };
  const basePage = { rows: [{ file: { path: note }, props: { rank: 2 } }], total: 3, page: 2, evaluate: true,
    baseSnapshot: snapshot };
  for (const [tool, live, changes] of [
    [search.name, searchPage, { currentPage: 1, pageSize: 2, totalPages: 1, hasMore: false, nextPage: 4,
      alsoFoundInFiles: ["Elsewhere.md"], alsoFoundInFilesTotal: 10 }],
    [query.name, basePage, { page: 1, evaluate: false, "baseSnapshot.path": { ...snapshot, path: "Other.base" },
      "baseSnapshot.sha256": { ...snapshot, sha256: "c".repeat(64) } }],
  ]) {
    assert.deepEqual(compareShadow(tool, live, structuredClone(live), {}).categories, ["agreement"]);
    const missed = Object.entries(changes).flatMap(([field, value]) => {
      const changed = { ...live, [field.split(".")[0]]: value };
      return compareShadow(tool, live, changed, {}).categories.includes("value") ? [] : [field];
    });
    assert.deepEqual(missed, [], tool);
  }
  const otherEngine = { ...basePage, baseSnapshot: { ...snapshot, bindingFingerprint: "d".repeat(64) } };
  assert.deepEqual(compareShadow(query.name, basePage, otherEngine, {}).categories, ["value"]);
});

test("projection detects tags, frontmatter, search totals and changed row bodies", () => {
  const details = { content: markdown, tags: ["fruit"], frontmatter: { label: "open" } };
  const searchPage = { results: [{ path: note, matchCount: 1 }], totalFilesFound: 1, totalMatchesFound: 1 };
  const basePage = { total: 1, rows: [{ file: { path: note }, props: { rank: 2 } }] };
  for (const [tool, live, disk] of [
    [read.name, { content: details }, { content: { ...details, tags: [] } }],
    [read.name, { content: details }, { content: { ...details, frontmatter: { label: "closed" } } }],
    [search.name, searchPage, { ...searchPage, totalFilesFound: 2 }],
    [search.name, searchPage, { ...searchPage, totalMatchesFound: 2 }],
    [search.name, searchPage, { ...searchPage, results: [{ path: note, matchCount: 2 }] }],
    [query.name, basePage, { ...basePage, rows: [{ file: { path: note }, props: { rank: 3 } }] }],
  ]) assert.deepEqual(compareShadow(tool, live, disk, {}).categories, ["value"]);
});

test("canonical NFC paths identify rows and their diagnostic examples", () => {
  const searchPage = { results: [{ path: note, matchCount: 1 }], totalFilesFound: 1, totalMatchesFound: 1 };
  const disk = { ...searchPage, results: [{ path: note.normalize("NFD"), matchCount: 2 }] };
  assert.deepEqual(compareShadow(search.name, searchPage, disk, {}), { categories: ["value"], paths: [note] });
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
    inconclusive: 2, status: "compared", agreementRateAmongComparable: 0.5 });
  assert.deepEqual(report.inconclusive, { budget: 1, "headless-error": 1 });
  assert.deepEqual(report.differences, { value: 1 });

  // Old journals may already have counted a mixed inventory as an agreement.
  await appendShadowRecord(state, { ...base, tool: list.name, categories: ["agreement"] });
  const oldInventory = await shadowReport(state);
  assert.equal(oldInventory.tools[list.name].agreementRateAmongComparable, null);
  assert.equal(oldInventory.inconclusive.scope, 1);
  assert.equal(oldInventory.campaign, null);
});

test("shadow state is refused inside the vault before writing anything", async t => {
  const vault = await temporary(t, "optimike-shadow-forbidden-");
  t.after(replaceEnv("MCP_SHADOW_STATE_DIR", path.join(vault, "child", "state")));
  await assert.rejects(shadowDirectory([vault], true), /outside the vault/u);
  assert.throws(() => registerShadowCoordinator(randomUUID(), [vault]), /outside the vault/u);
  assert.deepEqual(await readdir(vault), []);
});

function replaceEnv(key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  return () => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  };
}

function filesystemStdio(t, fixture, vault = fixture.vault, overrides = {}) {
  return stdio(t, fixture, { OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_VAULT: vault,
    OBSIDIAN_API_KEY: "", OBSIDIAN_HEADLESS_SEARCH: "true",
    OBSIDIAN_HEADLESS_DIRECT_READS: "true", OBSIDIAN_HEADLESS_READ_PROVENANCE: "true", ...overrides });
}

async function runnerFixture(t, vault = undefined) {
  vault ??= await temporary(t, "optimike-shadow-clock-vault-");
  const state = await temporary(t, "optimike-shadow-clock-state-");
  t.after(replaceEnv("OBSIDIAN_RUNTIME_MODE", "headless-readonly"));
  t.after(replaceEnv("OBSIDIAN_VAULT", vault));
  t.after(replaceEnv("OBSIDIAN_SHARED_CACHE_DB_PATH", ":memory:"));
  const { config } = await import("../dist/config/index.js");
  const previous = { obsidianVaultPath: config.obsidianVaultPath, obsidianRuntimeMode: config.obsidianRuntimeMode,
    upstreamSyncHeartbeatFile: config.upstreamSyncHeartbeatFile };
  Object.assign(config, { obsidianVaultPath: vault, obsidianRuntimeMode: "live", upstreamSyncHeartbeatFile: undefined });
  t.after(() => Object.assign(config, previous));
  t.after(replaceEnv("MCP_SHADOW_STATE_DIR", state));
  const { ShadowRunner } = await import("../dist/services/shadowParity/runner.js");
  const job = { tool: read.name, args: read.arguments, live: { content: [{
    type: "text", text: JSON.stringify({ content: markdown, sha256: createHash("sha256").update(markdown).digest("hex") }),
  }] } };
  return { ShadowRunner, config, vault, state, job };
}

test("the campaign counts admissions, refusals and revision evidence across restarts", { skip: !native }, async t => {
  const { ShadowRunner, vault, state, job } = await runnerFixture(t);
  const settings = { sample: 1, queue: 1, intervalMs: 0, budgetMs: 10_000, coldBudgetMs: 30_000 };
  const runner = new ShadowRunner(settings);
  t.after(() => runner.close());
  const file = path.join(vault, note);
  await writeFile(file, markdown);
  await writeFile(path.join(vault, base), "views:\n  - type: table\n    name: Select\n");
  const delivered = Date.now() - 10_000;
  const changed = new Date(delivered + 3_000);
  await utimes(file, changed, changed);
  const wallNow = Date.now.bind(Date);
  let deliveryClock = delivered;
  t.mock.method(Date, "now", () => deliveryClock);
  const rest = await bench(t);
  const desktop = await stdio(t, rest);
  const jsonRead = { ...read, arguments: { ...read.arguments, format: "json" } };
  const jsonJob = async () => ({ ...job, args: jsonRead.arguments,
    live: (await desktop.call(jsonRead)).message.result });
  async function sample(item) {
    assert.equal(runner.reserve(item.tool), true);
    runner.delivered(item);
    await runner.waitForIdle();
  }
  assert.equal(runner.reserve(job.tool), true);
  assert.equal(runner.reserve(job.tool), false); // capacity miss
  const filesystem = await filesystemStdio(t, rest, vault);
  const startedAt = wallNow();
  const live = (await filesystem.call(read)).message.result;
  deliveryClock = wallNow();
  runner.delivered({ ...job, live, startedAt }); // exact
  deliveryClock = delivered;
  await runner.waitForIdle();
  await writeFile(file, different);
  rest.setContent(different);
  const older = await jsonJob();
  await writeFile(file, markdown);
  await utimes(file, changed, changed);
  await sample(older);
  assert.equal((await shadowReport(state)).campaign?.totals.temporal, 1);

  // Local REST strips its reserved position property. The filesystem JSON
  // reader preserves the user property from the very same Markdown bytes.
  const sameBytes = "---\nposition: fixture\n---\n";
  await writeFile(file, sameBytes);
  await utimes(file, new Date(delivered - 1000), new Date(delivered - 1000));
  rest.setContent(sameBytes);
  await sample(await jsonJob());
  const engine = (await journal(state, 3)).records[2];
  assert.deepEqual(engine.categories, ["value"]);
  assert.equal(engine.sameRevision, true);
  await sample({ ...job, args: { filePath: note }, live: { content: [{ text: JSON.stringify({ content: different }) }] } });
  await sample({ ...job, tool: search.name, args: search.arguments,
    live: { content: [{ text: JSON.stringify({ results: [{}], totalFilesFound: 1, totalMatchesFound: 1 }) }] } });
  await sample({ ...job, tool: query.name, args: { ...query.arguments, sort: [{ prop: "file.name" }] } });
  await sample({ ...job, live: { isError: true } });
  await runner.close();
  // A second process can receive only misses. No later sample is required to flush them.
  await rm(path.join(state, "shadow.jsonl")); // retained diagnostics can rotate away
  const second = new ShadowRunner({ ...settings, sample: 0 });
  t.after(() => second.close());
  assert.equal(second.reserve(job.tool), false);
  await second.waitForIdle();
  const cli = fileURLToPath(new URL("../dist/shadow-parity.js", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "report"]);
  const report = JSON.parse(stdout);
  t.diagnostic(JSON.stringify(report.campaign?.totals));
  // Both coordinators joined one campaign. The second is still running.
  assert.deepEqual(report.campaign.coordinators.registered.map(entry => entry.id).sort(),
    [runner.coordinatorId, second.coordinatorId].sort());
  assert.deepEqual(report.campaign.coordinators.closedCleanly, [runner.coordinatorId]);
  assert.equal(report.campaign.publishable, false);
  assert.deepEqual(report.campaign.unpublishableReasons, ["unclosed-coordinators"]);
  assert.deepEqual(report.campaign?.totals, {
    eligible: 9, delivered: 7, sampled: 7, comparable: 3, exact: 1, headlessRefused: 1, inconclusive: 3,
    temporal: 1, engine: 2, unknownRevision: 1, unknownRevisionReasons: { "missing-path": 1 }, setupFailures: 0,
    otherInconclusiveReasons: { "live-error": 1 },
    headlessRefusedRate: 1 / 7, engineRate: 2 / 7, indeterminateRate: 3 / 7,
    agreementLowerBound: 1 / 7, agreementRateAmongComparable: 1 / 3,
  });
  assert.equal(report.campaign.tools[query.name].headlessRefused, 1);
  assert.equal(report.campaign.tools[query.name].agreementRateAmongComparable, null);
  await second.close();
  const closed = (await shadowReport(state)).campaign;
  assert.equal(closed.publishable, true);
  assert.equal(closed.coordinators.closedCleanly.length, 2);
});

test("sampling, minimum gap and pause are enforced before a replay", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const runner = new ShadowRunner({ sample: 0.1, queue: 4, intervalMs: 15_000, budgetMs: 100, coldBudgetMs: 200 });
  t.after(() => runner.close());
  let random = 0.1;
  let now = Date.now();
  t.mock.method(Math, "random", () => random);
  t.mock.method(Date, "now", () => now);
  assert.equal(runner.reserve(list.name), false);
  random = 0.09;
  await setShadowPaused(state, true);
  assert.equal(runner.reserve(list.name), true);
  runner.delivered({ ...job, tool: list.name });
  await runner.waitForIdle();
  // A pause cancels the replay, not the count. No replay ran and no row was written.
  assert.ok(!(await readdir(state)).some(name => name === "shadow.jsonl" || name.endsWith(".key")));
  const paused = (await shadowReport(state)).campaign.tools[list.name];
  assert.deepEqual([paused.eligible, paused.delivered, paused.sampled, paused.otherInconclusiveReasons],
    [2, 1, 1, { paused: 1 }]);
  await setShadowPaused(state, false);
  // The paused sample started the minimum gap like any other.
  assert.equal(runner.reserve(list.name), false);
  now += 15_000;
  assert.equal(runner.reserve(list.name), true);
  runner.delivered({ ...job, tool: list.name });
  await runner.waitForIdle();
  assert.equal((await journal(state)).records[0].reason, "scope");
  now += 14_999;
  assert.equal(runner.reserve(list.name), false);
  now++;
  assert.equal(runner.reserve(list.name), true);
  runner.cancel(list.name);
  await runner.waitForIdle();
  await runner.close();
});

function controlledWorkers(t) {
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const dispatched = new EventEmitter();
  class Worker extends EventEmitter {
    connected = true;
    exitCode = null;
    signalCode = null;
    unref() {}
    ref() {}
    send({ id }) { dispatched.emit("request", this, id); }
    kill(signal) {
      this.signalCode = signal;
      this.connected = false;
      this.emit("close");
    }
    reply(id) {
      this.emit("message", { id, measurement: { categories: ["agreement"], paths: [], replica: { lastRefreshAt: null } },
        resources: { cpuMs: 0, maxRssKiB: 0 } });
    }
  }
  t.mock.method(childProcess, "spawn", () => new Worker());
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return async (runner, job) => {
    const request = once(dispatched, "request");
    assert.equal(runner.reserve(job.tool), true);
    runner.delivered(job);
    const settled = runner.waitForIdle();
    const [worker, id] = await request;
    return { worker, id, settled };
  };
}

test("an idle worker stays warm across gaps, uses its warm deadline and is reaped", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const dispatch = controlledWorkers(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 200 });
  t.after(() => runner.close());
  const first = await dispatch(runner, job);
  first.worker.reply(first.id);
  await first.settled;
  t.mock.timers.tick(60_000);
  assert.equal(first.worker.connected, true);
  const warm = await dispatch(runner, job);
  assert.ok(warm.worker === first.worker, "a read after a gap must reuse the live worker");
  warm.worker.reply(warm.id);
  await warm.settled;
  t.mock.timers.tick(5 * 60_000);
  assert.equal(warm.worker.connected, false);
  const cold = await dispatch(runner, job);
  assert.ok(cold.worker !== warm.worker, "a read after idle expiry needs a new worker");
  t.mock.timers.tick(100);
  assert.equal(cold.worker.connected, true);
  cold.worker.reply(cold.id);
  await cold.settled;
  const stuck = await dispatch(runner, job);
  assert.ok(stuck.worker === cold.worker, "the deadline must apply to the existing warm worker");
  t.mock.timers.tick(100);
  assert.equal(stuck.worker.connected, false);
  await stuck.settled;
  assert.equal((await journal(state, 4)).records.at(-1).reason, "budget");
  await runner.close();
});

test("a changed Sync receipt makes an otherwise successful replay inconclusive", async t => {
  const { ShadowRunner, config, vault, state, job } = await runnerFixture(t);
  const dispatch = controlledWorkers(t);
  const heartbeat = path.join(state, "heartbeat.json");
  config.upstreamSyncHeartbeatFile = heartbeat;
  const pull = new Date(Date.now() - 3_000).toISOString();
  const receipt = { version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    state: "ok", lastSuccessfulPull: { startedAt: pull, completedAt: pull } };
  const publish = elapsed => writeFile(heartbeat, JSON.stringify({
    ...receipt, heartbeatAt: new Date(Date.now() - elapsed).toISOString(),
  }));
  await publish(1_000);
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 5_000, coldBudgetMs: 30_000 });
  t.after(() => runner.close());
  const pending = await dispatch(runner, job);
  await publish(0);
  pending.worker.reply(pending.id);
  await pending.settled;
  const { records: [record] } = await journal(state);
  assert.equal(record.reason, "sync");
  assert.equal(record.comparable, false);
  assert.equal(record.replica.upstreamSync, "current");
  await runner.close();
});

test("modern HTTP samples a completed body and releases a cancelled one", { skip: !native }, async t => {
  const { state, job } = await runnerFixture(t);
  t.after(replaceEnv("MCP_SHADOW_PARITY", "true"));
  t.after(replaceEnv("MCP_SHADOW_SAMPLE_RATE", "1"));
  t.after(replaceEnv("MCP_SHADOW_MIN_INTERVAL_MS", "0"));
  t.after(replaceEnv("MCP_SHADOW_QUEUE_SIZE", "1"));
  const { initializeShadow, closeShadow, modernShadowCapture, modernShadowObserver } =
    await import("../dist/mcp-server/transports/shadowTransport.js");
  await initializeShadow();
  t.after(closeShadow);
  const observe = modernShadowObserver();
  const capture = modernShadowCapture();
  const signal = new AbortController().signal;
  const cancelled = envelope("tools/call", readKey);
  const stream = await observe(cancelled, signal, async () => {
    capture(cancelled, job.live);
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([42])); } }));
  });
  await stream.body.cancel();
  const completed = envelope("tools/call", read);
  const reply = await observe(completed, signal, async () => {
    capture(completed, job.live);
    return new Response("completed");
  });
  assert.equal(await reply.text(), "completed");
  assert.deepEqual((await journal(state)).records.map(record => record.tool), [read.name]);
  const { totals } = (await shadowReport(state)).campaign;
  assert.equal(totals.eligible, 2);
  assert.equal(totals.sampled, 1);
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

test("revision attribution checks the union of files including unchanged rows", async t => {
  const { attributeDifference } = await import("../dist/services/shadowParity/compare.js");
  const { vault, job } = await runnerFixture(t);
  const old = Date.now() - 10_000;
  const delivery = old + 5000;
  const rows = [];
  for (let i = 0; i < 6; i++) {
    const name = i + ".md";
    await writeFile(path.join(vault, name), "fixture");
    await utimes(path.join(vault, name), new Date(old), new Date(old));
    rows.push({ path: name });
  }
  const check = (tool, args, live, disk) => attributeDifference({
    ...job, tool, args, sameVault: true, deliveredAt: delivery,
  }, live, disk, vault);
  const searchDiff = () => check(search.name, {}, { results: rows }, { results: rows.slice(1) });
  assert.equal((await searchDiff()).sameRevision, true);
  const file = { path: "0.md" };
  for (const [tool, args, data] of [
    [readKey.name, { filePath: file.path }, { value: "field" }],
    [links.name, {}, { path: file.path, outgoing: [], backlinks: [] }],
    [query.name, { base_id: file.path }, { rows: [{file}] }],
    [tasks.name, {}, { tasks: [file] }],
  ]) assert.equal((await check(tool, args, data, data)).sameRevision, true, tool);
  await mkdir(path.join(vault, "nested"));
  await writeFile(path.join(vault, "nested", "real.md"), "fixture");
  await symlink(path.join(vault, "nested"), path.join(vault, "alias"), "junction");
  await link(path.join(vault, "0.md"), path.join(vault, "hard.md"));
  for (const unsafe of ["alias/real.md", "hard.md"]) {
    assert.equal((await check(search.name, {}, { results: [{ path: unsafe }] }, { results: [] })).revisionIssue,
      "unsafe-path", unsafe);
  }
  await rm(path.join(vault, "hard.md"));
  await utimes(path.join(vault, "5.md"), new Date(), new Date());
  assert.equal((await searchDiff()).reason, "temporal");
  await rm(path.join(vault, "5.md"));
  assert.equal((await searchDiff()).reason, "temporal");
  assert.equal((await check(search.name, {}, { results: [{}] }, { results: [] })).revisionIssue, "missing-path");
  assert.equal((await check(search.name, {}, { results: [{path:"../unsafe"}] }, { results: [] })).revisionIssue, "unsafe-path");
});

test("search pagination differences are attributed using verified disk spellings", async t => {
  const { attributeDifference } = await import("../dist/services/shadowParity/compare.js");
  const { vault, job } = await runnerFixture(t);
  const old = Date.now() - 10_000;
  const diskPath = "Fruits\u00a0d’été.md";
  const file = path.join(vault, diskPath);
  await writeFile(file, "fixture");
  await utimes(file, new Date(old), new Date(old));
  const live = { results: [{ path: "Fruits d’été.md", diskPath }], totalFilesFound: 2, totalMatchesFound: 2,
    currentPage: 1, pageSize: 1, totalPages: 2, hasMore: true };
  const replay = { ...live, hasMore: false };
  assert.deepEqual(compareShadow(search.name, live, replay, {}).categories, ["value"]);
  const searchJob = { ...job, tool: search.name, args: {}, sameVault: true, deliveredAt: old + 5000 };
  assert.deepEqual(await attributeDifference(searchJob, live, replay, vault), { sameRevision: true });
  const unrelated = { results: [{ path: "Different note.md", diskPath }] };
  assert.equal((await attributeDifference(searchJob, unrelated, unrelated, vault)).reason, "temporal");
});

test("Bases attribute differences using the unique physical spelling", async t => {
  const { attributeDifference } = await import("../dist/services/shadowParity/compare.js");
  const { vault, job } = await runnerFixture(t);
  const old = new Date(Date.now() - 10_000);
  const physical = path.join(vault, "Folder\u202fOne");
  await mkdir(physical);
  for (const file of [path.join(vault, base), path.join(physical, "Note\u00a0One.md")]) {
    await writeFile(file, "fixture");
    await utimes(file, old, old);
  }
  const live = { rows: [{ file: { path: "Folder One/Note One.md" }, props: { rank: 1 } }] };
  const disk = { rows: [{ file: live.rows[0].file, props: { rank: 2 } }] };
  const check = () => attributeDifference({
    ...job, tool: query.name, args: query.arguments, sameVault: true, deliveredAt: old.getTime() + 2_000,
  }, live, disk, vault);
  assert.deepEqual(await check(), { sameRevision: true });
  await writeFile(path.join(physical, "Note One.md"), "alias");
  assert.deepEqual(await check(), { comparable: false, reason: "unknown-revision", revisionIssue: "unsafe-path" });
  await rm(path.join(physical, "Note One.md"));
  await utimes(path.join(physical, "Note\u00a0One.md"), new Date(), new Date());
  assert.deepEqual(await check(), { comparable: false, reason: "temporal" });
});

test("two hundred search results including one hundred invented paths count as engine", async t => {
  const { attributeDifference } = await import("../dist/services/shadowParity/compare.js");
  const { vault, job } = await runnerFixture(t);
  const files = Array.from({ length: 200 }, (_, i) => ({ path: i + ".md" }));
  const live = files.slice(0, 100);
  await Promise.all(live.map(row => writeFile(path.join(vault, row.path), "fixture")));
  const revision = await attributeDifference({ ...job, tool: search.name, sameVault: true, deliveredAt: Date.now() + 1000 },
    { results: live }, { results: files }, vault);
  assert.deepEqual(revision, { sameRevision: true });
});

test("clean close preserves queued, missed and undelivered calls", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const runner = new ShadowRunner({ sample: 1, queue: 2, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
  assert.ok(runner.reserve(job.tool));
  runner.delivered(job);
  assert.ok(runner.reserve(list.name));
  assert.equal(runner.reserve(job.tool), false);
  await runner.close();
  const campaign = (await shadowReport(state)).campaign;
  assert.deepEqual([campaign.totals.eligible, campaign.totals.delivered, campaign.totals.sampled], [3, 1, 1]);
  // The queued delivery gets an outcome. It is not left unfinished.
  assert.deepEqual(campaign.totals.otherInconclusiveReasons, { lostOnShutdown: 1 });
  assert.deepEqual(campaign.coordinators.closedCleanly, [runner.coordinatorId]);
  assert.equal(campaign.publishable, true);
});

// Start a coordinator in a child process, deliver one sampled response and
// kill the process before the coordinator's first drain.
function killBeforeDrain(vault, state) {
  const runner = pathToFileURL(fileURLToPath(new URL("../dist/services/shadowParity/runner.js", import.meta.url))).href;
  const code = `const { ShadowRunner } = await import(${JSON.stringify(runner)});
    const lane = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
    if (!lane.reserve("obsidian_list_notes")) process.exit(3);
    lane.delivered({ tool: "obsidian_list_notes", args: {}, live: { content: [{ text: "{}" }] } });
    process.kill(process.pid, "SIGKILL");`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: {
    ...isolatedStateEnv(), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: vault, OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:", MCP_SHADOW_STATE_DIR: state } });
  assert.equal(result.signal, "SIGKILL", result.stderr);
}

test("a coordinator registers its campaign before it samples, so a kill leaves it provisional", { skip: process.platform === "win32" }, async t => {
  const { ShadowRunner, vault, state, job } = await runnerFixture(t);
  // First start in an empty directory, killed before its first drain.
  killBeforeDrain(vault, state);
  const first = (await shadowReport(state)).campaign;
  assert.ok(first, "the killed coordinator's campaign is reported");
  assert.match(first.id, /^[0-9a-f-]{36}$/u);
  assert.equal(first.publishable, false);
  assert.deepEqual(first.unpublishableReasons, ["unclosed-coordinators"]);
  assert.equal(first.coordinators.registered.length, 1);
  // A later clean coordinator joins the same campaign. It cannot make the
  // campaign publishable while the killed one never closed.
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
  const registered = await readdir(state);
  assert.ok(registered.includes(`coordinator-${runner.coordinatorId}.json`), "registered before any sample");
  assert.ok(runner.reserve(list.name));
  runner.delivered({ ...job, tool: list.name });
  await runner.close();
  const joined = (await shadowReport(state)).campaign;
  assert.equal(joined.id, first.id);
  assert.equal(joined.startedAt, first.startedAt);
  assert.deepEqual(joined.coordinators.closedCleanly, [runner.coordinatorId]);
  assert.equal(joined.publishable, false);
  // A kill after a clean campaign makes it provisional again.
  const clean = await temporary(t, "optimike-shadow-clean-state-");
  process.env.MCP_SHADOW_STATE_DIR = clean;
  const seeded = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
  assert.ok(seeded.reserve(list.name));
  seeded.delivered({ ...job, tool: list.name });
  await seeded.close();
  const before = (await shadowReport(clean)).campaign;
  assert.equal(before.publishable, true);
  killBeforeDrain(vault, clean);
  const after = (await shadowReport(clean)).campaign;
  assert.equal(after.id, before.id);
  assert.equal(after.publishable, false);
  assert.equal(after.coordinators.registered.length, 2);
  assert.deepEqual(after.coordinators.closedCleanly, before.coordinators.closedCleanly);
});

test("a coordinator that cannot record the campaign does not sample", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const seeded = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
  assert.ok(seeded.reserve(list.name));
  seeded.delivered({ ...job, tool: list.name });
  await seeded.close();
  const before = await shadowReport(state);
  await chmod(state, 0o500);
  try {
    const diagnostics = [];
    const stderr = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", (text, ...args) => {
      if (typeof text !== "string" || !text.startsWith('{"diagnostic":"shadow-')) return stderr(text, ...args);
      diagnostics.push(JSON.parse(text));
      return true;
    });
    const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
    assert.deepEqual(diagnostics, [{ diagnostic: "shadow-campaign-unavailable", coordinator: runner.coordinatorId }]);
    assert.equal(runner.reserve(list.name), false);
    assert.equal(runner.reserve(read.name), false);
    const stuck = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
    assert.equal(stuck.reserve(list.name), false);
    // A process that stops before the directory recovers stays invisible.
    assert.deepEqual(await stuck.close(),
      { diagnostic: "shadow-campaign-unavailable", coordinator: stuck.coordinatorId, unmeasured: 1 });
    assert.deepEqual(await shadowReport(state), before);
    // The directory recovers before the other process stops. It registers at
    // close with the two calls it served unmeasured.
    await chmod(state, 0o700);
    assert.equal(await runner.close(), undefined);
    assert.deepEqual(diagnostics.at(-1), { diagnostic: "shadow-late-registration", coordinator: runner.coordinatorId, unmeasured: 2 });
  } finally { await chmod(state, 0o700); }
  // The earlier campaign can no longer be published.
  const after = await shadowReport(state);
  assert.equal(before.campaign.publishable, true);
  assert.deepEqual([after.campaign.id, after.campaign.publishable, after.campaign.unpublishableReasons, after.campaign.unregisteredCalls],
    [before.campaign.id, false, ["unregistered-calls"], 2]);
  assert.deepEqual(after.campaign.totals.delivered, before.campaign.totals.delivered);
});

test("a pause after delivery cancels the replay but keeps the response in the denominator", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const runner = new ShadowRunner({ sample: 1, queue: 2, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
  assert.ok(runner.reserve(list.name));
  runner.delivered({ ...job, tool: list.name });
  await runner.waitForIdle();
  assert.ok(runner.reserve(list.name));
  runner.delivered({ ...job, tool: list.name });
  // The operator pauses before the coordinator drains this delivery.
  writeFileSync(path.join(state, "paused"), "", { flag: "wx", mode: 0o600 });
  await runner.waitForIdle();
  await setShadowPaused(state, false);
  await runner.close();
  const campaign = (await shadowReport(state)).campaign;
  const row = campaign.tools[list.name];
  assert.deepEqual([row.eligible, row.delivered, row.sampled, row.inconclusive], [2, 2, 2, 2]);
  assert.deepEqual(row.otherInconclusiveReasons, { scope: 1, paused: 1 });
  assert.equal((await journal(state)).records.length, 1);
  assert.equal(campaign.publishable, true);
});

test("clean close bounds a stalled campaign write and accounts for abandoned samples", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const fs = createRequire(import.meta.url)("node:fs/promises");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (to.endsWith(".counts.json")) {
      started.resolve();
      await resume.promise;
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const runner = new ShadowRunner({ sample: 1, queue: 2, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100, closeBudgetMs: 30 });
  for (let i = 0; i < 2; i++) {
    assert.ok(runner.reserve(job.tool));
    runner.delivered(job);
  }
  await new Promise(resolve => setImmediate(resolve));
  await started.promise;
  try {
    const result = await Promise.race([runner.close(), delay(350).then(() => "unbounded")]);
    assert.deepEqual(result, { diagnostic: "shadow-shutdown-timeout", lostOnShutdown: 2 });
  } finally { resume.resolve(); await runner.waitForIdle(); }
  const { totals } = (await shadowReport(state)).campaign;
  assert.equal(totals.otherInconclusiveReasons.lostOnShutdown, 2);
  assert.deepEqual([totals.delivered, totals.sampled], [2, 2]);
});

for (const recover of [true, false]) {
  const outcome = recover ? "is recorded at close and blocks publication" : "leaves an unclosed, unpublishable coordinator";
  test(`a campaign save failure ${outcome}`, async t => {
    const { ShadowRunner, state, job } = await runnerFixture(t);
    const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
    const sample = async () => {
      assert.ok(runner.reserve(list.name));
      runner.delivered({ ...job, tool: list.name });
      await runner.waitForIdle();
    };
    await sample();
    const fs = createRequire(import.meta.url)("node:fs/promises");
    const rename = fs.rename;
    let blocked = true;
    t.mock.method(fs, "rename", async (from, to) => {
      if (blocked && path.dirname(to) === state && path.basename(to).endsWith(".counts.json")) {
        throw Object.assign(new Error("synthetic private filesystem detail"), { code: "EROFS" });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const diagnostics = [];
    const stderr = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", (text, ...args) => {
      if (typeof text !== "string" || !text.startsWith('{"diagnostic":"shadow-')) return stderr(text, ...args);
      assert.ok(!text.includes("synthetic private filesystem detail"));
      diagnostics.push(JSON.parse(text));
      return true;
    });
    await sample();
    await sample();
    const during = (await shadowReport(state)).campaign;
    blocked = !recover;
    await Promise.all([runner.close(), runner.close()]);
    const { campaign } = await shadowReport(state);
    const attempts = diagnostics.filter(entry => entry.diagnostic === "shadow-save-failure");
    const stages = ["admission", "outcome", "admission", "outcome"];
    assert.deepEqual(attempts.map(entry => entry.stage), recover ? stages : [...stages, "close"]);
    assert.ok(attempts.every(entry => entry.coordinator === runner.coordinatorId));
    // While saves fail, the report shows the last saved counts of a running coordinator.
    assert.equal(during.publishable, false);
    assert.deepEqual(during.unpublishableReasons, ["unclosed-coordinators"]);
    assert.equal(campaign.publishable, false);
    if (recover) {
      assert.deepEqual(campaign.unpublishableReasons, ["save-failures"]);
      assert.equal(campaign.saveFailures, 4);
      assert.deepEqual([campaign.totals.delivered, campaign.totals.sampled, campaign.totals.inconclusive], [3, 3, 3]);
      assert.ok(diagnostics.some(entry => entry.diagnostic === "shadow-campaign-unpublishable" && entry.saveFailures === 4));
    } else {
      assert.deepEqual(campaign.unpublishableReasons, ["unclosed-coordinators"]);
      assert.deepEqual(campaign.coordinators.closedCleanly, []);
      assert.ok(diagnostics.some(entry => entry.diagnostic === "shadow-campaign-unpublishable"));
    }
  });
}

test("setup failure survives recovery", async t => {
  const { ShadowRunner, state, config, vault, job } = await runnerFixture(t);
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 });
  for (const failure of ["mount", "state"]) {
    config.obsidianVaultPath = failure === "mount" ? path.join(vault, "absent") : vault;
    process.env.MCP_SHADOW_STATE_DIR = failure === "state" ? vault : state;
    assert.ok(runner.reserve(job.tool));
    runner.delivered(job);
    await runner.waitForIdle();
  }
  config.obsidianVaultPath = vault;
  process.env.MCP_SHADOW_STATE_DIR = state;
  await runner.close();
  const counts = (await shadowReport(state)).campaign?.totals;
  assert.equal(counts?.setupFailures, 2);
  assert.equal(counts.inconclusive, 2);
});
test("a truncated or foreign campaign file blocks the report", async t => {
  const id = "12345678-1234-1234-1234-123456789abc";
  const manifest = { version: 1, campaignId: id, startedAt: "2026-01-01T00:00:00.000Z" };
  const registration = { version: 1, campaignId: id, coordinatorId: id, startedAt: manifest.startedAt };
  for (const files of [
    { "campaign.json": '{"' },
    { "campaign.json": JSON.stringify(manifest), [`coordinator-${id}.json`]: '{"' },
    { "campaign.json": JSON.stringify(manifest), [`coordinator-${id}.json`]: JSON.stringify(registration),
      [`coordinator-${id}.counts.json`]: '{"' },
    { "campaign.json": JSON.stringify(manifest),
      [`coordinator-${id}.json`]: JSON.stringify({ ...registration, campaignId: "87654321-1234-1234-1234-123456789abc" }) },
    { [`coordinator-${id}.json`]: JSON.stringify(registration) },
    { "campaign.json": JSON.stringify(manifest), [`coordinator-${id}.counts.json`]: JSON.stringify({ version: 1,
      campaignId: id, coordinatorId: id, closed: true, closedAt: manifest.startedAt, saveFailures: 0, tools: {} }) },
  ]) {
    const dir = await temporary(t, "shadow-truncated-");
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
    await assert.rejects(shadowReport(dir), JSON.stringify(Object.keys(files)));
  }
});

test("a coordinator whose deliveries exceed its sampled counts, or a campaign without coordinators, is unpublishable", async () => {
  const { CampaignCounts, campaignReport } = await import("../dist/services/shadowParity/campaign.js");
  const manifest = { version: 1, campaignId: randomUUID(), startedAt: new Date().toISOString() };
  assert.deepEqual(campaignReport(manifest, []).unpublishableReasons, ["no-coordinators"]);
  const registration = { version: 1, campaignId: manifest.campaignId, coordinatorId: randomUUID(), startedAt: manifest.startedAt };
  const counts = new CampaignCounts(registration);
  counts.deliver(read.name);
  counts.settle(read.name, "exact");
  const snapshot = counts.snapshot(true);
  assert.equal(campaignReport(manifest, [{ registration, counts: snapshot }]).publishable, true);
  snapshot.tools[read.name].delivered = 2;
  const report = campaignReport(manifest, [{ registration, counts: snapshot }]);
  assert.deepEqual([report.publishable, report.unpublishableReasons, report.uncountedDeliveries],
    [false, ["uncounted-deliveries"], 1]);
});

test("fresh filesystem reads calibrate their independent clocks", { skip: !native }, async t => {
  const rest = await bench(t);
  const epoch = Date.now();
  const clock = "data:text/javascript," + encodeURIComponent(`let now = ${epoch}; Date.now = () => ++now;`);
  const filesystem = await filesystemStdio(t, rest, rest.vault, { NODE_OPTIONS: "--import=" + clock });
  const unchanged = await tree(rest.vault);
  const calls = [
    [read, ["provenance", "observedAt"]],
    [{ ...read, arguments: { ...read.arguments, format: "json" } }, ["provenance", "observedAt"]],
    [{ ...search, arguments: { query: "private", responseMode: "compact", freshRead: true } }, ["scanStartedAt"]],
    [{ ...search, arguments: { query: "private", responseMode: "detailed", freshRead: true } }, ["scanStartedAt"]],
  ];
  let id = 0;
  for (const [params, at] of calls) {
    const first = (await filesystem.call(params, ++id)).message.result;
    const second = (await filesystem.call(params, ++id)).message.result;
    const [a, b] = [first, second].map(parseToolResult);
    assert.equal(a.error || b.error, false);
    const readTime = data => at.reduce((value, key) => value[key], data);
    const [firstTime, secondTime] = [a, b].map(result => readTime(result.data));
    assert.ok(firstTime >= epoch && firstTime < secondTime, `${params.name} must stamp each observation`);
    const window = time => ({ start: time, end: time });
    const check = (left, right) => compareToolResults(params.name, left, right, params.arguments, {
      live: window(firstTime), disk: window(secondTime),
    }).categories;
    assert.deepEqual(check(a, b), ["agreement"]);
    assert.deepEqual(compareToolResults(params.name, a, b, params.arguments).categories, ["value"]);
    const cached = ({ data }) => parseToolResult(response({
      ...data, headlessRead: { ...data.headlessRead, freshness: "cached" },
    }));
    assert.deepEqual(check(cached(a), cached(b)), ["value"]);
    for (const value of [undefined, 0, null, Number.MAX_SAFE_INTEGER, Math.floor(firstTime / 1000),
      firstTime - 1, secondTime, new Date(firstTime).toISOString()]) {
      const wrong = structuredClone(a.data);
      const parent = at.slice(0, -1).reduce((data, key) => data[key], wrong);
      parent[at.at(-1)] = value;
      assert.deepEqual(check(parseToolResult(response(wrong)), b), ["value"]);
    }
    const nonIntegerFormat = { ...first, content: [{ ...first.content[0],
      text: first.content[0].text.replace(String(firstTime), String(firstTime) + ".0"),
    }] };
    assert.deepEqual(check(parseToolResult(nonIntegerFormat), b), ["value"]);
  }
  assert.deepEqual(await tree(rest.vault), unchanged);
});

test("forced Operon list reads calibrate coherent clocks", { skip: !native }, async t => {
  const fixture = await shapesBench(t);
  const epoch = Date.now();
  // Increasing ticks make the elapsed duration vary as well as the timestamps.
  const clock = "data:text/javascript," + encodeURIComponent(`let now = ${epoch}, calls = 0; Date.now = () => now += ++calls;`);
  const filesystem = await filesystemStdio(t, fixture, fixture.vault, {
    OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_HEADLESS_OPERON_READS: "true",
    NODE_OPTIONS: "--import=" + clock,
  });
  const before = await tree(fixture.vault);
  const args = { forceRefresh: true };
  const params = { ...tasks, arguments: args };
  const replies = [];
  for (let id = 1; id <= 3; id++) replies.push(parseToolResult((await filesystem.call(params, id)).message.result));
  const [a, b, c] = replies;
  for (const item of replies) {
    assert.equal(item.error, false, JSON.stringify(item.data));
    assert.ok(item.data.tasks.length > 0);
    assert.deepEqual(item.data.tasks, a.data.tasks);
  }
  const clockFields = ["snapshotAt", "snapshotAgeMs", "lastRefreshAt", "lastRefreshCompletedAt"];
  for (const field of clockFields) assert.ok(new Set(replies.map(item => item.data[field])).size > 1, field);
  const window = data => ({ start: data.lastRefreshCompletedAt, end: data.lastRefreshAt + data.snapshotAgeMs });
  const check = (left, right, input = args) => compareToolResults(tasks.name, left, right, input, {
    live: window(a.data), disk: window(b.data),
  }).categories;
  assert.deepEqual(check(a, b), ["agreement"]);
  assert.deepEqual(check(a, c, {}), ["value"]);
  for (const wrong of [
    { snapshotAt: a.data.snapshotAt.replace("Z", "+00:00") }, { snapshotAt: b.data.snapshotAt },
    { snapshotAgeMs: -1 }, { snapshotAgeMs: a.data.snapshotAgeMs + 1 },
    { lastRefreshAt: 1 }, { lastRefreshCompletedAt: a.data.lastRefreshAt + 1 },
    { lastRefreshCompletedAt: undefined }, { freshness: "uncertain" },
  ]) assert.deepEqual(check(parseToolResult(response({ ...a.data, ...wrong })), b), ["value"]);
  assert.deepEqual(await tree(fixture.vault), before);
});

test("fifty missing results in one hundred searches count as fifty disagreements", { skip: !native }, async t => {
  const rest = await bench(t);
  const { ShadowRunner, state } = await runnerFixture(t, rest.vault);
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 5000, coldBudgetMs: 30000 });
  t.after(() => runner.close());
  const measurements = [];
  const measure = runner.measure;
  let liveWindow;
  t.mock.method(runner, "measure", async function (job, ...args) {
    // The test drives stdio from another process. Use the serving process's
    // clock for both edges, as the real shadow transport does.
    job = { ...job, startedAt: liveWindow.startedAt, deliveredAt: liveWindow.endedAt };
    const result = await measure.call(this, job, ...args);
    measurements.push({
      call: measurements.length + 1,
      injected: parseToolResult(job.live).data.results.length > 0,
      startedAt: job.startedAt, deliveredAt: job.deliveredAt,
      scanStartedAt: parseToolResult(job.live).data.scanStartedAt,
      categories: result.categories, reason: result.reason, revisionIssue: result.revisionIssue,
    });
    return result;
  });
  const filesystem = await filesystemStdio(t, rest, rest.vault, { SHADOW_TEST_CAPTURE_WINDOW: "1" });
  const params = { ...search, arguments: { ...search.arguments, pageSize: 2, freshRead: true } };
  for (let i = 0; i < 100; i++) {
    const startedAt = Date.now();
    const { message } = await filesystem.call(params, i + 1);
    const live = message.result;
    liveWindow = message.shadowTestWindow;
    assert.ok(liveWindow, "expected the serving process's observation window");
    if (i % 2) {
      const a = parseToolResult(live);
      assert.equal(a.error, false);
      live.content[0].text = JSON.stringify({ ...a.data, results: [{ path: note }], totalFilesFound: 1 });
    }
    assert.ok(runner.reserve(search.name));
    runner.delivered({ tool: search.name, args: params.arguments, live, startedAt });
    await runner.waitForIdle();
  }
  const { totals } = (await shadowReport(state)).campaign;
  t.diagnostic(JSON.stringify({ platform: process.platform, totals, measurements }));
  assert.equal(totals.engine, 50);
  assert.equal(totals.exact, 50, "all fifty unchanged searches must agree");
  assert.equal(totals.agreementRateAmongComparable, 0.5);
  assert.equal(totals.agreementLowerBound, 0.5);
  await runner.close();
});

test("equal note mtimes with different bytes count as engine", async t => {
  const { attributeDifference } = await import("../dist/services/shadowParity/compare.js");
  const { vault, job } = await runnerFixture(t);
  const old = Date.now() - 10_000;
  const file = path.join(vault, note);
  await writeFile(file, "\uFEFFa");
  await utimes(file, new Date(old), new Date(old));
  const content = { path: note, stat: { mtime: old } };
  const diff = await attributeDifference({ ...job, sameVault: true, deliveredAt: old + 5000 },
    { content: { ...content, content: "a" } }, { content: { ...content, content: "\uFEFFa" } }, vault);
  assert.equal(diff.sameRevision, true);
});

test("stable target errors including NOT_FOUND are wrong on the sampled denominator", async t => {
  const { attributeEngineError } = await import("../dist/services/shadowParity/compare.js");
  const { CampaignCounts, campaignReport, sampleBucket } = await import("../dist/services/shadowParity/campaign.js");
  const { vault, job, state } = await runnerFixture(t);
  await mkdir(state, { recursive: true });
  await writeFile(path.join(vault, note), markdown);
  assert.equal(typeof attributeEngineError, "function");
  for (const code of ["NOT_FOUND", "INTERNAL_ERROR"]) {
    const observation = await attributeEngineError({ ...job, sameVault: true, deliveredAt: Date.now() + 1000 },
      { content: markdown }, { error: { code } }, vault);
    assert.equal(sampleBucket(observation), "engine");
    const registration = { version: 1, campaignId: randomUUID(), coordinatorId: randomUUID(),
      startedAt: new Date().toISOString() };
    const counts = new CampaignCounts(registration);
    for (const bucket of [...Array(50).fill("exact"), ...Array(50).fill(sampleBucket(observation))]) {
      counts.deliver(job.tool);
      counts.settle(job.tool, bucket);
    }
    const manifest = { version: 1, campaignId: registration.campaignId, startedAt: registration.startedAt };
    const report = campaignReport(manifest, [{ registration, counts: counts.snapshot(true) }]);
    assert.deepEqual([report.totals.sampled, report.totals.engine, report.totals.agreementLowerBound, report.publishable],
      [100, 50, 0.5, true]);
  }
});

// Campaign completeness. Each test below names one interleaving that once let
// an incomplete campaign report itself as publishable.

// Fail the creation of every temporary campaign file in `state` while
// `blocked.code` is set: ENOSPC for a full disk, EACCES for a read-only
// directory. Registration, counts and marks all start with such a file.
function blockCampaignWrites(t, state) {
  const fs = createRequire(import.meta.url)("node:fs");
  const openSync = fs.openSync;
  const blocked = { code: undefined };
  t.mock.method(fs, "openSync", (file, ...rest) => {
    if (blocked.code && typeof file === "string" && path.dirname(file) === state && path.basename(file).startsWith(".shadow-")) {
      throw Object.assign(new Error("synthetic private filesystem detail"), { code: blocked.code });
    }
    return openSync(file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return blocked;
}

const registrationOf = async (state, runner) => (await readdir(state)).includes(`coordinator-${runner.coordinatorId}.json`);
const settings = { sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 100 };

test("campaign completeness: a process that served traffic before it could register blocks its campaign", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  // The campaign manifest exists before the disk fills up.
  const seeded = new ShadowRunner(settings);
  await seeded.close();
  const blocked = blockCampaignWrites(t, state);
  blocked.code = "ENOSPC";
  const first = new ShadowRunner({ ...settings, registrationRetryMs: 20 });
  t.after(() => first.close());
  // Its response is served, but it cannot be measured.
  assert.equal(first.reserve(list.name), false);
  assert.equal(await registrationOf(state, first), false);
  blocked.code = undefined;
  // A second process delivers one response and closes cleanly.
  const second = new ShadowRunner(settings);
  assert.ok(second.reserve(list.name));
  second.delivered({ ...job, tool: list.name });
  await second.close();
  // The first process registers on its own once the disk recovers, with the
  // call it served unregistered, without waiting for its next call.
  for (let i = 0; i < 200 && !(await registrationOf(state, first)); i++) await delay(10);
  const running = (await shadowReport(state)).campaign;
  // Before the fix: publishable with one delivery out of two served calls.
  assert.equal(running.publishable, false);
  assert.ok(running.unpublishableReasons.includes("unregistered-calls"));
  assert.ok(await registrationOf(state, first), "the recovered process registers on its timer");
  await first.close();
  const campaign = (await shadowReport(state)).campaign;
  assert.deepEqual([campaign.publishable, campaign.unpublishableReasons, campaign.unregisteredCalls], [false, ["unregistered-calls"], 1]);
  assert.equal(campaign.totals.delivered, 1);
});

test("campaign completeness: a read-only directory on a used campaign cannot hide a served call", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const seeded = new ShadowRunner(settings);
  for (let i = 0; i < 2; i++) {
    assert.ok(seeded.reserve(list.name));
    seeded.delivered({ ...job, tool: list.name });
    await seeded.waitForIdle();
  }
  await seeded.close();
  assert.equal((await shadowReport(state)).campaign.publishable, true);
  const blocked = blockCampaignWrites(t, state);
  blocked.code = "EACCES";
  // Nothing awaits between the recovery and the next call, so only that call
  // can register this process, not its timer.
  const late = new ShadowRunner({ ...settings, registrationRetryMs: 0 });
  t.after(() => late.close());
  assert.equal(late.reserve(list.name), false);
  blocked.code = undefined;
  // The next eligible call registers before it is served, then is sampled.
  const sampled = late.reserve(list.name);
  const registered = await registrationOf(state, late);
  if (sampled) late.delivered({ ...job, tool: list.name });
  await late.close();
  const campaign = (await shadowReport(state)).campaign;
  // Before the fix: publishable with two deliveries out of three served calls.
  assert.deepEqual([campaign.publishable, campaign.unpublishableReasons, campaign.unregisteredCalls], [false, ["unregistered-calls"], 1]);
  assert.deepEqual([sampled, registered, campaign.totals.delivered, campaign.totals.eligible], [true, true, 3, 3]);
});

test("campaign completeness: a report read while coordinators register and close is never a mixed instant", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const a = new ShadowRunner(settings);
  assert.ok(a.reserve(list.name));
  a.delivered({ ...job, tool: list.name });
  await a.waitForIdle();
  const fs = createRequire(import.meta.url)("node:fs/promises");
  const readdirOriginal = fs.readdir;
  let interleave;
  t.mock.method(fs, "readdir", async (directory, ...rest) => {
    const entries = await readdirOriginal(directory, ...rest);
    const step = directory === state ? interleave : undefined;
    interleave = undefined;
    await step?.();
    return entries;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  // The reader lists A. Before it reads A's counts, B registers and delivers
  // a response and A closes. B stays open for the whole read.
  let b;
  interleave = async () => {
    b = new ShadowRunner(settings);
    assert.ok(b.reserve(list.name));
    b.delivered({ ...job, tool: list.name });
    await b.waitForIdle();
    await a.close();
  };
  const mixed = (await shadowReport(state)).campaign;
  t.after(() => b.close());
  assert.deepEqual([mixed.publishable, mixed.unpublishableReasons], [false, ["unclosed-coordinators"]]);
  assert.deepEqual([mixed.coordinators.registered.length, mixed.coordinators.closedCleanly, mixed.totals.delivered],
    [2, [a.coordinatorId], 2]);
  await b.close();
  const closed = (await shadowReport(state)).campaign;
  assert.deepEqual([closed.publishable, closed.totals.delivered, closed.coordinators.closedCleanly.length], [true, 2, 2]);
  // A campaign that changes on every pass is reported, but not as publishable.
  let churn = 0;
  t.mock.restoreAll();
  t.mock.method(fs, "readdir", async (directory, ...rest) => {
    const entries = await readdirOriginal(directory, ...rest);
    if (directory === state) {
      churn++;
      await new ShadowRunner(settings).close();
    }
    return entries;
  });
  syncBuiltinESMExports();
  const unstable = (await shadowReport(state)).campaign;
  assert.ok(churn > 2);
  assert.deepEqual([unstable.publishable, unstable.unpublishableReasons], [false, ["unstable-read"]]);
});

// A real OS pipe whose reader has not read yet: a named pipe on Windows and a
// Unix socket elsewhere. Writes to it complete asynchronously on every
// platform, so a large response waits for `drain`. A child's stdout pipe is
// written synchronously on Windows and Linux, so it cannot show this wait.
async function unreadPipe(t) {
  const { createServer: createPipeServer, connect } = await import("node:net");
  const name = process.platform === "win32"
    ? `\\\\.\\pipe\\optimike-shadow-drain-${randomUUID()}`
    : path.join(await temporary(t, "shadow-drain-"), "pipe");
  const server = createPipeServer();
  server.listen(name);
  await once(server, "listening");
  const reader = once(server, "connection");
  const writer = connect(name);
  await once(writer, "connect");
  const [socket] = await reader;
  socket.pause();
  t.after(() => { writer.destroy(); socket.destroy(); server.close(); });
  return { writer, socket };
}

test("campaign completeness: a stdio response waiting for drain at close stays delivered", async t => {
  const { ShadowRunner, state } = await runnerFixture(t);
  const { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
  const { installShadowTransport } = await import("../dist/mcp-server/transports/shadowTransport.js");
  const { PassThrough } = await import("node:stream");
  const { writer, socket } = await unreadPipe(t);
  const input = new PassThrough();
  const lane = new ShadowRunner(settings);
  const transport = new StdioServerTransport(input, writer);
  const request = Promise.withResolvers();
  transport.onmessage = message => request.resolve(message);
  installShadowTransport(transport, lane);
  await transport.start();
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: list.name, arguments: {} } }) + "\n");
  const message = await request.promise;
  const text = "x".repeat(8 << 20);
  const sending = transport.send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }] } });
  assert.equal(writer.writableNeedDrain, true, "the response waits for drain");
  // The server closes before the client reads.
  await lane.close();
  socket.resume();
  let received = "";
  for await (const chunk of socket) {
    received += chunk;
    if (received.endsWith("\n")) break;
  }
  await sending;
  await transport.close();
  const response = JSON.parse(received);
  assert.deepEqual([response.id, response.result.content[0].text.length], [7, text.length]);
  const campaign = (await shadowReport(state)).campaign;
  assert.deepEqual([campaign.totals.eligible, campaign.totals.delivered, campaign.totals.sampled], [1, 1, 1]);
  assert.deepEqual(campaign.totals.otherInconclusiveReasons, { lostOnShutdown: 1 });
  assert.equal(campaign.publishable, true);
});

test("campaign completeness: a response handed over during or after close is counted or blocks publication", async t => {
  const { ShadowRunner, state, job } = await runnerFixture(t);
  const closing = new ShadowRunner(settings);
  assert.ok(closing.reserve(list.name));
  const closed = closing.close();
  // Close has started but has not sealed the counts yet.
  closing.delivered({ ...job, tool: list.name });
  await closed;
  let campaign = (await shadowReport(state)).campaign;
  assert.deepEqual([campaign.totals.eligible, campaign.totals.delivered, campaign.totals.sampled], [1, 1, 1]);
  assert.deepEqual(campaign.totals.otherInconclusiveReasons, { lostOnShutdown: 1 });
  assert.equal(campaign.publishable, true);
  // A response handed over after the closed counts are sealed leaves a mark.
  const sealed = new ShadowRunner(settings);
  assert.ok(sealed.reserve(list.name));
  await sealed.close();
  assert.equal((await shadowReport(state)).campaign.publishable, true);
  sealed.delivered({ ...job, tool: list.name });
  campaign = (await shadowReport(state)).campaign;
  assert.deepEqual([campaign.publishable, campaign.unpublishableReasons, campaign.lateDeliveries], [false, ["late-deliveries"], 1]);
});
