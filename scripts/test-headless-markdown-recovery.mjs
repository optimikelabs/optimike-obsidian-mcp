import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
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

/** Every leftover entry is a retained witness of the journal, byte for byte. */
async function accounted(label) {
  const retained = witnesses().filter(item => item.state === "retained");
  for (const leftover of await stages()) {
    const match = retained.find(item => leftover.endsWith("/" + item.name));
    assert.ok(match, `${label}: unaccounted vault entry ${leftover}`);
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
            const first = await observed(resumed, scenario.kind, planned);
            const label = `${scenario.kind}${scenario.source ? "(" + scenario.source + ")" : ""} ${point}`;
            if (point === "after_exchange" || point === "after_check") {
              assert.equal(first.outcome, "committed", `${label}: ${JSON.stringify(first)}`);
              assert.equal(await digestOf(relative), after);
            } else if (unsent.has(point)) {
              assert.equal(await digestOf(relative), before, label + ": status never writes");
              if (scenario.recoverable) {
                assert.equal(first.outcome, "outcome_unknown", `${label}: ${JSON.stringify(first)}`);
                assert.equal(first.recoveryAllowed, true);
                const resumedResult = await recover(resumed, scenario.kind, planned, idempotencyKey);
                assert.equal(resumedResult.body.outcome, "committed", `${label} recover: ${JSON.stringify(resumedResult.body)}`);
                assert.equal(await digestOf(relative), after);
                const again = await recover(resumed, scenario.kind, planned, idempotencyKey);
                assert.equal(again.body.outcome, "committed", label + ": idempotent recover");
              } else {
                assert.equal(first.outcome, "rejected", `${label}: ${JSON.stringify(first)}`);
                assert.equal(first.refusal?.mutationMayHaveApplied, false, label);
              }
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
    // A resumable publication resumes only with the same valid seal, checked
    // again under the lock. Windows uses the revert of a creation (a removal).
    const kind = replaceable ? "replace" : "revert";
    for (const [name, change, reason, point] of [
      ["receipt-running", () => freshReceipt({ state: "running" }), "headless_markdown_seal_sync_receipt"],
      ["external-edit", relative => writeFile(path.join(vault, relative), "External edit.\n"), "headless_markdown_seal_basis"],
      ["receipt-running-under-lock", () => freshReceipt({ state: "running" }), "upstream_sync_write_blocked", "before_resume"],
    ]) {
      const setup = await server();
      let relative, planned, idempotencyKey;
      try {
        if (kind === "revert") {
          const source = await published(setup, "create", "Resume-" + name);
          relative = source.relative;
          idempotencyKey = key("resume-revert");
          planned = await plan(setup, "revert", relative, idempotencyKey, { operationRef: source.planned.planRef });
        } else {
          await freshReceipt();
          relative = await newNote("Resume-" + name);
          idempotencyKey = key("resume");
          planned = await plan(setup, "replace", relative, idempotencyKey);
        }
      } finally { await setup.close(); }
      const witnessCount = witnesses().length;
      const holder = await pausing("after_intent");
      const pending = apply(holder, kind, planned, idempotencyKey).catch(() => undefined);
      const worker = Number(await waitFor(holder.marker));
      kill(holder.pid);
      kill(worker);
      await Promise.all([gone(holder.pid), gone(worker), pending]);
      started.delete(holder.pid);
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
        assert.equal(intents(relative).at(-1).state, "not_published");
        await accounted("resume " + name);
        assert.equal(witnesses().length, witnessCount, "no new witness");
      } finally { await resumed.close(); }
      record(`resume refused ${kind} ${name}`, true, reason);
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
