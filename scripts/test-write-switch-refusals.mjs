#!/usr/bin/env node

// A write switch that is off is the first refusal of a new installation. For each
// switch, at plan and at apply, the caller learns which one it is and where it is.
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WriteSwitchBridge } from "./fixtures/write-switch-bridge.mjs";

const ATOMIC = "Optimike Atomic Write Bridge", BASES = "Bases Bridge (REST)";
const EDIT_NOTE = ["editNote", "note_writes_disabled", ATOMIC, "Allow note edits", "Autoriser les écritures atomiques"];
const EDIT_BASE = ["editBase", "base_writes_disabled", BASES, "Allow Base edits", "Autoriser le CAS atomique des Bases"];
const SECOND_LINE = [{ op: "replace_literal", search: "First line", replacement: "Second line" }];
const CASES = [
  [...EDIT_NOTE, "obsidian_note_replace", { path: "Notes/Plan.md", nextContent: "---\nstatus: open\n---\nSecond line\n" }],
  [...EDIT_NOTE, "obsidian_text_patch", { path: "Notes/Plan.md", operations: SECOND_LINE }],
  [...EDIT_NOTE, "obsidian_frontmatter_patch", { path: "Notes/Plan.md", operations: [{ op: "set", key: "status", value: "done" }] }],
  ["createNote", "note_create_disabled", ATOMIC, "Allow note creation", "Autoriser la création exclusive de notes",
    "obsidian_note_create", { path: "Notes/New.md", content: "New\n" }],
  ["createBase", "file_create_disabled", ATOMIC, "Allow Base creation", "Autoriser la création exclusive de Bases",
    "bases_create", { path: "New.base", content: "views:\n  - type: table\n    name: All\n" }],
  ["createCanvas", "file_create_disabled", ATOMIC, "Allow Canvas creation", "Autoriser la création exclusive de Canvas",
    "obsidian_canvas_create", { path: "New.canvas", content: "{\"nodes\":[],\"edges\":[]}" }],
  ["move", "move_bridge_grant_disabled", ATOMIC, "Allow note moves and renames", "Autoriser les déplacements natifs gouvernés",
    "obsidian_note_move", { sourcePath: "Notes/Plan.md", destinationPath: "Notes/Moved.md" }],
  ["delete", "delete_bridge_grant_disabled", ATOMIC, "Allow note deletion", "Autoriser les suppressions gouvernées de notes",
    "obsidian_note_delete", { path: "Notes/Plan.md" }],
  ["editCanvas", "canvas_writes_disabled", ATOMIC, "Allow Canvas edits", "Autoriser les écritures Canvas atomiques",
    "obsidian_canvas_patch", { path: "Flow.canvas", operations: [{ op: "set_text", id: "a", text: "After" }] }],
  [...EDIT_BASE, "bases_config_patch", { path: "Books.base", operations: [{ op: "set_view_key", view: "All", key: "limit", value: 5 }] }],
  [...EDIT_BASE, "bases_formula_patch", { path: "Books.base", operations: [{ op: "set_formula", name: "age", expression: "now()" }] }],
];

const bridge = new WriteSwitchBridge();
await bridge.listen();
mkdirSync(".tmp", { recursive: true });
const root = mkdtempSync(path.join(process.cwd(), ".tmp", "write-switches-"));
const client = new Client({ name: "write-switches", version: "1.0.0" }, { capabilities: {} });
const payload = (result) => JSON.parse(result.content.map((item) => item.text).join("\n"));
const call = async (name, args) => payload(await client.callTool({ name, arguments: args }));

try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: {
      ...process.env,
      NODE_ENV: "test", MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error", MCP_WRITE_MODE: "full",
      LOGS_DIR: path.join(root, "logs"),
      MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: path.join(root, "notes.sqlite"),
      MCP_OBSIDIAN_BASE_FORMULA_JOURNAL_PATH: path.join(root, "bases.sqlite"),
      MCP_OBSIDIAN_CANVAS_JOURNAL_PATH: path.join(root, "canvas.sqlite"),
      OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_BASE_URL: bridge.baseUrl, OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_VERIFY_SSL: "false",
      OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_STARTUP_MAX_RETRIES: "1", OBSIDIAN_STARTUP_RETRY_DELAY_MS: "10",
      SEMANTIC_SEARCH_PREWARM: "false", ENABLE_QUERY_EMBEDDING: "false", OPERON_MUTATIONS_ENABLED: "false",
    },
    stderr: "pipe",
  }));

  const assertRefused = (answer, [, reasonCode, plugin, english, french, tool], step) => {
    const label = `${tool} at ${step}`;
    const { code, message, details } = answer.error ?? assert.fail(`${label}: ${JSON.stringify(answer)}`);
    assert.equal(code, "FORBIDDEN", label);
    assert.equal(details.reasonCode, reasonCode, label);
    assert.deepEqual([details.nextAction, details.retryable, details.mutationMayHaveApplied], ["ask_person", false, false], label);
    const text = `${message} ${details.hint ?? ""}`;
    for (const part of ["Settings → Community plugins", `Paramètres → Modules complémentaires → ${plugin}`, plugin, `“${english}”`, `“${french}”`, "only they decide"]) assert.ok(text.includes(part), `${label}: ${part}\n${text}`);
    assert.doesNotMatch(text, /PRIVATE|\b(?:obsidian|bases|operon)_[a-z_]+/u, label);
  };

  for (const [index, item] of CASES.entries()) {
    const [name, , , , , tool, args] = item;
    const idempotencyKey = `switch-${index}`;
    bridge.on[name] = false;
    assertRefused(await call(`${tool}_plan`, { ...args, idempotencyKey }), item, "plan");

    // The person turns it on: the same request is now sealed.
    bridge.on[name] = true;
    const plan = await call(`${tool}_plan`, { ...args, idempotencyKey });
    assert.equal(plan.phase, "planned", `${tool}: ${JSON.stringify(plan)}`);

    bridge.on[name] = false;
    const apply = { planRef: plan.planRef, idempotencyKey };
    assertRefused(await call(`${tool}_apply`, apply), item, "apply");
    assert.deepEqual(bridge.effects, [], `${tool}: nothing was sent to the vault`);
    assert.equal((await call(`${tool}_status`, { planRef: plan.planRef })).phase, "planned", `${tool}: the plan is kept`);

    // Once the switch is on again, the same plan goes as far as the vault.
    bridge.on[name] = true;
    await call(`${tool}_apply`, apply);
    assert.equal(bridge.effects.splice(0).length, 1, `${tool}: the kept plan is applied`);

    // Another call applies the plan while this one waits for the status, then the
    // person turns the switch off: "Nothing was changed" would be false.
    const raced = { planRef: (await call(`${tool}_plan`, { ...args, idempotencyKey: `${idempotencyKey}-raced` })).planRef, idempotencyKey: `${idempotencyKey}-raced` };
    bridge.beforeStatus = async () => {
      await call(`${tool}_apply`, raced);
      bridge.on[name] = false;
    };
    const late = await call(`${tool}_apply`, raced);
    assert.equal(bridge.effects.splice(0).length, 1, `${tool}: the plan is sent once`);
    assert.ok(late.phase && late.phase !== "planned", `${tool}: a plan already taken is reported, not refused: ${JSON.stringify(late)}`);
    bridge.on[name] = true;
  }

  // A note without its creation date is not the obstacle when note edits are off.
  bridge.createdProperty = "created";
  bridge.on.editNote = false;
  assertRefused(await call("obsidian_text_patch_plan", {
    path: "Notes/Undated.md", operations: SECOND_LINE, idempotencyKey: "undated",
  }), [...EDIT_NOTE, "obsidian_text_patch"], "plan of an undated note");
} finally {
  await client.close();
  await bridge.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`PASS: ${CASES.length} governed writes name the switch that is off, at plan and at apply, and keep the plan`);
