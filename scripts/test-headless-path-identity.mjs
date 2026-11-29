import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { indexVaultPathIdentities, normalizeVaultPathIdentity } from "../dist/services/vaultPathIdentity.js";

const nfc = "Caf\u00e9";
const nfd = "Cafe\u0301";
assert.equal(normalizeVaultPathIdentity(nfd), nfc);
assert.equal(normalizeVaultPathIdentity("A\u00a0B.md"), "A\u00a0B.md");
const nfcTwin = nfc + "/Item.md";
const nfdTwin = nfd + "/Item.md";
const mixed = nfd + "/Nested/\u00c9tat.md";
const syncOnly = "Re\u0301ception/De\u0301po\u0302t/Note.md";
const canonicalSync = syncOnly.normalize("NFC");
const emptyTwinNote = "Ae\u0301-empty/Only.md";
const canonicalEmptyTwin = emptyTwinNote.normalize("NFC");
const sample = indexVaultPathIdentities([nfdTwin, nfcTwin, mixed, syncOnly]);
assert.equal(sample.paths.get(nfcTwin), null);
assert.equal(sample.paths.get(canonicalSync), syncOnly);
assert.equal(sample.collisionFor(nfcTwin).code, "path_normalization_collision");
assert.equal(sample.collisionFor(mixed).path, nfc);
assert.equal(sample.collisionFor(canonicalSync), undefined);
assert.equal(indexVaultPathIdentities([nfcTwin, nfdTwin]).paths.get(nfcTwin), null);

const root = await mkdtemp(path.join(tmpdir(), "optimike-nfc-fixture-"));
const vault = path.join(root, "vault");
const logsParent = fileURLToPath(new URL("../logs/", import.meta.url));
await mkdir(logsParent, { recursive: true });
const logs = await mkdtemp(path.join(logsParent, "nfc-fixture-"));
const fixture = new Map([
  [nfcTwin, "- [ ] nfcfixture primary\n"],
  [nfdTwin, "- [ ] nfcfixture shadow\n"],
  [mixed, "# mixed nested\n"],
  [syncOnly, "- [ ] nfcfixture Sync path\n"],
  [emptyTwinNote, "- [ ] hidden by empty ancestor twin\n"],
  ["Inventory.base", "views:\n  - type: table\n    name: All\n"],
]);
const client = new Client({ name: "headless-path-identity-fixture", version: "1" });
const transportOptions = {
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  cwd: root,
  env: { ...isolatedStateEnv(), MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full",
    MCP_WRITE_MODE: "guarded", OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_ENABLE_CACHE: "true",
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
  const list = await call("obsidian_list_notes", { dirPath: nfd, recursionDepth: -1, responseMode: "compact" });
  assert.equal(list.entries.filter(entry => entry.path?.endsWith("Item.md")).length, 1);
  assert.ok(list.entries.some(entry => entry.path?.endsWith("Nested/\u00c9tat.md")));
  assert.ok(list.pathNormalizationCollisions.some(item => item.path === "/" + nfcTwin));
  const search = await call("obsidian_global_search", { query: "nfcfixture", responseMode: "compact" });
  assert.deepEqual(search.results.map(hit => hit.path.replace(/^\//u, "")), [canonicalSync]);
  assert.ok(search.pathNormalizationCollisions.some(item => item.path === "/" + nfcTwin));
  const rows = await call("bases_query", { base_id: "Inventory.base", limit: 20 });
  assert.deepEqual(rows.rows.map(row => row.file.path.replace(/^\//u, "")).sort(),
    [nfcTwin, mixed.normalize("NFC"), canonicalSync, canonicalEmptyTwin].sort());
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
  const targets = [nfcTwin, nfdTwin, mixed, "A\u00e9-empty/New.md"];
  // If the filesystem accepts a case alias, that alias still addresses the collision.
  const caseAlias = nfcTwin.toLowerCase();
  try {
    await lstat(path.join(vault, caseAlias));
    targets.push(caseAlias);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const target of targets) {
    const error = await call("obsidian_update_note", { targetType: "filePath", targetIdentifier: target, modificationType: "wholeFile", wholeFileMode: "append", content: "refused" }, true);
    assert.equal(error.error.details.reasonCode, "path_normalization_collision", JSON.stringify(error));
  }
  await call("obsidian_update_note", { targetType: "filePath", targetIdentifier: canonicalSync, modificationType: "wholeFile", wholeFileMode: "append", content: "Sync alias updated" });
  assert.match(await readFile(path.join(vault, syncOnly), "utf8"), /Sync alias updated/u);
  const refreshed = await call("obsidian_read_note", { filePath: canonicalSync, format: "json" });
  assert.match(refreshed.content.content, /Sync alias updated/u);
  assert.equal(refreshed.normalizationCollision, undefined);
  for (const relative of [nfcTwin, nfdTwin, mixed]) {
    assert.equal(await readFile(path.join(vault, relative), "utf8"), fixture.get(relative));
  }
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
  console.log("PASS: NFC identity, physical Sync spelling, cache/list/search/Tasks/Bases reads and colliding write refusals");
} finally {
  await transport.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
  await rm(logs, { recursive: true, force: true, maxRetries: 3 });
}
