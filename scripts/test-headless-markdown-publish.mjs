import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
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
const section = name => !only || only.includes(name);
const baseline = argument("baseline");
const trials = Number(argument("trials") ?? 2);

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
  try { return db.prepare("SELECT payload_json FROM obsidian_note_replace_plans").all().map(row => JSON.parse(row.payload_json)); }
  finally { db.close(); }
}

/** The sealed bytes of a plan, from the private plan journal. */
function sealed(planned) {
  const rows = planRows().filter(row => planned.planRef.includes(row.operationId));
  assert.equal(rows.length, 1, "one sealed row for " + planned.planRef);
  return rows[0];
}

let authority;
function intents(relative) {
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  return readHeadlessPublicationIntents(authority).filter(row => relative === undefined || row.path === relative);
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
      const before = await inventory();
      const createPath = `Allowed/Created-${++sequence}.md`;
      const createKey = key("create");
      const created = await plan(live, "create", createPath, createKey);
      assert.ok(!created.error && created.body.applyAllowed === true, JSON.stringify(created.body));
      const createRow = sealed(created.body);
      const createResult = await apply(live, "create", created.body, createKey);
      assert.equal(createResult.body.outcome, "committed", JSON.stringify(createResult.body));
      assert.equal(await digestOf(createPath), createRow.afterSha256);
      assert.deepEqual(intents(createPath).map(row => [row.kind, row.state, row.beforeSha256]), [["create", "published", null]]);
      const again = await apply(live, "create", created.body, createKey);
      assert.equal(again.body.outcome, "committed");
      assert.equal(intents(createPath).length, 1, "idempotent apply records one intent");
      if (replaceable) {
        for (const kind of ["replace", "text", "frontmatter"]) {
          const relative = await newNote(kind);
          const idempotencyKey = key(kind);
          const planned = await plan(live, kind, relative, idempotencyKey);
          assert.ok(!planned.error && planned.body.applyAllowed === true, JSON.stringify(planned.body));
          const row = sealed(planned.body);
          const result = await apply(live, kind, planned.body, idempotencyKey);
          assert.equal(result.body.outcome, "committed", JSON.stringify(result.body));
          const published = await bytes(relative);
          assert.equal(sha(published), row.afterSha256, "published bytes are the sealed bytes");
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
      // A seal is valid only for the fresh receipt it recorded: any other receipt refuses before the lock.
      const sealReceipt = "headless_markdown_seal_sync_receipt";
      await refuse("sync-absent", createKind, () => rm(receipt), sealReceipt);
      await refuse("sync-stale", createKind, () => freshReceipt({ heartbeatAt: new Date(Date.now() - 700_000).toISOString(),
        lastSuccessfulPull: { startedAt: new Date(Date.now() - 703_000).toISOString(), completedAt: new Date(Date.now() - 702_000).toISOString() } }),
      sealReceipt);
      await refuse("sync-running", createKind, () => freshReceipt({ state: "running" }), sealReceipt);
      await refuse("pull-too-old", createKind, () => freshReceipt({
        lastSuccessfulPull: { startedAt: new Date(Date.now() - 400_000).toISOString(), completedAt: new Date(Date.now() - 399_000).toISOString() } }),
      sealReceipt);
      await refuse("sync-renewed", createKind, async () => { await delay(5); await freshReceipt(); }, sealReceipt);
      // The same receipt is read again by the worker under the lock, before any intent.
      for (const [name, change] of [["running", () => freshReceipt({ state: "running" })], ["renewed", () => freshReceipt()], ["absent", () => rm(receipt)]]) {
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
          await mkdir(database, { recursive: true });
        }, "headless_publication_intent_unavailable", { restore: async () => {
          await rm(database, { recursive: true });
          if (existed) await rename(database + ".aside", database);
        } });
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
          const result = await paused(holder, kind, planned.body, idempotencyKey, point, () => action(relative));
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
        await run("readback-" + kind, kind, "after_exchange",
          relative => writeFile(path.join(vault, relative), "Overwritten after publication.\n"), async (body, relative) => {
            assert.notEqual(body.outcome, "committed", JSON.stringify(body));
            assert.equal(body.refusal?.mutationMayHaveApplied, true);
            assert.deepEqual(intents(relative).map(row => row.state), ["unconfirmed"]);
          });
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
    const points = ["before_intent", "after_intent", "after_stage", "after_exchange", "after_check", "after_receipt"];
    const expectations = {
      before_intent: { outcome: "rejected", published: false, intent: undefined },
      after_intent: { outcome: "failed", published: false, intent: "unconfirmed" },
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
            assert.deepEqual(await stages(), [], `${kind} ${point}: staging left`);
          } finally { await resumed.close(); }
        }
        record(`crash ${kind} ${point}`, true, `${trials} trials`);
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
