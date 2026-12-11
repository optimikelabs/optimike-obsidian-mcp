// N6, in the journal alone (any platform): the proof annotates, a person closes. A move of a server creation, even one
// that file identity could prove, is never recorded as a move: the server records what each watched path holds now,
// so the alert at the source opens and stays open, with the creation's kept bytes, until a person handles it
// (Confirm deletion, Ignore). Equal content found elsewhere is shown on it, unproven. The same through the server's
// real reconciliation, on Linux: scripts/test-save-journal-identity-moves.mjs.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { DatabaseSync, StatementSync } = require("node:sqlite");
const { DB_NAME, openJournal } = require("../store.cjs");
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
  const alerts = () => (journal.checkDisappearances(), journal.openDisappearances());
  /** What the vault holds now, by path, and one server reconciliation of it: every watched path recorded as it is. */
  const disk = new Map();
  const pass = () => {
    clock += 10_000;
    for (const name of journal.watchedPaths()) journal.reconcile(name, disk.has(name) ? Buffer.from(disk.get(name)) : null);
    return alerts();
  };
  const mv = (from, to) => { disk.set(to, disk.get(from)); disk.delete(from); };
  /** A person handles the open alerts at a path (of one plan, when named): Confirm deletion when offered, else Ignore. */
  const personCloses = (name, planId) => {
    for (const alert of journal.openDisappearances().filter(a => a.path === name && (planId === undefined || a.planId === planId))) {
      if (alert.confirmableDeletion) journal.confirmDeletion(alert.confirmableDeletion);
      else journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
    }
  };
  /** The open alerts that keep exactly `text`. */
  const keeping = text => journal.openDisappearances().filter(alert => alert.seq > 0 && alert.sha256 === hex(text) &&
    journal.restoreDisappearance(alert.seq, alert.triggerSeq)?.toString() === text);
  const identityMoves = () => {
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
    try { return db.prepare("SELECT count(*) AS n FROM entries WHERE contentSource = 'identity-relocation'").get().n; }
    finally { db.close(); }
  };
  const server = (planId, name, text) => { publish(planId, name, text); disk.set(name, text); };
  return { journal, publish, server, observe, alerts, pass, mv, disk, personCloses, keeping, identityMoves };
}

/** The lost creation keeps at least one open alert with its last version, and no move was recorded by identity. */
function stillProtected(fixture, text, planId) {
  const kept = fixture.keeping(text);
  assert.ok(kept.length >= 1, "an open alert keeps the lost creation: " + JSON.stringify(fixture.journal.openDisappearances()));
  assert.ok(kept.some(alert => alert.planId === planId), "and names its plan");
  assert.equal(fixture.identityMoves(), 0, "no move recorded by identity");
}

test("the journal records no move from file identity: it has no such entry point", t => {
  const { journal } = setup(t);
  assert.equal(journal.relocateIdentified, undefined);
  assert.equal(journal.publishedFiles, undefined);
});

test("a move leaves the source's alert open, with the kept bytes and the destination shown unproven, until a person closes it", t => {
  const f = setup(t);
  f.server("plan-1", "Allowed/A.md", "Creation\nIts second line\n");
  // Another creation of the server at the destination makes it a watched path: its content is then known.
  f.server("plan-2", "Allowed/B.md", "Draft\n");
  f.disk.delete("Allowed/B.md");
  f.pass();
  f.personCloses("Allowed/B.md", "plan-2");
  f.mv("Allowed/A.md", "Allowed/B.md");
  const [alert] = f.pass();
  assert.deepEqual([alert.path, alert.planId, alert.identicalContentAt, alert.identicalContentProven],
    ["Allowed/A.md", "plan-1", ["Allowed/B.md"], false]);
  for (let run = 0; run < 3; run++) assert.equal(f.pass().length, 1, "no run closes it");
  f.journal.resolveDisappearance(alert.seq, alert.triggerSeq, "ignored");
  assert.deepEqual(f.journal.openDisappearances(), [], "a person closed it");
  assert.ok(f.journal.closedDisappearances().some(closed => closed.path === "Allowed/A.md" && closed.planId === "plan-1"));
});

// CE411B N1: with moves recorded by identity, a creation moved onto a path that carried a younger creation lost all
// protection (structural and latestSave are kept by path). With no move recorded, the loss stays at the source.
test("N1a: moved onto the path of a younger creation deleted and confirmed, then deleted there: the loss stays open", t => {
  const f = setup(t);
  const text = "Critical plan-1\nLine 2\n";
  f.server("plan-1", "Allowed/A.md", text);
  f.server("plan-2", "Allowed/B.md", "Draft plan-2\n");
  f.disk.delete("Allowed/B.md"); f.pass(); f.personCloses("Allowed/B.md");
  f.mv("Allowed/A.md", "Allowed/B.md"); f.pass();
  f.disk.delete("Allowed/B.md"); f.pass();
  stillProtected(f, text, "plan-1");
});

test("N1a: the same, then the destination overwritten: the loss stays open", t => {
  const f = setup(t);
  const text = "Critical plan-1\nLine 2\n";
  f.server("plan-1", "Allowed/A.md", text);
  f.server("plan-2", "Allowed/B.md", "Draft plan-2\n");
  f.disk.delete("Allowed/B.md"); f.pass(); f.personCloses("Allowed/B.md");
  f.mv("Allowed/A.md", "Allowed/B.md"); f.pass();
  f.disk.set("Allowed/B.md", "Overwritten by Sync\n"); f.pass();
  stillProtected(f, text, "plan-1");
});

test("N1b: moved onto a path an editor rename left, then deleted there: the loss stays open", t => {
  const f = setup(t);
  const text = "Critical plan-1\n";
  f.server("plan-1", "Allowed/A.md", text);
  f.server("plan-2", "Allowed/B.md", "Note plan-2\n");
  f.journal.append({ path: "Allowed/C.md", fromPath: "Allowed/B.md", event: "rename", origin: "editor-save",
    bytes: Buffer.from("Note plan-2\n"), observedMs: start + 500_000 });
  f.mv("Allowed/B.md", "Allowed/C.md"); f.pass();
  f.mv("Allowed/A.md", "Allowed/B.md"); f.pass();
  f.disk.delete("Allowed/B.md"); f.pass();
  stillProtected(f, text, "plan-1");
});

test("N1c: away and back while another creation passed at its path, then deleted: the loss stays open", t => {
  const f = setup(t);
  const text = "Round trip plan-1\nLine 2\n";
  f.server("plan-1", "Allowed/A.md", text);
  f.mv("Allowed/A.md", "Other/B.md"); f.pass();
  f.server("plan-2", "Allowed/A.md", "Passing at A\n");
  f.disk.delete("Allowed/A.md"); f.pass(); f.personCloses("Allowed/A.md", "plan-2");
  f.mv("Other/B.md", "Allowed/A.md"); f.pass();
  f.disk.delete("Allowed/A.md"); f.pass();
  stillProtected(f, text, "plan-1");
});

test("N1d: moved onto the path of a deleted editor save, then its lines reordered: the loss stays open", t => {
  const f = setup(t);
  const text = "First line\nSecond line\n";
  f.server("plan-1", "Allowed/A.md", text);
  f.journal.append({ path: "Allowed/B.md", event: "create", origin: "editor-save", bytes: Buffer.from("Editor note B\n"), observedMs: start + 500_000 });
  f.pass(); f.personCloses("Allowed/B.md");
  f.mv("Allowed/A.md", "Allowed/B.md"); f.pass();
  f.disk.set("Allowed/B.md", "Second line\nFirst line\n"); f.pass();
  stillProtected(f, text, "plan-1");
});

test("N1e: two creations moved in turn to the same path, each deleted there: the later loss stays open", t => {
  const f = setup(t);
  const text = "Important plan-1\n";
  f.server("plan-1", "Allowed/B.md", text);
  f.server("plan-2", "Allowed/A.md", "Temporary plan-2\n");
  f.mv("Allowed/A.md", "Other/C.md"); f.pass();
  f.disk.delete("Other/C.md"); f.pass(); f.personCloses("Allowed/A.md", "plan-2");
  f.mv("Allowed/B.md", "Other/C.md"); f.pass();
  f.disk.delete("Other/C.md"); f.pass();
  stillProtected(f, text, "plan-1");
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
