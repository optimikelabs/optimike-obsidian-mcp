import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { SignJWT } from "jose";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { instrumentFingerprint, qualificationBudget, qualificationKeyPath, requireSameIdentity, signQualification } from "../dist/services/shadowParity/qualification.js";

const { values } = parseArgs({ options: { report: { type: "string" }, "target-env-file": { type: "string" } } });
if (!values.report) throw new Error("Use --report <new-report.json>.");
const output = path.resolve(values.report);
const presetFile = values["target-env-file"] && path.resolve(values["target-env-file"]);
// Resolved before the environment is reduced to the synthetic fixture.
const keyFile = qualificationKeyPath();
const project = fileURLToPath(new URL("../", import.meta.url));
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "shadow-qualification-")));
const vault = path.join(root, "fixture");
const state = path.join(root, "campaign");
const live = new Client({ name: "qualification-live", version: "1" });
let server;
let runner;
let journal;
let logs;
let reportCreated = false;
const report = { status: "planned", plannedAt: new Date().toISOString(), budget: qualificationBudget, correct: {}, sampled: 0, misclassified: 0 };
async function publish() {
  report.signature = await signQualification(report, keyFile);
  const tmp = output + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(tmp, output);
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

// An ordinary production MCP server over loopback HTTP, started with only the
// declared preset. It is the serving target the instrument interrogates.
async function startTarget(preset) {
  const port = await freePort();
  const secret = randomBytes(32).toString("hex");
  const env = { ...process.env, ...preset, OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "target.sqlite"),
    MCP_TRANSPORT_TYPE: "http", MCP_PROTOCOL_MODE: "dual", MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(port),
    MCP_HTTP_PORT_RETRIES: "0", MCP_AUTH_MODE: "jwt", MCP_AUTH_SECRET_KEY: secret, MCP_WRITE_MODE: "readonly",
    MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: "1000000", MCP_HTTP_LOOPBACK_PREAUTH_RATE_LIMIT_MAX: "1000000", MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "1000000", MCP_LOG_LEVEL: "error" };
  const child = spawn(process.execPath, [path.join(project, "dist/index.js")], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let diagnostics = "";
  child.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-2000); });
  server = child;
  for (let i = 0; i < 600; i++) {
    if (child.exitCode !== null) throw new Error("The qualification target exited during startup: " + diagnostics);
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch { /* starting */ }
    await delay(50);
  }
  const token = await new SignJWT({ cid: "qualification", scp: ["vault:read"] }).setProtectedHeader({ alg: "HS256" })
    .setIssuer("https://qualification.invalid").setSubject("qualification").setIssuedAt().setExpirationTime("2h")
    .sign(new TextEncoder().encode(secret));
  return { url: `http://127.0.0.1:${port}/mcp/${preset.MCP_TOOL_PROFILE ?? "standard"}`, token };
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
  // The time zone is the host's unless the preset declares one: the target
  // must answer in the live time zone, and the identity check enforces it.
  const fixture = { OBSIDIAN_RUNTIME_MODE: "headless-guarded", OBSIDIAN_VAULT: vault,
    MCP_SHADOW_TARGET_INITIAL_CACHE: "empty", MCP_SHADOW_TARGET_INITIAL_SNAPSHOT: "empty",
    MCP_SHADOW_STATE_DIR: state, XDG_STATE_HOME: root, LOCALAPPDATA: root, LOGS_DIR: logs,
    TZ: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone };
  // Never pick up the checkout dotenv or the operator's vault, credentials,
  // machine configuration or optional extensions in this synthetic run.
  process.chdir(root);
  for (const key of Object.keys(process.env)) {
    // Windows names are case-insensitive; shells differ in spelling (SystemRoot vs SYSTEMROOT).
    if (!["SYSTEMROOT", "PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL"].includes(key.toUpperCase())) delete process.env[key];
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
    if (!/^(OBSIDIAN_(?:RUNTIME_MODE|CACHE_(?:SOURCE|CONCURRENCY|REFRESH_INTERVAL_MIN|EVENTS_ENABLED)|ENABLE_CACHE|HEADLESS_[A-Z_]+|VAULT_EXCLUDE_PATTERNS)|MCP_TOOL_PROFILE|TZ|LANG|LC_ALL|OPTIMIKE_VAULT_TIMEZONE)$/u.test(key)) throw new Error("Unsupported target preset key.");
  }
  if (preset.OBSIDIAN_RUNTIME_MODE !== "headless-guarded") throw new Error("Qualification requires a guarded target.");
  const target = await startTarget(preset);
  await live.connect(new StreamableHTTPClientTransport(new URL(target.url), { requestInit: { headers: { Authorization: "Bearer " + target.token } } }));

  const { ShadowRunner, connectTarget } = await import("../dist/services/shadowParity/runner.js");
  const { ShadowTargetClient } = await import("../dist/services/shadowParity/targetClient.js");
  const { shadowReport } = await import("../dist/services/shadowParity/journal.js");
  const { sampleBucket } = await import("../dist/services/shadowParity/campaign.js");
  const { parseToolResult } = await import("../dist/services/shadowParity/compare.js");
  const settings = { sample: 1, queue: 1, intervalMs: 0, budgetMs: 10000, coldBudgetMs: 30000 };
  const probe = new ShadowTargetClient(target.url, target.token);
  const observed = await probe.identity().finally(() => probe.close());
  report.target = observed.read;
  const { bootId: _boot, vault: _vault, ...serving } = observed.serving;
  report.serving = serving;
  // The local diagnostic replay is checked against the same profile.
  const probed = await new ShadowRunner({ ...settings, probe: true }).probeIdentity();
  report.worker = { configurationFingerprint: probed.configurationFingerprint, catalogFingerprint: probed.catalogFingerprint };
  report.instrument = await instrumentFingerprint();
  requireSameIdentity(report.target, report.worker);
  report.status = "calibrating";
  await publish();

  // Qualification-only faults, applied to the real target's reply inside this
  // process. Every call still reaches the target over HTTP; the installed
  // instrument has no fault switch.
  const call = ShadowTargetClient.prototype.call;
  ShadowTargetClient.prototype.call = async function (tool, args, timeoutMs) {
    if (args.base_id === "concurrent.base") {
      // A real write between live delivery and the target call. The target's
      // own Bases parser reads the changed bytes. Neither reply nor stat is mocked.
      await delay(5);
      await writeFile(base, "views: [\n");
      return call.call(this, tool, args, timeoutMs);
    }
    const result = await call.call(this, tool, args, timeoutMs);
    const { filePath, query } = args;
    if (result.isError) return result;
    const data = JSON.parse(result.content[0].text);
    if (filePath === "altered.md") data.content += " [altered]";
    else if (filePath === "stable-not-found.md") {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "NOT_FOUND" } }) }] };
    } else if (query === "missingneedle") {
      if (data.results.length !== 1) throw new Error("Missing-result seed requires one real match.");
      data.results = [];
      data.totalFilesFound = data.totalMatchesFound = 0;
    } else if (query === "inventedneedle") {
      if (data.results.length !== 1) throw new Error("Invented-path seed requires one real match.");
      data.results.push({ ...data.results[0], path: "invented.md" });
      data.totalFilesFound++;
      data.totalMatchesFound++;
    } else return result;
    return { ...result, content: [{ type: "text", text: JSON.stringify(data) }] };
  };
  const remote = await connectTarget(target.url, target.token, report.target);
  runner = new ShadowRunner({ ...settings, remote, qualifiedIdentity: { ...report.target, instrument: report.instrument } });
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
    const [request, bucket, category] = cases[seed];
    report.correct[seed] = 0;
    for (let i = 0; i < count; i++) {
      if (seed === "concurrentChange") await writeFile(base, valid);
      const response = await live.callTool(request);
      const liveResult = seed === "refused" ? { content: [{ type: "text", text: '{"tasks":[],"total":0}' }] } : response;
      assert.equal(parseToolResult(response).error, seed === "refused");
      assert.ok(runner.reserve(request.name));
      runner.delivered({ tool: request.name, args: request.arguments, live: liveResult });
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
        throw new Error(`Seed ${seed}, sample ${i + 1}: expected ${bucket}/${category}, observed ${sampleBucket(row)}/${row.categories.join(",")} ${row.reason ?? ""}`);
      }
    }
  }
  const campaign = (await shadowReport(state)).campaign;
  report.totals = campaign.totals;
  report.targetRequests = remote.client.requests;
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
  await live.close().catch(() => undefined);
  await journal?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise(resolve => server.once("exit", resolve));
    server.kill();
    await Promise.race([exited, delay(3000)]);
    if (server.exitCode === null) server.kill("SIGKILL");
  }
  process.chdir(project);
  if (logs) await rm(logs, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
