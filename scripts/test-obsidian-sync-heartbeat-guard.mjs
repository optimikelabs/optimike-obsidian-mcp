import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

// The heartbeat must never start a Sync pass that obsidian-headless 0.0.14
// would turn into remote deletions: its state lists server files, and a pass
// deletes on the server each listed file missing from the vault.
const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "sync-guard-")));
const vault = path.join(scratch, "vault");
const receiptPath = path.join(scratch, "receipt.json");
const calls = path.join(scratch, "ob-calls.log");
const cli = path.join(scratch, "fake-ob.mjs");
const vaultId = "c".repeat(32);
// The state location of obsidian-headless 0.0.14 for a home and XDG directory.
const stateOf = (home, xdg) => path.join(process.platform === "linux"
  ? path.join(xdg, "obsidian-headless") : path.join(home, ".obsidian-headless"), "sync", vaultId);
const home = path.join(scratch, "home");
const xdg = path.join(scratch, "xdg");
const obState = stateOf(home, xdg);

try {
  // The fake CLI logs each command. Its pass downloads the remote note and
  // records it in server_files, as a real first pass would.
  await writeFile(cli, [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'import path from "node:path";',
    'import { DatabaseSync } from "node:sqlite";',
    'const [command, , vault] = process.argv.slice(2);',
    'const { OB_FIXTURE_CALLS, OB_FIXTURE_STATE, OB_FIXTURE_MODE, OB_FIXTURE_ID } = process.env;',
    'appendFileSync(OB_FIXTURE_CALLS, command + "\\n");',
    'if (command === "sync-status") {',
    '  console.log(JSON.stringify({ vaultId: OB_FIXTURE_ID, vaultPath: vault, syncMode: OB_FIXTURE_MODE, configDir: ".obsidian" }));',
    '} else {',
    '  writeFileSync(path.join(vault, "Note.md"), "# Remote note\\n");',
    '  const db = new DatabaseSync(path.join(OB_FIXTURE_STATE, "state.db"));',
    '  db.exec("CREATE TABLE IF NOT EXISTS server_files (path TEXT PRIMARY KEY, data TEXT NOT NULL)");',
    '  db.prepare("INSERT OR REPLACE INTO server_files (path, data) VALUES (?, ?)").run("Note.md", "{}");',
    '  db.close();',
    '}',
  ].join("\n"), "utf8");
  await mkdir(vault);
  await mkdir(obState, { recursive: true });
  // sync-setup leaves config.json; sync-config can leave an empty state.db.
  await writeFile(path.join(obState, "config.json"), "{}", "utf8");
  const environment = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg,
    OB_FIXTURE_CALLS: calls, OB_FIXTURE_STATE: obState, OB_FIXTURE_MODE: "bidirectional", OB_FIXTURE_ID: vaultId };
  const run = (extra = [], env = {}) => promisify(execFile)(process.execPath, [
    "scripts/obsidian-sync-heartbeat.mjs", "--vault", vault, "--heartbeat", receiptPath, "--ob-cli", cli,
    "--timeout-seconds", "30", ...extra,
  ], { env: { ...environment, ...env } });
  const passes = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(line => line === "sync").length;
  const receipt = async () => JSON.parse(await readFile(receiptPath, "utf8"));
  const allowed = async (label, extra, env) => {
    const before = await passes();
    await run(extra, env).catch(error => assert.fail(label + ": " + error.stderr.trim()));
    assert.equal(await passes(), before + 1, label + ": one ob sync");
    const { state, refusal } = await receipt();
    assert.deepEqual({ state, refusal }, { state: "ok", refusal: undefined }, label);
  };
  const refused = async (reason, label, extra, env) => {
    const before = await passes();
    await assert.rejects(run(extra, env), error => error.code === 1 && error.stderr.includes("Sync pass refused: " + reason), label);
    assert.equal(await passes(), before, label + ": no ob sync");
    const { state, refusal } = await receipt();
    assert.deepEqual({ state, refusal }, { state: "error", refusal: reason }, label);
  };

  // W4: a real first start, with no server inventory, is allowed on an empty vault.
  await allowed("first start, no state.db");
  await rm(path.join(vault, "Note.md"));
  const empty = new DatabaseSync(path.join(obState, "state.db"));
  empty.exec("DELETE FROM server_files");
  empty.close();
  await allowed("first start, state.db without server files");
  await allowed("normal pass on the populated vault");
  const firstRoot = (await receipt()).vaultRoot;

  // W1: emptied in place (only Obsidian's dot folder left), with the state kept.
  await rm(path.join(vault, "Note.md"));
  await mkdir(path.join(vault, ".obsidian"));
  await refused("vault_empty_with_sync_state", "W1 empty vault with ob state");
  await refused("vault_empty_with_sync_state", "W1 pull-only", [], { OB_FIXTURE_MODE: "pull-only" });
  // W5: the voluntary resume never accepts an empty vault with a server inventory.
  await refused("vault_empty_with_sync_state", "W5 resume on an empty vault", ["--accept-vault-root"]);
  assert.equal((await receipt()).vaultRoot, firstRoot, "a refusal keeps the last successful root");
  await writeFile(path.join(vault, "Note.md"), "# Remote note\n");
  await allowed("vault restored in place");

  // W2: another directory, not empty, at the same path.
  await rename(vault, vault + "-previous");
  await mkdir(vault);
  await writeFile(path.join(vault, "Other.md"), "# Foreign note\n");
  await refused("vault_root_changed", "W2 replaced root");
  await refused("vault_root_changed", "W2 refusal persists without the option");
  // W5: only the explicit option accepts the new root, which becomes the reference.
  await allowed("W5 explicit resume", ["--accept-vault-root"]);
  assert.notEqual((await receipt()).vaultRoot, firstRoot);
  await allowed("pass after the resume, without the option");

  // W3: receipt lost, ob state kept, vault empty.
  await rm(receiptPath);
  await rm(vault, { recursive: true });
  await mkdir(vault);
  await refused("vault_empty_with_sync_state", "W3 lost receipt, empty vault");
  await rm(receiptPath);
  const elsewhere = path.join(scratch, "elsewhere");
  await refused("sync_state_unknown", "W3 ob state not where 0.0.14 keeps it", [],
    { HOME: elsewhere, USERPROFILE: elsewhere, XDG_CONFIG_HOME: elsewhere });
  await writeFile(path.join(obState, "state.db"), "not a database", "utf8");
  await refused("sync_state_unknown", "W3 unreadable ob state");

  console.log("PASS: the Sync heartbeat refuses passes on an empty or replaced vault with an ob state.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
