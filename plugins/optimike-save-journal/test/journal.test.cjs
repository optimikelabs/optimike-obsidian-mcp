// Fails any call after which the journal lost an entry, a blob or an alert.
const { rebaseline } = require("./monotonic-oracle.cjs");
// Tests written for the earlier purge: their release expectation waits for a qualified release rule.
const { awaitingRelease, expectsRelease } = require("./release-pending.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { on, once, EventEmitter } = require("node:events");
const { MessageChannel, Worker } = require("node:worker_threads");
const { ChildProcess } = require("node:child_process");
const { test } = require("node:test");
const { openJournal, DB_NAME, DEVICE_NAME } = require("../store.cjs");
const { openReader } = require("../reader.cjs");
const { sha256, vaultIdFor } = require("../paths.cjs");

const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const hex = data => sha256(Buffer.from(data));

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-unit-"));
  t.after(() => {
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-unit-[A-Za-z0-9]+$/.test(path.relative(parent, real))) {
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  return { dir, root, vault, syncRoots: [] };
}

function append(journal, bytes, traits = {}) {
  return journal.append({
    path: "Note.md", event: "modify", origin: "external", observedMs: start,
    bytes: bytes == null ? null : Buffer.from(bytes), ...traits,
  });
}

// Voie B: the journal only adds rows. Its single release function stays disabled until a release
// rule is qualified, and pruning never removes an entry, a blob or an alert, however old.
test("the one release function refuses until a release rule is qualified, and pruning removes nothing", t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const first = append(journal, "Base\nSaved line\n", { origin: "editor-save", observedMs: wall });
  append(journal, "Base\n", { observedMs: ++wall });
  const [alert] = journal.checkDisappearances();
  assert.equal(alert.seq, first.seq);
  journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
  append(journal, "Replaced by the editor\n", { origin: "editor-save", observedMs: ++wall });
  append(journal, "Other\n", { path: "Other.md", observedMs: ++wall });
  append(journal, null, { path: "Other.md", event: "delete", observedMs: ++wall });
  const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
  const rows = () => ({
    entries: db.prepare("SELECT seq FROM entries ORDER BY seq").all().map(row => row.seq),
    blobs: db.prepare("SELECT sha256 FROM blobs ORDER BY sha256").all().map(row => row.sha256),
    alerts: db.prepare("SELECT seq, triggerSeq FROM disappearances ORDER BY seq, triggerSeq").all().map(row => [row.seq, row.triggerSeq]),
  });
  try {
    const before = rows();
    assert.equal(before.alerts.length, 1);
    const refusal = { code: "RELEASE_NOT_QUALIFIED", message: /règle de libération non qualifiée/ };
    for (const days of [31, 400, 3650]) {
      wall = start + days * DAY;
      assert.throws(() => journal.releaseVersions(), refusal);
      const result = journal.prune();
      assert.equal(result.purged, 0);
      assert.match(result.releaseRefused, /règle de libération non qualifiée/);
      assert.deepEqual(rows(), before);
    }
    assert.deepEqual(journal.restoreDisappearance(first.seq), Buffer.from("Base\nSaved line\n"));
  } finally { db.close(); journal.close(); }
});

test("exact binary bytes, rename lineage and read-only export survive restart", t => {
  const config = fixture(t);
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0xff]);
  const journal = openJournal({ ...config, now: () => start });
  const initial = append(journal, bytes, { path: "Cafe\u0301.md", event: "create" });
  const moved = append(journal, null, { path: "Topic.md", fromPath: "Café.md", event: "rename" });
  const deletion = { path: "Topic.md", event: "delete", observedMs: start + 1_000, captureId: "delete-1" };
  const removed = append(journal, null, deletion);
  assert.equal(removed.sha256, initial.sha256);
  assert.equal(removed.previousSha256, initial.sha256);
  assert.equal(removed.contentSource, "last-journaled");
  assert.equal(moved.contentSource, "last-journaled");
  assert.equal(moved.previousSha256, initial.sha256);
  assert.equal(moved.fromPath, "Café.md");
  assert.equal(initial.path, "Café.md");
  const directory = journal.directory;
  journal.close();

  const restarted = openJournal({ ...config, now: () => start });
  try {
    assert.deepEqual(append(restarted, null, deletion), removed);
  } finally { restarted.close(); }

  const dbPath = path.join(directory, DB_NAME);
  const before = fs.readFileSync(dbPath);
  const reader = openReader(directory);
  try {
    assert.deepEqual(reader.restore(initial.sha256), bytes);
    assert.deepEqual([...reader.entries({ path: "Cafe\u0301.md" })], [initial, moved]);
    assert.deepEqual([...reader.entries({ since: new Date(start + 1_000).toISOString() })], [removed]);
    const records = [...reader.exportDevice(initial.deviceId)];
    assert.equal(records.filter(item => item.type === "blob").length, 1);
    assert.deepEqual(Buffer.from(records.find(item => item.type === "blob").base64, "base64"), bytes);
  } finally {
    reader.close();
  }
  assert.deepEqual(fs.readFileSync(dbPath), before);
  assert.deepEqual(fs.readdirSync(directory), [DB_NAME]);

  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare("SELECT count(*) AS total FROM blobs").get().total, 1);
  db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("bit changed"), initial.sha256);
  db.close();
  const corrupted = openReader(directory);
  try {
    assert.throws(() => corrupted.restore(initial.sha256), /failed its SHA-256/);
  } finally {
    corrupted.close();
  }
});

test("data remains available when referenced by a recent save; expiry never reuses a sequence", awaitingRelease(t => {
  const config = fixture(t);
  let now = start;
  const settings = { retentionDays: 2, maxBytes: 512 * 1024 };
  const make = () => openJournal({ ...config, now: () => now, monotonicNow: () => now - start, settings });
  let journal = make();
  const a = append(journal, "First", { observedMs: now });
  const otherVault = path.join(config.dir, "other-vault");
  fs.mkdirSync(otherVault);
  const other = openJournal({ ...config, vault: otherVault, now: () => now, settings });
  const b = append(other, "Other", { observedMs: now });
  other.close();
  assert.equal(a.deviceId, b.deviceId);
  assert.ok(b.seq > a.seq);
  assert.notEqual(a.vaultId, b.vaultId);

  now += DAY;
  const c = append(journal, "Second", { observedMs: now });
  assert.ok(c.seq > b.seq);
  assert.equal(c.previousSha256, a.sha256);
  assert.equal(append(journal, "Second", { observedMs: now, skipIfSame: true }), null);
  const repeat = append(journal, "Second", { observedMs: now });
  assert.ok(repeat.seq > c.seq, "a distinct save of identical data still gets a receipt");
  journal.close();

  now = start + 2 * DAY;
  journal = make();
  journal.prune();
  const reader = openReader(journal.directory);
  try {
    expectsRelease(() => assert.deepEqual([...reader.entries()].map(entry => entry.seq), [c.seq, repeat.seq]));
    assert.deepEqual(reader.restore(a.sha256), Buffer.from("First"));
    now = start + 3 * DAY;
    journal.prune();
    assert.deepEqual([...reader.entries()], []);
    assert.equal(reader.restore(a.sha256), null);
    assert.equal(reader.restore(c.sha256), null);
    const expired = append(journal, null, { event: "delete", observedMs: now });
    assert.equal(expired.previousSha256, c.sha256);
    assert.equal(expired.sha256, null);
    assert.equal(expired.contentSource, "unavailable-unretained");
    const later = append(journal, "Third", { observedMs: now });
    assert.ok(later.seq > repeat.seq);
  } finally {
    reader.close();
    journal.close();
  }
}));

const retentionCases = [
  ["a 45-day forward clock correction", 45 * DAY, 0, false],
  ["a backward clock correction", -DAY, 0, true],
  ["a one-second restart", 1_000, 0, false],
  ["an actual long shutdown without a continuous clock", 10 * DAY, 29 * DAY, false],
];

for (const [scenario, closedGap, ageAtClose, warning] of retentionCases) {
  test("the audit's unobserved disappearance stays recoverable after " + scenario, t => {
    const config = fixture(t);
    let wall = start;
    let elapsed = 0;
    const open = () => openJournal({ ...config, now: () => wall, monotonicNow: () => elapsed });
    const text = "Base\nHuman contribution\n";
    let journal = open();
    append(journal, "Base\n", { observedMs: wall });
    const saved = append(journal, text, { origin: "editor-save", observedMs: ++wall });
    const directory = journal.directory;
    const reader = openReader(directory);
    try {
      assert.deepEqual(reader.restore(saved.sha256), Buffer.from(text));
      wall += ageAtClose;
      elapsed += ageAtClose + 1;
      journal.close();
      wall += closedGap;
      elapsed = 0;
      journal = open();
      assert.equal(journal.takeClockWarning(), warning);
      assert.ok(journal.watchedPaths().has(saved.path));
      assert.deepEqual(reader.restore(saved.sha256), Buffer.from(text));
      journal.reconcile(saved.path, Buffer.from("Base\n"));
      journal.prune();
      assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [saved.seq]);
      journal.prune();
      assert.deepEqual(journal.restoreDisappearance(saved.seq), Buffer.from(text));
    } finally {
      reader.close();
      journal.close();
    }
  });
}

test("the last save survives expiry through a rename and expires only after a replacement", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const title = "Base\n";
  const bytes = Buffer.from(title + "Human contribution\n");
  append(journal, title);
  const saved = append(journal, bytes, { origin: "editor-save" });
  append(journal, bytes, { event: "rename", origin: "local", fromPath: saved.path, path: "Renamed.md" });
  const reader = openReader(journal.directory);
  try {
    wall += 45 * DAY;
    journal.prune();
    assert.ok(journal.watchedPaths().has("Renamed.md"));
    assert.deepEqual(reader.restore(saved.sha256), bytes);
    const baseline = append(journal, title + "Added externally\n", { path: "Renamed.md", observedMs: wall });
    assert.ok(journal.checkDisappearances().some(finding => finding.seq === saved.seq));
    for (const finding of journal.openDisappearances()) {
      journal.resolveDisappearance(finding.seq, finding.triggerSeq, "ignored");
    }
    const replacement = append(journal, "Replacement\n", { origin: "editor-save", path: "Renamed.md", observedMs: wall });
    wall += 30 * DAY - 1;
    journal.prune();
    assert.deepEqual(reader.restore(saved.sha256), bytes);
    wall++;
    journal.prune();
    expectsRelease(() => assert.equal(reader.restore(saved.sha256), null));
    assert.ok(reader.restore(replacement.sha256));
    assert.deepEqual(journal.reconciliationHead("Renamed.md")?.sha256, replacement.sha256);
    assert.notEqual(baseline.sha256, saved.sha256);
  } finally { reader.close(); journal.close(); }
}));

test("an Obsidian deletion starts the 30-day replacement window", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const kept = Buffer.from("Deleted in Obsidian\n");
  const saved = append(journal, kept, { origin: "editor-save" });
  const reader = openReader(journal.directory);
  try {
    wall += 29 * DAY;
    append(journal, null, { origin: "editor-save", event: "delete", observedMs: wall });
    wall += DAY;
    journal.prune();
    assert.deepEqual(reader.restore(saved.sha256), kept);
    wall += 29 * DAY;
    journal.prune();
    expectsRelease(() => assert.equal(journal.watchedPaths().has(saved.path), false));
    assert.equal(reader.restore(saved.sha256), null);
  } finally { reader.close(); journal.close(); }
}));

test("a 45-day clock jump cannot expire replaced editor saves", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  let elapsed = 0;
  const advance = ms => { wall += ms; elapsed += ms; };
  const open = () => openJournal({ ...config, now: () => wall, monotonicNow: () => elapsed });
  let journal = open();
  const first = append(journal, "A1\n", { origin: "editor-save", observedMs: wall });
  advance(DAY);
  const second = append(journal, "A2\n", { origin: "editor-save", observedMs: wall });
  advance(DAY);
  const latest = append(journal, "A3\n", { origin: "editor-save", observedMs: wall });
  const reader = openReader(journal.directory);
  try {
    journal.close();
    wall += 45 * DAY;
    elapsed = 0;
    journal = open();
    journal.prune();
    assert.equal(journal.takeClockWarning(), false);
    assert.deepEqual(reader.restore(first.sha256), Buffer.from("A1\n"));
    assert.deepEqual(reader.restore(second.sha256), Buffer.from("A2\n"));

    advance(29 * DAY - 1);
    journal.prune();
    assert.ok([...reader.entries()].some(e => e.seq === first.seq));
    advance(1);
    journal.prune();
    expectsRelease(() => assert.ok(![...reader.entries()].some(e => e.seq === first.seq)));
    // The following receipt still needs A1 as the preimage.
    assert.deepEqual(reader.restore(first.sha256), Buffer.from("A1\n"));
    assert.ok([...reader.entries()].some(e => e.seq === second.seq));
    advance(DAY);
    journal.prune();
    assert.ok(![...reader.entries()].some(e => e.seq === second.seq));
    assert.equal(reader.restore(first.sha256), null);
    assert.deepEqual(reader.restore(latest.sha256), Buffer.from("A3\n"));
  } finally { reader.close(); journal.close(); }
}));

test("ignoring external removals releases the last editor saves after 30 verified days", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  let elapsed = 0;
  const advance = ms => { wall += ms; elapsed += ms; };
  const open = () => openJournal({ ...config, now: () => wall, monotonicNow: () => elapsed });
  let journal = open();
  const saved = Array.from({ length: 50 }, (_, index) => {
    const name = "Missing " + index + ".md";
    const text = "Saved contribution " + index + "\n";
    const entry = append(journal, text, { path: name, origin: "editor-save" });
    append(journal, null, { path: name, event: "delete" });
    return { entry, text };
  });
  const reader = openReader(journal.directory);
  try {
    advance(400 * DAY);
    journal.checkDisappearances();
    journal.prune();
    const alerts = journal.openDisappearances();
    assert.equal(alerts.length, saved.length);
    assert.equal(journal.watchedPaths().size, saved.length);
    for (const { entry, text } of saved) assert.deepEqual(reader.restore(entry.sha256), Buffer.from(text));
    for (const { seq, triggerSeq } of alerts) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    journal.close();
    wall += 45 * DAY;
    elapsed = 0;
    journal = open();
    advance(30 * DAY - 1);
    journal.prune();
    assert.equal(journal.closedDisappearances().length, saved.length);
    for (const { entry } of saved) assert.ok(reader.restore(entry.sha256));
    advance(1);
    journal.prune();
    // A closed alert stays visible until an expiry rule is qualified (owner decision of 04/12).
    // Earlier expectation, now waiting for that rule: closedDisappearances() is [].
    assert.equal(journal.closedDisappearances().length, saved.length, "closed alerts stay as history");
    expectsRelease(() => assert.deepEqual(journal.closedDisappearances(), []));
    expectsRelease(() => assert.deepEqual(journal.watchedPaths(), new Set()));
    for (const { entry } of saved) assert.equal(reader.restore(entry.sha256), null);
  } finally { reader.close(); journal.close(); }
}));

test("ignoring a deletion does not release a save if the note is already back", t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const saved = append(journal, "Recovered before review\n", { origin: "editor-save" });
  const trigger = append(journal, null, { event: "delete" });
  journal.checkDisappearances();
  append(journal, "Recovered before review\n", { event: "create" });
  journal.resolveDisappearance(saved.seq, trigger.seq, "ignored");
  const reader = openReader(journal.directory);
  try {
    wall += 31 * DAY;
    journal.prune();
    // A closed alert stays visible as history (owner decision of 04/12).
    // Earlier expectation: assert.deepEqual(journal.closedDisappearances(), []);
    assert.deepEqual(journal.closedDisappearances().map(f => f.resolution), ["ignored"]);
    assert.ok(journal.watchedPaths().has(saved.path));
    assert.ok(reader.restore(saved.sha256));
  } finally { reader.close(); journal.close(); }
});

test("a 45-day clock jump cannot expire the resolved alert for a replaced save", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  let elapsed = 0;
  const open = () => openJournal({ ...config, now: () => wall, monotonicNow: () => elapsed });
  let journal = open();
  const saved = append(journal, "A\n", { origin: "editor-save" });
  const trigger = append(journal, "External overwrite\n");
  journal.checkDisappearances();
  journal.resolveDisappearance(saved.seq, trigger.seq, "ignored");
  const replacement = append(journal, "B\n", { origin: "editor-save" });
  const history = append(journal, "Unrelated old receipt\n", { path: "Other.md" });
  const directory = journal.directory;
  journal.close();
  wall += 45 * DAY;
  journal = open();
  const reader = openReader(directory);
  try {
    journal.prune();
    assert.equal(journal.takeClockWarning(), false);
    expectsRelease(() => assert.equal(reader.restore(history.sha256), null, "unrelated history expires despite the clock gap"));
    assert.deepEqual(journal.restoreDisappearance(saved.seq), Buffer.from("A\n"));
    assert.ok(reader.restore(replacement.sha256));
    assert.equal(journal.closedDisappearances()[0].resolution, "ignored");
    wall += 30 * DAY;
    elapsed += 30 * DAY;
    journal.prune();
    assert.equal(journal.restoreDisappearance(saved.seq), null);
    assert.equal(reader.restore(saved.sha256), null);
  } finally { reader.close(); journal.close(); }
}));

for (const gap of [6 * DAY, 7 * DAY, 7 * DAY + 1, 8 * DAY]) {
  // At most 7 days the gap counts and the resolved alert is expected to be released.
  const waits = gap <= 7 * DAY;
  test("resolved alert aging across a closed interval of " + gap + " ms", (waits ? awaitingRelease : run => run)(t => {
    const config = fixture(t);
    let wall = start;
    let elapsed = 0;
    const open = () => openJournal({ ...config, now: () => wall, monotonicNow: () => elapsed });
    let journal = open();
    const saved = append(journal, "Kept editor save\n", { origin: "editor-save" });
    const trigger = append(journal, "External overwrite\n");
    journal.checkDisappearances();
    journal.resolveDisappearance(saved.seq, trigger.seq, "restored");
    append(journal, "Replacement editor save\n", { origin: "editor-save" });
    wall += 24 * DAY;
    elapsed += 24 * DAY;
    journal.close();
    wall += gap;
    elapsed = 0;
    journal = open();
    try {
      journal.prune();
      assert.equal(journal.takeClockWarning(), false);
      const aged = () => assert.equal(!!journal.restoreDisappearance(saved.seq), gap > 7 * DAY);
      if (waits) expectsRelease(aged);
      else aged();
    } finally { journal.close(); }
  }));
}

test("a corrected future clock warns once and sparse use and sleep do not block ordinary expiry", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  let elapsed = 0;
  const open = () => openJournal({ ...config, now: () => wall, monotonicNow: () => elapsed });
  let journal = open();
  const old = append(journal, "Earlier\n", { origin: "editor-save" });
  append(journal, "Current\n", { origin: "editor-save" });
  const reader = openReader(journal.directory);
  try {
    wall += 8 * 60 * 60_000;
    journal.prune();
    assert.equal(journal.takeClockWarning(), false, "suspension is silent");
    journal.close();
    wall = start + 365 * DAY;
    journal = open();
    assert.equal(journal.takeClockWarning(), false);
    journal.close();
    wall = start + DAY;
    journal = open();
    assert.equal(journal.takeClockWarning(), true);
    assert.equal(journal.takeClockWarning(), false);
    journal.close();
    for (let day = 6; day <= 31; day += 5) {
      wall = start + day * DAY;
      journal = open();
      journal.prune();
      assert.equal(journal.takeClockWarning(), false, "sparse use and reopening do not repeat the warning");
      if (day < 31) journal.close();
    }
    expectsRelease(() => assert.equal([...reader.entries()].some(e => e.seq === old.seq), false));
  } finally { reader.close(); journal.close(); }
}));

test("startup compares retained saves before expiring other receipts after a long verified interval", awaitingRelease(async t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const base = "Base\n";
  const text = base + "Human contribution\n";
  const outside = base + "Remote replacement\n";
  const filename = path.join(config.vault, "Note.md");
  const old = new Date(Date.UTC(2025, 0, 10, 12));
  append(journal, base);
  const saved = append(journal, text, { origin: "editor-save" });
  const spare = append(journal, "Unwatched receipt\n", { path: "Spare.md" });
  fs.writeFileSync(filename, text);
  fs.utimesSync(filename, old, old);
  const before = fs.statSync(filename, { bigint: true });
  wall += 29 * DAY;
  journal.prune();
  const directory = journal.directory;
  journal.close();
  fs.writeFileSync(filename, outside);
  fs.utimesSync(filename, old, old);
  const after = fs.statSync(filename, { bigint: true });
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  wall += 2 * DAY;

  const clock = path.join(__dirname, "worker-clock.cjs");
  const script = path.join(__dirname, "../worker.cjs");
  const worker = new Worker(`require(${JSON.stringify(clock)})(${wall}); require(${JSON.stringify(script)});`,
    { eval: true, workerData: { ...config, reconcile: true } });
  const reader = openReader(directory);
  let signaled = false;
  try {
    // The purge report this test waits for needs a release rule; the comparison is still required.
    await expectsRelease(async () => {
      for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
        if (message.type === "disappearances") {
          assert.deepEqual(message.findings.map(f => f.seq), [saved.seq]);
          assert.equal(message.findings[0].headSha256, hex(outside));
          signaled = true;
        }
        if (message.type === "retention-status" && message.purged) {
          assert.equal(message.reason, null);
          assert.ok(signaled, "the comparison must publish before the purge");
          assert.deepEqual(reader.restore(saved.sha256), Buffer.from(text));
          assert.equal(reader.restore(spare.sha256), null);
          return;
        }
      }
    }, "timeout");
  } finally {
    reader.close();
    await worker.terminate();
    assert.ok(signaled, "the comparison must publish before the purge");
  }
}));

test("startup leaves a changed path to the queued editor capture without a false disappearance", async t => {
  const config = fixture(t);
  const journal = openJournal(config);
  const saved = append(journal, "Earlier editor text\n", { origin: "editor-save" });
  const latest = Buffer.from("Intentional editor replacement\n");
  fs.writeFileSync(path.join(config.vault, saved.path), latest);
  const directory = journal.directory;
  journal.close();
  const worker = new Worker(path.join(__dirname, "../worker.cjs"),
    { workerData: { ...config, reconcile: true, rendererFences: true } });
  const reader = openReader(directory);
  try {
    let checked = false;
    let stored = false;
    for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
      if (message.type === "disk-check-fence") {
        assert.equal(message.path, saved.path);
        checked = true;
        worker.postMessage({ type: "disk-check-fence", id: message.id, result: false });
      } else if (message.type === "ready") {
        assert.ok(checked);
        worker.postMessage({ type: "append", id: 1, input: { path: saved.path, event: "modify",
          origin: "editor-save", bytes: latest, observedMs: start } });
      } else if (message.type === "receipt") {
        assert.equal(message.entry.previousSha256, saved.sha256);
        assert.equal(message.entry.sha256, hex(latest));
        stored = true;
        worker.postMessage({ type: "open-disappearances" });
      } else if (message.type === "open-disappearances" && message.list) {
        assert.ok(stored);
        assert.deepEqual(message.findings, []);
        const stopped = once(worker, "exit");
        worker.postMessage({ type: "close" });
        await stopped;
        assert.deepEqual([...reader.entries({ path: saved.path })].map(entry => entry.origin),
          ["editor-save", "editor-save"]);
        return;
      } else if (message.type === "disappearances") {
        assert.fail("A queued editor write appeared as an external disappearance");
      }
    }
  } finally { reader.close(); await worker.terminate(); }
});

test("startup waits for the actual renderer reply even after the periodic fence deadline", async t => {
  const config = fixture(t);
  const journal = openJournal(config);
  const saved = append(journal, "Earlier editor text\n", { origin: "editor-save" });
  const latest = Buffer.from("Survived the previous process\n");
  fs.writeFileSync(path.join(config.vault, saved.path), latest);
  const directory = journal.directory;
  journal.close();
  const clock = path.join(__dirname, "worker-clock.cjs");
  const script = path.join(__dirname, "../worker.cjs");
  const worker = new Worker(`require(${JSON.stringify(clock)})(${start}); require(${JSON.stringify(script)});`,
    { eval: true, workerData: { ...config, reconcile: true, rendererFences: true } });
  try {
    let answered = false;
    let fence;
    for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
      if (message.type === "disk-check-fence") {
        assert.equal(message.path, saved.path);
        fence = message;
        worker.postMessage({ type: "fixture-clock", now: start + 1_001 });
      } else if (message.type === "fixture-clock") {
        answered = true;
        worker.postMessage({ type: "disk-check-fence", id: fence.id, result: true });
      } else if (message.type === "ready") {
        assert.ok(answered, "a renderer timeout must not make startup ready");
        const stopped = once(worker, "exit");
        worker.postMessage({ type: "close" });
        await stopped;
        const reader = openReader(directory);
        try { assert.deepEqual(reader.restore(hex(latest)), latest); }
        finally { reader.close(); }
        return;
      }
    }
  } finally { await worker.terminate(); }
});

test("one unreadable note keeps its own history while healthy notes prune", awaitingRelease(async t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const bad = "Bad.md";
  const good = "Good.md";
  const savedBad = append(journal, "Bad history\n", { path: bad, origin: "editor-save" });
  const savedGood = append(journal, "Good history\n", { path: good, origin: "editor-save" });
  for (const name of [bad, good]) {
    append(journal, "Intermediate " + name, { path: name, origin: "local" });
    append(journal, name, { path: name, origin: "editor-save" });
  }
  fs.mkdirSync(path.join(config.vault, bad));
  fs.writeFileSync(path.join(config.vault, good), good);
  const directory = journal.directory;
  wall += 29 * DAY;
  journal.close();
  wall += 2 * DAY;
  const clock = path.join(__dirname, "worker-clock.cjs");
  const script = path.join(__dirname, "../worker.cjs");
  const reader = openReader(directory);
  let notices = 0;
  let recovered = false;
  try {
    for (const restarting of [false, true]) {
      const worker = new Worker(`require(${JSON.stringify(clock)})(${wall}); require(${JSON.stringify(script)});`,
        { eval: true, workerData: { ...config, reconcile: true } });
      try {
        let prunes = 0;
        for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
          if (message.type === "reconciliation-error") {
            assert.equal(message.path, bad);
            notices++;
          }
          if (message.type === "reconciliation-recovered" && message.path === bad) recovered = true;
          if (message.type !== "retention-status" || message.purged === undefined) continue;
          prunes++;
          expectsRelease(() => assert.equal(reader.restore(savedGood.sha256), null));
          assert.equal(notices, 1, "an ongoing incident is not announced again on restart");
          if (restarting && prunes === 2) {
            assert.ok(recovered);
            assert.equal(reader.restore(savedBad.sha256), null);
            break;
          }
          assert.ok(reader.restore(savedBad.sha256));
          if (!restarting && prunes === 2) break;
          if (restarting) {
            fs.rmdirSync(path.join(config.vault, bad));
            fs.writeFileSync(path.join(config.vault, bad), bad);
          }
          worker.postMessage({ type: "prune" });
        }
      } finally { await worker.terminate(); }
    }
  } finally { reader.close(); }
}));

test("capacity refusal preserves retained saves and exposes an unavailable deletion", t => {
  const config = fixture(t);
  const journal = openJournal({
    ...config, now: () => start, settings: { retentionDays: 30, maxBytes: 128 * 1024 },
  });
  const reader = openReader(journal.directory);
  try {
    const kept = append(journal, "kept");
    assert.throws(() => append(journal, Buffer.alloc(250_000, 23)),
      { code: "JOURNAL_CAPACITY", message: /Journal is full/ });
    const missing = append(journal, null, { path: "Unseen.md", event: "delete" });
    assert.equal(missing.sha256, null);
    assert.equal(missing.size, null);
    assert.equal(missing.contentSource, "unavailable-not-observed");
    assert.deepEqual([...reader.entries()], [kept, missing]);
    assert.deepEqual(reader.restore(kept.sha256), Buffer.from("kept"));
    assert.equal(reader.restore(hex(Buffer.alloc(250_000, 23))), null);
    assert.ok(fs.statSync(path.join(journal.directory, DB_NAME)).size <= 128 * 1024);
  } finally {
    reader.close();
    journal.close();
  }
});

test("deletion uses the exact preimage or a checksum-verified prior version", t => {
  const journal = openJournal({ ...fixture(t), now: () => start });
  const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
  const reader = openReader(journal.directory);
  try {
    const prior = append(journal, "Prior version");
    const exact = Buffer.from("The actual preimage, café\r\n");
    const removed = append(journal, exact, { event: "delete" });
    assert.equal(removed.contentSource, "captured");
    assert.equal(removed.previousSha256, prior.sha256);
    assert.deepEqual(reader.restore(removed.sha256), exact);
    const noHead = append(journal, null, { event: "delete", snapshotFailed: true });
    assert.equal(noHead.previousSha256, null, "an older file at the same path must not be used");
    assert.equal(noHead.sha256, null);
    assert.equal(noHead.contentSource, "unavailable-snapshot");

    append(journal, exact, { event: "create" });
    // Same size tests that a fallback verifies content, rather than length.
    db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.alloc(exact.length, 7), removed.sha256);
    // A deliberate corruption: the oracle compares content, so the test declares it.
    rebaseline();
    const corrupt = append(journal, null, { event: "delete" });
    assert.equal(corrupt.previousSha256, removed.sha256);
    assert.equal(corrupt.sha256, null);
    assert.equal(corrupt.size, null);
    assert.equal(corrupt.contentSource, "unavailable-checksum");
    assert.deepEqual([...reader.entries()].at(-1), corrupt);

    const recaptured = append(journal, exact, { event: "delete" });
    assert.equal(recaptured.contentSource, "captured");
    assert.deepEqual(reader.restore(recaptured.sha256), exact);
  } finally {
    reader.close();
    db.close();
    journal.close();
  }
});

test("vault and sync targets are rejected before creating any paths, including a linked alias", t => {
  const config = fixture(t);
  const sync = path.join(config.dir, "sync");
  const alias = path.join(config.dir, "alias");
  fs.mkdirSync(sync);
  fs.symlinkSync(config.vault, alias, process.platform === "win32" ? "junction" : "dir");
  for (const root of [path.join(config.vault, "child"), path.join(sync, "child"), path.join(alias, "child")]) {
    assert.throws(() => openJournal({ ...config, root, syncRoots: [sync] }), /vault|sync|junction/);
    assert.equal(fs.existsSync(root), false);
  }
  const journal = openJournal({ ...config, now: () => start });
  const filename = path.join(journal.directory, DB_NAME);
  journal.close();
  const privateFile = path.join(config.vault, "sentinel");
  fs.writeFileSync(privateFile, "untouched");
  fs.linkSync(privateFile, filename + "-journal");
  assert.throws(() => openJournal(config), /linked/);
  assert.equal(fs.readFileSync(privateFile, "utf8"), "untouched");
});

test("both real SQLite write transactions use durable rollback mode", t => {
  const config = fixture(t);
  const exec = DatabaseSync.prototype.exec;
  const settings = new Map();
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = exec.call(this, sql);
    if (sql === "BEGIN IMMEDIATE") {
      const file = this.prepare("PRAGMA database_list").get().file;
      settings.set(path.basename(file), [
        this.prepare("PRAGMA synchronous").get().synchronous,
        this.prepare("PRAGMA journal_mode").get().journal_mode,
        this.prepare("PRAGMA fullfsync").get().fullfsync,
      ]);
    }
    return result;
  });
  const journal = openJournal({ ...config, now: () => start });
  try {
    append(journal, "durable");
  } finally { journal.close(); }
  for (const file of [DEVICE_NAME, DB_NAME]) {
    assert.deepEqual(settings.get(file), [3, "delete", 1], file + " commits must sync to disk");
  }
});

test("actor attribution survives restart and old entries remain readable", t => {
  const config = fixture(t);
  const defaults = { ...config, now: () => start };
  const editor = { origin: "editor-save" };
  let journal = openJournal(defaults);
  const directory = journal.directory;
  const first = append(journal, "First", editor);
  journal.close();
  assert.ok(first.actorId);
  assert.notEqual(first.actorId, first.deviceId);

  journal = openJournal(defaults);
  assert.equal(append(journal, "Second", editor).actorId, first.actorId);
  journal.close();
  fs.writeFileSync(path.join(config.root, "settings.json"), JSON.stringify({ actorId: "another-author" }));
  journal = openJournal(defaults);
  assert.equal(append(journal, "Configured", editor).actorId, "another-author");
  assert.equal(append(journal, "Unattributed").actorId, "unknown");
  assert.equal(append(journal, "Another configured note", editor).deviceId, first.deviceId);
  journal.close();

  // An earlier journal without these columns stays readable. It is a copy under the earlier name:
  // journals are never upgraded in place (owner decision of 04/12, subtraction of upgrades).
  fs.copyFileSync(path.join(directory, DB_NAME), path.join(directory, "journal.sqlite"));
  const db = new DatabaseSync(path.join(directory, "journal.sqlite"));
  db.exec("DROP TABLE disappearances; ALTER TABLE entries DROP COLUMN actorId");
  db.close();
  const oldReader = openReader(directory, { file: "journal.sqlite" });
  try {
    assert.ok([...oldReader.entries()].every(entry => entry.actorId === "unknown"));
    assert.deepEqual([...oldReader.disappearances()], []);
    assert.deepEqual(oldReader.restore(first.sha256), Buffer.from("First"));
  } finally { oldReader.close(); }
  journal = openJournal(defaults);
  try {
    // Before 04/12 the journal upgraded that file in place; now the current journal goes on beside it.
    // Earlier expectation: assert.equal(append(journal, "After migration", editor).actorId, "another-author");
    assert.equal(append(journal, "After an earlier journal", editor).actorId, "another-author");
  } finally { journal.close(); }
});

function pluginFixture(config, wrapWorker = startWorker => startWorker, {
  clock = performance, installCapture,
} = {}) {
  class FileSystemAdapter {
    getBasePath() { return config.vault; }
    getFullPath() { return path.resolve(__dirname, ".."); }
  }
  const commands = new Map();
  const notices = [];
  class Plugin {
    app = { vault: { adapter: new FileSystemAdapter(), on() {} } };
    manifest = {};
    addStatusBarItem() {
      return {
        setText(value) { this.text = value; },
        setAttribute(name, value) { this[name] = value; },
      };
    }
    addCommand(command) { commands.set(command.id, command.callback); }
    registerEvent() {}
    registerInterval(timer) { clearInterval(timer); }
  }
  class Notice {
    noticeEl = { isConnected: true, addEventListener() {} };
    constructor(message) { this.setMessage(message); notices.push(message); }
    setMessage(message) { this.noticeEl.textContent = message; }
    hide() { this.noticeEl.isConnected = false; }
  }
  const ipcRenderer = new EventEmitter();
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    postMessage: (channel, _data, ports) => setImmediate(() => ipcRenderer.emit(channel, { ports })),
  });
  class MessageChannelMain {
    constructor() {
      const { port1, port2 } = new MessageChannel();
      this.port1 = {
        on: (event, listen) => port1.on(event, event === "message" ? data => listen({ data }) : listen),
        postMessage: data => port1.postMessage(data),
        start: () => port1.start(),
        close: () => port1.close(),
      };
      this.port2 = port2;
    }
  }
  const electron = { ipcRenderer, remote: {
    require(name) {
      if (!name.endsWith("worker.cjs")) return require(name);
      const connect = require(name);
      const launch = wrapWorker(connect.start);
      return (owner, channel) => connect(owner, channel, { MessageChannelMain }, launch);
    },
    getCurrentWebContents: () => owner,
  } };
  const pluginRequire = name => name === "obsidian"
    ? { Plugin, Notice, FileSystemAdapter, MarkdownView: class {}, TFile: class {}, Modal: class {}, ButtonComponent: class {} }
    : require(name);
  const window = {
    require(name) {
      if (name === "electron") return electron;
      if (name.endsWith("paths.cjs")) return { ...require(name), localRoot: () => config.root };
      if (installCapture && name.endsWith("capture.cjs")) return { ...require(name), installNativeCapture: installCapture };
      return require(name);
    },
    setInterval, setTimeout, clearTimeout,
  };
  const pluginModule = {};
  const code = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
  new Function("require", "module", "window", "performance", code)(pluginRequire, pluginModule, window, clock);
  return { create: () => new pluginModule.exports(), window, commands, notices };
}

test("native write diagnostics measure startup through successful hook installation", async t => {
  let now = 42;
  const { create, commands, notices } = pluginFixture(fixture(t), undefined, {
    clock: { now: () => now },
    installCapture() {
      now += 11;
      return { uninstall() {} };
    },
  });
  const plugin = create();
  plugin.onload();
  try {
    const activated = once(plugin.receipts, "capture-activated");
    now += 493;
    const show = commands.get("native-write-diagnostics");
    show();
    assert.match(notices.at(-1), /inactive after 493\.0 ms/);
    await activated;
    now += 20;
    assert.equal(plugin.nativeWriteDiagnostics().startupMs, 504);
    show();
    assert.match(notices.at(-1), /Startup until native hooks were active: 504\.0 ms/);
    plugin.french = () => true;
    show();
    assert.match(notices.at(-1), /Démarrage jusqu’à l’activation des crochets : 504\.0 ms/);
  } finally { plugin.onunload(); await plugin.stopped; }
});

test("native write diagnostics time the current outage after the hooks fall back to events", async t => {
  let now = 42;
  let degrade;
  const { create, commands, notices } = pluginFixture(fixture(t), undefined, {
    clock: { now: () => now },
    installCapture(_vault, _view, capture) {
      degrade = capture.degraded;
      return { uninstall() {} };
    },
  });
  const plugin = create();
  plugin.onload();
  try {
    const activated = once(plugin.receipts, "capture-activated");
    now += 504;
    await activated;
    const show = commands.get("native-write-diagnostics");

    now += 200;
    degrade();
    now += 37;
    show();
    assert.match(notices.at(-1), /Native hooks inactive for 37\.0 ms/);

    degrade();
    now += 18;
    plugin.french = () => true;
    show();
    assert.match(notices.at(-1), /Crochets natifs inactifs depuis 55\.0 ms/);

    plugin.armNativeCapture();
    show();
    assert.match(notices.at(-1), /Démarrage jusqu’à l’activation des crochets : 504\.0 ms/);

    now += 170;
    degrade();
    now += 9;
    show();
    assert.match(notices.at(-1), /Crochets natifs inactifs depuis 9\.0 ms/);
  } finally { plugin.onunload(); await plugin.stopped; }
});

test("recordNativeWait counts only deadline overruns and retains the longest wait", t => {
  const { create } = pluginFixture(fixture(t));
  const plugin = create();
  plugin.nativeWait = { count: 0, over100ms: 0, maxMs: 0 };
  for (const wait of [154.9, 99.9, 100, 100.1]) plugin.recordNativeWait(wait, 100);
  const { count, over100ms, maxMs } = plugin.nativeWriteDiagnostics();
  assert.deepEqual({ count, over100ms, maxMs }, { count: 4, over100ms: 2, maxMs: 154.9 });
});

test("editor capacity refusal stays visible with localized recovery steps", t => {
  const { create } = pluginFixture(fixture(t));
  const plugin = create();
  plugin.indicator = plugin.addStatusBarItem();
  plugin.unconfirmedLosses = 0;
  plugin.gaps = 0;
  const entry = { path: "Saved.md", origin: "editor-save", event: "modify" };
  plugin.french = () => true;
  plugin.capacityRefused(entry);
  const notice = plugin.capacityNotice;
  assert.match(notice.noticeEl.textContent,
    /Journal de sauvegarde plein.*Obsidian a enregistré cette sauvegarde, mais elle n’a pas de copie dans le journal.*1\..*maxBytes dans settings\.json.*libérez de la place.*2\. Rechargez l’extension.*3\. Enregistrez de nouveau/);
  plugin.recovered();
  assert.ok(notice.noticeEl.isConnected);
  plugin.french = () => false;
  plugin.capacityRefused(entry);
  assert.equal(plugin.capacityNotice, notice);
  assert.match(notice.noticeEl.textContent,
    /Save journal is full.*Obsidian saved this change, but it has no copy in the journal.*1\..*maxBytes in settings\.json.*free disk space.*2\. Reload the plugin.*3\. Save the note again/);
});

test("plugin persists real bytes outside the vault without launching any executable", async t => {
  const config = fixture(t);
  const sentinel = path.join(config.vault, "Note.md");
  fs.writeFileSync(sentinel, "Sentinel");
  const tree = () => fs.readdirSync(config.vault, { recursive: true }).sort()
    .map(name => [name, fs.statSync(path.join(config.vault, name)).isFile()
      ? fs.readFileSync(path.join(config.vault, name)) : null]);
  const before = tree();
  t.mock.method(ChildProcess.prototype, "spawn", () => {
    assert.fail("Journal must never launch a process, including Obsidian or Node");
  });

  const { create } = pluginFixture(config);
  const plugin = create();
  const bytes = Buffer.alloc(1024 * 1024 + 17, Buffer.from([0xef, 0x0d, 0xff]));
  const text = "a".repeat(65_535) + "📒".repeat(100_000) + "\ud800!";
  const receipts = [];
  plugin.onload();
  try {
    await once(plugin.receipts, "capture-activated");
    assert.match(plugin.modeNotice?.noticeEl?.textContent ?? "", /after-the-fact events.*Fast overwrites can escape/);
    assert.ok(plugin.modeNotice.noticeEl.isConnected);
    plugin.receipts.addEventListener("durable", ({ detail }) => receipts.push(detail));
    plugin.submit({
      path: "Note.md", event: "modify", origin: "editor-save", observedMs: Date.now(),
    }, bytes);
    plugin.submit({ path: "Text.md", event: "modify", origin: "editor-save", observedMs: Date.now() }, text);
  } finally {
    // Shutdown drains pending captures and uses the plugin's own worker watchdog.
    plugin.onunload();
    await plugin.stopped;
  }
  assert.equal(receipts.length, 2, plugin.lastGap ?? "Worker stopped without both durable receipts");
  const [binary, unicode] = receipts.map(receipt => receipt.entry);
  const directory = path.join(config.root, binary.vaultId);
  const reader = openReader(directory);
  try {
    assert.deepEqual(binary.path, "Note.md");
    assert.deepEqual(reader.restore(binary.sha256), bytes);
    assert.deepEqual(unicode.path, "Text.md");
    assert.deepEqual(reader.restore(unicode.sha256), Buffer.from(text));
  }
  finally { reader.close(); }
  assert.deepEqual(tree(), before, "a full plugin lifecycle must leave vault files byte-identical");
});

test("an empty binary capture is durable even when its digest is new", async t => {
  const config = fixture(t);
  const { create } = pluginFixture(config);
  const plugin = create();
  plugin.onload();
  const receipts = [];
  plugin.receipts.addEventListener("durable", ({ detail }) => receipts.push(detail.entry));
  try {
    plugin.submit({ path: "Vide.md", event: "modify", origin: "editor-save", observedMs: start }, Buffer.alloc(0));
  } finally { plugin.onunload(); await plugin.stopped; }
  assert.equal(receipts.length, 1, plugin.lastGap);
  const entry = receipts[0];
  assert.equal(entry.size, 0);
  assert.equal(entry.sha256, hex(""));
  const reader = openReader(path.join(config.root, entry.vaultId));
  try { assert.deepEqual(reader.restore(entry.sha256), Buffer.alloc(0)); }
  finally { reader.close(); }
});

// I1-v4: a plugin that replaces the text of a view without CodeMirror never typed through the
// editor. The person did not see that text as their own edit, so the next save is not proof.
test("a plugin replacing a view's text through setViewData removes the editor proof of the next save", async t => {
  const { installNativeCapture } = require("../capture.cjs");
  const file = { path: "Note.md" };
  let disk = "Original.\n";
  const adapter = {
    files: { [file.path]: { type: "file" } },
    fsPromises: { async writeFile(_name, text) { disk = text; } },
    getBasePath: () => "vault",
    getFullPath: name => "vault/" + name,
    write(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); },
  };
  const vault = { adapter, modify: (target, data) => adapter.write(target.path, data) };
  class View {
    constructor() { this.app = { vault }; this.file = file; this.data = ""; }
    setViewData(data) { this.data = data; }
    getViewData() { return this.data; }
    save() { return vault.modify(this.file, this.getViewData()); }
  }
  const proofs = [];
  const hooks = installNativeCapture(vault, View.prototype, {
    snapshot: () => ({ result: Promise.resolve({ value: Buffer.from(disk) }), release() {} }),
    failed: assert.fail,
    submit(entry, _bytes, _native, { editorBase } = {}) {
      if (entry.origin === "editor-save") proofs.push(editorBase?.text);
      return "c-" + Math.random();
    },
  }, { runAsyncLinkUpdate: callback => callback([]) });
  t.after(() => hooks.uninstall());
  const as = (caller, source, ...values) =>
    new Function("view", "text", source + "\n//# sourceURL=" + caller)(...values);

  // Obsidian loads the note and saves it: the save proves what the editor displayed.
  const view = new View();
  as("app.js", "return view.setViewData(text);", view, disk);
  await as("app.js", "return view.save();", view);
  assert.deepEqual(proofs, ["Original.\n"]);
  // A plugin replaces the text; Obsidian's autosave must not present it as the person's edit.
  as("plugin:bad-plugin", "return view.setViewData(text);", view, "Wiped by plugin.\n");
  await as("app.js", "return view.save();", view);
  assert.equal(disk, "Wiped by plugin.\n");
  assert.deepEqual(proofs, ["Original.\n", undefined], "the plugin's text was saved with an editor proof");
  // Obsidian loading the note again restores the proof.
  as("app.js", "return view.setViewData(text);", view, disk);
  await as("app.js", "return view.save();", view);
  assert.deepEqual(proofs, ["Original.\n", undefined, "Wiped by plugin.\n"]);
});

// I6-v4: only a person's click on File Recovery's Restore button is a local restore. A plugin that
// opens the modal and clicks the button, or calls its callback, is not.
test("only a trusted click outside plugins counts as a File Recovery restore", async t => {
  const { installNativeCapture } = require("../capture.cjs");
  let disk = "Current.\n";
  const adapter = {
    files: { "Note.md": { type: "file" } },
    fsPromises: { async writeFile(_name, text) { disk = text; } },
    getBasePath: () => "vault",
    getFullPath: name => "vault/" + name,
    write(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); },
  };
  const vault = { adapter, modify: (target, data) => adapter.write(target.path, data) };
  class View {
    app = { vault };
    file = { path: "Note.md" };
    getViewData() { return disk; }
    save() { return vault.modify(this.file, this.getViewData()); }
  }
  const actionsEl = { classList: { contains: name => name === "modal-setting-titlebar-actions" }, querySelectorAll: () => [{}, {}] };
  const buttonEl = { parentElement: actionsEl };
  let click;
  class Button { buttonEl = buttonEl; onClick(callback) { click = callback; } }
  class Modal {
    textareaEl = { classList: { contains: name => name === "file-recovery-text" } };
    modalEl = { isConnected: true, contains: element => element === buttonEl };
    open() {}
  }
  const recovery = {
    openModal() {
      const modal = new Modal();
      modal.plugin = recovery;
      modal.currentVersion = { path: "Note.md", data: "Old snapshot.\n" };
      modal.open();
      new Button().onClick(() => adapter.write("Note.md", "Old snapshot.\n"));
    },
  };
  const origins = [];
  const hooks = installNativeCapture(vault, View.prototype, {
    snapshot: () => ({ result: Promise.resolve({ value: Buffer.from(disk) }), release() {} }),
    failed: assert.fail,
    submit(entry) { if (!entry.gapOnly) origins.push(entry.origin); return "c-" + Math.random(); },
  }, { runAsyncLinkUpdate: callback => callback([]) }, undefined, { recovery, modalPrototype: Modal.prototype, buttonPrototype: Button.prototype });
  t.after(() => hooks.uninstall());
  const as = (caller, source, event) =>
    new Function("recovery", "click", "event", source + "\n//# sourceURL=" + caller)(recovery, () => click, event);

  // A person opens the history and clicks Restore.
  as("app.js", "recovery.openModal();");
  await as("app.js", "return click()(event);", { isTrusted: true });
  // A plugin clicks the button: the browser marks that click untrusted.
  await as("plugin:evil-agent", "recovery.openModal(); return click()(event);", { isTrusted: false });
  // A plugin calls the callback with a forged event object.
  await as("plugin:evil-agent", "recovery.openModal(); return click()(event);", { isTrusted: true });
  // An untrusted click, even when no plugin frame is visible.
  as("app.js", "recovery.openModal();");
  await as("app.js", "return click()(event);", { isTrusted: false });
  assert.deepEqual(origins, ["local", "external", "external", "external"]);
});

test("a streamed editor base proves which version the editor was displaying", async t => {
  const config = fixture(t);
  fs.writeFileSync(path.join(config.vault, "Note.md"), "Base\n");
  let journal = openJournal(config);
  append(journal, "Base\n", { origin: "editor-save" });
  journal.close();
  const { create } = pluginFixture(config);
  const plugin = create();
  const external = "Base\n" + "a".repeat(65_530) + "📒".repeat(100_000) + "\ud800!\n";
  plugin.showDisappearances = async () => {};
  plugin.onload();
  try {
    await plugin.initialDiskCheck;
    assert.ok(plugin.directory, plugin.lastGap);
    const common = { path: "Note.md", event: "modify", observedMs: Date.now() };
    const preimageCaptureId = plugin.submit({ ...common, origin: "external", gapOnly: true }, external);
    plugin.submit({ ...common, origin: "editor-save", preimageCaptureId }, "Base\n", undefined,
      { editorBase: { text: external } });
  } finally {
    plugin.onunload();
    await plugin.stopped;
  }
  journal = openJournal(config);
  const reader = openReader(journal.directory);
  try {
    const entries = [...reader.entries()];
    assert.deepEqual(entries.map(row => row.origin), ["editor-save", "external", "editor-save"]);
    assert.deepEqual(reader.restore(entries[1].sha256), Buffer.from(external));
    assert.deepEqual(journal.checkDisappearances(), [], "the editor deliberately removed the version it displayed");
  } finally {
    reader.close();
    journal.close();
  }
});

test("a recovery download streams bounded chunks and preserves the exact saved version", { timeout: 10_000 }, async t => {
  const config = fixture(t);
  const bytes = Buffer.from("saved line\n".repeat(140_000));
  const journal = openJournal(config);
  const saved = append(journal, bytes, { origin: "editor-save" });
  append(journal, "different contents\n");
  const finding = journal.checkDisappearances().find(row => row.seq === saved.seq);
  journal.close();
  assert.ok(finding, "the saved bytes must be linked to an alert");
  const { create, window } = pluginFixture(config);
  const plugin = create();
  const link = Promise.withResolvers();
  let download;
  window.URL = {
    createObjectURL(blob) { download = blob; return "blob:test"; },
    revokeObjectURL() {},
  };
  window.document = {
    createElement() { return { click() { link.resolve(this); } }; },
  };
  plugin.showDisappearances = async () => {};
  const finish = plugin.finishRecovery;
  const sizes = [];
  plugin.finishRecovery = function (message) {
    if (message.error) link.reject(new Error(message.error));
    else sizes.push(message.bytes.byteLength);
    finish.call(this, message);
  };
  plugin.onload();
  try {
    await plugin.initialDiskCheck;
    assert.ok(plugin.directory, plugin.lastGap);
    plugin.requestRecovery(finding);
    const result = await link.promise;
    assert.equal(result.download, "Note.md.saved.md");
    assert.ok(sizes.length > 1);
    assert.ok(sizes.every(size => size <= 256 * 1024));
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  } finally {
    plugin.onunload();
    await plugin.stopped;
  }
});

function fakeWorkerTimers(window) {
  const timers = new Map();
  let nextId = 0;
  let now = 0;
  window.setTimeout = (callback, delay) => {
    timers.set(++nextId, { callback, at: now + delay });
    return nextId;
  };
  window.clearTimeout = id => timers.delete(id);
  const next = () => [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
  const fire = () => {
    const [id, timer] = next();
    timers.delete(id);
    const elapsed = timer.at - now;
    now = timer.at;
    timer.callback();
    return elapsed;
  };
  return {
    delays: () => [...timers.values()].map(timer => timer.at - now),
    fire,
    advance(ms) {
      const target = now + ms;
      while (next()?.[1].at <= target) fire();
      now = target;
    },
  };
}

test("accepted upload blocks keep a slow capture and the following save alive until COMMIT", { timeout: 15_000 }, async t => {
  const config = fixture(t);
  const progress = new EventEmitter();
  let generations = 0;
  const { create, window } = pluginFixture(config, startWorker => (owner, config, notify, exit) => {
    generations++;
    return startWorker(owner, config, message => {
      if (message.type !== "append-chunk-received") return notify(message);
      window.setTimeout(() => notify(message), 125);
      progress.emit("held");
    }, exit);
  });
  const timers = fakeWorkerTimers(window);
  const plugin = create();
  const held = on(progress, "held");
  const receipts = [];
  plugin.onload();
  try {
    await plugin.initialDiskCheck;
    assert.ok(plugin.directory, plugin.lastGap);
    const reader = openReader(plugin.directory);
    try {
      const done = Promise.withResolvers();
      plugin.receipts.addEventListener("durable", ({ detail: { entry } }) => {
        receipts.push([entry, [...reader.entries({ path: entry.path })].map(row => row.seq)]);
        if (receipts.length === 2) done.resolve();
      });
      const big = Buffer.alloc(32 * 1024 * 1024, 97);
      for (const [path, value] of [["Big.md", big], ["Tiny.md", "Following save"]]) {
        plugin.submit({ path, event: "modify", origin: "editor-save", observedMs: start }, value);
      }
      for (let elapsed = 0; elapsed < 16_000; elapsed += 125) {
        await held.next();
        timers.advance(125);
        assert.equal(generations, 1, "one valid block at a time keeps the first connection alive");
        assert.equal(plugin.gapActive, false);
      }
      await done.promise;
      assert.deepEqual(receipts.map(([entry, visible]) => [entry.path, visible]),
        [["Big.md", [receipts[0][0].seq]], ["Tiny.md", [receipts[1][0].seq]]]);
      assert.deepEqual(reader.restore(receipts[0][0].sha256), big);
      assert.equal(reader.restore(receipts[1][0].sha256).toString(), "Following save");
      assert.equal(plugin.unconfirmedLosses, 0);
    } finally { reader.close(); }
  } finally { await held.return(); plugin.onunload(); await plugin.stopped; }
});

test("an exhausted durable-receipt retry skips only the stalled capture", { timeout: 15_000 }, async t => {
  const stalled = new EventEmitter();
  const config = fixture(t);
  const { create, window } = pluginFixture(config, startWorker => (...args) => {
    const worker = startWorker(...args);
    return { ...worker, post(request) {
      if (request.type === "append" && request.input.path === "Stalled.md") stalled.emit("blocked");
      else worker.post(request);
    } };
  });
  const timers = fakeWorkerTimers(window);
  const plugin = create();
  const attempts = on(stalled, "blocked");
  plugin.onload();
  try {
    const received = once(plugin.receipts, "durable");
    for (const path of ["Stalled.md", "Following.md"]) {
      plugin.submit({ path, event: "modify", origin: "editor-save", observedMs: start }, path);
    }
    for (let i = 0; i < 6; i++) {
      await attempts.next();
      timers.advance(15_000);
      if (timers.delays().length) timers.fire();
    }
    assert.equal(plugin.unconfirmedLosses, 1);
    assert.match(plugin.lastLoss, /Stalled.md/);
    assert.doesNotMatch(plugin.lastLoss, /Following.md/);
    const [{ detail: { entry } }] = await received;
    assert.equal(entry.path, "Following.md");
    const reader = openReader(plugin.directory);
    try { assert.deepEqual([...reader.entries()], [entry]); }
    finally { reader.close(); }
  } finally { await attempts.return(); plugin.onunload(); await plugin.stopped; }
});

test("a missing durable receipt restarts the worker and replays its exact bytes and captures during backoff", async t => {
  const config = fixture(t);
  const committed = new EventEmitter();
  let generation = 0;
  const { create, window } = pluginFixture(config, startWorker => (owner, config, notify, exit) => {
    const first = ++generation === 1;
    return startWorker(owner, config, message => {
      if (first && message.type === "receipt") committed.emit("receipt", message);
      else notify(message);
    }, exit);
  });
  const timers = fakeWorkerTimers(window);
  const plugin = create();
  const timeout = AbortSignal.timeout(10_000);
  // The unref'ed worker and abort signal do not keep the unit process alive.
  // This watchdog bounds its lifetime while completion comes from receipts.
  const keepAlive = setTimeout(() => {}, 10_000);
  const submit = (path, bytes) =>
    plugin.submit({ path, event: "modify", origin: "editor-save", observedMs: Date.now() }, bytes);
  const original = Buffer.alloc(768 * 1024 + 1, Buffer.from([0xef, 0x0d, 0xff]));
  const duringOutage = Buffer.from("captured during backoff");
  plugin.onload();
  try {
    const missing = once(committed, "receipt", { signal: timeout });
    submit("Original.md", original);
    const [before] = await missing;
    const directory = plugin.directory;
    const [deadline] = timers.delays();
    assert.ok(deadline >= 5_000 && deadline <= 30_000, "a missing receipt must have a bounded deadline");
    timers.fire();
    assert.equal(plugin.indicator.text, "Save journal: capture gap");
    assert.match(plugin.notice?.noticeEl?.textContent ?? "", /did not confirm Original.md/);
    assert.match(plugin.indicator.title, /outage began at \d{4}-\d{2}-\d{2}/);

    submit("Backoff.md", plugin.stageSnapshot(async reserve => {
      reserve(duringOutage.length);
      return duringOutage;
    }));
    const replayed = [];
    const received = new Promise((resolve, reject) => {
      timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
      plugin.receipts.addEventListener("durable", ({ detail }) => {
        replayed.push(detail.entry);
        if (replayed.length === 2) resolve();
      });
    });
    timers.fire();
    await received;
    assert.deepEqual(replayed.map(entry => entry.path), ["Original.md", "Backoff.md"]);
    assert.equal(replayed[0].seq, before.entry.seq, "replay must acknowledge the original COMMIT");
    const reader = openReader(directory);
    try {
      assert.deepEqual([...reader.entries()].map(entry => entry.seq), replayed.map(entry => entry.seq));
      assert.deepEqual(reader.restore(replayed[0].sha256), original);
      assert.deepEqual(reader.restore(replayed[1].sha256), duringOutage);
    } finally { reader.close(); }
    assert.equal(plugin.unconfirmedLosses, 0);
    assert.match(plugin.indicator.title, /Worker outage: .+ to /);
  } finally {
    try {
      // The unit clock only advances when we choose it to.
      plugin.onunload();
      if (plugin.worker && !plugin.directory) plugin.worker.terminate();
      await plugin.stopped;
    } finally { clearTimeout(keepAlive); }
  }
});

test("bounded restart failure counts discarded captures and names their paths in the visible notice", async t => {
  const { create, window } = pluginFixture(fixture(t), () => { throw new Error("Cannot start worker"); });
  const timers = fakeWorkerTimers(window);
  const plugin = create();
  const submit = path => plugin.submit({ path, event: "modify", origin: "external", observedMs: Date.now() }, "bytes");
  const failures = new EventEmitter();
  const stopped = plugin.workerStopped;
  plugin.workerStopped = function (...args) {
    stopped.apply(this, args);
    failures.emit("failed");
  };
  const failed = once(failures, "failed");
  plugin.onload();
  try {
    await failed;
    const notice = plugin.notice;
    submit("Queued.md");
    for (const delay of [500, 1000, 2000, 4000, 8000]) {
      const retried = once(failures, "failed");
      assert.equal(timers.fire(), delay);
      await retried;
    }
    assert.deepEqual(timers.delays(), []);
    assert.equal(plugin.notice, notice, "failed retries update one failure episode");
    assert.match(notice.noticeEl.textContent, /discarded: 1.*restart limit reached.*Queued.md/i);
    assert.equal(plugin.pending.size, 0);
    notice.hide();
    submit("Offline.md");
    assert.ok(plugin.notice.noticeEl.isConnected);
    assert.match(plugin.notice.noticeEl.textContent, /discarded: 2.*Offline.md/i);
  } finally { plugin.onunload(); }
});

test("only attributed CodeMirror document changes attest the displayed version on save", async t => {
  const { installNativeCapture } = require("../capture.cjs");
  const config = fixture(t);
  const receipts = [];
  const adapter = {
    files: { "Note.md": { type: "file" } },
    fsPromises: { async writeFile() {} },
    getBasePath: () => config.vault,
    getFullPath: name => path.join(config.vault, name),
    write(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); },
  };
  const vault = { adapter, modify: (file, data) => adapter.write(file.path, data) };
  class EditorView {
    update(transactions) { this.text = transactions.at(-1).text; }
    dispatch(transaction) { this.update([transaction]); }
  }
  class View {
    app = { vault };
    file = { path: "Note.md" };
    editor = { cm: new EditorView() };
    setViewData(text) { this.editor.cm.text = text; }
    getViewData() { return this.editor.cm.text; }
    save() { return vault.modify(this.file, this.getViewData()); }
  }
  const hooks = installNativeCapture(vault, View.prototype, {
    snapshot: () => ({ result: Promise.resolve({ value: null }), release() {} }),
    failed: assert.fail,
    submit: (entry, bytes, _native, evidence) => {
      if (entry.event === "modify") receipts.push([entry, bytes, evidence?.editorBase?.text]);
    },
  });
  try {
    for (const userEvent of [undefined, "input.type"]) {
      const view = new View();
      view.setViewData("A\nB\n");
      view.editor.cm.dispatch({ docChanged: true, text: "B\nA\n",
        isUserEvent: event => userEvent?.startsWith(event) ?? false });
      await view.save();
    }
  } finally { hooks.uninstall(); }
  assert.deepEqual(receipts.map(([entry, bytes, displayed]) =>
    [entry.origin, Boolean(entry.unattestedEditor), bytes, displayed]), [
    ["editor-save", true, "B\nA\n", undefined],
    ["editor-save", false, "B\nA\n", "A\nB\n"],
  ]);
});

test("file actions require matching file-manager, adapter and Vault events", async () => {
  const { installNativeCapture, observeVault } = require("../capture.cjs");
  const events = new EventEmitter();
  class File {
    constructor(path) { this.path = path; }
  }
  class View {
    save() {}
    getViewData() {}
  }
  const adapter = {
    files: {},
    fsPromises: { writeFile() {} },
    getBasePath: () => os.tmpdir(),
    getFullPath: name => path.join(os.tmpdir(), name),
    write() {},
    async rename(source, destination, file) {
      await Promise.resolve();
      file.path = destination;
      events.emit("rename", new File(destination), source);
      events.emit("rename", file, "Unrelated.md");
      file.path = "Unrelated.md";
      events.emit("rename", file, source);
      file.path = destination;
      events.emit("rename", file, source);
    },
    async trashLocal(name, file) {
      await Promise.resolve();
      events.emit("delete", new File(name));
      events.emit("delete", file);
    },
  };
  const vault = { adapter, modify() {}, on: events.on.bind(events) };
  const fileManager = {
    renameFile(file, destination, actual = destination) {
      return adapter.rename(file.path, actual, file);
    },
    trashFile(file, actual = file.path) {
      return adapter.trashLocal(actual, file);
    },
  };
  const rows = [];
  const capture = {
    snapshot: () => ({ result: Promise.resolve({ value: null }), release() {} }),
    submit: entry => { if (!entry.gapOnly) rows.push([entry.event, entry.path, entry.origin]); },
    failed: assert.fail,
  };
  const native = installNativeCapture(vault, View.prototype, capture, fileManager);
  observeVault(vault, File, capture, native);
  const local = new File("Local.md");
  try {
    await fileManager.renameFile(local, "Folder/Local.md");
    await fileManager.trashFile(local);
    await fileManager.renameFile(new File("Wrong.md"), "Expected.md", "Actual.md");
    await fileManager.trashFile(new File("Expected.md"), "Other.md");
    await adapter.rename("Sync.md", "Incoming.md", new File("Sync.md"));
    await adapter.trashLocal("Incoming.md", new File("Incoming.md"));
  } finally {
    native.uninstall();
  }
  assert.deepEqual(rows, [
    ["rename", "Folder/Local.md", "external"],
    ["rename", "Folder/Local.md", "external"],
    ["rename", "Unrelated.md", "external"],
    ["rename", "Folder/Local.md", "editor-save"],
    ["delete", "Folder/Local.md", "external"],
    ["delete", "Folder/Local.md", "editor-save"],
    ["rename", "Actual.md", "external"],
    ["rename", "Actual.md", "external"],
    ["rename", "Unrelated.md", "external"],
    ["rename", "Actual.md", "external"],
    ["delete", "Other.md", "external"],
    ["delete", "Expected.md", "external"],
    ["rename", "Incoming.md", "external"],
    ["rename", "Incoming.md", "external"],
    ["rename", "Unrelated.md", "external"],
    ["rename", "Incoming.md", "external"],
    ["delete", "Incoming.md", "external"],
    ["delete", "Incoming.md", "external"],
  ]);
});

test("a folder deletion reads siblings and new children after one child moves during a snapshot", async t => {
  const { installNativeCapture, observeVault } = require("../capture.cjs");
  const config = fixture(t);
  const events = new EventEmitter();
  class File { constructor(path) { this.path = path; } }
  class View { save() {} getViewData() {} }
  const a = new File("Folder/A.md");
  const b = new File("Folder/B.md");
  const c = new File("Folder/C.md");
  const folder = { path: "Folder", children: [a, b] };
  const full = name => path.join(config.vault, name);
  fs.mkdirSync(full(folder.path));
  fs.writeFileSync(full(a.path), "A");
  fs.writeFileSync(full(b.path), "Current B");
  const adapter = {
    files: { Folder: { type: "folder" } }, fsPromises: { writeFile() {} }, write() {},
    getBasePath: () => config.vault, getFullPath: full,
    trashLocal() {
      fs.rmSync(full(folder.path), { recursive: true });
      for (const file of folder.children) events.emit("delete", file);
    },
  };
  const vault = { adapter, modify() {}, on: events.on.bind(events) };
  const manager = { trashFile: item => adapter.trashLocal(item.path) };
  const journal = openJournal(config);
  const reader = openReader(journal.directory);
  const saved = append(journal, "Old B", { path: b.path, origin: "editor-save" });
  const deletion = [];
  let first = true;
  const capture = {
    snapshot(read) {
      const move = first;
      first = false;
      const result = read(() => {}).then(value => {
        if (move) {
          fs.renameSync(full(a.path), full("A.md"));
          a.path = "A.md";
          folder.children.shift();
          fs.writeFileSync(full(c.path), "New child C");
          folder.children.push(c);
        }
        return { value };
      });
      return { result, release() {} };
    },
    submit(entry, staged) {
      if (staged) staged.consumed = true;
      deletion.push((staged?.result ?? Promise.resolve({ value: null })).then(({ value }) =>
        append(journal, value, entry)));
    },
    failed: assert.fail,
  };
  const native = installNativeCapture(vault, View.prototype, capture, manager);
  observeVault(vault, File, capture, native);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await manager.trashFile(folder);
    const receipts = await Promise.all(deletion);
    assert.deepEqual(receipts.map(row => [row.path, row.previousSha256, row.contentSource, reader.restore(row.sha256)]), [
      [b.path, saved.sha256, "captured", Buffer.from("Current B")],
      [c.path, null, "captured", Buffer.from("New child C")],
    ]);
    assert.equal(fs.readFileSync(full(a.path), "utf8"), "A");
  } finally { native.uninstall(); reader.close(); journal.close(); }
});

test("stalled preimages yield native saves, renames and folder deletes within one fixed budget", async t => {
  const { installNativeCapture } = require("../capture.cjs");
  const config = fixture(t);
  const started = [];
  const writes = [];
  const receipts = [];
  const warnings = [];
  const waits = [];
  let clock = 0;
  t.mock.method(require("node:perf_hooks").performance, "now", () => clock);
  let entered;
  const adapter = {
    files: { "Note.md": { type: "file" }, Folder: { type: "folder" },
      "Folder/A.md": { type: "file" }, "Folder/B.md": { type: "file" } },
    fsPromises: { async writeFile() { writes.push("save"); } },
    getBasePath: () => config.vault,
    getFullPath: name => path.join(config.vault, name),
    write(name, text) { return this.queue(() => this.fsPromises.writeFile(this.getFullPath(name), text)); },
    rename() { return this.queue(() => { writes.push("rename"); }); },
    rmdir() { return this.queue(() => { writes.push("delete"); }); },
    queue(fn) { return Promise.resolve().then(fn); },
  };
  const vault = { adapter, modify: (file, data) => adapter.write(file.path, data),
    getAbstractFileByPath: () => ({ children: [{ path: "Folder/A.md" }, { path: "Folder/B.md" }] }),
  };
  const file = { path: "Note.md" };
  class View {
    app = { vault };
    file = file;
    getViewData() { return "New editor bytes"; }
    save() { return vault.modify(file, this.getViewData()); }
  }
  const manager = { renameFile: (file, destination) => adapter.rename(file.path, destination) };
  const capture = {
    snapshot() {
      const read = Promise.withResolvers();
      const stage = { result: read.promise, release: t.mock.fn(), complete: read.resolve };
      started.push(stage);
      entered();
      return stage;
    },
    submit: (entry, bytes, _native, { latePreimage } = {}) => {
      receipts.push([entry, bytes, latePreimage]);
      if (latePreimage) void latePreimage.result.then(latePreimage.release);
    },
    failed: message => warnings.push(message),
    nativeWait: (elapsed, budget) => waits.push({ elapsed, budget }),
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hooks = installNativeCapture(vault, View.prototype, capture, manager);
  try {
    for (const [index, run] of [
      () => new View().save(),
      () => manager.renameFile(file, "Renamed.md"),
      () => adapter.rmdir("Folder"),
    ].entries()) {
      const began = new Promise(resolve => { entered = resolve; });
      const operation = run();
      await began;
      clock += 99;
      t.mock.timers.tick(99);
      assert.equal(writes.length, index);
      clock += index === 0 ? 55 : 1;
      t.mock.timers.tick(1);
      await operation;
      assert.equal(writes.length, index + 1);
      assert.equal(started[index].release.mock.callCount(), Number(index > 0));
      started[index].complete({ value: Buffer.from("Late preimage") });
      if (index === 0) {
        assert.equal((await receipts[0][2].result).bytes, undefined, "a read with no pre-write proof cannot be used");
      }
      assert.equal(started[index].release.mock.callCount(), 1);
    }
    assert.deepEqual(writes, ["save", "rename", "delete"]);
    assert.deepEqual(waits, [{ elapsed: 154, budget: 100 }], "diagnostics retain the actual wait after a delayed renderer turn");
    assert.equal(warnings.length, 2, "the native save reports its gap with the durable capture");
    assert.deepEqual(receipts.map(([entry, bytes]) => [entry.origin, entry.preimageUnknown, bytes]),
      [["editor-save", true, "New editor bytes"]]);
    assert.equal(started.length, 3, "the folder did not get a fresh deadline for its second note");
  } finally { hooks.uninstall(); }
});

test("an unknown preimage is recorded with its successful save and remains actionable after restart", t => {
  const config = fixture(t);
  let journal = openJournal(config);
  try {
    const earlier = append(journal, "Earlier journal copy\n", { origin: "editor-save" });
    // The external bytes were on disk but the stalled read could not verify them.
    const save = { origin: "editor-save", path: earlier.path, preimageUnknown: true, captureId: "restart:1" };
    const latest = append(journal, "New editor text\n", save);
    assert.equal(latest.previousSha256, null);
    assert.equal(append(journal, "New editor text\n", save).seq, latest.seq);
    const alert = journal.checkDisappearances()[0];
    assert.equal(alert.reasonCode, "preimage-unknown");
    assert.equal(alert.path, earlier.path);
    assert.equal(alert.sha256, null);
    journal.markNotified([alert]);
    journal.close();
    journal = openJournal(config);
    assert.deepEqual(journal.openDisappearances().map(f => f.reasonCode), ["preimage-unknown"]);
    assert.equal(journal.restoreDisappearance(alert.seq, alert.triggerSeq), null);
    const reader = openReader(journal.directory);
    try { assert.deepEqual(reader.restore(latest.sha256), Buffer.from("New editor text\n")); }
    finally { reader.close(); }

    append(journal, "External overwrite\n", { path: earlier.path });
    assert.ok(journal.checkDisappearances().some(f => f.seq === latest.seq && !f.reasonCode));
    journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
    assert.equal(journal.closedDisappearances()[0].reasonCode, "preimage-unknown");
    assert.ok(journal.openDisappearances().every(f => !f.reasonCode));
  } finally { journal.close(); }
});

test("late proof uses the prior head and handling visible incidents leaves later ones open", t => {
  const { open } = disappearanceFixture(t);
  const journal = open();
  const path = "Note.md";
  const editor = { path, origin: "editor-save" };
  const initial = append(journal, "A", { ...editor, captureId: "native:A" });
  const uncertain = { ...editor, preimageUnknown: true };
  const confirmed = append(journal, "B", { ...uncertain, preimageEvidence: { bytes: Buffer.from("A") } });
  assert.equal(confirmed.previousSha256, initial.sha256);
  const reconciled = append(journal, "C", { ...uncertain, preimageEvidence: { verifiedSha256: confirmed.sha256 } });
  assert.equal(reconciled.previousSha256, confirmed.sha256);
  const native = append(journal, "D", { ...editor, captureId: "native:D" });
  const next = append(journal, "E", { ...uncertain, preimageEvidence: { captureId: "native:D" } });
  assert.equal(next.previousSha256, native.sha256);
  assert.deepEqual(journal.openDisappearances(), []);

  const unknown = append(journal, "F", { ...uncertain, preimageEvidence: {
    bytes: Buffer.from("external"), verifiedSha256: next.sha256,
  } });
  assert.equal(unknown.previousSha256, null);
  const repeated = append(journal, "G", { ...uncertain, preimageEvidence: { captureId: "native:D" } });
  assert.equal(repeated.previousSha256, null);
  assert.deepEqual(journal.openDisappearances().map(finding => finding.seq), [unknown.seq, repeated.seq]);
  const displayed = journal.checkDisappearances();
  assert.deepEqual(displayed.map(finding => finding.seq), [unknown.seq, repeated.seq]);
  journal.markNotified(displayed);
  const reader = openReader(journal.directory);
  try { assert.equal(reader.restore(require("../paths.cjs").sha256(Buffer.from("external"))), null); }
  finally { reader.close(); }

  const later = append(journal, "H", { ...uncertain, captureId: "native:H" });
  assert.equal(append(journal, "H", { ...uncertain, captureId: "native:H" }).seq, later.seq);
  assert.deepEqual(journal.checkDisappearances().map(finding => finding.seq), [later.seq]);
  journal.resolveDisappearances(displayed, "ignored");
  assert.deepEqual(journal.openDisappearances().map(finding => finding.seq), [later.seq]);
  assert.deepEqual(journal.closedDisappearances().map(finding => finding.seq).sort((a, b) => a - b),
    [unknown.seq, repeated.seq]);
});

test("an intercepted overwrite reports the external preimage and its exact bytes after restart", t => {
  const { open, save, put, read } = disappearanceFixture(t);
  let journal = open();
  const initial = save(journal, "Known line\n");
  const preimage = put(journal, "Known line\nExternal line\n", {
    gapOnly: true, captureId: "native:before",
  });
  const ending = put(journal, "Known line\n", {
    preimageCaptureId: "native:before", captureId: "native:after",
  });
  assert.equal(ending.previousSha256, preimage.sha256);
  assert.equal(journal.openDisappearances().length, 0);
  journal.close();
  journal = open();
  const [finding, ...other] = journal.checkDisappearances();
  assert.deepEqual(other, []);
  assert.equal(finding.seq, preimage.seq);
  assert.equal(finding.triggerSeq, ending.seq);
  assert.equal(finding.actorId, "unknown");
  assert.notEqual(finding.seq, initial.seq);
  assert.deepEqual(finding.details.missing, ["External line"]);
  assert.deepEqual(read(journal.directory).restore(finding.sha256), Buffer.from("Known line\nExternal line\n"));
});

test("post-write echo and late reads cannot hide an unknown external preimage", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const initial = save(journal, "A\n");
  const uncertain = put(journal, "A\n", { preimageUnknown: true, preimageEvidence: { bytes: Buffer.from("B\n") } });
  assert.equal(uncertain.previousSha256, null);
  const verified = put(journal, "C\n", { preimageUnknown: true, preimageEvidence: { verifiedSha256: initial.sha256 } });
  assert.equal(verified.previousSha256, initial.sha256);
  assert.deepEqual(journal.openDisappearances().map(f => [f.seq, f.actorId]), [[uncertain.seq, "unknown"]]);
});

test("the first write does not turn an existing unjournaled file into an external contribution", t => {
  const { open, put } = disappearanceFixture(t);
  const journal = open();
  for (const origin of ["editor-save", "external", "local"]) {
    const path = origin + ".md";
    const before = "before:" + origin;
    assert.equal(put(journal, "One\nTwo\n", { path, gapOnly: true, captureId: before }), null);
    const first = put(journal, "One\n", { path, origin, preimageCaptureId: before });
    assert.equal(first.previousSha256, null);
  }
  const late = put(journal, "One\n", { path: "Slow first Sync write.md", preimageUnknown: true,
    preimageEvidence: { bytes: Buffer.from("One\nTwo\n") } });
  assert.equal(late.previousSha256, null);
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.deepEqual(journal.openDisappearances(), []);
});

test("an intercepted write reports an already journaled external contribution unless the editor displayed it", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  for (const [label, origin, displayed] of [["console", "external", false], ["plugin", "local", false],
    ["stale editor", "editor-save", false], ["reloaded editor", "editor-save", true]]) {
    const path = label + ".md";
    const before = "before:" + label;
    save(journal, "One\n", { path });
    const outside = put(journal, "One\nFrom outside\n", { path });
    assert.equal(put(journal, "One\nFrom outside\n", { path, gapOnly: true, captureId: before }), null);
    const replaced = put(journal, "One\n", { path, origin, preimageCaptureId: before,
      editorBaseSha256: displayed ? outside.sha256 : undefined });
    const found = journal.checkDisappearances().filter(f => f.path === path);
    assert.deepEqual(found.map(f => [f.seq, f.triggerSeq, f.details.missing]),
      displayed ? [] : [[outside.seq, replaced.seq, ["From outside"]]]);
  }
});

test("external contributions survive a rename and a plugin metadata edit in the history", t => {
  const { open, put, save, read } = disappearanceFixture(t);
  let journal = open();
  const a = "Heading\n";
  const b = a + "External line\n";
  const c = b + "Second external line\n";
  save(journal, a, { path: "Old.md" });
  const first = put(journal, b, { path: "Old.md", skipIfSame: true });
  save(journal, b, { path: "New.md", fromPath: "Old.md", event: "rename" });
  const second = put(journal, c, { path: "New.md", skipIfSame: true });
  put(journal, c + "Date metadata\n", { path: "New.md", origin: "local", preimageCaptureId: "deduped-c" });
  assert.deepEqual(journal.checkDisappearances(), [], "an addition after a rename leaves all contributions present");
  put(journal, a + "Date metadata\n", { path: "New.md", origin: "editor-save",
    editorBaseSha256: sha256(Buffer.from(a)), preimageCaptureId: "deduped-current" });
  journal.close();
  journal = open();
  const found = journal.checkDisappearances();
  assert.deepEqual(found.map(f => [f.path, f.seq, f.details.missing]).sort((a, b) => a[1] - b[1]),
    [["New.md", first.seq, ["External line"]], ["New.md", second.seq, ["Second external line"]]]);
  assert.deepEqual(read(journal.directory).restore(first.sha256), Buffer.from(b));
});

test("an additive external write after an editor rename leaves the rename intact", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const text = "Heading\nRetained line\n";
  save(journal, text, { path: "Old.md" });
  save(journal, text, { path: "Moved.md", fromPath: "Old.md", event: "rename" });
  put(journal, text + "Added externally\n", { path: "Moved.md", skipIfSame: true });
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("a paired preimage adds no alert for a surviving external contribution", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  save(journal, "A\n");
  put(journal, "A\nB\n", { gapOnly: true, captureId: "before" });
  put(journal, "B\n", { origin: "local", preimageCaptureId: "before" });
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.equal(put(journal, "B\n", { gapOnly: true, captureId: "already-known" }), null);
  put(journal, "C\nB\n", { origin: "local", preimageCaptureId: "already-known" });
  assert.deepEqual(journal.checkDisappearances(), []);
});

function disappearanceFixture(t) {
  let journal;
  let reader;
  t.after(() => { reader?.close(); journal?.close(); });
  const config = fixture(t);
  let clock = start;
  const open = () => journal = openJournal({ ...config, now: () => clock, monotonicNow: () => clock - start });
  const put = (journal, content, options = {}) => append(journal, content, { observedMs: ++clock, ...options });
  const save = (journal, content, options = {}) => put(journal, content, { origin: "editor-save", ...options });
  return { open, put, save, config, read: dir => reader = openReader(dir), advance: ms => { clock += ms; } };
}

test("a Sync overwrite reports each lost save, even when both were in one note", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "heading\nline\nline\n");
  assert.deepEqual(journal.checkDisappearances(), []);
  const a = save(journal, "heading\nline\nnew\n");
  const b = save(journal, "heading\nline\nnew\nanother\n");

  put(journal, "heading\nline\nnew\nanother\nmerged by Sync\n");
  assert.deepEqual(journal.checkDisappearances(), [], "an exact version can disappear while all its effects survive");
  const overwrite = put(journal, "heading\nline\nline\nSync\n");
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => [f.seq, f.details.missing, f.details.revived]), [
    [a.seq, ["new"], ["line"]],
    [b.seq, ["another"], []],
  ]);
  assert.ok(findings.every(f => f.triggerSeq === overwrite.seq && f.headSha256 === overwrite.sha256));
  assert.deepEqual(journal.restoreDisappearance(a.seq), Buffer.from("heading\nline\nnew\n"));
});

// Alters the stored bytes of a version at the same length, through a separate connection.
function corruptSameLength(directory, digest) {
  const db = new DatabaseSync(path.join(directory, DB_NAME));
  try {
    const bytes = Buffer.from(db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?").get(digest).bytes);
    bytes[0] ^= 1;
    db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(bytes, digest);
  } finally { db.close(); }
}

test("a kept version whose bytes fail their SHA-256 check is never returned and keeps a lasting alert", t => {
  const { open, put, save } = disappearanceFixture(t);
  let journal = open();
  const saved = save(journal, "Base\nSaved line\n");
  put(journal, "Base\n");
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [saved.seq]);
  assert.deepEqual(journal.restoreDisappearance(saved.seq), Buffer.from("Base\nSaved line\n"));
  corruptSameLength(journal.directory, saved.sha256);
  rebaseline();
  assert.throws(() => journal.restoreDisappearance(saved.seq), /failed its SHA-256 check/);
  const integrity = () => journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity");
  assert.deepEqual(integrity().map(f => [f.kind, f.seq, f.path, f.sha256, f.reason]),
    [["verification-impossible", saved.seq, "Note.md", saved.sha256, "Journal blob failed its SHA-256 check"]]);
  // The next check announces it like any new alert.
  assert.deepEqual(journal.checkDisappearances().filter(f => f.reasonCode === "blob-integrity").map(f => f.seq), [saved.seq]);
  journal.close();
  journal = open();
  // It outlives a restart, a second refusal adds no copy, and the bytes are still refused.
  assert.throws(() => journal.restoreDisappearance(saved.seq), /failed its SHA-256 check/);
  assert.deepEqual(integrity().map(f => f.seq), [saved.seq]);
});

test("a recovery download of altered bytes is refused and announces the integrity alert", async t => {
  const config = fixture(t);
  let journal = openJournal(config);
  const saved = append(journal, "Base\nSaved line\n", { origin: "editor-save", observedMs: start - 2 });
  append(journal, "Base\n", { observedMs: start - 1 });
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [saved.seq]);
  fs.writeFileSync(path.join(config.vault, "Note.md"), "Base\n");
  const directory = journal.directory;
  journal.close();
  corruptSameLength(directory, saved.sha256);
  rebaseline();
  // The worker's own oracle cannot be told by rebaseline(): it is given the corrupted digest.
  const worker = new Worker(path.join(__dirname, "../worker.cjs"),
    { workerData: config, env: { ...process.env, SAVE_JOURNAL_ORACLE_DECLARED_BLOBS: saved.sha256 } });
  try {
    let refused = false;
    for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
      if (message.type === "ready") worker.postMessage({ type: "restore-disappearance", id: "r1", seq: saved.seq });
      if (message.type === "restored-disappearance") {
        assert.equal(message.bytes, undefined);
        assert.match(message.error, /failed its SHA-256 check/);
        refused = true;
      }
      if (message.type === "disappearances" && message.findings.some(f => f.reasonCode === "blob-integrity")) {
        assert.ok(refused);
        assert.deepEqual(message.findings.filter(f => f.reasonCode === "blob-integrity").map(f => [f.seq, f.path]),
          [[saved.seq, "Note.md"]]);
        return;
      }
    }
  } finally { await worker.terminate(); }
});

test("one author's ordinary editing and intentional removal leaves no false alert", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "heading\n");
  journal.checkDisappearances();
  for (const step of ["first\n", "second\n", "second\nthird\n", "third\n", ""]) {
    save(journal, "heading\n" + step);
    assert.deepEqual(journal.checkDisappearances(), []);
  }
  put(journal, "heading\n");
  assert.deepEqual(journal.checkDisappearances(), [], "a watcher echo does not turn local deletions into disappearances");
  // A later merge can keep the author's deliberate edit and add an unrelated line.
  const final = save(journal, "heading\nfinal\n");
  put(journal, "heading\nfinal\nother\n");
  assert.deepEqual(journal.checkDisappearances(), []);
  save(journal, "heading\nfinal\nother\n", { event: "delete" });
  put(journal, null, { event: "delete" });
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.equal(journal.restoreDisappearance(final.seq), null);
});

test("an external deletion is reported, and a later save cannot pardon an earlier overwrite", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "heading\n");
  const first = save(journal, "heading\nmore\n");
  const gone = put(journal, null, { event: "delete" });
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.headSha256, f.triggerSeq]),
    [[first.seq, null, gone.seq]]);
  journal.markNotified([first.seq]);

  put(journal, "heading\n", { event: "create" });
  const second = save(journal, "heading\nnew\n");
  const replacement = put(journal, "heading\nexternal\n");
  // Model recovery after the external write was journaled but before its check.
  save(journal, "heading\nnew\nlocal again\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.triggerSeq]), [[second.seq, replacement.seq]]);
});

test("a later intentional edit leaves the other effects of the same save eligible for an alert", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "Heading\n");
  const first = save(journal, "Heading\nA\nB\n");
  save(journal, "Heading\nA\nC\n");
  put(journal, "Heading\nC\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.missing, f.details.revived]),
    [[first.seq, ["A"], []]]);
  const replacement = save(journal, "Heading\nD\n");
  put(journal, null, { event: "delete" });
  assert.deepEqual(journal.checkDisappearances().filter(f => f.headSha256 === null)
    .map(f => [f.seq, f.details.missing]), [[replacement.seq, ["D"]]]);
});

test("attributed moves carry a recognized save through multiple names", t => {
  const { open, put, save } = disappearanceFixture(t);
  let journal = open();
  const saved = save(journal, "Heading\nKept line\n", { path: "Old.md" });
  put(journal, "Heading\nKept line\n", { path: "Middle.md", fromPath: "Old.md", event: "rename", origin: "local" });
  put(journal, "Heading\nKept line\n", { path: "New.md", fromPath: "Middle.md", event: "rename", origin: "local" });
  put(journal, "Unrecognized note\n", { path: "Unsaved.md" });
  put(journal, "Unrecognized note\n", { path: "Other.md", fromPath: "Unsaved.md", event: "rename", origin: "local" });
  journal.close();
  journal = open();
  assert.ok(journal.watchedPaths().has("New.md"));
  assert.ok(!journal.watchedPaths().has("Other.md"));
  assert.deepEqual(journal.checkDisappearances(), []);
  put(journal, "Heading\n", { path: "New.md" });
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.path, f.details.missing]),
    [[saved.seq, "New.md", ["Kept line"]]]);
});

test("a different author on the same device cannot excuse an intentional-looking removal", t => {
  let journal;
  t.after(() => journal?.close());
  const config = fixture(t);
  const open = actorId => openJournal({
    ...config, now: () => start, settings: { retentionDays: 30, maxBytes: 512 * 1024, actorId },
  });
  journal = open("first");
  const original = append(journal, "heading\noriginal\n", { origin: "editor-save" });
  journal.close();
  journal = open("second");
  append(journal, "heading\n", { origin: "editor-save", observedMs: start + 1 });
  append(journal, "heading\nmerged\n", { observedMs: start + 2 });
  const findings = journal.checkDisappearances();
  assert.ok(findings.some(f => f.seq === original.seq && f.actorId === "first"));
});

test("a resurrected local deletion and a resurrected rename source both get evidence", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const text = "heading\n";
  const deleted = save(journal, text, { event: "delete", path: "Deleted.md" });
  put(journal, text, { event: "create", path: "Deleted.md" });
  const renamed = save(journal, text, { event: "rename", path: "New.md", fromPath: "Old.md" });
  put(journal, text, { event: "create", path: "Old.md" });
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => [f.seq, f.path, f.fromPath, f.details.sourcePresent]), [
    [deleted.seq, "Deleted.md", null, false],
    [renamed.seq, "New.md", "Old.md", true],
  ]);
  assert.equal(findings[1].headSha256, renamed.sha256, "the destination can still have exact bytes");
});

test("notification evidence survives interruption, deduplicates replay and follows retention", awaitingRelease(t => {
  const { open, put, save, advance, read } = disappearanceFixture(t);
  let journal = open();
  const original = save(journal, "heading\noriginal\n");
  put(journal, "heading\nSync\n", { captureId: "sync" });
  const directory = journal.directory;
  journal.close();
  journal = open();
  const [unannounced] = journal.checkDisappearances();
  const reader = read(directory);
  assert.deepEqual([...reader.disappearances()], [{ ...unannounced, notifiedAt: null }]);
  assert.equal(unannounced.seq, original.seq);
  journal.markNotified([original.seq]);
  const [announced] = reader.disappearances({ deviceId: original.deviceId, path: original.path });
  assert.ok(Date.parse(announced.notifiedAt) >= Date.parse(announced.checkedAt));
  put(journal, "heading\nSync\n", { captureId: "sync" });
  put(journal, "heading\nnew Sync\n");
  assert.deepEqual(journal.checkDisappearances(), []);
  journal.markNotified([original.seq]);
  assert.deepEqual([...reader.disappearances()], [announced]);

  advance(30 * DAY + 1);
  journal.prune();
  put(journal, "heading\n");
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.deepEqual([...reader.disappearances()], [announced]);
  assert.deepEqual(journal.restoreDisappearance(original.seq), Buffer.from("heading\noriginal\n"));
  journal.resolveDisappearance(original.seq, announced.triggerSeq, "ignored");
  assert.deepEqual(journal.openDisappearances(), []);
  assert.deepEqual(journal.restoreDisappearance(original.seq), Buffer.from("heading\noriginal\n"));
  advance(30 * DAY + 1);
  journal.prune();
  expectsRelease(() => assert.deepEqual([...reader.disappearances()], []));
  assert.equal(journal.restoreDisappearance(original.seq), null);
}));

test("a multi-MiB Markdown note keeps line multiplicity and bounds alert excerpts", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const natural = Array.from({ length: 60_000 }, (_, i) =>
    "- paragraph " + i + " " + "an unchanged line of the Markdown body ".repeat(2) + "\r\n").join("");
  assert.ok(Buffer.byteLength(natural) > 4 * 1024 * 1024);
  put(journal, natural);
  journal.checkDisappearances();
  const marker = "A".repeat(900);
  const saved = save(journal, natural + marker + "\r\n" + marker + "\r\n");
  put(journal, natural + marker + "\r\n" + "kept remotely\r\n");
  const [finding] = journal.checkDisappearances();
  assert.equal(finding.seq, saved.seq);
  assert.deepEqual(finding.details.missing, ["A".repeat(160) + "…"]);
  assert.ok(JSON.stringify(finding).length < 1024, "large versions stay in the local journal");
});

test("the ten ordinary editing cases leave no disappearance", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  function write(origin, name, text, extras) {
    return put(journal, text, { path: name + ".md", origin, ...extras });
  }
  for (const [name, before, edited, followup] of [
    ["F1-final-newline", "Title\nA", "Title\nA\nB", "Title\nA\nB\n"],
    ["F2-trailing-space", "Title\n", "Title\n## Section \n", "Title\n## Section\n"],
    ["F7-link-update", "Title\n", "Title\n[[Old]]\n", "Title\n[[New]]\n"],
    ["F8-file-recovery", "Title\n", "Title\nDraft\n", "Title\n"],
    ["F9-reorder", "a\nb\n", "b\na\n", "b\na\nupdated date\n"],
    ["F13-list-marker", "Title\n", "Title\n* Point\n", "Title\n- Point\n"],
  ]) {
    write("external", name, before);
    write("editor-save", name, edited);
    write("local", name, followup);
    write("external", name, followup + "\nSynced addition\n");
    assert.deepEqual(journal.checkDisappearances(), [], name);
  }
  for (const name of ["F4-rename", "F5-delete", "F6-create-again", "F14-move"]) {
    const source = name + "/Untitled.md";
    const destination = "Moved/" + name + ".md";
    const draft = "Idea\n";
    put(journal, "", { path: source, origin: "local", event: "create" });
    save(journal, draft, { path: source });
    if (name === "F5-delete") save(journal, draft, { path: source, event: "delete" });
    else save(journal, draft, { path: destination, fromPath: source, event: "rename" });
    put(journal, "", { path: source, event: "create", origin: "local" });
    put(journal, "New note\n", { path: source });
    if (name !== "F5-delete") {
      put(journal, draft + "Properties\n", { path: destination, origin: "local" });
      put(journal, draft + "Properties\nSync addition\n", { path: destination });
    }
    assert.deepEqual(journal.checkDisappearances(), [], name);
  }
});

test("reconciliation and a native preimage record previously missed external bytes before an editor save", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  for (const path of ["Startup.md", "LateWatcher.md"]) {
    put(journal, "Title\n", { path });
    const first = save(journal, "Title\nImportant\n", { path });
    const outside = "Title\nRemote\n";
    if (path === "Startup.md") {
      assert.ok(journal.watchedPaths().has(path));
      journal.reconcile(path, Buffer.from(outside));
    } else put(journal, outside, { path, gapOnly: true });
    save(journal, outside + "Another local edit\n", { path });
    const [finding] = journal.checkDisappearances();
    assert.equal(finding.seq, first.seq);
    assert.equal(finding.headSha256, hex(outside));
    journal.markNotified([finding]);
  }
});

test("a pending late-retention check survives reopen and a restored effect can be lost again", t => {
  const { open, put, save, advance } = disappearanceFixture(t);
  let journal = open();
  put(journal, "Title\n");
  const original = save(journal, "Title\nImportant\n");
  const firstTrigger = put(journal, "Title\n");
  const [initial] = journal.checkDisappearances();
  journal.markNotified([initial]);
  journal.resolveDisappearance(initial.seq, initial.triggerSeq, "restored");
  put(journal, "Title\nImportant\n");
  assert.deepEqual(journal.checkDisappearances(), []);
  advance(30 * DAY - 10_000);
  const secondTrigger = put(journal, "Title\n");
  journal.close();
  advance(20_000);
  journal = open();
  const evidence = journal.checkDisappearances();
  assert.deepEqual(evidence.map(f => [f.seq, f.triggerSeq]), [[original.seq, secondTrigger.seq]]);
  assert.notEqual(firstTrigger.seq, secondTrigger.seq);
  journal.prune();
  assert.deepEqual(journal.restoreDisappearance(original.seq, secondTrigger.seq),
    Buffer.from("Title\nImportant\n"));
});

test("a later write leaves persistent evidence for a lost or ambiguous saved order", async t => {
  await orderCases(t, [
    ["exact E1 replay with an unrelated addition", "A\nB\n", "B\nA\n", "A\nB\nExternal line.\n", "reordered"],
    ["extra occurrence fits both orders", "A\nB\n", "B\nA\n", "A\nB\nA\nExternal line.\n", "orderAmbiguous"],
    ["repeated lines fit both orders", "A\nB\nB\n", "B\nA\nB\n", "A\nB\nA\nB\nExternal line.\n", "orderAmbiguous"],
    ["unrelated addition preserves the saved order", "A\nB\n", "B\nA\n", "B\nA\nExternal line.\n"],
    ["the saved block precedes the competing duplicate", "A\nB\n", "B\nA\n",
      "B\nA\nB\nExternal line.\n"],
    ["the saved order survives an updated frontmatter date", "---\nm: 1\n---\nA\nB\n",
      "---\nm: 1\n---\nB\nA\n", "---\nm: 2\n---\nB\nA\nB\nExternal line.\n"],
    ["the saved order survives an insertion above it", "Title\nA\nB\n", "Title\nB\nA\n",
      "Title\nInserted\nB\nA\nB\nExternal line.\n"],
    ["the saved order survives an edit to a neighboring line", "A\nB\nC\n", "B\nA\nC\n",
      "B\nA\nC2\nB\n"],
    ["the saved sections survive a date change and an appended section", "m: 1\nA\n---\nB\n---\n",
      "m: 1\nB\n---\nA\n---\n", "m: 2\nB\n---\nA\n---\nC\n---\n"],
    ["the saved order precedes a full copy in the old order", "A\nB\n", "B\nA\n",
      "B\nA\nA\nB\n"],
    ["a full copy of the saved order follows the old order", "A\nB\n", "B\nA\n",
      "A\nB\nB\nA\n", "orderAmbiguous"],
    ["a changed line inside the saved span leaves the order uncertain", "A\nC\nB\n", "B\nC\nA\n",
      "B\nC2\nA\nB\n", "orderAmbiguous"],
    ["all saved repetitions must fit inside the intact span", "A\nB\nB\n", "B\nA\nB\n",
      "B\nA\nC\nB\nB\n", "orderAmbiguous"],
    ["two full sections still form a block before the appended paragraph",
      "# Plan\n\n## North\nBirds\n\n## South\nTrees\n",
      "# Plan\n\n## South\nTrees\n\n## North\nBirds\n",
      "# Plan\n\n## South\nTrees\n\n## North\nBirds\n\nA phone added this paragraph.\n"],
    ["a repeated empty separator alone does not make the saved order uncertain",
      "Early paragraph.\n\n", "\nEarly paragraph.\n",
      "\nA phone added this paragraph.\nEarly paragraph.\n\n"],
    ["extra occurrence preserves only the saved order", "A\nB\n", "B\nA\n", "B\nA\nA\nExternal line.\n"],
  ]);
});

test("a copy in another section does not stand in for the saved section", async t => {
  await orderCases(t, [
    ["a copy in an earlier section does not stand in for the saved section",
      "# Archive\n# Work\nA\nB\n", "# Archive\n# Work\nB\nA\n", "# Archive\nB\nA\n# Work\nA\nB\n", "orderAmbiguous"],
    ["a copy with a new line in an earlier section does not stand in for the saved section",
      "# Archive\n# Work\nA\nB\n", "# Archive\n# Work\nB\nNew\nA\n", "# Archive\nB\nNew\nA\n# Work\nA\nB\n",
      "orderAmbiguous"],
    ["a copy in a later section does not stand in for the saved section",
      "# Work\nA\nB\n# Archive\n", "# Work\nB\nA\n# Archive\n", "# Work\nA\nB\n# Archive\nB\nA\n", "orderAmbiguous"],
    ["mixed line endings do not hide a copy in an earlier section",
      "# Archive\r\n# Work\nA\rB\n", "# Archive\r\n# Work\nB\nA\r", "# Archive\r\nB\nA\r# Work\nA\rB\n", "orderAmbiguous"],
  ]);
});

test("a saved section stays quiet beside old copies outside it", async t => {
  await orderCases(t, [
    ["the saved section survives an old copy in a later section",
      "# Work\nA\nB\n# Archive\n", "# Work\nB\nA\n# Archive\n", "# Work\nB\nA\n# Archive\nA\nB\n"],
    ["the saved section survives a conflict copy after it",
      "# Archive\n## Work\nA\nB\n# Annex\n", "# Archive\n## Work\nB\nA\n# Annex\n",
      "# Archive\n## Work\nB\nA\nA\nB\n# Annex\n"],
  ]);
});

async function orderCases(t, cases) {
  for (const [label, before, saved, after, component] of cases) await t.test(label, t => {
    const path = "Order.md";
    const opts = { ...fixture(t), now: () => start, monotonicNow: () => 0,
      settings: { retentionDays: 30, maxBytes: 128 * 1024, actorId: "e1-client" } };
    const journal = openJournal(opts);
    let receipt, overwrite;
    try {
      append(journal, before, { path });
      receipt = append(journal, saved, { path, origin: "editor-save" });
      overwrite = append(journal, after, { path });
      journal.checkDisappearances();
    } finally { journal.close(); }
    const reader = openReader(journal.directory);
    try {
      assert.deepEqual(reader.restore(receipt.sha256), Buffer.from(saved));
      const alerts = [...reader.disappearances({ path })];
      assert.deepEqual(alerts.map(finding => [finding.seq, finding.triggerSeq, finding.sha256]),
        component ? [[receipt.seq, overwrite.seq, receipt.sha256]] : []);
      if (component) {
        const { missing, reordered, orderAmbiguous } = alerts[0].details;
        assert.deepEqual({ missing, reordered, orderAmbiguous }, {
          missing: [], reordered: component === "reordered" ? ["B", "A"] : undefined,
          orderAmbiguous: component === "orderAmbiguous" ? ["B", "A"] : undefined,
        });
      }
    } finally { reader.close(); }
  });
}

test("removing the last saved copy after a quiet conflict copy reports the lost order once", async t => {
  for (const [label, last] of [["old order only", "A\nB\n"], ["old order and an addition", "A\nB\nZ\n"]]) {
    await t.test(label, t => {
      const { open, put, save } = disappearanceFixture(t);
      const journal = open();
      put(journal, "A\nB\n");
      const saved = save(journal, "B\nA\n");
      put(journal, "B\nA\nA\nB\n");
      assert.deepEqual(journal.checkDisappearances(), [], "the saved block is intact before the copy");
      const removal = put(journal, last);
      const alerts = journal.checkDisappearances();
      assert.deepEqual(alerts.map(f => [f.seq, f.triggerSeq, f.details.reordered]),
        [[saved.seq, removal.seq, ["B", "A"]]]);
      journal.markNotified(alerts);
      put(journal, last + "Later edit\n");
      assert.deepEqual(journal.checkDisappearances(), [], "the loss is reported only at the write that caused it");
    });
  }
});

test("a quiet conflict copy stays quiet through later unrelated writes", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "m: 1\n# Work\nA\nB\n");
  save(journal, "m: 1\n# Work\nB\nA\n");
  put(journal, "m: 1\n# Work\nB\nA\nA\nB\n");
  assert.deepEqual(journal.checkDisappearances(), []);
  put(journal, "m: 2\n# Work\nB\nA\nA\nB\n");
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("an uncertain saved order is reported at the write that made it uncertain, not again later", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "m: 1\n# Work\nA\nB\n");
  const saved = save(journal, "m: 1\n# Work\nB\nA\n");
  const copy = put(journal, "m: 1\n# Work\nA\nB\nB\nA\n");
  const alerts = journal.checkDisappearances();
  assert.deepEqual(alerts.map(f => [f.seq, f.triggerSeq, f.details.orderAmbiguous]), [[saved.seq, copy.seq, ["B", "A"]]]);
  journal.markNotified(alerts);
  // This write also adds an occurrence, so the order comparison runs again.
  put(journal, "m: 2\n# Work\nA\nB\nB\nA\nA\n");
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("retaining one moved pair does not hide a different lost pair", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "A\nB\nC\n");
  const saved = save(journal, "C\nA\nB\n");
  const overwrite = put(journal, "A\nB\nC\nA\nExternal line.\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.triggerSeq, f.details.reordered]),
    [[saved.seq, overwrite.seq, ["C", "B"]]]);
});

test("retaining the saved span does not hide the loss of a newly saved line", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "A\nB\n");
  const saved = save(journal, "B\nA\nNew content\n");
  const overwrite = put(journal, "B\nA\nB\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.triggerSeq, f.details.missing]),
    [[saved.seq, overwrite.seq, ["New content"]]]);
});

test("an existing journal keeps pending comparisons when it learns to check order", t => {
  const { open, put, save } = disappearanceFixture(t);
  let journal = open();
  put(journal, "A\nB\n");
  const saved = save(journal, "B\nA\n");
  put(journal, "A\nB\nAddition\n");
  const directory = journal.directory;
  const dbPath = path.join(directory, DB_NAME);
  journal.close();
  // There is no in-place upgrade any more (owner decision of 04/12). An earlier journal without the
  // order column is a file under an earlier name (here a copy): kept byte for byte, announced, readable.
  // Earlier expectation, after an in-place upgrade of that file:
  //   assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.reordered]), [[saved.seq, ["B", "A"]]]);
  const earlier = path.join(directory, "journal.sqlite");
  fs.copyFileSync(dbPath, earlier);
  const db = new DatabaseSync(earlier);
  try { db.exec("ALTER TABLE disappearance_checks DROP COLUMN orderOnly"); }
  finally { db.close(); }
  const before = sha256(fs.readFileSync(earlier));
  journal = open();
  const found = journal.checkDisappearances();
  assert.deepEqual(found.filter(f => f.reasonCode === "earlier-journal").map(f => f.path), ["journal.sqlite"]);
  assert.deepEqual(found.filter(f => !f.reasonCode).map(f => [f.seq, f.details.reordered]), [[saved.seq, ["B", "A"]]],
    "the current journal keeps its own pending comparison");
  assert.equal(sha256(fs.readFileSync(earlier)), before);
  const reader = openReader(directory, { file: "journal.sqlite" });
  try { assert.deepEqual(reader.restore(saved.sha256), Buffer.from("B\nA\n")); } finally { reader.close(); }
});

test("the same file keeps one history across filesystem case aliases and NFC spellings", t => {
  const { open, put, save, read, config } = disappearanceFixture(t);
  const writePath = path.join(config.vault, "Note.md");
  const alias = path.join(config.vault, "note.md");
  fs.writeFileSync(writePath, "A\nB\n");
  const alternate = fs.statSync(alias, { bigint: true, throwIfNoEntry: false });
  const sameFile = alternate && alternate.ino === fs.statSync(writePath, { bigint: true }).ino;
  const journal = open();
  const reader = read(journal.directory);
  put(journal, "A\nB\n", { path: "Note.md" });
  const saved = save(journal, "B\nA\n", { path: "Note.md" });
  fs.writeFileSync(writePath, "B\nA\n");
  fs.writeFileSync(alias, "A\nB\nX\n");
  journal.reconcile("note.md", fs.readFileSync(alias));
  const alerts = journal.checkDisappearances();
  if (sameFile) {
    assert.deepEqual(fs.readFileSync(writePath), fs.readFileSync(alias));
    assert.deepEqual(alerts.map(f => [f.seq, f.details.reordered]), [[saved.seq, ["B", "A"]]]);
    assert.deepEqual([...reader.entries({ path: "note.md" })].map(entry => entry.path), ["Note.md", "Note.md", "Note.md"]);
    assert.deepEqual([...reader.disappearances({ path: "note.md" })].map(f => f.seq), [saved.seq]);
    assert.deepEqual(reader.restore(saved.sha256), Buffer.from("B\nA\n"));
  } else {
    assert.deepEqual(fs.readFileSync(writePath), Buffer.from("B\nA\n"));
    assert.deepEqual(alerts, []);
    assert.deepEqual([...reader.entries({ path: "note.md" })].map(entry => entry.path), ["note.md"]);
  }
  journal.markNotified(alerts);
  put(journal, "A\nB\n", { path: "Café.MD" });
  const unicode = save(journal, "B\nA\n", { path: "Café.MD" });
  put(journal, "A\nB\nX\n", { path: "Cafe\u0301.MD" });
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.reordered]), [[unicode.seq, ["B", "A"]]]);
});

test("opening a case-insensitive vault unifies legacy case aliases without replacing saved bytes", t => {
  const { open, put, save, read, config } = disappearanceFixture(t);
  const note = path.join(config.vault, "Note.md");
  fs.writeFileSync(note, "A\nB\n");
  if (!fs.existsSync(path.join(config.vault, "note.md"))) return;
  let journal = open();
  put(journal, "A\nB\n", { path: "Note.md" });
  const original = save(journal, "B\nA\n", { path: "Note.md" });
  const adjunct = put(journal, "B\nA\nX\n", { path: "Note.md" });
  const directory = journal.directory;
  const dbPath = path.join(directory, DB_NAME);
  journal.close();
  // There is no in-place upgrade any more (owner decision of 04/12): a journal with case aliases from
  // an earlier build is never rewritten. It stays byte for byte under its earlier name, announced
  // and readable. Earlier expectation, after unifying the aliases in place:
  //   assert.equal(journal.reconciliationHead("NOTE.md").sha256, adjunct.sha256);
  //   alerts → [[original.seq, overwritten.seq, ["B", "A"]]]
  const earlier = path.join(directory, "journal.sqlite");
  fs.copyFileSync(dbPath, earlier);
  const db = new DatabaseSync(earlier);
  try {
    db.exec("DROP TABLE note_names");
    db.prepare("UPDATE entries SET path = 'note.md' WHERE seq = ?").run(adjunct.seq);
    db.prepare("INSERT INTO heads VALUES ('note.md', ?)").run(adjunct.sha256);
    db.prepare("UPDATE heads SET sha256 = ? WHERE path = 'Note.md'").run(original.sha256);
  } finally { db.close(); }
  const before = sha256(fs.readFileSync(earlier));
  journal = open();
  assert.equal(journal.reconciliationHead("NOTE.md").sha256, adjunct.sha256, "the current journal is unchanged");
  assert.deepEqual(journal.openDisappearances().map(f => f.reasonCode), ["earlier-journal"]);
  assert.equal(sha256(fs.readFileSync(earlier)), before, "the aliases were not rewritten");
  const reader = openReader(directory, { file: "journal.sqlite" });
  try {
    assert.deepEqual(reader.restore(original.sha256), Buffer.from("B\nA\n"));
    assert.deepEqual(reader.restore(adjunct.sha256), Buffer.from("B\nA\nX\n"));
  } finally { reader.close(); }
});

test("a lost order can involve non-adjacent lines and coexist with a lost addition", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "A\nB\nX\nRemoved\n");
  const saved = save(journal, "B\nX\nA\nContribution\n");
  save(journal, "B\nA\nX\nContribution\n");
  const trigger = put(journal, "A\nB\nX\nUnrelated\n");
  const lost = journal.checkDisappearances().find(finding => finding.seq === saved.seq);
  assert.equal(lost.triggerSeq, trigger.seq);
  assert.deepEqual(lost.details.reordered, ["B", "A"]);
  assert.deepEqual(lost.details.missing, ["Contribution"]);
});

test("only an editor that displayed the current version can knowingly withdraw its saved order", t => {
  const { open, put, save } = disappearanceFixture(t);
  let journal = open();
  for (const origin of ["stale", "local", "programmatic", "mike"]) {
    const path = origin + ".md";
    const starting = put(journal, "A\nB\nUnrelated old\n", { path });
    const saved = save(journal, "B\nA\nUnrelated old\n", { path });
    if (origin === "mike") {
      save(journal, "A\nB\n", { path, editorBaseSha256: saved.sha256 });
      put(journal, "A\nB\nUnrelated Sync change\n", { path });
    } else {
      put(journal, "A\nB\nUnrelated new\n", { path,
        origin: origin === "local" ? "local" : "editor-save",
        ...(origin === "programmatic" ? { unattestedEditor: true } : { editorBaseSha256: starting.sha256 }),
      });
    }
  }
  journal.close();
  journal = open();
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => [f.path, f.details.reordered]), [
    ["stale.md", ["B", "A"]], ["local.md", ["B", "A"]], ["programmatic.md", ["B", "A"]],
  ]);
});

test("order follows repeated and blank lines without confusing additional copies or changed text", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const cases = [
    ["mixed-endings", "A\r\nB", "B\nA\r", "A\rB\r\nUnrelated", ["B", "A"]],
    ["duplicate", "A\nB\nB\n", "B\nA\nB\n", "A\nB\nB\n", ["B", "A"]],
    ["duplicate with addition", "A\nB\nB\n", "B\nA\nB\n", "A\nB\nB\nX\n", ["B", "A"]],
    ["added duplicate", "A\nB\n", "B\nA\n", "A\nA\nB\n", ["B", "A"]],
    ["blank", "A\n\n", "\nA\n", "A\n\n", ["", "A"]],
    ["spaced", " A\nB\n", "B\nA\n", " A\nB\n", undefined],
    ["distinct-space", "A\nA \n", "A \nA\n", "A\nAddition\nA \n", ["A ", "A"]],
  ];
  for (const [name, before, saved, after, expectation] of cases) {
    const path = name + ".md";
    put(journal, before, { path });
    const receipt = save(journal, saved, { path });
    put(journal, after, { path });
    assert.deepEqual(journal.checkDisappearances().find(f => f.seq === receipt.seq)?.details.reordered, expectation, name);
  }
});

test("a repeated line added to a large note with no saved reordering stays silent", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const common = Array.from({ length: 800 }, (_, n) => `Entry ${n}\nEntry ${n}\n`).join("");
  put(journal, common);
  save(journal, common + "One addition\n");
  put(journal, common + "One addition\nEntry 0\n");
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("adding or removing one of many empty lines after a reordering save stays within the comparison budget", async t => {
  const tasks = Array.from({ length: 4000 }, (_, n) => `- [ ] task ${n}\n\n`);
  const moved = [...tasks];
  [moved[2000], moved[2001]] = [moved[2001], moved[2000]];
  for (const [label, after] of [["removal", moved.join("").replace("\n\n", "\n")], ["addition", "\n" + moved.join("")]]) {
    await t.test(label, t => {
      const { open, put, save } = disappearanceFixture(t);
      const journal = open();
      put(journal, tasks.join(""));
      save(journal, moved.join(""));
      put(journal, after);
      assert.deepEqual(journal.checkDisappearances(), []);
    });
  }
});

test("an edited line has no exact identity to connect its earlier move to a later reversal", t => {
  const { open, put, save, read } = disappearanceFixture(t);
  const journal = open();
  put(journal, "[1]A\n[2]B\n");
  const moved = save(journal, "[2]B\n[1]A\n");
  save(journal, "[2]B!\n[1]A\n", { editorBaseSha256: moved.sha256 });
  put(journal, "[1]A\n[2]B!\nX\n");
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.deepEqual(read(journal.directory).restore(moved.sha256), Buffer.from("[2]B\n[1]A\n"));
});

test("pure order changes alert on exact reversal, while a corrupt note cannot block a healthy one", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "Initial\n", { path: "Corrupt.md" });
  const corrupt = save(journal, "Initial\nSaved\n", { path: "Corrupt.md" });
  const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
  try {
    db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("corrupted"), corrupt.sha256);
  } finally { db.close(); rebaseline(); }
  put(journal, "Initial\n", { path: "Corrupt.md" });
  put(journal, "a\nb\n");
  const reordered = save(journal, "b\na\n");
  put(journal, "a\nb\n");
  const errors = [];
  const findings = journal.checkDisappearances(error => errors.push(error));
  assert.deepEqual(findings.filter(f => !f.kind).map(f => f.seq), [reordered.seq]);
  const warning = findings.find(f => f.kind === "verification-impossible");
  assert.equal(warning.path, "Corrupt.md");
  assert.match(warning.reason, /SHA-256/);
  assert.deepEqual(errors.map(e => [e.path, e.persisted]), [["Corrupt.md", true]]);
});

test("a remote overwrite of a moved note reports the live rename, with no report from the local move itself", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "Title\n");
  save(journal, "Title\nImportant\n");
  const moved = save(journal, "Title\nImportant\n", {
    event: "rename", path: "Destination.md", fromPath: "Note.md",
  });
  assert.deepEqual(journal.checkDisappearances(), []);
  put(journal, "New metadata\nTitle\nImportant\n", { path: "Destination.md", origin: "local" });
  put(journal, "New metadata\nTitle\n", { path: "Destination.md" });
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [moved.seq]);
});

test("an oversized comparison stays open across restarts with a reason and exact recovery", t => {
  const { open, put, save, read } = disappearanceFixture(t);
  let journal = open();
  const version = "\n".repeat(17 * 1024 * 1024);
  put(journal, "Base\n");
  const kept = save(journal, version);
  const external = put(journal, "Truncated\n");
  const [warning] = journal.checkDisappearances();
  assert.equal(warning.kind, "verification-impossible");
  assert.equal(warning.seq, kept.seq);
  assert.equal(warning.triggerSeq, external.seq);
  assert.match(warning.reason, /16 MiB/);
  journal.markNotified([warning]);
  const directory = journal.directory;
  journal.close();
  journal = open();
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.equal(journal.openDisappearances()[0].reason, warning.reason);
  assert.equal(hex(journal.restoreDisappearance(kept.seq, external.seq)), kept.sha256);
  const [row] = read(directory).disappearances();
  assert.ok(row.notifiedAt);
  assert.equal(row.kind, "verification-impossible");
});

test("an exact reconciled move records both names and keeps watching the new path", t => {
  const { open, put, save, read } = disappearanceFixture(t);
  const journal = open();
  put(journal, "Old\n");
  const kept = save(journal, "Old\nImportant\n");
  const recovered = Buffer.from("Old\nImportant\n");
  assert.equal(journal.reconcileRelocation("Note.md", "Destination.md", Buffer.from("Different\n")), false);
  assert.equal(journal.reconcileRelocation("Note.md", "Destination.md", recovered), true);
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.ok(journal.watchedPaths().has("Destination.md"));
  assert.equal(journal.reconciliationHead("Note.md"), null);
  const [moved] = read(journal.directory).entries({ path: "Destination.md" });
  assert.equal(moved.contentSource, "matched-relocation");
  assert.equal(moved.origin, "external");
  assert.equal(moved.fromPath, "Note.md");
  assert.equal(moved.sha256, kept.sha256);
  put(journal, "Old\n", { path: "Destination.md" });
  assert.deepEqual(journal.checkDisappearances().map(f => f.path), ["Destination.md"]);
});

test("live relocation requires an exact recent external creation and one candidate", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const text = "Saved Markdown\n";
  const source = save(journal, text);
  const creation = put(journal, text, { path: "New.md", event: "create", observedMs: start + 300 });
  const deletion = { path: source.path, event: "delete", origin: "external", observedMs: start + 350 };
  assert.deepEqual(journal.liveRelocation({ ...deletion, bytes: Buffer.from(text) }), {
    destination: creation.path, sha256: source.sha256, size: Buffer.byteLength(text),
  });
  assert.equal(journal.liveRelocation({ ...deletion, bytes: Buffer.from("Different\n") }), null);
  assert.equal(journal.liveRelocation({ ...deletion, observedMs: start + 120_301 }), null);
  put(journal, text, { path: "Also new.md", event: "create", observedMs: start + 320 });
  assert.equal(journal.liveRelocation(deletion), null);
});

test("a pending external deletion survives restart and only one later destination can settle it", t => {
  const { open, put, save } = disappearanceFixture(t);
  let journal = open();
  const text = "An original note with a new paragraph\n";
  const original = save(journal, text);
  const deleted = put(journal, null, { event: "delete", waitForRelocation: true, observedMs: start + 100 });
  assert.deepEqual(journal.checkDisappearances(), []);
  journal.close();
  journal = open();
  assert.equal(journal.nextDeletion(), start + 120_100);
  assert.deepEqual(journal.pendingDeletions(start + 120_099), []);
  const [pending] = journal.pendingDeletions(start + 120_100);
  assert.equal(pending.seq, deleted.seq);
  assert.equal(pending.sha256, original.sha256);
  put(journal, text, { path: "New.md", event: "create", observedMs: start + 200 });
  assert.equal(journal.pendingRelocation(pending).destination, "New.md");
  put(journal, text, { path: "Also new.md", event: "create", observedMs: start + 300 });
  assert.equal(journal.pendingRelocation(pending), null);
  journal.releaseDeletion(pending.seq);
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [original.seq]);
});

test("a late exact external creation resolves only recent deletion alerts and keeps their evidence", awaitingRelease(t => {
  const { open, put, save, advance, read } = disappearanceFixture(t);
  const journal = open();
  const source = save(journal, "Retained on a different path\n");
  const deleted = put(journal, null, { event: "delete" });
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [source.seq]);
  journal.markNotified([source.seq]);
  advance(119_997);
  const bytes = journal.restoreDisappearance(source.seq);
  const same = put(journal, bytes, { event: "create", path: "New.md" });
  const late = journal.lateRelocation(same);
  assert.equal(late?.deletion.seq, deleted.seq);
  assert.equal(late.destination, same.path);
  journal.append({ origin: "external", event: "rename", path: same.path, fromPath: late.deletion.path,
    bytes, observedMs: Date.parse(same.savedAt), matchedRelocation: true, matchedDeletion: late.deletion,
    lateArrival: late.lateArrival });
  assert.deepEqual(journal.openDisappearances(), []);
  const reader = read(journal.directory);
  const [retained] = reader.disappearances();
  assert.equal(retained.resolution, "identical content found in New.md");
  assert.deepEqual(journal.closedDisappearances(), [retained]);
  assert.equal(retained.triggerSeq, deleted.seq);
  assert.ok(retained.notifiedAt);
  assert.deepEqual(journal.restoreDisappearance(source.seq), bytes);

  const expired = save(journal, "Old loss\n", { path: "Expired.md" });
  put(journal, null, { event: "delete", path: expired.path });
  journal.checkDisappearances();
  journal.markNotified([expired.seq]);
  advance(120_000);
  const oldMatch = put(journal, "Old loss\n", { event: "create", path: "After deadline.md" });
  assert.equal(journal.lateRelocation(oldMatch), null);
  assert.deepEqual(journal.openDisappearances().map(f => f.seq), [expired.seq]);
  advance(30 * 86_400_000);
  // A closed alert stays visible until an expiry rule is qualified (owner decision of 04/12).
  // Earlier expectation, now waiting for that rule: closedDisappearances() is [].
  assert.deepEqual(journal.closedDisappearances(), [retained], "a closed alert stays as history");
  expectsRelease(() => assert.deepEqual(journal.closedDisappearances(), []));
  journal.prune();
  expectsRelease(() => assert.ok(![...reader.disappearances()].some(finding => finding.seq === source.seq)));
}));

test("the disk check uses the supplied freshness clock for the same unchanged snapshot", async t => {
  const config = fixture(t);
  const note = path.join(config.vault, "Note.md");
  fs.writeFileSync(note, "Silent external overwrite\n");
  const clock = fs.statSync(note).ctimeMs;
  const journal = openJournal(config);
  append(journal, "Retained bytes\n", { origin: "editor-save", observedMs: Math.floor(clock) - 1 });
  journal.close();
  const worker = new Worker(path.join(__dirname, "../worker.cjs"), { workerData: config });
  try {
    let checks = 0;
    for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
      if (message.type === "ready") worker.postMessage({ type: "disk-check", asOfMs: clock });
      if (message.type !== "disk-check") continue;
      assert.equal(message.paths, 1);
      assert.equal(message.read, checks);
      if (++checks === 2) return;
      worker.postMessage({ type: "disk-check", asOfMs: clock + 60_000 });
    }
  } finally { await worker.terminate(); }
});

test("a missing quiet-state reply still releases a deletion at the durable two-minute deadline", async t => {
  const config = fixture(t);
  const journal = openJournal(config);
  const saved = append(journal, "Retained bytes\n", { origin: "editor-save", observedMs: start - 1 });
  append(journal, null, { event: "delete", waitForRelocation: true, observedMs: start });
  const directory = journal.directory;
  journal.close();
  const clock = path.join(__dirname, "worker-clock.cjs");
  const script = path.join(__dirname, "../worker.cjs");
  const worker = new Worker(`require(${JSON.stringify(clock)})(${start}); require(${JSON.stringify(script)});`,
    { eval: true, workerData: config });
  try {
    let held = false;
    for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
      if (message.type === "ready") worker.postMessage({ type: "fixture-clock", now: start + 119_999 });
      if (message.type === "sync-state-request" && !held) {
        const reader = openReader(directory);
        try { assert.deepEqual([...reader.disappearances()], []); }
        finally { reader.close(); }
        held = true;
        worker.postMessage({ type: "fixture-clock", now: start + 120_000 });
      }
      if (message.type === "disappearances") {
        assert.ok(held);
        assert.deepEqual(message.findings.map(f => f.seq), [saved.seq]);
        return;
      }
    }
  } finally { await worker.terminate(); }
});

// ---------------------------------------------------------------------------------------------
// Counter-examples of the 04/12 review (Neon), kept as permanent non-regression tests.
// ---------------------------------------------------------------------------------------------

// Replaces the stored bytes of a digest through a separate connection (a corruption on disk).
function overwriteBlob(directory, digest, bytes) {
  const db = new DatabaseSync(path.join(directory, DB_NAME));
  try { db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(bytes, digest); } finally { db.close(); }
  rebaseline();
}

// NEON-4 (D2): a valid new capture whose digest names corrupted stored bytes. The journal must
// never hand out a receipt for bytes it cannot give back: it repairs them and alerts.
for (const [event, corruption] of [
  ["create", "same-length"], ["modify", "same-length"], ["rename", "same-length"], ["delete", "same-length"],
  ["create", "shorter"], ["modify", "longer"],
]) {
  test(`NEON-4 (${event}, ${corruption}): a new save matching corrupted stored bytes repairs them, alerts, and restores byte for byte`, t => {
    const { open, put, save } = disappearanceFixture(t);
    let journal = open();
    const content = "Vital financial decision: Approved.\n";
    const old = save(journal, content, { path: "Old.md", event: "create" });
    if (event === "delete") save(journal, content, { path: "New.md", event: "create" });
    const directory = journal.directory;
    journal.close();
    const altered = corruption === "same-length" ? Buffer.from("Vital financial decision: Rejected.\n")
      : corruption === "shorter" ? Buffer.from("Vital") : Buffer.from(content + "Appended by a disk fault.\n");
    if (corruption === "same-length") assert.equal(altered.length, Buffer.byteLength(content));
    overwriteBlob(directory, old.sha256, altered);
    journal = open();
    if (event === "modify") save(journal, "Draft\n", { path: "New.md", event: "create" });
    if (event === "rename") save(journal, "Draft\n", { path: "Source.md", event: "create" });
    const input = event === "rename" ? { path: "New.md", fromPath: "Source.md", event: "rename" }
      : event === "delete" ? { path: "New.md", event: "delete" } : { path: "New.md", event };
    const receipt = event === "delete" ? put(journal, content, input) : save(journal, content, input);
    assert.equal(receipt.sha256, old.sha256);
    const reader = openReader(directory);
    try {
      assert.deepEqual(reader.restore(receipt.sha256), Buffer.from(content), "the new save is restored byte for byte");
    } finally { reader.close(); }
    const [alert, ...others] = journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity");
    assert.deepEqual(others, []);
    assert.equal(alert.seq, old.seq, "the alert names the first version that cites those bytes");
    assert.equal(alert.repairedSeq, receipt.seq);
    assert.match(alert.reason, /repaired/);
    journal.close();
    journal = open();
    assert.equal(journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity").length, 1, "the alert is lasting");
  });
}

test("NEON-4 (journal full): a repair that cannot be written refuses the capture and gives no receipt", t => {
  const config = fixture(t);
  let wall = start;
  const open = maxBytes => openJournal({ ...config, settings: { retentionDays: 30, maxBytes, actorId: "mike" },
    now: () => wall, monotonicNow: () => wall - start });
  let journal = open(192 * 1024);
  const content = "Kept paragraph.\n".repeat(750);
  const old = append(journal, content, { origin: "editor-save", event: "create", path: "Old.md", observedMs: ++wall });
  const directory = journal.directory;
  journal.close();
  overwriteBlob(directory, old.sha256, Buffer.from("x"));
  journal = open(192 * 1024);
  // Fill the space the corruption freed, so the repair needs pages the limit does not allow.
  for (let i = 0; ; i++) {
    try { append(journal, "Filler " + i + "\n" + "F".repeat(3000), { path: `Fill-${i}.md`, event: "create", observedMs: ++wall }); }
    catch (error) { if (error.code === "JOURNAL_CAPACITY") break; throw error; }
  }
  const entries = () => { const db = new DatabaseSync(path.join(directory, DB_NAME), { readOnly: true });
    try { return db.prepare("SELECT count(*) AS n FROM entries").get().n; } finally { db.close(); } };
  const before = entries();
  assert.throws(() => append(journal, content, { origin: "editor-save", event: "create", path: "New.md", observedMs: ++wall }),
    error => error.code === "JOURNAL_CAPACITY");
  assert.equal(entries(), before, "no receipt for bytes the journal could not repair");
  journal.close();
  // With room, the same save repairs the bytes.
  journal = open(4 * 1024 * 1024);
  try {
    const receipt = append(journal, content, { origin: "editor-save", event: "create", path: "New.md", observedMs: ++wall });
    assert.deepEqual(openReaderRestore(directory, receipt.sha256), Buffer.from(content));
    assert.equal(journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity").length, 1);
  } finally { journal.close(); }
});

function openReaderRestore(directory, digest) {
  const reader = openReader(directory);
  try { return reader.restore(digest); } finally { reader.close(); }
}

// NEON-5 (D6) and its control: a relocation never relies on a stored length it did not verify.
async function relocationScenario(t, corrupt) {
  const config = fixture(t);
  const content = "Important unique note content that has a duplicate elsewhere.\n";
  fs.writeFileSync(path.join(config.vault, "ExistingCopy.md"), content);
  fs.writeFileSync(path.join(config.vault, "Note.md"), content);
  let journal = openJournal(config);
  const saved = journal.append({ path: "Note.md", bytes: Buffer.from(content), origin: "editor-save", event: "create",
    observedMs: Date.now() - 5000 });
  const directory = journal.directory;
  journal.close();
  if (corrupt) overwriteBlob(directory, saved.sha256, Buffer.from("corrupt"));
  fs.writeFileSync(path.join(config.vault, "Dest.md"), content);
  fs.unlinkSync(path.join(config.vault, "Note.md"));
  const worker = new Worker(path.join(__dirname, "../worker.cjs"), { workerData: { ...config, reconcile: false, maintenance: false },
    env: { ...process.env, SAVE_JOURNAL_ORACLE_DECLARED_BLOBS: corrupt ? saved.sha256 : "" } });
  const seen = [];
  const waiters = [];
  worker.on("message", message => { seen.push(message); for (const wake of waiters.splice(0)) wake(); });
  const next = async predicate => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const found = seen.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error("worker timeout");
      await new Promise(resolve => { waiters.push(resolve); setTimeout(resolve, 200); });
    }
  };
  try {
    await next(message => message.type === "ready");
    const nowMs = Date.now();
    worker.postMessage({ type: "append", id: 1, input: { path: "Dest.md", bytes: Buffer.from(content), origin: "external",
      event: "create", observedMs: nowMs } });
    await next(message => message.type === "receipt" && message.id === 1);
    worker.postMessage({ type: "append", id: 2, input: { path: "Note.md", bytes: null, origin: "external", event: "delete",
      observedMs: nowMs + 100 } });
    const receipt = await next(message => message.type === "receipt" && message.id === 2);
    return { receipt, directory, saved };
  } finally { await worker.terminate(); }
}

test("NEON-5: a head whose stored bytes fail their SHA-256 is never relocated by its length; the deletion stays and an integrity alert is recorded", async t => {
  const { receipt, directory, saved } = await relocationScenario(t, true);
  assert.equal(receipt.entry.event, "delete", "an ambiguous relocation is not accepted on an unverified length");
  const reader = openReader(directory);
  try {
    const alerts = [...reader.disappearances()].filter(f => f.reasonCode === "blob-integrity");
    assert.deepEqual(alerts.map(f => f.seq), [saved.seq]);
  } finally { reader.close(); }
});

test("NEON-5-control: with healthy bytes, the same ambiguous vault rejects the relocation", async t => {
  const { receipt } = await relocationScenario(t, false);
  assert.equal(receipt.entry.event, "delete");
  assert.equal(receipt.entry.contentSource, "last-journaled");
});

// NEON-1a (D5, history part): no closed alert disappears while no expiry rule is qualified.
test("NEON-1a: an alert closed long ago stays in the visible history", t => {
  const { open, put, save, advance } = disappearanceFixture(t);
  const journal = open();
  save(journal, "Important note.\n");
  put(journal, null, { event: "delete" });
  const [alert] = journal.checkDisappearances();
  journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
  advance(400 * DAY);
  journal.prune();
  assert.deepEqual(journal.closedDisappearances().map(f => [f.seq, f.resolution]), [[alert.seq, "ignored"]]);
});

// Subtraction of upgrades: an earlier journal is never changed, stays readable, and is announced.
// An earlier build's files are made in another fixture and placed where this one would find them.
function earlierFiles(t, text) {
  const source = fixture(t);
  const journal = openJournal({ ...source, now: () => start });
  const saved = append(journal, text, { origin: "editor-save", event: "create" });
  const file = path.join(journal.directory, DB_NAME);
  journal.close();
  const config = fixture(t);
  fs.mkdirSync(config.root, { recursive: true });
  const directory = path.join(fs.realpathSync.native(config.root), vaultIdFor(config.vault));
  fs.mkdirSync(directory, { recursive: true });
  fs.copyFileSync(file, path.join(directory, "journal.sqlite"));
  fs.copyFileSync(path.join(source.root, DEVICE_NAME), path.join(config.root, "device.sqlite"));
  return { config, directory, saved };
}

test("an earlier journal is kept byte for byte, stays readable with reader.cjs, and a lasting notice names it", t => {
  const { config, directory, saved } = earlierFiles(t, "Saved by an earlier build\n");
  const digestOf = file => sha256(fs.readFileSync(file));
  const earlier = path.join(directory, "journal.sqlite");
  const before = digestOf(earlier);
  const deviceBefore = digestOf(path.join(config.root, "device.sqlite"));
  let journal = openJournal({ ...config, now: () => start + 1 });
  try {
    assert.equal(journal.directory, directory);
    assert.equal(digestOf(earlier), before, "opening never changes the earlier journal");
    assert.deepEqual(fs.readdirSync(directory).sort(), [DB_NAME, "journal.sqlite"].sort());
    const notices = journal.openDisappearances().filter(f => f.reasonCode === "earlier-journal");
    assert.deepEqual(notices.map(f => f.path).sort(), ["device.sqlite", "journal.sqlite"]);
    const notice = notices.find(f => f.path === "journal.sqlite");
    assert.match(notice.reason, /kept unchanged/);
    assert.match(notice.reason, /reader\.cjs list .* --file journal\.sqlite/);
    assert.equal(journal.checkDisappearances().filter(f => f.reasonCode === "earlier-journal").length, 2);
    // New saves go to the new journal only.
    append(journal, "Saved after\n", { origin: "editor-save", event: "create", path: "After.md", observedMs: start + 2 });
    journal.markNotified([notice]);
    journal.resolveDisappearance(notice.seq, notice.triggerSeq, "ignored");
    assert.deepEqual(journal.closedDisappearances().filter(f => f.reasonCode === "earlier-journal").map(f => f.path), ["journal.sqlite"]);
  } finally { journal.close(); }
  assert.equal(digestOf(earlier), before, "closing never changes it");
  assert.equal(digestOf(path.join(config.root, "device.sqlite")), deviceBefore, "nor the earlier device file");
  const reader = openReader(directory, { file: "journal.sqlite" });
  try {
    assert.deepEqual(reader.restore(saved.sha256), Buffer.from("Saved by an earlier build\n"));
    assert.deepEqual([...reader.entries()].map(entry => entry.path), ["Note.md"]);
  } finally { reader.close(); }
  assert.equal(digestOf(earlier), before, "reading never changes it");
  journal = openJournal({ ...config, now: () => start + 3 });
  try {
    assert.deepEqual(journal.openDisappearances().filter(f => f.reasonCode === "earlier-journal").map(f => f.path), ["device.sqlite"],
      "a handled notice stays closed after a restart; the other stays open");
  } finally { journal.close(); }
});

test("reader.cjs reads an earlier journal from the command line with --file", t => {
  const { directory, saved } = earlierFiles(t, "Earlier\n");
  const { execFileSync } = require("node:child_process");
  const out = execFileSync(process.execPath, [path.join(__dirname, "../reader.cjs"), "get", directory, saved.sha256, "--file", "journal.sqlite"]);
  assert.deepEqual(out, Buffer.from("Earlier\n"));
  assert.throws(() => openReader(directory, { file: "../journal.sqlite" }), /journal file name/);
});
