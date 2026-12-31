import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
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
  // records it in server_files as 0.0.14 does (JSON of the server record).
  await writeFile(cli, [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'import path from "node:path";',
    'import { DatabaseSync } from "node:sqlite";',
    'const [command, , vault] = process.argv.slice(2);',
    'const { OB_FIXTURE_CALLS, OB_FIXTURE_STATE, OB_FIXTURE_MODE, OB_FIXTURE_ID } = process.env;',
    'appendFileSync(OB_FIXTURE_CALLS, command + "\\n");',
    'if (command === "sync-status") {',
    '  console.log(JSON.stringify({ vaultId: OB_FIXTURE_ID, vaultPath: vault, syncMode: OB_FIXTURE_MODE, configDir: ".obsidian",',
    '    excludedFolders: JSON.parse(process.env.OB_FIXTURE_EXCLUDED || "[]") }));',
    '} else {',
    '  writeFileSync(path.join(vault, "Note.md"), "# Remote note\\n");',
    '  const db = new DatabaseSync(path.join(OB_FIXTURE_STATE, "state.db"));',
    '  db.exec("CREATE TABLE IF NOT EXISTS server_files (path TEXT PRIMARY KEY, data TEXT NOT NULL)");',
    '  db.prepare("INSERT OR REPLACE INTO server_files (path, data) VALUES (?, ?)").run("Note.md", JSON.stringify({ path: "Note.md", folder: false, deleted: false }));',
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
  // Replace the server inventory; each entry is a path or [path, record fields].
  const inventory = entries => {
    const db = new DatabaseSync(path.join(obState, "state.db"));
    db.exec("DELETE FROM server_files");
    for (const entry of entries) {
      const [file, fields] = typeof entry === "string" ? [entry, {}] : entry;
      db.prepare("INSERT INTO server_files (path, data) VALUES (?, ?)")
        .run(file, JSON.stringify({ path: file, folder: false, deleted: false, ...fields }));
    }
    db.close();
  };
  const notes = ["Note.md", ...Array.from({ length: 9 }, (_, index) => "Agents/N" + index + ".md")];
  const writeNotes = async () => {
    await mkdir(path.join(vault, "Agents"), { recursive: true });
    for (const note of notes) await writeFile(path.join(vault, note), "# " + note + "\n");
  };
  const skipped = [];

  // W4: a real first start, with no server inventory, is allowed on an empty vault.
  await allowed("first start, no state.db");
  await rm(path.join(vault, "Note.md"));
  inventory([]);
  await allowed("first start, state.db without server files");
  await allowed("normal pass on the populated vault");
  const firstRoot = (await receipt()).vaultRoot;

  // W1: emptied in place (only Obsidian's dot folder left), with the state kept.
  await rm(path.join(vault, "Note.md"));
  await mkdir(path.join(vault, ".obsidian"));
  await refused("vault_missing_synced_files", "W1 empty vault with ob state");
  await refused("vault_missing_synced_files", "W1 pull-only", [], { OB_FIXTURE_MODE: "pull-only" });
  // W5: the voluntary resume never accepts a vault missing the listed files.
  await refused("vault_missing_synced_files", "W5 resume on an empty vault", ["--accept-vault-root"]);
  assert.equal((await receipt()).vaultRoot, firstRoot, "a refusal keeps the last successful root");
  await writeFile(path.join(vault, "Note.md"), "# Remote note\n");
  await allowed("vault restored in place");

  // Entries ob 0.0.14 does not expect on disk are not counted: deleted, dot and non-note.
  inventory(["Note.md", ["Gone.md", { deleted: true }], ".obsidian/app.json", ".trash/Old.md", "Image.png"]);
  await allowed("only listed notes that ob keeps on disk count");
  inventory(["Note.md", "Private/A.md", "Private/B.md"]);
  await allowed("notes in folders excluded from Sync are not counted", [], { OB_FIXTURE_EXCLUDED: '["Private"]' });

  // W8: an ordinary local deletion below the threshold (1 of 10 notes) passes.
  await writeNotes();
  inventory(notes);
  await rm(path.join(vault, notes[9]));
  await allowed("W8 one note of ten deleted locally");
  await writeFile(path.join(vault, notes[9]), "# restored\n");

  // W6: receipt lost, and the root replaced by a folder that only holds the
  // Agents/ mount point with 1 of the 10 listed notes.
  await rm(receiptPath);
  await rename(vault, vault + "-w6");
  await mkdir(path.join(vault, "Agents"), { recursive: true });
  await writeFile(path.join(vault, notes[1]), "# mounted\n");
  await refused("vault_missing_synced_files", "W6 lost receipt, root with only a sub-mount");
  await rm(vault, { recursive: true });
  await rename(vault + "-w6", vault);
  await allowed("W6 original folder back, no prior root");
  const secondRoot = (await receipt()).vaultRoot;

  // W7: the same path deleted and recreated with the same notes. ext4 often
  // hands the freed inode to the new folder; the creation time tells them apart.
  const { ino } = await stat(vault, { bigint: true });
  await rm(vault, { recursive: true });
  await mkdir(vault);
  await writeNotes();
  const reused = (await stat(vault, { bigint: true })).ino === ino;
  console.log("W7: inode " + (reused ? "reused" : "not reused") + " by the recreated folder");
  await refused("vault_root_changed", "W7 folder recreated at the same path");

  // W2: another directory, not empty, at the same path.
  await rename(vault, vault + "-previous");
  await mkdir(vault);
  await writeNotes();
  await refused("vault_root_changed", "W2 replaced root");
  await refused("vault_root_changed", "W2 refusal persists without the option");
  // W5: only the explicit option accepts the new root, which becomes the reference.
  await allowed("W5 explicit resume", ["--accept-vault-root"]);
  assert.notEqual((await receipt()).vaultRoot, secondRoot);
  await allowed("pass after the resume, without the option");

  // R1: only a failure to read the vault is vault_unreadable.
  if (process.platform === "win32" || process.getuid?.() === 0) {
    skipped.push("R1 unreadable vault (chmod has no effect " + (process.platform === "win32" ? "on Windows" : "for root") + ")");
  } else {
    await chmod(vault, 0o000);
    try {
      await refused("vault_unreadable", "R1 unreadable vault");
    } finally {
      await chmod(vault, 0o755);
    }
  }
  if (process.platform === "win32") {
    skipped.push("R1 listed name too long for the file system (Windows reports another error)");
  } else {
    inventory(["Note.md", "x".repeat(300) + ".md"]);
    await refused("sync_state_unknown", "R1 a listed path this file system cannot hold");
    inventory(notes);
  }

  // The state is busy for a moment, as when an earlier ob closes it: the pass waits. Busy for longer, it is refused.
  const holder = new DatabaseSync(path.join(obState, "state.db"));
  try {
    holder.exec("BEGIN EXCLUSIVE");
    const seen = (await readFile(calls, "utf8")).length;
    const waiting = allowed("the state is busy for a moment").then(() => null, error => error);
    while ((await readFile(calls, "utf8")).length === seen) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 800));
    holder.exec("ROLLBACK");
    assert.ifError(await waiting);
    holder.exec("BEGIN EXCLUSIVE");
    await assert.rejects(run(), error => /Sync pass refused: sync_state_unknown \(ERR_SQLITE_ERROR 5\)/u.test(error.stderr));
    assert.equal((await receipt()).refusal, "sync_state_unknown", "a state that stays busy is refused");
  } finally {
    holder.close();
  }

  // W3: receipt lost, ob state kept, vault empty.
  await rm(receiptPath);
  await rm(vault, { recursive: true });
  await mkdir(vault);
  await refused("vault_missing_synced_files", "W3 lost receipt, empty vault");
  await rm(receiptPath);
  const elsewhere = path.join(scratch, "elsewhere");
  await refused("sync_state_unknown", "W3 ob state not where 0.0.14 keeps it", [],
    { HOME: elsewhere, USERPROFILE: elsewhere, XDG_CONFIG_HOME: elsewhere });
  await writeFile(path.join(obState, "state.db"), "not a database", "utf8");
  await refused("sync_state_unknown", "W3 unreadable ob state");

  for (const skip of skipped) console.log("SKIP (not run on this platform): " + skip);
  console.log("PASS: the Sync heartbeat refuses passes on a vault missing its synced files or replaced" +
    (skipped.length ? ", with " + skipped.length + " case(s) skipped above." : "."));
} finally {
  await chmod(vault, 0o755).catch(() => {});
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
