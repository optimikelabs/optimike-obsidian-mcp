import { syntheticSyncHeartbeat } from "./test-support/synthetic-sync-heartbeat.mjs";
// Synthetic regression matrix from the independent review of governed path identity.
// Run on filesystems that preserve distinct NFC/NFD names, including NTFS and ext4.
import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { HeadlessOperationJournal } from "../dist/services/operations/headlessOperationJournal.js";
import { normalizeVaultPathIdentity } from "../dist/services/vaultPathIdentity.js";
import { vaultBinding } from "../dist/services/operations/headlessVaultFiles.js";
import { ObsidianNoteReplaceJournal } from "../dist/services/operations/obsidianNoteReplaceJournal.js";

const root = await mkdtemp(path.join(tmpdir(), "optimike-write-identities-"));
const vault = path.join(root, "vault");
const journalPath = path.join(root, "writes.sqlite");
const relocationJournalPath = journalPath;
const collision = "path_normalization_collision";
const client = new Client({ name: "governed-write-path-identity-matrix", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  cwd: root, stderr: "ignore",
  env: {
    ...isolatedStateEnv(),
    OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
    OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(root, "heartbeat.json"),
    OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
    MCP_HEADLESS_GOVERNED_JOURNAL_PATH: journalPath, MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: relocationJournalPath,
    OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
    MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full", MCP_WRITE_MODE: "full",
    MCP_VAULT_INSTRUCTIONS: "off", TZ: "UTC", OPTIMIKE_VAULT_TIMEZONE: "UTC",
    MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "true", SEMANTIC_SEARCH_PREWARM: "false", MCP_LOG_LEVEL: "error",
  },
});

const aliases = [
  ["nfc-nfd", "Caf\u00e9 note.md", "Cafe\u0301 note.md"],
  ["space-nbsp", "Two words.md", "Two\u00a0words.md"],
  ["nbsp-space", "Two\u00a0words.md", "Two words.md"],
];
const note = body => "---\npriority: 1\n---\n" + body + "\n";
const patch = [{ op: "set", key: "priority", value: 2 }];
const operations = [
  { name: "obsidian_text_patch", plan: p => ({ path: p, operations: [{ op: "append_body", text: "Written" }] }) },
  { name: "obsidian_frontmatter_patch", plan: p => ({ path: p, operations: patch }) },
  { name: "obsidian_note_replace", plan: p => ({ path: p, nextContent: note("Written") }) },
  { name: "bases_rows_patch", plan: (p, dir) => ({
    baseId: dir + ".base", view: "Main", rows: [{ path: p, operations: patch }],
  }), rows: true },
  { name: "obsidian_note_create", plan: p => ({ path: p, content: "Written\n" }), creation: true },
  { name: "obsidian_note_move", plan: (p, dir) => ({ sourcePath: p, destinationPath: dir + "/Moved.md" }), relocation: true },
  { name: "obsidian_note_delete", plan: p => ({ path: p, acknowledgeBacklinks: true }), relocation: true },
];

async function put(relative, bytes) {
  const filename = path.join(vault, relative);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, bytes, { flag: "wx" });
}

async function snapshot(dir) {
  const entries = await readdir(path.join(vault, dir), { recursive: true, withFileTypes: true });
  const paths = entries.filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name)).sort();
  return Promise.all(paths.map(async filename => [path.relative(vault, filename), (await readFile(filename)).toString("base64")]));
}

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  return JSON.parse(result.content[0].text);
}
const reason = result => result.error?.details?.reasonCode ?? result.reasonCode ?? result.postflight?.reason ?? result.reason;

function markInterrupted(op, planned) {
  if (op.relocation) {
    const journal = new HeadlessOperationJournal(relocationJournalPath, vaultBinding(vault).fingerprint);
    journal.transaction(tx => tx.claim(tx.read(planned.operationId), planned.affectedPaths));
    return async () => {
      // Simulate a user disambiguating both spellings, then resolve this pending
      // graph operation so the next case can acquire the per-vault reservation.
      const result = await call(op.name + "_recover", { planRef: planned.planRef, idempotencyKey: planned.idempotencyKey });
      assert.equal(result.outcome, "committed");
    };
  }
  const journal = new ObsidianNoteReplaceJournal(journalPath);
  try {
    const applying = journal.transition(planned.operationId, ["planned"], "applying");
    journal.transition(applying.operationId, ["applying"], "outcome_unknown", "Synthetic interruption",
      applying.executionOwner.attemptId);
  } finally {
    journal.close();
  }
}

let count = 0;
async function runCase(op, aliases, stage) {
  const [variant, leaf, twinLeaf] = aliases;
  const id = [op.name, variant, stage].join("-");
  const dir = "case-" + ++count;
  const target = dir + "/" + leaf;
  const twin = dir + "/" + twinLeaf;
  const addTwin = () => put(twin, note("Twin"));
  const doPlan = () => call(op.name + "_plan", { ...op.plan(target, dir), idempotencyKey: id });
  if (op.rows) {
    await put(dir + ".base", JSON.stringify({
      filters: 'file.inFolder("' + dir + '")', views: [{ type: "table", name: "Main" }],
    }));
  }
  if (op.creation) await mkdir(path.join(vault, dir));
  else await put(target, note("Original"));

  const unchanged = async (refuse, expected = collision) => {
    const before = await snapshot(dir);
    assert.equal(reason(await refuse()), expected, id);
    assert.deepEqual(await snapshot(dir), before, id + " changed vault bytes");
  };

  if (stage === "plan") {
    await addTwin();
    if (op.creation) await put(target, note("Original"));
    await unchanged(doPlan);
    return;
  }

  const planned = await doPlan();
  assert.equal(planned.phase, "planned", id + " control plan: " + JSON.stringify(planned));
  const args = { planRef: planned.planRef, idempotencyKey: id };
  if (stage === "apply") {
    await addTwin();
    // Check both collisions and an existing unique alias on create.
    if (op.creation && variant !== "nbsp-space") await put(target, note("Original"));
    await unchanged(() => call(op.name + "_apply", args),
      op.creation && variant === "nbsp-space" ? "headless_create_target_exists" : collision);
    const status = await call(op.name + "_status", { planRef: planned.planRef });
    assert.equal(status.phase, "terminal", id);
    assert.equal(status.outcome, "conflict", id);
    return;
  }

  if (stage === "recover") {
    const finish = markInterrupted(op, { ...planned, idempotencyKey: id });
    await addTwin();
    await unchanged(() => call(op.name + "_recover", args));
    if (finish) {
      await rm(path.join(vault, twin));
      await finish();
    }
    return;
  }

  const applied = await call(op.name + "_apply", args);
  assert.equal(applied.outcome, "committed", id + " control apply: " + JSON.stringify(applied));
  const operationRef = op.rows ? applied.rows[0].revertOperationRef : planned.planRef;
  assert.ok(operationRef, id);
  const planRevert = () => call("obsidian_operation_revert_plan", { path: target, operationRef, idempotencyKey: id + "-revert" });
  const revertTwin = op.creation && normalizeVaultPathIdentity(target) !== target ? target : twin;
  if (stage === "revert-plan") {
    await put(revertTwin, note("Twin"));
    await unchanged(planRevert);
    return;
  }

  const revert = await planRevert();
  assert.equal(revert.phase, "planned", id + " control revert: " + JSON.stringify(revert));
  if (stage === "revert-recover") markInterrupted({}, revert);
  await put(revertTwin, note("Twin"));
  const action = stage === "revert-recover" ? "recover" : "apply";
  await unchanged(() => call("obsidian_operation_revert_" + action, {
    planRef: revert.planRef, idempotencyKey: id + "-revert",
  }));
  const status = await call("obsidian_operation_revert_status", { planRef: revert.planRef });
  assert.equal(status.outcome, "conflict", id);
}

try {
  await put(".obsidian/app.json", JSON.stringify({ alwaysUpdateLinks: false, trashOption: "local" }));
  await put(".obsidian/community-plugins.json", '["frontmatter-date-manager"]');
  await put(".obsidian/plugins/frontmatter-date-manager/data.json", JSON.stringify({
    headerCreated: "created_at", headerUpdated: "updated_at", enableAutoUpdate: true, enableCreateTime: true,
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "",
  }));
  await syntheticSyncHeartbeat(vault, path.join(root, "heartbeat.json"));
  await client.connect(transport);
  for (const pair of aliases) {
    for (const op of operations) {
      const stages = ["plan", "apply"];
      if (!op.creation) stages.push("recover");
      if (!op.relocation) stages.push("revert-plan", "revert-apply");
      if (!op.relocation && !op.creation) stages.push("revert-recover");
      for (const stage of stages) await runCase(op, pair, stage);
    }
  }
  console.log("PASS: " + count + " governed path identity cases across apply, recover and revert");
} finally {
  await transport.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
