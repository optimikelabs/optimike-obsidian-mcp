import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-direct-read-"));
try {
  const vault = path.join(scratch, "vault");
  await mkdir(vault);
  for (const folder of ["Empty", "Project\u202fFolder", ".hidden", "Excluded"]) {
    await mkdir(path.join(vault, folder));
  }
  const bytes = Buffer.from("\ufeff---\r\nlabel: fixture\r\n---\r\nRead fixture.\r\n", "utf8");
  const physical = path.join(vault, "Team\u00a0Note.md");
  await writeFile(physical, bytes);
  await writeFile(path.join(vault, "Project\u202fFolder", "Child.md"), "Nested fixture.");
  await writeFile(path.join(vault, ".hidden", "Hidden.md"), "Hidden fixture.");
  await writeFile(path.join(vault, "Excluded", "Excluded.md"), "Excluded fixture.");
  await writeFile(path.join(vault, "Other.canvas"), "{}");
  await writeFile(path.join(scratch, "Elsewhere.md"), "Outside fixture.");
  await symlink(scratch, path.join(vault, "Alias"), process.platform === "win32" ? "junction" : "dir");

  const { OBSIDIAN_HEADLESS_DIRECT_READS: _ignore, ...environment } = process.env;
  const readArgs = { filePath: "Team Note.md" };
  const listArgs = { dirPath: "/", recursionDepth: 0 };
  async function run(direct, test) {
    const client = new Client({ name: "headless-direct-reads-fixture", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...environment,
          OBSIDIAN_RUNTIME_MODE: "headless-readonly",
          OBSIDIAN_VAULT: vault,
          OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_ENABLE_CACHE: "false",
          OBSIDIAN_API_KEY: "",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
          OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Excluded/",
          MCP_TRANSPORT_TYPE: "stdio",
          MCP_PROTOCOL_MODE: "legacy",
          MCP_WRITE_MODE: "readonly",
          MCP_TOOL_PROFILE: "full",
          MCP_LOG_LEVEL: "error",
          SEMANTIC_SEARCH_PREWARM: "false",
          ...(direct && { OBSIDIAN_HEADLESS_DIRECT_READS: "true" }),
        },
      }));
      return await test(client);
    } finally {
      await client.close();
    }
  }

  async function call(client, name, args) {
    const reply = await client.callTool({ name, arguments: args });
    return { failed: Boolean(reply.isError), payload: JSON.parse(reply.content[0].text) };
  }

  const inactive = await run(false, async client => {
    const read = await call(client, "obsidian_read_note", readArgs);
    const list = await call(client, "obsidian_list_notes", listArgs);
    assert.equal(read.failed, true, "unset opt-in must keep the existing cache-only read path");
    assert.equal(list.failed, true, "unset opt-in must keep the existing cache-only list path");
    assert.equal(read.payload.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(list.payload.error.code, "SERVICE_UNAVAILABLE");
    return (await client.listTools()).tools.map(tool => tool.name).sort();
  });

  await run(true, async client => {
    const published = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(published, inactive, "the reader does not register additional tools");
    assert.ok(!published.includes("obsidian_update_note") && !published.includes("obsidian_note_replace_apply"));
    const read = await call(client, "obsidian_read_note", { ...readArgs, format: "json" });
    assert.equal(read.failed, false, JSON.stringify(read.payload));
    assert.equal(read.payload.content.content, bytes.toString("utf8"));
    assert.deepEqual(read.payload.content.frontmatter, { label: "fixture" });
    assert.equal(read.payload.content.stat.size, bytes.length);
    assert.equal(read.payload.sha256, createHash("sha256").update(bytes).digest("hex"));

    const list = await call(client, "obsidian_list_notes", listArgs);
    assert.equal(list.failed, false);
    assert.deepEqual(list.payload.entries.map(entry => entry.path), ["Empty/", "Project Folder/", "Team Note.md"]);
    const nested = await call(client, "obsidian_list_notes", { ...listArgs, recursionDepth: 1 });
    assert.ok(nested.payload.entries.some(entry => entry.path === "Project Folder/Child.md"));
    const child = await call(client, "obsidian_read_note", { filePath: "Project Folder/Child.md" });
    assert.equal(child.payload.content, "Nested fixture.");

    for (const filePath of [".hidden/Hidden.md", "Excluded/Excluded.md", "Alias/Elsewhere.md", "../Elsewhere.md"]) {
      assert.equal((await call(client, "obsidian_read_note", { filePath })).failed, true, filePath);
    }

    const colliding = path.join(vault, "Team Note.md");
    await writeFile(colliding, "Distinct fixture bytes.");
    const conflict = await call(client, "obsidian_read_note", readArgs);
    assert.equal(conflict.failed, true);
    assert.equal(conflict.payload.error.code, "CONFLICT");
    assert.equal(conflict.payload.error.details.reasonCode, "path_normalization_collision");
    assert.ok(!JSON.stringify(conflict.payload).includes("fixture bytes"));
    assert.deepEqual((await call(client, "obsidian_list_notes", listArgs)).payload.entries.map(entry => entry.path), ["Empty/", "Project Folder/"]);
    assert.deepEqual(await readFile(physical), bytes);
    assert.equal(await readFile(colliding, "utf8"), "Distinct fixture bytes.");
  });
  console.log("PASS: optional direct headless reads, byte identity, inventory safety, and unchanged write surface.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
