import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// N6, proof annotates, a person closes: a move of a server creation is never recorded as a move, not even one that file
// identity could prove. The server records what each watched path holds now: the loss alert at the creation's path
// opens and stays open, with the creation's exact bytes, until a person handles it (Confirm deletion, Ignore). On
// synthetic vaults and journals:
//   node scripts/test-save-journal-identity-moves.mjs [--only=I1,N1a,...] [--scratch=<parent directory>]
// Run under `unshare -r -m` for I12 (a second view of the same file through a bind mount); without it, I12 is listed
// as skipped. Linux only (the guarded read needs /proc/self/fd); elsewhere every case is listed as skipped.
// The server's reconciliation (publicationJournalTrial.ts) runs in this process, against this repository's store.cjs.
// Against a build that still records moves by identity (PR #411 head), the identity R2 recorded for each creation is
// answered from the file the case created, so the same cases show what that build does (N1, N2: silenced losses).
// Each case is a person's gesture after the creation, then reconciliations. In every case the loss stays open with
// the creation's exact bytes, no move is recorded, and the vault is never walked:
//   I1  moved to another folder: alert open, and still open after the moved file is deleted
//   I2  deleted, then the same bytes written elsewhere (a new file, as a sync client applying a rename): alert open
//   I3  copied elsewhere, then the original deleted: alert open
//   I4  moved, and a second name of the same file in the vault (hard link): alert open
//   I5  moved, and a second name of the same file outside the vault (hard link): alert open
//   I6  moved, then its bytes change while they are read: alert open
//   I7  moved and written just before the reconciliation: alert open (never held back)
//   I8  moved into .trash: alert open
//   I9  renamed to a name that is not a note (.txt): alert open
//   I10 moved, the identity R2 recorded no longer kept: alert open
//   I11 deleted; another file later carries the same device and inode number, born at another time: alert open
//   I12 moved, and the folder that holds it seen a second time through a bind mount: alert open
//   I13 moved, then replaced by another file between two reads: alert open
//   I14 deleted, on a file system that keeps no birth time, another file with the same device and inode: alert open
//   I15 moved onto another creation of this server: both alerts open
//   I16 moved to a name the journal cannot hold (a colon): alert open, and the other losses of the run are recorded
//   I17 moved, then made unreadable: alert open, and the other losses of the run are recorded
//   I18 deleted (alert handled), then another file saved at its path and deleted: that deletion alerts
//   I19 moved three times while another file took its first destination: the first alert stays open
//   I20 moved away and back: the alert stays open
//   I21 moved, then its lines reordered: the alert at its path stays open, as the reordering of a note that never moved
//   I22 moved, then replaced at its new name under a governed plan that read it: no alert there, the first stays open
//   I23 moved, with a birth time kept only to the millisecond: alert open
//   I24 three creations moved: three alerts, and no walk of the vault, at that run or any later one
//   I25 two creations moved in one run, one to the place the other left: each loss names its own plan
// The losses PR #411's identity moves silenced (counter-expertise CE411B): each now leaves an open alert that keeps the
// lost note's last version, and no move is recorded:
//   N1a moved onto the path of a younger creation deleted and confirmed, then deleted there
//   N1c moved away and back while another creation passed at its path, then deleted
//   N1d moved onto the path of a deleted editor save, then its lines reordered
//   N2a replaced in one run by another file (recorded as a modification), then an editor save there deleted while the
//       first file came back elsewhere
//   N2b moved, with a copy of the same bytes left at its path, then that copy deleted
//   N2c two creations with the same bytes, B to C then A to B in one run, then B deleted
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
const trial = await import("../dist/services/operations/publicationJournalTrial.js");
const { reconcileServerCreations } = trial;
const { filesystemIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");

// Only a build that still proves moves by identity (PR #411 head) asks for it; this one has no such entry point.
const identities = new Map();
trial.registerCreationIdentity?.(planId => identities.get(planId) ?? null);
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
const relocatedOf = result => result.relocated ?? [];
function stillLost(note, result) {
  assert.deepEqual(relocatedOf(result).filter(move => move.from === note.relative), [], "no move recorded: " + JSON.stringify(result.relocated));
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
const movesOf = (result, label) => relocatedOf(result).filter(item => item.from.includes(label) || item.to.includes(label));
/** Some open loss alert, at any path, keeps exactly `content`, and the run recorded no move. */
function keptSomewhere(content, result) {
  assert.deepEqual(relocatedOf(result), [], "no move recorded");
  const j = journal();
  try {
    const kept = j.openDisappearances().filter(finding => finding.seq > 0 && !finding.kind &&
      j.restoreDisappearance(finding.seq, finding.triggerSeq)?.toString() === content);
    assert.ok(kept.length >= 1, "an open alert keeps the lost version: " + JSON.stringify(j.openDisappearances().map(f => [f.path, f.planId])));
    return kept;
  } finally { j.close(); }
}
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
  await check("I1", "moved to another folder: alert open, and still open after the moved file is deleted", async () => {
    const note = await created("I1");
    const destination = await move(note, "Other/Filed/I1 renamed.md");
    stillLost(note, await reconcile());
    stillLost(note, await reconcile());
    await fsp.rm(destination);
    stillLost(note, await reconcile());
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
    assert.equal(hooks.onRead.size, 1, "the destination is never read: nothing looks for a moved file");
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

  await check("I10", "moved, the identity R2 recorded no longer kept: alert open", async () => {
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

  await check("I13", "moved, then replaced by another file between two reads: alert open", async () => {
    const note = await created("I13");
    const destination = await move(note, "Other/I13.md");
    stillLost(note, await reconcile());
    await fsp.rm(destination);
    await fsp.writeFile(destination, note.content);
    stillLost(note, await reconcile());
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

  await check("I15", "moved onto another creation of this server: both alerts open", async () => {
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
      stillLost(fourth, result);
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

  await check("I19", "moved three times while another file took its first destination: the first alert stays open", async () => {
    const note = await created("I19");
    await move(note, "Other/I19 A.md");
    stillLost(note, await reconcile());
    await fsp.rename(full("Other/I19 A.md"), full("Other/I19 B.md"));
    await fsp.writeFile(full("Other/I19 A.md"), "Another file, written by a person.\n");
    stillLost(note, await reconcile());
    await fsp.rename(full("Other/I19 B.md"), full("Other/I19 C.md"));
    await fsp.rm(full("Other/I19 A.md"));
    stillLost(note, await reconcile());
    await fsp.rm(full("Other/I19 C.md"));
    stillLost(note, await reconcile());
  });

  await check("I20", "moved away and back: the alert stays open", async () => {
    const note = await created("I20");
    await move(note, "Other/I20 A.md");
    stillLost(note, await reconcile());
    await fsp.rename(full("Other/I20 A.md"), full("Other/I20 B.md"));
    stillLost(note, await reconcile());
    await fsp.rename(full("Other/I20 B.md"), full("Other/I20 A.md"));
    stillLost(note, await reconcile());
    await fsp.rm(full("Other/I20 A.md"));
    stillLost(note, await reconcile());
  });

  await check("I21", "moved, then its lines reordered: the alert at its path stays open, as the reordering of a note that never moved", async () => {
    const lines = "First line of the creation.\nSecond line of the creation.\n";
    const reordered = "Second line of the creation.\nFirst line of the creation.\n";
    const control = await created("I21-control", "Allowed/I21-control.md", lines);
    const note = await created("I21", "Allowed/I21.md", lines);
    const destination = await move(note, "Other/I21.md");
    stillLost(note, await reconcile());
    await fsp.writeFile(control.file, reordered);
    await fsp.writeFile(destination, reordered);
    stillLost(note, await reconcile());
    const order = name => alertsAt(name).map(finding => [finding.planId, finding.details?.reordered?.length > 0]);
    assert.deepEqual(order(control.relative), [[control.planId, true]]);
  });

  await check("I22", "moved, then replaced at its new name under a governed plan that read it: no alert there, the first stays open", async () => {
    const note = await created("I22");
    const destination = await move(note, "Other/I22.md");
    stillLost(note, await reconcile());
    const replaced = Buffer.from("Agent creation I22.\nIts replaced line.\n");
    const j = journal();
    try {
      j.preparePublication({ planId: "plan-I22-replace", vaultId: vaultIdFor(vault), path: "Other/I22.md", bytes: replaced,
        sha256: hashOf(replaced), baseSha256: hashOf(Buffer.from(note.content)), observedMs: Date.now() });
      await fsp.writeFile(destination, replaced);
      assert.equal(j.confirmPublication({ planId: "plan-I22-replace", bytes: replaced }).state, "published");
    } finally { j.close(); }
    stillLost(note, await reconcile());
    assert.deepEqual(alertsAt("Other/I22.md"), [], "a governed replacement of the version its plan read loses nothing");
  });

  await check("I23", "moved, with a birth time kept only to the millisecond: alert open", async () => {
    const note = await created("I23");
    const recorded = await realLstat(note.file, { bigint: true });
    const coarse = recorded.birthtimeNs / 1_000_000n * 1_000_000n;
    identities.set(note.planId, filesystemIdentity({ ...recorded, birthtimeNs: coarse }));
    const destination = await move(note, "Other/I23.md");
    hooks.stat.set(destination, { birthtimeNs: coarse });
    stillLost(note, await reconcile());
  });

  await check("I24", "three creations moved: three alerts, and no walk of the vault, at that run or any later one", async () => {
    const notes = [await created("I24-a"), await created("I24-b"), await created("I24-c")];
    for (const note of notes) await move(note, note.relative.replace("Allowed/", "Other/"));
    listed.clear();
    const result = await reconcile();
    for (const note of notes) stillLost(note, result);
    assert.equal(listed.get(vault), undefined, "no walk of the vault");
    await fsp.rm(full("Other/I24-a.md"));
    await fsp.writeFile(full("Other/I24-a.md"), "Another file at the place of the creation.\n");
    listed.clear();
    for (const note of notes) stillLost(note, await reconcile());
    assert.equal(listed.get(vault), undefined, "still no walk");
  });

  await check("I25", "two creations moved in one run, one to the place the other left: each loss names its own plan", async () => {
    const first = await created("I25-first");
    const second = await created("I25-second");
    await move(second, "Other/I25-second.md");
    await fsp.rename(first.file, second.file);
    const result = await reconcile();
    assert.deepEqual(movesOf(result, "I25"), []);
    stillLost(first, result);
    assert.deepEqual(alertsAt(second.relative).map(finding => finding.planId), [second.planId], "the second creation's bytes were replaced at its path");
    assert.deepEqual(lossesAt(second.relative).map(loss => loss.kept), [second.content]);
  });

  // The losses PR #411's identity moves silenced (CE411B N1, N2).
  await check("N1a", "moved onto the path of a younger creation deleted and confirmed, then deleted there: the loss stays open", async () => {
    const a = await created("N1a-A", "Allowed/N1a-A.md", "Precious A\nLine 2\n");
    const b = await created("N1a-B", "Allowed/N1a-B.md", "Draft B\n");
    await fsp.rm(b.file);
    await reconcile();
    const j = journal();
    try { for (const finding of j.openDisappearances().filter(f => f.path === b.relative)) j.confirmDeletion(finding.confirmableDeletion); }
    finally { j.close(); }
    await fsp.rename(a.file, b.file);
    keptSomewhere(a.content, await reconcile());
    await fsp.rm(b.file);
    keptSomewhere(a.content, await reconcile());
    stillLost(a, await reconcile());
  });

  await check("N1c", "moved away and back while another creation passed at its path, then deleted: the loss stays open", async () => {
    const a = await created("N1c-A", "Allowed/N1c-A.md", "Round trip\nLine 2\n");
    await fsp.rename(a.file, full("Other/N1c-B.md"));
    keptSomewhere(a.content, await reconcile());
    const passing = await created("N1c-A2", "Allowed/N1c-A.md", "Passing at A\n");
    await fsp.rm(passing.file);
    await reconcile();
    const j = journal();
    try {
      for (const finding of j.openDisappearances().filter(f => f.path === a.relative && f.planId === passing.planId)) {
        j.resolveDisappearance(finding.seq, finding.triggerSeq, "ignored");
      }
    } finally { j.close(); }
    await fsp.rename(full("Other/N1c-B.md"), a.file);
    keptSomewhere(a.content, await reconcile());
    await fsp.rm(a.file);
    keptSomewhere(a.content, await reconcile());
  });

  await check("N1d", "moved onto the path of a deleted editor save, then its lines reordered: the loss stays open", async () => {
    const a = await created("N1d-A", "Allowed/N1d-A.md", "Line alpha\nLine beta\n");
    const editor = "Other/N1d-B.md";
    const j = journal();
    try { j.append({ path: editor, event: "create", origin: "editor-save", bytes: Buffer.from("Editor note B\n"), observedMs: Date.now() }); }
    finally { j.close(); }
    await reconcile();
    handleAlertsAt(editor);
    await fsp.rename(a.file, full(editor));
    keptSomewhere(a.content, await reconcile());
    await fsp.writeFile(full(editor), "Line beta\nLine alpha\n");
    keptSomewhere(a.content, await reconcile());
  });

  await check("N2a", "replaced in one run by another file, then an editor save there deleted while the first file came back elsewhere: that loss alerts", async () => {
    const a = await created("N2a", "Allowed/N2a.md", "Shared content\nLine 2\n");
    await fsp.rename(a.file, full(".trash/N2a.md"));
    await fsp.writeFile(a.file, "Another independent file\n");
    stillLost(a, await reconcile());
    handleAlertsAt(a.relative);
    await fsp.writeFile(a.file, a.content);
    const j = journal();
    try { j.append({ path: a.relative, event: "modify", origin: "editor-save", bytes: Buffer.from(a.content), observedMs: Date.now() }); }
    finally { j.close(); }
    await fsp.rename(full(".trash/N2a.md"), full("Other/N2a-old.md"));
    await fsp.rm(a.file);
    const kept = keptSomewhere(a.content, await reconcile());
    assert.ok(kept.some(finding => finding.path === a.relative), "the deleted editor save alerts at its path");
  });

  await check("N2b", "moved, with a copy of the same bytes left at its path, then that copy deleted: the loss alerts", async () => {
    const a = await created("N2b", "Allowed/N2b.md", "Template note\n");
    await fsp.rename(a.file, full("Other/N2b-backup.md"));
    await fsp.copyFile(full("Other/N2b-backup.md"), a.file);
    assert.deepEqual(relocatedOf(await reconcile()), []);
    await fsp.rm(a.file);
    stillLost(a, await reconcile());
  });

  await check("N2c", "two creations with the same bytes, B to C then A to B in one run, then B deleted: the loss alerts", async () => {
    const template = "Same template\nSection 1\n";
    const a = await created("N2c-A", "Allowed/N2c-A.md", template);
    const b = await created("N2c-B", "Allowed/N2c-B.md", template);
    await fsp.rename(b.file, full("Other/N2c-C.md"));
    await fsp.rename(a.file, b.file);
    stillLost(a, await reconcile());
    await fsp.rm(b.file);
    const result = await reconcile();
    stillLost(a, result);
    stillLost(b, result);
  });
} finally {
  const failed = outcomes.filter(item => !item.ok);
  console.log(`\n${outcomes.length - failed.length}/${outcomes.length} passed${failed.length ? "; failed: " + failed.map(item => item.id).join(", ") : ""}${skipped.length ? "; skipped: " + skipped.join(", ") : ""}`);
  if (process.env.MCP_TEST_KEEP_STATE !== "1") await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  if (failed.length) process.exitCode = 1;
}
