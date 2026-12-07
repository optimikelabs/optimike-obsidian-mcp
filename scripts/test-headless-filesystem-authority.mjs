import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { access, link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createFilesystemWriteAuthority, defaultFilesystemAuthorityStateDirectory, filesystemJournalPath, filesystemLockDirectory, superviseFilesystemWrite } from "../dist/services/operations/headlessWriteAuthority.js";
import { executeFilesystemWrite } from "../dist/services/operations/filesystemWriteEffect.js";
import { operationDigest } from "../dist/services/operations/contract.js";
import { HeadlessOperationJournal } from "../dist/services/operations/headlessOperationJournal.js";
import { readFilesystemDatePolicy, sealFilesystemDates } from "../dist/services/operations/filesystemDatePolicy.js";
import { vaultTimeZone } from "../dist/services/vaultTimeZone.js";

async function overwritePage(file, pageSize, page, length = pageSize) {
  const handle = await open(file, "r+");
  try { await handle.write(Buffer.alloc(length, 0xff), 0, length, (page - 1) * pageSize); }
  finally { await handle.close(); }
}

async function damageFreePage(file) {
  const db = new DatabaseSync(file);
  let pageSize;
  try {
    pageSize = db.prepare("PRAGMA page_size").get().page_size;
    db.exec("CREATE TABLE fixture_freelist (payload BLOB); INSERT INTO fixture_freelist VALUES (zeroblob(262144)); DELETE FROM fixture_freelist;");
  } finally { db.close(); }
  const bytes = await readFile(file);
  const trunk = bytes.readUInt32BE(32);
  assert.ok(trunk > 1, "the fixture needs a freelist page outside the SQLite header");
  await overwritePage(file, pageSize, trunk, 16);
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    assert.notEqual(reader.prepare("PRAGMA integrity_check(1)").get().integrity_check, "ok",
      "SQLite must detect a partially corrupted image database");
  } finally { reader.close(); }
}

async function withTransientSqliteError(directory, sql, errcode, effect) {
  const preload = path.join(directory, "sqlite-fault.mjs");
  await writeFile(preload, [
    'import { DatabaseSync } from "node:sqlite";',
    "const prepare = DatabaseSync.prototype.prepare;",
    "DatabaseSync.prototype.prepare = function (sql) {",
    "  if (sql === " + JSON.stringify(sql) + ") {",
    "    DatabaseSync.prototype.prepare = prepare;",
    '    throw Object.assign(new Error("synthetic transient SQLite failure"), { errcode: ' + errcode + " });",
    "  }",
    "  return prepare.call(this, sql);",
    "};",
  ].join("\n"));
  const old = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [old, "--import=" + pathToFileURL(preload).href].filter(Boolean).join(" ");
  try { return await effect(); }
  finally {
    if (old === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = old;
  }
}

async function testAuthority(scratch) {
  const root = path.join(scratch, "vault");
  const profileOne = path.join(scratch, "profile-one");
  const profileTwo = path.join(scratch, "profile-two");
  process.env.MCP_STATE_DIR = profileOne;
  const state = defaultFilesystemAuthorityStateDirectory();
  await mkdir(root);
  const note = path.join(root, "Original.md");
  await writeFile(note, "# Original\n");
  const authority = createFilesystemWriteAuthority(root);
  for (const component of ["Dropbox", "Google Drive", "iCloudDrive"]) {
    assert.throws(() => createFilesystemWriteAuthority(root, path.join(scratch, component, "private")),
      /outside known synchronization roots/u, "known provider root must be rejected");
  }
  const oldOnedrive = process.env.OneDrive;
  process.env.OneDrive = path.join(scratch, "CustomSyncedFixture");
  try {
    assert.throws(() => createFilesystemWriteAuthority(root, path.join(process.env.OneDrive, "private")),
      /outside known synchronization roots/u, "environment sync root must be rejected");
  } finally {
    if (oldOnedrive === undefined) delete process.env.OneDrive;
    else process.env.OneDrive = oldOnedrive;
  }
  assert.throws(() => createFilesystemWriteAuthority(root, path.join(scratch, "OneDrive - Fixture", "state")),
    /outside known synchronization roots/u);

  const lockPath = filesystemLockDirectory(authority.root, authority.binding, state);
  if (!process.argv.includes("--effects-only") && !process.argv.includes("--disconnect-only")) {
    const client = new Client({ name: "dormant-headless-authority-fixture", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...process.env,
          OBSIDIAN_RUNTIME_MODE: "headless-filesystem",
          OBSIDIAN_VAULT: root,
          OBSIDIAN_ENABLE_CACHE: "false",
          OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_API_KEY: "",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
          MCP_TRANSPORT_TYPE: "stdio",
          MCP_PROTOCOL_MODE: "legacy",
          MCP_WRITE_MODE: "guarded",
          MCP_TOOL_PROFILE: "full",
          MCP_LOG_LEVEL: "error",
          SEMANTIC_SEARCH_PREWARM: "false",
          MCP_STATE_DIR: profileOne,
        },
      }));
      const tools = (await client.listTools()).tools.map(entry => entry.name);
      assert.ok(tools.includes("obsidian_update_note"), "the existing guarded filesystem tool remains registered");
    } finally {
      await client.close();
    }
  }
  await assert.rejects(access(lockPath), { code: "ENOENT" }, "default server startup must not start a vault write lock");
  const stateFiles = await readdir(state, { recursive: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  assert.deepEqual(stateFiles, [], "default startup must not create authority state or a journal in the shared application state");
  assert.equal(await readFile(note, "utf8"), "# Original\n");

  const alias = path.join(scratch, "alias");
  await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
  assert.equal(createFilesystemWriteAuthority(alias, state).binding, authority.binding);
  const inside = path.join(scratch, "inside-alias");
  await symlink(root, inside, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => filesystemJournalPath(root, path.join(inside, "future", "journal.sqlite")), /outside the vault/u);
  assert.throws(() => createFilesystemWriteAuthority(root, inside), /outside the vault/u);

  process.env.MCP_STATE_DIR = profileTwo;
  const second = createFilesystemWriteAuthority(alias);
  assert.equal(second.journal, authority.journal, "profiles must share recovery state for the same physical vault");

  const initialRow = { id: "1".repeat(64), key: "2".repeat(64),
    phase: "planned", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const hash = value => createHash("sha256").update(value).digest("hex");
  const originalBytes = Buffer.from("# Original\n");
  const replacement = Buffer.from("# Replacement\n");
  const command = { kind: "replace", operationId: initialRow.id, relativePath: "Original.md",
    expectedBefore: hash(originalBytes), bytes: replacement };
  const plan = { ...initialRow, payload: { planDigest: operationDigest(["replace", command.relativePath, command.expectedBefore, hash(replacement)]) } };

  class ProcessFixture extends EventEmitter {
    connected = true;
    signals = [];
    kills = [];
    send(message, callback) { this.signals.push(message); callback?.(); }
    kill(signal) { this.kills.push(signal); }
  }
  const fixtureRequest = { command, context: authority, lockDirectory: lockPath, holdMs: 10, waitMs: 0 };
  const writes = new HeadlessOperationJournal(authority);

  // Pause the real worker after fsync of the stage, before its atomic rename.
  // This preload is scoped to the synthetic fixture and never used by runtime.
  const loader = path.join(scratch, "stall-before-publication.mjs");
  const preload = path.join(scratch, "register-stall.mjs");
  await writeFile(loader, `
    export async function load(url, context, next) {
      const loaded = await next(url, context);
      if (!url.endsWith("/filesystemWriteEffect.js")) return loaded;
      const source = Buffer.from(loaded.source).toString("utf8");
      const anchor = "await checkpoint();";
      if (!source.includes(anchor)) throw new Error("Missing staged effect boundary");
      // The bounded stall blocks the event loop, so the worker cannot honour cancellation.
      const stall = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); ";
      let injected = stall;
      if (process.env.HEADLESS_FIXTURE_EXTERNAL) {
        injected = '(await import("node:fs")).writeFileSync(target, "# External edit" + String.fromCharCode(10)); ';
      } else if (process.env.HEADLESS_FIXTURE_PORT) {
        const report = \`
          const { createConnection } = await import("node:net");
          const socket = createConnection({ host: "127.0.0.1", port: Number(process.env.HEADLESS_FIXTURE_PORT) });
          await new Promise((resolve, reject) => {
            socket.once("error", reject);
            socket.end(stage, resolve);
          });
        \`;
        injected = process.env.HEADLESS_FIXTURE_STUCK ? report + stall
          : 'const disconnected = new Promise(resolve => process.once("disconnect", resolve));' + report + "await disconnected;";
      }
      return { ...loaded, source: source.replace(anchor, injected + anchor) };
    }
  `);
  // A stuck worker's own clock stands still: it never reaches its cooperative
  // deadline by itself, whatever the speed of the machine.
  await writeFile(preload, [
    'import { register } from "node:module";',
    'register("./stall-before-publication.mjs", import.meta.url);',
    "if (process.env.HEADLESS_FIXTURE_STUCK) { const now = performance.now(); performance.now = () => now; }",
  ].join("\n"));
  const fixtureOptions = [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload).href].filter(Boolean).join(" ");

  // Receive the exact stage path after fsync, then stop the worker.
  async function interruptStagedWorker(start, stop, inspect = async () => {}) {
    const server = createServer();
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const connection = once(server, "connection", { signal: AbortSignal.timeout(10_000) });
      const child = start({ ...process.env, NODE_OPTIONS: fixtureOptions, HEADLESS_FIXTURE_PORT: String(server.address().port) });
      const exited = once(child, "exit");
      try {
        const [socket] = await Promise.race([connection, exited.then(() => {
          throw new Error("Fixture process exited before staging");
        })]);
        let stage = "";
        try {
          socket.setEncoding("utf8");
          socket.setTimeout(10_000, () => socket.destroy(new Error("Fixture did not send its staged path")));
          for await (const chunk of socket) stage += chunk;
        } finally {
          socket.destroy();
        }
        assert.ok(stage, "fixture sent its staged path");
        await inspect(stage);
        return stage;
      } finally {
        stop(child);
        await exited;
      }
    } finally {
      server.close();
    }
  }

  async function testWorkerDisconnects() {
    const orphanPlan = { ...plan, id: hash("parent death plan"), key: hash("parent death key") };
    writes.transaction(tx => tx.insert(orphanPlan));
    await writeFile(note, originalBytes);
    const parentScript = path.join(scratch, "synthetic-parent.mjs");
    const authorityModule = new URL("../dist/services/operations/headlessWriteAuthority.js", import.meta.url).href;
    await writeFile(parentScript, `
      import { createFilesystemWriteAuthority } from ${JSON.stringify(authorityModule)};
      const authority = createFilesystemWriteAuthority(${JSON.stringify(root)});
      await authority.lock.run({ ...${JSON.stringify({ ...command, bytes: undefined, operationId: orphanPlan.id })},
        bytes: Buffer.from(${JSON.stringify([...replacement])}) });
    `);
    const orphanStage = await interruptStagedWorker(
      env => spawn(process.execPath, [parentScript], { stdio: "ignore", env }),
      child => child.kill("SIGKILL"));
    const startup = await second.lock.recoverOnStartup();
    assert.ok(["abandoned", "idle"].includes(startup.phase), "restart reconciles a parent death automatically");
    assert.equal(writes.transaction(tx => tx.read(orphanPlan.id)).phase, "abandoned",
      "IPC disconnect must cancel the worker after parent death");
    assert.deepEqual(await readFile(note), originalBytes);
    await assert.rejects(access(orphanStage), { code: "ENOENT" });
    assert.equal(writes.transaction(tx => tx.pending()), undefined);

    const disconnectPlan = { ...plan, id: hash("disconnect plan"), key: hash("disconnect key") };
    writes.transaction(tx => tx.insert(disconnectPlan));
    const holdMs = 20_000;
    const beforeAdmission = Date.now();
    const disconnectedStage = await interruptStagedWorker(env => {
      const child = fork(new URL("../dist/services/operations/headlessWriteAuthorityWorker.js", import.meta.url), [], {
        stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced", env,
      });
      child.send({ ...fixtureRequest, command: { ...command, operationId: disconnectPlan.id }, holdMs });
      return child;
    }, child => { if (child.connected) child.disconnect(); }, async () => {
      const lease = JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8"));
      assert.ok(lease.until >= beforeAdmission + holdMs && lease.until <= Date.now() + holdMs,
        "owner admission marker tracks the configured deadline");
    });
    assert.equal(writes.transaction(tx => tx.read(disconnectPlan.id)).phase, "abandoned",
      "IPC disconnect must cancel the worker at the next clean boundary");
    assert.deepEqual(await readFile(note), originalBytes);
    await assert.rejects(access(disconnectedStage), { code: "ENOENT" });
  }

  if (process.argv.includes("--disconnect-only")) {
    await testWorkerDisconnects();
    console.log("PASS: parent death and explicit IPC disconnect cancel publication.");
    return;
  }
  const captured = new ProcessFixture();
  const cooperative = superviseFilesystemWrite(captured, fixtureRequest);
  captured.emit("message", { kind: "locked" });
  captured.emit("message", { kind: "prepared" });
  await delay(30);
  assert.ok(captured.signals.some(value => value.kind === "cancel"), "the first deadline requests cooperative cancellation");
  assert.deepEqual(captured.kills, [], "the first deadline never kills the worker");
  captured.emit("message", { kind: "ok", value: { phase: "committed", operationId: command.operationId } });
  captured.emit("close");
  assert.equal((await cooperative).phase, "committed", "a verified commit survives the first deadline");

  const blocked = new ProcessFixture();
  const secondDeadline = superviseFilesystemWrite(blocked, fixtureRequest, 35);
  secondDeadline.catch(() => {});
  blocked.emit("message", { kind: "locked" });
  await delay(65);
  assert.deepEqual(blocked.kills, [], "force requires durable recovery data");
  blocked.emit("message", { kind: "prepared" });
  assert.deepEqual(blocked.kills, ["SIGKILL"], "configured second deadline stops a recoverable worker");
  blocked.emit("close");
  await assert.rejects(secondDeadline, error => error.details?.reasonCode === "headless_vault_lock_worker_stopped");

  const finished = new ProcessFixture();
  const beforeClose = superviseFilesystemWrite(finished, fixtureRequest, 35);
  finished.emit("message", { kind: "locked" });
  finished.emit("message", { kind: "prepared" });
  finished.emit("message", { kind: "ok", value: { phase: "committed", operationId: command.operationId } });
  await delay(65);
  assert.deepEqual(finished.kills, [], "a received commit clears the hard timer before process exit");
  finished.emit("close");
  assert.equal((await beforeClose).phase, "committed");

  await mkdir(lockPath, { recursive: true });
  const lockDatabase = path.join(lockPath, "vault.sqlite");
  const lease = new DatabaseSync(lockDatabase);
  try {
    lease.exec("BEGIN IMMEDIATE;");
    await writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ until: Date.now() - 10 }));
    await assert.rejects(second.lock.run(command, { waitMs: 0 }), error =>
      error.details?.reasonCode === "headless_vault_lock_overdue" && error.details.retryable === false);
  } finally { lease.close(); }
  const aliasFile = path.join(lockPath, "alias.sqlite");
  await link(lockDatabase, aliasFile);
  try {
    await assert.rejects(authority.lock.run(command), /lock is not an ordinary file/u);
  } finally { await rm(aliasFile); }
  await assert.rejects(authority.lock.run({ kind: "arbitrary-handler", module: "node:child_process", operationId: command.operationId }),
    /Invalid filesystem write command/u, "worker only accepts fixed commands and cannot run a child handler");

  writes.transaction(tx => tx.insert(plan));
  const processCrash = new Error("simulated stop after durable prepare");
  await assert.rejects(executeFilesystemWrite(authority, command, {
    cancelled: () => false, prepared: () => { throw processCrash; },
  }), error => error === processCrash);
  const image = writes.transaction(tx => tx.beforeWrite(plan.id), true);
  assert.equal(image.relativePath, "Original.md");
  assert.deepEqual(Buffer.from(image.before), originalBytes);
  await writeFile(note, replacement);
  const backupPath = path.join(path.dirname(authority.journal), "recovery", authority.binding, "images.sqlite");
  const staleStage = path.join(root, image.stageName);
  await writeFile(staleStage, "partial temporary replacement");
  // Simulate process loss after atomic publication but before settlement.
  await writeFile(note, replacement);
  await assert.rejects(second.lock.run({ kind: "recover", operationId: plan.id, disposition: "abandon",
    expectedCurrent: hash(originalBytes) }), error => error.details?.reasonCode === "headless_operation_file_changed");
  assert.deepEqual(await readFile(note), replacement, "mismatched recovery must not change the file");
  assert.equal((await second.lock.run({ kind: "recover", operationId: plan.id, disposition: "abandon",
    expectedCurrent: hash(replacement) })).phase, "abandoned");
  assert.deepEqual(await readFile(note), originalBytes, "explicit abandonment restores verified original bytes");
  await assert.rejects(access(staleStage), { code: "ENOENT" }, "abandonment removes the operation's staged file");
  assert.equal(writes.transaction(tx => tx.beforeWrite(plan.id), true), undefined, "terminal backup is purged");

  const planOnly = (label, relativePath = "Original.md", after = replacement) => {
    const row = { ...plan, id: hash(label), key: hash(label + " key"),
      payload: { planDigest: operationDigest(["replace", relativePath, hash(originalBytes), hash(after)]) } };
    writes.transaction(tx => tx.insert(row));
    return row;
  };
  const prepareOnly = async (label, relativePath = "Original.md") => {
    const row = planOnly(label, relativePath);
    await writeFile(path.join(root, relativePath), originalBytes);
    await assert.rejects(executeFilesystemWrite(authority, { ...command, relativePath, operationId: row.id }, {
      cancelled: () => false, prepared: () => { throw processCrash; },
    }), error => error === processCrash);
    return row;
  };
  for (const kind of (process.platform === "win32" ? ["dir", "junction", "directory"] : ["dir", "directory"])) {
    const movedRoot = path.join(scratch, "original-vault");
    const otherRoot = path.join(scratch, "different-vault-" + kind);
    await mkdir(otherRoot);
    await writeFile(path.join(otherRoot, command.relativePath), originalBytes);
    const standIn = kind === "directory" ? otherRoot : otherRoot + "-link";
    if (kind !== "directory") {
      try {
        await symlink(otherRoot, standIn, kind);
      } catch (error) {
        if (process.platform !== "win32" || kind !== "dir" || error.code !== "EPERM") throw error;
        console.log("Windows denied creation of a directory symlink; the junction case still runs.");
        continue;
      }
    }
    const pending = await prepareOnly("pending before root swap " + kind);
    const planned = planOnly("planned before root swap " + kind);
    const refusals = [
      () => second.lock.run({ ...command, operationId: planned.id }),
      () => second.lock.recoverOnStartup(),
      () => second.lock.run({ kind: "recover", operationId: pending.id, disposition: "finish",
        expectedCurrent: hash(originalBytes) }),
    ];
    await rename(root, movedRoot);
    try {
      await rename(standIn, root);
      for (const refuse of refusals) {
        await assert.rejects(refuse(), error => error.code === "CONFLICT"
          && error.details?.reasonCode === "headless_vault_root_changed"
          && error.details.retryable === false && error.details.filePath === authority.root
          && error.message.includes(authority.root), "a replaced vault root must refuse the sealed command");
        assert.deepEqual(await readFile(note), originalBytes);
        assert.deepEqual(await readFile(path.join(movedRoot, command.relativePath)), originalBytes);
        assert.deepEqual(await readdir(root), [command.relativePath], "the other vault must not acquire a stage file");
        assert.equal(writes.transaction(tx => tx.read(planned.id)).phase, "planned");
        assert.equal(writes.transaction(tx => tx.pending()), pending.id);
      }
    } finally {
      if (kind === "directory") await rename(root, otherRoot);
      else await rm(root, { force: true });
      await rename(movedRoot, root);
    }
    assert.equal((await second.lock.recoverOnStartup()).phase, "abandoned", "restoring the sealed root allows recovery");
  }
  const secretMarker = "synthetic corrupt backup contents " + "x".repeat(100);
  const damaged = await prepareOnly("damaged backup");
  const imageDb = new DatabaseSync(backupPath);
  try {
    imageDb.prepare("UPDATE before_write SET before=? WHERE id=?").run(Buffer.from(secretMarker), damaged.id);
  } finally { imageDb.close(); }
  await writeFile(note, replacement);
  // Closed, never refused: a corrupt image of an ordinary replacement taken for a published one would only be
  // refused (no save journal here), leaving its reservation. That refusal fails this same assertion, with its message.
  const closed = await second.lock.recoverOnStartup()
    .catch(error => ({ reason: `refused (${error?.details?.reasonCode}): ${error?.message}` }));
  assert.equal(closed.reason, "recovery_image_unavailable", "recovery must close a corrupt image without restoring it");
  assert.deepEqual(await readFile(note), replacement);
  assert.equal(writes.transaction(tx => tx.pending()), undefined);
  assert.ok(!(await readFile(backupPath)).includes(Buffer.from(secretMarker)),
    "secure deletion removes the private payload from allocated database pages");

  // The "staged" mark commits in rollback-journal mode: only EXTRA also syncs the directory once the rollback journal is
  // deleted, the step that makes the commit durable (SQLite 3.50.4, node:sqlite, observed under a tracing preload).
  // The modes are read on the worker's own connections, right before they close. No power loss is played here.
  const closeConnection = DatabaseSync.prototype.close;
  const modes = [];
  DatabaseSync.prototype.close = function (...args) {
    if (this.isOpen) {
      const attached = this.prepare("PRAGMA database_list").all().some(item => item.name === "recovery");
      modes.push({ main: this.prepare("PRAGMA synchronous").get().synchronous,
        recovery: attached ? this.prepare("PRAGMA recovery.synchronous").get().synchronous : undefined });
    }
    return closeConnection.apply(this, args);
  };
  try {
    writes.transaction(tx => tx.pending());
    writes.transaction(tx => tx.pending(), true);
  } finally { DatabaseSync.prototype.close = closeConnection; }
  assert.deepEqual(modes, [{ main: 3, recovery: undefined }, { main: 3, recovery: 3 }],
    "the staged mark's commit must sync the directory after the rollback journal is deleted (synchronous = EXTRA)");

  // A published replacement whose staging file no save journal proves kept is refused, and the refusal tells what the
  // worker's durable staged mark says: with the mark the exchange may have run, without it it never did. Lowest layer:
  // the receipt of a plan does not carry this flag.
  for (const [label, marked, withSaveJournal] of [["marked, save journal cannot prove", true, true],
    ["unmarked, save journal cannot prove", false, true], ["marked, no save journal", true, false], ["unmarked, no save journal", false, false]]) {
    const sealed = Buffer.from("# Published, sealed\n");
    const row = { ...plan, id: hash("unproven " + label), key: hash("unproven " + label + " key"),
      payload: { planDigest: operationDigest(["replace-exchange", "Original.md", hash(originalBytes), hash(sealed)]) } };
    const image = { id: row.id, relativePath: "Original.md", stageName: `.optimike-${randomUUID()}.tmp`, before: originalBytes, after: sealed, mode: 0o600 };
    writes.transaction(tx => { tx.insert(row); tx.prepareWrite(row, image); if (marked) tx.markStaged(row.id); }, true);
    await writeFile(path.join(root, image.stageName), sealed);
    const saveJournal = withSaveJournal ? { planId: "unproven", journalRoot: path.join(scratch, "no-save-journal"),
      journalModule: path.join(scratch, "no-save-journal", "store.cjs") } : undefined;
    try {
      await assert.rejects(executeFilesystemWrite(authority, { kind: "startup-recover", operationId: row.id, saveJournal },
        { cancelled: () => false, prepared: () => {} }), error => {
        assert.equal(error.details?.reasonCode, "headless_replace_recovery_unproven", label);
        assert.equal(error.details.mutationMayHaveApplied, marked,
          `the unproven recovery refusal must report that the exchange may have run exactly when the staged mark exists (${label})`);
        return true;
      });
      assert.deepEqual(await readFile(path.join(root, image.stageName)), sealed, "nothing was removed: " + label);
    } finally {
      await rm(path.join(root, image.stageName), { force: true });
      writes.transaction(tx => tx.finishWrite({ ...row, phase: "applying" }, "abandoned"), true);
    }
  }

  const absent = await prepareOnly("missing backup");
  const orphaned = writes.transaction(tx => tx.beforeWrite(absent.id), true);
  const orphanPath = path.join(root, orphaned.stageName);
  await writeFile(orphanPath, "owned only by the missing image");
  await rm(backupPath);
  const absentResult = await second.lock.recoverOnStartup();
  assert.equal(absentResult.reason, "recovery_image_unavailable", "a lost private database never strands admission");
  assert.equal(writes.transaction(tx => tx.read(absent.id)).phase, "conflict");
  assert.deepEqual(await readFile(note), originalBytes);
  assert.equal(await readFile(orphanPath, "utf8"), "owned only by the missing image");
  await rm(orphanPath);

  const unreadable = await prepareOnly("unreadable private database");
  await writeFile(backupPath, "synthetic non-SQLite image database");
  assert.equal((await second.lock.recoverOnStartup()).reason, "recovery_image_unavailable",
    "an unreadable private database must not block future writes");
  assert.equal(writes.transaction(tx => tx.read(unreadable.id)).phase, "conflict");
  assert.deepEqual(await readFile(note), originalBytes);

  await writeFile(backupPath, "synthetic corrupt idle backup");
  const idlePlan = planOnly("idle backup corruption");
  assert.equal((await second.lock.run({ ...command, operationId: idlePlan.id })).phase, "committed",
    "corruption of an idle image database must not block a verified write");
  assert.deepEqual(await readFile(note), replacement);
  assert.equal(writes.transaction(tx => tx.pending()), undefined);
  assert.equal(writes.transaction(tx => tx.beforeWrite(idlePlan.id), true), undefined);
  const repairAudit = new DatabaseSync(authority.journal, { readOnly: true });
  try {
    assert.ok(repairAudit.prepare("SELECT last_discarded_at FROM headless_recovery_maintenance").get()?.last_discarded_at,
      "the idle discard must leave a durable record in the metadata journal");
  } finally { repairAudit.close(); }

  const lostImage = await prepareOnly("lost image before another apply");
  const successor = planOnly("successor of lost image", "Successor.md");
  const successorPath = path.join(root, "Successor.md");
  await writeFile(successorPath, originalBytes);
  await rm(backupPath);
  const successorCommand = { ...command, operationId: successor.id, relativePath: "Successor.md" };
  await assert.rejects(second.lock.run(successorCommand), error =>
    error.details?.reasonCode === "recovery_image_unavailable" && error.details.operationId === lostImage.id
      && error.details.filePath === backupPath && /Inspect.*staging/u.test(error.message),
  "new apply must refuse after detecting a lost image");
  assert.equal(writes.transaction(tx => tx.read(lostImage.id)).phase, "conflict");
  assert.equal(writes.transaction(tx => tx.read(successor.id)).phase, "planned");
  assert.equal(writes.transaction(tx => tx.pending()), undefined);
  assert.deepEqual(await readFile(note), originalBytes);
  assert.deepEqual(await readFile(successorPath), originalBytes);
  assert.equal((await second.lock.run(successorCommand)).phase, "committed");
  await rm(successorPath);

  const protectedImage = await prepareOnly("healthy pending image");
  const healthyBytes = await readFile(backupPath);
  const corruptMetadataPath = path.join(scratch, "corrupt-metadata.sqlite");
  await writeFile(corruptMetadataPath, "synthetic corrupt metadata");
  let metadataFailure;
  assert.throws(() => {
    const corruptMetadata = new DatabaseSync(corruptMetadataPath, { readOnly: true });
    try { corruptMetadata.prepare("SELECT name FROM sqlite_schema").get(); }
    finally { corruptMetadata.close(); }
  }, error => {
    metadataFailure = error;
    return error.errcode % 256 === 26;
  });
  assert.equal(writes.discardCorruptRecovery(protectedImage.id, metadataFailure), false,
    "metadata corruption must not discard a healthy image database");
  assert.equal(writes.discardCorruptRecovery(hash("absent image id"), metadataFailure), false,
    "metadata corruption must not discard a healthy image database even when the requested image is absent");
  assert.deepEqual(await readFile(backupPath), healthyBytes);

  const locker = new DatabaseSync(backupPath);
  try {
    locker.exec("BEGIN EXCLUSIVE");
    const reader = new DatabaseSync(backupPath, { readOnly: true });
    try {
      assert.throws(() => reader.prepare("SELECT name FROM sqlite_schema").get(), error => {
        assert.equal(error.errcode % 256, 5, "a real SQLite lock must produce SQLITE_BUSY");
        assert.doesNotThrow(() => assert.equal(writes.discardCorruptRecovery(protectedImage.id, error), false),
          "a transient SQLite lock must not discard a healthy image database");
        return true;
      });
    } finally { reader.close(); }
  } finally { locker.close(); }
  assert.deepEqual(await readFile(backupPath), healthyBytes);
  assert.equal((await second.lock.recoverOnStartup()).phase, "abandoned", "the healthy image remains usable");

  await writeFile(backupPath, "synthetic corrupt image database");
  const linkedJournal = backupPath + "-journal";
  const independentFile = path.join(scratch, "sidecar-link-target");
  const walDirectory = backupPath + "-wal";
  await writeFile(independentFile, "preserve this file");
  await link(independentFile, linkedJournal);
  await mkdir(walDirectory);
  try {
    for (const [sidecar, remove] of [[linkedJournal, rm], [walDirectory, rmdir]]) {
      assert.throws(() => writes.discardCorruptRecovery(protectedImage.id, metadataFailure), error =>
        error.details?.filePath === sidecar && /Move the unexpected entry aside/u.test(error.message),
      "unsafe SQLite sidecars must be preserved");
      assert.equal(await readFile(backupPath, "utf8"), "synthetic corrupt image database");
      await remove(sidecar);
    }
    assert.equal(await readFile(independentFile, "utf8"), "preserve this file");
  } finally {
    await rm(linkedJournal, { force: true });
    await rmdir(walDirectory).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  assert.equal(writes.discardCorruptRecovery(protectedImage.id, metadataFailure), true,
    "a confirmed-corrupt private database can be discarded after its path is safe");
  await assert.rejects(access(backupPath), { code: "ENOENT" });

  const guarded = await prepareOnly("readable pending image with damaged free page");
  await damageFreePage(backupPath);
  const guardedBytes = await readFile(backupPath);
  const guardedReader = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const row = guardedReader.prepare("SELECT before FROM before_write WHERE id=?").get(guarded.id);
    assert.deepEqual(Buffer.from(row.before), originalBytes);
  } finally { guardedReader.close(); }
  assert.equal(writes.discardCorruptRecovery(guarded.id, metadataFailure), false,
    "a readable pending image vetoes discard even when another page is corrupt");
  assert.deepEqual(await readFile(backupPath), guardedBytes);

  await writeFile(note, replacement); // Publication completed before the original worker stopped.
  const abandonGuarded = { kind: "recover", operationId: guarded.id, disposition: "abandon",
    expectedCurrent: hash(replacement) };
  await withTransientSqliteError(scratch, "SELECT * FROM recovery.before_write WHERE id=?", 11, async () => {
    await assert.rejects(second.lock.run(abandonGuarded), error =>
      error.details?.reasonCode === "headless_recovery_database_blocked" && error.details.filePath === backupPath,
    "a transient corruption result must preserve the readable pending image for retry");
  });
  assert.deepEqual(await readFile(backupPath), guardedBytes);
  assert.equal(writes.transaction(tx => tx.pending()), guarded.id);
  assert.deepEqual(await readFile(note), replacement);
  assert.equal((await second.lock.run(abandonGuarded)).phase, "abandoned");
  assert.deepEqual(await readFile(note), originalBytes, "the retry restores the original note from the retained image");

  const largeBytes = Buffer.alloc(12 * 1024, 97);
  const partialPlan = planOnly("partially damaged idle images", command.relativePath, largeBytes);
  const readDiscardDate = () => {
    const db = new DatabaseSync(authority.journal, { readOnly: true });
    try { return db.prepare("SELECT last_discarded_at FROM headless_recovery_maintenance").get()?.last_discarded_at; }
    finally { db.close(); }
  };
  const lastDiscard = readDiscardDate();
  assert.equal((await second.lock.run({ ...command, operationId: partialPlan.id, bytes: largeBytes })).phase, "committed",
    "a write that reaches a partially corrupt idle page must discard and rebuild the image database");
  assert.deepEqual(await readFile(note), largeBytes);
  assert.ok(readDiscardDate() > lastDiscard, "partial corruption must leave a new discard record");

  const ioRetry = planOnly("transient I/O failure before attaching recovery");
  await writeFile(note, originalBytes);
  const badBytes = Buffer.from("synthetic corrupt idle images behind a transient IOERR");
  await writeFile(backupPath, badBytes);
  await withTransientSqliteError(scratch, "ATTACH DATABASE ? AS recovery", 10, async () => {
    await assert.rejects(second.lock.run({ ...command, operationId: ioRetry.id }), error =>
      error.details?.reasonCode === "headless_recovery_database_blocked" && error.details.filePath === backupPath,
    "SQLITE_IOERR must refuse the write before attempting any discard");
  });
  assert.deepEqual(await readFile(backupPath), badBytes);
  assert.deepEqual(await readFile(note), originalBytes);
  assert.equal(writes.transaction(tx => tx.read(ioRetry.id)).phase, "planned");
  assert.equal((await second.lock.run({ ...command, operationId: ioRetry.id })).phase, "committed",
    "a later genuine corruption error can establish the evidence for discard");

  const reserved = await prepareOnly("unreadable image still reserved");
  const recoverOther = planOnly("recover distinct planned operation");
  await writeFile(backupPath, badBytes);
  await assert.rejects(second.lock.run({ kind: "recover", operationId: recoverOther.id,
    expectedCurrent: hash(originalBytes), disposition: "finish", plan: command }), error =>
    error.details?.reasonCode === "headless_operation_pending");
  assert.deepEqual(await readFile(backupPath), badBytes, "a different reservation prevents idle discard");
  assert.equal(writes.transaction(tx => tx.pending()), reserved.id);
  assert.equal((await second.lock.recoverOnStartup()).reason, "recovery_image_unavailable");
  assert.equal((await second.lock.run({ ...command, operationId: recoverOther.id })).phase, "committed");

  const metadataPlan = planOnly("damaged settlement metadata during prepare");
  await writeFile(note, originalBytes);
  const metadataDb = new DatabaseSync(authority.journal, { readOnly: true });
  let metadataPage, metadataPageSize;
  try {
    metadataPage = metadataDb.prepare("SELECT rootpage FROM sqlite_schema WHERE name='headless_file_settlement_reserve'").get().rootpage;
    metadataPageSize = metadataDb.prepare("PRAGMA page_size").get().page_size;
  } finally { metadataDb.close(); }
  const metadataBytes = await readFile(authority.journal);
  const imagesBeforeMetadataFailure = await readFile(backupPath);
  try {
    await overwritePage(authority.journal, metadataPageSize, metadataPage);
    let metadataError;
    await assert.rejects(second.lock.run({ ...command, operationId: metadataPlan.id }), error => {
      metadataError = error;
      return error.code === "CONFLICT";
    });
    assert.deepEqual(await readFile(backupPath), imagesBeforeMetadataFailure,
      "metadata corruption through the real prepare path must preserve images byte-for-byte");
    assert.equal(metadataError.details?.reasonCode, "headless_metadata_journal_blocked");
    assert.equal(metadataError.details.filePath, authority.journal);
    assert.ok(metadataError.message.includes(authority.journal));
    assert.deepEqual(await readFile(note), originalBytes);
    assert.equal(writes.transaction(tx => tx.read(metadataPlan.id)).phase, "planned");
  } finally { await writeFile(authority.journal, metadataBytes); }

  const publication = await prepareOnly("already published");
  await writeFile(note, replacement);
  assert.equal((await second.lock.recoverOnStartup()).phase, "committed", "automatic recovery preserves a published replacement");
  assert.deepEqual(await readFile(note), replacement, "automatic recovery never rewrites the old bytes after publication");
  assert.equal(writes.transaction(tx => tx.read(publication.id)).phase, "committed");

  const obstructed = await prepareOnly("obstructed staging");
  const stagedImage = writes.transaction(tx => tx.beforeWrite(obstructed.id), true);
  const blockingStage = path.join(root, stagedImage.stageName);
  await mkdir(blockingStage);
  await assert.rejects(second.lock.recoverOnStartup(), error =>
    error.details?.filePath === stagedImage.stageName && /Move the unexpected staging entry aside/u.test(error.message));
  await rmdir(blockingStage);
  const stageAlias = path.join(scratch, "independent-stage-fixture");
  await writeFile(stageAlias, replacement);
  await link(stageAlias, blockingStage);
  await assert.rejects(second.lock.recoverOnStartup(), error =>
    error.details?.filePath === stagedImage.stageName && /Move the unexpected staging entry aside/u.test(error.message));
  await rm(blockingStage);
  assert.equal((await second.lock.recoverOnStartup()).phase, "abandoned");
  const blockedNote = await prepareOnly("obstructed note");
  const noteAlias = path.join(root, "hardlink-fixture");
  await link(note, noteAlias);
  await assert.rejects(second.lock.recoverOnStartup(), error =>
    error.details?.filePath === "Original.md" && /Remove the extra hard link/u.test(error.message));
  await rm(noteAlias);
  await rm(note);
  await mkdir(note);
  await assert.rejects(second.lock.recoverOnStartup(), error =>
    error.details?.filePath === "Original.md" && /restore an ordinary file/u.test(error.message));
  await rmdir(note);
  await writeFile(note, originalBytes);
  assert.equal((await second.lock.recoverOnStartup()).phase, "abandoned");
  assert.equal(writes.transaction(tx => tx.read(blockedNote.id)).phase, "abandoned");

  const inFolder = path.join(root, "ObstructedFolder");
  const parked = path.join(root, "ParkedFolder");
  await mkdir(inFolder);
  const junctionOp = await prepareOnly("obstructed folder", "ObstructedFolder/Nested.md");
  await rename(inFolder, parked);
  await symlink(parked, inFolder, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(second.lock.recoverOnStartup(), error =>
    error.details?.filePath === "ObstructedFolder/Nested.md" && /remove the junction or symbolic link/u.test(error.message));
  await rm(inFolder);
  await rename(parked, inFolder);
  assert.equal((await second.lock.recoverOnStartup()).phase, "abandoned");
  assert.equal(writes.transaction(tx => tx.read(junctionOp.id)).phase, "abandoned");

  const soaked = { ...plan, id: "5".repeat(64), key: "6".repeat(64) };
  writes.transaction(tx => tx.insert(soaked));
  let checks = 0;
  let staged;
  await assert.rejects(executeFilesystemWrite(authority, { ...command, operationId: soaked.id }, {
    cancelled: () => ++checks >= 4,
    prepared: () => { staged = writes.transaction(tx => tx.beforeWrite(soaked.id), true); },
  }), error => error.details?.reasonCode === "headless_vault_lock_overdue");
  assert.deepEqual(await readFile(note), originalBytes, "cooperative cancellation never truncates the original");
  await assert.rejects(access(path.join(root, staged.stageName)), { code: "ENOENT" },
    "cooperation cleans the staged file before abandoning");
  assert.equal(writes.transaction(tx => tx.read(soaked.id)).phase, "abandoned");

  const nextPlan = { ...plan, id: "3".repeat(64), key: "4".repeat(64) };
  writes.transaction(tx => tx.insert(nextPlan));
  const nextCommand = { ...command, operationId: nextPlan.id };
  assert.equal((await second.lock.run(nextCommand)).phase, "committed", "a verified abandonment releases admission");
  assert.deepEqual(await readFile(note), replacement);
  assert.equal((await authority.lock.run(nextCommand)).phase, "committed", "committed replay reports the durable result");
  const lost = new ProcessFixture();
  const reconcile = superviseFilesystemWrite(lost, { ...fixtureRequest, command: nextCommand });
  lost.emit("message", { kind: "prepared" });
  lost.emit("close");
  assert.equal((await reconcile).phase, "committed", "a lost IPC result can be reconciled from the committed journal");

  const finishPlan = { ...plan, id: "7".repeat(64), key: "8".repeat(64) };
  await writeFile(note, originalBytes);
  writes.transaction(tx => tx.insert(finishPlan));
  await assert.rejects(executeFilesystemWrite(authority, { ...command, operationId: finishPlan.id }, {
    cancelled: () => false, prepared: () => { throw processCrash; },
  }), error => error === processCrash);
  assert.equal((await authority.lock.run({ kind: "recover", operationId: finishPlan.id, disposition: "finish",
    expectedCurrent: hash(originalBytes) })).phase, "committed", "verified recovery can finish a prepared replacement");
  assert.deepEqual(await readFile(note), replacement);

  // The supervisor's deadlines run on a controlled clock. It advances only once
  // the force deadline is armed and the stuck worker has reported its fsynced
  // stage. The worker reports prepared before staging and only a prepared
  // worker is forced, so the kill cannot precede the stage on a slow machine.
  const forcePlan = { ...plan, id: "9".repeat(64), key: "0".repeat(64) };
  await writeFile(note, originalBytes);
  writes.transaction(tx => tx.insert(forcePlan));
  const forceAfterMs = 4000;
  let forced, armed;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const controlled = globalThis.setTimeout;
    const forceArmed = new Promise(resolve => {
      globalThis.setTimeout = (callback, ms, ...rest) => {
        if (ms === forceAfterMs) resolve();
        return controlled(callback, ms, ...rest);
      };
    });
    const forcedStage = await interruptStagedWorker(env => {
      const fixture = { NODE_OPTIONS: env.NODE_OPTIONS, HEADLESS_FIXTURE_PORT: env.HEADLESS_FIXTURE_PORT, HEADLESS_FIXTURE_STUCK: "1" };
      const saved = Object.fromEntries(Object.keys(fixture).map(name => [name, process.env[name]]));
      Object.assign(process.env, fixture);
      try {
        forced = second.lock.run({ ...command, operationId: forcePlan.id }, { holdMs: 2500, forceAfterMs });
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      forced.catch(() => {});
      armed = Promise.race([forceArmed, forced.then(() => {
        throw new Error("The supervisor settled without arming its force deadline");
      })]);
      armed.catch(() => {});
      // The worker is the supervisor's child; its exit is the settled run.
      const worker = new EventEmitter();
      forced.finally(() => worker.emit("exit")).catch(() => {});
      return worker;
    }, () => mock.timers.tick(forceAfterMs), async stage => {
      await armed;
      assert.deepEqual(await readFile(stage), replacement, "the stage is durable before the force deadline");
      assert.deepEqual(await readFile(note), originalBytes);
    });
    await assert.rejects(forced, error => error.details?.reasonCode === "headless_vault_lock_worker_stopped");
    assert.equal(writes.transaction(tx => tx.beforeWrite(forcePlan.id), true).stageName, path.basename(forcedStage),
      "the reported stage is the one sealed in the recovery image");
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(await readFile(note), originalBytes, "a forced stop during staging leaves the original intact");
  assert.equal(writes.transaction(tx => tx.pending()), forcePlan.id, "a forced stop keeps the recovery reservation");
  const stopped = writes.transaction(tx => tx.beforeWrite(forcePlan.id), true);
  assert.deepEqual(await readFile(path.join(root, stopped.stageName)), replacement, "force stopped before publishing the stage");
  assert.equal((await second.lock.run({ kind: "recover", operationId: forcePlan.id, disposition: "finish",
    expectedCurrent: hash(originalBytes) })).phase, "committed");
  await assert.rejects(access(path.join(root, stopped.stageName)), { code: "ENOENT" }, "forced recovery cleans the stale stage");
  assert.deepEqual(await readFile(note), replacement);

  const externalBytes = Buffer.from("# External edit\n");
  const externalPlan = { ...plan, id: hash("external plan"), key: hash("external key") };
  writes.transaction(tx => tx.insert(externalPlan));
  await writeFile(note, originalBytes);
  const options = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = fixtureOptions;
  process.env.HEADLESS_FIXTURE_EXTERNAL = "1";
  try {
    await assert.rejects(second.lock.run({ ...command, operationId: externalPlan.id }), error =>
      error.details?.outcome === "aborted_external_change", "pre-rename comparison must preserve the intervening edit");
  } finally {
    delete process.env.HEADLESS_FIXTURE_EXTERNAL;
    if (options === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = options;
  }
  assert.deepEqual(await readFile(note), externalBytes);
  assert.equal(writes.transaction(tx => tx.read(externalPlan.id)).reason, "aborted_external_change");
  assert.equal(writes.transaction(tx => tx.pending()), undefined);
  assert.ok(!(await readdir(root)).some(name => name.startsWith(".optimike-")), "an external edit must not leave a stage");

  const interruptedPlan = { ...plan, id: hash("interrupted plan"), key: hash("interrupted key") };
  writes.transaction(tx => tx.insert(interruptedPlan));
  await writeFile(note, originalBytes);
  await assert.rejects(executeFilesystemWrite(authority, { ...command, operationId: interruptedPlan.id }, {
    cancelled: () => false, prepared: () => { throw processCrash; },
  }), error => error === processCrash);
  const interrupted = writes.transaction(tx => tx.beforeWrite(interruptedPlan.id), true);
  await writeFile(path.join(root, interrupted.stageName), replacement);
  await writeFile(note, externalBytes);
  const abandonedConflict = await second.lock.run({ kind: "recover", operationId: interruptedPlan.id,
    expectedCurrent: hash(externalBytes), disposition: "abandon" });
  assert.equal(abandonedConflict.reason, "aborted_external_change");
  assert.deepEqual(await readFile(note), externalBytes);
  await assert.rejects(access(path.join(root, interrupted.stageName)), { code: "ENOENT" });

  await testWorkerDisconnects();

  const stillPlanned = { ...plan, id: hash("planned abandon"), key: hash("planned abandon key") };
  writes.transaction(tx => tx.insert(stillPlanned));
  const plannedAbandon = await second.lock.run({ kind: "recover", operationId: stillPlanned.id,
    expectedCurrent: hash(originalBytes), disposition: "abandon", plan: command });
  assert.equal(plannedAbandon.phase, "abandoned");
  await writeFile(note, replacement);

  const privateFixture = new DatabaseSync(backupPath);
  try {
    privateFixture.exec("CREATE TABLE fixture_padding (content BLOB); INSERT INTO fixture_padding VALUES(zeroblob(2097152));");
  } finally { privateFixture.close(); }
  const capped = { ...plan, id: hash("private ceiling"), key: hash("private ceiling key") };
  writes.transaction(tx => tx.insert(capped));
  assert.throws(() => writes.transaction(tx => tx.prepareWrite(capped, {
    id: capped.id, relativePath: "Original.md", stageName: ".optimike-fixture.tmp",
    before: Buffer.alloc(2 * 1024 * 1024), after: Buffer.alloc(2 * 1024 * 1024), mode: 0o600,
  }), true), /limit/u, "private image growth stops at the 5 MiB ceiling");
  assert.equal(writes.transaction(tx => tx.pending()), undefined);
  assert.ok((await readdir(lockPath)).includes("vault.sqlite"), "the physical vault lock must live in shared state");
  assert.ok(!(await readdir(scratch)).some(name => name.startsWith(".optimike-lock-")));

  const journal = new HeadlessOperationJournal(authority);
  const row = { id: "a".repeat(64), key: "b".repeat(64), phase: "planned",
    payload: { planDigest: "c".repeat(64), beforeHash: "d".repeat(64),
      noteBody: "Synthetic body must never persist", path: "Synthetic-Private.md" },
    createdAt: "2026-03-01T10:00:00.000Z", updatedAt: "2026-03-01T10:00:00.000Z" };
  {
    journal.transaction(tx => tx.insert(row));
    assert.throws(() => journal.transaction(tx => {
      tx.claim(row);
      throw new Error("cancel fixture transaction");
    }), /cancel fixture transaction/u);
    journal.transaction(tx => {
      assert.equal(tx.read(row.id).phase, "planned");
      tx.ensureVaultAvailable();
      const claimed = tx.claim(row);
      assert.throws(() => tx.ensureVaultAvailable(), { code: "CONFLICT" });
      tx.settle(claimed, "committed");
    });
  }
  const audit = new DatabaseSync(authority.journal, { readOnly: true });
  try {
    assert.deepEqual(audit.prepare("SELECT state FROM headless_write_history WHERE operation_id=? ORDER BY sequence").all(row.id).map(row => row.state),
      ["requested", "applying", "confirmed"]);
    const proof = audit.prepare("SELECT payload FROM headless_file_operations WHERE id=?").get(row.id).payload;
    assert.deepEqual(JSON.parse(proof), { planDigest: row.payload.planDigest, beforeHash: row.payload.beforeHash });
    const recorded = audit.prepare("SELECT proof_json FROM headless_write_history WHERE state='requested' AND operation_id=?").get(row.id).proof_json;
    assert.deepEqual(JSON.parse(recorded), { planDigest: row.payload.planDigest });
  } finally {
    audit.close();
  }
  const other = path.join(scratch, "other-vault");
  await mkdir(other);
  const foreign = { ...createFilesystemWriteAuthority(other, state), journal: authority.journal };
  assert.throws(() => new HeadlessOperationJournal(foreign)
    .transaction(() => assert.fail("foreign vault opened the journal")), { code: "CONFLICT" });

  const pending = { ...row, id: "e".repeat(64), key: "f".repeat(64) };
  journal.transaction(tx => { tx.insert(pending); tx.claim(pending); });
  const fixtureDb = new DatabaseSync(authority.journal);
  try {
    const revision = journal.transaction(tx => tx.revision());
    const aged = new Date(Date.now() - 31 * 86400_000).toISOString();
    fixtureDb.prepare("UPDATE headless_file_operations SET updated_at=?").run(aged);
    journal.transaction(tx => {
      assert.equal(tx.read(row.id), undefined, "terminal history expires after 30 days");
      assert.equal(tx.read(pending.id).phase, "applying", "recovery state survives retention");
      assert.equal(tx.revision(), revision, "purge does not rewind the operation revision");
      assert.throws(() => tx.ensureVaultAvailable(), { code: "CONFLICT" });
    });
    assert.equal(fixtureDb.prepare("SELECT count(*) AS n FROM headless_write_history WHERE operation_id=?").get(row.id).n, 0);
    const countBefore = fixtureDb.prepare("SELECT count(*) AS n FROM headless_file_operations").get().n;
    assert.throws(() => journal.transaction(tx => {
      for (let i = 0; i < 40_000; i++) {
        const id = hash("fixture operation " + i);
        tx.insert({ ...row, id, key: id, payload: { ...row.payload, afterHash: "e".repeat(64) } });
      }
    }), error => error.details?.reasonCode === "headless_operation_journal_full", "journal growth must stop at 8 MiB");
    assert.equal(fixtureDb.prepare("SELECT count(*) AS n FROM headless_file_operations").get().n, countBefore,
      "overflow rolls back the admission transaction");
    assert.ok((await readFile(authority.journal)).length <= 8 * 1024 * 1024);
  } finally { fixtureDb.close(); }

  process.env.TZ = "UTC";
  process.env.OPTIMIKE_VAULT_TIMEZONE = "UTC";
  delete process.env.OPERON_TIMEZONE;
  const pluginPath = ".obsidian/plugins/frontmatter-date-manager/data.json";
  const files = new Map([
    [".obsidian/community-plugins.json", JSON.stringify(["frontmatter-date-manager"])],
    [pluginPath, JSON.stringify({
      enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created", headerUpdated: "modified",
      dateFormat: "yyyy-MM-dd'T'HH:mm", filterRules: "Templates/**",
    })],
  ]);
  const policy = await readFilesystemDatePolicy(file => Promise.resolve(files.get(file)));
  assert.equal(policy.managed("Templates/Skip.md"), false);
  const updated = sealFilesystemDates(policy, "Original.md", "\ufeff# Original\r\n", Date.parse(row.createdAt));
  assert.match(updated, /^\ufeff---\r\n[\s\S]*created: 2026-03-01T10:00\r\n/u);
  assert.match(updated, /modified: 2026-03-01T10:00\r\n/u);
  assert.equal(await readFile(note, "utf8"), "# Replacement\n");
  assert.throws(() => vaultTimeZone("UTC", "Europe/Paris"), error =>
    error.code === "SERVICE_UNAVAILABLE" && error.details.reasonCode === "vault_timezone_conflict");
  files.set(pluginPath, "{}");
  await assert.rejects(readFilesystemDatePolicy(file => Promise.resolve(files.get(file))), error =>
    error.code === "SERVICE_UNAVAILABLE" && error.details.reasonCode === "headless_date_policy_unavailable");
  console.log("PASS: dormant authority, vault lock and journal isolation, rollback and date policy.");
}

const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-filesystem-authority-"));
try {
  await testAuthority(scratch);
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
