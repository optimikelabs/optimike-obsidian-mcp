import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { extractMarkdownLinkReferences } from "../dist/services/obsidianRestAPI/vaultCache/markdownLinkReferences.js";
import { readHeadlessNoteLinks } from "../dist/services/obsidianRestAPI/headlessNoteLinks.js";

const focus = process.argv[2];
if (focus && !["--mcp-only", "--snapshot-only", "--modes-only"].includes(focus)) {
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
  const outside = path.join(scratch, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "Leak.png"), "outside");
  await symlink(outside, path.join(vault, "Redirect"), process.platform === "win32" ? "junction" : "dir");
  for (const file of ["Assets/Photo.png", "LongerAttachmentFolder/Photo.png", "Assets/Nested/Recent.base",
    "Assets/Sketch.canvas", "Assets/Guide.pdf", "A/Local.png", "Local.png"]) {
    await writeFile(path.join(vault, file), "synthetic attachment");
  }
  await writeFile(path.join(vault, "Report\u00a0One.md"), "---\nrelated: '[[Project]]'\n---\n[[Project#Heading]]\n[[Duplicate]]\n![[image.png]]\n![[absent.png]]\n![[PHOTO.PNG]]\n![[Recent.base]]\n![[Sketch.canvas]]\n![[Guide.pdf]]\n![[Redirect/Leak.png]]\n[[Node.js]]\n[[v3.23.3]]\n[[Missing]]\n`[[Ignored]]`\n", "utf8");
  await writeFile(path.join(vault, "Project.md"), "# Heading\n[[Report One]]\n", "utf8");
  await writeFile(path.join(vault, "A", "Duplicate.md"), "# First\n", "utf8");
  await writeFile(path.join(vault, "B", "Duplicate.md"), "# Second\n", "utf8");
  await writeFile(path.join(vault, "image.png"), Buffer.from("fixture"));
  await writeFile(path.join(vault, "A", "Local.md"), "[[Duplicate]] ![[Local.png]]");
  await writeFile(path.join(vault, "Large.md"), "x".repeat(2 * 1024 * 1024 + 1), "utf8");

  const { OBSIDIAN_HEADLESS_LINK_INDEX: _ignore, ...environment } = process.env;
  const tool = "obsidian_note_links";
  const cache = path.join(scratch, "opt-in.sqlite");
  async function run(enabled, test, mode = "headless-readonly") {
    const client = new Client({ name: "headless-note-link-fixture", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...environment,
          OBSIDIAN_RUNTIME_MODE: mode,
          OBSIDIAN_VAULT: vault,
          OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_ENABLE_CACHE: "true",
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
      }));
      return await test(client);
    } finally {
      await client.close();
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
      return names;
    });
    await run(true, async client => {
      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map(entry => entry.name).filter(name => name !== tool).sort(), defaultTools);
      assert.equal(tools.find(entry => entry.name === tool).annotations.readOnlyHint, true);
      const refresh = await client.callTool({ name: "obsidian_runtime_maintenance", arguments: { action: "refresh_vault_cache" } });
      assert.ok(!refresh.isError, refresh.content[0].text);

      await assert.rejects(readHeadlessNoteLinks({ databasePath: path.join(scratch, "missing.sqlite"), path: "Report One.md", limit: 3 }),
        { code: "SERVICE_UNAVAILABLE" }, "worker failures release the parent slot");
      const recovered = await readHeadlessNoteLinks({ databasePath: cache, path: "Report One.md", limit: 1 });
      assert.equal(recovered.path, "Report One.md");
      const result = await client.callTool({ name: tool, arguments: { filePath: "Report One.md", limit: 25 } });
      assert.ok(!result.isError, result.content[0].text);
      const response = JSON.parse(result.content[0].text);
      assert.equal(response.backend.kind, "filesystem");
      assert.equal(response.cache.freshness.status, "unknown");
      const link = response.outgoing.find(entry => entry.subpath === "#Heading");
      assert.deepEqual(link.resolution, { status: "resolved", targetPath: "Project.md" });
      assert.equal(link.subpathValidation.status, "unknown");
      assert.ok(response.outgoing.some(entry => entry.kind === "frontmatter"));
      assert.deepEqual(new Set(response.unresolved.map(entry => entry.linkText)),
        new Set(["Missing", "Node.js", "v3.23.3", "absent.png", "Redirect/Leak.png"]), "missing dotted targets must remain broken links");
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
      const local = await readHeadlessNoteLinks({ databasePath: cache, vaultRoot: vault, path: "A/Local.md", limit: 3 });
      assert.deepEqual(local.outgoing[0].resolution, { status: "resolved", targetPath: "A/Duplicate.md" });
      assert.deepEqual(local.outgoing[1].resolution, { status: "attachment", targetPath: "A/Local.png" },
        "the source folder must take priority for attachments");
      assert.deepEqual(response.backlinks, [{ sourcePath: "Project.md", count: 1 }]);
      assert.deepEqual(response.indexCoverage, { sourceComplete: true, backlinksComplete: false });

      const truncated = await client.callTool({ name: tool, arguments: { filePath: "Report One.md", limit: 1 } });
      assert.ok(!truncated.isError);
      assert.equal(JSON.parse(truncated.content[0].text).coverage.outgoing.truncated, true);
      const concurrent = await Promise.all(["Report One.md", "Project.md", "A/Local.md"].map(filePath =>
        client.callTool({ name: tool, arguments: { filePath, limit: 3 } })));
      concurrent.forEach(result => assert.ok(!result.isError, result.content[0].text));
      assert.deepEqual(concurrent.map(result => JSON.parse(result.content[0].text).path),
        ["Report One.md", "Project.md", "A/Local.md"]);
      const inventory = new DatabaseSync(cache);
      try {
        inventory.exec(`
          WITH RECURSIVE suffix(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM suffix WHERE n<12000)
          INSERT INTO file_cache SELECT '/Extra' || n || '.md', 1, 1, 0, 'test', '', 1 FROM suffix;
        `);
      } finally { inventory.close(); }
      const full = await client.callTool({ name: tool, arguments: { filePath: "Report One.md" } });
      assert.equal(full.isError, true);
      assert.match(full.content[0].text, /link_snapshot_capacity/u);
      assert.match(full.content[0].text, /"retryable"\s*:\s*false/u);

    });
  }

  if (!focus || focus === "--snapshot-only") {
    const richMarkdown = [
      "Prose without refs. ".repeat(200), "More prose.",
      "Visit https://example.invalid and see `[[NoLink]]`. [Escaped path](A%20B.md) [[Real|label]]",
      "```md\n![[Hidden.png]]\n```", "![Picture](IMG.png) ![[Real.png]]", "Ordinary ending.",
    ].join("\n\n");
    assert.deepEqual(extractMarkdownLinkReferences(richMarkdown),
      extractMarkdownLinkReferences(richMarkdown, { forceMarkdownTree: true }),
      "the read-only fast path preserves rich syntax and source positions");

    const scaleDb = path.join(scratch, "scale.sqlite");
    const db = new DatabaseSync(scaleDb);
    try {
      db.exec(`
        CREATE TABLE shared_cache_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO shared_cache_metadata VALUES ('last_refresh_source', 'filesystem');
        CREATE TABLE file_cache(path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, content TEXT NOT NULL);
      `);
      const insert = db.prepare("INSERT INTO file_cache VALUES (?, 1, ?)");
      db.exec("BEGIN");
      insert.run("/Target.md", "# Target\n[[Note08836]]");
      for (let n = 1; n <= 8_836; n++) {
        const file = "/Note" + String(n).padStart(5, "0") + ".md";
        insert.run(file, (n % 3 === 0 ? "---\nrelated: '[[Target]]'\n---\n\n" : "") + ("Fixture with ordinary paragraphs. Some representative text for the synthetic corpus.\n\n")
          .repeat(n <= 8 ? 4600 : 125) + "\n[reference](Target.md) [[Target]] ![[picture.png]]\n" +
          "See https://example.invalid/path and `[[IgnoredInline]]`.\n\n```md\n[[IgnoredFence]]\n```\n\n" +
          "[[Target]] [external](https://example.invalid/)");
      }
      db.exec("COMMIT");
      const request = { databasePath: scaleDb, path: "Target.md", limit: 10 };
      const corpusMiB = db.prepare("SELECT sum(length(CAST(content AS BLOB))) AS bytes FROM file_cache").get().bytes / 1024 / 1024;
      assert.ok(corpusMiB >= 90 && corpusMiB <= 100, `realistic corpus size: ${corpusMiB} MiB`);
      const rssBefore = process.memoryUsage.rss();
      let rssPeak = rssBefore;
      const sampler = setInterval(() => { rssPeak = Math.max(rssPeak, process.memoryUsage.rss()); }, 10);
      const start = performance.now();
      try {
        const response = await readHeadlessNoteLinks(request);
        assert.deepEqual(response.indexCoverage, { sourceComplete: true, backlinksComplete: true });
        assert.equal(response.coverage.backlinks.total, 8836, "realistic corpus must find every backlink");
        assert.deepEqual(response.backlinks[0], { sourcePath: "Note00001.md", count: 3 });
        const addedMiB = (rssPeak - rssBefore) / 1024 / 1024;
        assert.ok(addedMiB <= 160, "one worker should stay within the measured RSS allowance");
        console.log(`8,837-note snapshot, ${corpusMiB.toFixed(1)} MiB, 100% backlinks, ${Math.round(performance.now() - start)} ms, peak RSS +${addedMiB.toFixed(1)} MiB`);
      } finally {
        clearInterval(sampler);
      }
      const liveWorkers = new Set();
      let maximumWorkers = 0;
      const originalOnce = Worker.prototype.once;
      const originalTerminate = Worker.prototype.terminate;
      Worker.prototype.once = function(event, listener) {
        if (event === "message") {
          liveWorkers.add(this);
          maximumWorkers = Math.max(maximumWorkers, liveWorkers.size);
        }
        return originalOnce.call(this, event, listener);
      };
      Worker.prototype.terminate = async function() {
        try { return await originalTerminate.call(this); }
        finally { liveWorkers.delete(this); }
      };
      const queueDb = path.join(scratch, "queue.sqlite");
      const queue = new DatabaseSync(queueDb);
      try {
        queue.exec(`
          CREATE TABLE shared_cache_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO shared_cache_metadata VALUES ('last_refresh_source', 'filesystem');
          CREATE TABLE file_cache(path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, content TEXT NOT NULL);
        `);
        const add = queue.prepare("INSERT INTO file_cache VALUES (?, 1, ?)");
        for (let i = 0; i < 9; i++) add.run(`/${i}.md`, "Fixture");
        const enqueue = i => readHeadlessNoteLinks({ databasePath: queueDb, path: `${i}.md`, limit: 1 });
        const first = enqueue(0);
        assert.equal(enqueue(0), first, "duplicate requests share a promise");
        const work = [first, ...Array.from({ length: 7 }, (_, i) => enqueue(i + 1))];
        try {
          await assert.rejects(enqueue(8), error => error.details?.reasonCode === "link_snapshot_busy"
            && error.details.retryable === true, "the ninth distinct request must be refused");
        } finally {
          await Promise.all(work);
        }
        assert.equal(maximumWorkers, 1, "there must never be overlapping snapshot workers");
        for (let i = 0; i < 11; i++) {
          add.run(`/Budget${String(i).padStart(2, "0")}.md`, "[[Target]] ".repeat(6000));
        }
        add.run("/Z-target.md", "[[0]]");
        const targetFirst = await readHeadlessNoteLinks({ databasePath: queueDb, path: "Z-target.md", limit: 1 });
        assert.equal(targetFirst.indexCoverage.backlinksComplete, false);
        assert.equal(targetFirst.indexCoverage.sourceComplete, true, "the requested note has priority over the shared parsing budget");
        assert.equal(targetFirst.outgoing[0].resolution.targetPath, "0.md");
      } finally {
        queue.close();
        Worker.prototype.once = originalOnce;
        Worker.prototype.terminate = originalTerminate;
      }
      const originalTimeout = globalThis.setTimeout;
      try {
        globalThis.setTimeout = (handler, ms, ...args) => originalTimeout(handler, ms === 8000 ? 1 : ms, ...args);
        await assert.rejects(readHeadlessNoteLinks(request), error => error.details?.reasonCode === "link_snapshot_timeout"
          && error.details.retryable === false, "an unchanged snapshot timeout must not be retried");
      } finally { globalThis.setTimeout = originalTimeout; }
      db.exec("BEGIN");
      for (let n = 8_837; n <= 12_000; n++) insert.run("/Extra" + n + ".md", "");
      db.exec("COMMIT");
      await assert.rejects(readHeadlessNoteLinks(request), error =>
        error.code === "VALIDATION_ERROR" && error.details.reasonCode === "link_snapshot_capacity"
          && error.details.retryable === false);
    } finally {
      db.close();
    }
  }

  console.log("PASS: optional headless link discovery, parallel worker reads, scale and coverage.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
