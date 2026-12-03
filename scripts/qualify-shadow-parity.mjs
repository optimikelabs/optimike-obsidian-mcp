import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { instrumentFingerprint, qualificationBudget, requireSameIdentity, observedReadIdentity } from "../dist/services/shadowParity/qualification.js";

const { values } = parseArgs({ options: { report: { type: "string" }, "target-env-file": { type: "string" } } });
if (!values.report) throw new Error("Use --report <new-report.json>.");
const output = path.resolve(values.report);
const presetFile = values["target-env-file"] && path.resolve(values["target-env-file"]);
const project = fileURLToPath(new URL("../", import.meta.url));
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "shadow-qualification-")));
const vault = path.join(root, "fixture");
const state = path.join(root, "campaign");
const workerScript = fileURLToPath(new URL("./test-support/shadow-calibration-worker.mjs", import.meta.url));
const target = new Client({ name: "qualification", version: "1" });
let runner;
let journal;
let logs;
let reportCreated = false;
const report = { status: "planned", plannedAt: new Date().toISOString(), budget: qualificationBudget, correct: {}, sampled: 0, misclassified: 0 };
async function publish() {
  const tmp = output + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(tmp, output);
}

async function observeTarget(env) {
  // An ordinary production MCP server with its own persistent cache, started
  // with only the declared settings. All paths refer to this run's fixture.
  await target.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(project, "dist/index.js")], cwd: root, stderr: "ignore", env,
  }));
  return observedReadIdentity(target);
}

async function run() {
  // Exclusive creation prevents a failed rerun from borrowing earlier counts.
  await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  reportCreated = true;
  await mkdir(vault);
  await mkdir(state);
  // The runtime accepts log directories only inside its package boundary.
  await mkdir(path.join(project, "logs"), { recursive: true });
  logs = await mkdtemp(path.join(project, "logs", "shadow-qualification-"));
  const fixture = { OBSIDIAN_RUNTIME_MODE: "headless-guarded", OBSIDIAN_VAULT: vault,
    MCP_SHADOW_TARGET_INITIAL_CACHE: "empty", MCP_SHADOW_TARGET_INITIAL_SNAPSHOT: "empty",
    MCP_SHADOW_STATE_DIR: state, XDG_STATE_HOME: root, LOCALAPPDATA: root, LOGS_DIR: logs,
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "target.sqlite"),
    MCP_PROTOCOL_MODE: "legacy", MCP_TRANSPORT_TYPE: "stdio", TZ: "UTC" };
  // Never pick up the checkout dotenv or the operator's vault, credentials,
  // machine configuration or optional extensions in this synthetic run.
  process.chdir(root);
  for (const key of Object.keys(process.env)) {
    if (!["SystemRoot", "PATH", "TMPDIR", "TEMP", "TMP"].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, fixture);
  for (const name of ["control", "altered", "stable-not-found", "matches"]) {
    await writeFile(path.join(vault, name + ".md"), name === "matches" ? "missingneedle inventedneedle" : "stable bytes");
  }
  const base = path.join(vault, "concurrent.base");
  const valid = "views:\n  - type: table\n    name: Rows\n";
  await writeFile(base, valid);
  const preset = parseEnv(await readFile(presetFile ?? path.join(project, "profiles/guarded-read-target.env"), "utf8"));
  for (const key of Object.keys(preset)) {
    if (!/^(OBSIDIAN_(?:RUNTIME_MODE|CACHE_(?:SOURCE|CONCURRENCY|REFRESH_INTERVAL_MIN|EVENTS_ENABLED)|ENABLE_CACHE|HEADLESS_[A-Z_]+|VAULT_EXCLUDE_PATTERNS)|MCP_TOOL_PROFILE)$/u.test(key)) throw new Error("Unsupported target preset key.");
  }
  if (preset.OBSIDIAN_RUNTIME_MODE !== "headless-guarded") throw new Error("Qualification requires a guarded target.");
  report.target = await observeTarget({ ...process.env, ...preset });
  const { ShadowRunner } = await import("../dist/services/shadowParity/runner.js");
  const { shadowReport } = await import("../dist/services/shadowParity/journal.js");
  const { sampleBucket } = await import("../dist/services/shadowParity/campaign.js");
  const { parseToolResult } = await import("../dist/services/shadowParity/compare.js");
  const settings = { sample: 1, queue: 1, intervalMs: 0, budgetMs: 10000, coldBudgetMs: 30000 };
  const probed = await new ShadowRunner(settings).probeIdentity();
  report.worker = { configurationFingerprint: probed.configurationFingerprint, catalogFingerprint: probed.catalogFingerprint };
  report.instrument = await instrumentFingerprint();
  requireSameIdentity(report.target, report.worker);
  report.status = "calibrating";
  await publish();

  // Install faults exclusively in the synthetic child, after its normal
  // permission and SQLite bootstrap. The real identity probe above is pristine.
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const spawn = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    assert.equal(args.at(-1), path.join(project, "dist/services/shadowParity/workerBootstrap.js"));
    assert.equal(options.env.OBSIDIAN_VAULT, vault);
    const child = spawn(command, [...args.slice(0, -1), "--allow-fs-read=" + workerScript, workerScript], options);
    const send = child.send.bind(child);
    child.send = function (message, callback) {
      if (message.job?.args.base_id !== "concurrent.base") return send(message, callback);
      // A real write between live delivery and replay. The target's own Bases
      // parser will read the changed bytes. Neither reply nor stat is mocked.
      (async () => {
        await delay(Math.max(0, message.job.deliveredAt + 5 - Date.now()));
        await writeFile(base, "views: [\n");
        assert.ok((await stat(base)).mtimeMs > message.job.deliveredAt);
        send(message, callback);
      })().catch(callback);
      return true;
    };
    return child;
  };
  syncBuiltinESMExports();
  runner = new ShadowRunner({ ...settings, qualifiedIdentity: { ...report.target, instrument: report.instrument } });
  const read = name => ({ name: "obsidian_read_note", arguments: { filePath: name + ".md" } });
  const search = query => ({ name: "obsidian_global_search", arguments: { query, responseMode: "compact" } });
  const cases = {
    exact: [read("control"), "exact", "agreement"],
    alteredContent: [read("altered"), "engine", "value"],
    missingResult: [search("missingneedle"), "engine", "missing"],
    inventedPath: [search("inventedneedle"), "engine", "extra"],
    stableNotFound: [read("stable-not-found"), "engine", "missing"],
    refused: [{ name: "operon_list_tasks", arguments: {} }, "headlessRefused", "refusal"],
    concurrentChange: [{ name: "bases_query", arguments: { base_id: "concurrent.base" } }, "temporal", "error"],
  };
  const journalPath = path.join(state, "shadow.jsonl");
  let offset = 0;
  for (const [seed, count] of Object.entries(qualificationBudget)) {
    const [call, bucket, category] = cases[seed];
    report.correct[seed] = 0;
    for (let i = 0; i < count; i++) {
      if (seed === "concurrentChange") await writeFile(base, valid);
      const response = await target.callTool(call);
      const live = seed === "refused" ? { content: [{ type: "text", text: '{"tasks":[],"total":0}' }] } : response;
      assert.equal(parseToolResult(response).error, seed === "refused");
      assert.ok(runner.reserve(call.name));
      runner.delivered({ tool: call.name, args: call.arguments, live });
      await runner.waitForIdle();
      journal ??= await open(journalPath, "r");
      const size = (await journal.stat()).size;
      const bytes = Buffer.alloc(size - offset);
      assert.equal((await journal.read(bytes, 0, bytes.length, offset)).bytesRead, bytes.length);
      offset = size;
      const row = JSON.parse(bytes.toString("utf8"));
      report.sampled++;
      if (sampleBucket(row) === bucket && row.categories.includes(category)) report.correct[seed]++;
      else {
        report.misclassified++;
        throw new Error(`Seed ${seed}, sample ${i + 1}: expected ${bucket}/${category}, observed ${sampleBucket(row)}/${row.categories.join(",")}`);
      }
    }
  }
  report.totals = (await shadowReport(state)).campaign.totals;
  const { eligible, sampled, exact, engine, headlessRefused, temporal, unknownRevision } = report.totals;
  assert.deepEqual([eligible, sampled, exact, engine, headlessRefused, temporal, unknownRevision], [1000, 1000, 750, 100, 100, 50, 0]);
  report.finishedAt = new Date().toISOString();
  report.status = "passed";
  await publish();
}

try { await run(); console.log(JSON.stringify(report, null, 2)); }
catch (error) {
  report.status = "failed";
  if (reportCreated) await publish();
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await runner?.close();
  await target.close();
  await journal?.close();
  process.chdir(project);
  if (logs) await rm(logs, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
}
