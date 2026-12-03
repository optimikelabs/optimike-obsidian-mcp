import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { compileToolProfileNames } from "../dist/mcp-server/toolProfiles.js";

const vault = path.join(isolatedStateDirectory, "vault");
const noteContent = "Headless tool allowlist fixture.\n";
const entrypoint = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const allowedNames = ["obsidian_read_note", "obsidian_runtime_status"];
const listRequest = {
  name: "obsidian_list_notes",
  arguments: { dirPath: "/", recursionDepth: 0 },
};

await mkdir(vault);
await writeFile(path.join(vault, "Fixture.md"), noteContent, "utf8");

async function withClient(profile, allowlist, run) {
  const client = new Client({ name: "tool-allowlist-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [entrypoint],
      cwd: isolatedStateDirectory,
      env: {
        ...isolatedStateEnv(),
        OBSIDIAN_RUNTIME_MODE: "headless-readonly",
        OBSIDIAN_VAULT: vault,
        OBSIDIAN_CACHE_SOURCE: "filesystem",
        OBSIDIAN_ENABLE_CACHE: "false",
        OBSIDIAN_HEADLESS_DIRECT_READS: "true",
        MCP_TRANSPORT_TYPE: "stdio",
        MCP_PROTOCOL_MODE: "legacy",
        MCP_WRITE_MODE: "readonly",
        MCP_TOOL_PROFILE: profile,
        MCP_LOG_LEVEL: "error",
        SEMANTIC_SEARCH_PREWARM: "false",
        ...(allowlist === undefined ? {} : { MCP_TOOL_ALLOWLIST: allowlist }),
      },
    }));
    await run(client);
  } finally {
    await client.close();
  }
}

async function listNames(client) {
  const { tools } = await client.listTools();
  return tools.map(({ name }) => name).sort((left, right) => left.localeCompare(right));
}

for (const profile of ["full", "standard"]) {
  test(`${profile}: only allowlisted tools are listed and callable`, async () => {
    await withClient(profile, allowedNames.join(","), async (client) => {
      assert.deepEqual(await listNames(client), allowedNames);

      const read = await client.callTool({
        name: "obsidian_read_note",
        arguments: { filePath: "Fixture.md", format: "json" },
      });
      assert.equal(read.isError, false);
      assert.equal(JSON.parse(read.content[0].text).content.content, noteContent);

      const list = await client.callTool(listRequest);
      assert.equal(list.isError, true, "direct calls to excluded tools must be refused");
    });
  });

  test(`${profile}: an unset or empty allowlist preserves the profile`, async () => {
    const expected = compileToolProfileNames({
      profile,
      registrationMode: "headless-readonly",
      availableStaticRequirements: [],
    });
    for (const allowlist of [undefined, ""]) {
      await withClient(profile, allowlist, async (client) => {
        assert.deepEqual(await listNames(client), expected);
        const list = await client.callTool(listRequest);
        assert.equal(list.isError, false, "the baseline must support direct note listing");
      });
    }
  });
}

test("a standard allowlist ignores whitespace and unknown names and cannot widen the profile", async () => {
  await withClient(
    "standard",
    " obsidian_read_note, obsidian_runtime_status , external_read , unknown_fixture_tool ",
    async (client) => assert.deepEqual(await listNames(client), allowedNames),
  );
});

test("an allowlist containing only unknown names exposes no tools", async () => {
  await withClient("full", "unknown_fixture_tool", async (client) => {
    assert.deepEqual(await listNames(client), []);
  });
});
