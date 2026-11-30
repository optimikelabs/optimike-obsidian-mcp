import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createFilesystemWriteAuthority, filesystemLockDirectory } from "../dist/services/operations/headlessWriteAuthority.js";
import { HeadlessOperationJournal } from "../dist/services/operations/headlessOperationJournal.js";
import { readFilesystemDatePolicy, sealFilesystemDates } from "../dist/services/operations/filesystemDatePolicy.js";
import { vaultTimeZone } from "../dist/services/vaultTimeZone.js";

if (process.argv[2] === "hold") {
  const [, , , root, state] = process.argv;
  const authority = createFilesystemWriteAuthority(root, state);
  await authority.lock.run(async () => {
    const released = once(process, "message");
    process.send("locked");
    await released;
  });
  process.disconnect();
} else {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-filesystem-authority-"));
  try {
    const root = path.join(scratch, "vault");
    const state = path.join(scratch, "state");
    await mkdir(root);
    const note = path.join(root, "Original.md");
    await writeFile(note, "# Original\n");
    const authority = createFilesystemWriteAuthority(root, state);
    const lockPath = filesystemLockDirectory(authority.root, authority.binding);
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
          OPTIMIKE_TEST_AUTHORITY_STATE: state,
        },
      }));
      const tools = (await client.listTools()).tools.map(entry => entry.name);
      assert.ok(tools.includes("obsidian_update_note"), "the existing guarded filesystem tool remains registered");
    } finally {
      await client.close();
    }
    await assert.rejects(access(lockPath), { code: "ENOENT" }, "default server startup must not start a vault write lock");
    await assert.rejects(access(authority.journal), { code: "ENOENT" }, "default startup must not create a journal");
    assert.equal(await readFile(note, "utf8"), "# Original\n");

    const alias = path.join(scratch, "alias");
    await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    assert.equal(createFilesystemWriteAuthority(alias, state).binding, authority.binding);
    const inside = path.join(scratch, "inside-alias");
    await symlink(root, inside, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => createFilesystemWriteAuthority(root, state, path.join(inside, "future", "journal.sqlite")), /outside the vault/u);

    const child = fork(new URL(import.meta.url), ["hold", alias, state], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(child, "exit");
    try {
      const [event] = await Promise.race([once(child, "message"), exited]);
      assert.equal(event, "locked");
      let contenderInvoked = false;
      await assert.rejects(authority.lock.run(async () => { contenderInvoked = true; }, 0), error =>
        error.code === "SERVICE_UNAVAILABLE" && error.details.reasonCode === "headless_vault_lock_busy");
      assert.equal(contenderInvoked, false);
    } finally {
      if (child.connected) child.send("release");
      assert.deepEqual(await exited, [0, null]);
    }
    const differentJournal = createFilesystemWriteAuthority(root, state, path.join(state, "other.sqlite"));
    await assert.rejects(differentJournal.lock.run(async () => assert.fail("mismatched journal ran")), error =>
      error.code === "CONFLICT" && error.details.reasonCode === "headless_vault_journal_mismatch");

    const journal = new HeadlessOperationJournal(authority);
    const row = { id: "fixture-operation", key: "fixture-key", phase: "planned",
      payload: { intent: { source: "Original.md" }, destination: "Renamed.md", beforeHash: "fixture-hash" },
      createdAt: "2026-03-01T10:00:00.000Z", updatedAt: "2026-03-01T10:00:00.000Z" };
    await authority.lock.run(async () => {
      journal.transaction(tx => tx.insert(row));
      assert.throws(() => journal.transaction(tx => {
        tx.claim(row, ["Original.md"]);
        throw new Error("cancel fixture transaction");
      }), /cancel fixture transaction/u);
      journal.transaction(tx => {
        assert.equal(tx.read(row.id).phase, "planned");
        tx.ensureVaultAvailable();
        const claimed = tx.claim(row, ["Original.md", "Renamed.md"]);
        assert.throws(() => tx.ensureVaultAvailable(), { code: "CONFLICT" });
        tx.settle(claimed, "committed");
      });
    });
    const audit = new DatabaseSync(authority.journal, { readOnly: true });
    try {
      assert.deepEqual(audit.prepare("SELECT state FROM headless_write_history ORDER BY sequence").all().map(row => row.state),
        ["requested", "applying", "confirmed"]);
    } finally {
      audit.close();
    }
    const other = path.join(scratch, "other-vault");
    await mkdir(other);
    assert.throws(() => new HeadlessOperationJournal(createFilesystemWriteAuthority(other, state, authority.journal))
      .transaction(() => assert.fail("foreign vault opened the journal")), { code: "CONFLICT" });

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
}
