import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The bytes a headless server keeps of its own preparations the save journal refused for an error (#416), on synthetic
// vaults and journals: the real store.cjs and the real operation journal, through prepareCreation.
//   node --test scripts/test-headless-refused-preparations.mjs   (after npm run build)
//   H0 a refused plan's kept bytes lift its cause before the next preparation, which then goes through
//   R1 a kept copy whose recorded SHA-256 was altered attests nothing: refusal kept, unattested, humanDecisionNeeded
//   R2 bytes stored as TEXT, INTEGER or NULL: no TypeError, refusal kept, unattested, humanDecisionNeeded
//   R3 a missing copy, or an altered BLOB: unattested, humanDecisionNeeded
//   R4 four full places and a fifth plan: no eviction of the first, no growth past the journal, room left for operations
//   R5 prune(now) forgets the copies past the retention and keeps the recent ones intact
//   R6 a cause found unattested, then lifted by its proof, no longer shows an attestation; a person's lift still does
process.env.NODE_ENV = "test";
const repository = fileURLToPath(new URL("..", import.meta.url));
const plugin = path.join(repository, "plugins", "optimike-save-journal");
const { HeadlessOperationJournal } = await import("../dist/services/operations/headlessOperationJournal.js");
const { prepareCreation, SAVE_JOURNAL_PREPARE_REFUSED } = await import("../dist/services/operations/headlessReplacePublication.js");
const { readSaveJournalAlerts } = await import("../dist/services/saveJournalAlerts.js");
const require = createRequire(import.meta.url);
const { openJournal } = require(path.join(plugin, "store.cjs"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024;

function setup(t) {
  const scratch = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "headless-refused-preparations-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const vault = path.join(scratch, "vault");
  const saveRoot = path.join(scratch, "save-journal");
  const state = path.join(scratch, "state");
  for (const directory of [vault, saveRoot, state]) mkdirSync(directory);
  const authority = { root: vault, journal: path.join(state, "journal.sqlite"), binding: "test-binding" };
  const operations = new HeadlessOperationJournal(authority);
  const kept = operations.refusedPreparations();
  // The journal module the server loads, wrapping the real store: the next preparePublication can be made to fail with
  // a storage error neither the limit nor the disk explains (the store's own first transaction refused, errcode 13).
  const wrapper = path.join(scratch, "module");
  mkdirSync(wrapper);
  writeFileSync(path.join(wrapper, "store.cjs"), `
const { DatabaseSync } = require("node:sqlite");
const real = require(${JSON.stringify(path.join(plugin, "store.cjs"))});
module.exports = { ...real, openJournal(config) {
  const journal = real.openJournal(config);
  return new Proxy(journal, { get(target, key) {
    if (key === "preparePublication" && globalThis.__failNextPreparation) return request => {
      globalThis.__failNextPreparation = false;
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === "BEGIN IMMEDIATE") {
          DatabaseSync.prototype.exec = exec;
          throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
        }
        return exec.call(this, sql);
      };
      try { return target.preparePublication(request); } finally { DatabaseSync.prototype.exec = exec; }
    };
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
} };`);
  writeFileSync(path.join(wrapper, "reader.cjs"), `module.exports = require(${JSON.stringify(path.join(plugin, "reader.cjs"))});`);
  const publication = planId => ({ planId, journalRoot: saveRoot, journalModule: path.join(wrapper, "store.cjs") });
  const create = (planId, content, { fail = false } = {}) => {
    globalThis.__failNextPreparation = fail;
    try { return prepareCreation(publication(planId), vault, `${planId}.md`, Buffer.from(content), kept); }
    finally { globalThis.__failNextPreparation = false; }
  };
  const store = () => openJournal({ root: saveRoot, vault, syncRoots: [] });
  const causes = (history = false) => { const journal = store(); try { return journal.refusalCauses({ history }); } finally { journal.close(); } };
  const alerts = () => {
    const journal = store();
    const directory = journal.directory;
    journal.close();
    return readSaveJournalAlerts({ directory, readerModule: path.join(plugin, "reader.cjs"), vaultPath: vault },
      { state: "open", limit: 50 }).refusalCauses;
  };
  const sql = (statement, ...args) => {
    const db = new DatabaseSync(authority.journal);
    try { return db.prepare(statement).run(...args); } finally { db.close(); }
  };
  const rows = () => {
    const db = new DatabaseSync(authority.journal, { readOnly: true });
    try { return db.prepare("SELECT plan_id, sha256, bytes, typeof(bytes) AS type, refused_at FROM headless_refused_preparations ORDER BY rowid").all(); }
    finally { db.close(); }
  };
  // A refused preparation: the server keeps its bytes, the journal keeps an active 'preparation' cause.
  const refuse = (planId, content) => {
    assert.throws(() => create(planId, content, { fail: true }), error => error?.data?.reasonCode === SAVE_JOURNAL_PREPARE_REFUSED
      || error?.details?.reasonCode === SAVE_JOURNAL_PREPARE_REFUSED || /refused to keep/u.test(error?.message));
    assert.ok(rows().some(row => row.plan_id === planId), "the server keeps the refused plan's bytes");
    assert.ok(causes().some(cause => cause.kind === "preparation" && cause.planId === planId), "the cause is active");
  };
  return { operations, kept, create, causes, alerts, sql, rows, refuse, authority };
}

const refusal = error => error?.data?.reasonCode ?? error?.details?.reasonCode;
// The next preparation runs the recovery with what the server kept: it must be refused (the cause stays), never a TypeError.
function refusedAgain(s, planId) {
  let thrown;
  try { s.create(planId, `# ${planId}\n`); } catch (error) { thrown = error; }
  assert.ok(thrown, "the next preparation is refused while the cause stays");
  assert.ok(!(thrown instanceof TypeError), `no TypeError reaches the caller (${thrown?.message})`);
  assert.equal(refusal(thrown), SAVE_JOURNAL_PREPARE_REFUSED);
}
function unattested(s, planId) {
  const cause = s.causes().find(item => item.planId === planId);
  assert.ok(cause, "the cause stays active");
  assert.equal(cause.liftedAt, undefined, "never lifted on bytes the server cannot vouch for");
  assert.equal(cause.attestation, "unattested", "unattested, not left waiting for bytes");
  const view = s.alerts().active.find(item => item.planId === planId);
  assert.equal(view.attestation, "unattested");
  assert.equal(view.humanDecisionNeeded, true);
}

test("H0: the kept bytes of a refused plan lift its cause before the next preparation, which goes through", t => {
  const s = setup(t);
  s.refuse("plan-1", "a".repeat(50_000));
  s.create("plan-2", "# Next\n");
  const [cause] = s.causes(true);
  assert.equal(cause.planId, "plan-1");
  assert.equal(cause.proof, "plan-bytes");
  assert.deepEqual(s.rows(), [], "the copy is forgotten once its cause is lifted");
});

test("R1: a kept copy whose recorded SHA-256 was altered attests nothing", t => {
  const s = setup(t);
  s.refuse("plan-1", "a".repeat(50_000));
  s.sql("UPDATE headless_refused_preparations SET sha256 = ? WHERE plan_id = 'plan-1'", "f".repeat(64));
  refusedAgain(s, "plan-2");
  unattested(s, "plan-1");
});

for (const [type, alter] of [
  ["TEXT", "UPDATE headless_refused_preparations SET bytes = CAST(bytes AS TEXT)"],
  ["INTEGER", "UPDATE headless_refused_preparations SET bytes = 42"],
  ["NULL", `CREATE TABLE altered (plan_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB, refused_at TEXT NOT NULL);
    INSERT INTO altered SELECT plan_id, sha256, NULL, refused_at FROM headless_refused_preparations;
    DROP TABLE headless_refused_preparations; ALTER TABLE altered RENAME TO headless_refused_preparations;`],
]) {
  test(`R2: bytes stored as ${type} give no TypeError and attest nothing`, t => {
    const s = setup(t);
    s.refuse("plan-1", "a".repeat(50_000));
    const db = new DatabaseSync(s.authority.journal);
    try { db.exec(alter); } finally { db.close(); }
    assert.equal(s.rows()[0].type, type.toLowerCase());
    refusedAgain(s, "plan-2");
    unattested(s, "plan-1");
  });
}

test("R3: a missing copy, or a BLOB altered under its digest, attests nothing", t => {
  const s = setup(t);
  s.refuse("plan-1", "a".repeat(50_000));
  s.sql("DELETE FROM headless_refused_preparations");
  refusedAgain(s, "plan-2");
  unattested(s, "plan-1");

  const altered = setup(t);
  altered.refuse("plan-1", "a".repeat(50_000));
  altered.sql("UPDATE headless_refused_preparations SET bytes = zeroblob(length(bytes))");
  refusedAgain(altered, "plan-2");
  unattested(altered, "plan-1");
});

test("R4: four full places and a fifth plan evict nothing and never outgrow the journal", t => {
  const s = setup(t);
  const plan = n => Buffer.alloc(MiB, 0x60 + n);
  for (let n = 1; n <= 4; n++) assert.equal(s.kept.keep(`plan-${n}`, sha(plan(n)), plan(n)), true);
  assert.equal(s.kept.keep("plan-5", sha(plan(5)), plan(5)), false, "a fifth plan is not kept: its cause goes to a person");
  assert.deepEqual(s.rows().map(row => row.plan_id), ["plan-1", "plan-2", "plan-3", "plan-4"], "the first active cause keeps its proof");
  for (let n = 1; n <= 4; n++) assert.equal(sha(s.kept.bytes(`plan-${n}`).bytes), sha(plan(n)));
  assert.equal(s.kept.keep("plan-6", "0".repeat(64), Buffer.from("not these bytes")), false, "a digest that is not theirs is refused");

  // With 3.25 MiB of operation metadata already there: the copies that fit leave room, the others are not kept, nothing throws.
  const full = setup(t);
  full.operations.transaction(tx => tx.refusedPlanIds());
  const db = new DatabaseSync(full.authority.journal);
  try { for (let n = 0; n < 52; n++) db.prepare("INSERT INTO headless_file_settlement_reserve VALUES (?, zeroblob(65536))").run(`pad-${n}`); }
  finally { db.close(); }
  const keptNow = [];
  for (let n = 1; n <= 5; n++) keptNow.push(full.kept.keep(`plan-${n}`, sha(plan(n)), plan(n)));
  assert.equal(keptNow[0], true, "the first plan is kept");
  assert.deepEqual(keptNow, [true, true, true, false, false], "the copies stop before the journal's last MiB");
  const check = new DatabaseSync(full.authority.journal, { readOnly: true });
  try {
    const pageSize = Number(check.prepare("PRAGMA page_size").get().page_size);
    const free = (Math.floor(8 * MiB / pageSize) - Number(check.prepare("PRAGMA page_count").get().page_count)
      + Number(check.prepare("PRAGMA freelist_count").get().freelist_count)) * pageSize;
    assert.ok(free >= MiB, `at least 1 MiB stays free for operations (${free})`);
  } finally { check.close(); }
  assert.deepEqual(full.rows().map(row => row.plan_id), ["plan-1", "plan-2", "plan-3"]);
  full.operations.transaction(tx => tx.refusedPlanIds());
});

test("R5: prune(now) forgets the copies past the retention and keeps the recent ones", t => {
  const s = setup(t);
  const bytes = n => Buffer.from(`plan ${n}\n`);
  for (const n of [1, 2, 3]) s.kept.keep(`plan-${n}`, sha(bytes(n)), bytes(n));
  const daysAgo = days => new Date(Date.now() - days * 86_400_000).toISOString();
  s.sql("UPDATE headless_refused_preparations SET refused_at = ? WHERE plan_id = 'plan-1'", daysAgo(31));
  s.sql("UPDATE headless_refused_preparations SET refused_at = ? WHERE plan_id = 'plan-2'", daysAgo(29));
  assert.deepEqual(s.kept.planIds().sort(), ["plan-2", "plan-3"], "the copy past 30 days is forgotten at the next transaction");
  for (const n of [2, 3]) assert.deepEqual(Buffer.from(s.kept.bytes(`plan-${n}`).bytes), bytes(n), "the recent copies stay intact");
});

test("R6: a cause found unattested, then lifted by its proof, shows no attestation; a person's lift still does", t => {
  const s = setup(t);
  s.refuse("plan-1", "a".repeat(50_000));
  const [row] = s.rows();
  s.sql("UPDATE headless_refused_preparations SET sha256 = ? WHERE plan_id = 'plan-1'", "f".repeat(64));
  refusedAgain(s, "plan-2");
  unattested(s, "plan-1");
  s.sql("UPDATE headless_refused_preparations SET sha256 = ? WHERE plan_id = 'plan-1'", row.sha256);
  s.create("plan-3", "# Next\n");
  const view = s.alerts();
  assert.deepEqual(view.active, []);
  const [lifted] = view.history;
  assert.equal(lifted.planId, "plan-1");
  assert.equal(lifted.liftedBy, "proof");
  assert.equal(lifted.proof, "plan-bytes");
  assert.equal(lifted.attestation, undefined, "the earlier 'unattested' no longer shows once its proof lifted it");
  assert.equal(lifted.attestedAt, undefined);

  const person = setup(t);
  person.refuse("plan-1", "a".repeat(50_000));
  person.sql("DELETE FROM headless_refused_preparations");
  refusedAgain(person, "plan-2");
  const journal = openJournal({ root: path.join(path.dirname(person.authority.root), "save-journal"), vault: person.authority.root, syncRoots: [] });
  try { journal.resolveRefusalCause(journal.refusalCauses()[0].id, "accepted-unattested"); } finally { journal.close(); }
  const [decided] = person.alerts().history;
  assert.equal(decided.liftedBy, "person");
  assert.equal(decided.attestation, "unattested", "a person's lift keeps what it was decided on");
});
