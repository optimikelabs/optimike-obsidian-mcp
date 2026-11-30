import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = await mkdtemp(path.join(tmpdir(), "optimike-read-benchmark-"));
const vault = path.join(root, "vault");
const cwd = fileURLToPath(new URL("../", import.meta.url));
const entry = process.argv[2] ? path.resolve(process.argv[2]) : path.join(cwd, "dist/index.js");
const client = new Client({ name: "synthetic-headless-read-benchmark", version: "1" });
const body = "# Synthetic note\n\n" + "Synthetic text for a cache hit.\n".repeat(40);
try {
  const files = [];
  for (let folder = 0; folder < 4; folder++) {
    const directory = `Notes/${folder}`;
    await mkdir(path.join(vault, directory), { recursive: true });
    for (let note = 0; note < 60; note++) {
      const relative = `${directory}/Note ${note}.md`;
      await writeFile(path.join(vault, relative), body);
      files.push(relative);
    }
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry], cwd: root, stderr: "ignore",
    env: {
      LOCALAPPDATA: root, XDG_STATE_HOME: root, HOME: root, USERPROFILE: root, APPDATA: root,
      MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error",
      OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_ENABLE_CACHE: "true",
      OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_VAULT: vault,
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
      OBSIDIAN_BASE_URL: "http://127.0.0.1:1", SEMANTIC_SEARCH_PREWARM: "false",
    },
  });
  await client.connect(transport);
  async function read(filePath) {
    const result = await client.callTool({ name: "obsidian_read_note", arguments: { filePath } });
    assert.equal(result.isError, false);
    return JSON.parse(result.content[0].text);
  }
  await client.callTool({ name: "obsidian_list_notes", arguments: { dirPath: "Notes", responseMode: "compact" } });
  const warm = await read(files[0]);
  assert.equal(warm.content, body);
  assert.equal(warm.readPath, undefined);
  const before = performance.now();
  for (let index = 0; index < 1_000; index++) {
    const result = await read(files[index % files.length]);
    assert.equal(result.content, body);
    assert.equal(result.readPath, undefined);
  }
  console.log(JSON.stringify({ reads: 1_000, elapsedMs: Math.round(performance.now() - before) }));
} finally {
  await client.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
