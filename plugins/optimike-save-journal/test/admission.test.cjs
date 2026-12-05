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
