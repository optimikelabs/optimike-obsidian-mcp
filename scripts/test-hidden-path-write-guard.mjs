#!/usr/bin/env node
// Direct write tools must refuse a hidden vault path (`.obsidian/`, `.trash/`,
// `.git/`…) before any effect: on the headless filesystem the bytes stay
// intact, and against Local REST no write request leaves the server. Internal
// writers (shared cache, journals, Bridges) do not use these tools.
import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const MAIN_JS = ".obsidian/plugins/x/main.js";
const DATA_JSON = ".obsidian/plugins/x/data.json";
const VISIBLE = "Notes/Visible.md";
const REFUSAL = "hidden_path_write_refused";
const sha1 = (content) => createHash("sha1").update(content).digest("hex");

async function createVault() {
  const root = await mkdtemp(path.join(os.tmpdir(), "optimike-hidden-guard-"));
  await mkdir(path.join(root, ".obsidian", "plugins", "x"), { recursive: true });
  await mkdir(path.join(root, "Notes"), { recursive: true });
  await writeFile(path.join(root, MAIN_JS), "module.exports = class X {};\n", "utf8");
  await writeFile(path.join(root, DATA_JSON), '{"a":1}\n', "utf8");
  await writeFile(path.join(root, VISIBLE), "Visible note.\n", "utf8");
  return root;
}

async function snapshot(root) {
  // A deleted or moved file reads as empty, which differs from the fixture bytes.
  const bytes = (relative) => readFile(path.join(root, relative)).catch(() => Buffer.alloc(0));
  return { main: await bytes(MAIN_JS), data: await bytes(DATA_JSON) };
}

async function connect(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...isolatedStateEnv(),
      OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_ENABLE_CACHE: "true",
      SEMANTIC_SEARCH_PREWARM: "false",
      MCP_TRANSPORT_TYPE: "stdio",
      MCP_TOOL_PROFILE: "full",
      MCP_LOG_LEVEL: "error",
      ...env,
    },
  });
  const client = new Client({ name: "hidden-path-write-guard", version: "0" });
  await client.connect(transport);
  return client;
}

const text = (result) => result.content?.map((item) => item.text ?? "").join("\n") ?? "";

/** Each call must fail explicitly with the guard's reason; returns every miss. */
async function missedRefusals(client, attempts, beforeEach = async () => {}) {
  const missed = [];
  for (const [name, args] of attempts) {
    await beforeEach();
    let outcome;
    try {
      const result = await client.callTool({ name, arguments: args });
      outcome = result.isError === true && text(result).includes(REFUSAL) ? undefined : text(result).slice(0, 300);
    } catch (error) {
      outcome = String(error?.message ?? error).includes(REFUSAL) ? undefined : String(error?.message ?? error).slice(0, 300);
    }
    if (outcome !== undefined) missed.push(`${name}: ${outcome}`);
  }
  return missed;
}

const failures = [];
async function scenario(label, run) {
  try {
    await run();
    console.log(`ok - ${label}`);
  } catch (error) {
    failures.push(label);
    console.error(`not ok - ${label}\n${error?.stack ?? error}`);
  }
}

await scenario("headless-filesystem direct tools leave hidden files intact", async () => {
  const root = await createVault();
  const client = await connect({
    OBSIDIAN_RUNTIME_MODE: "headless-filesystem",
    OBSIDIAN_VAULT: root,
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, ".obsidian", "optimike-mcp", "shared-cache.sqlite"),
    OBSIDIAN_API_KEY: "",
    OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
    MCP_WRITE_MODE: "guarded",
  });
  try {
    const before = await snapshot(root);
    const mainHash = sha1(before.main.toString("utf8"));
    const dataHash = sha1(before.data.toString("utf8"));
    // Each attempt starts from the original bytes, so a miss cannot mask the next one.
    const reset = async () => {
      await rm(path.join(root, "Notes", "main.js"), { force: true });
      await writeFile(path.join(root, MAIN_JS), before.main);
      await writeFile(path.join(root, DATA_JSON), before.data);
    };
    let effects = 0;
    const observe = async () => {
      const now = await snapshot(root);
      if (!now.main.equals(before.main) || !now.data.equals(before.data) ||
          await stat(path.join(root, "Notes", "main.js")).then(() => true, () => false)) effects += 1;
      await reset();
    };
    const attempts = [
      ["obsidian_update_note", { targetType: "filePath", targetIdentifier: MAIN_JS, modificationType: "wholeFile", wholeFileMode: "append", content: "\n//x" }],
      ["obsidian_search_replace", { targetType: "filePath", targetIdentifier: DATA_JSON, replacements: [{ search: '"a":1', replace: '"a":2' }] }],
      ["obsidian_manage_frontmatter", { filePath: MAIN_JS, operation: "set", key: "k", value: "v" }],
      ["obsidian_manage_tags", { filePath: MAIN_JS, operation: "add", tags: ["t"], expectedHash: mainHash }],
      ["obsidian_delete_note", { filePath: DATA_JSON, expectedHash: dataHash }],
      ["obsidian_move_note", { sourcePath: MAIN_JS, targetPath: "Notes/main.js", expectedHash: mainHash }],
    ];
    const missed = await missedRefusals(client, attempts, observe);
    await observe();
    assert.deepEqual({ missed, effects }, { missed: [], effects: 0 },
      `every direct write to a hidden path is refused with ${REFUSAL} and the files keep their bytes and place`);

    // Control: the same tool still writes an ordinary note in this setup.
    const visible = await client.callTool({
      name: "obsidian_update_note",
      arguments: { targetType: "filePath", targetIdentifier: VISIBLE, modificationType: "wholeFile", wholeFileMode: "append", content: "ok" },
    });
    assert.notEqual(visible.isError, true, text(visible));
    assert.equal(await readFile(path.join(root, VISIBLE), "utf8"), "Visible note.\nok");
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

await scenario("live direct tools send no Local REST write for a hidden path", async () => {
  const root = await createVault();
  const writes = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "test", self: "test" } }));
      return;
    }
    if (!url.pathname.startsWith("/vault/")) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    const relative = url.pathname.slice("/vault/".length).split("/").map(decodeURIComponent).join("/");
    if (!["GET", "HEAD"].includes(request.method ?? "")) {
      writes.push(`${request.method} ${relative}`);
      request.resume();
      response.statusCode = 204;
      response.end();
      return;
    }
    const absolute = path.join(root, relative);
    try {
      if (relative === "" || relative.endsWith("/")) {
        const entries = await readdir(absolute, { withFileTypes: true });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ files: entries.map((entry) => entry.name + (entry.isDirectory() ? "/" : "")) }));
        return;
      }
      const fileStat = await stat(absolute);
      const content = await readFile(absolute, "utf8");
      response.setHeader("x-obsidian-mtime", String(fileStat.mtimeMs / 1000));
      response.setHeader("x-obsidian-ctime", String(fileStat.ctimeMs / 1000));
      if (request.method === "HEAD") {
        response.setHeader("content-length", String(fileStat.size));
        response.end();
        return;
      }
      if (String(request.headers.accept ?? "").includes("application/vnd.olrapi.note+json")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          content,
          frontmatter: {},
          path: relative,
          stat: { ctime: Math.round(fileStat.ctimeMs), mtime: Math.round(fileStat.mtimeMs), size: fileStat.size },
          tags: [],
        }));
        return;
      }
      response.setHeader("content-type", "text/markdown");
      response.end(content);
    } catch {
      response.statusCode = 404;
      response.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = await connect({
    OBSIDIAN_RUNTIME_MODE: "hybrid",
    OBSIDIAN_VAULT: root,
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, ".obsidian", "optimike-mcp", "shared-cache.sqlite"),
    OBSIDIAN_API_KEY: "hidden-guard-key",
    OBSIDIAN_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    MCP_WRITE_MODE: "full",
  });
  try {
    const attempts = [
      ["obsidian_update_note", { targetType: "filePath", targetIdentifier: MAIN_JS, modificationType: "wholeFile", wholeFileMode: "append", content: "\n//x" }],
      // A JSON body would reach the tool as a parsed object and fail before
      // any write, so the live attempt targets the script.
      ["obsidian_search_replace", { targetType: "filePath", targetIdentifier: MAIN_JS, replacements: [{ search: "class X", replace: "class Y" }] }],
      ["obsidian_manage_frontmatter", { filePath: MAIN_JS, operation: "set", key: "k", value: "v" }],
      ["obsidian_manage_tags", { filePath: MAIN_JS, operation: "add", tags: ["t"] }],
      ["obsidian_delete_note", { filePath: DATA_JSON }],
      // A traversal that Local REST resolves into the hidden folder.
      ["obsidian_delete_note", { filePath: "Notes/../.obsidian/plugins/x/data.json" }],
    ];
    const missed = await missedRefusals(client, attempts);
    assert.deepEqual({ missed, writes }, { missed: [], writes: [] },
      `every direct write to a hidden path is refused with ${REFUSAL} and no write request reaches Local REST`);

    // Control: the fixture records the write of an ordinary note.
    const visible = await client.callTool({
      name: "obsidian_update_note",
      arguments: { targetType: "filePath", targetIdentifier: VISIBLE, modificationType: "wholeFile", wholeFileMode: "append", content: "ok" },
    });
    assert.notEqual(visible.isError, true, text(visible));
    assert.ok(writes.some((entry) => entry.endsWith(" " + VISIBLE)), `visible write recorded: ${writes}`);
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

if (failures.length) {
  console.error(`${failures.length} hidden-path write guard scenario(s) failed`);
  process.exit(1);
}
console.log("hidden-path write guard: all scenarios passed");
