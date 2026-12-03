import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, renameSync, unlinkSync, watch, writeFileSync, writeSync } from "node:fs";
import { chmod, cp, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { removalWriterDetection } from "../dist/services/operations/filesystemAtomicExchange.js";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { createFilesystemWriteAuthority } from "../dist/services/operations/headlessWriteAuthority.js";
import { readHeadlessPublicationIntents } from "../dist/services/operations/headlessOperationJournal.js";

// Synthetic vaults and receipts only. Usage:
//   node scripts/test-headless-markdown-publish.mjs [--only=inert,activation,...] [--baseline=<main checkout>]
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const wanted = name => !only || only.includes(name);
// Publication refuses where no mechanism sees a file renamed onto a removed
// name (macOS, or no FFI runtime): only the sections that publish nothing run.
const raceDetection = (await import("../dist/services/operations/filesystemAtomicExchange.js")).removalRaceDetection();
const section = name => wanted(name) && (raceDetection.available || name === "inert" || name === "activation");
const baseline = argument("baseline");
const trials = Number(argument("trials") ?? 2);
const raceTrials = Number(argument("race-trials") ?? 5);

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "md-publish-")));
const vault = path.join(scratch, "vault");
const receipt = path.join(scratch, "receipt.json");
const state = path.join(scratch, "state");
const authorityDirectory = path.join(state, "optimike-mcp", "headless");
const entry = root => fileURLToPath(new URL("dist/index.js", pathToFileURL(root + path.sep)));
const repository = fileURLToPath(new URL("..", import.meta.url));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const original = "﻿---\r\nlabel: old\r\n---\r\n\r\nOriginal body.\r\n";
const families = ["note-replace", "text-patch", "frontmatter-patch", "note-create"];
const tool = { replace: "obsidian_note_replace", text: "obsidian_text_patch", frontmatter: "obsidian_frontmatter_patch", create: "obsidian_note_create" };
const env = {
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: families.join(","),
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: families.join(","),
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test",
  MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state,
};
const started = new Set();
let sequence = 0;
const halfWritten = { count: 0, trials: 0 };

async function server(overrides = {}, root = repository) {
  let diagnostics = "";
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry(root)], cwd: scratch,
    env: { ...process.env, ...env, ...overrides }, stderr: "pipe" });
  transport.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16384); });
  const client = new Client({ name: "synthetic-markdown-publish", version: "1" });
  await client.connect(transport);
  const pid = transport.pid;
  started.add(pid);
  return { client, pid, diagnostics: () => diagnostics, close: async () => { await client.close().catch(() => {}); started.delete(pid); } };
}

async function call(instance, name, args) {
  const result = await instance.client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: Boolean(result.isError), body };
}

async function names(instance) {
  return new Set((await instance.client.listTools()).tools.map(item => item.name));
}

async function freshReceipt(overrides = {}) {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) }, ...overrides }));
}

function key(label) { return `publish-${label}-${process.pid}-${++sequence}`; }

async function plan(instance, kind, relative, idempotencyKey, options = {}) {
  const args = kind === "replace" ? { path: relative, idempotencyKey, expectedBeforeSha256: sha(original),
    nextContent: options.nextContent ?? original.replace("Original body.", "Changed body.") }
    : kind === "text" ? { path: relative, idempotencyKey, operations: [{ op: "replace_literal", search: "Original body.", replacement: "Patched body." }] }
    : kind === "frontmatter" ? { path: relative, idempotencyKey, operations: [{ op: "set", key: options.key ?? "label", value: options.value ?? "changed" }] }
    : { path: relative, idempotencyKey, content: options.content ?? "New note.\n" };
  const result = await call(instance, tool[kind] + "_plan", args);
  return result;
}

async function apply(instance, kind, planned, idempotencyKey) {
  return call(instance, tool[kind] + "_apply", { planRef: planned.planRef, idempotencyKey });
}

async function status(instance, kind, planned) {
  return call(instance, tool[kind] + "_status", { planRef: planned.planRef });
}

function planRows() {
  const file = path.join(authorityDirectory, readdirSync(authorityDirectory).find(name => name.endsWith(".markdown-plans")));
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  try { return db.prepare("SELECT payload_json FROM obsidian_note_replace_plans").all().map(row => JSON.parse(row.payload_json)); }
  finally { db.close(); }
}

/** The sealed bytes of a plan, from the private plan journal. */
function sealed(planned) {
  const rows = planRows().filter(row => planned.planRef.includes(row.operationId));
  assert.equal(rows.length, 1, "one sealed row for " + planned.planRef);
  return rows[0];
}

/** The stage name recorded with a publication's recovery image. */
function stageNameOf(relative) {
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  const database = path.join(authorityDirectory, "recovery", authority.binding, "images.sqlite");
  const db = new DatabaseSync(database, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    const row = db.prepare("SELECT stageName FROM before_write WHERE relativePath = ?").get(relative);
    if (!row) return undefined;
    if (row.stageName.startsWith("create-")) return path.relative(vault, path.join(path.dirname(database), row.stageName));
    return path.posix.join(path.posix.dirname(relative), row.stageName);
  } finally { db.close(); }
}

let authority;
function intents(relative, directory = authorityDirectory) {
  const journalAuthority = directory === authorityDirectory
    ? (authority ??= createFilesystemWriteAuthority(vault, directory))
    : createFilesystemWriteAuthority(vault, directory);
  // Every page: long race campaigns record more than one page of intents.
  const rows = [];
  for (let page; (page = readHeadlessPublicationIntents(journalAuthority, rows.at(-1)?.rank ?? 0)).length;) rows.push(...page);
  return rows.filter(row => relative === undefined || row.path === relative);
}

async function bytes(relative) {
  try { return await readFile(path.join(vault, relative)); } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function digestOf(relative) {
  const value = await bytes(relative);
  return value === undefined ? null : sha(value);
}

async function inventory(relative = "") {
  const filename = path.join(vault, relative);
  const stat = await lstat(filename, { bigint: true });
  if (stat.isDirectory()) {
    const entries = [[relative + "/", "directory"]];
    for (const name of (await readdir(filename)).sort()) entries.push(...await inventory(relative ? relative + "/" + name : name));
    return entries;
  }
  return [[relative, stat.isFile() ? sha(await readFile(filename)) : "special", String(stat.ino), String(stat.nlink), String(stat.mtimeNs)]];
}

async function stages() {
  const found = [];
  const walk = async relative => {
    for (const item of await readdir(path.join(vault, relative), { withFileTypes: true })) {
      const next = relative ? relative + "/" + item.name : item.name;
      if (item.isDirectory()) await walk(next);
      else if (/^\.optimike-|\.mcp-write-|\.mcp-exchange-|\.bak$/u.test(item.name)) found.push(next);
    }
  };
  await walk("");
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  const privateDir = path.join(authorityDirectory, "recovery", authority.binding);
  const privateNames = await readdir(privateDir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of privateNames.filter(name => /^create-[a-f0-9]{64}-[a-f0-9-]{36}\.(tmp|quarantine)$/u.test(name))) {
    found.push(path.relative(vault, path.join(privateDir, name)));
  }
  return found;
}

async function waitFor(file, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { return await readFile(file, "utf8"); } catch { /* Not reached yet. */ }
    if (Date.now() > deadline) throw new Error("pause point not reached: " + file);
    await delay(25);
  }
}

function kill(pid) {
  try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
}

async function gone(pid) {
  for (let attempt = 0; attempt < 400; attempt++) {
    try { process.kill(pid, 0); } catch { return; }
    await delay(25);
  }
  throw new Error("process still alive: " + pid);
}

/** Run apply until a pause point, act, then resume. */
async function paused(instance, kind, planned, idempotencyKey, point, action) {
  const pending = apply(instance, kind, planned, idempotencyKey);
  await waitFor(instance.marker);
  try { await action(); }
  finally {
    await rm(instance.marker, { force: true });
    await pending;
  }
  return pending;
}

let pauses = 0;
/** A server whose lock worker pauses at one point until its marker is removed. */
async function pausing(point, overrides = {}) {
  const marker = path.join(scratch, `pause-${++pauses}`);
  const instance = await server({ ...overrides, OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: `${point}:${marker}` });
  return Object.assign(instance, { marker });
}

async function settled(instance, kind, planned, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await status(instance, kind, planned);
    assert.ok(!result.error, JSON.stringify(result.body));
    if (result.body.phase === "terminal") return result.body;
    if (Date.now() > deadline) return result.body;
    await delay(200);
  }
}

async function newNote(label, content = original) {
  const relative = `Allowed/${label}-${++sequence}.md`;
  await writeFile(path.join(vault, relative), content);
  return relative;
}

const iso = epoch => new Date(epoch).toISOString();
const MAX_AGE_MS = 180_000;

/** The pull start recorded by a plan's seal. */
function sealedPull(planned) {
  return Date.parse(sealed(planned).headlessMarkdown.syncReceipt.pullStartedAt);
}

/** Replace a vault file by a new inode holding the given bytes. */
async function replaceFile(relative, content) {
  const target = path.join(vault, relative);
  const aside = path.join(path.dirname(target), "external-" + (++sequence) + ".swap");
  await writeFile(aside, content);
  await rename(aside, target);
}

/** The publication proof of a committed apply receipt. */
function proofOf(body) {
  const details = body.afterProof?.details ?? body.effectProof?.details ?? {};
  return { fingerprint: details.syncReceiptFingerprint, renewed: details.syncReceiptRenewed };
}

/** The current Sync receipt cycles through `running` to a newer `ok` pull. */
async function syncCycle(overrides = {}) {
  await freshReceipt({ state: "running" });
  await delay(20);
  await freshReceipt(overrides);
}

let replaceable = false;
const outcomes = [];
function reportAssertion(error, label) {
  if (!(error instanceof assert.AssertionError)) return;
  const line = error.stack?.match(/test-headless-markdown-publish\.mjs:(\d+):\d+/u)?.[1];
  if (line) console.log("JUDGE_ASSERTION " + JSON.stringify({ label, line: Number(line) }));
}
function record(name, ok, detail = "") { outcomes.push({ name, ok, detail }); }

try {
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await freshReceipt();

  if (section("policy-witness")) {
    // Use the identical judge with --witness-root=<built checkout> for red/green.
    // Baseline probes only request plans or send empty arguments to denied tools.
    const build = argument("witness-root") ?? repository;
    const directory = "Scope/Agents";
    const accent = "Scope/Café";
    const sibling = "Scope/Agents-old";
    for (const dir of [directory, accent, sibling, accent + "-old"]) await mkdir(path.join(vault, dir), { recursive: true });
    await symlink(path.join(vault, sibling), path.join(vault, directory, "Link"), "junction");
    await writeFile(path.join(vault, directory, "Existing.md"), original);
    const insensitive = await stat(path.join(vault, "Scope/AGENTS")).then(() => true, () => false);
    const settings = { OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Scope",
      OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: (insensitive ? "Scope/AGENTS" : directory) + "," + accent.normalize("NFD"),
      OPERON_MUTATIONS_ENABLED: "true" };
    const locked = await server(settings, build);
    const witness = async (label, run) => {
      try { await run(); record("policy witness " + label, true); }
      catch (error) { reportAssertion(error, label); record("policy witness " + label, false, error.message); process.exitCode = 1; }
    };
    try {
      const exposed = await names(locked);
      const denied = {
        "note replace": ["obsidian_note_replace_apply", "obsidian_note_replace_recover"],
        "text patch": ["obsidian_text_patch_apply", "obsidian_text_patch_recover"],
        "frontmatter": ["obsidian_frontmatter_patch_apply", "obsidian_frontmatter_patch_recover"],
        "canvas": ["obsidian_canvas_create_apply", "obsidian_canvas_patch_apply", "obsidian_canvas_patch_recover"],
        "Bases": ["bases_create_apply", "bases_rows_patch_apply", "bases_config_patch_apply", "bases_formula_patch_apply",
          "bases_formula_patch_recover", "bases_config_patch_recover"],
        "Operon": ["adopt_task", "create_periodic_task", "update_periodic_scheduling", "create_task", "update_task",
          "set_pinned", "update_tasks", "transition_task", "relocate_task", "set_relationships", "update_recurrence",
          "recover_mutation", "convert_task"].map(name => "operon_" + name),
        "move/delete": ["obsidian_note_move_apply", "obsidian_note_delete_apply"],
        "asset import": ["asset_import_apply"],
        "external move": ["external_move_plan", "external_move_apply", "external_move_rollback"],
        "direct filesystem": ["obsidian_update_note", "obsidian_search_replace", "obsidian_manage_frontmatter", "obsidian_manage_tags",
          "obsidian_batch_frontmatter", "obsidian_admin_filesystem", "obsidian_delete_note", "obsidian_move_note",
          "obsidian_manage_canvas", "bases_create", "bases_upsert_rows", "bases_upsert_config"],
      };
      for (const [family, writers] of Object.entries(denied)) await witness(family, async () => {
        for (const name of writers) {
          const result = await call(locked, name, {});
          assert.equal(result.body.error?.details?.reasonCode, "headless_publication_create_only", name);
          assert.ok(result.error && !exposed.has(name), name);
        }
      });
      for (const kind of ["replace", "text", "frontmatter"]) await witness(kind + " plan", async () => {
        const result = await plan(locked, kind, directory + "/Existing.md", key(kind));
        assert.equal(result.body.error?.details?.reasonCode, "headless_publication_create_only");
        assert.ok(result.error && !result.body.planRef && !exposed.has(tool[kind] + "_plan"));
      });
      const invalid = "headless_markdown_invalid_path";
      const scopeRefusal = "headless_markdown_publish_path_forbidden";
      for (const [label, target, reason] of [
        ["existing", directory + "/Existing.md", "headless_create_target_exists"],
        ["outside", sibling + "/New.md", scopeRefusal], ["parent", directory + "/../Else.md", invalid],
        ["absolute", path.join(vault, directory, "Absolute.md"), invalid],
        ["link", directory + "/Link/New.md", scopeRefusal],
        ["case on actual volume", directory + "/Case.md", null], ["NFD prefix", accent + "/Accent.md", null],
      ]) await witness(label, async () => {
        const before = await inventory();
        const result = await plan(locked, "create", target, key(label));
        if (reason) assert.ok(result.error && result.body.error?.details?.reasonCode === reason, "expected " + reason);
        else {
          assert.ok(!result.error && result.body.applyAllowed, JSON.stringify(result.body));
          // Acceptance alone also passes on a server which ignores the grant.
          const nearMiss = path.posix.dirname(target) + "-old/" + path.posix.basename(target);
          const denied = await plan(locked, "create", nearMiss, key("paired-denial"));
          assert.equal(denied.body.error?.details?.reasonCode, scopeRefusal, nearMiss);
        }
        assert.deepEqual(await inventory(), before);
      });
      const empty = await server({ ...settings, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "" }, build);
      try {
        await witness("empty", async () => {
          const result = await plan(empty, "create", directory + "/New.md", key("empty"));
          assert.equal(result.body.error?.details?.reasonCode, scopeRefusal);
        });
      } finally { await empty.close(); }
      await witness("live ignores publication grants", async () => {
        const desktop = await server({ OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_API_KEY: "synthetic",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:1", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "/" }, build);
        try { assert.ok((await names(desktop)).has("obsidian_runtime_status")); }
        finally { await desktop.close(); }
      });
      await witness("root grant", async () => {
        const module = pathToFileURL(path.join(build, "dist/config/index.js")).href;
        const probe = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(process.argv[1])", module], {
          cwd: scratch, env: { ...env, ...settings, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "/" },
          encoding: "utf8", timeout: 5000,
        });
        assert.equal(probe.status, 1);
        assert.match(probe.stderr, /headless_publish_prefix_invalid/u);
      });
    } finally {
      await locked.close();
      // A later probe copies the vault tree; this junction belongs only to this witness.
      await unlink(path.join(vault, directory, "Link"));
    }
  }

  if (section("inert")) {
    // Without the apply opt-in, every profile matches main and exposes no apply.
    const profiles = (await import("../dist/mcp-server/toolProfiles.js")).TOOL_PROFILE_IDS;
    const settings = [{ OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "" },
      { OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: families.join(",") },
      { OBSIDIAN_RUNTIME_MODE: "headless-readonly" }, { MCP_WRITE_MODE: "readonly" }];
    for (const setting of settings) {
      for (const profile of profiles) {
        const overrides = { ...setting, MCP_TOOL_PROFILE: profile };
        const candidate = await server(overrides);
        let measured;
        try {
          measured = [...await names(candidate)].sort();
          for (const name of measured) assert.ok(!/^(obsidian_note_replace|obsidian_text_patch|obsidian_frontmatter_patch|obsidian_note_create)_apply$/u.test(name), name);
          if (!setting.OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES && !setting.OBSIDIAN_RUNTIME_MODE && !setting.MCP_WRITE_MODE && measured.includes("obsidian_note_create_plan")) {
            const planned = await plan(candidate, "create", `Allowed/Inert-${profile}.md`, key("inert"));
            assert.equal(planned.body.applyAllowed, false, JSON.stringify(planned.body));
          }
        } finally { await candidate.close(); }
        if (baseline) {
          const reference = await server(overrides, baseline);
          try { assert.deepEqual(measured, [...await names(reference)].sort(), JSON.stringify(overrides)); }
          finally { await reference.close(); }
        }
      }
    }
    if (baseline) {
      const load = (root, module) => import(pathToFileURL(path.join(root, "dist/mcp-server", module + ".js")).href);
      const [base, candidate, registry] = await Promise.all([load(baseline, "toolProfiles"), load(repository, "toolProfiles"), load(baseline, "toolSurfaceRegistry")]);
      let cases = 0;
      for (const registrationMode of registry.TOOL_REGISTRATION_MODES) {
        for (const planningOnlyFamilies of [[], families]) {
          for (const availableStaticRequirements of [[], ["vault-cache"], ["asset-policy"], ["vault-cache", "asset-policy"]]) {
            const availableNames = registry.compileToolNames({ registrationMode, availableStaticRequirements, planningOnlyFamilies });
            for (const profile of base.TOOL_PROFILE_IDS) {
              const fixture = { profile, registrationMode, availableStaticRequirements, planningOnlyFamilies };
              assert.deepEqual(candidate.compileToolProfile(fixture), base.compileToolProfile(fixture), JSON.stringify(fixture));
              const concrete = { profile, availableNames, planningOnlyFamilies };
              assert.deepEqual(candidate.selectAvailableToolProfileNames(concrete), base.selectAvailableToolProfileNames(concrete));
              cases++;
            }
          }
        }
      }
      record("inert", true, `${settings.length * profiles.length} live surfaces and ${cases} static cases match main`);
    } else record("inert", true, "no apply tool without the opt-in (no baseline comparison)");
    assert.deepEqual(intents(), [], "inertia must not record publication intents");
  }

  await freshReceipt();
  const live = await server();
  try {
    const available = await names(live);
    replaceable = available.has("obsidian_note_replace_apply");
    if (section("activation")) {
      assert.ok(available.has("obsidian_note_create_apply"));
      for (const name of ["obsidian_update_note", "obsidian_admin_filesystem", "bases_upsert_rows"]) {
        assert.ok(!available.has(name), name + " must not bypass create-only publication");
      }
      assert.equal(replaceable, false, "headless publication only creates notes");
      for (const prefix of [tool.text, tool.frontmatter]) assert.equal(available.has(prefix + "_apply"), replaceable, prefix);
      for (const prefix of Object.values(tool)) assert.ok(!available.has(prefix + "_recover"), prefix);
      record("activation", true, "only note-create can publish");
    }

    if (section("functional")) {
      await freshReceipt();
      const before = await inventory();
      const createPath = `Allowed/Created-${++sequence}.md`;
      const createKey = key("create");
      const created = await plan(live, "create", createPath, createKey);
      assert.ok(!created.error && created.body.applyAllowed === true, JSON.stringify(created.body));
      const createRow = sealed(created.body);
      const createResult = await apply(live, "create", created.body, createKey);
      assert.equal(createResult.body.outcome, "committed", JSON.stringify(createResult.body));
      assert.deepEqual(proofOf(createResult.body), { fingerprint: createRow.headlessMarkdown.syncReceiptFingerprint, renewed: false },
        "the receipt names the Sync receipt used");
      assert.equal(await digestOf(createPath), createRow.afterSha256);
      assert.deepEqual(intents(createPath).map(row => [row.kind, row.state, row.beforeSha256, row.afterSha256]),
        [["create", "published", null, createRow.afterSha256]]);
      const again = await apply(live, "create", created.body, createKey);
      assert.equal(again.body.outcome, "committed");
      assert.equal(intents(createPath).length, 1, "idempotent apply records one intent");
      if (replaceable) {
        for (const kind of ["replace", "text", "frontmatter"]) {
          const relative = await newNote(kind);
          // A mode outside the process umask must survive publication.
          if (process.platform !== "win32") await chmod(path.join(vault, relative), 0o666);
          const idempotencyKey = key(kind);
          const planned = await plan(live, kind, relative, idempotencyKey);
          assert.ok(!planned.error && planned.body.applyAllowed === true, JSON.stringify(planned.body));
          const row = sealed(planned.body);
          const result = await apply(live, kind, planned.body, idempotencyKey);
          assert.equal(result.body.outcome, "committed", JSON.stringify(result.body));
          const published = await bytes(relative);
          assert.equal(sha(published), row.afterSha256, "published bytes are the sealed bytes");
          if (process.platform !== "win32") assert.equal((await stat(path.join(vault, relative))).mode & 0o777, 0o666, "note mode kept");
          assert.ok(published.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "BOM preserved");
          assert.ok(published.includes("\r\n") && !/[^\r]\n/u.test(published.toString("utf8")), "CRLF preserved");
          const [intent] = intents(relative);
          assert.deepEqual([intent.kind, intent.state, intent.beforeSha256, intent.afterSha256], ["replace", "published", sha(original), row.afterSha256]);
          assert.equal((await status(live, kind, planned.body)).body.outcome, "committed");
        }
      }
      const changed = new Map((await inventory()).map(item => [item[0], item]));
      for (const item of before) if (item[0] !== "Allowed/") assert.deepEqual(changed.get(item[0]), item, item[0]);
      assert.deepEqual(await stages(), []);
      const ranks = intents().map(row => row.rank);
      assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), "intents are ranked");
      // The stage is synced to disk before the exchange or link.
      {
        // A preload spies on FileHandle.sync of regular files in the server and its worker.
        const file = path.join(scratch, `trace-${++sequence}.log`);
        const spy = pathToFileURL(path.join(repository, "scripts/test-support/fsync-spy.mjs")).href;
        const traced = await server({ OPTIMIKE_TEST_HEADLESS_PUBLISH_TRACE: file,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${spy}`].filter(Boolean).join(" ") });
        try {
          const relative = `Allowed/Traced-${++sequence}.md`;
          const idempotencyKey = key("traced");
          const planned = await plan(traced, "create", relative, idempotencyKey);
          await writeFile(file, "");
          const result = await apply(traced, "create", planned.body, idempotencyKey);
          assert.equal(result.body.outcome, "committed", JSON.stringify(result.body));
          const steps = (await readFile(file, "utf8")).trim().split("\n");
          assert.ok(steps.includes("effect"), steps.join(","));
          assert.ok(steps.slice(0, steps.indexOf("effect")).includes("fsync"), "the stage is synced before the effect: " + steps.join(","));
        } finally { await traced.close(); }
      }
      if (process.platform !== "win32") {
        // Without a birth time the stage identity is not unique: publication refuses.
        const blind = await server({ OPTIMIKE_TEST_HEADLESS_NO_BIRTHTIME: "1" });
        try {
          const relative = `Allowed/NoBirth-${++sequence}.md`;
          const idempotencyKey = key("no-birth");
          const planned = await plan(blind, "create", relative, idempotencyKey);
          const result = await apply(blind, "create", planned.body, idempotencyKey);
          assert.equal(result.body.refusal?.reasonCode, "headless_stage_identity_unavailable", JSON.stringify(result.body));
          assert.equal(result.body.refusal.mutationMayHaveApplied, false);
          assert.equal(await bytes(relative), undefined);
          assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
          const remaining = await stages();
          assert.equal(remaining.length, 1, "preserve exactly the unattributed private stage");
          const retained = await realpath(path.resolve(vault, remaining[0]));
          assert.ok(retained.startsWith(await realpath(authorityDirectory) + path.sep));
          assert.equal((await stat(retained)).size, 0);
          assert.equal((await stat(retained)).nlink, 1);
          await rm(retained); // fixture teardown
          record("unattributed empty private stage preserved", true);
        } finally { await blind.close(); }
      }
      // With the default protected keys as the date fields, a creation publishes
      // the dates the engine prepared, while a caller-supplied date stays refused.
      {
        const dates = path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json");
        const saved = await readFile(dates, "utf8");
        await writeFile(dates, JSON.stringify({ ...JSON.parse(saved), headerCreated: "création", headerUpdated: "modification" }));
        const defaults = await server({ MCP_PROTECTED_FRONTMATTER_KEYS: "création,modification" });
        try {
          await freshReceipt();
          const relative = `Allowed/EngineDates-${++sequence}.md`;
          const idempotencyKey = key("engine-dates");
          const planned = await plan(defaults, "create", relative, idempotencyKey, { content: "New note.\n" });
          assert.ok(!planned.error, JSON.stringify(planned.body));
          const result = await apply(defaults, "create", planned.body, idempotencyKey);
          assert.equal(result.body.outcome, "committed", "engine dates must not count as caller keys: " + JSON.stringify(result.body));
          const published = (await bytes(relative)).toString("utf8");
          assert.match(published, /^---\r?\n(?:.*\r?\n)*?création: \S+/u, published);
          assert.match(published, /modification: \S+/u, published);
          assert.equal(sha(await bytes(relative)), sealed(planned.body).afterSha256);
          for (const field of ["création", "modification"]) {
            const refused = await plan(defaults, "create", `Allowed/CallerDate-${++sequence}.md`, key("caller-date"),
              { content: `---\n${field}: 2020-01-01T00:00:00\n---\n\nNew note.\n` });
            assert.ok(refused.error && refused.body.error?.code === "FORBIDDEN", field + " " + JSON.stringify(refused.body));
          }
        } finally {
          await defaults.close();
          await writeFile(dates, saved);
        }
      }
      record("functional", true, replaceable ? "create, replace, text and frontmatter published exactly" : "create published exactly");
    }

    if (section("refusals")) {
      // Every refusal leaves the vault byte-for-byte unchanged and records no intent.
      const refuse = async (name, kind, prepare, expected, options = {}) => {
        await freshReceipt();
        const relative = kind === "create" ? `Allowed/Refused-${name}-${++sequence}.md` : await newNote("Refused-" + name);
        const idempotencyKey = key(name);
        const planned = await plan(live, kind, relative, idempotencyKey, options);
        assert.ok(!planned.error, name + " " + JSON.stringify(planned.body));
        const instance = (await prepare(relative)) ?? live;
        const before = await inventory();
        const result = await apply(instance, kind, planned.body, idempotencyKey);
        if (instance !== live) await instance.close();
        await options.restore?.();
        if (result.error && options.forbidden) {
          // The existing write policy refuses protected keys before the seal check.
          assert.equal(result.body.error?.code, "FORBIDDEN", name + " " + JSON.stringify(result.body));
        } else {
          assert.ok(!result.error, name + " " + JSON.stringify(result.body));
          assert.notEqual(result.body.outcome, "committed", name);
          assert.equal(result.body.refusal?.reasonCode, expected, name + " " + JSON.stringify(result.body));
          assert.equal(result.body.refusal?.mutationMayHaveApplied, false, name);
        }
        if (!options.externalChange) assert.deepEqual(await inventory(), before, name + " changed the vault");
        assert.ok(intents(relative).every(row => row.state === "not_published"), name + " intent");
        assert.deepEqual(await stages(), [], name);
        record("refusal " + name, true, expected);
      };
      const createKind = "create";
      // A newer receipt admits a seal only from the same vault and client, ok, fresh, with a pull no older.
      const sealReceipt = "headless_markdown_seal_sync_receipt";
      await refuse("sync-absent", createKind, () => rm(receipt), sealReceipt);
      await refuse("sync-stale", createKind, () => freshReceipt({ heartbeatAt: new Date(Date.now() - 700_000).toISOString(),
        lastSuccessfulPull: { startedAt: new Date(Date.now() - 703_000).toISOString(), completedAt: new Date(Date.now() - 702_000).toISOString() } }),
      sealReceipt);
      // Sync running at apply time is not final: the plan stays applicable and the same apply succeeds later.
      for (const where of ["before the lock", "under the lock"]) {
        await freshReceipt();
        const relative = `Allowed/Busy-${++sequence}.md`;
        const idempotencyKey = key("busy");
        const holder = where === "under the lock" ? await pausing("before_admission") : undefined;
        try {
          const instance = holder ?? live;
          const planned = await plan(instance, "create", relative, idempotencyKey);
          const before = await inventory();
          const first = holder
            ? await paused(holder, "create", planned.body, idempotencyKey, "before_admission", () => freshReceipt({ state: "running" }))
            : (await freshReceipt({ state: "running" }), await apply(instance, "create", planned.body, idempotencyKey));
          assert.ok(!first.error, JSON.stringify(first.body));
          assert.equal(first.body.refusal?.reasonCode, "headless_markdown_sync_running_retry", where + " " + JSON.stringify(first.body));
          assert.equal(first.body.refusal.retryable, true);
          assert.equal(first.body.refusal.mutationMayHaveApplied, false);
          assert.equal(first.body.applyAllowed, true, "the plan stays applicable");
          assert.deepEqual(await inventory(), before, where + " changed the vault");
          assert.deepEqual(intents(relative), []);
          await delay(5);
          await freshReceipt();
          if (holder) await rm(holder.marker, { force: true });
          const second = holder
            ? await paused(holder, "create", planned.body, idempotencyKey, "before_admission", async () => {})
            : await apply(instance, "create", planned.body, idempotencyKey);
          assert.equal(second.body.outcome, "committed", where + " " + JSON.stringify(second.body));
          assert.equal(await digestOf(relative), sealed(planned.body).afterSha256);
          record("refusal sync running " + where, true, "retryable, then committed by the same apply");
        } finally { await holder?.close(); }
      }
      await refuse("pull-too-old", createKind, () => freshReceipt({
        lastSuccessfulPull: { startedAt: new Date(Date.now() - 400_000).toISOString(), completedAt: new Date(Date.now() - 399_000).toISOString() } }),
      sealReceipt);
      await refuse("sync-other-client", createKind, () => freshReceipt({ clientBinding: "b".repeat(64) }), sealReceipt);
      await refuse("sync-other-vault", createKind, () => freshReceipt({ vaultBinding: "c".repeat(64) }), sealReceipt);
      await refuse("sync-error", createKind, () => freshReceipt({ state: "error" }), sealReceipt);
      await refuse("sync-older-pull", createKind, async () => {
        const current = JSON.parse(await readFile(receipt, "utf8"));
        const started = Date.parse(current.lastSuccessfulPull.startedAt);
        await delay(5);
        await freshReceipt({ lastSuccessfulPull: { startedAt: iso(started - 1_000), completedAt: iso(started - 500) } });
      }, sealReceipt);
      // The same receipt is read again by the worker under the lock, before any intent.
      const olderPull = async () => {
        const current = JSON.parse(await readFile(receipt, "utf8"));
        const started = Date.parse(current.lastSuccessfulPull.startedAt);
        await freshReceipt({ lastSuccessfulPull: { startedAt: iso(started - 1_000), completedAt: iso(started - 500) } });
      };
      for (const [name, change] of [["other-client", () => freshReceipt({ clientBinding: "b".repeat(64) })],
        ["older-pull", olderPull], ["error", () => freshReceipt({ state: "error" })], ["absent", () => rm(receipt)],
        ["pull-too-old", () => freshReceipt({ lastSuccessfulPull: { startedAt: iso(Date.now() - 400_000), completedAt: iso(Date.now() - 399_000) } })]]) {
        const relative = `Allowed/Locked-${name}-${++sequence}.md`;
        const idempotencyKey = key("locked-sync");
        const holder = await pausing("before_admission");
        try {
          await freshReceipt();
          const planned = await plan(holder, "create", relative, idempotencyKey);
          const before = await inventory();
          const result = await paused(holder, "create", planned.body, idempotencyKey, "before_admission", async () => { await delay(5); await change(); });
          assert.equal(result.body.refusal?.reasonCode, "upstream_sync_write_blocked", JSON.stringify(result.body));
          assert.equal(result.body.refusal.mutationMayHaveApplied, false);
          assert.deepEqual(await inventory(), before, "worker Sync refusal changed the vault");
          assert.deepEqual(intents(relative), []);
          record("refusal Sync under lock " + name, true, "upstream_sync_write_blocked");
        } finally { await holder.close(); }
      }
      await refuse("target-appeared", createKind, relative => writeFile(path.join(vault, relative), "External.\n"),
        "headless_markdown_seal_basis");
      await refuse("permission", createKind, () => server({ OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Elsewhere" }),
        "headless_markdown_seal_permission");
      for (const prefixes of ["", "Elsewhere"]) {
        await refuse("publication-scope-" + (prefixes || "empty"), createKind,
          () => server({ OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: prefixes }),
          "headless_markdown_seal_publish_path_forbidden");
      }
      // Planning without the apply opt-in for this family: no apply tool, no apply permission.
      {
        const planner = await server({ OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "text-patch" });
        try {
          assert.ok(!(await names(planner)).has("obsidian_note_create_apply"));
          const planned = await plan(planner, "create", `Allowed/Unpublished-${++sequence}.md`, key("unpublished"));
          assert.equal(planned.body.applyAllowed, false, JSON.stringify(planned.body));
        } finally { await planner.close(); }
      }
      await refuse("protected-field", createKind, () => server({ MCP_PROTECTED_FRONTMATTER_KEYS: "création,modification,label" }),
        "headless_markdown_seal_protected_field", { content: "---\nlabel: kept\n---\n\nNew note.\n", forbidden: true });
      await refuse("date-policy", createKind, async () => {
        const file = path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json");
        const value = JSON.parse(await readFile(file, "utf8"));
        await writeFile(file, JSON.stringify({ ...value, headerUpdated: "edited_at" }));
      }, "headless_markdown_seal_policy", { externalChange: true, restore: async () => {
        const file = path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json");
        const value = JSON.parse(await readFile(file, "utf8"));
        await writeFile(file, JSON.stringify({ ...value, headerUpdated: "updated_at" }));
      } });
      // Read-only policy: the apply surface disappears and the plan stays unapplied.
      const readonly = await server({ MCP_WRITE_MODE: "readonly" });
      try { assert.ok(!(await names(readonly)).has("obsidian_note_create_apply")); } finally { await readonly.close(); }
      // Protected property at plan time.
      const protectedPlan = await plan(live, "create", `Allowed/Protected-${++sequence}.md`, key("protected"),
        { content: "---\ncréation: 2020-01-01\n---\n\nNew note.\n" });
      assert.ok(protectedPlan.error && protectedPlan.body.error?.code === "FORBIDDEN", JSON.stringify(protectedPlan.body));
      // Intent cannot be made durable: the recovery image database is blocked.
      {
        authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
        const database = path.join(authorityDirectory, "recovery", authority.binding, "images.sqlite");
        const existed = await lstat(database).then(() => true, () => false);
        await refuse("intent-unavailable", createKind, async () => {
          if (existed) await rename(database, database + ".aside");
          // The private recovery directory must stay owner-only when this section runs first.
          await mkdir(path.dirname(database), { recursive: true, mode: 0o700 });
          await mkdir(database, { mode: 0o700 });
        }, "headless_publication_intent_unavailable", { restore: async () => {
          await rm(database, { recursive: true });
          if (existed) await rename(database + ".aside", database);
        } });
      }
      // The parent directory of a creation replaced after the pre-lock check: the worker refuses it.
      {
        await mkdir(path.join(vault, "Allowed/Parent"), { recursive: true });
        const relative = `Allowed/Parent/Child-${++sequence}.md`;
        const idempotencyKey = key("parent");
        const holder = await pausing("before_admission");
        try {
          await freshReceipt();
          const planned = await plan(holder, "create", relative, idempotencyKey);
          const result = await paused(holder, "create", planned.body, idempotencyKey, "before_admission", async () => {
            await rename(path.join(vault, "Allowed/Parent"), path.join(vault, "Allowed/Parent-old"));
            await mkdir(path.join(vault, "Allowed/Parent"));
          });
          assert.equal(result.body.refusal?.reasonCode, "headless_markdown_plan_changed", JSON.stringify(result.body));
          assert.equal(result.body.refusal.mutationMayHaveApplied, false);
          assert.equal(await bytes(relative), undefined);
          assert.deepEqual(intents(relative), []);
          record("refusal parent replaced (worker)", true, "headless_markdown_plan_changed");
        } finally { await holder.close(); }
      }
      // A plan whose stored seal was edited no longer verifies. A creation row is
      // also bound by its request digest; the other families reach the seal digest.
      for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
        await freshReceipt();
        const relative = kind === "create" ? `Allowed/Tampered-${++sequence}.md` : await newNote("Tampered");
        const idempotencyKey = key("tampered");
        const planned = await plan(live, kind, relative, idempotencyKey);
        const file = path.join(authorityDirectory, readdirSync(authorityDirectory).find(name => name.endsWith(".markdown-plans")));
        const db = new DatabaseSync(file);
        db.exec("PRAGMA busy_timeout = 5000");
        try {
          for (const row of db.prepare("SELECT rowid, payload_json FROM obsidian_note_replace_plans").all()) {
            const payload = JSON.parse(row.payload_json);
            if (!planned.body.planRef.includes(payload.operationId)) continue;
            payload.headlessMarkdown.syncReceiptFingerprint = "f".repeat(64);
            db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE rowid = ?").run(JSON.stringify(payload), row.rowid);
          }
        } finally { db.close(); }
        const before = await inventory();
        const result = await apply(live, kind, planned.body, idempotencyKey);
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        const reason = result.body.refusal?.reasonCode ?? result.body.error?.details?.reasonCode;
        assert.equal(reason, kind === "create" ? "create_seal_mismatch" : "headless_markdown_seal_seal", JSON.stringify(result.body));
        assert.deepEqual(await inventory(), before);
        assert.deepEqual(intents(relative), []);
        record("refusal tampered seal " + kind, true, reason);
      }
      // Normalization collision and root replacement are refused by the worker under the lock.
      {
        const relative = `Allowed/Café-${++sequence}.md`;
        const idempotencyKey = key("collision");
        const holder = await pausing("before_admission");
        try {
          await freshReceipt();
          const planned = await plan(holder, "create", relative, idempotencyKey);
          const result = await paused(holder, "create", planned.body, idempotencyKey, "before_admission",
            () => writeFile(path.join(vault, relative.normalize("NFD")), "Sibling.\n"));
          assert.equal(result.body.refusal?.reasonCode, "path_normalization_collision", JSON.stringify(result.body));
          assert.equal(await bytes(relative.normalize("NFD")).then(value => value?.toString()), "Sibling.\n");
          assert.deepEqual(intents(relative), []);
          record("refusal collision (worker)", true, "path_normalization_collision");
        } finally { await holder.close(); }
      }
      {
        const relative = `Allowed/Root-${++sequence}.md`;
        const idempotencyKey = key("root");
        const holder = await pausing("before_admission");
        const moved = vault + "-moved";
        try {
          await freshReceipt();
          const planned = await plan(holder, "create", relative, idempotencyKey);
          const result = await paused(holder, "create", planned.body, idempotencyKey, "before_admission", async () => {
            for (let attempt = 0; ; attempt++) {
              try { await rename(vault, moved); break; } catch (error) {
                if (attempt > 50 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
                await delay(100);
              }
            }
            await cp(moved, vault, { recursive: true });
          });
          assert.equal(result.body.refusal?.reasonCode, "headless_vault_root_changed", JSON.stringify(result.body));
          assert.equal(await bytes(relative), undefined);
          assert.equal(await readFile(path.join(moved, relative)).catch(() => undefined), undefined);
          record("refusal root changed (worker)", true, "headless_vault_root_changed");
        } finally {
          await holder.close();
          await rm(vault, { recursive: true, force: true });
          await rename(moved, vault);
          authority = undefined;
        }
      }
      if (replaceable) {
        await refuse("basis-changed", "replace", relative => writeFile(path.join(vault, relative), original.replace("Original", "External")),
          "headless_markdown_seal_basis");
        await refuse("hard-link", "replace", relative => link(path.join(vault, relative), path.join(vault, "Allowed", `alias-${++sequence}.md`)),
          "headless_markdown_seal_basis");
        await refuse("protected-patch", "frontmatter", () => server({ MCP_PROTECTED_FRONTMATTER_KEYS: "création,modification,label" }),
          "headless_markdown_seal_protected_field", { forbidden: true });
      }
    }

    if (section("lastminute")) {
      // Sync starts after staging: the last admission refuses before the effect.
      const run = async (name, kind, point, action, check) => {
        await freshReceipt();
        const relative = kind === "create" ? `Allowed/Late-${name}-${++sequence}.md` : await newNote("Late-" + name);
        const idempotencyKey = key(name);
        const holder = await pausing(point);
        try {
          const planned = await plan(holder, kind, relative, idempotencyKey);
          const row = sealed(planned.body);
          const result = await paused(holder, kind, planned.body, idempotencyKey, point, () => action(relative, row));
          await check(result.body, relative, row);
          assert.deepEqual(await stages(), [], name);
          record("last minute " + name, true, result.body.refusal?.reasonCode ?? result.body.outcome);
        } finally { await holder.close(); }
      };
      for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
        await run("sync-running-" + kind, kind, "after_stage", () => freshReceipt({ state: "running" }), async (body, relative) => {
          assert.equal(body.refusal?.reasonCode, "upstream_sync_write_blocked", JSON.stringify(body));
          assert.equal(body.refusal.mutationMayHaveApplied, false);
          assert.equal(await digestOf(relative), kind === "create" ? null : sha(original));
          assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
        });
        await run("cas-after-stage-" + kind, kind, "after_stage",
          relative => writeFile(path.join(vault, relative), "External edit.\n"), async (body, relative) => {
            assert.notEqual(body.outcome, "committed");
            assert.equal(body.refusal?.mutationMayHaveApplied, false, JSON.stringify(body));
            assert.equal((await bytes(relative)).toString(), "External edit.\n");
            assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
          });
        await run("swap-race-" + kind, kind, "before_exchange",
          relative => writeFile(path.join(vault, relative), "External edit.\n"), async (body, relative) => {
            // The external bytes survive. A replacement was visible, so it stays unconfirmed.
            assert.notEqual(body.outcome, "committed", JSON.stringify(body));
            assert.equal((await bytes(relative)).toString(), "External edit.\n");
            assert.deepEqual(intents(relative).map(row => row.state), [kind === "create" ? "not_published" : "unconfirmed"]);
            assert.equal(body.refusal?.mutationMayHaveApplied, kind !== "create");
          });
        await run("date-policy-" + kind, kind, "after_stage", async () => {
          const file = path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json");
          await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), headerCreated: "born_at" }));
        }, async (body, relative) => {
          const file = path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json");
          await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), headerCreated: "created_at" }));
          assert.equal(body.refusal?.reasonCode, "headless_markdown_plan_changed", JSON.stringify(body));
          assert.equal(body.refusal.mutationMayHaveApplied, false);
          assert.equal(await digestOf(relative), kind === "create" ? null : sha(original));
          assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
        });
        await run("sync-at-exchange-" + kind, kind, "before_exchange", () => freshReceipt({ state: "running" }), async (body, relative) => {
          assert.equal(body.refusal?.reasonCode, "upstream_sync_write_blocked", JSON.stringify(body));
          assert.equal(body.refusal.mutationMayHaveApplied, false);
          assert.equal(await digestOf(relative), kind === "create" ? null : sha(original));
          assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
        });
        await run("sync-renewed-at-exchange-" + kind, kind, "before_exchange", async () => { await delay(5); await freshReceipt(); },
          async (body, relative) => {
            // The receipt recorded with the intent must be the last one read.
            assert.equal(body.refusal?.reasonCode, "upstream_sync_write_blocked", JSON.stringify(body));
            assert.equal(body.refusal.mutationMayHaveApplied, false);
            assert.equal(await digestOf(relative), kind === "create" ? null : sha(original));
            assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
          });
        await run("readback-identity-" + kind, kind, "after_exchange",
          (relative, row) => replaceFile(relative, row.nextContent), async (body, relative, row) => {
            // Same bytes, another file: never attributed to this publication.
            assert.notEqual(body.outcome, "committed", JSON.stringify(body));
            assert.equal(body.refusal?.mutationMayHaveApplied, true);
            assert.equal(await digestOf(relative), row.afterSha256);
            assert.deepEqual(intents(relative).map(row => row.state), ["unconfirmed"]);
          });
        await run("readback-" + kind, kind, "after_exchange",
          relative => writeFile(path.join(vault, relative), "Overwritten after publication.\n"), async (body, relative) => {
            assert.notEqual(body.outcome, "committed", JSON.stringify(body));
            assert.equal(body.refusal?.mutationMayHaveApplied, true);
            assert.deepEqual(intents(relative).map(row => row.state), ["unconfirmed"]);
          });
      }
    }

    if (section("renewal")) {
      // Pilot decision: a newer receipt admits a sealed plan when every condition still holds.
      const accept = async (name, kind, change, holder) => {
        await freshReceipt();
        const relative = kind === "create" ? `Allowed/Renewed-${name}-${++sequence}.md` : await newNote("Renewed-" + name);
        const idempotencyKey = key("renewed");
        const instance = holder ?? live;
        const planned = await plan(instance, kind, relative, idempotencyKey);
        const row = sealed(planned.body);
        const result = holder
          ? await paused(holder, kind, planned.body, idempotencyKey, "before_admission", change)
          : (await change(), await apply(instance, kind, planned.body, idempotencyKey));
        assert.equal(result.body.outcome, "committed", name + " " + JSON.stringify(result.body));
        assert.equal(await digestOf(relative), row.afterSha256);
        // Compact replacement receipts omit proof details: read the detailed status.
        const detailed = await call(instance, tool[kind] + "_status", { planRef: planned.body.planRef, responseMode: "detailed" });
        const proof = proofOf(detailed.body.receipt ?? detailed.body);
        assert.equal(proof.renewed, true, name + " " + JSON.stringify(result.body));
        assert.notEqual(proof.fingerprint, row.headlessMarkdown.syncReceiptFingerprint, name);
        const [intent] = intents(relative);
        assert.deepEqual([intent.state, intent.syncReceiptRenewed, intent.syncReceiptFingerprint], ["published", true, proof.fingerprint], name);
        record("renewal " + name, true, "committed with the newer receipt");
      };
      await accept("newer-pull", "create", async () => { await delay(5); await freshReceipt(); });
      await accept("same-pull-newer-heartbeat", "create", async () => {
        const current = JSON.parse(await readFile(receipt, "utf8"));
        await delay(5);
        await freshReceipt({ lastSuccessfulPull: current.lastSuccessfulPull });
      });
      // A human validation between plan and apply spans a whole Sync cycle.
      await accept("after-cycle", "create", async () => { await delay(1_000); await syncCycle(); });
      if (replaceable) await accept("replace-after-cycle", "replace", async () => { await delay(200); await syncCycle(); });
      {
        const holder = await pausing("before_admission");
        try { await accept("under-lock", "create", async () => { await delay(5); await freshReceipt(); }, holder); }
        finally { await holder.close(); }
      }
      // A newer heartbeat whose last pull has aged past the admission bound refuses,
      // before the lock and again in the worker.
      for (const where of ["before the lock", "under the lock"]) {
        const short = where === "before the lock" ? await server({ OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "10" })
          : await pausing("before_admission", { OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "10" });
        try {
          // Margin for a loaded machine: the plan must fit in the 10 s bound.
          const pulled = Date.now() - 1_300;
          const aged = { lastSuccessfulPull: { startedAt: iso(pulled), completedAt: iso(pulled + 200) } };
          await freshReceipt(aged);
          const relative = `Allowed/AgedPull-${++sequence}.md`;
          const idempotencyKey = key("aged-pull");
          const planned = await plan(short, "create", relative, idempotencyKey);
          assert.ok(!planned.error, JSON.stringify(planned.body));
          const age = async () => { await delay(11_000); await freshReceipt(aged); };
          const result = where === "before the lock"
            ? (await age(), await apply(short, "create", planned.body, idempotencyKey))
            : await paused(short, "create", planned.body, idempotencyKey, "before_admission", age);
          assert.equal(result.body.refusal?.reasonCode,
            where === "before the lock" ? "headless_markdown_seal_sync_receipt" : "upstream_sync_write_blocked", JSON.stringify(result.body));
          assert.equal(result.body.refusal.mutationMayHaveApplied, false);
          assert.equal(await bytes(relative), undefined);
          record("renewal refused aged pull " + where, true, result.body.refusal.reasonCode);
        } finally { await short.close(); }
      }
      // The other conditions are still checked with a newer receipt.
      const refusedWithNewer = async (name, kind, change, expected, restore) => {
        await freshReceipt();
        const relative = kind === "create" ? `Allowed/NewerRefused-${name}-${++sequence}.md` : await newNote("NewerRefused-" + name);
        const idempotencyKey = key("newer-refused");
        const planned = await plan(live, kind, relative, idempotencyKey);
        await delay(5);
        await freshReceipt();
        const instance = (await change(relative)) ?? live;
        const result = await apply(instance, kind, planned.body, idempotencyKey);
        if (instance !== live) await instance.close();
        await restore?.();
        assert.notEqual(result.body.outcome, "committed", name + " " + JSON.stringify(result.body));
        assert.equal(result.body.refusal?.reasonCode, expected, name + " " + JSON.stringify(result.body));
        assert.equal(result.body.refusal.mutationMayHaveApplied, false);
        assert.deepEqual(intents(relative), [], name);
        record("renewal refused " + name, true, expected);
      };
      await refusedWithNewer("target-appeared", "create", relative => writeFile(path.join(vault, relative), "External.\n"),
        "headless_markdown_seal_basis");
      await refusedWithNewer("permission", "create", () => server({ OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Elsewhere" }),
        "headless_markdown_seal_permission");
      const dates = path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json");
      await refusedWithNewer("policy", "create", async () => {
        await writeFile(dates, JSON.stringify({ ...JSON.parse(await readFile(dates, "utf8")), headerUpdated: "edited_at" }));
      }, "headless_markdown_seal_policy", async () => {
        await writeFile(dates, JSON.stringify({ ...JSON.parse(await readFile(dates, "utf8")), headerUpdated: "updated_at" }));
      });
      if (replaceable) {
        await refusedWithNewer("base-changed", "replace", relative => writeFile(path.join(vault, relative), original.replace("Original", "Synced")),
          "headless_markdown_seal_basis");
      }
    }

    if (section("races")) {
      const other = await server();
      try {
        // The same plan applied by two processes: one effect.
        for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
          await freshReceipt();
          const relative = kind === "create" ? `Allowed/Race-${++sequence}.md` : await newNote("Race");
          const idempotencyKey = key("race");
          const planned = await plan(live, kind, relative, idempotencyKey);
          const row = sealed(planned.body);
          await Promise.all([apply(live, kind, planned.body, idempotencyKey), apply(other, kind, planned.body, idempotencyKey)]);
          assert.equal((await settled(other, kind, planned.body)).outcome, "committed");
          assert.equal(await digestOf(relative), row.afterSha256);
          assert.deepEqual(intents(relative).map(item => item.state), ["published"]);
        }
        // Two plans from the same base: exactly one wins, the other changes nothing.
        if (replaceable) {
          await freshReceipt();
          const relative = await newNote("Contest");
          const first = key("contest"), second = key("contest");
          const one = await plan(live, "replace", relative, first, { nextContent: original.replace("Original body.", "First.") });
          const two = await plan(other, "replace", relative, second, { nextContent: original.replace("Original body.", "Second.") });
          const results = await Promise.all([apply(live, "replace", one.body, first), apply(other, "replace", two.body, second)]);
          const winners = results.filter(result => result.body.outcome === "committed");
          assert.equal(winners.length, 1, JSON.stringify(results.map(result => result.body)));
          const winner = results[0] === winners[0] ? one.body : two.body;
          assert.equal(await digestOf(relative), sealed(winner).afterSha256);
          assert.deepEqual(intents(relative).map(item => item.state), ["published"]);
        }
        record("races", true, "one effect per plan and per base");
      } finally { await other.close(); }
    }

    if (section("legacy") && replaceable) {
      // Readers never observe a missing or partial note, and no legacy witness appears.
      await freshReceipt();
      const relative = await newNote("Reader");
      const idempotencyKey = key("reader");
      const planned = await plan(live, "replace", relative, idempotencyKey);
      const row = sealed(planned.body);
      let stop = false, reads = 0;
      const reader = (async () => {
        while (!stop) {
          const value = await readFile(path.join(vault, relative));
          assert.ok([sha(original), row.afterSha256].includes(sha(value)), "partial or missing note observed");
          reads++;
        }
      })();
      const result = await apply(live, "replace", planned.body, idempotencyKey);
      stop = true;
      await reader;
      assert.equal(result.body.outcome, "committed");
      assert.deepEqual(await stages(), []);
      record("legacy", true, `${reads} concurrent reads, no absence, no legacy witness`);
    }
  } finally { await live.close(); }

  if (section("crashes")) {
    // A real process stop at each point: the MCP server and its lock worker are killed.
    const points = ["before_intent", "after_intent", "stage_opened", "stage_created", "stage_written", "after_stage", "after_exchange", "after_check", "after_receipt"];
    const expectations = {
      before_intent: { outcome: "rejected", published: false, intent: undefined },
      after_intent: { outcome: "failed", published: false, intent: "unconfirmed" },
      stage_opened: { outcome: "failed", published: false, intent: "unconfirmed" },
      stage_created: { outcome: "failed", published: false, intent: "unconfirmed" },
      stage_written: { outcome: "failed", published: false, intent: "unconfirmed" },
      after_stage: { outcome: "failed", published: false, intent: "unconfirmed" },
      after_exchange: { outcome: "committed", published: true, intent: "published" },
      after_check: { outcome: "committed", published: true, intent: "published" },
      after_receipt: { outcome: "committed", published: true, intent: "published" },
    };
    for (const kind of replaceable ? ["replace", "create"] : ["create"]) {
      for (const point of points) {
        for (let trial = 1; trial <= trials; trial++) {
          await freshReceipt();
          const relative = kind === "create" ? `Allowed/Crash-${point}-${++sequence}.md` : await newNote("Crash-" + point);
          const idempotencyKey = key("crash");
          const before = kind === "create" ? null : sha(original);
          const holder = await pausing(point);
          const planned = await plan(holder, kind, relative, idempotencyKey);
          const after = sealed(planned.body).afterSha256;
          const pending = apply(holder, kind, planned.body, idempotencyKey).catch(() => undefined);
          const worker = Number(await waitFor(holder.marker));
          const inflight = intents(relative).map(row => row.state);
          assert.deepEqual(inflight, point === "before_intent" ? [] : [point === "after_receipt" ? "published" : "intent"], point);
          kill(holder.pid);
          kill(worker);
          await Promise.all([gone(holder.pid), gone(worker), pending]);
          started.delete(holder.pid);
          if (point === "stage_created") {
            // The identity is recorded and the write was cut short: leave half of the sealed bytes.
            const stageName = stageNameOf(relative);
            assert.ok(stageName, `${kind} ${point}: stage expected`);
            const content = Buffer.from(sealed(planned.body).nextContent);
            await writeFile(path.join(vault, stageName), content.subarray(0, Math.floor(content.length / 2)));
          }
          halfWritten.trials++;
          const observed = await digestOf(relative);
          if (![before, after].includes(observed)) halfWritten.count++;
          assert.ok([before, after].includes(observed), `${kind} ${point}: half-written note`);
          const expected = expectations[point];
          assert.equal(observed, expected.published ? after : before, `${kind} ${point}: note state at crash`);
          const resumed = await server();
          try {
            const receiptBody = await settled(resumed, kind, planned.body);
            assert.equal(receiptBody.outcome, expected.outcome, `${kind} ${point}: ${JSON.stringify(receiptBody)}`);
            if (receiptBody.outcome === "committed") assert.equal(await digestOf(relative), after);
            else {
              assert.equal(await digestOf(relative), before);
              assert.equal(receiptBody.refusal?.mutationMayHaveApplied, expected.intent !== undefined, JSON.stringify(receiptBody));
            }
            assert.deepEqual(intents(relative).map(row => row.state), expected.intent ? [expected.intent] : [], `${kind} ${point}`);
            if (expected.intent === "unconfirmed") {
              assert.equal(receiptBody.refusal?.reasonCode, point === "stage_opened" ? "displaced_external_change" : "publication_unconfirmed", `${kind} ${point}: ${JSON.stringify(receiptBody)}`);
            }
            if (point === "stage_opened") {
              const leftovers = await stages();
              assert.equal(leftovers.length, 1);
              assert.equal((await bytes(leftovers[0])).length, 0);
              await rm(path.join(vault, leftovers[0]));
            } else assert.deepEqual(await stages(), [], `${kind} ${point}: staging left`);
          } finally { await resumed.close(); }
        }
        record(`crash ${kind} ${point}`, true, `${trials} trials`);
      }
    }
  }
  /** Stop the server and its worker at a point, act on the vault, restart and settle by status. */
  const stopAndResume = async (kind, point, label, act) => {
    await freshReceipt();
    const relative = kind === "create" ? `Allowed/${label}-${++sequence}.md` : await newNote(label);
    const idempotencyKey = key(label);
    const holder = await pausing(point);
    const planned = await plan(holder, kind, relative, idempotencyKey);
    const row = sealed(planned.body);
    const pending = apply(holder, kind, planned.body, idempotencyKey).catch(() => undefined);
    const worker = Number(await waitFor(holder.marker));
    kill(holder.pid);
    kill(worker);
    await Promise.all([gone(holder.pid), gone(worker), pending]);
    started.delete(holder.pid);
    await act(relative, row);
    const resumed = await server();
    try { return { relative, row, body: await settled(resumed, kind, planned.body) }; }
    finally { await resumed.close(); }
  };

  /** Stop the server and its worker at a point, then settle by status on a
   * server whose recovery pauses at `pause`, acting on the vault there. */
  const stopAndRecoverPaused = async (kind, point, label, pause, act) => {
    await freshReceipt();
    const relative = kind === "create" ? `Allowed/${label}-${++sequence}.md` : await newNote(label);
    const idempotencyKey = key(label);
    const holder = await pausing(point);
    const planned = await plan(holder, kind, relative, idempotencyKey);
    const row = sealed(planned.body);
    const pending = apply(holder, kind, planned.body, idempotencyKey).catch(() => undefined);
    const worker = Number(await waitFor(holder.marker));
    kill(holder.pid);
    kill(worker);
    await Promise.all([gone(holder.pid), gone(worker), pending]);
    started.delete(holder.pid);
    const stageName = stageNameOf(relative);
    const resumed = await pausing(pause);
    try {
      const first = status(resumed, kind, planned.body);
      await waitFor(resumed.marker);
      await act({ relative, row, stageName });
      await rm(resumed.marker, { force: true });
      await first;
      return { relative, row, stageName, body: await settled(resumed, kind, planned.body) };
    } finally { await resumed.close(); }
  };

  /** Remove every staging or quarantine file left by a test case. */
  const clearLeftovers = async () => { for (const name of await stages()) await rm(path.join(vault, name)); };

  // D0: without a mechanism that sees a file renamed onto a removed name,
  // publication refuses before any intent, with a stable reason that is not
  // retryable. Forced here by a test seam; on such a platform, also as is.
  if (wanted("quarantine") || wanted("refusals")) {
    const settings = [{ OPTIMIKE_TEST_HEADLESS_NO_RACE_DETECTION: "1" }, ...(raceDetection.available ? [] : [{}])];
    for (const setting of settings) for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      await freshReceipt();
      const relative = kind === "create" ? `Allowed/D0-${++sequence}.md` : await newNote("D0");
      const before = await digestOf(relative);
      const idempotencyKey = key("d0");
      const blind = await server(setting);
      let result, runtime;
      try {
        const planned = await plan(blind, kind, relative, idempotencyKey);
        assert.ok(!planned.error, "D0 plan " + JSON.stringify(planned.body));
        result = (await apply(blind, kind, planned.body, idempotencyKey)).body;
        runtime = (await call(blind, "obsidian_runtime_status", {})).body;
      } finally { await blind.close(); }
      assert.equal(result.outcome, "rejected", "D0 " + kind + " " + JSON.stringify(result));
      assert.equal(result.refusal?.reasonCode, "headless_removal_race_detection_unavailable", "D0 " + kind + " " + JSON.stringify(result));
      assert.equal(result.refusal?.retryable, false, "D0 " + kind);
      assert.equal(result.refusal?.mutationMayHaveApplied, false, "D0 " + kind);
      assert.match(result.refusal?.message ?? "", /Linux or Windows/u, "D0: the refusal names the operator action");
      assert.equal(runtime.headlessMarkdownPlans?.removalRaceDetection?.available, false, "D0 runtime " + JSON.stringify(runtime.headlessMarkdownPlans));
      assert.equal(await digestOf(relative), before, "D0: the note is untouched");
      assert.deepEqual(intents(relative), [], "D0: no publication intent");
      assert.deepEqual(await stages(), [], "D0: nothing staged");
      record("refusal D0 without removal race detection " + kind + (setting.OPTIMIKE_TEST_HEADLESS_NO_RACE_DETECTION ? " (forced)" : ""), true,
        `${result.outcome}/${result.refusal.reasonCode}`);
    }
    if (!raceDetection.available) record("publishing sections", true, `skipped: publication refused here (${raceDetection.reason})`);
  }

  if (section("quarantine")) {
    // Recovery checks a file under the stage name, then removes it. A writer
    // acting between the two must lose nothing: the file is moved to a
    // quarantine name, checked again there, and removed only if it still matches.
    const keptUnderStage = async (label, kind, point, pause, act, expectedBytes, note) => {
      const { relative, row, stageName, body } = await stopAndRecoverPaused(kind, point, label, pause, act);
      assert.notEqual(body.outcome, "committed", label + " " + JSON.stringify(body));
      assert.equal(body.outcome, "failed", label + " " + JSON.stringify(body));
      assert.equal(body.refusal?.reasonCode, "displaced_external_change", label + " " + JSON.stringify(body));
      const kept = await bytes(stageName);
      assert.ok(kept && Buffer.from(expectedBytes).equals(kept), label + ": the file is back under its name, byte for byte");
      assert.equal(await digestOf(relative), note(row), label + ": note");
      assert.deepEqual(intents(relative).map(item => item.state), ["unconfirmed"]);
      await clearLeftovers();
      record("quarantine " + label + " " + kind, true, "kept, not committed");
    };
    const absent = () => null;
    const late = "Late bytes.\n", foreign = "Foreign file.\n";
    const renameOnto = async (stageName, content) => {
      const target = path.join(vault, stageName);
      await writeFile(target + ".foreign", content);
      await rename(target + ".foreign", target);
    };
    // N6: bytes written into the empty, recorded stage between the check and the removal.
    await keptUnderStage("N6 bytes into the empty stage", "create", "stage_created", "recovery_before_clear",
      ({ stageName }) => writeFile(path.join(vault, stageName), late, { flag: "a" }), late, absent);
    // N6b: a foreign file renamed onto the empty stage's name.
    await keptUnderStage("N6b foreign file renamed onto the empty stage", "create", "stage_created", "recovery_before_clear",
      ({ stageName }) => renameOnto(stageName, foreign), foreign, absent);
    // N6c: a foreign empty file renamed onto the empty stage: same content, another file.
    await keptUnderStage("N6c foreign empty file renamed onto the empty stage", "create", "stage_created", "recovery_before_clear",
      ({ stageName }) => renameOnto(stageName, ""), "", absent);
    // N8: a foreign file renamed onto the MCP's own stage.
    await keptUnderStage("N8 foreign file renamed onto our stage", "create", "stage_created", "recovery_before_clear",
      ({ stageName }) => renameOnto(stageName, foreign), foreign, absent);
    // N9: the quarantined file changes and a new file takes the stage name: neither is removed.
    {
      const { relative, stageName, body } = await stopAndRecoverPaused("create", "stage_created", "N9", "recovery_before_clear_quarantined",
        async ({ stageName }) => {
          const [quarantine] = (await stages()).filter(name => name.endsWith(".quarantine"));
          assert.ok(quarantine, "quarantine file expected");
          await writeFile(path.join(vault, quarantine), late, { flag: "a" });
          await writeFile(path.join(vault, stageName), foreign, { flag: "wx" });
        });
      assert.equal(body.refusal?.reasonCode, "displaced_external_change", JSON.stringify(body));
      assert.equal((await bytes(stageName)).toString(), foreign, "the new file keeps the stage name");
      const [quarantine] = (await stages()).filter(name => name.endsWith(".quarantine"));
      assert.ok(quarantine && (await bytes(quarantine)).toString().endsWith(late), "the changed file stays in quarantine");
      assert.equal(await bytes(relative), undefined);
      await clearLeftovers();
      record("quarantine N9 name taken while quarantined create", true, "both kept");
    }
    const quarantineOf = stageName => stageName.replace(/\.tmp$/u, ".quarantine");
    const privateStageDir = () => {
      authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
      return path.join(authorityDirectory, "recovery", authority.binding);
    };
    /** Synthetic note and private staging names whose content includes `text`. */
    const holding = async text => {
      const found = [];
      const names = (await readdir(path.join(vault, "Allowed"))).map(name => path.join("Allowed", name));
      for (const name of [...names, ...await stages()]) {
        const value = await readFile(path.join(vault, name)).catch(() => undefined);
        if (value && value.toString().includes(text)) found.push(name);
      }
      return found;
    };
    // N9d: the same race without any pause point. A watcher renames a foreign
    // file onto the stage name as soon as the quarantine name appears.
    {
      let lost = 0, seen = 0, fired = 0;
      for (let trial = 0; trial < raceTrials; trial++) {
        const label = `N9d-${trial}`;
        const content = foreign + trial + "\n";
        const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
        let watcher;
        const { stageName } = await stopAndResume("create", "stage_written", label, async relative => {
          const stage = path.join(vault, stageNameOf(relative));
          const stageDir = path.dirname(stage);
          await writeFile(spare, content);
          let done = false;
          watcher = watch(stageDir, (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
            seen++;
            try { renameSync(spare, stage); fired++; } catch { /* Too late or too early: nothing was renamed. */ }
          });
        }).then(result => ({ ...result, stageName: stageNameOf(result.relative) }));
        watcher.close();
        if (!(await holding(content)).length) lost++;
        await rm(spare, { force: true });
        await clearLeftovers();
        void stageName;
      }
      assert.ok(seen > 0, "N9d: watcher saw no quarantine name in the private stage directory");
      assert.ok(fired > 0, "N9d: no rename fired onto the private stage name");
      assert.equal(lost, 0, `N9d: foreign files lost ${lost}/${raceTrials} (renames fired ${fired})`);
      record("quarantine N9d watcher race without pause points create", true, `0/${raceTrials} lost, ${fired} renames fired`);
    }
    // N9a: a foreign file renamed onto the source name while the file is moved
    // into quarantine. The native rename is one call; the checked fallback
    // (forced here) refuses when the source no longer designates the linked file.
    {
      await freshReceipt();
      const relative = `Allowed/N9a-${++sequence}.md`;
      const idempotencyKey = key("n9a");
      const holder = await pausing("move_after_link", { OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME: "1" });
      try {
        const planned = await plan(holder, "create", relative, idempotencyKey);
        let stageName;
        const result = await paused(holder, "create", planned.body, idempotencyKey, "move_after_link", async () => {
          stageName = stageNameOf(relative);
          await renameOnto(stageName, foreign);
        });
        assert.notEqual(result.body.outcome, "committed", "N9a " + JSON.stringify(result.body));
        assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", "N9a " + JSON.stringify(result.body));
        assert.equal((await bytes(stageName)).toString(), foreign, "N9a: the foreign file is kept under its name");
        await clearLeftovers();
        record("quarantine N9a foreign file renamed during the checked fallback move create", true, "kept, not committed");
      } finally { await holder.close(); }
    }
    // Q3c: a stop while the second link of a creation is in quarantine. Status
    // finds the derived quarantine name and removes our link: committed, nothing left.
    {
      const { relative, row, body } = await stopAndResume("create", "publish_before_clear_quarantined", "Q3c", async () => {});
      assert.equal(body.outcome, "committed", "Q3c " + JSON.stringify(body));
      assert.equal(await digestOf(relative), row.afterSha256);
      assert.equal((await lstat(path.join(vault, relative))).nlink, 1, "Q3c: the note keeps a single link");
      assert.deepEqual(await stages(), [], "Q3c: no stage or quarantine left");
      assert.deepEqual(intents(relative).map(item => item.state), ["published"]);
      record("quarantine Q3c stop during quarantine create", true, "committed, nothing left");
    }
    // Q1: a foreign file already holds the quarantine name. It is never overwritten.
    {
      let foreignName;
      const { relative, body } = await stopAndResume("create", "stage_created", "Q1-recovery", async relative => {
        foreignName = quarantineOf(stageNameOf(relative));
        await writeFile(path.join(vault, foreignName), foreign);
      });
      assert.equal(body.refusal?.reasonCode, "displaced_external_change", "Q1 " + JSON.stringify(body));
      assert.equal((await bytes(foreignName)).toString(), foreign, "Q1: the foreign quarantine file is intact");
      assert.equal(await bytes(relative), undefined);
      await clearLeftovers();
      record("quarantine Q1 name taken before recovery create", true, "not overwritten");
    }
    {
      await freshReceipt();
      const relative = `Allowed/Q1-publish-${++sequence}.md`;
      const idempotencyKey = key("q1-publish");
      const holder = await pausing("publish_before_clear");
      try {
        const planned = await plan(holder, "create", relative, idempotencyKey);
        let foreignName;
        const result = await paused(holder, "create", planned.body, idempotencyKey, "publish_before_clear", async () => {
          foreignName = quarantineOf(stageNameOf(relative));
          await writeFile(path.join(vault, foreignName), foreign);
        });
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.equal(result.body.refusal?.reasonCode, "publication_private_cleanup_pending", JSON.stringify(result.body));
        assert.equal((await bytes(foreignName)).toString(), foreign, "Q1: the foreign quarantine file is intact");
        assert.equal((await lstat(path.join(vault, relative))).nlink, 2);
        await rm(path.join(vault, foreignName));
        const retry = await server();
        try { assert.equal((await status(retry, "create", planned.body)).body.outcome, "committed"); }
        finally { await retry.close(); }
        assert.equal((await lstat(path.join(vault, relative))).nlink, 1);
        record("quarantine Q1 name taken on the publishing path create", true, "not overwritten");
      } finally { await holder.close(); }
    }
    // V6g: a publication in a folder whose quarantine path passes 260
    // characters. Windows needs namespaced paths for the native rename and the
    // removal hold. The note ends committed, with one link, and stays editable.
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      await freshReceipt();
      const top = path.join(vault, "Allowed", "D".repeat(100));
      const deep = `Allowed/${"D".repeat(100)}/${"E".repeat(100)}`;
      await mkdir(path.join(vault, deep), { recursive: true });
      const relative = `${deep}/V6g-${++sequence}.md`;
      if (kind === "replace") await writeFile(path.join(vault, relative), original);
      assert.ok(path.join(vault, deep, ".optimike-00000000-0000-0000-0000-000000000000.quarantine").length > 260, "V6g: long path expected");
      const live = await server();
      try {
        const idempotencyKey = key("v6g");
        const planned = await plan(live, kind, relative, idempotencyKey);
        assert.ok(!planned.error, "V6g " + JSON.stringify(planned.body));
        const result = await apply(live, kind, planned.body, idempotencyKey);
        assert.equal(result.body.outcome, "committed", "V6g " + kind + " " + JSON.stringify(result.body));
        assert.equal((await lstat(path.join(vault, relative))).nlink, 1, "V6g: the note keeps a single link");
        assert.deepEqual(await stages(), [], "V6g: no stage or quarantine left");
        const edit = key("v6g-edit");
        const search = kind === "create" ? "New note." : "Changed body.";
        const next = await call(live, "obsidian_text_patch_plan", { path: relative, idempotencyKey: edit,
          operations: [{ op: "replace_literal", search, replacement: "Edited later." }] });
        if (replaceable) {
          assert.ok(!next.error, JSON.stringify(next.body));
          const applied = await call(live, "obsidian_text_patch_apply", { planRef: next.body.planRef, idempotencyKey: edit });
          assert.equal(applied.body.outcome, "committed", "V6g: a later edit is applied " + JSON.stringify(applied.body));
        } else assert.equal(next.body.error?.details?.reasonCode, "headless_publication_create_only");
      } finally { await live.close(); }
      await rm(top, { recursive: true, force: true });
      record("quarantine V6g quarantine path over 260 characters " + kind, true, "committed, one link, editable");
    }
    // V6d: in the checked fallback, a foreign file renamed onto the quarantine
    // name between the link and the check. Only our own link may be undone.
    {
      await freshReceipt();
      const relative = `Allowed/V6d-${++sequence}.md`;
      const idempotencyKey = key("v6d");
      const holder = await pausing("move_after_link", { OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME: "1" });
      try {
        const planned = await plan(holder, "create", relative, idempotencyKey);
        let stageName;
        const result = await paused(holder, "create", planned.body, idempotencyKey, "move_after_link", async () => {
          stageName = stageNameOf(relative);
          await renameOnto(quarantineOf(stageName), foreign);
        });
        assert.notEqual(result.body.outcome, "committed", "V6d " + JSON.stringify(result.body));
        assert.equal(result.body.refusal?.reasonCode, "publication_private_cleanup_pending", "V6d " + JSON.stringify(result.body));
        const blocker = quarantineOf(stageName);
        assert.equal((await bytes(blocker))?.toString(), foreign, "V6d: the foreign file keeps the quarantine name");
        await rm(path.join(vault, blocker));
        const retry = await server();
        try { assert.equal((await status(retry, "create", planned.body)).body.outcome, "committed"); }
        finally { await retry.close(); }
        record("quarantine V6d foreign file renamed onto the quarantine name in the fallback create", true, "kept, not committed");
      } finally { await holder.close(); }
    }
    // V6b: a foreign file renamed onto the quarantine name after the last
    // asynchronous check, just before the removal. Windows holds the name, so
    // the rename itself is refused; elsewhere the last synchronous identity
    // check sees it. Either way the foreign file survives.
    {
      await freshReceipt();
      const relative = `Allowed/V6b-${++sequence}.md`;
      const idempotencyKey = key("v6b");
      const holder = await pausing("remove_before_unlink");
      try {
        const planned = await plan(holder, "create", relative, idempotencyKey);
        let renamed = false, quarantine;
        const result = await paused(holder, "create", planned.body, idempotencyKey, "remove_before_unlink", async () => {
          quarantine = quarantineOf(stageNameOf(relative));
          try { await renameOnto(quarantine, foreign); renamed = true; } catch { /* The name is held. */ }
        });
        assert.equal(renamed, process.platform !== "win32", "V6b: the rename onto a held name is refused on Windows only");
        if (renamed) {
          assert.notEqual(result.body.outcome, "committed", "V6b " + JSON.stringify(result.body));
          assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", "V6b " + JSON.stringify(result.body));
        } else assert.equal(result.body.outcome, "committed", "V6b " + JSON.stringify(result.body));
        const survivors = renamed ? await holding(foreign) : [quarantine + ".foreign"];
        assert.equal(survivors.length, 1, "V6b: the foreign file survives");
        assert.equal((await bytes(survivors[0])).toString(), foreign);
        await rm(path.join(vault, survivors[0]));
        await clearLeftovers();
        record("quarantine V6b foreign file renamed onto the quarantine name before the removal create", true,
          renamed ? "kept, not committed" : "rename refused, committed");
      } finally { await holder.close(); }
    }
    // V6c: the same race without any pause point. A watcher renames a foreign
    // file onto the quarantine name after a short spin, from 0 to 1000 us.
    // Windows holds the name: nothing may be lost. Linux has no call that
    // unlinks a name only if it still designates a file: a rename landing
    // between the last synchronous check and the unlink is the documented
    // window left. It is counted. The creation stops before publishing here,
    // so W1 and LIVE below check the same race on publications that complete.
    {
      let lost = 0, seen = 0, fired = 0, lostCommitted = 0;
      for (let trial = 0; trial < raceTrials; trial++) {
        const content = foreign + "V6c " + trial + "\n";
        const spin = [0, 100, 300, 600, 1000][trial % 5];
        const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
        let watcher;
        const { body } = await stopAndResume("create", "stage_written", `V6c-${trial}`, async relative => {
          const stageDir = path.dirname(path.join(vault, stageNameOf(relative)));
          await writeFile(spare, content);
          let done = false;
          watcher = watch(stageDir, (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
            seen++;
            const end = process.hrtime.bigint() + BigInt(spin * 1000);
            while (process.hrtime.bigint() < end) { /* spin */ }
            try { renameSync(spare, path.join(stageDir, String(name))); fired++; } catch { /* Held or gone: nothing renamed. */ }
          });
        });
        watcher.close();
        if (!(await holding(content)).length) {
          lost++;
          if (body.outcome === "committed") lostCommitted++;
        }
        await rm(spare, { force: true });
        await clearLeftovers();
      }
      assert.ok(seen > 0, "V6c: watcher saw no quarantine name in the private stage directory");
      if (process.platform !== "win32") assert.ok(fired > 0, "V6c: no rename fired onto the private quarantine name");
      assert.equal(lostCommitted, 0, `V6c: a lost foreign file was reported committed (${lostCommitted})`);
      if (process.platform === "win32") assert.equal(lost, 0, `V6c: foreign files lost ${lost}/${raceTrials} (renames fired ${fired})`);
      record("quarantine V6c watcher race onto the quarantine name create", true,
        `${lost}/${raceTrials} lost${lost ? " (Linux residual window, never committed)" : ""}, ${fired} renames fired`);
    }
    const nativeWriterPlatform = process.platform === "linux" || process.platform === "win32";
    if (!nativeWriterPlatform) {
      assert.equal(removalWriterDetection(vault).reason, "platform_without_leases");
      console.log("NOT COVERED Q10, Q10b and V7w — the platform has no writer lease or exclusive deletion handle");
    }
    // Q10: a writer that already holds the stage open appends as soon as the
    // quarantine name appears, after a short spin. Its bytes are never removed.
    if (nativeWriterPlatform) {
      let lost = 0, seen = 0, wrote = 0;
      for (let trial = 0; trial < raceTrials; trial++) {
        const late = `Late append from an open handle ${trial}.\n`;
        const spin = [0, 50, 200, 1000][trial % 4];
        let fd, watcher, done = false;
        const { body } = await stopAndResume("create", "stage_written", `Q10-${trial}`, async relative => {
          const stagePath = path.join(vault, stageNameOf(relative));
          fd = openSync(stagePath, "a");
          watcher = watch(path.dirname(stagePath), (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
            seen++;
            const end = process.hrtime.bigint() + BigInt(spin * 1000);
            while (process.hrtime.bigint() < end) { /* spin */ }
            try { writeSync(fd, late); wrote++; } catch { /* Closed. */ }
          });
        });
        watcher.close();
        if (!done) { writeSync(fd, late); wrote++; }
        closeSync(fd);
        assert.notEqual(body.outcome, "committed", "Q10 " + JSON.stringify(body));
        if (!(await holding(late)).length) lost++;
        await clearLeftovers();
      }
      assert.ok(seen > 0, "Q10: watcher saw no quarantine name in the private stage directory");
      assert.equal(lost, 0, `Q10: appends lost ${lost}/${raceTrials} (written ${wrote})`);
      record("quarantine Q10 writer holding the stage open create", true, `0/${raceTrials} lost`);
    }
    // Q10b: the same writer, without timing luck. It holds the stage open and
    // writes only if the removal reaches its last step, after every check. The
    // hold (Windows) or the read lease (Linux) must keep the file before that.
    if (nativeWriterPlatform) {
      await freshReceipt();
      const relative = `Allowed/Q10b-${++sequence}.md`;
      const idempotencyKey = key("q10b");
      const holder = await pausing("stage_written");
      const planned = await plan(holder, "create", relative, idempotencyKey);
      const pending = apply(holder, "create", planned.body, idempotencyKey).catch(() => undefined);
      const worker = Number(await waitFor(holder.marker));
      kill(holder.pid);
      kill(worker);
      await Promise.all([gone(holder.pid), gone(worker), pending]);
      started.delete(holder.pid);
      const fd = openSync(path.join(vault, stageNameOf(relative)), "a");
      const late = "Late append after the last check.\n";
      const resumed = await pausing("remove_before_unlink");
      let reached = false, body;
      try {
        const first = status(resumed, "create", planned.body);
        const step = await Promise.race([first.then(() => "settled"), waitFor(resumed.marker, 30_000).then(() => "paused", () => "settled")]);
        if (step === "paused") {
          reached = true;
          writeSync(fd, late);
          await rm(resumed.marker, { force: true });
        }
        await first;
        body = await settled(resumed, "create", planned.body);
      } finally { await resumed.close(); }
      if (!reached) writeSync(fd, late);
      closeSync(fd);
      assert.equal(reached, false, "Q10b: the removal never reaches its last step while a writer holds the file");
      assert.notEqual(body.outcome, "committed", "Q10b " + JSON.stringify(body));
      assert.ok((await holding(late)).length, "Q10b: the writer's bytes survive");
      await clearLeftovers();
      record("quarantine Q10b writer holding the stage open, kept before the last step create", true, "kept, not committed");
    }
    /** Stop the server and its worker at a point; return what a later status needs. */
    const stopOnly = async (kind, point, label, folder = "Allowed") => {
      await freshReceipt();
      const relative = kind === "create" ? `${folder}/${label}-${++sequence}.md` : await newNote(label);
      const idempotencyKey = key(label);
      const holder = await pausing(point);
      const planned = await plan(holder, kind, relative, idempotencyKey);
      const pending = apply(holder, kind, planned.body, idempotencyKey).catch(() => undefined);
      const worker = Number(await waitFor(holder.marker));
      kill(holder.pid);
      kill(worker);
      await Promise.all([gone(holder.pid), gone(worker), pending]);
      started.delete(holder.pid);
      return { relative, planned: planned.body, stageName: stageNameOf(relative) };
    };
    // N5: an error during a recovery (here a folder made read-only) is not a
    // foreign file. The publication stays unsettled, and the next recovery
    // finishes it: committed, one link, nothing left.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const folder = `Allowed/N5-${++sequence}`;
      await mkdir(path.join(vault, folder));
      const { relative, planned, stageName } = await stopOnly("create", "publish_before_clear_quarantined", "N5", folder);
      const privateDir = path.resolve(vault, path.dirname(stageName));
      const originalMode = (await stat(privateDir)).mode & 0o777;
      let first, second;
      await chmod(privateDir, originalMode & ~0o222);
      try {
        const resumed = await server();
        try { first = await settled(resumed, "create", planned, 5_000); } finally { await resumed.close(); }
      } finally { await chmod(privateDir, originalMode); }
      assert.notEqual(first.outcome, "committed", "N5 first " + JSON.stringify(first));
      assert.notEqual(first.refusal?.reasonCode ?? first.reason, "displaced_external_change", "N5 first " + JSON.stringify(first));
      const resumed = await server();
      try { second = await settled(resumed, "create", planned); } finally { await resumed.close(); }
      assert.equal(second.outcome, "committed", "N5 second " + JSON.stringify(second));
      assert.equal((await lstat(path.join(vault, relative))).nlink, 1, "N5: the note keeps a single link");
      assert.deepEqual(await stages(), [], "N5: nothing left");
      await rm(path.join(vault, folder), { recursive: true, force: true });
      record("quarantine N5 error during a recovery, retried create", true, `${first.outcome}, then committed`);
    }
    // R1: a read-only stage file is ours all the same: removed, nothing left.
    {
      const { stageName, planned } = await stopOnly("create", "stage_written", "R1");
      await chmod(path.join(vault, stageName), 0o444);
      const resumed = await server();
      let body;
      try { body = await settled(resumed, "create", planned); } finally { await resumed.close(); }
      assert.equal(body.outcome, "failed", "R1 " + JSON.stringify(body));
      assert.equal(body.refusal?.reasonCode ?? body.reason, "publication_unconfirmed", "R1 " + JSON.stringify(body));
      assert.deepEqual(await stages(), [], "R1: the read-only stage is removed");
      record("quarantine R1 read-only stage removed create", true, "removed, nothing left");
    }
    // V7m: deterministic guard on the last step. A test seam queues a rename of
    // a foreign file onto the removed name right after the last check. With the
    // check and the removal back to back, it lands after the removal and the
    // foreign file survives; an `await` slipped between them would remove it.
    {
      await freshReceipt();
      const content = "Foreign file renamed by a microtask.\n";
      const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
      await writeFile(spare, content);
      const relative = `Allowed/V7m-${++sequence}.md`;
      const idempotencyKey = key("v7m");
      const live = await server({ OPTIMIKE_TEST_HEADLESS_RENAME_ONTO_REMOVED: spare });
      let result;
      try {
        const planned = await plan(live, "create", relative, idempotencyKey);
        result = await apply(live, "create", planned.body, idempotencyKey);
      } finally { await live.close(); }
      assert.equal(result.body.outcome, "committed", "V7m " + JSON.stringify(result.body));
      assert.equal((await holding(content)).length, 1, "V7m: the foreign file survives the removal");
      await rm(spare, { force: true });
      await clearLeftovers();
      record("quarantine V7m rename queued right after the last check create", true, "foreign file survives");
    }
    // V7w: a process opens the quarantined file for writing while the removal
    // runs. Windows refuses the open; on Linux the open waits on the lease and
    // the last step keeps the file. Its bytes are never lost.
    if (nativeWriterPlatform) {
      const { planned, stageName } = await stopOnly("create", "stage_written", "V7w");
      const late = "Bytes written by a late opener.\n";
      const resumed = await pausing("remove_before_unlink");
      let body, wrote = false;
      try {
        const first = status(resumed, "create", planned);
        await waitFor(resumed.marker);
        const opening = open(path.join(vault, quarantineOf(stageName)), "a").then(handle => handle, () => undefined);
        await delay(300);
        await rm(resumed.marker, { force: true });
        await first;
        const handle = await opening;
        if (handle) { await handle.write(late); await handle.close(); wrote = true; }
        body = await settled(resumed, "create", planned);
      } finally { await resumed.close(); }
      assert.notEqual(body.outcome, "committed", "V7w " + JSON.stringify(body));
      if (wrote) assert.equal((await holding(late)).length, 1, "V7w: the late writer's bytes survive");
      await clearLeftovers();
      record("quarantine V7w writer opening during the removal create", true, wrote ? "bytes kept, not committed" : "open refused");
    }
    // V7p: the same on the publishing path of a replacement, while the
    // displaced original is removed. Never committed with the bytes lost.
    if (replaceable) {
      await freshReceipt();
      const relative = await newNote("V7p");
      const idempotencyKey = key("v7p");
      const late = "Bytes appended to the displaced original.\n";
      const holder = await pausing("remove_before_unlink");
      let result, opening;
      try {
        const planned = await plan(holder, "replace", relative, idempotencyKey);
        result = await paused(holder, "replace", planned.body, idempotencyKey, "remove_before_unlink", async () => {
          opening = open(path.join(vault, quarantineOf(stageNameOf(relative))), "a").then(handle => handle, () => undefined);
          await delay(300);
        });
      } finally { await holder.close(); }
      const handle = await opening;
      if (handle) { await handle.write(late); await handle.close(); }
      assert.ok(handle, "V7p: the open completes once the removal lets go");
      assert.notEqual(result.body.outcome, "committed", "V7p " + JSON.stringify(result.body));
      assert.equal((await holding(late)).length, 1, "V7p: the late writer's bytes survive");
      await clearLeftovers();
      record("quarantine V7p writer opening during the removal on the publishing path replace", true, "bytes kept, not committed");
    }
    // W1: a foreign file renamed onto the quarantine name inside the last step,
    // between the last identity check and the removal, on a publication that
    // completes. A test seam renames it there, as a racing process could.
    // Windows holds the name and refuses the rename: committed, nothing lost.
    // On Linux the unlink removes the foreign file; the folder watch sees the
    // rename, so the publication is never committed and names the reason.
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      await freshReceipt();
      const content = `Foreign file renamed in the removal window ${kind}.\n`;
      const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
      await writeFile(spare, content);
      const relative = kind === "create" ? `Allowed/W1-${++sequence}.md` : await newNote("W1");
      const idempotencyKey = key("w1");
      const live = await server({ OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare });
      let result;
      try {
        const planned = await plan(live, kind, relative, idempotencyKey);
        result = await apply(live, kind, planned.body, idempotencyKey);
      } finally { await live.close(); }
      const survivors = (await holding(content)).length;
      if (process.platform === "win32") {
        assert.equal(result.body.outcome, "committed", "W1 " + kind + " " + JSON.stringify(result.body));
        assert.equal(survivors, 1, "W1: the rename onto a held name is refused and the foreign file survives");
      } else if (raceDetection.available) {
        assert.notEqual(result.body.outcome, "committed", "W1 " + kind + " " + JSON.stringify(result.body));
        assert.equal(result.body.refusal?.reasonCode, "removal_raced_external_change", "W1 " + kind + " " + JSON.stringify(result.body));
        assert.equal(result.body.refusal?.mutationMayHaveApplied, true, "W1 " + kind);
      } else if (!survivors) {
        assert.notEqual(result.body.outcome, "committed", "W1 without race detection " + kind + " " + JSON.stringify(result.body));
      }
      await rm(spare, { force: true });
      await clearLeftovers();
      record("quarantine W1 rename inside the removal window " + kind, true,
        `${result.body.outcome}/${result.body.refusal?.reasonCode ?? ""}, foreign ${survivors ? "kept" : "removed"}`);
    }
    // LIVE: the V6c watcher race on a publication that completes in the same
    // apply. Whatever the timing, a lost foreign file is never committed;
    // Windows loses nothing.
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      let lost = 0, seen = 0, fired = 0, lostCommitted = 0, committed = 0;
      const watchDir = kind === "create" ? privateStageDir() : path.join(vault, "Allowed");
      const live = await server();
      try {
        for (let trial = 0; trial < raceTrials; trial++) {
          await freshReceipt();
          const content = `Foreign live ${kind} ${trial}\n`;
          // Microseconds before the rename: the later ones land inside the last step on a loaded host.
          const spin = [0, 300, 1600, 2000, 2500][trial % 5];
          const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
          await writeFile(spare, content);
          const relative = kind === "create" ? `Allowed/L-${++sequence}.md` : await newNote("L");
          const idempotencyKey = key("live");
          const planned = await plan(live, kind, relative, idempotencyKey);
          let done = false;
          const watcher = watch(watchDir, (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
            seen++;
            const end = process.hrtime.bigint() + BigInt(spin * 1000);
            while (process.hrtime.bigint() < end) { /* spin */ }
            try { renameSync(spare, path.join(watchDir, String(name))); fired++; } catch { /* Held or gone. */ }
          });
          const result = await apply(live, kind, planned.body, idempotencyKey);
          watcher.close();
          if (result.body.outcome === "committed") committed++;
          if (!(await holding(content)).length) {
            lost++;
            if (result.body.outcome === "committed") lostCommitted++;
          }
          await rm(spare, { force: true });
          await clearLeftovers();
        }
      } finally { await live.close(); }
      assert.ok(seen > 0, `LIVE ${kind}: watcher saw no quarantine name in the stage directory`);
      if (process.platform !== "win32") assert.ok(fired > 0, `LIVE ${kind}: no rename fired onto the quarantine name`);
      if (process.platform === "win32" || raceDetection.available) {
        assert.equal(lostCommitted, 0, `LIVE ${kind}: a lost foreign file was reported committed (${lostCommitted}/${lost} lost)`);
      }
      if (process.platform === "win32") assert.equal(lost, 0, `LIVE ${kind}: foreign files lost ${lost}/${raceTrials}`);
      record("quarantine LIVE watcher race on a completing publication " + kind, true,
        `${raceTrials} trials, ${lost} lost, ${lostCommitted} lost and committed, ${committed} committed, ${fired} renames fired`);
    }
    /** A fault seam that fires once, at the first pass through `step` (see faultAt). */
    const faultOnce = (step, code) => {
      const marker = path.join(scratch, `fault-${++sequence}`);
      writeFileSync(marker, "1");
      return { OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: `${step}:${code}:${marker}`, marker };
    };
    const spareHolding = async content => {
      const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
      await writeFile(spare, content);
      return spare;
    };
    // C1: checked fallback move (no native rename). The removal of the old name
    // meets an error, so the move undoes its link; a foreign file is renamed
    // onto the new (quarantine) name inside that undo. The undo is a removal
    // like any other: its race must not be dropped. Never committed with the
    // foreign file lost; Linux reports the race, Windows holds the name.
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      await freshReceipt();
      const content = `Foreign file renamed during the fallback undo ${kind}.\n`;
      const spare = await spareHolding(content);
      const relative = kind === "create" ? `Allowed/C1-${++sequence}.md` : await newNote("C1");
      const idempotencyKey = key("c1");
      const fault = faultOnce("last", "EBUSY");
      const live = await server({ OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME: "1", OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare,
        OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: fault.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT });
      let first, final;
      try {
        const planned = await plan(live, kind, relative, idempotencyKey);
        first = (await apply(live, kind, planned.body, idempotencyKey)).body;
        final = await settled(live, kind, planned.body);
      } finally { await live.close(); }
      const survivors = (await holding(content)).length;
      assert.ok(!existsSync(fault.marker), "C1: the fault fired");
      assert.ok(survivors || final.outcome !== "committed", "C1 " + kind + ": a lost foreign file reported committed " + JSON.stringify(final));
      if (process.platform === "win32") {
        assert.equal(survivors, 1, "C1: the rename onto a held name is refused");
      } else {
        assert.equal(first.outcome, "failed", "C1 " + kind + " " + JSON.stringify(first));
        assert.equal(first.refusal?.reasonCode, "removal_raced_external_change", "C1 " + kind + " " + JSON.stringify(first));
        assert.equal(first.refusal?.mutationMayHaveApplied, true, "C1 " + kind);
        assert.equal(final.outcome, "failed", "C1 " + kind + " final " + JSON.stringify(final));
      }
      await rm(spare, { force: true });
      await clearLeftovers();
      record("quarantine C1 race during the fallback undo after an error " + kind, true,
        `${first.outcome}/${first.refusal?.reasonCode ?? ""}, then ${final.outcome}, foreign ${survivors ? "kept" : "removed"}`);
    }
    // C1b: a crash during the fallback move leaves both private stage and
    // private quarantine linked to the note; status recovery hits a race while
    // removing the duplicate quarantine link. The remaining private link must
    // never cause settle() to drop the race and let a later status commit.
    {
      await freshReceipt();
      const content = "Foreign file renamed during linked recovery create.\n";
      const spare = await spareHolding(content);
      const relative = `Allowed/C1b-${++sequence}.md`;
      const idempotencyKey = key("c1b");
      const holder = await pausing("move_after_link", { OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME: "1" });
      const planned = (await plan(holder, "create", relative, idempotencyKey)).body;
      const pending = apply(holder, "create", planned, idempotencyKey).catch(() => undefined);
      const worker = Number(await waitFor(holder.marker));
      kill(holder.pid);
      kill(worker);
      await Promise.all([gone(holder.pid), gone(worker), pending]);
      started.delete(holder.pid);
      const resumed = await server({ OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare });
      let first, final;
      try {
        first = (await status(resumed, "create", planned)).body;
        final = await settled(resumed, "create", planned);
      } finally { await resumed.close(); }
      const survivors = (await holding(content)).length;
      assert.ok(survivors || final.outcome !== "committed", "C1b create: a lost foreign file reported committed " + JSON.stringify(final));
      if (process.platform === "win32") {
        assert.equal(survivors, 1, "C1b: the rename onto a held name is refused");
        assert.equal(final.outcome, "committed", "C1b " + JSON.stringify(final));
      } else {
        assert.equal(first.outcome, "failed", "C1b " + JSON.stringify(first));
        assert.equal(first.refusal?.reasonCode, "removal_raced_external_change", "C1b " + JSON.stringify(first));
        assert.equal(first.refusal?.mutationMayHaveApplied, true, "C1b");
        assert.equal(final.outcome, "failed", "C1b final " + JSON.stringify(final));
      }
      await rm(spare, { force: true });
      await clearLeftovers();
      record("quarantine C1b race removing duplicate private link on recovery create", true,
        `${first.outcome}/${first.refusal?.reasonCode ?? ""}, then ${final.outcome}, foreign ${survivors ? "kept" : "removed"}`);
    }
    // DA: private cleanup inside directoryAlert obeys the single removal
    // classification — a race reports removal_raced_external_change (never
    // swallowed) and a transient error reports headless_transient_filesystem_error
    // until status cleans up on retry.
    for (const variant of ["race", "error"]) {
      await freshReceipt();
      const dir = `Allowed/DA-${variant}-${++sequence}`;
      const moved = `Moved-DA-${variant}-${sequence}`;
      await mkdir(path.join(vault, dir));
      const relative = `${dir}/Note.md`;
      const idempotencyKey = key(`da-${variant}`);
      const content = `Foreign file renamed during directoryAlert cleanup ${variant}.\n`;
      const spare = variant === "race" ? await spareHolding(content) : undefined;
      const fault = variant === "error" ? faultOnce("last", "EIO") : undefined;
      const holder = await pausing("after_exchange", variant === "race"
        ? { OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare }
        : { OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: fault.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT });
      let first, final;
      try {
        const planned = (await plan(holder, "create", relative, idempotencyKey)).body;
        first = (await paused(holder, "create", planned, idempotencyKey, "after_exchange",
          () => rename(path.join(vault, dir), path.join(vault, moved)))).body;
        final = await settled(holder, "create", planned);
      } finally { await holder.close(); }
      if (variant === "race") {
        const survivors = (await holding(content)).length;
        if (process.platform === "win32") {
          assert.equal(survivors, 1, "DA race: the rename onto a held name is refused");
          assert.equal(first.refusal?.reasonCode, "publication_outside_scope_content_unverified", "DA race " + JSON.stringify(first));
        } else {
          assert.equal(first.outcome, "failed", "DA race " + JSON.stringify(first));
          assert.equal(first.refusal?.reasonCode, "removal_raced_external_change", "DA race " + JSON.stringify(first));
          assert.equal(first.refusal?.mutationMayHaveApplied, true, "DA race");
          assert.equal(final.outcome, "failed", "DA race final " + JSON.stringify(final));
          assert.equal(final.refusal?.reasonCode, "removal_raced_external_change", "DA race final " + JSON.stringify(final));
        }
        await rm(spare, { force: true });
      } else {
        assert.ok(!existsSync(fault.marker), "DA error: the fault fired");
        assert.equal(first.outcome, "outcome_unknown", "DA error " + JSON.stringify(first));
        assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "DA error " + JSON.stringify(first));
        assert.equal(first.refusal?.retryable, true, "DA error");
        assert.equal(final.outcome, "failed", "DA error final " + JSON.stringify(final));
        assert.equal(final.refusal?.reasonCode, "publication_outside_scope_content_unverified", "DA error final " + JSON.stringify(final));
        assert.equal(final.refusal?.observedVaultPath?.split(path.sep).join("/"), `${moved}/Note.md`, "DA error observed path");
        assert.equal((await lstat(path.join(vault, moved, "Note.md"))).nlink, 1, "DA error: private link removed on retry");
        assert.deepEqual(await stages(), [], "DA error: nothing left after retry");
      }
      await rm(path.join(vault, moved), { recursive: true, force: true });
      await clearLeftovers();
      record("quarantine DA directoryAlert private cleanup meets " + (variant === "race" ? "a race" : "an error") + " create", true,
        `${first.outcome}/${first.refusal?.reasonCode ?? ""}, then ${final.outcome}/${final.refusal?.reasonCode ?? ""}`);
    }
    // R2: a publication left open by an error at the last check, then a race
    // during the status recovery. Never committed with the foreign file lost.
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      await freshReceipt();
      const content = `Foreign file renamed during the recovery ${kind}.\n`;
      const spare = await spareHolding(content);
      const relative = kind === "create" ? `Allowed/R2-${++sequence}.md` : await newNote("R2");
      const idempotencyKey = key("r2");
      const fault = faultOnce("last", "EIO");
      const first = await server({ OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: fault.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT });
      let planned, applied, final;
      try {
        planned = (await plan(first, kind, relative, idempotencyKey)).body;
        applied = (await apply(first, kind, planned, idempotencyKey)).body;
      } finally { await first.close(); }
      assert.equal(applied.outcome, "outcome_unknown", "R2 " + kind + " " + JSON.stringify(applied));
      assert.equal(applied.refusal?.reasonCode, "headless_transient_filesystem_error", "R2 " + kind + " " + JSON.stringify(applied));
      const resumed = await server({ OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare });
      try { final = await settled(resumed, kind, planned); } finally { await resumed.close(); }
      const survivors = (await holding(content)).length;
      if (process.platform === "win32") {
        assert.equal(final.outcome, "committed", "R2 " + kind + " " + JSON.stringify(final));
        assert.equal(survivors, 1, "R2: the rename onto a held name is refused");
      } else {
        assert.equal(final.outcome, "failed", "R2 " + kind + " " + JSON.stringify(final));
        assert.equal(final.refusal?.reasonCode, "removal_raced_external_change", "R2 " + kind + " " + JSON.stringify(final));
        assert.equal(final.refusal?.mutationMayHaveApplied, true, "R2 " + kind);
      }
      await rm(spare, { force: true });
      await clearLeftovers();
      record("quarantine R2 race during the status recovery " + kind, true, `${final.outcome}/${final.refusal?.reasonCode ?? ""}`);
    }
    // R3: the same race when status moves a file that is not ours back from
    // quarantine through the checked fallback, which removes the quarantine name.
    if (replaceable && process.platform !== "win32") {
      const content = "Foreign file renamed during the move back.\n";
      const spare = await spareHolding(content);
      const { planned, stageName } = await stopOnly("replace", "publish_before_clear_quarantined", "R3");
      const quarantine = quarantineOf(stageName);
      // The displaced original changes in place: same file, other bytes, so it is not removed.
      await writeFile(path.join(vault, quarantine), foreign, { flag: "a" });
      const resumed = await server({ OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME: "1", OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare });
      let final;
      try { final = await settled(resumed, "replace", planned); } finally { await resumed.close(); }
      assert.equal(final.outcome, "failed", "R3 " + JSON.stringify(final));
      assert.equal(final.refusal?.reasonCode, "removal_raced_external_change", "R3 " + JSON.stringify(final));
      assert.ok((await bytes(stageName)).toString().endsWith(foreign), "R3: the changed original is back under its name");
      await rm(spare, { force: true });
      await clearLeftovers();
      record("quarantine R3 race while moving a kept file back from quarantine replace", true, `${final.outcome}/${final.refusal?.reasonCode}`);
    }
    // D1: the folder watch reports a dropped event queue as a race. The unlink
    // event is queued first, then the queue overflows: events after it, such as
    // a rename onto the name, may be lost, so the removal is never `removed`.
    if (process.platform === "linux") {
      const { nativeRemovalWatch } = await import(pathToFileURL(path.join(repository, "dist/services/operations/filesystemAtomicExchange.js")).href);
      const watchFor = nativeRemovalWatch?.();
      const limit = Number((await readFile("/proc/sys/fs/inotify/max_queued_events", "utf8").catch(() => "0")).trim());
      if (watchFor && limit > 0 && limit <= 1_000_000) {
        const folder = path.join(scratch, `overflow-${++sequence}`);
        await mkdir(folder);
        const name = ".optimike-00000000-0000-0000-0000-000000000000.quarantine";
        writeFileSync(path.join(folder, name), "ours");
        const watched = watchFor(folder);
        let removedOnly;
        try {
          unlinkSync(path.join(folder, name));
          // Each file adds a creation and a deletion event: enough to pass the queue limit.
          for (let index = 0; index <= limit / 2 + 16; index++) {
            const filler = path.join(folder, `f${index}`);
            closeSync(openSync(filler, "w"));
            unlinkSync(filler);
          }
          removedOnly = watched.removedOnly(name);
        } finally { watched.close(); }
        await rm(folder, { recursive: true, force: true });
        assert.equal(removedOnly, false, "D1: an overflowed queue must count as a race");
        record("quarantine D1 overflowed watch queue counts as a race", true, `queue limit ${limit}`);
      } else record("quarantine D1 overflowed watch queue counts as a race", true, "skipped: no watch or queue limit");
    }
    // P1: an error before the exchange (the note changes at the last admission).
    // The stage removal then meets (a) an error: the publication stays open,
    // named, and status removes the stage and settles it as not published;
    // (b) a race: a foreign file may be lost, so never a plain conflict.
    for (const variant of ["error", "race"]) {
      if (variant === "race" && (process.platform === "win32" || !raceDetection.available)) continue;
      const kind = replaceable ? "replace" : "create";
      await freshReceipt();
      const content = `Foreign file renamed onto the stage quarantine ${variant}.\n`;
      const spare = await spareHolding(content);
      const relative = kind === "create" ? `Allowed/P1-${++sequence}.md` : await newNote("P1");
      const idempotencyKey = key("p1");
      const fault = faultOnce("last", "EIO");
      const holder = await pausing("after_stage", variant === "error"
        ? { OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: fault.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT }
        : { OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare });
      let first, final, leftAfterApply;
      try {
        const planned = await plan(holder, kind, relative, idempotencyKey);
        first = (await paused(holder, kind, planned.body, idempotencyKey, "after_stage",
          () => writeFile(path.join(vault, relative), kind === "create" ? "Another writer.\n" : original + "External edit.\n"))).body;
        leftAfterApply = await stages();
        final = await settled(holder, kind, planned.body);
      } finally { await holder.close(); }
      if (variant === "error") {
        assert.equal(first.outcome, "outcome_unknown", "P1 error " + JSON.stringify(first));
        assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "P1 error " + JSON.stringify(first));
        assert.equal(first.refusal?.retryable, true, "P1 error " + JSON.stringify(first));
        assert.equal(final.outcome, "conflict", "P1 error final " + JSON.stringify(final));
        assert.equal(final.refusal?.reasonCode, kind === "create" ? "headless_create_target_exists" : "headless_markdown_plan_changed",
          "P1 error final " + JSON.stringify(final));
        assert.equal(final.refusal?.mutationMayHaveApplied, false, "P1 error final " + JSON.stringify(final));
        assert.deepEqual(intents(relative).map(item => item.state), ["not_published"]);
      } else {
        assert.equal(first.outcome, "failed", "P1 race " + JSON.stringify(first));
        assert.equal(first.refusal?.reasonCode, "removal_raced_external_change", "P1 race " + JSON.stringify(first));
        assert.equal(first.refusal?.mutationMayHaveApplied, true, "P1 race " + JSON.stringify(first));
        assert.equal(final.outcome, "failed", "P1 race final " + JSON.stringify(final));
      }
      assert.deepEqual(await stages(), [], "P1 " + variant + ": nothing left after status");
      await rm(spare, { force: true });
      await rm(fault.marker, { force: true });
      await clearLeftovers();
      record("quarantine P1 stage removal before the exchange meets " + (variant === "error" ? "an error" : "a race") + " " + kind, true,
        `${first.outcome}/${first.refusal?.reasonCode}, then ${final.outcome}/${final.refusal?.reasonCode}, left after apply ${leftAfterApply.length}`);
    }
    // P2: a writer replaces the note between the last check and the exchange;
    // the rollback then meets an error removing our staged file. The
    // publication stays open, and status removes the file: nothing left.
    if (replaceable) {
      await freshReceipt();
      const relative = await newNote("P2");
      const idempotencyKey = key("p2");
      const fault = faultOnce("last", "EIO");
      const holder = await pausing("before_exchange", { OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: fault.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT });
      const writer = "Writer bytes before the exchange.\n";
      let first, final;
      try {
        const planned = await plan(holder, "replace", relative, idempotencyKey);
        first = (await paused(holder, "replace", planned.body, idempotencyKey, "before_exchange", () => replaceFile(relative, writer))).body;
        final = await settled(holder, "replace", planned.body);
      } finally { await holder.close(); }
      assert.ok(!existsSync(fault.marker), "P2: the fault fired");
      assert.equal(first.outcome, "outcome_unknown", "P2 " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "P2 " + JSON.stringify(first));
      assert.notEqual(final.outcome, "committed", "P2 final " + JSON.stringify(final));
      assert.equal(final.refusal?.mutationMayHaveApplied, true, "P2 final " + JSON.stringify(final));
      assert.equal((await bytes(relative)).toString(), writer, "P2: the writer's bytes are back in the note");
      assert.deepEqual(await stages(), [], "P2: nothing left after status");
      await clearLeftovers();
      record("quarantine P2 rollback meets an error removing the staged file replace", true,
        `${first.outcome}, then ${final.outcome}/${final.refusal?.reasonCode}`);
    }
    // N5b: N5 with the stop one step earlier: the stage still holds its name when
    // the recovery meets the read-only folder, so the error hits the move into
    // quarantine. It is an error, not a change: the publication stays open
    // with the reason named, and the next recovery finishes it.
    // Keep the directory private so the journal opens before the move fails.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const folder = `Allowed/N5b-${++sequence}`;
      await mkdir(path.join(vault, folder));
      const { relative, planned, stageName } = await stopOnly("create", "after_exchange", "N5b", folder);
      const privateDir = path.resolve(vault, path.dirname(stageName));
      const originalMode = (await stat(privateDir)).mode & 0o777;
      let first, second;
      await chmod(privateDir, originalMode & ~0o222);
      try {
        const resumed = await server();
        try { first = await settled(resumed, "create", planned, 5_000); } finally { await resumed.close(); }
      } finally { await chmod(privateDir, originalMode); }
      // outcome_unknown is a terminal phase of the contract that names status as its next action.
      assert.equal(first.nextAction, "status", "N5b first " + JSON.stringify(first));
      assert.equal(first.outcome, "outcome_unknown", "N5b first " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "N5b first " + JSON.stringify(first));
      const resumed = await server();
      try { second = await settled(resumed, "create", planned); } finally { await resumed.close(); }
      assert.equal(second.outcome, "committed", "N5b second " + JSON.stringify(second));
      assert.equal((await lstat(path.join(vault, relative))).nlink, 1, "N5b: the note keeps a single link");
      assert.deepEqual(await stages(), [], "N5b: nothing left");
      await rm(path.join(vault, folder), { recursive: true, force: true });
      record("quarantine N5b error moving the stage into quarantine during a recovery, retried create", true,
        `${first.outcome}/${first.refusal?.reasonCode}, then committed`);
    }
    // N5c: the same read-only folder on the publishing path, paused just
    // before the move into quarantine: outcome_unknown named, then committed.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      await freshReceipt();
      const folder = `Allowed/N5c-${++sequence}`;
      await mkdir(path.join(vault, folder));
      const relative = `${folder}/N5c.md`;
      const idempotencyKey = key("n5c");
      const holder = await pausing("publish_before_clear");
      let result, later, privateDir, originalMode;
      try {
        const planned = await plan(holder, "create", relative, idempotencyKey);
        result = await paused(holder, "create", planned.body, idempotencyKey, "publish_before_clear",
          async () => {
            privateDir = path.resolve(vault, path.dirname(stageNameOf(relative)));
            originalMode = (await stat(privateDir)).mode & 0o777;
            await chmod(privateDir, originalMode & ~0o222);
          });
        await chmod(privateDir, originalMode);
        later = await settled(holder, "create", planned.body);
      } finally {
        if (privateDir && originalMode !== undefined) await chmod(privateDir, originalMode);
        await holder.close();
      }
      assert.equal(result.body.outcome, "outcome_unknown", "N5c apply " + JSON.stringify(result.body));
      assert.equal(result.body.refusal?.reasonCode, "headless_transient_filesystem_error", "N5c apply " + JSON.stringify(result.body));
      assert.equal(later.outcome, "committed", "N5c later " + JSON.stringify(later));
      assert.equal((await lstat(path.join(vault, relative))).nlink, 1, "N5c: the note keeps a single link");
      assert.deepEqual(await stages(), [], "N5c: nothing left");
      await rm(path.join(vault, folder), { recursive: true, force: true });
      record("quarantine N5c error moving into quarantine on the publishing path, retried create", true,
        `${result.body.outcome}/${result.body.refusal?.reasonCode}, then committed`);
    }
    if (replaceable) {
      // Q3b: a stop while the displaced original is in quarantine, nothing changed: committed, nothing left.
      {
        const { relative, row, body } = await stopAndResume("replace", "publish_before_clear_quarantined", "Q3b", async () => {});
        assert.equal(body.outcome, "committed", "Q3b " + JSON.stringify(body));
        assert.equal(await digestOf(relative), row.afterSha256);
        assert.deepEqual(await stages(), [], "Q3b: nothing left");
        record("quarantine Q3b stop during quarantine replace", true, "committed, nothing left");
      }
      // Q3d: the quarantined original holds another writer's bytes at the stop: reported, never committed.
      {
        let stageName;
        const { relative, row, body } = await stopAndResume("replace", "publish_before_clear_quarantined", "Q3d", async relative => {
          stageName = stageNameOf(relative);
          await writeFile(path.join(vault, quarantineOf(stageName)), foreign);
        });
        assert.notEqual(body.outcome, "committed", "Q3d " + JSON.stringify(body));
        assert.equal(body.refusal?.reasonCode, "displaced_external_change", "Q3d " + JSON.stringify(body));
        assert.equal((await bytes(stageName)).toString(), foreign, "Q3d: the other writer's bytes are back under the stage name");
        assert.equal(await digestOf(relative), row.afterSha256);
        await clearLeftovers();
        record("quarantine Q3d foreign bytes in quarantine replace", true, "reported, not committed");
      }
      // N7: the displaced original rewritten in place after the check: kept, never committed.
      await keptUnderStage("N7 displaced original rewritten", "replace", "after_exchange", "recovery_before_clear",
        ({ stageName }) => writeFile(path.join(vault, stageName), foreign), foreign, row => row.afterSha256);
      // The same race on the publishing path, before any crash.
      await freshReceipt();
      const relative = await newNote("N7-live");
      const idempotencyKey = key("n7-live");
      const holder = await pausing("publish_before_clear");
      try {
        const planned = await plan(holder, "replace", relative, idempotencyKey);
        const row = sealed(planned.body);
        let stageName;
        const result = await paused(holder, "replace", planned.body, idempotencyKey, "publish_before_clear", async () => {
          stageName = stageNameOf(relative);
          await writeFile(path.join(vault, stageName), foreign);
        });
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", JSON.stringify(result.body));
        assert.equal(result.body.refusal.mutationMayHaveApplied, true);
        assert.equal((await bytes(stageName)).toString(), foreign, "the rewritten original is kept");
        assert.equal(await digestOf(relative), row.afterSha256);
        await clearLeftovers();
        record("quarantine N7 on the publishing path replace", true, "kept, not committed");
      } finally { await holder.close(); }
    }
  }

  if (section("attribution")) {
    /** A foreign file is placed under the stage name (new inode) during the stop. */
    const foreignStage = async (kind, point, label, content) => {
      let stageName, placed;
      const { relative, body } = await stopAndResume(kind, point, label, async (relative, row) => {
        stageName = stageNameOf(relative);
        assert.ok(stageName, label + ": stage name recorded");
        placed = Buffer.from(typeof content === "function" ? content(row) : content);
        const target = path.join(vault, stageName);
        const aside = target + ".foreign";
        await writeFile(aside, placed);
        await rename(aside, target);
      });
      assert.equal(body.outcome, "failed", label + " " + JSON.stringify(body));
      assert.equal(await digestOf(relative), kind === "create" ? null : sha(original), label + ": note intact");
      assert.equal(body.refusal?.reasonCode, "displaced_external_change", label + " " + JSON.stringify(body));
      const kept = await bytes(stageName);
      assert.ok(kept && placed.equals(kept), label + ": foreign file kept byte for byte");
      await rm(path.join(vault, stageName));
      record("attribution " + label + " " + kind, true, "kept");
    };
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      const head = count => row => Buffer.from(row.nextContent).subarray(0, count);
      await foreignStage(kind, "stage_opened", "C1 one-byte prefix", head(1));
      await foreignStage(kind, "stage_opened", "C2 empty", "");
      await foreignStage(kind, "stage_opened", "C2b ten-byte prefix", head(10));
      await foreignStage(kind, "after_intent", "C3 prefix before any stage", head(3));
      await foreignStage(kind, "stage_created", "empty with recorded identity", "");
      if (kind === "replace") await foreignStage(kind, "after_stage", "C6 base copy", original);
      // Another writer, such as Sync, brings the sealed bytes: never attributed
      // to the MCP. Status does not read the note, so the bytes are not compared.
      {
        const { relative, row, body } = await stopAndResume(kind, "after_intent", "Independent", (relative, row) => replaceFile(relative, row.nextContent));
        assert.equal(body.outcome, "failed", JSON.stringify(body));
        assert.equal(body.refusal?.reasonCode, "aborted_external_change", JSON.stringify(body));
        assert.equal(await digestOf(relative), row.afterSha256);
        assert.deepEqual(intents(relative).map(item => [item.state, item.reason]), [["unconfirmed", "aborted_external_change"]]);
        assert.deepEqual(await stages(), []);
        record("attribution independent bytes " + kind, true, "unconfirmed, aborted_external_change");
      }
      // A foreign note after the exchange is never accepted.
      {
        const { relative, body } = await stopAndResume(kind, "after_exchange", "Foreign", relative => replaceFile(relative, "Foreign.\n"));
        assert.equal(body.outcome, "failed", JSON.stringify(body));
        assert.equal((await bytes(relative)).toString(), "Foreign.\n");
        assert.equal(body.refusal?.reasonCode, "aborted_external_change", JSON.stringify(body));
        assert.deepEqual(intents(relative).map(item => [item.state, item.reason]), [["unconfirmed", "aborted_external_change"]]);
        assert.deepEqual(await stages(), []);
        record("attribution foreign note " + kind, true, body.refusal?.reasonCode);
      }
      // A foreign file under the stage name is kept, byte for byte.
      {
        let stageName;
        const { relative, body } = await stopAndResume(kind, "stage_created", "ForeignStage", async relative => {
          stageName = stageNameOf(relative);
          await replaceFile(stageName, "Foreign stage.\n");
        });
        assert.equal(body.outcome, "failed", JSON.stringify(body));
        assert.equal(body.refusal?.reasonCode, "displaced_external_change", JSON.stringify(body));
        assert.equal((await bytes(stageName)).toString(), "Foreign stage.\n", "recovery must keep a foreign version");
        assert.equal(await digestOf(relative), kind === "create" ? null : sha(original));
        await rm(path.join(vault, stageName));
        record("attribution foreign stage " + kind, true, "kept");
      }
    }
  }

  if (section("workerkill")) {
    // Only the lock worker dies: the live server must answer apply honestly, then settle by status.
    const expected = { after_intent: ["failed", false], after_exchange: ["committed", true], after_check: ["committed", true] };
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      for (const [point, [final, published]] of Object.entries(expected)) {
        await freshReceipt();
        const relative = kind === "create" ? `Allowed/WorkerKill-${point}-${++sequence}.md` : await newNote("WorkerKill-" + point);
        const idempotencyKey = key("worker-kill");
        const holder = await pausing(point);
        try {
          const planned = await plan(holder, kind, relative, idempotencyKey);
          const row = sealed(planned.body);
          const pending = apply(holder, kind, planned.body, idempotencyKey);
          const worker = Number(await waitFor(holder.marker));
          kill(worker);
          await gone(worker);
          const result = await pending;
          assert.equal(result.body.outcome, "outcome_unknown", `${kind} ${point}: ${JSON.stringify(result.body)}`);
          assert.equal(await digestOf(relative), published ? row.afterSha256 : kind === "create" ? null : sha(original));
          const settledBody = await settled(holder, kind, planned.body);
          assert.equal(settledBody.outcome, final, `${kind} ${point}: ${JSON.stringify(settledBody)}`);
          if (final !== "committed") assert.equal(settledBody.refusal?.mutationMayHaveApplied, true);
          assert.deepEqual(intents(relative).map(item => item.state), [published ? "published" : "unconfirmed"]);
          assert.deepEqual(await stages(), []);
          await rm(holder.marker, { force: true });
          record(`worker only ${kind} ${point}`, true, `apply outcome_unknown, then ${final}`);
        } finally { await holder.close(); }
      }
    }
  }
  if (section("prefix-delimiter")) {
    const module = pathToFileURL(path.join(repository, "dist/config/index.js")).href;
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e",
      "const {config}=await import(process.argv[1]); console.log(JSON.stringify(config.headlessMarkdownApplyAllowedPathPrefixes));", module],
      { cwd: scratch, env: { ...env, OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_API_KEY: "synthetic",
        OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "AgentOne\nAgentTwo" }, encoding: "utf8" });
    if (probe.status !== 0) throw new Error("Configuration probe failed to start");
    assert.deepEqual(JSON.parse(probe.stdout.trim().split("\n").at(-1)), ["AgentOne", "AgentTwo"], "newline-only grant list");
    record("newline-only prefix list", true);
  }
  if (section("exclusive-create")) {
    for (const [label, variant] of [["exact", name => name], ["case", name => name.toUpperCase()],
      ["normalization", name => name.normalize("NFD")]]) {
      const leaf = "Café-" + label + ".md";
      const directory = path.join(vault, "Allowed");
      const target = path.join(directory, leaf);
      const other = path.join(directory, variant(leaf));
      await writeFile(other, original, { flag: "wx" });
      const aliases = await stat(target).then(() => true, () => false);
      await rm(other);
      if (!aliases) { record("exclusive create " + label, true, "distinct names on this volume"); continue; }
      await freshReceipt();
      const holder = await pausing("before_exchange");
      try {
        const id = key(label);
        const relative = "Allowed/" + leaf;
        const planned = await plan(holder, "create", relative, id);
        assert.ok(!planned.error, JSON.stringify(planned.body));
        let identity, privateStage;
        const reply = await paused(holder, "create", planned.body, id, "before_exchange", async () => {
          privateStage = path.resolve(vault, stageNameOf(relative));
          await writeFile(other, original, { flag: "wx" });
          identity = (await stat(other, { bigint: true })).ino;
        });
        assert.equal(reply.body.refusal?.reasonCode, "headless_create_target_exists", JSON.stringify(reply.body));
        assert.equal((await stat(target, { bigint: true })).ino, identity);
        assert.equal(await readFile(target, "utf8"), original);
        await assert.rejects(lstat(privateStage), { code: "ENOENT" });
        record("exclusive create " + label, true, "no replacement, private stage removed");
      } finally { await holder.close(); }
    }
  }
  if (section("cloud-roots")) {
    for (const dir of ["Library/Mobile Documents/com~apple~CloudDocs", "Library/CloudStorage/GoogleDrive-fixture@example.invalid",
      "Library/CloudStorage/OneDrive-Fixture"]) {
      assert.throws(() => createFilesystemWriteAuthority(vault, path.join(scratch, dir, "state")),
        /outside known synchronization roots/u, dir);
    }
    record("private state rejects known cloud roots", true);
  }
  for (const lang of ["md", "fr.md"]) {
    if (!section("quarantine-docs") && !section("window-docs")) break;
    const guide = (await readFile(path.join(repository, "docs/headless-server-profile." + lang), "utf8")).replace(/\s+/gu, " ");
    if (section("quarantine-docs")) assert.doesNotMatch(guide, /\.optimike-<uuid>\.quarantine/u,
      "private creation example must not give the vault-local quarantine name");
    if (section("quarantine-docs")) {
      assert.match(guide, lang === "md" ? /private staging file’s sibling quarantine name/u : /quarantaine situé à côté du fichier temporaire privé/u);
      assert.match(guide, lang === "md" ? /before the rename.{0,80}`\.tmp`/u : /avant le renommage.{0,80}`\.tmp`/u);
    }
    if (section("window-docs")) {
      assert.match(guide, lang === "md" ? /last identity check and before the journal transaction commits.{0,80}`committed`/u :
        /dernier contrôle d’identité et avant la validation de la transaction du journal.{0,80}`committed`/u, "residual commit window");
      assert.match(guide, /NTFS.{0,30}Unicode/u, "NTFS Unicode sibling window");
      assert.match(guide, lang === "md" ? /Apply and status never read a note in the vault\./u
        : /L’application et le statut ne lisent jamais une note du coffre\./u, "status reads metadata only");
      assert.doesNotMatch(guide, /before reading through an already checked file descriptor|avant de lire les octets depuis le descripteur/u,
        "no content check remains in the guide");
      assert.match(guide, /`headless_stage_clock_unavailable`/u, "stage clock refusal");
    }
  }
  if (section("displaced-location")) {
    for (const kind of ["archive", "large", "unresolved"]) {
      const dir = path.join(vault, "Allowed", kind);
      await mkdir(dir);
      const moved = kind === "unresolved" ? path.join(scratch, "outside") : path.join(vault, kind === "archive" ? ".archive" : "Large");
      if (kind === "large") for (let i = 0; i < 8200; i++) closeSync(openSync(path.join(vault, "entry-" + i), "wx"));
      await freshReceipt();
      const holder = await pausing("after_exchange");
      try {
        const id = key(kind);
        const planned = (await plan(holder, "create", "Allowed/" + kind + "/New.md", id)).body;
        const reply = (await paused(holder, "create", planned, id, "after_exchange", async () => {
          await rename(dir, moved);
        })).body;
        if (kind === "unresolved") {
          assert.equal(reply.refusal?.reasonCode, "publication_displacement_unresolved");
          assert.equal(reply.nextAction, "status");
          await rename(moved, path.join(vault, "Found"));
        }
        const checked = (await status(holder, "create", planned)).body;
        if (kind === "archive") {
          assert.equal(checked.refusal?.reasonCode, "publication_displacement_unresolved", "hidden directory is excluded");
          assert.equal(checked.refusal?.observedVaultPath, undefined);
        } else {
          assert.equal(checked.refusal?.reasonCode, "publication_outside_scope_content_unverified", kind);
          assert.equal(checked.refusal.observedVaultPath.split(path.sep).join("/"),
            (kind === "unresolved" ? "Found" : path.basename(moved)) + "/New.md");
        }
        record("displaced note " + kind, true);
      } finally {
        await holder.close();
        if (kind === "large") for (let i = 0; i < 8200; i++) unlinkSync(path.join(vault, "entry-" + i));
      }
    }
  }
  if (section("operator-alert")) {
    await freshReceipt();
    const dir = "Allowed/Notice";
    await mkdir(path.join(vault, dir));
    const holder = await pausing("after_exchange");
    try {
      const id = key("alert");
      const planned = (await plan(holder, "create", dir + "/New.md", id)).body;
      const reply = (await paused(holder, "create", planned, id, "after_exchange",
        () => rename(path.join(vault, dir), path.join(vault, "MovedNotice")))).body;
      assert.equal(reply.refusal?.reasonCode, "publication_outside_scope_content_unverified");
      await holder.close();
      assert.ok(holder.diagnostics().includes("(node:" + holder.pid + ") [publication_outside_scope_content_unverified]"), "operator alert missing from server stderr");
      record("operator receives server warning", true);
    } finally { await holder.close(); }
  }
  async function cleanupFixture() {
    await freshReceipt();
    const marker = path.join(scratch, "deny-cleanup");
    const preload = path.join(scratch, "cleanup-fault.mjs");
    await writeFile(preload, [
      'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";',
      'const link = fs.promises.link; fs.promises.link = async (from, to) => {',
      ' if (to.endsWith(".quarantine") && fs.existsSync(process.env.TEST_DENY_CLEANUP))',
      '   throw Object.assign(new Error("Fixture: quarantine destination became occupied"), { code: "EEXIST" });',
      ' return link(from, to); }; syncBuiltinESMExports();',
    ].join("\n"));
    const options = { OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME: "1", TEST_DENY_CLEANUP: marker,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload).href].filter(Boolean).join(" ") };
    return { marker, options };
  }
  for (const scenario of ["moved-file", "released-reservation", "cleared-observation"]) {
    if (!section(scenario)) continue;
    const { marker, options } = await cleanupFixture();
    const parent = "Allowed/" + scenario;
    const src = parent + "/New.md";
    const id = key(scenario);
    await mkdir(path.join(vault, parent));
    await writeFile(marker, "");
    const first = await server(options), second = await server(options);
    try {
      const planned = (await plan(first, "create", src, id)).body;
      assert.equal((await apply(first, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
      const privateName = path.resolve(vault, stageNameOf(src));
      const inode = (await stat(privateName)).ino;
      const filed = "Allowed/Filed-" + scenario;
      const external = path.join(scratch, scenario);
      const movedFile = scenario === "moved-file";
      if (movedFile) await rename(path.join(vault, src), path.join(vault, "Allowed/New.md"));
      else {
        await rename(path.join(vault, parent), path.join(vault, filed));
        const located = (await status(first, "create", planned)).body;
        assert.equal(located.refusal.observedVaultPath.split(path.sep).join("/"), filed + "/New.md");
        await rename(path.join(vault, filed), external);
        if (scenario === "cleared-observation") {
          const missing = (await status(second, "create", planned)).body;
          assert.equal(missing.refusal?.reasonCode, "publication_private_cleanup_pending");
          assert.equal(missing.refusal.observedVaultPath, undefined);
          assert.equal(sealed(planned).observedVaultPath, undefined);
          assert.equal(intents(src)[0].observedVaultPath, undefined);
        }
      }
      await rm(marker);
      const replies = await Promise.all([status(first, "create", planned), status(second, "create", planned)]);
      replies.push(await status(first, "create", planned));
      for (const { body } of replies) {
        assert.equal(body.refusal?.reasonCode, movedFile ? "published_at_displaced_path" : "publication_displacement_unresolved");
        if (movedFile) assert.equal(body.refusal.observedVaultPath.split(path.sep).join("/"), "Allowed/New.md");
        if (scenario === "cleared-observation") assert.equal(body.refusal.observedVaultPath, undefined);
      }
      if (scenario === "cleared-observation") assert.equal(intents(src)[0].observedVaultPath, undefined);
      const finalName = movedFile ? path.join(vault, "Allowed/New.md") : path.join(external, "New.md");
      const info = await stat(finalName);
      assert.equal(info.nlink, 1);
      assert.equal(info.ino, inode);
      assert.equal(sha(await readFile(finalName)), planned.expectedContentSha256);
      await assert.rejects(stat(privateName), { code: "ENOENT" });
      const next = key("other");
      const independent = (await plan(first, "create", parent + "-other.md", next)).body;
      assert.equal((await apply(first, "create", independent, next)).body.outcome, "committed", "independent creation");
      if (!movedFile) {
        await rename(external, path.join(vault, filed));
        const recovered = (await status(second, "create", planned)).body;
        assert.equal(recovered.refusal.observedVaultPath.split(path.sep).join("/"), filed + "/New.md");
      }
      record(scenario, true);
    } finally { await first.close(); await second.close(); }
  }
  for (const scenario of ["return-renamed", "return-sealed", "refresh-alias"]) {
    if (!section(scenario)) continue;
    const { marker, options } = await cleanupFixture();
    const relative = "Allowed/" + scenario + "/New.md";
    const absolute = name => path.join(vault, name);
    const target = absolute(relative);
    const outside = path.join(scratch, scenario + ".md");
    await mkdir(path.dirname(target));
    await writeFile(marker, "");
    const first = await server(options), second = await server(options);
    try {
      const id = key(scenario);
      const planned = (await plan(first, "create", relative, id)).body;
      assert.equal((await apply(first, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
      const original = await readFile(target);
      const inode = (await stat(target)).ino;
      await rename(target, outside);
      await rm(marker);
      const check = instance => status(instance, "create", planned).then(({ body }) => body);
      const missing = async (outcome = "outcome_unknown") => {
        const body = await check(first);
        assert.equal(body.outcome, outcome, JSON.stringify(body));
        assert.equal(body.nextAction, "status");
        assert.equal(body.refusal?.reasonCode, "publication_displacement_unresolved");
        assert.equal(body.refusal.observedVaultPath, undefined);
        assert.equal(sealed(planned).observedVaultPath, undefined);
        assert.equal(intents(relative)[0].observedVaultPath, undefined);
      };
      const found = async (instance, name, reason = "published_at_displaced_path") => {
        const body = await check(instance);
        assert.equal(body.outcome, "failed");
        assert.equal(body.refusal?.reasonCode, reason);
        assert.equal(body.refusal.observedVaultPath.split(path.sep).join("/"), name);
        assert.equal((await stat(absolute(name))).ino, inode);
        assert.equal(sha(await readFile(absolute(name))), planned.expectedContentSha256);
      };
      await missing();
      if (scenario === "return-renamed") {
        await writeFile(target, original, { flag: "wx" });
        const occupied = (await stat(target)).ino;
        assert.notEqual(occupied, inode);
        await mkdir(absolute("Allowed-other"), { recursive: true });
        const ungranted = absolute("Allowed-other/New (returned).md");
        await rename(outside, ungranted);
        await missing();
        const renamed = "Allowed/" + scenario + "/New (returned).md";
        await rename(ungranted, absolute(renamed));
        // A rename keeps the recorded version: found without reading the note.
        await found(first, renamed);
        await found(second, renamed);
        // After a reported location, the receipt stays failed while status
        // searches again.
        await writeFile(absolute(renamed), "Changed after publication.\n");
        assert.equal((await stat(absolute(renamed))).ino, inode);
        await missing("failed");
        // The sealed bytes written again are a new version: never vouched for.
        await writeFile(absolute(renamed), original);
        assert.equal((await stat(absolute(renamed))).ino, inode);
        assert.equal(sha(await readFile(absolute(renamed))), planned.expectedContentSha256);
        await missing("failed");
        assert.equal((await stat(target)).ino, occupied);
        assert.equal(sha(await readFile(target)), planned.expectedContentSha256);
      } else {
        const earlier = "Alias-A-" + scenario + "/New.md";
        const later = "Alias-Z-" + scenario + "/New.md";
        await mkdir(path.dirname(absolute(later)));
        await mkdir(path.dirname(absolute(earlier)));
        await link(outside, absolute(later));
        await link(outside, absolute(earlier));
        if (scenario === "return-sealed") {
          await rename(outside, target);
          await found(first, relative, "published_at_sealed_path");
          await found(second, relative, "published_at_sealed_path");
          await rename(target, outside);
          await found(first, earlier, "publication_outside_scope_content_unverified");
        } else {
          const selected = (await check(first)).refusal?.observedVaultPath;
          assert.ok([earlier, later].includes(selected));
          await found(second, selected, "publication_outside_scope_content_unverified");
          const survivor = selected === earlier ? later : earlier;
          await rename(absolute(selected), outside + ".alias");
          await found(second, survivor, "publication_outside_scope_content_unverified");
          await rename(absolute(survivor), outside + ".survivor");
          const replay = (await plan(second, "create", relative, id)).body;
          assert.equal(replay.refusal?.observedVaultPath, undefined, "a plan replay cannot vouch for a saved path");
          assert.equal(replay.nextAction, "status");
          await missing("failed");
          await rename(outside + ".survivor", absolute(survivor));
          await found(second, survivor, "publication_outside_scope_content_unverified");
        }
      }
      record(scenario, true);
    } finally { await first.close(); await second.close(); }
  }
  if (section("status-read-scope")) {
    const { marker, options } = await cleanupFixture();
    const relative = "Allowed/Status-Scope.md";
    const target = path.join(vault, relative);
    const audit = path.join(scratch, "status-read-audit.mjs");
    const log = path.join(scratch, "status-read-audit.jsonl");
    // Intercept the actual bytes and excluded directory enumeration in the worker.
    await writeFile(audit, String.raw`
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js")) {
  const relative = filename => path.relative(process.env.OBSIDIAN_VAULT, filename).split(path.sep).join("/");
  const record = (operation, name, bytes) =>
    fs.appendFileSync(process.env.STATUS_READ_LOG, JSON.stringify({ operation, name, bytes }) + "\n");
  // A trailing /** excludes tmp's entries; the reader may enumerate tmp itself.
  const excluded = name => /^(?:(?:Private|\.archive|\.obsidian)(?:\/|$)|tmp\/)/u.test(name);
  for (const operation of ["lstatSync", "readdirSync"]) {
    const original = fs[operation];
    fs[operation] = (filename, ...args) => {
      if (typeof filename === "string" && excluded(relative(filename))) record(operation, relative(filename));
      return original(filename, ...args);
    };
  }
  for (const operation of ["lstat", "readdir"]) {
    const original = fs.promises[operation];
    fs.promises[operation] = async (filename, ...args) => {
      const name = relative(filename);
      if (excluded(name)) record(operation, name);
      return original(filename, ...args);
    };
  }
  const open = fs.promises.open;
  fs.promises.open = async (filename, ...args) => {
    const file = await open(filename, ...args);
    const name = relative(filename);
    if (name.startsWith("../") || !name.endsWith("/Status-Scope.md")) return file;
    const read = file.read.bind(file);
    file.read = async (...params) => {
      const result = await read(...params);
      if (result.bytesRead) record("read", name, result.bytesRead);
      return result;
    };
    return file;
  };
  syncBuiltinESMExports();
}
`);
    await writeFile(marker, "");
    await writeFile(log, "");
    await mkdir(path.join(vault, "Other"), { recursive: true });
    const first = await server(options);
    let statusServer;
    try {
      const id = key("status-read-scope");
      const planned = (await plan(first, "create", relative, id)).body;
      assert.equal((await apply(first, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
      await rm(marker);
      statusServer = await server({ ...options, STATUS_READ_LOG: log,
        OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Other",
        OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Private",
        NODE_OPTIONS: options.NODE_OPTIONS + " --import=" + pathToFileURL(audit).href });
      const revoked = (await status(statusServer, "create", planned)).body;
      assert.equal(await readFile(log, "utf8"), "", "zero vault content bytes after the sealed path grant is revoked");
      assert.equal(revoked.outcome, "failed");
      assert.equal(revoked.refusal?.reasonCode, "publication_outside_scope_content_unverified");
      assert.equal(revoked.refusal?.observedVaultPath, relative);
      assert.match(revoked.refusal.message, /content was not verified/u);
      const archive = path.join(vault, "Visible-Status-Archive");
      await mkdir(archive);
      const displaced = path.join(archive, "Status-Scope.md");
      await rename(target, displaced);
      const found = (await status(statusServer, "create", planned)).body;
      assert.equal(await readFile(log, "utf8"), "", "zero vault content bytes for a visible out-of-scope alias");
      assert.equal(found.refusal?.reasonCode, revoked.refusal.reasonCode);
      assert.equal(found.refusal?.observedVaultPath, "Visible-Status-Archive/Status-Scope.md");
      for (const name of ["Private", ".archive", ".obsidian", "tmp"]) {
        await mkdir(path.join(vault, name), { recursive: true });
        await link(displaced, path.join(vault, name, "Status-Scope.md"));
      }
      await rm(displaced);
      const hidden = (await status(statusServer, "create", planned)).body;
      assert.equal(await readFile(log, "utf8"), "", "excluded directories were neither visited nor read");
      assert.equal(hidden.refusal?.reasonCode, "publication_displacement_unresolved");
      assert.equal(hidden.refusal?.observedVaultPath, undefined);
      assert.equal(intents(relative)[0].state, "unconfirmed");
      record("status respects revoked grants and read exclusions", true, "0 content bytes; excluded locations omitted");
    } finally { await first.close(); await statusServer?.close(); }
  }
  if (section("status-search-resumes")) {
    const { marker, options } = await cleanupFixture();
    const relative = "Allowed/Deep-Scope/Original.md";
    const parent = path.join(vault, "Allowed", "Deep-Scope");
    const distant = "Allowed/Deep-Scope/d8199/Returned.md";
    await mkdir(parent);
    await writeFile(marker, "");
    let instance = await server(options);
    try {
      const id = key("status-search-resumes");
      const planned = (await plan(instance, "create", relative, id)).body;
      assert.equal((await apply(instance, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
      const outside = path.join(scratch, "deep-move.md");
      await rename(path.join(vault, relative), outside);
      await rm(marker);
      assert.equal((await status(instance, "create", planned)).body.refusal?.reasonCode, "publication_displacement_unresolved");
      for (let i = 0; i < 8200; i++) await mkdir(path.join(parent, "d" + String(i).padStart(4, "0")));
      await rename(outside, path.join(vault, distant));
      const first = (await status(instance, "create", planned)).body;
      assert.equal(first.nextAction, "status");
      await instance.close();
      instance = await server(options);
      const second = (await status(instance, "create", planned)).body;
      assert.equal(second.refusal?.observedVaultPath, distant, "the next worker must search beyond the first directory batch");
      assert.equal(second.refusal?.reasonCode, "published_at_displaced_path");
      assert.equal(first.refusal?.reasonCode, "publication_displacement_search_incomplete");
      assert.equal(intents(relative)[0].state, "unconfirmed");
      record("status location search resumes after restart", true, "8,200 directories");
    } finally {
      await instance.close();
      await rm(parent, { recursive: true, force: true });
    }
  }
  for (const scenario of ["commit-observation-identity", "commit-path-recheck", "status-path-recheck"]) {
    if (!section(scenario)) continue;
    const relative = "Allowed/" + scenario + ".md";
    const target = path.join(vault, relative);
    const kept = path.join(scratch, scenario + ".original");
    // The replacement copies the bytes, size and modification time to the
    // nanosecond (touch -r): only the file identity tells it apart.
    const replace = async () => {
      await rename(target, kept);
      await writeFile(target, await readFile(kept), { flag: "wx" });
      if (process.platform !== "win32") assert.equal(spawnSync("touch", ["-r", kept, target]).status, 0);
    };
    let options = {};
    let marker;
    if (scenario !== "commit-path-recheck") {
      const fault = path.join(scratch, scenario + ".mjs");
      if (scenario === "status-path-recheck") ({ marker, options } = await cleanupFixture());
      await writeFile(fault, `
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { TEST_SWAP_PATH: target, TEST_SWAP_KEPT: kept, TEST_SWAP_ON: point } = process.env;
const swap = () => {
  if (fs.existsSync(kept)) return;
  fs.renameSync(target, kept);
  fs.writeFileSync(target, fs.readFileSync(kept), { flag: "wx" });
  if (process.platform !== "win32" && spawnSync("touch", ["-r", kept, target]).status !== 0) throw new Error("touch -r failed");
};
if (process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js") && point === "lstat") {
  const lstat = fs.promises.lstat;
  fs.promises.lstat = async (filename, ...args) => {
    const stat = await lstat(filename, ...args);
    if (filename === target && (stat.nlink === 1n || stat.nlink === 1)) swap();
    return stat;
  };
} else if (process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js")) {
  const open = fs.promises.open;
  fs.promises.open = async (filename, ...args) => {
    const file = await open(filename, ...args);
    if (filename === target) {
      // Only after the last observation: the private link is gone.
      const close = file.close.bind(file);
      file.close = async () => { await close(); if (fs.lstatSync(target).nlink === 1) swap(); };
    }
    return file;
  };
}
syncBuiltinESMExports();
`);
      options = { ...options, TEST_SWAP_PATH: target, TEST_SWAP_KEPT: kept,
        TEST_SWAP_ON: scenario === "commit-observation-identity" ? "lstat" : "close",
        NODE_OPTIONS: [options.NODE_OPTIONS, "--import=" + pathToFileURL(fault).href].filter(Boolean).join(" ") };
    }
    await freshReceipt();
    if (marker) await writeFile(marker, "");
    const instance = scenario === "commit-path-recheck" ? await pausing("after_check") : await server(options);
    try {
      const id = key(scenario);
      const planned = (await plan(instance, "create", relative, id)).body;
      let result;
      if (scenario === "commit-path-recheck") {
        result = await paused(instance, "create", planned, id, "after_check", replace);
      } else {
        result = await apply(instance, "create", planned, id);
        if (marker) {
          assert.equal(result.body.refusal?.reasonCode, "publication_private_cleanup_pending");
          await rm(marker);
          result = await status(instance, "create", planned);
        }
      }
      assert.equal(sha(await readFile(kept)), planned.expectedContentSha256, "the staged note was interposed");
      assert.equal(sha(await readFile(target)), planned.expectedContentSha256, "the replacement has the same bytes");
      assert.notEqual((await stat(kept)).ino, (await stat(target)).ino);
      if (process.platform !== "win32") {
        const [before, after] = await Promise.all([stat(kept, { bigint: true }), stat(target, { bigint: true })]);
        assert.deepEqual([after.size, after.mtimeNs], [before.size, before.mtimeNs], "the replacement copies size and modification time");
      }
      assert.notEqual(result.body.outcome, "committed", "identical bytes at a different inode are not a commit");
      // The last check inside the journal transaction, not an earlier one, saw the swap.
      if (scenario === "status-path-recheck") assert.equal(result.body.refusal?.reasonCode, "publication_unconfirmed", JSON.stringify(result.body));
      assert.notEqual(intents(relative)[0].state, "published");
      record(scenario, true);
    } finally { await instance.close(); }
  }
  if (section("cleanup-retry")) {
    const { marker, options } = await cleanupFixture();
    await writeFile(marker, "");
    const relative = "Allowed/Recover.md";
    const id = key("cleanup");
    let instance = await server(options);
    try {
      const planned = (await plan(instance, "create", relative, id)).body;
      const first = (await apply(instance, "create", planned, id)).body;
      assert.equal(first.refusal?.reasonCode, "publication_private_cleanup_pending", JSON.stringify(first));
      assert.equal(first.nextAction, "status");
      const privateName = path.resolve(vault, stageNameOf(relative));
      const target = path.join(vault, relative);
      const inode = (await stat(target)).ino;
      assert.equal((await stat(privateName)).ino, inode);
      await instance.close();
      instance = await server(options);
      const blocked = (await status(instance, "create", planned)).body;
      assert.equal(blocked.refusal?.reasonCode, first.refusal.reasonCode);
      assert.equal((await stat(target)).nlink, 2);
      await rm(marker);
      const cleaned = (await status(instance, "create", planned)).body;
      assert.equal(cleaned.outcome, "committed", JSON.stringify(cleaned));
      assert.equal((await stat(target)).nlink, 1);
      assert.equal((await stat(target)).ino, inode);
      assert.equal(sha(await bytes(relative)), planned.expectedContentSha256);
      await assert.rejects(lstat(privateName), {code: "ENOENT"});
      record("cleanup permission restored after restart", true);

      const movedDir = "Allowed/MoveDuringCleanup";
      await mkdir(path.join(vault, movedDir));
      await writeFile(marker, "");
      const secondKey = key("cleanup-move");
      const secondPlan = (await plan(instance, "create", movedDir + "/Moved.md", secondKey)).body;
      assert.equal((await apply(instance, "create", secondPlan, secondKey)).body.refusal?.reasonCode, first.refusal.reasonCode);
      await rename(path.join(vault, movedDir), path.join(vault, "Allowed/Moved-During-Cleanup"));
      const moved = (await status(instance, "create", secondPlan)).body;
      assert.equal(moved.refusal?.reasonCode, first.refusal.reasonCode);
      assert.equal(moved.refusal?.observedVaultPath, "Allowed/Moved-During-Cleanup/Moved.md");
      await rm(marker);
      const settled = (await status(instance, "create", secondPlan)).body;
      assert.equal(settled.refusal?.reasonCode, "published_at_displaced_path");
      assert.equal((await stat(path.join(vault, settled.refusal.observedVaultPath))).nlink, 1);
      record("displacement located while private cleanup is pending", true);

      const outsidePlanId = key("cleanup-outside-scope");
      await mkdir(path.join(vault, "Allowed/MoveOutsideDuringCleanup"));
      const outsidePlan = (await plan(instance, "create", "Allowed/MoveOutsideDuringCleanup/Note.md", outsidePlanId)).body;
      await writeFile(marker, "");
      assert.equal((await apply(instance, "create", outsidePlan, outsidePlanId)).body.refusal?.reasonCode, first.refusal.reasonCode);
      await rename(path.join(vault, "Allowed/MoveOutsideDuringCleanup"), path.join(vault, "MovedOutsideDuringCleanup"));
      const outsidePending = (await status(instance, "create", outsidePlan)).body;
      assert.equal(outsidePending.outcome, "outcome_unknown");
      assert.equal(outsidePending.nextAction, "status");
      assert.equal(outsidePending.refusal?.reasonCode, "publication_private_cleanup_pending_outside_scope");
      assert.equal(outsidePending.refusal?.observedVaultPath, "MovedOutsideDuringCleanup/Note.md");
      assert.match(outsidePending.refusal.message, /content was not verified/u);
      await rm(marker);
      const outsideSettled = (await status(instance, "create", outsidePlan)).body;
      assert.equal(outsideSettled.outcome, "failed");
      assert.equal(outsideSettled.refusal?.reasonCode, "publication_outside_scope_content_unverified");
      record("out-of-scope identity is reported while private cleanup is pending", true);
    } finally { await instance.close(); }
  }
  if (section("status-recovery-database-blocked") && process.platform !== "win32") {
    await freshReceipt();
    const relative = "Allowed/RecoveryDatabaseBlocked.md";
    const id = key("recovery-database-blocked");
    const instance = await pausing("after_exchange");
    try {
      const planned = (await plan(instance, "create", relative, id)).body;
      const applied = await paused(instance, "create", planned, id, "after_exchange", async () => {
        const worker = Number(await readFile(instance.marker, "utf8"));
        kill(worker);
        await gone(worker);
      });
      assert.equal(applied.body.outcome, "outcome_unknown");

      const privateDir = path.resolve(vault, path.dirname(stageNameOf(relative)));
      const mode = (await stat(privateDir)).mode & 0o777;
      let blocked;
      await chmod(privateDir, 0o555);
      try { blocked = await status(instance, "create", planned); }
      finally { await chmod(privateDir, mode); }

      assert.equal(blocked.error, false);
      assert.equal(blocked.body.outcome, "outcome_unknown");
      assert.equal(blocked.body.refusal?.reasonCode, "headless_recovery_database_blocked");
      assert.equal(blocked.body.refusal.retryable, false);
      assert.equal(blocked.body.refusal.mutationMayHaveApplied, true);
      assert.match(blocked.body.refusal.message, /operator.*restore.*owner-only permissions/u);
      assert.ok(!JSON.stringify(blocked.body).includes(privateDir), "status must not disclose the private directory");
      assert.equal(blocked.body.nextAction, "none");

      const restored = await status(instance, "create", planned);
      assert.equal(restored.body.outcome, "committed");
      assert.equal(restored.body.refusal, undefined);
      record("status names a recovery database blocked by public directory permissions", true,
        "headless_recovery_database_blocked (non-retryable), then committed after permissions were restored");
    } finally { await instance.close(); }
  }
  if (section("directory-move")) {
    const timings = path.join(scratch, "link-timings");
    let signalled = 0;
    for (const point of ["before_exchange", "after_exchange"]) {
      for (const level of ["grant", "intermediate"]) {
        for (let trial = 0; trial < 3; trial++) {
          const grant = "Allowed/Move-" + level + "-" + point + "-" + trial;
          const relative = grant + "/Inner/New.md";
          const source = level === "grant" ? grant : grant + "/Inner";
          const moved = "Moved-" + sequence;
          const insideMoved = level === "grant" ? "Inner" : "";
          await mkdir(path.join(vault, grant, "Inner"), { recursive: true });
          const sentinel = path.join(vault, source, "Human.md");
          await writeFile(sentinel, original);
          const inode = (await stat(sentinel, { bigint: true })).ino;
          await freshReceipt();
          const holder = await pausing(point, { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: grant, OPTIMIKE_TEST_HEADLESS_LINK_TIMING: timings });
          try {
            const id = key("directory-move");
            const planned = await plan(holder, "create", relative, id);
            assert.ok(!planned.error, JSON.stringify(planned.body));
            let privateStage;
            const reply = await paused(holder, "create", planned.body, id, point, async () => {
              privateStage = await realpath(path.resolve(vault, stageNameOf(relative)));
              assert.ok(privateStage.startsWith((await realpath(authorityDirectory)) + path.sep));
              assert.ok(!privateStage.startsWith((await realpath(vault)) + path.sep));
              assert.equal(sha(await readFile(privateStage)), planned.body.expectedContentSha256);
              await rename(path.join(vault, source), path.join(vault, moved));
              await mkdir(path.join(vault, grant, "Inner"), { recursive: true });
              await writeFile(sentinel, "Replacement directory sentinel.");
            });
            const reason = point === "after_exchange" ? "publication_outside_scope_content_unverified" : "publication_directory_changed";
            assert.equal(reply.body.refusal?.reasonCode, reason, JSON.stringify(reply.body));
            const checked = await status(holder, "create", planned.body);
            assert.equal(checked.body.refusal?.reasonCode, reason);
            await assert.rejects(lstat(privateStage), { code: "ENOENT" });
            assert.notEqual(checked.body.outcome, "committed");
            assert.equal(await bytes(relative), undefined);
            const originalSentinel = path.join(vault, moved, "Human.md");
            assert.equal((await stat(originalSentinel, { bigint: true })).ino, inode);
            assert.equal(await readFile(originalSentinel, "utf8"), original);
            assert.equal(await readFile(sentinel, "utf8"), "Replacement directory sentinel.");
            const displaced = await bytes(path.posix.join(moved, insideMoved, "New.md"));
            if (point === "after_exchange") {
              assert.equal(checked.body.refusal.observedVaultPath?.split(path.sep).join("/"), path.posix.join(moved, insideMoved, "New.md"));
              assert.ok(displaced);
              assert.equal(sha(displaced), planned.body.expectedContentSha256);
              assert.equal(checked.body.refusal.mutationMayHaveApplied, true);
              signalled++;
            } else assert.equal(displaced, undefined);
          } finally { await holder.close(); }
        }
      }
    }
    const ns = (await readFile(timings, "utf8")).trim().split("\n").map(Number);
    assert.equal(ns.length, 6);
    record("link through directory recheck", true, Math.min(...ns) + "–" + Math.max(...ns) + " ns");
    record("concurrent directory moves", true, "12 trials, " + signalled + " displaced creations reported, 0 altered sentinels, 0 false commits");
  }
  if (section("status-read-race")) {
    // Move the open note outside the publication grant right before a read ("read")
    // or right before the fstat ("stat"), after every directory check. Status
    // must read zero vault bytes. On Windows move the file because the open
    // handle prevents renaming its directory.
    const hook = path.join(scratch, "status-read-race.mjs");
    await writeFile(hook, String.raw`
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js")) {
  const { RACE_DIR: dir, RACE_OUT: out, RACE_LOG: log, RACE_ON: on, RACE_VAULT: vaultRoot } = process.env;
  const inVault = filename => typeof filename === "string" && filename.startsWith(vaultRoot + path.sep);
  const event = data => fs.appendFileSync(log, JSON.stringify(data) + "\n");
  const readFile = fs.promises.readFile;
  fs.promises.readFile = async (filename, ...args) => {
    const result = await readFile(filename, ...args);
    if (inVault(filename)) event({ read: Buffer.byteLength(result) });
    return result;
  };
  const readFileSync = fs.readFileSync;
  fs.readFileSync = (filename, ...args) => {
    const result = readFileSync(filename, ...args);
    if (inVault(filename)) event({ read: Buffer.byteLength(result) });
    return result;
  };
  const open = fs.promises.open;
  fs.promises.open = async (filename, ...args) => {
    const file = await open(filename, ...args);
    if (!inVault(filename)) return file;
    const move = () => {
      if (!filename.startsWith(dir + path.sep) || path.basename(filename) !== "Note.md" || fs.existsSync(out)) return;
      if (process.platform === "win32") {
        fs.mkdirSync(out);
        fs.renameSync(filename, path.join(out, path.basename(filename)));
      } else {
        fs.renameSync(dir, out);
      }
      event({ moved: on });
    };
    for (const method of ["read", "readFile", "stat"]) {
      const original = file[method].bind(file);
      file[method] = async (...params) => {
        if (method === on) move();
        const result = await original(...params);
        if (method === "read" && result.bytesRead) event({ read: result.bytesRead });
        if (method === "readFile") event({ read: Buffer.byteLength(result) });
        return result;
      };
    }
    return file;
  };
  syncBuiltinESMExports();
}
`);
    const outcomes = [];
    for (const scenario of ["recovery", "displaced"]) {
      for (const on of ["read", "stat"]) {
        const { marker, options } = await cleanupFixture();
        const name = "Race-" + scenario + "-" + on;
        const dir = path.join(vault, "Allowed", name);
        const out = path.join(vault, "Outside-" + name);
        const log = path.join(scratch, name + ".jsonl");
        const relative = "Allowed/" + name + "/Note.md";
        await mkdir(dir);
        await writeFile(marker, "");
        await writeFile(log, "");
        const scenarioState = path.join(scratch, name + "-state");
        const scopedOptions = { ...options, LOCALAPPDATA: scenarioState, XDG_STATE_HOME: scenarioState };
        const first = await server(scopedOptions);
        let second;
        try {
          const id = key(name);
          const planned = (await plan(first, "create", relative, id)).body;
          assert.equal((await apply(first, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
          // displaced: the note moves inside the grant, so status searches for it.
          if (scenario === "displaced") {
            await mkdir(path.join(dir, "Sub"));
            await rename(path.join(dir, "Note.md"), path.join(dir, "Sub", "Note.md"));
          }
          await rm(marker);
          second = await server({ ...scopedOptions, RACE_DIR: dir, RACE_OUT: out, RACE_LOG: log, RACE_ON: on, RACE_VAULT: vault,
            NODE_OPTIONS: options.NODE_OPTIONS + " --import=" + pathToFileURL(hook).href });
          // A move during the cleanup retry leaves the cleanup pending; the next
          // status call settles the publication.
          let body, calls = 0;
          do body = (await status(second, "create", planned)).body;
          while (body.refusal?.reasonCode === "publication_private_cleanup_pending" && ++calls < 5);
          const events = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
          const bytesRead = events.reduce((total, event) => total + (event.read ?? 0), 0);
          const moved = events.some(event => event.moved);
          outcomes.push({ scenario, on, moved, bytesRead, outcome: body.outcome, reason: body.refusal?.reasonCode,
            observed: body.refusal?.observedVaultPath, state: intents(relative, path.join(scenarioState, "optimike-mcp", "headless"))[0].state, name });
          console.log("STATUS_READ_RACE " + JSON.stringify(outcomes.at(-1)));
        } finally { await first.close(); await second?.close(); }
      }
    }
    // Every case is reported before the first assertion.
    for (const item of outcomes) {
      assert.equal(item.bytesRead, 0, item.scenario + "/" + item.on + ": expected 0 vault bytes read during status");
    }
    for (const { scenario, on, moved, outcome, reason, observed, state, name } of outcomes) {
      if (moved) {
        assert.notEqual(outcome, "committed", scenario + "/" + on);
        if (process.platform === "win32" && scenario === "recovery") {
          assert.equal(reason, "publication_unconfirmed", scenario + "/" + on);
          assert.equal(observed, undefined);
        } else {
          assert.equal(reason, "publication_outside_scope_content_unverified", scenario + "/" + on);
          const sub = process.platform !== "win32" && scenario === "displaced" ? "Sub" : "";
          assert.equal(observed, path.posix.join("Outside-" + name, sub, "Note.md"));
        }
        assert.notEqual(state, "published");
      } else {
        assert.equal(on, "read", "the observation fstat always runs");
        assert.equal(outcome, scenario === "recovery" ? "committed" : "failed", scenario + "/" + on);
      }
    }
    record("status reads zero vault bytes across a publication scope race", true,
      outcomes.map(item => `${item.scenario}/${item.on}: ${item.bytesRead} bytes, ${item.moved ? "moved" : "not moved"}`).join("; "));
  }
  if (section("displacement-swap")) {
    // Status finds a displaced note by an lstat, then decides on the fstat of
    // the descriptor it opens. A copy swapped in between, with the same bytes,
    // size and modification time (touch -r), is never reported as the note.
    const { marker, options } = await cleanupFixture();
    const relative = "Allowed/Swap/New.md";
    const moved = path.join(vault, "Allowed/Swap/Moved.md");
    const kept = path.join(scratch, "displacement-swap.original");
    const fault = path.join(scratch, "displacement-swap.mjs");
    await writeFile(fault, String.raw`
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js")) {
  const { SWAP_PATH: target, SWAP_KEPT: kept } = process.env;
  const lstat = fs.promises.lstat;
  fs.promises.lstat = async (filename, ...args) => {
    const stat = await lstat(filename, ...args);
    if (filename === target && !fs.existsSync(kept)) {
      fs.renameSync(target, kept);
      fs.writeFileSync(target, fs.readFileSync(kept), { flag: "wx" });
      if (process.platform !== "win32" && spawnSync("touch", ["-r", kept, target]).status !== 0) throw new Error("touch -r failed");
    }
    return stat;
  };
  syncBuiltinESMExports();
}
`);
    await mkdir(path.dirname(moved));
    await writeFile(marker, "");
    const first = await server(options);
    let second;
    try {
      const id = key("displacement-swap");
      const planned = (await plan(first, "create", relative, id)).body;
      assert.equal((await apply(first, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
      await rm(marker);
      await rename(path.join(vault, relative), moved);
      second = await server({ ...options, SWAP_PATH: moved, SWAP_KEPT: kept,
        NODE_OPTIONS: options.NODE_OPTIONS + " --import=" + pathToFileURL(fault).href });
      const body = (await status(second, "create", planned)).body;
      assert.ok(await stat(kept).catch(() => undefined), "the copy was swapped in");
      assert.notEqual((await stat(kept)).ino, (await stat(moved)).ino);
      assert.equal(sha(await readFile(moved)), planned.expectedContentSha256);
      if (process.platform !== "win32") {
        const [before, after] = await Promise.all([stat(kept, { bigint: true }), stat(moved, { bigint: true })]);
        assert.deepEqual([after.size, after.mtimeNs], [before.size, before.mtimeNs]);
      }
      assert.equal(body.refusal?.reasonCode, "publication_displacement_unresolved", JSON.stringify(body));
      assert.equal(body.refusal.observedVaultPath, undefined);
      assert.equal(intents(relative)[0].state, "unconfirmed");
      record("status decides on the opened descriptor", true, "a copy swapped in after the lstat is not reported");
    } finally { await first.close(); await second?.close(); }
  }
  if (section("same-size-rewrite")) {
    // A write keeps the inode and the size but changes the modification time:
    // the recorded version no longer matches, without reading the note.
    const rewrite = async relative => {
      const file = await open(path.join(vault, relative), "r+");
      try {
        const size = (await file.stat()).size;
        await file.write(Buffer.alloc(size, "x"), 0, size, 0);
        return size;
      } finally { await file.close(); }
    };
    {
      await freshReceipt();
      const holder = await pausing("after_exchange");
      try {
        const relative = "Allowed/Rewrite-apply.md", id = key("rewrite-apply");
        const planned = (await plan(holder, "create", relative, id)).body;
        let size;
        const reply = (await paused(holder, "create", planned, id, "after_exchange", async () => { size = await rewrite(relative); })).body;
        assert.notEqual(reply.outcome, "committed", JSON.stringify(reply));
        assert.equal(reply.refusal?.mutationMayHaveApplied, true);
        assert.deepEqual(await bytes(relative), Buffer.alloc(size, "x"));
        assert.deepEqual(intents(relative).map(row => row.state), ["unconfirmed"]);
      } finally { await holder.close(); }
    }
    {
      const { marker, options } = await cleanupFixture();
      await writeFile(marker, "");
      const instance = await server(options);
      try {
        const relative = "Allowed/Rewrite-status.md", id = key("rewrite-status");
        const planned = (await plan(instance, "create", relative, id)).body;
        assert.equal((await apply(instance, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
        const inode = (await stat(path.join(vault, relative))).ino;
        await rewrite(relative);
        assert.equal((await stat(path.join(vault, relative))).ino, inode);
        await rm(marker);
        const body = (await status(instance, "create", planned)).body;
        assert.notEqual(body.outcome, "committed", JSON.stringify(body));
        assert.equal(body.refusal?.reasonCode, "aborted_external_change", JSON.stringify(body));
        assert.deepEqual(intents(relative).map(row => row.state), ["unconfirmed"]);
        assert.deepEqual(await stages(), []);
      } finally { await instance.close(); }
    }
    record("same-size rewrite is never committed", true, "apply and status");
  }
  if (section("reused-inode")) {
    // A deleted note, then a new note of the same size under the same name. On
    // filesystems that reuse inode numbers (ext4, tmpfs) the number can match;
    // the birth time and the modification time still differ.
    const { filesystemVersion } = await import("../dist/services/operations/filesystemVaultIdentity.js");
    const sample = await lstat(path.join(vault, ".obsidian/community-plugins.json"), { bigint: true });
    const clone = changes => Object.assign(Object.create(Object.getPrototypeOf(sample)), sample, changes);
    assert.equal(filesystemVersion(clone({})), filesystemVersion(sample));
    if (process.platform !== "win32") {
      assert.notEqual(filesystemVersion(clone({ birthtimeNs: sample.birthtimeNs + 1n })), filesystemVersion(sample));
    }
    assert.notEqual(filesystemVersion(clone({ mtimeNs: sample.mtimeNs + 1n })), filesystemVersion(sample));
    const reuse = async (relative, privateName) => {
      const target = path.join(vault, relative);
      const { ino: before, size } = await stat(target, { bigint: true });
      let after;
      for (let attempt = 0; attempt < 5; attempt++) {
        await rm(target, { force: true });
        if (privateName) await rm(privateName, { force: true });
        await writeFile(target, "y".repeat(Number(size)), { flag: "wx" });
        after = (await stat(target, { bigint: true })).ino;
        if (after === before) break;
      }
      return after === before;
    };
    const reused = [];
    {
      await freshReceipt();
      const holder = await pausing("after_exchange");
      try {
        const relative = "Allowed/Reused-apply.md", id = key("reused-apply");
        const planned = (await plan(holder, "create", relative, id)).body;
        const reply = (await paused(holder, "create", planned, id, "after_exchange", async () => {
          reused.push(await reuse(relative, path.resolve(vault, stageNameOf(relative))));
        })).body;
        assert.notEqual(reply.outcome, "committed", JSON.stringify(reply));
        assert.deepEqual(intents(relative).map(row => row.state), ["unconfirmed"]);
      } finally { await holder.close(); }
    }
    for (const kind of ["create"]) {
      const { relative, body } = await stopAndResume(kind, "after_exchange", "Reused-status", async relative => {
        reused.push(await reuse(relative, path.resolve(vault, stageNameOf(relative))));
      });
      assert.notEqual(body.outcome, "committed", JSON.stringify(body));
      assert.equal(body.refusal?.reasonCode, "aborted_external_change", JSON.stringify(body));
      assert.deepEqual(intents(relative).map(row => row.state), ["unconfirmed"]);
    }
    {
      const { marker, options } = await cleanupFixture();
      await writeFile(marker, "");
      const instance = await server(options);
      try {
        const relative = "Allowed/Reused-displaced/New.md", id = key("reused-displaced");
        await mkdir(path.join(vault, "Allowed/Reused-displaced"));
        const planned = (await plan(instance, "create", relative, id)).body;
        assert.equal((await apply(instance, "create", planned, id)).body.refusal?.reasonCode, "publication_private_cleanup_pending");
        await rm(marker);
        await rename(path.join(vault, relative), path.join(vault, "Allowed/Reused-displaced/Moved.md"));
        assert.equal((await status(instance, "create", planned)).body.refusal?.reasonCode, "published_at_displaced_path");
        reused.push(await reuse("Allowed/Reused-displaced/Moved.md", undefined));
        const body = (await status(instance, "create", planned)).body;
        assert.notEqual(body.outcome, "committed", JSON.stringify(body));
        assert.equal(body.refusal?.reasonCode, "publication_displacement_unresolved", JSON.stringify(body));
        assert.equal(body.refusal.observedVaultPath, undefined);
      } finally { await instance.close(); }
    }
    record("deleted note and new note of the same size are never committed", true,
      `inode number reused in ${reused.filter(Boolean).length}/${reused.length} cases on this filesystem`);
  }
  if (section("stage-clock") && process.platform === "win32") {
    const fixture = path.join(scratch, "win-clock.mjs");
    await writeFile(fixture, String.raw`
if (process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js")) {
  const real = Date.now;
  const t0 = real();
  Date.now = () => new Error().stack.includes("settledStageVersion") ? t0 : real();
}
`);
    await freshReceipt();
    const instance = await server({ NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(fixture).href].filter(Boolean).join(" ") });
    try {
      const relative = "Allowed/WinClock.md", id = key("winclock");
      const planned = (await plan(instance, "create", relative, id)).body;
      const body = (await apply(instance, "create", planned, id)).body;
      assert.equal(body.refusal?.reasonCode, "headless_stage_clock_unavailable", JSON.stringify(body));
      assert.equal(body.refusal.mutationMayHaveApplied, false);
      assert.equal(await bytes(relative), undefined);
      assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
      assert.deepEqual(await stages(), []);
    } finally { await instance.close(); }
    record("stage version waits for the system clock", true, "frozen clock refused");
  }
  if (section("stage-clock") && process.platform !== "win32") {
    // Coarse timestamps: the worker links only after the filesystem clock has
    // passed the stage's modification time. A fixture reports an unchanged
    // clock for the first stats of the private stage, or for all of them.
    const fixture = path.join(scratch, "stage-clock.mjs");
    await writeFile(fixture, String.raw`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js")) {
  const { CLOCK_FROZEN: frozen, CLOCK_LOG: log } = process.env;
  const stage = /create-[a-f0-9]{64}-[a-f0-9-]{36}\.tmp$/u;
  let calls = 0;
  const lstat = fs.promises.lstat;
  fs.promises.lstat = async (filename, ...args) => {
    // Only the clock check sees the frozen change time; the cleanup does not.
    const clock = new Error().stack.includes("settledStageVersion");
    const stat = await lstat(filename, ...args);
    if (!clock || typeof filename !== "string" || !stage.test(filename) || typeof stat.mtimeNs !== "bigint") return stat;
    if (++calls > Number(frozen)) return stat;
    const copy = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat);
    copy.ctimeNs = copy.mtimeNs;
    return copy;
  };
  const chmod = fs.promises.chmod;
  fs.promises.chmod = async (filename, ...args) => {
    if (typeof filename === "string" && stage.test(filename)) fs.appendFileSync(log, "chmod\n");
    return chmod(filename, ...args);
  };
  syncBuiltinESMExports();
}
`);
    for (const frozen of [3, 100000]) {
      const log = path.join(scratch, "stage-clock-" + frozen);
      await writeFile(log, "");
      await freshReceipt();
      const instance = await server({ CLOCK_FROZEN: String(frozen), CLOCK_LOG: log,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(fixture).href].filter(Boolean).join(" ") });
      try {
        const relative = "Allowed/Clock-" + frozen + ".md", id = key("clock");
        const planned = (await plan(instance, "create", relative, id)).body;
        const body = (await apply(instance, "create", planned, id)).body;
        const chmods = (await readFile(log, "utf8")).split("\n").filter(Boolean).length;
        if (frozen === 3) {
          assert.equal(body.outcome, "committed", JSON.stringify(body));
          assert.ok(chmods >= 3, "the worker waits for the clock: " + chmods);
          const version = intents(relative)[0].stageVersion;
          const note = await lstat(path.join(vault, relative), { bigint: true });
          assert.ok(version.endsWith(":" + note.size + ":" + note.mtimeNs), version);
        } else {
          assert.equal(body.refusal?.reasonCode, "headless_stage_clock_unavailable", JSON.stringify(body));
          assert.equal(body.refusal.mutationMayHaveApplied, false);
          assert.equal(await bytes(relative), undefined);
          assert.deepEqual(intents(relative).map(row => row.state), ["not_published"]);
          assert.deepEqual(await stages(), []);
        }
      } finally { await instance.close(); }
    }
    record("stage version waits for the filesystem clock", true, "coarse clock waited; frozen clock refused");
  }
  if (only?.includes("commit-window-race")) {
    // Measurement, not part of the default run. A separate process spins on
    // the worker's trace file and renames the note's directory out of the
    // grant as soon as the trace reaches `trigger`. With `commit_checked` the
    // move starts after the last directory and path check, inside the journal
    // transaction: it lands before or after the SQLite COMMIT. With `decided`
    // it starts after the version decision, just before the last check. With
    // `effect` it starts just before the link, before every later check. A
    // move completed before the last check began never ends `committed`.
    const windowTrials = Number(argument("window-trials") ?? 20);
    const triggers = (argument("window-triggers") ?? "commit_checked,decided,effect").split(",");
    const traceFile = path.join(scratch, "commit-window.trace");
    const mover = path.join(scratch, "commit-window-mover.mjs");
    await writeFile(traceFile, "");
    await writeFile(mover, String.raw`
import fs from "node:fs";
const [trace, from, to, trigger, offset] = process.argv.slice(2);
const fd = fs.openSync(trace, "r");
let position = Number(offset), seen = "";
const timing = {};
process.stdout.write("ready\n");
const deadline = Date.now() + 30_000;
for (;;) {
  const size = fs.fstatSync(fd).size;
  if (size > position) {
    const chunk = Buffer.alloc(size - position);
    fs.readSync(fd, chunk, 0, chunk.length, position);
    position = size;
    seen += chunk.toString();
    if (!seen.includes("moving") && seen.split("\n").includes(trigger)) {
      seen += "moving";
      const start = process.hrtime.bigint();
      fs.appendFileSync(trace, "moving\n");
      try { fs.renameSync(from, to); fs.appendFileSync(trace, "moved\n"); }
      catch (error) { fs.appendFileSync(trace, "move_failed " + error.code + "\n"); }
      timing.moveUs = Number(process.hrtime.bigint() - start) / 1000;
      timing.start = start;
    }
    if (timing.start !== undefined && timing.commitUs === undefined && seen.split("\n").includes("commit_done")) {
      timing.commitUs = Number(process.hrtime.bigint() - timing.start) / 1000;
    }
  }
  if (seen.includes("apply_done") || Date.now() > deadline) {
    delete timing.start;
    fs.appendFileSync(trace, "timing " + JSON.stringify(timing) + "\n");
    break;
  }
}
`);
    const { spawn } = await import("node:child_process");
    const instance = await server({ OPTIMIKE_TEST_HEADLESS_PUBLISH_TRACE: traceFile });
    const totals = {};
    try {
      for (const trigger of triggers) {
        const counts = totals[trigger] = { trials: 0, committed: 0, inWindow: 0, committedInWindow: 0, movedAfterCommit: 0, movedBeforeCheck: 0,
          unconfirmed: 0, notMoved: 0, committedOutsideWindow: 0 };
        const moves = [], windows = [];
        for (let trial = 0; trial < windowTrials; trial++) {
          await freshReceipt();
          const name = "Window-" + trigger + "-" + trial;
          const dir = path.join(vault, "Allowed", name);
          const moved = path.join(vault, "Moved-" + name);
          await mkdir(dir);
          const id = key("window");
          const planned = (await plan(instance, "create", "Allowed/" + name + "/Note.md", id)).body;
          const offset = (await stat(traceFile)).size;
          const child = spawn(process.execPath, [mover, traceFile, dir, moved, trigger, String(offset)], { stdio: ["ignore", "pipe", "inherit"] });
          await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("error", reject); });
          const exited = new Promise(resolve => child.once("exit", resolve));
          const body = (await apply(instance, "create", planned, id)).body;
          writeSync(openSync(traceFile, "a"), "apply_done\n");
          await exited;
          const lines = (await readFile(traceFile, "utf8")).slice(offset).split("\n").filter(Boolean);
          const at = step => lines.indexOf(step);
          const committed = body.outcome === "committed";
          const timing = JSON.parse(lines.find(line => line.startsWith("timing "))?.slice(7) ?? "{}");
          if (timing.moveUs !== undefined) moves.push(timing.moveUs);
          if (timing.commitUs !== undefined) windows.push(timing.commitUs);
          counts.trials++;
          if (committed) counts.committed++; else counts.unconfirmed++;
          if (at("moved") < 0) { counts.notMoved++; continue; }
          const checked = at("commit_checking"), done = at("commit_done");
          if (checked < 0 || at("moved") < checked) {
            counts.movedBeforeCheck++;
            if (committed) counts.committedOutsideWindow++;
          } else if (done < 0 || at("moved") < done) {
            counts.inWindow++;
            if (committed) counts.committedInWindow++;
          } else counts.movedAfterCommit++;
          if (committed) assert.ok(await lstat(path.join(moved, "Note.md")).catch(() => undefined), "committed note moved out");
        }
        const quantile = (values, q) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))] : null;
        counts.renameUs = { median: quantile(moves, 0.5), p95: quantile(moves, 0.95) };
        counts.checkToCommitSeenUs = { median: quantile(windows, 0.5), p95: quantile(windows, 0.95) };
        console.log("COMMIT_WINDOW " + JSON.stringify({ trigger, ...counts }));
        assert.equal(counts.committedOutsideWindow, 0, trigger + ": committed after a move before the last check");
      }
    } finally { await instance.close(); }
    record("commit window measured", true, JSON.stringify(totals));
  }
  if (section("prefixes")) {
    // The oracle owns the directory tree. Each trial receives a unique leaf so
    // both a false refusal and a write at an unexpected name are observable.
    const scope = "Fixture";
    const inside = scope + "/Agents";
    const accent = scope + "/Café";
    const outside = scope + "/Agents-old";
    for (const dir of [inside + "/Sub", inside + "/.obsidian", inside + "/.trash", accent, outside]) {
      await mkdir(path.join(vault, dir), { recursive: true });
    }
    await symlink(path.join(vault, outside), path.join(vault, inside, "Alias"), "junction");
    const insensitive = await stat(path.join(vault, scope, "aGeNtS")).then(() => true, () => false);
    const prefix = insensitive ? scope + "/aGeNtS" : inside;
    const instance = await server({
      OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: scope,
      OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: prefix + "\n" + accent.normalize("NFD").replaceAll("/", "\\"),
    });
    for (const empty of [undefined, ""]) {
      const closed = await server({ OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: empty });
      try {
        const denied = await plan(closed, "create", "Allowed/DefaultDenied.md", key("default-deny"));
        assert.ok(denied.error);
        assert.equal(denied.body.error.details?.reasonCode, "headless_markdown_publish_path_forbidden");
        assert.equal(await bytes("Allowed/DefaultDenied.md"), undefined);
      } finally { await closed.close(); }
    }
    let seed = 0x5eed13;
    const random = upper => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % upper; };
    let accepted = 0;
    try {
      for (let trial = 0; trial < 80; trial++) {
        const cased = [..."Agents"].map(c => random(3) ? c : c.toUpperCase()).join("");
        const leaf = "Trial-" + trial + "-" + random(100000) + ".md";
        const cases = [
          [inside, inside], [inside + "/Sub", inside + "/Sub"], [accent, accent],
          [scope + "/" + cased, insensitive || cased === "Agents" ? inside : null],
          [outside, null], [inside + "/../Agents-old", null], [inside + "/Alias", null],
          [inside + "/.trash", null], [inside + "/.obsidian", null], [inside + ".", null],
          [inside + " ", null], [path.join(vault, inside), null], [inside.replaceAll("/", "\\"), null],
          [accent.normalize("NFD"), null], // New note paths must be NFC.
        ];
        const [dir, expected] = cases[trial < cases.length ? trial : random(cases.length)];
        const target = dir + "/" + leaf;
        const id = key("property");
        const content = "Synthetic trial " + trial + "\n";
        const before = await inventory();
        await freshReceipt();
        const planned = await plan(instance, "create", target, id, { content });
        if (planned.error) {
          assert.deepEqual(await inventory(), before);
          assert.equal(expected, null, "false refusal: " + target + " " + JSON.stringify(planned.body));
          continue;
        }
        const applied = await apply(instance, "create", planned.body, id);
        assert.equal(applied.body.outcome, "committed", JSON.stringify(applied.body));
        assert.ok(expected, "out-of-scope publication: " + target);
        const physical = await realpath(path.join(vault, expected, leaf));
        const allowed = await Promise.all([inside, accent].map(dir => realpath(path.join(vault, dir))));
        assert.ok(allowed.some(dir => {
          const relative = path.relative(dir, physical);
          return relative && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
        }), "published outside an allowed directory");
        assert.equal(sha(await readFile(physical)), planned.body.expectedContentSha256);
        const additions = (await inventory()).filter(([name]) => !before.some(([old]) => name === old));
        assert.deepEqual(additions.map(([name]) => name.normalize("NFC")), [expected + "/" + leaf]);
        accepted++;
      }
      record("publication prefix property", true, `seed 0x5eed13, 80 trials, ${accepted} committed, 0 escapes`);
    } finally { await instance.close(); }
  }

} catch (error) {
  reportAssertion(error, "publication");
  record("failure", false, error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  for (const pid of started) kill(pid);
  for (const item of outcomes) console.log(`${item.ok ? "PASS" : "FAIL"} ${item.name}${item.detail ? " — " + item.detail : ""}`);
  console.log(`Half-written notes: ${halfWritten.count}/${halfWritten.trials}. Replacement publishable: ${replaceable}.`);
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
