// Identical bytes are not a publication. A check whose verdict depends on a plan the server has
// neither confirmed nor abandoned waits, visibly, without alert or excuse, until the plan is settled:
// confirmed, it runs with the plan; abandoned or expired, it runs without it. The wait only delays.
// Fails any call after which the journal lost an entry, a blob, an alert or a prepared version.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { openJournal } = require("../store.cjs");
const { sha256, vaultIdFor } = require("../paths.cjs");

const start = Date.UTC(2026, 11, 1);
const WAIT = 15 * 60_000;
const hex = data => sha256(Buffer.from(data));

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-wait-"));
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  let clock = start;
  let journal;
  t.after(() => {
    journal?.close();
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-wait-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const open = () => journal = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => clock - start });
  const reopen = () => { journal.close(); return open(); };
  const put = (j, content, options = {}) => j.append({ path: NOTE, event: "modify", origin: "external",
    observedMs: ++clock, bytes: content == null ? null : Buffer.from(content), ...options });
  return { open, reopen, put, vaultId: vaultIdFor(vault), advance: ms => { clock += ms; }, now: () => clock };
}

const NOTE = "Agents/K2.md";
const AGENT = "Z2 version serveur\nLigne écrite par l'agent\n";
const SHORT = "Z2 version serveur\n";
const request = (s, planId, content, base = null, notePath = NOTE) => {
  const bytes = Buffer.from(content);
  return { planId, vaultId: s.vaultId, path: notePath, bytes, sha256: sha256(bytes), baseSha256: base, observedMs: s.now() };
};
function publish(s, j, planId, content, base = null) {
  const r = request(s, planId, content, base);
  j.preparePublication(r);
  s.advance(1000);
  const status = j.confirmPublication({ planId, bytes: r.bytes });
  assert.equal(status.state, "published");
  return status;
}
const found = j => (j.checkDisappearances(), j.openDisappearances()).filter(f => f.path === NOTE || f.path === "Archive/K2.md")
  .map(({ seq, planId, details }) => ({ seq, planId, missing: details?.missing }));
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

// N1: a plan the server never applied, then Sync brings its bytes within a minute.
test("wait: Sync bringing an unsettled plan's bytes neither alerts nor excuses; abandoning the plan alerts", t => {
  const s = setup(t);
  const j = s.open();
  const p1 = publish(s, j, "plan-1", AGENT);
  s.advance(60_000);
  j.preparePublication(request(s, "plan-x", SHORT, hex(AGENT)));
  s.advance(60_000);
  const w = s.put(j, SHORT);
  assert.deepEqual(found(j), [], "no alert while the plan is unsettled");
  assert.deepEqual(j.waitingChecks().map(c => [c.seq, c.planId]), [[w.seq, "plan-x"]], "the wait is shown");
  assert.equal(j.capacityStatus().waitingChecks, 1);
  assert.equal(j.capacityStatus().saturated, false, "a wait is not a saturation");
  assert.equal(j.abandonPublication({ planId: "plan-x" }).state, "observed");
  assert.deepEqual(found(j), [{ seq: p1.publishedSeq, planId: "plan-1", missing: ["Ligne écrite par l'agent"] }]);
  assert.deepEqual(j.waitingChecks(), []);
});

test("wait: a plan left unsettled expires; the check then alerts, never excuses", t => {
  const s = setup(t);
  let j = s.open();
  const p1 = publish(s, j, "plan-1", AGENT);
  s.advance(60_000);
  j.preparePublication(request(s, "plan-x", SHORT, hex(AGENT)));
  s.advance(60_000);
  s.put(j, SHORT);
  assert.deepEqual(found(j), []);
  j = s.reopen();
  assert.deepEqual(found(j), [], "a restart keeps the wait");
  assert.equal(j.waitingChecks().length, 1);
  s.advance(WAIT);
  assert.deepEqual(found(j).map(f => f.seq), [p1.publishedSeq], "past the wait, the alert");
  assert.ok(j.preparedStatus("plan-x").waitUntil, "an unsettled plan says until when it holds checks back");
});

test("wait: abandon and confirm settle a plan once; neither undoes the other", t => {
  const s = setup(t);
  const j = s.open();
  const a = request(s, "plan-a", AGENT);
  j.preparePublication(a);
  j.abandonPublication({ planId: "plan-a" });
  assert.ok(j.abandonPublication({ planId: "plan-a" }).abandonedAt, "abandoning again changes nothing");
  assert.throws(() => j.confirmPublication({ planId: "plan-a", bytes: a.bytes }), { code: "CAPTURE_CONFLICT" });
  const b = request(s, "plan-b", AGENT);
  j.preparePublication(b);
  s.put(j, AGENT, { event: "create" });
  assert.equal(j.confirmPublication({ planId: "plan-b", bytes: b.bytes }).state, "published");
  assert.equal(j.confirmPublication({ planId: "plan-b" }).state, "published", "a second confirmation changes nothing");
  assert.throws(() => j.abandonPublication({ planId: "plan-b" }), { code: "CAPTURE_CONFLICT" });
  assert.throws(() => j.abandonPublication({ planId: "plan-none" }), { code: "PREPARED_UNKNOWN" });
});

// N2: the governed write is observed ten minutes after its preparation.
for (const confirm of ["before", "after"]) {
  test(`wait: a governed rewrite observed late waits for its confirmation (${confirm} the first check), then is watched`, t => {
    const s = setup(t);
    const j = s.open();
    publish(s, j, "plan-1", AGENT);
    s.advance(60_000);
    const NEW = SHORT + "Ligne nouvelle de l'agent\n";
    const r = request(s, "plan-2", NEW, hex(AGENT));
    j.preparePublication(r);
    s.advance(600_000);
    const written = s.put(j, NEW);
    if (confirm === "before") j.confirmPublication({ planId: "plan-2", bytes: r.bytes });
    assert.deepEqual(found(j), [], "no alert on the agent's own rewrite");
    if (confirm === "after") j.confirmPublication({ planId: "plan-2", bytes: r.bytes });
    assert.deepEqual(found(j), []);
    s.advance(60_000);
    s.put(j, SHORT);
    assert.deepEqual(found(j), [{ seq: written.seq, planId: "plan-2", missing: ["Ligne nouvelle de l'agent"] }]);
  });
}

test("wait: Sync moves the note while the plan is unsettled; the confirmation still settles it", t => {
  const s = setup(t);
  const j = s.open();
  publish(s, j, "plan-1", AGENT);
  s.advance(60_000);
  const r = request(s, "plan-2", SHORT, hex(AGENT));
  j.preparePublication(r);
  s.advance(1000);
  const written = s.put(j, SHORT);
  s.put(j, SHORT, { path: "Archive/K2.md", fromPath: NOTE, event: "rename" });
  assert.deepEqual(found(j), []);
  assert.equal(j.waitingChecks().length, 2, "both checks wait");
  assert.equal(j.confirmPublication({ planId: "plan-2" }).state, "published");
  j.checkDisappearances();
  // The move itself still alerts on plan-1 (an earlier, separate defect): the governed write does not.
  assert.deepEqual(j.openDisappearances().filter(f => f.triggerSeq === written.seq), [], "the agent's governed write is excused");
  assert.deepEqual(j.waitingChecks(), []);
});

test("wait: an abandonment refused by the storage keeps the wait, which then expires into the alert", t => {
  const s = setup(t);
  const j = s.open();
  const p1 = publish(s, j, "plan-1", AGENT);
  s.advance(60_000);
  j.preparePublication(request(s, "plan-x", SHORT, hex(AGENT)));
  s.put(j, SHORT);
  const restore = failNextTransaction();
  try {
    assert.throws(() => j.abandonPublication({ planId: "plan-x" }), { code: "JOURNAL_CAPACITY" });
  } finally { restore(); }
  assert.equal(j.capacityStatus().saturated, true, "a refused abandonment is a capacity refusal");
  assert.equal(j.preparedStatus("plan-x").abandonedAt, undefined);
  assert.deepEqual(found(j), [], "still waiting");
  s.advance(WAIT);
  assert.deepEqual(found(j).map(f => f.seq), [p1.publishedSeq]);
});
