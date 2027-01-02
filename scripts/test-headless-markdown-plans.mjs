import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, rmdir, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "md-plan-")));
const vault = path.join(scratch, "vault");
const receipt = path.join(scratch, "receipt.json");
const state = path.join(scratch, "state");
const note = "Allowed/Example.md";
const destination = "Allowed/New.md";
const accentDirectory = "Allowed/Été";
const decomposedDirectory = accentDirectory.normalize("NFD");
const accentNote = accentDirectory + "/Note.md";
const dates = ".obsidian/plugins/frontmatter-date-manager/data.json";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const original = "\uFEFF---\r\nlabel: old\r\n---\r\n\r\nOriginal body.\r\n";
// Its modification date is under a quoted name: the application does not recognize that line.
const quoted = '---\n"updated_at": 2026-01-02T00:00:00\nlabel: old\n---\n\nOriginal body.\n';
const next = original.replace("Original body.", "Changed body.");
const dateConfig = {
  enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
  dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both",
};
const names = ["note_replace", "text_patch", "frontmatter_patch", "note_create"];
const env = {
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: names.map(name => name.replace("_", "-")).join(","),
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state,
};

async function client(overrides = {}) {
  const instance = new Client({ name: "synthetic-markdown-plans", version: "1" });
  await instance.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    cwd: scratch, env: { ...process.env, ...env, ...overrides },
  }));
  return instance;
}

async function call(instance, name, args, expectError = false) {
  const result = await instance.callTool({ name: "obsidian_" + name, arguments: args });
  assert.equal(Boolean(result.isError), expectError, name + " " + result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}

async function list(instance) {
  return new Set((await instance.listTools()).tools.map(tool => tool.name));
}

function patch(idempotencyKey, path = note) {
  return { path, idempotencyKey, operations: [{ op: "replace_literal", search: "Original body.", replacement: "Changed body." }] };
}

function fm(idempotencyKey, path = note, key = "label") {
  return { path, idempotencyKey, operations: [{ op: "set", key, value: "changed" }] };
}

function replace(idempotencyKey, path = note, nextContent = next) {
  return { path, idempotencyKey, expectedBeforeSha256: sha(original), nextContent };
}

function create(idempotencyKey, path = destination) {
  return { path, idempotencyKey, content: "New note.\n" };
}

async function snapshot(relative = "") {
  const filename = path.join(vault, relative);
  const stat = await lstat(filename, { bigint: true });
  const { size, mtimeNs, ctimeNs, ino, nlink } = stat;
  const metadata = { size, mtimeNs, ctimeNs, ino, nlink };
  if (stat.isDirectory()) {
    const entries = [[relative + "/", { ...metadata, kind: "directory" }]];
    for (const name of (await readdir(filename)).sort()) {
      entries.push(...await snapshot(relative ? relative + "/" + name : name));
    }
    return entries;
  }
  if (stat.isSymbolicLink()) {
    return [[relative, { ...metadata, kind: "symlink", target: await readlink(filename) }]];
  }
  assert.ok(stat.isFile(), "unexpected vault entry: " + relative);
  return [[relative, { ...metadata, kind: "file", digest: sha(await readFile(filename)) }]];
}

async function rows() {
  const directory = path.join(state, "optimike-mcp", "headless");
  const journal = (await readdir(directory)).find(name => name.endsWith(".markdown-plans"));
  const db = new DatabaseSync(path.join(directory, journal), { readOnly: true });
  try {
    return db.prepare("SELECT payload_json FROM obsidian_note_replace_plans").all().map(row => JSON.parse(row.payload_json));
  } finally { db.close(); }
}

try {
  await mkdir(path.join(vault, path.dirname(dates)), { recursive: true });
  await mkdir(path.join(vault, accentDirectory), { recursive: true });
  await mkdir(path.join(vault, "AllowedOther"));
  await writeFile(path.join(vault, dates), JSON.stringify(dateConfig));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(vault, note), original);
  await writeFile(path.join(vault, accentNote), original);
  const fixtureTime = new Date("2025-01-01T00:00:00Z");
  await utimes(path.join(vault, note), fixtureTime, fixtureTime);
  await writeFile(path.join(vault, "AllowedOther/Example.md"), original);
  await writeFile(path.join(vault, "Allowed/Tasks.md"), "---\nlabel: old\n---\n- [ ] Plain\n- [ ] Recurring 🔁 every day\n- [/] Custom\n"
    + "- [ ] Dated 📅 2026-01-02\n- [ ] Operon {{operonId:: 01ABC}}\n");
  await writeFile(path.join(vault, "Allowed/Invalid.md"), "---\na: [\n---\n\nOriginal body.\n");
  await writeFile(path.join(vault, "Allowed/Quoted.md"), quoted);
  await writeFile(path.join(vault, "Allowed/Null.md"), "---\nnull\n---\n\nOriginal body.\n");
  // Space and NBSP are distinct physical names even on normalization-insensitive APFS.
  await writeFile(path.join(vault, "Allowed/café note.md"), original);
  await writeFile(path.join(vault, "Allowed/café\u00a0note.md"), original);
  await writeFile(path.join(vault, "Allowed/Shared.md"), original);
  await link(path.join(vault, "Allowed/Shared.md"), path.join(vault, "SharedAlias.md"));
  const vaultBinding = await syncVaultBinding(vault);
  const iso = epoch => new Date(epoch).toISOString();
  const heartbeat = Date.now() - 10_000;
  const evidence = { version: 3, vaultBinding, clientBinding: "a".repeat(64), heartbeatAt: iso(heartbeat), state: "ok",
    lastSuccessfulPull: { startedAt: iso(heartbeat - 5_000), completedAt: iso(heartbeat - 2_000) } };
  const put = value => writeFile(receipt, JSON.stringify(value));
  await put(evidence);

  const before = await snapshot();
  const disabled = await client({ OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "" });
  try {
    for (const name of names) assert.ok(!(await list(disabled)).has("obsidian_" + name + "_plan"), name);
  } finally { await disabled.close(); }
  await assert.rejects(readdir(state), { code: "ENOENT" }, "opt-out must leave no authority state");

  for (const setting of [{ MCP_WRITE_MODE: "readonly" }, { OBSIDIAN_RUNTIME_MODE: "headless-readonly" }]) {
    const readonly = await client(setting);
    try {
      const tools = await list(readonly);
      for (const name of names) assert.ok(!tools.has("obsidian_" + name + "_plan"), name);
      if (tools.has("obsidian_move_note")) {
        const preview = await call(readonly, "move_note", {
          sourcePath: note, targetPath: "Allowed/Preview.md", expectedHash: createHash("sha1").update(original).digest("hex"), dryRun: true,
        });
        assert.equal(preview.dryRun, true);
      }
    } finally { await readonly.close(); }
  }
  assert.deepEqual(await snapshot(), before, "read-only and legacy dry-run must preserve every vault entry");

  const textOnly = await client({ OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "text-patch", MCP_TOOL_PROFILE: "operational" });
  try {
    const tools = await list(textOnly);
    for (const name of names) assert.equal(tools.has("obsidian_" + name + "_plan"), name === "text_patch", name);
    const refused = await call(textOnly, "text_patch_plan", { ...patch("composition-denied"), frontmatterOperations: fm("ignored").operations }, true);
    assert.equal(refused.error.details.reasonCode, "headless_markdown_plan_forbidden");
  } finally { await textOnly.close(); }

  const enabled = await client();
  let sealed;
  let accentPlan;
  try {
    const tools = await list(enabled);
    for (const name of names) {
      for (const role of ["plan", "status"]) assert.ok(tools.has("obsidian_" + name + "_" + role));
      for (const role of ["apply", "recover"]) assert.ok(!tools.has("obsidian_" + name + "_" + role));
    }
    const inputs = [replace, patch, fm, create];
    const dryRun = await call(enabled, "move_note", {
      sourcePath: note, targetPath: "Allowed/Preview.md", expectedHash: createHash("sha1").update(original).digest("hex"), dryRun: true,
    });
    assert.equal(dryRun.dryRun, true);
    sealed = [];
    for (const [index, family] of names.entries()) {
      const args = inputs[index]("plan-" + family);
      const result = await call(enabled, family + "_plan", args);
      assert.equal(result.phase, "planned", family);
      assert.equal(result.applyAllowed, false, family);
      assert.equal(result.recoveryAllowed, false, family);
      assert.match(result.planDigest, /^[a-f0-9]{64}$/u, family);
      const replay = await call(enabled, family + "_plan", args);
      assert.equal(replay.planRef, result.planRef);
      assert.equal(replay.planDigest, result.planDigest);
      const status = await call(enabled, family + "_status", { planRef: result.planRef });
      assert.equal(status.planDigest, result.planDigest);
      const denied = await enabled.callTool({
        name: "obsidian_" + family + "_apply", arguments: { planRef: result.planRef, idempotencyKey: args.idempotencyKey },
      });
      assert.equal(denied.isError, true, "apply is unreachable even with the correct reference and key");
      sealed.push(result);
    }
    const bindingFingerprint = (await rows()).find(row => row.operationId === sealed[1].operationId).bindingFingerprint;
    const proposal = { version: 1, bindingFingerprint, baseSha256: sha(original) };
    const proposalInput = { ...patch("optimike:proposal:v1:original"), proposal };
    const imported = await call(enabled, "text_patch_plan", proposalInput);
    assert.equal(imported.applyAllowed, false);
    assert.equal((await call(enabled, "text_patch_plan", proposalInput)).planRef, imported.planRef);
    const composed = await call(enabled, "text_patch_plan", { ...patch("composition"), frontmatterOperations: fm("ignored").operations });
    assert.equal(composed.phase, "planned");
    // Without Obsidian, only a box the Tasks plugin has no part in is ticked.
    const tick = (key, operation, refused = false) => call(enabled, "text_patch_plan",
      { path: "Allowed/Tasks.md", idempotencyKey: "tick-" + key, operations: [{ op: "complete_task", ...operation }] }, refused);
    const ticked = await tick("plain", { text: "Plain" });
    assert.deepEqual(ticked.taskChanges, [{ operationIndex: 0, line: 4, before: "- [ ] Plain", after: ["- [x] Plain"] }]);
    for (const [key, text, reasonCode] of [
      ["recurring", "Recurring", "task_requires_obsidian"], ["custom", "Custom", "task_requires_obsidian"],
      ["dated", "Dated", "task_requires_obsidian"], ["operon", "Operon", "operon_task_refused"],
    ]) {
      const { error } = await tick(key, { text }, true);
      assert.equal(error.details.reasonCode, reasonCode, key);
      for (const [name] of error.message.matchAll(/\boperon_[a-z_]+/gu)) assert.ok(tools.has(name), "not listed here: " + name);
    }
    accentPlan = await call(enabled, "text_patch_plan", patch("accent-path", accentNote));
    assert.equal(accentPlan.phase, "planned");
    assert.deepEqual(await snapshot(), before, "plans and dry-run must preserve every vault entry");
    assert.equal((await rows()).length, 8);

    const now = Date.now();
    for (const [cause, value] of [
      ["evidence_unavailable", undefined],
      ["pull_too_old", { ...evidence, heartbeatAt: iso(now), lastSuccessfulPull: { startedAt: iso(now - 212_000), completedAt: iso(now - 200_000) } }],
      ["running", { ...evidence, state: "running" }],
    ]) {
      if (value) await put(value);
      else await rm(receipt);
      for (const [index, family] of names.entries()) {
        const refused = await call(enabled, family + "_plan", inputs[index](cause + "-" + family), true);
        assert.equal(refused.error.details.reasonCode, "upstream_sync_write_blocked", family);
        assert.equal(refused.error.details.syncWriteRefusal, cause, family);
        assert.equal(refused.planRef, undefined);
      }
      assert.equal((await rows()).length, 8, "a Sync refusal must publish no journal row");
      const status = await call(enabled, "text_patch_status", { planRef: sealed[1].planRef });
      assert.equal(status.phase, "planned", "status remains available without admitting another plan");
      await put(evidence);
    }

    for (const [family, input, reason] of [
      ["note_replace", replace("scope", "AllowedOther/Example.md"), "headless_markdown_plan_forbidden"],
      ["note_create", create("scope-create", "AllowedOther/N.md"), "headless_markdown_plan_forbidden"],
      ["text_patch", patch("hardlink", "Allowed/Shared.md"), "headless_markdown_plan_non_ordinary_path"],
      ["text_patch", patch("collision", "Allowed/café note.md"), "path_normalization_collision"],
      ["text_patch", patch("unicode-spelling", accentNote.normalize("NFD")), "headless_note_path_spelling"],
      ["note_create", create("missing-parent", "Allowed/Missing/New.md"), "NOT_FOUND"],
      ["note_create", create("create-collision", "Allowed/CAFÉ NOTE.md"), "note_name_case_collision"],
      ["text_patch", patch("yaml", "Allowed/Invalid.md"), "invalid_frontmatter"],
      ["text_patch", patch("yaml-null", "Allowed/Null.md"), "invalid_frontmatter"],
      ["text_patch", patch("quoted-date", "Allowed/Quoted.md"), "headless_date_key_unsupported"],
      ["frontmatter_patch", fm("quoted-date-fm", "Allowed/Quoted.md"), "headless_date_key_unsupported"],
      ["frontmatter_patch", fm("protected", note, "created_at"), "headless_markdown_plan_protected_key"],
      ["note_replace", { ...replace("stale-cas"), expectedBeforeSha256: "0".repeat(64) }, "note_replace_base_changed"],
      ["text_patch", { ...patch("optimike:proposal:v1:stale"), proposal: { ...proposal, baseSha256: "0".repeat(64) } }, "proposal_base_changed"],
      ["text_patch", { ...patch("optimike:proposal:v1:wrong-vault"),
        proposal: { ...proposal, bindingFingerprint: "0".repeat(64) } }, "proposal_authority_mismatch"],
    ]) {
      const refused = await call(enabled, family + "_plan", input, true);
      assert.equal(refused.error.details?.reasonCode ?? refused.error.code, reason, family + " " + input.idempotencyKey);
      assert.equal(refused.planRef, undefined);
    }
    assert.equal((await rows()).length, 8, "target or policy refusals must publish no journal row");
    assert.deepEqual(await snapshot(), before, "refusals must preserve every vault entry");
    const unquoted = await call(enabled, "note_replace_plan", { path: "Allowed/Quoted.md", idempotencyKey: "unquote", expectedBeforeSha256: sha(quoted),
      nextContent: quoted.replace('"updated_at"', "updated_at") });
    assert.equal(unquoted.phase, "planned", "the way out that the refusal gives");
  } finally { await enabled.close(); }

  // Inspect the same durable rows handed to a future effect implementation.
  Object.assign(process.env, env);
  const { config } = await import("../dist/config/index.js");
  const { HeadlessMarkdownPlanner } = await import("../dist/services/operations/headlessMarkdownPlanner.js");
  const { createFilesystemWriteAuthority } = await import("../dist/services/operations/headlessWriteAuthority.js");
  const planner = new HeadlessMarkdownPlanner(createFilesystemWriteAuthority(vault));
  const durable = await rows();
  for (const [index, family] of names.entries()) {
    const row = durable.find(item => item.operationId === sealed[index].operationId);
    assert.equal(row.headlessMarkdown.family, family.replace("_", "-"));
    assert.equal(row.headlessMarkdown.basis.path, row.path);
    assert.equal(row.headlessMarkdown.basis.sha256, family === "note_create" ? null : sha(original), "basis.sha256 is sealed");
    assert.match(row.headlessMarkdown.syncReceiptFingerprint, /^[a-f0-9]{64}$/u);
    assert.match(row.headlessMarkdown.policyDigest, /^[a-f0-9]{64}$/u);
    assert.equal(sha(row.nextContent), row.afterSha256);
    // The source has no creation date: only a new note is given one.
    assert.equal(/^created_at:/mu.test(row.nextContent), family === "note_create", family + ": creation date");
    assert.ok(/^updated_at:/mu.test(row.nextContent), family + ": modification date");
    assert.ok(await planner.matchesSeal(row), family);
  }
  const text = durable.find(row => row.operationId === sealed[1].operationId);
  assert.ok(text.nextContent.startsWith("\uFEFF---\r\n"));
  assert.equal(text.nextContent.replace(/\r\n/gu, "").includes("\n"), false);
  assert.equal(await planner.matchesSeal({ ...text, nextContent: "different" }), false);
  assert.equal(await planner.matchesSeal({ ...text, idempotencyIdentity: "0".repeat(64) }), false);
  assert.deepEqual(await snapshot(), before, "seal inspection must preserve every vault entry");

  // These fixture changes start after the no-effect checks above.
  await writeFile(path.join(vault, note), original + "external edit\r\n");
  assert.equal(await planner.matchesSeal(text), false, "changed base must invalidate the plan");
  await writeFile(path.join(vault, note), original);
  await rename(path.join(vault, note), path.join(vault, "Allowed/Renamed.md"));
  assert.equal(await planner.matchesSeal(text), false, "renamed target must invalidate the plan");
  await rename(path.join(vault, "Allowed/Renamed.md"), path.join(vault, note));
  await writeFile(path.join(vault, dates), JSON.stringify({ ...dateConfig, headerCreated: "other_created" }));
  assert.equal(await planner.matchesSeal(text), false, "date policy changed");
  await writeFile(path.join(vault, dates), JSON.stringify(dateConfig));
  config.headlessMarkdownPlanAllowedPaths = ["Elsewhere", "Allowed"];
  assert.equal(await planner.matchesSeal(text), false, "path policy changed");
  config.headlessMarkdownPlanAllowedPaths = ["Allowed"];
  // A newer receipt from the same vault and client, `ok` and fresh, keeps the
  // plan valid when its last pull started no earlier than the sealed one.
  for (const [label, shift] of [["newer", 1_000], ["older", -1_000]]) {
    await put({ ...evidence, heartbeatAt: iso(heartbeat + shift) });
    assert.equal(await planner.matchesSeal(text), true, label + " heartbeat with the same pull keeps the plan valid");
    await put(evidence);
    assert.ok(await planner.matchesSeal(text), "restoring the receipt verifies the original seal");
  }
  {
    const pull = evidence.lastSuccessfulPull;
    const moved = shift => ({ startedAt: iso(Date.parse(pull.startedAt) + shift), completedAt: iso(Date.parse(pull.completedAt) + shift) });
    await put({ ...evidence, lastSuccessfulPull: moved(-1_000) });
    assert.equal(await planner.matchesSeal(text), false, "an older pull invalidates the plan");
    await put({ ...evidence, state: "running" });
    assert.equal(await planner.matchesSeal(text), false, "a running Sync invalidates the plan");
    assert.equal(await planner.sealRefusal(text), "sync_running", "a running Sync is not a changed note");
    await put(evidence);
    assert.ok(await planner.matchesSeal(text), "restoring the receipt verifies the original seal");
  }
  await put({ ...evidence, clientBinding: "b".repeat(64) });
  assert.equal(await planner.matchesSeal(text), false, "a different bound receipt invalidates the plan");
  await rm(receipt);
  assert.equal(await planner.matchesSeal(text), false, "missing receipt must invalidate the plan");
  await put(evidence);
  assert.ok(await planner.matchesSeal(text), "restoring current observations verifies the original seal");
  const creation = durable.find(row => row.operationId === sealed[3].operationId);
  for (const appeared of [destination, "Allowed/new.md"]) {
    const filename = path.join(vault, appeared);
    await writeFile(filename, "Appeared after planning.\n", { flag: "wx" });
    assert.equal(await planner.matchesSeal(creation), false, appeared + " appeared after the creation plan");
    await rm(filename);
    assert.ok(await planner.matchesSeal(creation), "restoring absence verifies the creation seal");
  }
  const parent = path.join(vault, "Allowed");
  const parkedParent = path.join(scratch, "original-parent");
  await rename(parent, parkedParent);
  await mkdir(parent);
  assert.equal(await planner.matchesSeal(creation), false, "a different parent at the same path invalidates the creation seal");
  await rmdir(parent);
  await rename(parkedParent, parent);
  assert.ok(await planner.matchesSeal(creation), "restoring the original parent verifies the creation seal");

  const accented = durable.find(row => row.operationId === accentPlan.operationId);
  assert.ok(await planner.matchesSeal(accented), "the exact NFC path verifies");
  await rename(path.join(vault, accentDirectory), path.join(vault, decomposedDirectory));
  assert.equal(await planner.matchesSeal(accented), false, "renaming a path segment to NFD invalidates the seal");
  await rename(path.join(vault, decomposedDirectory), path.join(vault, accentDirectory));
  assert.ok(await planner.matchesSeal(accented), "restoring exact spelling verifies the original seal");

  // The Tasks plugin may act on any task of a vault that lists it, and an unreadable list proves nothing.
  const answers = [];
  for (const list of ['["dataview"]', '["obsidian-tasks-plugin"]', "{", undefined]) {
    const file = path.join(vault, ".obsidian/community-plugins.json");
    await (list === undefined ? rm(file) : writeFile(file, list));
    const { lines, refusal } = await planner.toggleTask({ line: "- [ ] Plain", done: true, bindingFingerprint: "" });
    answers.push(refusal ?? lines);
  }
  assert.deepEqual(answers, [["- [x] Plain"], "task_requires_obsidian", "task_requires_obsidian", ["- [x] Plain"]]);

  console.log(`Headless Markdown plans: ${before.length} synthetic vault entries (root included), 0 planning effects, all four MCP families and refusals verified.`);
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
