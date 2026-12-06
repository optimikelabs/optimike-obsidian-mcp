"use strict";
// R3 increment (06/12): cold first activation. One installed generation, one installer, writers stopped.
// A transition to another generation is refused before anything is installed or retired; recovery after a
// crash during the first installation still works (an empty authority, and a hot SQLite rollback journal).
require("./monotonic-oracle.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { openJournal, AUTHORITY_NAME, journalName } = require("../store.cjs");
const { vaultIdFor } = require("../paths.cjs");

const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "first-activation-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const vault = path.join(base, "vault");
  const root = path.join(base, "journal");
  fs.mkdirSync(vault); fs.mkdirSync(root);
  return { vault, root, open: generation => openJournal({ root, vault, syncRoots: [], ...(generation ? { generation } : {}) }) };
}
// The vault's journal folder, made without opening the journal: no journal file was ever in it (the oracle
// counts a removed journal file as a loss, so an interrupted first installation is staged in a fresh folder).
function freshFolder(s) {
  const directory = path.join(fs.realpathSync.native(s.root), vaultIdFor(s.vault));
  fs.mkdirSync(directory);
  return directory;
}
// Every file of the vault's journal folder with its digest: what "left unchanged" means here.
function folder(directory) {
  return Object.fromEntries(fs.readdirSync(directory).sort().map(name => [name, sha(path.join(directory, name))]));
}
function authorityRows(directory) {
  const db = new DatabaseSync(path.join(directory, AUTHORITY_NAME), { readOnly: true });
  try { return db.prepare("SELECT generation, retiredMs, activatedMs FROM generations ORDER BY generation").all().map(row => ({ ...row })); }
  finally { db.close(); }
}

test("first activation installs generation 1 alone, active and writable", t => {
  const s = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  try {
    assert.equal(journal.generationStatus().writable, true);
    journal.preparePublication({ planId: "p-1", path: "A.md", bytes: Buffer.from("a\n"), sha256: null, baseSha256: null });
  } finally { journal.close(); }
  const rows = authorityRows(directory);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].generation, 1);
  assert.equal(rows[0].retiredMs, null);
  assert.notEqual(rows[0].activatedMs, null);
});

test("another generation is refused before installation: nothing installed or retired, every kept file unchanged", t => {
  const s = setup(t);
  const first = s.open();
  const directory = first.directory;
  first.preparePublication({ planId: "p-1", path: "A.md", bytes: Buffer.from("a\n"), sha256: null, baseSha256: null });
  first.close();
  const before = folder(directory);
  assert.throws(() => s.open(2), error => error.code === "GENERATION_TRANSITION_UNQUALIFIED" && error.installed === 1 && error.generation === 2
    && /not qualified/.test(error.message) && /No generation was installed or retired/.test(error.message));
  assert.deepEqual(folder(directory), before, "no file was created or changed, the authority included");
  assert.equal(fs.existsSync(path.join(directory, journalName(2))), false);
  const rows = authorityRows(directory);
  assert.deepEqual(rows.map(row => [row.generation, row.retiredMs]), [[1, null]], "generation 1 is not retired");
  const again = s.open();
  try { assert.equal(again.generationStatus().writable, true, "generation 1 still opens and admits"); } finally { again.close(); }
});

test("an older generation opened late is refused before retirement, not retired at once", t => {
  const s = setup(t);
  const newer = s.open(2);
  const directory = newer.directory;
  newer.close();
  const before = folder(directory);
  assert.throws(() => s.open(1), { code: "GENERATION_TRANSITION_UNQUALIFIED" });
  assert.deepEqual(folder(directory), before);
  assert.deepEqual(authorityRows(directory).map(row => [row.generation, row.retiredMs]), [[2, null]]);
});

test("recovery after an interrupted first installation: an empty authority and a hot rollback journal both reopen", t => {
  // (a) ATTACH created the authority file, then the process stopped before the installation transaction.
  const s = setup(t);
  const directory = freshFolder(s);
  new DatabaseSync(path.join(directory, AUTHORITY_NAME)).close();
  assert.equal(fs.statSync(path.join(directory, AUTHORITY_NAME)).size, 0);
  const bootstrap = s.open();
  try {
    assert.equal(bootstrap.directory, directory, "the folder staged is the journal's");
    assert.equal(bootstrap.generationStatus().writable, true, "an empty authority is a bootstrap");
  } finally { bootstrap.close(); }
  // (b) A process killed inside an authority write transaction leaves a hot rollback journal. The rows it was
  // writing (another generation, 3 000 admissions) must not be read as installed: SQLite rolls them back.
  const authority = path.join(directory, AUTHORITY_NAME);
  const crashed = spawnSync(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(authority)});
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; BEGIN IMMEDIATE");
    db.exec("INSERT INTO generations (generation, journal, installedMs) VALUES (9, 'journal-generation-9.sqlite', 1)");
    const add = db.prepare("INSERT INTO admissions (planId, generation, firstMs, lastMs) VALUES (?, 9, 1, 1)");
    for (let i = 0; i < 3000; i++) add.run("crash-" + i + "-" + "x".repeat(200));
    process.kill(process.pid, "SIGKILL");`], { encoding: "utf8" });
  assert.notEqual(crashed.status, 0, "the writer was killed inside its transaction");
  assert.equal(fs.existsSync(authority + "-journal"), true, "a hot rollback journal was left");
  const recovered = s.open();
  try { assert.equal(recovered.generationStatus().writable, true, "generation 1 reopens after the rollback"); } finally { recovered.close(); }
  assert.equal(fs.existsSync(authority + "-journal"), false, "the hot journal was rolled back");
  assert.deepEqual(authorityRows(directory).map(row => row.generation), [1], "the uncommitted generation 9 is not installed");
});

test("an authority with tables but no generation registry is not adopted", t => {
  const s = setup(t);
  const directory = freshFolder(s);
  const foreign = new DatabaseSync(path.join(directory, AUTHORITY_NAME));
  foreign.exec("CREATE TABLE something (x INTEGER)"); foreign.close();
  const before = folder(directory);
  assert.throws(() => s.open(), { code: "GENERATION_AUTHORITY_INCOMPLETE" });
  assert.deepEqual(folder(directory), before);
});

// Correction round of 06/12 (independent review, HIGH 3): the preflight reads the authority before the installation's
// lock; a real first start of generation 1 put between that read and the installation of generation 2 is seen again
// under the lock. Generation 1 is not retired, and no generation 2 journal file is left.
test("a concurrent first start between the preflight and the installation is refused under the authority's lock", t => {
  const s = setup(t);
  const config = { root: s.root, vault: s.vault, syncRoots: [] };
  const nativeExists = fs.existsSync;
  let inserted;
  fs.existsSync = filename => {
    const present = nativeExists(filename);
    if (!inserted && path.basename(String(filename)) === AUTHORITY_NAME && !present) {
      inserted = spawnSync(process.execPath, ["-e", "const s=require(process.argv[1]); const j=s.openJournal(JSON.parse(process.argv[2])); " +
        "console.log(j.directory); j.close()", require.resolve("../store.cjs"), JSON.stringify(config)], { encoding: "utf8", timeout: 10_000 });
    }
    return present;
  };
  try { assert.throws(() => openJournal({ ...config, generation: 2 }), { code: "GENERATION_TRANSITION_UNQUALIFIED" }); }
  finally { fs.existsSync = nativeExists; }
  assert.equal(inserted?.status, 0, inserted?.stderr);
  const directory = inserted.stdout.trim();
  assert.deepEqual(authorityRows(directory).map(row => [row.generation, row.retiredMs]), [[1, null]], "generation 1 is not retired");
  assert.equal(fs.existsSync(path.join(directory, journalName(2))), false, "no generation 2 journal file is left");
});
