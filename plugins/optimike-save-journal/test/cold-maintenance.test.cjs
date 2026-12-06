"use strict";
// R3 increment (06/12): cold maintenance of the one installed generation. Admissions close durably (a restart
// does not reopen them), the plans left unsettled keep their exact bytes and their uncertainty, human captures go
// on, and admissions reopen only after identity, compatibility and recovery checks. No transition or handover is
// reachable. The closure is stored as the retirement every build since lot IV honours (retiredMs, retiredBy 0).
// What this journal cannot check: that every process of the deployment, workers waiting for the vault lock
// included, is stopped before the constat; the server takes the vault lock around it (underVaultEffectLock).
const { rebaseline } = require("./monotonic-oracle.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { openJournal, AUTHORITY_NAME, journalName } = require("../store.cjs");
const { openReader } = require("../reader.cjs");

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cold-maintenance-"));
  // Release what a test still holds (the stand-in lock) before removing the folder: Windows refuses to remove an open file.
  const releases = [];
  t.after(() => {
    for (const release of releases.splice(0)) { try { release(); } catch { /* released */ } }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const vault = path.join(base, "vault"), root = path.join(base, "journal");
  fs.mkdirSync(vault); fs.mkdirSync(root);
  return { base, releases, vault, root, open: () => openJournal({ root, vault, syncRoots: [] }) };
}
// A stand-in for the vault effect lock the server takes (underVaultEffectLock): a SQLite file held by another
// connection, given by its real identity, as underVaultEffectLock passes it.
function heldLock(s) {
  const file = path.join(s.base, "vault-lock.sqlite");
  const db = new DatabaseSync(file);
  db.exec("BEGIN IMMEDIATE");
  const stat = fs.lstatSync(file, { bigint: true });
  const held = { lock: { file, dev: String(stat.dev), ino: String(stat.ino) }, release() { db.exec("ROLLBACK"); db.close(); } };
  s.releases.push(held.release);
  return held;
}
const plan = (planId, name, text) => ({ planId, path: name, bytes: Buffer.from(text), sha256: sha(Buffer.from(text)), baseSha256: null });

test("cold maintenance: closed admissions survive a restart, plans keep their bytes, reopening needs the checks", t => {
  const s = setup(t);
  let journal = s.open();
  const directory = journal.directory;
  const old = plan("old-plan", "Allowed/Old.md", "Prepared before the maintenance.\n");
  journal.preparePublication(old);
  const frontier = journal.closeAdmissions();
  assert.equal(frontier.generation, 1);
  assert.deepEqual(frontier.unsettled.map(item => [item.planId, item.copy, item.vaultBytes]), [["old-plan", "intact", "absent"]]);
  // No receipt after the frontier, for a new plan or for the replay of the old one.
  assert.throws(() => journal.preparePublication(plan("new-plan", "Allowed/New.md", "After.\n")), { code: "GENERATION_MAINTENANCE" });
  assert.throws(() => journal.preparePublication(old), { code: "GENERATION_MAINTENANCE" });
  assert.equal(journal.preparedStatus("new-plan"), null);
  // Human captures are not closed.
  journal.append({ path: "Human.md", event: "create", origin: "editor-save", bytes: Buffer.from("A person's save.\n"), observedMs: Date.now() });
  journal.close();
  // A restart of the same build (an old writer restarted) stays closed.
  journal = s.open();
  assert.equal(journal.generationStatus().maintenance, true);
  assert.equal(journal.generationStatus().writable, false);
  assert.throws(() => journal.preparePublication(plan("restart-plan", "Allowed/Restart.md", "Restarted.\n")), { code: "GENERATION_MAINTENANCE" });
  // Stored as a retirement by generation 0, which builds since lot IV refuse (GENERATION_RETIRED).
  const authority = new DatabaseSync(path.join(directory, AUTHORITY_NAME), { readOnly: true });
  try {
    const row = authority.prepare("SELECT retiredMs, retiredBy FROM generations WHERE generation = 1").get();
    assert.notEqual(row.retiredMs, null); assert.equal(row.retiredBy, 0);
  } finally { authority.close(); }
  // No transition and no handover is reachable from here.
  assert.throws(() => journal.handOverPlan(1, "old-plan"), { code: "HANDOVER_REFUSED" });
  assert.throws(() => openJournal({ root: s.root, vault: s.vault, syncRoots: [], generation: 2 }), { code: "GENERATION_TRANSITION_UNQUALIFIED" });
  // The old plan keeps its exact bytes, restorable by the reader.
  const reader = openReader(directory);
  try { assert.equal(sha(reader.restore(old.sha256)), old.sha256); } finally { reader.close(); }
  // Reopening needs the stop constat, taken under the vault lock; then it runs the checks under that lock and admits
  // again; the old plan stays unsettled (its uncertainty is kept).
  const held = heldLock(s);
  assert.throws(() => journal.reopenAdmissions({ lock: held.lock }), error => error.code === "MAINTENANCE_CHECKS_FAILED" && error.failed.includes("constat"));
  assert.equal(journal.closeAdmissions({ lock: held.lock }).constat.lock.ino, held.lock.ino);
  assert.throws(() => journal.reopenAdmissions(), error => error.code === "MAINTENANCE_CHECKS_FAILED" && error.failed.includes("lock"));
  const reopened = journal.reopenAdmissions({ lock: held.lock });
  assert.deepEqual(reopened, { generation: 1, reopened: true, unsettled: 1 });
  assert.equal(journal.generationStatus().writable, true);
  journal.preparePublication(plan("new-plan", "Allowed/New.md", "After.\n"));
  assert.equal(journal.preparedStatus("new-plan").state, "prepared");
  assert.equal(journal.preparedStatus("old-plan").state, "prepared");
  assert.throws(() => journal.reopenAdmissions(), { code: "MAINTENANCE_NOT_CLOSED" });
  journal.close();
});

test("cold maintenance: a kept copy that is no longer restorable keeps admissions closed", t => {
  const s = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  const old = plan("old-plan", "Allowed/Old.md", "Prepared before the maintenance.\n");
  try {
    journal.preparePublication(old);
    journal.closeAdmissions();
    const held = heldLock(s);
    journal.closeAdmissions({ lock: held.lock });
    const raw = new DatabaseSync(path.join(directory, "journal-generation-1.sqlite"));
    try { raw.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("damaged"), old.sha256); } finally { raw.close(); }
    rebaseline(); // the kept copy is damaged on purpose
    assert.throws(() => journal.reopenAdmissions({ lock: held.lock }), error => error.code === "MAINTENANCE_CHECKS_FAILED" &&
      error.failed.join() === "recovery");
    assert.equal(journal.generationStatus().maintenance, true, "still closed");
    assert.throws(() => journal.preparePublication(plan("new-plan", "Allowed/New.md", "After.\n")), { code: "GENERATION_MAINTENANCE" });
  } finally { journal.close(); }
});

// Correction round of 06/12 (independent review, HIGH 1, 4, 5).
test("cold maintenance: a journal inscribed in the authority is never recreated, nor replaced by another file", t => {
  const s = setup(t), other = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  journal.preparePublication(plan("old-plan", "Allowed/Old.md", "Prepared before the maintenance.\n"));
  journal.closeAdmissions();
  journal.close();
  const file = path.join(directory, journalName(1));
  // The openings below run in another process: the monotonic oracle of this one would rightly report the journal
  // moved away on purpose. The inscribed journal is put back unchanged before this process opens it again.
  const { spawnSync } = require("node:child_process");
  const openCode = () => {
    const child = spawnSync(process.execPath, ["-e", "const s=require(process.argv[1]); try { s.openJournal(JSON.parse(process.argv[2])).close(); " +
      "console.log('opened'); } catch (e) { console.log(e.code ?? e.message); }", require.resolve("../store.cjs"),
    JSON.stringify({ root: s.root, vault: s.vault, syncRoots: [] })], { encoding: "utf8", timeout: 10_000 });
    return child.stdout.trim();
  };
  fs.renameSync(file, file + ".moved");
  assert.equal(openCode(), "GENERATION_JOURNAL_MISSING");
  assert.equal(fs.existsSync(file), false, "no empty journal was created under the inscribed name");
  const foreign = other.open();
  foreign.preparePublication(plan("foreign-plan", "Allowed/F.md", "Another journal.\n"));
  const foreignFile = path.join(foreign.directory, journalName(1));
  foreign.close();
  fs.copyFileSync(foreignFile, file);
  assert.equal(openCode(), "GENERATION_JOURNAL_REPLACED");
  fs.rmSync(file); fs.renameSync(file + ".moved", file);
  const back = s.open();
  try { assert.equal(back.preparedStatus("old-plan").state, "prepared"); } finally { back.close(); }
});

// D4: a refused opening removes only the empty file it created itself, and only while that very file is still
// there. A real journal put under the name at any moment of that opening (here: just before each file-system
// call on the journal's name, one after the other) is never removed, nor left under another name.
test("cold maintenance: a refused opening never removes a real journal that arrives under the name during it", t => {
  const s = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  const kept = plan("kept-plan", "Allowed/Kept.md", "Prepared before the maintenance.\n");
  journal.preparePublication(kept);
  journal.closeAdmissions();
  journal.close();
  const file = path.join(directory, journalName(1));
  const real = path.join(s.base, "real-journal.sqlite");
  fs.renameSync(file, file + ".moved");
  const before = fs.readdirSync(directory).sort();
  const { spawnSync } = require("node:child_process");
  // In another process (the oracle of this one would rightly report the journal moved away on purpose): the
  // k-th file-system call that names the journal first renames the real journal onto that name.
  const openRacing = k => {
    const child = spawnSync(process.execPath, ["-e", `
      const fs = require("node:fs"), path = require("node:path");
      const [store, config, file, real, k] = process.argv.slice(1);
      let calls = 0, injected = false;
      const names = args => args.some(arg => typeof arg === "string" && path.resolve(arg) === file);
      for (const method of ["existsSync", "openSync", "fstatSync", "lstatSync", "statSync", "unlinkSync", "renameSync", "linkSync", "rmSync", "closeSync"]) {
        const original = fs[method];
        fs[method] = function (...args) {
          if (!injected && names(args) && ++calls === Number(k)) { injected = true; fs.renameSync.call(fs, real, file); }
          return original.apply(this, args);
        };
      }
      const s = require(store);
      let code;
      try { s.openJournal(JSON.parse(config)).close(); code = "opened"; } catch (e) { code = e.code ?? e.message; }
      console.log(JSON.stringify({ code, injected }));
    `, require.resolve("../store.cjs"), JSON.stringify({ root: s.root, vault: s.vault, syncRoots: [] }), file, real, String(k)],
    { encoding: "utf8", timeout: 20_000 });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split("\n").at(-1));
  };
  const restorable = () => {
    const reader = openReader(directory, { file: journalName(1) });
    try { return sha(reader.restore(kept.sha256)) === kept.sha256; } finally { reader.close(); }
  };
  let races = 0;
  for (let k = 1; k <= 30; k++) {
    fs.copyFileSync(file + ".moved", real);
    const result = openRacing(k);
    if (!result.injected) {
      assert.equal(result.code, "GENERATION_JOURNAL_MISSING");
      fs.rmSync(real);
      break;
    }
    races++;
    assert.ok(fs.existsSync(file) && fs.lstatSync(file).size > 0, "race " + k + " (" + result.code + "): the real journal is still under its name");
    assert.equal(restorable(), true, "race " + k + ": the real journal's kept version is restorable");
    assert.deepEqual(fs.readdirSync(directory).filter(name => !name.startsWith(AUTHORITY_NAME)).sort(),
      [journalName(1), ...before.filter(name => !name.startsWith(AUTHORITY_NAME))].sort(), "race " + k + ": nothing left under another name");
    fs.rmSync(file);
  }
  assert.ok(races >= 2, "the opening named the journal file at least twice (" + races + ")");
  assert.equal(fs.existsSync(file), false, "no empty journal was left under the inscribed name");
  // An empty file this opening did not create is not its own either: it stays, the very same file.
  for (let k = 1; k <= 30; k++) {
    fs.writeFileSync(real, "");
    const foreign = fs.lstatSync(real, { bigint: true }).ino;
    const result = openRacing(k);
    if (!result.injected) { fs.rmSync(real); break; }
    assert.ok(fs.existsSync(file) && fs.lstatSync(file, { bigint: true }).ino === foreign,
      "empty race " + k + " (" + result.code + "): the empty file that arrived is still under the name");
    assert.deepEqual(fs.readdirSync(directory).filter(name => !name.startsWith(AUTHORITY_NAME)).sort(),
      [journalName(1), ...before.filter(name => !name.startsWith(AUTHORITY_NAME))].sort(), "empty race " + k + ": nothing left under another name");
    fs.rmSync(file);
  }
  fs.renameSync(file + ".moved", file);
  const back = s.open();
  try { assert.equal(back.preparedStatus("kept-plan").state, "prepared"); } finally { back.close(); }
});

// D4 on Windows with Node 22.13.1 (CI of 06/12): lstat on a path gives device 0 there, fstat on a descriptor the real
// volume, for the same file. Simulated here on every system: the empty file the refused opening created is still removed;
// and when the creation's descriptor names another file (another file number), the empty file is not taken for its own.
test("cold maintenance: a refused opening removes its own empty file even when fstat and lstat disagree on the device", t => {
  const s = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  journal.preparePublication(plan("kept-plan", "Allowed/Kept.md", "Prepared before the maintenance.\n"));
  journal.closeAdmissions();
  journal.close();
  const file = path.join(directory, journalName(1));
  fs.renameSync(file, file + ".moved");
  const before = fs.readdirSync(directory).sort();
  const { spawnSync } = require("node:child_process");
  const openSkewed = mode => {
    const child = spawnSync(process.execPath, ["-e", `
      const fs = require("node:fs");
      const [store, config, mode] = process.argv.slice(1);
      if (mode === "lstat-device-0") {
        const lstat = fs.lstatSync;
        fs.lstatSync = function (file, options) {
          const stat = lstat.call(fs, file, options);
          if (stat && options?.bigint) stat.dev = 0n;
          return stat;
        };
      } else {
        const fstat = fs.fstatSync;
        let first = true;
        fs.fstatSync = function (fd, options) {
          const stat = fstat.call(fs, fd, options);
          if (first && options?.bigint) { first = false; stat.ino += 1n; }
          return stat;
        };
      }
      const s = require(store);
      let code;
      try { s.openJournal(JSON.parse(config)).close(); code = "opened"; } catch (e) { code = e.code ?? e.message; }
      console.log(JSON.stringify({ code }));
    `, require.resolve("../store.cjs"), JSON.stringify({ root: s.root, vault: s.vault, syncRoots: [] }), mode],
    { encoding: "utf8", timeout: 20_000 });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split("\n").at(-1)).code;
  };
  assert.equal(openSkewed("lstat-device-0"), "GENERATION_JOURNAL_MISSING");
  assert.equal(fs.existsSync(file), false, "the empty file this opening created was removed despite the device mismatch");
  assert.deepEqual(fs.readdirSync(directory).sort(), before, "nothing left under another name");
  assert.equal(openSkewed("creation-names-another-file"), "GENERATION_JOURNAL_MISSING");
  assert.ok(fs.existsSync(file) && fs.lstatSync(file).size === 0, "a file the descriptor does not name is not taken for its own");
  assert.deepEqual(fs.readdirSync(directory).sort(), [...before, journalName(1)].sort(), "it stays under its name, not under another");
  fs.rmSync(file);
  fs.renameSync(file + ".moved", file);
  const back = s.open();
  try { assert.equal(back.preparedStatus("kept-plan").state, "prepared"); } finally { back.close(); }
});

// D4: putting a foreign file back under the journal's name never replaces what arrived there after it was moved
// aside. Here a real journal takes the name just before the move aside, then a third file takes it just before the
// put-back: the third file stays as it is, and the real journal stays intact under the private name the refusal gives.
test("cold maintenance: a refused opening puts a foreign journal back without replacing a file that arrived meanwhile", t => {
  const s = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  const kept = plan("kept-plan", "Allowed/Kept.md", "Prepared before the maintenance.\n");
  journal.preparePublication(kept);
  journal.closeAdmissions();
  journal.close();
  const file = path.join(directory, journalName(1));
  const real = path.join(s.base, "real-journal.sqlite");
  fs.renameSync(file, file + ".moved");
  fs.copyFileSync(file + ".moved", real);
  const realSha = sha(fs.readFileSync(real));
  const { spawnSync } = require("node:child_process");
  const child = spawnSync(process.execPath, ["-e", `
    const fs = require("node:fs"), path = require("node:path");
    const [store, config, file, real] = process.argv.slice(1);
    const aside = name => typeof name === "string" && path.basename(name).startsWith(path.basename(file) + ".refused-");
    const target = name => typeof name === "string" && path.resolve(name) === file;
    const rename = fs.renameSync;
    let movedAside = false, third = false;
    fs.renameSync = function (from, to, ...rest) {
      if (!movedAside && target(from) && aside(to)) { movedAside = true; rename.call(fs, real, file); }
      if (!third && aside(from) && target(to)) { third = true; fs.writeFileSync(file, "THIRD-FILE"); }
      return rename.call(this, from, to, ...rest);
    };
    const link = fs.linkSync;
    fs.linkSync = function (from, to, ...rest) {
      if (!third && aside(from) && target(to)) { third = true; fs.writeFileSync(file, "THIRD-FILE"); }
      return link.call(this, from, to, ...rest);
    };
    const s = require(store);
    let code, leftAside = null;
    try { s.openJournal(JSON.parse(config)).close(); code = "opened"; } catch (e) { code = e.code ?? e.message; leftAside = e.leftAside ?? null; }
    console.log(JSON.stringify({ code, leftAside, movedAside, third }));
  `, require.resolve("../store.cjs"), JSON.stringify({ root: s.root, vault: s.vault, syncRoots: [] }), file, real],
  { encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.deepEqual([result.movedAside, result.third], [true, true], "both files arrived: " + JSON.stringify(result));
  assert.equal(fs.readFileSync(file, "utf8"), "THIRD-FILE", "the file that arrived under the name is intact");
  const asides = fs.readdirSync(directory).filter(name => name.startsWith(journalName(1) + ".refused-"));
  assert.equal(asides.length, 1, "the real journal stays under one private name");
  assert.equal(sha(fs.readFileSync(path.join(directory, asides[0]))), realSha, "the real journal is intact");
  assert.equal(path.basename(result.leftAside ?? ""), asides[0], "the refusal gives the private name");
  fs.rmSync(path.join(directory, asides[0]));
  fs.rmSync(file);
  fs.renameSync(file + ".moved", file);
  const back = s.open();
  try { assert.equal(back.preparedStatus("kept-plan").state, "prepared"); } finally { back.close(); }
});

test("cold maintenance: reopening checks the constat's lock, authority and plans by their real identity", t => {
  const s = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  const file = path.join(directory, journalName(1));
  const held = heldLock(s);
  try {
    journal.preparePublication(plan("plan-1", "Allowed/One.md", "One.\n"));
    const backup = path.join(s.base, "backup.sqlite");
    fs.copyFileSync(file, backup);
    journal.preparePublication(plan("plan-2", "Allowed/Two.md", "Two.\n"));
    journal.closeAdmissions();
    // A lock that is not held, or not the file at its path, records no constat; the closure stays.
    const loose = path.join(s.base, "loose-lock.sqlite");
    new DatabaseSync(loose).close();
    const looseStat = fs.lstatSync(loose, { bigint: true });
    assert.throws(() => journal.closeAdmissions({ lock: { file: loose, dev: String(looseStat.dev), ino: String(looseStat.ino) } }),
      { code: "MAINTENANCE_CONSTAT_REFUSED", lock: "not-held" });
    assert.throws(() => journal.closeAdmissions({ lock: { ...held.lock, ino: "1" } }), { code: "MAINTENANCE_CONSTAT_REFUSED", lock: "replaced" });
    assert.equal(journal.generationStatus().maintenance, true);
    journal.closeAdmissions({ lock: held.lock });
    // Reopening with another lock file than the constat's is refused.
    assert.throws(() => journal.reopenAdmissions({ lock: { file: loose, dev: String(looseStat.dev), ino: String(looseStat.ino) } }),
      error => error.code === "MAINTENANCE_CHECKS_FAILED" && error.failed.includes("lock"));
  } finally { journal.close(); }
  // An older copy of the same journal (plan-2 of the constat missing) keeps admissions closed.
  const current = path.join(s.base, "current.sqlite");
  fs.copyFileSync(file, current);
  fs.copyFileSync(path.join(s.base, "backup.sqlite"), file);
  rebaseline(); // an older copy restored on purpose
  let reopened = s.open();
  try {
    assert.throws(() => reopened.reopenAdmissions({ lock: held.lock }), error => error.code === "MAINTENANCE_CHECKS_FAILED" &&
      error.failed.join() === "recovery");
  } finally { reopened.close(); }
  fs.copyFileSync(current, file);
  // An authority replaced at its path (same bytes, another file) keeps admissions closed.
  const authority = path.join(directory, AUTHORITY_NAME);
  fs.copyFileSync(authority, authority + ".copy");
  fs.renameSync(authority + ".copy", authority);
  rebaseline();
  reopened = s.open();
  try {
    assert.throws(() => reopened.reopenAdmissions({ lock: held.lock }), error => error.code === "MAINTENANCE_CHECKS_FAILED" &&
      error.failed.join() === "authority");
    // A new constat on this authority, under the held lock, allows reopening.
    reopened.closeAdmissions({ lock: held.lock });
    assert.equal(reopened.reopenAdmissions({ lock: held.lock }).reopened, true);
  } finally { reopened.close(); }
});
