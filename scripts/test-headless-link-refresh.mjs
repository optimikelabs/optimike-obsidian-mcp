import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";

Object.assign(process.env, {
  OBSIDIAN_RUNTIME_MODE: "headless-readonly",
  OBSIDIAN_VAULT: isolatedStateDirectory,
  OBSIDIAN_CACHE_SOURCE: "filesystem",
  OBSIDIAN_HEADLESS_LINK_INDEX: "true",
  OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "",
  MCP_WRITE_MODE: "readonly",
  MCP_LOG_LEVEL: "error",
});
const { config } = await import("../dist/config/index.js");
const { VaultCacheService } = await import("../dist/services/obsidianRestAPI/vaultCache/service.js");
const { closeHeadlessLinkQueries, HeadlessLinkIndexer, readHeadlessNoteLinks } = await import("../dist/services/obsidianRestAPI/headlessNoteLinks.js");
const { registerObsidianNoteLinksTool } = await import("../dist/mcp-server/tools/obsidianNoteLinksTool/registration.js");
const context = { requestId: "link-index-fixture", timestamp: new Date(0).toISOString(), operation: "test" };

async function put(root, name, content) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
}

function link(response, linkPath) {
  const ref = response.outgoing.find(entry => entry.linkPath === linkPath);
  assert.ok(ref, linkPath);
  return ref;
}
function graph(response) {
  return {
    outgoing: response.outgoing,
    unresolved: response.unresolved,
    backlinks: response.backlinks,
    coverage: response.coverage,
    indexCoverage: response.indexCoverage,
  };
}

async function fixture(body) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-link-refresh-"));
  const root = path.join(scratch, "vault");
  await mkdir(root);
  config.obsidianVaultPath = root;
  const refresh = HeadlessLinkIndexer.prototype.refresh;
  const receipts = new Map();
  HeadlessLinkIndexer.prototype.refresh = function (...args) {
    const receipt = refresh.apply(this, args);
    receipts.set(config.obsidianSharedCacheDbPath, receipt);
    return receipt;
  };

  async function withIndex(name, work) {
    const previousDb = config.obsidianSharedCacheDbPath;
    const db = path.join(scratch, name + ".sqlite");
    config.obsidianSharedCacheDbPath = db;
    const cache = new VaultCacheService();
    const server = new McpServer({ name: "link-index-fixture", version: "1.0.0" });
    const client = new Client({ name: "link-index-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      cache.enableHeadlessLinkIndex();
      await registerObsidianNoteLinksTool(server, undefined, cache);
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await work({
        databasePath: db,
        refresh: async () => {
          receipts.delete(db);
          await cache.refreshCache(true);
          await receipts.get(db);
        },
        update: async file => {
          receipts.delete(db);
          const result = await cache.updateFileVerified(file, context);
          await receipts.get(db);
          return result;
        },
        query: async filePath => {
          const result = await client.callTool({ name: "obsidian_note_links", arguments: { filePath, limit: 500 } });
          assert.equal(result.isError, false, result.content[0]?.text);
          return JSON.parse(result.content[0].text);
        },
      });
    } finally {
      try { await client.close(); }
      finally {
        try { await server.close(); }
        finally {
          try { await cache.close(); }
          finally { config.obsidianSharedCacheDbPath = previousDb; }
        }
      }
    }
  }

  try {
    await body(root, scratch, withIndex);
  } finally {
    HeadlessLinkIndexer.prototype.refresh = refresh;
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function coldComparison(withIndex, existing, notes) {
  await withIndex("rebuilt", async cold => {
    await cold.refresh();
    for (const note of notes) {
      const result = await cold.query(note);
      assert.equal(result.indexFreshness.status, "current");
      assert.deepEqual(existing.get(note), graph(result), note + " differs from the cold rebuild");
    }
  });
}

const invalidations = [
  {
    name: "a nearer homonym retargets an unchanged source",
    files: { "Work/Source.md": "[[Target]]", "Archive/Target.md": "archived" },
    queries: ["Work/Source.md", "Work/Target.md", "Archive/Target.md"],
    before: async query => {
      assert.deepEqual(link(await query("Work/Source.md"), "Target").resolution, { status: "resolved", targetPath: "Archive/Target.md" });
    },
    change: async (root, index) => {
      await put(root, "Work/Target.md", "local");
      assert.equal((await index.update("Work/Target.md")).ok, true);
    },
    verify: async query => {
      assert.deepEqual(link(await query("Work/Source.md"), "Target").resolution, { status: "resolved", targetPath: "Work/Target.md" });
      assert.deepEqual((await query("Work/Target.md")).backlinks, [{ sourcePath: "Work/Source.md", count: 1 }]);
      assert.deepEqual((await query("Archive/Target.md")).backlinks, []);
    },
  },
  {
    name: "renaming a heavily linked folder invalidates old paths",
    files: {
      "Group/Target.md": "target",
      ...Object.fromEntries(Array.from({ length: 64 }, (_, n) =>
        ["Sources/S" + n + ".md", "[[Target]] [[Group/Target]]"])),
    },
    queries: ["Renamed/Target.md", ...Array.from({ length: 64 }, (_, n) => "Sources/S" + n + ".md")],
    before: async query => {
      const target = await query("Group/Target.md");
      assert.equal(target.backlinks.length, 64);
      assert.ok(target.backlinks.every(source => source.count === 2));
    },
    change: async (root, index) => {
      await rename(path.join(root, "Group"), path.join(root, "Renamed"));
      await index.refresh();
    },
    verify: async query => {
      const source = await query("Sources/S0.md");
      assert.deepEqual(link(source, "Target").resolution, { status: "resolved", targetPath: "Renamed/Target.md" });
      assert.equal(link(source, "Group/Target").resolution.status, "unresolved");
      const target = await query("Renamed/Target.md");
      assert.equal(target.backlinks.length, 64);
      assert.ok(target.backlinks.every(entry => entry.count === 1));
    },
  },
  {
    name: "creating a missing target resolves an unchanged broken link",
    files: { "Source.md": "[[Missing]]" },
    queries: ["Source.md", "Missing.md"],
    before: async query => assert.equal(link(await query("Source.md"), "Missing").resolution.status, "unresolved"),
    change: async (root, index) => {
      await put(root, "Missing.md", "new note");
      assert.equal((await index.update("Missing.md")).ok, true);
    },
    verify: async query => {
      assert.deepEqual(link(await query("Source.md"), "Missing").resolution, { status: "resolved", targetPath: "Missing.md" });
      assert.deepEqual((await query("Missing.md")).backlinks, [{ sourcePath: "Source.md", count: 1 }]);
    },
  },
  {
    name: "editing an alias updates link labels and preserves explicit targets",
    files: { "Source.md": "[[Target|Old alias]]", "Existing.md": "[[Target|Old alias]] [[Old alias]]",
      "Target.md": "---\naliases: [Old alias]\n---\n# Target" },
    queries: ["Source.md", "Existing.md", "Target.md"],
    before: async query => assert.equal(link(await query("Source.md"), "Target").displayText, "Old alias"),
    change: async (root, index) => {
      await put(root, "Target.md", "---\naliases: [New alias]\n---\n# Target");
      assert.equal((await index.update("Target.md")).ok, true);
      assert.equal(link(await index.query("Existing.md"), "Target").displayText, "Old alias");
      await put(root, "Source.md", "[[Target|New alias]]");
      assert.equal((await index.update("Source.md")).ok, true);
    },
    verify: async query => {
      const source = link(await query("Source.md"), "Target");
      assert.equal(source.displayText, "New alias");
      assert.deepEqual(source.resolution, { status: "resolved", targetPath: "Target.md" });
      const existing = await query("Existing.md");
      assert.equal(link(existing, "Target").displayText, "Old alias");
      assert.equal(link(existing, "Old alias").resolution.status, "unresolved");
      assert.deepEqual((await query("Target.md")).backlinks, [
        { sourcePath: "Existing.md", count: 1 }, { sourcePath: "Source.md", count: 1 },
      ]);
    },
  },
];

for (const item of invalidations) {
  test(item.name, async () => {
    await fixture(async (root, _scratch, withIndex) => {
      await Promise.all(Object.entries(item.files).map(([name, body]) => put(root, name, body)));
      const graphs = new Map();
      await withIndex("incremental", async index => {
        await index.refresh();
        await item.before(index.query);
        await item.change(root, index);
        await item.verify(index.query);
        for (const file of item.queries) graphs.set(file, graph(await index.query(file)));
      });
      await coldComparison(withIndex, graphs, item.queries);
    });
  });
}

const withheld = "[[Anchor]]";
async function seedRecovery(root) {
  await put(root, "Anchor.md", "[[Unavailable/Kept]] ![[Photo.png]]");
  await put(root, "Unavailable/Kept.md", withheld);
  await put(root, "Photo.png", "fixture image bytes");
}
async function denyDirectory(root, work) {
  const blocked = path.join(root, "Unavailable");
  const original = fs.readdir;
  fs.readdir = async (directory, ...args) => {
    if (directory === blocked) throw Object.assign(new Error("synthetic access denied"), { code: "EACCES" });
    return original(directory, ...args);
  };
  try { await work(); }
  finally { fs.readdir = original; }
}
const keptBacklink = { sourcePath: "Unavailable/Kept.md", count: 1 };

function assertDegraded(response) {
  assert.equal(response.indexFreshness.status, "degraded");
  assert.notEqual(response.indexFreshness.cacheRefreshState, "complete");
  assert.equal(response.indexCoverage.backlinksComplete, false);
}

test("an unreadable subtree keeps its indexed paths and degrades freshness", async () => {
  await fixture(async (root, _scratch, withIndex) => {
    await seedRecovery(root);
    await withIndex("incremental", async index => {
      await index.refresh();
      await denyDirectory(root, async () => {
        await index.refresh();
        // An event may say a file is absent while its subtree is inaccessible.
        const file = path.join(root, "Unavailable/Kept.md");
        const parked = path.join(root, "Kept.parked");
        await rename(file, parked);
        try {
          assert.deepEqual(await index.update("Unavailable/Kept.md"), { ok: false, reason: "read_failed" });
        } finally { await rename(parked, file); }
      });
      const stale = await index.query("Anchor.md");
      assert.deepEqual(stale.backlinks, [keptBacklink]);
      assert.deepEqual(link(stale, "Unavailable/Kept").resolution, { status: "resolved", targetPath: "Unavailable/Kept.md" });
      assertDegraded(stale);
      await index.refresh();
      assert.equal((await index.query("Anchor.md")).indexFreshness.status, "current");
    });
  });
});

test("identical bytes at a second path do not imply a rename during partial coverage", async () => {
  await fixture(async (root, _scratch, withIndex) => {
    await seedRecovery(root);
    let graphs;
    await withIndex("incremental", async index => {
      await index.refresh();
      await denyDirectory(root, async () => {
        await put(root, "Available/Copy.md", withheld);
        await index.refresh();
        assert.equal((await index.update("Available/Copy.md")).ok, true);
        const stale = await index.query("Anchor.md");
        assert.deepEqual(stale.backlinks, [{ sourcePath: "Available/Copy.md", count: 1 }, keptBacklink]);
        assertDegraded(stale);
      });
      await index.refresh();
      const names = ["Anchor.md", "Available/Copy.md", "Unavailable/Kept.md"];
      graphs = new Map();
      for (const note of names) graphs.set(note, graph(await index.query(note)));
    });
    await coldComparison(withIndex, graphs, [...graphs.keys()]);
  });
});

test("a missing or empty replacement mountpoint preserves links until real deletion can be observed", async () => {
  await fixture(async (root, scratch, withIndex) => {
    await seedRecovery(root);
    await withIndex("incremental", async index => {
      await index.refresh();
      const offline = path.join(scratch, "offline");
      await rename(root, offline);
      const beforeScan = await index.query("Anchor.md");
      assert.equal(beforeScan.indexFreshness.status, "degraded");
      assert.deepEqual(beforeScan.backlinks, [keptBacklink]);
      await index.refresh();
      const absent = await index.query("Anchor.md");
      assertDegraded(absent);
      assert.deepEqual(absent.backlinks, [keptBacklink]);
      assert.equal(link(absent, "Photo.png").resolution.status, "non_markdown_target_unindexed");
      await mkdir(root);
      await index.refresh();
      const empty = await index.query("Anchor.md");
      assertDegraded(empty);
      assert.deepEqual(empty.backlinks, [keptBacklink]);
      await rmdir(root);
      await rename(offline, root);
      await index.refresh();
      const restored = await index.query("Anchor.md");
      assert.equal(restored.indexFreshness.status, "current");
      assert.deepEqual(restored.backlinks, [keptBacklink]);
      assert.equal(link(restored, "Photo.png").resolution.status, "attachment");
      const db = new DatabaseSync(index.databasePath);
      try {
        db.exec("DELETE FROM shared_cache_metadata WHERE key='link_index_vault_identity'");
        const unverified = await index.query("Anchor.md");
        assert.equal(unverified.indexFreshness.status, "degraded");
        assert.equal(link(unverified, "Photo.png").resolution.status, "non_markdown_target_unindexed");
      } finally { db.close(); }
      await index.refresh();
      await rm(path.join(root, "Unavailable/Kept.md"));
      await index.refresh();
      const deleted = await index.query("Anchor.md");
      assert.equal(deleted.indexFreshness.status, "current");
      assert.deepEqual(deleted.backlinks, []);
      assert.equal(link(deleted, "Unavailable/Kept").resolution.status, "unresolved");
    });
  });
});

// ---------------------------------------------------------------------------
// Servers of two versions sharing one cache database
// ---------------------------------------------------------------------------

function syntheticCache(file, notes) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE shared_cache_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);"
    + "INSERT INTO shared_cache_metadata VALUES ('last_refresh_source', 'filesystem'), ('refresh_state','complete');"
    + "CREATE TABLE file_cache(path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, content TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL);");
  const add = db.prepare("INSERT OR REPLACE INTO file_cache VALUES (?, 1, ?, ?, ?)");
  const put = (name, content, size = Buffer.byteLength(content)) =>
    add.run("/" + name, content, createHash("sha256").update(content).digest("hex"), size);
  for (const [name, content] of Object.entries(notes)) put(name, content);
  return { db, put };
}

const runnerSource = `
import { pathToFileURL } from "node:url";
const [root, databasePath, action, arg] = process.argv.slice(2);
const { closeHeadlessLinkQueries, HeadlessLinkIndexer, readHeadlessNoteLinks } =
  await import(pathToFileURL(root + "/dist/services/obsidianRestAPI/headlessNoteLinks.js").href);
const out = { action };
if (action === "query") {
  try {
    const result = await readHeadlessNoteLinks({ databasePath, path: arg, limit: 50 });
    out.status = result.indexFreshness.status;
    out.backlinks = result.coverage.backlinks.total;
  } catch (error) { out.error = error.details?.reasonCode ?? error.message; }
} else {
  const index = new HeadlessLinkIndexer({ databasePath });
  try { out.indexed = (await index.refresh(action === "full", action === "path" ? arg : undefined)).indexedNotes; }
  catch (error) { out.error = error.details?.reasonCode ?? error.message; }
  await index.close();
}
await closeHeadlessLinkQueries(databasePath);
console.log(JSON.stringify(out));
`;

/**
 * A private copy of the compiled server that writes the given index version.
 * Fixture instrumentation only: each reference records the process that wrote
 * it, and a worker can be held before it parses a named source.
 */
async function serverBuild(scratch, version) {
  const root = path.join(scratch, "server-v" + version);
  await cp(new URL("../dist/", import.meta.url), path.join(root, "dist"), { recursive: true });
  await writeFile(path.join(root, "package.json"), '{ "type": "module" }');
  await symlink(new URL("../node_modules/", import.meta.url), path.join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  const edit = async (file, before, after) => {
    const target = path.join(root, "dist/services/obsidianRestAPI", file);
    const original = await readFile(target, "utf8");
    assert.ok(original.includes(before), "fixture anchor missing in " + file);
    await writeFile(target, original.replace(before, () => after));
  };
  await edit("headlessLinkIndexSchema.js", 'export const INDEX_VERSION = "1";', 'export const INDEX_VERSION = "' + version + '";');
  await edit("headlessLinkIndexWorker.js", "JSON.stringify(display)", "JSON.stringify({ ...display, producer: process.env.LINK_PRODUCER })");
  await edit("headlessLinkIndexWorker.js", "const entry = content.get(",
    "if (process.env.LINK_HOLD_AT === row.path) holdWorker();\n        const entry = content.get(");
  await edit("headlessLinkIndexWorker.js", "function transaction(",
    'import { existsSync as heldExists, writeFileSync as heldWrite } from "node:fs";\n'
    + "function holdWorker() {\n"
    + '  heldWrite(process.env.LINK_HOLD_FILE + ".reached", "1");\n'
    + "  while (!heldExists(process.env.LINK_HOLD_FILE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);\n"
    + "}\nfunction transaction(");
  return root;
}

/** One server process of a given build. Resolves with its single JSON result line. */
function startServer(scratch, root, databasePath, env, ...args) {
  const child = spawn(process.execPath, [path.join(scratch, "runner.mjs"), root, databasePath, ...args], {
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  child.stdout.on("data", chunk => output.push(chunk));
  child.stderr.on("data", chunk => output.push(chunk));
  const timer = setTimeout(() => child.kill(), 120_000);
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      clearTimeout(timer);
      const text = Buffer.concat(output).toString("utf8");
      try {
        assert.equal(code, 0, text);
        resolve(JSON.parse(text.trim().split("\n").at(-1)));
      } catch (error) { reject(error); }
    });
  });
  return done;
}

async function twoVersions(body) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-link-versions-"));
  try {
    await writeFile(path.join(scratch, "runner.mjs"), runnerSource);
    const older = await serverBuild(scratch, "1");
    const newer = await serverBuild(scratch, "2");
    const notes = { "Target.md": "target" };
    for (let n = 1; n <= 12; n++) notes["N" + String(n).padStart(2, "0") + ".md"] = "Source " + n + " [[Target]]";
    const databasePath = path.join(scratch, "shared.sqlite");
    const cache = syntheticCache(databasePath, notes);
    const v1 = (...args) => startServer(scratch, older, databasePath, { LINK_PRODUCER: "v1" }, ...args);
    const v2 = (...args) => startServer(scratch, newer, databasePath, { LINK_PRODUCER: "v2" }, ...args);
    try { await body({ scratch, v1, v2, older, databasePath, db: cache.db }); }
    finally { cache.db.close(); }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

const references = db => db.prepare("SELECT path, ordinal, payload FROM headless_link_refs ORDER BY path, ordinal").all()
  .map(row => row.path + ":" + row.ordinal + ":" + row.payload);
const indexVersion = db => db.prepare("SELECT value FROM headless_link_meta WHERE key='version'").get()?.value;

test("a server never drops or rewrites an index of a newer schema version", async () => {
  await twoVersions(async ({ v1, v2, db }) => {
    assert.equal((await v1("full")).indexed, 13);
    assert.equal(indexVersion(db), "1");
    // The upgrade rebuilds once.
    assert.equal((await v2("full")).indexed, 13);
    assert.equal(indexVersion(db), "2");
    const upgraded = references(db);
    assert.equal(upgraded.length, 12);
    assert.ok(upgraded.every(row => row.includes('"producer":"v2"')));

    // A session of the older version is still open: neither its refresh nor its query may touch the index.
    assert.equal((await v1("path", "/N01.md")).error, "link_index_version_newer");
    assert.equal((await v1("full")).error, "link_index_version_newer");
    assert.equal((await v1("query", "Target.md")).error, "link_index_version_newer",
      "a reader of the older version refuses honestly instead of reporting a build in progress");
    assert.equal(indexVersion(db), "2");
    assert.deepEqual(references(db), upgraded, "the older server left every reference untouched");

    // The newer server keeps answering, and an event reindexes one note rather than the whole vault.
    const current = await v2("query", "Target.md");
    assert.deepEqual([current.status, current.backlinks], ["current", 12]);
    assert.ok((await v2("path", "/N01.md")).indexed <= 1, "the newer server is not made to rebuild by the older one");
  });
});

test("an older server mid-build cannot publish into an index rebuilt by a newer one", async () => {
  await twoVersions(async ({ scratch, older, databasePath, v2, db }) => {
    const hold = path.join(scratch, "hold");
    const slow = startServer(scratch, older, databasePath,
      { LINK_PRODUCER: "v1", LINK_HOLD_AT: "/N03.md", LINK_HOLD_FILE: hold }, "full");
    slow.catch(() => undefined);
    for (let wait = 0; wait < 600 && !existsSync(hold + ".reached"); wait++) await delay(50);
    assert.ok(existsSync(hold + ".reached"), "the older worker must be parsing when the newer server starts");
    assert.ok(references(db).every(row => row.includes('"producer":"v1"')), "the older server has already published");

    assert.equal((await v2("full")).indexed, 13, "the newer server rebuilds the older index");
    await writeFile(hold, "go");
    assert.equal((await slow).error, "link_index_version_newer", "the older server's publication is refused");

    assert.equal(indexVersion(db), "2");
    const published = references(db);
    assert.equal(published.length, 12);
    assert.equal(published.filter(row => row.includes('"producer":"v1"')).length, 0,
      "no reference of the older build may survive in an index announced as the newer version");
    const current = await v2("query", "Target.md");
    assert.deepEqual([current.status, current.backlinks], ["current", 12]);
  });
});

// ---------------------------------------------------------------------------
// Backlink completeness is proven per target, never estimated
// ---------------------------------------------------------------------------

async function withSyntheticIndex(notes, body) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-link-proof-"));
  const databasePath = path.join(scratch, "proof.sqlite");
  const { db, put } = syntheticCache(databasePath, notes);
  const index = new HeadlessLinkIndexer({ databasePath });
  try {
    await index.refresh(false);
    await body({
      put, db,
      query: async name => (await readHeadlessNoteLinks({ databasePath, path: name, limit: 20 })).indexCoverage,
    });
  } finally {
    await closeHeadlessLinkQueries(databasePath);
    await index.close();
    db.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("a pending or oversized source only withholds the backlinks of notes it can name", async () => {
  const notes = {
    "Target.md": "---\naliases: [Goal, 'Second goal']\n---\nbody",
    "Other.md": "Other note",
    "Report One.md": "report",
    "Rock & Roll.md": "music",
    "Naïve Café.md": "accents",
    "Plain.md": "plain",
    "Pending.md": "Indexed before the edit.",
  };
  await withSyntheticIndex(notes, async ({ put, query }) => {
    assert.equal((await query("Target.md")).backlinksComplete, true, "nothing is incomplete");
    const complete = async (target, text, expected, label = text) => {
      put("Pending.md", text);
      const coverage = await query(target);
      assert.deepEqual(coverage.incompleteSources, [{ path: "Pending.md", reason: "pending" }], label);
      assert.equal(coverage.backlinksComplete, expected, label);
    };

    // A source that cannot name the target leaves its backlinks complete.
    for (const text of ["Plain prose without a link.", "[[Other]] [Other](Other.md) ![[Other.md#Heading]]", "[[Folder/Plain]]"]) {
      await complete("Target.md", text, true);
    }
    // Every spelling of a link to the target, or to one of its aliases, withholds them.
    for (const text of [
      "[[Target]]", "[[target|label]]", "![[Target.md#Heading]]", "[[Folder/Target]]", "[label](Target.md)",
      "[label](Folder/Target)", "[label](Tar%67et.md)", "[label](Tar&#103;et.md)", "[label](Tar&#x67;et.md)",
      "[label](T%61rget.md)", "[[Goal]]", "[[Second goal|x]]",
      '---\nrelated: "[[\\x54arget]]"\n---\nbody', '---\nrelated: "[[Tar\\\nget]]"\n---\nbody',
      "[[Targeted notes]]", // a longer name that contains it stays unproven
    ]) {
      await complete("Target.md", text, false);
    }
    await complete("Report One.md", "[[Report One]]", false, "a non-breaking space is a space");
    await complete("Report One.md", "[label](Report%20One.md)", false, "percent-encoded spaces");
    await complete("Report One.md", "[label](Report&nbsp;One.md)", false, "a named character reference");
    await complete("Rock & Roll.md", "[label](Rock%20%26%20Roll.md)", false, "an encoded ampersand");
    await complete("Naïve Café.md", "[[Naïve Café]]", false, "accents");
    await complete("Naïve Café.md", "[[Naïve Café]]", false, "decomposed accents");
    await complete("Naïve Café.md", "Plain prose", true, "accents do not block a proof by themselves");

    // The target itself being incomplete does not matter: a note never links back to itself here.
    put("Pending.md", "Indexed before the edit.");
    put("Target.md", "---\naliases: [Goal]\n---\n[[Target]] edited");
    const self = await query("Target.md");
    assert.deepEqual(self.incompleteSources.map(source => source.path), ["Target.md"]);
    assert.equal(self.backlinksComplete, true);
  });
});

test("backlink completeness stays unproven when the evidence is missing", async () => {
  const kept = { "Target.md": "target", "Pending.md": "before", "日本語.md": "nihongo" };
  await withSyntheticIndex(kept, async ({ put, query }) => {
    put("Pending.md", "plain");
    assert.equal((await query("Target.md")).backlinksComplete, true);
    assert.equal((await query("日本語.md")).backlinksComplete, false, "a name without ASCII letters cannot be reduced");
    put("Pending.md", "plain", 1 << 20);
    assert.equal((await query("Target.md")).backlinksComplete, false, "cached text that is not the whole file proves nothing");
    put("Pending.md", "x".repeat(5 * 1024 * 1024));
    assert.equal((await query("Target.md")).backlinksComplete, false, "a source above the proof ceiling proves nothing");
    put("Pending.md", "plain");
    assert.equal((await query("Target.md")).backlinksComplete, true);
    put("Target.md", "---\naliases: [100%41]\n---\n");
    put("Pending.md", "[[100]]");
    assert.equal((await query("Target.md")).backlinksComplete, true, "an alias the reduction cannot represent is skipped");
    for (let n = 0; n < 130; n++) put("Pending" + n + ".md", "Not indexed yet");
    assert.equal((await query("Target.md")).backlinksComplete, false, "too many incomplete sources prove nothing");
  });
});
