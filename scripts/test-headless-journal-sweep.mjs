import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import sqlite, { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
const [mode, ...args] = process.argv.slice(2);
const isolation = mode ? undefined : await import("./test-support/isolated-state.mjs");
const fixtureRoot = mode ? undefined : mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "optimike-sweep-"));
if (fixtureRoot) {
  mkdirSync(path.join(fixtureRoot, "vault"));
  process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
  process.env.OBSIDIAN_VAULT = path.join(fixtureRoot, "vault");
}
const { FilesystemNoteBackend, PathLocks, filesystemLockDirectory, filesystemPathLock, filesystemProbeLock, vaultIdentity } =
  await import("../dist/services/operations/filesystemNoteBackend.js");
const { headlessWitnessesAbsent } = await import("../dist/services/operations/headlessJournalWitnesses.js");
const { sweepHeadlessJournal } = await import("../dist/services/operations/headlessJournalSweep.js");
const { ObsidianNoteReplaceJournal } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");
if (mode === "hold" || mode === "hold-probe") {
  const [vault, notePath] = args;
  const binding = vaultIdentity(vault);
  const key = mode === "hold-probe" ? filesystemProbeLock(vault, vault) : filesystemPathLock(notePath);
  await new PathLocks(filesystemLockDirectory(vault, binding)).run(key, async () => {
    const release = once(process, "message");
    process.send("ready");
    await release;
  });
  process.disconnect();
} else if (mode === "interrupt") {
  await sweepHeadlessJournal(...args, () => process.exit(91));
  assert.fail("The sweep did not reach the crash injection point");
} else {
  await testSweep();
}

async function testSweep() {
  const root = fixtureRoot;
  const vault = path.join(root, "vault");
  const state = path.join(root, "state");
  const journalPath = path.join(state, "fixture.sqlite");
  const removedDirectory = journalPath + ".removed";
  for (const directory of [state, removedDirectory]) mkdirSync(directory);
  const env = {
    ...isolation.isolatedStateEnv(), OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
    MCP_HEADLESS_GOVERNED_JOURNAL_PATH: journalPath, TZ: "UTC",
  };
  const script = fileURLToPath(new URL("../dist/headless-journal-maintenance.js", import.meta.url));
  const call = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { env, encoding: "utf8" }));
  const rowStatus = id => {
    const db = new DatabaseSync(journalPath, { readOnly: true });
    try { return db.prepare("SELECT status FROM obsidian_note_replace_plans WHERE operation_id = ?").get(id)?.status; }
    finally { db.close(); }
  };
  const old = Date.now() - 40 * 24 * 60 * 60 * 1000;
  const binding = vaultIdentity(vault);
  const before = "# Retained before image\n";
  const digest = createHash("sha256").update(before).digest("hex");
  const journal = new ObsidianNoteReplaceJournal(journalPath, { now: () => old, plannedRetentionMs: 0 });
  const make = (name, status, copy = before, retainState = false, targetJournal = journal) => {
    const journal = targetJournal;
    const plan = journal.create({ path: name, idempotencyKey: name, requestDigest: digest,
      beforeSha256: digest, afterSha256: digest, nextContent: "Stage", bindingFingerprint: binding,
      ...(retainState ? { projection: { contractVersion: 1, kind: "obsidian.operation.revert",
        publicIdempotencyKey: name, intentDigest: digest, proof: { restoreAbsence: true } } } : {}),
      filesystem: { policyDigest: digest, beforeContent: before } });
    const witness = path.join(vault, `.mcp-write-${plan.operationId}.tmp`);
    writeFileSync(witness, copy);
    const retained = path.join(removedDirectory, plan.operationId + ".md");
    if (retainState) writeFileSync(retained, before);
    if (status === "applying") journal.renewExecutionLease();
    if (status !== "planned") {
      const applying = journal.transition(plan.operationId, ["planned"], "applying");
      if (status === "outcome_unknown" || status === "settled-divergence") {
        journal.recordFilesystemStage(plan.operationId, applying.executionOwner.attemptId, "fixture-staged", digest, before);
        journal.recordFilesystemDivergence(plan.operationId, { sha256: digest, bytesBase64: Buffer.from(before).toString("base64") },
          status === "outcome_unknown" ? { sha256: digest, bytesBase64: Buffer.from(before).toString("base64") } : undefined,
          status === "outcome_unknown" ? "restore-displaced" : undefined);
        journal.confirmFilesystemWitnessCleanup(plan.operationId);
      } else if (status === "committed") journal.commitAfterVerifiedProof(plan.operationId, ["applying"]);
      else if (status === "failed") journal.settleUnpublishedFilesystem(plan.operationId, "failed");
    }
    return { id: plan.operationId, witness, retained };
  };
  let holder;
  try {
    const planned = make("Planned.md", "planned");
    const running = make("Running.md", "applying");
    const recovery = make("Recovery.md", "outcome_unknown");
    const locked = make("Locked.md", "committed", before, true);
    const unproven = make("Only copy.md", "committed", "# Unique displaced edit\n");
    const unknown = path.join(vault, `.mcp-write-${randomUUID()}.tmp`);
    const unrelated = path.join(vault, ".mcp-exchange-backup-a.tmp");
    const probe = path.join(vault, `.mcp-exchange-${randomUUID()}-a.tmp`);
    const recentProbe = path.join(vault, `.mcp-exchange-${randomUUID()}-b.tmp`);
    const outOfScope = path.join(state, `${randomUUID()}.md`);
    const viaLink = path.join(state, `.mcp-exchange-${randomUUID()}-a.tmp`);
    symlinkSync(state, path.join(vault, "Linked"), process.platform === "win32" ? "junction" : "dir");
    for (const file of [unknown, unrelated, probe, recentProbe, outOfScope, viaLink]) writeFileSync(file, "");
    for (const file of [probe, viaLink]) utimesSync(file, old / 1000, old / 1000);
    // The sweep needs an explicit path check. Ordinary writers should still
    // be able to use SQLite when an OS metadata query hits a sharing violation.
    const stateRoot = isolation.isolatedStateDirectory;
    const physicalStateRoot = realpathSync.native(stateRoot);
    const alias = path.join(root, "State Alias");
    symlinkSync(physicalStateRoot, alias, process.platform === "win32" ? "junction" : "dir");
    // On Windows the JS resolver can retain a short-path spelling that the
    // native resolver expands. Simulate the split on both test platforms.
    const originalRealpath = fs.realpathSync;
    fs.realpathSync = Object.assign(filename =>
      path.relative(stateRoot, String(filename)) === "" ? alias : originalRealpath(filename),
    { native: originalRealpath.native });
    syncBuiltinESMExports();
    let lockDirectory;
    try {
      lockDirectory = filesystemLockDirectory(vault, binding);
      const relative = path.relative(physicalStateRoot, lockDirectory);
      assert.ok(!path.isAbsolute(relative) && !relative.startsWith(".."), "The lock is below the physical state directory");
    } finally {
      fs.realpathSync = originalRealpath;
      syncBuiltinESMExports();
    }
    const locks = new PathLocks(lockDirectory);
    const originalLstat = fs.lstatSync;
    fs.lstatSync = (filename, ...options) => {
      if (path.dirname(String(filename)) === lockDirectory) {
        throw Object.assign(new Error("Synthetic sharing violation"), { code: "EPERM" });
      }
      return originalLstat(filename, ...options);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(await locks.run(filesystemPathLock("Locked.md"), async () => "acquired"), "acquired");
      await assert.rejects(locks.tryRun(filesystemPathLock("Locked.md"), async () => assert.fail("Unverified lock")), { code: "EPERM" });
    } finally {
      fs.lstatSync = originalLstat;
      syncBuiltinESMExports();
    }
    assert.equal(spawnSync(process.execPath, [script], { env }).status, 1, "The sweep requires an explicit action");
    assert.equal(existsSync(probe), true);

    const preview = call("--dry-run");
    assert.deepEqual(preview.entries.map(entry => entry.id ?? entry.path).sort(), [path.basename(probe), locked.id].sort());
    assert.equal(existsSync(probe), true, "The preview lists the probe without removing it");
    assert.equal(existsSync(locked.witness), true, "The preview lists expired evidence without removing it");

    holder = fork(new URL(import.meta.url), ["hold", vault, "Locked.md"], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const [ready] = await once(holder, "message");
    assert.equal(ready, "ready");
    assert.deepEqual(call("--apply", preview.planDigest), { mode: "apply", removed: 1, skipped: 1, skipReasons: { lock_busy: 1 } });
    const released = once(holder, "exit");
    holder.send("release");
    assert.deepEqual(await released, [0, null]);
    assert.equal(existsSync(locked.witness), true);
    assert.equal(rowStatus(locked.id), "committed");

    const beforeCrash = call("--dry-run");
    const child = fork(new URL(import.meta.url), ["interrupt", vault, journalPath, beforeCrash.planDigest],
      { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    assert.deepEqual(await once(child, "exit"), [91, null]);
    assert.equal(existsSync(locked.witness), false);
    assert.equal(readFileSync(locked.retained, "utf8"), before);
    assert.equal(rowStatus(locked.id), "committed", "The journal still owns the evidence after an interrupted sweep");
    const stale = spawnSync(process.execPath, [script, "--apply", beforeCrash.planDigest], { env, encoding: "utf8" });
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /preview changed/u);
    const retry = call("--dry-run");
    assert.deepEqual(call("--apply", retry.planDigest), { mode: "apply", removed: 1, skipped: 0 });
    assert.equal(existsSync(locked.retained), false);
    assert.equal(rowStatus(locked.id), undefined);
    assert.deepEqual(call("--dry-run").entries, []);

    for (const [entry, status] of [[planned, "planned"], [running, "applying"], [recovery, "outcome_unknown"], [unproven, "committed"]]) {
      assert.equal(existsSync(entry.witness), true, status);
      assert.equal(rowStatus(entry.id), status);
    }
    for (const file of [unknown, unrelated, recentProbe, outOfScope, viaLink]) assert.equal(existsSync(file), true);

    const failed = make("Missing.md", "failed");
    const backup = failed.witness.replace(/\.tmp$/u, ".bak");
    renameSync(failed.witness, backup);
    const kept = call("--dry-run");
    assert.equal(kept.entries.find(entry => entry.id === failed.id).skipReason, "backup_is_only_vault_copy");
    assert.deepEqual(call("--apply", kept.planDigest), { mode: "apply", removed: 0, skipped: 1,
      skipReasons: { backup_is_only_vault_copy: 1 } });
    assert.equal(readFileSync(backup, "utf8"), before);
    assert.equal(rowStatus(failed.id), "failed");

    if (process.platform === "win32") {
      const busy = make("A Busy.md", "committed");
      const free = make("Z Free.md", "committed");
      const windowsPreview = call("--dry-run");
      const koffi = (await import("koffi")).default;
      const kernel = koffi.load("kernel32.dll");
      const open = kernel.func("void * __stdcall CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)");
      const close = kernel.func("bool __stdcall CloseHandle(void *handle)");
      // FILE_SHARE_READ | FILE_SHARE_WRITE, deliberately without FILE_SHARE_DELETE.
      const handle = open(busy.witness, 0x80000000, 3, null, 3, 0x80, null);
      assert.equal(koffi.address(handle) === 0xffffffffffffffffn, false);
      try {
        assert.deepEqual(call("--apply", windowsPreview.planDigest), { mode: "apply", removed: 1, skipped: 2,
          skipReasons: { windows_file_locked_or_denied: 1, backup_is_only_vault_copy: 1 } });
        assert.equal(readFileSync(busy.witness, "utf8"), before);
        assert.equal(rowStatus(busy.id), "committed");
        assert.equal(existsSync(free.witness), false);
        assert.equal(rowStatus(free.id), undefined);
      } finally { close(handle); }
    }

    const replaced = path.join(vault, "Missing.md");
    writeFileSync(replaced, "# Unrelated recreated note\n");
    let replacementPreview = call("--dry-run");
    assert.equal(replacementPreview.entries.find(entry => entry.id === failed.id).skipReason, "note_replaced_since_operation");
    const replacementResult = call("--apply", replacementPreview.planDigest);
    assert.equal(replacementResult.skipReasons.note_replaced_since_operation, 1);
    assert.equal(readFileSync(backup, "utf8"), before);
    assert.equal(rowStatus(failed.id), "failed");
    writeFileSync(replaced, before);
    replacementPreview = call("--dry-run");
    const matching = replacementPreview.entries.find(entry => entry.id === failed.id);
    assert.ok(matching && matching.skipReason === undefined, "The expected before image makes the backup eligible");
    writeFileSync(replaced, "# Unrelated recreated note\n");

    if (process.platform === "linux") {
      const denied = make("A Denied.md", "committed");
      const free = make("Z Unblocked.md", "committed");
      const permissionsPreview = await sweepHeadlessJournal(vault, journalPath);
      const originalUnlink = fs.unlinkSync;
      fs.unlinkSync = filename => {
        if (filename === denied.witness) throw Object.assign(new Error("Synthetic access denial"), { code: "EACCES" });
        originalUnlink(filename);
      };
      syncBuiltinESMExports();
      try {
        assert.deepEqual(await sweepHeadlessJournal(vault, journalPath, permissionsPreview.planDigest), {
          mode: "apply", removed: 1, skipped: 2,
          skipReasons: { file_access_denied: 1, note_replaced_since_operation: 1 },
        });
        assert.equal(readFileSync(denied.witness, "utf8"), before);
        assert.equal(rowStatus(denied.id), "committed");
        assert.equal(existsSync(free.witness), false);
        assert.equal(rowStatus(free.id), undefined);
      } finally {
        fs.unlinkSync = originalUnlink;
        syncBuiltinESMExports();
      }
    }

    holder = fork(new URL(import.meta.url), ["hold-probe", vault], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const [probeReady] = await once(holder, "message");
    assert.equal(probeReady, "ready");
    const backend = new FilesystemNoteBackend(vault, journalPath, journal);
    await backend.restoreInterruptedReplacements();
    assert.equal(existsSync(recentProbe), true, "Startup skips the active probe directory");
    const probeReleased = once(holder, "exit");
    holder.send("release");
    assert.deepEqual(await probeReleased, [0, null]);
    await backend.restoreInterruptedReplacements();
    assert.equal(existsSync(recentProbe), false, "Startup cleans an abandoned empty exchange probe");
    for (const file of [backup, unknown, unrelated, outOfScope, viaLink]) assert.equal(existsSync(file), true);

    const offlinePath = path.join(state, "offline journal.sqlite");
    const offline = new ObsidianNoteReplaceJournal(offlinePath, { now: () => old });
    offline.close();
    assert.deepEqual(["-wal", "-shm"].map(suffix => existsSync(offlinePath + suffix)), [false, false]);
    const dbBefore = readFileSync(offlinePath);
    const originalDatabaseSync = sqlite.DatabaseSync;
    const previewPaths = [];
    let uriUnsupported = false;
    sqlite.DatabaseSync = class extends originalDatabaseSync {
      constructor(filename, options) {
        assert.equal(typeof filename, "string", "Node 22.12 requires a string database location");
        previewPaths.push(filename);
        if (uriUnsupported && filename.startsWith("file:")) {
          throw Object.assign(new Error("SQLite URI unavailable"), { errcode: 14 });
        }
        assert.equal(options.readOnly, true);
        super(filename, options);
      }
    };
    syncBuiltinESMExports();
    try {
      const offlinePreview = await sweepHeadlessJournal(vault, offlinePath);
      assert.equal(offlinePreview.mode, "dry-run");
      assert.deepEqual(await sweepHeadlessJournal(vault, offlinePath, offlinePreview.planDigest), { mode: "apply", removed: 0, skipped: 0 });
      assert.equal(previewPaths.length, 2);
      for (const filename of previewPaths) {
        const url = new URL(filename);
        assert.equal(url.protocol, "file:");
        assert.equal(url.searchParams.get("mode"), "ro");
        assert.equal(url.searchParams.get("immutable"), "1");
      }
      assert.deepEqual(["-wal", "-shm"].map(suffix => existsSync(offlinePath + suffix)), [false, false]);
      uriUnsupported = true;
      assert.equal((await sweepHeadlessJournal(vault, offlinePath)).planDigest, offlinePreview.planDigest);
      assert.equal(previewPaths.at(-1), offlinePath);
    } finally {
      sqlite.DatabaseSync = originalDatabaseSync;
      syncBuiltinESMExports();
    }
    assert.deepEqual(readFileSync(offlinePath), dbBefore);
    if (existsSync(offlinePath + "-wal")) assert.equal(readFileSync(offlinePath + "-wal").length, 0);

    const retentionPath = path.join(state, "retention.sqlite");
    const historical = new ObsidianNoteReplaceJournal(retentionPath, { now: () => old });
    const expired = make("No artefact.md", "committed", before, false, historical);
    const keptWitness = make("Has artefact.md", "committed", before, false, historical);
    const settled = make("Settled.md", "settled-divergence", before, false, historical);
    const pending = make("Still recoverable.md", "outcome_unknown", before, false, historical);
    for (const row of [expired, settled, pending]) rmSync(row.witness);
    const logical = "Caf\u00e9 Folder/Note.md";
    const physical = "Cafe\u0301 Folder/Note.md";
    mkdirSync(path.join(vault, path.dirname(physical)));
    const aliasPlan = historical.create({ path: logical, idempotencyKey: logical, requestDigest: digest,
      beforeSha256: digest, afterSha256: digest, nextContent: "Stage", bindingFingerprint: binding,
      filesystem: { policyDigest: digest, beforeContent: before } });
    const aliasApplying = historical.transition(aliasPlan.operationId, ["planned"], "applying");
    historical.recordFilesystemStage(aliasPlan.operationId, aliasApplying.executionOwner.attemptId,
      "fixture-staged", digest, before, "exchange", physical);
    historical.commitAfterVerifiedProof(aliasPlan.operationId, ["applying"]);
    const aliasWitness = path.join(vault, path.dirname(physical), `.mcp-write-${aliasPlan.operationId}.tmp`);
    writeFileSync(aliasWitness, before);
    historical.close();
    const retention = new ObsidianNoteReplaceJournal(retentionPath, {
      filesystemWitnessesAbsent: plan => headlessWitnessesAbsent(vault, retentionPath, plan),
    });
    try {
      assert.equal(retention.get(expired.id), undefined);
      assert.equal(retention.get(settled.id), undefined);
      assert.equal(retention.get(keptWitness.id)?.status, "committed");
      assert.equal(readFileSync(keptWitness.witness, "utf8"), before);
      assert.equal(retention.get(pending.id)?.status, "outcome_unknown");
      assert.equal(retention.get(aliasPlan.operationId)?.status, "committed", "Keep a witness at the recorded physical spelling");
    } finally { retention.close(); }
    const aliasPreview = await sweepHeadlessJournal(vault, retentionPath);
    assert.ok(aliasPreview.entries.some(entry => entry.id === aliasPlan.operationId && entry.files.length === 1),
      "List the staged physical witness in the sweep");
    console.log("PASS: headless journal sweep previews, preserves recoverable and locked work, and resumes safely after a crash");
  } finally {
    if (holder?.connected) {
      const exit = once(holder, "exit");
      holder.send("release");
      await exit;
    }
    journal.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
