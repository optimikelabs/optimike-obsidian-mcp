import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readHeadlessNoteLinks } from "../dist/services/obsidianRestAPI/headlessNoteLinks.js";

const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-note-links-"));
try {
  const vault = path.join(scratch, "vault");
  await mkdir(vault);
  await mkdir(path.join(vault, "A"));
  await mkdir(path.join(vault, "B"));
  await writeFile(path.join(vault, "Report\u00a0One.md"), "---\nrelated: '[[Project]]'\n---\n[[Project#Heading]]\n[[Duplicate]]\n`[[Ignored]]`\n", "utf8");
  await writeFile(path.join(vault, "Project.md"), "# Heading\n[[Report One]]\n", "utf8");
  await writeFile(path.join(vault, "A", "Duplicate.md"), "# First\n", "utf8");
  await writeFile(path.join(vault, "B", "Duplicate.md"), "# Second\n", "utf8");
  await writeFile(path.join(vault, "Large.md"), "x".repeat(1024 * 1024 + 1), "utf8");

  const { OBSIDIAN_HEADLESS_LINK_INDEX: _ignore, ...environment } = process.env;
  const tool = "obsidian_note_links";
  const cache = path.join(scratch, "opt-in.sqlite");
  async function run(enabled, test) {
    const client = new Client({ name: "headless-note-link-fixture", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...environment,
          OBSIDIAN_RUNTIME_MODE: "headless-readonly",
          OBSIDIAN_VAULT: vault,
          OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_ENABLE_CACHE: "true",
          OBSIDIAN_SHARED_CACHE_DB_PATH: enabled ? cache : path.join(scratch, "default.sqlite"),
          OBSIDIAN_API_KEY: "",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
          MCP_TRANSPORT_TYPE: "stdio",
          MCP_PROTOCOL_MODE: "legacy",
          MCP_WRITE_MODE: "readonly",
          MCP_TOOL_PROFILE: "full",
          MCP_LOG_LEVEL: "error",
          SEMANTIC_SEARCH_PREWARM: "false",
          ...(enabled ? { OBSIDIAN_HEADLESS_LINK_INDEX: "true" } : {}),
        },
      }));
      return await test(client);
    } finally {
      await client.close();
    }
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
    assert.deepEqual(response.unresolved, [{ linkText: "Duplicate", count: 1 }]);
    assert.deepEqual(response.backlinks, [{ sourcePath: "Project.md", count: 1 }]);
    assert.deepEqual(response.indexCoverage, { sourceComplete: true, backlinksComplete: false });

    const truncated = await client.callTool({ name: tool, arguments: { filePath: "Report One.md", limit: 1 } });
    assert.ok(!truncated.isError);
    assert.equal(JSON.parse(truncated.content[0].text).coverage.outgoing.truncated, true);
  });
  console.log("PASS: optional headless link discovery, worker reads and honest coverage.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
