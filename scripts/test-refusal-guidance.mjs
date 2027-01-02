import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { emittedReasonCodes } from "./test-support/emitted-reason-codes.mjs";

process.env.OBSIDIAN_API_KEY = "test-no-network";
process.env.OBSIDIAN_VAULT = process.cwd();
const { McpError, BaseErrorCode } = await import("../dist/types-global/errors.js");
const { publicMcpToolErrorPayload, SAFE_PUBLIC_REASON_CODES } = await import("../dist/utils/internal/errorHandler.js");
const { REFUSAL_CLASSES, REFUSAL_NEXT_ACTIONS, refusalGuidance } = await import("../dist/services/refusalGuidance.js");
const { assertWriteAllowed } = await import("../dist/services/writePolicy.js");
const { config } = await import("../dist/config/index.js");

const refuse = (toolName, code, details, params = {}) => publicMcpToolErrorPayload(
  new McpError(code, "PRIVATE raw message", details), { operation: toolName, toolName, params });
const guidanceOf = ({ error: { details } }) => [details.nextAction, details.retryable, details.mutationMayHaveApplied];
const { VALIDATION_ERROR, CONFLICT, FORBIDDEN, TIMEOUT, SERVICE_UNAVAILABLE, INTERNAL_ERROR } = BaseErrorCode;

// 1. Every reason the source can emit is classified.
{
  // Vocabulary that never reaches a refusal: capability inventory, log
  // redaction, and closure results, which have their own actions.
  const skip = ["src/services/capabilityManifest.ts", "src/utils/internal/logger.ts",
    "src/services/operations/administrativeClosure.ts", "src/mcp-server/tools/operationCockpitTools/closure.ts"];
  // Log context, the journal records of a date preparation lock released automatically, and the reason undo gives to a closure.
  const notRefusals = new Set(["bases_bridge_unreachable", "automatic_not_started", "automatic_unchanged", "automatic_settled", "operator_review"]);
  // Open expressions. Each one relays a reason emitted elsewhere, reads back a
  // journal row, or filters a Bridge answer that is public only when listed in
  // SAFE_PUBLIC_REASON_CODES. Before adding a line, check that its values are classified.
  const relayed = new Set([
    "src/utils/internal/errorHandler.ts: reasonCode",
    "src/services/operations/headlessNoteReplaceApply.ts: failure",
    "src/services/operations/headlessNoteCreateApply.ts: failure",
    "src/services/obsidianRestAPI/service.ts: bridgeReasonCode",
    "src/services/operon/contract.ts: z.string().min(1).max(128).optional()",
    "src/services/operon/service.ts: bridgeCode ?? obsidianAnswerReason(error.response) ?? descriptor.reasonCode",
    "src/mcp-server/tools/obsidianReadNoteTool/registration.ts: reasonCode",
    "src/mcp-server/tools/basesUpsertRowsTool/logic.ts: code",
    "src/services/operations/nativeNoteMoveOperationAdapter.ts: reasonCode",
    "src/services/operations/noteDeleteOperationAdapter.ts: reasonCode",
    "src/services/saveJournalAlerts.ts: notice.reasonCode",
    "src/services/operations/undoRunner.ts: reasonCode",
    "src/services/operations/undoRunner.ts: publicReason(reason)",
    "src/services/operations/undoService.ts: reasonCode",
    // Lines of a batch: reasons of the single move, kept only when public, and those of the runner in the words of a move.
    'src/services/operations/noteMoveBatch.ts: text("reasonCode") ?? known[1]',
    "src/services/operations/noteMoveBatch.ts: reason",
    "src/services/operations/noteMoveBatch.ts: error instanceof Error ? error.message : undefined",
    "src/services/operations/noteMoveBatch.ts: REASONS[step.reasonCode] ?? step.reasonCode",
    "src/mcp-server/tools/governedNoteReplaceTools/runtime.ts: refusal[1]",
    "src/services/saveJournalAlerts.ts: report.reasonCode",
  ]);
  const { codes, unresolved } = emittedReasonCodes(path.dirname(path.dirname(fileURLToPath(import.meta.url))), { skip });
  assert.ok(codes.has("canvas_node_missing") && codes.has("canvas_nodes_required") && codes.has("EXTERNAL_ROOT_TIMEOUT"),
    "the scan follows parameters, templates and prefixes");
  assert.deepEqual([...codes].filter(([code]) => !REFUSAL_CLASSES.has(code) && !notRefusals.has(code))
    .map(([code, sites]) => `${code} (${[...sites].join(", ")})`), [], "classify these reasons in src/services/refusalGuidance.ts");
  assert.deepEqual([...unresolved].filter((expression) => !relayed.has(expression)), [], "these reasons are not a closed set");
  assert.deepEqual([...SAFE_PUBLIC_REASON_CODES].filter((code) => !REFUSAL_CLASSES.has(code)), [], "classify these public reasons");
  // A Base refusal says what is wrong, and never names a tool the client may not have.
  for (const code of [...codes.keys()].filter((code) => code.startsWith("base_config_"))) {
    const { message, details } = refuse("bases_config_patch_plan", VALIDATION_ERROR, { reasonCode: code }).error;
    assert.equal(details.reasonCode, code);
    assert.doesNotMatch(message, /could not be validated|\b(?:bases|obsidian|operon)_[a-z_]+/u, code);
  }
}

// The scan reads every way a reason is written. One unclassified code each.
{
  const fixture = mkdtempSync(path.join(tmpdir(), "emitted-reason-codes-"));
  try {
    mkdirSync(path.join(fixture, "src"));
    writeFileSync(path.join(fixture, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [] }, include: ["src"] }));
    writeFileSync(path.join(fixture, "src", "refusals.ts"), `
      class McpError { constructor(code: string, message: string, details?: Record<string, unknown>) {} }
      function fail(message: string, details: Record<string, unknown> = {}): never { throw new McpError("CONFLICT", message, details); }
      function spread(details: { reason: string }): never { throw new McpError("CONFLICT", "x", { ...details, more: 1 }); }
      function log(details: Record<string, unknown>) { console.log(details); }
      export const plain = () => new McpError("CONFLICT", "x", { reasonCode: "injected_plain" });
      export const quoted = () => new McpError("CONFLICT", "x", { "reasonCode": "injected_quoted" });
      export const handed = () => fail("x", { reason: "injected_handed" });
      export const spreaded = () => spread({ reason: "injected_spread" });
      export const logged = () => log({ reason: "not_a_refusal" });
    `);
    assert.deepEqual([...emittedReasonCodes(fixture).codes.keys()].sort(),
      ["injected_handed", "injected_plain", "injected_quoted", "injected_spread"]);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
}

// 2. Whatever the reason, the code, the tool and the emitted flags: closed
// values, emitted flags kept, and never "retry" when a write may have happened.
const tools = ["obsidian_read_note", "obsidian_update_note", "obsidian_text_patch_plan", "obsidian_text_patch_apply",
  "obsidian_note_replace_recover", "operon_create_task", "operon_recover_mutation", "tool_added_later"];
for (const reasonCode of [...REFUSAL_CLASSES.keys(), "reason_added_later", undefined])
  for (const code of Object.values(BaseErrorCode)) for (const toolName of tools)
    for (const retryable of [undefined, true, false]) for (const mutationMayHaveApplied of [undefined, true, false]) {
      const given = { code, toolName, reasonCode, retryable, mutationMayHaveApplied };
      const guidance = refusalGuidance(given);
      const label = JSON.stringify({ given, guidance });
      assert.ok(REFUSAL_NEXT_ACTIONS.includes(guidance.nextAction), label);
      assert.equal(guidance.retryable, retryable ?? guidance.nextAction === "retry", label);
      // A refused recovery proves nothing about the write it was called to settle.
      if (toolName.includes("recover")) assert.equal(guidance.mutationMayHaveApplied, true, label);
      else if (mutationMayHaveApplied !== undefined) assert.equal(guidance.mutationMayHaveApplied, mutationMayHaveApplied, label);
      if (guidance.mutationMayHaveApplied) assert.ok(["reread_state", "ask_person"].includes(guidance.nextAction), label);
      if (guidance.nextAction === "retry") assert.equal(guidance.retryable, true, label);
      if (reasonCode === "reason_added_later" && toolName !== "obsidian_read_note" && mutationMayHaveApplied === undefined)
        assert.equal(guidance.mutationMayHaveApplied, true, label);
    }

// 3. What each kind of call answers.
assert.deepEqual(guidanceOf(refuse("obsidian_read_note", TIMEOUT)), ["retry", true, false]);
assert.deepEqual(guidanceOf(refuse("obsidian_update_note", TIMEOUT)), ["reread_state", false, true]);
assert.deepEqual(guidanceOf(refuse("obsidian_update_note", VALIDATION_ERROR, { reasonCode: "invalid_tool_arguments" })), ["fix_request", false, false]);
assert.deepEqual(guidanceOf(refuse("operon_create_task", TIMEOUT, undefined, { dryRun: true })), ["retry", true, false]);
assert.deepEqual(guidanceOf(refuse("operon_create_task", TIMEOUT, undefined, { dryRun: false })), ["reread_state", false, true]);
assert.deepEqual(guidanceOf(refuse("operon_recover_mutation", TIMEOUT, undefined, { dryRun: true })), ["reread_state", false, true]);
assert.deepEqual(guidanceOf(refuse("obsidian_base_config_patch_plan", CONFLICT, { reasonCode: "base_config_plan_not_found" })).at(2), true,
  "an unknown tool name is treated as a write");
// Planning a text patch can first let the date manager change the note.
assert.deepEqual(guidanceOf(refuse("obsidian_text_patch_plan", SERVICE_UNAVAILABLE)), ["reread_state", false, true]);
// A refused recovery leaves the earlier write as uncertain as it was.
assert.deepEqual(guidanceOf(refuse("obsidian_note_replace_recover", CONFLICT, { reasonCode: "headless_vault_lock_busy" })), ["reread_state", false, true]);
// The emission site knows better than the table.
assert.deepEqual(guidanceOf(refuse("operon_create_task", CONFLICT, { reasonCode: "revision_conflict", retryable: true, mutationMayHaveApplied: false })),
  ["reread_state", true, false]);
// A masked reason answers exactly like no reason, for every call.
for (const reasonCode of [...REFUSAL_CLASSES.keys()].filter((code) => !SAFE_PUBLIC_REASON_CODES.has(code)))
  for (const code of [CONFLICT, SERVICE_UNAVAILABLE]) for (const toolName of ["obsidian_canvas_patch_plan", "obsidian_update_note"])
    for (const key of ["reasonCode", "reason"]) {
      const answer = ({ error: { message, details: { requestId, ...details } } }) => ({ message, details });
      assert.deepEqual(answer(refuse(toolName, code, { [key]: reasonCode })), answer(refuse(toolName, code)), reasonCode);
    }
// The message agrees with the action.
assert.match(refuse("obsidian_read_note", SERVICE_UNAVAILABLE).error.message, /Retry later/u);
assert.match(refuse("obsidian_update_note", SERVICE_UNAVAILABLE).error.message, /Follow nextAction/u);
assert.deepEqual(guidanceOf(refuse("operon_update_task", SERVICE_UNAVAILABLE, { reasonCode: "operon_bridge_capability_unavailable" }, { dryRun: true })),
  ["ask_person", false, false], "a missing Bridge capability is not worth a retry");

// 4. Released fields and texts stay as they were: the guidance only adds keys.
for (const [toolName, code, details, message, released] of [
  ["obsidian_read_note", INTERNAL_ERROR, undefined, "The request could not be completed. Use the request id to inspect server diagnostics.", {}],
  ["obsidian_update_note", CONFLICT, { reasonCode: "a_masked_reason" }, "The request conflicts with the current resource state.", {}],
  ["obsidian_update_note", FORBIDDEN, undefined, "This request is not authorized.", {}],
  ["obsidian_read_note", TIMEOUT, undefined, "The request timed out. Its final state may require verification.", {}],
  ["operon_create_task", CONFLICT, { reasonCode: "revision_conflict", retryable: true, mutationMayHaveApplied: false }, undefined,
    { reasonCode: "revision_conflict", retryable: true, mutationMayHaveApplied: false }],
]) {
  const { ok, requestId, error, ...rest } = refuse(toolName, code, details);
  assert.equal(ok, false);
  assert.deepEqual(rest, {});
  assert.deepEqual(Object.keys(error), ["code", "message", "details"]);
  assert.equal(error.code, code);
  if (message) assert.equal(error.message, message);
  const { nextAction, retryable, mutationMayHaveApplied, ...others } = error.details;
  assert.deepEqual({ ...others, ...("retryable" in released && { retryable, mutationMayHaveApplied }) }, { requestId, ...released });
}

// 5. Nothing a caller or an upstream error says reaches the new fields.
{
  const payload = refuse("obsidian_update_note", CONFLICT, {
    reasonCode: "PRIVATE reason", nextAction: "PRIVATE action", retryable: "PRIVATE flag", mutationMayHaveApplied: "PRIVATE flag",
  }, { dryRun: "PRIVATE", filePath: "PRIVATE.md" });
  assert.deepEqual(guidanceOf(payload), ["reread_state", false, true]);
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE/u);
}

// 6. The write policy names the rule that refused, and quotes nothing.
{
  const savedMode = config.mcpWriteMode;
  const protectedKey = config.mcpProtectedFrontmatterKeys[0];
  assert.ok(protectedKey);
  for (const [mode, check, reasonCode, nextAction] of [
    ["readonly", {}, "write_mode_readonly", "ask_person"],
    ["guarded", { destructive: true }, "write_requires_full_mode", "ask_person"],
    ["guarded", { guardedReason: "PRIVATE reason" }, "write_requires_full_mode", "ask_person"],
    ["guarded", { targetType: "activeFile" }, "write_requires_file_path", "fix_request"],
    ["guarded", { contentLength: Number.MAX_SAFE_INTEGER }, "write_content_too_large", "fix_request"],
    ["guarded", { batchCount: Number.MAX_SAFE_INTEGER }, "write_batch_too_large", "fix_request"],
    ["full", { frontmatterKeys: [protectedKey] }, "write_protected_frontmatter_key", "fix_request"],
  ]) {
    config.mcpWriteMode = mode;
    let refusal;
    try { assertWriteAllowed({ operation: "obsidian_update_note", action: "PRIVATE action", target: "PRIVATE.md", ...check }); }
    catch (error) { refusal = error; }
    assert.ok(refusal, reasonCode);
    const payload = publicMcpToolErrorPayload(refusal, { operation: "obsidian_update_note", toolName: "obsidian_update_note", params: {} });
    assert.equal(payload.error.code, FORBIDDEN);
    if (!["write_mode_readonly", "write_requires_full_mode"].includes(reasonCode)) assert.equal(payload.error.message, "This request is not authorized.");
    assert.equal(payload.error.details.reasonCode, reasonCode);
    assert.deepEqual(guidanceOf(payload), [nextAction, false, false]);
    assert.doesNotMatch(JSON.stringify(payload), /PRIVATE/u);
  }
  config.mcpWriteMode = savedMode;
}

// 7. A server that forbids the write names its setting. The setup command is
// quoted only when that command installed this server.
{
  const text = (reasonCode) => refuse("obsidian_text_patch_plan", FORBIDDEN, { reasonCode }).error.message;
  const saved = process.env.MCP_BACKEND_PID_FILE;
  const install = "npx -y optimike-obsidian-mcp@latest setup --writes on";
  for (const [file, installed] of [
    [undefined, false], ["/srv/other/backend.json", false],
    ["C:\\Users\\a\\AppData\\Local\\optimike-obsidian-mcp\\install\\backend.json", true],
    ["/home/a/.local/state/optimike-obsidian-mcp/install/backend.json", true],
  ]) {
    if (file === undefined) delete process.env.MCP_BACKEND_PID_FILE;
    else process.env.MCP_BACKEND_PID_FILE = file;
    const readonly = text("write_mode_readonly"), full = text("write_requires_full_mode");
    assert.match(readonly, /MCP_WRITE_MODE is readonly.*Ask the person.*only they decide/u);
    assert.equal(readonly.includes(install), installed, file);
    assert.equal(readonly.includes("set MCP_WRITE_MODE to guarded"), !installed, file);
    assert.match(full, /MCP_WRITE_MODE to be full/u);
    // The installer gives both: the same command, and the same question in Obsidian.
    assert.equal(full.includes(install), installed, file);
    assert.equal(full.includes("restart it"), !installed, file);
    // The installer holds the list: the person has no variable to set, only an application to restart.
    const closed = text("denied_folders_mismatch");
    assert.equal(/restart this AI application/u.test(closed), installed, file);
    assert.equal(closed.includes("OBSIDIAN_DENIED_FOLDERS"), !installed, file);
  }
  // No tool of an installed server deletes a note: only undoing a creation may ask for that right, and it says why.
  const { permissionMessage } = await import("../dist/services/operations/undoPermission.js");
  process.env.MCP_BACKEND_PID_FILE = "/home/a/.local/state/optimike-obsidian-mcp/install/backend.json";
  const installedDeletion = text("delete_bridge_grant_disabled");
  assert.match(installedDeletion, /^Deleting notes is turned off in Obsidian.*Nothing was changed\. The person can delete the note in Obsidian\.$/u);
  assert.doesNotMatch(installedDeletion, /Allow note deletion|turn on/u);
  for (const undoing of [permissionMessage("Allow note deletion"), permissionMessage("Allow note deletion", true)])
    assert.match(undoing, /Undoing this creation puts the note in the trash\. This setting also allows other deletions of notes.*Settings → Community plugins → Optimike Atomic Write Bridge .*Paramètres → Modules complémentaires → Optimike Atomic Write Bridge.*“Allow note deletion”/u);
  delete process.env.MCP_BACKEND_PID_FILE;
  assert.match(text("delete_bridge_grant_disabled"), /“Allow note deletion”/u);
  // A change that may have been applied never reads "Nothing was changed.", whatever the tool.
  for (const tool of ["obsidian_undo_apply", "obsidian_note_move_apply", "obsidian_text_patch_apply"]) {
    const { error } = refuse(tool, FORBIDDEN, { reasonCode: "move_bridge_grant_disabled", mutationMayHaveApplied: true });
    assert.equal(error.details.mutationMayHaveApplied, true, tool);
    assert.doesNotMatch(error.message, /Nothing was changed/u, tool);
  }
  if (saved === undefined) delete process.env.MCP_BACKEND_PID_FILE;
  else process.env.MCP_BACKEND_PID_FILE = saved;
}
console.log("PASS: public refusals are classified and say what to do next");
