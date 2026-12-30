import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(os.tmpdir(), "optimike-operon-refusal-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.OBSIDIAN_API_KEY = "test-no-network";
process.env.OBSIDIAN_RUNTIME_MODE = "hybrid";
process.env.OBSIDIAN_VAULT = path.join(root, "vault");
process.env.OBSIDIAN_SHARED_CACHE_DB_PATH = path.join(root, "shared-cache.sqlite");

// #152: a closed Operon refusal code must reach the client with an action
// message, instead of a generic CONFLICT the agent cannot act on.
const { McpError, BaseErrorCode } = await import("../dist/types-global/errors.js");
const { publicMcpToolErrorPayload } = await import("../dist/utils/internal/errorHandler.js");
const { OPERON_REFUSAL_CODES, PUBLIC_OPERON_BRIDGE_REFUSAL_CODES } = await import(
  "../dist/services/operon/refusalCodes.js"
);
const { registerOperonTools } = await import(
  "../dist/mcp-server/tools/operonTools/registration.js"
);

const publicPayload = (error, tool = "operon_create_task") =>
  publicMcpToolErrorPayload(error, { operation: tool, toolName: tool, params: {} });

// 1. Reused idempotency key (journal refusal): code, retryable and action.
{
  const payload = publicPayload(
    new McpError(
      BaseErrorCode.CONFLICT,
      "Idempotency key was already reserved for a different Operon mutation request.",
      { reasonCode: "idempotency_key_reused", retryable: false, idempotencyKey: "secret-key" },
    ),
  );
  assert.equal(payload.error.code, "CONFLICT");
  assert.equal(payload.error.details.reasonCode, "idempotency_key_reused");
  assert.equal(payload.error.details.retryable, false);
  assert.match(payload.error.message, /new idempotencyKey/u);
  assert.match(payload.error.message, /dry-run/u);
  assert.doesNotMatch(payload.error.message, /conflicts with the current resource state/u);
  assert.doesNotMatch(JSON.stringify(payload), /secret-key/u, "the key itself is never echoed");
}

// 2. Every known refusal code gets its own message and survives the allowlist.
for (const code of OPERON_REFUSAL_CODES) {
  const payload = publicPayload(
    new McpError(BaseErrorCode.CONFLICT, "x", { reasonCode: code, retryable: true }),
  );
  assert.equal(payload.error.details.reasonCode, code, code);
  assert.doesNotMatch(payload.error.message, /conflicts with the current resource state/u, code);
}
assert.ok(PUBLIC_OPERON_BRIDGE_REFUSAL_CODES.has("revision_conflict"));
assert.ok(!PUBLIC_OPERON_BRIDGE_REFUSAL_CODES.has("operon_mutation_outcome_uncertain"));

// 2b. An unknown status reaches the caller with the known ones, never the logs,
//     and only from the workflow check itself.
{
  const { checkWorkflowFilters } = await import("../dist/services/operon/workflowFilters.js");
  const { logger } = await import("../dist/utils/index.js");
  const workflow = { pipelines: [{ id: "p", name: "Project", statuses: [{ id: "s", label: "Planned", value: "Project.Planned" }] }] };
  const query = { statuses: ["Private typo"] };
  let refusal;
  try { checkWorkflowFilters([], query, workflow, true); } catch (error) { refusal = error; }
  const logged = [];
  const original = logger.error;
  logger.error = (...entry) => { logged.push(entry); };
  let payload;
  try { payload = publicPayload(refusal); } finally { logger.error = original; }
  assert.deepEqual(payload.error.details.unknownFilters,
    [{ filter: "statuses", unknown: ["Private typo"], known: ["Project.Planned"] }]);
  assert.equal(logged.length, 1);
  assert.doesNotMatch(JSON.stringify(logged), /Private typo|Project\.Planned/u);
  const forged = publicPayload(new McpError(BaseErrorCode.VALIDATION_ERROR, "x",
    { reasonCode: "operon_unknown_workflow_value", unknownFilters: [{ filter: "statuses", unknown: ["Private typo"], known: [] }] }));
  assert.equal(forged.error.details.unknownFilters, undefined);
}

// 3. An unknown code stays masked.
{
  const payload = publicPayload(
    new McpError(BaseErrorCode.CONFLICT, "raw bridge text", { reasonCode: "some_private_code" }),
  );
  assert.equal(payload.error.details.reasonCode, undefined);
  assert.equal(payload.error.message, "The request conflicts with the current resource state.");
}

// 4. A real Bridge HTTP refusal goes through bridgeHttpError: a closed code and
//    its retryable flag are forwarded; an unknown code keeps the generic reason.
{
  const { OperonService } = await import("../dist/services/operon/service.js");
  const service = new OperonService();
  const bridgeRefusal = (status, data) => {
    try {
      service.bridgeHttpError({ isAxiosError: true, response: { status, data } }, "operonQuerySavedFilter");
    } catch (error) {
      return publicPayload(error, "operon_query_saved_filter");
    }
    assert.fail("bridgeHttpError must throw");
  };
  const known = bridgeRefusal(409, {
    ok: false,
    error: { code: "revision_conflict", message: "raw Bridge text" },
    retryable: true,
  });
  assert.equal(known.error.code, "CONFLICT");
  assert.equal(known.error.details.reasonCode, "revision_conflict");
  assert.equal(known.error.details.retryable, true);
  assert.match(known.error.message, /Re-read the task/u);
  assert.doesNotMatch(JSON.stringify(known), /raw Bridge text/u);

  const unknown = bridgeRefusal(409, {
    ok: false,
    error: { code: "private_bridge_detail", message: "secret" },
    retryable: "yes",
  });
  assert.equal(unknown.error.details.reasonCode, "OPERON_BRIDGE_CONFLICT", "generic status reason kept");
  assert.equal(unknown.error.details.retryable, false, "a non-boolean retryable never reads as true");
  assert.doesNotMatch(JSON.stringify(unknown), /private_bridge_detail|secret/u);
}

// 5. The reuse message never claims the earlier request applied nothing, and
//    the uncertain outcome says it may have applied.
{
  const reused = publicPayload(
    new McpError(BaseErrorCode.CONFLICT, "x", { reasonCode: "idempotency_key_reused", retryable: false }),
  );
  assert.match(reused.error.message, /This call was refused and applied nothing/u);
  assert.match(reused.error.message, /check its result first/u);
  const uncertain = publicPayload(
    new McpError(BaseErrorCode.CONFLICT, "x", {
      reasonCode: "operon_mutation_outcome_uncertain",
      retryable: false,
      mutationMayHaveApplied: true,
    }),
  );
  assert.equal(uncertain.error.details.mutationMayHaveApplied, true);
  assert.match(uncertain.error.message, /may have applied/u);
}

// 5b. A lost journal reservation after a dry-run proves nothing was applied;
//     after an apply receipt the outcome is uncertain.
{
  const { OperonService } = await import("../dist/services/operon/service.js");
  const service = new OperonService();
  const lostReservation = (status) => {
    try {
      service.writeMutationJournal("create", null, { probe: status }, {
        operationId: `00000000-0000-4000-8000-00000000000${status === "planned" ? 1 : 2}`,
        idempotencyKey: `lost-reservation-${status}`,
        status,
      });
    } catch (error) {
      return publicPayload(error);
    }
    assert.fail("a missing reservation must be refused");
  };
  const planned = lostReservation("planned");
  assert.equal(planned.error.details.reasonCode, "idempotency_key_reused");
  assert.equal(planned.error.details.mutationMayHaveApplied, false);
  const applied = lostReservation("applied");
  assert.equal(applied.error.details.reasonCode, "operon_mutation_outcome_uncertain");
  assert.equal(applied.error.details.mutationMayHaveApplied, true);
}

// 6. Every dry-run mutation tool states the key rule where the agent reads it.
const descriptions = new Map();
await registerOperonTools({
  registerTool: (name, definition) => descriptions.set(name, definition.description),
});
const withDryRun = [...descriptions].filter(([, text]) => /dryRun defaults to true/u.test(text));
assert.ok(withDryRun.length >= 10, `expected the dry-run mutation tools, got ${withDryRun.length}`);
for (const [name, text] of withDryRun) {
  assert.match(text, /new one for the apply/u, name);
  assert.match(text, /idempotency_key_reused/u, name);
}

// Desktop-only reads have an actionable refusal when provided in a headless profile.
{
  const { config } = await import("../dist/config/index.js");
  const mode = config.obsidianRuntimeMode;
  config.obsidianRuntimeMode = "headless-readonly";
  try {
    const handlers = new Map();
    await registerOperonTools({
      registerTool: (name, _definition, handler) => handlers.set(name, handler),
    });
    for (const [name, args] of [
      ["operon_find_tasks", { limit: 1 }],
      ["operon_resolve_task", { selector: { kind: "operon-id", operonId: "task001" } }],
      ["operon_query_saved_filter", { filterSetId: "fs_test" }],
      ["operon_get_diagnostics", {}],
      ["operon_get_timer_state", {}],
      ["operon_build_context", { purpose: "creation", projection: "creation-context" }],
      ["operon_list_pending_recoveries", {}],
    ]) {
      const result = await handlers.get(name)(args);
      const { error } = JSON.parse(result.content[0].text);
      assert.equal(result.isError, true, name);
      assert.equal(error.code, "SERVICE_UNAVAILABLE", name);
      assert.equal(error.details.reasonCode, "operon_filesystem_desktop_required", name);
      assert.equal(error.details.retryable, false, name);
      assert.match(error.message, /requires the live Obsidian Desktop Bridge/u, name);
      assert.doesNotMatch(error.message, /retry/u, name);
    }
  } finally {
    config.obsidianRuntimeMode = mode;
  }
}

// With local Operon reads on, saved filters are still refused: native Operon
// cuts their pages itself, so a disk page could differ from Desktop.
{
  const { config } = await import("../dist/config/index.js");
  const saved = {
    mode: config.obsidianRuntimeMode, reads: config.operonHeadlessReads, source: config.obsidianCacheSource,
  };
  Object.assign(config, { obsidianRuntimeMode: "headless-readonly", operonHeadlessReads: true, obsidianCacheSource: "filesystem" });
  try {
    const handlers = new Map();
    await registerOperonTools({
      registerTool: (name, _definition, handler) => handlers.set(name, handler),
    });
    for (const args of [
      { filterSetId: "fs_test" }, { filterSetId: "fs_test", forceRefresh: true },
      { filterSetId: "fs_test", scopePath: "Notes", limit: 5, cursor: "filesystem:000000000000000000000000:5" },
    ]) {
      const result = await handlers.get("operon_query_saved_filter")(args);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.equal(payload.source, "filesystem");
      assert.equal(payload.error.code, "SERVICE_UNAVAILABLE");
      assert.equal(payload.error.details.reasonCode, "operon_filesystem_desktop_required");
      assert.equal(payload.error.details.retryable, false);
      assert.match(payload.error.message, /requires the live Obsidian Desktop Bridge/u);
      assert.doesNotMatch(payload.error.message, /retry/iu);
    }
    const malformed = await handlers.get("operon_query_saved_filter")({ filterSetId: "fs_test", limit: 0 });
    assert.equal(JSON.parse(malformed.content[0].text).error.code, "VALIDATION_ERROR");
  } finally {
    Object.assign(config, { obsidianRuntimeMode: saved.mode, operonHeadlessReads: saved.reads, obsidianCacheSource: saved.source });
  }
}

console.log("PASS Operon refusal codes reach the client with an action message (#152)");

const pendingPin = publicPayload(
  new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "private native text", {
    reasonCode: "capability_pending_approval",
    retryable: true,
    mutationMayHaveApplied: false,
  }),
  "operon_set_pinned",
);
assert.equal(
  pendingPin.error.details.reasonCode,
  "capability_pending_approval",
);

// Transient vs permanent incomplete-inventory refusals: safe count, no path leak.
{
  const transient = publicPayload(
    new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "internal transient text", {
      reasonCode: "operon_filesystem_cache_partial",
      retryable: true,
    }),
    "operon_list_tasks",
  );
  assert.equal(transient.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(transient.error.details.reasonCode, "operon_filesystem_cache_partial");
  assert.equal(transient.error.details.retryable, true);
  assert.match(transient.error.message, /Retry when it is ready/u);

  const permanent = publicPayload(
    new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "secret/Broken.md raw text", {
      reasonCode: "operon_filesystem_inventory_incomplete",
      retryable: false,
      affectedNoteCount: 2,
      path: "secret/Broken.md",
    }),
    "operon_list_tasks",
  );
  assert.equal(permanent.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(permanent.error.details.reasonCode, "operon_filesystem_inventory_incomplete");
  assert.equal(permanent.error.details.retryable, false);
  assert.equal(permanent.error.details.affectedNoteCount, 2);
  assert.match(permanent.error.message, /operon_validate/u);
  assert.doesNotMatch(permanent.error.message, /retry/iu);
  assert.doesNotMatch(JSON.stringify(permanent), /Broken\.md|secret/u);

  const unreadable = publicPayload(
    new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "secret/Locked.md raw text", {
      reasonCode: "operon_filesystem_note_unreadable",
      retryable: true,
      affectedNoteCount: 1,
      path: "secret/Locked.md",
    }),
    "operon_query_tasks",
  );
  assert.equal(unreadable.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(unreadable.error.details.reasonCode, "operon_filesystem_note_unreadable");
  assert.equal(unreadable.error.details.retryable, true);
  assert.equal(unreadable.error.details.affectedNoteCount, 1);
  assert.match(unreadable.error.message, /forceRefresh/u);
  assert.doesNotMatch(JSON.stringify(unreadable), /Locked\.md|secret/u);

  const invalidCount = publicPayload(
    new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "x", {
      reasonCode: "operon_filesystem_inventory_incomplete",
      retryable: false,
      affectedNoteCount: -1,
    }),
    "operon_list_tasks",
  );
  assert.equal(invalidCount.error.details.affectedNoteCount, undefined);
}
assert.match(pendingPin.error.message, /Operon settings/u);
assert.doesNotMatch(JSON.stringify(pendingPin), /private native text/u);
