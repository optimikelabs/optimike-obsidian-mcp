import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// N6: a move of a server creation is recorded only on proof of file identity, on synthetic vaults and journals.
//   node scripts/test-save-journal-identity-moves.mjs [--only=I1,I2,...] [--scratch=<parent directory>]
// Run under `unshare -r -m` for I12 (a second view of the same file through a bind mount); without it, I12 is listed
// as skipped. Linux only (the guarded read needs /proc/self/fd); elsewhere every case is listed as skipped.
// The server's reconciliation (publicationJournalTrial.ts) runs in this process, against this repository's store.cjs.
// The identity R2 recorded for each creation (operation journal, stage_identity) is answered here from the file the
// case created (registerCreationIdentity): the lookup itself is the headless planner's.
// Each case is a person's gesture after the creation, then one reconciliation. A move is recorded only when the
// creation's own file is found under exactly one other note name; in every other case the loss alert stays open with
// the creation's exact bytes, and equal content never stands for a move.
//   I1  moved to another folder: recorded as a move (proof identity), no alert; a later deletion there alerts
//   I2  deleted, then the same bytes written elsewhere (a new file, as a sync client applying a rename): alert open
//   I3  copied elsewhere, then the original deleted: alert open
//   I4  moved, and a second name of the same file in the vault (hard link): alert open
//   I5  moved, and a second name of the same file outside the vault (hard link): alert open
//   I6  moved, then its bytes change while they are read: alert open
//   I7  moved and written just before the reconciliation: alert open (never held back)
//   I8  moved into .trash: alert open
//   I9  renamed to a name that is not a note (.txt): alert open
//   I10 deleted; the identity R2 recorded is no longer kept (pruned after 30 days): alert open, even when moved
//   I11 deleted; another file later carries the same device and inode number, born at another time: alert open
//   I12 moved, and the folder that holds it seen a second time through a bind mount: alert open
//   I13 moved, then replaced by another file between the vault walk and the read: alert open
//   I14 deleted, on a file system that keeps no birth time, another file with the same device and inode: alert open
//   I15 moved onto another creation of this server: no move recorded, both alerts open
// One reconciliation never depends on the order in which it visits paths, and nothing in it stops the loss check:
//   I16 moved to a name the journal cannot hold (a colon): alert open, and the other losses and the other move of the
//       run are recorded
//   I17 moved, then made unreadable: alert open, and the other losses of the run are recorded
//   I18 deleted (alert handled), then another file saved at its path and deleted: that deletion alerts, whatever
//       became of the first file
//   I19 moved twice while another file took its first destination: only the creation's own moves are recorded
//   I20 moved away and back: the return is a move, and a deletion after it alerts
//   I21 moved, then its lines reordered: alert open, as for a note that never moved
//   I22 moved, then replaced under a governed plan that read it: no alert
//   I23 moved, with a birth time kept only to the millisecond: alert open
//   I24 three creations moved: one walk of the vault, and none when nothing left its path or changed there
//   I25 two creations moved in one run, one to the place the other left: both moves recorded, whatever the order
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const wanted = name => !only || only.includes(name);
const outcomes = [];
const skipped = [];
if (process.platform !== "linux") {
  console.log("skipped off Linux: every case (the guarded read needs /proc/self/fd)");
  process.exit(0);
}

const scratch = await fsp.realpath(await fsp.mkdtemp(path.join(argument("scratch") ?? os.tmpdir(), "identity-moves-")));
const vault = path.join(scratch, "vault");
const journalRoot = path.join(scratch, "journal");
const outside = path.join(scratch, "outside");
for (const directory of [vault, journalRoot, outside, path.join(vault, "Allowed"), path.join(vault, "Other"), path.join(vault, ".trash")]) {
  await fsp.mkdir(directory, { recursive: true });
}
Object.assign(process.env, {
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_ENABLE_CACHE: "false",
  OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: journalRoot, NODE_ENV: "test", MCP_LOG_LEVEL: "error",
  LOCALAPPDATA: path.join(scratch, "state"), XDG_STATE_HOME: path.join(scratch, "state"), TMPDIR: scratch,
});

// The clock of this process stands past the 2 s write window of the guarded read unless a case sets it back.
const realNow = Date.now.bind(Date);
let shift = 10_000;
Date.now = () => realNow() + shift;
// File-system interposition, set per case: what lstat and the descriptor's stat report for one path, and an action run
// at a step of the read of one path. Nothing else is changed.
const hooks = { stat: new Map(), afterLstat: new Map(), onRead: new Map() };
const realLstat = fsp.lstat, realOpen = fsp.open, realReaddir = fsp.readdir;
// How many times each directory was listed since the case started.
const listed = new Map();
fsp.readdir = async function (target, ...rest) {
  listed.set(String(target), (listed.get(String(target)) ?? 0) + 1);
  return realReaddir.call(this, target, ...rest);
};
const adjust = (file, stat) => { const change = hooks.stat.get(file); if (change && stat) Object.assign(stat, change); return stat; };
fsp.lstat = async function (target, ...rest) {
  const file = String(target);
  const result = adjust(file, await realLstat.call(this, target, ...rest));
  const action = hooks.afterLstat.get(file);
  if (action) { hooks.afterLstat.delete(file); await action(); }
  return result;
};
const handlePaths = new WeakMap();
fsp.open = async function (target, ...rest) {
  const handle = await realOpen.call(this, target, ...rest);
  handlePaths.set(handle, String(target));
  return handle;
};
const probe = await realOpen(process.execPath), proto = Object.getPrototypeOf(probe);
await probe.close();
const realStat = proto.stat, realRead = proto.read;
proto.stat = async function (...rest) { return adjust(handlePaths.get(this), await realStat.apply(this, rest)); };
proto.read = async function (...rest) {
  const action = hooks.onRead.get(handlePaths.get(this));
  const result = await realRead.apply(this, rest);
  if (action) { hooks.onRead.delete(handlePaths.get(this)); action(); }
  return result;
};
syncBuiltinESMExports();

const repository = fileURLToPath(new URL("..", import.meta.url));
const plugin = path.join(repository, "plugins", "optimike-save-journal");
const localRequire = createRequire(import.meta.url);
const { openJournal } = localRequire(path.join(plugin, "store.cjs"));
const { sha256: hashOf, vaultIdFor } = localRequire(path.join(plugin, "paths.cjs"));
const { reconcileServerCreations, registerCreationIdentity } = await import("../dist/services/operations/publicationJournalTrial.js");
const { filesystemIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");

const identities = new Map();
registerCreationIdentity(planId => identities.get(planId) ?? null);
const full = relative => path.join(vault, ...relative.split("/"));
const journal = () => openJournal({ root: journalRoot, vault, syncRoots: [] });

/** A creation this server published and confirmed, with the identity R2 recorded for it. */
async function created(label, relative = `Allowed/${label}.md`, content = `Agent creation ${label}.\nIts second line.\n`) {
  const file = full(relative);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  const bytes = Buffer.from(content);
  const planId = "plan-" + label;
  const j = journal();
  try {
    j.preparePublication({ planId, vaultId: vaultIdFor(vault), path: relative, bytes, sha256: hashOf(bytes), baseSha256: null, observedMs: Date.now() });
    assert.equal(j.confirmPublication({ planId, bytes }).state, "published");
  } finally { j.close(); }
  const identity = filesystemIdentity(await realLstat(file, { bigint: true }));
  identities.set(planId, identity);
  return { relative, file, content, planId, identity };
}
async function reconcile() {
  const result = await reconcileServerCreations("startup");
  assert.equal(result?.done, true, JSON.stringify(result));
  return result;
}
/** The open loss alerts at a path, and what each keeps. */
function lossesAt(relative) {
  const j = journal();
  try {
    return j.openDisappearances().filter(finding => finding.path === relative && finding.seq > 0 && !finding.kind)
      .map(finding => ({ sha256: finding.sha256, kept: j.restoreDisappearance(finding.seq, finding.triggerSeq)?.toString() }));
  } finally { j.close(); }
}
/** The loss of a creation stays open, with its exact bytes, and no move was recorded from its path. */
function stillLost(note, result) {
  assert.deepEqual(result.relocated.filter(move => move.from === note.relative), [], "no move recorded: " + JSON.stringify(result.relocated));
  const losses = lossesAt(note.relative);
  assert.equal(losses.length, 1, "one open loss alert at " + note.relative + ": " + JSON.stringify(losses));
  assert.equal(losses[0].kept, note.content, "the alert keeps the creation's exact bytes");
}
/** Every open alert at a path, as the journal lists it. */
function alertsAt(relative) {
  const j = journal();
  try { return j.openDisappearances().filter(finding => finding.path === relative); } finally { j.close(); }
}
/** A person handles the open alerts at a path. */
function handleAlertsAt(relative) {
  const j = journal();
  try {
    for (const finding of j.openDisappearances().filter(finding => finding.path === relative)) {
      j.resolveDisappearance(finding.seq, finding.triggerSeq, "ignored");
    }
  } finally { j.close(); }
}
const movesOf = (result, label) => result.relocated.filter(item => item.from.includes(label) || item.to.includes(label));
const move = async (note, relative) => {
  await fsp.mkdir(path.dirname(full(relative)), { recursive: true });
  await fsp.rename(note.file, full(relative));
  return full(relative);
};

async function check(id, name, run) {
  if (!wanted(id)) return;
  try {
    await run();
    outcomes.push({ id, ok: true });
    console.log(`PASS ${id} ${name}`);
  } catch (error) {
    outcomes.push({ id, ok: false });
    console.log(`FAIL ${id} ${name}\n  ${String(error?.stack ?? error).split("\n").slice(0, 6).join("\n  ")}`);
  } finally {
    shift = 10_000;
    hooks.stat.clear(); hooks.afterLstat.clear(); hooks.onRead.clear(); listed.clear();
  }
}

try {
  await check("I1", "moved to another folder: a move proven by identity, no alert; a later deletion there alerts", async () => {
    const note = await created("I1");
    const destination = await move(note, "Other/Filed/I1 renamed.md");
    const result = await reconcile();
    assert.deepEqual(result.relocated.filter(m => m.from === note.relative),
      [{ from: note.relative, to: "Other/Filed/I1 renamed.md", changed: false, proof: "identity" }]);
    assert.deepEqual(lossesAt(note.relative), []);
    assert.deepEqual(lossesAt("Other/Filed/I1 renamed.md"), []);
    await fsp.rm(destination);
    await reconcile();
    assert.deepEqual(lossesAt("Other/Filed/I1 renamed.md").map(loss => loss.kept), [note.content], "the moved creation stays protected");
  });

  await check("I2", "deleted, then the same bytes written elsewhere as a new file: alert open", async () => {
    const note = await created("I2");
    await fsp.rm(note.file);
    await fsp.writeFile(full("Other/I2.md"), note.content);
    stillLost(note, await reconcile());
  });

  await check("I3", "copied elsewhere, then the original deleted: alert open", async () => {
    const note = await created("I3");
    await fsp.copyFile(note.file, full("Other/I3 copy.md"));
    await fsp.rm(note.file);
    stillLost(note, await reconcile());
  });

  await check("I4", "moved, with a second name of the same file in the vault: alert open", async () => {
    const note = await created("I4");
    const destination = await move(note, "Other/I4.md");
    await fsp.link(destination, full("Other/I4 second name.md"));
    stillLost(note, await reconcile());
  });

  await check("I5", "moved, with a second name of the same file outside the vault: alert open", async () => {
    const note = await created("I5");
    const destination = await move(note, "Other/I5.md");
    await fsp.link(destination, path.join(outside, "I5.md"));
    stillLost(note, await reconcile());
  });

  await check("I6", "moved, then its bytes change while they are read: alert open", async () => {
    const note = await created("I6");
    const destination = await move(note, "Other/I6.md");
    hooks.onRead.set(destination, () => fs.appendFileSync(destination, "Appended during the read.\n"));
    stillLost(note, await reconcile());
    assert.equal(hooks.onRead.size, 0, "the destination was read once");
  });

  await check("I7", "moved and written just before the reconciliation: alert open, never held back", async () => {
    const note = await created("I7");
    const destination = await move(note, "Other/I7.md");
    shift = 0;
    await fsp.appendFile(destination, "Added just now.\n");
    const result = await reconcile();
    assert.equal(result.skipped["relocation-pending"], undefined, JSON.stringify(result));
    stillLost(note, result);
  });

  await check("I8", "moved into .trash: alert open", async () => {
    const note = await created("I8");
    await move(note, ".trash/I8.md");
    stillLost(note, await reconcile());
  });

  await check("I9", "renamed to a name that is not a note: alert open", async () => {
    const note = await created("I9");
    await move(note, "Other/I9.txt");
    stillLost(note, await reconcile());
  });

  await check("I10", "moved, but the identity R2 recorded is no longer kept: alert open", async () => {
    const note = await created("I10");
    identities.delete(note.planId);
    await move(note, "Other/I10.md");
    stillLost(note, await reconcile());
  });

  await check("I11", "deleted; another file carries the same device and inode number, born at another time: alert open", async () => {
    const note = await created("I11");
    const recorded = await realLstat(note.file, { bigint: true });
    await fsp.rm(note.file);
    const other = full("Other/I11 new.md");
    await fsp.writeFile(other, "Another note.\n");
    // The inode number is given to another file (simulated: ext4 hands a freed number out again at random).
    hooks.stat.set(other, { ino: recorded.ino, birthtimeNs: recorded.birthtimeNs + 1_000_000n });
    stillLost(note, await reconcile());
  });

  await check("I12", "moved, and its folder seen a second time through a bind mount: alert open", async () => {
    const note = await created("I12");
    await move(note, "Other/I12/I12.md");
    await fsp.mkdir(full("Other/I12 mirror"));
    const mounted = spawnSync("mount", ["--bind", full("Other/I12"), full("Other/I12 mirror")], { encoding: "utf8" });
    if (mounted.status !== 0) { skipped.push("I12 (run under unshare -r -m)"); identities.delete(note.planId); return; }
    try { stillLost(note, await reconcile()); }
    finally { spawnSync("umount", [full("Other/I12 mirror")]); }
  });

  await check("I13", "moved, then replaced by another file between the vault walk and the read: alert open", async () => {
    const note = await created("I13");
    const destination = await move(note, "Other/I13.md");
    hooks.afterLstat.set(destination, async () => { await fsp.rm(destination); await fsp.writeFile(destination, note.content); });
    stillLost(note, await reconcile());
    assert.equal(hooks.afterLstat.size, 0, "the replacement happened after the walk saw the file");
  });

  await check("I14", "deleted, on a file system without birth time, another file with the same device and inode: alert open", async () => {
    const note = await created("I14");
    const recorded = await realLstat(note.file, { bigint: true });
    // What R2 records on a file system that keeps no birth time.
    identities.set(note.planId, filesystemIdentity({ ...recorded, birthtimeNs: 0n }));
    await fsp.rm(note.file);
    const other = full("Other/I14 new.md");
    await fsp.writeFile(other, "Another note.\n");
    hooks.stat.set(other, { ino: recorded.ino, birthtimeNs: 0n });
    stillLost(note, await reconcile());
  });

  await check("I15", "moved onto another creation of this server: no move recorded, both alerts open", async () => {
    const note = await created("I15");
    const other = await created("I15-other", "Other/I15 target.md");
    await fsp.rename(note.file, other.file);
    stillLost(note, await reconcile());
    assert.equal(lossesAt(other.relative).length, 1, "the creation it replaced is a loss too");
  });
  await check("I16", "moved to a name the journal cannot hold: alert open, the other losses of the run recorded", async () => {
    const note = await created("I16");
    const second = await created("I16-second");
    const third = await created("I16-third");
    const fourth = await created("I16-fourth");
    const destination = full("Other/I16 meeting 10:30.md");
    await fsp.rename(note.file, destination);
    await fsp.rm(second.file);
    await fsp.rm(third.file);
    await move(fourth, "Other/I16-fourth.md");
    try {
      const result = await reconcile();
      stillLost(note, result);
      stillLost(second, result);
      stillLost(third, result);
      assert.deepEqual(result.relocated.filter(item => item.from === fourth.relative),
        [{ from: fourth.relative, to: "Other/I16-fourth.md", changed: false, proof: "identity" }], "the move of another creation is still proven");
    } finally { await fsp.rm(destination, { force: true }); }
  });

  await check("I17", "moved, then made unreadable: alert open, the other losses of the run recorded", async () => {
    const note = await created("I17");
    const second = await created("I17-second");
    const destination = await move(note, "Other/I17 locked.md");
    await fsp.chmod(destination, 0o000);
    const readable = await realOpen(destination).then(async handle => { await handle.close(); return true; }, () => false);
    try {
      if (readable) { skipped.push("I17 (run without root)"); identities.delete(note.planId); return; }
      await fsp.rm(second.file);
      const result = await reconcile();
      stillLost(note, result);
      stillLost(second, result);
    } finally { await fsp.rm(destination, { force: true }); }
  });

  await check("I18", "deleted (alert handled), another file saved at its path then deleted: that deletion alerts", async () => {
    const note = await created("I18");
    await move(note, ".trash/I18.md");
    stillLost(note, await reconcile());
    handleAlertsAt(note.relative);
    // The creation's own file comes back under another name; another file, with the same bytes, is saved at its path.
    await fsp.rename(full(".trash/I18.md"), full("Other/I18 old.md"));
    await fsp.writeFile(note.file, note.content);
    const j = journal();
    try { j.append({ path: note.relative, event: "create", origin: "editor-save", bytes: Buffer.from(note.content), observedMs: Date.now() }); }
    finally { j.close(); }
    await fsp.rm(note.file);
    const result = await reconcile();
    assert.deepEqual(movesOf(result, "I18"), [], "the deleted file is not the creation: no move");
    assert.deepEqual(alertsAt(note.relative).filter(finding => !finding.planId).map(finding => [finding.event, finding.sha256]),
      [["create", hashOf(Buffer.from(note.content))]], "the deletion of the saved file is a loss of that save");
  });

  await check("I19", "moved twice while another file took its first destination: only its own moves are recorded", async () => {
    const note = await created("I19");
    await move(note, "Other/I19 A.md");
    assert.deepEqual(movesOf(await reconcile(), "I19"), [{ from: note.relative, to: "Other/I19 A.md", changed: false, proof: "identity" }]);
    await fsp.rename(full("Other/I19 A.md"), full("Other/I19 B.md"));
    await fsp.writeFile(full("Other/I19 A.md"), "Another file, written by a person.\n");
    assert.deepEqual(movesOf(await reconcile(), "I19"), [{ from: "Other/I19 A.md", to: "Other/I19 B.md", changed: false, proof: "identity" }]);
    await fsp.rename(full("Other/I19 B.md"), full("Other/I19 C.md"));
    await fsp.rm(full("Other/I19 A.md"));
    assert.deepEqual(movesOf(await reconcile(), "I19"), [{ from: "Other/I19 B.md", to: "Other/I19 C.md", changed: false, proof: "identity" }],
      "the file deleted at A never was the creation");
    for (const name of ["Other/I19 A.md", "Other/I19 B.md", "Other/I19 C.md"]) assert.deepEqual(alertsAt(name), [], name);
    await fsp.rm(full("Other/I19 C.md"));
    await reconcile();
    assert.deepEqual(lossesAt("Other/I19 C.md").map(loss => loss.kept), [note.content], "the creation stays protected after three moves");
  });

  await check("I20", "moved away and back: the return is a move, and a deletion after it alerts", async () => {
    const note = await created("I20");
    await move(note, "Other/I20 A.md");
    assert.equal(movesOf(await reconcile(), "I20").length, 1);
    await fsp.rename(full("Other/I20 A.md"), full("Other/I20 B.md"));
    assert.equal(movesOf(await reconcile(), "I20").length, 1);
    await fsp.rename(full("Other/I20 B.md"), full("Other/I20 A.md"));
    assert.deepEqual(movesOf(await reconcile(), "I20"), [{ from: "Other/I20 B.md", to: "Other/I20 A.md", changed: false, proof: "identity" }]);
    for (const name of ["Other/I20 A.md", "Other/I20 B.md"]) assert.deepEqual(alertsAt(name), [], name);
    await fsp.rm(full("Other/I20 A.md"));
    await reconcile();
    assert.deepEqual(lossesAt("Other/I20 A.md").map(loss => loss.kept), [note.content]);
  });

  await check("I21", "moved, then its lines reordered: alert open, as for a note that never moved", async () => {
    const lines = "First line of the creation.\nSecond line of the creation.\n";
    const reordered = "Second line of the creation.\nFirst line of the creation.\n";
    const control = await created("I21-control", "Allowed/I21-control.md", lines);
    const note = await created("I21", "Allowed/I21.md", lines);
    const destination = await move(note, "Other/I21.md");
    assert.equal(movesOf(await reconcile(), "I21").length, 1);
    await fsp.writeFile(control.file, reordered);
    await fsp.writeFile(destination, reordered);
    await reconcile();
    const order = name => alertsAt(name).map(finding => [finding.planId, finding.details?.reordered?.length > 0]);
    assert.deepEqual(order(control.relative), [[control.planId, true]]);
    assert.deepEqual(order("Other/I21.md"), [[note.planId, true]], "the same loss, named by the same plan, after a move");
  });

  await check("I22", "moved, then replaced under a governed plan that read it: no alert", async () => {
    const note = await created("I22");
    const destination = await move(note, "Other/I22.md");
    assert.equal(movesOf(await reconcile(), "I22").length, 1);
    const replaced = Buffer.from("Agent creation I22.\nIts replaced line.\n");
    const j = journal();
    try {
      j.preparePublication({ planId: "plan-I22-replace", vaultId: vaultIdFor(vault), path: "Other/I22.md", bytes: replaced,
        sha256: hashOf(replaced), baseSha256: hashOf(Buffer.from(note.content)), observedMs: Date.now() });
      await fsp.writeFile(destination, replaced);
      assert.equal(j.confirmPublication({ planId: "plan-I22-replace", bytes: replaced }).state, "published");
    } finally { j.close(); }
    await reconcile();
    assert.deepEqual(alertsAt("Other/I22.md"), [], "a governed replacement of the version its plan read loses nothing");
    // The same change without a plan is a loss: the excuse is the plan, not the move.
    const plain = await created("I22-plain");
    const moved = await move(plain, "Other/I22-plain.md");
    assert.equal(movesOf(await reconcile(), "I22-plain").length, 1);
    await fsp.writeFile(moved, "Agent creation I22-plain.\nIts replaced line.\n");
    await reconcile();
    assert.deepEqual(alertsAt("Other/I22-plain.md").map(finding => finding.planId), [plain.planId]);
  });

  await check("I23", "moved, with a birth time kept only to the millisecond: alert open", async () => {
    const note = await created("I23");
    const recorded = await realLstat(note.file, { bigint: true });
    const coarse = recorded.birthtimeNs / 1_000_000n * 1_000_000n;
    // What R2 records, and what the file reports, on a file system that keeps birth times to the millisecond.
    identities.set(note.planId, filesystemIdentity({ ...recorded, birthtimeNs: coarse }));
    const destination = await move(note, "Other/I23.md");
    hooks.stat.set(destination, { birthtimeNs: coarse });
    stillLost(note, await reconcile());
  });

  await check("I24", "three creations moved: one walk of the vault, and none when nothing left its path", async () => {
    const notes = [await created("I24-a"), await created("I24-b"), await created("I24-c")];
    for (const note of notes) await move(note, note.relative.replace("Allowed/", "Other/"));
    listed.clear();
    assert.equal(movesOf(await reconcile(), "I24").length, 3);
    assert.equal(listed.get(vault), 1, "the vault is walked once for the three moves");
    listed.clear();
    assert.deepEqual(movesOf(await reconcile(), "I24"), []);
    assert.equal(listed.get(vault), undefined, "nothing left its path: no walk");
    // Another file takes the place of a moved creation: looked for once, when the change is recorded, not at every run.
    const place = full("Other/I24-a.md");
    await fsp.rm(place);
    await fsp.writeFile(place, "Another file at the place of the creation.\n");
    listed.clear();
    assert.deepEqual(movesOf(await reconcile(), "I24"), []);
    assert.equal(listed.get(vault), 1, "the creation's file left its place: one walk");
    assert.deepEqual(alertsAt("Other/I24-a.md").map(finding => finding.planId), [notes[0].planId]);
    listed.clear();
    await reconcile();
    assert.equal(listed.get(vault), undefined, "nothing changed since: no walk");
  });

  await check("I25", "two creations moved in one run, one to the place the other left: both moves recorded", async () => {
    // The earlier creation takes the place the later one left: recorded in the order of the plans, its move would
    // find that place still held.
    const first = await created("I25-first");
    const second = await created("I25-second");
    await move(second, "Other/I25-second.md");
    await fsp.rename(first.file, second.file);
    const moves = movesOf(await reconcile(), "I25").sort((a, b) => a.from.localeCompare(b.from));
    assert.deepEqual(moves, [
      { from: first.relative, to: second.relative, changed: false, proof: "identity" },
      { from: second.relative, to: "Other/I25-second.md", changed: false, proof: "identity" },
    ]);
    for (const name of [first.relative, second.relative, "Other/I25-second.md"]) assert.deepEqual(alertsAt(name), [], name);
    await fsp.rm(second.file);
    await fsp.rm(full("Other/I25-second.md"));
    await reconcile();
    assert.deepEqual(alertsAt(second.relative).map(finding => finding.planId), [first.planId], "each loss names its own plan");
    assert.deepEqual(alertsAt("Other/I25-second.md").map(finding => finding.planId), [second.planId]);
    assert.deepEqual(lossesAt(second.relative).map(loss => loss.kept), [first.content]);
  });
} finally {
  const failed = outcomes.filter(item => !item.ok);
  console.log(`\n${outcomes.length - failed.length}/${outcomes.length} passed${failed.length ? "; failed: " + failed.map(item => item.id).join(", ") : ""}${skipped.length ? "; skipped: " + skipped.join(", ") : ""}`);
  if (process.env.MCP_TEST_KEEP_STATE !== "1") await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  if (failed.length) process.exitCode = 1;
}
