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
    const second = write(journal, "Synced.md", "Version 2\n", { observedMs: clock.wall });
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
    assert.deepEqual(reader.restore(second.sha256), Buffer.from("Version 2\n"));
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

    // An Obsidian deletion is confirmed: the deleted note's last version then ages normally.
    const confirmed = write(journal, "Deleted.md", "Deleted in Obsidian\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
    write(journal, "Deleted.md", null, { origin: "editor-save", event: "delete", observedMs: clock.wall });
    const successor = write(journal, "Deleted.md", "Successor\n", { origin: "editor-save", event: "create", observedMs: clock.wall });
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
    const v2 = write(journal, "Big.md", "Shortened\n", { observedMs: clock.wall });
    const v3 = write(journal, "Big.md", "Rewritten\n", { observedMs: clock.wall });
    advance(31 * DAY);
    // No regular pruning ran since v1 and v2 became expirable: this capture needs their space.
    const other = write(journal, "Other.md", big(2), { event: "create", observedMs: clock.wall });
    assert.equal(kept(reader, v1), false);
    assert.equal(kept(reader, v2), false);
    assert.equal(reader.restore(v1.sha256), null);
    assert.ok(kept(reader, v3));
    assert.deepEqual(reader.restore(other.sha256), big(2));

    // Only protected versions remain: the capture is refused, nothing protected is purged,
    // and the refusal is recorded where open alerts live.
    assert.throws(() => write(journal, "Third.md", big(3), { event: "create", origin: "editor-save", observedMs: clock.wall }),
      { code: "JOURNAL_CAPACITY" });
    assert.ok(kept(reader, v3));
    assert.deepEqual(reader.restore(other.sha256), big(2));
    journal.close();
    journal = open();
    const refused = journal.openDisappearances().filter(finding => finding.reasonCode === "journal-capacity");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].path, "Third.md");
    assert.equal(refused[0].sha256, null);
    assert.equal(journal.checkDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 1);
    journal.markNotified(refused);
    assert.equal(journal.checkDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 0);
    journal.resolveDisappearance(refused[0].seq, refused[0].triggerSeq, "ignored");
    assert.equal(journal.openDisappearances().filter(finding => finding.reasonCode === "journal-capacity").length, 0);
  } finally { reader.close(); journal.close(); }
});
