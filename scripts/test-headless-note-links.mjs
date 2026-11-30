import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readHeadlessNoteLinks } from "../dist/services/obsidianRestAPI/headlessNoteLinks.js";

const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-note-links-"));
try {
  const vault = path.join(scratch, "vault");
  await mkdir(vault);
  await mkdir(path.join(vault, "A"));
  await mkdir(path.join(vault, "B"));
  await writeFile(path.join(vault, "Report\u00a0One.md"), "---\nrelated: '[[Project]]'\n---\n[[Project#Heading]]\n[[Duplicate]]\n![[image.png]]\n[[Missing]]\n`[[Ignored]]`\n", "utf8");
  await writeFile(path.join(vault, "Project.md"), "# Heading\n[[Report One]]\n", "utf8");
  await writeFile(path.join(vault, "A", "Duplicate.md"), "# First\n", "utf8");
  await writeFile(path.join(vault, "B", "Duplicate.md"), "# Second\n", "utf8");
  await writeFile(path.join(vault, "image.png"), Buffer.from("fixture"));
  await writeFile(path.join(vault, "A", "Local.md"), "[[Duplicate]]");
  await writeFile(path.join(vault, "Large.md"), "x".repeat(1024 * 1024 + 1), "utf8");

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

  for (const mode of ["live", "headless-guarded", "headless-filesystem"]) {
    const list = (client) => client.listTools().then(response => response.tools);
    const baseline = await run(false, list, mode);
    const enabled = await run(true, list, mode);
    assert.deepEqual(enabled, baseline, `filesystem links opt-in must be ignored in ${mode}`);
    const existing = enabled.find(entry => entry.name === tool);
    if (mode === "live") assert.match(existing.description, /Desktop MetadataCache|Obsidian Desktop/u);
    else assert.equal(existing, undefined);
  }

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
    const result = await client.callTool({ name: tool, arguments: { filePath: "Report One.md", limit: 10 } });
    assert.ok(!result.isError, result.content[0].text);
    const response = JSON.parse(result.content[0].text);
    assert.equal(response.backend.kind, "filesystem");
    assert.equal(response.cache.freshness.status, "unknown");
    const link = response.outgoing.find(entry => entry.subpath === "#Heading");
    assert.deepEqual(link.resolution, { status: "resolved", targetPath: "Project.md" });
    assert.equal(link.subpathValidation.status, "unknown");
    assert.ok(response.outgoing.some(entry => entry.kind === "frontmatter"));
    assert.deepEqual(response.unresolved, [{ linkText: "Missing", count: 1 }], "only broken Markdown targets belong in unresolved");
    assert.equal(response.outgoing.find(entry => entry.linkText === "Duplicate").resolution.status, "ambiguous");
    assert.equal(response.outgoing.find(entry => entry.linkPath === "image.png").resolution.status, "non_markdown_target_unindexed");
    const local = await readHeadlessNoteLinks({ databasePath: cache, path: "A/Local.md", limit: 3 });
    assert.deepEqual(local.outgoing[0].resolution, { status: "resolved", targetPath: "A/Duplicate.md" });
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
      insert.run(file, "# Fixture\n" + "Some text. ".repeat(80) + (n === 8_836 ? "[[Target]]" : ""));
    }
    db.exec("COMMIT");
    const request = { databasePath: scaleDb, path: "Target.md", limit: 10 };
    const rssBefore = process.memoryUsage.rss();
    let rssPeak = rssBefore;
    const sampler = setInterval(() => { rssPeak = Math.max(rssPeak, process.memoryUsage.rss()); }, 10);
    const start = performance.now();
    try {
      const response = await readHeadlessNoteLinks(request);
      assert.deepEqual(response.indexCoverage, { sourceComplete: true, backlinksComplete: true });
      assert.deepEqual(response.backlinks, [{ sourcePath: "Note08836.md", count: 1 }]);
      const addedMiB = (rssPeak - rssBefore) / 1024 / 1024;
      assert.ok(addedMiB <= 160, "one worker should stay within the measured RSS allowance");
      console.log(`8,837-note snapshot in ${Math.round(performance.now() - start)} ms, peak RSS +${addedMiB.toFixed(1)} MiB`);
    } finally {
      clearInterval(sampler);
    }
    const first = readHeadlessNoteLinks(request);
    const second = readHeadlessNoteLinks(request);
    const third = readHeadlessNoteLinks({ ...request, path: "Note08836.md" });
    const results = await Promise.all([first, second, third]);
    assert.equal(first, second, "identical concurrent snapshot requests share the same promise");
    assert.equal(results[2].path, "Note08836.md", "parallel requests for another note complete");
    db.exec("BEGIN");
    for (let n = 8_837; n <= 12_000; n++) insert.run("/Extra" + n + ".md", "");
    db.exec("COMMIT");
    await assert.rejects(readHeadlessNoteLinks(request), error =>
      error.code === "VALIDATION_ERROR" && error.details.reasonCode === "link_snapshot_capacity"
        && error.details.retryable === false);
  } finally {
    db.close();
  }
  console.log("PASS: optional headless link discovery, parallel worker reads, scale and coverage.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
