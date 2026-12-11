// N6, in the journal alone (any platform): where the journal places the file of a publication, and how a move a
// server proved by file identity is judged. The proof itself (the guarded read and the walk of the vault) is the
// server's: scripts/test-save-journal-identity-moves.mjs, on Linux.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { StatementSync } = require("node:sqlite");
const { openJournal } = require("../store.cjs");
const { openAlertReader } = require("../reader.cjs");
const { sha256, vaultIdFor } = require("../paths.cjs");

const start = Date.UTC(2026, 11, 1);
const hex = text => sha256(Buffer.from(text));

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-identity-"));
  const config = { root: path.join(dir, "local"), vault: path.join(dir, "vault"), syncRoots: [] };
  fs.mkdirSync(config.vault);
  let clock = start;
  const journal = openJournal({ ...config, now: () => clock, monotonicNow: () => clock - start });
  t.after(() => {
    journal.close();
    if (/^save-journal-identity-[A-Za-z0-9]+$/.test(path.relative(parent, fs.realpathSync.native(dir)))) fs.rmSync(dir, { recursive: true, force: true });
  });
  /** A version the server published under a plan and confirmed (a creation without `base`). */
  const publish = (planId, name, text, base = null) => {
    const bytes = Buffer.from(text);
    journal.preparePublication({ planId, vaultId: vaultIdFor(config.vault), path: name, bytes, sha256: sha256(bytes),
      baseSha256: base, observedMs: clock += 1000 });
    assert.equal(journal.confirmPublication({ planId, bytes }).state, "published");
  };
  /** What a reconciliation records of a path: its bytes now, or null when it is absent. */
  const observe = (name, text) => { clock += 10_000; journal.reconcile(name, text === null ? null : Buffer.from(text)); };
  const proven = (from, to, text) => { clock += 10_000; return journal.relocateIdentified(from, to, Buffer.from(text)); };
  const places = () => Object.fromEntries(journal.publishedFiles().map(place => [place.planId, place.path]));
  const alerts = () => (journal.checkDisappearances(), journal.openDisappearances());
  return { journal, publish, observe, proven, places, alerts, advance: ms => { clock += ms; } };
}

test("a publication is placed from its plan forward: a deletion ends its place, whatever comes at the path after", t => {
  const { journal, publish, observe, places, alerts } = setup(t);
  publish("plan-1", "Allowed/A.md", "First creation\n");
  assert.deepEqual(places(), { "plan-1": "Allowed/A.md" });
  observe("Allowed/A.md", null);
  assert.deepEqual(alerts().map(alert => [alert.path, alert.planId]), [["Allowed/A.md", "plan-1"]]);
  assert.deepEqual(places(), {}, "its file left the path: the plan is placed nowhere");
  // Another file with the same bytes at the same path is not the creation.
  journal.append({ path: "Allowed/A.md", event: "create", origin: "editor-save", bytes: Buffer.from("First creation\n"), observedMs: start + 60_000 });
  assert.deepEqual(places(), {}, "equal bytes at the same path do not place the plan again");
  observe("Allowed/A.md", null);
  assert.ok(alerts().some(alert => alert.path === "Allowed/A.md" && !alert.planId), "the deletion of the saved file is its own loss");
});

test("a place follows only moves proven by identity, and another file at a former place is never the publication", t => {
  const { journal, publish, observe, proven, places, alerts } = setup(t);
  publish("plan-x", "Allowed/X.md", "Creation X\n");
  assert.deepEqual(proven("Allowed/X.md", "Other/A.md", "Creation X\n"), { changed: false });
  assert.deepEqual(proven("Other/A.md", "Other/B.md", "Creation X\n"), { changed: false });
  observe("Other/A.md", "Another file\n");
  assert.deepEqual(places(), { "plan-x": "Other/B.md" }, "the other file at A carries no plan");
  observe("Other/A.md", null);
  assert.deepEqual(alerts(), [], "the other file was never published: its deletion loses no publication");
  // A rename the journal did not prove by identity ends the place: nothing is proven from there again.
  journal.append({ path: "Other/C.md", fromPath: "Other/B.md", event: "rename", origin: "external", bytes: Buffer.from("Creation X\n"), observedMs: start + 90_000 });
  assert.deepEqual(places(), {});
});

test("a later creation published at the same path ends the earlier plan's place", t => {
  const { publish, places } = setup(t);
  publish("plan-1", "Allowed/A.md", "First creation\n");
  publish("plan-2", "Allowed/A.md", "Second creation at the same path\n");
  assert.deepEqual(places(), { "plan-2": "Allowed/A.md" });
  // A replacement that read the creation keeps it placed: the note is the same file.
  publish("plan-3", "Allowed/A.md", "Second creation, replaced\n", hex("Second creation at the same path\n"));
  assert.deepEqual(places(), { "plan-2": "Allowed/A.md", "plan-3": "Allowed/A.md" });
});

test("moved away and back by proven moves: watched at each place, and a deletion after the return names the plan", t => {
  const { journal, publish, observe, proven, places, alerts } = setup(t);
  publish("plan-x", "Allowed/X.md", "Creation X\nIts second line\n");
  for (const [from, to] of [["Allowed/X.md", "Other/A.md"], ["Other/A.md", "Other/B.md"], ["Other/B.md", "Other/A.md"]]) {
    assert.deepEqual(proven(from, to, "Creation X\nIts second line\n"), { changed: false });
    assert.deepEqual(alerts(), []);
  }
  assert.deepEqual(places(), { "plan-x": "Other/A.md" });
  assert.ok(["Allowed/X.md", "Other/A.md", "Other/B.md"].every(name => journal.watchedPaths().has(name)));
  observe("Other/A.md", null);
  const found = alerts();
  assert.deepEqual(found.map(alert => [alert.path, alert.planId, alert.author]), [["Other/A.md", "plan-x", "agent"]]);
  assert.deepEqual(journal.restoreDisappearance(found[0].seq, found[0].triggerSeq), Buffer.from("Creation X\nIts second line\n"));
});

test("after a proven move, a reordering is the same loss as for a note that never moved", t => {
  const { publish, observe, proven, alerts } = setup(t);
  const lines = "First line\nSecond line\n", reordered = "Second line\nFirst line\n";
  publish("plan-still", "Allowed/Still.md", lines);
  publish("plan-moved", "Allowed/Moved.md", lines);
  assert.deepEqual(proven("Allowed/Moved.md", "Other/Moved.md", lines), { changed: false });
  observe("Allowed/Still.md", reordered);
  observe("Other/Moved.md", reordered);
  assert.deepEqual(alerts().map(alert => [alert.path, alert.planId, alert.details.reordered]).sort(), [
    ["Allowed/Still.md", "plan-still", ["First line", "Second line"]],
    ["Other/Moved.md", "plan-moved", ["First line", "Second line"]],
  ]);
});

test("after a proven move, a governed replacement of the version its plan read loses nothing; an ungoverned one does", t => {
  const { publish, observe, proven, alerts } = setup(t);
  publish("plan-1", "Allowed/A.md", "Title\nLine 1\n");
  assert.deepEqual(proven("Allowed/A.md", "Allowed/B.md", "Title\nLine 1\n"), { changed: false });
  publish("plan-2", "Allowed/B.md", "Title\nLine 2\n", hex("Title\nLine 1\n"));
  assert.deepEqual(alerts(), []);
  observe("Allowed/B.md", "Title\n");
  assert.deepEqual(alerts().map(alert => [alert.path, alert.planId, alert.details.missing]), [["Allowed/B.md", "plan-2", ["Line 2"]]]);
});

test("the pass that finds a loss shows the same unproven equal content as the list, from the journal and the reader", t => {
  const { journal, publish, observe } = setup(t);
  publish("plan-1", "Allowed/A.md", "Shared body\n");
  for (const name of ["G", "F", "E", "D", "C", "B"]) observe("Copies/" + name + ".md", "Shared body\n");
  observe("Allowed/A.md", null);
  const shown = ["Copies/B.md", "Copies/C.md", "Copies/D.md", "Copies/E.md", "Copies/F.md"];
  const [found] = journal.checkDisappearances();
  assert.deepEqual([found.path, found.identicalContentAt, found.identicalContentProven], ["Allowed/A.md", shown, false]);
  assert.deepEqual(journal.openDisappearances()[0].identicalContentAt, shown, "five names at most, in order, never the lost path");
  const reader = openAlertReader(journal.directory);
  try { assert.deepEqual(reader.read(() => reader.losses("open"))[0].identicalContentAt, shown); } finally { reader.close(); }
});

test("equal content shared by many open losses is asked from the heads once, and never names the lost path itself", t => {
  const { journal, publish, observe } = setup(t);
  const names = Array.from({ length: 12 }, (_, index) => "Shared/N" + String(index).padStart(2, "0") + ".md");
  names.forEach((name, index) => publish("plan-" + index, name, "One template\n"));
  observe("Kept/Copy.md", "One template\n");
  for (const name of names.slice(0, 8)) observe(name, null);
  journal.checkDisappearances();
  // How many times the heads are asked for the notes that hold a content.
  const all = StatementSync.prototype.all;
  let asked = 0;
  StatementSync.prototype.all = function (...values) {
    if (/FROM heads WHERE sha256 = \?/.test(this.sourceSQL)) asked++;
    return all.apply(this, values);
  };
  t.after(() => { StatementSync.prototype.all = all; });
  const left = ["Kept/Copy.md", ...names.slice(8)];
  const open = journal.openDisappearances();
  assert.equal(open.length, 8);
  for (const alert of open) assert.deepEqual(alert.identicalContentAt, left, alert.path);
  assert.equal(asked, 1, "one content, eight alerts: one question to the heads");
  asked = 0;
  const reader = openAlertReader(journal.directory);
  try {
    const listed = reader.read(() => reader.losses("open"));
    assert.deepEqual(listed.map(alert => alert.identicalContentAt), open.map(() => left));
  } finally { reader.close(); }
  assert.equal(asked, 1, "the reader asks once too");
});
