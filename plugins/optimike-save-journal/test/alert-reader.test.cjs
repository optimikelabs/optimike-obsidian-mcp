// The read-only alert reader (reader.cjs openAlertReader) gives the store's own lists: the publications
// to verify of publicationsToVerify() (open and closed) and the loss alerts, with the same plans, states,
// identities and order, the same wait, and without changing a byte of the journal.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { test } = require("node:test");
const { openJournal } = require("../store.cjs");
const { openAlertReader } = require("../reader.cjs");
const { sha256, vaultIdFor } = require("../paths.cjs");

const start = Date.UTC(2026, 11, 1);
const WAIT = 15 * 60_000;
const hex = data => sha256(Buffer.from(data));

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-alerts-"));
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  let clock = start;
  let journal;
  const readers = [];
  t.after(() => {
    for (const reader of readers) reader.close();
    journal?.close();
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-alerts-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const open = (options = {}) => journal = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => clock - start, ...options });
  const reopen = () => { journal.close(); return open(); };
  const reader = () => {
    const opened = openAlertReader(journal.directory, { now: () => clock });
    readers.push(opened);
    return opened;
  };
  const put = (notePath, content, options = {}) => journal.append({ path: notePath, event: "modify", origin: "external",
    observedMs: ++clock, bytes: content == null ? null : Buffer.from(content), ...options });
  const prepare = (planId, notePath, content) => {
    const bytes = Buffer.from(content);
    return journal.preparePublication({ planId, vaultId: vaultIdFor(vault), path: notePath, bytes, sha256: sha256(bytes),
      baseSha256: null, observedMs: clock });
  };
  return { root, vault, open, reopen, reader, put, prepare, advance: ms => { clock += ms; }, journal: () => journal };
}

// A journal holding every kind of plan and alert the lists distinguish.
function populate(s) {
  const j = s.open();
  // Two loss alerts: one stays open, one a person handled.
  s.put("Notes/A.md", "Base\nSaved line A\n", { origin: "editor-save" });
  s.put("Notes/A.md", "Base\n");
  s.put("Notes/B.md", "Base\nSaved line B\n", { origin: "editor-save" });
  s.put("Notes/B.md", "Base\n");
  const alerts = j.checkDisappearances();
  const lossB = alerts.find(alert => alert.path === "Notes/B.md");
  j.resolveDisappearance(lossB.seq, lossB.triggerSeq, "ignored");
  // Prepared, never observed nor settled: a notice once past its wait.
  s.prepare("plan-old", "Agents/Old.md", "Old agent bytes\n");
  s.advance(1000);
  // Another version first: diverged, a notice at once.
  s.prepare("plan-div", "Agents/Div.md", "Agent bytes for Div\n");
  s.advance(1000);
  s.put("Agents/Div.md", "Someone else's version\n", { event: "create" });
  // Observed, then abandoned by its server: the notice stays open.
  s.prepare("plan-obs", "Agents/Obs.md", "Agent bytes for Obs\n");
  s.advance(1000);
  s.put("Agents/Obs.md", "Agent bytes for Obs\n", { event: "create" });
  j.abandonPublication({ planId: "plan-obs" });
  // Abandoned before anything was observed: no notice.
  s.prepare("plan-gone", "Agents/Gone.md", "Never published\n");
  j.abandonPublication({ planId: "plan-gone" });
  // Confirmed: no notice.
  s.prepare("plan-pub", "Agents/Pub.md", "Published bytes\n");
  s.advance(1000);
  s.put("Agents/Pub.md", "Published bytes\n", { event: "create" });
  assert.equal(j.confirmPublication({ planId: "plan-pub", bytes: Buffer.from("Published bytes\n") }).state, "published");
  // A diverged notice a person was shown, then handled: closed, kept as history.
  s.prepare("plan-handled", "Agents/Handled.md", "Agent bytes for Handled\n");
  s.advance(1000);
  s.put("Agents/Handled.md", "Another version of Handled\n", { event: "create" });
  s.advance(WAIT + 60_000);
  // Prepared just now: still within its wait.
  s.prepare("plan-new", "Agents/New.md", "New agent bytes\n");
  s.advance(60_000);
  const handled = j.publicationsToVerify().find(notice => notice.planId === "plan-handled");
  j.markNotified([handled]);
  s.advance(1000);
  j.resolveDisappearances([handled], "ignored");
  return j;
}

const files = directory => Object.fromEntries(fs.readdirSync(directory).sort().map(name => [name, hex(fs.readFileSync(path.join(directory, name)))]));

test("alert reader: the same publications to verify and loss alerts as the store, read-only", t => {
  const s = setup(t);
  const j = populate(s);
  const before = files(j.directory);
  const reader = s.reader();
  const open = reader.read(() => reader.publicationNotices("open"));
  const closed = reader.read(() => reader.publicationNotices("closed"));
  assert.deepEqual(files(j.directory), before, "reading changed no byte of the journal folder");
  // Same plans, states, identities, reasons and order as the store.
  assert.deepEqual(open, j.publicationsToVerify());
  assert.deepEqual(closed, j.publicationsToVerify({ closed: true }));
  assert.deepEqual(open.map(notice => [notice.planId, notice.state, Boolean(notice.abandonedAt)]),
    [["plan-old", "prepared", false], ["plan-div", "diverged", false], ["plan-obs", "observed", true]]);
  assert.deepEqual(closed.map(notice => [notice.planId, notice.resolution, Boolean(notice.notifiedAt)]), [["plan-handled", "ignored", true]]);
  // Loss alerts: the store's, in its order; a notice is never one of them.
  const losses = which => reader.losses(which).map(alert => [alert.seq, alert.triggerSeq, alert.path, alert.reasonCode]);
  const store = list => list.map(alert => [alert.seq, alert.triggerSeq, alert.path, alert.reasonCode]);
  assert.deepEqual(losses("open"), store(j.openDisappearances()));
  assert.deepEqual(losses("closed"), store(j.closedDisappearances()));
  assert.deepEqual(losses("open").map(alert => alert[2]), ["Notes/A.md"]);
  assert.deepEqual(losses("closed").map(alert => alert[2]), ["Notes/B.md"]);
  assert.ok([...reader.losses("open"), ...reader.losses("closed")].every(alert => !alert.planId));
  // The kept bytes: a notice's copy and a loss's version, as the store restores them.
  const [div] = open.filter(notice => notice.planId === "plan-div");
  const kept = reader.restoreAlert(div);
  assert.equal(kept.sha256, hex("Agent bytes for Div\n"));
  assert.deepEqual(Buffer.from(kept.bytes), j.restoreDisappearance(div.seq, div.triggerSeq));
  const [lossA] = reader.losses("open");
  const lost = reader.restoreAlert(lossA);
  assert.deepEqual(Buffer.from(lost.bytes), j.restoreDisappearance(lossA.seq, lossA.triggerSeq));
  assert.equal(Buffer.from(lost.bytes).toString(), "Base\nSaved line A\n");
  assert.equal(reader.restoreAlert({ seq: 999, triggerSeq: 999 }), null);
  assert.deepEqual(files(j.directory), before, "restoring changed no byte of the journal folder");
});

// A full journal tells its alerts outside the disappearances table: refused captures (capture_refusals),
// alerts it could only count in its saturation marker, and earlier journal files. The reader gives them as the
// store does, open and closed, or an agent would read no alert while Desktop shows versions that were not copied.
test("alert reader: a full journal's refusals, counted alerts and earlier-file notices, as the store gives them", t => {
  const s = setup(t);
  const { DatabaseSync } = require("node:sqlite");
  const { DB_NAME, DEVICE_NAME } = require("../store.cjs");
  // Earlier files beside the journal: each is a notice until a person handles it.
  const directory = path.join(s.root, vaultIdFor(s.vault));
  fs.mkdirSync(directory, { recursive: true });
  assert.notEqual(DB_NAME, "journal.sqlite");
  assert.notEqual(DEVICE_NAME, "device.sqlite");
  fs.writeFileSync(path.join(directory, "journal.sqlite"), "an earlier journal");
  fs.writeFileSync(path.join(s.root, "device.sqlite"), "an earlier device file");
  const j = s.open({ settings: { retentionDays: 30, maxBytes: 512 * 1024 } });
  s.put("Notes/Kept.md", "kept\n", { origin: "editor-save" });
  for (const note of ["Notes/Big.md", "Notes/Huge.md"]) {
    assert.throws(() => s.put(note, "x".repeat(1024 * 1024), { origin: "editor-save" }), { code: "JOURNAL_CAPACITY" });
  }
  // An alert the journal could only count in its marker (its reserve was exhausted).
  const db = new DatabaseSync(path.join(j.directory, DB_NAME));
  db.prepare(`UPDATE retention_clock SET unrecorded = 2, unrecordedRefusal = ? WHERE slot = 1`)
    .run(JSON.stringify({ n: 2, path: "Notes/Lost.md", origin: "editor-save", event: "modify", savedAt: new Date(start).toISOString() }));
  db.close();
  const synthetic = j.openDisappearances();
  assert.deepEqual(synthetic.map(alert => alert.reasonCode).sort(),
    ["earlier-journal", "earlier-journal", "journal-capacity", "journal-capacity", "journal-capacity"]);
  // A person handles one refusal and one earlier-file notice: they stay as closed alerts.
  j.resolveDisappearances(synthetic.filter(alert => alert.path === "Notes/Huge.md" || alert.path === "device.sqlite"), "ignored");
  s.advance(1000);
  const reader = s.reader();
  const before = files(j.directory);
  const open = reader.read(() => reader.losses("open"));
  const closed = reader.read(() => reader.losses("closed"));
  assert.deepEqual(files(j.directory), before, "reading changed no byte of the journal folder");
  assert.deepEqual(open, j.openDisappearances());
  assert.deepEqual(closed, j.closedDisappearances());
  assert.deepEqual(open.map(alert => alert.path), ["Notes/Big.md", "Notes/Lost.md", "journal.sqlite"]);
  assert.deepEqual(closed.map(alert => alert.path), ["Notes/Huge.md", "device.sqlite"]);
});

test("alert reader: the wait ends when the store's ends, after a restart too", t => {
  const s = setup(t);
  const j = s.open();
  s.prepare("plan-wait", "Agents/Wait.md", "Waiting bytes\n");
  s.advance(1000);
  s.put("Agents/Wait.md", "Waiting bytes\n", { event: "create" });
  const ids = list => list.map(notice => notice.planId);
  for (const step of [WAIT - 5000, 3000, 1000, 1000, 1000]) {
    s.advance(step);
    const reader = s.reader();
    assert.deepEqual(reader.publicationNotices("open"), s.journal().publicationsToVerify());
  }
  assert.deepEqual(ids(s.reader().publicationNotices("open")), ["plan-wait"]);
  // A plan whose journal is closed right after its preparation, read later by another process: the gap
  // since the journal's last sample counts as it counts for the store once reopened.
  s.prepare("plan-closed", "Agents/Closed.md", "Closed bytes\n");
  j.close();
  s.advance(WAIT - 1000);
  assert.deepEqual(ids(s.reader().publicationNotices("open")), ["plan-wait"]);
  let reopened = s.open();
  assert.deepEqual(ids(reopened.publicationsToVerify()), ["plan-wait"]);
  reopened.close();
  s.advance(2000);
  const seen = s.reader().publicationNotices("open");
  reopened = s.open();
  assert.deepEqual(seen, reopened.publicationsToVerify());
  assert.deepEqual(ids(seen), ["plan-wait", "plan-closed"]);
});
