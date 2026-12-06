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
  return { open, reopen, put, root, vaultId: vaultIdFor(vault), advance: ms => { clock += ms; }, now: () => clock };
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
const found = (j, paths = [NOTE, "Archive/K2.md"]) => (j.checkDisappearances(), j.openDisappearances()).filter(f => paths.includes(f.path))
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

// A confirmation is the server's word whenever it comes: every check the plan could change, after
// its publication, is judged with it, even one that already ran without it past the wait.
const OTHER = "Agents/Autre.md";
for (const refused of [true, false]) {
  test(`wait: a confirmation after the wait (${refused ? "first refused by the storage" : "late"}) still alerts on Sync replacing the agent's version`, t => {
    const s = setup(t);
    const j = s.open();
    const r = request(s, "plan-2", AGENT);
    j.preparePublication(r);
    s.advance(1000);
    const written = s.put(j, AGENT, { event: "create" });
    if (refused) {
      const restore = failNextTransaction();
      try { assert.throws(() => j.confirmPublication({ planId: "plan-2", bytes: r.bytes }), { code: "JOURNAL_CAPACITY" }); }
      finally { restore(); }
    }
    s.advance(5000);
    s.put(j, SHORT);
    assert.deepEqual(found(j), []);
    s.advance(WAIT);
    assert.deepEqual(found(j), [], "past the wait, the unconfirmed write is not watched");
    assert.equal(j.confirmPublication({ planId: "plan-2", bytes: r.bytes }).state, "published");
    assert.deepEqual(found(j), [{ seq: written.seq, planId: "plan-2", missing: ["Ligne écrite par l'agent"] }]);
    assert.equal(j.confirmPublication({ planId: "plan-2", bytes: r.bytes }).state, "published", "confirming again");
    assert.equal(found(j).length, 1, "no second alert");
  });
}

test("wait: Sync replaces after the wait, before a late confirmation; the confirmation still alerts", t => {
  const s = setup(t);
  let j = s.open();
  const r = request(s, "plan-2", AGENT);
  j.preparePublication(r);
  s.advance(1000);
  const written = s.put(j, AGENT, { event: "create" });
  s.advance(WAIT);
  s.put(j, SHORT);
  assert.deepEqual(found(j), []);
  assert.equal(j.confirmPublication({ planId: "plan-2", bytes: r.bytes }).state, "published");
  j = s.reopen();
  assert.deepEqual(found(j), [{ seq: written.seq, planId: "plan-2", missing: ["Ligne écrite par l'agent"] }],
    "a restart between the confirmation and the pass keeps the checks to run");
  s.advance(1000);
  s.put(j, SHORT + "Ajout\n");
  assert.equal(found(j).length, 1, "a later change that loses nothing more adds no alert");
  s.put(j, "Autre version\n");
  const alerts = found(j);
  assert.deepEqual(alerts.map(f => f.seq), [written.seq, written.seq], "a later replacement judges the confirmed version too");
  assert.deepEqual(alerts[1].missing, ["Z2 version serveur"]);
});

test("wait: a plan abandoned after the wait runs nothing again; Sync moving the note before a late confirmation alerts", t => {
  const s = setup(t);
  const j = s.open();
  const a = request(s, "plan-a", AGENT);
  j.preparePublication(a);
  s.advance(1000);
  s.put(j, AGENT, { event: "create" });
  s.advance(WAIT);
  s.put(j, SHORT);
  assert.deepEqual(found(j), []);
  j.abandonPublication({ planId: "plan-a" });
  assert.deepEqual(found(j), [], "abandoned: the bytes are not the agent's publication");
  assert.throws(() => j.confirmPublication({ planId: "plan-a", bytes: a.bytes }), { code: "CAPTURE_CONFLICT" });
  // Same path, a second agent write, moved by Sync once the wait is over, then confirmed.
  const SECOND = "Deuxième version\nLigne deux de l'agent\n";
  const b = request(s, "plan-b", SECOND);
  j.preparePublication(b);
  s.advance(1000);
  const written = s.put(j, SECOND);
  s.advance(WAIT);
  const moved = s.put(j, SECOND, { path: "Archive/K2.md", fromPath: NOTE, event: "rename" });
  s.put(j, "Deuxième version\n", { path: "Archive/K2.md" });
  assert.deepEqual(found(j), []);
  assert.equal(j.confirmPublication({ planId: "plan-b", bytes: b.bytes }).state, "published");
  const alerts = found(j);
  assert.ok(alerts.length >= 1 && alerts.every(f => f.seq === written.seq && f.planId === "plan-b"),
    `the confirmed version is judged across the move: ${JSON.stringify(alerts)}`);
  assert.ok(moved.seq > written.seq);
});

// A check waiting for a plan is not a cause of saturation: a stopped check, recorded later, ends it.
// Règles du 05/12, revised from Mike's contract (rule 2: a saturated journal admits no new plan). Earlier
// expectation: « j.preparePublication(request(s, "plan-x", AGENT)); » right after « assert.equal(
// j.capacityStatus().saturated, true, "a check stopped by the storage"); », that is a new plan admitted
// while a stopped check saturates the journal. plan-x is now prepared before the check stops, and a new
// plan during the saturation is refused; the property tested (a check waiting on another plan does not
// keep the stopped check's saturation once a pass records it) is unchanged.
test("wait: a check waiting on another note does not keep a stopped check's saturation", t => {
  const s = setup(t);
  const j = s.open();
  const o = request(s, "plan-o", AGENT, null, OTHER);
  j.preparePublication(o);
  s.advance(1000);
  assert.equal(j.confirmPublication({ planId: "plan-o", bytes: o.bytes }).state, "published");
  s.advance(1000);
  j.preparePublication(request(s, "plan-x", AGENT));
  s.put(j, SHORT, { path: OTHER });
  const restore = failNextTransaction();
  try { j.checkDisappearances(); } finally { restore(); }
  assert.equal(j.capacityStatus().saturated, true, "a check stopped by the storage");
  assert.throws(() => j.preparePublication(request(s, "plan-y", SHORT)), { code: "JOURNAL_SATURATED" },
    "no new plan while the stopped check saturates the journal");
  s.advance(1000);
  s.put(j, AGENT, { event: "create" });
  s.put(j, SHORT);
  assert.equal(found(j, [OTHER]).length, 1, "the stopped check is recorded");
  assert.ok(j.waitingChecks().length >= 1);
  const status = j.capacityStatus();
  assert.equal(status.saturated, false, JSON.stringify(status.causes));
  s.put(j, "Autre\n", { path: OTHER });
  assert.equal(j.capacityStatus().saturated, false, "a new queued check is no saturation either");
});

// The wait is bounded by the journal's clock, not by the time a server writes in its request.
test("wait: a server time ahead of the journal does not stretch the wait", t => {
  const s = setup(t);
  const j = s.open();
  const p1 = publish(s, j, "plan-1", AGENT);
  s.advance(60_000);
  const x = { ...request(s, "plan-x", SHORT, hex(AGENT)), observedMs: s.now() + 24 * 3600_000 };
  const receipt = j.preparePublication(x);
  assert.equal(receipt.preparedAt, new Date(x.observedMs).toISOString(), "the receipt keeps the server's time");
  assert.deepEqual(j.preparePublication(x), receipt, "a replay gives the same receipt");
  s.advance(1000);
  s.put(j, SHORT);
  assert.deepEqual(found(j), []);
  assert.ok(Date.parse(j.waitingChecks()[0].waitUntil) <= s.now() + WAIT);
  s.advance(WAIT + 1000);
  assert.deepEqual(found(j).map(f => f.seq), [p1.publishedSeq]);
});

// A journal kept before plans could be abandoned opens even when the storage refuses its migration.
test("wait: a journal without the abandonment column opens on a full disk; abandoning is then refused as capacity", t => {
  const s = setup(t);
  let j = s.open();
  const a = request(s, "plan-a", AGENT);
  j.preparePublication(a);
  s.advance(1000);
  s.put(j, AGENT, { event: "create" });
  s.put(j, SHORT);
  j.close();
  const file = fs.readdirSync(s.root, { recursive: true }).map(f => path.join(s.root, f))
    .find(f => /journal-generation-\d+\.sqlite$/.test(f));
  const raw = new DatabaseSync(file);
  raw.exec("ALTER TABLE prepared_versions DROP COLUMN abandonedMs");
  raw.close();
  require("./monotonic-oracle.cjs").rebaseline();
  const exec = DatabaseSync.prototype.exec;
  const full = function (sql) {
    if (/^ALTER TABLE prepared_versions/.test(sql)) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
    return exec.call(this, sql);
  };
  DatabaseSync.prototype.exec = full;
  try {
    j = s.open();
    assert.deepEqual(found(j), [], "the check still waits");
    assert.equal(j.preparedStatus("plan-a").abandonedAt, undefined);
    assert.throws(() => j.abandonPublication({ planId: "plan-a" }), { code: "JOURNAL_CAPACITY" });
  } finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(j.abandonPublication({ planId: "plan-a" }).state, "observed", "with room, the abandonment is kept");
  assert.ok(j.preparedStatus("plan-a").abandonedAt);
  assert.deepEqual(found(j), []);
  assert.deepEqual(j.waitingChecks(), [], "abandoned: nothing waits once the pass runs");
});

test("wait: a plan its server never settled becomes a publication to verify past its wait; handled, it stays unsettled and kept", t => {
  const s = setup(t);
  let j = s.open();
  j.preparePublication(request(s, "plan-left", AGENT));
  s.advance(1000);
  // The journal observes the agent's bytes; no server confirms or abandons the plan.
  s.put(j, AGENT);
  assert.deepEqual(j.publicationsToVerify(), [], "within its wait, nothing to verify yet");
  j = s.reopen();
  s.advance(WAIT);
  const [notice, ...more] = j.publicationsToVerify();
  assert.deepEqual(more, []);
  assert.equal(notice.planId, "plan-left");
  assert.equal(notice.reasonCode, "publication-unverified");
  assert.equal(notice.author, "agent");
  assert.equal(notice.state, "observed");
  assert.equal(notice.sha256, hex(AGENT));
  assert.equal(notice.notifiedAt, null);
  assert.deepEqual(found(j), [], "no loss alert is invented");
  assert.equal(j.restoreDisappearance(notice.seq, notice.triggerSeq).toString(), AGENT);
  j.markNotified([notice]);
  j = s.reopen();
  assert.ok(j.publicationsToVerify()[0].notifiedAt, "shown, and still open after a restart");
  // Identical bytes written again excuse nothing, and retention releases nothing.
  s.put(j, AGENT);
  assert.equal(j.publicationsToVerify().length, 1);
  assert.equal(j.prune().purged, 0);
  j.resolveDisappearances([notice], "ignored");
  assert.deepEqual(j.publicationsToVerify(), []);
  const [closed] = j.publicationsToVerify({ closed: true });
  assert.equal(closed.planId, "plan-left");
  assert.equal(closed.resolution, "ignored");
  const kept = j.preparedStatus("plan-left");
  assert.equal(kept.publishedSeq, undefined, "never a confirmation");
  assert.equal(kept.abandonedAt, undefined, "never an abandonment");
  assert.equal(kept.copy, "intact");
  assert.equal(j.restoreDisappearance(closed.seq, closed.triggerSeq).toString(), AGENT);
});

// Contre-revue du 05/12 (I1), witness T3: a server abandoning a plan whose notice a person was shown,
// after another version replaced the note, must not make that notice vanish without anyone handling it.
test("T3: a server abandonment does not make a notice already shown disappear without a trace", t => {
  const s = setup(t);
  const j = s.open();
  j.preparePublication(request(s, "plan-d", "Octets de l'agent\n", null, "Agents/D.md"));
  s.advance(1000);
  s.put(j, "Autre version\n", { path: "Agents/D.md" });
  s.advance(WAIT + 1000);
  const [notice] = j.publicationsToVerify();
  assert.equal(notice?.state, "diverged");
  j.markNotified([notice]);
  assert.ok(j.publicationsToVerify()[0].notifiedAt);
  j.abandonPublication({ planId: "plan-d" });
  const open = j.publicationsToVerify();
  const closed = j.publicationsToVerify({ closed: true });
  assert.ok(open.length + closed.length > 0,
    "the notice shown appears nowhere (neither open nor closed); no person handled it");
});
