import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient } from "@modelcontextprotocol/client";
import { StdioClientTransport as ModernStdio } from "@modelcontextprotocol/client/stdio";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { ListSkillsClientResultSchema, GetSkillClientResultSchema } from "../dist/mcp-server/resources/skillsSchemas.js";
import { TOOL_SURFACE_REGISTRY } from "../dist/mcp-server/toolSurfaceRegistry.js";
import { installToolProfileRegistrationGate } from "../dist/mcp-server/toolProfileRuntime.js";
import { fixture, token, raw, envelope, revision } from "./fixtures/mcp-2026/runtime.mjs";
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

async function withClient(profile, allowlist, run, { entry = entrypoint, env = {}, modern = false } = {}) {
  const identity = { name: "tool-allowlist-test", version: "1" };
  const client = modern
    ? new ModernClient(identity, { versionNegotiation: { mode: { pin: revision } } })
    : new Client(identity);
  const Transport = modern ? ModernStdio : StdioClientTransport;
  try {
    await client.connect(new Transport({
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
        arguments: { filePath: "Fixture.md" },
      });
      assert.equal(read.isError, false);
      assert.equal(JSON.parse(read.content[0].text).content, noteContent);

      // Direct reads refuse the JSON note shape, which needs Obsidian's metadata.
      const json = await client.callTool({
        name: "obsidian_read_note",
        arguments: { filePath: "Fixture.md", format: "json" },
      });
      assert.equal(json.isError, true);
      assert.equal(JSON.parse(json.content[0].text).error.details.reasonCode, "note_json_requires_obsidian");

      const list = await client.callTool(listRequest);
      assert.equal(list.isError, true, "direct calls to excluded tools must be refused");
      const property = await client.callTool({
        name: "obsidian_get_frontmatter",
        arguments: { filePath: "Fixture.md", key: "status" },
      });
      assert.equal(property.isError, true, "the new direct read must respect the same allowlist");
    });
  });

  test(`${profile}: an unset or empty allowlist preserves the profile`, async () => {
    const expected = compileToolProfileNames({
      profile,
      registrationMode: "headless-readonly",
      availableStaticRequirements: ["direct-vault-read"],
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

const unknownTool = "unknown_private_tool_marker";
const absentToolCases = [
  [listRequest.name, "SERVICE_UNAVAILABLE", "tool_not_exposed", /refresh the tool list/iu],
  ["bases_functions", "SERVICE_UNAVAILABLE", "tool_requires_obsidian", /open Obsidian/iu],
  [unknownTool, "NOT_FOUND", "tool_unknown", /unknown tool/iu],
];

function assertToolRefusal(result, code, reasonCode, message) {
  assert.equal(result.isError, true);
  const { ok, error, requestId, ...extra } = JSON.parse(result.content[0].text);
  assert.equal(ok, false);
  assert.deepEqual(extra, {});
  assert.equal(error?.code, code);
  assert.equal(error.details.reasonCode, reasonCode);
  assert.equal(error.details.retryable, false);
  assert.match(requestId, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(error.details, {
    reasonCode, requestId, retryable: false, mutationMayHaveApplied: false,
    nextAction: reasonCode === "tool_requires_obsidian" ? "ask_person" : "fix_request",
  });
  assert.match(error.message, message);
  for (const privateValue of [...allowedNames, unknownTool, "MCP_TOOL_ALLOWLIST"]) {
    assert.ok(!JSON.stringify(result).includes(privateValue));
  }
}

const unavailableWrites = [
  "obsidian_update_note", "obsidian_search_replace", "obsidian_delete_note",
  "obsidian_manage_frontmatter", "obsidian_manage_tags",
  "bases_create", "bases_upsert_config", "bases_upsert_rows",
];

test("headless readonly stdio directs all eight unavailable writes to Desktop", async (t) => {
  await withClient("full", undefined, async (client) => {
    for (const name of unavailableWrites) {
      await t.test(name, async () => {
        assertToolRefusal(await client.callTool({ name, arguments: {} }),
          "SERVICE_UNAVAILABLE", "tool_requires_obsidian", /open Obsidian/iu);
      });
    }
  });
});

test("headless readonly links refusal mentions the optional index and the index exposes links", async () => {
  const name = "obsidian_note_links";
  await withClient("full", undefined, async (client) => {
    assertToolRefusal(await client.callTool({ name, arguments: {} }),
      "SERVICE_UNAVAILABLE", "tool_requires_obsidian", /enable the headless link index/iu);
  });
  await withClient("full", undefined, async (client) => {
    assert.ok((await listNames(client)).includes(name));
  }, { env: { OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_HEADLESS_LINK_INDEX: "true" } });
});

for (const [name, code, reasonCode, message] of absentToolCases) {
  test(`headless stdio refuses ${name} with ${reasonCode}`, async () => {
    await withClient("full", allowedNames.join(","), async (client) => {
      assert.deepEqual(await listNames(client), allowedNames);
      assertToolRefusal(await client.callTool({ name, arguments: {} }), code, reasonCode, message);
    });
  });
}

test("headless modern stdio returns typed invalid-params errors for absent tools", async () => {
  await withClient("full", allowedNames.join(","), async (client) => {
    for (const [name, , reasonCode, message] of absentToolCases) {
      await assert.rejects(() => client.callTool({ name, arguments: {} }), (error) => {
        assert.equal(error.code, -32602);
        assert.equal(error.data?.reasonCode, reasonCode);
        assert.equal(error.data?.retryable, false);
        assert.match(error.message, message);
        return true;
      });
    }
  }, { env: { MCP_PROTOCOL_MODE: "dual" }, modern: true });
});

test("full live stdio refuses unknown tools and still lists Desktop tools", async () => {
  await withMockRest(async (env) => {
    await withClient("full", undefined, async (client) => {
      assert.ok((await listNames(client)).includes("obsidian_get_frontmatter"));
      assertToolRefusal(await client.callTool({ name: unknownTool, arguments: {} }),
        "NOT_FOUND", "tool_unknown", /unknown tool/iu);
    }, { env });
    await withClient("full", undefined, async (client) => {
      await assert.rejects(() => client.callTool({ name: unknownTool, arguments: {} }), {
        code: -32602,
        message: /The requested tool is unknown or unavailable\./u,
      });
    }, { env: { ...env, MCP_PROTOCOL_MODE: "dual" }, modern: true });
  });
});

test("live stdio gives a typed refusal for an allowlist-hidden tool", async () => {
  await withMockRest(async (env) => {
    await withClient("full", allowedNames.join(","), async (client) => {
      assertToolRefusal(await client.callTool(listRequest),
        "SERVICE_UNAVAILABLE", "tool_not_exposed", /refresh the tool list/iu);
    }, { env });
  });
});

test("headless status reports Local REST as unused without probing it", async () => {
  await withMockRest(async (live, requestCount) => {
    const env = { ...live, OBSIDIAN_RUNTIME_MODE: "headless-readonly" };
    await withClient("full", allowedNames.join(","), async (client) => {
      const result = await client.callTool(runtimeStatus);
      assert.equal(result.isError, false);
      const { capabilityManifest } = JSON.parse(result.content[0].text);
      const localRest = capabilityManifest.capabilities.find(({ id }) => id === "local-rest");
      assert.equal(localRest.available, false);
      assert.equal(localRest.reasonCode, "local_rest_not_used_headless");
      assert.equal(localRest.nextAction, "none");
      for (const privateValue of [live.OBSIDIAN_API_KEY, live.OBSIDIAN_BASE_URL, "OBSIDIAN_API_KEY", "OBSIDIAN_BASE_URL"]) {
        assert.ok(!JSON.stringify(result).includes(privateValue));
      }
      assert.equal(requestCount(), 0);
    }, { env });
  });
});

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
  assertToolRefusal(result, "SERVICE_UNAVAILABLE", "tool_not_exposed", /refresh the tool list/iu);
}

function assertModernToolRefusal(reasonCode, message) {
  return (error) => {
    assert.equal(error.code, -32602);
    assert.deepEqual(Object.keys(error.data ?? {}).sort(), ["mutationMayHaveApplied", "nextAction", "reasonCode", "requestId", "retryable"]);
    assert.equal(error.data.reasonCode, reasonCode);
    assert.equal(error.data.retryable, false);
    assert.match(error.message, message);
    return true;
  };
}

test("headless stdio proxy returns typed refusals before backend dispatch", async (t) => {
  const runtime = await fixture({ MCP_TOOL_ALLOWLIST: "", MCP_HTTP_MAX_SESSIONS: "10" });
  const calls = [];
  // Observe the actual HTTP hop while leaving dispatch to the real backend.
  const relay = createServer((req, res) => {
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (request.method === "tools/call") calls.push(request.params.name);
      });
    }
    const upstream = httpRequest(runtime.base + req.url, {
      method: req.method,
      headers: req.headers,
    }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
      res.once("close", () => reply.destroy());
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
  try {
    const observed = { base: `http://127.0.0.1:${relay.address().port}` };
    const bearer = await token("allowlist-headless-proxy");
    const cases = [
      ["operon_status", "SERVICE_UNAVAILABLE", "tool_not_exposed", /refresh the tool list/iu],
      ...absentToolCases.slice(1),
      ["obsidian_update_note", "SERVICE_UNAVAILABLE", "tool_requires_obsidian", /open Obsidian/iu],
      ["obsidian_note_links", "SERVICE_UNAVAILABLE", "tool_requires_obsidian", /enable the headless link index/iu],
    ];
    await t.test("backend full catalogue would dispatch the profile-hidden tool", async () => {
      await withProxy(observed, bearer, "full", undefined, async (client) => {
        assert.ok((await listNames(client)).includes("operon_status"));
        await client.callTool({ name: "operon_status", arguments: {} });
      });
      assert.deepEqual(calls.splice(0), ["operon_status"]);
    });
    await withProxy(observed, await token("allowlist-headless-standard"), "standard", undefined, async (client) => {
      const { tools, _meta } = await client.listTools();
      assert.equal(_meta?.["optimike.net/toolCallSurface"], undefined);
      for (const [name, code, reasonCode, message] of cases) {
        await t.test(name, async () => {
          assert.ok(!tools.some((tool) => tool.name === name));
          assertToolRefusal(await client.callTool({ name, arguments: {} }), code, reasonCode, message);
        });
      }
    });
    await t.test("modern client gets typed invalid params over stdio", async () => {
      await withClient("standard", allowedNames.join(","), async (client) => {
        for (const [name, , reasonCode, message] of cases) {
          await assert.rejects(() => client.callTool({ name, arguments: {} }),
            assertModernToolRefusal(reasonCode, message));
        }
      }, {
        entry: proxyEntrypoint,
        env: {
          ...proxyEnv(observed, await token("allowlist-headless-modern")),
          // The backend's mode owns the classification even when the proxy is configured differently.
          OBSIDIAN_RUNTIME_MODE: "headless-filesystem",
        },
        modern: true,
      });
    });
    await t.test("none of the refused calls reached the backend", () => {
      assert.deepEqual(calls, []);
    });
  } finally {
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
    await runtime.close();
  }
});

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


const knownNames = new Set(TOOL_SURFACE_REGISTRY.map(({ name }) => name));
const govern = "obsidian_frontmatter_patch_plan";
const governedRequest = {
  name: govern,
  arguments: { path: "Fixture.md", idempotencyKey: "fixture-only", operations: [{ op: "set", key: "test", value: 1 }] },
};

function assertExposedReferences(payload, exposed, label) {
  const tokens = (JSON.stringify(payload) ?? "").match(/[A-Za-z0-9_]+/gu) ?? [];
  const hidden = [...new Set(tokens.flatMap((token) => token.split("__"))
    .filter((name) => knownNames.has(name) && !exposed.includes(name)))];
  assert.deepEqual(hidden, [], label + " mentions tools outside the effective surface");
}

async function assertGuidanceSurface(client, exposed) {
  const catalogue = await client.listTools();
  assert.deepEqual(catalogue.tools.map(({ name }) => name).sort(), [...exposed].sort());
  assertExposedReferences(catalogue.tools, exposed, "tool declarations");
  assertExposedReferences(await client.getInstructions(), exposed, "connection instructions");
  if (client.listResources) {
    const { resources } = await client.listResources();
    assertExposedReferences(resources, exposed, "resource catalogue");
    for (const { uri } of resources) {
      assertExposedReferences(await client.readResource({ uri }), exposed, uri);
    }
  }
  if (exposed.includes(runtimeStatus.name)) {
    assertExposedReferences(await client.callTool(runtimeStatus), exposed, "runtime status and manifest");
  }
}

async function assertInstructionsRefusal(client) {
  const result = await client.callTool(governedRequest);
  assert.equal(result.isError, true);
  const refusal = JSON.parse(result.content[0].text);
  assert.equal(refusal.error.details.reasonCode, "vault_instructions_unread");
  assert.match(refusal.error.message, /writes cannot be planned on this surface/iu);
  assert.equal(refusal.vaultInstructions.nextActions, undefined);
  assertExposedReferences(refusal, [govern], "vault instruction refusal and nextActions");
}

async function withMockRest(run) {
  let requests = 0;
  const rest = createServer((request, response) => {
    requests++;
    if (request.url === "/") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "fixture" },
      }));
    } else if (request.url === "/vault/AGENTS.md") {
      response.setHeader("content-type", "text/markdown");
      response.end("Synthetic vault instructions.\n");
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => rest.listen(0, "127.0.0.1", resolve));
  try {
    await run({
      OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_API_KEY: "synthetic-only",
      OBSIDIAN_BASE_URL: `http://127.0.0.1:${rest.address().port}`,
      OBSIDIAN_STARTUP_BLOCKING: "true", OBSIDIAN_ENABLE_CACHE: "false", MCP_WRITE_MODE: "full",
    }, () => requests);
  } finally {
    await new Promise((resolve) => rest.close(resolve));
  }
}

function proxyEnv(runtime, bearer) {
  return {
    MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: new URL(runtime.base).port,
    MCP_BACKEND_BEARER_TOKEN: bearer, MCP_PROXY_REQUIRE_EXISTING_BACKEND: "true",
    MCP_PROTOCOL_MODE: "dual",
  };
}

function rawClient(runtime, bearer, route) {
  async function request(method, params = {}) {
    const { response, payload } = await raw(runtime.base, envelope(method, params), bearer, {}, route);
    assert.equal(response.status, 200);
    if (payload?.error) throw new Error(payload.error.message);
    assert.ok(payload?.result, method);
    return payload.result;
  }
  return {
    request,
    getInstructions: async () => (await request("server/discover")).instructions,
    listTools: () => request("tools/list"),
    listResources: () => request("resources/list"),
    readResource: (params) => request("resources/read", params),
    callTool: (params) => request("tools/call", params),
  };
}

test("proxy rechecks the profile before a call after late canonical registration", async () => {
  const direct = "obsidian_manage_frontmatter";
  let registered = false;
  let directRuns = 0;
  const previous = process.env.MCP_TOOL_ALLOWLIST;
  process.env.MCP_TOOL_ALLOWLIST = [direct, govern, runtimeStatus.name].join(",");
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "dynamic-tool-fixture", version: "1" });
    installToolProfileRegistrationGate(server, "full");
    const definition = { description: "Synthetic fixture", annotations: { readOnlyHint: true } };
    const reply = (text) => ({ content: [{ type: "text", text }] });
    server.registerTool(direct, definition, () => { directRuns++; return reply("direct callback ran"); });
    server.registerTool(runtimeStatus.name, definition, () => reply("synthetic status"));
    if (registered) {
      for (const role of ["plan", "apply", "status", "recover"]) {
        server.registerTool("obsidian_frontmatter_patch_" + role, definition, () => reply("canonical callback ran"));
      }
    }
    return server;
  });
  const http = createServer(async (req, res) => {
    if (req.url === "/healthz") {
      return res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = new Request(`http://127.0.0.1:${http.address().port}${req.url}`, {
      method: req.method, headers: req.headers,
      ...(req.method === "POST" && { body: Buffer.concat(chunks) }),
    });
    const output = await handler.fetch(input);
    res.writeHead(output.status, Object.fromEntries(output.headers));
    res.end(Buffer.from(await output.arrayBuffer()));
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  try {
    const runtime = { base: `http://127.0.0.1:${http.address().port}` };
    for (const modern of [false, true]) {
      registered = false;
      await withClient("standard", process.env.MCP_TOOL_ALLOWLIST, async (client) => {
        assert.deepEqual(await listNames(client), [direct, runtimeStatus.name]);
        registered = true;
        const request = { name: direct, arguments: {} };
        if (modern) {
          await assert.rejects(() => client.callTool(request),
            assertModernToolRefusal("tool_not_exposed", /refresh the tool list/iu));
        } else {
          await assertProxyHidden(client, request);
        }
        assert.equal(directRuns, 0);
        assert.deepEqual(await listNames(client), [govern, runtimeStatus.name]);
      }, { entry: proxyEntrypoint, env: proxyEnv(runtime), modern });
    }
  } finally {
    if (previous === undefined) delete process.env.MCP_TOOL_ALLOWLIST;
    else process.env.MCP_TOOL_ALLOWLIST = previous;
    await handler.close();
    await new Promise((resolve) => http.close(resolve));
  }
});

test("enforced vault instructions with a hidden reader give no unreachable actions", async () => {
  await withMockRest(async (live) => {
    const env = { ...live, MCP_VAULT_INSTRUCTIONS: "enforce", MCP_PROTOCOL_MODE: "dual" };
    for (const modern of [false, true]) {
      await withClient("standard", govern, async (client) => {
        await assertGuidanceSurface(client, [govern]);
        assert.match(client.getInstructions(), /writes cannot be planned on this surface/iu);
        await assertInstructionsRefusal(client);
      }, { env, modern });
    }
    for (const backendRestricted of [true, false]) {
      const runtime = await fixture({ ...env, MCP_TOOL_ALLOWLIST: backendRestricted ? govern : "" });
      try {
        const bearer = await token("allowlist-instruction-fixture");
        if (backendRestricted) {
          for (const route of ["/mcp", "/mcp/standard", "/mcp/full"]) {
            const client = rawClient(runtime, bearer, route);
            await assertGuidanceSurface(client, [govern]);
            assert.match(await client.getInstructions(), /writes cannot be planned on this surface/iu);
            await assertInstructionsRefusal(client);
            const legacy = new Client({ name: "allowlist-vault-http", version: "1" });
            const transport = new StreamableHTTPClientTransport(new URL(runtime.base + route), {
              requestInit: { headers: { Authorization: "Bearer " + bearer } },
            });
            try {
              await legacy.connect(transport);
              await assertGuidanceSurface(legacy, [govern]);
              assert.match(legacy.getInstructions(), /writes cannot be planned on this surface/iu);
              await assertInstructionsRefusal(legacy);
            } finally {
              await transport.terminateSession().catch(() => undefined);
              await legacy.close();
            }
          }
        }
        for (const modern of [false, true]) {
          await withClient("standard", backendRestricted ? undefined : govern, async (client) => {
            assertExposedReferences(client.getInstructions(), [govern], "proxy connection instructions");
            assert.match(client.getInstructions(), /writes cannot be planned on this surface/iu);
            await assertInstructionsRefusal(client);
          }, { entry: proxyEntrypoint, env: { ...proxyEnv(runtime, bearer), MCP_VAULT_INSTRUCTIONS: "enforce" }, modern });
        }
      } finally {
        await runtime.close();
      }
    }
  });
});

test("restricted Base and legacy compatibility descriptions mention only exposed tools", async () => {
  await withMockRest(async (env) => {
    await withClient("full", "bases_upsert_config,list_all_tasks", (client) =>
      assertGuidanceSurface(client, ["bases_upsert_config", "list_all_tasks"]), { env });
  });
});

test("the two-tool pilot exposes only compatible Skills and guidance", async () => {
  const roots = path.join(isolatedStateDirectory, "skills-root");
  const rootsFile = path.join(isolatedStateDirectory, "roots.json");
  const skillsFile = path.join(isolatedStateDirectory, "skills.json");
  const publications = [];
  for (const [name, tool] of [["visible", allowedNames[0]], ["hidden", "obsidian_list_notes"], ["profile-hidden", "external_read"]]) {
    const directory = path.join(roots, name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: Use ${tool} for the vault\n---\nCall ${tool}.\n`, "utf8");
    publications.push({ rootId: "fixture", path: name, profiles: ["full", "standard"], requiredTools: [tool] });
  }
  await writeFile(rootsFile, JSON.stringify({
    version: 1, roots: [{ id: "fixture", path: roots, capabilities: ["visible", "readable"] }],
  }), "utf8");
  await writeFile(skillsFile, JSON.stringify({ version: 1, skills: publications }), "utf8");
  const env = { MCP_EXTERNAL_ROOTS_FILE: rootsFile, MCP_SKILLS_CONFIG_FILE: skillsFile, MCP_PROTOCOL_MODE: "dual" };
  const skillUri = (name) => `skill://fixture/${name}/SKILL.md`;
  const check = async (client) => {
    await assertGuidanceSurface(client, allowedNames);
    const request = (method, params, schema) => client instanceof ModernClient
      ? client.request({ method, params }, schema)
      : client.request(method, params);
    const listed = await request("skills/list", {}, ListSkillsClientResultSchema);
    assertExposedReferences(listed, allowedNames, "Skills catalogue");
    assert.deepEqual(listed.skills.map(({ uri }) => uri), [skillUri("visible")]);
    assertExposedReferences(await request("skills/get", { uri: skillUri("visible") }, GetSkillClientResultSchema), allowedNames, "Skill metadata");
    assertExposedReferences(await client.readResource({ uri: skillUri("visible") }), allowedNames, "Skill document");
    await assert.rejects(() => request("skills/get", { uri: skillUri("hidden") }, GetSkillClientResultSchema), /unavailable/iu);
    await assert.rejects(() => client.readResource({ uri: skillUri("hidden") }), /unavailable/iu);
  };
  await withClient("full", allowedNames.join(","), check, { env, modern: true });
  for (const backendRestricted of [true, false]) {
    const runtime = await fixture({
      ...env,
      OBSIDIAN_ENABLE_CACHE: "false",
      OBSIDIAN_HEADLESS_DIRECT_READS: "true",
      // The runtime status then describes the search index too.
      OBSIDIAN_HEADLESS_SEARCH: "true",
      OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
      MCP_TOOL_ALLOWLIST: backendRestricted ? allowedNames.join(",") : "",
    });
    try {
      const bearer = await token("allowlist-skill-fixture");
      if (backendRestricted) {
        for (const route of ["/mcp", "/mcp/standard", "/mcp/full"]) await check(rawClient(runtime, bearer, route));
      } else {
        const standard = rawClient(runtime, bearer, "/mcp/standard");
        const exposed = await listNames(standard);
        assert.ok(!exposed.includes("external_read"));
        const listed = await standard.request("skills/list");
        assert.deepEqual(listed.skills.map(({ uri }) => uri), [
          skillUri("hidden"), skillUri("profile-hidden"), skillUri("visible"),
        ]);
      }
      await withClient("full", backendRestricted ? undefined : allowedNames.join(","), check, {
        entry: proxyEntrypoint, env: { ...env, ...proxyEnv(runtime, bearer) }, modern: true,
      });
    } finally {
      await runtime.close();
    }
  }
});

test("operational retains a full Skill that only mentions a hidden historical tool", async () => {
  const roots = path.join(isolatedStateDirectory, "historical-skills");
  const directory = path.join(roots, "notice");
  const rootsFile = path.join(isolatedStateDirectory, "historical-roots.json");
  const skillsFile = path.join(isolatedStateDirectory, "historical-skills.json");
  const uri = "skill://fixture/notice/SKILL.md";
  const content = "---\nname: notice\ndescription: Read a note\n---\nRead with obsidian_read_note. Historical reference: obsidian_manage_frontmatter.\n";
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "SKILL.md"), content, "utf8");
  await writeFile(rootsFile, JSON.stringify({
    version: 1, roots: [{ id: "fixture", path: roots, capabilities: ["visible", "readable"] }],
  }), "utf8");
  const publication = { rootId: "fixture", path: "notice", profiles: ["full"] };
  await withMockRest(async (live) => {
    const env = {
      ...live, MCP_EXTERNAL_ROOTS_FILE: rootsFile, MCP_SKILLS_CONFIG_FILE: skillsFile, MCP_PROTOCOL_MODE: "dual",
    };
    for (const allowlist of [undefined, "", allowedNames.join(",")]) {
      const configured = allowlist ? { ...publication, requiredTools: [allowedNames[0]] } : publication;
      await writeFile(skillsFile, JSON.stringify({ version: 1, skills: [configured] }), "utf8");
      await withClient("operational", allowlist, async (client) => {
        const tools = await listNames(client);
        assert.ok(tools.includes(allowedNames[0]));
        assert.ok(!tools.includes("obsidian_manage_frontmatter"));
        const listed = await client.request({ method: "skills/list", params: {} }, ListSkillsClientResultSchema);
        assert.deepEqual(listed.skills.map((skill) => skill.uri), [uri]);
        assert.equal((await client.readResource({ uri })).contents[0].text, content);
      }, { env, modern: true });
    }
  });
});
