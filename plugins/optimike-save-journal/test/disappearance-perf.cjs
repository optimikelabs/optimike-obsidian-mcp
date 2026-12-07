const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { openJournal, DB_NAME } = require("../store.cjs");
const { sha256 } = require("../paths.cjs");

const [mib, saves] = process.argv.slice(2).map(Number);
if (!(mib > 0 && mib <= 16 && Number.isInteger(saves) && saves > 0 && saves <= 500)) {
  throw new Error("Usage: node disappearance-perf.cjs <MiB: 0–16> <saves: 1–500>");
}
const parent = fs.realpathSync(process.env.SAVE_JOURNAL_TEST_TEMP ?? os.tmpdir());
const temporary = fs.mkdtempSync(path.join(parent, "save-journal-perf-"));
const vault = path.join(temporary, "vault");
fs.mkdirSync(vault);
const now = Date.now();
const filename = "Large.md";
const options = { root: path.join(temporary, "data"), vault, syncRoots: [],
  settings: { retentionDays: 30, maxBytes: 4 * 1024 ** 3, actorId: "test-author" }, now: () => now };
const journal = openJournal(options);
try {
  const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
  let base = "";
  for (let i = 0; base.length < mib * 1024 * 1024; i++) {
    base += "- paragraph " + i + " a line of Markdown content for the benchmark\n";
  }
  const insertBlob = db.prepare("INSERT OR IGNORE INTO blobs VALUES (?, ?)");
  const insert = db.prepare(`INSERT INTO entries
    (seq, deviceId, vaultId, path, savedAt, capturedMs, sha256, size, previousSha256, origin, event, actorId)
    VALUES (?, 'test-device', 'test-vault', ?, ?, ?, ?, ?, ?, ?, 'modify', 'test-author')`);
  let seq = 0;
  let previous = null;
  let current = base;
  function seed(text, origin) {
    const bytes = Buffer.from(text);
    const digest = sha256(bytes);
    insertBlob.run(digest, bytes);
    insert.run(++seq, filename, new Date(now + seq).toISOString(), now + seq, digest, bytes.length, previous, origin);
    previous = digest;
  }
  try {
    db.exec("BEGIN");
    seed(base, "external");
    for (let i = 0; i < saves; i++) {
      current += "Local edit " + i + "\n";
      seed(current, "editor-save");
    }
    db.exec("COMMIT");
    for (const [label, remote, expected] of [["merged addition", current + "Sync addition\n", 0], ["overwrite", base, saves]]) {
      db.exec("BEGIN");
      seed(remote, "external");
      db.prepare("INSERT INTO disappearance_checks (seq) VALUES (?)").run(seq);
      db.exec("COMMIT");
      const steps = journal.checkSteps(error => { throw new Error(error.message); });
      const started = performance.now();
      let longest = 0;
      let step;
      do {
        const begin = performance.now();
        step = steps.next();
        longest = Math.max(longest, performance.now() - begin);
      } while (!step.done);
      assert.equal(step.value.length, expected);
      console.log(JSON.stringify({ MiB: mib, saves, case: label, findings: expected,
        totalMs: Math.round(performance.now() - started), maxStepMs: Math.round(longest) }));
    }
  } finally { db.close(); }
} finally {
  journal.close();
  const resolved = fs.realpathSync(temporary);
  if (path.dirname(resolved) === parent && /^save-journal-perf-[A-Za-z0-9]+$/.test(path.basename(resolved))) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}
