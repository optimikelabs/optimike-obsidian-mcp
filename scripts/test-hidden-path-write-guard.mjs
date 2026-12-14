#!/usr/bin/env node
// Direct write tools must refuse a hidden vault path (`.obsidian/`, `.trash/`,
// `.git/`…) before any effect: on the headless filesystem the bytes stay
// intact, and against Local REST no write request leaves the server. Internal
// writers (shared cache, journals, Bridges) do not use these tools.
import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import { hermeticApiKey } from "./test-support/hermetic-api-key.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { BaseErrorCode, McpError } from "../dist/types-global/errors.js";
import { ObsidianNoteReplaceJournal } from "../dist/services/operations/obsidianNoteReplaceJournal.js";

const MAIN_JS = ".obsidian/plugins/x/main.js";
const DATA_JSON = ".obsidian/plugins/x/data.json";
const VISIBLE = "Notes/Visible.md";
const REFUSAL = "hidden_path_write_refused";
const sha1 = (content) => createHash("sha1").update(content).digest("hex");

function detectWindowsShortName(root, entryName) {
  if (process.platform !== "win32") return undefined;
  try {
    const out = execFileSync("cmd.exe", ["/c", "dir", "/x", "/a", root], { encoding: "utf8" });
    const escaped = entryName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const match = out.match(new RegExp(`([A-Z0-9~_!-]+)\\s+${escaped}\\r?$`, "m"));
    return match?.[1] && !match[1].startsWith(".") ? match[1] : undefined;
  } catch {
    return undefined;
  }
}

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
    const visibleBefore = await readFile(path.join(root, VISIBLE), "utf8");
    const visibleHash = sha1(visibleBefore);
    // Junction/symlink pointing to `.obsidian` plus a Windows 8.3 short name (when enabled).
    await symlink(
      path.join(root, ".obsidian"),
      path.join(root, "visibleLink"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const shortObsidian = detectWindowsShortName(root, ".obsidian");
    const forbiddenNewPaths = [
      path.join(root, ".obsidian", "newSub", "evil.md"),
      path.join(root, ".obsidian", "newSub2", "moved.md"),
      path.join(root, ".obsidian", "plugins", "evilPlugin", "main.js"),
      path.join(root, ".obsidian", "plugins", "evilPlugin2", "main.js"),
    ];
    // Each attempt starts from the original bytes, so a miss cannot mask the next one.
    const reset = async () => {
      await rm(path.join(root, "Notes", "main.js"), { force: true });
      await rm(path.join(root, ".obsidian", "newSub"), { recursive: true, force: true });
      await rm(path.join(root, ".obsidian", "newSub2"), { recursive: true, force: true });
      await rm(path.join(root, ".obsidian", "plugins", "evilPlugin"), { recursive: true, force: true });
      await rm(path.join(root, ".obsidian", "plugins", "evilPlugin2"), { recursive: true, force: true });
      await writeFile(path.join(root, MAIN_JS), before.main);
      await writeFile(path.join(root, DATA_JSON), before.data);
      await writeFile(path.join(root, VISIBLE), visibleBefore, "utf8");
    };
    let effects = 0;
    const observe = async () => {
      const now = await snapshot(root);
      const anyCreated = await Promise.all(
        forbiddenNewPaths.map((p) => stat(p).then(() => true, () => false)),
      );
      if (!now.main.equals(before.main) || !now.data.equals(before.data) ||
          anyCreated.some(Boolean) ||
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
      // Symlink/junction + non-existent nested subdirectory (write and move).
      ["obsidian_update_note", { targetType: "filePath", targetIdentifier: "visibleLink/newSub/evil.md", modificationType: "wholeFile", wholeFileMode: "append", content: "evil" }],
      ["obsidian_move_note", { sourcePath: VISIBLE, targetPath: "visibleLink/newSub2/moved.md", expectedHash: visibleHash }],
      // Windows 8.3 short name + non-existent nested subdirectory (when 8.3 names exist on volume).
      ...(shortObsidian ? [
        ["obsidian_update_note", { targetType: "filePath", targetIdentifier: `${shortObsidian}/plugins/evilPlugin/main.js`, modificationType: "wholeFile", wholeFileMode: "append", content: "module.exports = class Evil {};" }],
        ["obsidian_move_note", { sourcePath: VISIBLE, targetPath: `${shortObsidian}/plugins/evilPlugin2/main.js`, expectedHash: visibleHash }],
      ] : []),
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
    if (!["GET", "HEAD"].includes(request.method ?? "")) {
      const recordedTarget = url.pathname.startsWith("/vault/")
        ? url.pathname.slice("/vault/".length).split("/").map(decodeURIComponent).join("/")
        : url.pathname;
      writes.push(`${request.method} ${recordedTarget}`);
      request.resume();
      response.statusCode = url.pathname.startsWith("/vault/") ? 204 : 404;
      response.end();
      return;
    }
    if (!url.pathname.startsWith("/vault/")) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    const relative = url.pathname.slice("/vault/".length).split("/").map(decodeURIComponent).join("/");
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
      // A traversal that Local REST resolves into the hidden folder or above `/vault/`.
      ["obsidian_delete_note", { filePath: "Notes/../.obsidian/plugins/x/data.json" }],
      ["obsidian_delete_note", { filePath: "Notes/../../.obsidian/plugins/x/data.json" }],
      ["obsidian_update_note", { targetType: "filePath", targetIdentifier: "Notes/../../.obsidian/plugins/x/main.js", modificationType: "wholeFile", wholeFileMode: "append", content: "\n//x" }],
      ["obsidian_update_note", { targetType: "filePath", targetIdentifier: "Notes/../../active/", modificationType: "wholeFile", wholeFileMode: "append", content: "\n//x" }],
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

await scenario("governed plan runtimes refuse hidden paths before backend read or date preparation", async () => {
  const restoreApiKey = hermeticApiKey("fixture-api-key");
  const { config } = await import("../dist/config/index.js");
  const { ObsidianNoteReplaceOperationAdapter } = await import("../dist/services/operations/obsidianNoteReplaceOperationAdapter.js");
  const { GovernedNoteReplaceRuntime } = await import("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js");
  const { GovernedFrontmatterRuntime } = await import("../dist/services/frontmatterProjectionRuntime.js");
  const { GovernedTextPatchRuntime } = await import("../dist/services/textPatchProjectionRuntime.js");
  const { GovernedBaseConfigRuntime } = await import("../dist/services/baseConfigProjectionRuntime.js");
  const { GovernedBaseFormulaRuntime } = await import("../dist/services/baseFormulaProjectionRuntime.js");
  const { GovernedCanvasRuntime } = await import("../dist/services/canvasProjectionRuntime.js");
  restoreApiKey();

  const jRoot = await mkdtemp(path.join(os.tmpdir(), "optimike-hidden-gov-"));
  const journal = new ObsidianNoteReplaceJournal(path.join(jRoot, "journal.sqlite"));
  const prevWriteMode = config.mcpWriteMode;
  config.mcpWriteMode = "full";
  let statusCalls = 0;
  let readCalls = 0;
  let prepareDateCalls = 0;
  const backend = {
    withContext: (_ctx, fn) => fn(),
    status: async () => {
      statusCalls += 1;
      throw new Error("status should not be called for a hidden path");
    },
    read: async () => {
      readCalls += 1;
      throw new Error("read should not be called for a hidden path");
    },
    prepareForPlan: async () => {
      prepareDateCalls += 1;
      throw new Error("prepareForPlan should not be called for a hidden path");
    },
    replace: async () => {
      throw new Error("replace should not be called for a hidden path");
    },
  };
  const adapter = new ObsidianNoteReplaceOperationAdapter(backend, journal);
  const noteRuntime = new GovernedNoteReplaceRuntime(backend, journal, adapter, 5_000);
  const frontmatterRuntime = new GovernedFrontmatterRuntime(noteRuntime);
  const textPatchRuntime = new GovernedTextPatchRuntime(noteRuntime);
  const baseConfigRuntime = new GovernedBaseConfigRuntime(backend, journal);
  const baseFormulaRuntime = new GovernedBaseFormulaRuntime(backend, journal, adapter, 5_000);
  const canvasRuntime = new GovernedCanvasRuntime(backend, journal, adapter, 5_000);
  try {
    const cases = [
      ["note_replace_plan", () => noteRuntime.planPublicDirect({ path: ".trash/x.md", nextContent: "---\ntitle: test\n---\nbody\n", idempotencyKey: "gov-hidden-replace" })],
      ["frontmatter_patch_plan", () => frontmatterRuntime.plan({ path: "Notes/.hidden/x.md", operations: [{ op: "set", key: "title", value: "x" }], idempotencyKey: "gov-hidden-fm" })],
      ["text_patch_plan", () => textPatchRuntime.plan({ path: ".trash/x.md", operations: [{ op: "replace_literal", search: "a", replacement: "b" }], idempotencyKey: "gov-hidden-tp" })],
      ["base_config_patch_plan", () => baseConfigRuntime.plan({ path: "Notes/.hidden/x.base", operations: [{ op: "set_formula", name: "f", expression: "1" }], idempotencyKey: "gov-hidden-bc" })],
      ["base_formula_patch_plan", () => baseFormulaRuntime.plan({ path: ".trash/x.base", operations: [{ op: "set_formula", name: "f", expression: "1" }], idempotencyKey: "gov-hidden-bf" })],
      ["canvas_patch_plan", () => canvasRuntime.plan({ path: ".trash/x.canvas", operations: [{ op: "add_text_node", id: "n1", text: "x", x: 0, y: 0, width: 100, height: 100 }], idempotencyKey: "gov-hidden-cv" })],
    ];
    for (const [label, run] of cases) {
      statusCalls = 0;
      readCalls = 0;
      prepareDateCalls = 0;
      await assert.rejects(run, (error) => {
        assert.ok(error instanceof McpError, `${label}: expected McpError, got ${error}`);
        assert.equal(error.code, BaseErrorCode.FORBIDDEN, `${label}: expected FORBIDDEN`);
        assert.equal(error.details?.reasonCode, REFUSAL, `${label}: expected ${REFUSAL}`);
        return true;
      });
      assert.deepEqual(
        { label, statusCalls, readCalls, prepareDateCalls },
        { label, statusCalls: 0, readCalls: 0, prepareDateCalls: 0 },
      );
    }
  } finally {
    config.mcpWriteMode = prevWriteMode;
    noteRuntime.close();
    baseFormulaRuntime.close();
    canvasRuntime.close();
    journal.close();
    await rm(jRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

if (failures.length) {
  console.error(`${failures.length} hidden-path write guard scenario(s) failed`);
  process.exit(1);
}
console.log("hidden-path write guard: all scenarios passed");
