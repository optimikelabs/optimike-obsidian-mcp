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
const { openJournal, DB_NAME, DEVICE_NAME, AUTHORITY_NAME, preparePortable, preparePortably } = require("../store.cjs");
const { openReader, openAlertReader } = require("../reader.cjs");
const { sha256, vaultIdFor } = require("../paths.cjs");

const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const hex = data => sha256(Buffer.from(data));

// A plugin started on a fixture is released before its directory is removed (see releaseAfter).
const releases = new WeakMap();

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-unit-"));
  const config = { dir, root: path.join(dir, "local"), vault: path.join(dir, "vault"), syncRoots: [] };
  t.after(async () => {
    try { await releases.get(config)?.(); } finally {
      const real = fs.realpathSync.native(dir);
      if (/^save-journal-unit-[A-Za-z0-9]+$/.test(path.relative(parent, real))) {
        fs.rmSync(real, { recursive: true, force: true });
      }
    }
  });
  fs.mkdirSync(config.vault);
  return config;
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
  // Generation contract (06/12): the journal's folder holds its own journal and the generations' authority, nothing else.
  assert.deepEqual(fs.readdirSync(directory).sort(), [AUTHORITY_NAME, DB_NAME].sort());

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

test("only replaced versions expire, the last one stays; expiry never reuses a sequence", awaitingRelease(t => {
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
    // Replaced one day ago: not yet expired, whatever its capture date.
    assert.deepEqual([...reader.entries()].map(entry => entry.seq), [a.seq, c.seq, repeat.seq]);
    assert.deepEqual(reader.restore(a.sha256), Buffer.from("First"));
    now = start + 3 * DAY;
    // The judge compares each replaced version with its replacement before it may age.
    journal.checkDisappearances();
    journal.prune();
    // "Second" lost the line "First" held, with no other proof: "First" stays. The identical
    // repeat keeps every line of "Second", which ages.
    expectsRelease(() => assert.deepEqual([...reader.entries()].map(entry => entry.seq), [a.seq, repeat.seq], "the last version stays"));
    assert.deepEqual(reader.restore(a.sha256), Buffer.from("First"));
    assert.deepEqual(reader.restore(c.sha256), Buffer.from("Second"));
    const expired = append(journal, null, { event: "delete", observedMs: now });
    assert.equal(expired.previousSha256, c.sha256);
    assert.equal(expired.sha256, c.sha256);
    assert.equal(expired.contentSource, "last-journaled");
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

test("the last save survives expiry through a rename, and its ignored alert keeps it after a replacement", t => {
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
    // Ignoring the alert released nothing: it still cites the save.
    assert.deepEqual(reader.restore(saved.sha256), bytes);
    assert.ok(reader.restore(replacement.sha256));
    assert.deepEqual(journal.reconciliationHead("Renamed.md")?.sha256, replacement.sha256);
    assert.notEqual(baseline.sha256, saved.sha256);
  } finally { reader.close(); journal.close(); }
});

test("an Obsidian deletion starts the 30-day replacement window only once confirmed", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const kept = Buffer.from("Deleted in Obsidian\n");
  const saved = append(journal, kept, { origin: "editor-save" });
  const reader = openReader(journal.directory);
  try {
    wall += 29 * DAY;
    const deletion = append(journal, null, { origin: "editor-save", event: "delete", observedMs: wall });
    wall += 60 * DAY;
    journal.prune();
    assert.deepEqual(reader.restore(saved.sha256), kept, "no capture attests that a person deleted it");
    journal.confirmDeletion(deletion.seq);
    wall += 30 * DAY - 1;
    journal.prune();
    assert.deepEqual(reader.restore(saved.sha256), kept);
    wall += 1;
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
  const second = append(journal, "A2\n", { origin: "editor-save", editorBaseSha256: first.sha256, observedMs: wall });
  advance(DAY);
  const latest = append(journal, "A3\n", { origin: "editor-save", editorBaseSha256: second.sha256, observedMs: wall });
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

test("ignoring external removals never releases the last editor saves", t => {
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
    assert.equal(journal.closedDisappearances().length, saved.length, "ignored losses stay as history");
    assert.equal(journal.watchedPaths().size, saved.length);
    for (const { entry, text } of saved) assert.deepEqual(reader.restore(entry.sha256), Buffer.from(text));
  } finally { reader.close(); journal.close(); }
});

test("ignoring a deletion does not release a save if the note is already back", t => {
  const config = fixture(t);
  let wall = start;
  const journal = openJournal({ ...config, now: () => wall, monotonicNow: () => wall - start });
  const saved = append(journal, "Recovered before review\n", { origin: "editor-save" });
  const trigger = append(journal, null, { event: "delete" });
  journal.checkDisappearances();
  const back = append(journal, "Recovered before review\n", { event: "create" });
  journal.resolveDisappearance(saved.seq, trigger.seq, "ignored");
  const reader = openReader(journal.directory);
  try {
    wall += 31 * DAY;
    journal.prune();
    assert.deepEqual(journal.closedDisappearances().map(f => [f.resolution, f.recoveredSeq]), [["ignored", back.seq]]);
    assert.ok(journal.watchedPaths().has(saved.path));
    assert.ok(reader.restore(saved.sha256));
  } finally { reader.close(); journal.close(); }
});

// Alerts a person ignored or marked restored stay as history. A confirmed deletion's alert
// still ages on the verified clock, with the version it cites.
test("a 45-day clock jump cannot expire the resolved alert for a confirmed deletion", awaitingRelease(t => {
  const config = fixture(t);
  let wall = start;
  let elapsed = 0;
  const open = () => openJournal({ ...config, now: () => wall, monotonicNow: () => elapsed });
  let journal = open();
  const saved = append(journal, "A\n", { origin: "editor-save" });
  const trigger = append(journal, null, { event: "delete" });
  journal.checkDisappearances();
  journal.confirmDeletion(trigger.seq);
  const replacement = append(journal, "B\n", { origin: "editor-save", event: "create" });
  const history = append(journal, "Unrelated old receipt\n", { path: "Other.md" });
  const directory = journal.directory;
  journal.close();
  wall += 45 * DAY;
  journal = open();
  const reader = openReader(directory);
  try {
    journal.prune();
    assert.equal(journal.takeClockWarning(), false);
    assert.ok(reader.restore(history.sha256), "the last version of an unrelated note stays");
    assert.deepEqual(journal.restoreDisappearance(saved.seq), Buffer.from("A\n"));
    assert.ok(reader.restore(replacement.sha256));
    assert.equal(journal.closedDisappearances()[0].resolution, "deletion-confirmed");
    wall += 30 * DAY;
    elapsed += 30 * DAY;
    journal.prune();
    expectsRelease(() => assert.equal(journal.restoreDisappearance(saved.seq), null));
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
    const trigger = append(journal, null, { event: "delete" });
    journal.checkDisappearances();
    journal.confirmDeletion(trigger.seq);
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
  append(journal, "Current\n", { origin: "editor-save", editorBaseSha256: old.sha256 });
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
  const replaced = append(journal, base);
  // The editor displayed the version it replaced: only that proof lets it age (owner decision 6).
  const saved = append(journal, text, { origin: "editor-save", editorBaseSha256: hex(base) });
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
          const retained = [...reader.entries()].map(entry => entry.seq);
          assert.ok(!retained.includes(replaced.seq), "a version replaced 31 verified days ago expires");
          assert.ok(retained.includes(spare.seq), "the last version of an unwatched note stays");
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
    const intermediate = (name === bad ? "Bad history\n" : "Good history\n") + "Intermediate " + name;
    append(journal, intermediate, { path: name, origin: "local" });
    // The editor displayed the plugin's version: without that proof it would stay (owner decision 6).
    append(journal, name, { path: name, origin: "editor-save", editorBaseSha256: hex(intermediate) });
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
    assert.deepEqual(journal.openDisappearances().map(finding => [finding.path, finding.reasonCode, finding.sha256]),
      [["Note.md", "journal-capacity", null]]);
    // Only refusal records may use the reserve of eight pages above the limit, however many
    // notes are refused. Once it is exhausted, a recorded refusal is announced again.
    const refusedName = index => "Refused/" + "long name ".repeat(18) + index + ".md";
    let unrecorded;
    for (let index = 0; index < 200; index++) {
      assert.throws(() => append(journal, Buffer.alloc(250_000, 23), { path: refusedName(index) }), error => {
        if (error.persisted === false) unrecorded ??= index;
        return error.code === "JOURNAL_CAPACITY";
      });
      if (unrecorded === undefined) {
        journal.markNotified(journal.checkDisappearances());
        assert.deepEqual(journal.checkDisappearances(), []);
      }
    }
    assert.ok(unrecorded > 0, "the reserve holds some refusals, then runs out");
    assert.ok(journal.checkDisappearances().some(finding => finding.reasonCode === "journal-capacity"));
    assert.ok(fs.statSync(path.join(journal.directory, DB_NAME)).size <= 128 * 1024 + 8 * 4096);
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

test("a note larger than one transport block keeps its previous content and its save", async t => {
  const { create } = pluginFixture(fixture(t));
  const plugin = create();
  const keepAlive = setTimeout(() => {}, 30_000);
  const receipts = [];
  plugin.onload();
  plugin.receipts.addEventListener("durable", event => receipts.push(event.detail.entry));
  const until = async done => { while (!done()) await new Promise(resolve => setTimeout(resolve, 10)); };
  try {
    await until(() => plugin.directory && plugin.capacity);
    const stopped = [];
    const { workerStopped } = plugin;
    plugin.workerStopped = function (generation, error, ...rest) {
      stopped.push(error);
      this.closing = true; // no restart: the test fails at once
      return workerStopped.call(this, generation, error, ...rest);
    };
    for (const byte of [65, 66]) {
      assert.ok(plugin.submit({ path: "Large.md", event: "modify", origin: "external", observedMs: Date.now() },
        Buffer.alloc(300_000, byte)));
    }
    await until(() => plugin.pending.size === 0);
    assert.deepEqual(stopped, []);
    assert.equal(plugin.unconfirmedLosses, 0);
    assert.deepEqual(receipts.map(entry => entry.sha256), [65, 66].map(byte => hex(Buffer.alloc(300_000, byte))));
  } finally {
    plugin.onunload();
    await plugin.stopped;
    clearTimeout(keepAlive);
  }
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
  // Enough of an element for the recovery view: text, children and click listeners.
  class Element {
    constructor(tag, text = "") { Object.assign(this, { tag, text, children: [], listeners: [] }); }
    createEl(tag, { text } = {}) { const child = new Element(tag, text); this.children.push(child); return child; }
    addEventListener(type, listener) { if (type === "click") this.listeners.push(listener); }
    click() { for (const listener of this.listeners) listener({ stopPropagation() {} }); }
  }
  class Modal {
    contentEl = new Element("div");
    setTitle(title) { this.title = title; }
    open() { this.opened = true; }
    close() { this.onClose?.(); }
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
      // Electron delivers a message that transfers an ArrayBuffer from the renderer as null.
      const post = port2.postMessage.bind(port2);
      port2.postMessage = (data, transfer = []) => post(transfer.some(item => item instanceof ArrayBuffer) ? null : data);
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
    ? { Plugin, Notice, FileSystemAdapter, MarkdownView: class {}, TFile: class {}, Modal, ButtonComponent: class {} }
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

// Label of 05/12: a capture the storage refused for an error neither the limit nor the disk explains
// is not "full": the notice and the alert say the real reason and the action that fits, in French too.
test("a capture refused for a storage error names that reason and its action, in French when the interface is French", t => {
  const { create } = pluginFixture(fixture(t));
  const plugin = create();
  plugin.indicator = plugin.addStatusBarItem();
  plugin.unconfirmedLosses = 0;
  plugin.gaps = 0;
  const entry = { path: "Saved.md", origin: "editor-save", event: "modify" };
  plugin.french = () => true;
  plugin.capacityRefused(entry, "error");
  const text = plugin.capacityNotice.noticeEl.textContent;
  assert.doesNotMatch(text, /plein|maxBytes/);
  assert.match(text, /stockage du journal a refusé/);
  assert.match(text, /reprise contrôlée/);
  const finding = { kind: "verification-impossible", reasonCode: "journal-capacity", refusalCause: "error", path: "Saved.md",
    reason: "Save journal storage refused 1 version for an error neither the size limit nor the disk explains." };
  const shown = plugin.lossText(finding);
  assert.doesNotMatch(shown, /Save journal|plein|maxBytes/);
  assert.match(shown, /stockage du journal a refusé/);
  plugin.french = () => false;
  plugin.capacityRefused(entry, "error");
  assert.doesNotMatch(plugin.capacityNotice.noticeEl.textContent, /is full|maxBytes/);
  assert.match(plugin.capacityNotice.noticeEl.textContent, /storage refused/);
});

// X7 (R3 lot IV): a person's lift refused because the display is stale (CAUSE_STALE) reaches the extension as a
// 'disappearance-error'. Its notice is its own: never framed as a failed disappearance check, and it gives the
// dedicated reason (the cause changed since it was displayed), not the generic failure, which also says
// "suspension" and "revue". Both forms of the worker message: with its code, and by its text alone.
test("X7: a refused lift on a stale display gives the dedicated reason, in French when the interface is French", t => {
  const message = "Cause 1 changed since it was displayed (a new refusal or a new recovery): nothing was lifted; review it again";
  for (const sent of [{ code: "CAUSE_STALE" }, {}]) {
    for (const french of [true, false]) {
      const { create, notices } = pluginFixture(fixture(t));
      const plugin = create();
      Object.assign(plugin, { closing: false, checkNotices: new Map() });
      plugin.french = () => french;
      plugin.onWorkerMessage({ type: "disappearance-error", path: "agent write suspension", message, ...sent });
      const label = JSON.stringify({ ...sent, french }) + " " + JSON.stringify(notices);
      assert.equal(notices.length, 1, "one notice: " + label);
      assert.doesNotMatch(notices[0], /^Could not check save disappearances/, label);
      assert.match(notices[0], french ? /suspension|levée|revue/i : /suspension/i, label);
      assert.match(notices[0], french ? /rien n'a été levé, car la cause a changé depuis son affichage/
        : /nothing was lifted, because the cause changed since it was displayed/, "the dedicated reason: " + label);
      assert.doesNotMatch(notices[0], french ? /l'action n'a pas abouti/ : /the action did not go through/, "not the generic failure: " + label);
    }
  }
});

// The native save hook calls capture.submit, which is plugin.submit, right after Obsidian's
// own write. A full journal must not throw there nor hold the save.
test("a full journal never blocks, delays or fails a human save in Obsidian", async t => {
  const config = fixture(t);
  fs.mkdirSync(config.root, { recursive: true });
  fs.writeFileSync(path.join(config.root, "settings.json"), JSON.stringify({ maxBytes: 128 * 1024 }));
  const { create } = pluginFixture(config);
  const plugin = create();
  const keepAlive = setTimeout(() => {}, 30_000);
  const settled = () => plugin.pending.size === 0;
  const until = async (done, label) => {
    const deadline = performance.now() + 20_000;
    while (!done()) {
      if (performance.now() > deadline) assert.fail(label);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  plugin.onload();
  try {
    await until(() => plugin.directory, "the journal did not start");
    const save = (name, size) => {
      const started = performance.now();
      const id = plugin.submit({ path: name, event: "modify", origin: "editor-save", observedMs: Date.now() },
        Buffer.alloc(size, 65));
      assert.ok(performance.now() - started < 50, "a save waits on the journal");
      return id;
    };
    for (let i = 0; i < 8; i++) assert.ok(save("Large " + i + ".md", 40_000));
    await until(() => settled() && plugin.capacityNotice, "no refusal reached the interface");
    assert.match(plugin.capacityNotice.noticeEl.textContent, /Save journal is full/);
    // Saves made while the journal is full keep the same path: accepted at once, refused later.
    for (let i = 0; i < 20; i++) assert.ok(save("While full " + i + ".md", 40_000));
    await until(settled, "saves stayed queued behind a full journal");
    assert.ok(plugin.unconfirmedLosses > 0);
  } finally {
    plugin.onunload();
    await plugin.stopped;
    clearTimeout(keepAlive);
  }
});

// I5-v4: agents write through the Local REST API and the bridges. While the journal cannot
// guarantee its captures, those writes to notes are refused with the reason; a person's save, Obsidian
// itself and other plugins are never blocked.
test("agent writes to notes are refused while captures are not guaranteed, never a human save or another writer", async t => {
  const { installAgentGate, AGENT_WRITES_SUSPENDED } = require("../capture.cjs");
  const settings = ".obsidian/plugins/obsidian-local-rest-api/data.json";
  const disk = new Map([["Note.md", "Saved.\n"], ["Folder/Child.md", "Child.\n"], [settings, "{}"]]);
  const adapter = {
    files: { "Note.md": { type: "file" }, Folder: { type: "folder" }, "Folder/Child.md": { type: "file" } },
    async write(name, data) { disk.set(name, data); },
    async rename(from, to) { disk.set(to, disk.get(from)); disk.delete(from); },
    async remove(name) { for (const key of [...disk.keys()]) if (key === name || key.startsWith(name + "/")) disk.delete(key); },
  };
  const vault = {
    adapter, configDir: ".obsidian",
    modify(file, data) { return adapter.write(file.path, data); },
    create(name, data) { return adapter.write(name, data); },
    rename(file, to) { return adapter.rename(file.path, to); },
  };
  let reason = "the save journal is full: a capture or a check could not be recorded";
  const refused = [];
  const gate = installAgentGate(vault, undefined, { suspended: () => reason, onRefused: refusal => refused.push(refusal) });
  t.after(() => gate.uninstall());
  const file = { path: "Note.md" };
  const as = (caller, source) =>
    new Function("vault", "adapter", "file", source + "\n//# sourceURL=" + caller)(vault, adapter, file);
  const agent = source => as("plugin:obsidian-local-rest-api", source);
  const suspended = error => error.code === AGENT_WRITES_SUSPENDED && error.message.includes(reason) &&
    /Human saves in Obsidian continue/.test(error.message);

  await assert.rejects(agent('return vault.modify(file, "Agent.\\n");'), suspended);
  await assert.rejects(agent('return adapter.write("Note.md", "Agent.\\n");'), suspended);
  await assert.rejects(agent('return vault.create("New.md", "Agent.\\n");'), suspended);
  await assert.rejects(agent('return vault.rename(file, "Moved.md");'), suspended);
  await assert.rejects(agent('return adapter.remove("Folder");'), suspended);
  await assert.rejects(as("plugin:optimike-operon-bridge", 'return vault.modify(file, "Bridge.\\n");'), suspended);
  assert.deepEqual([...disk], [["Note.md", "Saved.\n"], ["Folder/Child.md", "Child.\n"], [settings, "{}"]], "nothing reached the disk");
  assert.deepEqual(refused.map(refusal => [refusal.agent, refusal.method, refusal.path]), [
    ["obsidian-local-rest-api", "modify", "Note.md"], ["obsidian-local-rest-api", "write", "Note.md"],
    ["obsidian-local-rest-api", "create", "New.md"], ["obsidian-local-rest-api", "rename", "Note.md"],
    ["obsidian-local-rest-api", "remove", "Folder"], ["optimike-operon-bridge", "modify", "Note.md"],
  ]);
  assert.ok(refused.every(refusal => refusal.reason === reason));

  // A person's save, Obsidian itself and another plugin go through while agents are suspended.
  await as("app.js", 'return vault.modify(file, "Human.\\n");');
  assert.equal(disk.get("Note.md"), "Human.\n");
  await as("plugin:templater-obsidian", 'return vault.modify(file, "Template.\\n");');
  assert.equal(disk.get("Note.md"), "Template.\n");
  // An agent plugin's own settings are not a note.
  await agent('return adapter.write("' + settings + '", "{\\"port\\":1}");');
  assert.equal(disk.get(settings), '{"port":1}');

  // Agent writes resume as soon as the journal guarantees captures again.
  reason = null;
  await agent('return vault.modify(file, "Agent.\\n");');
  assert.equal(disk.get("Note.md"), "Agent.\n");

  // A plugin that replaces a gated method bypasses the gate until the periodic repair wraps it again.
  reason = "the save journal is not ready";
  vault.modify = function replaced(target, data) { disk.set(target.path, data); return Promise.resolve(); };
  await agent('return vault.modify(file, "Bypass.\\n");');
  assert.equal(disk.get("Note.md"), "Bypass.\n");
  assert.equal(gate.repair(), true);
  await assert.rejects(agent('return vault.modify(file, "Agent.\\n");'), suspended);
  assert.equal(disk.get("Note.md"), "Bypass.\n");
  assert.equal(gate.repair(), false, "nothing left to repair");
});

// P1: another plugin wraps a gated method and keeps calling the gate underneath. The periodic repair
// puts the gate back on top; a save must then reach the disk exactly once, through the wrapper, with
// no gate → wrapper → gate loop, and agents stay refused.
test("a wrapper another plugin puts over the agent gate is repaired without a loop: one human write, agents still refused", async t => {
  const { installAgentGate, AGENT_WRITES_SUSPENDED } = require("../capture.cjs");
  const writes = [];
  const adapter = {
    files: { "Note.md": { type: "file" } },
    async write(name, data) { writes.push([name, data]); },
  };
  const vault = { adapter, configDir: ".obsidian", modify(file, data) { return adapter.write(file.path, data); } };
  const reason = "the save journal is full: a capture or a check could not be recorded";
  const gate = installAgentGate(vault, undefined, { suspended: () => reason });
  t.after(() => gate.uninstall());
  const file = { path: "Note.md" };
  const as = (caller, source) =>
    new Function("vault", "adapter", "file", source + "\n//# sourceURL=" + caller)(vault, adapter, file);
  const agent = source => as("plugin:obsidian-local-rest-api", source);
  const suspended = error => error.code === AGENT_WRITES_SUSPENDED;
  // Each wrapper counts its calls and stops a loop itself, so a regression fails instead of hanging.
  const wrap = (name, asynchronous) => {
    const below = adapter.write;
    const calls = { name, count: 0 };
    adapter.write = asynchronous
      ? async function (...args) {
        if (++calls.count > 20) throw new Error(name + " re-entered: the gate loops through the wrapper");
        await null;
        return below.apply(this, args);
      }
      : function (...args) {
        if (++calls.count > 20) throw new Error(name + " re-entered: the gate loops through the wrapper");
        return below.apply(this, args);
      };
    return calls;
  };

  const sync = wrap("sync-wrapper", false);
  assert.equal(gate.repair(), true, "the gate goes back on top of the wrapper");
  await as("app.js", 'return vault.modify(file, "Human 1.\\n");');
  assert.deepEqual(writes, [["Note.md", "Human 1.\n"]], "one human write reaches the disk");
  assert.equal(sync.count, 1, "the wrapper ran once");
  await assert.rejects(agent('return adapter.write("Note.md", "Agent.\\n");'), suspended);
  assert.equal(writes.length, 1, "the agent write did not reach the disk");
  assert.equal(gate.repair(), false, "nothing left to repair");
  await as("app.js", 'return vault.modify(file, "Human 2.\\n");');
  assert.deepEqual(writes.at(-1), ["Note.md", "Human 2.\n"]);
  assert.equal(writes.length, 2);

  // A second wrapper, asynchronous this time, over the repaired gate.
  const late = wrap("async-wrapper", true);
  assert.equal(gate.repair(), true);
  sync.count = 0;
  await as("app.js", 'return vault.modify(file, "Human 3.\\n");');
  assert.deepEqual(writes.slice(2), [["Note.md", "Human 3.\n"]], "one human write through both wrappers");
  assert.deepEqual([sync.count, late.count], [1, 1]);
  await assert.rejects(agent('return adapter.write("Note.md", "Agent.\\n");'), suspended);
  await assert.rejects(agent('return vault.modify(file, "Agent.\\n");'), suspended);
  assert.equal(writes.length, 3, "agents are still refused");
  assert.equal(gate.repair(), false, "nothing left to repair");

  // A replacement that drops the gate is still detected and gated again.
  adapter.write = async function replaced(name, data) { writes.push([name, data]); };
  assert.equal(gate.repair(), true, "a removed gate is detected");
  await assert.rejects(agent('return adapter.write("Note.md", "Agent.\\n");'), suspended);
  await as("app.js", 'return vault.modify(file, "Human 4.\\n");');
  assert.deepEqual(writes.slice(3), [["Note.md", "Human 4.\n"]]);

  // Uninstalled, every layer only passes through: one write.
  gate.uninstall();
  await agent('return adapter.write("Note.md", "Agent after.\\n");');
  assert.deepEqual(writes.slice(4), [["Note.md", "Agent after.\n"]]);
});

// HIGH-1 after P1: the agent gate and the capture hooks, installed and repaired in main.js order (gate,
// then hooks). A plugin that puts back a plain function under both must not leave the capture hooks
// bypassed with healthy() still true; a wrapper that keeps calling the hooks must not loop either.
test("the capture hooks are repaired over a new agent gate layer, without a loop through a wrapper", async t => {
  const { installAgentGate, installNativeCapture, AGENT_WRITES_SUSPENDED } = require("../capture.cjs");
  const file = { path: "Note.md" };
  let disk = "Original.\n";
  const diskWrites = [];
  const adapter = {
    files: { [file.path]: { type: "file" } },
    fsPromises: { async writeFile(_name, text) { disk = text; diskWrites.push(text); } },
    getBasePath: () => "vault",
    getFullPath: name => "vault/" + name,
    write(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); },
  };
  const vault = { adapter, configDir: ".obsidian", modify: (target, data) => adapter.write(target.path, data) };
  class View {
    constructor() { this.app = { vault }; this.file = file; this.data = ""; }
    setViewData(data) { this.data = data; }
    getViewData() { return this.data; }
    save() { return vault.modify(this.file, this.getViewData()); }
  }
  const before = adapter.write;
  const reason = "the save journal is full: a capture or a check could not be recorded";
  const gate = installAgentGate(vault, undefined, { suspended: () => reason });
  const captured = [];
  const hooks = installNativeCapture(vault, View.prototype, {
    snapshot: () => ({ result: Promise.resolve({ value: Buffer.from(disk) }), release() {} }),
    failed: assert.fail,
    submit(entry) { captured.push([entry.path, entry.origin]); return "c-" + Math.random(); },
  }, { runAsyncLinkUpdate: callback => callback([]) });
  t.after(() => { hooks.uninstall(); gate.uninstall(); });
  const as = (caller, source, ...values) =>
    new Function("view", "text", "adapter", source + "\n//# sourceURL=" + caller)(...values);
  const view = new View();
  let n = 0;
  const humanSave = async () => {
    const text = "Human " + ++n + ".\n";
    captured.length = 0;
    diskWrites.length = 0;
    as("app.js", "return view.setViewData(text);", view, text);
    await as("app.js", "return view.save();", view);
    assert.deepEqual(diskWrites, [text], "one human save reaches the disk once");
    return captured.slice();
  };
  const agentRefused = async () => {
    const written = diskWrites.length;
    await assert.rejects(as("plugin:obsidian-local-rest-api", 'return adapter.write("Note.md", text);',
      undefined, "Agent.\n", adapter), error => error.code === AGENT_WRITES_SUSPENDED);
    assert.equal(diskWrites.length, written, "the agent write did not reach the disk");
  };
  const tick = () => [gate.repair(), hooks.repair()];

  const expected = await humanSave();
  assert.deepEqual(expected.at(-1), ["Note.md", "editor-save"], "the save is captured");
  await agentRefused();

  // A plugin puts back a plain function that calls what was there before both of us.
  for (let cycle = 0; cycle < 10; cycle++) {
    adapter.write = function plainReplacement(name, text) { return before.call(this, name, text); };
    assert.equal(gate.repair(), true, "the gate goes back on top of the replacement");
    assert.equal(hooks.healthy(), false, "the capture hooks are bypassed and say so");
    assert.equal(hooks.repair(), true, "the capture hooks go back on top");
    assert.equal(hooks.healthy(), true);
    assert.deepEqual(await humanSave(), expected, "the save is captured again");
    await agentRefused();
    assert.deepEqual(tick(), [false, false], "nothing left to repair, nothing stacks");
  }

  // A wrapper that keeps calling the capture hooks, synchronous then asynchronous. Each counts its
  // calls and stops a loop itself, so a regression fails instead of hanging.
  const wrap = (name, asynchronous, options) => {
    const below = adapter.write;
    const calls = { count: 0 };
    adapter.write = asynchronous
      ? async function (...args) {
        if (++calls.count > 20) throw new Error(name + " re-entered: the hooks loop through the wrapper");
        await null;
        return below.apply(this, args);
      }
      : function (...args) {
        if (++calls.count > 20) throw new Error(name + " re-entered: the hooks loop through the wrapper");
        return below.apply(this, options ? [args[0], args[1], options] : args);
      };
    return calls;
  };
  const sync = wrap("sync-wrapper", false);
  tick();
  assert.equal(hooks.healthy(), true);
  assert.deepEqual(await humanSave(), expected, "one capture through the wrapper");
  assert.equal(sync.count, 1, "the wrapper ran once");
  await agentRefused();
  const late = wrap("async-wrapper", true);
  tick();
  sync.count = 0;
  assert.deepEqual(await humanSave(), expected, "one capture through both wrappers");
  assert.deepEqual([sync.count, late.count], [1, 1]);
  await agentRefused();
  // A third wrapper that passes options of its own down to the hooks.
  const extra = wrap("options-wrapper", false, { mtime: 1 });
  tick();
  for (let cycle = 0; cycle < 10; cycle++) assert.deepEqual(tick(), [false, false], "nothing stacks");
  sync.count = late.count = 0;
  assert.deepEqual(await humanSave(), expected, "one capture through three wrappers");
  assert.deepEqual([sync.count, late.count, extra.count], [1, 1, 1]);
  await agentRefused();

  // A replacement that drops the gate and the hooks is detected; agents stay refused.
  adapter.write = function replaced(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); };
  assert.deepEqual(tick(), [true, true], "a removed gate and removed hooks are detected");
  await agentRefused();
  assert.deepEqual(await humanSave(), expected);

  // Uninstalled, every layer only passes through: one write, no loop.
  hooks.uninstall();
  gate.uninstall();
  diskWrites.length = 0;
  await as("plugin:obsidian-local-rest-api", 'return adapter.write("Note.md", text);', undefined, "Agent after.\n", adapter);
  assert.deepEqual(diskWrites, ["Agent after.\n"]);
});

test("each lost capture guarantee suspends agent writes with its own reason", t => {
  const { create } = pluginFixture(fixture(t));
  const plugin = create();
  const healthy = () => Object.assign(plugin, {
    closing: false, unavailable: false, directory: "journal", nativeCapture: {}, gapActive: false,
    capacity: { saturated: false, refusals: 0, upgradeBlocked: false, storageFull: false, unreadable: false },
    pending: new Map(), queuedBytes: 0, queueLimit: 64 * 1024 * 1024,
  });
  healthy();
  assert.equal(plugin.agentWriteSuspension(), null);
  const cases = [
    [() => { plugin.closing = true; }, /stopping/],
    [() => { plugin.unavailable = true; }, /cannot be read or written/],
    [() => { plugin.directory = undefined; }, /not ready/],
    [() => { plugin.nativeCapture = null; }, /native write capture is inactive/],
    [() => { plugin.capacity = null; }, /has not reported its capacity/],
    [() => { plugin.capacity = { ...plugin.capacity, saturated: true, unreadable: true, reason: "SQLITE_CORRUPT" }; }, /cannot read its database \(SQLITE_CORRUPT\)/],
    [() => { plugin.capacity = { ...plugin.capacity, saturated: true, refusals: 1 }; }, /journal is full/],
    [() => { plugin.capacity = { ...plugin.capacity, saturated: true, storageFull: true }; }, /journal is full/],
    [() => { plugin.capacity = { ...plugin.capacity, saturated: true, upgradeBlocked: true }; }, /journal is full/],
    [() => { plugin.gapActive = true; plugin.lastGap = "Journal worker unavailable"; }, /capture could not be confirmed: Journal worker unavailable/],
    [() => { for (let i = 0; i < 256; i++) plugin.pending.set(i, {}); }, /capture queue is full/],
    [() => { plugin.queuedBytes = plugin.queueLimit; }, /capture queue is full/],
  ];
  for (const [lose, reason] of cases) {
    healthy();
    lose();
    assert.match(plugin.agentWriteSuspension() ?? "", reason);
  }
  healthy();
  plugin.french = () => true;
  plugin.capacity = { ...plugin.capacity, saturated: true };
  assert.match(plugin.agentWriteSuspension(), /journal de sauvegarde est plein/);
});

test("a full journal suspends agent writes with a visible reason, keeps human saves and resumes once handled", async t => {
  const config = fixture(t);
  fs.mkdirSync(config.root, { recursive: true });
  const setLimit = maxBytes => fs.writeFileSync(path.join(config.root, "settings.json"), JSON.stringify({ maxBytes }));
  setLimit(128 * 1024);
  // Native capture is simulated as active; the gate, the worker and the journal are real.
  const { create } = pluginFixture(config, undefined, {
    installCapture: () => ({ uninstall() {}, healthy: () => true, repair: () => false, duringEvent() {} }),
  });
  const keepAlive = setTimeout(() => {}, 60_000);
  const until = async (done, label) => {
    const deadline = performance.now() + 20_000;
    while (!done()) {
      if (performance.now() > deadline) assert.fail(label);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const disk = new Map();
  const start = () => {
    const plugin = create();
    const vault = plugin.app.vault;
    Object.assign(vault.adapter, { files: {}, async write(name, data) { disk.set(name, data); } });
    vault.configDir = ".obsidian";
    vault.modify = (file, data) => vault.adapter.write(file.path, data);
    // This fixture has no DOM to display alerts; a display failure would itself suspend agents.
    plugin.showDisappearances = async () => {};
    const seen = [];
    const onWorkerMessage = plugin.onWorkerMessage;
    plugin.onWorkerMessage = function (message) {
      if (message.type === "open-disappearances") seen.push(...message.findings);
      return onWorkerMessage.call(this, message);
    };
    plugin.onload();
    return { plugin, seen };
  };
  const as = (plugin, caller, text) => new Function("vault", "file", "text",
    "return vault.modify(file, text);\n//# sourceURL=" + caller)(plugin.app.vault, { path: "Note.md" }, text);
  const agent = (plugin, text) => as(plugin, "plugin:obsidian-local-rest-api", text);
  const human = (plugin, text) => as(plugin, "app.js", text);
  const code = "SAVE_JOURNAL_AGENT_WRITES_SUSPENDED";
  let { plugin, seen } = start();
  try {
    // Before the journal is ready, agents wait and a person's save goes through.
    await assert.rejects(agent(plugin, "Early agent.\n"), { code, message: /not ready/ });
    await human(plugin, "Early human.\n");
    assert.equal(disk.get("Note.md"), "Early human.\n");
    await until(() => plugin.directory && plugin.capacity, "the journal did not start");
    await agent(plugin, "Agent.\n");
    assert.equal(disk.get("Note.md"), "Agent.\n");

    const save = (name, size) => plugin.submit({ path: name, event: "modify", origin: "editor-save", observedMs: Date.now() },
      Buffer.alloc(size, 65));
    for (let i = 0; i < 8; i++) assert.ok(save("Large " + i + ".md", 40_000));
    await until(() => plugin.pending.size === 0 && plugin.capacity.saturated, "the journal never reported it was full");
    await assert.rejects(agent(plugin, "Agent while full.\n"), { code, message: /journal is full/ });
    assert.equal(disk.get("Note.md"), "Agent.\n", "the refused agent write never reached the note");
    assert.equal(plugin.agentRefusals, 2, "the early refusal and this one");
    assert.deepEqual([plugin.lastAgentRefusal.agent, plugin.lastAgentRefusal.method, plugin.lastAgentRefusal.path],
      ["obsidian-local-rest-api", "modify", "Note.md"]);
    assert.match(plugin.agentNotice.noticeEl.textContent,
      /agent writes suspended \(obsidian-local-rest-api, Note\.md\)\. Reason: the save journal is full/);
    assert.match(plugin.capacityNotice.noticeEl.textContent, /Save journal is full/);
    // A person's save is never blocked by a full journal.
    await human(plugin, "Human while full.\n");
    assert.equal(disk.get("Note.md"), "Human while full.\n");

    // Recovery as documented: raise maxBytes, reload, mark the refusals handled.
    plugin.onunload();
    await plugin.stopped;
    setLimit(4 * 1024 * 1024);
    ({ plugin, seen } = start());
    await until(() => plugin.directory && plugin.capacity, "the journal did not restart");
    assert.equal(plugin.capacity.saturated, true, "an unhandled refusal outlives the reload");
    await assert.rejects(agent(plugin, "Agent after reload.\n"), { code, message: /journal is full/ });
    await until(() => seen.some(finding => finding.reasonCode === "journal-capacity"), "the refusals are listed for the person");
    const refusals = seen.filter(finding => finding.reasonCode === "journal-capacity");
    plugin.send({ type: "resolve-disappearances", findings: refusals.map(({ seq, triggerSeq }) => ({ seq, triggerSeq })), reason: "ignored" });
    await until(() => plugin.capacity && !plugin.capacity.saturated, "handling the refusals did not restore the guarantees");
    await agent(plugin, "Agent resumed.\n");
    assert.equal(disk.get("Note.md"), "Agent resumed.\n");
  } finally {
    plugin.onunload();
    await plugin.stopped;
    clearTimeout(keepAlive);
  }
});

const buttons = modal => modal.contentEl.children.filter(element => element.tag === "button");
const texts = modal => modal.contentEl.children.map(element => element.text);

test("the recovery view offers Confirm deletion apart from Ignore, and shows a recovery", async t => {
  const { create } = pluginFixture(fixture(t));
  const plugin = create();
  const sent = [];
  plugin.send = message => sent.push(message);
  plugin.french = () => true;
  const savedAt = new Date(start).toISOString();
  const deleted = { seq: 4, triggerSeq: 7, path: "Gone.md", savedAt, event: "modify", sha256: "a".repeat(64),
    details: { missing: ["Saved line"], revived: [] }, confirmableDeletion: 7 };
  const recovered = { seq: 5, triggerSeq: 8, path: "Back.md", savedAt, event: "modify", sha256: "b".repeat(64),
    details: { missing: ["Saved line"], revived: [] }, recoveredAt: savedAt, recoveredSeq: 9 };
  // The view renders in short turns: wait until it is complete.
  await plugin.reviewLosses([deleted, recovered], undefined, [], [{ seq: 11, path: "Phone.md", deletedAt: savedAt, versions: 1 }]);
  const view = plugin.lossReview;
  assert.deepEqual(buttons(view).map(button => button.text), [
    "Télécharger la version sauvegardée", "Marquer comme restaurée", "Ignorer l’alerte", "Confirmer la suppression",
    "Télécharger la version sauvegardée", "Marquer comme restaurée", "Ignorer l’alerte",
    "Confirmer la suppression",
  ]);
  assert.ok(texts(view).some(text => /^Récupérée : la note contient de nouveau la version sauvegardée/.test(text)));
  assert.ok(texts(view).includes("Suppressions non confirmées"));
  const confirms = buttons(view).filter(button => button.text === "Confirmer la suppression");
  for (const button of confirms) button.click();
  buttons(view).find(button => button.text === "Ignorer l’alerte").click();
  assert.deepEqual(sent, [{ type: "confirm-deletion", seq: 7 }, { type: "confirm-deletion", seq: 11 },
    { type: "resolve-disappearance", seq: 4, triggerSeq: 7, reason: "ignored" }]);
});

test("confirming a deletion from the recovery view goes through the worker", async t => {
  const config = fixture(t);
  const { create } = pluginFixture(config);
  const plugin = create();
  plugin.french = () => true;
  const keepAlive = setTimeout(() => {}, 30_000);
  const until = async (done, label) => {
    const deadline = performance.now() + 20_000;
    while (!done()) {
      if (performance.now() > deadline) assert.fail(label);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  plugin.onload();
  try {
    await until(() => plugin.directory, "the journal did not start");
    plugin.submit({ path: "Phone.md", event: "create", origin: "external", observedMs: Date.now() }, "Phone note\n");
    plugin.submit({ path: "Phone.md", event: "delete", origin: "external", observedMs: Date.now() }, null);
    await until(() => plugin.pending.size === 0, "captures stayed queued");
    plugin.send({ type: "open-disappearances" });
    await until(() => plugin.lossReview, "the recovery view did not open");
    const first = plugin.lossReview;
    assert.ok(texts(first).includes("Suppressions non confirmées"));
    assert.ok(texts(first).some(text => text.startsWith("Phone.md · ")));
    buttons(first).find(button => button.text === "Confirmer la suppression").click();
    await until(() => plugin.lossReview && plugin.lossReview !== first, "the recovery view was not refreshed");
    assert.equal(texts(plugin.lossReview).includes("Suppressions non confirmées"), false);
  } finally {
    plugin.onunload();
    await plugin.stopped;
    clearTimeout(keepAlive);
  }
});

// Surface of the 05/12 (S1-S3): a publication to verify is an uncertainty, not a loss. The review
// shows it in its own section with the plan, its state, the reason, the kept copy and the status
// action; it is never listed or counted among the losses.
const publicationCopy = "Octets publiés par l'agent\n";
function publicationNotice(overrides = {}) {
  const sha = hex(publicationCopy);
  return { kind: "verification-impossible", reasonCode: "publication-unverified", author: "agent", planId: "plan-surface",
    state: "diverged", copy: "intact", seq: 0, triggerSeq: -2_000_000_000_001, path: "Agents/Surface.md",
    origin: "external", event: "create", savedAt: new Date(start).toISOString(), sha256: sha, size: Buffer.byteLength(publicationCopy),
    notifiedAt: null, reason: "Publication to verify (plan plan-surface): another version reached Agents/Surface.md before any server " +
      "confirmed it. Its exact bytes are kept in this journal (SHA-256 " + sha + ", " + Buffer.byteLength(publicationCopy) +
      " bytes): node reader.cjs get \"C:\\journal\" " + sha + ". Ask the server for obsidian_note_create_status on this plan; it never writes again.",
    ...overrides };
}

test("D1: the review shows publications to verify in their own section, apart from the losses, with the five elements", async t => {
  const { create } = pluginFixture(fixture(t));
  const plugin = create();
  const sent = [];
  plugin.send = message => sent.push(message);
  plugin.directory = "C:\\journal";
  const savedAt = new Date(start).toISOString();
  const loss = { seq: 4, triggerSeq: 7, path: "Lost.md", savedAt, event: "modify", sha256: "a".repeat(64),
    details: { missing: ["Saved line"], revived: [] } };
  const open = publicationNotice({ abandonedAt: savedAt });
  const closed = publicationNotice({ planId: "plan-closed", triggerSeq: -2_000_000_000_002, path: "Agents/Closed.md",
    resolvedAt: savedAt, resolution: "ignored" });
  for (const french of [true, false]) {
    plugin.french = () => french;
    sent.length = 0;
    await plugin.reviewLosses([loss], undefined, [closed], [], [open]);
    const view = plugin.lossReview;
    const all = texts(view);
    const heading = french ? "Publications à vérifier" : "Publications to verify";
    const at = all.indexOf(heading);
    assert.ok(at > 0, "a section of its own: " + JSON.stringify(all));
    const before = all.slice(0, at);
    assert.ok(before.some(text => text.startsWith("Lost.md · ")), "the loss stays in the loss list");
    assert.ok(!before.some(text => text.includes("Agents/Surface.md") || text.includes("plan-surface")),
      "the publication is not listed among the losses");
    const section = all.slice(at).join("\n");
    assert.match(section, /plan-surface/, "the plan");
    assert.match(section, french ? /État : diverged/ : /State: diverged/, "the state");
    assert.match(section, french ? /abandonn/ : /abandoned/, "an abandonment is named");
    assert.match(section, french ? /une autre version a atteint Agents\/Surface\.md/ : /another version reached Agents\/Surface\.md/, "the reason");
    assert.ok(section.includes(open.sha256) && section.includes(String(open.size)), "the kept copy's digest and size");
    assert.ok(section.includes("node reader.cjs get \"C:\\journal\" " + open.sha256), "the store's restore command");
    assert.match(section, /obsidian_note_create_status/, "the status action");
    assert.ok(all.includes(french ? "Alertes closes" : "Closed alerts"));
    assert.ok(all.slice(all.indexOf(french ? "Alertes closes" : "Closed alerts")).some(text => text.includes("plan-closed")),
      "a handled publication stays as history with its plan");
    const labels = buttons(view).map(button => button.text);
    const download = french ? "Télécharger la copie gardée" : "Download kept copy";
    const handled = french ? "Marquer comme traitée" : "Mark as handled";
    assert.ok(labels.includes(download) && labels.includes(handled), JSON.stringify(labels));
    buttons(view).find(button => button.text === handled).click();
    plugin.downloads = new Map();
    buttons(view).find(button => button.text === download).click();
    assert.deepEqual(sent.map(({ id, ...message }) => message), [
      { type: "resolve-disappearance", seq: 0, triggerSeq: open.triggerSeq, reason: "ignored" },
      { type: "restore-disappearance", seq: 0, triggerSeq: open.triggerSeq },
    ]);
  }
});

test("D1: the worker publishes open publications to verify; one notice each, apart from the losses, handled into history", async t => {
  const config = fixture(t);
  const other = "Autre version arrivée avant toute confirmation\n";
  {
    const journal = openJournal(config);
    try {
      const bytes = Buffer.from(publicationCopy);
      journal.preparePublication({ planId: "plan-worker", vaultId: vaultIdFor(config.vault), path: "Agents/Worker.md",
        bytes, sha256: hex(publicationCopy), baseSha256: null, observedMs: Date.now() });
      fs.mkdirSync(path.join(config.vault, "Agents"));
      fs.writeFileSync(path.join(config.vault, "Agents/Worker.md"), other);
      journal.append({ path: "Agents/Worker.md", event: "create", origin: "external", observedMs: Date.now(), bytes: Buffer.from(other) });
      assert.equal(journal.publicationsToVerify()[0]?.state, "diverged");
    } finally { journal.close(); }
  }
  const { create, window } = pluginFixture(config);
  class Element {
    constructor(tag, text = "") { Object.assign(this, { tag, text, children: [], listeners: [] }); }
    createEl(tag, { text } = {}) { const child = new Element(tag, text); this.children.push(child); return child; }
    addEventListener(type, listener) { if (type === "click") this.listeners.push(listener); }
    click() { for (const listener of this.listeners) listener({ stopPropagation() {} }); }
  }
  window.document = { createDocumentFragment: () => new Element("fragment") };
  const plugin = create();
  const messages = [];
  const received = [];
  const onWorkerMessage = plugin.onWorkerMessage;
  plugin.onWorkerMessage = function (message) {
    messages.push(message);
    if (message.type === "restored-disappearance") { received.push(message); return; }
    return onWorkerMessage.call(this, message);
  };
  const keepAlive = setTimeout(() => {}, 30_000);
  const until = async (done, label) => {
    const deadline = performance.now() + 20_000;
    while (!done()) {
      if (performance.now() > deadline) assert.fail(label);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  plugin.onload();
  try {
    await until(() => plugin.directory, "the journal did not start");
    await until(() => messages.some(message => message.type === "open-disappearances"), "no startup alerts");
    const startup = messages.find(message => message.type === "open-disappearances");
    assert.deepEqual(startup.findings, [], "the publication is not a loss alert");
    const [notice, ...more] = startup.publications ?? [];
    assert.deepEqual(more, []);
    assert.equal(notice?.planId, "plan-worker", "the worker publishes the open publication to verify");
    assert.equal(notice.state, "diverged");
    await until(() => messages.some(message => message.type === "disappearances-notified"), "the notice was not marked shown");
    assert.equal(plugin.lossNotices.size, 0, "no loss notice");
    assert.equal(plugin.publicationNotices?.size, 1, "one notice for the publication");
    const shown = [...plugin.publicationNotices.values()][0].noticeEl.textContent;
    assert.ok(shown.children.some(child => /Agents\/Worker\.md/.test(child.text)), "the notice names the note");
    // Shown once: the next listing carries notifiedAt and adds no notice.
    plugin.send({ type: "open-disappearances" });
    await until(() => plugin.lossReview, "the review did not open");
    const listing = messages.findLast(message => message.type === "open-disappearances" && message.list);
    assert.ok(listing.publications[0].notifiedAt);
    assert.equal(plugin.publicationNotices.size, 1);
    assert.ok(texts(plugin.lossReview).includes("Publications to verify"));
    // The kept copy comes back through the same means as a lost version.
    plugin.requestRecovery(notice);
    await until(() => received.length, "no recovery bytes");
    assert.equal(Buffer.from(received[0].bytes).toString(), publicationCopy);
    plugin.downloads.clear();
    const first = plugin.lossReview;
    plugin.send({ type: "resolve-disappearance", seq: notice.seq, triggerSeq: notice.triggerSeq, reason: "restored" });
    await until(() => plugin.lossReview && plugin.lossReview !== first, "the review was not refreshed");
    const after = messages.findLast(message => message.type === "open-disappearances" && message.list);
    assert.deepEqual(after.publications, [], "handled, the notice closes");
    const history = after.history.find(finding => finding.planId === "plan-worker");
    assert.equal(history?.resolution, "restored", "and stays in the closed alerts with its resolution");
    assert.equal(texts(plugin.lossReview).includes("Publications to verify"), false);
  } finally {
    plugin.onunload();
    await plugin.stopped;
    clearTimeout(keepAlive);
  }
  // Handling settles nothing and writes nothing in the vault.
  const journal = openJournal(config);
  try {
    const kept = journal.preparedStatus("plan-worker");
    assert.equal(kept.publishedSeq, undefined, "never a confirmation");
    assert.equal(kept.abandonedAt, undefined, "never an abandonment");
    assert.equal(kept.copy, "intact");
    assert.equal(fs.readFileSync(path.join(config.vault, "Agents/Worker.md"), "utf8"), other);
  } finally { journal.close(); }
});

// Administration of the 05/12 (E1, E3). The controlled recovery and the person's decision on a cause
// the recovery could not attest are reachable from Obsidian: the worker runs the recovery of refused
// captures by itself after each check pass, the alert review shows the suspension in its own section,
// and only a cause found unattested offers a decision, after an explicit confirmation.
function failNextBegin() {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") {
      DatabaseSync.prototype.exec = exec;
      throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
    }
    return exec.call(this, sql);
  };
  return () => { DatabaseSync.prototype.exec = exec; };
}
class FragmentElement {
  constructor(tag, text = "") { Object.assign(this, { tag, text, children: [], listeners: [] }); }
  createEl(tag, { text } = {}) { const child = new FragmentElement(tag, text); this.children.push(child); return child; }
  addEventListener(type, listener) { if (type === "click") this.listeners.push(listener); }
  click() { for (const listener of this.listeners) listener({ stopPropagation() {} }); }
}
const vaultTree = vault => fs.readdirSync(vault, { recursive: true }).sort()
  .map(name => [name, fs.statSync(path.join(vault, name)).isFile() ? fs.readFileSync(path.join(vault, name)).toString("hex") : null]);
// Rows of a review section, from its heading to the next h2.
function reviewSection(modal, heading) {
  const rows = modal.contentEl.children;
  const at = rows.findIndex(row => row.tag === "h2" && row.text === heading);
  if (at < 0) return null;
  const end = rows.findIndex((row, index) => index > at && row.tag === "h2");
  return rows.slice(at, end < 0 ? undefined : end);
}
// The blocks of a section: each h3 with the rows and buttons that follow it.
const reviewBlocks = rows => rows.reduce((blocks, row) => {
  if (row.tag === "h3") blocks.push({ heading: row.text, rows: [], buttons: [] });
  else if (blocks.length) blocks.at(-1)[row.tag === "button" ? "buttons" : "rows"].push(row);
  return blocks;
}, []);
async function pluginUntil(done, label) {
  const deadline = performance.now() + 20_000;
  while (!done()) {
    if (performance.now() > deadline) assert.fail(label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("E1: the recovery runs by itself; an unattested capture is lifted only by a confirmed decision; a preparation is not marked by the automatic pass", async t => {
  const config = fixture(t);
  const versionA = "Version refusée de A, inchangée depuis\n";
  const versionB = "Version refusée de B\n";
  const changedB = "B modifiée après le refus\n";
  const planBytes = Buffer.from("Octets du plan refusé\n");
  fs.writeFileSync(path.join(config.vault, "A.md"), versionA);
  fs.writeFileSync(path.join(config.vault, "B.md"), versionB);
  {
    // Another connection to the same journal is refused by its storage, as in W1 to W4.
    const journal = openJournal(config);
    try {
      for (const [name, text] of [["A.md", versionA], ["B.md", versionB]]) {
        const restore = failNextBegin();
        try {
          assert.throws(() => journal.append({ path: name, event: "create", origin: "editor-save", observedMs: Date.now(),
            bytes: Buffer.from(text) }), { code: "JOURNAL_CAPACITY" });
        } finally { restore(); }
      }
      const restore = failNextBegin();
      try {
        assert.throws(() => journal.preparePublication({ planId: "plan-e1", vaultId: vaultIdFor(config.vault), path: "Agents/E1.md",
          bytes: planBytes, sha256: sha256(planBytes), baseSha256: null, observedMs: Date.now() }), { code: "JOURNAL_CAPACITY" });
      } finally { restore(); }
      assert.deepEqual(journal.refusalCauses().map(cause => [cause.kind, cause.path, cause.attestation]),
        [["capture", "A.md", null], ["capture", "B.md", null], ["preparation", "Agents/E1.md", null]]);
    } finally { journal.close(); }
  }
  // The note B changes after its refusal: the refused version can no longer be attested.
  fs.writeFileSync(path.join(config.vault, "B.md"), changedB);
  const vaultBefore = vaultTree(config.vault);

  const { create, window, notices } = pluginFixture(config);
  window.document = { createDocumentFragment: () => new FragmentElement("fragment") };
  const plugin = create();
  const causeMessages = [];
  const onWorkerMessage = plugin.onWorkerMessage;
  plugin.onWorkerMessage = function (message) {
    if (Array.isArray(message.causes)) causeMessages.push(message.causes);
    return onWorkerMessage.call(this, message);
  };
  const causes = () => causeMessages.at(-1) ?? [];
  const causeOf = name => causes().find(cause => cause.path === name);
  const keepAlive = setTimeout(() => {}, 30_000);
  plugin.onload();
  try {
    await pluginUntil(() => plugin.directory, "the journal did not start");
    await pluginUntil(() => causeOf("A.md")?.liftedAt && causeOf("B.md")?.attestation === "unattested",
      "the automatic recovery did not run: " + JSON.stringify(causes()));
    assert.equal(causeOf("A.md").liftedBy, "proof");
    assert.equal(causeOf("A.md").proof, "exact-version", "the unchanged note proves its refused version");
    assert.equal(causeOf("B.md").liftedAt, undefined, "a changed note proves nothing");
    assert.equal(causeOf("B.md").currentSha256, hex(changedB));
    assert.equal(causeOf("Agents/E1.md").attestation, null, "the automatic pass cannot ask for plan bytes: it does not mark the plan");
    assert.deepEqual(vaultTree(config.vault), vaultBefore, "the recovery never writes in the vault");
    // A notice while a cause is active, as for the loss alerts.
    await plugin.alertDisplay;
    const notice = plugin.suspensionNotice?.noticeEl.textContent;
    assert.ok(notice, "a notice for the suspension: " + notices.length);
    assert.match(notice.children[0].text, /^Agent writes suspended · 2 causes$/);

    plugin.send({ type: "open-disappearances" });
    await pluginUntil(() => plugin.lossReview && reviewSection(plugin.lossReview, "Agent writes suspended"), "no suspension section");
    let view = plugin.lossReview;
    const section = reviewSection(view, "Agent writes suspended");
    assert.equal(reviewSection(view, "Publications to verify"), null, "neither a publication to verify");
    const blocks = reviewBlocks(section);
    const blockB = blocks.find(block => block.heading === "Refused capture · B.md");
    const blockPlan = blocks.find(block => block.heading === "Refused preparation · Agents/E1.md");
    assert.ok(blockB && blockPlan, JSON.stringify(blocks.map(block => block.heading)));
    const textB = blockB.rows.map(row => row.text).join("\n");
    assert.match(textB, new RegExp("Refused version: SHA-256 " + hex(versionB) + ", " + Buffer.byteLength(versionB) + " bytes"));
    assert.match(textB, /Refused at .+ · Refusals: 1/);
    assert.match(textB, /Attestation: not attested/);
    assert.match(textB, new RegExp(hex(changedB)), "what the note holds now");
    const textPlan = blockPlan.rows.map(row => row.text).join("\n");
    assert.match(textPlan, /Plan: plan-e1/);
    assert.match(textPlan, new RegExp("SHA-256 " + sha256(planBytes) + ", " + planBytes.byteLength + " bytes"));
    assert.match(textPlan, /Attestation: awaiting the controlled recovery/);
    const decision = "Lift the suspension (decision)";
    const recovery = "Run the controlled recovery again";
    assert.deepEqual(blockB.buttons.map(button => button.text), [recovery, decision]);
    assert.deepEqual(blockPlan.buttons.map(button => button.text), [recovery], "no decision on a cause awaiting its recovery");
    assert.equal(blocks.flatMap(block => block.buttons).filter(button => button.text === decision).length, 1);
    const history = reviewBlocks(reviewSection(view, "Suspension history") ?? []);
    const liftedA = history.find(block => /^Lifted · Refused capture · A\.md · /.test(block.heading));
    assert.ok(liftedA, "the lifted cause is in the history: " + JSON.stringify(history.map(block => block.heading)));
    assert.match(liftedA.rows.map(row => row.text).join("\n"), /Lifted by the proof: the exact refused version was recorded/);

    // The decision asks first what the person decides; nothing is sent before the confirmation.
    const sent = [];
    const send = plugin.send;
    plugin.send = message => { sent.push(message); return send.call(plugin, message); };
    blockB.buttons.find(button => button.text === decision).click();
    const confirm = plugin.suspensionConfirm;
    assert.ok(confirm?.opened, "a confirmation opens");
    const confirmText = confirm.contentEl.children.map(row => row.text).join("\n");
    assert.match(confirmText, /is not attested/);
    assert.match(confirmText, /Agent writes will resume without this proof/);
    assert.deepEqual(sent, [], "nothing is decided before the confirmation");
    confirm.contentEl.children.find(row => row.tag === "button" && row.text === "Confirm the lift").click();
    // CR2 (05/12): the decision carries what the person saw, so the journal refuses it if the cause changed since.
    const shownB = causeOf("B.md");
    assert.deepEqual(sent, [{ type: "resolve-refusal-cause", id: shownB.id, resolution: "accepted-unattested",
      expected: { count: shownB.count, refusedAt: shownB.refusedAt, attestedAt: shownB.attestedAt } }]);
    await pluginUntil(() => causeOf("B.md")?.liftedAt, "the decision did not lift the cause");
    await pluginUntil(() => plugin.lossReview !== view && reviewSection(plugin.lossReview, "Suspension history"), "the review was not refreshed");
    view = plugin.lossReview;
    const liftedB = reviewBlocks(reviewSection(view, "Suspension history")).find(block => /^Lifted · Refused capture · B\.md · /.test(block.heading));
    assert.match(liftedB.rows.map(row => row.text).join("\n"), /Lifted by a person’s decision: the refused version was never attested\. Resolution: accepted-unattested/);

    // The preparation: the recovery from the review declares its bytes unavailable, after a confirmation.
    sent.length = 0;
    const planBlock = reviewBlocks(reviewSection(view, "Agent writes suspended")).find(block => block.heading === "Refused preparation · Agents/E1.md");
    planBlock.buttons.find(button => button.text === recovery).click();
    assert.deepEqual(sent, [], "declaring the plan bytes unavailable asks first");
    plugin.suspensionConfirm.contentEl.children.find(row => row.tag === "button" && row.text === "Declare unavailable and run the recovery").click();
    assert.deepEqual(sent, [{ type: "recover-refusals", plansUnavailable: true }]);
    await pluginUntil(() => causeOf("Agents/E1.md")?.attestation === "unattested", "the plan did not become unattested");
    assert.equal(causeOf("Agents/E1.md").liftedAt, undefined, "unattested, it stays active");
    assert.deepEqual(vaultTree(config.vault), vaultBefore, "nothing was written in the vault");
  } finally {
    plugin.onunload();
    await plugin.stopped;
    clearTimeout(keepAlive);
  }
  const journal = openJournal(config);
  try {
    const all = journal.refusalCauses({ history: true });
    const b = all.find(cause => cause.path === "B.md");
    assert.equal(b.liftedBy, "person");
    assert.equal(b.proof, "unattested");
    assert.equal(b.resolution, "accepted-unattested");
    assert.equal(all.find(cause => cause.path === "A.md").proof, "exact-version");
    // W2: lifting a cause never handles its refusal alert.
    const refusals = journal.openDisappearances().filter(finding => finding.reasonCode === "journal-capacity");
    assert.ok(refusals.some(finding => finding.path === "B.md"), "the refusal alert of B stays open: " + JSON.stringify(refusals.map(f => f.path)));
    assert.equal(journal.capacityStatus().saturated, true, "the open alerts and the plan still suspend agent writes");
  } finally { journal.close(); }
});

test("E3: an open publication to verify, already shown, is announced again at startup; a handled one is not", async t => {
  const config = fixture(t);
  {
    const journal = openJournal(config);
    try {
      fs.mkdirSync(path.join(config.vault, "Agents"));
      for (const planId of ["plan-open", "plan-handled"]) {
        const name = "Agents/" + planId + ".md";
        const bytes = Buffer.from(publicationCopy + planId);
        journal.preparePublication({ planId, vaultId: vaultIdFor(config.vault), path: name, bytes, sha256: sha256(bytes),
          baseSha256: null, observedMs: Date.now() });
        fs.writeFileSync(path.join(config.vault, name), "Autre version\n");
        journal.append({ path: name, event: "create", origin: "external", observedMs: Date.now(), bytes: Buffer.from("Autre version\n") });
      }
      const all = journal.publicationsToVerify();
      journal.markNotified(all.map(({ seq, triggerSeq }) => ({ seq, triggerSeq })));
      const handled = all.find(notice => notice.planId === "plan-handled");
      journal.resolveDisappearances([{ seq: handled.seq, triggerSeq: handled.triggerSeq }], "ignored");
      assert.deepEqual(journal.publicationsToVerify().map(notice => [notice.planId, Boolean(notice.notifiedAt)]), [["plan-open", true]]);
    } finally { journal.close(); }
  }
  const { create, window } = pluginFixture(config);
  window.document = { createDocumentFragment: () => new FragmentElement("fragment") };
  const plugin = create();
  const messages = [];
  const onWorkerMessage = plugin.onWorkerMessage;
  plugin.onWorkerMessage = function (message) { messages.push(message); return onWorkerMessage.call(this, message); };
  const keepAlive = setTimeout(() => {}, 30_000);
  plugin.onload();
  try {
    await pluginUntil(() => messages.some(message => message.type === "open-disappearances"), "no startup alerts");
    await plugin.alertDisplay;
    const shown = [...plugin.publicationNotices.values()].map(notice => notice.noticeEl.textContent.children[0].text);
    assert.deepEqual(shown, ["Publication to verify · Agents/plan-open.md"], "a reminder at startup for the open notice only");
  } finally {
    plugin.onunload();
    await plugin.stopped;
    clearTimeout(keepAlive);
  }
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
  // Just over one 256 KiB chunk, so at least two chunks: the alert check and the copy cost grow with the size.
  const bytes = Buffer.from("saved line\n".repeat(Math.floor(256 * 1024 / 11) + 1));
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

// Completion in these three tests comes only from events (receipts, worker starts, held blocks), never
// from a wall-clock limit, because real journal I/O on a slow disk must not decide the outcome. The
// `timeout` on each is only a hang guard: at least 120 s and three times the longest run measured with
// every disk and SQLite operation delayed by 150 ms (19.9 s, 53.3 s, 29.7 s). When it fires, the test
// body stays suspended on the event that never came, so its own `finally` never runs. The plugin and its
// worker are therefore released by the `t.after` cleanup of fixture(t), which node:test also runs after
// a timeout: a broken product that drops the awaited event fails red and the process ends just after the
// guard, instead of holding the job until its timeout-minutes. The release runs inside that cleanup, before
// the directory is removed: on Windows the worker's open SQLite files cannot be unlinked (EBUSY), and a
// failed `t.after` hook makes node:test skip the hooks registered after it, so a separate release hook
// would never run and the process would never end. The release has its own hang guard: unloading the
// plugin only asks the worker to close once every capture has its receipt, and the plugin's deadline for
// a missing receipt runs on the test's fake clock, so a receipt that never comes would hold `stopped`
// forever. Past RELEASE_GUARD_MS the release fails and terminates the worker, as the plugin's own deadline
// would. It never orders events: a release that drains on time ignores it. The interval only keeps the
// event loop alive while the unref'ed worker has the last word; both are cleared after the release.
const RELEASE_GUARD_MS = 30_000;
const releaseAfter = (config, plugin, release) => {
  const timer = setInterval(() => {}, 2 ** 30);
  releases.set(config, async () => {
    const expired = Symbol("release guard");
    let guard;
    const deadline = new Promise(resolve => { guard = setTimeout(resolve, RELEASE_GUARD_MS, expired); });
    try {
      if (await Promise.race([release(), deadline]) === expired) {
        plugin.worker?.terminate();
        throw new Error("The plugin did not stop within " + RELEASE_GUARD_MS + " ms after the test; its worker was terminated");
      }
    } finally { clearTimeout(guard); clearInterval(timer); }
  });
};

test("accepted upload blocks keep a slow capture and the following save alive until COMMIT", { timeout: 120_000 }, async t => {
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
  releaseAfter(config, plugin, async () => { await held.return(); plugin.onunload(); await plugin.stopped; });
  plugin.onload();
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
});

test("an exhausted durable-receipt retry skips only the stalled capture", { timeout: 165_000 }, async t => {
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
  releaseAfter(config, plugin, async () => { await attempts.return(); plugin.onunload(); await plugin.stopped; });
  plugin.onload();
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
});

test("a missing durable receipt restarts the worker and replays its exact bytes and captures during backoff", { timeout: 120_000 }, async t => {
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
  const submit = (path, bytes) =>
    plugin.submit({ path, event: "modify", origin: "editor-save", observedMs: Date.now() }, bytes);
  const original = Buffer.alloc(768 * 1024 + 1, Buffer.from([0xef, 0x0d, 0xff]));
  const duringOutage = Buffer.from("captured during backoff");
  // The unit clock only advances when we choose it to.
  releaseAfter(config, plugin, async () => {
    plugin.onunload();
    if (plugin.worker && !plugin.directory) plugin.worker.terminate();
    await plugin.stopped;
  });
  plugin.onload();
  const missing = once(committed, "receipt");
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
  const received = new Promise(resolve => {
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

test("native writes preserve intentional actions and detect a plugin dispatch that removes saved words", async t => {
  const { installNativeCapture } = require("../capture.cjs");
  const { config, open, put, read } = disappearanceFixture(t);
  const journal = open();
  const reader = read(journal.directory);
  const file = { path: "Note.md" };
  let disk = "";
  let next = 0;
  let latest;
  let submitted;
  const snapshots = new WeakMap();
  const adapter = {
    files: { [file.path]: { type: "file" } },
    fsPromises: { async writeFile(_name, text) { disk = text; } },
    getBasePath: () => config.vault,
    getFullPath: name => path.join(config.vault, name),
    write(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); },
    process(name, transform) { return this.fsPromises.writeFile(this.getFullPath(name), transform(disk)); },
  };
  const vault = {
    adapter,
    modify: (file, data) => adapter.write(file.path, data),
    process: (file, transform) => adapter.process(file.path, transform),
  };
  class EditorView {
    update(transactions) { this.text = transactions.at(-1).text; }
    dispatch(transaction) { this.update([transaction]); }
  }
  class View {
    app = { vault };
    file = file;
    editor = { cm: new EditorView() };
    setViewData(text) { this.editor.cm.text = text; }
    getViewData() { return this.editor.cm.text; }
    save() { return vault.modify(file, this.getViewData()); }
  }
  let restore;
  class Button {
    buttonEl = { parentElement: { classList: { contains: cls => cls === "modal-setting-titlebar-actions" },
      querySelectorAll: () => [1, 2] } };
    onClick(callback) { restore = callback; }
  }
  class Modal { open() {} }
  const recovery = { openModal(data) {
    const button = new Button();
    const modal = Object.assign(new Modal(), {
      plugin: this, currentVersion: { path: file.path, data },
      textareaEl: { classList: { contains: cls => cls === "file-recovery-text" } },
      modalEl: { isConnected: true, contains: element => element === button.buttonEl },
    });
    modal.open();
    button.onClick(() => adapter.write(file.path, data));
  } };
  const plugins = ["templater-obsidian", "obsidian-linter", "frontmatter-date-manager"];
  const hooks = installNativeCapture(vault, View.prototype, {
    snapshot() {
      const value = Buffer.from(disk);
      const snapshot = { result: Promise.resolve({ value }), release() {} };
      snapshots.set(snapshot, value);
      return snapshot;
    },
    failed: assert.fail,
    submit(entry, payload, _native, evidence) {
      const bytes = entry.gapOnly ? snapshots.get(payload) : payload;
      const base = evidence?.editorBase?.text;
      const row = put(journal, bytes, { ...entry, captureId: "native-" + ++next,
        ...(base === undefined ? {} : { editorBaseSha256: hex(base) }) });
      if (!entry.gapOnly) {
        latest = row;
        submitted = entry;
      }
      return "native-" + next;
    },
  }, undefined, undefined, { recovery, modalPrototype: Modal.prototype, buttonPrototype: Button.prototype,
    knownPlugin: id => plugins.includes(id) });
  t.after(() => hooks.uninstall());
  const view = new View();
  const save = async text => {
    view.setViewData(disk);
    view.editor.cm.dispatch({ docChanged: true, text, isUserEvent: event => event === "input" });
    await view.save();
    return latest;
  };
  const original = "---\nmodification: 2026-12-01\nstatus: 'active'\n---\n\nCafé important\n[[Ancien]]\n";
  const saved = await save(original);
  const processFrontMatter = new Function("vault", "file",
    "return function processFrontMatter(change) { return vault.process(file, change); };\n//# sourceURL=app.js")(vault, file);
  for (const [id, source] of [
    [plugins[0], 'return vault.modify(file, text.normalize("NFD"));'],
    [plugins[1], 'return vault.process(file, text => text.replace("important", "important  "));'],
    [plugins[2], 'return processFrontMatter(text => text.replace("modification: 2026-12-01", "modification: 2026-12-03"));'],
  ]) {
    const run = new Function("vault", "file", "text", "processFrontMatter", source + "\n//# sourceURL=plugin:" + id);
    await run(vault, file, disk, processFrontMatter);
    assert.equal(latest.localWrite, true, id);
    assert.deepEqual(journal.checkDisappearances(), [], id);
  }
  view.setViewData(disk);
  const dispatch = new Function("cm", "text",
    "cm.dispatch({docChanged: true, text, isUserEvent: () => false});\n//# sourceURL=plugin:templater-obsidian");
  dispatch(view.editor.cm, disk.replace("important", ""));
  await view.save();
  const reports = journal.checkDisappearances();
  assert.deepEqual(reports.map(f => [f.seq, f.triggerSeq, f.details.missing]),
    [[saved.seq, latest.seq, ["Café important"]]]);
  assert.deepEqual(reader.restore(reports[0].sha256), Buffer.from(original));
  journal.markNotified(reports);

  const native = source => new Function("vault", "file", "text", source + "\n//# sourceURL=app.js")(vault, file, disk);
  await native('return (function updateInternalLinks() { return vault.process(file, s => s.replace("Ancien", "Nouveau")); })();');
  assert.equal(latest.localWrite, true);
  // A link update is intentional, but nobody chose the version it replaced: no person's action.
  assert.equal(submitted.intentionalLocal, true);
  assert.equal(submitted.personAction, undefined);
  assert.deepEqual(journal.checkDisappearances(), []);
  // Obsidian 1.16 renames a tag in every note, and rewrites the links of a merged note, from new methods.
  await native('return (function renameTagInFile() { return vault.process(file, s => s.replace("[[Nouveau]]", "#tag")); })();');
  assert.equal(latest.localWrite, true);
  assert.equal(submitted.intentionalLocal, true);
  assert.deepEqual(journal.checkDisappearances(), []);
  await native('return (function mergeInto() { return vault.process(file, s => s + "Merged\\n"); })();');
  assert.equal(latest.localWrite, true);
  await save("Paragraphe sauvegardé\n");
  await native('return (function selectSuggestion() { return vault.modify(file, "Paragraphe sauvegardé ^bloc1\\n"); })();');
  assert.equal(latest.localWrite, true);
  assert.deepEqual(journal.checkDisappearances(), []);
  await save("Version courante\nContribution\n");
  recovery.openModal("Version précédente\n");
  // A person's click: the browser marks it trusted.
  await restore({ isTrusted: true });
  assert.equal(latest.localWrite, true);
  // Only the restore a person clicked in File Recovery records that person's action.
  assert.equal(submitted.personAction, "restore");
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("an extraction that a plugin starts is a plugin write, not a person's gesture", async t => {
  const { installNativeCapture } = require("../capture.cjs");
  const config = fixture(t);
  const file = { path: "Note.md" };
  let disk = "## Section\nSaved paragraph.\n";
  const adapter = {
    files: { [file.path]: { type: "file" } },
    fsPromises: { async writeFile(_name, text) { disk = text; } },
    getBasePath: () => config.vault,
    getFullPath: name => path.join(config.vault, name),
    write(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); },
    process(name, transform) { return this.fsPromises.writeFile(this.getFullPath(name), transform(disk)); },
  };
  const vault = {
    adapter,
    modify: (file, data) => adapter.write(file.path, data),
    process: (file, transform) => adapter.process(file.path, transform),
  };
  class View {
    app = { vault };
    file = file;
    getViewData() { return disk; }
    save() { return vault.modify(file, this.getViewData()); }
  }
  const fileManager = { runAsyncLinkUpdate: callback => callback([]) };
  // Note Composer removes the section from its source note from Obsidian's own code.
  const composer = { extractSection: new Function("vault",
    "return function extractSection(source) { return vault.process(source, text => text.replace('Saved paragraph.\\n', '')); };\n//# sourceURL=app.js")(vault) };
  const entries = [];
  const hooks = installNativeCapture(vault, View.prototype, {
    snapshot: () => ({ result: Promise.resolve({ value: Buffer.from(disk) }), release() {} }),
    failed: assert.fail,
    submit(entry) { entries.push(entry); return "native-" + entries.length; },
  }, fileManager, undefined, { composer });
  t.after(() => hooks.uninstall());
  const extract = caller => new Function("composer", "file", "return composer.extractSection(file);\n//# sourceURL=" + caller)(composer, file);
  await extract("app.js");
  assert.equal(entries.at(-1).intentionalLocal, true, "the command a person runs");
  disk = "## Section\nSaved paragraph.\n";
  await extract("plugin:some-automation");
  assert.notEqual(entries.at(-1).intentionalLocal, true, "a plugin calling the same command");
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

// Windows refuses to rename or delete a folder while a file below it is open (EPERM): a preimage read that
// outlives its budget must be closed before the person's own operation runs.
for (const method of ["rename", "trashLocal"]) {
  test("a folder " + method + " waits for its late preimage read to close, then succeeds", async t => {
    const { installNativeCapture } = require("../capture.cjs");
    const config = fixture(t);
    const full = name => path.join(config.vault, name);
    const folder = { path: "Folder", children: [{ path: "Folder/A.md" }] };
    fs.mkdirSync(full("Folder"));
    fs.writeFileSync(full("Folder/A.md"), "A");
    let clock = 0;
    t.mock.method(require("node:perf_hooks").performance, "now", () => clock);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let open = 0;
    const move = destination => {
      assert.equal(open, 0, "no file below the folder is still open");
      fs.renameSync(full("Folder"), full(destination));
    };
    const adapter = {
      files: { Folder: { type: "folder" } }, fsPromises: { writeFile() {} }, write() {},
      getBasePath: () => config.vault, getFullPath: full,
      async rename(_source, destination) { move(destination); },
      async trashLocal() { move(".trash"); },
      queue: run => Promise.resolve().then(run),
    };
    for (const name of ["rename", "trashLocal"]) {
      const original = adapter[name];
      adapter[name] = function (...args) { return this.queue(() => original.apply(this, args)); };
    }
    const vault = { adapter, modify() {}, getAbstractFileByPath: () => folder };
    const manager = { renameFile: (item, name) => adapter.rename(item.path, name), trashFile: item => adapter.trashLocal(item.path) };
    const warnings = [];
    const hooks = installNativeCapture(vault, { save() {}, getViewData() {} }, {
      snapshot(read) {
        // The file is open once its size is known: the budget ends there.
        const result = read(() => { open++; clock += 100; t.mock.timers.tick(100); })
          .then(value => ({ value }), error => ({ error })).finally(() => { open--; });
        return { result, release() {} };
      },
      submit() {},
      failed: message => warnings.push(message),
    }, manager);
    try {
      await (method === "rename" ? manager.renameFile(folder, "Renamed") : manager.trashFile(folder));
      assert.equal(fs.existsSync(full("Folder")), false);
      assert.deepEqual(warnings, ["Pre-write journal check timed out: Folder"]);
    } finally { hooks.uninstall(); }
  });
}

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
  // The folder's preimages share one budget, read from performance.now() and a timer; the test holds both
  // still, so a slow disk read cannot expire it. The budget itself is driven in the next test.
  t.mock.method(require("node:perf_hooks").performance, "now", () => 0);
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
  const saved = save(journal, "A\n");
  put(journal, "A\nB\n", { gapOnly: true, captureId: "before" });
  put(journal, "B\n", { origin: "local", preimageCaptureId: "before" });
  const losses = journal.checkDisappearances();
  assert.deepEqual(losses.map(f => [f.seq, f.details.missing]), [[saved.seq, ["A"]]]);
  journal.markNotified(losses);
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
    // Earlier expectation: the alert was announced only after the refused download (assert.ok(refused)
    // when it arrived). The check pass now reads stored bytes on its own (I5), so the worker's first
    // pass can announce it before the download is asked for; both must happen, in either order.
    let refused = false;
    let announced = false;
    for await (const [message] of on(worker, "message", { signal: AbortSignal.timeout(10_000) })) {
      if (message.type === "ready") worker.postMessage({ type: "restore-disappearance", id: "r1", seq: saved.seq });
      if (message.type === "restored-disappearance") {
        assert.equal(message.bytes, undefined);
        assert.match(message.error, /failed its SHA-256 check/);
        refused = true;
      }
      if (message.type === "disappearances" && message.findings.some(f => f.reasonCode === "blob-integrity")) {
        assert.deepEqual(message.findings.filter(f => f.reasonCode === "blob-integrity").map(f => [f.seq, f.path]),
          [[saved.seq, "Note.md"]]);
        announced = true;
      }
      if (refused && announced) return;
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
  // The latest save protects its whole version, including the line it kept (owner rule of 04/12).
  assert.deepEqual(journal.checkDisappearances().filter(f => f.headSha256 === null)
    .map(f => [f.seq, f.details.missing]), [[replacement.seq, ["D", "Heading"]]]);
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

test("a resurrected rename source gets evidence, while a resurrected deletion loses nothing", t => {
  // Owner decision 8b of 04/12: a note that comes back after a deletion is not a loss.
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const text = "heading\n";
  save(journal, text, { event: "delete", path: "Deleted.md" });
  put(journal, text, { event: "create", path: "Deleted.md" });
  const renamed = save(journal, text, { event: "rename", path: "New.md", fromPath: "Old.md" });
  put(journal, text, { event: "create", path: "Old.md" });
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => [f.seq, f.path, f.fromPath, f.details.sourcePresent]), [
    [renamed.seq, "New.md", "Old.md", true],
  ]);
  assert.equal(findings[0].headSha256, renamed.sha256, "the destination can still have exact bytes");
});

test("notification evidence survives interruption, deduplicates replay and follows retention", t => {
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
  // An ignored loss stays as history and keeps citing its version.
  assert.deepEqual([...reader.disappearances()].map(finding => finding.seq), [original.seq]);
  assert.deepEqual(journal.restoreDisappearance(original.seq), Buffer.from("heading\noriginal\n"));
});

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
    write("local", name, followup, { intentionalLocal: ["F7-link-update", "F8-file-recovery"].includes(name) });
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

test("the configured managed date list replaces defaults and applies only to top-level YAML", t => {
  const config = fixture(t);
  fs.mkdirSync(config.root);
  fs.writeFileSync(path.join(config.root, "settings.json"), JSON.stringify({ managedDateFields: ["updated"] }));
  const journal = openJournal(config);
  try {
    const initial = "---\ncréation: 2026-12-01\nupdated: 2026-12-01\nnested:\n  updated: retained\n---\nBody\n";
    const saved = append(journal, initial, { origin: "editor-save" });
    append(journal, initial.replace("updated: 2026-12-01", "updated: 2026-12-02"), { origin: "local" });
    assert.deepEqual(journal.checkDisappearances(), []);
    append(journal, "---\ncréation: 2026-12-02\nupdated: 2026-12-03\nnested:\n  updated: removed\n---\nBody\n", { origin: "local" });
    const [finding] = journal.checkDisappearances();
    assert.equal(finding.seq, saved.seq);
    assert.deepEqual(finding.details.missing, ['création: "2026-12-01"', 'nested.updated: "retained"']);
    assert.deepEqual(journal.restoreDisappearance(saved.seq), Buffer.from(initial));
  } finally { journal.close(); }
});

test("plugin writes preserve saved contributions through Markdown and YAML formatting", async t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const yaml = header => "---\n" + header + "\n---\nText\n";
  const manyKeys = Array.from({ length: 11_000 }, (_, i) => "p" + i + ": v" + i).join("\n");
  const cases = [
    ["bullet-spacing", "*  Text\n", "-  Text\n"],
    ["table-padding", "| Key | Qty |\n| --- | --- |\n| A | 12 |\n", "| Key | Qty |\n| --- | --- |\n| A   | 12  |\n"],
    ["nonbreaking-space", "Prix : 12 EUR\n", "Prix\u00a0: 12 EUR\n"],
    ["nonbreaking-space-in-heading", "## Prix : 12 EUR\n", "## Prix\u00a0: 12 EUR\n"],
    ["wrapped-paragraph", "Ces mots restent ensemble.\n", "Ces mots restent\nensemble.\n"],
    ["list-object-addition", yaml("items: [{nom: Alice}]"), yaml("items: [{nom: Alice, vu: true}]")],
    ["empty-list-filled", yaml("tags: []"), yaml("tags: [un]")],
    ["many-managed-date-keys", yaml("modification: 2026-12-01\n" + manyKeys), yaml("modification: 2026-12-03\n" + manyKeys)],
    ["long-managed-date-header", yaml("modification: 2026-12-01\nbloc: " + "a".repeat(270_000)),
      yaml("modification: 2026-12-03\nbloc: " + "a".repeat(270_000))],
    ["managed-date-over-budget", yaml("modification: 2026-12-01\nbloc: " + "a".repeat(1024 * 1024)),
      yaml("modification: 2026-12-03\nbloc: " + "a".repeat(1024 * 1024))],
  ];
  for (const [label, before, after] of cases) await t.test(label, () => {
    const path = label + ".md";
    save(journal, before, { path });
    put(journal, after, { path, origin: "local" });
    assert.deepEqual(journal.checkDisappearances(), []);
  });
});

test("plugin writes report deactivated links and code indentation changes with exact recovery", async t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const cases = [
    ["fenced-link", "A\n[[Client]]\nZ\n", "A\n```\n[[Client]]\n```\nZ\n", "[[Client]]"],
    ["commented-link", "A\n[[Client]]\nZ\n", "A\n%%\n[[Client]]\n%%\nZ\n", "[[Client]]"],
    ["inline-code-link", "Open [[Client]] here\n", "Open `[[Client]]` here\n", "Open [[Client]] here"],
    ["code-indentation", "```python\nif ok:\n    act()\n```\n", "```python\nif ok:\nact()\n```\n", "    act()"],
    ["indented-code", "    if ok:\n        act()\n", "    if ok:\n    act()\n", "    act()"],
    ["distinct-list-items", "---\nitems: [{a: 1}, {b: 2}]\n---\n", "---\nitems: [{a: 1, b: 2}]\n---\n", 'items.[]: {"b":2}'],
  ];
  for (const [label, before, after, missing] of cases) await t.test(label, () => {
    const path = label + ".md";
    const saved = save(journal, before, { path });
    const overwrite = put(journal, after, { path, origin: "local" });
    const reports = journal.checkDisappearances();
    assert.deepEqual(reports.map(f => [f.seq, f.triggerSeq, f.details.missing]),
      [[saved.seq, overwrite.seq, [missing]]]);
    assert.deepEqual(journal.restoreDisappearance(saved.seq, overwrite.seq), Buffer.from(before));
    journal.markNotified(reports);
  });
});

const reviewYaml = header => "---\n" + header + "\n---\nBody\n";
const reviewTable = "| Object | State |\n| --- | --- |\n";
const reviewFence = "```python\nif ok:\n    act()\n```\n";
const reviewLargeValue = "large: " + "a".repeat(1024 * 1024);
const reviewLongBody = "Decision data for each article in the new catalogue.\n".repeat(26_000);
const reviewItems = Array.from({ length: 513 }, (_, id) => "  - {id: " + id + ", role: pilot}");

for (const [label, before, after, expected] of [
  ["1 overlapping wraps lose one saved occurrence", "alpha beta\nbeta gamma\n", "alpha\nbeta\ngamma\n", "beta gamma"],
  ["1 exact lines also claim their words", "beta\nalpha beta\n", "beta\nalpha\n", "alpha beta"],
  // Words added inside a saved line replace its value (owner rule of 04/12).
  ["2 a Markdown link becomes multiline inline code", "Introduction\n[Client](target.md)\nConclusion\n",
    "Introduction `code\n[Client](target.md)\nend` Conclusion\n", ["Introduction", "[Client](target.md)", "Conclusion"]],
  ["2 a wikilink becomes multiline inline code", "Introduction\n[[Client]]\nConclusion\n",
    "Introduction `code\n[[Client]]\nend` Conclusion\n", ["Introduction", "[[Client]]", "Conclusion"]],
  ["2 an unmatched backtick stays literal", "Introduction\n[Client](target.md)\nConclusion\n",
    "Introduction `code\n[Client](target.md)\nConclusion\n", ["Introduction"]],
  ["3 an unmanaged value disappears in a large header", reviewYaml("status: approved\n" + reviewLargeValue),
    reviewYaml(reviewLargeValue), 'status: "approved"'],
  ["3 a managed date changes in a large header", reviewYaml("modification: 2026-12-01\n" + reviewLargeValue),
    reviewYaml("modification: 2026-12-02\n" + reviewLargeValue), null],
  ["3 a changed header exceeds the YAML budget", reviewYaml("status: approved\n" + reviewLargeValue + "a".repeat(2 * 1024 * 1024)),
    reviewYaml(reviewLargeValue + "a".repeat(2 * 1024 * 1024)), /YAML frontmatter/],
  ["3 an unchanged opaque header permits a body comparison",
    reviewYaml(reviewLargeValue + "a".repeat(2 * 1024 * 1024)) + "Keep this\n",
    reviewYaml(reviewLargeValue + "a".repeat(2 * 1024 * 1024)), "Keep this"],
  ["4 enriched list exceeds the matching limit", reviewYaml("items:\n" + reviewItems.join("\n")),
    reviewYaml("items:\n" + reviewItems.map((item, i) =>
      i === 199 ? item.replace("role: pilot", "seen: true") : item.replace("}", ", seen: true}")).join("\n")), /collection/],
  ["5 long prose exceeds the matching budget", reviewLongBody + "Decision important\n", reviewLongBody, /prose/],
  ["6 shortening hyphens in a data cell removes content", reviewTable + "| A | ----- |\n",
    reviewTable + "| A | --- |\n", "|A|-----|"],
  ["6 lengthening the header delimiter is formatting", reviewTable + "| A | ----- |\n",
    reviewTable.replaceAll("---", "------") + "| A | ----- |\n", null],
  ["7 shifting an entire fence preserves the code", reviewFence,
    reviewFence.replace(/^(?=.)/gm, "  "), null],
  ["8 nonbreaking spaces between heading words are formatting", "## Final report\n",
    "## Final\u00a0report\n", null],
  ["9 repeated lines fit in one line", "Again\nAgain\n", "Again Again\n", null],
  ["9 a reflow can choose between duplicate exact lines", "again\nagain tomorrow\n",
    "again\ntomorrow\nagain\n", null],
]) {
  test("review 337." + label, t => {
    const { open, put, save, read } = disappearanceFixture(t);
    const journal = open();
    const saved = save(journal, before);
    const trigger = put(journal, after, { origin: "local" });
    const findings = journal.checkDisappearances();
    if (expected === null) {
      assert.deepEqual(findings, []);
      return;
    }
    assert.deepEqual(findings.map(f => [f.seq, f.triggerSeq]), [[saved.seq, trigger.seq]]);
    const [finding] = findings;
    if (typeof expected === "string" || Array.isArray(expected)) {
      assert.deepEqual(finding.details?.missing, [expected].flat());
      assert.equal(finding.comparisonWarning, undefined);
    } else {
      assert.equal(finding.kind, "verification-impossible");
      assert.match(finding.reason, expected);
    }
    assert.deepEqual(journal.restoreDisappearance(saved.seq, trigger.seq), Buffer.from(before));
    assert.deepEqual([...read(journal.directory).disappearances()].map(f => f.triggerSeq), [trigger.seq]);
  });
}

// Round 2: each case names the saved text, the plugin write and the expected
// excerpt, or null when the write only changes formatting.
const roundLink = "[Client](cible.md)";
const roundFence = (indent, body, info = "python") => indent + "~~~" + info + "\n" + body + "\n" + indent + "~~~\n";
const roundTabs = roundFence("", "if True:\n\tprint(1)\n\tprint(2)");
const roundHeader = (date, status) => {
  const start = "modification: " + date + "\nstatut: " + status + "\nbloc: ";
  return reviewYaml(start + "a".repeat(2 ** 21 + 1 - Buffer.byteLength(start + "\n")));
};
// The YAML text between the delimiters, including its final line break, is one byte above the limit.
assert.equal(Buffer.byteLength(roundHeader("lundi", "OK")) - Buffer.byteLength("---\n---\nBody\n"), 2 ** 21 + 1);
const roundQuoted = date => reviewYaml('note: "début\nmodification: ' + date + '\nfin"\nbloc: ' + "a".repeat(2 ** 21));
const roundContinued = date => reviewYaml("modification: " + date + "\n  suite\nbloc: " + "a".repeat(2 ** 21));

for (const [label, before, after, expected] of [
  ["1 a link becomes code across a horizontal rule", "avant `\n***\n" + roundLink + "\nfin`\n",
    "avant `\n***\n``" + roundLink + "``\nfin`\n", roundLink],
  ["1 a link becomes a comment across a horizontal rule", "avant `\n***\n" + roundLink + "\nfin`\n",
    "avant `\n***\n%%" + roundLink + "%%\nfin`\n", roundLink],
  ["2 a link becomes code in a list item", roundLink + "\n", "- lire `exemple\n  " + roundLink + "\n  fin`\n", roundLink],
  ["2 a wikilink becomes code in a list item", "[[Client]]\n", "- lire `exemple\n  [[Client]]\n  fin`\n", "[[Client]]"],
  ["3 mixed tabs and spaces change a Python block", roundTabs,
    roundFence("  ", "  if True:\n\tprint(1)\n  \tprint(2)"), "\tprint(1)"],
  ["3 shifting a fence before its tabs keeps the code", roundTabs,
    roundFence("  ", "  if True:\n  \tprint(1)\n  \tprint(2)"), null],
  ["4 an overindented fence line is code", "~~~\n    ~~~\n~~~\n", "~~~\n~~~\n", "    ~~~"],
  ["4 an overindented fence line cannot close its block", "~~~\nx\n    ~~~\ny\n~~~\n", "~~~\nx\n~~~\ny\n~~~\n",
    ["    ~~~", "y"]],
  ["6 a nonbreaking space after the heading marker removes the heading", "## Plan\n", "##\u00a0Plan\n", "## Plan"],
  ["7 a managed date changes in a header above the YAML limit", roundHeader("2026-12-01", "OK"),
    roundHeader("2026-12-02", "OK"), null],
  ["7 an unmanaged value changes in a header above the YAML limit", roundHeader("lundi", "OK"),
    roundHeader("lundi", "KO"), /YAML frontmatter/],
  ["7 a managed-looking line inside a quoted value stays unverifiable", roundQuoted("lundi"), roundQuoted("mardi"),
    /YAML frontmatter/],
  ["7 a managed date with an indented continuation stays unverifiable", roundContinued("lundi"), roundContinued("mardi"),
    /YAML frontmatter/],
  ["8 removing the fence language", roundFence("", "pass"), roundFence("", "pass", ""), "```python"],
  ["G a reflow can leave a short line equal to a saved line whose words moved",
    "un deux\nsierra\ntrois quatre\n\ncinq sierra six\n", "un deux sierra trois quatre\n\ncinq\nsierra\nsix\n", null],
  ["G a reflow cannot lend one remaining word to two saved lines",
    "un deux\nsierra\ntrois quatre\n\ncinq sierra six\n", "un deux trois quatre\n\ncinq\nsierra\nsix\n", "cinq sierra six"],
]) {
  test("review 337 round 2." + label, t => {
    const { open, put, save } = disappearanceFixture(t);
    const journal = open();
    const saved = save(journal, before);
    const trigger = put(journal, after, { origin: "local" });
    const findings = journal.checkDisappearances();
    if (expected === null) {
      assert.deepEqual(findings, []);
      return;
    }
    assert.deepEqual(findings.map(f => [f.seq, f.triggerSeq]), [[saved.seq, trigger.seq]]);
    if (typeof expected === "string" || Array.isArray(expected)) {
      assert.deepEqual(findings[0].details.missing, [expected].flat());
    } else {
      assert.equal(findings[0].kind, "verification-impossible");
      assert.match(findings[0].reason, expected);
    }
    assert.deepEqual(journal.restoreDisappearance(saved.seq, trigger.seq), Buffer.from(before));
  });
}

// The Markdown parser reads the Obsidian dialect: footnote definitions are
// content, a reference definition only carries the destination of its links,
// and a callout is a quote.
for (const [label, before, after, expected] of [
  ["a removed footnote definition is content", "Texte[^1]\n\n[^1]: https://example.org/source\n", "Texte[^1]\n",
    "[^1]: https://example.org/source"],
  ["a wikilink that becomes code is no longer a link", "Voir [[Client]] demain\n", "Voir `[[Client]]` demain\n", "Voir [[Client]] demain"],
  ["a reference link written inline is formatting", "Voir [Client][c]\n\n[c]: cible.md\n", "Voir [Client](cible.md)\n", null],
  ["a changed reference destination changes the link", "Voir [Client][c]\n\n[c]: cible.md\n",
    "Voir [Client][c]\n\n[c]: autre.md\n", "Voir [Client](cible.md)"],
  ["a callout keeps its lines", "> [!warning] Attention\n> Ne pas publier\n", "> [!warning] Attention\n", "Ne pas publier"],
]) {
  test("Obsidian Markdown dialect: " + label, t => {
    const { open, put, save } = disappearanceFixture(t);
    const journal = open();
    const saved = save(journal, before);
    const trigger = put(journal, after, { origin: "local" });
    const findings = journal.checkDisappearances();
    if (expected === null) return assert.deepEqual(findings, []);
    assert.deepEqual(findings.map(f => [f.seq, f.triggerSeq, f.details.missing]), [[saved.seq, trigger.seq, [expected]]]);
    assert.deepEqual(journal.restoreDisappearance(saved.seq, trigger.seq), Buffer.from(before));
  });
}

test("review 337 round 2.5 each write is compared with the saved occurrences that survived just before it", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const saved = save(journal, "Encore\nEncore\n");
  const first = put(journal, "Encore\n", { origin: "local" });
  const [alert] = journal.checkDisappearances();
  assert.deepEqual([alert.seq, alert.triggerSeq, alert.details.missing], [saved.seq, first.seq, ["Encore"]]);
  journal.markNotified([alert]);
  journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
  const second = put(journal, "Fin\n", { origin: "local" });
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => [f.seq, f.triggerSeq, f.details.missing]), [[saved.seq, second.seq, ["Encore"]]]);
  assert.deepEqual(journal.restoreDisappearance(saved.seq, second.seq), Buffer.from("Encore\nEncore\n"));
  journal.markNotified(findings);
  put(journal, "Fin\nSuite\n", { origin: "local" });
  assert.deepEqual(journal.checkDisappearances(), [], "an occurrence already gone cannot disappear again");
});

test("a Markdown body above the structure budget is unverifiable only when it changes", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const body = "a\n\n".repeat(520_000);
  const saved = save(journal, reviewYaml("modification: 2026-12-01") + body + "Keep this\n");
  put(journal, reviewYaml("modification: 2026-12-03") + body + "Keep this\n", { origin: "local" });
  assert.deepEqual(journal.checkDisappearances(), [], "an unchanged body and a managed date stay quiet");
  const trigger = put(journal, reviewYaml("modification: 2026-12-03") + body, { origin: "local" });
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => [f.seq, f.triggerSeq, f.kind]), [[saved.seq, trigger.seq, "verification-impossible"]]);
  assert.match(findings[0].reason, /Markdown structure/);
  assert.deepEqual(journal.restoreDisappearance(saved.seq, trigger.seq),
    Buffer.from(reviewYaml("modification: 2026-12-01") + body + "Keep this\n"));
});

test("a plugin that extends a saved line replaces its value, and the line cannot disappear twice", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const text = "Envoyer le rapport\n";
  const saved = save(journal, text);
  // Words added inside a saved line are no longer tolerated (owner rule of 04/12).
  const extension = put(journal, "Envoyer le rapport demain\n", { origin: "local" });
  const reports = journal.checkDisappearances();
  assert.deepEqual(reports.map(f => [f.seq, f.triggerSeq, f.details.missing]),
    [[saved.seq, extension.seq, ["Envoyer le rapport"]]]);
  assert.deepEqual(journal.restoreDisappearance(saved.seq, extension.seq), Buffer.from(text));
  journal.markNotified(reports);
  put(journal, "Envoyer demain\n", { origin: "local" });
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("text inserted by an unattested editor remains plugin content after restart", t => {
  const { open, put, save } = disappearanceFixture(t);
  let journal = open();
  save(journal, "Mike's note\n");
  put(journal, "Mike's note\nPlugin's line\n", { origin: "editor-save", unattestedEditor: true });
  assert.deepEqual(journal.checkDisappearances(), []);
  journal.close();
  journal = open();
  put(journal, "Mike's note\n", { origin: "local" });
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("adding order checks to a journal keeps pending plugin content checks", t => {
  const { open, put, save } = disappearanceFixture(t);
  let journal = open();
  const saved = save(journal, "A\nKeep this word\n");
  const trigger = put(journal, "A\nKeep this\n", { origin: "local" });
  const directory = journal.directory;
  const database = path.join(directory, DB_NAME);
  journal.close();
  // There is no in-place upgrade any more (owner decision of 04/12). A journal without the order
  // column is a file under an earlier name (here a copy): kept byte for byte, announced, readable.
  // Earlier expectation, after an in-place upgrade of that file:
  //   assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.triggerSeq, f.details.missing]),
  //     [[saved.seq, trigger.seq, ["Keep this word"]]]);
  const earlier = path.join(directory, "journal.sqlite");
  fs.copyFileSync(database, earlier);
  const db = new DatabaseSync(earlier);
  try { db.exec("ALTER TABLE disappearance_checks DROP COLUMN orderOnly"); }
  finally { db.close(); }
  const before = sha256(fs.readFileSync(earlier));
  journal = open();
  const found = journal.checkDisappearances();
  assert.deepEqual(found.filter(f => f.reasonCode === "earlier-journal").map(f => f.path), ["journal.sqlite"]);
  assert.deepEqual(found.filter(f => !f.reasonCode).map(f => [f.seq, f.triggerSeq, f.details.missing]),
    [[saved.seq, trigger.seq, ["Keep this word"]]], "the current journal keeps its pending content check");
  assert.equal(sha256(fs.readFileSync(earlier)), before);
  const reader = openReader(directory, { file: "journal.sqlite" });
  try { assert.deepEqual(reader.restore(saved.sha256), Buffer.from("A\nKeep this word\n")); } finally { reader.close(); }
});

test("a later write leaves persistent evidence for a lost or ambiguous saved order", async t => {
  await orderCases(t, [
    ["exact E1 replay with an unrelated addition", "A\nB\n", "B\nA\n", "A\nB\nExternal line.\n", "reordered"],
    ["extra occurrence fits both orders", "A\nB\n", "B\nA\n", "A\nB\nA\nExternal line.\n", "orderAmbiguous"],
    ["repeated lines fit both orders", "A\nB\nB\n", "B\nA\nB\n", "A\nB\nA\nB\nExternal line.\n", "orderAmbiguous"],
    ["unrelated addition preserves the saved order", "A\nB\n", "B\nA\n", "B\nA\nExternal line.\n"],
    // Both orders read, even beside the intact saved block (owner rule Q3 of 04/12).
    ["the saved block precedes the competing duplicate", "A\nB\n", "B\nA\n",
      "B\nA\nB\nExternal line.\n", "orderAmbiguous"],
    // The cases below keep an intact saved span beside the old order: both
    // orders read (owner rule Q3 of 04/12). Lines the write removed from the
    // saved version are content losses (the whole saved version is protected).
    ["an updated frontmatter value does not settle both orders", "---\nm: 1\n---\nA\nB\n",
      "---\nm: 1\n---\nB\nA\n", "---\nm: 2\n---\nB\nA\nB\nExternal line.\n", "orderAmbiguous", { missing: ["m: 1"] }],
    ["an insertion above does not settle both orders", "Title\nA\nB\n", "Title\nB\nA\n",
      "Title\nInserted\nB\nA\nB\nExternal line.\n", "orderAmbiguous"],
    ["an edit to a neighboring line does not settle both orders", "A\nB\nC\n", "B\nA\nC\n",
      "B\nA\nC2\nB\n", "orderAmbiguous", { missing: ["C"] }],
    ["a changed setext heading is a content loss, not an order loss", "m: 1\nA\n---\nB\n---\n",
      "m: 1\nB\n---\nA\n---\n", "m: 2\nB\n---\nA\n---\nC\n---\n", "missing", { missing: ["## m: 1 B"] }],
    ["a full copy in the old order after the saved order reads both orders", "A\nB\n", "B\nA\n",
      "B\nA\nA\nB\n", "orderAmbiguous"],
    ["a full copy of the saved order follows the old order", "A\nB\n", "B\nA\n",
      "A\nB\nB\nA\n", "orderAmbiguous"],
    ["a changed line inside the saved span leaves the order uncertain", "A\nC\nB\n", "B\nC\nA\n",
      "B\nC2\nA\nB\n", "orderAmbiguous", { missing: ["C"] }],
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
      // The saved new line now sits on the other side of a heading: a context
      // question, the first ambiguous pair found (owner rule Q3 of 04/12).
      "orderAmbiguous", { pair: ["# Work", "New"] }],
    ["a copy in a later section does not stand in for the saved section",
      "# Work\nA\nB\n# Archive\n", "# Work\nB\nA\n# Archive\n", "# Work\nA\nB\n# Archive\nB\nA\n", "orderAmbiguous"],
    ["mixed line endings do not hide a copy in an earlier section",
      "# Archive\r\n# Work\nA\rB\n", "# Archive\r\n# Work\nB\nA\r", "# Archive\r\nB\nA\r# Work\nA\rB\n", "orderAmbiguous"],
  ]);
});

test("an intact saved section beside old copies outside it still reads both orders", async t => {
  // Owner rule Q3 of 04/12: an intact saved block does not settle the order.
  await orderCases(t, [
    ["an old copy in a later section",
      "# Work\nA\nB\n# Archive\n", "# Work\nB\nA\n# Archive\n", "# Work\nB\nA\n# Archive\nA\nB\n", "orderAmbiguous"],
    ["a conflict copy after the saved section",
      "# Archive\n## Work\nA\nB\n# Annex\n", "# Archive\n## Work\nB\nA\n# Annex\n",
      "# Archive\n## Work\nB\nA\nA\nB\n# Annex\n", "orderAmbiguous"],
  ]);
});

async function orderCases(t, cases) {
  for (const [label, before, saved, after, component, expected = {}] of cases) await t.test(label, t => {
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
          missing: expected.missing ?? [], reordered: component === "reordered" ? expected.pair ?? ["B", "A"] : undefined,
          orderAmbiguous: component === "orderAmbiguous" ? expected.pair ?? ["B", "A"] : undefined,
        });
      }
    } finally { reader.close(); }
  });
}

test("removing the last saved copy after a conflict copy reports the lost order once", async t => {
  for (const [label, last] of [["old order only", "A\nB\n"], ["old order and an addition", "A\nB\nZ\n"]]) {
    await t.test(label, t => {
      const { open, put, save } = disappearanceFixture(t);
      const journal = open();
      put(journal, "A\nB\n");
      const saved = save(journal, "B\nA\n");
      const copy = put(journal, "B\nA\nA\nB\n");
      // Both orders read beside the intact saved block (owner rule Q3 of 04/12).
      const uncertain = journal.checkDisappearances();
      assert.deepEqual(uncertain.map(f => [f.seq, f.triggerSeq, f.details.orderAmbiguous]),
        [[saved.seq, copy.seq, ["B", "A"]]]);
      journal.markNotified(uncertain);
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

test("a conflict copy is reported once; a later unrelated write adds no order alert", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "m: 1\n# Work\nA\nB\n");
  const saved = save(journal, "m: 1\n# Work\nB\nA\n");
  const copy = put(journal, "m: 1\n# Work\nB\nA\nA\nB\n");
  // Both orders read beside the intact saved block (owner rule Q3 of 04/12).
  const alerts = journal.checkDisappearances();
  assert.deepEqual(alerts.map(f => [f.seq, f.triggerSeq, f.details.orderAmbiguous]), [[saved.seq, copy.seq, ["B", "A"]]]);
  journal.markNotified(alerts);
  const date = put(journal, "m: 2\n# Work\nB\nA\nA\nB\n");
  // The removed saved line is a content loss; the order is not reported again.
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.triggerSeq, f.details.missing,
    f.details.reordered, f.details.orderAmbiguous]), [[saved.seq, date.seq, ["m: 1"], undefined, undefined]]);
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
  // The removed saved line is a content loss (the whole saved version is
  // protected); the order is not reported again.
  const later = put(journal, "m: 2\n# Work\nA\nB\nB\nA\nA\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.triggerSeq, f.details.missing,
    f.details.reordered, f.details.orderAmbiguous]), [[saved.seq, later.seq, ["m: 1"], undefined, undefined]]);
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
    // A leading space is form: Markdown reads the same line, so the saved order is lost (owner rule Q2 of 04/12).
    ["spaced", " A\nB\n", "B\nA\n", " A\nB\n", ["B", "A"]],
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

test("a line moved then edited keeps its saved order, which a later reversal loses", t => {
  // Witness ordre-ligne-deplacee-puis-editee: the latest save protects its whole order (owner rule Q3 of 04/12).
  const { open, put, save, read } = disappearanceFixture(t);
  const journal = open();
  put(journal, "[1]A\n[2]B\n");
  const moved = save(journal, "[2]B\n[1]A\n");
  const edited = save(journal, "[2]B!\n[1]A\n", { editorBaseSha256: moved.sha256 });
  put(journal, "[1]A\n[2]B!\nX\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.reordered]),
    [[edited.seq, ["[2]B!", "[1]A"]]]);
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

test("equal content found elsewhere never records a move: the deletion stays a loss, shown as unproven", t => {
  const { open, put, save, read } = disappearanceFixture(t);
  const journal = open();
  put(journal, "Old\n");
  const kept = save(journal, "Old\nImportant\n");
  put(journal, null, { event: "delete" });
  put(journal, "Old\nImportant\n", { path: "Destination.md", event: "create" });
  assert.deepEqual(journal.checkDisappearances().map(f => [f.path, f.seq]), [["Note.md", kept.seq]]);
  assert.deepEqual([...read(journal.directory).entries({ path: "Destination.md" })].map(entry => [entry.event, entry.fromPath ?? null]),
    [["create", null]], "no rename is inferred from equal bytes");
  const [alert] = journal.openDisappearances().filter(f => f.seq === kept.seq);
  assert.deepEqual([alert.identicalContentAt, alert.identicalContentProven], [["Destination.md"], false]);
  assert.deepEqual(journal.closedDisappearances(), []);
  assert.deepEqual(journal.restoreDisappearance(kept.seq), Buffer.from("Old\nImportant\n"));
  // The reader the MCP server lists alerts with shows the same note.
  const alerts = openAlertReader(journal.directory);
  try {
    const listed = alerts.read(() => alerts.losses("open")).find(f => f.seq === kept.seq);
    assert.deepEqual([listed.identicalContentAt, listed.identicalContentProven], [["Destination.md"], false]);
  } finally { alerts.close(); }
});

// N6, proof annotates, a person closes: no move is recorded from file identity (no entry point is left for it). What a
// reconciliation records of a moved note is what each watched path holds: its source is gone, and the loss alert there
// stays open with the kept bytes until a person handles it, whatever comes at either path afterwards.
test("a moved note is recorded as its paths hold it: the source's loss stays open with its kept bytes, whatever comes after", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  assert.equal(journal.relocateIdentified, undefined);
  put(journal, "Old\n");
  const kept = save(journal, "Old\nImportant\n");
  put(journal, null, { event: "delete" });
  assert.deepEqual(journal.checkDisappearances().map(f => [f.path, f.seq]), [["Note.md", kept.seq]]);
  // Another note at the source, then the moved bytes at the destination, changed and deleted there.
  put(journal, "Another note\n", { path: "Note.md", event: "create" });
  put(journal, "Old\nImportant\n", { path: "Destination.md", event: "create" });
  put(journal, "Old\nImportant\nAdded\n", { path: "Destination.md" });
  put(journal, null, { path: "Destination.md", event: "delete" });
  journal.checkDisappearances();
  const open_ = journal.openDisappearances().filter(f => f.seq === kept.seq);
  assert.equal(open_.length, 1, "still open: only a person closes it");
  assert.deepEqual(journal.restoreDisappearance(kept.seq), Buffer.from("Old\nImportant\n"));
  journal.resolveDisappearance(open_[0].seq, open_[0].triggerSeq, "ignored");
  assert.deepEqual(journal.openDisappearances().filter(f => f.seq === kept.seq), []);
});

test("a pending external deletion survives restart and is released as a loss, whatever equal content appears elsewhere", t => {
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
  journal.releaseDeletion(pending.seq);
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [original.seq], "equal content elsewhere settles nothing");
  assert.deepEqual(journal.openDisappearances().find(f => f.seq === original.seq).identicalContentAt, ["New.md"]);
});

test("a late exact external creation closes nothing: the notified deletion alert stays open, its evidence kept", t => {
  const { open, put, save, advance } = disappearanceFixture(t);
  const journal = open();
  const source = save(journal, "Retained on a different path\n");
  put(journal, null, { event: "delete" });
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [source.seq]);
  journal.markNotified([source.seq]);
  advance(119_997);
  const bytes = journal.restoreDisappearance(source.seq);
  put(journal, bytes, { event: "create", path: "New.md" });
  assert.deepEqual(journal.checkDisappearances(), []);
  const [alert] = journal.openDisappearances().filter(f => f.seq === source.seq);
  assert.ok(alert.notifiedAt);
  assert.deepEqual([alert.identicalContentAt, alert.identicalContentProven], [["New.md"], false]);
  assert.deepEqual(journal.closedDisappearances(), []);
  assert.deepEqual(journal.restoreDisappearance(source.seq), bytes);
});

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

// Owner rules of 04/12 for the loss judge: whole saved version, Markdown reading, order loss versus ambiguity.
// Each case writes `before` (external), the person's save, then each external write, judged one by one.
function r3Case(t, before, saved, writes) {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  if (before !== null) put(journal, before);
  const kept = save(journal, saved);
  const findings = [];
  for (const text of writes) {
    put(journal, text);
    const found = journal.checkDisappearances();
    findings.push(found);
    journal.markNotified(found);
  }
  return { journal, kept, findings };
}

test("R3: an added whole line that opens an Obsidian comment hides saved content", t => {
  const saved = "# Plan\nDécision validée : garder 30 jours.\nSuite du document.\n";
  const { journal, kept, findings: [findings] } = r3Case(t, null, saved,
    ["# Plan\n%%\nDécision validée : garder 30 jours.\nSuite du document.\n"]);
  assert.deepEqual(findings.map(f => [f.seq, f.details.missing]),
    [[kept.seq, ["Décision validée : garder 30 jours.", "Suite du document."]]]);
  assert.deepEqual(journal.restoreDisappearance(kept.seq), Buffer.from(saved));
});

test("R3: a closed comment around a saved line hides it, an added comment hides nothing", t => {
  const { findings: [hidden] } = r3Case(t, null, "A\nB\nC\n", ["A\n%%\nB\n%%\nC\n"]);
  assert.deepEqual(hidden.map(f => f.details.missing), [["B"]]);
  const { findings: [added] } = r3Case(t, null, "A\n\nB\n", ["A\n\n%%\nremarque\n%%\n\nB\n"]);
  assert.deepEqual(added, []);
});

test("R3: the whole saved version is protected, not only the lines the save changed", t => {
  const cases = [
    ["A\nB\nC\n", "B\nA\nC\n", "B\nA\nC2\nB\n", ["C"]],
    ["---\nm: 1\n---\nA\nB\n", "---\nm: 1\n---\nB\nA\n", "---\nm: 2\n---\nB\nA\nX\n", ["m: 1"]],
    ["# T\nA\n", "# T\nA\nmore\n", "# T2\nA\nmore\n", ["# T"]],
  ];
  for (const [before, saved, write, missing] of cases) {
    const { kept, findings: [findings] } = r3Case(t, before, saved, [write]);
    assert.deepEqual(findings.map(f => [f.seq, f.details.missing]), [[kept.seq, missing]], write);
  }
});

test("R3: an inherited line lost after two saves is reported once, by the latest save", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "Keep\nA\n");
  save(journal, "Keep\nA\nB\n");
  const latest = save(journal, "Keep\nA\nB\nC\n");
  put(journal, "A\nB\nC\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.missing]), [[latest.seq, ["Keep"]]]);
});

test("R3: words added inside a saved line replace its value, a reflow does not", t => {
  const { findings: [enriched] } = r3Case(t, "A\n", "A\nLecture.\n", ["A\nLecture du soir.\n"]);
  assert.deepEqual(enriched.map(f => f.details.missing), [["Lecture."]]);
  const { findings: [appended] } = r3Case(t, "A\n", "A\ndate: 12\n", ["A\ndate: 12 updated\n"]);
  assert.deepEqual(appended.map(f => f.details.missing), [["date: 12"]]);
  const { findings: [reflowed] } = r3Case(t, "A\n", "A\nLecture du soir\net du matin.\n",
    ["A\nLecture du soir et du matin.\n"]);
  assert.deepEqual(reflowed, []);
});

test("R3: a saved order that no longer reads is a loss, also after an insertion-only or edited save", t => {
  const cases = [
    ["A\nB\n", "B\nA\nB\n", "A\nB\nB\nX\n"],
    ["A\nB\nA\n", "B\nA\n", "A\nB\nX\n"],
  ];
  for (const [before, saved, write] of cases) {
    const { kept, findings: [findings] } = r3Case(t, before, saved, [write]);
    assert.deepEqual(findings.map(f => [f.seq, Boolean(f.details.reordered), Boolean(f.details.orderAmbiguous)]),
      [[kept.seq, true, false]], saved);
  }
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, "[1]A\n[2]B\n");
  save(journal, "[2]B\n[1]A\n");
  const edited = save(journal, "[2]B!\n[1]A\n");
  put(journal, "[1]A\n[2]B!\nX\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.reordered]),
    [[edited.seq, ["[2]B!", "[1]A"]]]);
});

// I6 (owner rule of 04/12): the latest save protects the order of its whole version, even on a
// new note and even when an earlier save set that order.
test("I6: the latest save protects its whole order, on a new note or set by an earlier save", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const created = save(journal, "First\nSecond\n", { path: "New.md", event: "create" });
  put(journal, "Second\nFirst\n", { path: "New.md" });
  const first = journal.checkDisappearances();
  assert.deepEqual(first.map(f => [f.seq, f.details.reordered, Boolean(f.details.orderAmbiguous)]),
    [[created.seq, ["First", "Second"], false]], "a new note's order");
  journal.markNotified(first);
  put(journal, "[1]A\n[2]B\n[3]C\n", { path: "Old.md", event: "create" });
  const reordered = save(journal, "[2]B\n[1]A\n[3]C\n", { path: "Old.md" });
  const edited = save(journal, "[2]B!\n[1]A\n[3]C\n", { path: "Old.md", editorBaseSha256: reordered.sha256 });
  const latest = save(journal, "[2]B!\n[1]A\n[3]C!\n", { path: "Old.md", editorBaseSha256: edited.sha256 });
  put(journal, "[1]A\n[2]B!\n[3]C!\nX\n", { path: "Old.md" });
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.reordered, Boolean(f.details.orderAmbiguous)]),
    [[latest.seq, ["[2]B!", "[1]A"], false]], "an order an earlier save set");
});

// I2-v4: a reflow moves words within one paragraph. Saved lines of two sections merged into one
// line ("Approved." + "Not" -> "Not Approved.") are not a reflow: their value changed.
test("I2: words of saved lines from different paragraphs merged into one line are a loss, a reflow is not", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const sections = save(journal, "# Section A\nApproved.\n\n# Section B\nNot\n", { path: "Sections.md", event: "create" });
  put(journal, "# Section A\nNot Approved.\n\n# Section B\n", { path: "Sections.md" });
  const paragraphs = save(journal, "Approved.\n\nNot\n", { path: "Paragraphs.md", event: "create" });
  put(journal, "Not Approved.\n", { path: "Paragraphs.md" });
  save(journal, "Approved by\nthe client\n", { path: "Reflow.md", event: "create" });
  put(journal, "Approved by the client\n", { path: "Reflow.md" });
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, [...f.details.missing].sort()]), [
    [sections.seq, ["Approved.", "Not"]],
    [paragraphs.seq, ["Approved.", "Not"]],
  ]);
});

// M2-v4: a YAML comment and a link definition no link reads render nothing, yet hold text the
// person wrote. Removing them is a loss; rewriting a link between inline and reference is not.
test("M2: removing a YAML comment or an unused link definition is a loss, a link rewrite is not", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const comment = save(journal, "---\n# CRITICAL: do not delete\ntitle: Spec\n---\nBody.\n", { path: "Comment.md", event: "create" });
  put(journal, "---\ntitle: Spec\n---\nBody.\n", { path: "Comment.md" });
  const unused = save(journal, "Body.\n\n[ref]: https://example.invalid/kept\n", { path: "Unused.md", event: "create" });
  put(journal, "Body.\n", { path: "Unused.md" });
  save(journal, "See [the spec][ref].\n\n[ref]: https://example.invalid/spec\n", { path: "Used.md", event: "create" });
  put(journal, "See [the spec](https://example.invalid/spec).\n", { path: "Used.md" });
  save(journal, "---\n# Owner: Mike\ntitle: Spec\n---\nBody.\n", { path: "Kept.md", event: "create" });
  put(journal, "---\ntitle: Spec\n# Owner: Mike\n---\nBody.\nMore.\n", { path: "Kept.md" });
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => f.seq), [comment.seq, unused.seq]);
  assert.ok(findings.every(f => f.details.missing.length === 1), JSON.stringify(findings.map(f => f.details.missing)));
});

test("R3: a saved order kept only inside a code block is lost, not ambiguous", t => {
  const { kept, findings: [findings] } = r3Case(t, "# Work\n~~~md\n# literal\n~~~\nA\nB\n# End\n",
    "# Work\n~~~md\n# literal\n~~~\nB\nA\n# End\n", ["# Work\nA\nB\n~~~md\n# literal\nB\nA\n~~~\n# End\n"]);
  assert.deepEqual(findings.map(f => [f.seq, f.details.reordered, f.details.orderAmbiguous]),
    [[kept.seq, ["B", "A"], undefined]]);
});

test("R3: an intact saved order next to a copy of the old order is one ambiguity, then a loss when the copy wins", t => {
  const { kept, findings } = r3Case(t, "A\nB\n", "B\nA\n", ["B\nA\nA\nB\n", "B\nC\nA\nA\nB\n", "A\nB\n"]);
  assert.deepEqual(findings.map(found => found.map(f => [f.seq,
    f.details.orderAmbiguous ? "ambiguity" : f.details.reordered ? "loss" : "other"])),
  [[[kept.seq, "ambiguity"]], [], [[kept.seq, "loss"]]]);
  const { findings: [section] } = r3Case(t, "# Work\nA\nB\n# Archive\n", "# Work\nB\nA\n# Archive\n",
    ["# Work\nB\nA\n# Archive\nA\nB\n"]);
  assert.deepEqual(section.map(f => Boolean(f.details.orderAmbiguous)), [true]);
});

test("R3: a deleted note that comes back is never a loss, with the same or another content", t => {
  for (const back of ["Ancienne note.\nContenu.\n", "Nouvelle note.\n"]) {
    const { open, put, save } = disappearanceFixture(t);
    const journal = open();
    save(journal, "Ancienne note.\nContenu.\n", { event: "create" });
    save(journal, "Ancienne note.\nContenu.\n", { event: "delete" });
    assert.deepEqual(journal.checkDisappearances(), []);
    put(journal, back, { event: "create" });
    assert.deepEqual(journal.checkDisappearances(), [], back);
  }
});

test("R3: only a normal update of a managed date field is excused", t => {
  const header = value => "---\n" + value + "statut: actif\n---\nCorps\n";
  const quiet = [
    ["modification: 2026-12-01\n", "modification: 2026-12-04\n"],
    ["modification: 2026-12-01T09:00\n", "modification: 2026-12-01T09:01\n"],
    ["création: 2026-12-01\nmodification: 2026-12-01\n", "création: 2026-12-01\nmodification: 2026-12-02\n"],
    ["", "modification: 2026-12-02\n"],
  ];
  for (const [before, after] of quiet) {
    const { findings: [findings] } = r3Case(t, null, header(before), [header(after)]);
    assert.deepEqual(findings, [], after);
  }
  const abnormal = [
    ["removed", "modification: 2026-12-01\n", ""],
    ["backwards", "modification: 2026-12-01\n", "modification: 2025-01-01\n"],
    ["invalid date", "modification: 2026-12-01\n", "modification: 2026-13-45\n"],
    ["free text", "modification: 2026-12-01\n", "modification: bientôt\n"],
    ["type change", "modification: 2026-12-01\n", "modification: [2026-12-02]\n"],
  ];
  for (const [label, before, after] of abnormal) {
    const { kept, findings: [findings] } = r3Case(t, null, header(before), [header(after)]);
    assert.deepEqual(findings.map(f => [f.seq, f.details.missing]),
      [[kept.seq, ['modification: "2026-12-01"']]], label);
  }
});

test("R3: a managed date in a header above the YAML limit is excused only for a normal update", t => {
  const big = "bloc: " + "a".repeat(2 ** 21) + "\n";
  for (const [label, after, missing] of [
    ["forward", "modification: 2026-12-02\n" + big, null],
    ["removed", big, ['modification: "2026-12-01"']],
    ["backwards", "modification: 2025-01-01\n" + big, ['modification: "2026-12-01"']],
    ["free text", "modification: bientôt\n" + big, ['modification: "2026-12-01"']],
  ]) {
    const { kept, findings: [findings] } = r3Case(t, null, reviewYaml("modification: 2026-12-01\n" + big),
      [reviewYaml(after)]);
    assert.deepEqual(findings.map(f => [f.seq, f.details.missing]), missing ? [[kept.seq, missing]] : [], label);
  }
});

test("R3: a repeated thematic break alone does not make a saved order ambiguous", t => {
  // Witness bruit-ordre-sections-separateur-ajout: sections swapped, then a section appended elsewhere.
  const { findings: [findings] } = r3Case(t, "A\n\n---\nB\n\n---\n", "B\n\n---\nA\n\n---\n",
    ["B\n\n---\nA\n\n---\nC\n\n---\n"]);
  assert.deepEqual(findings, []);
});

test("R3: a new saved line carried across a heading with its block is an ambiguity, not a loss", t => {
  // Witness ordre-copie-section-anterieure-ligne-nouvelle: a line out of its context (owner rule Q3 of 04/12).
  const { kept, findings: [findings] } = r3Case(t, "# Archive\n# Travail\nA\nB\n", "# Archive\n# Travail\nB\nNew\nA\n",
    ["# Archive\nB\nNew\nA\n# Travail\nA\nB\n"]);
  assert.deepEqual(findings.map(f => [f.seq, f.details.orderAmbiguous, f.details.reordered]),
    [[kept.seq, ["# Travail", "New"], undefined]]);
});

test("R3: a managed date step back is not hidden by an offset, a fraction or another precision", t => {
  const header = value => "---\nmodification: " + value + "\n---\nCorps\n";
  for (const [label, before, after, alert] of [
    ["offset step back", "2026-12-04T10:00:00Z", "2026-12-04T10:00:00+02:00", true],
    ["impossible offset", "2026-12-04T10:00:00Z", "2026-12-04T10:00:00+99:99", true],
    ["fraction step back", "2026-12-04T10:00:00.900Z", "2026-12-04T10:00:00.100Z", true],
    ["date-time to date", "2026-12-04T10:30:00", "2026-12-05", true],
    ["offset to local time", "2026-12-04T10:00:00Z", "2026-12-04T11:00:00", true],
    ["not a timestamp", "0", "5", true],
    ["forward across offsets", "2026-12-04T10:00:00+02:00", "2026-12-04T09:00:00Z", false],
    ["forward fraction", "2026-12-04T10:00:00.1Z", "2026-12-04T10:00:00.25Z", false],
  ]) {
    const { kept, findings: [findings] } = r3Case(t, null, header(before), [header(after)]);
    assert.deepEqual(findings.map(f => f.seq), alert ? [kept.seq] : [], label);
  }
});

test("R3: a stale editor that would step a managed date back is checked, a later date is not", t => {
  for (const [displayedDate, alert] of [["2026-12-01", true], ["2026-12-06", false]]) {
    const { open, save } = disappearanceFixture(t);
    const journal = open();
    const shown = save(journal, "---\nmodification: " + displayedDate + "\n---\nBody\n", { event: "create" });
    const newer = save(journal, "---\nmodification: 2026-12-05\n---\nBody\n", { editorBaseSha256: shown.sha256 });
    save(journal, "---\nmodification: " + displayedDate + "\n---\nBody\nMore\n", { editorBaseSha256: shown.sha256 });
    assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.details.missing]),
      alert ? [[newer.seq, ['modification: "2026-12-05"']]] : [], displayedDate);
  }
});

test("R3: a normal managed date update after a rename stays silent", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const text = "---\nmodification: 2026-12-01\n---\nBody\n";
  save(journal, text, { event: "create", path: "Old.md" });
  save(journal, text, { event: "rename", path: "New.md", fromPath: "Old.md" });
  put(journal, "---\nmodification: 2026-12-02\n---\nBody\n", { path: "New.md" });
  assert.deepEqual(journal.checkDisappearances(), []);
  put(journal, "---\nmodification: 2026-11-01\n---\nBody\n", { path: "New.md" });
  assert.deepEqual(journal.checkDisappearances().map(f => f.details.missing), [['modification: "2026-12-01"']]);
});

test("R3: an oversized header a write changed is unverifiable, never a digest or a doubled date", t => {
  const big = "bloc: " + "a".repeat(2 ** 21) + "\n";
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  put(journal, reviewYaml("status: ok\n" + big));
  const body = save(journal, reviewYaml("status: ok\n" + big) + "Edit\n");
  put(journal, reviewYaml("status: ko\n" + big) + "Edit\n");
  assert.deepEqual(journal.checkDisappearances().map(f => [f.seq, f.kind, f.reason]),
    [[body.seq, "verification-impossible", "A YAML frontmatter comparison exceeded its resource limit"]]);
  const { kept, findings: [doubled] } = r3Case(t, null, reviewYaml("modification: 2026-12-01\n" + big),
    [reviewYaml("modification: 2026-12-02\nmodification: bientôt\n" + big)]);
  assert.deepEqual(doubled.map(f => [f.seq, f.details.missing, f.comparisonWarning]),
    [[kept.seq, ['modification: "2026-12-01"'], "A YAML frontmatter comparison exceeded its resource limit"]]);
});

test("R3: a comment hides saved code, HTML and rules, and text after a closing comment still reads", t => {
  for (const [saved, write, missing] of [
    ["# Plan\n\n```js\nimportant();\n```\n", "# Plan\n\n%%\n```js\nimportant();\n```\n%%\n", ["```js", "important();"]],
    ["# Plan\n\n<div>\nimportant\n</div>\n", "# Plan\n\n%%\n\n<div>\nimportant\n</div>\n\n%%\n", ["<div>", "important", "</div>"]],
    ["A\n\n---\n\nB\n", "A\n\n%%\n\n---\n\n%%\n\nB\n", ["---"]],
    ["A\n\nImportant line.\n", "A\n\n%%\nnote\n%% Important line.\n", null],
    ["A\n\nImportant line.\n", "A\n\n%%note%% Important line.\n", null],
    ["A\n\nImportant line.\n", "A\n\n%%\n\nnote\n\n%% Important line.\n", null],
  ]) {
    const { kept, findings: [findings] } = r3Case(t, null, saved, [write]);
    assert.deepEqual(findings.map(f => [f.seq, f.details.missing]), missing ? [[kept.seq, missing]] : [], write);
  }
});

test("R3: words of another saved line cannot fill a saved line, and a copy read only in an enriched line lends nothing", t => {
  const { kept: interleaved, findings: [negation] } = r3Case(t, null, "Il faut agir.\n\nne pas\n", ["Il ne faut pas agir.\n"]);
  assert.deepEqual(negation.map(f => [f.seq, f.details.missing]), [[interleaved.seq, ["Il faut agir.", "ne pas"]]]);
  const { kept: released, findings: [enriched] } = r3Case(t, null, "foo\nfoo bar\n", ["foo\nbar\nfoo baz\n"]);
  assert.deepEqual(enriched.map(f => [f.seq, f.details.missing]), [[released.seq, ["foo bar"]]]);
  const { findings: [reflowed] } = r3Case(t, null, "foo\nfoo bar\n", ["foo\nfoo\nbar\n"]);
  assert.deepEqual(reflowed, []);
});

test("R3: a saved line lent through a release is discounted once, and the line it lent never", t => {
  // The borrower read in an enriched line and the lent copy read in an enriched line are one
  // unfaithful match, not two: a negative count would hide the later loss of the last copy.
  const { kept, findings: [first, second] } = r3Case(t, null, "foo\nfoo bar\nfoo bar\n",
    ["foo bar\n\nfoo\nbar baz\n\nfoo qux\n", "foo\nbar baz\n"]);
  assert.deepEqual(first.map(f => [f.seq, f.details.missing]), [[kept.seq, ["foo bar"]]]);
  assert.deepEqual(second.map(f => [f.seq, f.details.missing]), [[kept.seq, ["foo bar"]]]);
});

test("R3: merging two paragraphs after a rename stays silent", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  save(journal, "Alpha.\n\nBeta.\n", { event: "create", path: "Old.md" });
  save(journal, "Alpha.\n\nBeta.\n", { event: "rename", path: "New.md", fromPath: "Old.md" });
  put(journal, "Alpha.\nBeta.\n", { path: "New.md" });
  assert.deepEqual(journal.checkDisappearances(), []);
});

test("R3: an inline comment added before a list item or after a line hides nothing", t => {
  for (const [saved, write] of [["- Important item.\n", "- %%note%% Important item.\n"],
    ["> Important quote.\n", "> %%note%% Important quote.\n"],
    ["Important line.\n", "Important line. %%note%%\n"],
    ["- Important item.\n", "- Important item. %%note%%\n"],
    ["- Important item.\n", "- %%a%% %%b%% Important item.\n"]]) {
    const { findings: [findings] } = r3Case(t, null, saved, [write]);
    assert.deepEqual(findings, [], write);
  }
  // The comment still hides what it covers.
  const { findings: [hidden] } = r3Case(t, null, "Keep this decision.\n", ["Keep %%this%% decision.\n"]);
  assert.equal(hidden.length, 1);
});

test("R3: the earliest version left of an external lineage is judged whole once its base expired", t => {
  const { open, put } = disappearanceFixture(t);
  let journal = open();
  const base = put(journal, "Phone paragraph A.\n", { event: "create", skipIfSame: true });
  const kept = put(journal, "Phone paragraph A.\nPhone paragraph B.\n", { skipIfSame: true });
  assert.deepEqual(journal.checkDisappearances(), []);
  const file = path.join(journal.directory, DB_NAME);
  journal.close();
  // The base leaves the journal, as an ordinary expiry would remove it. A deliberate alteration
  // while the journal is closed: the oracle compares the file at the next open, so it is declared.
  const db = new DatabaseSync(file);
  try { db.prepare("DELETE FROM entries WHERE seq = ?").run(base.seq); } finally { db.close(); rebaseline(); }
  journal = open();
  put(journal, "Phone paragraph B.\n", { skipIfSame: true });
  const findings = journal.checkDisappearances();
  assert.deepEqual(findings.map(f => [f.seq, f.details?.missing]), [[kept.seq, ["Phone paragraph A."]]]);
  // A lineage that keeps its base still owns each line once.
  const next = put(journal, "Phone paragraph B.\nPhone paragraph C.\n", { skipIfSame: true });
  assert.deepEqual(journal.checkDisappearances().filter(f => f.triggerSeq === next.seq), []);
});

test("R3: two comment marks on one line of a hidden code block leave it hidden", t => {
  const { kept, findings: [findings] } = r3Case(t, null, "# Plan\n\n```\nimportant();\n```\n",
    ["# Plan\n\n%%\n```\n// %% %%\nimportant();\n```\n%%\n"]);
  assert.deepEqual(findings.map(f => f.seq), [kept.seq]);
});

test("R3: a benign write around many repeated lines stays verifiable", t => {
  const block = Array.from({ length: 2000 }, (_, i) => "Repeated item " + i + ".").join("\n") + "\n";
  const { findings: [findings] } = r3Case(t, block + block, block + block + "Saved line.\n",
    ["Top addition.\n" + block + block + "Saved line.\nBottom addition.\n"]);
  assert.deepEqual(findings, []);
});
test("R3: a benign write at both ends of a long note stays verifiable, as does a later lost order", t => {
  const lines = Array.from({ length: 6000 }, (_, i) => i % 50 === 0 ? "## Section " + i
    : i % 7 === 0 ? "- [ ] todo" : i % 3 === 0 ? "\n```js\n}\n```\n" : "Line " + i + " text.");
  const base = lines.join("\n") + "\n";
  const moved = [...lines];
  moved.splice(5990, 0, ...moved.splice(10, 1));
  for (const [label, saved, write, expected] of [
    ["appended line", base + "Saved.\n", "Top.\n" + base + "Saved.\nBottom.\n", []],
    ["moved line", moved.join("\n") + "\n", "Top.\n" + moved.join("\n") + "\nBottom.\n", []],
    ["moved line restored", moved.join("\n") + "\n", base + "X\n", ["reordered"]],
  ]) {
    const { findings: [findings] } = r3Case(t, base, saved, [write]);
    assert.deepEqual(findings.map(f => f.kind ?? Object.keys(f.details).filter(key => key === "reordered")).flat(),
      expected, label);
  }
});

// CI runs this file, so the independent Markdown judge runs with it.
require("./markdown-judge.test.cjs");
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

// I5 (counter-review of d9b18f29): the check pass reads stored bytes on its own, not through a
// retention verdict. A replaced version whose bytes fail their SHA-256 opens a lasting alert, also
// when an earlier check had already read it (a new session reads each blob again).
for (const checkedFirst of [false, true]) {
  test(`I5${checkedFirst ? " (checked before the corruption)" : ""}: the check pass alerts on a replaced version whose stored bytes fail their SHA-256`, t => {
    const { open, put } = disappearanceFixture(t);
    let journal = open();
    const v0 = put(journal, "Line A.\n", { event: "create" });
    put(journal, "Line A.\nLine B.\n");
    if (checkedFirst) journal.checkDisappearances();
    const directory = journal.directory;
    journal.close();
    overwriteBlob(directory, v0.sha256, Buffer.from("Line A, damaged.\n"));
    journal = open();
    const errors = [];
    journal.checkDisappearances(error => errors.push(error));
    const integrity = () => journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity")
      .map(({ seq, triggerSeq, sha256: digest }) => ({ seq, triggerSeq, digest }));
    assert.deepEqual(integrity(), [{ seq: v0.seq, triggerSeq: 0, digest: v0.sha256 }]);
    assert.deepEqual(errors, []);
    assert.throws(() => openReaderRestore(directory, v0.sha256), /SHA-256/, "damaged bytes are never handed back");
    journal.close();
    journal = open();
    journal.checkDisappearances();
    assert.equal(integrity().length, 1, "the alert is lasting and not repeated");
  });
}

// N5: a deduplicated capture (skipIfSame, gapOnly) or a replayed one (same captureId) holds the
// very bytes the journal keeps under its digest. They are checked before it returns: damaged
// stored bytes are repaired from it, with a lasting alert, never a null or a receipt over them.
for (const mode of ["skipIfSame", "gapOnly", "captureId"]) {
  test(`N5 (${mode}): a capture deduplicated against damaged stored bytes repairs them and alerts`, t => {
    const { open, put } = disappearanceFixture(t);
    let journal = open();
    const content = "Kept\n";
    const first = { event: "create", ...(mode === "captureId" ? { captureId: "session:1" } : {}) };
    const saved = put(journal, content, first);
    const directory = journal.directory;
    journal.close();
    overwriteBlob(directory, saved.sha256, Buffer.from("Kep!\n"));
    journal = open();
    const result = put(journal, content, mode === "captureId" ? first : { event: "modify", [mode]: true });
    if (mode === "captureId") assert.equal(result.seq, saved.seq, "the replay returns its receipt");
    else assert.equal(result, null, "no new version");
    assert.deepEqual(openReaderRestore(directory, saved.sha256), Buffer.from(content));
    const [alert, ...others] = journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity");
    assert.deepEqual(others, []);
    assert.equal(alert.seq, saved.seq);
    assert.equal(alert.repairedSeq, mode === "captureId" ? saved.seq : null);
    assert.match(alert.reason, /repaired/);
  });
}

test("N5 (journal full): a deduplicated capture whose repair cannot be written is refused, never a null", t => {
  const config = fixture(t);
  let wall = start;
  const open = maxBytes => openJournal({ ...config, settings: { retentionDays: 30, maxBytes, actorId: "mike" },
    now: () => wall, monotonicNow: () => wall - start });
  let journal = open(192 * 1024);
  const content = "Kept paragraph.\n".repeat(750);
  const old = append(journal, content, { event: "create", path: "Old.md", observedMs: ++wall });
  const directory = journal.directory;
  journal.close();
  overwriteBlob(directory, old.sha256, Buffer.from("x"));
  journal = open(192 * 1024);
  for (let i = 0; ; i++) {
    try { append(journal, "Filler " + i + "\n" + "F".repeat(3000), { path: `Fill-${i}.md`, event: "create", observedMs: ++wall }); }
    catch (error) { if (error.code === "JOURNAL_CAPACITY") break; throw error; }
  }
  const replay = () => append(journal, content, { path: "Old.md", event: "modify", skipIfSame: true, observedMs: ++wall });
  assert.throws(replay, error => error.code === "JOURNAL_CAPACITY");
  assert.throws(() => openReaderRestore(directory, old.sha256), /SHA-256/);
  journal.close();
  journal = open(4 * 1024 * 1024);
  try {
    assert.equal(replay(), null);
    assert.deepEqual(openReaderRestore(directory, old.sha256), Buffer.from(content));
    assert.equal(journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity").length, 1);
  } finally { journal.close(); }
});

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

// N6 (owner decision of 11/12): equal content never closes, holds back or replaces a loss, in the worker too, where
// live, held and late matches used to turn a deletion into a move or close its alert.
async function workerAppends(config, inputs) {
  const worker = new Worker(path.join(__dirname, "../worker.cjs"), { workerData: { ...config, reconcile: false, maintenance: false } });
  const seen = [];
  const waiters = new Set();
  const settleWaiter = (waiter, action, value) => {
    if (!waiters.delete(waiter)) return;
    clearTimeout(waiter.timer);
    action(value);
  };
  worker.on("message", message => {
    seen.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(message)) settleWaiter(waiter, waiter.resolve, message);
    }
  });
  const failPending = error => {
    for (const waiter of [...waiters]) settleWaiter(waiter, waiter.reject, error);
  };
  worker.on("error", failPending);
  worker.on("exit", code => failPending(new Error(`worker exited (${code})`)));
  const next = predicate => {
    const found = seen.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => settleWaiter(waiter, reject, new Error("worker timeout")), 10_000);
      waiters.add(waiter);
    });
  };
  try {
    await next(message => message.type === "ready");
    const receipts = [];
    for (const [index, input] of inputs.entries()) {
      worker.postMessage({ type: "append", id: index + 1, input });
      receipts.push(await next(message => message.type === "receipt" && message.id === index + 1));
    }
    return receipts;
  } finally {
    failPending(new Error("worker terminated"));
    await worker.terminate();
  }
}

test("N6: a deletion with the same bytes just created elsewhere stays a deletion; its alert shows them, unproven", async t => {
  const config = fixture(t);
  const content = "A note filed elsewhere by a sync client, or copied before a real loss.\n";
  fs.writeFileSync(path.join(config.vault, "Note.md"), content);
  let journal = openJournal(config);
  const saved = journal.append({ path: "Note.md", bytes: Buffer.from(content), origin: "editor-save", event: "create",
    observedMs: Date.now() - 5000 });
  journal.close();
  fs.writeFileSync(path.join(config.vault, "Dest.md"), content);
  fs.unlinkSync(path.join(config.vault, "Note.md"));
  const nowMs = Date.now();
  const [, deletion] = await workerAppends(config, [
    { path: "Dest.md", bytes: Buffer.from(content), origin: "external", event: "create", observedMs: nowMs },
    { path: "Note.md", bytes: null, origin: "external", event: "delete", observedMs: nowMs + 100 },
  ]);
  assert.deepEqual([deletion.entry.event, deletion.entry.path, deletion.entry.fromPath], ["delete", "Note.md", undefined]);
  journal = openJournal(config);
  try {
    for (const held of journal.pendingDeletions()) journal.releaseDeletion(held.seq);
    assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [saved.seq]);
    const [alert] = journal.openDisappearances().filter(f => f.seq === saved.seq);
    assert.deepEqual([alert.identicalContentAt, alert.identicalContentProven], [["Dest.md"], false]);
  } finally { journal.close(); }
});

test("N6: an open deletion alert is not closed when the same bytes appear elsewhere", async t => {
  const config = fixture(t);
  const content = "A notified loss, then the same bytes under another name.\n";
  let journal = openJournal(config);
  const saved = journal.append({ path: "Note.md", bytes: Buffer.from(content), origin: "editor-save", event: "create",
    observedMs: Date.now() - 5000 });
  journal.append({ path: "Note.md", bytes: null, origin: "external", event: "delete", observedMs: Date.now() - 4000 });
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [saved.seq]);
  journal.markNotified([saved.seq]);
  journal.close();
  fs.writeFileSync(path.join(config.vault, "Dest.md"), content);
  await workerAppends(config, [{ path: "Dest.md", bytes: Buffer.from(content), origin: "external", event: "create", observedMs: Date.now() }]);
  journal = openJournal(config);
  try {
    assert.deepEqual(journal.closedDisappearances(), [], "nothing was closed");
    const [alert] = journal.openDisappearances().filter(f => f.seq === saved.seq);
    assert.ok(alert, "the alert stays open");
    assert.deepEqual([alert.identicalContentAt, alert.identicalContentProven], [["Dest.md"], false]);
  } finally { journal.close(); }
});

// N6 (owner decision of 11/12): a deletion closes only by a person's explicit confirmation (the extension's alert view);
// the closed alert keeps what was deleted, when it was confirmed and which version, and its bytes stay restorable.
test("N6: an unconfirmed deletion stays an open loss; a confirmation closes it and keeps what, when and which version", t => {
  const { open, put, save } = disappearanceFixture(t);
  const journal = open();
  const kept = save(journal, "A note an agent created, then deleted by a person.\n");
  const deletion = put(journal, null, { event: "delete" });
  assert.deepEqual(journal.checkDisappearances().map(f => f.seq), [kept.seq]);
  const [opened] = journal.openDisappearances();
  assert.equal(opened.confirmableDeletion, deletion.seq, "the alert offers the confirmation");
  assert.deepEqual(journal.closedDisappearances(), [], "nothing closes on its own");
  journal.confirmDeletion(deletion.seq);
  assert.deepEqual(journal.openDisappearances().filter(f => f.seq === kept.seq), []);
  const [closed] = journal.closedDisappearances();
  assert.deepEqual([closed.path, closed.seq, closed.triggerSeq, closed.sha256, closed.resolution],
    ["Note.md", kept.seq, deletion.seq, kept.sha256, "deletion-confirmed"]);
  assert.ok(!Number.isNaN(Date.parse(closed.resolvedAt)));
  assert.deepEqual(journal.restoreDisappearance(kept.seq, deletion.seq), Buffer.from("A note an agent created, then deleted by a person.\n"));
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
    assert.deepEqual(fs.readdirSync(directory).sort(), [AUTHORITY_NAME, DB_NAME, "journal.sqlite"].sort());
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

// node:sqlite before Node 22.20 refuses positional arguments for numbered parameters (?1, ?2…).
// This stand-in prepare refuses them the same way on any Node, so the rewrite is checked everywhere;
// the CI job on Node 22.13.1 checks the real binding.
test("numbered parameters are bound in order on a node:sqlite that only binds anonymous ones", () => {
  const prepared = [];
  const strictPrepare = sql => {
    if (/\?\d/.test(sql)) throw Object.assign(new Error("column index out of range"), { code: "ERR_SQLITE_ERROR" });
    prepared.push(sql);
    return { run: (...values) => values, get: (...values) => values, all: (...values) => [values], iterate: (...values) => [values][Symbol.iterator]() };
  };
  const repeated = preparePortable(strictPrepare, "UPDATE t SET a = ?1, b = ?2 WHERE c = ?4 AND d = ?3 AND e = ?4 AND f = ?1");
  assert.deepEqual(repeated.run("one", "two", "three", "four"), ["one", "two", "four", "three", "four", "one"]);
  assert.deepEqual(repeated.get(1, 2, 3, 4), [1, 2, 4, 3, 4, 1]);
  assert.deepEqual(repeated.all(1, 2, 3, 4), [[1, 2, 4, 3, 4, 1]]);
  assert.deepEqual([...repeated.iterate(1, 2, 3, 4)], [[1, 2, 4, 3, 4, 1]]);
  assert.equal(prepared.at(-1), "UPDATE t SET a = ?, b = ? WHERE c = ? AND d = ? AND e = ? AND f = ?");
  const plain = preparePortable(strictPrepare, "SELECT ? + ?");
  assert.deepEqual(plain.get(1, 2), [1, 2]);
  assert.throws(() => preparePortable(strictPrepare, "SELECT ?1 + ?"), /mixes numbered and anonymous/);
  const db = new DatabaseSync(":memory:");
  try {
    const real = preparePortable(sql => db.prepare(sql), "SELECT ?2 - ?1 AS v, ?3 || ?3 AS w");
    assert.deepEqual({ ...real.get(10, 3, "x") }, { v: -7, w: "xx" });
  } finally {
    db.close();
  }
});

// node:sqlite from Node 22.13 to 22.15 finalizes a statement that the garbage collector reclaims
// while its iterator still runs. Prepared through preparePortably, the statement stays alive. A
// fixed Node passes either way; the CI job on Node 22.13.1 checks the real defect.
test("an iterated statement survives a garbage collection in the middle of its rows", () => {
  require("node:v8").setFlagsFromString("--expose-gc");
  const gc = require("node:vm").runInNewContext("gc");
  const db = preparePortably(new DatabaseSync(":memory:"));
  try {
    db.exec("CREATE TABLE t(b BLOB)");
    const insert = db.prepare("INSERT INTO t(b) VALUES (?)");
    for (let i = 0; i < 50; i++) insert.run(Buffer.alloc(1024, i));
    let rows = 0;
    for (const row of db.prepare("SELECT b FROM t").iterate()) {
      assert.equal(row.b.length, 1024);
      if (++rows % 5 === 0) gc();
    }
    assert.equal(rows, 50);
  } finally {
    db.close();
  }
});

// Fault injection replaces prepare on the prototype after the journal is open; the portable
// preparation must not have kept the original one.
test("a prepare replaced on the prototype after opening still applies", () => {
  const db = preparePortably(new DatabaseSync(":memory:"));
  const prepare = DatabaseSync.prototype.prepare;
  try {
    db.exec("CREATE TABLE t(a)");
    DatabaseSync.prototype.prepare = function (sql) {
      if (!/^INSERT INTO t/.test(sql)) return prepare.call(this, sql);
      return { run: () => { throw Object.assign(new Error("database or disk is full"), { errcode: 13 }); } };
    };
    assert.throws(() => db.prepare("INSERT INTO t(a) VALUES (?1)").run(1), /database or disk is full/);
    DatabaseSync.prototype.prepare = prepare;
    db.prepare("INSERT INTO t(a) VALUES (?1)").run(1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM t").get().n, 1);
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    db.close();
  }
});
