import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createFilesystemWriteAuthority, filesystemLockDirectory } from "../dist/services/operations/headlessWriteAuthority.js";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { readHeadlessSyncWriteVerdict } from "../dist/services/upstreamSyncReceipt.js";

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "sync-admission-")));
const vault = path.join(scratch, "vault");
const state = path.join(scratch, "state");
const receiptPath = path.join(scratch, "receipt.json");
const note = path.join(vault, "Example.md");
const original = Buffer.from("# Synthetic note\r\n");
const iso = (epoch) => new Date(epoch).toISOString();
const workerEnvironment = [
  "NODE_OPTIONS", "SYNC_FIXTURE_RECEIPT", "SYNC_FIXTURE_LOCK", "SYNC_FIXTURE_SWAP_ROOT",
  "SYNC_FIXTURE_EXPIRE_LOCK", "OBSIDIAN_RUNTIME_MODE", "OBSIDIAN_VAULT", "OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS",
];
const originalEnvironment = workerEnvironment.map(name => process.env[name]);

try {
  await mkdir(vault);
  process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
  process.env.OBSIDIAN_VAULT = vault;
  delete process.env.OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS;
  const { config } = await import("../dist/config/index.js");
  const { checkConfiguredHeadlessSyncWrite } = await import("../dist/services/upstreamSyncEvidence.js");
  await writeFile(note, original, { mode: 0o640 });
  const modeBefore = (await stat(note)).mode;
  const authority = createFilesystemWriteAuthority(vault, state);
  const vaultBinding = await syncVaultBinding(vault);
  const receiptAt = (now) => ({
    version: 3,
    vaultBinding,
    clientBinding: "a".repeat(64),
    heartbeatAt: iso(now),
    state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 20_000), completedAt: iso(now - 1_000) },
  });
  const putReceipt = (value, filename = receiptPath) => writeFile(filename, JSON.stringify(value), "utf8");
  const check = () => checkConfiguredHeadlessSyncWrite(authority);
  const read = (filename, now) => readHeadlessSyncWriteVerdict(vault, filename, 60, () => now);
  const fresh = receiptAt(Date.now());
  await putReceipt(fresh);

  config.upstreamSyncHeartbeatFile = receiptPath;
  config.upstreamSyncWriteMaxAgeSeconds = 60;
  config.mcpWriteMode = "guarded";
  for (const mode of ["live", "hybrid", "headless-readonly", "headless-guarded"]) {
    config.obsidianRuntimeMode = mode;
    assert.equal((await check()).refusal, "disabled", mode);
  }
  config.obsidianRuntimeMode = "headless-filesystem";
  config.mcpWriteMode = "readonly";
  assert.equal((await check()).refusal, "disabled", "explicit read-only policy");
  config.mcpWriteMode = "guarded";
  config.upstreamSyncWriteMaxAgeSeconds = undefined;
  assert.equal((await check()).refusal, "disabled", "removing the write-age opt-in revokes admission");
  await assert.rejects(stat(state), { code: "ENOENT" }, "disabled checks leave no lock or journal");

  config.upstreamSyncWriteMaxAgeSeconds = 60;
  const lockDirectory = filesystemLockDirectory(vault, authority.binding, state);
  const lockPath = path.join(lockDirectory, "vault.sqlite");
  const lockProbe = path.join(scratch, "lock-probe.mjs");
  // In the real worker, check SQLite contention at the receipt open itself.
  // This detects read-ahead even if the worker subsequently takes the lock.
  await writeFile(lockProbe, [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { DatabaseSync } from "node:sqlite";',
    'const open = fs.promises.open;',
    'fs.promises.open = async function (file, ...args) {',
    '  if (file === process.env.SYNC_FIXTURE_RECEIPT) {',
    '    const contender = new DatabaseSync(process.env.SYNC_FIXTURE_LOCK);',
    '    let busy = false;',
    '    try { contender.exec("BEGIN IMMEDIATE"); }',
    '    catch (error) { busy = error.errcode % 256 === 5; }',
    '    finally { contender.close(); }',
    '    if (!busy) throw Error("Receipt opened without the vault write lock");',
    '    if (process.env.SYNC_FIXTURE_SWAP_ROOT) {',
    '      const root = process.env.SYNC_FIXTURE_SWAP_ROOT;',
    '      fs.renameSync(root, root + "-moved");',
    '      fs.mkdirSync(root);',
    '    }',
    '    if (process.env.SYNC_FIXTURE_EXPIRE_LOCK) {',
    '      const now = performance.now.bind(performance);',
    '      Object.defineProperty(performance, "now", { value: () => now() + 120_000 });',
    '    }',
    '  }',
    '  return open.call(this, file, ...args);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"), "utf8");
  process.env.NODE_OPTIONS = [originalEnvironment[0], "--import=" + pathToFileURL(lockProbe).href].filter(Boolean).join(" ");
  process.env.SYNC_FIXTURE_RECEIPT = receiptPath;
  process.env.SYNC_FIXTURE_LOCK = lockPath;
  // The worker gets everything it needs via IPC. This environment would
  // reject a configuration import in the worker, even with no .env file.
  process.env.OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS = "invalid";
  assert.equal((await check()).refusal, undefined, "a v3 proof is read with the vault lock held");
  delete process.env.OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS;

  process.env.SYNC_FIXTURE_SWAP_ROOT = vault;
  try {
    await assert.rejects(check(), error => error.details?.reasonCode === "headless_vault_root_changed",
      "reject a vault root replaced during the receipt read");
  } finally {
    delete process.env.SYNC_FIXTURE_SWAP_ROOT;
  }
  await rm(vault, { recursive: true });
  await rename(vault + "-moved", vault);

  process.env.SYNC_FIXTURE_EXPIRE_LOCK = "1";
  try {
    await assert.rejects(check(), error => error.details?.reasonCode === "headless_vault_lock_overdue",
      "reject a receipt read that exceeds the lock deadline");
  } finally {
    delete process.env.SYNC_FIXTURE_EXPIRE_LOCK;
  }
  if (originalEnvironment[0] === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = originalEnvironment[0];

  const holder = new DatabaseSync(lockPath);
  try {
    holder.exec("BEGIN IMMEDIATE");
    // The worker refuses before it holds the lock: its answer proves that nothing was written. Without that proof an
    // apply that meets a busy lock is recorded `outcome_unknown` instead of refused.
    await assert.rejects(checkConfiguredHeadlessSyncWrite(authority, { waitMs: 0 }),
      error => error.details?.reasonCode === "headless_vault_lock_busy" && error.details?.mutationMayHaveApplied === false);
  } finally {
    holder.close();
  }

  await putReceipt({ ...fresh, state: "running" });
  assert.equal((await check()).refusal, "running");
  await rm(receiptPath);
  assert.equal((await check()).refusal, "evidence_unavailable", "a fresh verdict is required after the prior success");
  await assert.rejects(stat(authority.journal), { code: "ENOENT" }, "checking admission does not open the operation journal");
  assert.deepEqual(await readdir(vault), ["Example.md"]);
  assert.deepEqual(await readFile(note), original);
  assert.equal((await stat(note)).mode, modeBefore);

  const fakeNow = Date.parse("2030-01-02T03:04:05.000Z");
  const valid = receiptAt(fakeNow);
  const pullsFrom = (age) => ({ startedAt: iso(fakeNow - age), completedAt: iso(fakeNow - 1_000) });
  const cases = [
    ["v2 even with a client binding", { version: 2 }, "evidence_unavailable"],
    ["unknown version", { version: 4 }, "evidence_unavailable"],
    ["wrong vault", { vaultBinding: "b".repeat(64) }, "evidence_unavailable"],
    ["missing client binding", { clientBinding: undefined }, "evidence_unavailable"],
    ["invalid calendar date", { heartbeatAt: "2030-02-31T12:00:00.000Z" }, "evidence_unavailable"],
    ["future heartbeat", { heartbeatAt: iso(fakeNow + 1) }, "evidence_unavailable"],
    ["pull started after completion", { lastSuccessfulPull: { startedAt: iso(fakeNow - 1_000), completedAt: iso(fakeNow - 2_000) } }, "evidence_unavailable"],
    ["pull completed after heartbeat", { lastSuccessfulPull: { ...pullsFrom(1000), completedAt: iso(fakeNow + 1) } }, "evidence_unavailable"],
    ["no successful pull", { lastSuccessfulPull: null }, "evidence_unavailable"],
    ["running without an earlier pull", { state: "running", lastSuccessfulPull: null }, "running"],
    ["error", { state: "error" }, "error"],
    ["stalled takes priority over running", { state: "running", heartbeatAt: iso(fakeNow - 600_001),
      lastSuccessfulPull: { startedAt: iso(fakeNow - 610_000), completedAt: iso(fakeNow - 608_000) } }, "stalled"],
    ["at the write-age boundary", { lastSuccessfulPull: pullsFrom(60_000) }, undefined],
    ["one millisecond past the write-age boundary", { lastSuccessfulPull: pullsFrom(60_001) }, "pull_too_old", "current"],
  ];
  for (const [label, patch, refusal, readState] of cases) {
    await putReceipt({ ...valid, ...patch });
    const verdict = await read(receiptPath, fakeNow);
    assert.equal(verdict.refusal, refusal, label);
    if (readState) assert.equal(verdict.evidence.upstreamSync, readState, label);
  }
  await putReceipt(valid);
  assert.equal((await readHeadlessSyncWriteVerdict(vault, receiptPath, 600, () => fakeNow)).refusal, undefined, "the largest write age");
  assert.equal((await readHeadlessSyncWriteVerdict(vault, receiptPath, 601, () => fakeNow)).refusal, "disabled", "an age above the stall window");
  const inside = path.join(vault, "internal.json");
  await putReceipt(valid, inside);
  assert.equal((await read(inside, fakeNow)).refusal, "evidence_unavailable", "reject a receipt inside the vault");
  await rm(receiptPath);
  await link(inside, receiptPath);
  assert.equal((await read(receiptPath, fakeNow)).refusal, "evidence_unavailable", "reject an external hard link");
  await rm(receiptPath);
  await rm(inside);
  await putReceipt(valid);
  const symbolicReceipt = path.join(scratch, "symbolic-receipt.json");
  const receipts = path.join(scratch, "receipts");
  const linkedDirectory = path.join(scratch, "linked-directory");
  const windows = process.platform === "win32";
  await mkdir(receipts);
  await putReceipt(valid, path.join(receipts, "receipt.json"));
  for (const [label, target, alias, type] of [
    ["file symlink", receiptPath, symbolicReceipt, "file"],
    [windows ? "parent junction" : "parent symlink", receipts, linkedDirectory, windows ? "junction" : "dir"],
  ]) {
    try {
      await symlink(target, alias, type);
    } catch (error) {
      if (!windows || !["EPERM", "EACCES"].includes(error.code)) throw error;
      console.log("SKIP " + label + ": " + error.code);
      continue;
    }
    const filename = type === "file" ? alias : path.join(alias, "receipt.json");
    assert.equal((await read(filename, fakeNow)).refusal, "evidence_unavailable", "reject a receipt behind a " + label);
  }
  const cwd = process.cwd();
  try {
    process.chdir(scratch);
    assert.equal((await read(path.basename(receiptPath), fakeNow)).refusal, "evidence_unavailable", "reject a relative receipt path");
  } finally {
    process.chdir(cwd);
  }

  // Run the external producer against a fake CLI. The fake pull checks the
  // on-disk running receipt before returning, so ordering needs no timing guesses.
  const cli = path.join(scratch, "fake-obsidian-sync.mjs");
  await writeFile(cli, [
    'import assert from "node:assert/strict";',
    'import { readFile, writeFile } from "node:fs/promises";',
    'const [command, flag, vault, json] = process.argv.slice(2);',
    'const { SYNC_FIXTURE_VAULT, SYNC_FIXTURE_RECEIPT, SYNC_FIXTURE_OUTCOME, SYNC_FIXTURE_MARKER } = process.env;',
    'assert.equal(flag, "--path");',
    'assert.equal(vault, SYNC_FIXTURE_VAULT);',
    'if (command === "sync-status") {',
    '  assert.equal(json, "--json");',
    '  const moved = SYNC_FIXTURE_OUTCOME === "changed" && await readFile(SYNC_FIXTURE_MARKER).then(() => true, () => false);',
    '  console.log(JSON.stringify({ vaultId: "a".repeat(32), vaultPath: vault, syncMode: "pull-only", configDir: moved ? "second" : "first" }));',
    '} else {',
    '  assert.equal(command, "sync");',
    '  const receipt = JSON.parse(await readFile(SYNC_FIXTURE_RECEIPT, "utf8"));',
    '  assert.equal(receipt.state, "running");',
    '  await writeFile(SYNC_FIXTURE_MARKER, JSON.stringify(receipt));',
    '  if (SYNC_FIXTURE_OUTCOME === "failed") process.exitCode = 3;',
    '}',
  ].join("\n"), "utf8");
  await rm(receiptPath);
  const marker = path.join(scratch, "observed-running.json");
  const receipt = async (file = receiptPath) => JSON.parse(await readFile(file, "utf8"));
  const produce = (outcome, output = receiptPath) => promisify(execFile)(process.execPath, [
    "scripts/obsidian-sync-heartbeat.mjs", "--vault", vault, "--heartbeat", output, "--ob-cli", cli, "--timeout-seconds", "30",
  ], { env: { ...process.env, SYNC_FIXTURE_VAULT: vault, SYNC_FIXTURE_OUTCOME: outcome, SYNC_FIXTURE_MARKER: marker } });

  await produce("ok");
  const running = await receipt(marker);
  assert.equal(running.version, 3);
  assert.equal(running.lastSuccessfulPull, null);
  const good = await receipt();
  assert.equal(good.state, "ok");
  assert.equal(good.vaultBinding, vaultBinding);
  assert.equal(good.lastSuccessfulPull.startedAt, running.heartbeatAt);
  assert.equal((await check()).refusal, undefined, "the producer emits evidence the locked reader admits");

  await assert.rejects(produce("failed"), /Sync did not complete successfully/u);
  assert.deepEqual((await receipt(marker)).lastSuccessfulPull, good.lastSuccessfulPull);
  assert.deepEqual((await receipt()).lastSuccessfulPull, good.lastSuccessfulPull);
  assert.equal((await check()).refusal, "error");

  await rm(marker);
  await assert.rejects(produce("changed"), /Sync did not complete successfully/u);
  assert.equal((await receipt()).state, "error", "a changed client binding does not publish success");
  await assert.rejects(produce("ok", inside), /heartbeat must be outside the vault/u);
  await assert.rejects(stat(inside), { code: "ENOENT" });
  assert.deepEqual(await readFile(note), original);
  assert.equal((await stat(note)).mode, modeBefore);

  const configProbe = [
    'import { config } from "./dist/config/index.js";',
    'console.log(JSON.stringify(config.upstreamSyncWriteMaxAgeSeconds ?? null));',
  ].join("\n");
  const readThreshold = (mode, age, policy = "guarded") => promisify(execFile)(process.execPath, [
    "--input-type=module", "--eval", configProbe,
  ], { env: {
    ...process.env, OBSIDIAN_RUNTIME_MODE: mode, MCP_WRITE_MODE: policy,
    OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: age,
  } });
  for (const mode of ["hybrid", "headless-readonly", "headless-guarded"]) {
    assert.equal((await readThreshold(mode, "invalid")).stdout.trim(), "null", mode);
  }
  assert.equal((await readThreshold("headless-filesystem", "invalid", "readonly")).stdout.trim(), "null");
  assert.equal((await readThreshold("headless-filesystem", "600")).stdout.trim(), "600");
  for (const age of ["", "0", "1.5", "601", "invalid"]) {
    await assert.rejects(readThreshold("headless-filesystem", age), /Invalid environment configuration/u);
  }

  console.log("PASS: locked Sync write admission, fail-closed freshness, and external v3 producer.");
} finally {
  workerEnvironment.forEach((name, index) => {
    if (originalEnvironment[index] === undefined) delete process.env[name];
    else process.env[name] = originalEnvironment[index];
  });
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
