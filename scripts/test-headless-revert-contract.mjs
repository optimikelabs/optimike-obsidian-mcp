// Contract of a governed revert without Obsidian (docs/headless-server-profile.md,
// "Reverting a note to a save journal version"). A revert is an ordinary
// governed replacement whose content is a version kept by the save journal:
// the body and every frontmatter property come back identical to that version,
// except the fields of the vault's date policy (creation keeps its value,
// modification takes the server's time), and the receipt names those fields.
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { JSON_SCHEMA, load } from "js-yaml";
import { describeDateRewrite } from "../dist/services/operations/filesystemDatePolicy.js";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";

const sha = text => createHash("sha256").update(text, "utf8").digest("hex");
const policy = { keys: ["created_at", "updated_at"] };

// 1. The receipt field itself.
{
  const base = "---\nlabel: a\ncreated_at: 2026-01-01T09:00:00\nupdated_at: 2026-01-01T09:00:00\n---\n\nBody.\n";
  const touched = base.replace("updated_at: 2026-01-01T09:00:00", "updated_at: 2026-02-02T10:00:00");
  assert.deepEqual(describeDateRewrite(policy, base, touched),
    { requestedSha256: sha(base), resultSha256: sha(touched), rewrittenFields: ["updated_at"], unchangedOtherwise: true });
  assert.deepEqual(describeDateRewrite(policy, base, base).rewrittenFields, []);
  assert.equal(describeDateRewrite(policy, base, base).unchangedOtherwise, true);
  const sneaky = touched.replace("label: a", "label: b");
  assert.deepEqual(describeDateRewrite(policy, base, sneaky).rewrittenFields, ["updated_at"]);
  assert.equal(describeDateRewrite(policy, base, sneaky).unchangedOtherwise, false, "an ordinary property changed");
  assert.equal(describeDateRewrite(policy, base, touched.replace("Body.", "Other.")).unchangedOtherwise, false, "the body changed");
  assert.equal(describeDateRewrite(policy, base, touched.replace(/\n/gu, "\r\n")).unchangedOtherwise, false, "line endings changed");
  const created = touched.replace("created_at: 2026-01-01T09:00:00", "created_at: 2026-03-03T11:00:00");
  assert.deepEqual(describeDateRewrite(policy, base, created).rewrittenFields, ["created_at", "updated_at"]);
  const added = base.replace("created_at: 2026-01-01T09:00:00\n", "");
  assert.deepEqual(describeDateRewrite(policy, added, base).rewrittenFields, ["created_at"], "an added date field is listed");
  // Properties placed after the date fields are compared too.
  const trailing = base.replace("---\n\nBody.", "after: x\nlist:\n  - one\n---\n\nBody.");
  const trailingTouched = trailing.replace("updated_at: 2026-01-01T09:00:00", "updated_at: 2026-02-02T10:00:00");
  assert.equal(describeDateRewrite(policy, trailing, trailingTouched).unchangedOtherwise, true);
  assert.equal(describeDateRewrite(policy, trailing, trailingTouched.replace("after: x", "after: y")).unchangedOtherwise, false,
    "a property after the date fields changed");
  assert.equal(describeDateRewrite(policy, trailing, trailingTouched.replace("  - one", "  - two")).unchangedOtherwise, false,
    "a list item after the date fields changed");
}

// 2. The documented route, end to end, through the MCP server.
const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "md-revert-")));
const vault = path.join(scratch, "vault");
const receipt = path.join(scratch, "receipt.json");
const state = path.join(scratch, "state");
const note = "Allowed/Revert.md";
// The version kept by the save journal (the revert target) and the current note.
const journalVersion = "---\nlabel: first\ntags:\n  - alpha\ncreated_at: 2026-01-01T09:00:00\nupdated_at: 2026-01-01T09:00:00\n---\n\nFirst body.\n";
const current = "---\nlabel: second\ntags:\n  - alpha\n  - beta\nextra: yes\ncreated_at: 2026-01-01T09:00:00\nupdated_at: 2026-01-02T10:00:00\n---\n\nSecond body.\n";
const env = {
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-replace", OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state,
};
const frontmatter = text => load(/^---\n([\s\S]*?)\n---\n/u.exec(text)[1], { schema: JSON_SCHEMA });
const body = text => text.slice(/^---\n[\s\S]*?\n---\n/u.exec(text)[0].length);
const withoutDates = text => text.replace(/^(?:created_at|updated_at): .*\n/gmu, "");
// The documented route: the journal bytes, with the date lines of the current note.
const withCurrentDates = (content, from) => content.replace(/^(created_at|updated_at): .*$/gmu,
  (line, key) => new RegExp(`^${key}: .*$`, "mu").exec(from)[0]);

async function call(instance, name, args, expectError = false) {
  const result = await instance.callTool({ name: "obsidian_" + name, arguments: args });
  assert.equal(Boolean(result.isError), expectError, name + " " + result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}

async function plans() {
  const directory = path.join(state, "optimike-mcp", "headless");
  const journal = (await readdir(directory)).find(name => name.endsWith(".markdown-plans"));
  const db = new DatabaseSync(path.join(directory, journal), { readOnly: true });
  try { return db.prepare("SELECT payload_json FROM obsidian_note_replace_plans").all().map(row => JSON.parse(row.payload_json)); }
  finally { db.close(); }
}

try {
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await mkdir(path.join(vault, "Allowed"));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both",
  }));
  await writeFile(path.join(vault, note), current);
  await utimes(path.join(vault, note), new Date("2025-06-01T00:00:00Z"), new Date("2025-06-01T00:00:00Z"));
  const heartbeat = Date.now() - 10_000;
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(heartbeat), state: "ok",
    lastSuccessfulPull: { startedAt: iso(heartbeat - 5_000), completedAt: iso(heartbeat - 2_000) } }));

  const client = new Client({ name: "synthetic-revert-contract", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    cwd: scratch, env: { ...process.env, ...env },
  }));
  try {
    // The journal bytes as they are: the seal refuses to let a caller write the date fields.
    const verbatim = await call(client, "note_replace_plan", { path: note, idempotencyKey: "revert-verbatim",
      expectedBeforeSha256: sha(current), nextContent: journalVersion }, true);
    assert.equal(verbatim.error.details.reasonCode, "headless_markdown_plan_protected_key");

    const requested = withCurrentDates(journalVersion, current);
    assert.equal(withoutDates(requested), withoutDates(journalVersion), "the route changes the date lines only");
    const before = Math.floor(Date.now() / 1000) * 1000;
    const plan = await call(client, "note_replace_plan", { path: note, idempotencyKey: "revert-1",
      expectedBeforeSha256: sha(current), nextContent: requested });
    const after = Date.now();
    const [row] = (await plans()).filter(item => item.idempotencyKey === "revert-1");
    const result = row.nextContent;

    // The receipt: a preview of the sealed bytes; the application sets the date values again at its own time.
    assert.deepEqual(plan.dateRewrite, { requestedSha256: sha(requested), resultSha256: sha(result),
      rewrittenFields: ["updated_at"], unchangedOtherwise: true, datesSetAt: "apply" });
    assert.equal(plan.dateRewrite.resultSha256, row.afterSha256, "before the application, the receipt names the sealed preview");
    const status = await call(client, "note_replace_status", { planRef: plan.planRef });
    assert.deepEqual(status.dateRewrite, plan.dateRewrite, "status repeats the same account");
    const detailed = await call(client, "note_replace_status", { planRef: plan.planRef, responseMode: "detailed" });
    assert.deepEqual(detailed.dateRewrite, plan.dateRewrite, "the detailed receipt carries it too");
    assert.equal(detailed.beforeProof.details.sha256, sha(current));

    // The result against the journal version.
    assert.equal(body(result), body(journalVersion), "body identical to the journal version");
    const { created_at: createdAfter, updated_at: updatedAfter, ...others } = frontmatter(result);
    const { created_at: createdJournal, updated_at: updatedJournal, ...journalOthers } = frontmatter(journalVersion);
    assert.deepEqual(others, journalOthers, "every other property identical to the journal version");
    assert.equal(withoutDates(result), withoutDates(journalVersion), "byte-identical outside the date lines");
    assert.equal(createdAfter, frontmatter(current).created_at, "creation keeps its value");
    assert.equal(createdAfter, createdJournal);
    const stamped = new Date(updatedAfter + "Z").getTime();
    assert.ok(stamped >= before && stamped <= after, `the preview's modification is the server's time at the plan (${updatedAfter})`);
    assert.notEqual(updatedAfter, updatedJournal);
    assert.equal(await readFile(path.join(vault, note), "utf8"), current, "planning leaves the note unchanged");
  } finally { await client.close(); }
  console.log("Headless revert contract: body and other properties identical to the journal version, creation kept, modification stamped, receipt names rewritten fields.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
