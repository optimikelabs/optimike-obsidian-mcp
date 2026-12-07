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

// Under node --test the oracle adds its hook when it loads, before the file declares anything, and
// checks again after each root after hook the file declares. The forms that escaped the earlier
// hook, added at the first declared test (independent reviews of 2026-12-05, measured), are
// declared here: each one that loses a version fails its file because of the oracle, and the
// forms without a loss still pass. A loss after the last hook (a timer still running) is outside
// this check: it sets the exit code only.
test("oracle control: a loss fails its file whatever form declares the test", t => {
  const { dir } = fixture(t);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const loss = name => `(() => {
  const dir = ${JSON.stringify(path.join(dir, name + ".d"))};
  require("node:fs").mkdirSync(path.join(dir, "vault"), { recursive: true });
  const journal = openJournal({ root: path.join(dir, "local"), vault: path.join(dir, "vault"), syncRoots: [], now: () => ${start}, monotonicNow: () => 0 });
  try {
    journal.append({ path: "A.md", event: "create", origin: "external", observedMs: ${start}, bytes: Buffer.from("one\\n") });
    journal.append({ path: "A.md", event: "modify", origin: "external", observedMs: ${start + 1}, bytes: Buffer.from("two\\n") });
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
    try { db.exec("PRAGMA foreign_keys = OFF; DELETE FROM entries WHERE seq = (SELECT min(seq) FROM entries)"); } finally { db.close(); }
    try { journal.append({ path: "B.md", event: "create", origin: "external", observedMs: ${start + 2}, bytes: Buffer.from("b\\n") }); } catch { /* swallowed */ }
  } finally { try { journal.close(); } catch { /* swallowed too */ } }
  console.log("reached the loss");
})()`;
  const todo = `{ todo: "control" }, () => { throw new Error("not there yet"); }`;
  const lossy = {
    "describe-first": `const { test } = require("node:test");
test.describe("group", () => { test("fine", () => {}); });
test("w", { todo: "control" }, () => { ${loss("describe-first")}; throw new Error("not there yet"); });`,
    "renamed-describe": `const { describe: group, test } = require("node:test");
group("group", () => { test("fine", () => {}); });
test("w", { todo: "control" }, () => { ${loss("renamed-describe")}; throw new Error("not there yet"); });`,
    "builtin-module": `const nt = process.getBuiltinModule("node:test");
nt("w", { todo: "control" }, () => { ${loss("builtin-module")}; throw new Error("not there yet"); });`,
    "assigned-module": `let nt;
nt = require("node:test");
nt("w", { todo: "control" }, () => { ${loss("assigned-module")}; throw new Error("not there yet"); });`,
    "inline-module": `require("node:test")("w", { todo: "control" }, () => { ${loss("inline-module")}; throw new Error("not there yet"); });`,
    "todo-by-key": `const { test } = require("node:test");
test["todo"]("w", () => { ${loss("todo-by-key")}; throw new Error("not there yet"); });`,
    "todo-destructured": `const { test } = require("node:test");
const { todo } = test;
todo("w", () => { ${loss("todo-destructured")}; throw new Error("not there yet"); });`,
    "module-test-property": `const test = require("node:test").test;
test("w", { todo: "control" }, () => { ${loss("module-test-property")}; throw new Error("not there yet"); });`,
    "root-after-indented": `const { test, after } = require("node:test");
test("w", ${todo});
  after(() => { ${loss("root-after-indented")}; });`,
    "root-after-first": `const { test, after } = require("node:test");
after(() => { ${loss("root-after-first")}; });
test("w", ${todo});`,
    "root-after-callback": `const { test, after } = require("node:test");
test("w", ${todo});
after((context, done) => { ${loss("root-after-callback")}; done(); });`,
  };
  const safe = {
    "context-skip": `const { test } = require("node:test");
test("w", t => { if (process.platform === "none") t.skip("platform"); });`,
    "context-todo": `const { test } = require("node:test");
test("w", t => { t.todo("later"); });`,
    "root-after-without-loss": `const { test, after } = require("node:test");
test("w", ${todo});
after(() => {});`,
  };
  const run = (name, body) => {
    const file = path.join(dir, name + ".test.cjs");
    fs.writeFileSync(file, `"use strict";
require(${JSON.stringify(path.join(__dirname, "monotonic-oracle.cjs"))});
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { openJournal, DB_NAME } = require(${JSON.stringify(path.join(__dirname, "..", "store.cjs"))});
${body}
`);
    try {
      return { name, status: 0, out: execFileSync(process.execPath, ["--test", "--test-reporter=tap", file], { env, stdio: "pipe", encoding: "utf8" }) };
    } catch (error) {
      return { name, status: error.status, out: String(error.stdout) };
    }
  };
  const wrong = [];
  for (const [name, body] of Object.entries(lossy)) {
    const result = run(name, body);
    if (!/reached the loss/.test(result.out)) wrong.push(`${name}: the control did not reach its loss`);
    else if (result.status !== 1 || !/SAVE_JOURNAL_ORACLE_LOSS/.test(result.out)) wrong.push(`${name}: the loss did not fail the file (exit ${result.status})`);
  }
  for (const [name, body] of Object.entries(safe)) {
    const result = run(name, body);
    if (result.status !== 0) wrong.push(`${name}: a file without a loss failed (exit ${result.status})`);
  }
  assert.deepEqual(wrong, []);
});

// The oracle watches a store loaded after it: a test file loads it first, before node:test and the
// store (a store loaded earlier keeps an unwatched openJournal in the file's own bindings).
test("oracle control: every test file loads the oracle first", () => {
  const files = fs.readdirSync(__dirname).filter(name => /\.test\.c?js$/.test(name));
  assert.ok(files.length >= 6, "the test files are found");
  const found = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(__dirname, name), "utf8");
    const oracle = text.search(/require\(\s*["']\.\/monotonic-oracle\.cjs["']\s*\)/);
    const first = text.search(/require\(\s*["'](?:node:test|\.\.\/store\.cjs)["']\s*\)/);
    if (oracle < 0 || (first >= 0 && first < oracle)) found.push(name);
  }
  assert.deepEqual(found, []);
});