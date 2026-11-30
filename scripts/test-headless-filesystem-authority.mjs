import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createFilesystemWriteAuthority, defaultFilesystemAuthorityStateDirectory, filesystemJournalPath, filesystemLockDirectory } from "../dist/services/operations/headlessWriteAuthority.js";
import { HeadlessOperationJournal } from "../dist/services/operations/headlessOperationJournal.js";
import { readFilesystemDatePolicy, sealFilesystemDates } from "../dist/services/operations/filesystemDatePolicy.js";
import { vaultTimeZone } from "../dist/services/vaultTimeZone.js";

const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-filesystem-authority-"));
try {
  const root = path.join(scratch, "vault");
  const profileOne = path.join(scratch, "profile-one");
  const profileTwo = path.join(scratch, "profile-two");
  process.env.MCP_STATE_DIR = profileOne;
  const state = defaultFilesystemAuthorityStateDirectory();
  await mkdir(root);
  const note = path.join(root, "Original.md");
  await writeFile(note, "# Original\n");
  const authority = createFilesystemWriteAuthority(root);
  const lockPath = filesystemLockDirectory(authority.root, authority.binding, state);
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

  const handler = source => new URL("data:text/javascript," + encodeURIComponent(source));
  const hold = handler(`
    import { writeFileSync } from "node:fs";
    export default (context, marker) => {
      writeFileSync(marker, String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 9000);
    };
  `);
  const noop = handler("export default context => context.binding");
  const marker = path.join(scratch, "locked");
  const started = performance.now();
  const halted = assert.rejects(authority.lock.run(hold, marker, { holdMs: 3000 }), error =>
    error.code === "TIMEOUT" && error.details.reasonCode === "headless_vault_lock_expired"
      && error.details.retryable === false);
  // Attach before awaiting the worker's readiness to keep on-time rejection handled.
  halted.catch(() => {});
  for (let retry = 0; retry < 250; retry++) {
    if (await stat(marker).catch(() => undefined)) break;
    await delay(20);
  }
  const ownerPid = Number(await readFile(marker, "utf8"));
  assert.ok(ownerPid > 0);
  assert.ok((await stat(path.join(state, "locks", authority.binding, "vault.sqlite")).catch(() => undefined))?.isFile(),
    "the physical vault lock must live in the shared state folder");
  assert.ok(!(await readdir(scratch)).some(name => name.startsWith(".optimike-lock-")));

  process.env.MCP_STATE_DIR = profileTwo;
  const second = createFilesystemWriteAuthority(alias);
  await assert.rejects(second.lock.run(noop, null, { waitMs: 0 }), error =>
    error.code === "SERVICE_UNAVAILABLE" && error.details.reasonCode === "headless_vault_lock_busy");
  await halted;
  assert.ok(performance.now() - started < 9000, "a live blocked owner must lose the lock before its own wait ends");
  assert.equal(await second.lock.run(noop, null), authority.binding, "an alternate profile can take over after the worker exits");
  assert.equal(second.journal, authority.journal, "profiles must share recovery state for the same physical vault");
  assert.throws(() => process.kill(ownerPid, 0), { code: "ESRCH" }, "a replacement must wait for the owner to exit");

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
    assert.deepEqual(audit.prepare("SELECT state FROM headless_write_history ORDER BY sequence").all().map(row => row.state),
      ["requested", "applying", "confirmed"]);
    const proof = audit.prepare("SELECT payload FROM headless_file_operations WHERE id=?").get(row.id).payload;
    assert.deepEqual(JSON.parse(proof), { planDigest: row.payload.planDigest, beforeHash: row.payload.beforeHash });
    const recorded = audit.prepare("SELECT proof_json FROM headless_write_history WHERE state='requested'").get().proof_json;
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
    const aged = new Date(Date.now() - 31 * 86400_000).toISOString();
    fixtureDb.prepare("UPDATE headless_file_operations SET updated_at=?").run(aged);
    journal.transaction(tx => {
      assert.equal(tx.read(row.id), undefined, "terminal history expires after 30 days");
      assert.equal(tx.read(pending.id).phase, "applying", "recovery state survives retention");
      assert.equal(tx.revision(), 1, "purge does not rewind the operation revision");
      assert.throws(() => tx.ensureVaultAvailable(), { code: "CONFLICT" });
    });
    assert.equal(fixtureDb.prepare("SELECT count(*) AS n FROM headless_write_history WHERE operation_id=?").get(row.id).n, 0);
    fixtureDb.exec("CREATE TABLE oversized_fixture(data BLOB); INSERT INTO oversized_fixture VALUES (zeroblob(8388608));");
    assert.throws(() => journal.transaction(() => assert.fail("an oversized journal must fail closed")),
      error => error.details?.reasonCode === "headless_operation_journal_full");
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
  assert.equal(await readFile(note, "utf8"), "# Original\n");
  assert.throws(() => vaultTimeZone("UTC", "Europe/Paris"), error =>
    error.code === "SERVICE_UNAVAILABLE" && error.details.reasonCode === "vault_timezone_conflict");
  files.set(pluginPath, "{}");
  await assert.rejects(readFilesystemDatePolicy(file => Promise.resolve(files.get(file))), error =>
    error.code === "SERVICE_UNAVAILABLE" && error.details.reasonCode === "headless_date_policy_unavailable");
  console.log("PASS: dormant authority, vault lock and journal isolation, rollback and date policy.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
