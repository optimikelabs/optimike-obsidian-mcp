import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { createFilesystemWriteAuthority } from "../dist/services/operations/headlessWriteAuthority.js";
import {
  confirmHeadlessPublication, readHeadlessPublicationIntents, readHeadlessPublicationWitnesses,
} from "../dist/services/operations/headlessOperationJournal.js";

// Tranche 14: explicit recovery, governed reversion and witnesses of headless
// Markdown publications. Synthetic vaults and receipts only. Usage:
//   node scripts/test-headless-markdown-recovery.mjs [--only=inert,surface,...] [--baseline=<tranche 13 checkout>] [--trials=N] [--points=a,b]
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const section = name => !only || only.includes(name);
const baseline = argument("baseline");
const trials = Number(argument("trials") ?? 1);

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "md-recovery-")));
const vault = path.join(scratch, "vault");
const receipt = path.join(scratch, "receipt.json");
const state = path.join(scratch, "state");
const authorityDirectory = path.join(state, "optimike-mcp", "headless");
const entry = root => fileURLToPath(new URL("dist/index.js", pathToFileURL(root + path.sep)));
const repository = fileURLToPath(new URL("..", import.meta.url));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const original = "﻿---\r\nlabel: old\r\n---\r\n\r\nOriginal body.\r\n";
const families = ["note-replace", "text-patch", "frontmatter-patch", "note-create"];
const tool = { replace: "obsidian_note_replace", text: "obsidian_text_patch", frontmatter: "obsidian_frontmatter_patch",
  create: "obsidian_note_create", revert: "obsidian_operation_revert" };
const base = {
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
const enabled = { OBSIDIAN_HEADLESS_MARKDOWN_RECOVERY: "true", OBSIDIAN_HEADLESS_MARKDOWN_REVERT: "true" };
const started = new Set();
let sequence = 0;
const tally = { trials: 0, halfWritten: 0, overwritten: 0 };

async function server(overrides = {}, root = repository) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry(root)], cwd: scratch,
    env: { ...process.env, ...base, ...enabled, ...overrides }, stderr: "ignore" });
  const client = new Client({ name: "synthetic-markdown-recovery", version: "1" });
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

const names = async instance => new Set((await instance.client.listTools()).tools.map(item => item.name));

async function freshReceipt(overrides = {}) {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) }, ...overrides }));
}

const key = label => `recovery-${label}-${process.pid}-${++sequence}`;

async function plan(instance, kind, relative, idempotencyKey, options = {}) {
  const args = kind === "replace" ? { path: relative, idempotencyKey, expectedBeforeSha256: sha(original),
    nextContent: options.nextContent ?? original.replace("Original body.", "Changed body.") }
    : kind === "text" ? { path: relative, idempotencyKey, operations: [{ op: "replace_literal", search: "Original body.", replacement: "Patched body." }] }
    : kind === "create" ? { path: relative, idempotencyKey, content: options.content ?? "New note.\nSecond line.\n" }
    : { path: relative, idempotencyKey, operationRef: options.operationRef };
  const result = await call(instance, tool[kind] + "_plan", args);
  assert.ok(!result.error, `${kind} plan ${JSON.stringify(result.body)}`);
  return result.body;
}

const apply = (instance, kind, planned, idempotencyKey) => call(instance, tool[kind] + "_apply", { planRef: planned.planRef, idempotencyKey });
const recover = (instance, kind, planned, idempotencyKey) => call(instance, tool[kind] + "_recover", { planRef: planned.planRef, idempotencyKey });
const status = (instance, kind, planned) => call(instance, tool[kind] + "_status", { planRef: planned.planRef });

function planRows() {
  const file = path.join(authorityDirectory, readdirSync(authorityDirectory).find(name => name.endsWith(".markdown-plans")));
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT payload_json FROM obsidian_note_replace_plans").all().map(row => JSON.parse(row.payload_json)); }
  finally { db.close(); }
}
const sealed = planned => planRows().find(row => planned.planRef.endsWith(row.operationId));

let authority;
const intents = relative => {
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  return readHeadlessPublicationIntents(authority).filter(row => relative === undefined || row.path === relative);
};
const witnesses = () => {
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  return readHeadlessPublicationWitnesses(authority);
};
function dispatchRows() {
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  const db = new DatabaseSync(authority.journal, { readOnly: true });
  try { return db.prepare("SELECT count(*) AS n FROM headless_publication_dispatch").get().n; }
  catch { return 0; } finally { db.close(); }
}

async function bytes(relative) {
  try { return await readFile(path.join(vault, relative)); } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}
const digestOf = async relative => { const value = await bytes(relative); return value === undefined ? null : sha(value); };

async function stages() {
  const found = [];
  const walk = async relative => {
    for (const item of await readdir(path.join(vault, relative), { withFileTypes: true })) {
      const next = relative ? relative + "/" + item.name : item.name;
      if (item.isDirectory()) await walk(next);
      else if (/^\.optimike-|\.mcp-write-|\.mcp-exchange-|\.mcp-tx-|\.bak$/u.test(item.name)) found.push(next);
    }
  };
  await walk("");
  return found.sort();
}

/** The stage name journaled for the last publication intent at this path. */
function stageName(relative) {
  authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
  const id = intents(relative).at(-1).operationId;
  const db = new DatabaseSync(path.join(path.dirname(authority.journal), "recovery", authority.binding, "images.sqlite"), { readOnly: true });
  try { return db.prepare("SELECT stageName FROM before_write WHERE id = ?").get(id).stageName; } finally { db.close(); }
}

/** A publication (or a revert of a creation) stopped for real at one point. */
async function interrupted(kind, label, point, overrides = {}) {
  const setup = await server();
  let relative, planned, idempotencyKey;
  try {
    if (kind === "revert") {
      const source = await published(setup, "create", label);
      relative = source.relative;
      idempotencyKey = key("revert-" + label);
      planned = await plan(setup, "revert", relative, idempotencyKey, { operationRef: source.planned.planRef });
    } else if (kind === "rerevert") {
      // The revert of a removal is a creation: a byte publication that recover can resume.
      const source = await published(setup, "create", label);
      relative = source.relative;
      const first = key("removal-" + label);
      const removal = await plan(setup, "revert", relative, first, { operationRef: source.planned.planRef });
      assert.equal((await apply(setup, "revert", removal, first)).body.outcome, "committed");
      idempotencyKey = key("rerevert-" + label);
      planned = await plan(setup, "revert", relative, idempotencyKey, { operationRef: removal.planRef });
    } else {
      await freshReceipt();
      relative = await newNote(label);
      idempotencyKey = key(label);
      planned = await plan(setup, "replace", relative, idempotencyKey);
    }
  } finally { await setup.close(); }
  const holder = await pausing(point, overrides);
  const pending = apply(holder, kind === "rerevert" ? "revert" : kind, planned, idempotencyKey).catch(() => undefined);
  const worker = Number(await waitFor(holder.marker));
  kill(holder.pid);
  kill(worker);
  await Promise.all([gone(holder.pid), gone(worker), pending]);
  started.delete(holder.pid);
  return { relative, planned, idempotencyKey };
}

/** Names, digests and identities of a note and of every stage-like entry. */
async function vaultState(relative) {
  const names = [relative, ...await stages()];
  return JSON.stringify(await Promise.all(names.map(async name => {
    const entry = await lstat(path.join(vault, name), { bigint: true }).catch(() => undefined);
    return [name, entry ? `${entry.ino}:${entry.birthtimeNs}` : null, await digestOf(name)];
  })));
}

/** Every leftover entry is a retained witness of the journal, byte for byte. */
async function accounted(label) {
  const retained = witnesses().filter(item => item.state === "retained");
  for (const leftover of await stages()) {
    const match = retained.find(item => leftover.endsWith("/" + item.name));
    assert.ok(match, `${label}: unaccounted vault entry ${leftover}`);
    // An entry unreadable when the bounded settlement recorded it has no digest.
    if (match.sha256 === "" && match.reason === "headless_transient_filesystem_limit") continue;
    assert.equal(sha(await bytes(leftover)), match.sha256, `${label}: witness bytes differ from the journal`);
  }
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

let pauses = 0;
async function pausing(point, overrides = {}) {
  const marker = path.join(scratch, `pause-${++pauses}`);
  const instance = await server({ ...overrides, OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: `${point}:${marker}` });
  return Object.assign(instance, { marker });
}

/** Apply until a pause point, act there, then let the worker continue. */
async function paused(instance, kind, planned, idempotencyKey, action, run = apply) {
  const pending = run(instance, kind, planned, idempotencyKey);
  await waitFor(instance.marker);
  await action();
  await rm(instance.marker, { force: true });
  return pending;
}

/** Status until the interrupted attempt has been classified (terminal or held). */
async function observed(instance, kind, planned, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await status(instance, kind, planned);
    assert.ok(!result.error, JSON.stringify(result.body));
    if (result.body.phase === "terminal" || Date.now() > deadline) return result.body;
    await delay(200);
  }
}

async function newNote(label, content = original) {
  const relative = `Allowed/${label}-${++sequence}.md`;
  await writeFile(path.join(vault, relative), content);
  return relative;
}

/** A committed publication to revert. */
async function published(instance, kind, label) {
  await freshReceipt();
  const relative = kind === "create" ? `Allowed/${label}-${++sequence}.md` : await newNote(label);
  const idempotencyKey = key(label);
  const planned = await plan(instance, kind, relative, idempotencyKey);
  const result = await apply(instance, kind, planned, idempotencyKey);
  assert.equal(result.body.outcome, "committed", JSON.stringify(result.body));
  return { relative, planned, before: kind === "create" ? undefined : await readFile(path.join(vault, relative)).then(() => original) };
}

const outcomes = [];
const record = (name, ok, detail = "") => outcomes.push({ name, ok, detail });
let replaceable = false;

try {
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await freshReceipt();

  if (section("inert")) {
    // Without the recovery and revert opt-ins, every profile matches tranche 13.
    const profiles = (await import("../dist/mcp-server/toolProfiles.js")).TOOL_PROFILE_IDS;
    const off = { OBSIDIAN_HEADLESS_MARKDOWN_RECOVERY: "false", OBSIDIAN_HEADLESS_MARKDOWN_REVERT: "false" };
    const settings = [off, { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "" },
      { OBSIDIAN_RUNTIME_MODE: "headless-readonly" }, { MCP_WRITE_MODE: "readonly" }];
    for (const setting of settings) {
      for (const profile of profiles) {
        const overrides = { ...setting, MCP_TOOL_PROFILE: profile };
        const candidate = await server(overrides);
        let measured;
        try {
          measured = [...await names(candidate)].sort();
          for (const name of measured) assert.ok(!/_recover$|^obsidian_operation_revert_/u.test(name) || !/^(obsidian_note_replace|obsidian_text_patch|obsidian_frontmatter_patch|obsidian_operation_revert)_/u.test(name), name);
        } finally { await candidate.close(); }
        if (baseline) {
          const reference = await server(overrides, baseline);
          try { assert.deepEqual(measured, [...await names(reference)].sort(), JSON.stringify(overrides)); }
          finally { await reference.close(); }
        }
      }
    }
    // Publications without the opt-in record no dispatch row and no witness.
    const plain = await server(off);
    try {
      await freshReceipt();
      const relative = `Allowed/Plain-${++sequence}.md`;
      const idempotencyKey = key("plain");
      const planned = await plan(plain, "create", relative, idempotencyKey);
      assert.equal(sealed(planned).headlessMarkdown.revertBefore, undefined);
      if (process.platform !== "win32") {
        const note = await newNote("PlainReplace");
        const replacement = await plan(plain, "replace", note, key("plain-replace"));
        assert.equal(sealed(replacement).headlessMarkdown.revertBefore, undefined, "no retained image without the revert opt-in");
      }
      assert.equal((await apply(plain, "create", planned, idempotencyKey)).body.outcome, "committed");
      assert.equal(dispatchRows(), 0, "no dispatch tracking without the opt-in");
      assert.deepEqual(witnesses(), []);
    } finally { await plain.close(); }
    if (baseline) {
      const load = (root, module) => import(pathToFileURL(path.join(root, "dist/mcp-server", module + ".js")).href);
      const [reference, candidate, registry] = await Promise.all([load(baseline, "toolProfiles"), load(repository, "toolProfiles"), load(baseline, "toolSurfaceRegistry")]);
      let cases = 0;
      for (const registrationMode of registry.TOOL_REGISTRATION_MODES) {
        for (const planningOnlyFamilies of [[], families]) {
          for (const publishingFamilies of [[], families]) {
            const availableNames = registry.compileToolNames({ registrationMode, planningOnlyFamilies, publishingFamilies });
            for (const profile of reference.TOOL_PROFILE_IDS) {
              const fixture = { profile, registrationMode, planningOnlyFamilies, publishingFamilies };
              assert.deepEqual(candidate.compileToolProfile(fixture), reference.compileToolProfile(fixture), JSON.stringify(fixture));
              const concrete = { profile, availableNames, planningOnlyFamilies, publishingFamilies };
              assert.deepEqual(candidate.selectAvailableToolProfileNames(concrete), reference.selectAvailableToolProfileNames(concrete));
              cases++;
            }
          }
        }
      }
      record("inert", true, `${settings.length * profiles.length} live surfaces and ${cases} static cases match tranche 13`);
    } else record("inert", true, "no recover or revert tool without the opt-ins (no baseline comparison)");
  }

  const live = await server();
  try {
    const available = await names(live);
    replaceable = available.has("obsidian_note_replace_apply");
    if (section("surface")) {
      assert.equal(replaceable, process.platform !== "win32");
      for (const prefix of [tool.replace, tool.text, tool.frontmatter]) assert.equal(available.has(prefix + "_recover"), replaceable, prefix);
      assert.ok(!available.has(tool.create + "_recover"), "creation has no recover role");
      for (const role of ["plan", "apply", "status", "recover"]) assert.ok(available.has(`${tool.revert}_${role}`), role);
      const without = await server({ OBSIDIAN_HEADLESS_MARKDOWN_RECOVERY: "false" });
      try {
        const subset = await names(without);
        assert.ok(subset.has(tool.revert + "_apply") && !subset.has(tool.revert + "_recover"), "revert without recovery has no recover");
        for (const prefix of [tool.replace, tool.text, tool.frontmatter]) assert.ok(!subset.has(prefix + "_recover"), prefix);
      } finally { await without.close(); }
      record("surface", true, replaceable ? "recover for replace, text and frontmatter; revert family" : "revert family; no replacement here");
    }

    if (section("revert")) {
      // Creation: the revert removes exactly the created note, and its own revert recreates it.
      const created = await published(live, "create", "RevertCreate");
      const createdBytes = await bytes(created.relative);
      const revertKey = key("revert-create");
      const revertPlan = await plan(live, "revert", created.relative, revertKey, { operationRef: created.planned.planRef });
      assert.equal(revertPlan.restores, "absence");
      assert.equal(revertPlan.applyAllowed, true, JSON.stringify(revertPlan));
      const reverted = await apply(live, "revert", revertPlan, revertKey);
      assert.equal(reverted.body.outcome, "committed", JSON.stringify(reverted.body));
      assert.equal(await bytes(created.relative), undefined);
      assert.deepEqual(intents(created.relative).map(row => [row.kind, row.state]), [["create", "published"], ["remove", "published"]]);
      assert.equal((await apply(live, "revert", revertPlan, revertKey)).body.outcome, "committed", "idempotent revert");
      const wrongKey = await apply(live, "revert", revertPlan, key("wrong"));
      assert.ok(wrongKey.error && /headless_revert_plan_mismatch/u.test(JSON.stringify(wrongKey.body)), JSON.stringify(wrongKey.body));
      assert.equal(intents(created.relative).length, 2);
      const againKey = key("revert-revert");
      const again = await plan(live, "revert", created.relative, againKey, { operationRef: revertPlan.planRef });
      assert.equal((await apply(live, "revert", again, againKey)).body.outcome, "committed");
      assert.ok((await bytes(created.relative)).equals(createdBytes), "revert of the revert recreates the exact bytes");
      // Replacement: the exact earlier bytes come back (BOM and CRLF).
      if (replaceable) {
        for (const kind of ["replace", "text"]) {
          const source = await published(live, kind, "Revert-" + kind);
          const k = key("revert-" + kind);
          const inverse = await plan(live, "revert", source.relative, k, { operationRef: source.planned.planRef });
          assert.equal(inverse.restores, "before-bytes");
          assert.equal((await apply(live, "revert", inverse, k)).body.outcome, "committed");
          assert.ok((await bytes(source.relative)).equals(Buffer.from(original)), "exact original bytes restored");
          assert.deepEqual(intents(source.relative).map(row => [row.kind, row.state, row.afterSha256]),
            [["replace", "published", sealed(source.planned).afterSha256 ?? intents(source.relative)[0].afterSha256], ["replace", "published", sha(original)]]);
        }
      }
      // Refusals: a source that is not a verified publication.
      const unapplied = await plan(live, "create", `Allowed/Unapplied-${++sequence}.md`, key("unapplied"));
      const refusedSource = await call(live, tool.revert + "_plan", { path: unapplied.path, operationRef: unapplied.planRef, idempotencyKey: key("refused") });
      assert.ok(refusedSource.error && /headless_revert_source_unverified/u.test(JSON.stringify(refusedSource.body)), JSON.stringify(refusedSource.body));
      record("revert", true, replaceable ? "creation, revert of revert, replace and text restored exactly" : "creation and revert of revert restored exactly");
    }

    if (section("external")) {
      // A note changed by anyone after the publication is never overwritten.
      const kinds = replaceable ? ["create", "replace"] : ["create"];
      for (const kind of kinds) {
        // 1. Changed before the revert is planned.
        const first = await published(live, kind, "External-plan-" + kind);
        await writeFile(path.join(vault, first.relative), "External edit.\n");
        const refused = await call(live, tool.revert + "_plan", { path: first.relative, operationRef: first.planned.planRef, idempotencyKey: key("ext") });
        assert.ok(refused.error && /headless_revert_target_changed/u.test(JSON.stringify(refused.body)), JSON.stringify(refused.body));
        assert.equal((await bytes(first.relative)).toString(), "External edit.\n");
        // 2. Changed between the revert plan and its apply.
        const second = await published(live, kind, "External-apply-" + kind);
        const k2 = key("ext-apply");
        const inverse = await plan(live, "revert", second.relative, k2, { operationRef: second.planned.planRef });
        await writeFile(path.join(vault, second.relative), "External edit.\n");
        const blocked = await apply(live, "revert", inverse, k2);
        assert.notEqual(blocked.body.outcome, "committed");
        assert.equal(blocked.body.refusal?.mutationMayHaveApplied, false, JSON.stringify(blocked.body));
        assert.equal((await bytes(second.relative)).toString(), "External edit.\n");
        // 3. Changed after the last CAS, just before the exchange or move.
        const third = await published(live, kind, "External-race-" + kind);
        const k3 = key("ext-race");
        const holder = await pausing("before_exchange");
        try {
          const raced = await plan(holder, "revert", third.relative, k3, { operationRef: third.planned.planRef });
          const result = await paused(holder, "revert", raced, k3, () => writeFile(path.join(vault, third.relative), "Late external edit.\n"));
          assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
          assert.equal((await bytes(third.relative)).toString(), "Late external edit.\n", "external bytes survive the race");
          await accounted("race " + kind);
        } finally { await holder.close(); }
      }
      // 4. Same bytes, another file, renamed onto the path just before the move:
      // the removal moves it back, it is not the published note.
      {
        const fourth = await published(live, "create", "External-same-bytes");
        const file = path.join(vault, fourth.relative);
        const k4 = key("ext-same");
        const holder = await pausing("before_exchange");
        try {
          const raced = await plan(holder, "revert", fourth.relative, k4, { operationRef: fourth.planned.planRef });
          let other;
          const result = await paused(holder, "revert", raced, k4, async () => {
            await writeFile(file + ".same", await readFile(file));
            await rename(file + ".same", file);
            other = String((await lstat(file, { bigint: true })).ino);
          });
          assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
          assert.equal(String((await lstat(file, { bigint: true })).ino), other, "the other file is back at its path");
        } finally { await holder.close(); }
      }
      record("external", true, `plan, apply and last-moment changes refused for ${kinds.join(" and ")}`);
    }

    if (section("witness")) {
      // Two writers act between the effect and its check: the displaced bytes
      // are kept as a witness and accounted for, never deleted.
      const kind = "create";
      const source = await published(live, kind, "Witness");
      const k = key("witness");
      const holder = await pausing("after_exchange");
      try {
        const inverse = await plan(holder, "revert", source.relative, k, { operationRef: source.planned.planRef });
        const result = await paused(holder, "revert", inverse, k, async () => {
          const [stage] = (await stages()).filter(name => name.startsWith(path.posix.dirname(source.relative)));
          assert.ok(stage, "the moved note is staged");
          await writeFile(path.join(vault, stage), "Displaced external edit.\n");
          await writeFile(path.join(vault, source.relative), "Recreated externally.\n");
        });
        assert.equal(result.body.outcome, "failed", JSON.stringify(result.body));
        assert.equal(result.body.refusal?.mutationMayHaveApplied, true);
        assert.equal((await bytes(source.relative)).toString(), "Recreated externally.\n");
        const retained = witnesses().filter(item => item.state === "retained");
        assert.equal(retained.length, 1, JSON.stringify(retained));
        assert.equal(retained[0].sha256, sha("Displaced external edit.\n"));
        assert.equal((await stages()).length, 1, "the evidence is still on disk");
        await accounted("witness");
      } finally { await holder.close(); }
      record("witness", true, "displaced bytes retained and accounted for");
    }

    if (section("confirmation")) {
      // A late, exact proof replaces "unconfirmed"; anything else does not.
      await freshReceipt();
      const relative = `Allowed/Late-${++sequence}.md`;
      const k = key("late");
      const holder = await pausing("after_exchange");
      let planned;
      try {
        planned = await plan(holder, "create", relative, k);
        const result = await paused(holder, "create", planned, k, () => writeFile(path.join(vault, relative), "Overwritten.\n"));
        assert.equal(result.body.outcome, "failed", JSON.stringify(result.body));
      } finally { await holder.close(); }
      const [intent] = intents(relative);
      assert.equal(intent.state, "unconfirmed");
      authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
      assert.equal(confirmHeadlessPublication(authority, intent.operationId, sha("Overwritten.\n")), false);
      assert.equal(intents(relative)[0].state, "unconfirmed");
      assert.equal(confirmHeadlessPublication(authority, intent.operationId, intent.afterSha256), true);
      assert.equal(intents(relative)[0].state, "published");
      // C1: an unknown operation is never confirmed, even with another intent's exact digest.
      const unknownId = "0".repeat(64);
      assert.ok(!readHeadlessPublicationIntents(authority).some(row => row.operationId === unknownId));
      assert.equal(confirmHeadlessPublication(authority, unknownId, intent.afterSha256), false,
        "C1: another operation's exact digest cannot confirm an unknown intent");
      // C5: the next page starts strictly after the cursor rank.
      const next = readHeadlessPublicationIntents(authority, intent.rank, 1);
      assert.ok(next.every(row => row.rank > intent.rank), "C5: resuming after a publication rank must exclude that rank");
      // C3: without the recovery opt-in no dispatch is journaled. The producer
      // stops after its intent, before its exchange or link; another writer
      // brings the sealed bytes. Status leaves it unattributed, and the exact
      // digest confirms nothing: this producer never published. (With the
      // opt-in, the unsent dispatch settles it as not published.)
      const untracked = { OBSIDIAN_HEADLESS_MARKDOWN_RECOVERY: "false" };
      for (const kind of replaceable ? ["create", "replace"] : ["create"]) {
        const prep = await server(untracked);
        let target, unsent, kUnsent;
        try {
          await freshReceipt();
          target = kind === "create" ? `Allowed/Unsent-${++sequence}.md` : await newNote("Unsent");
          kUnsent = key("unsent-" + kind);
          unsent = await plan(prep, kind, target, kUnsent);
        } finally { await prep.close(); }
        const stopper = await pausing("after_intent", untracked);
        const pendingApply = apply(stopper, kind, unsent, kUnsent).catch(() => undefined);
        const worker = Number(await waitFor(stopper.marker));
        kill(stopper.pid);
        kill(worker);
        await Promise.all([gone(stopper.pid), gone(worker), pendingApply]);
        started.delete(stopper.pid);
        const sealedBytes = Buffer.from(sealed(unsent).nextContent, "utf8");
        assert.equal(sha(sealedBytes), sealed(unsent).afterSha256, `C3 ${kind}: the exact sealed bytes`);
        await writeFile(path.join(vault, target + ".copy"), sealedBytes);
        await rename(path.join(vault, target + ".copy"), path.join(vault, target));
        const settled = await server(untracked);
        try { await observed(settled, kind, unsent); } finally { await settled.close(); }
        const [unsentIntent] = intents(target);
        assert.equal(unsentIntent.state, "unconfirmed", `C3 ${kind}: ${JSON.stringify(unsentIntent)}`);
        assert.equal(unsentIntent.reason, "matching_bytes_unattributed", `C3 ${kind}: ${JSON.stringify(unsentIntent)}`);
        assert.equal(confirmHeadlessPublication(authority, unsentIntent.operationId, sha(sealedBytes)), false,
          `C3 ${kind}: another writer's copy of the sealed bytes cannot confirm an undispatched publication`);
        assert.equal(intents(target)[0].state, "unconfirmed", `C3 ${kind}: still unconfirmed`);
      }
      // An intent proven not published is never confirmed, even with its exact digest.
      const never = `Allowed/Never-${++sequence}.md`;
      const kNever = key("never");
      const runner = await pausing("after_stage");
      try {
        const neverPlan = await plan(runner, "create", never, kNever);
        await paused(runner, "create", neverPlan, kNever, () => freshReceipt({ state: "running" }));
      } finally { await runner.close(); }
      await freshReceipt();
      const [neverIntent] = intents(never);
      assert.equal(neverIntent.state, "not_published");
      assert.equal(confirmHeadlessPublication(authority, neverIntent.operationId, neverIntent.afterSha256), false);
      assert.equal(intents(never)[0].state, "not_published");
      assert.equal((await status(live, "create", planned)).body.outcome, "failed", "status of a family without recovery is unchanged");
      if (replaceable) {
        // Explicit recover observes the exact published bytes again.
        const note = await newNote("LateReplace");
        const k2 = key("late-replace");
        const replacer = await pausing("after_exchange");
        let replacement, exact;
        try {
          replacement = await plan(replacer, "replace", note, k2);
          exact = Buffer.from(sealed(replacement).nextContent, "utf8");
          await paused(replacer, "replace", replacement, k2, () => writeFile(path.join(vault, note), "Overwritten.\n"));
        } finally { await replacer.close(); }
        assert.equal(intents(note)[0].state, "unconfirmed");
        const stillChanged = await recover(live, "replace", replacement, k2);
        assert.equal(stillChanged.body.outcome, "failed", JSON.stringify(stillChanged.body));
        assert.equal((await bytes(note)).toString(), "Overwritten.\n", "recover never writes an unconfirmed publication");
        // The same version arrives again (for example through Sync): exact proof.
        await writeFile(path.join(vault, note), exact);
        const confirmed = await recover(live, "replace", replacement, k2);
        assert.equal(confirmed.body.outcome, "committed", JSON.stringify(confirmed.body));
        assert.ok((await bytes(note)).equals(exact));
        assert.equal(intents(note)[0].state, "published");
        // Another file with the exact bytes is not the published file: no confirmation.
        const other = await newNote("LateOther");
        const k3 = key("late-other");
        const replacer2 = await pausing("after_exchange");
        let replacement2, exact2;
        try {
          replacement2 = await plan(replacer2, "replace", other, k3);
          exact2 = Buffer.from(sealed(replacement2).nextContent, "utf8");
          await paused(replacer2, "replace", replacement2, k3, () => writeFile(path.join(vault, other), "Overwritten.\n"));
        } finally { await replacer2.close(); }
        await writeFile(path.join(vault, other + ".tmp"), exact2);
        await rename(path.join(vault, other + ".tmp"), path.join(vault, other));
        const unattributed = await recover(live, "replace", replacement2, k3);
        assert.equal(unattributed.body.outcome, "failed", JSON.stringify(unattributed.body));
        assert.equal(intents(other)[0].state, "unconfirmed", "another file with the same bytes is not attributed");
        record("confirmation", true, "exact digest or exact bytes confirm; anything else stays unconfirmed");
      } else record("confirmation", true, "exact digest confirms, other digest refused");
    }
  } finally { await live.close(); }

  if (section("crashes")) {
    // Real stops of the server and its lock worker at each point, then status
    // and explicit recovery from a new server.
    const points = argument("points")?.split(",") ?? ["after_intent", "after_stage", "before_exchange", "after_dispatch", "after_exchange", "after_check"];
    const unsent = new Set(["after_intent", "after_stage", "before_exchange"]);
    const scenarios = [
      ...(replaceable ? [{ kind: "replace", recoverable: true }] : []),
      { kind: "create", recoverable: false },
      { kind: "revert", recoverable: true, source: "create" },
      ...(replaceable ? [{ kind: "revert", recoverable: true, source: "replace" }] : []),
    ];
    for (const scenario of scenarios) {
      for (const point of points) {
        for (let trial = 1; trial <= trials; trial++) {
          const setup = await server();
          let relative, planned, idempotencyKey, before, after;
          try {
            if (scenario.kind === "revert") {
              const source = await published(setup, scenario.source, "CrashRevert-" + point);
              relative = source.relative;
              before = await digestOf(relative);
              idempotencyKey = key("crash-revert");
              planned = await plan(setup, "revert", relative, idempotencyKey, { operationRef: source.planned.planRef });
              after = scenario.source === "create" ? null : sha(original);
            } else {
              await freshReceipt();
              relative = scenario.kind === "create" ? `Allowed/Crash-${point}-${++sequence}.md` : await newNote("Crash-" + point);
              before = await digestOf(relative);
              idempotencyKey = key("crash");
            }
          } finally { await setup.close(); }
          const witnessCount = witnesses().length;
          const holder = await pausing(point);
          if (!planned) planned = await plan(holder, scenario.kind, relative, idempotencyKey);
          if (after === undefined) after = sealed(planned).afterSha256;
          const pending = apply(holder, scenario.kind, planned, idempotencyKey).catch(() => undefined);
          const worker = Number(await waitFor(holder.marker));
          kill(holder.pid);
          kill(worker);
          await Promise.all([gone(holder.pid), gone(worker), pending]);
          started.delete(holder.pid);
          tally.trials++;
          const atStop = await digestOf(relative);
          if (![before, after].includes(atStop)) tally.halfWritten++;
          assert.ok([before, after].includes(atStop), `${scenario.kind} ${point}: half-written note`);
          const resumed = await server();
          try {
            if (point === "after_dispatch" && scenario.recoverable) {
              // Recover called before any status, once the dead attempt is marked
              // interrupted: a recorded dispatch is never resumed.
              await delay(2_500);
              const direct = await recover(resumed, scenario.kind, planned, idempotencyKey);
              assert.equal(direct.body.outcome, "failed", `${scenario.kind} after_dispatch direct recover: ${JSON.stringify(direct.body)}`);
              assert.equal(await digestOf(relative), before, "a dispatched publication is not resumed");
            }
            const label = `${scenario.kind}${scenario.source ? "(" + scenario.source + ")" : ""} ${point}`;
            const atStatus = await vaultState(relative);
            const first = await observed(resumed, scenario.kind, planned);
            if (scenario.recoverable && point !== "after_dispatch") {
              // With recovery, status only observes: the vault is untouched and recover settles.
              assert.equal(first.outcome, "outcome_unknown", `${label}: ${JSON.stringify(first)}`);
              assert.equal(first.recoveryAllowed, true);
              assert.equal(await vaultState(relative), atStatus, label + ": status never writes");
              const resumedResult = await recover(resumed, scenario.kind, planned, idempotencyKey);
              assert.equal(resumedResult.body.outcome, "committed", `${label} recover: ${JSON.stringify(resumedResult.body)}`);
              assert.equal(await digestOf(relative), after);
              const again = await recover(resumed, scenario.kind, planned, idempotencyKey);
              assert.equal(again.body.outcome, "committed", label + ": idempotent recover");
            } else if (point === "after_exchange" || point === "after_check") {
              assert.equal(first.outcome, "committed", `${label}: ${JSON.stringify(first)}`);
              assert.equal(await digestOf(relative), after);
            } else if (unsent.has(point)) {
              assert.equal(await digestOf(relative), before, label + ": status never writes");
              assert.equal(first.outcome, "rejected", `${label}: ${JSON.stringify(first)}`);
              assert.equal(first.refusal?.mutationMayHaveApplied, false, label);
            } else {
              // Dispatched but not exchanged: possibly visible, never "not published".
              assert.equal(first.outcome, "failed", `${label}: ${JSON.stringify(first)}`);
              assert.equal(first.refusal?.mutationMayHaveApplied, true);
              assert.equal(await digestOf(relative), before);
              if (scenario.recoverable) {
                const still = await recover(resumed, scenario.kind, planned, idempotencyKey);
                assert.equal(still.body.outcome, "failed", label + ": recover never invents a confirmation");
                assert.equal(await digestOf(relative), before);
              }
            }
            const states = intents(relative).map(row => row.state);
            assert.ok(!states.includes("intent"), `${label}: intent left open ${states}`);
            if (point === "after_dispatch") assert.equal(states.at(-1), "unconfirmed", label);
            await accounted(label);
            assert.equal(witnesses().length, witnessCount, label + ": no new witness");
          } finally { await resumed.close(); }
        }
        record(`crash ${scenario.kind}${scenario.source ? "(" + scenario.source + ")" : ""} ${point}`, true, `${trials} trial(s)`);
      }
    }
  }

  if (section("resume-refusals")) {
    // A resumable publication resumes only with a still valid seal, checked again
    // under the lock. A running Sync is a retry, as for a first apply; another
    // change settles it as not published. Windows uses the revert of a creation.
    const kind = replaceable ? "replace" : "revert";
    for (const [name, change, reason, point] of [
      ["receipt-running", () => freshReceipt({ state: "running" }), "headless_markdown_sync_running_retry"],
      ["receipt-running-under-lock", () => freshReceipt({ state: "running" }), "headless_markdown_sync_running_retry", "before_resume"],
      ["external-edit", relative => writeFile(path.join(vault, relative), "External edit.\n"), "headless_markdown_seal_basis"],
    ]) {
      const { relative, planned, idempotencyKey } = await interrupted(kind, "Resume-" + name, "after_intent");
      const witnessCount = witnesses().length;
      const resumed = point ? await pausing(point) : await server();
      try {
        assert.equal((await observed(resumed, kind, planned)).outcome, "outcome_unknown");
        let result;
        let expected = await digestOf(relative);
        if (point) {
          result = await paused(resumed, kind, planned, idempotencyKey, () => change(relative), recover);
        } else {
          await change(relative);
          expected = await digestOf(relative);
          result = await recover(resumed, kind, planned, idempotencyKey);
        }
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.equal(result.body.refusal?.reasonCode, reason, JSON.stringify(result.body));
        assert.equal(result.body.refusal?.mutationMayHaveApplied, false);
        assert.equal(await digestOf(relative), expected, "the refused recover changed nothing");
        await accounted("resume " + name);
        assert.equal(witnesses().length, witnessCount, "no new witness");
        if (reason === "headless_markdown_sync_running_retry") {
          // Nothing was settled: the same recover succeeds once Sync is idle.
          assert.equal(result.body.refusal.retryable, true);
          assert.equal(result.body.outcome, "outcome_unknown", JSON.stringify(result.body));
          assert.equal(intents(relative).at(-1).state, "intent");
          await freshReceipt();
          const plain = point ? await server() : resumed;
          try {
            const again = await recover(plain, kind, planned, idempotencyKey);
            assert.equal(again.body.outcome, "committed", JSON.stringify(again.body));
          } finally { if (plain !== resumed) await plain.close(); }
        } else assert.equal(intents(relative).at(-1).state, "not_published");
      } finally { await resumed.close(); }
      record(`resume refused ${kind} ${name}`, true, reason);
    }
  }

  if (section("retry")) {
    // The revert follows the tranche 13 rule: Sync running before its intent is
    // a retry of the same apply, before the lock and under it.
    for (const point of [undefined, "before_admission"]) {
      const setup = await server();
      let source, k, inverse;
      try {
        source = await published(setup, "create", "RetryRevert");
        k = key("retry-revert");
        inverse = await plan(setup, "revert", source.relative, k, { operationRef: source.planned.planRef });
      } finally { await setup.close(); }
      const holder = point ? await pausing(point) : await server();
      try {
        const before = await digestOf(source.relative);
        let result;
        if (point) result = await paused(holder, "revert", inverse, k, () => freshReceipt({ state: "running" }));
        else {
          await freshReceipt({ state: "running" });
          result = await apply(holder, "revert", inverse, k);
        }
        assert.equal(result.body.refusal?.reasonCode, "headless_markdown_sync_running_retry", JSON.stringify(result.body));
        assert.equal(result.body.refusal.retryable, true);
        assert.equal(result.body.phase, "planned", JSON.stringify(result.body));
        assert.equal(await digestOf(source.relative), before, "the retried revert changed nothing");
      } finally { await holder.close(); }
      await freshReceipt();
      const plain = await server();
      try {
        assert.equal((await apply(plain, "revert", inverse, k)).body.outcome, "committed");
        assert.equal(await bytes(source.relative), undefined);
      } finally { await plain.close(); }
      record(`retry revert ${point ?? "before the lock"}`, true, "headless_markdown_sync_running_retry, then committed");
    }
  }

  if (section("foreign")) {
    // A file another process leaves under the journaled stage name is never
    // removed: neither by status, nor by recover. Only an empty file without a
    // recorded identity, or the recorded identity itself, would be ours.
    const kinds = [...(replaceable ? ["replace"] : []), "revert", "rerevert"];
    for (const kind of kinds) {
      for (const label of ["one-byte", "copy-of-note"]) {
        const { relative, planned, idempotencyKey } = await interrupted(kind, "Foreign-" + label, "after_intent");
        const stage = path.join(path.dirname(path.join(vault, relative)), stageName(relative));
        // The copy is the note itself, or for the revert of a removal the bytes it would create.
        const content = label === "one-byte" ? Buffer.from("x") : kind === "rerevert"
          ? Buffer.from(sealed(planned).nextContent, "utf8") : await readFile(path.join(vault, relative));
        await writeFile(stage, content);
        const tool = kind === "rerevert" ? "revert" : kind;
        const identity = String((await lstat(stage, { bigint: true })).ino);
        const note = await digestOf(relative);
        const resumed = await server();
        try {
          const first = await observed(resumed, tool, planned);
          assert.equal(first.outcome, "outcome_unknown", JSON.stringify(first));
          assert.ok((await readFile(stage)).equals(content), "status kept the foreign file");
          const result = await recover(resumed, tool, planned, idempotencyKey);
          assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
          assert.ok((await readFile(stage)).equals(content), `${kind} ${label}: recover kept the foreign file`);
          assert.equal(String((await lstat(stage, { bigint: true })).ino), identity, "same file, not a copy");
          assert.equal(await digestOf(relative), note, "the note is unchanged");
          assert.ok(witnesses().some(item => item.name === path.basename(stage) && item.sha256 === sha(content)),
            "the foreign file is a recorded witness");
          await accounted(`foreign ${kind} ${label}`);
        } finally { await resumed.close(); }
        record(`foreign stage ${kind} ${label}`, true, "kept by status and recover");
      }
    }
  }

  if (section("window")) {
    // N6, N6b, N7, N8 of the third #311 review, on the tranche 14 paths: a file
    // changes between the check and the deletion. The entry goes to quarantine
    // first and is deleted only if it is still the expected file.
    const foreignFor = label => Buffer.from("Foreign " + label + ".\n");
    const keptAs = async foreign => (await Promise.all((await stages()).map(async name => [name, await bytes(name)])))
      .filter(([, value]) => value?.equals(foreign)).map(([name]) => name);
    // A recoverable byte publication on this platform: replace on Linux, the
    // revert of a removal (a creation) everywhere.
    const resumable = replaceable ? "replace" : "rerevert";
    for (const [name, point, act] of [
      ["N6 bytes into the empty unrecorded stage", "stage_opened", (stage, foreign) => writeFile(stage, foreign, { flag: "a" })],
      ["N6b file renamed onto the empty unrecorded stage", "stage_opened", async (stage, foreign) => {
        await writeFile(stage + ".other", foreign); await rename(stage + ".other", stage); }],
      ["N8 file renamed onto the recorded stage", "stage_written", async (stage, foreign) => {
        await writeFile(stage + ".other", foreign); await rename(stage + ".other", stage); }],
    ]) {
      const foreign = foreignFor(name);
      const { relative, planned, idempotencyKey } = await interrupted(resumable, "Window-" + point, point);
      const stage = path.join(path.dirname(path.join(vault, relative)), stageName(relative));
      const note = await digestOf(relative);
      const resumed = await pausing("recovery_before_clear");
      try {
        await delay(2_500);
        const kindOf = resumable === "rerevert" ? "revert" : resumable;
        const result = await paused(resumed, kindOf, planned, idempotencyKey, () => act(stage, foreign), recover);
        assert.notEqual(result.body.outcome, "committed", `${name}: ${JSON.stringify(result.body)}`);
        assert.equal(await digestOf(relative), note, name + ": the note is unchanged");
        assert.equal((await keptAs(foreign)).length, 1, name + ": the foreign bytes are kept");
        await accounted(name);
      } finally { await resumed.close(); }
      record(`window ${resumable} ${name}`, true, "kept in quarantine, recorded, not committed");
    }
    // N7: the base note displaced by the exchange is rewritten in place before its deletion.
    if (replaceable) {
      await freshReceipt();
      const relative = await newNote("Window-N7");
      const k = key("window-n7");
      const holder = await pausing("publish_before_clear");
      try {
        const planned = await plan(holder, "replace", relative, k);
        const result = await paused(holder, "replace", planned, k, async () => {
          // The journaled stage of this very operation: an earlier foreign copy of
          // the note may carry the same bytes under another name.
          const displaced = path.posix.join(path.posix.dirname(relative), stageName(relative));
          assert.equal(sha(await bytes(displaced)), sha(original), "the displaced base note is under its stage name");
          await writeFile(path.join(vault, displaced), foreignFor("N7"));
        });
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.equal(result.body.refusal?.mutationMayHaveApplied, true);
        assert.equal((await keptAs(foreignFor("N7"))).length, 1, "N7: the foreign bytes are kept");
        await accounted("N7");
      } finally { await holder.close(); }
      record("window replace N7 displaced note rewritten", true, "kept in quarantine, not committed");
    }
    // N8 on the removal: a file is renamed onto the moved note before its deletion.
    {
      const setup = await server();
      let source, k, inverse;
      try {
        source = await published(setup, "create", "Window-removal");
        k = key("window-removal");
        inverse = await plan(setup, "revert", source.relative, k, { operationRef: source.planned.planRef });
      } finally { await setup.close(); }
      const created = await bytes(source.relative);
      const holder = await pausing("publish_before_clear");
      try {
        const result = await paused(holder, "revert", inverse, k, async () => {
          const moved = path.posix.join(path.posix.dirname(source.relative), stageName(source.relative));
          assert.ok((await bytes(moved))?.equals(created), "the moved note is under its stage name");
          await writeFile(path.join(vault, moved + ".other"), foreignFor("removal N8"));
          await rename(path.join(vault, moved + ".other"), path.join(vault, moved));
        });
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.equal((await keptAs(foreignFor("removal N8"))).length, 1, "removal N8: the foreign file is kept");
        await accounted("removal N8");
      } finally { await holder.close(); }
      record("window revert(create) N8 file renamed onto the moved note", true, "kept in quarantine, not committed");
    }
  }

  if (section("identity")) {
    // Same bytes are not the published file: a revert is refused, nothing moves.
    for (const kind of [...(replaceable ? ["replace"] : []), "create"]) {
      const setup = await server();
      try {
        const source = await published(setup, kind, "Identity-" + kind);
        const file = path.join(vault, source.relative);
        const content = await readFile(file);
        await writeFile(file + ".tmp-other", content);
        await rename(file + ".tmp-other", file);
        const recreated = String((await lstat(file, { bigint: true })).ino);
        const refused = await call(setup, tool.revert + "_plan",
          { path: source.relative, operationRef: source.planned.planRef, idempotencyKey: key("identity") });
        assert.ok(refused.error && /headless_revert_identity_mismatch/u.test(JSON.stringify(refused.body)), JSON.stringify(refused.body));
        assert.ok((await readFile(file)).equals(content));
        assert.equal(String((await lstat(file, { bigint: true })).ino), recreated, "the other writer's file is untouched");
      } finally { await setup.close(); }
      record("identity " + kind, true, "headless_revert_identity_mismatch");
    }
  }

  if (section("displaced")) {
    // X3: someone replaces the note just before the revert of its creation moves
    // it, and the server stops before checking. Recover puts that file back at
    // its path when the path is free, otherwise keeps it as a witness.
    for (const free of [true, false]) {
      const setup = await server();
      let source, k, inverse;
      try {
        source = await published(setup, "create", "Displaced");
        k = key("displaced");
        inverse = await plan(setup, "revert", source.relative, k, { operationRef: source.planned.planRef });
      } finally { await setup.close(); }
      const file = path.join(vault, source.relative);
      const holder = await pausing("after_dispatch|after_exchange");
      const pending = apply(holder, "revert", inverse, k).catch(() => undefined);
      await waitFor(holder.marker);
      await writeFile(file + ".human", "Human edit.\n");
      await rename(file + ".human", file);
      const human = String((await lstat(file, { bigint: true })).ino);
      await rm(holder.marker, { force: true });
      await delay(100);
      const worker = Number(await waitFor(holder.marker));
      kill(holder.pid);
      kill(worker);
      await Promise.all([gone(holder.pid), gone(worker), pending]);
      started.delete(holder.pid);
      assert.equal(await bytes(source.relative), undefined, "the move took the human file");
      const hidden = path.posix.join(path.posix.dirname(source.relative), stageName(source.relative));
      if (!free) await writeFile(file, "Recreated meanwhile.\n");
      const resumed = await server();
      try {
        const first = await observed(resumed, "revert", inverse);
        assert.equal(first.outcome, "outcome_unknown", JSON.stringify(first));
        const result = await recover(resumed, "revert", inverse, k);
        assert.equal(result.body.outcome, "failed", JSON.stringify(result.body));
        assert.equal(result.body.refusal?.mutationMayHaveApplied, true);
        if (free) {
          assert.equal(result.body.refusal?.reasonCode, "displaced_external_change_restored", JSON.stringify(result.body));
          assert.equal((await bytes(source.relative)).toString(), "Human edit.\n");
          assert.equal(String((await lstat(file, { bigint: true })).ino), human, "the very human file is back");
          assert.ok(!(await stages()).includes(hidden), "nothing is left hidden");
        } else {
          assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", JSON.stringify(result.body));
          assert.equal((await bytes(source.relative)).toString(), "Recreated meanwhile.\n");
          await accounted("displaced kept");
          assert.ok(witnesses().some(item => item.sha256 === sha("Human edit.\n") && item.state === "retained"));
        }
      } finally { await resumed.close(); }
      record("displaced human note " + (free ? "restored" : "kept"), true, free ? "displaced_external_change_restored" : "displaced_external_change");
    }
  }

  if (section("policy")) {
    // The plan of a revert is authorized without content; the apply is
    // authorized again with the real bytes. A guarded size limit below them
    // refuses the apply although the plan passed, and nothing is written.
    const setup = await server();
    let source, removal;
    try {
      source = await published(setup, "create", "Policy");
      const first = key("policy-removal");
      removal = await plan(setup, "revert", source.relative, first, { operationRef: source.planned.planRef });
      assert.equal((await apply(setup, "revert", removal, first)).body.outcome, "committed");
    } finally { await setup.close(); }
    const limited = await server({ MCP_GUARDED_MAX_WRITE_CHARS: "4" });
    try {
      await freshReceipt();
      const k = key("policy-rerevert");
      const inverse = await plan(limited, "revert", source.relative, k, { operationRef: removal.planRef });
      const result = await apply(limited, "revert", inverse, k);
      assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
      assert.equal(await bytes(source.relative), undefined, "nothing was recreated");
    } finally { await limited.close(); }
    record("policy revert apply authorized with its real bytes", true, "guarded size limit refuses the apply");

    // A retained before image that no longer matches its sealed basis (a damaged
    // plan journal) is never restored.
    const prepare = await server();
    let damaged, removalPlan;
    try {
      damaged = await published(prepare, "create", "Damaged");
      const first = key("damaged-removal");
      removalPlan = await plan(prepare, "revert", damaged.relative, first, { operationRef: damaged.planned.planRef });
      assert.equal((await apply(prepare, "revert", removalPlan, first)).body.outcome, "committed");
    } finally { await prepare.close(); }
    const file = path.join(authorityDirectory, readdirSync(authorityDirectory).find(name => name.endsWith(".markdown-plans")));
    const db = new DatabaseSync(file);
    try {
      const rows = db.prepare("SELECT rowid, payload_json FROM obsidian_note_replace_plans").all();
      const row = rows.find(item => removalPlan.planRef.endsWith(JSON.parse(item.payload_json).operationId));
      const payload = JSON.parse(row.payload_json);
      assert.ok(payload.headlessMarkdown?.revertBefore, "the removal retained the created bytes");
      payload.headlessMarkdown.revertBefore = Buffer.from("Damaged image.\n").toString("base64");
      db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE rowid = ?").run(JSON.stringify(payload), row.rowid);
    } finally { db.close(); }
    const after = await server();
    try {
      await freshReceipt();
      const k = key("damaged-rerevert");
      const result = await call(after, tool.revert + "_plan", { path: damaged.relative, idempotencyKey: k, operationRef: removalPlan.planRef });
      assert.ok(result.error || result.body.applyAllowed === false, JSON.stringify(result.body));
      assert.equal(await bytes(damaged.relative), undefined, "nothing was restored");
    } finally { await after.close(); }
    record("policy damaged before image never restored", true, "revert plan refused");
  }

  if (section("review2")) {
    // Cases of the second independent review of the tranche 14 recovery.
    const names = relative => {
      const stage = path.posix.join(path.posix.dirname(relative), stageName(relative));
      return { stage, quarantine: stage.replace(/\.tmp$/u, ".quarantine") };
    };
    const probe = async label => {
      const instance = await server();
      try { await published(instance, "create", label); } finally { await instance.close(); }
    };

    // N3b: the moved note stops in quarantine, then another writer changes it
    // and takes the stage name. Recover settles honestly, keeps and records both
    // files, and the vault accepts the next write (before: outcome_unknown
    // forever and every later publication refused).
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "N3b", "publish_before_clear_quarantined");
      const { stage, quarantine } = names(relative);
      await writeFile(path.join(vault, quarantine), "Changed in quarantine.\n", { flag: "a" });
      await writeFile(path.join(vault, stage), "Another writer.\n");
      const resumed = await server();
      try {
        for (const attempt of [1, 2]) {
          const result = await recover(resumed, "revert", planned, idempotencyKey);
          assert.equal(result.body.outcome, "failed", `N3b recover ${attempt}: ${JSON.stringify(result.body)}`);
          assert.equal(result.body.refusal?.reasonCode, "displaced_external_change", JSON.stringify(result.body));
        }
        assert.ok((await bytes(quarantine)).toString().endsWith("Changed in quarantine.\n"), "N3b: the changed file is kept");
        assert.equal((await bytes(stage)).toString(), "Another writer.\n", "N3b: the other file is kept");
        await accounted("N3b");
      } finally { await resumed.close(); }
      await probe("N3b-probe");
      record("review2 N3b changed quarantine and taken stage name", true, "failed, both kept and recorded, next write committed");
    }

    // The file changes while recover checks it again in quarantine: it is kept.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "Recheck", "publish_before_clear_quarantined");
      const { stage, quarantine } = names(relative);
      const holder = await pausing("recovery_quarantine_check");
      try {
        const result = await paused(holder, "revert", planned, idempotencyKey,
          () => writeFile(path.join(vault, quarantine), "Written during the recheck.\n", { flag: "a" }), recover);
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        const kept = [await bytes(quarantine), await bytes(stage)].find(Boolean);
        assert.ok(kept?.toString().endsWith("Written during the recheck.\n"), "the changed file is kept");
        await accounted("recheck");
      } finally { await holder.close(); }
      record("review2 file changed during the quarantine recheck", true, "kept, recorded, not committed");
    }

    // A foreign file with the exact bytes of the moved note takes the stage name
    // before recovery: same bytes, another file. It is never removed.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "Same-bytes", "after_exchange");
      const { stage } = names(relative);
      const moved = await bytes(stage);
      assert.ok(moved, "the moved note is under its stage name");
      await writeFile(path.join(vault, stage + ".copy"), moved);
      await rename(path.join(vault, stage + ".copy"), path.join(vault, stage));
      const resumed = await server();
      try {
        const result = await recover(resumed, "revert", planned, idempotencyKey);
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.ok((await bytes(relative))?.equals(moved) || (await bytes(stage))?.equals(moved), "the same-bytes file is kept");
        await accounted("same-bytes");
      } finally { await resumed.close(); }
      record("review2 same-bytes foreign file under the stage name", true, "kept, not committed");
    }

    // Without the native rename, a move into quarantine stops between its link
    // and its unlink. Another writer then replaces the quarantine name: recover
    // checks both names again and never unlinks that file.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "Link", "move_after_link",
        { OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME: "1" });
      const { stage, quarantine } = names(relative);
      assert.ok(await bytes(stage) && await bytes(quarantine), "both names hold the moved note");
      const holder = await pausing("recovery_quarantine_link_check");
      try {
        const result = await paused(holder, "revert", planned, idempotencyKey, async () => {
          await writeFile(path.join(vault, quarantine + ".other"), "Foreign quarantine.\n");
          await rename(path.join(vault, quarantine + ".other"), path.join(vault, quarantine));
        }, recover);
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.equal((await bytes(quarantine))?.toString(), "Foreign quarantine.\n", "the foreign file keeps the quarantine name");
        await accounted("link");
      } finally { await holder.close(); }
      record("review2 quarantine name replaced between link and unlink", true, "kept, recorded, not committed");
    }

    // N3a: our note is removed from quarantine and the removal commits; a foreign
    // file left under the stage name is kept and recorded as a witness.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "N3a", "publish_before_clear_quarantined");
      const { stage } = names(relative);
      await writeFile(path.join(vault, stage), "Foreign stage.\n");
      const resumed = await server();
      try {
        const result = await recover(resumed, "revert", planned, idempotencyKey);
        assert.equal(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.equal((await bytes(stage))?.toString(), "Foreign stage.\n");
        await accounted("N3a");
      } finally { await resumed.close(); }
      record("review2 N3a foreign stage after our removal", true, "committed, foreign file recorded");
    }

    // N2d: another writer hard-links the note in quarantine. It is kept, and its
    // remaining hidden name is recorded with its bytes.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "N2d", "publish_before_clear_quarantined");
      const { quarantine } = names(relative);
      const outside = path.join(scratch, "n2d-hard-link");
      await link(path.join(vault, quarantine), outside);
      const resumed = await server();
      try {
        const result = await recover(resumed, "revert", planned, idempotencyKey);
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        await accounted("N2d");
        const linked = sha(await readFile(outside));
        assert.ok(witnesses().some(item => item.state === "retained" && item.sha256 === linked), "the linked file is recorded");
      } finally { await resumed.close(); await rm(outside, { force: true }); }
      record("review2 N2d hard link to the quarantined note", true, "kept and recorded");
    }

    // N3e: apply sent again on a held publication only observes, like status.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "N3e", "after_stage");
      const before = await vaultState(relative);
      const resumed = await server();
      try {
        const again = await apply(resumed, "revert", planned, idempotencyKey);
        assert.equal(again.body.outcome, "outcome_unknown", JSON.stringify(again.body));
        assert.equal(await vaultState(relative), before, "apply sent again writes nothing");
        const result = await recover(resumed, "revert", planned, idempotencyKey);
        assert.equal(result.body.outcome, "committed", JSON.stringify(result.body));
      } finally { await resumed.close(); }
      record("review2 N3e apply sent again on a held publication", true, "observes only, recover commits");
    }

    // N7a: a retained image and its basis digest rewritten together in the plan
    // journal no longer match the source seal: the revert is refused.
    {
      const prepare = await server();
      let source, removal;
      try {
        source = await published(prepare, "create", "N7a");
        const first = key("n7a-removal");
        removal = await plan(prepare, "revert", source.relative, first, { operationRef: source.planned.planRef });
        assert.equal((await apply(prepare, "revert", removal, first)).body.outcome, "committed");
      } finally { await prepare.close(); }
      const file = path.join(authorityDirectory, readdirSync(authorityDirectory).find(name => name.endsWith(".markdown-plans")));
      const db = new DatabaseSync(file);
      try {
        const row = db.prepare("SELECT rowid, payload_json FROM obsidian_note_replace_plans").all()
          .find(item => removal.planRef.endsWith(JSON.parse(item.payload_json).operationId));
        const payload = JSON.parse(row.payload_json);
        const forged = Buffer.from("Never published.\n");
        payload.headlessMarkdown.revertBefore = forged.toString("base64");
        payload.headlessMarkdown.basis.sha256 = sha(forged);
        db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE rowid = ?").run(JSON.stringify(payload), row.rowid);
      } finally { db.close(); }
      const after = await server();
      try {
        await freshReceipt();
        const result = await call(after, tool.revert + "_plan", { path: source.relative, idempotencyKey: key("n7a"), operationRef: removal.planRef });
        assert.ok(result.error || result.body.applyAllowed === false, JSON.stringify(result.body));
        assert.equal(await bytes(source.relative), undefined, "nothing was written");
      } finally { await after.close(); }
      record("review2 N7a image and digest rewritten together", true, "revert refused, nothing written");
    }
  }

  if (section("review3")) {
    // Cases of the third independent review of the tranche 14 recovery.
    const names = relative => {
      const stage = path.posix.join(path.posix.dirname(relative), stageName(relative));
      return { stage, quarantine: stage.replace(/\.tmp$/u, ".quarantine") };
    };
    const instance = await server();
    try {
      // M2: a revert plan for another note than the one its source operation wrote is refused.
      {
        const source = await published(instance, "create", "M2-source");
        const other = await newNote("M2-other");
        const result = await call(instance, tool.revert + "_plan",
          { path: other, operationRef: source.planned.planRef, idempotencyKey: key("m2") });
        assert.ok(result.error, JSON.stringify(result.body));
        assert.equal(result.body?.error?.details?.reasonCode, "headless_revert_source_mismatch", JSON.stringify(result.body));
        assert.equal(await digestOf(other), sha(original), "M2: the other note is untouched");
        assert.notEqual(await digestOf(source.relative), null, "M2: the source note is untouched");
        record("review3 M2 revert plan for another path refused", true, "headless_revert_source_mismatch");
      }
      // M3: one idempotency key reused for the revert of another operation is
      // refused; it never returns the receipt of the first revert.
      {
        const a = await published(instance, "create", "M3-a");
        const b = await published(instance, "create", "M3-b");
        const k = key("m3");
        const first = await plan(instance, "revert", a.relative, k, { operationRef: a.planned.planRef });
        const second = await call(instance, tool.revert + "_plan", { path: b.relative, operationRef: b.planned.planRef, idempotencyKey: k });
        assert.ok(second.error, JSON.stringify(second.body));
        assert.equal(second.body?.error?.details?.reasonCode, "headless_revert_idempotency_conflict", JSON.stringify(second.body));
        assert.notEqual(second.body?.planRef, first.planRef, "M3: never the receipt of the revert of A");
        record("review3 M3 key reused for another revert refused", true, "headless_revert_idempotency_conflict");
      }
    } finally { await instance.close(); }

    // M1: the last admission is refused (Sync receipt in error) and the worker
    // stops for real while its own stage sits in quarantine, before any
    // dispatch. Recover settles it, never resumes over the quarantine name.
    if (replaceable) {
      const prep = await server();
      let relative, planned, k;
      try {
        await freshReceipt();
        relative = await newNote("M1");
        k = key("m1");
        planned = await plan(prep, "replace", relative, k);
      } finally { await prep.close(); }
      const holder = await pausing("after_stage|publish_before_clear_quarantined");
      const pending = apply(holder, "replace", planned, k).catch(() => undefined);
      await waitFor(holder.marker);
      await freshReceipt({ state: "error" });
      await rm(holder.marker, { force: true });
      const worker = Number(await waitFor(holder.marker));
      kill(holder.pid);
      kill(worker);
      await Promise.all([gone(holder.pid), gone(worker), pending]);
      started.delete(holder.pid);
      await freshReceipt();
      const resumed = await server();
      try {
        const result = await recover(resumed, "replace", planned, k);
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        assert.notEqual(result.body.outcome, "failed", JSON.stringify(result.body));
        assert.equal(await digestOf(relative), sha(original), "M1: the note keeps its bytes");
        await accounted("M1");
      } finally { await resumed.close(); }
      record("review3 M1 stop in quarantine before dispatch", true, "settled, not resumed, nothing unaccounted");
    }

    // N5: a transient error (a read-only folder on POSIX, a reader that does
    // not share deletion on Windows) is not another writer. The publication
    // stays unsettled with its own reason, and the next recover finishes it.
    const folder = path.join(vault, "Allowed");
    const holders = [];
    const block = async relative => {
      if (process.platform !== "win32") return chmod(folder, 0o555);
      const ready = path.join(scratch, `hold-${++sequence}`);
      const script = `$f=[IO.File]::Open('${path.join(vault, relative)}','Open','Read','Read'); Set-Content -LiteralPath '${ready}.ready' x; `
        + `while(-not (Test-Path -LiteralPath '${ready}.stop')){Start-Sleep -Milliseconds 50}; $f.Close()`;
      const child = spawn("powershell.exe", ["-NoProfile", "-Command", script], { stdio: "ignore" });
      holders.push({ child, ready });
      await waitFor(ready + ".ready", 30_000);
    };
    const unblock = async () => {
      while (holders.length) {
        const { child, ready } = holders.pop();
        const exited = new Promise(resolve => child.exitCode !== null ? resolve() : child.once("exit", resolve));
        await writeFile(ready + ".stop", "x");
        await exited;
      }
      if (process.platform !== "win32") await chmod(folder, 0o755);
    };
    const transient = body => body.outcome === "outcome_unknown"
      && JSON.stringify(body).includes("headless_transient_filesystem_error");
    // N5a: the revert of a creation stops while the moved note is in quarantine;
    // the only path without a late confirmation. With and without recovery.
    for (const recovery of [true, false]) {
      const overrides = recovery ? {} : { OBSIDIAN_HEADLESS_MARKDOWN_RECOVERY: "false" };
      const { relative, planned, idempotencyKey } = await interrupted("revert", "N5a", "publish_before_clear_quarantined");
      const { stage, quarantine } = names(relative);
      assert.ok(await bytes(quarantine), "N5a: the moved note is in quarantine");
      await block(quarantine);
      const resumed = await server(overrides);
      try {
        const first = recovery ? (await recover(resumed, "revert", planned, idempotencyKey)).body
          : await observed(resumed, "revert", planned, 4_000);
        assert.ok(recovery ? transient(first) : first.outcome === "outcome_unknown", `N5a blocked: ${JSON.stringify(first)}`);
        assert.ok(await bytes(quarantine), "N5a: the file stays in quarantine while blocked");
        await unblock();
        const second = recovery ? (await recover(resumed, "revert", planned, idempotencyKey)).body
          : await observed(resumed, "revert", planned);
        assert.equal(second.outcome, "committed", `N5a after: ${JSON.stringify(second)}`);
        assert.equal(await bytes(relative), undefined, "N5a: the note stays removed");
        assert.ok(!(await stages()).some(name => name.startsWith(stage.replace(/\.tmp$/u, ""))), "N5a: nothing is left");
        await accounted("N5a");
      } finally { await unblock(); await resumed.close(); }
      record(`review3 N5a revert(create) transient error in quarantine (recovery ${recovery ? "on" : "off"})`, true,
        "unsettled while blocked, committed after, nothing left");
    }
    // N5e: the revert of a creation stops right after the move, with the moved
    // note under the stage name; its move into quarantine fails on a transient
    // error. Same rule: named, left open, committed once the error is gone.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "N5e", "after_exchange");
      const { stage } = names(relative);
      const moved = await bytes(stage);
      assert.ok(moved, "N5e: the moved note is under its stage name");
      await block(stage);
      const resumed = await server();
      try {
        const first = (await recover(resumed, "revert", planned, idempotencyKey)).body;
        assert.ok(transient(first), `N5e blocked: ${JSON.stringify(first)}`);
        assert.ok(!JSON.stringify(first).includes("displaced_external_change"), "N5e: no other writer is blamed");
        assert.ok((await bytes(stage))?.equals(moved), "N5e: the moved note is kept while blocked");
        await unblock();
        const second = (await recover(resumed, "revert", planned, idempotencyKey)).body;
        assert.equal(second.outcome, "committed", `N5e after: ${JSON.stringify(second)}`);
        assert.equal(await bytes(relative), undefined, "N5e: the note stays removed");
        assert.ok(!(await stages()).some(name => name.startsWith(stage.replace(/\.tmp$/u, ""))), "N5e: nothing is left");
        await accounted("N5e");
      } finally { await unblock(); await resumed.close(); }
      record("review3 N5e revert(create) move into quarantine blocked", true, "named, left open, committed after");
    }
    // N5c: a reserved publication never dispatched; its leftover stage cannot
    // be moved on a transient error. Recover names the error, keeps the
    // operation open, and resumes it once the error is gone.
    if (replaceable) {
      const { relative, planned, idempotencyKey } = await interrupted("replace", "N5c", "stage_written");
      const { stage } = names(relative);
      assert.ok(await bytes(stage), "N5c: our stage is left");
      await block(stage);
      const resumed = await server();
      try {
        const first = (await recover(resumed, "replace", planned, idempotencyKey)).body;
        assert.ok(transient(first), `N5c blocked: ${JSON.stringify(first)}`);
        assert.ok(!JSON.stringify(first).includes("displaced_external_change"), "N5c: no other writer is blamed");
        assert.equal(await digestOf(relative), sha(original), "N5c: the note is untouched while blocked");
        await unblock();
        await freshReceipt();
        const second = (await recover(resumed, "replace", planned, idempotencyKey)).body;
        assert.equal(second.outcome, "committed", `N5c after: ${JSON.stringify(second)}`);
        assert.equal(await digestOf(relative), sealed(planned).afterSha256, "N5c: the sealed bytes are published");
        assert.ok(!(await stages()).some(name => name.startsWith(stage.replace(/\.tmp$/u, ""))), "N5c: nothing is left");
        await accounted("N5c");
      } finally { await unblock(); await resumed.close(); }
      record("review3 N5c resume blocked by a transient error", true, "named, left open, resumed after");
    }
  }

  if (section("review4")) {
    // Fourth review. D1: a digest confirms a publication only once its effect
    // is journaled, never on its dispatch alone. D2: an error met while reading
    // during a recovery is named, and the open operation is bounded.
    const stagePath = relative => path.posix.join(path.posix.dirname(relative), stageName(relative));
    const holders = [];
    // Unreadable for the worker: no access on POSIX, a handle sharing nothing on Windows.
    const unreadable = async relative => {
      const file = path.join(vault, relative);
      if (process.platform !== "win32") {
        await chmod(file, 0);
        holders.push({ file });
        return;
      }
      const ready = path.join(scratch, `deny-${++sequence}`);
      const script = `$f=[IO.File]::Open('${file}','Open','Read','None'); Set-Content -LiteralPath '${ready}.ready' x; `
        + `while(-not (Test-Path -LiteralPath '${ready}.stop')){Start-Sleep -Milliseconds 50}; $f.Close()`;
      const child = spawn("powershell.exe", ["-NoProfile", "-Command", script], { stdio: "ignore" });
      holders.push({ child, ready });
      await waitFor(ready + ".ready", 30_000);
    };
    const readable = async () => {
      while (holders.length) {
        const holder = holders.pop();
        if (holder.file) { await chmod(holder.file, 0o644).catch(() => {}); continue; }
        const exited = new Promise(resolve => holder.child.exitCode !== null ? resolve() : holder.child.once("exit", resolve));
        await writeFile(holder.ready + ".stop", "x");
        await exited;
      }
    };
    const named = body => body.outcome === "outcome_unknown" && JSON.stringify(body).includes("headless_transient_filesystem_error");
    const limited = body => JSON.stringify(body).includes("headless_transient_filesystem_limit");
    // Root reads a file without any permission: the POSIX block needs another user.
    const blockable = process.platform === "win32" || process.getuid?.() !== 0;
    const wrong = { committed: 0, cases: 0 };
    // --cases=d1a,d1b,d2a,d2b,d3 runs only those cases.
    const want = name => !argument("cases") || argument("cases").split(",").includes(name);
    const raceDetection = (await import(pathToFileURL(path.join(repository, "dist/services/operations/filesystemAtomicExchange.js")).href))
      .removalRaceDetection();
    const notCommitted = (body, label) => {
      wrong.cases++;
      if (body.outcome === "committed") wrong.committed++;
      assert.notEqual(body.outcome, "committed", `${label}: ${JSON.stringify(body)}`);
    };
    for (let trial = 1; trial <= trials; trial++) {
      // D1a: the producer stops right after recording its dispatch, before its
      // link. Another writer then brings the sealed bytes in its own file.
      // Status leaves it unconfirmed; the digest hook confirms nothing.
      if (want("d1a")) {
        const prep = await server();
        let relative, planned, k;
        try {
          await freshReceipt();
          relative = `Allowed/D1a-${++sequence}.md`;
          k = key("d1a");
          planned = await plan(prep, "create", relative, k);
        } finally { await prep.close(); }
        const stopper = await pausing("after_dispatch");
        const pending = apply(stopper, "create", planned, k).catch(() => undefined);
        const worker = Number(await Promise.race([waitFor(stopper.marker),
          pending.then(async result => { await delay(2_000); throw new Error("D1a: apply ended first " + JSON.stringify(result?.body)); })]));
        kill(stopper.pid);
        kill(worker);
        await Promise.all([gone(stopper.pid), gone(worker), pending]);
        started.delete(stopper.pid);
        assert.equal(await bytes(relative), undefined, "D1a: the link never ran");
        const exact = Buffer.from(sealed(planned).nextContent, "utf8");
        await writeFile(path.join(vault, relative + ".copy"), exact);
        await rename(path.join(vault, relative + ".copy"), path.join(vault, relative));
        const settled = await server();
        try { notCommitted(await observed(settled, "create", planned), "D1a status"); }
        finally { await settled.close(); }
        const [intent] = intents(relative);
        assert.equal(intent.state, "unconfirmed", `D1a: ${JSON.stringify(intent)}`);
        authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
        const confirmed = confirmHeadlessPublication(authority, intent.operationId, sha(exact));
        wrong.cases++;
        if (confirmed) wrong.committed++;
        assert.equal(confirmed, false, "D1a: a dispatch alone never lets a digest confirm the publication");
        assert.equal(intents(relative)[0].state, "unconfirmed");
        await accounted("D1a");
      }
      // D1b: the exchange ran, then was undone because another writer had
      // replaced the note. The same bytes arriving later confirm nothing.
      if (replaceable && want("d1b")) {
        const instance = await pausing("after_dispatch");
        let relative, planned, k, exact;
        try {
          await freshReceipt();
          relative = await newNote("D1b");
          k = key("d1b");
          planned = await plan(instance, "replace", relative, k);
          // Read before the apply: the sealed content is not kept once the plan is settled.
          exact = Buffer.from(sealed(planned).nextContent, "utf8");
          const result = await paused(instance, "replace", planned, k, async () => {
            await writeFile(path.join(vault, relative + ".other"), "Replaced by another writer.\n");
            await rename(path.join(vault, relative + ".other"), path.join(vault, relative));
          });
          notCommitted(result.body, "D1b apply");
        } finally { await instance.close(); }
        assert.equal((await bytes(relative)).toString(), "Replaced by another writer.\n", "D1b: the exchange was undone");
        const [intent] = intents(relative);
        assert.equal(intent.state, "unconfirmed", `D1b: ${JSON.stringify(intent)}`);
        await writeFile(path.join(vault, relative + ".copy"), exact);
        await rename(path.join(vault, relative + ".copy"), path.join(vault, relative));
        assert.equal(sha(exact), intent.afterSha256, "D1b: the exact sealed bytes");
        authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
        const confirmed = confirmHeadlessPublication(authority, intent.operationId, sha(exact));
        wrong.cases++;
        if (confirmed) wrong.committed++;
        assert.equal(confirmed, false, "D1b: an undone exchange never lets a digest confirm the publication");
      }
      // D3: in a recovery, a foreign file renamed onto the quarantine name in
      // the last step of the removal (a test seam renames it there). Windows
      // holds the name and refuses the rename; on Linux the folder watch sees
      // it, and quarantineRemove reports `raced`: never committed.
      if (raceDetection.available && want("d3")) {
        const { relative, planned, idempotencyKey } = await interrupted("revert", "D3", "after_exchange");
        const content = `Foreign file renamed during recovery ${trial}.\n`;
        const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
        await writeFile(spare, content);
        const resumed = await server({ OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare });
        let body;
        try { body = (await recover(resumed, "revert", planned, idempotencyKey)).body; } finally { await resumed.close(); }
        if (process.platform === "win32") {
          assert.equal(body.outcome, "committed", `D3 Windows: ${JSON.stringify(body)}`);
          assert.equal((await readFile(spare, "utf8")), content, "D3: the rename onto a held name is refused");
        } else {
          notCommitted(body, "D3 recover");
          assert.ok(JSON.stringify(body).includes("removal_raced_external_change"), `D3: ${JSON.stringify(body)}`);
        }
        assert.equal(await bytes(relative), undefined, "D3: the note stays removed");
        await rm(spare, { force: true });
      }
      if (!blockable) continue;
      // D2a: the revert of a creation stops right after moving the note under
      // its stage name; that file cannot be read. Each recover names the error
      // and keeps the operation open, up to the bound (window shortened to 0
      // here); then the operation settles, never committed, the unreadable file
      // recorded, and the vault takes other writes again.
      if (want("d2a")) {
        const { relative, planned, idempotencyKey } = await interrupted("revert", "D2a", "after_exchange");
        const stage = stagePath(relative);
        const moved = await bytes(stage);
        assert.ok(moved, "D2a: the moved note is under its stage name");
        await unreadable(stage);
        const resumed = await server({ OPTIMIKE_TEST_HEADLESS_TRANSIENT_WINDOW_MS: "0" });
        try {
          for (let attempt = 1; attempt < 5; attempt++) {
            const body = (await recover(resumed, "revert", planned, idempotencyKey)).body;
            notCommitted(body, `D2a recover ${attempt}`);
            assert.ok(named(body), `D2a recover ${attempt} is named: ${JSON.stringify(body)}`);
            assert.ok(!JSON.stringify(body).includes("displaced_external_change"), "D2a: no other writer is blamed");
          }
          const last = (await recover(resumed, "revert", planned, idempotencyKey)).body;
          notCommitted(last, "D2a bound");
          assert.ok(limited(last), `D2a: the fifth failure settles the operation: ${JSON.stringify(last)}`);
          const after = (await recover(resumed, "revert", planned, idempotencyKey)).body;
          notCommitted(after, "D2a after the bound");
          await readable();
          assert.ok((await bytes(stage))?.equals(moved), "D2a: the moved note is kept on disk");
          const witness = witnesses().find(item => item.name === path.posix.basename(stage));
          assert.ok(witness && witness.state === "retained" && witness.reason === "headless_transient_filesystem_limit"
            && witness.sha256 === "", `D2a: the unreadable file is recorded: ${JSON.stringify(witness)}`);
          // The reservation is released: another publication runs.
          await published(resumed, "create", "D2a-next");
        } finally { await readable(); await resumed.close(); }
      }
      // D2b: with the real bound (15 minutes), six failures in a row still leave
      // the operation open; it is committed once the file can be read again.
      if (want("d2b")) {
        const { relative, planned, idempotencyKey } = await interrupted("revert", "D2b", "after_exchange");
        const stage = stagePath(relative);
        await unreadable(stage);
        const resumed = await server();
        try {
          for (let attempt = 1; attempt <= 6; attempt++) {
            const body = (await recover(resumed, "revert", planned, idempotencyKey)).body;
            notCommitted(body, `D2b recover ${attempt}`);
            assert.ok(named(body), `D2b recover ${attempt} is named: ${JSON.stringify(body)}`);
          }
          await readable();
          const second = (await recover(resumed, "revert", planned, idempotencyKey)).body;
          assert.equal(second.outcome, "committed", `D2b after: ${JSON.stringify(second)}`);
          assert.equal(await bytes(relative), undefined, "D2b: the note stays removed");
          await accounted("D2b");
        } finally { await readable(); await resumed.close(); }
      }
    }
    console.log(`Wrongly committed or confirmed (review4): ${wrong.committed}/${wrong.cases} over ${trials} trial(s).`);
    record("review4 D1 digest confirms only a journaled effect", true, `${trials} trial(s)${replaceable ? ", undone exchange included" : ""}`);
    record("review4 D3 raced removal in recovery never committed", true, raceDetection.available ? `${trials} trial(s)` : "skipped: no race detection");
    record("review4 D2 read errors named and bounded", true, blockable ? `${trials} trial(s)` : "skipped: running as root");
  }

  if (section("hardening")) {
    /** One case: a failure is recorded and the next case still runs. */
    const isolated = async (name, run) => {
      try { await run(); } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const facts = [...text.matchAll(/"(outcome|reasonCode|recoveryAllowed)":("[a-z_]*"|true|false|null)/gu)].map(match => match[1] + "=" + match[2]);
        record(name, false, text.split("{")[0].slice(0, 300) + (facts.length ? " [" + facts.join(", ") + "]" : ""));
        process.exitCode = 1;
      }
    };
    /** A fault seam that fires once, at the first pass through `step` (see faultAt). */
    const faultOnce = (step, code) => {
      const marker = path.join(scratch, `fault-${++sequence}`);
      writeFileSync(marker, "1");
      return { env: { OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT: `${step}:${code}:${marker}` }, marker };
    };
    const foreign = "Foreign file.\n";
    const renameOnto = async (relative, content) => {
      const target = path.join(vault, relative);
      await writeFile(target + ".foreign", content);
      await rename(target + ".foreign", target);
    };
    /** A creation, then its revert (a removal), committed: the revert of that revert is a creation. */
    const removedCreation = async (instance, label) => {
      const source = await published(instance, "create", label);
      const first = key("removal-" + label);
      const removal = await plan(instance, "revert", source.relative, first, { operationRef: source.planned.planRef });
      assert.equal((await apply(instance, "revert", removal, first)).body.outcome, "committed");
      return { relative: source.relative, removal };
    };

    // K1: a foreign file renamed onto the stage name while a creation removes
    // its second link: kept as a witness, failed. Neither recover nor the Sync
    // hook may later turn that into committed, and recover is not offered.
    await isolated("hardening K1 displaced witness never confirmed", async () => {
      // (a) a creation by revert, through recover.
      const setup = await server();
      let relative, planned, idempotencyKey;
      try {
        const made = await removedCreation(setup, "K1a");
        relative = made.relative;
        idempotencyKey = key("k1a");
        planned = await plan(setup, "revert", relative, idempotencyKey, { operationRef: made.removal.planRef });
      } finally { await setup.close(); }
      const holder = await pausing("publish_before_clear");
      let first;
      try {
        first = (await paused(holder, "revert", planned, idempotencyKey, () => renameOnto(path.posix.join(path.posix.dirname(relative), stageName(relative)), foreign))).body;
      } finally { await holder.close(); }
      assert.equal(first.outcome, "failed", "K1a apply " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "displaced_external_change", "K1a apply " + JSON.stringify(first));
      assert.ok(witnesses().some(item => item.state === "retained" && item.reason === "displaced_external_change"), "K1a: the foreign file is a witness");
      const resumed = await server();
      let again;
      try { again = (await recover(resumed, "revert", planned, idempotencyKey)).body; } finally { await resumed.close(); }
      assert.notEqual(again.outcome, "committed", "K1a recover " + JSON.stringify(again));
      assert.equal(again.outcome, "failed", "K1a recover " + JSON.stringify(again));
      assert.equal(first.recoveryAllowed, false, "K1a: recover is not offered " + JSON.stringify(first));
      // (b) a plain creation, through the Sync hook.
      await freshReceipt();
      const created = `Allowed/K1b-${++sequence}.md`;
      const createKey = key("k1b");
      const creator = await pausing("publish_before_clear");
      let createPlan, createResult;
      try {
        createPlan = await plan(creator, "create", created, createKey);
        createResult = (await paused(creator, "create", createPlan, createKey,
          () => renameOnto(path.posix.join(path.posix.dirname(created), stageName(created)), foreign))).body;
      } finally { await creator.close(); }
      assert.equal(createResult.refusal?.reasonCode, "displaced_external_change", "K1b apply " + JSON.stringify(createResult));
      authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
      const intent = intents(created).at(-1);
      const confirmed = confirmHeadlessPublication(authority, intent.operationId, sealed(createPlan).afterSha256);
      assert.equal(confirmed, false, "K1b: the Sync hook never confirms a publication that kept a foreign file");
      assert.equal(intents(created).at(-1).state, "unconfirmed", "K1b: the intent stays unconfirmed");
      record("hardening K1 displaced witness never confirmed (recover, Sync hook)", true, `${again.outcome}/${again.refusal?.reasonCode}`);
    });

    // K2 (Linux): a removal that may have removed a foreign file renamed onto
    // its name. Never confirmed later, by recover or by the Sync hook.
    if (process.platform !== "win32") await isolated("hardening K2 raced removal never confirmed", async () => {
      for (const via of ["hook", "recover"]) {
        const content = `Foreign file renamed in the window ${via}.\n`;
        const spare = path.join(vault, "Allowed", `spare-${++sequence}.bin`);
        await writeFile(spare, content);
        let relative, planned, idempotencyKey, kind;
        const setup = await server();
        try {
          if (via === "recover") {
            const made = await removedCreation(setup, "K2");
            relative = made.relative;
            kind = "revert";
            idempotencyKey = key("k2");
            planned = await plan(setup, "revert", relative, idempotencyKey, { operationRef: made.removal.planRef });
          } else {
            await freshReceipt();
            kind = "create";
            relative = `Allowed/K2-${++sequence}.md`;
            idempotencyKey = key("k2");
            planned = await plan(setup, "create", relative, idempotencyKey);
          }
        } finally { await setup.close(); }
        const racing = await server({ OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW: spare });
        let first;
        try { first = (await apply(racing, kind, planned, idempotencyKey)).body; } finally { await racing.close(); }
        assert.equal(first.refusal?.reasonCode, "removal_raced_external_change", `K2 ${via} apply ` + JSON.stringify(first));
        assert.equal(first.recoveryAllowed, false, `K2 ${via}: recover is not offered`);
        if (via === "hook") {
          authority ??= createFilesystemWriteAuthority(vault, authorityDirectory);
          const confirmed = confirmHeadlessPublication(authority, intents(relative).at(-1).operationId, sealed(planned).afterSha256);
          assert.equal(confirmed, false, "K2: the Sync hook never confirms a raced removal");
        } else {
          const resumed = await server();
          let again;
          try { again = (await recover(resumed, kind, planned, idempotencyKey)).body; } finally { await resumed.close(); }
          assert.notEqual(again.outcome, "committed", "K2 recover " + JSON.stringify(again));
        }
        await rm(spare, { force: true });
      }
      record("hardening K2 raced removal never confirmed (Sync hook, recover)", true, "failed, not committed");
    });

    // K3: recover (a resume) on a server that cannot see a file renamed onto a
    // removed name publishes and removes nothing: open, named, until a server
    // that sees it resumes.
    for (const kind of ["revert", "rerevert"]) await isolated("hardening K3 resume without race detection " + kind, async () => {
      const { relative, planned, idempotencyKey } = await interrupted(kind, "K3-" + kind, "after_intent");
      const before = await digestOf(relative);
      const blind = await server({ OPTIMIKE_TEST_HEADLESS_NO_RACE_DETECTION: "1" });
      let first;
      try {
        await observed(blind, "revert", planned);
        first = (await recover(blind, "revert", planned, idempotencyKey)).body;
      } finally { await blind.close(); }
      assert.notEqual(first.outcome, "committed", `K3 ${kind}: ` + JSON.stringify(first));
      assert.equal(first.outcome, "outcome_unknown", `K3 ${kind}: ` + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_removal_race_detection_unavailable", `K3 ${kind}: ` + JSON.stringify(first));
      assert.equal(await digestOf(relative), before, `K3 ${kind}: nothing published or removed`);
      const seeing = await server();
      let final;
      try { final = (await recover(seeing, "revert", planned, idempotencyKey)).body; } finally { await seeing.close(); }
      assert.equal(final.outcome, "committed", `K3 ${kind} final: ` + JSON.stringify(final));
      record("hardening K3 resume without race detection " + kind, true, `${first.outcome}/${first.refusal.reasonCode}, then ${final.outcome}`);
    });

    // K4: the revert tools follow their own opt-in, not the note-replace
    // family: a server that only creates notes still offers them.
    await isolated("hardening K4 revert tools without note-replace", async () => {
      const onlyCreate = await server({ OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create" });
      let available, runtime;
      try {
        available = await names(onlyCreate);
        runtime = (await call(onlyCreate, "obsidian_runtime_status", {})).body;
      } finally { await onlyCreate.close(); }
      for (const name of ["obsidian_operation_revert_plan", "obsidian_operation_revert_apply", "obsidian_operation_revert_status", "obsidian_operation_revert_recover"]) {
        assert.ok(available.has(name), `K4: ${name} registered ` + JSON.stringify([...available].filter(item => item.includes("revert"))));
      }
      assert.ok(!available.has("obsidian_note_replace_plan"), "K4: note-replace stays off");
      void runtime;
      record("hardening K4 revert tools without note-replace", true, "plan, apply, status, recover registered");
    });

    // K5: an access or I/O error reading the quarantine name before a resume is
    // not an absence: nothing is published over it; a later recover judges the file.
    await isolated("hardening K5 resume over an unreadable quarantine", async () => {
      const { relative, planned, idempotencyKey } = await interrupted("rerevert", "K5", "after_intent");
      const quarantine = path.posix.join(path.posix.dirname(relative), stageName(relative).replace(/\.tmp$/u, ".quarantine"));
      const parkedContent = "Foreign file under the quarantine name K5.\n";
      await writeFile(path.join(vault, quarantine), parkedContent);
      const fault = faultOnce("inspect_quarantine", "EACCES");
      const faulted = await server(fault.env);
      let first;
      try {
        await observed(faulted, "revert", planned);
        first = (await recover(faulted, "revert", planned, idempotencyKey)).body;
      } finally { await faulted.close(); }
      assert.ok(!existsSync(fault.marker), "K5: the fault fired");
      assert.equal(await bytes(relative), undefined, "K5: nothing published over the unreadable quarantine " + JSON.stringify(first));
      assert.equal(first.outcome, "outcome_unknown", "K5 " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "K5 " + JSON.stringify(first));
      const resumed = await server();
      let final;
      try { final = (await recover(resumed, "revert", planned, idempotencyKey)).body; } finally { await resumed.close(); }
      assert.notEqual(final.outcome, "committed", "K5 final " + JSON.stringify(final));
      const holders = [];
      for (const name of await readdir(path.join(vault, path.posix.dirname(relative)))) {
        const value = await readFile(path.join(vault, path.posix.dirname(relative), name)).catch(() => undefined);
        if (value?.toString() === parkedContent) holders.push(name);
      }
      assert.equal(holders.length, 1, "K5: the foreign file is kept " + JSON.stringify(holders));
      record("hardening K5 resume over an unreadable quarantine", true, `${first.outcome}/${first.refusal.reasonCode}, then ${final.outcome}`);
    });

    // K6: an access or I/O error reading the note a removal just moved aside is
    // not an absence: the publication stays open with the note kept, then recover settles it.
    await isolated("hardening K6 error reading the moved note", async () => {
      const setup = await server();
      let relative, planned, idempotencyKey;
      try {
        const source = await published(setup, "create", "K6");
        relative = source.relative;
        idempotencyKey = key("k6");
        planned = await plan(setup, "revert", relative, idempotencyKey, { operationRef: source.planned.planRef });
      } finally { await setup.close(); }
      const noteBytes = await bytes(relative);
      const fault = faultOnce("inspect_stage", "EACCES");
      const faulted = await server(fault.env);
      let first;
      try { first = (await apply(faulted, "revert", planned, idempotencyKey)).body; } finally { await faulted.close(); }
      assert.ok(!existsSync(fault.marker), "K6: the fault fired");
      assert.equal(first.outcome, "outcome_unknown", "K6 " + JSON.stringify(first));
      assert.equal(first.refusal?.reasonCode, "headless_transient_filesystem_error", "K6 " + JSON.stringify(first));
      // Earlier cases keep their own witnesses: look only at this note's names.
      const own = path.posix.join(path.posix.dirname(relative), stageName(relative));
      const moved = (await stages()).filter(name => name === own);
      assert.equal(moved.length, 1, "K6: the moved note is kept under its stage name " + JSON.stringify(await stages()));
      assert.ok((await bytes(moved[0])).equals(noteBytes), "K6: byte for byte");
      const resumed = await server();
      let final;
      try { final = (await recover(resumed, "revert", planned, idempotencyKey)).body; } finally { await resumed.close(); }
      assert.equal(final.outcome, "committed", "K6 final " + JSON.stringify(final));
      assert.equal(await bytes(relative), undefined, "K6: the note is removed");
      assert.deepEqual((await stages()).filter(name => name === own || name === own.replace(/\.tmp$/u, ".quarantine")), [], "K6: nothing left");
      record("hardening K6 error reading the moved note", true, `${first.outcome}/${first.refusal.reasonCode}, then ${final.outcome}`);
    });
  }

  if (section("parked")) {
    // The revert of a creation stops for real while the moved note sits under its
    // quarantine name. Recover judges that file by the shared rule: ours is
    // removed and the removal committed; a changed file is kept and recorded.
    for (const changed of [false, true]) {
      const label = changed ? "Parked-changed" : "Parked";
      const { relative, planned, idempotencyKey } = await interrupted("revert", label, "publish_before_clear_quarantined");
      const parked = path.posix.join(path.posix.dirname(relative), stageName(relative).replace(/\.tmp$/u, ".quarantine"));
      assert.ok(await bytes(parked), "the moved note is under its quarantine name");
      if (changed) await writeFile(path.join(vault, parked), "Changed in quarantine.\n", { flag: "a" });
      const resumed = await server();
      try {
        const result = await recover(resumed, "revert", planned, idempotencyKey);
        assert.equal(await bytes(relative), undefined, label + ": the note stays removed");
        if (changed) {
          assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
          assert.ok((await stages()).some(name => name.endsWith(".tmp") || name.endsWith(".quarantine")), "the changed file is kept");
          assert.ok(witnesses().some(item => item.state === "retained" && item.sha256 !== undefined));
        } else {
          assert.equal(result.body.outcome, "committed", JSON.stringify(result.body));
          assert.equal(await bytes(parked), undefined, "our moved note left the quarantine");
        }
        await accounted(label);
      } finally { await resumed.close(); }
      record("parked revert(create) " + (changed ? "changed file kept" : "own note removed"), true, changed ? "kept, recorded" : "committed, nothing left");
    }
    // A writer that held the note open writes into it after the move, before
    // the check: same identity, other bytes. Recover never removes it.
    {
      const { relative, planned, idempotencyKey } = await interrupted("revert", "Moved-written", "after_exchange");
      const moved = path.posix.join(path.posix.dirname(relative), stageName(relative));
      assert.ok(await bytes(moved), "the moved note is under its stage name");
      await writeFile(path.join(vault, moved), "Written after the move.\n", { flag: "a" });
      const kept = await bytes(moved);
      const resumed = await server();
      try {
        const result = await recover(resumed, "revert", planned, idempotencyKey);
        assert.notEqual(result.body.outcome, "committed", JSON.stringify(result.body));
        const back = await bytes(relative);
        assert.ok(back?.equals(kept) || (await bytes(moved))?.equals(kept), "the written note is back at its path or kept");
        await accounted("moved-written");
      } finally { await resumed.close(); }
      record("parked revert(create) note written after the move kept", true, "not committed, bytes kept");
    }
  }
} catch (error) {
  record("failure", false, error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  for (const pid of started) kill(pid);
  for (const item of outcomes) console.log(`${item.ok ? "PASS" : "FAIL"} ${item.name}${item.detail ? " — " + item.detail : ""}`);
  console.log(`Half-written notes: ${tally.halfWritten}/${tally.trials}. Replacement publishable: ${replaceable}.`);
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
