"use strict";
// R3 increment (06/12): cold maintenance of the one installed generation. Admissions close durably (a restart
// does not reopen them), the plans left unsettled keep their exact bytes and their uncertainty, human captures go
// on, and admissions reopen only after identity, compatibility and recovery checks. No transition or handover is
// reachable. The closure is stored as the retirement every build since lot IV honours (retiredMs, retiredBy 0).
// What this journal cannot check: that every process of the deployment, workers waiting for the vault lock
// included, is stopped before the constat; the server takes the vault lock around it (underVaultEffectLock).
const { rebaseline } = require("./monotonic-oracle.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { openJournal, AUTHORITY_NAME } = require("../store.cjs");
const { openReader } = require("../reader.cjs");

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cold-maintenance-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const vault = path.join(base, "vault"), root = path.join(base, "journal");
  fs.mkdirSync(vault); fs.mkdirSync(root);
  return { vault, root, open: () => openJournal({ root, vault, syncRoots: [] }) };
}
const plan = (planId, name, text) => ({ planId, path: name, bytes: Buffer.from(text), sha256: sha(Buffer.from(text)), baseSha256: null });

test("cold maintenance: closed admissions survive a restart, plans keep their bytes, reopening needs the checks", t => {
  const s = setup(t);
  let journal = s.open();
  const directory = journal.directory;
  const old = plan("old-plan", "Allowed/Old.md", "Prepared before the maintenance.\n");
  journal.preparePublication(old);
  const frontier = journal.closeAdmissions();
  assert.equal(frontier.generation, 1);
  assert.deepEqual(frontier.unsettled.map(item => [item.planId, item.copy, item.vaultBytes]), [["old-plan", "intact", "absent"]]);
  // No receipt after the frontier, for a new plan or for the replay of the old one.
  assert.throws(() => journal.preparePublication(plan("new-plan", "Allowed/New.md", "After.\n")), { code: "GENERATION_MAINTENANCE" });
  assert.throws(() => journal.preparePublication(old), { code: "GENERATION_MAINTENANCE" });
  assert.equal(journal.preparedStatus("new-plan"), null);
  // Human captures are not closed.
  journal.append({ path: "Human.md", event: "create", origin: "editor-save", bytes: Buffer.from("A person's save.\n"), observedMs: Date.now() });
  journal.close();
  // A restart of the same build (an old writer restarted) stays closed.
  journal = s.open();
  assert.equal(journal.generationStatus().maintenance, true);
  assert.equal(journal.generationStatus().writable, false);
  assert.throws(() => journal.preparePublication(plan("restart-plan", "Allowed/Restart.md", "Restarted.\n")), { code: "GENERATION_MAINTENANCE" });
  // Stored as a retirement by generation 0, which builds since lot IV refuse (GENERATION_RETIRED).
  const authority = new DatabaseSync(path.join(directory, AUTHORITY_NAME), { readOnly: true });
  try {
    const row = authority.prepare("SELECT retiredMs, retiredBy FROM generations WHERE generation = 1").get();
    assert.notEqual(row.retiredMs, null); assert.equal(row.retiredBy, 0);
  } finally { authority.close(); }
  // No transition and no handover is reachable from here.
  assert.throws(() => journal.handOverPlan(1, "old-plan"), { code: "HANDOVER_REFUSED" });
  assert.throws(() => openJournal({ root: s.root, vault: s.vault, syncRoots: [], generation: 2 }), { code: "GENERATION_TRANSITION_UNQUALIFIED" });
  // The old plan keeps its exact bytes, restorable by the reader.
  const reader = openReader(directory);
  try { assert.equal(sha(reader.restore(old.sha256)), old.sha256); } finally { reader.close(); }
  // Reopening runs the checks, then admits again; the old plan stays unsettled (its uncertainty is kept).
  const reopened = journal.reopenAdmissions();
  assert.deepEqual(reopened, { generation: 1, reopened: true, unsettled: 1 });
  assert.equal(journal.generationStatus().writable, true);
  journal.preparePublication(plan("new-plan", "Allowed/New.md", "After.\n"));
  assert.equal(journal.preparedStatus("new-plan").state, "prepared");
  assert.equal(journal.preparedStatus("old-plan").state, "prepared");
  assert.throws(() => journal.reopenAdmissions(), { code: "MAINTENANCE_NOT_CLOSED" });
  journal.close();
});

test("cold maintenance: a kept copy that is no longer restorable keeps admissions closed", t => {
  const s = setup(t);
  const journal = s.open();
  const directory = journal.directory;
  const old = plan("old-plan", "Allowed/Old.md", "Prepared before the maintenance.\n");
  try {
    journal.preparePublication(old);
    journal.closeAdmissions();
    const raw = new DatabaseSync(path.join(directory, "journal-generation-1.sqlite"));
    try { raw.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("damaged"), old.sha256); } finally { raw.close(); }
    rebaseline(); // the kept copy is damaged on purpose
    assert.throws(() => journal.reopenAdmissions(), error => error.code === "MAINTENANCE_CHECKS_FAILED" && error.failed.includes("recovery"));
    assert.equal(journal.generationStatus().maintenance, true, "still closed");
    assert.throws(() => journal.preparePublication(plan("new-plan", "Allowed/New.md", "After.\n")), { code: "GENERATION_MAINTENANCE" });
  } finally { journal.close(); }
});
