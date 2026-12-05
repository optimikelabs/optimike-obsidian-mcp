"use strict";
// Negative controls for the monotonic oracle. Each one alters a journal without changing any
// length, then makes one public call or one open: the oracle must report the alteration.
// An oracle that compared lengths only (its earlier form) stays silent on every one of them.
const { rebaseline } = require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { openJournal, DB_NAME } = require("../store.cjs");
const { openReader } = require("../reader.cjs");

const start = Date.UTC(2026, 11, 1);

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-oracle-"));
  t.after(() => {
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-oracle-[A-Za-z0-9]+$/.test(path.relative(parent, real))) {
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  return { dir, root, vault, syncRoots: [] };
}

function append(journal, text, traits = {}) {
  return journal.append({ path: "Note.md", event: "modify", origin: "external", observedMs: start,
    bytes: Buffer.from(text), ...traits });
}

// Runs an action the oracle must stop. Returns the kinds it reported, and removes them from its
// record so the process does not fail for an alteration the control made on purpose.
function caught(action) {
  const state = globalThis.__saveJournalOracle;
  const before = state.violations.length;
  let error;
  try { action(); } catch (thrown) { error = thrown; }
  const found = state.violations.splice(before);
  rebaseline();
  assert.equal(error?.code, "SAVE_JOURNAL_ORACLE_LOSS",
    "the oracle did not see the alteration" + (error ? ": " + error.message : ""));
  return found.map(v => v.kind).sort();
}

function withDb(file, run) {
  const db = new DatabaseSync(file);
  try { return run(db); } finally { db.close(); }
}

const bytesOf = (db, digest) => Buffer.from(db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?").get(digest).bytes);

test("oracle control: one byte changed in a kept version", t => {
  const journal = openJournal(fixture(t));
  try {
    const kept = append(journal, "Version one, kept.\n");
    append(journal, "Version two, kept.\n");
    withDb(path.join(journal.directory, DB_NAME), db => {
      const bytes = bytesOf(db, kept.sha256);
      bytes[8] ^= 1;
      db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(bytes, kept.sha256);
    });
    assert.deepEqual(caught(() => journal.openDisappearances()), ["blob-changed"]);
    // The journal itself refuses to hand back the altered bytes.
    const reader = openReader(journal.directory);
    try { assert.throws(() => reader.restore(kept.sha256), /failed its SHA-256 check/); } finally { reader.close(); }
  } finally { journal.close(); }
});

test("oracle control: two kept versions of the same length swapped", t => {
  const journal = openJournal(fixture(t));
  try {
    const a = append(journal, "Version AAAA\n");
    const b = append(journal, "Version BBBB\n");
    assert.equal(a.size, b.size);
    withDb(path.join(journal.directory, DB_NAME), db => {
      const [bytesA, bytesB] = [bytesOf(db, a.sha256), bytesOf(db, b.sha256)];
      db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(bytesB, a.sha256);
      db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(bytesA, b.sha256);
    });
    assert.deepEqual(caught(() => append(journal, "Version CCCC\n")), ["blob-changed", "blob-changed"]);
  } finally { journal.close(); }
});

test("oracle control: an entry's digest changed to another stored version of the same size", t => {
  const config = fixture(t);
  const journal = openJournal(config);
  const first = append(journal, "Alpha 1\n");
  const second = append(journal, "Alpha 2\n");
  const file = path.join(journal.directory, DB_NAME);
  journal.close();
  // While the journal is closed: the entry keeps its size and now names other existing bytes.
  withDb(file, db => db.prepare("UPDATE entries SET sha256 = ? WHERE seq = ?").run(second.sha256, first.seq));
  let reopened;
  try {
    assert.deepEqual(caught(() => { reopened = openJournal(config); }), ["entry-changed"]);
  } finally { reopened?.close(); }
});

test("oracle control: a separate process alters a kept version between two public calls", t => {
  const journal = openJournal(fixture(t));
  try {
    const older = append(journal, "Decision: Approved.\n");
    append(journal, "Decision: Approved.\nNext step.\n");
    const file = path.join(journal.directory, DB_NAME);
    // Another process, with its own SQLite connection, rewrites the older version at the same length.
    execFileSync(process.execPath, ["--no-warnings", "-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("Decision: Rejected.\\n"), process.argv[2]);
      db.close();`, file, older.sha256], { stdio: "pipe" });
    assert.deepEqual(caught(() => journal.openDisappearances()), ["blob-changed"]);
  } finally { journal.close(); }
});

test("oracle control: the journal file altered on disk while closed", t => {
  const config = fixture(t);
  const journal = openJournal(config);
  append(journal, "MARKER-ZQX-original kept text\n");
  append(journal, "Later text\n");
  const file = path.join(journal.directory, DB_NAME);
  journal.close();
  // The same number of bytes, changed inside the file the journal reads at its next start.
  const raw = fs.readFileSync(file);
  const at = raw.indexOf("MARKER-ZQX-original");
  assert.ok(at >= 0, "the kept text is stored in the file");
  assert.equal(raw.indexOf("MARKER-ZQX-original", at + 1), -1);
  raw.write("MARKER-ZQX-tampered", at);
  fs.writeFileSync(file, raw);
  let reopened;
  try {
    assert.deepEqual(caught(() => { reopened = openJournal(config); }), ["blob-changed"]);
  } finally { reopened?.close(); }
});

test("oracle control: ordinary journal use reports nothing", t => {
  const config = fixture(t);
  let journal = openJournal(config);
  const kept = append(journal, "Kept\n");
  append(journal, "Kept\nMore\n");
  journal.checkDisappearances();
  journal.close();
  journal = openJournal(config);
  try {
    append(journal, "Other\n", { path: "Other.md" });
    assert.ok(journal.prune);
    const reader = openReader(journal.directory);
    try { assert.deepEqual(reader.restore(kept.sha256), Buffer.from("Kept\n")); } finally { reader.close(); }
  } finally { journal.close(); }
  assert.deepEqual(globalThis.__saveJournalOracle.violations, []);
});

// A loss the oracle saw fails its file even when the test that saw it swallowed it and ends as
// TODO, as the tests waiting for a release do. Under node --test such a file used to pass: a TODO
// failure hid the exit code the oracle sets. A TODO test without a loss still passes.
test("oracle control: a loss swallowed in a TODO test still fails its file under node --test", t => {
  const { dir } = fixture(t);
  const write = (name, alter) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `"use strict";
require(${JSON.stringify(path.join(__dirname, "monotonic-oracle.cjs"))});
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { openJournal, DB_NAME } = require(${JSON.stringify(path.join(__dirname, "..", "store.cjs"))});
test("waits for something", { todo: "control" }, () => {
  const dir = ${JSON.stringify(path.join(dir, name + ".d"))};
  require("node:fs").mkdirSync(path.join(dir, "vault"), { recursive: true });
  const journal = openJournal({ root: path.join(dir, "local"), vault: path.join(dir, "vault"), syncRoots: [], now: () => ${start}, monotonicNow: () => 0 });
  try {
    journal.append({ path: "A.md", event: "create", origin: "external", observedMs: ${start}, bytes: Buffer.from("one\\n") });
    journal.append({ path: "A.md", event: "modify", origin: "external", observedMs: ${start + 1}, bytes: Buffer.from("two\\n") });
    if (${alter}) {
      const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
      try { db.exec("PRAGMA foreign_keys = OFF; DELETE FROM entries WHERE seq = (SELECT min(seq) FROM entries)"); } finally { db.close(); }
      try { journal.append({ path: "B.md", event: "create", origin: "external", observedMs: ${start + 2}, bytes: Buffer.from("b\\n") }); } catch { /* swallowed */ }
    }
  } finally {
    try { journal.close(); } catch { /* swallowed too */ }
  }
  console.log("reached the end");
  throw new Error("not there yet");
});
`);
    return file;
  };
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = file => {
    try {
      const out = execFileSync(process.execPath, ["--test", "--test-reporter=tap", file], { env, stdio: "pipe", encoding: "utf8" });
      assert.match(out, /reached the end/, "the control ran its journal to the end");
      return { status: 0, out };
    } catch (error) {
      if (error.code === "ERR_ASSERTION") throw error;
      assert.match(String(error.stdout), /reached the end/, "the control ran its journal to the end");
      return { status: error.status, out: String(error.stdout) };
    }
  };
  assert.equal(run(write("healthy.test.cjs", false)).status, 0, "a TODO test without a loss passes");
  const swallowed = run(write("swallowed.test.cjs", true));
  assert.equal(swallowed.status, 1, "a loss swallowed in a TODO test fails the file");
  assert.match(swallowed.out, /SAVE_JOURNAL_ORACLE_LOSS/, "the file fails because of the oracle, not for another reason");
});

// The hook above is added when a file declares its first test through the oracle's wrapper. Other
// forms escape it (independent review of 2026-12-05, measured): test.todo, test.skip, test.only and
// their it. forms, the node:test module called directly, a describe or suite declared first, and a
// root after hook declared after the first test. No test file may use them, and every test file
// loads the oracle before node:test.
test("oracle control: every test file loads the oracle and declares its tests in the forms it watches", () => {
  const forbidden = [
    [/\.(?:todo|skip|only)\s*\(/, "test.todo, test.skip or test.only"],
    [/^\s*(?:describe|suite|it)\s*\(/m, "a describe, suite or it declaration"],
    [/(?:const|let|var)\s+\w+\s*=\s*require\(\s*["']node:test["']\s*\)/, "the node:test module called directly"],
    [/^(?:\w+\.)?(?:after|afterEach)\s*\(/m, "a root after hook"],
  ];
  const files = fs.readdirSync(__dirname).filter(name => /\.test\.c?js$/.test(name));
  assert.ok(files.length >= 6, "the test files are found");
  const found = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(__dirname, name), "utf8");
    const oracle = text.search(/require\(\s*["']\.\/monotonic-oracle\.cjs["']\s*\)/);
    const nodeTest = text.search(/require\(\s*["']node:test["']\s*\)/);
    if (oracle < 0 || (nodeTest >= 0 && nodeTest < oracle)) found.push(`${name}: the oracle is not loaded before node:test`);
    // Fixture sources written by a control are strings: only the file's own code is checked.
    const code = text.replace(/`(?:\\[\s\S]|[^`\\])*`/g, "``");
    for (const [pattern, form] of forbidden) if (pattern.test(code)) found.push(`${name}: ${form}`);
  }
  assert.deepEqual(found, []);
});