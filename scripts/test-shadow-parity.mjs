import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { chmod, cp, link, symlink, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { envelope, fixture as httpRuntime, freePort, raw, secret as jwtSecret, token } from "./fixtures/mcp-2026/runtime.mjs";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { compareShadow, parseToolResult, responseShape } from "../dist/services/shadowParity/compare.js";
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

// Serving targets started by a test, stopped before any temporary folder is
// removed: Windows refuses to delete a folder a running server still holds.
const runningTargets = new Set();
async function temporary(t, prefix) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(async () => {
    await Promise.all([...runningTargets].map(stop => stop()));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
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

const qualificationFile = path.join(isolatedStateDirectory, "qualification.json");
let qualification;
async function fixtureQualification() {
  if (!native) return undefined;
  if (process.env.SHADOW_MUTATION_FAST && process.env.SHADOW_TEST_MUTATION_RECEIPT) return process.env.SHADOW_TEST_MUTATION_RECEIPT;
  qualification ??= promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("./qualify-shadow-parity.mjs", import.meta.url)), "--report", qualificationFile,
  ]).catch(error => assert.fail("Qualification failed before sampling: " + error.stderr));
  await qualification;
  return qualificationFile;
}

async function bench(t) {
  const qualification = await fixtureQualification();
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
    environment: (overrides = {}) => liveEnvironment(root, vault, rest, run++, { MCP_SHADOW_QUALIFICATION: qualification, ...overrides }),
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
    MCP_SHADOW_TARGET_INITIAL_CACHE: "empty", MCP_SHADOW_TARGET_INITIAL_SNAPSHOT: "empty",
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
    // Leave the live child time to start even a slow mirror after a dispatch:
    // a worker process can take seconds to boot on a loaded machine.
    if (index === 0) await delay(3000);
    await noWork(run);
    await run.close();
  }
  for (const mode of activeModes) {
    const run = await stdio(t, rest, { OBSIDIAN_RUNTIME_MODE: mode, MCP_SHADOW_PARITY: "true",
      MCP_SHADOW_SAMPLE_RATE: mode === "live" ? undefined : "1" });
    await run.call(read);
    if (mode === "live") await delay(3000);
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
  const { ShadowRunner, state, job, vault } = await runnerFixture(t);
  await writeFile(path.join(vault, note), markdown);
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 5000, coldBudgetMs: 30000 });
  t.after(() => runner.close());
  assert.ok(runner.reserve(job.tool));
  runner.delivered({ ...job, live: { content: [{ text: JSON.stringify({ provenance: { partial: true }, content: markdown }) }] } });
  await runner.waitForIdle();
  assert.equal((await journal(state)).records[0].reason, "incomplete");
  assert.equal((await shadowReport(state)).campaign.totals.comparable, 0);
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
  assert.deepEqual(records[1].categories, ["error"]);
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

test("worker follows the guarded production catalog, cache and snapshot refusals", { skip: !native }, async t => {
  const { ShadowRunner, vault, state, job, config } = await runnerFixture(t);
  const oldDatabase = config.obsidianSharedCacheDbPath;
  config.obsidianSharedCacheDbPath = path.join(state, "live.sqlite");
  t.after(() => { config.obsidianSharedCacheDbPath = oldDatabase; });
  const rest = await bench(t);
  await writeFile(path.join(vault, note), markdown);
  await writeFile(path.join(vault, base), "filters: 'note.label == \"private-property-value\"'\nviews:\n  - type: table\n    name: Select\n");
  await writeFile(path.join(vault, "outside.md"), "different label");
  const target = await stdio(t, rest, {
    OBSIDIAN_RUNTIME_MODE: "headless-guarded", OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_ENABLE_CACHE: "true",
    MCP_TOOL_PROFILE: "operational", OBSIDIAN_VAULT: vault, OBSIDIAN_API_KEY: undefined,
  });
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 10000, coldBudgetMs: 30000 });
  t.after(() => runner.close());
  const tools = (await target.exchange({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })).message.result.tools;
  const sample = async (call, live) => {
    assert.ok(runner.reserve(call.name));
    runner.delivered({ tool: call.name, args: call.arguments, live });
    await runner.waitForIdle();
    return (await journal(state)).records.at(-1);
  };
  for (const call of [readKey, links]) {
    assert.ok(!tools.some(tool => tool.name === call.name));
    assert.equal((await sample(call, job.live)).reason, "absentOnTarget");
  }
  // Ranked search is refused on cache routes (#340), so the target is asked in exact mode.
  for (const call of [read, { ...search, arguments: { query: "private" } }, query]) {
    const live = (await target.call(call)).message.result;
    assert.equal(live.isError, false, JSON.stringify(live));
    assert.deepEqual((await sample(call, live)).categories, ["agreement"], call.name);
  }
  await writeFile(path.join(vault, note), "fresh bytes after cache build");
  const stale = (await target.call(read)).message.result;
  assert.equal(parseToolResult(stale).data.content, markdown);
  assert.deepEqual((await sample(read, stale)).categories, ["agreement"]);
  const snapshotError = (await target.call(tasks)).message.result;
  assert.equal(snapshotError.isError, true);
  assert.equal(parseToolResult(snapshotError).data.error.details.reasonCode, "operon_snapshot_missing");
  const refusal = await sample(tasks, job.live);
  assert.equal(refusal.reason, "headless-refusal", JSON.stringify(refusal));
  const report = await shadowReport(state);
  assert.equal(report.campaign.totals.absentOnTarget, 2);
  assert.equal(report.target.profile, "operational");
  const { toolsFingerprint } = await import("../dist/services/shadowParity/qualification.js");
  assert.equal(refusal.catalogFingerprint, toolsFingerprint(tools));
  await assert.rejects(stat(config.obsidianSharedCacheDbPath), { code: "ENOENT" });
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
  assert.deepEqual(records[2].categories, ["agreement"], JSON.stringify(records[2]));
  assert.equal(records[2].replica.upstreamSync, "current");
  // Ranked search is refused on the guarded cache routes (#340); exact search is replayed.
  await on.call(search, 4);
  assert.deepEqual((await journal(on.state, 4)).records[3].categories, ["agreement"]);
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
  const qualification = await fixtureQualification();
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
        stat: { size: Buffer.byteLength(shapeNotes[file]), mtime: info.mtimeMs, ctime: info.birthtimeMs },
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
  return { root, vault, cleanup,
    environment: (overrides = {}) => liveEnvironment(root, vault, rest, run++, { MCP_SHADOW_QUALIFICATION: qualification, ...overrides }) };
}

// Comparison paths of a served response: "a.b" for a nested field and "a[]"
// for the elements of an array. Each path maps to its first concrete location.
function servedKeys(value, label = "", at = [], found = new Map()) {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
    for (const [key, item] of Object.entries(value)) servedKeys(item, label ? label + "." + key : key, [...at, key], found);
  } else if (Array.isArray(value) && value.length) {
    value.forEach((item, index) => servedKeys(item, label + "[]", [...at, index], found));
  } else if (label && !found.has(label)) found.set(label, at);
  return found;
}

function mutateAt(data, at) {
  const copy = structuredClone(data);
  const parent = at.slice(0, -1).reduce((node, key) => node[key], copy);
  const value = parent[at.at(-1)];
  parent[at.at(-1)] = typeof value === "number" ? value + 1 : typeof value === "string" ? value + "~" :
    typeof value === "boolean" ? !value : Array.isArray(value) ? ["~"] : value && typeof value === "object" ? { "~": 1 } : "~";
  return copy;
}

test("every key a replayed tool serves is compared or excluded with a reason", { skip: !native }, async t => {
  const compare = await import("../dist/services/shadowParity/compare.js");
  const { shadowTools } = await import("../dist/services/shadowParity/contract.js");
  const exclusions = compare.shadowComparisonExclusions ?? {};
  const invalid = [];
  for (const [tool, fields] of Object.entries(exclusions)) {
    if (!shadowTools.has(tool)) invalid.push(tool);
    for (const [field, reason] of Object.entries(fields)) {
      if (!/^[A-Za-z]\w*(\[\])?(\.[A-Za-z]\w*(\[\])?)*$/u.test(field) || typeof reason !== "string" || reason.trim().length < 20) {
        invalid.push(`${tool} ${field}`);
      }
    }
  }
  assert.deepEqual(invalid, [], "each exclusion names a served field of a measured tool and gives its reason");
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
  // The guarded operational target omits two tools (absentOnTarget) and,
  // starting without an Operon snapshot, refuses Operon reads
  // (headless-refusal). Neither is compared in a target campaign. Their live
  // keys still go through the mutation check below.
  const notReplayed = new Map([["obsidian_get_frontmatter", "absentOnTarget"], ["obsidian_note_links", "absentOnTarget"],
    ["operon_list_tasks", "headless-refusal"], ["operon_query_tasks", "headless-refusal"], ["operon_query_saved_filter", "headless-refusal"]]);
  const responses = [];
  const liveOnly = [];
  let replayed = 0;
  for (const [index, [name, args]] of calls.entries()) {
    const { message } = await on.call({ name, arguments: args }, index + 1);
    const live = compare.parseToolResult(message.result);
    assert.equal(live.error, false, `${name} live: ${JSON.stringify(message)}`);
    const { records } = await journal(on.state, index + 1);
    if (notReplayed.has(name)) {
      assert.equal(records.at(-1).reason, notReplayed.get(name), name);
      liveOnly.push([name, args, live.data]);
      continue;
    }
    const captured = (await readFile(path.join(on.observed, "capture.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(captured.length, ++replayed, `${name} was not replayed`);
    const disk = compare.parseToolResult(captured.at(-1).result);
    assert.equal(captured.at(-1).name, name);
    assert.equal(disk.error, false, `${name} replay: ${JSON.stringify(captured.at(-1))}`);
    responses.push([name, args, live.data], [name, args, disk.data]);
  }
  const excluded = (tool, label) => Object.keys(exclusions[tool] ?? {}).some(field =>
    label === field || label.startsWith(field + ".") || label.startsWith(field + "[]"));
  // A compared key that only one backend serves would make every comparison
  // differ by construction. It needs a fix or an exclusion with its reason.
  const oneSided = [];
  for (let index = 0; index < responses.length; index += 2) {
    const [[tool, , live], [, , disk]] = [responses[index], responses[index + 1]];
    const compared = data => new Set([...servedKeys(data).keys()].filter(label => !excluded(tool, label)));
    const [left, right] = [compared(live), compared(disk)];
    for (const label of left) if (!right.has(label)) oneSided.push(`${tool} ${label} (Desktop only)`);
    for (const label of right) if (!left.has(label)) oneSided.push(`${tool} ${label} (replay only)`);
  }
  // The guarded target always evaluates Bases locally ("local-bases"), and
  // that response differs from Desktop's. A target campaign counts these
  // samples as wrong (engine): the list pins the divergence so it stays visible.
  const guardedBases = ["baseSnapshot.contractVersion (Desktop only)", "baseSnapshot.path (Desktop only)",
    "baseSnapshot.sha256 (Desktop only)", "limitations[] (replay only)", "rows[].props.file.ctime (replay only)",
    "rows[].props.file.mtime (replay only)", "rows[].props.file.name (replay only)", "rows[].props.file.path (replay only)",
    "rows[].props.file.size (replay only)", "rows[].props.label (replay only)", "rows[].props.note.label (Desktop only)",
    "rows[].props.tags[] (replay only)", "warnings (Desktop only)"].map(key => "bases_query " + key);
  const unique = [...new Set(oneSided)].sort();
  assert.deepEqual(unique.filter(key => !guardedBases.includes(key)), [], "compared keys served by one backend only");
  assert.deepEqual(unique.filter(key => guardedBases.includes(key)), [...guardedBases].sort(), "pinned guarded Bases divergence changed");
  assert.deepEqual([...shadowTools].filter(tool => !neverCompared.has(tool) && !calls.some(([name]) => name === tool)), []);
  const agrees = result => result.categories.length === 1 && result.categories[0] === "agreement";
  const uncovered = new Set();
  const misdeclared = new Set();
  const seen = new Set();
  for (const [tool, args, data] of [...responses, ...liveOnly]) {
    assert.ok(agrees(compare.compareShadow(tool, data, data, args)), `${tool} must agree with itself`);
    for (const [label, at] of servedKeys(data)) {
      seen.add(`${tool} ${label}`);
      const changed = mutateAt(data, at);
      const same = agrees(compare.compareShadow(tool, data, changed, args)) && agrees(compare.compareShadow(tool, changed, data, args));
      if (same && !excluded(tool, label)) uncovered.add(`${tool} ${label}`);
      if (!same && excluded(tool, label)) misdeclared.add(`${tool} ${label}`);
    }
  }
  // The fixture must keep serving the fields of earlier silent agreements.
  const required = ["obsidian_global_search nextPage", "obsidian_global_search alsoFoundInFiles[]",
    "obsidian_global_search alsoFoundInFilesTotal", "obsidian_global_search results[].matches[].context",
    "bases_query baseSnapshot.path", "bases_query baseSnapshot.sha256", "bases_query rows[].props.note.label",
    "obsidian_note_links outgoing[].resolution.targetPath", "obsidian_note_links backlinks[].sourcePath",
    "obsidian_read_note content.stat.mtime", "operon_list_tasks tasks[].operonId", "operon_query_saved_filter tasks[].operonId"];
  assert.deepEqual(required.filter(key => !seen.has(key)), []);
  t.diagnostic(`${seen.size} served keys checked`);
  assert.deepEqual([...uncovered].sort(), [], "served keys that are neither compared nor excluded with a reason");
  assert.deepEqual([...misdeclared].sort(), [], "excluded keys that are still compared");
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
  // The binding fingerprint names the serving engine and mount, so it differs by construction.
  const otherEngine = { ...basePage, baseSnapshot: { ...snapshot, bindingFingerprint: "d".repeat(64) } };
  assert.deepEqual(compareShadow(query.name, basePage, otherEngine, {}).categories, ["agreement"]);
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

async function runnerFixture(t) {
  const vault = await temporary(t, "optimike-shadow-clock-vault-");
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
  t.after(replaceEnv("MCP_SHADOW_TARGET_INITIAL_CACHE", "empty"));
  t.after(replaceEnv("MCP_SHADOW_TARGET_INITIAL_SNAPSHOT", "empty"));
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
  t.mock.method(Date, "now", () => delivered);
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
  runner.delivered(job); // exact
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
  await sample({ ...job, tool: tasks.name, args: {} });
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
    absentOnTarget: 0, stateUnreproduced: 0, otherInconclusiveReasons: { "live-error": 1 },
    headlessRefusedRate: 1 / 7, engineRate: 2 / 7, indeterminateRate: 3 / 7,
    agreementLowerBound: 1 / 7, agreementRateAmongComparable: 1 / 3,
  });
  assert.equal(report.campaign.tools[tasks.name].headlessRefused, 1);
  assert.equal(report.campaign.tools[tasks.name].agreementRateAmongComparable, null);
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
  process.env.MCP_SHADOW_TARGET_INITIAL_CACHE = "unverified";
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

test("the verified target cache stays alive across long idle gaps", async t => {
  const { ShadowRunner, job } = await runnerFixture(t);
  const dispatch = controlledWorkers(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 100, coldBudgetMs: 200 });
  t.after(() => runner.close());
  const first = await dispatch(runner, job);
  first.worker.reply(first.id);
  await first.settled;
  t.mock.timers.tick(60 * 60_000);
  assert.equal(first.worker.connected, true);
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
  t.after(replaceEnv("MCP_SHADOW_QUALIFICATION", await fixtureQualification()));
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
    assert.deepEqual(await runner.close(),
      { diagnostic: "shadow-campaign-unavailable", coordinator: runner.coordinatorId, unmeasured: 2 });
  } finally { await chmod(state, 0o700); }
  // The earlier campaign is unchanged and names its own coordinators.
  const after = await shadowReport(state);
  assert.deepEqual(after.campaign, before.campaign);
  assert.deepEqual(after.campaign.coordinators.closedCleanly, [seeded.coordinatorId]);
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

test("fifty missing results in one hundred searches count as fifty disagreements", { skip: !native }, async t => {
  const { ShadowRunner, state, vault } = await runnerFixture(t);
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 5000, coldBudgetMs: 30000 });
  t.after(() => runner.close());
  await writeFile(path.join(vault, note), markdown);
  // The Desktop path serves the same projection as the replay.
  const { projectSearchResponse } = await import("../dist/mcp-server/tools/obsidianGlobalSearchTool/projection.js");
  const params = { ...search.arguments, pageSize: 2, page: 1, maxMatchesPerFile: 5 };
  for (let i = 0; i < 100; i++) {
    const results = i % 2 ? [{ path: note, filename: note, matches: [], matchCount: 1, returnedMatchCount: 0,
      modifiedTime: "", createdTime: "", numericMtime: 0 }] : [];
    const live = projectSearchResponse(params, results, results.length, "Desktop search. ");
    assert.ok(runner.reserve(search.name));
    runner.delivered({ tool: search.name, args: { ...search.arguments, pageSize: 2 }, live: { content: [{ text: JSON.stringify(live) }] } });
    await runner.waitForIdle();
  }
  const { totals } = (await shadowReport(state)).campaign;
  assert.equal(totals.engine, 50);
  assert.equal(totals.exact, 50);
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

test("different initial states have separate counters and unverified state cannot agree", { skip: !native }, async t => {
  const { ShadowRunner, state, job, vault } = await runnerFixture(t);
  await writeFile(path.join(vault, note), markdown);
  const settings = { sample: 1, queue: 1, intervalMs: 0, budgetMs: 5000, coldBudgetMs: 30000 };
  for (const initial of ["empty", "unverified"]) {
    process.env.MCP_SHADOW_TARGET_INITIAL_CACHE = initial;
    process.env.MCP_SHADOW_TARGET_INITIAL_SNAPSHOT = initial;
    const runner = new ShadowRunner(settings);
    try {
      for (const sample of [job, { ...job, tool: tasks.name, args: {} }]) {
        assert.ok(runner.reserve(sample.tool));
        runner.delivered(sample);
        await runner.waitForIdle();
      }
    } finally { await runner.close(); }
  }
  process.env.MCP_SHADOW_TARGET_INITIAL_CACHE = "empty";
  process.env.MCP_SHADOW_TARGET_INITIAL_SNAPSHOT = "empty";
  const restarted = new ShadowRunner(settings);
  assert.ok(restarted.reserve(job.tool));
  restarted.delivered(job);
  await restarted.waitForIdle();
  await restarted.close();
  const report = await shadowReport(state);
  assert.equal(report.campaign, null);
  const groups = Object.fromEntries(report.campaigns.map(g => [g.target.initialState.cache, g]));
  assert.notEqual(groups.empty.fingerprint, groups.unverified.fingerprint);
  assert.equal(groups.empty.campaign.totals.exact, 1);
  assert.equal(groups.empty.campaign.totals.headlessRefused, 1);
  assert.equal(groups.unverified.campaign.totals.stateUnreproduced, 2);
  assert.equal(groups.unverified.campaign.totals.agreementLowerBound, 0);
  assert.deepEqual(groups.unverified.campaign.totals.otherInconclusiveReasons, {
    "cache-unverified": 1, "snapshot-unverified": 1,
  });
  assert.equal(groups.empty.diagnostics.tools[read.name].samples, 2);
  assert.equal(groups.empty.campaign.totals.otherInconclusiveReasons["cache-unverified"], 1);
  assert.ok(!JSON.stringify(report).includes(vault));
});

test("qualification rejects a one-setting drift before the first admission", { skip: !native }, async t => {
  const { state } = await runnerFixture(t);
  const proof = await fixtureQualification();
  const { makeShadowRunner } = await import("../dist/services/shadowParity/runner.js");
  t.after(replaceEnv("MCP_SHADOW_QUALIFICATION", ""));
  await assert.rejects(makeShadowRunner(1), /qualification report required/iu);
  // A receipt written or edited by hand is refused before anything else.
  const forged = path.join(state, "..", path.basename(state) + "-forged.json");
  const genuine = JSON.parse(await readFile(proof, "utf8"));
  await writeFile(forged, JSON.stringify({ ...genuine, misclassified: 0, plannedAt: new Date().toISOString() }));
  t.after(() => rm(forged, { force: true }));
  process.env.MCP_SHADOW_QUALIFICATION = forged;
  await assert.rejects(makeShadowRunner(1), /not authentic/u);
  process.env.MCP_SHADOW_QUALIFICATION = proof;
  t.after(replaceEnv("MCP_SHADOW_TARGET_URL", ""));
  t.after(replaceEnv("MCP_SHADOW_END_AT", new Date(Date.now() + 86400000).toISOString()));
  await assert.rejects(makeShadowRunner(1), /requires the serving target URL/u);
  delete process.env.MCP_SHADOW_END_AT;
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    assert.equal(args.at(-1), "identity");
    return spawn(command, args, { ...options, env: { ...options.env, OBSIDIAN_CACHE_REFRESH_INTERVAL_MIN: "11" } });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(makeShadowRunner(1), /configurationFingerprint mismatch/u);
  assert.deepEqual(await readdir(state), []);
});

test("deployed HTTP target must match the calibrated configuration and catalog", { skip: !native }, async t => {
  const { target } = JSON.parse(await readFile(await fixtureQualification(), "utf8"));
  const { checkServingTarget } = await import("../dist/services/shadowParity/qualification.js");
  const server = await httpRuntime({ OBSIDIAN_RUNTIME_MODE: "headless-guarded", MCP_TOOL_PROFILE: "operational",
    TZ: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone });
  t.after(() => server.close());
  const endpoint = server.base + "/mcp/operational";
  const bearer = await token();
  await checkServingTarget(endpoint, bearer, target);
  await assert.rejects(checkServingTarget(endpoint, bearer, { ...target, catalogFingerprint: "0".repeat(64) }), /catalogFingerprint mismatch/u);
});

// ---------------------------------------------------------------------------
// The serving target. Each target below is the repository's own server over
// loopback HTTP, in its own Node process, with settings that differ from the
// live side where a test needs it.
const project = fileURLToPath(new URL("../", import.meta.url));
const faults = pathToFileURL(fileURLToPath(new URL("./test-support/shadow-target-faults.mjs", import.meta.url))).href;
const liveZone = () => process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

async function servingTarget(t, vault, overrides = {}, packageRoot = project) {
  const port = await freePort();
  const state = await temporary(t, "optimike-shadow-target-state-");
  await mkdir(path.join(packageRoot, ".tmp"), { recursive: true });
  const logs = await mkdtemp(path.join(packageRoot, ".tmp", "shadow-target-"));
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
    ...isolatedStateEnv(), APPDATA: state, NODE_ENV: "test",
    OBSIDIAN_RUNTIME_MODE: "headless-guarded", OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_ENABLE_CACHE: "true",
    MCP_TOOL_PROFILE: "operational", OBSIDIAN_VAULT: vault, OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(state, "target.sqlite"), MCP_TRANSPORT_TYPE: "http", MCP_PROTOCOL_MODE: "dual",
    MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(port), MCP_HTTP_PORT_RETRIES: "0", MCP_AUTH_MODE: "jwt",
    MCP_AUTH_SECRET_KEY: jwtSecret, MCP_WRITE_MODE: "readonly", MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: "100000",
    MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "1000000", MCP_HTTP_LOOPBACK_PREAUTH_RATE_LIMIT_MAX: "1000000", MCP_LOG_LEVEL: "error", LOGS_DIR: logs,
    MCP_EXTERNAL_ROOTS_FILE: "", MCP_SKILLS_CONFIG_FILE: "", SEMANTIC_SEARCH_PREWARM: "false", ENABLE_QUERY_EMBEDDING: "false",
    TZ: liveZone(), ...overrides,
  };
  if (env.SHADOW_TEST_WRONG_TOOL || env.SHADOW_TEST_SLOW_PATH || env.SHADOW_TEST_LOCALE) env.NODE_OPTIONS = "--import=" + faults;
  let child;
  let output = "";
  let start = async function () {
    child = spawn(process.execPath, [path.join(packageRoot, "dist/index.js")], { cwd: packageRoot, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child.stdout.on("data", chunk => { output = (output + chunk).slice(-4000); });
    child.stderr.on("data", chunk => { output = (output + chunk).slice(-4000); });
    for (let i = 0; i < 600; i++) {
      if (child.exitCode !== null) throw new Error("Serving target exited: " + output);
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return; } catch { /* starting */ }
      await delay(50);
    }
    throw new Error("Serving target startup timed out: " + output);
  };
  async function stop() {
    runningTargets.delete(stop);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  t.after(async () => { await stop(); await rm(logs, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
  const launch = start;
  start = async () => { runningTargets.add(stop); await launch(); };
  await start();
  return { url: `http://127.0.0.1:${port}/mcp/operational`, token: await token(), start, stop, output: () => output };
}

async function targetRunner(t, target, settings = {}) {
  const { ShadowRunner, connectTarget } = await import("../dist/services/shadowParity/runner.js");
  const { ShadowTargetClient } = await import("../dist/services/shadowParity/targetClient.js");
  const probe = new ShadowTargetClient(target.url, target.token);
  const observed = await probe.identity().finally(() => probe.close());
  const remote = await connectTarget(target.url, target.token, observed.read);
  const runner = new ShadowRunner({ sample: 1, queue: 1, intervalMs: 0, budgetMs: 10_000, coldBudgetMs: 30_000, ...settings, remote });
  t.after(() => runner.close());
  return { runner, remote };
}

async function sampleOne(runner, item) {
  assert.equal(runner.reserve(item.tool), true);
  runner.delivered(item);
  await runner.waitForIdle();
}

const envelopeOf = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

test("the instrument interrogates the serving target and counts its wrong answers", { skip: !native }, async t => {
  const { vault, state, job } = await runnerFixture(t);
  await writeFile(path.join(vault, note), markdown);
  const honest = await servingTarget(t, vault);
  const honestRun = await targetRunner(t, honest);
  const before = honestRun.remote.client.requests;
  await sampleOne(honestRun.runner, job);
  assert.ok(honestRun.remote.client.requests > before, "the target never received the sampled read");
  await honestRun.runner.close();
  // Same code digest, same settings: only the target's answer is wrong.
  const defective = await servingTarget(t, vault, { SHADOW_TEST_WRONG_TOOL: read.name });
  const { runner } = await targetRunner(t, defective);
  await sampleOne(runner, job);
  await runner.close();
  const report = await shadowReport(state);
  assert.ok(report.campaigns.every(group => group.target.measuredBy === "target"));
  const totals = report.campaigns.map(group => group.campaign.totals);
  const sum = key => totals.reduce((n, row) => n + row[key], 0);
  assert.deepEqual([sum("sampled"), sum("exact"), sum("engine")], [2, 1, 1]);
});

test("a target running different code at the same version is refused at startup", { skip: !native }, async t => {
  const { vault } = await runnerFixture(t);
  await writeFile(path.join(vault, note), markdown);
  const copy = await temporary(t, "optimike-shadow-modified-");
  for (const entry of ["dist", "profiles", "package.json"]) await cp(path.join(project, entry), path.join(copy, entry), { recursive: true });
  await symlink(path.join(project, "node_modules"), path.join(copy, "node_modules"), "junction");
  // A one-token engine change in search, at the same package version.
  const projection = path.join(copy, "dist/mcp-server/tools/obsidianGlobalSearchTool/projection.js");
  const source = await readFile(projection, "utf8");
  assert.ok(source.includes("totalMatchesFound: totalMatchesCount,"));
  await writeFile(projection, source.replace("totalMatchesFound: totalMatchesCount,", "totalMatchesFound: totalMatchesCount + 1,"));
  const target = await servingTarget(t, vault, {}, copy);
  const { connectTarget } = await import("../dist/services/shadowParity/runner.js");
  const { ShadowTargetClient } = await import("../dist/services/shadowParity/targetClient.js");
  const probe = new ShadowTargetClient(target.url, target.token);
  const observed = await probe.identity().finally(() => probe.close());
  assert.equal(observed.serving.build.version, JSON.parse(await readFile(path.join(project, "package.json"), "utf8")).version);
  await assert.rejects(connectTarget(target.url, target.token, observed.read), /different code/u);
});

test("time zones: same zone agrees on 13 searches, another zone is refused, a real date difference counts", { skip: !native }, async t => {
  const { vault, state } = await runnerFixture(t);
  t.after(replaceEnv("TZ", "Europe/Paris"));
  const terms = Array.from({ length: 13 }, (_, i) => "zoneterm" + String.fromCharCode(97 + i));
  for (const [i, term] of terms.entries()) {
    const file = path.join(vault, `Zone ${i}.md`);
    await writeFile(file, term + " body\n");
    // 23:30 UTC: the formatted local date differs between Paris and UTC.
    const at = new Date(Date.UTC(2026, 10, 3 + i, 23, 30));
    await utimes(file, at, at);
  }
  const liveServer = await servingTarget(t, vault, { TZ: "Europe/Paris" });
  const target = await servingTarget(t, vault, { TZ: "Europe/Paris" });
  const { ShadowTargetClient } = await import("../dist/services/shadowParity/targetClient.js");
  const liveClient = new ShadowTargetClient(liveServer.url, liveServer.token);
  t.after(() => liveClient.close());
  const { runner } = await targetRunner(t, target);
  const searches = [];
  for (const term of terms) {
    const args = { query: term, responseMode: "compact" };
    const live = await liveClient.call(search.name, args, 30_000);
    assert.equal(JSON.parse(live.content[0].text).results.length, 1);
    searches.push({ tool: search.name, args, live });
  }
  for (const item of searches) await sampleOne(runner, item);
  let totals = (await shadowReport(state)).campaign.totals;
  assert.equal(totals.exact, 13, JSON.stringify(totals));
  // A real date difference in the live answer stays a wrong answer.
  const altered = JSON.parse(searches[0].live.content[0].text);
  altered.results[0].modifiedTime = "1999-01-01 00:00:00";
  await sampleOne(runner, { ...searches[0], live: envelopeOf(altered) });
  totals = (await shadowReport(state)).campaign.totals;
  assert.deepEqual([totals.exact, totals.engine], [13, 1]);
  const utc = await servingTarget(t, vault, { TZ: "UTC" });
  const { connectTarget } = await import("../dist/services/shadowParity/runner.js");
  const probe = new ShadowTargetClient(utc.url, utc.token);
  const observed = await probe.identity().finally(() => probe.close());
  await assert.rejects(connectTarget(utc.url, utc.token, observed.read), /time zones differ \(live Europe\/Paris, target UTC\)/u);
});

test("after a timeout, a restart or an outage the campaign resumes with verifiable samples", { skip: !native }, async t => {
  const { vault, state, job } = await runnerFixture(t);
  await writeFile(path.join(vault, note), markdown);
  await writeFile(path.join(vault, "Slow.md"), "slow\n");
  const target = await servingTarget(t, vault, { SHADOW_TEST_SLOW_PATH: "Slow.md" });
  const { runner } = await targetRunner(t, target, { budgetMs: 1000 });
  await sampleOne(runner, { ...job, args: { filePath: "Slow.md" }, live: envelopeOf({ content: "slow\n" }) });
  for (let i = 0; i < 10; i++) await sampleOne(runner, job);
  let totals = (await shadowReport(state)).campaign.totals;
  assert.deepEqual([totals.sampled, totals.exact, totals.otherInconclusiveReasons.budget], [11, 10, 1], JSON.stringify(totals));
  await target.stop();
  await target.start();
  await sampleOne(runner, job); // answered by a new boot: a named incident
  for (let i = 0; i < 10; i++) await sampleOne(runner, job);
  await target.stop();
  await sampleOne(runner, job); // target down
  await target.start();
  await sampleOne(runner, job); // first sample after the outage: new boot
  for (let i = 0; i < 10; i++) await sampleOne(runner, job);
  totals = (await shadowReport(state)).campaign.totals;
  assert.equal(totals.sampled, 34);
  assert.equal(totals.exact, 30, JSON.stringify(totals));
  assert.equal(totals.stateUnreproduced, 0);
  assert.deepEqual(totals.otherInconclusiveReasons, { budget: 1, "target-incident": 3 });
  assert.equal(runner.targetRestarts, 2);
});

test("a separate copy: identical files count wrong answers, a stale copy is a different revision", { skip: !native }, async t => {
  const { vault, state, job } = await runnerFixture(t);
  const replica = await temporary(t, "optimike-shadow-replica-");
  t.after(replaceEnv("MCP_SHADOW_REPLICA", replica));
  const old = new Date(Date.now() - 60_000);
  for (const root of [vault, replica]) {
    await writeFile(path.join(root, note), markdown);
    await utimes(path.join(root, note), old, old);
  }
  const honest = await servingTarget(t, replica);
  const honestRun = await targetRunner(t, honest);
  await sampleOne(honestRun.runner, job); // identical copy, honest target
  await honestRun.runner.close();
  const defective = await servingTarget(t, replica, { SHADOW_TEST_WRONG_TOOL: read.name });
  const wrong = await targetRunner(t, defective);
  await sampleOne(wrong.runner, job); // identical copy, wrong target: engine
  await wrong.runner.close();
  // The copy lags: its bytes differ from the live note, proven by digest. A
  // new target reads the changed copy (a running one may still serve its cache).
  await writeFile(path.join(replica, note), different);
  await utimes(path.join(replica, note), old, old);
  const lagging = await targetRunner(t, await servingTarget(t, replica));
  await sampleOne(lagging.runner, job);
  await lagging.runner.close();
  const groups = (await shadowReport(state)).campaigns.map(group => group.campaign.totals);
  const sum = key => groups.reduce((n, row) => n + row[key], 0);
  assert.deepEqual([sum("sampled"), sum("exact"), sum("engine"), sum("unknownRevision")], [3, 1, 1, 1]);
  assert.ok(groups.some(row => row.unknownRevisionReasons["replica-revision"] === 1));
  assert.ok(!groups.some(row => row.unknownRevisionReasons.replica));
});

test("locales and vaults: a target with another locale or vault is refused at startup", { skip: !native }, async t => {
  const { vault } = await runnerFixture(t);
  await writeFile(path.join(vault, note), markdown);
  const live = new Intl.Collator().resolvedOptions().locale;
  const other = new Intl.Collator(live.startsWith("sv") ? "de-DE" : "sv-SE").resolvedOptions().locale;
  const target = await servingTarget(t, vault, { SHADOW_TEST_LOCALE: other });
  const { connectTarget } = await import("../dist/services/shadowParity/runner.js");
  const { ShadowTargetClient } = await import("../dist/services/shadowParity/targetClient.js");
  const probe = new ShadowTargetClient(target.url, target.token);
  const observed = await probe.identity().finally(() => probe.close());
  assert.equal(observed.serving.locale.collation, other);
  await assert.rejects(connectTarget(target.url, target.token, observed.read), new RegExp(`locales differ \\(live ${live}, target ${other}\\)`, "u"));
  const elsewhere = await temporary(t, "optimike-shadow-other-vault-");
  await writeFile(path.join(elsewhere, "Other.md"), markdown);
  const wrongVault = await servingTarget(t, elsewhere);
  const second = new ShadowTargetClient(wrongVault.url, wrongVault.token);
  const seen = await second.identity().finally(() => second.close());
  await assert.rejects(connectTarget(wrongVault.url, wrongVault.token, seen.read), /different vault or copy/u);
});

test("only read tools reach the target and its token never appears", { skip: !native }, async t => {
  const { ShadowTargetClient, ShadowTargetRefusal } = await import("../dist/services/shadowParity/targetClient.js");
  let requests = 0;
  const counter = createServer((req, res) => { requests++; res.statusCode = 500; res.end(); }).listen(0, "127.0.0.1");
  await once(counter, "listening");
  t.after(() => new Promise(resolve => counter.close(resolve)));
  const client = new ShadowTargetClient(`http://127.0.0.1:${counter.address().port}/mcp`, "fixture");
  for (const tool of ["obsidian_update_note", "obsidian_text_patch_apply", "operon_task_apply", "obsidian_runtime_maintenance"]) {
    await assert.rejects(client.call(tool, {}, 1000), ShadowTargetRefusal);
  }
  assert.equal(requests, 0);
  await client.close();

  const { vault, state, job } = await runnerFixture(t);
  await writeFile(path.join(vault, note), markdown);
  const target = await servingTarget(t, vault);
  const written = [];
  const write = process.stderr.write;
  t.mock.method(process.stderr, "write", (chunk, ...rest) => { written.push(String(chunk)); return write.call(process.stderr, chunk, ...rest); });
  const { runner, remote } = await targetRunner(t, target);
  await sampleOne(runner, job);
  // A list is a read: it reaches the target, then counts as "scope".
  const before = remote.client.requests;
  await sampleOne(runner, { tool: list.name, args: list.arguments, live: job.live });
  assert.ok(remote.client.requests > before, "the list never reached the target");
  assert.equal((await journal(state, 2)).records[1].reason, "scope");
  await target.stop();
  await sampleOne(runner, job);
  await runner.close();
  const files = await readdir(state);
  const stored = (await Promise.all(files.map(file => readFile(path.join(state, file), "utf8").catch(() => "")))).join("\n");
  const report = JSON.stringify(await shadowReport(state));
  for (const surface of [stored, report, written.join("")]) assert.ok(!surface.includes(target.token), "the target token leaked");
});

test("target measurement leaves live wire bytes unchanged and records the target's answer", { skip: !native }, async t => {
  const rest = await bench(t);
  const target = await servingTarget(t, rest.vault);
  const off = await stdio(t, rest);
  const on = await stdio(t, rest, { MCP_SHADOW_PARITY: "true", MCP_SHADOW_TARGET_URL: target.url, MCP_SHADOW_TARGET_TOKEN: target.token });
  const plain = await off.call(read);
  const sampled = await on.call(read);
  assert.equal(plain.text, sampled.text);
  const { records: [record] } = await journal(on.state);
  assert.deepEqual(record.categories, ["value"], JSON.stringify(record) + on.stderr());
  assert.equal(record.sameRevision, true);
  const report = await shadowReport(on.state);
  assert.equal(report.campaign.totals.engine, 1);
  assert.equal(report.campaigns[0].target.measuredBy, "target");
  assert.ok(!on.stderr().includes(target.token));
  await assert.rejects(stat(on.observed), { code: "ENOENT" }); // no local replay worker
});
