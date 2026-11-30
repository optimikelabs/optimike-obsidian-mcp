#!/usr/bin/env node
import { syntheticSyncHeartbeat } from "./test-support/synthetic-sync-heartbeat.mjs";

// End to end through the real server process (dist/index.js, stdio,
// headless-filesystem) on temporary vaults: server instructions, a refused
// governed plan, read proofs through obsidian_read_note, a rule edited on disk
// during the session, the off / no-AGENTS.md cases, a decomposed (NFD) folder
// name next to its NFC twin, and an ordinary read under enforce.

import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TOOL_SEARCH_INSTRUCTION } from "../dist/mcp-server/toolSearchHints.js";

const tempRoot = mkdtempSync(path.join(tmpdir(), "optimike-vault-instructions-e2e-"));

function vault(files) {
  const root = mkdtempSync(path.join(tempRoot, "vault-"));
  writeVault(root, ".obsidian/community-plugins.json", JSON.stringify(["frontmatter-date-manager"]));
  writeVault(root, ".obsidian/plugins/frontmatter-date-manager/data.json", JSON.stringify({
    headerCreated: "created_at",
    headerUpdated: "updated_at",
    enableAutoUpdate: true,
    enableCreateTime: true,
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss",
    filterRules: "",
  }));
  for (const [relative, content] of Object.entries(files)) writeVault(root, relative, content);
  return root;
}
function writeVault(root, relative, content) {
  const absolute = path.join(root, ...relative.split("/"));
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

async function start(root, mode) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    cwd: process.cwd(),
    stderr: "pipe",
    env: {
      ...isolatedStateEnv(),
      OBSIDIAN_RUNTIME_MODE: "headless-filesystem",
      OBSIDIAN_VAULT: root,
      OBSIDIAN_SYNC_HEARTBEAT_FILE: await syntheticSyncHeartbeat(root, path.join(root, "..", `${path.basename(root)}-sync.json`)),
      OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "..", `${path.basename(root)}-cache.sqlite`),
      OBSIDIAN_ENABLE_CACHE: "true",
      OBSIDIAN_API_KEY: "",
      OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
      MCP_WRITE_MODE: "guarded",
      MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "true",
      TZ: "UTC",
      OPTIMIKE_VAULT_TIMEZONE: "UTC",
      MCP_VAULT_INSTRUCTIONS: mode,
      MCP_VAULT_INSTRUCTIONS_JOURNAL_PATH: path.join(root, "..", `${path.basename(root)}-seals.sqlite`),
      SEMANTIC_SEARCH_PREWARM: "false",
      MCP_TRANSPORT_TYPE: "stdio",
      MCP_TOOL_PROFILE: "full",
      MCP_LOG_LEVEL: "error",
    },
  });
  const client = new Client({ name: "vault-instructions-e2e", version: "0" });
  await client.connect(transport);
  await new Promise((resolve) => setTimeout(resolve, 750));
  let writeNumber = 0;
  return {
    client,
    append(text) {
      return this.appendTo("Projects/Note.md", text);
    },
    read(filePath) {
      return client.callTool({ name: "obsidian_read_note", arguments: { filePath } });
    },
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      let json;
      try {
        json = JSON.parse(result.content?.[0]?.text);
      } catch {
        json = undefined;
      }
      return { result, json };
    },
    async appendTo(filePath, text) {
      const idempotencyKey = `gate-append-${++writeNumber}`;
      const planned = await this.call("obsidian_text_patch_plan", {
        path: filePath,
        idempotencyKey,
        operations: [{ op: "append_body", text }],
      });
      if (planned.result.isError) return planned;
      assert.equal(typeof planned.json.planRef, "string");
      const applied = await this.call("obsidian_text_patch_apply", {
        planRef: planned.json.planRef,
        idempotencyKey,
      });
      assert.equal(applied.json.outcome, "committed", JSON.stringify(applied.json));
      return applied;
    },
    close: () => client.close(),
  };
}

const RULES = "# Vault\nRead me first.\n";
const LOCAL = "# Projects\nKeep project notes short.\n";

try {
  // enforce, with a cascade
  const root = vault({ "AGENTS.md": RULES, "Projects/AGENTS.md": LOCAL, "Projects/Note.md": "start\n" });
  const note = path.join(root, "Projects", "Note.md");
  const server = await start(root, "enforce");
  const instructions = server.client.getInstructions();
  // The tool-search sentence comes first; the vault rules follow, intact.
  assert.ok(
    instructions?.startsWith(`${TOOL_SEARCH_INSTRUCTION}\n\nThis Obsidian vault defines rules for agents`),
    "server instructions open with the search sentence, then announce the vault rules",
  );
  assert.match(instructions ?? "", /AGENTS\.md/u, "server instructions announce the vault rules");
  assert.match(instructions, /vault_instructions_unread/u);
  assert.doesNotMatch(instructions, /Read me first/u);

  const refused = await server.append("\nfirst");
  assert.equal(refused.result.isError, true);
  assert.equal(refused.json.error.details.reasonCode, "vault_instructions_unread");
  assert.deepEqual(refused.json.vaultInstructions.files.map((entry) => [entry.path, entry.state]), [
    ["AGENTS.md", "unread"],
    ["Projects/AGENTS.md", "unread"],
  ]);
  assert.equal(readFileSync(note, "utf8"), "start\n", "nothing was written");

  await server.read("AGENTS.md");
  const stillRefused = await server.append("\nfirst");
  assert.deepEqual(stillRefused.json.vaultInstructions.nextActions, [
    { tool: "obsidian_read_note", arguments: { filePath: "Projects/AGENTS.md" } },
  ]);
  await server.read("Projects/AGENTS.md");
  const written = await server.append("\nfirst");
  assert.equal(written.result.isError, false, JSON.stringify(written.result));
  assert.match(readFileSync(note, "utf8"), /first/u);

  writeVault(root, "Projects/AGENTS.md", `${LOCAL}New rule.\n`);
  const changed = await server.append("\nsecond");
  assert.equal(changed.json.error.details.reasonCode, "vault_instructions_unread");
  assert.deepEqual(
    changed.json.vaultInstructions.files.filter((entry) => entry.state !== "read").map((entry) => [entry.path, entry.state]),
    [["Projects/AGENTS.md", "changed"]],
  );
  const reread = await server.read("Projects/AGENTS.md");
  assert.match(reread.content[0].text, /New rule/u, "the read serves the edited file, not a stale cache");
  const second = await server.append("\nsecond");
  assert.equal(second.result.isError, false);
  await server.close();

  // off: unchanged behaviour, only the tool-search sentence
  const offRoot = vault({ "AGENTS.md": RULES, "Projects/AGENTS.md": LOCAL, "Projects/Note.md": "start\n" });
  const off = await start(offRoot, "off");
  assert.equal(off.client.getInstructions(), TOOL_SEARCH_INSTRUCTION);
  const offWrite = await off.append("\nfree");
  assert.equal(offWrite.result.isError, false);
  assert.equal(offWrite.json?.vaultInstructions, undefined);
  await off.close();

  // enforce on a vault without any AGENTS.md: unchanged behaviour
  const plainRoot = vault({ "Projects/Note.md": "start\n" });
  const plain = await start(plainRoot, "enforce");
  assert.equal(plain.client.getInstructions(), TOOL_SEARCH_INSTRUCTION);
  const plainWrite = await plain.append("\nfree");
  assert.equal(plainWrite.result.isError, false);
  assert.equal(plainWrite.json?.vaultInstructions, undefined);
  await plain.close();

  // A unique NFD folder keeps its own rules. A collision takes precedence over
  // unread rules and prevents both spellings from reaching the write backend.
  const nfd = "Cafe\u0301";
  const nfc = "Caf\u00e9";
  const unicodeRoot = vault({ [`${nfd}/AGENTS.md`]: "# NFD rules\n", [`${nfd}/N.md`]: "before\n" });
  const unicodeNote = path.join(unicodeRoot, nfd, "N.md");
  const unicode = await start(unicodeRoot, "enforce");
  const nfdRefused = await unicode.appendTo(`${nfd}/N.md`, "after");
  assert.equal(nfdRefused.result.isError, true, "an unread local rule in an NFD folder refuses the write");
  assert.equal(nfdRefused.json.error.details.reasonCode, "vault_instructions_unread");
  assert.deepEqual(nfdRefused.json.vaultInstructions.files.map((entry) => entry.path), [`${nfd}/AGENTS.md`]);
  assert.equal(readFileSync(unicodeNote, "utf8"), "before\n", "nothing was written");
  await unicode.read(`${nfd}/AGENTS.md`);
  const nfdWritten = await unicode.appendTo(`${nfd}/N.md`, "after");
  assert.equal(nfdWritten.result.isError, false, JSON.stringify(nfdWritten.json));
  assert.match(readFileSync(unicodeNote, "utf8"), /after/u);
  await unicode.close();

  const twinsRoot = vault({ [`${nfd}/AGENTS.md`]: "# NFD rules\n", [`${nfc}/AGENTS.md`]: "# NFC rules\n", [`${nfd}/N.md`]: "before\n" });
  const twins = await start(twinsRoot, "enforce");
  for (const spelling of [nfd, nfc]) {
    const refused = await twins.appendTo(spelling + "/N.md", "after");
    assert.equal(refused.result.isError, true);
    assert.equal(refused.json.error.code, "CONFLICT");
    assert.equal(refused.json.error.details.reasonCode, "path_normalization_collision");
    const read = await twins.read(spelling + "/AGENTS.md");
    assert.equal(read.isError, true);
    const rule = JSON.parse(read.content[0].text);
    assert.equal(rule.error.code, "CONFLICT");
    assert.equal(rule.error.details.reasonCode, "path_normalization_collision");
    assert.deepEqual(rule.error.details.normalizationCollision, {
      code: "path_normalization_collision",
      path: "/" + nfc + "/AGENTS.md",
      diskPaths: [nfd, nfc].map(folder => "/" + folder + "/AGENTS.md").sort(),
    });
  }
  assert.equal(readFileSync(path.join(twinsRoot, nfd, "N.md"), "utf8"), "before\n");
  await twins.close();

  // enforce: an ordinary note read works before the instructions are read.
  const tagsRoot = vault({ "AGENTS.md": RULES, "Projects/AGENTS.md": LOCAL, "Projects/Note.md": "#alpha\n" });
  const tags = await start(tagsRoot, "enforce");
  const read = await tags.read("Projects/Note.md");
  assert.equal(read.isError, false, JSON.stringify(read));
  assert.match(read.content[0].text, /#alpha/u);
  assert.doesNotMatch(read.content[0].text, /vault_instructions_unread/u);
  await tags.close();

  console.log("vault instructions end-to-end test passed");
} finally {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // A temporary folder left behind is harmless.
  }
}
