import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";

const [mode, optIn] = process.argv.slice(2);
const modes = ["live", "hybrid", "headless-readonly", "headless-guarded", "headless-filesystem"];
const listArguments = { dirPath: "/", responseMode: "compact" };
const searchArguments = { query: "fixture", responseMode: "compact" };
const initial = "original fixture\r\n";
const replacement = "replaced fixture\r\n";
const initialTime = 1_700_000_000_000;
const sha = text => createHash("sha256").update(text, "utf8").digest("hex");

async function fixture(t, runtimeMode, enabled, run) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "headless-read-provenance-")));
  const vault = path.join(root, "vault");
  const dbPath = path.join(root, "cache.sqlite");
  const receiptPath = path.join(root, "receipt.json");
  const note = path.join(vault, "Note.md");
  await fs.mkdir(vault);
  await fs.writeFile(note, initial);
  await fs.utimes(note, initialTime / 1000, initialTime / 1000);

  const isDesktop = runtimeMode === "live" || runtimeMode === "hybrid";
  const rest = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/vault/") response.end(JSON.stringify({ files: ["Note.md"] }));
    else if (request.url.startsWith("/search/simple/")) {
      response.end(JSON.stringify([{ filename: "Note.md", matches: [], score: 0 }]));
    } else if (request.url === "/vault/Note.md") {
      response.end(JSON.stringify({
        content: "Desktop fixture",
        stat: { ctime: initialTime, mtime: initialTime, size: 15 },
        frontmatter: { title: "Native property" }, tags: [], path: "Note.md",
      }));
    } else {
      response.writeHead(404);
      response.end();
    }
  }).listen(0, "127.0.0.1");
  await once(rest, "listening");
  const connections = [];
  const caches = [];
  // Close the sockets and SQLite before removing the fixture on Windows.
  t.after(async () => {
    for (const [client, server] of connections) {
      await client.close();
      await server.close();
    }
    for (const cache of caches) await cache.close();
    await new Promise(resolve => rest.close(resolve));
    await fs.rm(root, { force: true, recursive: true, maxRetries: 3 });
  });
  const logsBase = path.resolve("logs");
  await fs.mkdir(logsBase, { recursive: true });
  const logs = await fs.mkdtemp(path.join(logsBase, "read-provenance-"));
  t.after(() => fs.rm(logs, { force: true, recursive: true, maxRetries: 3 }));
  delete process.env.OBSIDIAN_HEADLESS_READ_PROVENANCE;
  if (enabled) process.env.OBSIDIAN_HEADLESS_READ_PROVENANCE = "true";
  Object.assign(process.env, {
    OBSIDIAN_RUNTIME_MODE: runtimeMode,
    OBSIDIAN_VAULT: vault,
    OBSIDIAN_SHARED_CACHE_DB_PATH: dbPath,
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_CACHE_EVENTS_ENABLED: "false",
    OBSIDIAN_SYNC_HEARTBEAT_FILE: receiptPath,
    OBSIDIAN_HEADLESS_DIRECT_READS: "false",
    OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE: "false",
    OBSIDIAN_API_KEY: "local-fixture",
    OBSIDIAN_BASE_URL: `http://127.0.0.1:${rest.address().port}`,
    MCP_WRITE_MODE: "readonly",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_LOG_LEVEL: "error",
    LOGS_DIR: logs,
  });
  const { config } = await import("../dist/config/index.js");
  const { ObsidianRestApiService } = await import("../dist/services/obsidianRestAPI/service.js");
  const { VaultCacheService } = await import("../dist/services/obsidianRestAPI/vaultCache/service.js");
  const { registerObsidianReadNoteTool } = await import("../dist/mcp-server/tools/obsidianReadNoteTool/registration.js");
  const { registerObsidianListNotesTool } = await import("../dist/mcp-server/tools/obsidianListNotesTool/registration.js");
  const { registerObsidianGlobalSearchTool } = await import("../dist/mcp-server/tools/obsidianGlobalSearchTool/registration.js");
  const { installMcpToolPublicErrorBoundary } = await import("../dist/mcp-server/toolErrorBoundary.js");
  const service = isDesktop ? new ObsidianRestApiService() : undefined;
  const newCache = () => {
    const cache = new VaultCacheService();
    caches.push(cache);
    return cache;
  };
  const connect = async cache => {
    const server = new McpServer({ name: "provenance-fixture", version: "1" });
    installMcpToolPublicErrorBoundary(server);
    await registerObsidianReadNoteTool(server, service, cache);
    await registerObsidianListNotesTool(server, service, cache);
    if (cache) await registerObsidianGlobalSearchTool(server, service, cache);
    const client = new Client({ name: "fixture-client", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    connections.push([client, server]);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      async call(name, args, options) {
        const { isError, content } = await client.callTool({ name, arguments: args }, options);
        return { isError: Boolean(isError), payload: JSON.parse(content[0].text) };
      },
      tools: () => client.listTools(),
    };
  };
  await run({ vault, dbPath, note, receiptPath, config, newCache, connect });
}

if (modes.includes(mode)) {
  test(`legacy read projection in ${mode}`, async t => {
    await fixture(t, mode, optIn === "enabled", async ({ newCache, connect }) => {
      const cache = newCache();
      await cache.refreshCache(true);
      const client = await connect(cache);
      const note = await client.call("obsidian_read_note", { filePath: "Note.md" });
      const list = await client.call("obsidian_list_notes", listArguments);
      const search = await client.call("obsidian_global_search", searchArguments);
      if (mode.startsWith("headless")) {
        const missing = await client.call("obsidian_read_note", { filePath: "Absent.md" });
        assert.equal(missing.payload.error.code, "SERVICE_UNAVAILABLE");
      }
      for (const result of [note, list, search]) {
        assert.equal(result.isError, false);
        assert.equal("provenance" in result.payload, false, "inert projection");
        assert.equal("headlessRead" in result.payload, false);
      }
      const isDesktop = mode === "live" || mode === "hybrid";
      assert.equal(note.payload.content, isDesktop ? "Desktop fixture" : initial);
      assert.equal(note.payload.sha256, sha(note.payload.content));
      assert.equal(list.payload.entries[0].path, "Note.md");
      assert.equal(search.payload.results[0].filename, "Note.md");
      console.log("BASELINE", JSON.stringify({ note, list, search, tools: (await client.tools()).tools }));
    });
  });
} else {
  test("filesystem creation-time observation handles birthtimes around the epoch", async t => {
    const { observeFileCtimes } = await import("../dist/services/headlessVaultFilesystem.js");
    const birthtime = milliseconds => ({ milliseconds, source: "filesystem-reported-birthtime" });
    const change = { milliseconds: initialTime, source: "filesystem-change-time" };
    const cases = [
      ["linux", -86_400_000_000_000n, birthtime(-86_400_000), change],
      ["linux", 0n, change, change],
      ["linux", 86_400_000_000_000n, birthtime(86_400_000), birthtime(86_400_000)],
      ["win32", -86_400_000_000_000n, birthtime(-86_400_000), change],
      ["win32", 0n, birthtime(0), change],
      ["win32", 86_400_000_000_000n, birthtime(86_400_000), birthtime(86_400_000)],
      ["darwin", -86_400_000_000_000n, change, change],
    ];
    for (const [platform, birthtimeNs, directCtimeObservation, ctimeObservation] of cases) {
      await t.test(`${platform} birthtime ${birthtimeNs} ns`, () => {
        const stats = { birthtimeNs, ctimeNs: BigInt(initialTime) * 1_000_000n };
        assert.deepEqual(observeFileCtimes(stats, platform), { ctimeObservation, directCtimeObservation });
      });
    }
  });

  test("the opt-in is absent in five profiles and ignored by live and hybrid", async () => {
    const runProfile = promisify(execFile);
    const env = { ...process.env };
    // These are standalone processes, even when this file runs under node --test.
    delete env.NODE_TEST_CONTEXT;
    for (const runtime of modes) {
      const flags = runtime === "live" || runtime === "hybrid" ? ["absent", "enabled"] : ["absent"];
      for (const flag of flags) {
        try {
          await runProfile(process.execPath, [fileURLToPath(import.meta.url), runtime, flag], {
            env, timeout: 30_000,
          });
        } catch (error) {
          throw new Error("Read projection failed in " + runtime + " with opt-in " + flag, { cause: error });
        }
      }
    }
  });

  test("headless responses bind disk bytes, scan generations and the sampled Sync receipt", async t => {
    await fixture(t, "headless-readonly", true, async ({ vault, dbPath, note, receiptPath, config, newCache, connect }) => {
      const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
      const { noteReadResult } = await import("../dist/mcp-server/tools/noteReadResult.js");
      const { warmSharedTaskCache } = await import("../dist/mcp-server/tools/tasksShared/logic.js");
      const vaultBinding = await syncVaultBinding(vault);
      const originalNow = Date.now();
      let now = originalNow;
      t.mock.method(Date, "now", () => now);
      const successfulPull = new Date(now - 179_000).toISOString();
      const lastSuccessfulPull = { startedAt: successfulPull, completedAt: successfulPull };
      const receipt = { version: 3, vaultBinding, state: "running",
        lastSuccessfulPull, heartbeatAt: new Date(now).toISOString() };
      await fs.writeFile(receiptPath, JSON.stringify(receipt));

      const cache = newCache();
      await cache.refreshCache(true);
      const client = await connect(cache);
      const first = (await client.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.deepEqual(first, {
        source: "shared-cache", refreshSource: "filesystem", refreshOrigin: "process-refresh",
        lastRefreshAt: now, lastSuccessfulRefreshStartedAt: now, partial: false,
        upstreamSync: "current", lastSuccessfulPullAt: successfulPull,
        lagSecondsUpperBound: 179, evidenceSource: "heartbeat-file", syncRunning: true,
      });
      const restarted = newCache();
      const reloadedClient = await connect(restarted);
      const loaded = (await reloadedClient.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.deepEqual(loaded, { ...first, refreshOrigin: "startup-snapshot" });

      const warm = await warmSharedTaskCache(cache);
      assert.equal(warm.taskFileCount, 1, "the task cache actually wrote rows");
      const afterTasks = (await client.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.deepEqual(afterTasks, first, "task-only writes leave the inventory proof intact");

      // The replacement has the same length and the same mtime. The old
      // inventory and a recent Sync receipt cannot prove the old bytes.
      const staged = path.join(vault, "swap.tmp");
      await fs.writeFile(staged, replacement);
      // Let the birthtime and the last change differ by more than a millisecond.
      await new Promise(resolve => setTimeout(resolve, 20));
      await fs.utimes(staged, initialTime / 1000, initialTime / 1000);
      await fs.rename(staged, note);
      const disk = await client.call("obsidian_read_note", { filePath: "Note.md", format: "json" });
      assert.equal(disk.isError, false);
      assert.equal(disk.payload.content.content, replacement);
      // Only direct reads report the birthtime; this route keeps the last change.
      const swapped = await fs.stat(note, { bigint: true });
      assert.equal(disk.payload.content.stat.ctime, Math.round(Number(swapped.ctimeNs) / 1e6));
      assert.equal(disk.payload.sha256, sha(replacement));
      assert.equal(disk.payload.provenance.mtime, disk.payload.content.stat.mtime);
      assert.equal(disk.payload.provenance.mtime, initialTime);
      assert.equal(disk.payload.provenance.observedAt, now);
      assert.equal(disk.payload.provenance.source, "filesystem");
      assert.equal("lastRefreshAt" in disk.payload.provenance, false);
      config.obsidianHeadlessDirectReads = true;
      const direct = await connect(undefined);
      const directRead = await direct.call("obsidian_read_note", { filePath: "Note.md" });
      assert.deepEqual(directRead.payload.provenance, disk.payload.provenance);
      assert.equal(directRead.payload.headlessRead.lastSuccessfulPullAt, successfulPull);
      const directList = await direct.call("obsidian_list_notes", listArguments);
      assert.equal(directList.payload.provenance.source, "filesystem");
      const directMissing = await direct.call("obsidian_read_note", { filePath: "Absent.md" });
      assert.equal(directMissing.payload.error.code, "NOT_FOUND");
      // An absent note may simply not have been pulled yet: the miss carries
      // the same disk observation and Sync receipt age as a read.
      const { observedAt: _, mtime: __, ...missProvenance } = directRead.payload.provenance;
      assert.deepEqual(directMissing.payload.provenance, missProvenance);
      assert.deepEqual(directMissing.payload.headlessRead, directRead.payload.headlessRead);
      config.upstreamSyncHeartbeatFile = undefined;
      const unproven = await direct.call("obsidian_read_note", { filePath: "Absent.md" });
      assert.equal(unproven.payload.headlessRead.upstreamSync, "unknown");
      assert.equal("lastSuccessfulPullAt" in unproven.payload.provenance, false, "no receipt, no invented pull");
      config.upstreamSyncHeartbeatFile = receiptPath;
      config.obsidianHeadlessDirectReads = false;
      const missing = await client.call("obsidian_read_note", { filePath: "Absent.md" });
      assert.equal(missing.isError, true);
      assert.equal(missing.payload.error.code, "SERVICE_UNAVAILABLE", "preserve the cache route's miss");
      assert.equal(missing.payload.provenance.source, "unknown");
      assert.equal(missing.payload.provenance.partial, true, "an error is partial even with a ready cache");
      const unavailable = await direct.call("obsidian_read_note", { filePath: "Note.md" });
      assert.equal(unavailable.isError, true);
      assert.equal(unavailable.payload.error.code, "SERVICE_UNAVAILABLE");
      assert.equal(unavailable.payload.provenance.partial, true);
      assert.equal(unavailable.payload.sha256, undefined);

      const fresh = new Date(now + 1_000).toISOString();
      const newerReceipt = {
        ...receipt, state: "ok", heartbeatAt: fresh,
        lastSuccessfulPull: { startedAt: fresh, completedAt: fresh },
      };
      now += 1_000;
      await fs.writeFile(receiptPath, JSON.stringify(newerReceipt));
      const olderScan = (await client.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.equal(olderScan.upstreamSync, "current");
      assert.equal(olderScan.partial, true, "the current pull is newer than the existing cache");
      assert.equal(olderScan.lastRefreshAt, first.lastRefreshAt);
      await fs.writeFile(receiptPath, JSON.stringify(receipt));

      // Block a real filesystem scan at its inventory boundary. Capture the
      // receipt first, then replace it while the modeled read is in flight.
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const readdir = fs.readdir;
      const hook = t.mock.method(fs, "readdir", async (dir, ...args) => {
        if (dir === vault) {
          entered.resolve();
          await release.promise;
        }
        return readdir(dir, ...args);
      });
      now += 1_000;
      let scan;
      try {
        const result = await noteReadResult(async () => {
          now += 2_000;
          const fresh = new Date(now).toISOString();
          await fs.writeFile(receiptPath, JSON.stringify({
            ...receipt, state: "ok", heartbeatAt: fresh,
            lastSuccessfulPull: { startedAt: fresh, completedAt: fresh },
          }));
          scan = cache.refreshCache(true);
          await Promise.race([
            entered.promise,
            scan.then(() => assert.fail("the scan did not reach the inventory boundary")),
          ]);
          const duringScan = await client.call("obsidian_read_note", { filePath: "Note.md" }, { timeout: 5_000 });
          assert.equal(duringScan.isError, false);
          assert.equal(duringScan.payload.provenance.refreshing, true);
          assert.equal(duringScan.payload.provenance.source, "filesystem");
          assert.equal("lastRefreshAt" in duringScan.payload.provenance, false);
          release.resolve();
          await scan;
          return {};
        }, cache, { operation: "provenance race", toolName: "obsidian_list_notes", params: {} });
        const observed = JSON.parse(result.content[0].text).provenance;
        assert.equal(observed.partial, true);
        assert.equal(observed.refreshing, true);
        assert.equal(observed.lastRefreshAt, first.lastRefreshAt);
        assert.equal(observed.lastSuccessfulPullAt, successfulPull);
        assert.equal(observed.upstreamSync, "lagging");
        assert.equal(observed.lagSecondsUpperBound, 183, "age the sampled receipt at response time");
        assert.equal(observed.syncRunning, true);
      } finally {
        release.resolve();
        await scan;
        hook.mock.restore();
      }

      const stale = await reloadedClient.call("obsidian_global_search", searchArguments);
      assert.equal(stale.isError, true, "no candidate was readable: an empty result list would read as an absence");
      assert.equal(stale.payload.error.code, "SERVICE_UNAVAILABLE");
      assert.equal(stale.payload.error.details.reasonCode, "global_search_unreadable");
      assert.equal(stale.payload.provenance.partial, true);
      assert.equal(stale.payload.results, undefined, "reject contents from another inventory generation");
      const staleList = (await reloadedClient.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.equal(staleList.lastRefreshAt, loaded.lastRefreshAt);
      assert.equal(staleList.upstreamSync, "current");
      config.upstreamSyncHeartbeatFile = undefined;
      const foreignCommit = (await reloadedClient.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.equal(foreignCommit.partial, true, "a foreign commit invalidates the process inventory independently of Sync");
      assert.equal(foreignCommit.lastRefreshAt, loaded.lastRefreshAt);
      config.upstreamSyncHeartbeatFile = receiptPath;

      const refreshed = (await client.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.equal(refreshed.lastRefreshAt, now);
      assert.equal(refreshed.partial, false);

      now += 1_000;
      await restarted.refreshCache();
      const recovered = (await reloadedClient.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.equal(recovered.partial, false, "a clean local scan restores the inventory proof");
      assert.equal(recovered.refreshOrigin, "process-refresh");
      assert.equal(recovered.lastRefreshAt, now);
      assert.equal((await reloadedClient.call("obsidian_global_search", searchArguments)).payload.results[0].filename, "Note.md",
        "the new scan re-proves file bytes even if disk mtime and size are unchanged");

      const foreign = new DatabaseSync(dbPath);
      try {
        const commit = () => foreign.exec(`
          INSERT INTO file_cache SELECT '/Ghost.md', ctime, mtime, size, hash, content, updated_at
          FROM file_cache WHERE path = '/Note.md';
        `);
        const result = await noteReadResult(async () => {
          assert.equal(restarted.getRefreshEvidence().ready, true);
          commit();
          return {};
        }, restarted, { operation: "provenance race", toolName: "obsidian_list_notes", params: {} });
        const observed = JSON.parse(result.content[0].text).provenance;
        assert.equal(observed.partial, true, "an inventory commit during a read invalidates its proof");
        assert.equal(observed.lastRefreshAt, recovered.lastRefreshAt);

        now += 1_000;
        const overlap = t.mock.method(fs, "readdir", async (dir, ...args) => {
          if (dir === vault) {
            foreign.exec("DELETE FROM file_cache WHERE path = '/Ghost.md'");
            overlap.mock.restore();
          }
          return readdir(dir, ...args);
        });
        try {
          await restarted.refreshCache();
        } finally {
          overlap.mock.restore();
        }
        assert.equal(restarted.getRefreshEvidence().ready, false);
        assert.equal(restarted.getRefreshEvidence().lastRefreshAt, recovered.lastRefreshAt,
          "a foreign write during a scan cannot advance its checkpoint");

        commit();
        now += 1_000;
        await restarted.refreshCache();
        const final = (await reloadedClient.call("obsidian_list_notes", listArguments)).payload.provenance;
        assert.equal(final.partial, false);
        assert.equal(final.lastRefreshAt, now);
        assert.equal(foreign.prepare("SELECT path FROM file_cache WHERE path = '/Ghost.md'").get(), undefined,
          "rebuild reconciles rows introduced by the other connection");
      } finally {
        foreign.close();
      }

      const updating = Promise.withResolvers();
      const releaseUpdate = Promise.withResolvers();
      const open = fs.open;
      const updateHook = t.mock.method(fs, "open", async (file, ...args) => {
        if (file === note) {
          updating.resolve();
          await releaseUpdate.promise;
        }
        return open(file, ...args);
      });
      const update = restarted.updateFileVerified("/Note.md", { operation: "provenance race" });
      try {
        await Promise.race([
          updating.promise,
          update.then(() => assert.fail("the update did not reach the file boundary")),
        ]);
        const result = await noteReadResult(async () => {
          releaseUpdate.resolve();
          assert.equal((await update).ok, true);
          return {};
        }, restarted, { operation: "provenance race", toolName: "obsidian_list_notes", params: {} });
        const observed = JSON.parse(result.content[0].text).provenance;
        assert.equal(observed.refreshing, undefined, "an isolated write is not a scan");
        assert.equal(observed.partial, true, "an inventory write already queued at read start is partial");
      } finally {
        releaseUpdate.resolve();
        await update;
        updateHook.mock.restore();
      }

      // Simulate an older process that advances the completion and leaves a
      // window from the previous generation behind.
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("UPDATE shared_cache_metadata SET value = ? WHERE key = 'last_refresh_at'").run(String(now + 1));
      } finally {
        db.close();
      }
      const legacy = await connect(newCache());
      const legacyProof = (await legacy.call("obsidian_list_notes", listArguments)).payload.provenance;
      assert.equal(legacyProof.lastRefreshAt, now + 1);
      assert.equal(legacyProof.lastSuccessfulRefreshStartedAt, null);
      assert.equal(legacyProof.refreshOrigin, "startup-snapshot");

      await fs.mkdir(path.join(vault, ".hidden"));
      const protectedFile = path.join(vault, ".hidden", "Secret.md");
      await fs.writeFile(protectedFile, "protected fixture");
      const denied = await client.call("obsidian_read_note", { filePath: ".hidden/Secret.md" });
      assert.equal(denied.isError, true);
      assert.equal(denied.payload.sha256, undefined);
      assert.equal(await fs.readFile(protectedFile, "utf8"), "protected fixture");
      assert.equal(await fs.readFile(note, "utf8"), replacement);
      const hardLink = path.join(vault, "Linked.md");
      await fs.link(note, hardLink);
      const linked = await client.call("obsidian_read_note", { filePath: "Note.md" });
      assert.equal(linked.payload.error.code, "FORBIDDEN");
      assert.equal(linked.payload.error.details.reasonCode, "headless_note_hard_link");
      await fs.unlink(hardLink);
      await fs.writeFile(path.join(vault, "Two Names.md"), initial);
      await fs.writeFile(path.join(vault, "Two\u00a0Names.md"), replacement);
      const collision = await client.call("obsidian_read_note", { filePath: "Two Names.md" });
      assert.equal(collision.isError, true);
      assert.equal(collision.payload.error.code, "CONFLICT");
      assert.equal(collision.payload.error.details.reasonCode, "path_normalization_collision");
      assert.equal(collision.payload.provenance.source, "unknown");
      assert.equal(collision.payload.provenance.partial, true);
      assert.equal((await client.tools()).tools.find(tool => tool.name === "obsidian_read_note").annotations.readOnlyHint, true);

      // Windows reports an epoch creation time. Only direct reads trust it: with
      // both provenance options, this route keeps answering with the last change.
      if (process.platform === "win32") {
        const epochNote = path.join(vault, "Epoch.md");
        await fs.writeFile(epochNote, initial);
        await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          // Windows PowerShell runs on .NET Framework, which has no DateTime.UnixEpoch.
          "[IO.File]::SetCreationTimeUtc($env:EPOCH_NOTE, [DateTime]::SpecifyKind([DateTime]'1970-01-01', 'Utc'))"],
        { env: { ...process.env, EPOCH_NOTE: epochNote } });
        const epoch = await fs.stat(epochNote, { bigint: true });
        assert.equal(epoch.birthtimeNs, 0n, "the fixture reports an epoch birthtime");
        const changed = Math.round(Number(epoch.ctimeNs / 1_000_000_000n) * 1_000 +
          Number(epoch.ctimeNs % 1_000_000_000n) / 1_000_000);
        config.obsidianHeadlessNoteStatProvenance = true;
        try {
          const json = await client.call("obsidian_read_note", { filePath: "Epoch.md", format: "json" });
          assert.equal(json.isError, false, JSON.stringify(json.payload));
          assert.equal(json.payload.content.stat.ctime, changed);
          const stats = await client.call("obsidian_read_note", { filePath: "Epoch.md", includeStat: true });
          assert.equal(stats.payload.statProvenance.ctime.source, "filesystem-change-time");
          config.obsidianHeadlessDirectReads = true;
          const epochDirect = await connect(undefined);
          const directStats = await epochDirect.call("obsidian_read_note", { filePath: "Epoch.md", includeStat: true });
          assert.equal(directStats.isError, false, JSON.stringify(directStats.payload));
          assert.equal(directStats.payload.statProvenance.ctime.source, "filesystem-reported-birthtime");
        } finally {
          config.obsidianHeadlessNoteStatProvenance = false;
          config.obsidianHeadlessDirectReads = false;
        }
      }
    });
  });
}
