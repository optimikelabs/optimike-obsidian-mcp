// The `standard` profile with MCP_WRITE_MODE=full: no tool an AI can reach may move, delete, overwrite or convert a note
// unless the person turned its setting on, in Obsidian. A new tool of this profile fails here until it has a case.
import { startServer, UndoVault } from "./test-support/undo-vault.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TOOL_SURFACE_REGISTRY } from "../dist/mcp-server/toolSurfaceRegistry.js";

const HEADER = "---\nstate: draft\n---\n", NOTES = { "Notes/A.md": `${HEADER}one [[B]]\n`, "Notes/B.md": "two\n" };
const vault = await new UndoVault().listen();
const reset = () => { vault.notes.clear(); vault.trash = []; vault.effects = []; vault.folders = new Set(["", "Notes"]); for (const [name, text] of Object.entries(NOTES)) vault.set(name, text); };
const allow = (value) => { vault.allow = { edit: value, create: value, move: value, delete: value }; };
/** Each family that can change a note: the setting it needs, the request, and what one deleted or edited before for undo. */
const FAMILIES = {
  obsidian_text_patch: { setting: "edit", args: [{ path: "Notes/A.md", operations: [{ op: "replace_literal", search: "one", replacement: "" }] }] },
  obsidian_note_replace: { setting: "edit", args: [{ path: "Notes/A.md", nextContent: "x\n" }] },
  obsidian_frontmatter_patch: { setting: "edit", args: [{ path: "Notes/A.md", operations: [{ op: "delete", key: "state" }] }] },
  obsidian_note_create: { setting: "create", args: [{ path: "Notes/New.md", content: "new\n" }] },
  obsidian_note_move: { setting: "move", args: [{ sourcePath: "Notes/A.md", destinationPath: "Notes/C.md" },
    { moves: [{ sourcePath: "Notes/A.md", destinationPath: "Notes/C.md" }, { sourcePath: "Notes/B.md", destinationPath: "Notes/D.md" }] }] },
  // Undo writes, moves, deletes and creates: each needs the setting of what it does.
  obsidian_undo: { args: [["obsidian_text_patch", 0, "edit"], ["obsidian_note_create", 0, "delete"], ["obsidian_note_move", 0, "move"], ["obsidian_note_move", 1, "move"], ["obsidian_note_delete", 0, "create"]] },
};
const DELETE = { path: "Notes/B.md", acknowledgeBacklinks: true };

const full = await startServer(vault, { name: "consent" });
const server = await startServer(vault, { name: "consent", env: { MCP_TOOL_PROFILE: "standard" } });
const listed = (await server.client.listTools()).tools;
const acting = listed.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name).sort();
const roles = new Set(acting.map((name) => name.replace(/_(?:plan|apply|recover)$/u, "")));
assert.deepEqual([...roles].sort(), Object.keys(FAMILIES).sort(), "every tool of this profile that is not read-only has a case here");

/** Plans with one setting state, applies with another; returns the last answer. */
async function run(family, args, { plan, apply }) {
  allow(plan);
  const idempotencyKey = randomUUID(), planned = await server.call(`${family}_plan`, { ...args, idempotencyKey });
  if (planned.isError) return planned;
  allow(apply);
  return server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey });
}
const requests = async () => {
  const list = [];
  for (const [family, { setting, args }] of Object.entries(FAMILIES)) for (const item of args) {
    if (!Array.isArray(item)) { list.push([family, setting, async () => item]); continue; }
    const [before, index, needed] = item;
    list.push([`${family}`, needed, async () => {
      allow(true);
      const done = await full.write(before, before === "obsidian_note_delete" ? DELETE : FAMILIES[before].args[index]);
      return { changeRef: done.planRef };
    }]);
  }
  return list;
};
let refused = 0, served = 0;
for (const [family, setting, prepare] of await requests()) {
  // Off from the start, turned off between the plan and its execution, then on: the last one shows that the request is a good one.
  for (const state of [{ plan: false, apply: false }, { plan: true, apply: false }, { plan: true, apply: true }]) {
    reset();
    const args = await prepare(), before = vault.bytes(), trash = vault.trash.length, effects = vault.effects.length;
    const answer = await run(family, args, state), label = `${family} ${JSON.stringify(args)} ${JSON.stringify(state)}: ${JSON.stringify(answer)}`;
    if (state.apply) { assert.notDeepEqual(vault.bytes(), before, label); served += 1; continue; }
    assert.deepEqual([vault.bytes(), vault.trash.length], [before, trash], label);
    assert.ok(answer.isError || !["committed", "done", "verified", "applied"].includes(answer.state ?? answer.outcome), label);
    refused += 1;
    // The setting of this very action is the one that stops it: the others may be on.
    reset();
    const again = await prepare(), same = vault.bytes();
    allow(true);
    const key = randomUUID();
    if (state.plan) {
      const planned = await server.call(`${family}_plan`, { ...again, idempotencyKey: key });
      vault.allow[setting] = false;
      await server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key });
    } else {
      vault.allow[setting] = false;
      const planned = await server.call(`${family}_plan`, { ...again, idempotencyKey: key });
      if (!planned.isError) await server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key });
    }
    assert.deepEqual(vault.bytes(), same, `${family} without "${setting}"`);
  }
}

// A tool that is not in the list cannot be called by its name either.
allow(true);
reset();
const names = new Set(listed.map((tool) => tool.name)), untouched = vault.bytes();
let hidden = 0;
for (const { name } of TOOL_SURFACE_REGISTRY) if (!names.has(name)) {
  const answer = await server.client.callTool({ name, arguments: { path: "Notes/A.md", filePath: "Notes/A.md", idempotencyKey: randomUUID() } }).catch((error) => ({ isError: true, content: [{ text: error.message }] }));
  assert.equal(answer.isError, true, name);
  assert.match(answer.content[0].text, /unavailable on the current server surface|not found|unknown/iu, name);
  hidden += 1;
}
assert.deepEqual(vault.bytes(), untouched);
assert.ok(hidden > 50 && refused === served * 2, `${hidden} hidden, ${refused} refused, ${served} served`);
await server.close(); await full.close(); await vault.close();
console.log(`PASS standard profile: ${acting.length} tools that act, ${refused} requests refused without their setting, ${served} served with it, ${hidden} hidden tools unreachable`);
