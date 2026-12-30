// responseMode=compact on the Operon tools: the default text never changes and
// the short one keeps what an agent needs to decide or act. The real MCP
// registration, service and journal run against a loopback Bridge.
import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

const FIXED_NOTICES = [
  "Exact Operon semantics require Obsidian Desktop with Operon loaded; headless clients must treat persisted MCP snapshots as stale fallbacks.",
  "Unmanaged frontmatter properties are returned only for file tasks and only when includeProperties=true.",
  "Official Developer API applies that exceed the Bridge request budget return outcome-unknown with a recoveryRef; recover the same plan before any new mutation.",
  "Elevated or destructive Developer API applies require fresh confirmation in the owning Obsidian vault window; unattended consent fails closed after 45 seconds.",
];
const UNSAFE_JOURNAL =
  "The persisted mutation journal is unsafe; reads remain available, but every mutation is blocked until explicit operator repair and Bridge reload.";
const DIGEST = "a".repeat(64);
const RECOVERY_REF = `dvr1_${"b".repeat(48)}`;
const versions = { operonVersion: "4.4.0", bridgeVersion: "0.9.9" };
const live = { contractVersion: "1", source: "operon-live", stale: false };

const pipelines = ["Project", "Content", "Support", "Personal"].map((name, p) => ({
  id: `pl_${p}`,
  name,
  description: null,
  statuses: ["Idea", "Planned", "InProgress", "Waiting", "Done", "Cancelled"].map((label, s) => ({
    id: `st_${p}_${s}`,
    label,
    value: `${name}.${label}`,
    isFinished: label === "Done",
    isCancelled: label === "Cancelled",
    isScheduledTarget: label === "Planned",
    isTrackingTarget: label === "InProgress",
  })),
}));
const keys = Array.from({ length: 60 }, (_, index) => ({
  canonicalKey: `syntheticKey${index}`,
  visiblePropertyName: index % 2 ? `syntheticKey${index}` : `Visible key ${index}`,
  type: index % 3 ? "text" : null,
  sync: index % 3 ? "both" : null,
  enabled: index !== 7,
  isSystem: index < 10,
  isInternal: index === 9,
}));
const configuration = {
  language: "en",
  workflow: { language: "en", defaultPipelineName: "Project", pipelines },
  priorities: {
    defaultPriority: "C",
    items: ["A", "B", "C", "D"].map((label) => ({
      id: `pr_${label}`, label, color: "#808080", description: null,
    })),
  },
  keys,
  creation: {
    fileTasksFolder: "Tasks", inlineTaskSaveMode: "ask-every-time", inlineTaskUseDailyNote: false,
    inlineTaskTargetFile: "Inbox.md", inlineTaskHeading: "", inlineTaskDailyNoteAddStartDate: false,
    inlineTaskDailyNoteAddScheduledDate: false, taskCreatorDefaultToFileTask: false,
    taskCreatorDefaultFileTemplateId: null, fileTaskTemplateFolder: "",
    fileTaskParentInlineTargetMode: "same-folder", fileTaskParentFileTargetMode: "same-folder",
    availableFileTaskTemplates: [],
  },
  automation: {
    autoCompleteParentWhenAllChildrenTerminal: false, cascadeCancelToDescendants: true,
    fileTaskAutoArchiveEnabled: false, fileTaskArchiveFolder: "Archive", fileTaskArchiveDelaySeconds: 30,
    fileTaskArchiveOnlyFromFileTasksFolder: true, fileRepeatDestination: "same-folder", fileRepeatCustomFolder: "",
  },
  indexing: { excludedFolders: ["Templates"], fullReindexOnStartup: false, indexEventDebounceMs: 250 },
  docs: { folder: "Docs", autoUpdateEnabled: true },
  views: { filters: [] },
};
const capabilities = Object.fromEntries([
  "status", "configuration", "list", "get", "query", "validate", "diagnostics", "finder", "resolve",
  "relationships", "context", "timers", "adopt", "create", "update", "pinned", "transition",
  "relationshipMutation", "recurrenceMutation", "convert", "filterQuery", "relocate", "recovery",
  "periodicCreate", "periodicUpdate", "taskWorkflowRecovery",
].map((name) => [name, name !== "relocate"]));

const task = {
  operonId: "abc1234", source: "file", path: "Tasks/Synthetic.md", line: null, sourceMtime: 1000,
  description: "Prepare the synthetic report", checkbox: "open", status: "Project.InProgress",
  statusId: "st_0_2", statusLabel: "InProgress", pipeline: "Project", pipelineId: "pl_0",
  priority: "A", tier: "hot", tags: ["sample"], parentTask: null, blocking: [], blockedBy: [],
  dates: {
    due: "2099-01-04", scheduled: null, started: null, completed: null, cancelled: null,
    datetimeStart: null, datetimeEnd: null, created: "2099-01-01T10:00:00", modified: "2099-01-01T11:00:00",
  },
  fields: { status: "Project.InProgress", priority: "pr_A", dateDue: "2099-01-04" },
  properties: { audience: null, revision: "draft-1" },
  revision: "fnv1a32:00000001", sourceKind: "operon-index", ...versions,
};
const updated = {
  ...task,
  sourceMtime: 2000,
  dates: { ...task.dates, due: "2099-02-01", modified: "2099-01-02T09:00:00" },
  fields: { ...task.fields, dateDue: "2099-02-01" },
  // An effect nobody requested, on a user property that happens to be called revision.
  // A property that held null is gone, and another one appears holding null.
  properties: { revision: "draft-2", added: null },
  revision: "fnv1a32:00000002",
};
const PLAN_LIMITATION = "The preview covers this task only; its recurring copies were not checked.";
const sealedPlan = {
  contractVersion: 1, kind: "developer-mutation-plan", planDigest: DIGEST, recoveryRef: RECOVERY_REF,
  capability: "tasks.update.apply", mutationKind: "task.update", riskLevel: "elevated", requiresConsent: true,
  createdAt: "2099-01-01T00:00:00.000Z", expiresAt: "2099-01-01T00:05:00.000Z",
  predictedEffects: [{ resourceKind: "task-source", resourceKey: task.path, action: "update", summary: "Update one task" }],
  limitations: [FIXED_NOTICES[2], PLAN_LIMITATION],
  truncations: [{ field: "predictedEffects", actualCount: 10, returnedCount: 2 }],
  intent: { target: task, changes: { dateDue: "2099-02-01" } },
};
const nativeProof = {
  contractVersion: 1, kind: "mutation-result", status: "applied", mutationMayHaveApplied: true, retryAllowed: false,
  groupResults: [{
    groupId: "update-task-source", status: "committed",
    resourceRevisions: [{ resourceKind: "task-source", resourceKey: task.path, revision: "sha256:updated" }],
  }],
  receipt: {
    contractVersion: 1, planDigest: DIGEST, mutationKind: "task.update", targetDigest: "c".repeat(64),
    terminalOutcome: "applied", effectiveAt: "2099-01-01T00:00:01.000Z",
    completedAt: "2099-01-01T00:00:02.000Z", expiresAt: "2099-01-01T00:05:00.000Z",
  },
  postflight: { status: "verified", observedAt: "2099-01-01T00:00:02.000Z" },
};

const state = { online: true, limitations: FIXED_NOTICES, before: task, updates: [] };
const settings = { settingsSignature: "fnv1a32:settings" };
const failure = (body, status, error, extra) => ({
  ok: false, ...live, operationId: `operation-${body.idempotencyKey}`, idempotencyKey: body.idempotencyKey,
  status, requested: {}, error, ...extra,
});
function updateReceipt(body) {
  state.updates.push(body);
  if (body.expectedRevision !== task.revision) {
    return [409, failure(body, "conflict",
      { code: "revision_conflict", message: "expectedRevision does not match the live task revision." },
      { retryable: true, currentRevision: task.revision })];
  }
  if (body.idempotencyKey === "consent-denied") {
    return [422, failure(body, "rejected",
      { code: "consent_denied", reasonCode: "consent_denied", message: "The owner refused this change in Obsidian." },
      { retryable: false, mutationMayHaveApplied: false })];
  }
  if (body.idempotencyKey === "uncertain-apply") {
    return [500, failure(body, "outcome-unknown",
      { code: "outcome_unverified", message: "The mutation outcome could not be verified. Use the recovery reference before retrying." },
      { retryable: false, mutationMayHaveApplied: true, recoveryRequired: true, recoveryRef: RECOVERY_REF, planDigest: DIGEST })];
  }
  const planned = body.dryRun !== false;
  return [200, {
    ok: true, ...live, operationId: `operation-${body.idempotencyKey}`, idempotencyKey: body.idempotencyKey,
    status: planned ? "planned" : "applied", before: state.before, requested: body.patch, after: planned ? null : updated,
    planDigest: DIGEST, recoveryRef: RECOVERY_REF, ...(planned ? { plan: sealedPlan } : { nativeProof }),
  }];
}
function answer(method, route, body) {
  if (!state.online) return [503, { error: "offline" }];
  const envelope = { ok: true, ...live, ...settings, generation: 1, limitations: state.limitations };
  if (route === "/status") {
    return [200, {
      ok: true, contractVersion: "1", source: "operon-runtime", stale: false, ...settings,
      bridge: { id: "optimike-operon-bridge", version: versions.bridgeVersion, mode: "read-write", mutationsEnabled: true },
      operon: {
        present: true, version: versions.operonVersion, compatible: true, compatibilityState: "compatible-provisional",
        compatibilityAdmission: "developer-api-v1", testedAgainst: "4.3.0", supportedRange: ">=3.0.0",
      },
      index: { ready: true, generation: 1, taskCount: 1, duplicateConflictCount: 0 },
      taxonomy: configuration.workflow, capabilities, limitations: state.limitations,
    }];
  }
  if (route === "/configuration") {
    return [200, { ...envelope, source: "operon-runtime", ...versions, configuration }];
  }
  if (route === "/validate") {
    return [200, {
      ...envelope, source: "operon-runtime", taskCount: 1, summary: { P0: 0, P1: 1, P2: 0 },
      violations: [{ severity: "P1", code: "unknown_workflow_status", operonId: task.operonId }],
    }];
  }
  if (method === "GET" && route.startsWith("/tasks/")) return [200, { ...envelope, task }];
  if (route.endsWith("/update")) return updateReceipt(body);
  if (method === "POST") return [200, { ...envelope, total: 1, count: 1, cursor: "0", hasMore: false, tasks: [task] }];
  return [404, { error: "not_found" }];
}
const bridge = http.createServer(async (request, response) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  const route = new URL(request.url, "http://127.0.0.1").pathname.replace(/^.*optimike-operon-bridge\/v1/u, "");
  const [status, payload] = answer(request.method, route, text ? JSON.parse(text) : {});
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
});
await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));

Object.assign(process.env, {
  OBSIDIAN_RUNTIME_MODE: "hybrid",
  OBSIDIAN_API_KEY: "synthetic-key",
  OBSIDIAN_BASE_URL: `http://127.0.0.1:${bridge.address().port}`,
  OBSIDIAN_VERIFY_SSL: "false",
  OBSIDIAN_VAULT: isolatedStateDirectory,
  OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(isolatedStateDirectory, "shared-cache.sqlite"),
  MCP_WRITE_MODE: "guarded",
  OPERON_MUTATIONS_ENABLED: "true",
  OPERON_MUTATION_ALLOWED_PATH_PREFIXES: "",
  SEMANTIC_SEARCH_PREWARM: "false",
  MCP_LOG_LEVEL: "error",
});
const { registerOperonTools } = await import("../dist/mcp-server/tools/operonTools/registration.js");
const mcp = new McpServer({ name: "operon-compact", version: "0" });
await registerOperonTools(mcp);
const client = new Client({ name: "operon-compact-test", version: "0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await mcp.connect(serverTransport);
await client.connect(clientTransport);

const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: result.content[0].text, value: JSON.parse(result.content[0].text) };
};
const sizes = [];
/** Default first, then compact with the same arguments (a mutation replays its receipt). */
async function both(label, name, args = {}) {
  const full = await call(name, args);
  const compact = await call(name, { ...args, responseMode: "compact" });
  assert.equal(full.text, JSON.stringify(full.value, null, 2), `${label}: the default text keeps its format`);
  assert.equal("responseMode" in full.value, false, `${label}: the default answer gains no field`);
  assert.equal(compact.isError, full.isError);
  for (const part of [[], ["live"], ["snapshot"]]) {
    const [source, short] = [full.value, compact.value].map((value) => part.reduce((item, key) => item?.[key], value));
    if (!source?.capabilities) continue;
    assert.deepEqual(
      short.unavailableCapabilities,
      Object.keys(source.capabilities).filter((name) => source.capabilities[name] !== true),
      `${label}: ${part[0] ?? "answer"} names what is unavailable`,
    );
  }
  sizes.push({ case: label, default: full.text.length, compact: compact.text.length });
  return { full: full.value, compact: compact.value };
}
const update = (idempotencyKey, extra = {}) => ({
  operonId: task.operonId, expectedRevision: task.revision, idempotencyKey,
  patch: { fields: { dateDue: "2099-02-01" } }, ...extra,
});

try {
  // Reads.
  const status = await both("operon_status", "operon_status");
  assert.deepEqual(status.compact.live.unavailableCapabilities, ["relocate"]);
  assert.deepEqual(status.compact.live.limitations, FIXED_NOTICES, "status is where the fixed notices stay readable");
  assert.deepEqual(status.compact.live.index, status.full.live.index);
  assert.equal(status.compact.live.operon.compatibilityState, "compatible-provisional");

  const config = await both("operon_get_configuration", "operon_get_configuration");
  const workflow = config.compact.configuration.workflow;
  assert.deepEqual(
    workflow.pipelines.flatMap((item) => item.statuses.map(({ id, label, value }) => [item.id, id, label, value])),
    pipelines.flatMap((item) => item.statuses.map(({ id, label, value }) => [item.id, id, label, value])),
  );
  assert.equal(workflow.pipelines[0].statuses[4].isFinished, true);
  assert.deepEqual(
    config.compact.configuration.keys.map((key) => [
      key.canonicalKey, key.visiblePropertyName ?? key.canonicalKey, key.type ?? null,
      key.enabled ?? true, key.isSystem ?? false, key.isInternal ?? false,
    ]),
    keys.map((key) => [key.canonicalKey, key.visiblePropertyName, key.type, key.enabled, key.isSystem, key.isInternal]),
    "every omitted key setting has one documented meaning",
  );
  assert.deepEqual(config.compact.configuration.creation, configuration.creation);

  const read = await both("operon_get_task", "operon_get_task", { operonId: task.operonId, includeProperties: true });
  assert.equal(read.compact.task.revision, task.revision);
  assert.equal(read.compact.stale, false);
  assert.deepEqual(read.compact.task.fields, task.fields);
  assert.deepEqual(read.compact.task.properties, task.properties, "a null user property is data, not an empty value");
  assert.equal("limitations" in read.compact, false);

  const validation = await both("operon_validate", "operon_validate");
  assert.deepEqual(validation.compact.violations, validation.full.violations);
  assert.deepEqual(validation.compact.summary, validation.full.summary);

  const withSnapshot = await both("operon_status, live and snapshot", "operon_status");
  assert.ok(withSnapshot.compact.snapshot.unavailableCapabilities.includes("update"), "a stored copy never allows a write");

  // A limitation that is not a fixed notice is a warning: it always comes back.
  state.limitations = [...FIXED_NOTICES, UNSAFE_JOURNAL];
  const warned = await both("operon_get_task, unsafe journal", "operon_get_task", { operonId: task.operonId, forceRefresh: true });
  assert.deepEqual(warned.compact.limitations, [UNSAFE_JOURNAL]);
  state.limitations = FIXED_NOTICES;

  // Dry-run, with a plan that needs the owner's consent.
  const dryRun = await both("operon_update_task, dry-run", "operon_update_task", update("plan-key"));
  assert.equal(dryRun.compact.status, "planned");
  assert.equal(dryRun.compact.task.operonId, task.operonId);
  assert.equal(dryRun.compact.task.revision, task.revision);
  assert.deepEqual(dryRun.compact.changes, { fields: { dateDue: { before: "2099-01-04", requested: "2099-02-01" } } });
  assert.equal(dryRun.compact.plan.requiresConsent, true);
  assert.equal(dryRun.compact.plan.riskLevel, "elevated");
  assert.equal(dryRun.compact.plan.expiresAt, sealedPlan.expiresAt);
  assert.deepEqual(dryRun.compact.plan.predictedEffects, sealedPlan.predictedEffects);
  assert.deepEqual(dryRun.compact.plan.limitations, [PLAN_LIMITATION], "only a fixed notice may leave the plan");
  assert.deepEqual(dryRun.compact.plan.truncations, sealedPlan.truncations);
  assert.deepEqual(dryRun.compact.plan.omitted, ["intent"], "what was left out of the plan is named");
  assert.equal(dryRun.compact.planDigest, DIGEST);
  assert.equal(dryRun.compact.recoveryRef, RECOVERY_REF);

  // A dry-run never reads a missing current value as an absent one; null stays null.
  const absent = await call("operon_update_task", {
    ...update("absent-key", { patch: { fields: { taskType: "article" } } }), responseMode: "compact",
  });
  assert.deepEqual(absent.value.changes, { fields: { taskType: { beforeUnknown: true, requested: "article" } } });
  // `echeance` names dateDue, which has a value: the receipt only holds it under the canonical key.
  const visibleName = await call("operon_update_task", {
    ...update("visible-key", { patch: { fields: { echeance: "2099-02-01" } } }), responseMode: "compact",
  });
  assert.deepEqual(visibleName.value.changes, { fields: { echeance: { beforeUnknown: true, requested: "2099-02-01" } } });
  const setAudience = { patch: { properties: { audience: "team" } }, responseMode: "compact" };
  const wasNull = await call("operon_update_task", update("null-key", setAudience));
  assert.deepEqual(wasNull.value.changes, { properties: { audience: { before: null, requested: "team" } } });
  const { properties: _unread, ...unreadTask } = task;
  state.before = unreadTask;
  const unread = await call("operon_update_task", update("unread-key", setAudience));
  assert.deepEqual(unread.value.changes, { properties: { audience: { beforeUnknown: true, requested: "team" } } });
  state.before = task;

  // Apply. The compact call replays the receipt: one native mutation only.
  const applied = await both("operon_update_task, apply", "operon_update_task", update("apply-key", { dryRun: false }));
  assert.equal(applied.compact.status, "applied");
  assert.equal(applied.compact.task.revision, updated.revision, "the revision the next change needs");
  assert.deepEqual(applied.compact.changes, {
    dates: {
      due: { before: "2099-01-04", after: "2099-02-01" },
      modified: { before: task.dates.modified, after: updated.dates.modified },
    },
    fields: { dateDue: { before: "2099-01-04", after: "2099-02-01" } },
    properties: {
      audience: { before: null },
      revision: { before: "draft-1", after: "draft-2" },
      added: { after: null },
    },
  });
  assert.equal(applied.compact.nativeProof.postflight.status, "verified");
  assert.equal(state.updates.filter((item) => item.idempotencyKey === "apply-key").length, 1);
  assert.equal(state.updates.some((item) => "responseMode" in item), false, "responseMode never reaches the Bridge");

  // Refusals and uncertain outcomes lose nothing.
  for (const [label, args, expected] of [
    ["revision conflict", update("stale-key", { expectedRevision: "fnv1a32:0000000f" }),
      { status: "conflict", retryable: true, currentRevision: task.revision }],
    ["refused", update("consent-denied", { dryRun: false }), { status: "rejected", retryable: false }],
    ["uncertain", update("uncertain-apply", { dryRun: false }),
      { status: "outcome-unknown", retryable: false, mutationMayHaveApplied: true, recoveryRequired: true, recoveryRef: RECOVERY_REF }],
  ]) {
    const { full, compact } = await both(`operon_update_task, ${label}`, "operon_update_task", args);
    assert.deepEqual(compact, { responseMode: "compact", ...full, replayed: true });
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(compact[key], value, `${label}: ${key}`);
  }
  const reused = await call("operon_update_task", { ...update("plan-key", { dryRun: false }), responseMode: "compact" });
  assert.equal(reused.isError, true);
  assert.equal(reused.value.error.details.reasonCode, "idempotency_key_reused");
  assert.equal(reused.value.error.details.retryable, false);

  // Without the Bridge, both modes say that the answer is an old copy.
  state.online = false;
  const stale = await both("operon_get_task, Bridge offline", "operon_get_task", { operonId: task.operonId });
  assert.equal(stale.compact.stale, true);
  assert.equal(stale.compact.source, "operon-cache");
  assert.ok(stale.compact.limitations.some((item) => item.includes("must not be used as proof")));
  const offline = await both("operon_status, Bridge offline", "operon_status");
  assert.equal(offline.compact.error.code, "live_bridge_unavailable");
  assert.equal(offline.compact.stale, true);

  console.table(sizes);
  console.log("PASS: Operon compact answers keep decisions, refusals, warnings and freshness; default answers are unchanged");
} finally {
  await client.close();
  await mcp.close();
  bridge.closeAllConnections();
  await new Promise((resolve) => bridge.close(resolve));
}
