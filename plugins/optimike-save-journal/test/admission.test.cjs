// Admission exacte: before a server writes into a vault, the save journal keeps a real copy of the
// prepared bytes, bound to its request, and links it to the publication it later observes.
// Fails any call after which the journal lost an entry, a blob, an alert or a prepared version.
const { rebaseline } = require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { openJournal, DB_NAME } = require("../store.cjs");
const { openReader } = require("../reader.cjs");
const { sha256, vaultIdFor } = require("../paths.cjs");

const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const hex = data => sha256(Buffer.from(data));

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-admission-"));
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
    if (/^save-journal-admission-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const open = () => journal = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => clock - start });
  const reopen = () => { journal.close(); return open(); };
  const put = (j, content, options = {}) => j.append({ path: "Note.md", event: "create", origin: "external",
    observedMs: ++clock, bytes: content == null ? null : Buffer.from(content), ...options });
  const file = () => path.join(journal.directory, DB_NAME);
  const query = (sql, ...args) => {
    const db = new DatabaseSync(file(), { readOnly: true });
    try { return db.prepare(sql).all(...args).map(row => ({ ...row })); } finally { db.close(); }
  };
  const corrupt = (digest, bytes) => {
    const db = new DatabaseSync(file());
    try { assert.equal(db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(bytes, digest).changes, 1); }
    finally { db.close(); }
    rebaseline();
  };
  const restore = digest => {
    const reader = openReader(journal.directory);
    readers.push(reader);
    return reader.restore(digest);
  };
  return { open, reopen, put, query, corrupt, restore, vault, vaultId: vaultIdFor(vault),
    advance: ms => { clock += ms; }, now: () => clock };
}

// The interface a server calls before its first effect in the vault. The code at 37ebe2c9 has none:
// the only way it offers to keep bytes is the ordinary append, which these witnesses use there.
function conserve(journal, request, observedMs) {
  if (typeof journal.preparePublication === "function") return journal.preparePublication(request);
  return journal.append({ path: request.path, event: "create", origin: "local", observedMs,
    bytes: request.bytes, captureId: request.planId });
}

// S3a. A capture identity is bound to its request: reusing it for another path and other bytes is
// a conflict. No receipt, nothing written; the earlier capture keeps its receipt.
test("S3a: a captureId reused with another path and other bytes is refused, and nothing is written", t => {
  const s = setup(t);
  const journal = s.open();
  const first = s.put(journal, "First note\n", { path: "A.md", captureId: "plan-1:capture" });
  const entries = s.query("SELECT seq FROM entries");
  assert.throws(() => s.put(journal, "Other bytes\n", { path: "B.md", captureId: "plan-1:capture" }),
    error => error.code === "CAPTURE_CONFLICT", "a reused identity is a conflict, not the earlier receipt");
  assert.deepEqual(s.query("SELECT seq FROM entries"), entries, "no entry was written");
  assert.deepEqual(s.query("SELECT sha256 FROM blobs WHERE sha256 = ?", hex("Other bytes\n")), [], "the new bytes were not kept under a foreign receipt");
  assert.deepEqual(s.query("SELECT path FROM heads WHERE path = 'B.md'"), []);
  // Each part of the request is bound: the same path with other bytes, or other bytes alone.
  assert.throws(() => s.put(journal, "Other bytes\n", { path: "A.md", captureId: "plan-1:capture" }),
    error => error.code === "CAPTURE_CONFLICT");
  assert.throws(() => s.put(journal, "First note\n", { path: "B.md", captureId: "plan-1:capture" }),
    error => error.code === "CAPTURE_CONFLICT");
  assert.throws(() => s.put(journal, "First note\n", { path: "A.md", event: "modify", captureId: "plan-1:capture" }),
    error => error.code === "CAPTURE_CONFLICT");
  // The identical request still finds its own receipt.
  assert.deepEqual(s.put(journal, "First note\n", { path: "A.md", captureId: "plan-1:capture" }), first);
});

// S3b. Keeping the bytes of a creation that is not published yet must not invent a file event:
// no head moves, and a reconciliation that finds no file records no disappearance.
test("S3b: a kept creation that was never published leaves no head and no create → delete", t => {
  const s = setup(t);
  let journal = s.open();
  const bytes = Buffer.from("Prepared by the server\n");
  const request = { planId: "plan-2", vaultId: s.vaultId, path: "Prepared.md", bytes, sha256: sha256(bytes) };
  conserve(journal, request, s.now());
  assert.deepEqual(s.restore(sha256(bytes)), bytes, "the copy is real and readable");
  assert.equal(journal.knownHeadPaths().has("Prepared.md"), false, "keeping bytes does not move a head");
  journal = s.reopen();
  journal.reconcile("Prepared.md", null);
  assert.deepEqual(s.query("SELECT event FROM entries WHERE path = 'Prepared.md' ORDER BY seq"), [],
    "no create and no delete for a file that never existed");
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.deepEqual(journal.unconfirmedDeletions(), []);
});

// A replay must not hand back a receipt without rereading the copy it names.
test("replay over a corrupted copy: repaired from the identical bytes, with a lasting trace", t => {
  const s = setup(t);
  let journal = s.open();
  const content = "Decision: approved\n";
  const receipt = s.put(journal, content, { origin: "editor-save", path: "Kept.md", captureId: "session:1" });
  s.corrupt(receipt.sha256, Buffer.from("Decision: rejected\n"));
  journal = s.reopen();
  assert.deepEqual(s.put(journal, content, { origin: "editor-save", path: "Kept.md", captureId: "session:1" }), receipt,
    "the same receipt, once its copy is whole again");
  assert.deepEqual(s.restore(receipt.sha256), Buffer.from(content), "the copy was reread and repaired");
  const [alert, ...others] = journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity");
  assert.deepEqual(others, []);
  assert.equal(alert.seq, receipt.seq);
  assert.equal(alert.repairedSeq, receipt.seq, "the repair is traced");
  journal = s.reopen();
  assert.equal(journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity").length, 1, "the trace lasts");
});

test("replay over a corrupted copy without bytes to repair it: refused, with an alert", t => {
  const s = setup(t);
  let journal = s.open();
  const content = "Only copy\n";
  const created = s.put(journal, content, { path: "Gone.md" });
  const deletion = { path: "Gone.md", event: "delete", captureId: "session:delete" };
  const removed = s.put(journal, null, deletion);
  assert.equal(removed.contentSource, "last-journaled");
  s.corrupt(created.sha256, Buffer.from("Only cop!\n"));
  journal = s.reopen();
  assert.throws(() => s.put(journal, null, deletion), /SHA-256|integrity/i,
    "no historical receipt for bytes the journal cannot give back");
  assert.deepEqual(journal.openDisappearances().filter(f => f.reasonCode === "blob-integrity").map(f => f.seq), [created.seq]);
});

// T3-1 for a prepared version: the plan identity is bound to its vault, path and digest.
function plan(s, planId, content, extra = {}) {
  const bytes = Buffer.from(content);
  return { planId, vaultId: s.vaultId, path: "Prepared.md", bytes, sha256: sha256(bytes), observedMs: s.now(), ...extra };
}

test("T3-1: a plan reused with another path, other bytes or another vault is a conflict; nothing is kept", t => {
  const s = setup(t);
  const journal = s.open();
  const receipt = journal.preparePublication(plan(s, "plan-A", "Sealed bytes\n"));
  const tables = () => ({ rows: s.query("SELECT planId, path, sha256 FROM prepared_versions"),
    blobs: s.query("SELECT sha256 FROM blobs ORDER BY sha256"), entries: s.query("SELECT seq FROM entries") });
  const before = tables();
  for (const change of [{ path: "Other.md" }, plan(s, "plan-A", "Other bytes\n"), { vaultId: "another-vault" },
    { ...plan(s, "plan-A", "Other bytes\n"), path: "Other.md" }]) {
    assert.throws(() => journal.preparePublication({ ...plan(s, "plan-A", "Sealed bytes\n"), ...change }),
      error => error.code === "CAPTURE_CONFLICT");
    assert.deepEqual(tables(), before, "no receipt and nothing written");
  }
  // A new plan whose bytes do not match its own digest keeps nothing.
  assert.throws(() => journal.preparePublication({ ...plan(s, "plan-B", "Sealed bytes\n"), bytes: Buffer.from("Altered\n") }),
    error => error.code === "PREPARED_BYTES_MISMATCH");
  assert.deepEqual(tables(), before);
  assert.equal(journal.preparedStatus("plan-B"), null);
  assert.deepEqual(journal.preparePublication(plan(s, "plan-A", "Sealed bytes\n")), receipt, "the identical request finds its receipt");
});

test("T3-1: an identical replay over a corrupted prepared copy repairs it from intact bytes, traced", t => {
  const s = setup(t);
  let journal = s.open();
  const request = plan(s, "plan-C", "Sealed bytes\n");
  const receipt = journal.preparePublication(request);
  s.corrupt(receipt.sha256, Buffer.from("Sealed bytez\n"));
  journal = s.reopen();
  assert.equal(journal.preparedStatus("plan-C").copy, "failed", "the status rereads the copy");
  assert.deepEqual(journal.preparePublication(request), receipt);
  assert.deepEqual(s.restore(receipt.sha256), request.bytes);
  journal = s.reopen();
  const status = journal.preparedStatus("plan-C");
  assert.equal(status.copy, "intact");
  assert.equal(status.integrity.repairs, 1, "the repair is traced with the version");
  assert.equal(typeof status.integrity.repairMs, "number");
});

test("T3-1: a replay over a corrupted prepared copy without intact bytes is refused, and the failure is traced", t => {
  const s = setup(t);
  let journal = s.open();
  const request = plan(s, "plan-D", "Sealed bytes\n");
  const receipt = journal.preparePublication(request);
  s.corrupt(receipt.sha256, Buffer.from("Sealed bytez\n"));
  journal = s.reopen();
  assert.throws(() => journal.preparePublication({ ...request, bytes: Buffer.from("Sealed bytez\n") }), /SHA-256/,
    "no receipt for a copy the journal cannot give back");
  journal = s.reopen();
  const status = journal.preparedStatus("plan-D");
  assert.equal(status.copy, "failed");
  assert.equal(status.integrity.failures, 1, "the failed reread stays recorded");
  // The same plan with its sealed bytes still repairs it.
  assert.deepEqual(journal.preparePublication(request), receipt);
  assert.equal(journal.preparedStatus("plan-D").copy, "intact");
});

// T3-2: the five states. Each is read back after the journal is closed and opened again.
const eventsAt = (s, name) => s.query("SELECT seq, event FROM entries WHERE path = ? ORDER BY seq", name);

test("state 1: before durable keeping, no row and no effect is allowed", t => {
  const s = setup(t);
  let journal = openJournal({ root: path.join(s.vault, "..", "local"), vault: s.vault, syncRoots: [],
    settings: { retentionDays: 30, maxBytes: 192 * 1024, actorId: "server" }, now: s.now, monotonicNow: () => s.now() - start });
  const large = plan(s, "plan-1", "Line of a large note.\n".repeat(20_000));
  assert.throws(() => journal.preparePublication(large), error => error.code === "JOURNAL_CAPACITY");
  journal.close();
  journal = s.open();
  assert.equal(journal.preparedStatus("plan-1"), null);
  assert.throws(() => journal.confirmPublication({ planId: "plan-1", bytes: null }), error => error.code === "PREPARED_UNKNOWN");
  assert.deepEqual(s.query("SELECT sha256 FROM blobs WHERE sha256 = ?", large.sha256), []);
});

test("state 2: kept, never published: no head, no event, no disappearance, even after reconciliation", t => {
  const s = setup(t);
  let journal = s.open();
  const request = plan(s, "plan-2", "Sealed bytes\n");
  journal.preparePublication(request);
  journal = s.reopen();
  journal.reconcile("Prepared.md", null);
  assert.equal(journal.confirmPublication({ planId: "plan-2", bytes: null }).state, "prepared");
  journal = s.reopen();
  assert.equal(journal.preparedStatus("plan-2").state, "prepared");
  assert.deepEqual(eventsAt(s, "Prepared.md"), []);
  assert.equal(journal.knownHeadPaths().has("Prepared.md"), false);
  assert.deepEqual(journal.checkDisappearances(), []);
  assert.deepEqual(journal.unconfirmedDeletions(), []);
  assert.deepEqual(s.restore(request.sha256), request.bytes, "the copy is kept");
});

test("state 3: publication attempted, proof incomplete: the same plan is reconciled, never a second publication", t => {
  const s = setup(t);
  let journal = s.open();
  const request = plan(s, "plan-3", "Sealed bytes\n");
  const receipt = journal.preparePublication(request);
  // The server crashed during its attempt: whether the file exists is not known to the journal.
  journal = s.reopen();
  // The retry comes later, after other notes were journaled: it still finds the first intention.
  s.put(journal, "Unrelated\n", { path: "Elsewhere.md" });
  s.advance(60_000);
  assert.deepEqual(journal.preparePublication({ ...request, observedMs: s.now() }), receipt, "a replay finds the same intention");
  assert.equal(s.query("SELECT count(*) AS n FROM prepared_versions")[0].n, 1);
  assert.equal(journal.confirmPublication({ planId: "plan-3" }).state, "prepared", "unread vault: nothing is invented");
  assert.deepEqual(eventsAt(s, "Prepared.md"), []);
  // Reading the vault settles it: the file is there with the sealed bytes.
  const status = journal.confirmPublication({ planId: "plan-3", bytes: request.bytes });
  assert.equal(status.state, "published");
  assert.deepEqual(eventsAt(s, "Prepared.md").map(row => row.event), ["create"]);
  journal = s.reopen();
  assert.deepEqual(journal.confirmPublication({ planId: "plan-3", bytes: request.bytes }), status);
  assert.deepEqual(eventsAt(s, "Prepared.md").map(row => row.event), ["create"], "one creation, once");
});

test("state 4: file created, follow-up not confirmed: the observed creation is linked explicitly", t => {
  const s = setup(t);
  let journal = s.open();
  const request = plan(s, "plan-4", "Sealed bytes\n");
  journal.preparePublication(request);
  // The watcher observed the creation, then the process stopped before the link was recorded.
  const observed = s.put(journal, "Sealed bytes\n", { path: "Prepared.md" });
  journal = s.reopen();
  assert.equal(journal.preparedStatus("plan-4").state, "observed");
  const status = journal.confirmPublication({ planId: "plan-4" });
  assert.equal(status.state, "published");
  assert.equal(status.publishedSeq, observed.seq, "linked to the event the journal observed");
  // A creation of other bytes first is not this plan's publication.
  journal.preparePublication({ ...plan(s, "plan-4b", "Other sealed\n"), path: "Second.md" });
  s.put(journal, "Written by Sync\n", { path: "Second.md" });
  journal = s.reopen();
  assert.equal(journal.confirmPublication({ planId: "plan-4b", bytes: Buffer.from("Other sealed\n") }).state, "diverged");
  assert.deepEqual(eventsAt(s, "Second.md").map(row => row.event), ["create"]);
});

test("state 5: publication and follow-up attested; later Sync observations stay separate", t => {
  const s = setup(t);
  let journal = s.open();
  const request = plan(s, "plan-5", "Sealed bytes\n");
  journal.preparePublication(request);
  const published = journal.confirmPublication({ planId: "plan-5", bytes: request.bytes });
  assert.equal(published.state, "published");
  const [created] = eventsAt(s, "Prepared.md");
  assert.equal(created.event, "create");
  assert.equal(published.publishedSeq, created.seq);
  assert.equal(s.query("SELECT sha256 FROM heads WHERE path = 'Prepared.md'")[0].sha256, request.sha256, "the version is the known origin");
  const later = s.put(journal, "Sealed bytes\nEdited elsewhere\n", { path: "Prepared.md", event: "modify" });
  journal = s.reopen();
  assert.deepEqual(journal.preparedStatus("plan-5"), published, "a later observation does not change the attested fact");
  assert.deepEqual(journal.confirmPublication({ planId: "plan-5", bytes: Buffer.from("Sealed bytes\nEdited elsewhere\n") }), published);
  assert.deepEqual(eventsAt(s, "Prepared.md").map(row => row.seq), [created.seq, later.seq]);
});

// T3-3: the plan journal purges terminal operations after 30 days. The relation lives in R3.
test("T3-3: after the plan journal forgot the operation, the version still names its plan and publication", t => {
  const s = setup(t);
  let journal = s.open();
  const planJournal = new Map([["plan-6", { state: "terminal", path: "Prepared.md" }]]);
  const request = plan(s, "plan-6", "Sealed bytes\n");
  journal.preparePublication(request);
  const { publishedSeq } = journal.confirmPublication({ planId: "plan-6", bytes: request.bytes });
  s.advance(31 * DAY);
  planJournal.delete("plan-6");
  journal.prune();
  journal = s.reopen();
  assert.equal(planJournal.size, 0);
  const relation = journal.publicationOf(publishedSeq);
  assert.equal(relation.planId, "plan-6");
  assert.equal(relation.sha256, request.sha256);
  assert.equal(relation.state, "published");
  assert.deepEqual(s.restore(relation.sha256), request.bytes);
  assert.deepEqual(s.query("SELECT planId, path, sha256, publishedSeq FROM prepared_versions"),
    [{ planId: "plan-6", path: "Prepared.md", sha256: request.sha256, publishedSeq }], "readable from the file alone");
});

// Outside this experiment's scope (skipIfSame and gapOnly are treated elsewhere): a deduplicated
// capture returns before rereading the copy, so intact identical bytes are dropped while the
// stored copy stays corrupted. Kept as a witness only.
for (const flag of ["skipIfSame", "gapOnly"]) {
  test(`out of scope: a ${flag} capture identical to a corrupted head repairs it`, { todo: "branche dédupliquée traitée ailleurs" }, t => {
    const s = setup(t);
    let journal = s.open();
    const kept = s.put(journal, "Kept\n");
    s.corrupt(kept.sha256, Buffer.from("Kep!\n"));
    journal = s.reopen();
    s.put(journal, "Kept\n", { event: "modify", [flag]: true });
    assert.deepEqual(s.restore(kept.sha256), Buffer.from("Kept\n"));
  });
}

// A preparation refused for capacity is a refused agent write: the journal keeps its cause, before
// and after a restart, until there is room for it. Earlier: JOURNAL_CAPACITY, then saturated false
// with every cause null, so the journal reported agent writes as accepted right after refusing one.
test("a preparation refused for capacity keeps the journal saturated until there is room for it", t => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-admission-"));
  const vault = path.join(dir, "vault");
  fs.mkdirSync(vault);
  let clock = start;
  const open = pages => openJournal({ root: path.join(dir, "local"), vault, syncRoots: [], now: () => clock,
    monotonicNow: () => clock - start, settings: { retentionDays: 30, maxBytes: pages * 4096 } });
  let journal = open(48);
  t.after(() => { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const used = () => {
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME), { readOnly: true });
    try { return db.prepare("PRAGMA page_count").get().page_count - db.prepare("PRAGMA freelist_count").get().freelist_count; }
    finally { db.close(); }
  };
  for (let k = 0; used() < 40; k++) {
    journal.append({ path: `Pad-${k}.md`, event: "create", origin: "external", observedMs: ++clock, bytes: Buffer.alloc(3000, 1 + k) });
  }
  assert.equal(journal.capacityStatus().saturated, false);
  assert.throws(() => journal.preparePublication({ planId: "plan-big", path: "Big.md", bytes: Buffer.alloc(80_000, 7), observedMs: ++clock }),
    { code: "JOURNAL_CAPACITY" });
  assert.equal(journal.capacityStatus().saturated, true, "a refused agent write is not followed by an accepted state");
  assert.equal(journal.capacityStatus().causes.refusedCapture, "limit");
  assert.equal(journal.capacityStatus().causes.openRefusals, 0, "no refusal alert: nothing a person saved was lost");
  journal.close();
  journal = open(48);
  assert.equal(journal.capacityStatus().causes.refusedCapture, "limit", "the restart keeps the cause");
  journal.close();
  journal = open(120);
  assert.equal(journal.capacityStatus().saturated, false, "a limit with room for it ends it");
  assert.equal(journal.preparePublication({ planId: "plan-big", path: "Big.md", bytes: Buffer.alloc(80_000, 7), observedMs: ++clock }).planId, "plan-big");
});

// Relecture des correctifs de 06:00 (A1, B). An error the limit and the disk do not explain is
// injected once at the start of the preparation's transaction.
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

// A1: a successful preparation never went through accepted(), so the 'error' cause of a refused one
// lasted the whole session, and the extension kept refusing agent writes.
// Règles du 05/12, revised from Mike's contract (rule 2: a saturated journal admits no new plan; rule 1:
// the cause ends on a proof tied to what was refused). Earlier title: « an unexplained refusal of a
// preparation ends once a version as large is kept ». Earlier expectation, after the refusal:
// « journal.preparePublication(request); assert.equal(journal.capacityStatus().saturated, false, "the
// version kept now ends it"); ». A new preparation is now refused while the journal is saturated, so
// the exit is the controlled recovery of this plan's exact bytes, which gives no receipt.
test("an unexplained refusal of a preparation ends once the recovery keeps that plan's exact bytes", t => {
  const s = setup(t);
  const journal = s.open();
  const request = { ...plan(s, "plan-large", "x".repeat(60_000)), path: "Large.md" };
  const restore = failNextTransaction();
  try {
    assert.throws(() => journal.preparePublication(request), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
  s.put(journal, "Small\n", { path: "Small.md", origin: "editor-save" });
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "a smaller capture does not end it");
  assert.throws(() => journal.preparePublication(request), { code: "JOURNAL_SATURATED" },
    "a saturated journal admits no new plan, this one included");
  assert.equal(journal.preparedStatus("plan-large"), null, "no receipt");
  journal.recoverRefusals({ planBytes: planId => planId === "plan-large" ? request.bytes : null });
  assert.equal(journal.capacityStatus().saturated, false, "the plan's exact bytes, kept by the recovery, end it");
  assert.equal(journal.preparedStatus("plan-large"), null, "and still no receipt: the plan ends not admitted");
});

// A2 (arbitrage, refus par défaut): a capture refused for a storage error the limit and the disk do
// not explain stopped saturating the journal after a restart, once its alert was handled, so agent
// writes resumed while the guarantee was unknown. The cause now lasts until the refused version is
// recorded, across restarts.
// Règles du 05/12 (rule 1), revised from Mike's contract. Earlier title: « an unexplained storage refusal
// lasts across a restart until a capture as large is recorded ». Earlier expectation: « s.put(journal,
// "y".repeat(60_000), { path: "Large.md", origin: "editor-save" }); assert.equal(
// journal.capacityStatus().saturated, false, "a capture as large ends it"); ». Another version of the
// note, as large, is no proof; the refused version itself is.
test("an unexplained storage refusal lasts across a restart until the refused version is recorded", t => {
  const s = setup(t);
  let journal = s.open();
  const restore = failNextTransaction();
  try {
    assert.throws(() => s.put(journal, "x".repeat(60_000), { path: "Large.md", origin: "editor-save" }), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
  for (const { seq, triggerSeq } of journal.openDisappearances()) journal.resolveDisappearance(seq, triggerSeq, "ignored");
  journal = s.reopen();
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "the restart keeps the cause");
  assert.equal(journal.capacityStatus().saturated, true, "agent writes stay refused while the guarantee is unknown");
  s.put(journal, "Small\n", { path: "Small.md", origin: "editor-save" });
  journal = s.reopen();
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "a smaller capture does not end it, before or after a restart");
  s.put(journal, "y".repeat(60_000), { path: "Large.md", origin: "editor-save" });
  assert.equal(journal.capacityStatus().saturated, true, "another version of the note, as large, is no proof");
  s.put(journal, "x".repeat(60_000), { path: "Large.md", origin: "editor-save" });
  assert.equal(journal.capacityStatus().saturated, false, "the refused version, recorded, ends it");
  journal = s.reopen();
  assert.equal(journal.capacityStatus().saturated, false, "and it stays ended after a restart");
});

test("an abandonment refused by the storage keeps its unexplained cause across a restart", t => {
  const s = setup(t);
  let journal = s.open();
  journal.preparePublication(plan(s, "plan-abandoned", "Sealed bytes\n"));
  const restore = failNextTransaction();
  try {
    assert.throws(() => journal.abandonPublication({ planId: "plan-abandoned" }), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
  journal = s.reopen();
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "the restart keeps the cause");
  assert.equal(journal.capacityStatus().saturated, true, "agent writes stay refused while the guarantee is unknown");
  s.put(journal, "Recorded\n", { path: "Other.md", origin: "editor-save" });
  // Contre-revue du 05/12 (B2). Earlier expectation: « a recorded capture ends it ». The cause of a
  // refused settlement now lasts until that plan is settled.
  assert.equal(journal.capacityStatus().saturated, true, "an unrelated recorded capture does not end it");
  journal.abandonPublication({ planId: "plan-abandoned" });
  assert.equal(journal.capacityStatus().saturated, false, "the abandonment recorded ends it");
});

// Contre-revue du 05/12 (B1, B2, B3). Witnesses T1, T1b, T2, T4: an unexplained storage error lasts
// until bytes as large are written, and a saturated journal gives no receipt to a new plan.
function refuseLarge(s, journal) {
  const restore = failNextTransaction();
  try {
    assert.throws(() => s.put(journal, "y".repeat(60_000), { path: "Big.md", origin: "editor-save" }), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
}

test("T1: deleting a large note writes no bytes and does not end an unexplained storage error", t => {
  const s = setup(t);
  const journal = s.open();
  s.put(journal, "x".repeat(60_000), { path: "Large.md", origin: "editor-save" });
  refuseLarge(s, journal);
  s.put(journal, null, { path: "Large.md", event: "delete", origin: "external" });
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error",
    "a deletion writes no bytes: it does not show that the storage takes 60 000 bytes");
});

test("T1b: a copy whose bytes are already stored does not end an unexplained storage error", t => {
  const s = setup(t);
  const journal = s.open();
  s.put(journal, "x".repeat(60_000), { path: "Large.md", origin: "editor-save" });
  refuseLarge(s, journal);
  s.put(journal, "x".repeat(60_000), { path: "Copie.md", origin: "external" });
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error",
    "an entry without new stored bytes does not show that the storage takes 60 000 bytes");
});

test("T2: a small unrelated capture does not end the cause of a refused abandonment", t => {
  const s = setup(t);
  const journal = s.open();
  journal.preparePublication(plan(s, "plan-a", "Sealed bytes\n"));
  const restore = failNextTransaction();
  try { assert.throws(() => journal.abandonPublication({ planId: "plan-a" }), { code: "JOURNAL_CAPACITY" }); }
  finally { restore(); }
  assert.equal(journal.capacityStatus().saturated, true);
  s.put(journal, "a\n", { path: "Autre.md", origin: "editor-save" });
  assert.equal(journal.capacityStatus().saturated, true, "a 2-byte capture unrelated to the plan does not end it");
});

// B3 at the store level (règles du 05/12, rule 2): preparePublication refuses a new plan while the
// journal is saturated, in its own write transaction. The two witnesses this contradicted were revised
// from the contract (A1 above, and « wait: a check waiting on another note does not keep a stopped
// check's saturation »); the server's earlier read stays as a quick answer only.
test("T4: a journal saturated by an unexplained storage error refuses to prepare a new publication", t => {
  const s = setup(t);
  let journal = s.open();
  refuseLarge(s, journal);
  // A fresh connection, as the server's trial opens one for each call.
  journal = s.reopen();
  assert.equal(journal.capacityStatus().saturated, true, "the cause is shared");
  assert.throws(() => journal.preparePublication(plan(s, "plan-sat", "Small note\n")),
    "a saturated journal gives no receipt: no agent write may start");
});

// Règles du 05/12 (contrat de Mike). Rule 1: an unexplained storage error ('error') ends only on a
// proof tied to what was refused (the exact version, the exact plan bytes, the plan settled), or on
// an explicit decision of a person once a controlled recovery could not attest it. Rule 2: a
// saturated journal admits no new publication; replays, settlements, recovery and handling remain.
const LARGE_A = "a".repeat(60_000);
function refuseNote(s, journal, name, content) {
  fs.mkdirSync(path.dirname(path.join(s.vault, name)), { recursive: true });
  fs.writeFileSync(path.join(s.vault, name), content);
  const restore = failNextTransaction();
  try {
    assert.throws(() => s.put(journal, content, { path: name, origin: "editor-save" }), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
}
const handleRefusals = journal => journal.resolveDisappearances(journal.openDisappearances()
  .filter(f => f.reasonCode === "journal-capacity").map(({ seq, triggerSeq }) => ({ seq, triggerSeq })), "ignored");
const latestAt = (s, name) => s.query("SELECT sha256 FROM entries WHERE path = ? ORDER BY seq DESC LIMIT 1", name)[0]?.sha256;

test("W1: an unrelated capture writing as many new bytes does not end an unexplained refusal of another note", t => {
  const s = setup(t);
  let journal = s.open();
  refuseNote(s, journal, "A.md", LARGE_A);
  handleRefusals(journal);
  s.put(journal, "b".repeat(70_000), { path: "B.md", origin: "editor-save" });
  assert.equal(latestAt(s, "B.md"), hex("b".repeat(70_000)), "the unrelated capture is recorded");
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "a capture of another note proves nothing about A");
  assert.equal(journal.capacityStatus().saturated, true, "the suspension stays");
  journal = s.reopen();
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "and after a restart");
});

test("W2: the controlled recovery records the exact refused version and ends its cause; the alert stays apart", t => {
  const s = setup(t);
  let journal = s.open();
  refuseNote(s, journal, "A.md", LARGE_A);
  const before = fs.readFileSync(path.join(s.vault, "A.md"));
  const report = journal.recoverRefusals();
  assert.deepEqual(report.map(({ kind, path: name, outcome }) => ({ kind, path: name, outcome })),
    [{ kind: "capture", path: "A.md", outcome: "attested" }]);
  assert.deepEqual(fs.readFileSync(path.join(s.vault, "A.md")), before, "the vault file is read, never changed");
  assert.equal(latestAt(s, "A.md"), hex(LARGE_A), "the exact refused version is now recorded");
  assert.equal(journal.capacityStatus().causes.refusedCapture, null, "the proof ends the cause");
  assert.equal(journal.capacityStatus().causes.openRefusals, 1, "ending the cause does not handle the refusal alert");
  assert.equal(journal.capacityStatus().saturated, true, "the open alert still saturates until a person handles it");
  handleRefusals(journal);
  assert.equal(journal.capacityStatus().saturated, false);
  journal = s.reopen();
  const [cause] = journal.refusalCauses({ history: true });
  assert.equal(cause.path, "A.md");
  assert.equal(cause.sha256, hex(LARGE_A));
  assert.equal(cause.size, 60_000);
  assert.equal(cause.liftedBy, "proof");
  assert.equal(cause.proof, "exact-version");
  assert.deepEqual(journal.refusalCauses(), [], "no cause is active");
});

test("W3: a note changed before the recovery keeps its refusal unattested until a person decides; all of it survives a restart", t => {
  const s = setup(t);
  let journal = s.open();
  refuseNote(s, journal, "A.md", LARGE_A);
  const changed = "c".repeat(60_000);
  fs.writeFileSync(path.join(s.vault, "A.md"), changed);
  const [outcome] = journal.recoverRefusals();
  assert.equal(outcome.outcome, "unattested");
  assert.equal(latestAt(s, "A.md"), hex(changed), "the current version is captured, so the path is protected again");
  handleRefusals(journal);
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "the refused version stays unattested");
  assert.equal(journal.capacityStatus().saturated, true, "the suspension stays");
  journal = s.reopen();
  const [cause] = journal.refusalCauses();
  assert.equal(cause.attestation, "unattested");
  assert.equal(cause.currentSha256, hex(changed));
  assert.equal(journal.capacityStatus().saturated, true, "a restart keeps it");
  const lifted = journal.resolveRefusalCause(cause.id, "accepted-unattested");
  assert.equal(lifted.liftedBy, "person");
  assert.equal(journal.capacityStatus().causes.refusedCapture, null, "an explicit decision of a person ends it");
  assert.equal(journal.capacityStatus().saturated, false);
  journal = s.reopen();
  const [history] = journal.refusalCauses({ history: true });
  assert.equal(history.liftedBy, "person");
  assert.equal(history.proof, "unattested", "the history says the refused version was never attested");
  assert.equal(history.resolution, "accepted-unattested");
  assert.equal(journal.capacityStatus().saturated, false, "the decision survives a restart");
});

test("W4: an unexplained refusal of a preparation ends only by the recovery of that plan's exact bytes, with no receipt", t => {
  const s = setup(t);
  let journal = s.open();
  const request = { ...plan(s, "plan-w", "w".repeat(60_000)), path: "W.md" };
  const restore = failNextTransaction();
  try { assert.throws(() => journal.preparePublication(request), { code: "JOURNAL_CAPACITY" }); }
  finally { restore(); }
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
  s.put(journal, "b".repeat(70_000), { path: "B.md", origin: "editor-save" });
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "an unrelated capture does not end it");
  assert.throws(() => journal.preparePublication({ ...plan(s, "plan-v", "v".repeat(70_000)), path: "V.md" }),
    "another preparation is refused, so it cannot end it either");
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
  const wrong = journal.recoverRefusals({ planBytes: () => Buffer.from("w".repeat(59_999) + "x") });
  assert.equal(wrong[0].outcome, "unattested", "bytes of another digest attest nothing");
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
  journal = s.reopen();
  const [outcome] = journal.recoverRefusals({ planBytes: planId => planId === "plan-w" ? request.bytes : null });
  assert.equal(outcome.outcome, "attested");
  assert.equal(journal.capacityStatus().causes.refusedCapture, null, "the plan's exact bytes, kept, end it");
  assert.equal(journal.capacityStatus().saturated, false);
  assert.equal(journal.preparedStatus("plan-w"), null, "no receipt: the plan ends not admitted");
  assert.deepEqual(s.restore(request.sha256), request.bytes, "its bytes are kept");
  const [history] = journal.refusalCauses({ history: true });
  assert.equal(history.planId, "plan-w");
  assert.equal(history.proof, "plan-bytes");
});

test("W5: a lift by proof becomes durable only with the kept copy read back intact in the same transaction", t => {
  const s = setup(t);
  let journal = s.open();
  const request = { ...plan(s, "plan-k", "k".repeat(60_000)), path: "K.md" };
  const restore = failNextTransaction();
  try { assert.throws(() => journal.preparePublication(request), { code: "JOURNAL_CAPACITY" }); }
  finally { restore(); }
  s.put(journal, "b".repeat(70_000), { path: "B.md", origin: "editor-save" });
  journal = s.reopen();
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
  // A write that does not keep the bytes it was given: the copy of the plan is altered as it is inserted.
  const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
  try {
    db.exec(`CREATE TRIGGER alter_copy AFTER INSERT ON blobs WHEN NEW.sha256 = '${request.sha256}'
      BEGIN UPDATE blobs SET bytes = zeroblob(length(NEW.bytes)) WHERE sha256 = NEW.sha256; END`);
  } finally { db.close(); }
  rebaseline();
  assert.throws(() => journal.recoverRefusals({ planBytes: planId => planId === "plan-k" ? request.bytes : null }),
    /could not be recorded/, "an altered copy attests nothing and the pass says so");
  rebaseline();
  journal = s.reopen();
  const [cause] = journal.refusalCauses({ history: true });
  assert.equal(cause.planId, "plan-k");
  assert.equal(cause.liftedAt, undefined, "no durable lift by proof without a verified copy, even after a restart");
  assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "the refusal stays active");
});

// W5 widened: what happens to the kept copy, or to the cause, after the first transaction commits and before the lift.
// The trigger stands for another connection acting between the two transactions: the second one must see it and lift nothing.
for (const [name, body, why] of [
  ["the kept copy disappears", "DELETE FROM blobs WHERE sha256 = NEW.sha256;", "a copy that is no longer there attests nothing"],
  ["the cause's path changes", "UPDATE refusal_causes SET path = 'Other.md' WHERE planId = 'plan-k';", "the cause examined is no longer the same"],
  ["the cause's size changes", "UPDATE refusal_causes SET size = size + 1 WHERE planId = 'plan-k';", "the cause examined is no longer the same"],
]) {
  test(`W5: when ${name} between the copy and the lift, the refusal stays active, never lifted`, t => {
    const s = setup(t);
    let journal = s.open();
    const request = { ...plan(s, "plan-k", "k".repeat(60_000)), path: "K.md" };
    const restore = failNextTransaction();
    try { assert.throws(() => journal.preparePublication(request), { code: "JOURNAL_CAPACITY" }); }
    finally { restore(); }
    journal = s.reopen();
    assert.equal(journal.capacityStatus().causes.refusedCapture, "error");
    const db = new DatabaseSync(path.join(journal.directory, DB_NAME));
    try {
      db.exec(`CREATE TRIGGER between_transactions AFTER INSERT ON blobs WHEN NEW.sha256 = '${request.sha256}' BEGIN ${body} END`);
    } finally { db.close(); }
    rebaseline();
    assert.throws(() => journal.recoverRefusals({ planBytes: planId => planId === "plan-k" ? request.bytes : null }),
      { code: "RECOVERY_INCOMPLETE" }, why);
    rebaseline();
    journal = s.reopen();
    const causes = journal.refusalCauses({ history: true }).filter(cause => cause.planId === "plan-k");
    assert.equal(causes.length, 1);
    assert.equal(causes[0].liftedAt, undefined, "no lift by proof, even after a restart");
    assert.equal(causes[0].proof, undefined);
    assert.equal(journal.capacityStatus().causes.refusedCapture, "error", "the refusal stays active");
  });
}

test("W6: an exact replay of a kept plan is accepted while the journal is saturated; a new plan is not", t => {
  const s = setup(t);
  let journal = s.open();
  const request = plan(s, "plan-r", "Sealed bytes\n");
  const receipt = journal.preparePublication(request);
  refuseLarge(s, journal);
  journal = s.reopen();
  assert.throws(() => journal.preparePublication(plan(s, "plan-new", "Other note\n")), "no new admission");
  assert.equal(journal.preparedStatus("plan-new"), null);
  assert.deepEqual(journal.preparePublication(request), receipt, "the exact replay finds its receipt");
  assert.throws(() => journal.preparePublication({ ...request, path: "Other.md" }), { code: "CAPTURE_CONFLICT" });
  s.corrupt(receipt.sha256, Buffer.from("Sealed bytez\n"));
  journal = s.reopen();
  assert.deepEqual(journal.preparePublication(request), receipt, "the replay repairs the copy from intact bytes");
  assert.equal(journal.preparedStatus("plan-r").copy, "intact");
  assert.equal(journal.capacityStatus().saturated, true, "the replay ends nothing");
});

test("W7: a kept plan is confirmed or abandoned while the journal is saturated", t => {
  const s = setup(t);
  let journal = s.open();
  const confirmed = plan(s, "plan-c", "Confirmed bytes\n");
  journal.preparePublication(confirmed);
  journal.preparePublication({ ...plan(s, "plan-a", "Abandoned bytes\n"), path: "Abandoned.md" });
  refuseLarge(s, journal);
  journal = s.reopen();
  assert.throws(() => journal.preparePublication(plan(s, "plan-new", "Other note\n")), "no new admission");
  s.put(journal, "Confirmed bytes\n", { path: "Prepared.md" });
  assert.equal(journal.confirmPublication({ planId: "plan-c", bytes: confirmed.bytes }).state, "published");
  assert.ok(journal.abandonPublication({ planId: "plan-a" }).abandonedAt);
  assert.equal(journal.capacityStatus().saturated, true, "settling a plan ends no 'error' cause it did not cause");
});

test("W9: human saves are captured during a suspension; only new agent writes are refused", t => {
  const s = setup(t);
  let journal = s.open();
  refuseLarge(s, journal);
  journal = s.reopen();
  const saved = s.put(journal, "Human save\n", { path: "Human.md", origin: "editor-save" });
  assert.ok(saved.seq, "the editor save is captured");
  const external = s.put(journal, "Sync brought this\n", { path: "Synced.md" });
  assert.ok(external.seq, "an external change is captured");
  assert.throws(() => journal.preparePublication(plan(s, "plan-agent", "Agent note\n")), "an agent write is refused");
  assert.equal(journal.preparedStatus("plan-agent"), null);
  assert.equal(journal.capacityStatus().saturated, true);
});

// B: a replay of a plan already kept was reported as « not kept », and saturated the journal.
test("a replay of a kept plan refused by the storage says the version is kept and refuses nothing", t => {
  const s = setup(t);
  const journal = s.open();
  const request = plan(s, "plan-kept", "Sealed bytes\n");
  const receipt = journal.preparePublication(request);
  const restore = failNextTransaction();
  try {
    assert.throws(() => journal.preparePublication(request),
      error => error.code === "JOURNAL_CAPACITY" && /is kept/.test(error.message));
  } finally { restore(); }
  assert.equal(journal.capacityStatus().saturated, false);
  assert.deepEqual(journal.preparePublication(request), receipt);
});

// C (relecture des correctifs de 06:00): refused by the storage, a replay of a capture already
// recorded opened a refusal alert for a version that is in the journal.
test("a replay of a recorded capture refused by the storage opens no refusal alert", t => {
  const s = setup(t);
  const journal = s.open();
  const receipt = s.put(journal, "Saved\n", { origin: "editor-save", path: "Saved.md", captureId: "cap-1" });
  const restore = failNextTransaction();
  try {
    assert.throws(() => s.put(journal, "Saved\n", { origin: "editor-save", path: "Saved.md", captureId: "cap-1" }),
      error => error.code === "JOURNAL_CAPACITY" && /is recorded/.test(error.message));
  } finally { restore(); }
  assert.equal(journal.capacityStatus().causes.openRefusals, 0, "nothing a person saved was refused");
  assert.equal(journal.capacityStatus().saturated, false);
  assert.deepEqual(s.put(journal, "Saved\n", { origin: "editor-save", path: "Saved.md", captureId: "cap-1" }), receipt);
  const other = failNextTransaction();
  try {
    assert.throws(() => s.put(journal, "Other\n", { origin: "editor-save", path: "Saved.md", captureId: "cap-1" }),
      { code: "CAPTURE_CONFLICT" }, "another request under the same identity is a conflict, room or not");
  } finally { other(); }
});

// Relecture des correctifs de 06:40 (nit): refused by the storage, a replay that names another base
// was reported as a version not kept, and saturated the journal, instead of the conflict it gets
// when the storage has room.
test("a replay of a kept plan with another base is a conflict even when the storage refuses it", t => {
  const s = setup(t);
  const journal = s.open();
  const request = { ...plan(s, "plan-base", "Sealed bytes\n"), baseSha256: "a".repeat(64) };
  journal.preparePublication(request);
  const other = { ...request, baseSha256: "b".repeat(64) };
  assert.throws(() => journal.preparePublication(other), { code: "CAPTURE_CONFLICT" }, "with room: a conflict");
  const restore = failNextTransaction();
  try {
    assert.throws(() => journal.preparePublication(other), { code: "CAPTURE_CONFLICT" });
  } finally { restore(); }
  assert.equal(journal.capacityStatus().saturated, false, "a conflict refuses nothing for lack of room");
});

// D (same review, earlier defect): a confirmation refused by the storage returned a raw SQLite error
// and left the journal « not saturated », as a refused preparation did before.
test("a confirmation refused by the storage is a capacity refusal until a capture is recorded", t => {
  const s = setup(t);
  const journal = s.open();
  const request = plan(s, "plan-link", "Sealed bytes\n");
  journal.preparePublication(request);
  s.put(journal, "Sealed bytes\n", { path: "Prepared.md" });
  const restore = failNextTransaction();
  try {
    assert.throws(() => journal.confirmPublication({ planId: "plan-link", bytes: request.bytes }), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  assert.equal(journal.capacityStatus().saturated, true, "a refused link is not followed by an accepted state");
  assert.equal(journal.preparedStatus("plan-link").state, "observed", "nothing was linked");
  s.put(journal, "Other\n", { path: "Other.md", origin: "editor-save" });
  // Contre-revue du 05/12 (B2). Earlier expectation: « the next recorded capture ends it ». The cause
  // of a refused settlement now lasts until that plan is settled.
  assert.equal(journal.capacityStatus().saturated, true, "an unrelated recorded capture does not end it");
  assert.equal(journal.confirmPublication({ planId: "plan-link", bytes: request.bytes }).state, "published");
  assert.equal(journal.capacityStatus().saturated, false, "the confirmation recorded ends it");
});
// Création d'agent surveillée. A version the server published under a sealed plan is protected like
// a person's save: if Sync later replaces it with other bytes, the journal alerts. The alert names
// the agent, never the person. Only a plan at the registry marks a version: a local write is not one.
const NOTE = "Agents/K2.md";
const AGENT = "Z2 version serveur\nLigne écrite par l'agent\n";
function publish(s, journal, planId, content, extra = {}) {
  const request = { ...plan(s, planId, content), path: NOTE, ...extra };
  journal.preparePublication(request);
  s.advance(1000);
  const status = journal.confirmPublication({ planId, bytes: request.bytes });
  assert.equal(status.state, "published");
  return status;
}
const sync = (s, journal, content, extra = {}) => s.put(journal, content, { path: NOTE, event: "modify", ...extra });
const ofNote = list => list.filter(finding => finding.path === NOTE)
  .map(({ seq, actorId, author, planId, details }) => ({ seq, actorId, author, planId, missing: details?.missing }));

test("suivi: a published agent creation replaced by Sync alerts at the collision, names the agent, stays restorable", t => {
  const s = setup(t);
  let journal = s.open();
  const { publishedSeq, sha256: digest } = publish(s, journal, "plan-k2", AGENT);
  assert.deepEqual(journal.checkDisappearances(), [], "a publication alone is no loss");
  s.advance(60_000);
  sync(s, journal, "K2 version B\n");
  const expected = [{ seq: publishedSeq, actorId: "unknown", author: "agent", planId: "plan-k2",
    missing: ["Z2 version serveur", "Ligne écrite par l'agent"] }];
  assert.deepEqual(ofNote(journal.checkDisappearances()), expected, "alert at the collision, attributed to the agent");
  s.advance(DAY);
  journal = s.reopen();
  assert.deepEqual(ofNote(journal.openDisappearances()), expected, "still open a day later, after reopening");
  assert.deepEqual(s.restore(digest), Buffer.from(AGENT));
});

test("suivi: the same alert when the journal closes between publication, collision and check", t => {
  const s = setup(t);
  let journal = s.open();
  const { publishedSeq } = publish(s, journal, "plan-k2", AGENT);
  journal = s.reopen();
  s.advance(60_000);
  sync(s, journal, "K2 version B\n");
  journal = s.reopen();
  assert.deepEqual(ofNote(journal.checkDisappearances()).map(f => [f.seq, f.author, f.missing]),
    [[publishedSeq, "agent", ["Z2 version serveur", "Ligne écrite par l'agent"]]]);
});

test("suivi: a creation observed before its confirmation, then replaced, alerts too", t => {
  const s = setup(t);
  let journal = s.open();
  const request = { ...plan(s, "plan-k2", AGENT), path: NOTE };
  journal.preparePublication(request);
  // The watcher saw the server's creation, then Sync replaced it, before the server confirmed.
  const created = s.put(journal, AGENT, { path: NOTE });
  sync(s, journal, "K2 version B\n");
  journal = s.reopen();
  assert.equal(journal.confirmPublication({ planId: "plan-k2" }).publishedSeq, created.seq);
  const found = ofNote([...journal.checkDisappearances(), ...journal.openDisappearances()]);
  assert.ok(found.length >= 1 && found.every(f => f.seq === created.seq && f.author === "agent"), JSON.stringify(found));
});

for (const [name, change] of [
  ["the person edits the note in an editor that showed the agent's version", (s, journal) => {
    sync(s, journal, "Z2 version serveur\nAjout de la personne\n",
      { origin: "editor-save", editorBaseSha256: hex(AGENT) });
  }],
  ["the agent publishes a new governed version of the note", (s, journal) => {
    publish(s, journal, "plan-k2-bis", "Z2 version serveur, revue\n", { baseSha256: hex(AGENT) });
  }],
  ["the watcher records the agent's new governed version before the server confirms it", (s, journal) => {
    const request = { ...plan(s, "plan-k2-bis", "Z2 version serveur, revue\n"), path: NOTE, baseSha256: hex(AGENT) };
    journal.preparePublication(request);
    s.advance(1000);
    sync(s, journal, "Z2 version serveur, revue\n");
    assert.deepEqual(ofNote(journal.checkDisappearances()), [], "no alert while the confirmation is on its way");
    assert.equal(journal.confirmPublication({ planId: "plan-k2-bis", bytes: request.bytes }).state, "published");
  }],
  ["Sync brings back the same bytes", (s, journal) => sync(s, journal, AGENT)],
  ["a Sync merge keeps every line", (s, journal) => sync(s, journal, AGENT + "Ligne d'un autre appareil\n")],
  ["only the form changes", (s, journal) => sync(s, journal, "Z2 version serveur \nLigne écrite par l'agent\n")],
]) {
  test(`suivi, normal flow without a new alert: ${name}`, t => {
    const s = setup(t);
    let journal = s.open();
    publish(s, journal, "plan-k2", AGENT);
    s.advance(60_000);
    change(s, journal);
    assert.deepEqual(ofNote(journal.checkDisappearances()), []);
    s.advance(DAY);
    journal = s.reopen();
    assert.deepEqual(ofNote([...journal.checkDisappearances(), ...journal.openDisappearances()]), []);
  });
}

test("suivi: a local write without a published plan stays outside the watch; nothing is invented", t => {
  const s = setup(t);
  let journal = s.open();
  // A plan for another note does not mark this one.
  journal.preparePublication({ ...plan(s, "plan-other", "Autre\n"), path: "Other.md" });
  s.put(journal, AGENT, { path: NOTE, origin: "local" });
  s.advance(60_000);
  sync(s, journal, "K2 version B\n");
  assert.deepEqual(ofNote(journal.checkDisappearances()), []);
  // A plan that was prepared but whose bytes were never observed at that path marks nothing.
  journal.preparePublication({ ...plan(s, "plan-unseen", "Jamais écrit\n"), path: NOTE });
  sync(s, journal, "K2 version C\n");
  journal = s.reopen();
  assert.deepEqual(ofNote([...journal.checkDisappearances(), ...journal.openDisappearances()]), []);
});

// Relecture T6, défaut 1: identical bytes are not an application. A plan prepared, then abandoned,
// must not excuse what Sync removes later by bringing the same bytes.
test("suivi: a plan never applied does not excuse a later Sync write that brings its bytes", t => {
  const s = setup(t);
  const journal = s.open();
  const { publishedSeq } = publish(s, journal, "plan-k2", AGENT);
  journal.preparePublication({ ...plan(s, "plan-x", "Z2 version serveur\n"), path: NOTE, baseSha256: hex(AGENT) });
  s.advance(3_600_000);
  sync(s, journal, "Z2 version serveur\n");
  assert.deepEqual(ofNote(journal.checkDisappearances()).map(f => [f.seq, f.author, f.planId, f.missing]),
    [[publishedSeq, "agent", "plan-k2", ["Ligne écrite par l'agent"]]]);
});

// Relecture T6, défaut 2: a plan excuses only what the version it read already held. Plan A read
// the agent's version before plan B added a line, and is prepared only after B's publication.
test("suivi: a governed write does not excuse a publication its plan never read", t => {
  const s = setup(t);
  const journal = s.open();
  publish(s, journal, "plan-k2", AGENT);
  s.advance(60_000);
  const { publishedSeq: seqB } = publish(s, journal, "plan-b", AGENT + "Ajout B\n", { baseSha256: hex(AGENT) });
  assert.deepEqual(ofNote(journal.checkDisappearances()), []);
  s.advance(60_000);
  publish(s, journal, "plan-a", AGENT + "Ajout A\n", { baseSha256: hex(AGENT) });
  assert.deepEqual(ofNote(journal.checkDisappearances()).map(f => [f.seq, f.author, f.planId, f.missing]),
    [[seqB, "agent", "plan-b", ["Ajout B"]]]);
});

// Relecture T6, défaut 6: an observation linked to one plan is not another plan's publication.
test("suivi: with two plans of the same bytes, the alert names the plan the server confirmed", t => {
  const s = setup(t);
  const journal = s.open();
  journal.preparePublication({ ...plan(s, "plan-b", AGENT), path: NOTE });
  const request = { ...plan(s, "plan-a", AGENT), path: NOTE };
  journal.preparePublication(request);
  s.advance(1000);
  const { publishedSeq } = journal.confirmPublication({ planId: "plan-a", bytes: request.bytes });
  s.advance(60_000);
  sync(s, journal, "K2 version B\n");
  assert.deepEqual(ofNote(journal.checkDisappearances()).map(f => [f.seq, f.planId]), [[publishedSeq, "plan-a"]]);
});

// Relecture T6, défaut 3: finding the publications of a note must not scan every prepared version
// for every entry of its history.
test("suivi: prepared versions are indexed by publication and by path and bytes", t => {
  const s = setup(t);
  const journal = s.open();
  publish(s, journal, "plan-k2", AGENT);
  const columns = name => s.query("SELECT name FROM pragma_index_info(?) ORDER BY seqno", name).map(row => row.name).join(",");
  const indexes = s.query("SELECT name FROM pragma_index_list('prepared_versions') WHERE origin = 'c'").map(row => columns(row.name));
  for (const required of ["path,sha256", "publishedSeq", "path,afterSeq"]) assert.ok(indexes.includes(required), `missing index ${required}`);
});
