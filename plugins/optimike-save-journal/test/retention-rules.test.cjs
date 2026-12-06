// Fails any call after which the journal lost an entry, a blob or an alert.
const { rebaseline } = require("./monotonic-oracle.cjs");
// Tests written for the earlier purge: their release expectation waits for a qualified release rule.
const { awaitingRelease, expectsRelease, releaseCollector } = require("./release-pending.cjs");
// Retention rules of the save journal, independent of how losses are judged:
// - the last known version of a note stays, whatever wrote it;
// - a version expires only 30 verified days after a newer version replaced it,
//   when no alert, incident or pending check cites it;
// - an unconfirmed deletion and an ignored alert replace nothing;
// - a new note at the same path does not release the previous note's last version;
// - at the size limit, only expirable versions are freed, and a refused capture
//   leaves a persistent alert.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { openJournal, DB_NAME, DEVICE_NAME, AUTHORITY_NAME } = require("../store.cjs");
const { openReader } = require("../reader.cjs");
const { sha256 } = require("../paths.cjs");

const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 1);

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-retention-"));
  t.after(() => {
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-retention-[A-Za-z0-9]+$/.test(path.relative(parent, real))) {
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  return { dir, root, vault, syncRoots: [] };
}

function clockedJournal(t, settings) {
  const config = fixture(t);
  const clock = { wall: start, elapsed: 0 };
  const open = () => openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed, settings });
  const advance = ms => { clock.wall += ms; clock.elapsed += ms; };
  return { config, clock, open, advance };
}

const kept = (reader, entry) => [...reader.entries()].some(item => item.seq === entry.seq);

function write(journal, name, bytes, traits = {}) {
  return journal.append({
    path: name, event: "modify", origin: "external", observedMs: Date.now(),
    bytes: bytes == null ? null : Buffer.from(bytes), ...traits,
  });
}

// There is no in-place upgrade (owner decision of 04/12). An earlier journal is a file under an
// earlier name (journal.sqlite for every earlier build of this branch): it is never opened for
// writing, a lasting notice names it, and reader.cjs reads it with --file. Tests that upgraded an
// earlier state in place now make that state in such a file, from a copy of the current journal.
function earlierJournal(directory, statements, name = "journal.sqlite") {
  const file = path.join(directory, name);
  fs.copyFileSync(path.join(directory, DB_NAME), file);
  const db = new DatabaseSync(file);
  try {
    const columns = db.prepare("PRAGMA table_info(entries)").all().map(column => column.name);
    for (const statement of statements.split(";").map(part => part.trim()).filter(Boolean)) {
      const dropped = /DROP COLUMN (\w+)$/.exec(statement)?.[1];
      if (!dropped || columns.includes(dropped)) db.exec(statement);
    }
    db.exec("PRAGMA user_version = 0");
  } finally { db.close(); }
  return { file, name, digest: sha256(fs.readFileSync(file)) };
}

// The earlier file is byte for byte as it was, a notice (open or handled) names it, and its saved
// versions restore byte for byte through the reader.
function assertEarlierKept(journal, earlier, versions) {
  assert.equal(sha256(fs.readFileSync(earlier.file)), earlier.digest, earlier.name + " is unchanged");
  const notices = [...journal.openDisappearances(), ...journal.closedDisappearances()]
    .filter(finding => finding.reasonCode === "earlier-journal").map(finding => finding.path);
  assert.deepEqual(notices, [earlier.name]);
  const reader = openReader(path.dirname(earlier.file), { file: earlier.name });
  try {
    for (const [entry, text] of versions) assert.deepEqual(reader.restore(entry.sha256), Buffer.from(text));
  } finally { reader.close(); }
}

// The retention states earlier builds left, made in an earlier file. Slot 4 pinned every external
// version a write replaced unjudged; slot 5 also pinned, by origin (detached < 0), a note a rename
// overwrote, and never marked it replaced. Neither recorded per-version proofs.
const POLICY = slots => "CREATE TABLE retention_policy (slot INTEGER PRIMARY KEY); INSERT INTO retention_policy VALUES " +
  slots.map(slot => "(" + slot + ")").join(", ");

test("the last version of a note stays whatever its origin, and older ones age from their replacement", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const reader = openReader(journal.directory);
  try {
    const phone = write(journal, "Phone.md", "Written on another device\n", { event: "create", observedMs: clock.wall });
    const first = write(journal, "Synced.md", "Version 1\n", { event: "create", observedMs: clock.wall });
    advance(29 * DAY);
    // An observed write is judged; only a verified replacement starts the 30 days (owner decision 6 of 04/12).
    const second = write(journal, "Synced.md", "Version 1\nVersion 2\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(2 * DAY);
    journal.prune();
    assert.ok(kept(reader, phone), "the only version of a note written elsewhere is its last version");
    assert.deepEqual(reader.restore(phone.sha256), Buffer.from("Written on another device\n"));
    assert.ok(kept(reader, first), "replaced two verified days ago, not thirty");

    // A wall-clock jump without a matching monotonic interval does not age anything.
    journal.close();
    clock.wall += 45 * DAY;
    clock.elapsed = 0;
    journal = open();
    journal.prune();
    assert.ok(kept(reader, first));

    advance(28 * DAY - 1);
    journal.prune();
    assert.ok(kept(reader, first));
    advance(1);
    journal.prune();
    // Its bytes may stay as the preimage of the next version; the version itself expired.
    expectsRelease(() => assert.equal(kept(reader, first), false, "30 verified days after its replacement"));
    assert.ok(kept(reader, second));
    advance(400 * DAY);
    journal.prune();
    assert.ok(kept(reader, phone));
    assert.ok(kept(reader, second));
    assert.deepEqual(reader.restore(phone.sha256), Buffer.from("Written on another device\n"));
    assert.deepEqual(reader.restore(second.sha256), Buffer.from("Version 1\nVersion 2\n"));
  } finally { reader.close(); journal.close(); }
}));

test("a new note at the path of an unconfirmed deletion does not release the previous note", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const saved = write(journal, "Reused.md", "Original note\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Reused.md", null, { event: "delete", observedMs: clock.wall });
    journal.checkDisappearances();
    const fresh = write(journal, "Reused.md", "A different note\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    for (const { seq, triggerSeq } of journal.openDisappearances()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    for (let day = 0; day < 4; day++) {
      advance(31 * DAY);
      journal.prune();
    }
    assert.deepEqual(reader.restore(saved.sha256), Buffer.from("Original note\n"));
    assert.deepEqual(reader.restore(fresh.sha256), Buffer.from("A different note\n"));

    // A confirmed deletion: the deleted note's last version then ages normally.
    const confirmed = write(journal, "Deleted.md", "Deleted in Obsidian\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const deletion = write(journal, "Deleted.md", null, { origin: "editor-save", event: "delete", observedMs: clock.wall });
    const successor = write(journal, "Deleted.md", "Successor\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    journal.confirmDeletion(deletion.seq);
    advance(30 * DAY);
    journal.prune();
    expectsRelease(() => assert.equal(reader.restore(confirmed.sha256), null));
    assert.ok(reader.restore(successor.sha256));
  } finally { reader.close(); journal.close(); }
}));

test("a journal without deletion identity is kept as is, and the current journal keeps the deleted note's save", t => {
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const saved = write(journal, "Reused.md", "Saved before the upgrade\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  write(journal, "Reused.md", null, { event: "delete", observedMs: clock.wall });
  const directory = journal.directory;
  journal.close();
  // The earlier format: pins attached to their path, no deletion identity. Earlier version of this
  // test, which upgraded that state in place:
  //   db.exec("DELETE FROM retention_policy WHERE slot <> 1; ALTER TABLE retention_active DROP COLUMN detached");
  const earlier = earlierJournal(directory, POLICY([1]) + "; ALTER TABLE retention_active DROP COLUMN detached");
  journal = open();
  const reader = openReader(directory);
  try {
    write(journal, "Reused.md", "A different note\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    journal.checkDisappearances();
    for (const { seq, triggerSeq } of journal.openDisappearances()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    for (let month = 0; month < 3; month++) {
      advance(31 * DAY);
      journal.prune();
    }
    assert.deepEqual(reader.restore(saved.sha256), Buffer.from("Saved before the upgrade\n"));
    assertEarlierKept(journal, earlier, [[saved, "Saved before the upgrade\n"]]);
  } finally { reader.close(); journal.close(); }
});

test("a matched move carries the deleted note's versions to its destination, not older identities", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const older = write(journal, "Moved.md", "An older note at this path\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Moved.md", null, { event: "delete", observedMs: clock.wall });
    const text = "Saved, then moved by Sync\n";
    const saved = write(journal, "Moved.md", text, { origin: "editor-save", event: "create", observedMs: clock.wall });
    const deletion = write(journal, "Moved.md", null, { event: "delete", waitForRelocation: true, observedMs: clock.wall });
    const [pending] = journal.pendingDeletions();
    assert.equal(pending.seq, deletion.seq);
    assert.equal(journal.reconcilePendingRelocation(pending, "Destination.md", Buffer.from(text)), true);
    // The editor displayed the moved bytes: its recorded base proves it saw them.
    const edited = write(journal, "Destination.md", "Edited after the move\n",
      { origin: "editor-save", editorBaseSha256: saved.sha256, observedMs: clock.wall });
    journal.checkDisappearances();
    for (const { seq, triggerSeq } of journal.openDisappearances()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    for (let month = 0; month < 3; month++) {
      advance(31 * DAY);
      journal.prune();
    }
    expectsRelease(() => assert.equal(kept(reader, saved), false, "replaced at its new path, then expired"));
    assert.equal(kept(reader, deletion), false, "the matched deletion was a move");
    assert.ok(kept(reader, edited));
    assert.deepEqual(reader.restore(older.sha256), Buffer.from("An older note at this path\n"));
  } finally { reader.close(); journal.close(); }
}));

test("at the size limit, expirable versions are freed first and a refusal stays as an alert", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t, { retentionDays: 30, maxBytes: 512 * 1024 });
  let journal = open();
  const reader = openReader(journal.directory);
  const big = fill => Buffer.alloc(220_000, fill);
  try {
    journal.prune();
    const v1 = write(journal, "Big.md", big(1), { event: "create", observedMs: clock.wall });
    // An unjudged replacement keeps v1 (owner decision 6 of 04/12): a confirmed deletion frees it.
    const v2 = write(journal, "Big.md", null, { event: "delete", observedMs: clock.wall });
    journal.confirmDeletion(v2.seq);
    const v3 = write(journal, "Big.md", "Rewritten\n", { event: "create", observedMs: clock.wall });
    advance(31 * DAY);
    // No regular pruning ran since v1 and v2 became expirable: this capture needs their space.
    let other;
    expectsRelease(() => { other = write(journal, "Other.md", big(2), { event: "create", observedMs: clock.wall }); }, "capacity");
    assert.equal(kept(reader, v1), false);
    assert.equal(kept(reader, v2), false);
    assert.equal(reader.restore(v1.sha256), null);
    assert.ok(kept(reader, v3));
    assert.deepEqual(reader.restore(other.sha256), big(2));

    assert.equal(journal.capacityStatus().saturated, false);
    // Only protected versions remain: the capture is refused, nothing protected is purged,
    // and the refusal is recorded where open alerts live.
    assert.throws(() => write(journal, "Third.md", big(3), { event: "create", origin: "editor-save", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    assert.ok(kept(reader, v3));
    assert.deepEqual(reader.restore(other.sha256), big(2));
    // Other components read the saturation, for example to refuse agent writes that need the journal.
    const status = journal.capacityStatus();
    assert.deepEqual(status, { saturated: true, refusals: 1, unrecorded: 0, refused: true, overLimit: status.overLimit,
      storageFull: false, usedBytes: status.usedBytes, maxBytes: 512 * 1024 });
    journal.close();
    journal = open();
    assert.equal(journal.capacityStatus().saturated, true, "a recorded refusal outlives a restart");
    const refused = journal.openDisappearances().filter(finding => finding.reasonCode === "journal-capacity");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].path, "Third.md");
    assert.equal(refused[0].sha256, null);
    assert.equal(journal.checkDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 1);
    journal.markNotified(refused);
    assert.equal(journal.checkDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 0);
    journal.resolveDisappearance(refused[0].seq, refused[0].triggerSeq, "ignored");
    assert.equal(journal.openDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 0);
    assert.equal(journal.capacityStatus().saturated, false, "handled, and no capture refused since");
  } finally { reader.close(); journal.close(); }
}));

// A journal compacted so that it fills its limit exactly, as a full journal is left.
// Earlier version: the same journal in the earlier format (no deletion identity), for the
// one-time upgrade margin, which no longer exists.
function fullJournal(t, notePath, count) {
  const { config, clock } = clockedJournal(t);
  const settings = { retentionDays: 30, maxBytes: 8 * 1024 * 1024 };
  let journal = openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed, settings });
  const saved = [];
  for (let i = 0; i < count; i++) {
    saved.push(write(journal, notePath(i), "Note " + i + "\n", { event: "create", observedMs: clock.wall }));
  }
  const directory = journal.directory;
  journal.close();
  const file = path.join(directory, DB_NAME);
  const db = new DatabaseSync(file);
  db.exec("VACUUM");
  const pageSize = db.prepare("PRAGMA page_size").get().page_size;
  const maxBytes = db.prepare("PRAGMA page_count").get().page_count * pageSize;
  db.close();
  assert.ok(maxBytes >= 128 * 1024);
  const reopen = bytes => openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed,
    settings: { retentionDays: 30, maxBytes: bytes } });
  return { file, directory, maxBytes, pageSize, saved, clock, reopen };
}

const capacityAlerts = findings => findings.filter(finding => finding.reasonCode === "journal-capacity");

test("a full journal in an earlier format stays byte for byte and readable beside a new journal", t => {
  // Earlier version, before the owner decision of 04/12: the full journal finished a one-time
  // upgrade within a margin (retention_policy slot 3 present, every note pinned, the file within
  // a quarter of its limit above it).
  const { file, saved } = fullJournal(t, i => "Note " + i + ".md", 300);
  const { clock, open } = clockedJournal(t, { retentionDays: 30, maxBytes: 128 * 1024 });
  let journal = open();
  const directory = journal.directory;
  journal.close();
  const earlier = path.join(directory, "journal.sqlite");
  fs.copyFileSync(file, earlier);
  const db = new DatabaseSync(earlier);
  try {
    db.exec(POLICY([1]) + "; DELETE FROM retention_active; ALTER TABLE retention_active DROP COLUMN detached; PRAGMA user_version = 0");
  } finally { db.close(); }
  const digest = sha256(fs.readFileSync(earlier));
  journal = open();
  try {
    assert.deepEqual(journal.openDisappearances().map(finding => finding.reasonCode), ["earlier-journal"]);
    assert.equal(journal.capacityStatus().saturated, false, "the new journal has room");
    assert.ok(write(journal, "New.md", "New\n", { event: "create", origin: "editor-save", observedMs: clock.wall }).seq);
  } finally { journal.close(); }
  assert.equal(sha256(fs.readFileSync(earlier)), digest, "the full earlier journal is unchanged");
  const reader = openReader(directory, { file: "journal.sqlite" });
  try {
    for (const [i, entry] of saved.entries()) assert.deepEqual(reader.restore(entry.sha256), Buffer.from("Note " + i + "\n"));
  } finally { reader.close(); }
});

test("a full journal opens to read, alerts, refuses captures and keeps every version, before and after a restart", t => {
  // A limit below the journal's size (a lowered maxBytes). No schema change runs when a journal
  // opens, so nothing can fail there. Earlier version: a full journal of an earlier format that
  // could not finish its upgrade opened with upgradeBlocked and an alert "could not finish its upgrade".
  const folder = "A deeply nested folder name/".repeat(40);
  const { directory, maxBytes, pageSize, saved, clock, reopen } = fullJournal(t, i => folder + "Note " + i + ".md", 60);
  const lowered = maxBytes - 16 * pageSize;
  assert.ok(lowered >= 128 * 1024);
  let journal = reopen(lowered);
  const reader = openReader(directory);
  const restoresAll = () => {
    for (const [i, entry] of saved.entries()) assert.deepEqual(reader.restore(entry.sha256), Buffer.from("Note " + i + "\n"));
  };
  try {
    assert.equal(journal.capacityStatus().saturated, true, "a journal over its limit is saturated from the start");
    assert.equal(journal.capacityStatus().overLimit, true);
    restoresAll();
    assert.throws(() => write(journal, "New.md", "New\n", { event: "create", origin: "editor-save", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    const [alert, ...others] = capacityAlerts(journal.openDisappearances());
    assert.deepEqual(others, []);
    assert.equal(alert.path, "New.md");
    assert.equal(alert.sha256, null);
    assert.match(alert.reason, /Increase maxBytes/);
    assert.equal(capacityAlerts(journal.checkDisappearances()).length, 1, "announced");
    clock.wall += 93 * DAY;
    clock.elapsed += 93 * DAY;
    assert.equal(journal.prune().purged, 0);
    journal.close();
    journal = reopen(lowered);
    assert.equal(journal.capacityStatus().saturated, true, "still saturated after a restart");
    assert.equal(capacityAlerts(journal.openDisappearances()).length, 1, "the alert outlives the restart");
    restoresAll();
    journal.close();
    // With a larger limit and the alert handled, captures resume and the journal is no longer saturated.
    journal = reopen(4 * maxBytes);
    for (const { seq, triggerSeq } of capacityAlerts(journal.openDisappearances())) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    write(journal, "New.md", "New\n", { event: "create", origin: "editor-save", observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, false);
    restoresAll();
  } finally { reader.close(); journal.close(); }
});

test("a full disk at startup still opens the journal to read, saturated, and records the refusal", t => {
  // No schema change runs when a journal opens; its only write is the clock sample. Earlier
  // version: an ALTER TABLE refused by a full disk left an upgrade-blocked journal open to read.
  const { directory, maxBytes, saved, reopen } = fullJournal(t, i => "Note " + i + ".md", 300);
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (!/^INSERT INTO retention_clock/.test(sql)) return statement;
    return { run: () => { throw Object.assign(new Error("database or disk is full"), { errcode: 13 }); } };
  };
  let journal;
  try { journal = reopen(maxBytes); } finally { DatabaseSync.prototype.prepare = prepare; }
  const reader = openReader(directory);
  try {
    assert.equal(journal.capacityStatus().saturated, true);
    assert.equal(journal.capacityStatus().storageFull, true);
    assert.throws(() => write(journal, "New.md", "New\n", { event: "create", observedMs: Date.now() }), { code: "JOURNAL_CAPACITY" });
    assert.equal(capacityAlerts(journal.openDisappearances()).length, 1, "the refusal is an open alert");
    assert.equal(journal.prune().purged, 0);
    assert.deepEqual(reader.restore(saved[0].sha256), Buffer.from("Note 0\n"));
  } finally { reader.close(); journal.close(); }
});

// Rules of 04/12. An absent alert is not a verification: a version that no complete
// verdict cleared keeps its protection at 31 days, 60 days and a year of verified time.
const AGES = [31, 60, 365];
function survives(journal, reader, advance, versions, label) {
  let age = 0;
  for (const days of AGES) {
    advance((days - age) * DAY);
    age = days;
    journal.prune();
    for (const version of versions) assert.ok(kept(reader, version), label + ": seq " + version.seq + " at " + days + " days");
  }
}

for (const [label, setup] of [
  ["the judge stopped between the capture and the judgment", ({ journal, open, clock }) => {
    const saved = write(journal, "Note.md", "Saved line\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Note.md", "Overwritten\n", { observedMs: clock.wall });
    journal.close();
    return { journal: open(), protect: [saved], stopped: true };
  }],
  ["the judge failed on the size bound", ({ journal, clock }) => {
    const first = write(journal, "Note.md", "Line A\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const big = write(journal, "Note.md", "x".repeat(17 * 1024 * 1024) + "\n", { origin: "editor-save", observedMs: clock.wall });
    write(journal, "Note.md", "Overwritten\n", { observedMs: clock.wall });
    return { journal, protect: [first, big], reason: /16 MiB comparison limit/ };
  }],
  ["the judge failed on the line-order work bound", ({ journal, clock }) => {
    const first = write(journal, "Note.md", "Line A\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const long = write(journal, "Note.md", "a\n".repeat(1_000_001), { origin: "editor-save", observedMs: clock.wall });
    write(journal, "Note.md", "Overwritten\n", { observedMs: clock.wall });
    return { journal, protect: [first, long], reason: /line-order comparison limit/ };
  }],
  ["the comparison was incomplete", ({ journal, clock }) => {
    const body = "a\n\n".repeat(520_000);
    const saved = write(journal, "Note.md", body + "Keep this\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Note.md", body, { origin: "local", observedMs: clock.wall });
    return { journal, protect: [saved], reason: /Markdown structure comparison/ };
  }],
  ["the saved order stayed ambiguous", ({ journal, clock }) => {
    write(journal, "Note.md", "A\nB\n", { event: "create", observedMs: clock.wall });
    const saved = write(journal, "Note.md", "B\nA\n", { origin: "editor-save", observedMs: clock.wall });
    write(journal, "Note.md", "A\nB\nA\nExternal line.\n", { observedMs: clock.wall });
    return { journal, protect: [saved], ambiguous: true };
  }],
  ["a loss alert was raised", ({ journal, clock }) => {
    const saved = write(journal, "Note.md", "Saved line\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Note.md", "Overwritten\n", { observedMs: clock.wall });
    return { journal, protect: [saved] };
  }],
]) {
  // A judge stopped before judging raises no alert, so there is none to ignore: run that case once.
  const variants = label === "the judge stopped between the capture and the judgment" ? [false] : [false, true];
  for (const ignored of variants) {
    test("without a complete verdict, protection holds when " + label + (ignored ? ", alert ignored" : ""), t => {
      const { clock, open, advance } = clockedJournal(t);
      const { journal, protect, stopped, reason, ambiguous } = setup({ journal: open(), open, clock });
      const reader = openReader(journal.directory);
      try {
        if (stopped) {
          // The worker stopped before judging: the start after it prunes before any judgment.
          survives(journal, reader, advance, protect, label);
          return;
        }
        const findings = journal.checkDisappearances();
        if (reason) assert.ok(findings.some(f => f.kind === "verification-impossible" && reason.test(f.reason)), label);
        if (ambiguous) assert.ok(findings.some(f => f.details?.orderAmbiguous), label);
        if (ignored) {
          for (const { seq, triggerSeq } of journal.openDisappearances()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
        }
        survives(journal, reader, advance, protect, label);
      } finally { reader.close(); journal.close(); }
    });
  }
}

// A faulty judge, as the R3 corpus injects it: silent (returns at once, no verdict) or
// throwing on its first step. A check ends only on the judge's explicit complete verdict.
function openWithJudge(judge) {
  const storeFile = require.resolve("../store.cjs");
  const judgeFile = require.resolve("../disappearance.cjs");
  const real = require.cache[judgeFile];
  const store = require.cache[storeFile];
  try {
    require.cache[judgeFile] = { id: judgeFile, filename: judgeFile, loaded: true,
      exports: { ...real.exports, disappearanceSteps: judge } };
    delete require.cache[storeFile];
    return require(storeFile).openJournal;
  } finally {
    require.cache[judgeFile] = real;
    require.cache[storeFile] = store;
  }
}

for (const [kind, judge] of [
  ["silent", function* () { return; }],
  ["throwing", function* () { throw new Error("faulty judge"); }],
]) {
  for (const [label, setup] of [
    ["an overwritten editor save", (journal, at) => {
      const saved = write(journal, "Note.md", "Saved line\n", { origin: "editor-save", event: "create", observedMs: at });
      write(journal, "Note.md", "Overwritten\n", { observedMs: at });
      return [saved];
    }],
    // No editor save to name in an alert: the failure has nothing to record.
    ["a history of plugin writes only", (journal, at) => {
      const plugin = write(journal, "Note.md", "Written by a plugin\n", { origin: "local", event: "create", observedMs: at });
      write(journal, "Note.md", "Overwritten\n", { observedMs: at });
      return [plugin];
    }],
    // An editor save over an external version it never displayed: only the preimage branch runs,
    // and it fails before its first candidate.
    ["the preimage branch before its first candidate", (journal, at) => {
      const external = write(journal, "Note.md", "Written elsewhere\n", { event: "create", captureId: "pre", observedMs: at });
      write(journal, "Note.md", "Saved over it\n", { origin: "editor-save", preimageCaptureId: "pre", observedMs: at });
      return [external];
    }],
  ]) {
    test("a " + kind + " judge leaves the check pending: " + label, t => {
      const config = fixture(t);
      const clock = { wall: start, elapsed: 0 };
      const advance = ms => { clock.wall += ms; clock.elapsed += ms; };
      const journal = openWithJudge(judge)({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed });
      const reader = openReader(journal.directory);
      try {
        const protect = setup(journal, clock.wall);
        const errors = [];
        journal.checkDisappearances(error => errors.push(error));
        survives(journal, reader, advance, protect, kind + " judge, " + label);
        // With an editor save to name, the failure is a stored alert; otherwise the worker shows
        // its non-persistent notice, again at each start while the check stays pending.
        assert.deepEqual(errors.map(error => error.persisted), [label === "an overwritten editor save"]);
        assert.equal(journal.openDisappearances().length, label === "an overwritten editor save" ? 1 : 0);
      } finally { reader.close(); journal.close(); }
    });
  }
}

// Voie B at the size limit: nothing is freed. The capture is refused frankly, every retained
// version stays restorable, and the refusal stays visible: open until handled, then as history.
// M3-v4: the limit can also stop the journal from recording a check or a verdict. Until a later
// write fits, its guarantees are not assured, so it reports itself saturated (agent writes stop).
// M1-v4, M2-v4, I2-v4: 'preserved' claims every line kept. A replacement that reorders lines,
// drops a YAML comment or an unused link definition, or merges two lines of different sections
// into one keeps no line-for-line copy: no proof. A replacement that only adds lines keeps one.
// The proof is not computed while no release rule is qualified (preservationVerdicts is not run):
// retentionProof stays unknown, and the earlier expectation waits for a release rule.
test("a replaced version is preserved only when each of its lines stays whole and in order", awaitingRelease(t => {
  const { clock, open } = clockedJournal(t);
  const journal = open();
  const proof = seq => {
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
    try { return db.prepare("SELECT retentionProof FROM entries WHERE seq = ?").get(seq).retentionProof; } finally { db.close(); }
  };
  const replace = (name, saved, replacement) => {
    const first = write(journal, name, saved, { event: "create", observedMs: clock.wall });
    write(journal, name, replacement, { observedMs: clock.wall });
    return first.seq;
  };
  try {
    const cases = {
      reordered: replace("Order.md", "Alpha\nBeta\n", "Beta\nAlpha\n"),
      comment: replace("Comment.md", "---\n# CRITICAL: do not delete\ntitle: Spec\n---\nBody.\n", "---\ntitle: Spec\n---\nBody.\n"),
      reference: replace("Reference.md", "Body.\n\n[ref]: https://example.invalid\n", "Body.\n"),
      merged: replace("Merged.md", "# Section A\nApproved.\n\n# Section B\nNot\n", "# Section A\nNot Approved.\n\n# Section B\n"),
      added: replace("Added.md", "# Title\nLine A.\n", "# Title\nLine A.\nLine B.\n"),
      inserted: replace("Inserted.md", "Line A.\nLine C.\n", "Line A.\nLine B.\nLine C.\n"),
    };
    journal.checkDisappearances();
    const proofs = () => Object.fromEntries(Object.entries(cases).map(([label, seq]) => [label, proof(seq)]));
    assert.deepEqual(proofs(), { reordered: null, comment: null, reference: null, merged: null, added: null, inserted: null });
    // Earlier expectation, kept: the proof computed at each check.
    expectsRelease(() => assert.deepEqual(proofs(), {
      reordered: "none", comment: "none", reference: "none", merged: "none", added: "preserved", inserted: "preserved",
    }));
  } finally { journal.close(); }
}));

// Guard, not a fix: nothing is released while no release rule is qualified. It pins that a version
// whose only proof is 'preserved' stays, whatever the verified time, even when the added line
// reverses its meaning.
test("a preserved proof alone never releases a version, even when an added line reverses its meaning", t => {
  const { clock, open, advance } = clockedJournal(t, { retentionDays: 30 });
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const saved = write(journal, "Decision.md", "Approved.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Decision.md", "Not:\nApproved.\n", { observedMs: clock.wall });
    journal.checkDisappearances();
    // Earlier version: the check computed the proof, and this read "preserved". The proof is no
    // longer computed while no release rule is qualified; it is written here, as a journal from an
    // earlier build (or a future rule) holds it, so the guard still covers a 'preserved' version.
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
    try {
      assert.equal(db.prepare("SELECT retentionProof FROM entries WHERE seq = ?").get(saved.seq).retentionProof, null);
      db.prepare("UPDATE entries SET retentionProof = 'preserved' WHERE seq = ?").run(saved.seq);
      assert.equal(db.prepare("SELECT retentionProof FROM entries WHERE seq = ?").get(saved.seq).retentionProof, "preserved");
    } finally { db.close(); }
    for (const days of [31, 400]) {
      advance(days * DAY);
      assert.throws(() => journal.releaseVersions(), { code: "RELEASE_NOT_QUALIFIED" });
      assert.equal(journal.prune().purged, 0);
      assert.ok(kept(reader, saved));
      assert.deepEqual(reader.restore(saved.sha256), Buffer.from("Approved.\n"));
    }
  } finally { reader.close(); journal.close(); }
});

// Earlier version: "a full journal while recording a verdict counts as saturated until a later
// write fits". It stopped the verdict transaction (preservationVerdicts), then expected the next
// check to record the proof ("preserved") and end the saturation. The verdict is no longer computed
// while no release rule is qualified, so the limit stops a check here. Next version (37ebe2c9):
// "... until a later capture fits": a later check did not end it, an accepted capture did. Now a
// stopped check ends only with its cause: a check pass that records it. A capture records no check.
test("a full journal while recording a check counts as saturated until a check pass records it", t => {
  const { clock, open } = clockedJournal(t, { retentionDays: 30 });
  const journal = open();
  const exec = DatabaseSync.prototype.exec;
  try {
    write(journal, "Note.md", "Line A.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Note.md", "Line A.\nLine B.\n", { observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, false);
    const failures = [];
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "BEGIN IMMEDIATE" && /checkSteps/.test(new Error().stack)) {
        throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      }
      return exec.call(this, sql);
    };
    try { journal.checkDisappearances(failure => failures.push(failure)); } finally { DatabaseSync.prototype.exec = exec; }
    assert.ok(failures.length >= 1, "the failed check is reported");
    assert.equal(journal.capacityStatus().storageFull, true);
    assert.equal(journal.capacityStatus().saturated, true, "a check the limit stopped means captures are not guaranteed");
    assert.equal(journal.capacityStatus().causes.stoppedChecks, "error", "an injected error, not the limit nor the disk");
    // A capture that fits records no check: the journal stays saturated (earlier expectation:
    //   write(journal, "Other.md", ...); assert.equal(journal.capacityStatus().saturated, false);).
    write(journal, "Other.md", "Fits.\n", { event: "create", observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, true, "a capture does not end a stopped check");
    // The next check pass records it and ends it (earlier expectation: still saturated).
    journal.checkDisappearances();
    assert.equal(journal.capacityStatus().saturated, false);
  } finally { DatabaseSync.prototype.exec = exec; journal.close(); }
});

test("a full journal refuses the capture, keeps every version and keeps the refusal visible", t => {
  const { config, clock, open, advance } = clockedJournal(t, { retentionDays: 30, maxBytes: 512 * 1024 });
  let journal = open();
  const reader = openReader(journal.directory);
  // Two of these fit under the limit, a third does not.
  const big = fill => Buffer.alloc(180_000, fill);
  const refusals = () => journal.openDisappearances().filter(finding => finding.reasonCode === "journal-capacity");
  try {
    const v1 = write(journal, "Big.md", big(1), { event: "create", observedMs: clock.wall });
    const v2 = write(journal, "Big.md", null, { event: "delete", observedMs: clock.wall });
    journal.confirmDeletion(v2.seq);
    const v3 = write(journal, "Big.md", big(4), { event: "create", origin: "editor-save", observedMs: clock.wall });
    advance(400 * DAY);
    assert.equal(journal.prune().purged, 0);
    assert.throws(() => write(journal, "Third.md", big(3), { event: "create", origin: "editor-save", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY", message: /retained versions were preserved/ });
    for (const version of [v1, v2, v3]) assert.ok(kept(reader, version));
    assert.deepEqual(reader.restore(v1.sha256), big(1));
    assert.deepEqual(reader.restore(v3.sha256), big(4));
    assert.equal(journal.capacityStatus().saturated, true);
    assert.equal(journal.capacityStatus().refusals, 1);
    // The hourly pruning pass runs while the refusal is open, before and after a restart.
    advance(DAY);
    assert.equal(journal.prune().purged, 0);
    assert.equal(journal.capacityStatus().refusals, 1, "pruning keeps an open refusal");
    journal.close();
    journal = open();
    assert.equal(journal.prune().purged, 0);
    assert.equal(journal.capacityStatus().saturated, true, "a recorded refusal outlives a restart");
    const [refused] = refusals();
    assert.equal(refused.path, "Third.md");
    assert.equal(refused.sha256, null);
    journal.markNotified([refused]);
    journal.resolveDisappearance(refused.seq, refused.triggerSeq, "ignored");
    assert.deepEqual(refusals(), []);
    // A full journal stays identifiable as full, after a restart too (owner decision of 04/12):
    // handling the alert frees nothing. Earlier expectation, true only because the restart above
    // had cleared an in-memory flag:
    //   assert.equal(journal.capacityStatus().saturated, false, "handled, and no capture refused since");
    assert.equal(journal.capacityStatus().saturated, true, "handled, but no capture has fitted since the refusal");
    const history = journal.closedDisappearances().filter(finding => finding.reasonCode === "journal-capacity");
    assert.deepEqual(history.map(finding => [finding.path, finding.resolution]), [["Third.md", "ignored"]]);
    advance(400 * DAY);
    assert.equal(journal.prune().purged, 0);
    assert.equal(journal.closedDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 1,
      "a handled refusal stays as history after pruning");
    // A later refusal on the same note opens a new alert; the handled one stays as history.
    assert.throws(() => write(journal, "Third.md", big(5), { event: "create", origin: "editor-save", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    assert.equal(refusals().length, 1);
    assert.equal(journal.closedDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 1);
    assert.equal(journal.capacityStatus().saturated, true);
    for (const version of [v1, v2, v3]) assert.ok(kept(reader, version));
    // A larger limit, the refusal handled and a capture that fits end the saturation.
    journal.close();
    journal = openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed,
      settings: { retentionDays: 30, maxBytes: 2 * 1024 * 1024 } });
    for (const { seq, triggerSeq } of refusals()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    write(journal, "Third.md", big(5), { event: "create", origin: "editor-save", observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, false);
    for (const version of [v1, v2, v3]) assert.ok(kept(reader, version));
  } finally { reader.close(); journal.close(); }
});

// Same shape as the judge's probe "probe-deux-episodes-saturation" (faulty store resaturation-silent of
// scripts/r3-regression-corpus): a refusal, its alert handled, then a refusal on another note, then a restart.
// The second episode has its own open alert; the first stays as history.
test("a second saturation episode on another note, after the first was handled, opens its own alert", t => {
  const { clock, open, advance } = clockedJournal(t, { retentionDays: 30, maxBytes: 512 * 1024 });
  let journal = open();
  const reader = openReader(journal.directory);
  const refusals = () => journal.openDisappearances().filter(finding => finding.reasonCode === "journal-capacity");
  const history = () => journal.closedDisappearances().filter(finding => finding.reasonCode === "journal-capacity");
  const human = { event: "create", origin: "editor-save" };
  try {
    const v1 = write(journal, "Big1.md", Buffer.alloc(180_000, 1), { ...human, observedMs: clock.wall });
    advance(1000);
    const v2 = write(journal, "Big2.md", Buffer.alloc(180_000, 2), { ...human, observedMs: clock.wall });
    advance(1000);
    assert.throws(() => write(journal, "Big3.md", Buffer.alloc(220_000, 3), { ...human, observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    const [first, ...noOther] = refusals();
    assert.deepEqual(noOther, []);
    assert.equal(first.path, "Big3.md");
    advance(1000);
    journal.markNotified([first]);
    journal.resolveDisappearance(first.seq, first.triggerSeq, "ignored");
    assert.deepEqual(refusals(), []);
    advance(1000);
    assert.throws(() => write(journal, "Big4.md", Buffer.alloc(220_000, 4), { ...human, observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    advance(1000);
    journal.close();
    journal = open();
    assert.deepEqual(refusals().map(finding => finding.path), ["Big4.md"], "the second refusal is signalled after a restart");
    assert.deepEqual(history().map(finding => [finding.path, finding.resolution]), [["Big3.md", "ignored"]]);
    assert.equal(journal.capacityStatus().saturated, true);
    for (const version of [v1, v2]) assert.ok(kept(reader, version));
    assert.deepEqual(reader.restore(v1.sha256), Buffer.alloc(180_000, 1));
    assert.deepEqual(reader.restore(v2.sha256), Buffer.alloc(180_000, 2));
  } finally { reader.close(); journal.close(); }
});

test("a replacement judged completely without loss becomes purgeable after 30 days", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const saved = write(journal, "Note.md", "Saved line\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const addition = write(journal, "Note.md", "Saved line\nAdded elsewhere\n", { observedMs: clock.wall });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(30 * DAY - 1);
    journal.prune();
    assert.ok(kept(reader, saved));
    advance(1);
    journal.prune();
    expectsRelease(() => assert.equal(kept(reader, saved), false));
    assert.ok(kept(reader, addition));
  } finally { reader.close(); journal.close(); }
}));

test("the history of a confirmed loss never disappears, whatever closed it", t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  try {
    for (const name of ["Ignored.md", "Restored.md"]) {
      write(journal, name, "Saved line\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
      write(journal, name, "Overwritten\n", { observedMs: clock.wall });
    }
    const losses = journal.checkDisappearances();
    assert.equal(losses.length, 2);
    for (const { seq, triggerSeq, path } of losses) {
      journal.resolveDisappearance(seq, triggerSeq, path === "Ignored.md" ? "ignored" : "restored");
    }
    let age = 0;
    for (const days of AGES) {
      advance((days - age) * DAY);
      age = days;
      journal.prune();
      assert.deepEqual(journal.closedDisappearances().map(f => [f.path, f.resolution]).sort(),
        [["Ignored.md", "ignored"], ["Restored.md", "restored"]], days + " days");
    }
  } finally { journal.close(); }
});

test("a restored loss becomes recovered on its own, apart from acknowledging the incident", t => {
  const { clock, open } = clockedJournal(t);
  const journal = open();
  try {
    const text = "Saved line\n";
    // Restored after the judgment: the open alert is marked recovered and stays to acknowledge.
    write(journal, "After.md", text, { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "After.md", "Overwritten\n", { observedMs: clock.wall });
    // A partial restoration does not establish the content.
    write(journal, "Partial.md", text + "Second line\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Partial.md", "Overwritten\n", { observedMs: clock.wall });
    // Marked restored by a person, content never established.
    write(journal, "Marked.md", text, { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Marked.md", "Overwritten\n", { observedMs: clock.wall });
    assert.equal(journal.checkDisappearances().length, 3);
    const back = write(journal, "After.md", text, { observedMs: clock.wall });
    write(journal, "Partial.md", text, { observedMs: clock.wall });
    // Restored before the judgment ran.
    write(journal, "Before.md", text, { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Before.md", "Overwritten\n", { observedMs: clock.wall });
    const early = write(journal, "Before.md", text, { observedMs: clock.wall });
    journal.checkDisappearances();
    const alerts = Object.fromEntries(journal.openDisappearances().map(f => [f.path, f]));
    assert.equal(alerts["After.md"].recoveredSeq, back.seq);
    assert.equal(alerts["After.md"].recoveredAt, back.savedAt);
    assert.equal(alerts["Before.md"].recoveredSeq, early.seq);
    assert.equal(alerts["Partial.md"].recoveredAt, undefined);
    assert.equal(alerts["Marked.md"].recoveredAt, undefined);
    // Acknowledgment and recovery are independent.
    journal.resolveDisappearance(alerts["After.md"].seq, alerts["After.md"].triggerSeq, "ignored");
    journal.resolveDisappearance(alerts["Marked.md"].seq, alerts["Marked.md"].triggerSeq, "restored");
    const closed = Object.fromEntries(journal.closedDisappearances().map(f => [f.path, f]));
    assert.equal(closed["After.md"].resolution, "ignored");
    assert.equal(closed["After.md"].recoveredSeq, back.seq);
    assert.equal(closed["Marked.md"].resolution, "restored");
    assert.equal(closed["Marked.md"].recoveredAt, undefined);
    assert.deepEqual(journal.openDisappearances().map(f => f.path).sort(), ["Before.md", "Partial.md"]);
  } finally { journal.close(); }
});

test("a deletion made in Obsidian without an attested gesture keeps the last version", t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const saved = write(journal, "Deleted.md", "Deleted in Obsidian\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Deleted.md", null, { origin: "editor-save", event: "delete", observedMs: clock.wall });
    const successor = write(journal, "Deleted.md", "Successor\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    survives(journal, reader, advance, [saved, successor], "Obsidian deletion");
  } finally { reader.close(); journal.close(); }
});

test("only Confirm deletion starts the 30 days, from the alert or from the list", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const reader = openReader(journal.directory);
  try {
    // Deleted elsewhere after a save on this computer: an alert names the deletion.
    const saved = write(journal, "Alerted.md", "Saved here\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const alerted = write(journal, "Alerted.md", null, { event: "delete", observedMs: clock.wall });
    // Written and deleted on a phone: no alert, only the list.
    const phone = write(journal, "Phone.md", "Phone note\n", { event: "create", observedMs: clock.wall });
    const removed = write(journal, "Phone.md", null, { event: "delete", observedMs: clock.wall });
    // Deleted in Obsidian: also unconfirmed.
    const local = write(journal, "Local.md", "Local note\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const trashed = write(journal, "Local.md", null, { origin: "editor-save", event: "delete", observedMs: clock.wall });
    const [alert, ...others] = journal.checkDisappearances();
    assert.deepEqual(others, []);
    assert.equal(alert.confirmableDeletion, alerted.seq);
    // Ignoring is not confirming.
    journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
    assert.deepEqual(journal.unconfirmedDeletions().map(d => [d.seq, d.path]),
      [[alerted.seq, "Alerted.md"], [removed.seq, "Phone.md"], [trashed.seq, "Local.md"]]);
    advance(61 * DAY);
    journal.prune();
    for (const version of [saved, phone, local]) assert.ok(kept(reader, version));

    for (const { seq } of journal.unconfirmedDeletions()) journal.confirmDeletion(seq);
    assert.deepEqual(journal.unconfirmedDeletions(), []);
    // The alert a person already ignored keeps that resolution: confirming the deletion later
    // never rewrites it (owner decision of 04/12). Earlier expectation, which overwrote it:
    //   assert.deepEqual(journal.closedDisappearances().map(f => f.resolution), ["deletion-confirmed"]);
    assert.deepEqual(journal.closedDisappearances().map(f => f.resolution), ["ignored"]);
    journal.close();
    journal = open();
    advance(30 * DAY - 1);
    journal.prune();
    for (const version of [saved, phone, local]) assert.ok(kept(reader, version), "29 days after the confirmation");
    advance(1);
    journal.prune();
    expectsRelease(() => { for (const version of [saved, phone, local]) assert.equal(reader.restore(version.sha256), null); });
    for (const deletion of [alerted, removed, trashed]) assert.equal(kept(reader, deletion), false);
  } finally { reader.close(); journal.close(); }
}));

test("confirming a deletion closes its open alert, which then expires with the version", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const saved = write(journal, "Alerted.md", "Saved here\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const deletion = write(journal, "Alerted.md", null, { event: "delete", observedMs: clock.wall });
    journal.checkDisappearances();
    journal.confirmDeletion(deletion.seq);
    assert.deepEqual(journal.openDisappearances(), []);
    assert.deepEqual(journal.closedDisappearances().map(f => f.resolution), ["deletion-confirmed"]);
    advance(30 * DAY);
    journal.prune();
    // A closed alert stays visible as history while no expiry rule is qualified (owner decision of 04/12).
    // Earlier expectation, now waiting for that rule: assert.deepEqual(journal.closedDisappearances(), []);
    assert.deepEqual(journal.closedDisappearances().map(f => f.resolution), ["deletion-confirmed"]);
    expectsRelease(() => assert.deepEqual(journal.closedDisappearances(), []));
  } finally { reader.close(); journal.close(); }
}));

test("an external version replaced by another external write stays unless its replacement keeps every line", awaitingRelease(t => {
  // Owner decision 6 of 04/12: an unverified version does not become purgeable by ageing alone. The
  // judge's verdict on the exact pair (replaced version, replacement) is the proof that may let it age.
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const lost = write(journal, "Lost.md", "Base.\nLine from Sync.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Lost.md", "Base.\n", { observedMs: clock.wall });
    const grown = write(journal, "Grown.md", "Base.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Grown.md", "Base.\nNext.\n", { observedMs: clock.wall });
    write(journal, "Grown.md", "Base.\nNext.\nOther.\n", { observedMs: clock.wall });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(31 * DAY);
    journal.prune();
    assert.ok(kept(reader, lost), "its replacement lost a line, and nothing else proves it");
    expectsRelease(() => assert.equal(kept(reader, grown), false, "its replacement keeps every line of it"));
    // A later observed write is judged for what it removed itself: the earlier replacement
    // stays unproved, so its version stays.
    write(journal, "Lost.md", "Base.\nAgain.\n", { observedMs: clock.wall, skipIfSame: true });
    write(journal, "Grown.md", "Base.\nNext.\nOther.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(400 * DAY);
    journal.prune();
    assert.ok(kept(reader, lost));
    assert.deepEqual(reader.restore(lost.sha256), Buffer.from("Base.\nLine from Sync.\n"));
  } finally { reader.close(); journal.close(); }
}));

test("a replacement the judge checks completely still ages normally", awaitingRelease(t => {
  // The unverified pin applies only when no check judges the replacement.
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const first = write(journal, "Observed.md", "Base.\n", { event: "create", observedMs: clock.wall, skipIfSame: true });
    write(journal, "Observed.md", "Base.\nNext.\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(30 * DAY);
    journal.prune();
    expectsRelease(() => assert.equal(kept(reader, first), false));
  } finally { reader.close(); journal.close(); }
}));

test("an external version replaced on a note with earlier local saves stays until a complete verdict covers it", t => {
  // The local-history check that such a write queues judges only local versions, never the
  // external version the write replaced.
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    write(journal, "Phone.md", "Base.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const phone = write(journal, "Phone.md", "Base.\nImportant phone text.\n", { observedMs: clock.wall });
    assert.deepEqual(journal.checkDisappearances(), []);
    write(journal, "Phone.md", "Base.\n", { observedMs: clock.wall });
    assert.deepEqual(journal.checkDisappearances(), []);
    write(journal, "Phone.md", "Base.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(31 * DAY);
    journal.prune();
    assert.ok(kept(reader, phone), "never judged, so never purgeable by ageing");
    assert.deepEqual(reader.restore(phone.sha256), Buffer.from("Base.\nImportant phone text.\n"));
  } finally { reader.close(); journal.close(); }
});

test("a replacement whose preimage is unknown keeps the version it replaced", t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const synced = write(journal, "Unknown.md", "Important Sync version.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Unknown.md", "Local edit without preimage.\n", { origin: "editor-save", preimageUnknown: true, observedMs: clock.wall });
    assert.deepEqual(journal.checkDisappearances().map(alert => alert.reasonCode), ["preimage-unknown"]);
    for (const { seq, triggerSeq } of journal.openDisappearances()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    advance(400 * DAY);
    journal.prune();
    assert.deepEqual(reader.restore(synced.sha256), Buffer.from("Important Sync version.\n"));
  } finally { reader.close(); journal.close(); }
});

test("an external version a local plugin overwrote without a check stays, one a person replaced knowingly ages", awaitingRelease(t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const overwritten = write(journal, "Plugin.md", "External version.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Plugin.md", "Plugin overwrite.\n", { origin: "local", observedMs: clock.wall });
    write(journal, "Plugin.md", "Plugin overwrite.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    const asked = write(journal, "Asked.md", "External version.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Asked.md", "Restored by request.\n",
      { origin: "local", intentionalLocal: true, personAction: "restore", observedMs: clock.wall });
    // An intentional local gesture that is not a person's restore (a link update, a property
    // rename in notes nobody opened) proves nobody saw the version it replaced.
    const linked = write(journal, "Linked.md", "External version, linked.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Linked.md", "Link updated.\n", { origin: "local", intentionalLocal: true, observedMs: clock.wall });
    const displayed = write(journal, "Shown.md", "Shown version.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Shown.md", "Shown version, edited.\n",
      { origin: "editor-save", editorBaseSha256: displayed.sha256, observedMs: clock.wall });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(31 * DAY);
    journal.prune();
    assert.ok(kept(reader, overwritten), "never judged, so never purgeable by ageing");
    assert.ok(kept(reader, linked), "an intentional gesture is not a proof that a person saw the version");
    expectsRelease(() => assert.equal(kept(reader, asked), false));
    assert.equal(kept(reader, displayed), false);
  } finally { reader.close(); journal.close(); }
}));

// Earlier journal states. Before the owner decision of 04/12 these were upgraded in place: before
// #370 (only slot 1, no recorded facts), a revision with pins but no per-version proofs (slot 6
// absent), a lost slot 3 that rebuilt every pin from history, and lost proofs that a rebuild
// recomputed from stored facts. They are now earlier files, kept as they are.
const NO_FACTS = "ALTER TABLE entries DROP COLUMN editorBaseSha256; ALTER TABLE entries DROP COLUMN knowingProof;";
const NO_PROOFS = "ALTER TABLE entries DROP COLUMN replacedBySeq; ALTER TABLE entries DROP COLUMN retentionProof;";

// A restart: the same journal closed and opened again.
function reopen(journal, open) {
  journal.close();
  return open();
}

test("the current journal pins the external versions earlier writes replaced unverified, and an earlier journal stays as is", awaitingRelease(t => {
  // Earlier version: the same history, upgraded in place from each earlier state (slot 1 without
  // facts or proofs, slot 6 absent, slot 3 absent, slots 3 and 6 absent), gave the same pins. There
  // is no in-place upgrade any more (owner decision of 04/12): the history is checked in the current
  // journal across a restart, and the earliest state is kept, byte for byte, in an earlier file.
  const releases = releaseCollector();
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const synced = write(journal, "Upgraded.md", "Base.\nLine from Sync.\n", { event: "create", observedMs: clock.wall });
  write(journal, "Upgraded.md", "Base.\n", { observedMs: clock.wall });
  write(journal, "Upgraded.md", "Base.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
  const displayed = write(journal, "Shown.md", "Shown version.\n", { event: "create", observedMs: clock.wall });
  write(journal, "Shown.md", "Shown version, edited.\n",
    { origin: "editor-save", editorBaseSha256: displayed.sha256, observedMs: clock.wall });
  // A stale editor (it displayed an earlier save, not the version from Sync) replaced it.
  const shown = write(journal, "Stale.md", "Base.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  const phone = write(journal, "Stale.md", "Base.\nImportant phone text.\n", { observedMs: clock.wall });
  write(journal, "Stale.md", "Base.\nPC edit.\n", { origin: "editor-save", editorBaseSha256: shown.sha256, observedMs: clock.wall });
  write(journal, "Stale.md", "Base.\nPC edit.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
  // An unattested editor save carries no proof either.
  const older = write(journal, "Older.md", "Important version from Sync.\n", { event: "create", observedMs: clock.wall });
  write(journal, "Older.md", "Plugin-driven editor text.\n", { origin: "editor-save", unattestedEditor: true, observedMs: clock.wall });
  write(journal, "Older.md", "Plugin-driven editor text.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
  // A local plugin rewrote the same bytes, then an unobserved write replaced them.
  const rewritten = write(journal, "Rewritten.md", "Important text from Sync.\n", { event: "create", observedMs: clock.wall });
  write(journal, "Rewritten.md", "Important text from Sync.\n", { origin: "local", observedMs: clock.wall });
  write(journal, "Rewritten.md", "Wiped.\n", { observedMs: clock.wall });
  write(journal, "Rewritten.md", "Wiped.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
  assert.deepEqual(journal.checkDisappearances(), []);
  journal.close();
  const earlier = earlierJournal(journal.directory, POLICY([1]) + "; DELETE FROM retention_active; " + NO_FACTS + NO_PROOFS);
  journal = open();
  const reader = openReader(journal.directory);
  try {
    advance(31 * DAY);
    journal.prune();
    assert.ok(kept(reader, synced));
    assert.ok(kept(reader, phone), "a stale editor proves nothing");
    assert.ok(kept(reader, older), "an unattested editor proves nothing");
    assert.ok(reader.restore(rewritten.sha256), "a local rewrite keeps the external bytes");
    releases.expect(() => assert.equal(kept(reader, displayed), false));
    assertEarlierKept(journal, earlier, [[synced, "Base.\nLine from Sync.\n"], [phone, "Base.\nImportant phone text.\n"],
      [older, "Important version from Sync.\n"], [rewritten, "Important text from Sync.\n"], [displayed, "Shown version.\n"]]);
  } finally { reader.close(); journal.close(); }
  releases.settle();
}));

test("a version a local plugin rewrote with the same bytes, or moved, stays when an unverified write replaces it", t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const rewritten = write(journal, "Same.md", "Important text from Sync.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Same.md", "Important text from Sync.\n", { origin: "local", observedMs: clock.wall });
    write(journal, "Same.md", "Wiped.\n", { observedMs: clock.wall });
    write(journal, "Same.md", "Wiped.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    const moved = write(journal, "A.md", "Important moved text.\n", { event: "create", observedMs: clock.wall });
    write(journal, "B.md", "Important moved text.\n", { origin: "local", event: "rename", fromPath: "A.md", observedMs: clock.wall });
    write(journal, "B.md", "Wiped.\n", { observedMs: clock.wall });
    write(journal, "B.md", "Wiped.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(31 * DAY);
    journal.prune();
    assert.deepEqual(reader.restore(rewritten.sha256), Buffer.from("Important text from Sync.\n"));
    assert.deepEqual(reader.restore(moved.sha256), Buffer.from("Important moved text.\n"));
  } finally { reader.close(); journal.close(); }
});

test("an editor save proves it saw a version only through an attested displayed base", awaitingRelease(t => {
  // No base, an unattested editor, or a base that is not the replaced version proves
  // nothing, whatever the event.
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const cases = [
      ["NoBase.md", { event: "modify" }],
      ["Create.md", { event: "create" }],
      ["UnattestedCreate.md", { event: "create", unattestedEditor: true }],
      ["UnattestedModify.md", { event: "modify", unattestedEditor: true }],
      ["OtherBase.md", { event: "create", editorBaseSha256: "0".repeat(64) }],
    ].map(([name, traits]) => {
      const external = write(journal, name, "Important " + name + " from Sync.\n", { event: "create", observedMs: clock.wall });
      write(journal, name, "Overwritten.\n", { origin: "editor-save", observedMs: clock.wall, ...traits });
      write(journal, name, "Overwritten.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
      return [name, external];
    });
    const shown = write(journal, "Shown.md", "Shown version.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Shown.md", "Shown, edited.\n", { origin: "editor-save", event: "create",
      editorBaseSha256: shown.sha256, observedMs: clock.wall });
    // A displayed version with the same content keeps the judge silent (decision 8a), but the
    // editor displayed other bytes: that proves nothing about the version it replaced.
    const equivalentBase = write(journal, "Equivalent.md", "Important line.\n", { event: "create", observedMs: clock.wall });
    const equivalent = write(journal, "Equivalent.md", "Important line.\r\n", { observedMs: clock.wall });
    write(journal, "Equivalent.md", "Important line, edited.\n",
      { origin: "editor-save", editorBaseSha256: equivalentBase.sha256, observedMs: clock.wall });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(31 * DAY);
    journal.prune();
    for (const [name, external] of cases) assert.ok(kept(reader, external), name);
    assert.ok(kept(reader, equivalent), "same content is not the same bytes");
    expectsRelease(() => assert.equal(kept(reader, shown), false));
  } finally { reader.close(); journal.close(); }
}));

test("a rename onto an occupied note, or an external rename that changed bytes, keeps what it replaced", t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const target = write(journal, "Target.md", "Important target version.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Other.md", "Other content.\n", { event: "create", observedMs: clock.wall });
    const renamed = write(journal, "Target.md", "Other content.\n", { event: "rename", fromPath: "Other.md", observedMs: clock.wall });
    // An editor that displayed the renamed bytes saw them, never the target's own version.
    write(journal, "Target.md", "Other content, edited.\n",
      { origin: "editor-save", editorBaseSha256: renamed.sha256, observedMs: clock.wall });
    write(journal, "A.md", "Original A.\n", { event: "create", observedMs: clock.wall });
    const changed = write(journal, "B.md", "Original A.\nAdded during rename.\n", { event: "rename", fromPath: "A.md", observedMs: clock.wall });
    write(journal, "B.md", "Original A.\n", { observedMs: clock.wall, skipIfSame: true });
    write(journal, "B.md", "Original A.\nLater.\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(31 * DAY);
    journal.prune();
    assert.ok(kept(reader, target), "the rename replaced it unseen");
    assert.ok(kept(reader, changed), "no check judges the bytes a rename changed");
  } finally { reader.close(); journal.close(); }
});

// Fourth review: an origin, an attestation or a missing history is never a proof.
test("an attested editor save stays when the write that replaced it carries no proof for it", t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  const reader = openReader(journal.directory);
  try {
    const save = (name, text, traits = {}) => write(journal, name, text, { origin: "editor-save", observedMs: clock.wall, ...traits });
    // An unknown preimage, even from a stale or unattested editor, with its alert open.
    const timedOut = save("Timeout.md", "Mike's precious attested save.\n", { event: "create" });
    save("Timeout.md", "Overwritten during preimage timeout.\n", { preimageUnknown: true, unattestedEditor: true });
    const staleBase = save("Stale.md", "Base.\n", { event: "create" });
    const staleSaved = save("Stale.md", "Base.\nImportant work.\n", { editorBaseSha256: staleBase.sha256 });
    save("Stale.md", "Base.\nStale overwrite.\n", { editorBaseSha256: staleBase.sha256, preimageUnknown: true });
    // No displayed base, a link update or an extraction, a rename onto the note.
    const unproved = save("NoBase.md", "Mike's attested save.\n", { event: "create" });
    const next = save("NoBase.md", "Overwritten without a displayed base.\n");
    save("NoBase.md", "Overwritten without a displayed base.\nMore.\n", { editorBaseSha256: next.sha256 });
    const linked = save("Linked.md", "Mike's note with [[Target]].\n", { event: "create" });
    const updated = write(journal, "Linked.md", "Corrupted note.\n", { origin: "local", intentionalLocal: true, observedMs: clock.wall });
    save("Linked.md", "Corrupted note.\nMore.\n", { editorBaseSha256: updated.sha256 });
    const target = save("Target.md", "Important target note.\n", { event: "create" });
    save("Other.md", "Other note.\n", { event: "create" });
    const renamed = write(journal, "Target.md", "Other note.\n", { origin: "local", event: "rename", fromPath: "Other.md", observedMs: clock.wall });
    save("Target.md", "Other note, edited.\n", { editorBaseSha256: renamed.sha256 });
    // An external version an editor rewrote with the same bytes, then a link update replaced.
    const phone = write(journal, "Phone.md", "Important phone text.\n", { event: "create", observedMs: clock.wall });
    save("Phone.md", "Important phone text.\n", { editorBaseSha256: phone.sha256 });
    const wiped = write(journal, "Phone.md", "Wiped.\n", { origin: "local", intentionalLocal: true, observedMs: clock.wall });
    save("Phone.md", "Wiped.\nMore.\n", { editorBaseSha256: wiped.sha256 });
    journal.checkDisappearances();
    assert.ok(journal.openDisappearances().some(alert => alert.reasonCode === "preimage-unknown"));
    for (const days of [31, 400]) {
      advance((days === 31 ? 31 : 369) * DAY);
      journal.checkDisappearances();
      journal.prune();
      for (const [label, version] of [["unknown preimage", timedOut], ["stale editor, unknown preimage", staleSaved],
        ["no displayed base", unproved], ["link update", linked], ["rename onto the note", target]]) {
        assert.ok(kept(reader, version), label + " at " + days + " days");
        assert.ok(reader.restore(version.sha256), label + " bytes at " + days + " days");
      }
      assert.deepEqual(reader.restore(phone.sha256), Buffer.from("Important phone text.\n"));
    }
  } finally { reader.close(); journal.close(); }
});

test("a version moved by an editor rename stays across a restart when its replacement lost it", t => {
  // Earlier version: the same check after a rebuild of the pins (slots 3 to 5 absent) and after a
  // replay of the proofs (slot 6 absent). Neither runs any more (owner decision of 04/12).
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const changed = write(journal, "A.md", "Original A from phone.\n", { event: "create", observedMs: clock.wall });
  const moved = write(journal, "B.md", "Changed B during rename.\n", { origin: "editor-save", event: "rename", fromPath: "A.md", observedMs: clock.wall });
  write(journal, "B.md", "Edited B.\n", { origin: "editor-save", editorBaseSha256: moved.sha256, observedMs: clock.wall });
  const same = write(journal, "C.md", "Phone content moved by Mike.\n", { event: "create", observedMs: clock.wall });
  write(journal, "D.md", "Phone content moved by Mike.\n", { origin: "editor-save", event: "rename", fromPath: "C.md", observedMs: clock.wall });
  const wiped = write(journal, "D.md", "Wiped at D.\n", { origin: "local", intentionalLocal: true, observedMs: clock.wall });
  write(journal, "D.md", "Wiped at D.\nMore.\n", { origin: "editor-save", editorBaseSha256: wiped.sha256, observedMs: clock.wall });
  journal.checkDisappearances();
  journal = reopen(journal, open);
  const reader = openReader(journal.directory);
  try {
    advance(31 * DAY);
    journal.checkDisappearances();
    journal.prune();
    assert.ok(kept(reader, changed));
    assert.ok(reader.restore(same.sha256));
  } finally { reader.close(); journal.close(); }
});

// I3-v4: slots 4 and 5 held a note overwritten by a rename with a pin decided by origin
// (detached < 0) and never marked it replaced. The upgrade removes those pins; the replay must
// then name the write that replaced the version, as a rebuild does, and give it its pins.
test("a slot 5 journal is kept as is, and the current journal names the replacing write of an overwritten note", t => {
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const overwritten = write(journal, "Target.md", "Original Target from phone.\n", { event: "create", observedMs: clock.wall });
  write(journal, "Other.md", "Other note.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  const moved = write(journal, "Target.md", "Other note.\n", { origin: "local", event: "rename", fromPath: "Other.md", observedMs: clock.wall });
  const edited = write(journal, "Target.md", "Other note edited.\n", { origin: "editor-save", editorBaseSha256: moved.sha256, observedMs: clock.wall });
  journal.checkDisappearances();
  const facts = directory => {
    const db = new DatabaseSync(path.join(directory, DB_NAME), { readOnly: true });
    try {
      return [db.prepare("SELECT seq, replacedBySeq, retentionProof, replacedMs IS NOT NULL AS replaced FROM entries ORDER BY seq").all().map(row => ({ ...row })),
        db.prepare("SELECT path, seq, detached FROM retention_active ORDER BY path, seq").all().map(row => ({ ...row }))];
    } finally { db.close(); }
  };
  const live = facts(journal.directory);
  assert.equal(live[0].find(row => row.seq === overwritten.seq).replacedBySeq, edited.seq, "live: the edit replaced it");
  assert.ok(live[1].every(pin => pin.detached >= 0), "no origin pin");
  journal.close();
  // The state a slot 5 journal left (an origin pin, no replacement date, no proof columns) is now an
  // earlier file kept as is. Earlier version: the upgrade named the edit in that same file, and a
  // rebuild from history recorded the same facts.
  const earlier = earlierJournal(journal.directory, POLICY([1, 3, 4, 5]) + "; " +
    `UPDATE entries SET replacedMs = NULL, replacedRetentionMs = NULL WHERE seq = ${overwritten.seq}; ` +
    `DELETE FROM retention_active WHERE seq = ${overwritten.seq}; ` +
    `INSERT INTO retention_active (path, seq, detached) VALUES ('Target.md', ${overwritten.seq}, ${-moved.seq}); ` + NO_PROOFS);
  journal = open();
  assert.deepEqual(facts(journal.directory), live, "a restart records the same facts");
  // A later edit does not take it over, and it stays without a proof.
  write(journal, "Target.md", "Other note edited again.\n", { origin: "editor-save", editorBaseSha256: edited.sha256, observedMs: clock.wall });
  journal.checkDisappearances();
  assert.equal(facts(journal.directory)[0].find(row => row.seq === overwritten.seq).replacedBySeq, edited.seq);
  const reader = openReader(journal.directory);
  try {
    advance(31 * DAY);
    journal.checkDisappearances();
    journal.prune();
    assert.ok(kept(reader, overwritten));
    assertEarlierKept(journal, earlier, [[overwritten, "Original Target from phone.\n"], [edited, "Other note edited.\n"]]);
  } finally { reader.close(); journal.close(); }
});

test("restarting twice changes nothing, and keeps the deletions a person confirmed", awaitingRelease(t => {
  // Earlier version: replaying the proofs (slot 6 absent) twice, then recomputing them from stored
  // facts, gave the same state. There is no replay any more (owner decision of 04/12).
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const confirmed = write(journal, "Gone.md", "Deleted, then confirmed.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  const deletion = write(journal, "Gone.md", null, { event: "delete", observedMs: clock.wall });
  const pending = write(journal, "Kept.md", "Deleted, not confirmed.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  write(journal, "Kept.md", null, { event: "delete", observedMs: clock.wall });
  const shown = write(journal, "Shown.md", "Shown.\n", { event: "create", observedMs: clock.wall });
  write(journal, "Shown.md", "Shown, edited.\n", { origin: "editor-save", editorBaseSha256: shown.sha256, observedMs: clock.wall });
  const lost = write(journal, "Lost.md", "Lost line.\n", { event: "create", observedMs: clock.wall });
  write(journal, "Lost.md", "Other line.\n", { observedMs: clock.wall });
  journal.checkDisappearances();
  journal.confirmDeletion(deletion.seq);
  const state = directory => {
    const db = new DatabaseSync(path.join(directory, DB_NAME), { readOnly: true });
    try {
      return [db.prepare("SELECT path, seq, detached FROM retention_active ORDER BY path, seq").all().map(row => ({ ...row })),
        db.prepare("SELECT seq, replacedBySeq, retentionProof FROM entries ORDER BY seq").all().map(row => ({ ...row }))];
    } finally { db.close(); }
  };
  const before = state(journal.directory);
  for (let run = 0; run < 2; run++) {
    journal = reopen(journal, open);
    journal.checkDisappearances();
    assert.deepEqual(state(journal.directory), before, "run " + run);
  }
  const reader = openReader(journal.directory);
  try {
    advance(31 * DAY);
    journal.prune();
    expectsRelease(() => assert.equal(kept(reader, confirmed), false, "a confirmed deletion ages"));
    assert.ok(kept(reader, pending), "an unconfirmed one stays");
    assert.equal(kept(reader, shown), false);
    assert.ok(kept(reader, lost));
  } finally { reader.close(); journal.close(); }
}));

test("journals left by retention slots 4 and 5 stay byte for byte and readable beside the current journal", t => {
  // Earlier version: a full disk during the schema upgrade of such a journal left it open to read
  // with upgradeBlocked. No earlier journal is upgraded any more (owner decision of 04/12).
  for (const [slot, statements] of [
    [4, POLICY([1, 3, 4]) + "; " + NO_PROOFS],
    [5, POLICY([1, 3, 4, 5]) + "; " + NO_PROOFS],
  ]) {
    const { clock, open, advance } = clockedJournal(t);
    let journal = open();
    const saved = write(journal, "Earlier.md", "Earlier note.\n", { event: "create", observedMs: clock.wall });
    const overwritten = write(journal, "Target.md", "Original Target from phone.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Other.md", "Other note.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const moved = write(journal, "Target.md", "Other note.\n", { origin: "local", event: "rename", fromPath: "Other.md", observedMs: clock.wall });
    journal.close();
    const pins = slot === 5 ? `; DELETE FROM retention_active WHERE seq = ${overwritten.seq}; ` +
      `INSERT INTO retention_active (path, seq, detached) VALUES ('Target.md', ${overwritten.seq}, ${-moved.seq})` : "";
    const earlier = earlierJournal(journal.directory, statements + pins);
    journal = open();
    const reader = openReader(journal.directory);
    try {
      assert.deepEqual(journal.openDisappearances().map(finding => finding.reasonCode), ["earlier-journal"], "slot " + slot);
      assert.equal(journal.capacityStatus().saturated, false, "slot " + slot);
      write(journal, "New.md", "New\n", { event: "create", observedMs: clock.wall });
      advance(400 * DAY);
      assert.equal(journal.prune().purged, 0);
      assert.deepEqual(reader.restore(saved.sha256), Buffer.from("Earlier note.\n"));
      assertEarlierKept(journal, earlier, [[saved, "Earlier note.\n"], [overwritten, "Original Target from phone.\n"],
        [moved, "Other note.\n"]]);
    } finally { reader.close(); journal.close(); }
  }
});

// One retention predicate, evaluated from stored facts: a replaced version may age only on a
// proof attached to it ('editor-base', 'person-restore', 'preserved', 'deletion-confirmed'),
// never while an alert cites it or its replacing write, never while its note is unverified,
// and the last version of a note never. The same facts give the same verdict live, after a
// restart of a copy. Earlier version: also after a rebuild of the pins (slot 3), a replay of
// the proofs (slot 6), an interrupted upgrade, and an upgrade of an earlier journal; none of these
// runs any more (owner decision of 04/12).
function snapshot(directory) {
  const db = new DatabaseSync(path.join(directory, DB_NAME), { readOnly: true });
  try {
    return {
      seqs: db.prepare("SELECT seq FROM entries ORDER BY seq").all().map(row => row.seq),
      blobs: new Set(db.prepare("SELECT sha256 FROM blobs").all().map(row => row.sha256)),
    };
  } finally { db.close(); }
}

function copyJournal(t, config, directory) {
  const copy = fixture(t);
  const target = path.join(copy.root, path.basename(directory));
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(path.join(directory, DB_NAME), path.join(target, DB_NAME));
  // The journal and its generation authority are one state (the authority inscribes the journal's identity): a
  // journal opened beside a new authority is refused (GENERATION_JOURNAL_REPLACED), so both are copied.
  fs.copyFileSync(path.join(directory, AUTHORITY_NAME), path.join(target, AUTHORITY_NAME));
  fs.copyFileSync(path.join(config.root, DEVICE_NAME), path.join(copy.root, DEVICE_NAME));
  return { ...copy, vault: config.vault };
}

// A copy of a journal, taken before anything runs on the original, opened as it is.
function prepareCopy(t, config, directory) {
  const copy = copyJournal(t, config, directory);
  return { copy, copied: path.join(copy.root, path.basename(directory)) };
}

function openCopy({ copy, copied }, clock) {
  return { journal: openJournal({ ...copy, now: () => clock.wall, monotonicNow: () => clock.elapsed }), directory: copied };
}

const V_ORIGINS = ["external", "local", "editor", "unattested"];
const RENAMES = ["none", "moved", "onto"];
const W_KINDS = ["external", "observed", "local", "intentional", "restore",
  "editor-base", "editor-none", "editor-other", "unattested-base"];
// Identical bytes are a kept content; the random histories below write them again.
const CONTENTS = ["kept", "lost"];
const ALERTS = ["none", "open", "ignored", "unverified"];

test("property: the stored proof alone lets a replaced version age, identically live and after a restart", awaitingRelease(t => {
  const { config, clock, open, advance } = clockedJournal(t);
  let journal = open();
  const scenarios = [];
  let n = 0;
  for (const vOrigin of V_ORIGINS) for (const rename of RENAMES) for (const kind of W_KINDS) {
    for (const content of CONTENTS) for (const alert of ALERTS) {
      const id = ++n;
      const note = "C" + id + ".md";
      const text = "Scenario " + id + " version.\n";
      const traits = {
        external: {}, local: { origin: "local" }, editor: { origin: "editor-save" },
        unattested: { origin: "editor-save", unattestedEditor: true },
      }[vOrigin];
      let version;
      let head;
      if (rename === "moved") {
        version = write(journal, "A" + id + ".md", text, { event: "create", ...traits, observedMs: clock.wall });
        head = write(journal, note, text, { origin: "editor-save", event: "rename", fromPath: "A" + id + ".md",
          editorBaseSha256: version.sha256, observedMs: clock.wall });
      } else {
        version = write(journal, note, text, { event: "create", ...traits, observedMs: clock.wall });
        head = version;
        if (rename === "onto") {
          const other = write(journal, "S" + id + ".md", "Other " + id + ".\n", { event: "create", observedMs: clock.wall });
          head = write(journal, note, "Other " + id + ".\n", { origin: "local", event: "rename",
            fromPath: "S" + id + ".md", observedMs: clock.wall });
          assert.equal(head.sha256, other.sha256);
        }
      }
      const bytes = content === "identical" ? text : content === "kept" ? text + "Added " + id + ".\n" : "Replaced " + id + ".\n";
      const unknown = alert === "open" || alert === "ignored" ? { preimageUnknown: true } : {};
      const writeTraits = {
        external: {}, observed: { skipIfSame: true }, local: { origin: "local" },
        intentional: { origin: "local", intentionalLocal: true },
        restore: { origin: "local", intentionalLocal: true, personAction: "restore" },
        "editor-base": { origin: "editor-save", editorBaseSha256: version.sha256 },
        "editor-none": { origin: "editor-save" },
        "editor-other": { origin: "editor-save", editorBaseSha256: rename === "onto" ? head.sha256 : "f".repeat(64) },
        "unattested-base": { origin: "editor-save", unattestedEditor: true, editorBaseSha256: version.sha256 },
      }[kind];
      const replacement = write(journal, note, bytes, { ...writeTraits, ...unknown, observedMs: clock.wall });
      if (!replacement) continue;
      scenarios.push({ id, note, vOrigin, rename, kind, content, alert, version, head, replacement,
        label: [vOrigin, rename, kind, content, alert].join(" ") });
    }
  }
  journal.checkDisappearances();
  for (const s of scenarios) {
    if (s.alert !== "ignored") continue;
    for (const alert of journal.openDisappearances()) {
      if (alert.triggerSeq === s.replacement.seq) journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
    }
  }
  const unverified = scenarios.filter(s => s.alert === "unverified").map(s => s.note);
  const directory = journal.directory;
  journal.close();

  // Scenarios whose expected outcome is a purge wait for a release rule; every other one is checked.
  const releases = releaseCollector();
  // The predicate as the owner states it, from the scenario alone, plus the alerts the judge raised.
  function expected(s, referenced, facts) {
    const proof = (facts && s.kind === "editor-base") ||
      (facts && s.kind === "restore" && s.alert !== "open" && s.alert !== "ignored" && s.rename !== "onto") ||
      s.content !== "lost";
    return proof && !referenced && s.alert !== "unverified";
  }
  function run(label, { journal, directory: dir }, facts) {
    const reader = openReader(dir);
    try {
      advance(31 * DAY);
      journal.checkDisappearances();
      const alerts = [...journal.openDisappearances(), ...journal.closedDisappearances()];
      journal.prune(unverified);
      const { seqs } = snapshot(dir);
      const present = new Set(seqs);
      for (const s of scenarios) {
        const referenced = alerts.some(a => a.seq === s.version.seq ||
          [s.version.seq, s.replacement.seq].includes(a.triggerSeq));
        const purge = expected(s, referenced, facts);
        const check = () => assert.equal(!present.has(s.version.seq), purge, label + ": " + s.label);
        if (purge) releases.expect(check);
        else check();
        assert.ok(present.has(s.replacement.seq), label + ": the last version stays: " + s.label);
        assert.ok(reader.restore(s.replacement.sha256), label + ": last bytes stay: " + s.label);
      }
      // Nothing without a proof ages later either.
      advance(400 * DAY);
      journal.prune(unverified);
      const later = new Set(snapshot(dir).seqs);
      for (const s of scenarios) {
        if (present.has(s.version.seq)) {
          const referenced = alerts.some(a => a.seq === s.version.seq ||
            [s.version.seq, s.replacement.seq].includes(a.triggerSeq));
          if (!expected(s, referenced, facts) && s.alert !== "unverified") {
            assert.ok(later.has(s.version.seq), label + ": kept at 431 days: " + s.label);
          }
        }
      }
      return seqs;
    } finally { reader.close(); journal.close(); clock.wall -= 431 * DAY; clock.elapsed -= 431 * DAY; }
  }
  // Earlier version: rebuilt, replayed, interrupted and interrupted-replay copies kept exactly what
  // live kept, and an upgraded earlier journal (facts = false) was checked against the predicate.
  const copy = prepareCopy(t, config, directory);
  const live = run("live", { journal: openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed }),
    directory }, true);
  const reopened = run("reopened", openCopy(copy, clock), true);
  assert.deepEqual(reopened, live, "a restarted copy keeps exactly what live keeps");
  assert.equal(scenarios.length, V_ORIGINS.length * RENAMES.length * W_KINDS.length * CONTENTS.length * ALERTS.length);
  for (const verdict of [true, false]) assert.ok(scenarios.some(s => expected(s, false, true) === verdict));
  releases.settle();
}));

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

test("property: random histories keep the same versions live and after a restart, and every unproved one", awaitingRelease(t => {
  // Renames that carry pins, renames onto occupied notes, case-only renames, unconfirmed
  // deletions, recreated paths, stale and bogus editor bases, restores and unknown preimages.
  const random = seeded(Number(process.env.RETENTION_PROPERTY_SEED ?? 6));
  const cases = Number(process.env.RETENTION_PROPERTY_CASES ?? 40);
  const pick = list => list[Math.floor(random() * list.length)];
  let required = 0;
  let purged = 0;
  for (let n = 0; n < cases; n++) {
    const { config, clock, open, advance } = clockedJournal(t);
    let journal = open();
    const heads = new Map();
    const written = [];
    // Bytes some write proved it saw: an attested editor base, the head a known restore replaced,
    // or bytes written again (a replacement that keeps them).
    const proofs = new Set();
    const trace = [];
    let current = "N.md";
    let fresh = 0;
    const text = () => "Case " + n + " line " + (++fresh) + ".\n";
    const steps = 4 + Math.floor(random() * 8);
    for (let step = 0; step < steps; step++) {
      const head = heads.get(current);
      const kind = pick(["external", "external", "local", "editor", "editor", "renameOnto", "move", "case", "delete"]);
      const preimageUnknown = Boolean(head) && random() < 0.15;
      const unknown = preimageUnknown ? { preimageUnknown } : {};
      let entry;
      let bytes;
      if (kind === "external") {
        bytes = random() < 0.2 && written.length ? pick(written).bytes : text();
        const skipIfSame = random() < 0.5;
        entry = write(journal, current, bytes, { event: head && random() < 0.8 ? "modify" : "create",
          ...(skipIfSame ? { skipIfSame } : {}), ...unknown, observedMs: clock.wall });
        trace.push("external " + current + (skipIfSame ? " observed" : "") + (preimageUnknown ? " unknown" : ""));
      } else if (kind === "local" && head) {
        const intentionalLocal = random() < 0.5;
        const restore = intentionalLocal && random() < 0.5;
        bytes = random() < 0.35 ? head.bytes : text();
        entry = write(journal, current, bytes, { origin: "local", ...unknown, observedMs: clock.wall,
          ...(intentionalLocal ? { intentionalLocal } : {}), ...(restore ? { personAction: "restore" } : {}) });
        if (restore && !preimageUnknown) proofs.add(head.sha256);
        trace.push("local " + current + (intentionalLocal ? " intentional" : "") + (restore ? " restore" : "") +
          (preimageUnknown ? " unknown" : ""));
      } else if (kind === "editor") {
        const unattestedEditor = random() < 0.25;
        const base = pick(["none", "head", "older", "bogus"]);
        const editorBaseSha256 = base === "head" ? head?.sha256 : base === "older" ? pick(written)?.sha256
          : base === "bogus" ? "f".repeat(64) : undefined;
        bytes = text();
        entry = write(journal, current, bytes, { origin: "editor-save", event: head && random() < 0.8 ? "modify" : "create",
          ...unknown, observedMs: clock.wall, ...(unattestedEditor ? { unattestedEditor } : {}),
          ...(editorBaseSha256 ? { editorBaseSha256 } : {}) });
        if (!unattestedEditor && editorBaseSha256) proofs.add(editorBaseSha256);
        trace.push("editor " + current + " base=" + base + (unattestedEditor ? " unattested" : "") + (preimageUnknown ? " unknown" : ""));
      } else if (kind === "delete" && head) {
        entry = write(journal, current, null, { event: "delete", origin: pick(["external", "editor-save"]), observedMs: clock.wall });
        heads.delete(current);
        trace.push("delete " + current);
        entry = null;
      } else if (kind === "renameOnto" || kind === "move" || kind === "case") {
        const origin = pick(["external", "local", "editor-save"]);
        const source = kind === "renameOnto" ? "S" + (++fresh) + ".md" : current;
        if (kind === "renameOnto") {
          const created = text();
          const made = write(journal, source, created, { event: "create", observedMs: clock.wall });
          heads.set(source, { sha256: made.sha256, bytes: created });
          written.push({ sha256: made.sha256, bytes: created });
        }
        const from = heads.get(source);
        if (!from) continue;
        const target = kind === "move" ? "P" + (++fresh) + ".md" : kind === "case" ? current.toLowerCase() === current
          ? current.toUpperCase().replace(".MD", ".md") : current.toLowerCase() : current;
        bytes = random() < 0.4 ? text() : from.bytes;
        entry = write(journal, target, bytes, { origin, event: "rename", fromPath: source, observedMs: clock.wall });
        heads.delete(source);
        trace.push(origin + " " + kind + " " + source + " -> " + target);
        current = target;
      }
      if (entry) {
        if (written.some(item => item.sha256 === entry.sha256)) proofs.add(entry.sha256);
        heads.set(current, { sha256: entry.sha256, bytes });
        written.push({ sha256: entry.sha256, bytes });
      }
      journal.checkDisappearances();
    }
    const directory = journal.directory;
    journal.close();
    const last = new Set([...heads.values()].map(head => head.sha256));
    const results = [];
    const total = snapshot(directory).seqs.length;
    // Earlier version: also a rebuilt and a replayed copy, which no longer exist (owner decision of 04/12).
    const copies = { reopened: prepareCopy(t, config, directory) };
    for (const label of ["live", "reopened"]) {
      const opened = label === "live"
        ? { journal: openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed }), directory }
        : openCopy(copies[label], clock);
      try {
        advance(31 * DAY);
        opened.journal.checkDisappearances();
        opened.journal.prune();
        const { seqs, blobs } = snapshot(opened.directory);
        for (const { sha256 } of written) {
          if (proofs.has(sha256) && !last.has(sha256)) continue;
          required++;
          assert.ok(blobs.has(sha256), "case " + n + " (" + label + "): " + sha256.slice(0, 8) + " in " + trace.join(" | "));
        }
        results.push([label, seqs]);
      } finally { opened.journal.close(); clock.wall -= 31 * DAY; clock.elapsed -= 31 * DAY; }
    }
    const [[, live], ...others] = results;
    for (const [label, seqs] of others) assert.deepEqual(seqs, live, "case " + n + " " + label + ": " + trace.join(" | "));
    purged += total - live.length;
  }
  assert.ok(required > cases, "the generated histories replace unproved versions");
  expectsRelease(() => assert.ok(purged > 0, "the generated histories also let proved versions age"));
}));

// Regression tests for the second external review of 04/12 (NEON-1b, NEON-2, NEON-6c, B3). Each
// failed on the head before this fix; the review's own scripts reproduce the defects.
function overwriteBlob(directory, digest, bytes) {
  const db = new DatabaseSync(path.join(directory, DB_NAME));
  try { db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(bytes, digest); } finally { db.close(); }
  rebaseline();
}

function fillUntilRefused(journal, clock, chunk) {
  for (let n = 0; ; n++) {
    try {
      write(journal, "Fill-" + n + ".md", "Note " + n + "\n" + chunk, { origin: "editor-save", event: "create", observedMs: clock.wall });
    } catch (error) {
      if (error.code !== "JOURNAL_CAPACITY") throw error;
      return n;
    }
  }
}

test("NEON-2: a refusal an exhausted reserve cannot hold keeps the journal saturated, with an open alert, after a restart", t => {
  const { clock, open } = clockedJournal(t, { retentionDays: 30, maxBytes: 128 * 1024 });
  let journal = open();
  const chunk = "A".repeat(4000) + "\n";
  fillUntilRefused(journal, clock, chunk);
  // Refusals a person handles stay as history in the reserve until it is full.
  let unrecorded;
  for (let i = 0; i < 400 && !unrecorded; i++) {
    const name = "folder-" + String(i).padStart(4, "0") + "/" + "x".repeat(180) + ".md";
    let refusal;
    try {
      write(journal, name, "Refused " + i + "\n" + chunk, { origin: "editor-save", event: "create", observedMs: clock.wall });
    } catch (error) {
      refusal = error;
    }
    assert.equal(refusal?.code, "JOURNAL_CAPACITY");
    if (!refusal.persisted) unrecorded = name;
    const handled = capacityAlerts(journal.openDisappearances()).filter(alert => alert.unrecorded === undefined);
    try {
      journal.resolveDisappearances(handled.map(({ seq, triggerSeq }) => ({ seq, triggerSeq })), "ignored");
    } catch (failure) {
      if (failure.code !== "JOURNAL_CAPACITY") throw failure;
    }
  }
  assert.ok(unrecorded, "the reserve filled with handled refusals");
  journal.close();
  journal = open();
  try {
    const status = journal.capacityStatus();
    assert.equal(status.saturated, true, "a full journal stays saturated after a restart");
    assert.ok(status.unrecorded >= 1);
    const counted = capacityAlerts(journal.openDisappearances()).find(alert => alert.unrecorded !== undefined);
    assert.equal(counted.path, unrecorded, "the refusal the reserve could not hold is an open alert");
    assert.equal(counted.sha256, null);
    assert.ok(capacityAlerts(journal.checkDisappearances()).some(alert => alert.path === unrecorded), "announced at startup");
    journal.markNotified([counted]);
    assert.ok(!capacityAlerts(journal.checkDisappearances()).some(alert => alert.path === unrecorded), "announced once");
    // Handling it closes it as history. The journal stays saturated: it is still full.
    journal.resolveDisappearance(counted.seq, counted.triggerSeq, "ignored");
    assert.ok(!capacityAlerts(journal.openDisappearances()).some(alert => alert.unrecorded !== undefined));
    assert.ok(capacityAlerts(journal.closedDisappearances()).some(alert => alert.path === unrecorded && alert.resolution === "ignored"));
    assert.equal(journal.capacityStatus().saturated, true);
    journal.close();
    journal = open();
    assert.equal(journal.capacityStatus().saturated, true, "and after another restart");
  } finally { journal.close(); }
});

// Earlier version: "a verdict the limit stopped" (the injection hit preservationVerdicts) and "a
// later write that fits ends it" by a check (checkDisappearances, then saturated false). Next
// version (37ebe2c9): a later check did not end it, an accepted capture did. Now a capture does
// not end a stopped check, before or after a restart; the check pass that records it does.
test("NEON-2 (no recorded refusal): a check the limit stopped keeps the journal saturated after a restart", t => {
  const { clock, open } = clockedJournal(t, { retentionDays: 30 });
  let journal = open();
  write(journal, "Note.md", "Line A.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  write(journal, "Note.md", "Line A.\nLine B.\n", { observedMs: clock.wall });
  const exec = DatabaseSync.prototype.exec;
  const failures = [];
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE" && /checkSteps/.test(new Error().stack)) {
      throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
    }
    return exec.call(this, sql);
  };
  try { journal.checkDisappearances(failure => failures.push(failure)); } finally { DatabaseSync.prototype.exec = exec; }
  assert.ok(failures.length >= 1, "the limit stopped a check");
  assert.deepEqual(capacityAlerts(journal.openDisappearances()), [], "no refusal was ever recorded");
  assert.equal(journal.capacityStatus().saturated, true);
  journal.close();
  journal = open();
  try {
    assert.equal(journal.capacityStatus().storageFull, true, "the restart keeps it");
    assert.equal(journal.capacityStatus().saturated, true);
    // Earlier expectation: the check below left it saturated and this capture ended it.
    write(journal, "Other.md", "Fits.\n", { event: "create", observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, true, "a capture does not end a stopped check");
    journal.close();
    journal = open();
    assert.equal(journal.capacityStatus().saturated, true, "nor does a restart after it");
    journal.checkDisappearances();
    assert.equal(journal.capacityStatus().saturated, false, "the pass that records the check ends it");
  } finally { journal.close(); }
});

// A pass that hits no storage refusal ends a stopped check, even when a check stays queued for
// another reason (here a busy database while recording it). Before, only the property kept outside
// the repository caught a pass that left the stopped mark in place: the repository's tests empty
// the queue in the same pass, and a stopped check counts only while a check is queued.
test("a pass with no storage refusal ends a stopped check while another failure keeps a check queued", t => {
  const { clock, open, config } = clockedJournal(t, { retentionDays: 30 });
  const journal = open();
  const queued = () => {
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
    try { return db.prepare("SELECT count(*) AS n FROM disappearance_checks").get().n; } finally { db.close(); }
  };
  const failChecksWith = (errcode, message) => {
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "BEGIN IMMEDIATE" && /checkSteps/.test(new Error().stack)) {
        throw Object.assign(new Error(message), { errcode });
      }
      return exec.call(this, sql);
    };
    return () => { DatabaseSync.prototype.exec = exec; };
  };
  try {
    write(journal, "Note.md", "Line A.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Note.md", "Line A.\nLine B.\n", { observedMs: clock.wall });
    let restore = failChecksWith(13, "database or disk is full");
    try { journal.checkDisappearances(() => {}); } finally { restore(); }
    assert.equal(journal.capacityStatus().causes.stoppedChecks, "error", "the storage stopped the check");
    restore = failChecksWith(5, "database is locked");
    try { journal.checkDisappearances(() => {}); } finally { restore(); }
    assert.ok(queued() > 0, "the busy database keeps the check queued");
    assert.equal(journal.capacityStatus().causes.stoppedChecks, null, "no storage refusal in this pass: the stop ends");
    assert.equal(journal.capacityStatus().saturated, false);
    journal.close();
    const reopened = openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed, settings: { retentionDays: 30 } });
    try { assert.equal(reopened.capacityStatus().saturated, false, "nor after a restart"); } finally { reopened.close(); }
  } finally { try { journal.close(); } catch { /* closed above */ } }
});

// N2 (second R3 review, D1-BUG-3): a refused capture stays a cause while the journal has no room
// for the pages it needs. A smaller capture that fits, a handled alert, a restart or a limit raised
// by too little do not end it; a limit with room for it does.
test("N2: a refused capture keeps the journal saturated until there is room for it", t => {
  const { clock, open, config } = clockedJournal(t, { retentionDays: 30, maxBytes: 48 * 4096 });
  let journal = open();
  const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
  const reopen = pages => openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed,
    settings: { retentionDays: 30, maxBytes: pages * 4096 } });
  const handleAll = () => {
    const open = journal.openDisappearances();
    journal.resolveDisappearances(open.map(({ seq, triggerSeq }) => ({ seq, triggerSeq })), "ignored");
  };
  try {
    for (let k = 0; ; k++) {
      const left = 48 - (db.prepare("PRAGMA page_count").get().page_count - db.prepare("PRAGMA freelist_count").get().freelist_count);
      try {
        write(journal, `Pad-${k}.md`, Buffer.alloc(Math.max(400, Math.min(3400, left * 3400)), 1 + k), { event: "create", observedMs: clock.wall });
      } catch (error) {
        if (error.code !== "JOURNAL_CAPACITY") throw error;
        break;
      }
    }
    assert.throws(() => write(journal, "Big.md", Buffer.alloc(60_000, 7), { origin: "editor-save", event: "create", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    assert.equal(journal.capacityStatus().causes.refusedCapture, "limit");
    journal.close();
    journal = reopen(54);
    write(journal, "Tiny.md", "Fits.\n", { event: "create", observedMs: clock.wall });
    handleAll();
    assert.equal(journal.capacityStatus().saturated, true, "six more pages do not hold the refused capture");
    journal.close();
    journal = reopen(54);
    assert.equal(journal.capacityStatus().saturated, true, "after a restart too");
    assert.throws(() => write(journal, "Big.md", Buffer.alloc(60_000, 8), { origin: "editor-save", event: "create", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    handleAll();
    journal.close();
    journal = reopen(120);
    assert.equal(journal.capacityStatus().saturated, false, "a limit with room for it ends it");
    assert.ok(write(journal, "Big.md", Buffer.alloc(60_000, 9), { origin: "editor-save", event: "create", observedMs: clock.wall }).seq);
    assert.equal(journal.capacityStatus().saturated, false);
  } finally { db.close(); journal.close(); }
});

// A refusal neither the limit nor the disk explains ('error') lasts until the refused version is
// recorded (règles du 05/12; earlier: until a capture at least as large is recorded). An older, larger receipt replayed under its captureId records nothing: it
// used to end that cause, and agent writes resumed with no capture recorded since the refusal.
test("an older receipt replayed under its captureId does not end an 'error' refusal", t => {
  const { clock, open } = clockedJournal(t, { retentionDays: 30 });
  const journal = open();
  const older = { origin: "editor-save", event: "create", captureId: "cap-older" };
  try {
    const first = write(journal, "Older.md", Buffer.alloc(2000, 1), { ...older, observedMs: clock.wall });
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "BEGIN IMMEDIATE") {
        DatabaseSync.prototype.exec = exec;
        throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      }
      return exec.call(this, sql);
    };
    try {
      assert.throws(() => write(journal, "Refused.md", Buffer.alloc(1000, 2), { origin: "editor-save", event: "create", observedMs: clock.wall }),
        { code: "JOURNAL_CAPACITY" });
    } finally { DatabaseSync.prototype.exec = exec; }
    assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "neither the limit nor the disk");
    journal.resolveDisappearances(journal.openDisappearances().map(({ seq, triggerSeq }) => ({ seq, triggerSeq })), "ignored");
    assert.equal(journal.capacityStatus().saturated, true, "handling ends the alert, not its cause");
    const receipt = write(journal, "Older.md", Buffer.alloc(2000, 1), { ...older, observedMs: clock.wall });
    assert.equal(receipt.seq, first.seq, "the older receipt comes back");
    assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "an old receipt records nothing");
    assert.equal(journal.capacityStatus().saturated, true);
    write(journal, "Small.md", Buffer.alloc(10, 3), { origin: "editor-save", event: "create", observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, true, "a smaller capture does not end it");
    // Règles du 05/12 (rule 1), revised from Mike's contract. Earlier expectation: « write(journal,
    // "Fits.md", Buffer.alloc(1000, 4), …); assert.equal(journal.capacityStatus().saturated, false, "a
    // capture as large, recorded now, ends it"); ». An unrelated capture is no proof; the refused version is.
    write(journal, "Fits.md", Buffer.alloc(1000, 4), { origin: "editor-save", event: "create", observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, true, "an unrelated capture as large is no proof");
    write(journal, "Refused.md", Buffer.alloc(1000, 2), { origin: "editor-save", event: "create", observedMs: clock.wall });
    assert.equal(journal.capacityStatus().saturated, false, "the refused version, recorded now, ends it");
  } finally { journal.close(); }
});

// N4 (second R3 review, D1-BUG-2): a counted report is bounded in UTF-8 bytes, so the marker row
// keeps fitting its page. A long path made of escaped characters used to overflow it and roll back
// the count and the refusal together, silently.
test("N4: a refusal counted in the marker with a long escaped path is counted and kept", t => {
  const { clock, open } = clockedJournal(t, { retentionDays: 30 });
  const journal = open();
  const prepare = DatabaseSync.prototype.prepare;
  try {
    write(journal, "Note.md", "Kept.\n", { event: "create", observedMs: clock.wall });
    // The reserve refuses the refusal row, as a reserve full of handled refusals does.
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (!/^INSERT INTO capture_refusals|^UPDATE capture_refusals SET origin/.test(sql)) return statement;
      return { run: () => { throw Object.assign(new Error("database or disk is full"), { errcode: 13 }); } };
    };
    const name = "\x01".repeat(500) + ".md";
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "BEGIN IMMEDIATE" && /appendOnce/.test(new Error().stack)) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      return exec.call(this, sql);
    };
    let refusal;
    try { write(journal, name, "Refused.\n", { origin: "editor-save", event: "create", observedMs: clock.wall }); } catch (error) { refusal = error; }
    finally { DatabaseSync.prototype.exec = exec; DatabaseSync.prototype.prepare = prepare; }
    assert.equal(refusal?.code, "JOURNAL_CAPACITY");
    assert.equal(refusal.persisted, false, "no row of its own");
    const [counted] = journal.openDisappearances().filter(alert => alert.unrecorded !== undefined);
    assert.equal(counted?.unrecorded, 1, "counted in the marker");
    assert.ok(name.startsWith(counted.path), "with as much of its path as the bound allows");
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
    try {
      const { bytes } = db.prepare("SELECT length(CAST(unrecordedRefusal AS BLOB)) AS bytes FROM retention_clock").get();
      assert.ok(bytes <= 1024 + 16, "the stored report stays within its bound (" + bytes + " bytes)");
    } finally { db.close(); }
    assert.equal(journal.capacityStatus().saturated, true);
  } finally { DatabaseSync.prototype.prepare = prepare; journal.close(); }
});

// N1 (second R3 review, D1-BUG-1): in one checkDisappearances call, the limit stops five of eight
// disappearance checks (three alerts fit). Storing a retention verdict right after cleared the
// saturation marker, so the journal reported saturated = false, before and after a restart, while
// five checks stayed blocked. The verdict is not computed any more: it stays saturated. This does
// not make the five alerts recordable; it keeps their blocking visible.
test("N1: a check the limit stopped keeps the journal saturated in the same pass and after a restart", t => {
  const { clock, open } = clockedJournal(t, { retentionDays: 30, maxBytes: 256 * 1024 });
  let journal = open();
  const tick = () => (clock.wall += 1000);
  const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
  const queued = () => db.prepare("SELECT COUNT(*) AS n FROM disappearance_checks").get().n;
  try {
    const maxPages = Math.floor((256 * 1024) / db.prepare("PRAGMA page_size").get().page_size);
    const line = "Ligne critique qui va disparaitre et doit absolument etre signalee : " + "X".repeat(120);
    const content = Array.from({ length: 12 }, (_, i) => `${i}: ${line}`).join("\n") + "\n";
    for (let n = 0; n < 8; n++) write(journal, `Watch-${n}.md`, `Note ${n}\n${content}`, { origin: "editor-save", event: "create", observedMs: tick() });
    write(journal, "Replaced.md", "Line one.\n", { event: "create", observedMs: tick() });
    write(journal, "Replaced.md", "Line one.\nLine two.\n", { observedMs: tick() });
    for (let n = 0; n < 8; n++) write(journal, `Watch-${n}.md`, `Wiped ${n}.\n`, { observedMs: tick() });
    for (let k = 0; db.prepare("PRAGMA page_count").get().page_count < maxPages; k++) {
      const left = maxPages - db.prepare("PRAGMA page_count").get().page_count;
      try {
        journal.append({ path: `Pad-${k}.md`, bytes: Buffer.alloc(Math.max(400, Math.min(3400, left * 3400)), (k % 200) + 1),
          origin: "external", event: "create", observedMs: tick() });
      } catch (error) {
        if (error.code === "JOURNAL_CAPACITY") break;
        throw error;
      }
    }
    assert.equal(journal.capacityStatus().saturated, false);
    const failures = [];
    journal.checkDisappearances(failure => failures.push(failure));
    assert.ok(failures.length > 0, "the limit stopped checks");
    assert.ok(queued() > 0, "the stopped checks stay queued");
    const blocked = queued();
    const alerts = journal.openDisappearances().length;
    assert.ok(alerts > 0 && alerts < 8, "some alerts fit, not all");
    assert.equal(journal.capacityStatus().saturated, true, "saturated in the same pass");
    assert.equal(journal.capacityStatus().storageFull, true);
    journal.close();
    journal = open();
    assert.equal(journal.capacityStatus().saturated, true, "saturated after a restart");
    assert.equal(journal.openDisappearances().length, alerts);
    assert.equal(queued(), blocked);
  } finally { db.close(); journal.close(); }
});

test("B3: an integrity failure the full journal cannot record in its table is counted, alerts and survives a restart", t => {
  const { clock, open } = clockedJournal(t);
  let journal = open();
  const saved = write(journal, "Kept.md", "Kept bytes.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  const directory = journal.directory;
  journal.close();
  overwriteBlob(directory, saved.sha256, Buffer.from("Kept bytez.\n"));
  // The alert table and the reserve both refuse the row, as a full journal does.
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (!/^INSERT OR IGNORE INTO disappearances/.test(sql)) return statement;
    return { run: () => { throw Object.assign(new Error("database or disk is full"), { errcode: 13 }); } };
  };
  try { journal = open(); } finally { DatabaseSync.prototype.prepare = prepare; }
  try {
    assert.equal(journal.reconciliationHead("Kept.md", true).size, undefined, "no size from bytes that fail their check");
    const [alert, ...others] = journal.openDisappearances().filter(finding => finding.reasonCode === "blob-integrity");
    assert.deepEqual(others, []);
    assert.equal(alert.sha256, saved.sha256);
    assert.equal(alert.unrecorded, 1);
    assert.equal(journal.capacityStatus().saturated, true);
  } finally { journal.close(); }
  journal = open();
  try {
    const [alert] = journal.openDisappearances().filter(finding => finding.reasonCode === "blob-integrity");
    assert.equal(alert?.sha256, saved.sha256, "the counted alert survives a restart");
    assert.equal(journal.capacityStatus().saturated, true);
  } finally { journal.close(); }
});

test("NEON-1b: confirming a deletion keeps the resolution a person already gave its alert", t => {
  const { clock, open, advance } = clockedJournal(t);
  const journal = open();
  try {
    write(journal, "Note.md", "Important note.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    const deletion = write(journal, "Note.md", null, { event: "delete", observedMs: clock.wall });
    const [alert] = journal.checkDisappearances();
    journal.resolveDisappearance(alert.seq, alert.triggerSeq, "restored");
    const [before] = journal.closedDisappearances();
    advance(5 * DAY);
    assert.equal(journal.unconfirmedDeletions().length, 1);
    journal.confirmDeletion(deletion.seq);
    const [after, ...others] = journal.closedDisappearances();
    assert.deepEqual(others, []);
    assert.equal(after.resolution, "restored");
    assert.equal(after.resolvedAt, before.resolvedAt);
    advance(31 * DAY);
    journal.prune();
    assert.deepEqual(journal.closedDisappearances().map(f => f.resolution), ["restored"], "still in the history");
  } finally { journal.close(); }
});

test("NEON-6c: a later note at the path of an unconfirmed deletion never marks the deletion replaced", t => {
  const { clock, open } = clockedJournal(t);
  const journal = open();
  try {
    write(journal, "Note.md", "Important line.\n", { event: "create", observedMs: clock.wall });
    const deletion = write(journal, "Note.md", null, { event: "delete", observedMs: clock.wall });
    write(journal, "Note.md", "Important line.\nExtra.\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    journal.checkDisappearances();
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
    let row;
    try {
      row = { ...db.prepare("SELECT replacedBySeq, retentionProof, replacedMs FROM entries WHERE seq = ?").get(deletion.seq) };
    } finally { db.close(); }
    assert.deepEqual(journal.unconfirmedDeletions().map(d => d.seq), [deletion.seq], "the deletion stays unconfirmed");
    assert.deepEqual(row, { replacedBySeq: null, retentionProof: null, replacedMs: null });
  } finally { journal.close(); }
});
