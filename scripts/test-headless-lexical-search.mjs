import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let scratch, vault, rest, restUrl;
const fixtures = new Map([
  ["Regex/Team\u00a0Note.md", "prefix\r\nMarker\r\nfirst\r\nsecond\r\nmarker\r\nsuffix"],
  ["Rank/A.md", "---\naliases: [Éclair]\n---\nNeutral text."],
  ["Rank/Body.md", "Éclair neutral context."],
  ["Rank/Heading.md", "# Éclair\nNeutral text."],
  ["Page/A.md", "tiephrase"],
  ["Page/Z.md", "tiephrase"],
  ["Path/Note.md", "scopeword"],
  ["PathSibling/Note.md", "scopeword"],
  ["Budget/Backtrack.md", "preface\n" + "a".repeat(128) + "!\nafter"],
  ["Search.md", "sourceword own vault marker"],
  [".hidden/Hidden.md", "sourceword hidden marker"],
  ["Excluded/Hidden.md", "sourceword excluded marker"],
]);

before(async () => {
  scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "headless-search-")));
  vault = path.join(scratch, "vault");
  for (const [file, text] of fixtures) {
    await mkdir(path.dirname(path.join(vault, file)), { recursive: true });
    await writeFile(path.join(vault, file), text, "utf8");
    const day = file === "Rank/Body.md" ? "2025-02-01" : "2025-01-01";
    await utimes(path.join(vault, file), new Date(day), new Date(day));
  }
  await writeFile(path.join(scratch, "Outside.md"), "sourceword outside marker", "utf8");
  await symlink(scratch, path.join(vault, "Alias"), process.platform === "win32" ? "junction" : "dir");
  rest = createServer((request, response) => {
    const reply = (data) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(data));
    };
    if (request.url === "/") {
      return reply({ service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "3.5.1" } });
    }
    if (request.url?.startsWith("/search/simple/")) {
      return reply([{ filename: "Desktop.md", matches: [{ context: "sourceword" }] }]);
    }
    if (request.url === "/vault/Desktop.md") {
      return reply({ content: "sourceword from simulated Desktop", frontmatter: {}, path: "Desktop.md",
        stat: { ctime: 1735689600000, mtime: 1735689600000, size: 33 }, tags: [] });
    }
    response.writeHead(404).end();
  });
  rest.listen(0, "127.0.0.1");
  await once(rest, "listening");
  restUrl = `http://127.0.0.1:${rest.address().port}`;
});

after(async () => {
  if (rest) await new Promise(resolve => rest.close(resolve));
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function withClient(run, { mode = "headless-readonly", enabled = true } = {}) {
  const client = new Client({ name: "headless-search-fixture", version: "1" });
  const usingRest = mode === "live" || mode === "hybrid";
  const { OBSIDIAN_HEADLESS_SEARCH: _search, OBSIDIAN_HEADLESS_DIRECT_READS: _reader, ...environment } = process.env;
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...environment,
        OBSIDIAN_RUNTIME_MODE: mode,
        OBSIDIAN_VAULT: vault,
        OBSIDIAN_API_KEY: usingRest ? "fixture" : "",
        OBSIDIAN_BASE_URL: usingRest ? restUrl : "http://127.0.0.1:1",
        OBSIDIAN_ENABLE_CACHE: usingRest ? "true" : "false",
        OBSIDIAN_CACHE_SOURCE: "filesystem",
        OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(scratch, "cache.sqlite"),
        OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Excluded/",
        OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(scratch, "missing-receipt.json"),
        SEMANTIC_SEARCH_PREWARM: "false",
        MCP_TRANSPORT_TYPE: "stdio",
        MCP_PROTOCOL_MODE: "legacy",
        MCP_WRITE_MODE: "readonly",
        MCP_TOOL_PROFILE: "full",
        MCP_LOG_LEVEL: "error",
        ...(enabled && { OBSIDIAN_HEADLESS_SEARCH: "true" }),
      },
    }));
    return await run(client);
  } finally {
    await client.close();
  }
}

async function search(client, args) {
  const result = await client.callTool({ name: "obsidian_global_search", arguments: args }, undefined, { timeout: 6000 });
  return { failed: Boolean(result.isError), payload: JSON.parse(result.content[0].text) };
}

async function good(client, args) {
  const { failed, payload } = await search(client, args);
  assert.equal(failed, false, JSON.stringify(payload));
  return payload;
}

async function refused(client, args, code, reasonCode) {
  const { failed, payload } = await search(client, args);
  assert.equal(failed, true, JSON.stringify(payload));
  assert.equal(payload.error.code, code);
  assert.equal(payload.error.details.reasonCode, reasonCode);
  assert.match(payload.error.message, /local filesystem search/i);
  assert.equal(payload.results, undefined);
}

test("opt-in is inert by default in five modes and ignored outside headless-readonly", async () => {
  const modes = ["live", "hybrid", "headless-readonly", "headless-guarded", "headless-filesystem"];
  const observe = (mode, enabled) => withClient(async client => {
    const searchTool = (await client.listTools()).tools.find(tool => tool.name === "obsidian_global_search");
    if (mode.startsWith("headless")) {
      assert.equal(searchTool, undefined, mode);
      return;
    }
    assert.ok(searchTool);
    assert.equal(searchTool.inputSchema.properties.mode, undefined, mode);
    const response = await search(client, { query: "sourceword" });
    assert.equal(response.payload.headlessRead, undefined, mode);
    assert.equal(response.failed, false, JSON.stringify(response));
    assert.deepEqual(response.payload.results.map(hit => hit.path), ["Desktop.md"]);
    return { searchTool, response };
  }, { mode, enabled });
  for (const mode of modes) {
    const baseline = await observe(mode, false);
    if (mode !== "headless-readonly") assert.deepEqual(await observe(mode, true), baseline);
  }
  if (process.env.HEADLESS_SEARCH_BASELINE_ONLY !== "true") {
    await withClient(async client => {
      const searchTool = (await client.listTools()).tools.find(tool => tool.name === "obsidian_global_search");
      assert.deepEqual(searchTool.inputSchema.properties.mode.enum, ["exact", "ranked"]);
      assert.equal(searchTool.annotations.readOnlyHint, true);
      const status = await client.callTool({ name: "obsidian_runtime_status", arguments: {} });
      assert.equal(Boolean(status.isError), false);
      const diagnostics = JSON.parse(status.content[0].text);
      assert.deepEqual(diagnostics.headlessSearch, { source: "filesystem-direct", available: true });
      const readCapability = diagnostics.capabilityManifest.capabilities.find(({ id }) => id === "vault-read");
      assert.equal(readCapability.available, true);
      assert.deepEqual(readCapability.preferredTools, ["obsidian_global_search"]);
    });
  }
});

test("regex anchors match each line and explicit patterns can span lines", () => withClient(async client => {
  const options = { searchInPath: "Regex", useRegex: true, responseMode: "detailed", maxMatchesPerFile: 1 };
  const perLine = await good(client, { ...options, query: "^Marker$" });
  assert.equal(perLine.totalMatchesFound, 2);
  assert.equal(perLine.results[0].returnedMatchCount, 1);
  assert.equal(perLine.results[0].matches[0].matchText, "Marker");
  assert.equal(perLine.results[0].diskPath, "Regex/Team\u00a0Note.md");
  assert.equal(perLine.results[0].path, "Regex/Team Note.md");
  const crossLine = await good(client, { ...options, query: "^first\\r?\\nsecond$" });
  assert.equal(crossLine.results[0].matches[0].matchText, "first\r\nsecond");
  assert.equal((await good(client, { ...options, query: "^" })).totalMatchesFound, 11);
}));

test("exact search respects case for regex and literal input", () => withClient(async client => {
  for (const useRegex of [false, true]) {
    const query = useRegex ? "^Marker$" : "Marker";
    const args = { query, useRegex, searchInPath: "Regex" };
    assert.equal((await good(client, args)).totalMatchesFound, 2);
    assert.equal((await good(client, { ...args, caseSensitive: true })).totalMatchesFound, 1);
  }
}));

test("BM25F ranks aliases and headings, folds accents, and applies date filters", () => withClient(async client => {
  const args = { query: "ECLAIR", mode: "ranked", searchInPath: "Rank" };
  const ranked = await good(client, args);
  assert.deepEqual(ranked.results.map(hit => hit.path), ["Rank/A.md", "Rank/Heading.md", "Rank/Body.md"]);
  assert.ok(ranked.results[0].score > ranked.results[1].score && ranked.results[1].score > ranked.results[2].score);
  assert.equal(ranked.mode, "ranked");
  assert.deepEqual((await good(client, { ...args, modified_since: "2025-01-15" })).results.map(hit => hit.path), ["Rank/Body.md"]);
  await refused(client, { ...args, modified_since: "not a date" }, "VALIDATION_ERROR", "headless_search_invalid_input");
  await refused(client, { ...args, caseSensitive: true }, "VALIDATION_ERROR", "headless_search_invalid_input");
}));

test("ties use stable paths across pages for exact and ranked results", () => withClient(async client => {
  for (const mode of ["exact", "ranked"]) {
    const args = { query: "tiephrase", mode, searchInPath: "Page", pageSize: 1, responseMode: "detailed" };
    const first = await good(client, args);
    assert.equal(first.hasMore, true);
    assert.equal(first.results[0].path, "Page/A.md");
    assert.deepEqual(first.alsoFoundInFiles, ["Page/Z.md"]);
    assert.equal(first.totalMatchesFound, 2);
    const second = await good(client, { ...args, page: first.nextPage });
    assert.equal(second.results[0].path, "Page/Z.md");
    assert.equal(second.hasMore, false);
    assert.equal(second.totalMatchesFound, first.totalMatchesFound);
    assert.equal((await good(client, { ...args, page: 3 })).results.length, 0);
  }
}));

test("directory scope cannot leak siblings, hidden notes, exclusions or links", () => withClient(async client => {
  assert.deepEqual((await good(client, { query: "scopeword", searchInPath: "Path" })).results.map(hit => hit.path), ["Path/Note.md"]);
  const visible = await good(client, { query: "sourceword", responseMode: "detailed" });
  assert.deepEqual(visible.results.map(hit => hit.path), ["Search.md"]);
  for (const searchInPath of [".hidden", "Excluded"]) {
    await refused(client, { query: "sourceword", searchInPath }, "NOT_FOUND", "headless_search_scope_unavailable");
  }
  await refused(client, { query: "sourceword", searchInPath: ".." }, "VALIDATION_ERROR", "headless_search_invalid_input");
  for (const [file, content] of fixtures) assert.equal(await readFile(path.join(vault, file), "utf8"), content);
}));

test("unknown operators and unsupported query syntax are refused", () => withClient(async client => {
  for (const query of ["invented:sourceword", "tag:#topic", "sourceword OR own", '"sourceword"', "/sourceword/", "[prop:sourceword]"]) {
    await refused(client, { query }, "VALIDATION_ERROR", "headless_search_unsupported_query");
  }
  await refused(client, { query: "[" , useRegex: true }, "VALIDATION_ERROR", "headless_search_invalid_regex");
  await refused(client, { query: "x".repeat(1025), useRegex: true }, "VALIDATION_ERROR", "headless_search_budget");
  await refused(client, { query: "sourceword", pageSize: 501 }, "VALIDATION_ERROR", "headless_search_budget");
}));

test("filesystem source is reported on both hits and empty results", () => withClient(async client => {
  for (const query of ["sourceword", "nohitkeyword"]) {
    const response = await good(client, { query });
    assert.equal(response.headlessRead.source, "filesystem-direct");
    assert.equal(response.headlessRead.freshness, "local-disk");
    assert.equal(response.headlessRead.upstreamSync, "unknown");
    assert.ok(Number.isFinite(response.scanStartedAt));
  }
}));

test("catastrophic multiline expression times out and releases the server", () => withClient(async client => {
  await refused(client, { query: "^(a+)+$", useRegex: true, searchInPath: "Budget" }, "TIMEOUT", "headless_search_regex_timeout");
  assert.equal((await good(client, { query: "^after$", useRegex: true, searchInPath: "Budget" })).totalMatchesFound, 1);
}));
