import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fixture, token } from "./fixtures/mcp-2026/runtime.mjs";
import { compileToolProfileNames } from "../dist/mcp-server/toolProfiles.js";

const vault = path.join(isolatedStateDirectory, "vault");
const noteContent = "Headless tool allowlist fixture.\n";
const entrypoint = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const proxyEntrypoint = fileURLToPath(new URL("../dist/stdio-proxy.js", import.meta.url));
const routingGuideUri = "optimike://guides/tool-routing";
const allowedNames = ["obsidian_read_note", "obsidian_runtime_status"];
const listRequest = {
  name: "obsidian_list_notes",
  arguments: { dirPath: "/", recursionDepth: 0 },
};

await mkdir(vault);
await writeFile(path.join(vault, "Fixture.md"), noteContent, "utf8");

async function withClient(profile, allowlist, run, { entry = entrypoint, env = {} } = {}) {
  const client = new Client({ name: "tool-allowlist-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      cwd: isolatedStateDirectory,
      env: {
        ...isolatedStateEnv(),
        OBSIDIAN_RUNTIME_MODE: "headless-readonly",
        OBSIDIAN_VAULT: vault,
        OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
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
        ...env,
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

const runtimeStatus = { name: "obsidian_runtime_status", arguments: {} };

async function assertVisibleManifestTools(client) {
  const exposed = await listNames(client);
  const result = await client.callTool(runtimeStatus);
  assert.notEqual(result.isError, true);
  const { capabilityManifest } = JSON.parse(result.content[0].text);
  for (const capability of capabilityManifest.capabilities) {
    for (const name of [
      ...capability.preferredTools,
      ...(capability.operations ?? []).map(({ tool }) => tool),
    ]) {
      assert.ok(exposed.includes(name), `${capability.id} recommends excluded tool ${name}`);
    }
  }
  for (const name of capabilityManifest.applyConfirmation?.tools ?? []) {
    assert.ok(exposed.includes(name), `apply confirmation advertises excluded tool ${name}`);
  }
  return capabilityManifest;
}

test("the restricted guide recommends only exposed tools", async () => {
  await withClient("standard", allowedNames.join(","), async (client) => {
    const { contents } = await client.readResource({ uri: routingGuideUri });
    assert.doesNotMatch(contents[0].text, /smart_semantic_search/u);
    assert.deepEqual(contents[0].text.match(/\b[a-z]+(?:_[a-z]+)+\b/gu)?.sort(), allowedNames);
  });
});

test("restricted runtime status recommends only exposed tools", async () => {
  await withClient("standard", allowedNames.join(","), async (client) => {
    const { capabilities } = await assertVisibleManifestTools(client);
    const vaultRead = capabilities.find(({ id }) => id === "vault-read");
    assert.equal(vaultRead.discoverable, true);
    assert.deepEqual(vaultRead.preferredTools, ["obsidian_read_note"]);
  });
});

function withProxy(runtime, bearer, profile, allowlist, run, protocolMode = "legacy") {
  return withClient(profile, allowlist, run, {
    entry: proxyEntrypoint,
    env: {
      MCP_PROTOCOL_MODE: protocolMode,
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_PORT: new URL(runtime.base).port,
      MCP_BACKEND_BEARER_TOKEN: bearer,
      MCP_PROXY_REQUIRE_EXISTING_BACKEND: "true",
    },
  });
}

async function assertProxyHidden(client, request) {
  const result = await client.callTool(request);
  assert.equal(result.isError, true, `${request.name} must be refused`);
  assert.equal(JSON.parse(result.content[0].text).error, "tool_not_exposed");
}

test("live proxy selects standard before applying either allowlist", async () => {
  const direct = "obsidian_manage_frontmatter";
  const governed = "obsidian_frontmatter_patch_plan";
  const allowlist = [direct, governed, runtimeStatus.name].join(",");
  const rest = createServer((request, response) => {
    if (request.url === "/") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        service: "Obsidian Local REST API",
        authenticated: true,
        versions: { obsidian: "fixture", self: "fixture" },
      }));
    } else if (request.method === "GET" && request.url === "/vault/Fixture.md") {
      response.setHeader("content-type", "application/vnd.olrapi.note+json");
      response.end(JSON.stringify({
        path: "Fixture.md",
        content: "---\nfixture: synthetic\n---\n",
        tags: [],
        frontmatter: { fixture: "synthetic" },
        stat: { ctime: 1, mtime: 1, size: 27 },
      }));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => rest.listen(0, "127.0.0.1", resolve));
  try {
    const runtime = await fixture({
      OBSIDIAN_RUNTIME_MODE: "live",
      OBSIDIAN_API_KEY: "synthetic-only",
      OBSIDIAN_BASE_URL: `http://127.0.0.1:${rest.address().port}`,
      OBSIDIAN_STARTUP_BLOCKING: "true",
      OBSIDIAN_ENABLE_CACHE: "false",
      MCP_WRITE_MODE: "full",
      MCP_TOOL_ALLOWLIST: allowlist,
    });
    try {
      const bearer = await token("allowlist-live-proxy");
      const http = new Client({ name: "allowlist-http-standard", version: "1" });
      const transport = new StreamableHTTPClientTransport(new URL(runtime.base + "/mcp/standard"), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      });
      try {
        await http.connect(transport);
        const expected = await listNames(http);
        assert.deepEqual(expected, [governed, runtimeStatus.name]);
        const request = {
          name: direct,
          arguments: { filePath: "Fixture.md", operation: "get", key: "fixture" },
        };
        for (const [localAllowlist, protocolMode] of [[allowlist, "legacy"], [undefined, "dual"]]) {
          await withProxy(runtime, bearer, "standard", localAllowlist, async (proxy) => {
            await assertProxyHidden(proxy, request);
            assert.deepEqual(await listNames(proxy), expected);
          }, protocolMode);
        }
      } finally {
        await transport.terminateSession().catch(() => undefined);
        await http.close();
      }
    } finally {
      await runtime.close();
    }
  } finally {
    await new Promise((resolve) => rest.close(resolve));
  }
});

test("a backend allowlist hides local proxy move tools from lists and direct calls", async () => {
  const runtime = await fixture({ OBSIDIAN_ENABLE_CACHE: "false", MCP_TOOL_ALLOWLIST: runtimeStatus.name });
  try {
    const bearer = await token("allowlist-local-proxy");
    await withProxy(runtime, bearer, "full", undefined, async (client) => {
      const move = {
        arguments: { planId: "7f5a0863-2b44-4fdb-a263-50688d55eff9", idempotencyKey: "synthetic-only" },
      };
      await assertProxyHidden(client, { ...move, name: "external_move_apply" });
      assert.deepEqual(await listNames(client), [runtimeStatus.name]);
      await assertProxyHidden(client, { ...move, name: "external_move_rollback" });
    });
  } finally {
    await runtime.close();
  }
});

test("proxy-only allowlist constrains status recommendations from an unfiltered backend", async () => {
  const runtime = await fixture({ MCP_TOOL_ALLOWLIST: "" });
  try {
    const bearer = await token("allowlist-proxy-manifest");
    await withProxy(runtime, bearer, "standard", allowedNames.join(","), async (client) => {
      const { capabilities } = await assertVisibleManifestTools(client);
      assert.deepEqual(capabilities.find(({ id }) => id === "vault-read").preferredTools, ["obsidian_read_note"]);
    });
  } finally {
    await runtime.close();
  }
});
