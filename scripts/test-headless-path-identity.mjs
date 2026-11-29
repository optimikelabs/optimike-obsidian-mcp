import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { indexVaultPathIdentities, normalizeVaultPathIdentity } from "../dist/services/vaultPathIdentity.js";
import { ObsidianNoteReplaceJournal } from "../dist/services/operations/obsidianNoteReplaceJournal.js";

const nfc = "Caf\u00e9";
const nfd = "Cafe\u0301";
assert.equal(normalizeVaultPathIdentity(nfd), nfc);
assert.equal(normalizeVaultPathIdentity("A\u00a0B.md"), "A B.md");
const nfcTwin = nfc + "/Item.md";
const nfdTwin = nfd + "/Item.md";
const mixed = nfd + "/Nested/\u00c9tat.md";
const syncOnly = "Re\u0301ception/De\u0301po\u0302t/Note.md";
const canonicalSync = syncOnly.normalize("NFC");
const emptyTwinNote = "Ae\u0301-empty/Only.md";
const canonicalEmptyTwin = emptyTwinNote.normalize("NFC");
const nbsp = "Space\u00a0Only.md";
const nbspTwin = "Double\u00a0Space.md";
const nbspCanonical = "Double Space.md";
const sample = indexVaultPathIdentities([nfdTwin, nfcTwin, mixed, syncOnly]);
assert.equal(sample.paths.get(nfcTwin), null);
assert.equal(sample.paths.get(canonicalSync), syncOnly);
assert.equal(sample.collisionFor(nfcTwin).code, "path_normalization_collision");
assert.equal(sample.collisionFor(mixed).path, nfc);
assert.equal(sample.collisionFor(canonicalSync), undefined);
assert.equal(indexVaultPathIdentities([nfcTwin, nfdTwin]).paths.get(nfcTwin), null);

const root = await mkdtemp(path.join(tmpdir(), "optimike-nfc-fixture-"));
const vault = path.join(root, "vault");
const journalPath = path.join(root, "state.sqlite");
const logsParent = fileURLToPath(new URL("../logs/", import.meta.url));
await mkdir(logsParent, { recursive: true });
const logs = await mkdtemp(path.join(logsParent, "nfc-fixture-"));
const fixture = new Map([
  [nfcTwin, "- [ ] nfcfixture primary\n"],
  [nfdTwin, "- [ ] nfcfixture shadow\n"],
  [mixed, "# mixed nested\n"],
  [nbsp, "Nonbreaking spelling.\n"],
  [nbspTwin, "First spelling.\n"],
  [nbspCanonical, "Second spelling.\n"],
  [syncOnly, "- [ ] nfcfixture Sync path\n"],
  [emptyTwinNote, "- [ ] hidden by empty ancestor twin\n"],
  ["Inventory.base", "views:\n  - type: table\n    name: All\n"],
  [".obsidian/community-plugins.json", '["frontmatter-date-manager"]'],
  [".obsidian/plugins/frontmatter-date-manager/data.json", JSON.stringify({
    headerCreated: "created_at", headerUpdated: "updated_at", enableAutoUpdate: true, enableCreateTime: true,
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "",
  })],
]);
const client = new Client({ name: "headless-path-identity-fixture", version: "1" });
const transportOptions = {
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  cwd: root,
  env: { ...isolatedStateEnv(), MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full",
    MCP_WRITE_MODE: "full", OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_ENABLE_CACHE: "true",
    MCP_VAULT_INSTRUCTIONS: "off", TZ: "UTC", OPTIMIKE_VAULT_TIMEZONE: "UTC",
    MCP_HEADLESS_GOVERNED_JOURNAL_PATH: journalPath, MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "true",
    OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
    OBSIDIAN_BASE_URL: "http://127.0.0.1:1", SEMANTIC_SEARCH_PREWARM: "false", MCP_LOG_LEVEL: "error", LOGS_DIR: logs },
  stderr: "ignore",
};
const transport = new StdioClientTransport(transportOptions);
async function call(name, args, fails = false, caller = client) {
  const output = await caller.callTool({ name, arguments: args });
  assert.equal(Boolean(output.isError), fails, JSON.stringify(output.content));
  return JSON.parse(output.content[0].text);
}
try {
  for (const [relative, content] of fixture) {
    const filename = path.join(vault, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, content, { flag: "wx" });
  }
  // An empty NFC folder still makes the decomposed ancestor ambiguous to a writer.
  await mkdir(path.join(vault, "A\u00e9-empty"), { recursive: true });
  await mkdir(path.join(vault, "Ae\u0301-empty"), { recursive: true });
  await client.connect(transport);
  const read = await call("obsidian_read_note", { filePath: nfdTwin, format: "json" });
  assert.equal(read.path.replace(/^\//u, ""), nfcTwin);
  assert.equal(read.content, null);
  assert.deepEqual(read.normalizationCollision.diskPaths, ["/" + nfcTwin, "/" + nfdTwin].sort());
  const emptyAncestor = await call("obsidian_read_note", { filePath: canonicalEmptyTwin, format: "markdown" });
  assert.equal(emptyAncestor.content, null);
  assert.equal(emptyAncestor.normalizationCollision.path, "/A\u00e9-empty");
  assert.equal(read.normalizationCollision.code, "path_normalization_collision");
  const missing = await call("obsidian_read_note", { filePath: "Definitely Absent.md" }, true);
  assert.equal(missing.error.code, "NOT_FOUND");
  const uniqueSpace = await call("obsidian_read_note", { filePath: "Space Only.md", format: "json" });
  assert.match(uniqueSpace.content.content, /Nonbreaking spelling/u);
  const duplicateSpace = await call("obsidian_read_note", { filePath: nbspCanonical, format: "json" });
  assert.equal(duplicateSpace.normalizationCollision.code, "path_normalization_collision");
  const occupied = await call("obsidian_note_create_plan", {
    path: "Space Only.md", idempotencyKey: "occupied-space", content: "Refused.\n",
  }, true);
  assert.equal(occupied.error.details.reasonCode, "headless_create_target_exists");
  const list = await call("obsidian_list_notes", { dirPath: nfd, recursionDepth: -1, responseMode: "compact" });
  assert.equal(list.entries.filter(entry => entry.path?.endsWith("Item.md")).length, 1);
  assert.ok(list.entries.some(entry => entry.path?.endsWith("Nested/\u00c9tat.md")));
  assert.ok(list.pathNormalizationCollisions.some(item => item.path === "/" + nfcTwin));
  const search = await call("obsidian_global_search", { query: "nfcfixture", responseMode: "compact" });
  assert.deepEqual(search.results.map(hit => hit.path.replace(/^\//u, "")), [canonicalSync]);
  assert.ok(search.pathNormalizationCollisions.some(item => item.path === "/" + nfcTwin));
  const rows = await call("bases_query", { base_id: "Inventory.base", property_only: true, limit: 20 });
  assert.deepEqual(rows.rows.map(row => row.file.path.replace(/^\//u, "")).sort(),
    [nfcTwin, mixed.normalize("NFC"), canonicalSync, canonicalEmptyTwin, "Space Only.md", nbspCanonical].sort());
  const collidedRow = rows.rows.find(row => row.file.path.endsWith("Item.md"));
  assert.equal(collidedRow.file.normalizationCollision.code, "path_normalization_collision");
  assert.deepEqual(collidedRow.props, {});
  assert.ok(rows.pathNormalizationCollisions.some(item => item.path === "/" + nfcTwin));
  const tasks = await call("list_all_tasks", { path: nfd, responseMode: "compact" });
  assert.deepEqual(tasks.tasks, []);
  assert.ok(tasks.pathNormalizationCollisions.some(item => item.path === "/" + nfcTwin));
  const allTasks = await call("list_all_tasks", { responseMode: "compact" });
  assert.deepEqual(allTasks.tasks.map(task => task.description), ["nfcfixture Sync path"]);
  assert.ok(allTasks.tasks[0].filePath.replaceAll("\\", "/").endsWith("/" + canonicalSync));
  const collision = "path_normalization_collision";
  const refused = async (tool, args) => {
    const reply = await call(tool, args, true);
    assert.equal(reply.error.details.reasonCode, collision, JSON.stringify(reply));
  };
  const patch = (target, idempotencyKey, text = "refused") => ({
    path: target, idempotencyKey, operations: [{ op: "append_body", text }],
  });
  const targets = [nfcTwin, nfdTwin, mixed, nbspTwin, nbspCanonical];
  // If the filesystem accepts a case alias, that alias still addresses the collision.
  const caseAlias = nfcTwin.toLowerCase();
  try {
    await lstat(path.join(vault, caseAlias));
    targets.push(caseAlias);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const target of targets) {
    await refused("obsidian_text_patch_plan", patch(target, "blocked-text"));
  }
  await refused("obsidian_frontmatter_patch_plan", { path: nfcTwin, idempotencyKey: "blocked-frontmatter",
    operations: [{ op: "set", key: "status", value: "done" }] });
  await refused("obsidian_note_replace_plan", { path: nfcTwin, idempotencyKey: "blocked-replace", nextContent: "Different.\n" });
  await refused("obsidian_note_create_plan", { path: "A\u00e9-empty/New.md", idempotencyKey: "blocked-new", content: "New.\n" });
  await refused("obsidian_note_move_plan", { sourcePath: nfcTwin, destinationPath: "Moved.md", idempotencyKey: "blocked-move" });
  await refused("obsidian_note_move_plan", { sourcePath: canonicalSync, destinationPath: "A\u00e9-empty/Moved.md",
    idempotencyKey: "blocked-move-destination" });
  await refused("obsidian_note_delete_plan", { path: nfcTwin, idempotencyKey: "blocked-delete", acknowledgeBacklinks: true });

  const plannedAlias = await call("obsidian_text_patch_plan", patch(canonicalSync, "alias", "Sync alias updated"));
  const aliasWrite = await call("obsidian_text_patch_apply", { planRef: plannedAlias.planRef, idempotencyKey: "alias" });
  assert.equal(aliasWrite.outcome, "committed");
  assert.match(await readFile(path.join(vault, syncOnly), "utf8"), /Sync alias updated/u);
  await assert.rejects(lstat(path.join(vault, canonicalSync)), { code: "ENOENT" });
  const refreshed = await call("obsidian_read_note", { filePath: canonicalSync, format: "json" });
  assert.match(refreshed.content.content, /Sync alias updated/u);
  assert.equal(refreshed.normalizationCollision, undefined);
  for (const relative of [nfcTwin, nfdTwin, mixed]) {
    assert.equal(await readFile(path.join(vault, relative), "utf8"), fixture.get(relative));
  }
  await assert.rejects(lstat(path.join(vault, "Moved.md")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(vault, "A\u00e9-empty", "Moved.md")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(vault, "A\u00e9-empty", "New.md")), { code: "ENOENT" });

  const latePath = "Late/" + nfc + ".md";
  const lateTwin = "Late/" + nfd + ".md";
  await mkdir(path.join(vault, "Late"));
  const lateCreate = await call("obsidian_note_create_plan", { path: latePath, idempotencyKey: "late-create", content: "New.\n" });
  await writeFile(path.join(vault, latePath), "Initial.\n", { flag: "wx" });
  const lateApply = await call("obsidian_text_patch_plan", patch(latePath, "late-apply"));
  const lateRecover = await call("obsidian_text_patch_plan", patch(latePath, "late-recover"));
  // Simulate a process interruption before staging, then introduce a twin
  // before either a fresh apply or a recovery can publish anything.
  const journal = new ObsidianNoteReplaceJournal(journalPath);
  try {
    const applying = journal.transition(lateRecover.operationId, ["planned"], "applying");
    journal.transition(lateRecover.operationId, ["applying"], "outcome_unknown", "Synthetic interruption",
      applying.executionOwner.attemptId);
  } finally {
    journal.close();
  }
  await writeFile(path.join(vault, lateTwin), "Twin.\n", { flag: "wx" });
  const conflictAtApply = await call("obsidian_text_patch_apply", { planRef: lateApply.planRef, idempotencyKey: "late-apply" });
  assert.equal(conflictAtApply.outcome, "conflict");
  assert.equal(conflictAtApply.postflight.reason, collision);
  const settledApply = await call("obsidian_text_patch_status", { planRef: lateApply.planRef, idempotencyKey: "late-apply" });
  assert.equal(settledApply.outcome, "conflict");
  const conflictAtCreate = await call("obsidian_note_create_apply", { planRef: lateCreate.planRef, idempotencyKey: "late-create" });
  assert.equal(conflictAtCreate.outcome, "conflict");
  assert.equal(conflictAtCreate.reasonCode, collision);
  await refused("obsidian_text_patch_recover", { planRef: lateRecover.planRef, idempotencyKey: "late-recover" });
  assert.equal(await readFile(path.join(vault, latePath), "utf8"), "Initial.\n");
  assert.equal(await readFile(path.join(vault, lateTwin), "utf8"), "Twin.\n");
  const sqliteReader = new Client({ name: "headless-path-identity-shared-cache-reader", version: "1" });
  const sqliteTransport = new StdioClientTransport({
    ...transportOptions, env: { ...transportOptions.env, OBSIDIAN_ENABLE_CACHE: "false" },
  });
  try {
    await sqliteReader.connect(sqliteTransport);
    const sharedTasks = await call("list_all_tasks", { path: "A\u00e9-empty" }, false, sqliteReader);
    assert.deepEqual(sharedTasks.tasks, []);
    assert.ok(sharedTasks.pathNormalizationCollisions.some(item => item.path === "/A\u00e9-empty"));
  } finally {
    await sqliteTransport.close();
  }
  console.log("PASS: NFC and nonbreaking-space identity, physical Sync spelling, cache/list/search/Tasks/Bases reads and colliding write refusals");
} finally {
  await transport.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
  await rm(logs, { recursive: true, force: true, maxRetries: 3 });
}
