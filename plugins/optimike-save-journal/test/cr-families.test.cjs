// Families CR2, CR3, CR4 and CR5 of the counter-review of 05/12 (head a74de00d), one test per case
// the correction must close. The CR1 family (earlier builds) needs the build of e7dc611e outside
// the repository: it lives with the counter-review's witnesses (correction-cr\temoins).
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { openJournal, DB_NAME } = require("../store.cjs");
const { openAlertReader } = require("../reader.cjs");
const { sha256, vaultIdFor } = require("../paths.cjs");

const start = Date.UTC(2026, 11, 1);

// The storage refuses the next write transaction with an error neither the limit nor the disk explains.
function failNextTransaction() {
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
// Every write transaction fails until restored: a real persistence failure of the journal.
function failTransactions() {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
    return exec.call(this, sql);
  };
  return () => { DatabaseSync.prototype.exec = exec; };
}

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-cr-"));
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  let clock = start;
  const opened = [];
  t.after(() => {
    for (const journal of opened) { try { journal.close(); } catch { /* closed */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const s = {
    vault, root,
    track: journal => { opened.push(journal); return journal; },
    tick: () => ++clock,
    advance: ms => { clock += ms; },
    open() {
      const journal = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => clock - start });
      opened.push(journal);
      return journal;
    },
    refuse(journal, name, content) {
      if (content != null) fs.writeFileSync(path.join(vault, name), content);
      const restore = failNextTransaction();
      try {
        assert.throws(() => journal.append({ path: name, event: "create", origin: "editor-save", observedMs: ++clock,
          bytes: Buffer.from(content) }), { code: "JOURNAL_CAPACITY" });
      } finally { restore(); }
    },
    handle(journal) {
      journal.resolveDisappearances(journal.openDisappearances().map(({ seq, triggerSeq }) => ({ seq, triggerSeq })), "ignored");
    },
    // Every file of the vault with its bytes: the recovery and a person's decision never change one.
    vaultState() {
      const out = {};
      const walk = dirName => {
        for (const entry of fs.readdirSync(dirName, { withFileTypes: true })) {
          const full = path.join(dirName, entry.name);
          const key = path.relative(vault, full).split(path.sep).join("/");
          if (entry.isDirectory()) { out[key + "/"] = "dir"; walk(full); } else out[key] = sha256(fs.readFileSync(full));
        }
      };
      walk(vault);
      return out;
    },
  };
  return s;
}

// ---------------------------------------------------------------- CR3: administrable recovery

test("CR3 family: one pass isolates each cause (absent, folder, non-Markdown, unreadable), attests the readable one, and leaves the vault as it was", t => {
  const s = setup(t);
  const journal = s.open();
  s.refuse(journal, "Absent.md", "a".repeat(60_000));
  s.refuse(journal, "Folder.md", "b".repeat(60_000));
  s.refuse(journal, "Locked.md", "c".repeat(60_000));
  s.refuse(journal, "Intact.md", "d".repeat(60_000));
  // A note renamed out of Markdown while the storage refuses the rename.
  fs.writeFileSync(path.join(s.vault, "Note.md"), "note\n");
  journal.append({ path: "Note.md", event: "create", origin: "editor-save", observedMs: s.tick(), bytes: Buffer.from("note\n") });
  fs.renameSync(path.join(s.vault, "Note.md"), path.join(s.vault, "Note.txt"));
  const restore = failNextTransaction();
  try {
    assert.throws(() => journal.append({ path: "Note.txt", fromPath: "Note.md", event: "rename", origin: "external",
      observedMs: s.tick(), bytes: null }), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  s.handle(journal);
  fs.rmSync(path.join(s.vault, "Absent.md"));
  // Locked.md changes on the disk too, so that the default reader (second pass) cannot attest it either.
  fs.writeFileSync(path.join(s.vault, "Locked.md"), "changed while locked\n");
  fs.rmSync(path.join(s.vault, "Folder.md"));
  fs.mkdirSync(path.join(s.vault, "Folder.md"));
  const before = s.vaultState();
  const readNote = name => {
    if (name === "Locked.md") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const file = path.join(s.vault, ...name.split("/"));
    try { return fs.readFileSync(file); } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  };
  let report;
  assert.doesNotThrow(() => { report = journal.recoverRefusals({ readNote }); }, "the pass finishes whatever one cause does");
  const outcome = name => report.find(item => item.path === name)?.outcome;
  assert.equal(outcome("Intact.md"), "attested", "a readable intact version is attested despite the others");
  for (const name of ["Absent.md", "Folder.md", "Locked.md", "Note.txt"]) {
    assert.equal(outcome(name), "unattested", name + " is reported, not left waiting");
  }
  // Each one is explicitly visible, with why the recovery could not attest it, and administrable.
  const active = journal.refusalCauses();
  assert.deepEqual(active.map(cause => cause.path).sort(), ["Absent.md", "Folder.md", "Locked.md", "Note.txt"]);
  for (const cause of active) {
    assert.equal(cause.attestation, "unattested", cause.path);
    assert.ok(typeof cause.attestationReason === "string" && cause.attestationReason, cause.path + " names its reason");
  }
  // The automatic pass (worker) runs the default reader: same result for a folder and a non-Markdown name.
  assert.doesNotThrow(() => journal.recoverRefusals());
  for (const cause of journal.refusalCauses()) {
    const lifted = journal.resolveRefusalCause(cause.id, "accepted-unattested");
    assert.equal(lifted.liftedBy, "person");
  }
  assert.deepEqual(journal.refusalCauses(), []);
  assert.equal(journal.capacityStatus().causes.refusedCapture, null);
  // History kept: every cause, lifted by its proof or by a person.
  const history = journal.refusalCauses({ history: true });
  assert.equal(history.length, 5);
  assert.deepEqual(history.filter(cause => cause.liftedBy === "proof").map(cause => cause.path), ["Intact.md"]);
  assert.deepEqual(s.vaultState(), before, "neither the recovery nor the decision wrote in the vault");
});

test("CR3 family: a persistence failure of the journal during the recovery or the decision is never a lift", t => {
  const s = setup(t);
  const journal = s.open();
  s.refuse(journal, "A.md", "a".repeat(60_000));
  s.refuse(journal, "B.md", "b".repeat(60_000));
  s.handle(journal);
  fs.writeFileSync(path.join(s.vault, "A.md"), "changed\n");
  fs.writeFileSync(path.join(s.vault, "B.md"), "changed too\n");
  const before = s.vaultState();
  // The journal fails the first write of the pass (A.md's) with an I/O error.
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") {
      DatabaseSync.prototype.exec = exec;
      throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
    }
    return exec.call(this, sql);
  };
  let restore = () => { DatabaseSync.prototype.exec = exec; };
  let thrown;
  try { journal.recoverRefusals(); } catch (error) { thrown = error; } finally { restore(); }
  assert.ok(thrown, "a pass whose results could not all be recorded says so");
  const byPath = name => journal.refusalCauses().find(cause => cause.path === name);
  assert.equal(byPath("A.md").attestation, null, "an attestation the journal could not record is not one");
  assert.equal(byPath("B.md").attestation, "unattested", "the failure of A.md does not stop B.md");
  assert.equal(journal.capacityStatus().saturated, true);
  // Recorded now; then the decision itself cannot be recorded.
  journal.recoverRefusals();
  const a = byPath("A.md");
  assert.equal(a.attestation, "unattested");
  restore = failTransactions();
  try {
    assert.throws(() => journal.resolveRefusalCause(a.id, "accepted-unattested"));
  } finally { restore(); }
  assert.equal(journal.refusalCauses().find(cause => cause.id === a.id)?.liftedAt, undefined, "an unrecorded decision lifts nothing");
  assert.equal(journal.capacityStatus().saturated, true);
  assert.deepEqual(s.vaultState(), before);
});

// ---------------------------------------------------------------- CR2: attestation of the current refusal

test("CR2 family: a new refusal invalidates the previous attestation; the recovery then finds the exact version", t => {
  const s = setup(t);
  const journal = s.open();
  const X = "x".repeat(60_000);
  s.refuse(journal, "A.md", X);
  fs.writeFileSync(path.join(s.vault, "A.md"), "changed\n");
  assert.equal(journal.recoverRefusals()[0].outcome, "unattested");
  s.refuse(journal, "A.md", X);
  const [cause] = journal.refusalCauses();
  assert.equal(cause.count, 2);
  assert.equal(cause.attestation, null, "the attestation belonged to the earlier refusal");
  assert.throws(() => journal.resolveRefusalCause(cause.id, "accepted-unattested"), /recovery/);
  assert.equal(journal.recoverRefusals()[0].outcome, "attested", "X is on the disk: the proof, not a person, lifts it");
  assert.equal(journal.refusalCauses({ history: true })[0].proof, "exact-version");
});

test("CR2 family: a decision taken from a stale display is refused, and checked when it is settled", t => {
  const s = setup(t);
  const journal = s.open();
  const X = "x".repeat(60_000);
  s.refuse(journal, "A.md", X);
  fs.writeFileSync(path.join(s.vault, "A.md"), "changed\n");
  journal.recoverRefusals();
  // What the person sees.
  const [shown] = journal.refusalCauses();
  const expected = { count: shown.count, refusedAt: shown.refusedAt, attestedAt: shown.attestedAt };
  // Meanwhile another connection (the server's, or the same extension after a restart) records a new
  // refusal of the same version, and the recovery finds it unattested again.
  const other = s.open();
  fs.writeFileSync(path.join(s.vault, "A.md"), X);
  s.refuse(other, "A.md", X);
  fs.writeFileSync(path.join(s.vault, "A.md"), "changed again\n");
  s.advance(1000);
  other.recoverRefusals();
  const [now] = journal.refusalCauses();
  assert.equal(now.attestation, "unattested");
  assert.notEqual(now.count, shown.count);
  assert.throws(() => journal.resolveRefusalCause(shown.id, "accepted-unattested", expected), /display|changed|stale/i,
    "the person decided on a refusal that is no longer the current one");
  assert.equal(journal.refusalCauses().length, 1, "still active");
  // A decision on what is shown now is taken.
  const current = journal.refusalCauses()[0];
  const lifted = journal.resolveRefusalCause(current.id, "accepted-unattested",
    { count: current.count, refusedAt: current.refusedAt, attestedAt: current.attestedAt });
  assert.equal(lifted.liftedBy, "person");
});

// ---------------------------------------------------------------- CR5: replay of an abandoned plan

test("CR5 family: an abandoned plan's replay is information, never an admission, saturated or not", t => {
  const s = setup(t);
  const journal = s.open();
  const bytes = Buffer.from("Agent note\n");
  const request = { planId: "plan-ab", vaultId: vaultIdFor(s.vault), path: "Agent.md", bytes, sha256: sha256(bytes) };
  journal.preparePublication({ ...request, observedMs: s.tick() });
  journal.abandonPublication({ planId: "plan-ab" });
  let answer;
  try { answer = journal.preparePublication({ ...request, observedMs: s.tick() }); } catch (error) { answer = { refused: error.code }; }
  assert.equal(answer.refused, "PLAN_ABANDONED", "not saturated: still no receipt for an abandoned plan");
  // The history stays readable: the plan and its abandonment.
  assert.ok(journal.preparedStatus("plan-ab").abandonedAt);
  // A plan kept and not abandoned keeps its exact replay under saturation (rule of 05/12).
  const keptBytes = Buffer.from("Kept note\n");
  const kept = { planId: "plan-kept", vaultId: vaultIdFor(s.vault), path: "Kept.md", bytes: keptBytes, sha256: sha256(keptBytes) };
  journal.preparePublication({ ...kept, observedMs: s.tick() });
  s.refuse(journal, "Big.md", "y".repeat(60_000));
  assert.equal(journal.capacityStatus().saturated, true);
  try { answer = journal.preparePublication({ ...request, observedMs: s.tick() }); } catch (error) { answer = { refused: error.code }; }
  assert.equal(answer.refused, "PLAN_ABANDONED");
  assert.equal(journal.preparePublication({ ...kept, observedMs: s.tick() }).planId, "plan-kept");
});

// ---------------------------------------------------------------- CR4: clock parity store / MCP reader

test("CR4 family: after a forward wall-clock jump the MCP reader never announces before the store", t => {
  const s = setup(t);
  let wall = start;
  let mono = 0;
  const journal = s.track(openJournal({ root: s.root, vault: s.vault, syncRoots: [], now: () => wall, monotonicNow: () => mono }));
  const bytes = Buffer.from("Agent note\n");
  journal.preparePublication({ planId: "plan-clock", vaultId: vaultIdFor(s.vault), path: "Agent.md", bytes, sha256: sha256(bytes), observedMs: wall });
  const read = () => {
    const reader = openAlertReader(journal.directory, { file: DB_NAME, now: () => wall });
    try { return reader.read(() => reader.publicationNotices("open")).map(notice => notice.planId); } finally { reader.close(); }
  };
  for (const [real, jump] of [[60_000, 20 * 60_000], [60_000, 60 * 60_000], [10 * 60_000, 3 * 60 * 60_000]]) {
    mono += real;
    wall += jump;
    const store = journal.publicationsToVerify().map(notice => notice.planId);
    assert.deepEqual(read(), store, "after " + real + " ms of real time and a jump of " + jump + " ms");
  }
  // Real time catches up: both announce it together.
  mono += 20 * 60_000;
  wall += 20 * 60_000;
  const store = journal.publicationsToVerify().map(notice => notice.planId);
  assert.deepEqual(store, ["plan-clock"]);
  assert.deepEqual(read(), store);
});

// ---------------------------------------------------------------- Label of a refused capture

test("label: a capture refused for an unexplained storage error says so, not that the journal is full", t => {
  const s = setup(t);
  const journal = s.open();
  s.refuse(journal, "A.md", "a".repeat(1000));
  const [finding] = journal.openDisappearances().filter(item => item.reasonCode === "journal-capacity");
  assert.equal(finding.refusalCause, "error");
  assert.doesNotMatch(finding.reason, /full|maxBytes|free disk/i);
  assert.match(finding.reason, /storage refused/i);
  assert.match(finding.reason, /controlled recovery/i);
});
