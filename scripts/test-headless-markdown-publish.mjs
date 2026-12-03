import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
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
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry(root)], cwd: scratch,
    env: { ...process.env, ...env, ...overrides }, stderr: "ignore" });
  const client = new Client({ name: "synthetic-markdown-publish", version: "1" });
  await client.connect(transport);
  const pid = transport.pid;
  started.add(pid);
  return { client, pid, close: async () => { await client.close().catch(() => {}); started.delete(pid); } };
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
    return row ? path.posix.join(path.posix.dirname(relative), row.stageName) : undefined;
  } finally { db.close(); }
}

let authority;
function intents(relative) {
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  // Every page: long race campaigns record more than one page of intents.
  const rows = [];
  for (let page; (page = readHeadlessPublicationIntents(authority, rows.at(-1)?.rank ?? 0)).length;) rows.push(...page);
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
  await action();
  await rm(instance.marker, { force: true });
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
function record(name, ok, detail = "") { outcomes.push({ name, ok, detail }); }

try {
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await freshReceipt();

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
      assert.equal(replaceable, process.platform !== "win32", "replacement needs a native exchange");
      for (const prefix of [tool.text, tool.frontmatter]) assert.equal(available.has(prefix + "_apply"), replaceable, prefix);
      for (const prefix of Object.values(tool)) assert.ok(!available.has(prefix + "_recover"), prefix);
      record("activation", true, replaceable ? "four apply tools" : "creation only: no atomic exchange on this platform");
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
          assert.deepEqual(await stages(), []);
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
            const [stageName] = (await stages()).filter(name => name.startsWith(path.posix.dirname(relative) + "/.optimike-"));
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
              assert.equal(receiptBody.refusal?.reasonCode, "publication_unconfirmed", `${kind} ${point}: ${JSON.stringify(receiptBody)}`);
            }
            assert.deepEqual(await stages(), [], `${kind} ${point}: staging left`);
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
    // N6: bytes written into the empty, unrecorded stage between the check and the removal.
    await keptUnderStage("N6 bytes into the empty stage", "create", "stage_opened", "recovery_before_clear",
      ({ stageName }) => writeFile(path.join(vault, stageName), late, { flag: "a" }), late, absent);
    // N6b: a foreign file renamed onto the empty stage's name.
    await keptUnderStage("N6b foreign file renamed onto the empty stage", "create", "stage_opened", "recovery_before_clear",
      ({ stageName }) => renameOnto(stageName, foreign), foreign, absent);
    // N6c: a foreign empty file renamed onto the empty stage: same content, another file.
    await keptUnderStage("N6c foreign empty file renamed onto the empty stage", "create", "stage_opened", "recovery_before_clear",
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
    // N9d: the same race without any pause point. A watcher renames a foreign
    // file onto the stage name as soon as the quarantine name appears.
    {
      let lost = 0, fired = 0;
      for (let trial = 0; trial < raceTrials; trial++) {
        const label = `N9d-${trial}`;
        const content = foreign + trial + "\n";
        let watcher;
        const { stageName } = await stopAndResume("create", "stage_written", label, async relative => {
          const stage = path.join(vault, stageNameOf(relative));
          const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
          await writeFile(spare, content);
          let done = false;
          watcher = watch(path.join(vault, "Allowed"), (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
            try { renameSync(spare, stage); fired++; } catch { /* Too late or too early: nothing was renamed. */ }
          });
        }).then(result => ({ ...result, stageName: stageNameOf(result.relative) }));
        watcher.close();
        const survivors = [];
        for (const name of await readdir(path.join(vault, "Allowed"))) {
          const value = await readFile(path.join(vault, "Allowed", name)).catch(() => undefined);
          if (value && value.toString() === content) survivors.push(name);
        }
        if (!survivors.length) lost++;
        for (const name of await readdir(path.join(vault, "Allowed"))) if (name.startsWith("spare-")) await rm(path.join(vault, "Allowed", name));
        await clearLeftovers();
        void stageName;
      }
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
        assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", JSON.stringify(result.body));
        assert.equal((await bytes(foreignName)).toString(), foreign, "Q1: the foreign quarantine file is intact");
        await clearLeftovers();
        record("quarantine Q1 name taken on the publishing path create", true, "not overwritten");
      } finally { await holder.close(); }
    }
    /** Files of the Allowed folder whose content includes `text`. */
    const holding = async text => {
      const found = [];
      for (const name of await readdir(path.join(vault, "Allowed"))) {
        const value = await readFile(path.join(vault, "Allowed", name)).catch(() => undefined);
        if (value && value.toString().includes(text)) found.push(name);
      }
      return found;
    };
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
        assert.ok(!next.error, "V6g: a later edit is planned " + JSON.stringify(next.body));
        if (replaceable) {
          const applied = await call(live, "obsidian_text_patch_apply", { planRef: next.body.planRef, idempotencyKey: edit });
          assert.equal(applied.body.outcome, "committed", "V6g: a later edit is applied " + JSON.stringify(applied.body));
        }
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
        assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", "V6d " + JSON.stringify(result.body));
        assert.equal((await bytes(quarantineOf(stageName)))?.toString(), foreign, "V6d: the foreign file keeps the quarantine name");
        await clearLeftovers();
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
        let renamed = false;
        const result = await paused(holder, "create", planned.body, idempotencyKey, "remove_before_unlink", async () => {
          try { await renameOnto(quarantineOf(stageNameOf(relative)), foreign); renamed = true; } catch { /* The name is held. */ }
        });
        assert.equal(renamed, process.platform !== "win32", "V6b: the rename onto a held name is refused on Windows only");
        if (renamed) {
          assert.notEqual(result.body.outcome, "committed", "V6b " + JSON.stringify(result.body));
          assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", "V6b " + JSON.stringify(result.body));
        } else assert.equal(result.body.outcome, "committed", "V6b " + JSON.stringify(result.body));
        const allowed = await readdir(path.join(vault, "Allowed"));
        const survivors = [];
        for (const name of allowed) if ((await readFile(path.join(vault, "Allowed", name)).catch(() => ""))?.toString() === foreign) survivors.push(name);
        assert.equal(survivors.length, 1, "V6b: the foreign file survives " + JSON.stringify(allowed));
        for (const name of allowed) if (name.endsWith(".foreign")) await rm(path.join(vault, "Allowed", name));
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
      let lost = 0, fired = 0, lostCommitted = 0;
      for (let trial = 0; trial < raceTrials; trial++) {
        const content = foreign + "V6c " + trial + "\n";
        const spin = [0, 100, 300, 600, 1000][trial % 5];
        const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
        let watcher;
        const { body } = await stopAndResume("create", "stage_written", `V6c-${trial}`, async () => {
          await writeFile(spare, content);
          let done = false;
          watcher = watch(path.join(vault, "Allowed"), (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
            const end = process.hrtime.bigint() + BigInt(spin * 1000);
            while (process.hrtime.bigint() < end) { /* spin */ }
            try { renameSync(spare, path.join(vault, "Allowed", String(name))); fired++; } catch { /* Held or gone: nothing renamed. */ }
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
      assert.equal(lostCommitted, 0, `V6c: a lost foreign file was reported committed (${lostCommitted})`);
      if (process.platform === "win32") assert.equal(lost, 0, `V6c: foreign files lost ${lost}/${raceTrials} (renames fired ${fired})`);
      record("quarantine V6c watcher race onto the quarantine name create", true,
        `${lost}/${raceTrials} lost${lost ? " (Linux residual window, never committed)" : ""}, ${fired} renames fired`);
    }
    // Q10: a writer that already holds the stage open appends as soon as the
    // quarantine name appears, after a short spin. Its bytes are never removed.
    {
      let lost = 0, wrote = 0;
      for (let trial = 0; trial < raceTrials; trial++) {
        const late = `Late append from an open handle ${trial}.\n`;
        const spin = [0, 50, 200, 1000][trial % 4];
        let fd, watcher, done = false;
        const { body } = await stopAndResume("create", "stage_written", `Q10-${trial}`, async relative => {
          fd = openSync(path.join(vault, stageNameOf(relative)), "a");
          watcher = watch(path.join(vault, "Allowed"), (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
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
      assert.equal(lost, 0, `Q10: appends lost ${lost}/${raceTrials} (written ${wrote})`);
      record("quarantine Q10 writer holding the stage open create", true, `0/${raceTrials} lost`);
    }
    // Q10b: the same writer, without timing luck. It holds the stage open and
    // writes only if the removal reaches its last step, after every check. The
    // hold (Windows) or the read lease (Linux) must keep the file before that.
    {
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
      const { relative, planned } = await stopOnly("create", "publish_before_clear_quarantined", "N5", folder);
      let first, second;
      await chmod(path.join(vault, folder), 0o555);
      try {
        const resumed = await server();
        try { first = await settled(resumed, "create", planned, 5_000); } finally { await resumed.close(); }
      } finally { await chmod(path.join(vault, folder), 0o755); }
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
    {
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
      let lost = 0, fired = 0, lostCommitted = 0, committed = 0;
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
          const watcher = watch(path.join(vault, "Allowed"), (event, name) => {
            if (done || !String(name).endsWith(".quarantine")) return;
            done = true;
            const end = process.hrtime.bigint() + BigInt(spin * 1000);
            while (process.hrtime.bigint() < end) { /* spin */ }
            try { renameSync(spare, path.join(vault, "Allowed", String(name))); fired++; } catch { /* Held or gone. */ }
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
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const folder = `Allowed/N5b-${++sequence}`;
      await mkdir(path.join(vault, folder));
      const { relative, planned } = await stopOnly("create", "after_exchange", "N5b", folder);
      let first, second;
      await chmod(path.join(vault, folder), 0o555);
      try {
        const resumed = await server();
        try { first = await settled(resumed, "create", planned, 5_000); } finally { await resumed.close(); }
      } finally { await chmod(path.join(vault, folder), 0o755); }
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
      let result, later;
      try {
        const planned = await plan(holder, "create", relative, idempotencyKey);
        result = await paused(holder, "create", planned.body, idempotencyKey, "publish_before_clear",
          () => chmod(path.join(vault, folder), 0o555));
        await chmod(path.join(vault, folder), 0o755);
        later = await settled(holder, "create", planned.body);
      } finally { await chmod(path.join(vault, folder), 0o755).catch(() => {}); await holder.close(); }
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

  if (section("hardening")) {
    const quarantineOf = stageName => stageName.replace(/\.tmp$/u, ".quarantine");
    const kinds = replaceable ? ["create", "replace"] : ["create"];
    /** A fault seam that fires once, at the first pass through `step` (see faultAt). */
    const faultOnce = (step, code) => {
      const marker = path.join(scratch, `fault-${++sequence}`);
      writeFileSync(marker, "1");
      return { OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: `${step}:${code}:${marker}`, marker };
    };
    /** One case: a failure is recorded and the next case still runs. */
    const isolated = async (name, run) => {
      try { await run(); } catch (error) {
        record(name, false, error instanceof Error ? error.message.slice(0, 600) : String(error));
        process.exitCode = 1;
        for (const name of await stages().catch(() => [])) await rm(path.join(vault, name), { recursive: true, force: true }).catch(() => {});
      }
    };
    /** Stop the server and its worker at a point, then act on the vault. Nothing settles yet. */
    const stopAt = async (kind, point, label, act = async () => {}) => {
      await freshReceipt();
      const relative = kind === "create" ? `Allowed/${label}-${++sequence}.md` : await newNote(label);
      const idempotencyKey = key(label);
      const holder = await pausing(point);
      const planned = (await plan(holder, kind, relative, idempotencyKey)).body;
      const row = sealed(planned);
      const pending = apply(holder, kind, planned, idempotencyKey).catch(() => undefined);
      const worker = Number(await waitFor(holder.marker));
      kill(holder.pid);
      kill(worker);
      await Promise.all([gone(holder.pid), gone(worker), pending]);
      started.delete(holder.pid);
      const stageName = stageNameOf(relative);
      await act({ relative, row, stageName });
      return { relative, row, planned, stageName };
    };

    // H1: a status on a server that cannot see a file renamed onto a removed
    // name (no FFI runtime, macOS) removes nothing and claims nothing: the
    // publication stays open, named, until a server that sees it settles it.
    for (const kind of kinds) await isolated("hardening H1 " + kind, async () => {
      const { relative, row, planned, stageName } = await stopAt(kind, "publish_before_clear_quarantined", "H1");
      const left = await stages();
      assert.ok(left.includes(quarantineOf(stageName)), "H1: a quarantine file expected " + JSON.stringify(left));
      const blind = await server({ OPTIMIKE_TEST_HEADLESS_NO_RACE_DETECTION: "1" });
      let first;
      try { first = (await status(blind, kind, planned)).body; } finally { await blind.close(); }
      assert.notEqual(first.outcome, "committed", "H1 " + kind + " " + JSON.stringify(first));
      assert.equal(first.outcome, "outcome_unknown", "H1 " + kind + " " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_removal_race_detection_unavailable", "H1 " + kind + " " + JSON.stringify(first));
      assert.equal(first.refusal?.retryable, true, "H1 " + kind + " " + JSON.stringify(first));
      assert.equal(first.refusal?.mutationMayHaveApplied, true, "H1 " + kind + " " + JSON.stringify(first));
      assert.deepEqual(await stages(), left, "H1 " + kind + ": nothing removed without race detection");
      const seeing = await server();
      let final;
      try { final = await settled(seeing, kind, planned); } finally { await seeing.close(); }
      assert.equal(final.outcome, "committed", "H1 " + kind + " final " + JSON.stringify(final));
      assert.equal(await digestOf(relative), row.afterSha256, "H1 " + kind + ": published bytes");
      assert.deepEqual(await stages(), [], "H1 " + kind + ": nothing left once settled");
      record("hardening H1 status without removal race detection " + kind, true,
        `${first.outcome}/${first.refusal.reasonCode}, nothing removed; then ${final.outcome}`);
    });

    // H2: a directory under the quarantine name is not ours: kept, never committed.
    for (const kind of kinds) await isolated("hardening H2 " + kind, async () => {
      let quarantine;
      const { relative, row, planned } = await stopAt(kind, "publish_before_clear_quarantined", "H2", async ({ stageName }) => {
        quarantine = path.join(vault, quarantineOf(stageName));
        await rm(quarantine);
        await mkdir(quarantine);
        await writeFile(path.join(quarantine, "foreign.txt"), "Foreign directory.\n");
      });
      const resumed = await server();
      let final;
      try { final = await settled(resumed, kind, planned); } finally { await resumed.close(); }
      assert.notEqual(final.outcome, "committed", "H2 " + kind + " " + JSON.stringify(final));
      assert.equal(final.outcome, "failed", "H2 " + kind + " " + JSON.stringify(final));
      assert.equal(final.refusal?.reasonCode, "displaced_external_change", "H2 " + kind + " " + JSON.stringify(final));
      assert.equal(final.refusal?.mutationMayHaveApplied, true, "H2 " + kind);
      assert.equal((await readFile(path.join(quarantine, "foreign.txt"), "utf8")), "Foreign directory.\n", "H2: the directory is kept");
      assert.equal(await digestOf(relative), row.afterSha256, "H2 " + kind + ": note");
      await rm(quarantine, { recursive: true, force: true });
      await clearLeftovers();
      record("hardening H2 directory under the quarantine name " + kind, true, `${final.outcome}/${final.refusal.reasonCode}`);
    });

    // H3: an access or I/O error reading the quarantine file is not an absence:
    // the publication stays open (outcome_unknown), nothing is orphaned, and a
    // later status settles it.
    for (const kind of kinds) await isolated("hardening H3 " + kind, async () => {
      const { relative, row, planned, stageName } = await stopAt(kind, "publish_before_clear_quarantined", "H3");
      const fault = faultOnce("inspect_quarantine", "EACCES");
      const resumed = await server({ OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: fault.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT });
      let first, final;
      try {
        first = (await status(resumed, kind, planned)).body;
        assert.ok(!existsSync(fault.marker), "H3: the fault fired");
        assert.ok((await stages()).includes(quarantineOf(stageName)), "H3: the quarantine file is still there after the error");
        final = await settled(resumed, kind, planned);
      } finally { await resumed.close(); }
      assert.equal(first.outcome, "outcome_unknown", "H3 " + kind + " " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "H3 " + kind + " " + JSON.stringify(first));
      assert.equal(first.refusal?.retryable, true, "H3 " + kind);
      assert.equal(final.outcome, "committed", "H3 " + kind + " final " + JSON.stringify(final));
      assert.equal(await digestOf(relative), row.afterSha256, "H3 " + kind);
      assert.deepEqual(await stages(), [], "H3 " + kind + ": no quarantine file orphaned");
      record("hardening H3 error reading the quarantine file " + kind, true, `${first.outcome}/${first.refusal.reasonCode}, then ${final.outcome}`);
    });

    // H4: an access or I/O error reading the second link of a creation after
    // the link is not an absence: open, then settled, with no stage orphaned.
    await isolated("hardening H4 create", async () => {
      await freshReceipt();
      const relative = `Allowed/H4-${++sequence}.md`;
      const idempotencyKey = key("h4");
      const fault = faultOnce("inspect_stage", "EIO");
      const live = await server({ OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: fault.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT });
      let first, final, row;
      try {
        const planned = (await plan(live, "create", relative, idempotencyKey)).body;
        row = sealed(planned);
        first = (await apply(live, "create", planned, idempotencyKey)).body;
        final = await settled(live, "create", planned);
      } finally { await live.close(); }
      assert.ok(!existsSync(fault.marker), "H4: the fault fired");
      assert.equal(first.outcome, "outcome_unknown", "H4 " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "H4 " + JSON.stringify(first));
      assert.equal(final.outcome, "committed", "H4 final " + JSON.stringify(final));
      assert.equal(await digestOf(relative), row.afterSha256);
      assert.equal((await lstat(path.join(vault, relative))).nlink, 1, "H4: one link");
      assert.deepEqual(await stages(), [], "H4: no stage orphaned");
      record("hardening H4 error reading the second link of a creation", true, `${first.outcome}/${first.refusal.reasonCode}, then ${final.outcome}`);
    });

    // H5, H6: a folder on the note's path swapped for a link (a junction on
    // Windows) to a folder outside the vault while apply runs. Nothing is
    // written, published or removed outside the vault, and nothing is committed.
    const removeLink = async filename => { try { await unlink(filename); } catch { await rm(filename, { force: true }); } };
    for (const kind of kinds) {
      for (const [label, point] of [["H5", "after_intent"], ["H6", "before_exchange"]]) await isolated(`hardening ${label} ${kind}`, async () => {
        await freshReceipt();
        const outside = path.join(scratch, `outside-${label}-${++sequence}`);
        await mkdir(outside);
        const folder = `Sub-${label}-${++sequence}`;
        const sub = path.join(vault, "Allowed", folder);
        await mkdir(sub);
        const relative = `Allowed/${folder}/${label}.md`;
        if (kind === "replace") await writeFile(path.join(vault, relative), original);
        const seen = [];
        const watcher = watch(outside, { recursive: false }, (event, name) => seen.push(String(name)));
        const escaped = path.join(outside, "EscapedSub");
        const idempotencyKey = key(label.toLowerCase());
        const holder = await pausing(point);
        let result;
        try {
          const planned = (await plan(holder, kind, relative, idempotencyKey)).body;
          result = (await paused(holder, kind, planned, idempotencyKey, point, async () => {
            if (point === "after_intent") {
              await rename(sub, sub + "-moved");
              await symlink(outside, sub, "junction");
            } else {
              await rename(sub, escaped);
              await symlink(escaped, sub, "junction");
            }
          })).body;
        } finally { await holder.close(); }
        await delay(300);
        watcher.close();
        if (point === "after_intent") {
          assert.deepEqual(seen, [], `${label} ${kind}: nothing created outside the vault`);
          assert.deepEqual(await readdir(outside), [], `${label} ${kind}: the outside folder stays empty`);
        } else {
          const note = await readFile(path.join(escaped, `${label}.md`)).catch(() => undefined);
          assert.equal(note === undefined ? null : sha(note), kind === "create" ? null : sha(original),
            `${label} ${kind}: nothing published outside the vault`);
        }
        assert.notEqual(result.outcome, "committed", `${label} ${kind}: ` + JSON.stringify(result));
        assert.equal(result.refusal?.reasonCode, "headless_parent_directory_changed", `${label} ${kind}: ` + JSON.stringify(result));
        assert.equal(result.refusal?.mutationMayHaveApplied, false, `${label} ${kind}: ` + JSON.stringify(result));
        await removeLink(sub);
        await rm(sub + "-moved", { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
        record(`hardening ${label} folder swapped for a link at ${point} ${kind}`, true, `${result.outcome}/${result.refusal.reasonCode}`);
      });
    }
  }

  if (section("attribution")) {
    /** A foreign file is placed under the stage name (new inode) during the stop. */
    const foreignStage = async (kind, point, label, content, removed) => {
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
      if (removed) {
        assert.equal(body.refusal?.reasonCode, "publication_unconfirmed", label + " " + JSON.stringify(body));
        assert.equal(await bytes(stageName), undefined, label + ": empty unrecorded stage removed");
      } else {
        assert.equal(body.refusal?.reasonCode, "displaced_external_change", label + " " + JSON.stringify(body));
        const kept = await bytes(stageName);
        assert.ok(kept && placed.equals(kept), label + ": foreign file kept byte for byte");
        await rm(path.join(vault, stageName));
      }
      record("attribution " + label + " " + kind, true, removed ? "removed (empty, no identity)" : "kept");
    };
    for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
      const head = count => row => Buffer.from(row.nextContent).subarray(0, count);
      await foreignStage(kind, "stage_opened", "C1 one-byte prefix", head(1), false);
      await foreignStage(kind, "stage_opened", "C2 empty", "", true);
      await foreignStage(kind, "stage_opened", "C2b ten-byte prefix", head(10), false);
      await foreignStage(kind, "after_intent", "C3 prefix before any stage", head(3), false);
      await foreignStage(kind, "stage_created", "empty with recorded identity", "", false);
      if (kind === "replace") await foreignStage(kind, "after_stage", "C6 base copy", original, false);
      // Another writer, such as Sync, brings the sealed bytes: never attributed to the MCP.
      {
        const { relative, row, body } = await stopAndResume(kind, "after_intent", "Independent", (relative, row) => replaceFile(relative, row.nextContent));
        assert.equal(body.outcome, "failed", JSON.stringify(body));
        assert.equal(body.refusal?.reasonCode, "matching_bytes_unattributed", JSON.stringify(body));
        assert.equal(await digestOf(relative), row.afterSha256);
        assert.deepEqual(intents(relative).map(item => [item.state, item.reason]), [["unconfirmed", "matching_bytes_unattributed"]]);
        assert.deepEqual(await stages(), []);
        record("attribution independent bytes " + kind, true, "unconfirmed, matching_bytes_unattributed");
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
          [stageName] = (await stages()).filter(name => name.startsWith(path.posix.dirname(relative) + "/.optimike-"));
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
} catch (error) {
  record("failure", false, error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  for (const pid of started) kill(pid);
  for (const item of outcomes) console.log(`${item.ok ? "PASS" : "FAIL"} ${item.name}${item.detail ? " — " + item.detail : ""}`);
  console.log(`Half-written notes: ${halfWritten.count}/${halfWritten.trials}. Replacement publishable: ${replaceable}.`);
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
