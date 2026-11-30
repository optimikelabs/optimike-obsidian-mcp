import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { EventEmitter, once } from "node:events";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { extractMarkdownLinkReferences } from "../dist/services/obsidianRestAPI/vaultCache/markdownLinkReferences.js";
import { scanAttachments } from "../dist/services/obsidianRestAPI/headlessLinkAttachments.js";
import { createVaultExclusionMatcher } from "../dist/services/vaultExclusions.js";
import { closeHeadlessLinkQueries, HeadlessLinkIndexer, readHeadlessNoteLinks } from "../dist/services/obsidianRestAPI/headlessNoteLinks.js";

const focus = process.argv[2];
if (focus && !["--mcp-only", "--snapshot-only", "--modes-only", "--resolution-only"].includes(focus)) {
  throw new Error("Unrecognized fixture focus");
}
const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-note-links-"));
try {
  const vault = path.join(scratch, "vault");
  await mkdir(vault);
  await mkdir(path.join(vault, "A"));
  await mkdir(path.join(vault, "B"));
  await mkdir(path.join(vault, "Assets", "Nested"), { recursive: true });
  await mkdir(path.join(vault, "LongerAttachmentFolder"));
  await mkdir(path.join(vault, ".hidden"));
  await mkdir(path.join(vault, "ExcludedAttachments"));
  await writeFile(path.join(vault, ".hidden", "Hidden.png"), "hidden");
  await writeFile(path.join(vault, ".hidden", "Secret.md"), "[[Report One]]");
  await writeFile(path.join(vault, "ExcludedAttachments", "Excluded.png"), "excluded");
  await writeFile(path.join(vault, "Budget.md"), Array.from({ length: 256 }, (_, i) => "![[no-" + i + ".png]]").join(" ") + " ![[image.png]]");
  const outside = path.join(scratch, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "Leak.png"), "outside");
  await symlink(outside, path.join(vault, "Redirect"), process.platform === "win32" ? "junction" : "dir");
  for (const file of ["Assets/Photo.png", "LongerAttachmentFolder/Photo.png", "Assets/Nested/Recent.base",
    "Assets/Sketch.canvas", "Assets/Guide.pdf", "A/Local.png", "Local.png"]) {
    await writeFile(path.join(vault, file), "synthetic attachment");
  }
  await writeFile(path.join(vault, "Report\u00a0One.md"), "---\nrelated: '[[Project]]'\n---\n[[Project#Heading]]\n[[Duplicate]]\n![[image.png]]\n![[absent.png]]\n![[PHOTO.PNG]]\n![[Recent.base]]\n![[Sketch.canvas]]\n![[Guide.pdf]]\n![[Redirect/Leak.png]]\n![[Hidden.png]]\n![[.hidden/Hidden.png]]\n![[Excluded.png]]\n[[Node.js]]\n[[v3.23.3]]\n[[Missing]]\n`[[Ignored]]`\n", "utf8");
  await writeFile(path.join(vault, "Project.md"), "# Heading\n[[Report One]]\n", "utf8");
  await writeFile(path.join(vault, "A", "Duplicate.md"), "# First\n", "utf8");
  await writeFile(path.join(vault, "B", "Duplicate.md"), "# Second\n", "utf8");
  await writeFile(path.join(vault, "image.png"), Buffer.from("fixture"));
  await writeFile(path.join(vault, "A", "Local.md"), "[[Duplicate]] ![[Local.png]]");
  await writeFile(path.join(vault, "Large.md"), "x".repeat(2 * 1024 * 1024 + 1), "utf8");

  const { OBSIDIAN_HEADLESS_LINK_INDEX: _ignore, ...environment } = process.env;
  const tool = "obsidian_note_links";
  const cache = path.join(scratch, "opt-in.sqlite");
  const observer = pathToFileURL(path.join(scratch, "observe-index.mjs"));
  const coordinator = new URL("../dist/services/obsidianRestAPI/headlessNoteLinks.js", import.meta.url);
  await writeFile(observer, [
    "import { HeadlessLinkIndexer } from " + JSON.stringify(coordinator.href) + ";",
    "const refresh = HeadlessLinkIndexer.prototype.refresh;",
    "HeadlessLinkIndexer.prototype.refresh = function(...args) {",
    "  const result = refresh.apply(this, args);",
    "  void result.then(receipt => process.stderr.write('fixture-index:' + receipt.indexedNotes + '\\n'), () => undefined);",
    "  return result;",
    "};",
  ].join("\n"));
  function awaitIndexCommit(updates, label) {
    return once(updates, "index", { signal: AbortSignal.timeout(10_000) })
      .catch(() => { throw new Error(label); });
  }
  async function run(enabled, test, mode = "headless-readonly") {
    const client = new Client({ name: "headless-note-link-fixture", version: "1" });
    try {
      const updates = new EventEmitter();
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: enabled && mode === "headless-readonly" ? ["--import", observer.href, "dist/index.js"] : ["dist/index.js"],
        stderr: "pipe",
        env: {
          ...environment,
          OBSIDIAN_RUNTIME_MODE: mode,
          OBSIDIAN_VAULT: vault,
          OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_ENABLE_CACHE: "true",
          OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "**/ExcludedAttachments/**",
          OBSIDIAN_SHARED_CACHE_DB_PATH: enabled ? cache : path.join(scratch, "default.sqlite"),
          OBSIDIAN_API_KEY: mode === "live" ? "fixture" : "",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
          MCP_TRANSPORT_TYPE: "stdio",
          MCP_PROTOCOL_MODE: "legacy",
          MCP_WRITE_MODE: mode === "headless-filesystem" ? "guarded" : "readonly",
          MCP_TOOL_PROFILE: "full",
          MCP_LOG_LEVEL: "error",
          SEMANTIC_SEARCH_PREWARM: "false",
          OBSIDIAN_STARTUP_BLOCKING: "false",
          OBSIDIAN_STARTUP_MAX_RETRIES: "1",
          OBSIDIAN_STARTUP_RETRY_DELAY_MS: "1",
          ...(enabled ? { OBSIDIAN_HEADLESS_LINK_INDEX: "true" } : {}),
        },
      });
      const lines = createInterface({ input: transport.stderr });
      lines.on("line", line => { if (/^fixture-index:\d+$/u.test(line)) updates.emit("index"); });
      try {
        await client.connect(transport);
        return await test(client, updates);
      } finally { lines.close(); }
    } finally {
      await client.close();
    }
  }

  async function assertLinkResolution(call) {
    const response = await call("Report One.md", 25);
    assert.equal(response.backend.kind, "filesystem");
    assert.equal(response.cache.freshness.status, "unknown");
    const link = response.outgoing.find(entry => entry.subpath === "#Heading");
    assert.deepEqual(link.resolution, { status: "resolved", targetPath: "Project.md" });
    assert.equal(link.subpathValidation.status, "unknown");
    assert.ok(response.outgoing.some(entry => entry.kind === "frontmatter"));
    assert.deepEqual(response.outgoing.find(entry => entry.linkPath === "Hidden.png").resolution, { status: "unresolved" },
      "point directories must never supply an attachment");
    assert.deepEqual(new Set(response.unresolved.map(entry => entry.linkText)),
      new Set(["Missing", "Node.js", "v3.23.3", "absent.png", "Redirect/Leak.png", "Hidden.png", ".hidden/Hidden.png", "Excluded.png"]), "missing dotted targets must remain broken links");
    assert.equal(response.outgoing.find(entry => entry.linkText === "Duplicate").resolution.status, "ambiguous");
    assert.deepEqual(response.outgoing.find(entry => entry.linkPath === "image.png").resolution,
      { status: "attachment", targetPath: "image.png" });
    for (const [label, targetPath] of [["PHOTO.PNG", "Assets/Photo.png"], ["Recent.base", "Assets/Nested/Recent.base"],
      ["Sketch.canvas", "Assets/Sketch.canvas"], ["Guide.pdf", "Assets/Guide.pdf"]]) {
      assert.deepEqual(response.outgoing.find(entry => entry.linkPath === label).resolution,
        { status: "attachment", targetPath }, "nested attachments must resolve by basename and shortest path");
    }
    assert.equal(response.outgoing.find(entry => entry.linkPath === "Redirect/Leak.png").resolution.status, "unresolved",
      "a file reached through an outside junction is not a vault attachment");
    const local = await call("A/Local.md", 3);
    assert.deepEqual(local.outgoing[0].resolution, { status: "resolved", targetPath: "A/Duplicate.md" });
    assert.deepEqual(local.outgoing[1].resolution, { status: "attachment", targetPath: "A/Local.png" },
      "the source folder must take priority for attachments");
    assert.deepEqual(response.backlinks, [{ sourcePath: "Project.md", count: 1 }]);
    assert.deepEqual(response.indexCoverage, {
      sourceComplete: true, backlinksComplete: false,
      incompleteSources: [{ path: "Large.md", reason: "note_size_limit" }],
    }, "the index names every incomplete source");
    assert.equal(response.indexFreshness.status, "current");
    const budgeted = await call("Budget.md", 300);
    assert.equal(budgeted.outgoing.at(-1).resolution.status, "non_markdown_target_unindexed",
      "the 257th attachment candidate must not be probed");
    assert.ok(budgeted.indexCoverage.incompleteSources.some(source => source.path === "Budget.md"));
  }

  if (focus === "--resolution-only") {
    const databasePath = path.join(scratch, "resolution.sqlite");
    const db = new DatabaseSync(databasePath);
    const excludePatterns = ["**/ExcludedAttachments/**"];
    const options = { databasePath, vaultRoot: vault, excludePatterns };
    const index = new HeadlessLinkIndexer(options);
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE shared_cache_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);"
        + "INSERT INTO shared_cache_metadata VALUES ('last_refresh_source', 'filesystem'), ('refresh_state','complete');"
        + "CREATE TABLE file_cache(path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, content TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL);");
      const add = db.prepare("INSERT INTO file_cache VALUES (?, 1, ?, ?, ?)");
      for (const file of ["Report\u00a0One.md", "Project.md", "A/Duplicate.md", "B/Duplicate.md", "A/Local.md",
        "Budget.md", "Large.md", ".hidden/Secret.md"]) {
        const content = await readFile(path.join(vault, file), "utf8");
        add.run("/" + file, content, "fixture", Buffer.byteLength(content));
      }
      await index.refresh(true);
      await assertLinkResolution((path, limit) => readHeadlessNoteLinks({ ...options, path, limit }));
    } finally {
      await closeHeadlessLinkQueries(databasePath);
      await index.close();
      db.close();
    }
  }

  if (!focus || focus === "--modes-only") {
    for (const mode of ["live", "headless-guarded", "headless-filesystem"]) {
      const list = (client) => client.listTools().then(response => response.tools);
      const baseline = await run(false, list, mode);
      const enabled = await run(true, list, mode);
      assert.deepEqual(enabled, baseline, `filesystem links opt-in must be ignored in ${mode}`);
      const existing = enabled.find(entry => entry.name === tool);
      if (mode === "live") assert.match(existing.description, /Desktop MetadataCache|Obsidian Desktop/u);
      else assert.equal(existing, undefined);
    }
  }

  if (!focus || focus === "--mcp-only") {
    const defaultTools = await run(false, async client => {
      const names = (await client.listTools()).tools.map(entry => entry.name).sort();
      assert.ok(!names.includes(tool), "unset link opt-in must keep headless link tool absent");
      const refresh = await client.callTool({ name: "obsidian_runtime_maintenance", arguments: { action: "refresh_vault_cache" } });
      assert.ok(!refresh.isError, refresh.content[0].text);
      const db = new DatabaseSync(path.join(scratch, "default.sqlite"), { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'headless_link_*'").get(),
          undefined, "default refresh must not create persistent link tables");
      } finally { db.close(); }
      return names;
    });
    await run(true, async (client, updates) => {
      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map(entry => entry.name).filter(name => name !== tool).sort(), defaultTools);
      assert.equal(tools.find(entry => entry.name === tool).annotations.readOnlyHint, true);
      const [refresh] = await Promise.all([
        client.callTool({ name: "obsidian_runtime_maintenance", arguments: { action: "refresh_vault_cache" } }),
        awaitIndexCommit(updates, "the initial runtime cache refresh schedules link indexing"),
      ]);
      assert.ok(!refresh.isError, refresh.content[0].text);

      await assert.rejects(readHeadlessNoteLinks({ databasePath: path.join(scratch, "missing.sqlite"), path: "Report One.md", limit: 3 }),
        { code: "SERVICE_UNAVAILABLE" }, "worker failures release the parent slot");
      const call = async (filePath, limit) => {
        const result = await client.callTool({ name: tool, arguments: { filePath, limit } });
        assert.ok(!result.isError, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      await assertLinkResolution(call);
      await writeFile(path.join(vault, "Project.md"), "# Heading\n[[Report One]]\n[[Report One]]\n");
      const [updated] = await Promise.all([
        client.callTool({ name: "obsidian_runtime_maintenance", arguments: { action: "refresh_vault_cache" } }),
        awaitIndexCommit(updates, "the runtime cache refresh schedules incremental indexing"),
      ]);
      assert.ok(!updated.isError);
      const refreshed = await call("Report One.md", 25);
      assert.equal(refreshed.backlinks[0]?.count, 2,
        "the runtime cache refresh schedules incremental indexing");

      const truncated = await client.callTool({ name: tool, arguments: { filePath: "Report One.md", limit: 1 } });
      assert.ok(!truncated.isError);
      assert.equal(JSON.parse(truncated.content[0].text).coverage.outgoing.truncated, true);
      const concurrent = await Promise.all(["Report One.md", "Project.md", "A/Local.md"].map(filePath =>
        client.callTool({ name: tool, arguments: { filePath, limit: 3 } })));
      concurrent.forEach(result => assert.ok(!result.isError, result.content[0].text));
      assert.deepEqual(concurrent.map(result => JSON.parse(result.content[0].text).path),
        ["Report One.md", "Project.md", "A/Local.md"]);
    });
  }

  if (!focus || focus === "--snapshot-only") {
    const richMarkdown = [
      "Prose without refs. ".repeat(200), "More prose.",
      "Visit https://example.invalid and see `[[NoLink]]`. [Escaped path](A%20B.md) [[Real|label]]",
      "```md\n![[Hidden.png]]\n```", "![Picture](IMG.png) ![[Real.png]]", "Ordinary ending.",
    ].join("\n\n");
    for (const markdown of [richMarkdown, "[**gras**](X.md)"]) {
      assert.deepEqual(extractMarkdownLinkReferences(markdown),
        extractMarkdownLinkReferences(markdown, { forceMarkdownTree: true }),
        "the read-only fast path preserves rich syntax and source positions");
    }

    const bounded = scanAttachments(vault, createVaultExclusionMatcher([]), 1);
    assert.equal(bounded.complete, false, "the attachment scan must stop at its entry ceiling");

    const databasePath = path.join(scratch, "queue.sqlite");
    const db = new DatabaseSync(databasePath);
    const index = new HeadlessLinkIndexer({ databasePath });
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE shared_cache_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);"
        + "INSERT INTO shared_cache_metadata VALUES ('last_refresh_source', 'filesystem'), ('refresh_state','complete');"
        + "CREATE TABLE file_cache(path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, content TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL);");
      const add = db.prepare("INSERT OR REPLACE INTO file_cache VALUES (?, 1, ?, ?, ?)");
      const put = (path, content) => add.run(path, content, content, Buffer.byteLength(content));
      put("/Target.md", "[[0]]");
      for (let i = 0; i < 9; i++) put("/" + i + ".md", "Fixture [[Target]]");
      put("/.hidden/Ignore.md", "[[Target]]");
      const query = (path) => readHeadlessNoteLinks({ databasePath, path, limit: 10 });
      await assert.rejects(query("Target.md"), error => error.details?.indexFreshness?.status === "building",
        "an unbuilt index is reported explicitly without a partial answer");
      assert.equal((await index.refresh(false)).indexedNotes, 10, "index excludes hidden notes");
      assert.equal((await query("Target.md")).coverage.backlinks.total, 9);
      assert.equal((await index.refresh(false)).indexedNotes, 0, "an unchanged refresh must not parse notes again");
      put("/1.md", "[[0]]");
      const stale = await query("Target.md");
      assert.equal(stale.indexFreshness.status, "lagging", "a changed cache hash is reported before worker catch-up");
      assert.equal(stale.indexFreshness.lagNotes, 1);
      assert.deepEqual(stale.indexCoverage.incompleteSources, [{ path: "1.md", reason: "pending" }]);
      assert.equal(stale.coverage.backlinks.total, 8, "stale backlinks must be filtered while lagging");
      assert.equal((await query("1.md")).outgoing.length, 0, "stale outgoing must be filtered while lagging");
      put("/8.md", "Edited elsewhere [[Target]]");
      assert.equal((await index.refresh(false, "/1.md")).indexedNotes, 1, "a file event only indexes the affected source");
      const isolated = await query("Target.md");
      assert.deepEqual(isolated.indexCoverage.incompleteSources, [{ path: "8.md", reason: "pending" }],
        "a file event must not scan sources outside its update");
      await index.refresh(false, "/8.md");
      const current = await query("Target.md");
      assert.equal(current.indexFreshness.status, "current");
      assert.equal(current.coverage.backlinks.total, 8);
      assert.deepEqual((await query("1.md")).outgoing[0].resolution, { status: "resolved", targetPath: "0.md" });
      db.prepare("DELETE FROM file_cache WHERE path=?").run("/2.md");
      assert.equal((await query("Target.md")).coverage.backlinks.total, 7, "a removed source cannot supply backlinks");
      await index.refresh(false, "/2.md");
      assert.equal(db.prepare("SELECT path FROM headless_link_refs WHERE path='/2.md'").get(), undefined, "refresh removes stale rows");
      put("/2.md", "Restored.");
      await index.refresh(false);
      put("/OversizedParagraph.md", "x".repeat(300 * 1024) + " [[Target]] [Markdown](Target.md)");
      await index.refresh(false);
      const partial = await query("Target.md");
      assert.deepEqual(partial.indexCoverage.incompleteSources, [{ path: "OversizedParagraph.md", reason: "region" }],
        "a parser limit names the actual source with an unsafe region");
      assert.equal(partial.indexCoverage.backlinksComplete, false);
      put("/Attachment.md", "![[MissingFixture.png]]");
      await index.refresh(false);
      const unindexed = await readHeadlessNoteLinks({ databasePath, vaultRoot: vault, path: "Attachment.md", limit: 1 });
      assert.equal(unindexed.outgoing[0].resolution.status, "non_markdown_target_unindexed",
        "an incomplete attachment inventory must not claim a target is broken");
      assert.deepEqual(unindexed.unresolved, []);

      await closeHeadlessLinkQueries(databasePath);
      const reopened = new HeadlessLinkIndexer({ databasePath });
      try {
        assert.equal((await reopened.refresh(false)).indexedNotes, 0, "the link index survives a worker restart");
      } finally { await reopened.close(); }

      let active = 0;
      let maximum = 0;
      const originalPost = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(message) {
        if (message.path) {
          maximum = Math.max(maximum, ++active);
          this.once("message", () => { active--; });
        }
        return originalPost.call(this, message);
      };
      try {
        const enqueue = i => query(i + ".md");
        const first = enqueue(0);
        assert.equal(enqueue(0), first, "duplicate requests share a promise");
        const work = [first, ...Array.from({ length: 7 }, (_, i) => enqueue(i + 1))];
        try {
          await assert.rejects(enqueue(8), error => error.details?.reasonCode === "link_snapshot_busy"
            && error.details.retryable === true, "the ninth distinct request must be refused");
        } finally { await Promise.all(work); }
        assert.equal(maximum, 1, "query workers must never overlap outstanding requests");
      } finally { Worker.prototype.postMessage = originalPost; }

      await closeHeadlessLinkQueries(databasePath);
      const originalTimeout = globalThis.setTimeout;
      try {
        globalThis.setTimeout = (handler, ms, ...args) => originalTimeout(handler, ms === 8000 ? 1 : ms, ...args);
        await assert.rejects(query("Target.md"), error => error.details?.reasonCode === "link_snapshot_timeout"
          && error.details.retryable === false, "an unchanged snapshot timeout must not be retried");
      } finally { globalThis.setTimeout = originalTimeout; }
    } finally {
      await closeHeadlessLinkQueries(databasePath);
      await index.close();
      db.close();
    }
  }

  console.log("PASS: optional headless link index modes, cache integration, coverage and bounded query queue.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
