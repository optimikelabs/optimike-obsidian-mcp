import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, rmdir, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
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
const { HeadlessLinkIndexer } = await import("../dist/services/obsidianRestAPI/headlessNoteLinks.js");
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
  test(item.name, async t => {
    await fixture(async (root, _scratch, withIndex) => {
      const startRss = process.memoryUsage.rss();
      let peakRss = startRss;
      const sampleRss = () => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); };
      const timer = setInterval(sampleRss, 5);
      try {
        await Promise.all(Object.entries(item.files).map(([name, body]) => put(root, name, body)));
        for (let first = 0; first < 384; first += 32) {
          await Promise.all(Array.from({ length: 32 }, (_, i) => {
            const n = first + i;
            return put(root, "Corpus/Note" + n + ".md",
              "# Synthetic note\n\n[[Note" + (n + 1) % 384 + "]]\n\n" + "Sample prose for timing.\n\n".repeat(12));
          }));
        }
        let graphs;
        await withIndex("incremental", async index => {
          await index.refresh();
          await item.before(index.query);
          const began = performance.now();
          await item.change(root, index);
          await item.verify(index.query);
          const exactMs = performance.now() - began;
          graphs = new Map();
          for (const file of item.queries) graphs.set(file, graph(await index.query(file)));
          const timings = [];
          for (let n = 0; n < 32; n++) {
            const start = performance.now();
            await index.query(item.queries[n % item.queries.length]);
            timings.push(performance.now() - start);
          }
          timings.sort((a, b) => a - b);
          sampleRss();
          t.diagnostic(JSON.stringify({ eventToVerifiedMs: exactMs, callP95Ms: timings[Math.ceil(timings.length * .95) - 1],
            rssPeakMiB: peakRss / 2 ** 20, rssIncreaseMiB: (peakRss - startRss) / 2 ** 20 }));
        });
        await coldComparison(withIndex, graphs, item.queries);
      } finally { clearInterval(timer); }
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
      await rm(path.join(root, "Unavailable/Kept.md"));
      await index.refresh();
      const deleted = await index.query("Anchor.md");
      assert.equal(deleted.indexFreshness.status, "current");
      assert.deepEqual(deleted.backlinks, []);
      assert.equal(link(deleted, "Unavailable/Kept").resolution.status, "unresolved");
    });
  });
});
