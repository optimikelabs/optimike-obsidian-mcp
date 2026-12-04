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
const { openJournal, DB_NAME } = require("../store.cjs");
const { openReader } = require("../reader.cjs");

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

test("the last version of a note stays whatever its origin, and older ones age from their replacement", t => {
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
    assert.equal(kept(reader, first), false, "30 verified days after its replacement");
    assert.ok(kept(reader, second));
    advance(400 * DAY);
    journal.prune();
    assert.ok(kept(reader, phone));
    assert.ok(kept(reader, second));
    assert.deepEqual(reader.restore(phone.sha256), Buffer.from("Written on another device\n"));
    assert.deepEqual(reader.restore(second.sha256), Buffer.from("Version 1\nVersion 2\n"));
  } finally { reader.close(); journal.close(); }
});

test("a new note at the path of an unconfirmed deletion does not release the previous note", t => {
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
    assert.equal(reader.restore(confirmed.sha256), null);
    assert.ok(reader.restore(successor.sha256));
  } finally { reader.close(); journal.close(); }
});

test("upgrading a journal detaches the pins of deletions recorded before deletion identity", t => {
  const { clock, open, advance } = clockedJournal(t);
  let journal = open();
  const saved = write(journal, "Reused.md", "Saved before the upgrade\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
  write(journal, "Reused.md", null, { event: "delete", observedMs: clock.wall });
  const directory = journal.directory;
  journal.close();
  // The earlier format: pins attached to their path, no deletion identity.
  const db = new DatabaseSync(path.join(directory, DB_NAME));
  db.exec("DELETE FROM retention_policy WHERE slot <> 1; ALTER TABLE retention_active DROP COLUMN detached");
  db.close();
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
  } finally { reader.close(); journal.close(); }
});

test("a matched move carries the deleted note's versions to its destination, not older identities", t => {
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
    const edited = write(journal, "Destination.md", "Edited after the move\n", { origin: "editor-save", observedMs: clock.wall });
    journal.checkDisappearances();
    for (const { seq, triggerSeq } of journal.openDisappearances()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
    for (let month = 0; month < 3; month++) {
      advance(31 * DAY);
      journal.prune();
    }
    assert.equal(kept(reader, saved), false, "replaced at its new path, then expired");
    assert.equal(kept(reader, deletion), false, "the matched deletion was a move");
    assert.ok(kept(reader, edited));
    assert.deepEqual(reader.restore(older.sha256), Buffer.from("An older note at this path\n"));
  } finally { reader.close(); journal.close(); }
});

test("at the size limit, expirable versions are freed first and a refusal stays as an alert", t => {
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
    const other = write(journal, "Other.md", big(2), { event: "create", observedMs: clock.wall });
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
    assert.deepEqual(journal.capacityStatus(), { saturated: true, refusals: 1, upgradeBlocked: false,
      usedBytes: journal.capacityStatus().usedBytes, maxBytes: 512 * 1024 });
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
});

// A journal in the earlier format (pins only for editor saves, no deletion identity),
// compacted so that it fills its limit exactly, as an earlier release leaves it once full.
function fullEarlierJournal(t, notePath, count) {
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
  db.exec(`DELETE FROM retention_policy WHERE slot <> 1; DELETE FROM retention_active;
    ALTER TABLE retention_active DROP COLUMN detached; VACUUM`);
  const pageSize = db.prepare("PRAGMA page_size").get().page_size;
  const maxBytes = db.prepare("PRAGMA page_count").get().page_count * pageSize;
  db.close();
  assert.ok(maxBytes >= 128 * 1024);
  const reopen = bytes => openJournal({ ...config, now: () => clock.wall, monotonicNow: () => clock.elapsed,
    settings: { retentionDays: 30, maxBytes: bytes } });
  // The documented one-time upgrade margin: a quarter of the limit, at least 16 pages.
  const bound = maxBytes + Math.max(16, Math.ceil(maxBytes / pageSize / 4)) * pageSize;
  return { file, directory, maxBytes, bound, saved, clock, reopen };
}

const capacityAlerts = findings => findings.filter(finding => finding.reasonCode === "journal-capacity");

test("a journal full in the earlier format finishes its upgrade and pins every note", t => {
  const { file, directory, maxBytes, bound, saved, reopen } = fullEarlierJournal(t, i => "Note " + i + ".md", 300);
  const journal = reopen(maxBytes);
  const reader = openReader(directory);
  try {
    assert.deepEqual(capacityAlerts(journal.openDisappearances()), []);
    const db = new DatabaseSync(file, { readOnly: true });
    assert.ok(db.prepare("SELECT 1 FROM retention_policy WHERE slot = 3").get(), "the upgrade completed");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM retention_active WHERE detached = 0").get().n, saved.length);
    db.close();
    for (const [i, entry] of saved.entries()) assert.deepEqual(reader.restore(entry.sha256), Buffer.from("Note " + i + "\n"));
    assert.ok(fs.statSync(file).size <= bound, fs.statSync(file).size + " bytes exceed the upgrade margin");
  } finally { reader.close(); journal.close(); }
});

test("a full journal that cannot finish its upgrade opens to read, alerts, and changes nothing", t => {
  // Paths of over a thousand characters: their pins need more than the margin.
  const folder = "A deeply nested folder name/".repeat(40);
  const { file, directory, maxBytes, bound, saved, clock, reopen } = fullEarlierJournal(t, i => folder + "Note " + i + ".md", 60);
  let journal = reopen(maxBytes);
  const reader = openReader(directory);
  try {
    const [alert, ...others] = capacityAlerts(journal.openDisappearances());
    assert.deepEqual(others, []);
    assert.equal(journal.capacityStatus().upgradeBlocked, true);
    assert.equal(journal.capacityStatus().saturated, true);
    assert.match(alert.reason, /could not finish its upgrade.*Increase maxBytes/);
    assert.equal(alert.sha256, null);
    assert.equal(capacityAlerts(journal.checkDisappearances()).length, 1, "announced at startup");
    journal.markNotified([alert]);
    assert.equal(capacityAlerts(journal.checkDisappearances()).length, 0);
    assert.throws(() => write(journal, "New.md", "New\n", { event: "create", origin: "editor-save", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    clock.wall += 93 * DAY;
    clock.elapsed += 93 * DAY;
    assert.equal(journal.prune().purged, 0);
    for (const [i, entry] of saved.entries()) assert.deepEqual(reader.restore(entry.sha256), Buffer.from("Note " + i + "\n"));
    assert.ok(fs.statSync(file).size <= bound, fs.statSync(file).size + " bytes exceed the upgrade margin");
    journal.close();
    // With a larger limit, the next start finishes the upgrade.
    journal = reopen(2 * maxBytes);
    assert.deepEqual(capacityAlerts(journal.openDisappearances()), []);
    write(journal, "New.md", "New\n", { event: "create", origin: "editor-save", observedMs: clock.wall });
  } finally { reader.close(); journal.close(); }
});

test("a schema change refused by a full disk still opens the journal to read, with an alert", t => {
  const { directory, maxBytes, saved, reopen } = fullEarlierJournal(t, i => "Note " + i + ".md", 300);
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (/ALTER TABLE retention_active ADD COLUMN detached/.test(sql)) {
      throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
    }
    return exec.call(this, sql);
  };
  let journal;
  try { journal = reopen(maxBytes); } finally { DatabaseSync.prototype.exec = exec; }
  const reader = openReader(directory);
  try {
    assert.equal(capacityAlerts(journal.openDisappearances()).length, 1);
    assert.throws(() => write(journal, "New.md", "New\n", { event: "create", observedMs: Date.now() }), { code: "JOURNAL_CAPACITY" });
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

test("a replacement judged completely without loss becomes purgeable after 30 days", t => {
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
    assert.equal(kept(reader, saved), false);
    assert.ok(kept(reader, addition));
  } finally { reader.close(); journal.close(); }
});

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

test("only Confirm deletion starts the 30 days, from the alert or from the list", t => {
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
    // The deletion was intended: its alert is no longer a loss to keep, and closes as confirmed.
    assert.deepEqual(journal.closedDisappearances().map(f => f.resolution), ["deletion-confirmed"]);
    journal.close();
    journal = open();
    advance(30 * DAY - 1);
    journal.prune();
    for (const version of [saved, phone, local]) assert.ok(kept(reader, version), "29 days after the confirmation");
    advance(1);
    journal.prune();
    for (const version of [saved, phone, local]) assert.equal(reader.restore(version.sha256), null);
    for (const deletion of [alerted, removed, trashed]) assert.equal(kept(reader, deletion), false);
  } finally { reader.close(); journal.close(); }
});

test("confirming a deletion closes its open alert, which then expires with the version", t => {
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
    assert.deepEqual(journal.closedDisappearances(), []);
    assert.equal(kept(reader, saved), false);
  } finally { reader.close(); journal.close(); }
});

test("an external version replaced by another external write stays until a complete verdict covers it", t => {
  // Owner decision 6 of 04/12: an unverified version does not become purgeable by ageing alone.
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
    assert.ok(kept(reader, lost), "never judged, so never purgeable by ageing");
    assert.ok(kept(reader, grown), "neither ageing nor a later version releases it");
    // A later observed write is judged, but only for what it removed itself: the earlier
    // replacements stay unjudged, so their versions stay.
    write(journal, "Lost.md", "Base.\nAgain.\n", { observedMs: clock.wall, skipIfSame: true });
    write(journal, "Grown.md", "Base.\nNext.\nOther.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    advance(400 * DAY);
    journal.prune();
    assert.ok(kept(reader, lost));
    assert.ok(kept(reader, grown));
    assert.deepEqual(reader.restore(lost.sha256), Buffer.from("Base.\nLine from Sync.\n"));
  } finally { reader.close(); journal.close(); }
});

test("a replacement the judge checks completely still ages normally", t => {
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
    assert.equal(kept(reader, first), false);
  } finally { reader.close(); journal.close(); }
});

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

test("an external version a local plugin overwrote without a check stays, one a person replaced knowingly ages", t => {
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
    assert.equal(kept(reader, asked), false);
    assert.equal(kept(reader, displayed), false);
  } finally { reader.close(); journal.close(); }
});

// Earlier journal states: before #370 (no slot 4 or 5, no proof columns), a revision with
// slot 3 but no unverified pins, the narrower slot 4 of a revision without slot 5, and a
// lost slot 3 that rebuilds every pin from history.
const NO_PROOF = "ALTER TABLE entries DROP COLUMN editorBaseSha256; ALTER TABLE entries DROP COLUMN knowingProof;";
const EARLIER_JOURNALS = [
  "DELETE FROM retention_policy WHERE slot IN (3, 4, 5); DELETE FROM retention_active; " + NO_PROOF,
  "DELETE FROM retention_policy WHERE slot IN (4, 5); DELETE FROM retention_active WHERE detached < 0; " + NO_PROOF,
  "DELETE FROM retention_policy WHERE slot = 5; DELETE FROM retention_active WHERE detached < 0",
  "DELETE FROM retention_policy WHERE slot = 3; DELETE FROM retention_active",
];

function reopenAs(journal, open, earlier) {
  const directory = journal.directory;
  journal.close();
  const db = new DatabaseSync(path.join(directory, DB_NAME));
  const columns = db.prepare("PRAGMA table_info(entries)").all().map(column => column.name);
  for (const statement of earlier.split(";").map(part => part.trim()).filter(Boolean)) {
    const dropped = /DROP COLUMN (\w+)$/.exec(statement)?.[1];
    if (!dropped || columns.includes(dropped)) db.exec(statement);
  }
  db.close();
  return open();
}

test("upgrading a journal pins the external versions earlier writes replaced unverified", t => {
  for (const earlier of EARLIER_JOURNALS) {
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
    // An editor save from a journal before unattestedEditor existed carries no proof either.
    const older = write(journal, "Older.md", "Important version from Sync.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Older.md", "Plugin-driven editor text.\n", { origin: "editor-save", unattestedEditor: true, observedMs: clock.wall });
    write(journal, "Older.md", "Plugin-driven editor text.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    // A local plugin rewrote the same bytes, then an unobserved write replaced them.
    const rewritten = write(journal, "Rewritten.md", "Important text from Sync.\n", { event: "create", observedMs: clock.wall });
    write(journal, "Rewritten.md", "Important text from Sync.\n", { origin: "local", observedMs: clock.wall });
    write(journal, "Rewritten.md", "Wiped.\n", { observedMs: clock.wall });
    write(journal, "Rewritten.md", "Wiped.\nMore.\n", { observedMs: clock.wall, skipIfSame: true });
    assert.deepEqual(journal.checkDisappearances(), []);
    // Before the unattestedEditor column, every editor save read as attested (DEFAULT 0).
    journal = reopenAs(journal, open, earlier + "; UPDATE entries SET unattestedEditor = 0 WHERE path = 'Older.md'");
    const reader = openReader(journal.directory);
    try {
      advance(31 * DAY);
      journal.prune();
      assert.ok(kept(reader, synced), earlier);
      assert.ok(kept(reader, phone), "a stale editor proves nothing: " + earlier);
      assert.ok(kept(reader, older), "a defaulted unattestedEditor proves nothing: " + earlier);
      assert.ok(reader.restore(rewritten.sha256), "a local rewrite keeps the external bytes: " + earlier);
      // A journal from before the recorded proofs cannot show the editor displayed it: it stays.
      assert.equal(kept(reader, displayed), earlier.includes("DROP COLUMN"), earlier);
    } finally { reader.close(); journal.close(); }
  }
});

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

test("an editor save proves it saw a version only through an attested displayed base", t => {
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
    assert.equal(kept(reader, shown), false);
  } finally { reader.close(); journal.close(); }
});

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

// Closed by default (owner decision 6): random histories cover every combination of write
// traits (present, absent, defaulted) and every earlier journal state. A version whose content
// no attested editor save holds must not be purgeable at day 31 when the write that replaced
// it carried no proof: an attested editor whose displayed base is that version, a person's
// restore, or an observed external write whose check judges that version itself.
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

test("property: no unproved replaced version is purgeable at day 31, live or after an upgrade", t => {
  const random = seeded(Number(process.env.RETENTION_PROPERTY_SEED ?? 6));
  const cases = Number(process.env.RETENTION_PROPERTY_CASES ?? 100);
  const pick = list => list[Math.floor(random() * list.length)];
  const states = ["live", ...EARLIER_JOURNALS];
  let required = 0;
  for (let n = 0; n < cases; n++) {
    const { clock, open, advance } = clockedJournal(t);
    let journal = open();
    const heads = new Map();
    const written = [];
    const mustKeep = new Map();
    const trace = [];
    let current = "N.md";
    let fresh = 0;
    const text = () => "Case " + n + " line " + (++fresh) + ".\n";
    const replaced = (before, after, proven) => {
      if (before && before.sha256 !== after.sha256 && !before.attested && !proven) mustKeep.set(before.sha256, trace.join(" | "));
    };
    const state = states[n % states.length];
    try {
      const steps = 3 + Math.floor(random() * 6);
      for (let step = 0; step < steps; step++) {
        const head = heads.get(current);
        const kind = pick(["external", "external", "local", "editor", "editor", "renameOnto", "move"]);
        const preimageUnknown = Boolean(head) && random() < 0.15;
        const unknown = preimageUnknown ? { preimageUnknown } : {};
        if (kind === "external") {
          const skipIfSame = random() < 0.5;
          const event = head && random() < 0.8 ? "modify" : "create";
          const bytes = text();
          const entry = write(journal, current, bytes, { event, ...(skipIfSame ? { skipIfSame } : {}), ...unknown, observedMs: clock.wall });
          trace.push("external " + event + " " + current + (skipIfSame ? " observed" : "") + (preimageUnknown ? " unknown" : ""));
          const after = { sha256: entry.sha256, bytes, attested: false, judgeable: true };
          replaced(head, after, skipIfSame && !preimageUnknown && head?.judgeable);
          heads.set(current, after);
          written.push(after);
        } else if (kind === "local" && head) {
          const same = random() < 0.35;
          const intentionalLocal = random() < 0.5;
          const restore = intentionalLocal && random() < 0.5;
          const bytes = same ? head.bytes : text();
          const entry = write(journal, current, bytes, { origin: "local", ...unknown, observedMs: clock.wall,
            ...(intentionalLocal ? { intentionalLocal } : {}), ...(restore ? { personAction: "restore" } : {}) });
          trace.push("local " + current + (same ? " same" : "") + (intentionalLocal ? " intentional" : "") +
            (restore ? " restore" : "") + (preimageUnknown ? " unknown" : ""));
          const after = { sha256: entry.sha256, bytes, attested: false, judgeable: false };
          replaced(head, after, restore && !preimageUnknown);
          heads.set(current, after);
          written.push(after);
        } else if (kind === "editor") {
          const unattestedEditor = random() < 0.25;
          const event = head && random() < 0.8 ? "modify" : "create";
          const base = pick(["none", "head", "older", "bogus"]);
          const editorBaseSha256 = base === "head" ? head?.sha256 : base === "older" ? pick(written)?.sha256
            : base === "bogus" ? "f".repeat(64) : undefined;
          const bytes = text();
          const entry = write(journal, current, bytes, { origin: "editor-save", event, ...unknown, observedMs: clock.wall,
            ...(unattestedEditor ? { unattestedEditor } : {}), ...(editorBaseSha256 ? { editorBaseSha256 } : {}) });
          trace.push("editor " + event + " " + current + " base=" + base + (unattestedEditor ? " unattested" : "") +
            (preimageUnknown ? " unknown" : ""));
          const after = { sha256: entry.sha256, bytes, attested: !unattestedEditor, judgeable: false };
          replaced(head, after, !unattestedEditor && !preimageUnknown && Boolean(head) && editorBaseSha256 === head.sha256);
          heads.set(current, after);
          written.push(after);
        } else if (kind === "renameOnto" || kind === "move") {
          const origin = pick(["external", "local"]);
          const source = kind === "move" ? current : "S" + (++fresh) + ".md";
          if (kind === "renameOnto") {
            const bytes = text();
            const entry = write(journal, source, bytes, { event: "create", observedMs: clock.wall });
            const created = { sha256: entry.sha256, bytes, attested: false, judgeable: true };
            heads.set(source, created);
            written.push(created);
          }
          const from = heads.get(source);
          if (!from) continue;
          const target = kind === "move" ? "P" + (++fresh) + ".md" : current;
          const changed = random() < 0.4;
          const bytes = changed ? text() : from.bytes;
          const entry = write(journal, target, bytes, { origin, event: "rename", fromPath: source, observedMs: clock.wall });
          trace.push(origin + " " + kind + " " + source + " -> " + target + (changed ? " changed" : ""));
          const after = { sha256: entry.sha256, bytes, attested: false, judgeable: false };
          replaced(heads.get(target), after, false);
          replaced(from, after, false);
          heads.delete(source);
          heads.set(target, after);
          written.push(after);
          current = target;
        }
        journal.checkDisappearances();
      }
      if (state !== "live") journal = reopenAs(journal, open, state);
      const reader = openReader(journal.directory);
      try {
        advance(31 * DAY);
        journal.checkDisappearances();
        journal.prune();
        for (const [sha256, history] of mustKeep) {
          required++;
          assert.notEqual(reader.restore(sha256), null, "case " + n + " (" + state + "): " + history);
        }
      } finally { reader.close(); }
    } finally { journal.close(); }
  }
  assert.ok(required > cases, "the generated histories replace unproved versions");
});
