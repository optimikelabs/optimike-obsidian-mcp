// A verdict is recorded only if no plan was confirmed or abandoned while it was made, by this
// connection or another: a settlement that falls inside a pass (the worker runs checkSteps in 40 ms
// slices) has the check judged again with the plan's new state, never finished on the old one. A
// plan's wait is measured by the journal's own clock, so a wall clock that steps back does not
// stretch it. Plans not settled yet, and the checks they hold for a late confirmation, are shown.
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
const NOTE = "Agents/K2.md";

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-settle-"));
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  // The wall clock and the monotonic clock are separate, so the wall clock can step back.
  let clock = start;
  let mono = 0;
  const journals = new Set();
  t.after(() => {
    for (const journal of journals) journal.close();
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-settle-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const open = () => {
    const journal = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => mono });
    journals.add(journal);
    const close = journal.close;
    journal.close = () => { journals.delete(journal); close(); };
    return journal;
  };
  const put = (j, content, options = {}) => {
    clock++;
    mono++;
    return j.append({ path: NOTE, event: "modify", origin: "external", observedMs: clock,
      bytes: content == null ? null : Buffer.from(content), ...options });
  };
  const rows = sql => {
    const file = fs.readdirSync(root, { recursive: true }).map(f => path.join(root, f))
      .find(f => /journal-generation-\d+\.sqlite$/.test(f));
    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      return raw.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'held_checks'").get() ? raw.prepare(sql).all() : [];
    } finally {
      raw.close();
    }
  };
  return { open, put, rows, vaultId: vaultIdFor(vault), now: () => clock,
    advance: ms => { clock += ms; mono += ms; }, stepWall: ms => { clock += ms; } };
}
const request = (s, planId, content, base = null) => {
  const bytes = Buffer.from(content);
  return { planId, vaultId: s.vaultId, path: NOTE, bytes, sha256: sha256(bytes), baseSha256: base, observedMs: s.now() };
};
const found = j => (j.checkDisappearances(), j.openDisappearances()).map(({ seq, planId }) => ({ seq, planId }));
function failNextTransaction() {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") {
      DatabaseSync.prototype.exec = exec;
      throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
    }
    return exec.call(this, sql);
  };
}

// A person's large note (so that its verdict spans many slices), the agent's plan adding a line,
// observed, its wait over, then Sync shortening the note. settle(j, step) runs between two slices.
const BIG = Array.from({ length: 12000 }, (_, i) => `Ligne ${i} écrite par la personne`).join("\n") + "\n";
const BIG_SHORT = BIG.split("\n").filter((_, i) => i % 3 !== 1).join("\n");
const AGENT_BIG = BIG + "Ligne ajoutée par l'agent\n";
function midPass(t, settleAt, settle) {
  const s = setup(t);
  const j = s.open();
  s.put(j, BIG, { event: "create", origin: "editor-save" });
  j.checkDisappearances();
  s.advance(60_000);
  const plan = request(s, "plan-a", AGENT_BIG, hex(BIG));
  j.preparePublication(plan);
  s.advance(1000);
  const agent = s.put(j, AGENT_BIG);
  s.advance(WAIT + 1000);
  s.put(j, BIG_SHORT);
  const steps = j.checkSteps();
  let slices = 0;
  while (!steps.next().done) if (++slices === settleAt) settle(s, j, plan);
  s.advance(1000);
  return { s, j, agent, slices };
}
const slicesOf = t => midPass(t, -1, () => {}).slices;
const every = (total, stride) => Array.from({ length: total - 1 }, (_, i) => i + 1).filter(k => k % stride === 1 || k === total - 1);

test("boundary: a confirmation between two slices of a pass is judged with the plan, at every slice", t => {
  const total = slicesOf(t);
  assert.ok(total > 10, `the pass spans several slices (${total})`);
  for (const k of every(total, 8)) {
    const { s, j, agent } = midPass(t, k, (_, journal, plan) =>
      assert.equal(journal.confirmPublication({ planId: plan.planId, bytes: plan.bytes }).state, "published"));
    assert.ok(found(j).some(f => f.seq === agent.seq && f.planId === "plan-a"),
      `confirmed at slice ${k}: Sync shortened the agent's confirmed version without an alert`);
    assert.deepEqual(s.rows("SELECT seq, planId FROM held_checks"), [], `confirmed at slice ${k}: no check is held for a settled plan`);
  }
});

test("boundary: a confirmation by another connection between two slices is judged with the plan", t => {
  const total = slicesOf(t);
  for (const k of every(total, 12)) {
    const { s, j, agent } = midPass(t, k, (s, _, plan) => {
      const other = s.open();
      assert.equal(other.confirmPublication({ planId: plan.planId, bytes: plan.bytes }).state, "published");
      other.close();
    });
    assert.ok(found(j).some(f => f.seq === agent.seq && f.planId === "plan-a"),
      `confirmed by another connection at slice ${k}: no alert`);
    assert.deepEqual(s.rows("SELECT seq, planId FROM held_checks"), [], `slice ${k}`);
  }
});

test("boundary: an abandonment between two slices leaves no check held for the abandoned plan", t => {
  const total = slicesOf(t);
  for (const k of every(total, 8)) {
    const { s, j } = midPass(t, k, (_, journal, plan) => journal.abandonPublication({ planId: plan.planId }));
    found(j);
    assert.deepEqual(s.rows("SELECT seq, planId FROM held_checks"), [], `abandoned at slice ${k}: a held row outlives its plan`);
    assert.equal(j.capacityStatus().heldChecks, 0);
  }
});

test("boundary: a confirmation refused by the storage between two slices, confirmed later, still alerts", t => {
  const total = slicesOf(t);
  const { s, j, agent } = midPass(t, Math.floor(total / 2), (_, journal, plan) => {
    failNextTransaction();
    assert.throws(() => journal.confirmPublication({ planId: plan.planId, bytes: plan.bytes }), { code: "JOURNAL_CAPACITY" });
  });
  assert.equal(found(j).some(f => f.seq === agent.seq), false, "not confirmed yet: no alert on the agent's version");
  assert.ok(s.rows("SELECT seq FROM held_checks WHERE planId = 'plan-a'").length > 0, "the checks ran without the plan and are held for it");
  assert.equal(j.confirmPublication({ planId: "plan-a", bytes: Buffer.from(AGENT_BIG) }).state, "published");
  assert.ok(found(j).some(f => f.seq === agent.seq && f.planId === "plan-a"));
});

test("boundary: a pass cut right after a confirmation (restart) judges the check with the plan on reopening", t => {
  const s = setup(t);
  let j = s.open();
  s.put(j, BIG, { event: "create", origin: "editor-save" });
  j.checkDisappearances();
  s.advance(60_000);
  const plan = request(s, "plan-a", AGENT_BIG, hex(BIG));
  j.preparePublication(plan);
  s.advance(1000);
  const agent = s.put(j, AGENT_BIG);
  s.advance(WAIT + 1000);
  s.put(j, BIG_SHORT);
  const steps = j.checkSteps();
  for (let k = 0; k < 8; k++) steps.next();
  j.confirmPublication({ planId: "plan-a", bytes: plan.bytes });
  steps.next();
  j.close();
  j = s.open();
  assert.ok(found(j).some(f => f.seq === agent.seq && f.planId === "plan-a"));
});

test("boundary: Sync moves the agent's note twice; a confirmation inside the pass that judges the shortening alerts", t => {
  const AGENT = "Z2 version serveur\nLigne écrite par l'agent\n";
  const run = settleAt => {
    const s = setup(t);
    const j = s.open();
    const plan = request(s, "plan-a", AGENT);
    j.preparePublication(plan);
    s.advance(1000);
    const agent = s.put(j, AGENT, { event: "create" });
    s.advance(WAIT + 1000);
    s.put(j, AGENT, { path: "Archive/K2.md", fromPath: NOTE, event: "rename" });
    s.put(j, AGENT, { path: "Archive/Vieux/K2.md", fromPath: "Archive/K2.md", event: "rename" });
    s.put(j, "Z2 version serveur\n", { path: "Archive/Vieux/K2.md" });
    const steps = j.checkSteps();
    let slices = 0;
    while (!steps.next().done) if (++slices === settleAt) j.confirmPublication({ planId: "plan-a", bytes: plan.bytes });
    s.advance(1000);
    return { s, j, agent, slices };
  };
  const total = run(-1).slices;
  for (let k = 1; k < total; k++) {
    const { s, j, agent } = run(k);
    assert.ok(found(j).some(f => f.seq === agent.seq && f.planId === "plan-a"), `confirmed at slice ${k} of ${total}`);
    assert.deepEqual(s.rows("SELECT seq FROM held_checks"), [], `slice ${k}`);
  }
});

test("boundary: plans not settled and the checks they hold are shown, and drop when the plan is settled", t => {
  const s = setup(t);
  const j = s.open();
  const AGENT = "Z2 version serveur\nLigne écrite par l'agent\n";
  j.preparePublication(request(s, "plan-a", AGENT));
  s.advance(1000);
  s.put(j, AGENT, { event: "create" });
  s.advance(WAIT + 1000);
  for (let i = 0; i < 10; i++) {
    s.put(j, "Z2 version serveur\n" + i);
    s.put(j, AGENT);
  }
  found(j);
  const held = s.rows("SELECT seq FROM held_checks").length;
  assert.ok(held >= 10);
  let status = j.capacityStatus();
  assert.equal(status.unsettledPlans, 1);
  assert.equal(status.heldChecks, held, "every held check is shown");
  assert.equal(status.saturated, false, "held checks are no cause of saturation");
  j.abandonPublication({ planId: "plan-a" });
  status = j.capacityStatus();
  assert.equal(status.unsettledPlans, 0);
  assert.equal(status.heldChecks, 0);
});

test("boundary: a wall clock stepping back a day after the capture does not stretch the wait past 15 minutes of the journal's clock", t => {
  const s = setup(t);
  const j = s.open();
  const AGENT = "Z2 version serveur\nLigne écrite par l'agent\n";
  j.preparePublication(request(s, "plan-a", AGENT));
  s.advance(1000);
  s.put(j, AGENT, { event: "create" });
  s.advance(1000);
  s.stepWall(-24 * 3600_000);
  s.put(j, "Z2 version serveur\n");
  assert.deepEqual(found(j), []);
  const waiting = j.waitingChecks();
  assert.ok(waiting.length > 0);
  for (const check of waiting) assert.ok(Date.parse(check.waitUntil) - s.now() <= WAIT, `the wait ends within 15 minutes: ${check.waitUntil}`);
  assert.ok(Date.parse(j.preparedStatus("plan-a").waitUntil) - s.now() <= WAIT);
  s.advance(WAIT);
  found(j);
  assert.deepEqual(j.waitingChecks(), [], "15 minutes of the journal's clock later, the check no longer waits");
});
