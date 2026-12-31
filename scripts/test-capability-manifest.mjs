#!/usr/bin/env node

import assert from "node:assert/strict";

process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
process.env.OBSIDIAN_VAULT = process.cwd();
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const { projectCapabilityManifest } = await import(
  "../dist/services/capabilityManifest.js"
);
const { compileToolProfileNames } = await import(
  "../dist/mcp-server/toolProfiles.js"
);

const privateMarkers = [
  "C:\\private-vault\\secret.md",
  "https://private.example.test:27124",
  "private-api-key-8e90",
  "binding-fingerprint-private",
  "private note body",
];

const atomicReady = {
  ok: true,
  contractVersion: 1,
  plugin: { id: "optimike-atomic-write", version: "1.0.0" },
  backend: {
    kind: "obsidian-vault-process",
    bindingFingerprint: privateMarkers[3],
    atomicCas: true,
    writeEnabled: true,
    canvasAtomicCas: true,
    canvasWriteEnabled: true,
  },
  nativeMove: { supported: true, enabled: true, preferenceReadable: true },
  noteCreate: { supported: true, enabled: true, exclusiveCreate: true },
  baseCreate: { supported: true, enabled: true, exclusiveCreate: true, kind: "base" },
  canvasCreate: { supported: true, enabled: true, exclusiveCreate: true, kind: "canvas" },
  noteDelete: { supported: true, enabled: true, trashPreference: "local", permanentDeletion: false },
  limits: { markdownOnly: true },
};

const baseReady = {
  ok: true,
  contractVersion: 1,
  plugin: { id: "optimike-bases-bridge", version: "1.2.2" },
  backend: {
    kind: "obsidian-vault-process-base",
    bindingFingerprint: privateMarkers[3],
    atomicCas: true,
    writeEnabled: true,
  },
  limits: { baseOnly: true, sourcePreservingCompilerRequired: true },
  migration: { legacyConfigWritesEnabled: false },
};

function operonReady(overrides = {}) {
  return {
    ok: true,
    source: "operon-live",
    stale: false,
    live: {
      ok: true,
      bridge: {
        mode: "read-write",
        mutationsEnabled: true,
        ...(overrides.bridge ?? {}),
      },
      operon: {
        present: true,
        compatible: true,
        ...(overrides.operon ?? {}),
      },
      index: {
        ready: true,
        duplicateConflictCount: 0,
        ...(overrides.index ?? {}),
      },
      capabilities: {
        list: true,
        query: true,
        adopt: true,
        periodicCreate: true,
        periodicUpdate: true,
        create: true,
        update: true,
        pinned: true,
        transition: true,
        relationshipMutation: true,
        recurrenceMutation: true,
        convert: true,
        relocate: true,
        recovery: true,
        ...(overrides.capabilities ?? {}),
      },
      unsafePath: privateMarkers[0],
      unsafeUrl: privateMarkers[1],
      unsafeSecret: privateMarkers[2],
      unsafeContent: privateMarkers[4],
    },
  };
}

function input({
  profile = "full",
  registrationMode = "live",
  transport = "stdio",
  cacheReady = true,
  semanticEnabled = true,
  queryEmbeddingEnabled = true,
  semanticIndex = {
    state: "ready",
    value: { vectorCount: 4, embedderReady: true },
  },
  operonMutationsEnabled = true,
  writeMode = "full",
  operonAllowedPathPrefixesConfigured = false,
  localRest = { state: "ready", value: { authenticated: true } },
  atomicWrite = { state: "ready", value: atomicReady },
  baseAtomicWrite = { state: "ready", value: baseReady },
  operon = { state: "ready", value: operonReady() },
  admission = {},
  availableStaticRequirements = ["vault-cache"],
} = {}) {
  const toolNames = compileToolProfileNames({
    profile,
    registrationMode,
    availableStaticRequirements,
  });
  return {
    profile,
    registrationMode,
    profileToolNames: toolNames,
    modeToolNames: toolNames,
    visibleToolNames: toolNames,
    transport,
    cacheReady,
    semanticEnabled,
    queryEmbeddingEnabled,
    semanticIndex,
    operonMutationsEnabled,
    writeMode,
    operonAllowedPathPrefixesConfigured,
    localRest,
    atomicWrite,
    baseAtomicWrite,
    operon,
    admission: {
      inFlight: 0,
      queued: 0,
      rejectedQueueFull: 0,
      rejectedIdentityQueueFull: 0,
      timedOut: 0,
      cancelled: 0,
      ...admission,
    },
  };
}

function capability(manifest, id) {
  const found = manifest.capabilities.find((item) => item.id === id);
  assert.ok(found, `missing capability ${id}`);
  return found;
}

// Headless filesystem Operon reads: the manifest follows what the read tools
// serve. Scoped reads after a failed refresh and reads without Operon settings
// are degraded; a cache error that leaves nothing served stays unavailable.
function filesystemOperonRead({ cacheReady, readiness }) {
  const projected = input({ cacheReady });
  projected.filesystemOperonRead = { state: "ready", value: readiness };
  return capability(projectCapabilityManifest(projected), "operon-read");
}
for (const [label, observed, expected] of [
  ["configured", { cacheReady: true, readiness: { configured: true, filesystemCache: true } },
    { state: "ready", available: true, reasonCode: "ready", nextAction: "none" }],
  ["without settings", { cacheReady: true, readiness: { configured: false, filesystemCache: true } },
    { state: "degraded", available: true, reasonCode: "operon_settings_unavailable", nextAction: "load_or_update_operon" }],
  ["legacy settings", { cacheReady: true, readiness: { configured: false, filesystemCache: true, degraded: true } },
    { state: "degraded", available: true, reasonCode: "operon_settings_unavailable", nextAction: "load_or_update_operon" }],
  ["unreadable notes, configured", { cacheReady: false, readiness: { configured: true, filesystemCache: false, scopedReads: true } },
    { state: "degraded", available: true, reasonCode: "operon_notes_unreadable", nextAction: "check_vault_filesystem" }],
  ["unreadable notes, without settings", { cacheReady: false, readiness: { configured: false, filesystemCache: false, scopedReads: true } },
    { state: "degraded", available: true, reasonCode: "operon_notes_unreadable", nextAction: "check_vault_filesystem" }],
  ["cache error, nothing served, configured", { cacheReady: false, readiness: { configured: true, filesystemCache: true, scopedReads: false } },
    { state: "unavailable", available: false, reasonCode: "vault_backend_unavailable", nextAction: "refresh_vault_cache" }],
  ["cache error, nothing served, without settings", { cacheReady: false, readiness: { configured: false, filesystemCache: false, scopedReads: false } },
    { state: "unavailable", available: false, reasonCode: "operon_read_capability_missing", nextAction: "check_vault_filesystem" }],
  // Custom vault exclusions refuse every task read, whatever the cache state.
  ["custom exclusions, cache ready, configured", { cacheReady: true, readiness: { configured: true, filesystemCache: true, customExclusions: true } },
    { state: "unavailable", available: false, reasonCode: "operon_vault_exclusions_configured", nextAction: "use_live_runtime" }],
  ["custom exclusions, cache ready, without settings", { cacheReady: true, readiness: { configured: false, filesystemCache: true, customExclusions: true } },
    { state: "unavailable", available: false, reasonCode: "operon_vault_exclusions_configured", nextAction: "use_live_runtime" }],
  ["custom exclusions, cache error", { cacheReady: false, readiness: { configured: false, filesystemCache: false, customExclusions: true, scopedReads: true } },
    { state: "unavailable", available: false, reasonCode: "operon_vault_exclusions_configured", nextAction: "use_live_runtime" }],
  // An Operon configuration file the reads cannot parse refuses every task
  // read, whatever the cache state, and before custom exclusions.
  ["invalid configuration file, cache ready", { cacheReady: true, readiness: { configured: false, filesystemCache: true, configurationInvalid: true } },
    { state: "unavailable", available: false, reasonCode: "operon_configuration_invalid", nextAction: "check_vault_filesystem" }],
  ["invalid configuration file, cache error", { cacheReady: false, readiness: { configured: false, filesystemCache: false, configurationInvalid: true, scopedReads: true } },
    { state: "unavailable", available: false, reasonCode: "operon_configuration_invalid", nextAction: "check_vault_filesystem" }],
  ["invalid configuration file, custom exclusions", { cacheReady: true, readiness: { configured: false, filesystemCache: true, configurationInvalid: true, customExclusions: true } },
    { state: "unavailable", available: false, reasonCode: "operon_configuration_invalid", nextAction: "check_vault_filesystem" }],
  // The probe's own cache readiness, read with its source and failed notes,
  // wins over the runtime status collected before the probe.
  ["cache recovered during the probe", { cacheReady: false, readiness: { configured: true, filesystemCache: true, cacheReady: true } },
    { state: "ready", available: true, reasonCode: "ready", nextAction: "none" }],
  ["refresh failed during the probe, nothing served", { cacheReady: true, readiness: { configured: true, filesystemCache: true, cacheReady: false, scopedReads: false } },
    { state: "unavailable", available: false, reasonCode: "vault_backend_unavailable", nextAction: "refresh_vault_cache" }],
  ["refresh failed during the probe, scoped reads", { cacheReady: true, readiness: { configured: true, filesystemCache: true, cacheReady: false, scopedReads: true } },
    { state: "degraded", available: true, reasonCode: "operon_notes_unreadable", nextAction: "check_vault_filesystem" }],
]) {
  const read = filesystemOperonRead(observed);
  assert.deepEqual(
    { state: read.state, available: read.available, reasonCode: read.reasonCode, nextAction: read.nextAction },
    expected, `filesystem operon-read: ${label}`);
}

const ready = projectCapabilityManifest(input());
assert.equal(ready.contractVersion, 1);
assert.equal(ready.capabilities.length, 16);
assert.equal(ready.summary.ready, 16);
assert.equal(ready.admission.state, "not-applicable");
// Catches: the dual-only applyConfirmation field leaking into legacy responses.
{
  const saved = process.env.MCP_PROTOCOL_MODE;
  process.env.MCP_PROTOCOL_MODE = "legacy";
  process.env.MCP_APPLY_CONFIRMATION = "elicit";
  assert.equal(Object.hasOwn(projectCapabilityManifest(input()), "applyConfirmation"), false);
  delete process.env.MCP_APPLY_CONFIRMATION;
  if (saved === undefined) delete process.env.MCP_PROTOCOL_MODE;
  else process.env.MCP_PROTOCOL_MODE = saved;
}
for (const item of ready.capabilities) {
  assert.equal(item.discoverable, true, item.id);
  assert.equal(item.available, true, item.id);
  assert.equal(item.authorized, true, item.id);
  assert.equal(item.state, "ready", item.id);
}

for (const [field, value, state] of [
  ["supported", false, "unavailable"],
  ["preferenceReadable", false, "unavailable"],
  ["enabled", false, "blocked"],
]) {
  const candidate = input({ atomicWrite: { state: "ready", value: {
    ...atomicReady, nativeMove: { ...atomicReady.nativeMove, [field]: value },
  } } });
  const item = capability(projectCapabilityManifest(candidate), "governed-native-move");
  assert.equal(item.state, state);
  assert.equal(item.authorized, false);
}
assert.equal(capability(projectCapabilityManifest(input({ writeMode: "guarded" })), "governed-native-move").reasonCode, "write_policy_blocked");
assert.equal(capability(projectCapabilityManifest(input({ profile: "tasks" })), "governed-native-move").state, "hidden");
const legacyBridge = { ...atomicReady }; delete legacyBridge.nativeMove;
assert.equal(capability(projectCapabilityManifest(input({ atomicWrite: { state: "ready", value: legacyBridge } })), "governed-native-move").available, false);

// Governed deletion: negotiated with the Bridge, closed when it is old, never offered under a permanent-deletion preference.
const deleteState = (noteDelete, extra = {}) => {
  const value = { ...atomicReady };
  if (noteDelete === undefined) delete value.noteDelete; else value.noteDelete = noteDelete;
  return capability(projectCapabilityManifest(input({ atomicWrite: { state: "ready", value }, ...extra })), "governed-note-delete");
};
assert.equal(deleteState(atomicReady.noteDelete).state, "ready");
assert.equal(deleteState(undefined).available, false, "a Bridge without governed deletion is refused closed");
assert.equal(deleteState(undefined).reasonCode, "bridge_contract_incompatible");
assert.equal(deleteState({ ...atomicReady.noteDelete, enabled: false }).reasonCode, "bridge_write_disabled");
for (const trashPreference of ["permanent", "unknown"]) {
  const item = deleteState({ ...atomicReady.noteDelete, trashPreference });
  assert.equal(item.authorized, false, `${trashPreference} trash preference must not be authorized`);
}
assert.equal(deleteState({ ...atomicReady.noteDelete, permanentDeletion: true }).available, false);
assert.equal(deleteState(atomicReady.noteDelete, { writeMode: "guarded" }).reasonCode, "write_policy_blocked");
assert.equal(capability(projectCapabilityManifest(input({ profile: "standard" })), "governed-note-delete").state, "hidden");

const standard = projectCapabilityManifest(input({ profile: "standard" }));
assert.equal(capability(standard, "governed-note-write").state, "ready");
assert.equal(capability(standard, "governed-frontmatter-write").state, "ready");
const beforeBomSupport = projectCapabilityManifest(input({
  profile: "standard",
  atomicWrite: { state: "ready", value: { ...atomicReady, plugin: { ...atomicReady.plugin, version: "0.10.0" } } },
}));
for (const id of ["governed-note-write", "governed-frontmatter-write"]) {
  assert.equal(capability(beforeBomSupport, id).reasonCode, "note_write_bridge_upgrade_required");
  assert.equal(capability(beforeBomSupport, id).nextAction, "update_bridge_contract");
}
assert.equal(capability(beforeBomSupport, "governed-note-create").available, true);
// Catches: writes announced as ready while an active date plugin makes every plan refuse.
const datePlugin = { pluginId: "frontmatter-date-manager", createdPropertyName: "created", modifiedPropertyName: "modified" };
const withDatePlugin = (settled) => projectCapabilityManifest(input({ atomicWrite: { state: "ready", value: {
  ...atomicReady, backend: { ...atomicReady.backend, bindingFingerprint: "a".repeat(64) },
  protection: { contractVersion: 1, frontmatterDateProperties: { integrations: [datePlugin], unsupportedIntegrations: [] } },
  settlement: { contractVersion: 1, modifiedTimeFrontmatter: { utcOffsetMinutes: 0,
    integrations: settled ? [{ pluginId: datePlugin.pluginId, propertyName: "modified", settlementObservationDelayMs: 0 }] : [] } },
} } }));
for (const id of ["governed-note-write", "governed-frontmatter-write", "governed-note-create"]) {
  assert.equal(capability(withDatePlugin(true), id).state, "ready", id);
  assert.equal(capability(withDatePlugin(false), id).state, "blocked", id);
  assert.equal(capability(withDatePlugin(false), id).reasonCode, "unsupported_date_property_configuration", id);
}
assert.equal(capability(withDatePlugin(false), "governed-native-move").state, "ready");
assert.equal(capability(standard, "governed-canvas-write").state, "hidden");
assert.equal(capability(standard, "governed-canvas-write").available, true);
assert.equal(capability(standard, "governed-canvas-write").authorized, true);
assert.equal(capability(standard, "governed-base-write").state, "hidden");
assert.equal(capability(standard, "operon-write").reasonCode, "profile_hidden");

const liveWithoutVaultCacheInput = input({
  profile: "standard",
  registrationMode: "live",
  availableStaticRequirements: [],
});
assert.ok(
  liveWithoutVaultCacheInput.visibleToolNames.includes("obsidian_read_note"),
);
assert.ok(
  liveWithoutVaultCacheInput.visibleToolNames.includes("obsidian_list_notes"),
);
assert.ok(
  !liveWithoutVaultCacheInput.visibleToolNames.includes(
    "obsidian_global_search",
  ),
);
const liveWithoutVaultCache = projectCapabilityManifest(
  liveWithoutVaultCacheInput,
);
assert.deepEqual(
  {
    discoverable: capability(liveWithoutVaultCache, "vault-read").discoverable,
    available: capability(liveWithoutVaultCache, "vault-read").available,
    authorized: capability(liveWithoutVaultCache, "vault-read").authorized,
    state: capability(liveWithoutVaultCache, "vault-read").state,
    reasonCode: capability(liveWithoutVaultCache, "vault-read").reasonCode,
  },
  {
    discoverable: true,
    available: true,
    authorized: true,
    state: "ready",
    reasonCode: "ready",
  },
);

const headlessStandardInput = input({
  profile: "standard",
  registrationMode: "headless-readonly",
  atomicWrite: { state: "unavailable" },
  baseAtomicWrite: { state: "unavailable" },
});
headlessStandardInput.profileToolNames = compileToolProfileNames({
  profile: "standard",
  registrationMode: "live",
  availableStaticRequirements: ["vault-cache"],
});
const headlessStandard = projectCapabilityManifest(headlessStandardInput);
assert.equal(
  capability(headlessStandard, "governed-note-write").reasonCode,
  "runtime_mode_unavailable",
);
assert.equal(
  capability(headlessStandard, "governed-note-write").nextAction,
  "use_live_runtime",
);

const missingRuntimeInput = input({ profile: "standard" });
missingRuntimeInput.visibleToolNames =
  missingRuntimeInput.visibleToolNames.filter(
    (name) =>
      !name.startsWith("obsidian_note_replace_") &&
      !name.startsWith("obsidian_text_patch_"),
  );
const missingRuntime = projectCapabilityManifest(missingRuntimeInput);
assert.equal(
  capability(missingRuntime, "governed-note-write").reasonCode,
  "runtime_not_initialized",
);
assert.equal(
  capability(missingRuntime, "governed-note-write").nextAction,
  "restart_mcp_runtime",
);

const noteReplaceReadyTextPatchIncompleteInput = input();
noteReplaceReadyTextPatchIncompleteInput.visibleToolNames =
  noteReplaceReadyTextPatchIncompleteInput.visibleToolNames.filter(
    (name) => name !== "obsidian_text_patch_apply",
  );
const noteReplaceReadyTextPatchIncomplete = projectCapabilityManifest(
  noteReplaceReadyTextPatchIncompleteInput,
);
assert.deepEqual(
  {
    discoverable: capability(
      noteReplaceReadyTextPatchIncomplete,
      "governed-note-write",
    ).discoverable,
    state: capability(
      noteReplaceReadyTextPatchIncomplete,
      "governed-note-write",
    ).state,
  },
  { discoverable: true, state: "ready" },
  "a complete governed lifecycle must keep the aggregate capability visible",
);

for (const [id, missingTools] of [
  [
    "governed-note-write",
    ["obsidian_note_replace_apply", "obsidian_text_patch_apply"],
  ],
  ["governed-frontmatter-write", ["obsidian_frontmatter_patch_apply"]],
  ["governed-canvas-write", ["obsidian_canvas_patch_apply"]],
  ["governed-base-write", ["bases_formula_patch_apply", "bases_config_patch_apply"]],
]) {
  const incompleteGovernedInput = input();
  incompleteGovernedInput.visibleToolNames =
    incompleteGovernedInput.visibleToolNames.filter(
      (name) => !missingTools.includes(name),
    );
  const incompleteGoverned = projectCapabilityManifest(incompleteGovernedInput);
  const governed = capability(incompleteGoverned, id);
  assert.deepEqual(
    {
      discoverable: governed.discoverable,
      state: governed.state,
      reasonCode: governed.reasonCode,
      nextAction: governed.nextAction,
    },
    {
      discoverable: false,
      state: "unavailable",
      reasonCode: "runtime_not_initialized",
      nextAction: "restart_mcp_runtime",
    },
    `${id} must remain unavailable when its lifecycle is incomplete`,
  );
}

const tasksGrantPending = projectCapabilityManifest(
  input({
    profile: "tasks",
    operon: {
      state: "ready",
      value: operonReady({
        bridge: { mode: "read-only", mutationsEnabled: false },
      }),
    },
  }),
);
assert.equal(capability(tasksGrantPending, "operon-read").state, "ready");
assert.deepEqual(
  {
    discoverable: capability(tasksGrantPending, "operon-write").discoverable,
    available: capability(tasksGrantPending, "operon-write").available,
    authorized: capability(tasksGrantPending, "operon-write").authorized,
    state: capability(tasksGrantPending, "operon-write").state,
    reasonCode: capability(tasksGrantPending, "operon-write").reasonCode,
    nextAction: capability(tasksGrantPending, "operon-write").nextAction,
  },
  {
    discoverable: true,
    available: true,
    authorized: false,
    state: "blocked",
    reasonCode: "operon_mutations_disabled",
    nextAction: "enable_operon_mutations",
  },
);

const partialOperon = projectCapabilityManifest(
  input({
    profile: "tasks",
    operon: {
      state: "ready",
      value: operonReady({
        capabilities: { transition: false, recurrenceMutation: false },
      }),
    },
  }),
);
const partialWrite = capability(partialOperon, "operon-write");
assert.equal(partialWrite.available, true);
assert.equal(partialWrite.authorized, false);
assert.equal(partialWrite.state, "degraded");
assert.equal(partialWrite.reasonCode, "operon_partial_capabilities");
assert.equal(partialWrite.operations.length, 13);
assert.equal(
  partialWrite.operations.find((operation) => operation.id === "transition")
    .reasonCode,
  "operon_capability_not_advertised",
);
assert.equal(
  partialWrite.operations.find((operation) => operation.id === "update")
    .authorized,
  true,
);

const mcpOptInMissing = projectCapabilityManifest(
  input({ profile: "tasks", operonMutationsEnabled: false }),
);
assert.equal(
  capability(mcpOptInMissing, "operon-write").reasonCode,
  "mcp_operon_mutations_disabled",
);
assert.equal(
  capability(mcpOptInMissing, "operon-write").nextAction,
  "enable_mcp_operon_mutations",
);

const readonlyOperon = projectCapabilityManifest(
  input({ profile: "tasks", writeMode: "readonly" }),
);

const readonlyGoverned = projectCapabilityManifest(
  input({ writeMode: "readonly" }),
);
for (const id of [
  "governed-note-write",
  "governed-frontmatter-write",
  "governed-canvas-write",
  "governed-base-write",
]) {
  assert.deepEqual(
    {
      available: capability(readonlyGoverned, id).available,
      authorized: capability(readonlyGoverned, id).authorized,
      state: capability(readonlyGoverned, id).state,
      reasonCode: capability(readonlyGoverned, id).reasonCode,
      nextAction: capability(readonlyGoverned, id).nextAction,
    },
    {
      available: true,
      authorized: false,
      state: "blocked",
      reasonCode: "write_policy_blocked",
      nextAction: "enable_write_policy",
    },
    id,
  );
}
assert.equal(
  capability(readonlyOperon, "operon-write").reasonCode,
  "write_policy_blocked",
);
assert.ok(
  capability(readonlyOperon, "operon-write").operations.every(
    (operation) => operation.authorized === false,
  ),
);

const guardedOperon = projectCapabilityManifest(
  input({ profile: "tasks", writeMode: "guarded" }),
);
const guardedWrite = capability(guardedOperon, "operon-write");
assert.equal(guardedWrite.state, "degraded");
assert.equal(
  guardedWrite.operations.find((operation) => operation.id === "recurrence")
    .reasonCode,
  "operation_policy_blocked",
);
assert.equal(
  guardedWrite.operations.find((operation) => operation.id === "update")
    .authorized,
  true,
);

const scopedFullOperon = projectCapabilityManifest(
  input({
    profile: "tasks",
    writeMode: "full",
    operonAllowedPathPrefixesConfigured: true,
  }),
);
const scopedFullWrite = capability(scopedFullOperon, "operon-write");
assert.equal(scopedFullWrite.state, "degraded");
assert.equal(scopedFullWrite.reasonCode, "operon_partial_capabilities");
for (const id of ["periodic-create", "recovery"]) {
  assert.deepEqual(
    {
      authorized: scopedFullWrite.operations.find(
        (operation) => operation.id === id,
      ).authorized,
      reasonCode: scopedFullWrite.operations.find(
        (operation) => operation.id === id,
      ).reasonCode,
      nextAction: scopedFullWrite.operations.find(
        (operation) => operation.id === id,
      ).nextAction,
    },
    {
      authorized: false,
      reasonCode: "operation_policy_blocked",
      nextAction: "review_operation_policy",
    },
    id,
  );
}
assert.equal(
  scopedFullWrite.operations.find((operation) => operation.id === "update")
    .authorized,
  true,
);

const unauthorizedRestBridges = projectCapabilityManifest(
  input({
    localRest: { state: "unauthorized" },
    atomicWrite: { state: "unauthorized" },
    baseAtomicWrite: { state: "unauthorized" },
  }),
);
assert.equal(
  capability(unauthorizedRestBridges, "local-rest").reasonCode,
  "local_rest_unauthorized",
);
for (const id of [
  "governed-note-write",
  "governed-frontmatter-write",
  "governed-canvas-write",
  "governed-base-write",
]) {
  assert.deepEqual(
    {
      available: capability(unauthorizedRestBridges, id).available,
      authorized: capability(unauthorizedRestBridges, id).authorized,
      reasonCode: capability(unauthorizedRestBridges, id).reasonCode,
      nextAction: capability(unauthorizedRestBridges, id).nextAction,
    },
    {
      available: false,
      authorized: false,
      reasonCode: "local_rest_unauthorized",
      nextAction: "verify_local_rest_credentials",
    },
    id,
  );
}

const operonIndexPending = projectCapabilityManifest(
  input({
    profile: "tasks",
    operon: {
      state: "ready",
      value: operonReady({ index: { ready: false } }),
    },
  }),
);
assert.equal(
  capability(operonIndexPending, "operon-read").reasonCode,
  "operon_index_not_ready",
);
assert.equal(
  capability(operonIndexPending, "operon-read").nextAction,
  "wait_for_operon_index",
);

const operonConflict = projectCapabilityManifest(
  input({
    profile: "tasks",
    operon: {
      state: "ready",
      value: operonReady({ index: { duplicateConflictCount: 2 } }),
    },
  }),
);
assert.equal(capability(operonConflict, "operon-read").available, false);
assert.equal(
  capability(operonConflict, "operon-read").reasonCode,
  "operon_duplicate_conflicts",
);
assert.equal(capability(operonConflict, "operon-write").available, false);
assert.equal(capability(operonConflict, "operon-write").authorized, false);
assert.equal(
  capability(operonConflict, "operon-write").reasonCode,
  "operon_duplicate_conflicts",
);
assert.ok(
  capability(operonConflict, "operon-write").operations.every(
    (operation) =>
      operation.available === false &&
      operation.authorized === false &&
      operation.reasonCode === "operon_duplicate_conflicts",
  ),
);

const semanticQueryEmbeddingDisabled = projectCapabilityManifest(
  input({ queryEmbeddingEnabled: false }),
);

for (const semanticIndex of [
  { state: "unavailable" },
  { state: "ready", value: { vectorCount: 0, embedderReady: true } },
]) {
  const invalidSemanticIndex = projectCapabilityManifest(
    input({ semanticIndex }),
  );
  assert.deepEqual(
    {
      available: capability(invalidSemanticIndex, "semantic-search").available,
      authorized: capability(invalidSemanticIndex, "semantic-search")
        .authorized,
      state: capability(invalidSemanticIndex, "semantic-search").state,
      reasonCode: capability(invalidSemanticIndex, "semantic-search")
        .reasonCode,
      nextAction: capability(invalidSemanticIndex, "semantic-search")
        .nextAction,
    },
    {
      available: false,
      authorized: false,
      state: "unavailable",
      reasonCode: "semantic_index_unavailable",
      nextAction: "refresh_semantic_index",
    },
  );
}

const semanticEmbedderUnavailable = projectCapabilityManifest(
  input({
    semanticIndex: {
      state: "ready",
      value: { vectorCount: 4, embedderReady: false },
    },
  }),
);
assert.deepEqual(
  {
    available: capability(semanticEmbedderUnavailable, "semantic-search")
      .available,
    authorized: capability(semanticEmbedderUnavailable, "semantic-search")
      .authorized,
    reasonCode: capability(semanticEmbedderUnavailable, "semantic-search")
      .reasonCode,
    nextAction: capability(semanticEmbedderUnavailable, "semantic-search")
      .nextAction,
  },
  {
    available: false,
    authorized: false,
    reasonCode: "semantic_embedder_unavailable",
    nextAction: "configure_query_embedder",
  },
);
assert.deepEqual(
  {
    available: capability(semanticQueryEmbeddingDisabled, "semantic-search")
      .available,
    authorized: capability(semanticQueryEmbeddingDisabled, "semantic-search")
      .authorized,
    state: capability(semanticQueryEmbeddingDisabled, "semantic-search").state,
    reasonCode: capability(semanticQueryEmbeddingDisabled, "semantic-search")
      .reasonCode,
    nextAction: capability(semanticQueryEmbeddingDisabled, "semantic-search")
      .nextAction,
  },
  {
    available: false,
    authorized: false,
    state: "unavailable",
    reasonCode: "semantic_query_embedding_disabled",
    nextAction: "enable_query_embedding",
  },
);

const snapshotFallbackInput = input({
  profile: "tasks",
  registrationMode: "headless-readonly",
  operon: {
    state: "ready",
    value: {
      ok: true,
      source: "operon-cache",
      stale: true,
      snapshot: { capabilities: { list: true, query: true } },
    },
  },
});
snapshotFallbackInput.profileToolNames = compileToolProfileNames({
  profile: "tasks",
  registrationMode: "live",
  availableStaticRequirements: ["vault-cache"],
});
const snapshotFallback = projectCapabilityManifest(snapshotFallbackInput);
assert.deepEqual(
  {
    available: capability(snapshotFallback, "operon-read").available,
    authorized: capability(snapshotFallback, "operon-read").authorized,
    state: capability(snapshotFallback, "operon-read").state,
    reasonCode: capability(snapshotFallback, "operon-read").reasonCode,
  },
  {
    available: true,
    authorized: true,
    state: "degraded",
    reasonCode: "operon_snapshot_fallback",
  },
);
assert.equal(
  capability(snapshotFallback, "operon-write").reasonCode,
  "runtime_mode_unavailable",
);

const cacheFallback = projectCapabilityManifest(
  input({
    registrationMode: "hybrid-degraded",
    localRest: { state: "unavailable" },
    atomicWrite: { state: "unavailable" },
    baseAtomicWrite: { state: "unavailable" },
    operon: { state: "unavailable" },
  }),
);
assert.equal(capability(cacheFallback, "local-rest").available, false);
assert.equal(
  capability(cacheFallback, "local-rest").reasonCode,
  "local_rest_not_configured",
);
assert.deepEqual(
  {
    available: capability(cacheFallback, "vault-read").available,
    authorized: capability(cacheFallback, "vault-read").authorized,
    state: capability(cacheFallback, "vault-read").state,
    reasonCode: capability(cacheFallback, "vault-read").reasonCode,
  },
  {
    available: true,
    authorized: true,
    state: "degraded",
    reasonCode: "cache_fallback",
  },
);

const unauthorized = projectCapabilityManifest(
  input({ localRest: { state: "unauthorized" } }),
);
assert.equal(capability(unauthorized, "local-rest").available, true);
assert.equal(capability(unauthorized, "local-rest").authorized, false);
assert.equal(capability(unauthorized, "local-rest").state, "blocked");

const incompatible = projectCapabilityManifest(
  input({
    atomicWrite: { state: "incompatible" },
    baseAtomicWrite: { state: "incompatible" },
    operon: { state: "incompatible" },
  }),
);
assert.equal(
  capability(incompatible, "governed-note-write").reasonCode,
  "bridge_contract_incompatible",
);
assert.equal(
  capability(incompatible, "operon-read").reasonCode,
  "operon_incompatible",
);

const malformedBridge = projectCapabilityManifest(
  input({
    localRest: { state: "ready", value: { unexpected: privateMarkers[0] } },
    atomicWrite: { state: "ready", value: { unexpected: privateMarkers[1] } },
    baseAtomicWrite: {
      state: "ready",
      value: { unexpected: privateMarkers[2] },
    },
  }),
);
assert.equal(capability(malformedBridge, "local-rest").state, "blocked");
assert.equal(
  capability(malformedBridge, "governed-note-write").reasonCode,
  "bridge_contract_incompatible",
);
assert.equal(
  capability(malformedBridge, "governed-base-write").reasonCode,
  "bridge_contract_incompatible",
);
for (const marker of privateMarkers) {
  assert.equal(JSON.stringify(malformedBridge).includes(marker), false);
}

const mountingBridge = projectCapabilityManifest(
  input({
    atomicWrite: {
      state: "ready",
      value: {
        ...atomicReady,
        lifecycle: { state: "mounting" },
      },
    },
  }),
);
assert.equal(
  capability(mountingBridge, "governed-note-write").reasonCode,
  "bridge_lifecycle_not_ready",
);
assert.equal(
  capability(mountingBridge, "governed-note-write").nextAction,
  "wait_for_bridge",
);

const pressured = projectCapabilityManifest(
  input({ transport: "http", admission: { timedOut: 3, queued: 1 } }),
);
assert.equal(pressured.admission.state, "pressured");
assert.equal(pressured.admission.timedOut, 3);
assert.equal(pressured.admission.queued, 1);

const httpReady = projectCapabilityManifest(input({ transport: "http" }));
assert.equal(httpReady.admission.state, "ready");
assert.deepEqual(
  httpReady.capabilities,
  ready.capabilities,
  "stdio and HTTP must project the same capability contract",
);

const serialized = JSON.stringify(ready);
for (const marker of privateMarkers) {
  assert.equal(serialized.includes(marker), false, `manifest leaked ${marker}`);
}

console.log("Capability manifest contract passed.");

// M4 has a separate grant and is absent on legacy Bridges, never implied by CAS writes.
assert.equal(capability(projectCapabilityManifest(input({ writeMode: "guarded" })), "governed-note-create").state, "ready");
assert.equal(capability(projectCapabilityManifest(input({ writeMode: "readonly" })), "governed-note-create").reasonCode, "write_policy_blocked");
assert.equal(capability(projectCapabilityManifest(input({ profile: "tasks" })), "governed-note-create").state, "hidden");
const noCreate = structuredClone(atomicReady); delete noCreate.noteCreate;
assert.equal(capability(projectCapabilityManifest(input({ atomicWrite: { state: "ready", value: noCreate } })), "governed-note-create").available, false);
const disabledCreate = structuredClone(atomicReady); disabledCreate.noteCreate.enabled = false;
assert.equal(capability(projectCapabilityManifest(input({ atomicWrite: { state: "ready", value: disabledCreate } })), "governed-note-create").reasonCode, "bridge_write_disabled");
for (const [id, field] of [["governed-base-create", "baseCreate"], ["governed-canvas-create", "canvasCreate"]]) {
  // Base/Canvas creation carry their own Bridge grant; the note grant never stands in for them.
  assert.equal(capability(ready, id).state, "ready");
  const older = structuredClone(atomicReady); delete older[field];
  assert.equal(capability(projectCapabilityManifest(input({ atomicWrite: { state: "ready", value: older } })), id).reasonCode, "bridge_contract_incompatible");
  const off = structuredClone(atomicReady); off[field].enabled = false;
  assert.equal(capability(projectCapabilityManifest(input({ atomicWrite: { state: "ready", value: off } })), id).reasonCode, "bridge_write_disabled");
  assert.equal(capability(projectCapabilityManifest(input({ atomicWrite: { state: "ready", value: off } })), "governed-note-create").state, "ready");
  assert.equal(capability(projectCapabilityManifest(input({ profile: "standard" })), id).state, "hidden");
  assert.equal(capability(projectCapabilityManifest(input({ writeMode: "readonly" })), id).reasonCode, "write_policy_blocked");
}
console.log("PASS governed Base/Canvas creation have their own Bridge grant and profile visibility");

// M5 writes a note, never its Base config: Base read readiness and note write grants are independent.
const baseReadOnlyForRows = structuredClone(baseReady); baseReadOnlyForRows.backend.writeEnabled = false;
assert.equal(capability(projectCapabilityManifest(input({ profile: "authoring", baseAtomicWrite: { state: "ready", value: baseReadOnlyForRows } })), "governed-base-rows").state, "ready");
assert.equal(capability(projectCapabilityManifest(input({ profile: "authoring", baseAtomicWrite: { state: "missing" } })), "governed-base-rows").available, false);
assert.equal(capability(projectCapabilityManifest(input({ profile: "authoring", writeMode: "readonly" })), "governed-base-rows").authorized, false);
assert.equal(capability(projectCapabilityManifest(input({ profile: "standard" })), "governed-base-rows").state, "hidden");
const legacyRowsBridge = structuredClone(baseReady); legacyRowsBridge.plugin.version = "1.2.1";
assert.equal(capability(projectCapabilityManifest(input({ profile: "authoring", baseAtomicWrite: { state: "ready", value: legacyRowsBridge } })), "governed-base-rows").available, false);
const futureRowsBridge = structuredClone(baseReady); futureRowsBridge.plugin.version = "1.3.0";
assert.equal(capability(projectCapabilityManifest(input({ profile: "authoring", baseAtomicWrite: { state: "ready", value: futureRowsBridge } })), "governed-base-rows").state, "ready");
const unknownMajorRowsBridge = structuredClone(baseReady); unknownMajorRowsBridge.plugin.version = "2.0.0";
assert.equal(capability(projectCapabilityManifest(input({ profile: "authoring", baseAtomicWrite: { state: "ready", value: unknownMajorRowsBridge } })), "governed-base-rows").available, false);

// VNext R1-C: lack of observation is not proof that Operon is absent.
for (const observed of [
  { state: "unavailable" },
  { state: "ready", value: { ok: false, source: "unavailable" } },
  { state: "ready", value: { live: { operon: {} } } },
]) {
  for (const id of ["operon-read", "operon-write"]) {
    assert.equal(capability(projectCapabilityManifest(input({ operon: observed })), id).reasonCode, "bridge_unavailable");
  }
}
assert.equal(capability(projectCapabilityManifest(input({ operon: { state: "ready", value: operonReady({ operon: { present: false } }) } })), "operon-read").reasonCode, "operon_not_present");
console.log("PASS: R1-C unavailable and unknown observations are distinct from explicit Operon absence");

const timeoutSemantic = capability(projectCapabilityManifest(input({ semanticIndex: {state: "timed_out"} })), "semantic-search");
assert.equal(timeoutSemantic.state, "degraded");
assert.equal(timeoutSemantic.available, false);
assert.equal(timeoutSemantic.authorized, false);
assert.equal(timeoutSemantic.reasonCode, "probe_slow");
assert.equal(timeoutSemantic.nextAction, "retry_capability_probe");

for (const [probeName, ids] of [
  ["localRest", ["local-rest"]],
  ["atomicWrite", ["governed-note-write", "governed-frontmatter-write", "governed-native-move",
    "governed-note-delete", "governed-undo", "governed-note-create", "governed-base-create",
    "governed-canvas-create", "governed-canvas-write", "governed-base-rows"]],
  ["baseAtomicWrite", ["governed-base-rows", "governed-base-write"]],
  ["operon", ["operon-read", "operon-write"]],
]) {
  const manifest = projectCapabilityManifest(input({ [probeName]: { state: "timed_out" } }));
  for (const id of ids) {
    const cap = capability(manifest, id);
    assert.equal(cap.state, "degraded", id);
    assert.equal(cap.available, false, id);
    assert.equal(cap.authorized, false, id);
    assert.equal(cap.reasonCode, "probe_slow", id);
    assert.equal(cap.nextAction, "retry_capability_probe", id);
  }
}

for (const [settings, reason, action] of [
  [{ operonMutationsEnabled: false }, "mcp_operon_mutations_disabled", "enable_mcp_operon_mutations"],
  [{ writeMode: "readonly" }, "write_policy_blocked", "enable_write_policy"],
]) {
  const manifest = projectCapabilityManifest(input({ ...settings, operon: { state: "timed_out" } }));
  const write = capability(manifest, "operon-write");
  assert.equal(write.state, "blocked");
  for (const item of [write, ...write.operations.filter((operation) => operation.discoverable)]) {
    assert.equal(item.available, false);
    assert.equal(item.authorized, false);
    assert.equal(item.reasonCode, reason);
    assert.equal(item.nextAction, action);
  }
  assert.equal(capability(manifest, "operon-read").reasonCode, "probe_slow");
}
const guardedDelay = projectCapabilityManifest(input({
  writeMode: "guarded",
  atomicWrite: { state: "timed_out" },
  operon: { state: "timed_out" },
}));
assert.equal(capability(guardedDelay, "governed-note-delete").reasonCode, "write_policy_blocked");
assert.equal(capability(guardedDelay, "governed-note-write").reasonCode, "probe_slow");
assert.equal(
  capability(guardedDelay, "operon-write").operations.find((operation) => operation.id === "recovery").reasonCode,
  "operation_policy_blocked",
);
console.log("PASS slow probes withhold availability and preserve local write restrictions");

const coldPins = capability(
  projectCapabilityManifest(
    input({
      profile: "tasks",
      operon: {
        state: "ready",
        value: operonReady({ capabilities: { pinned: false } }),
      },
    }),
  ),
  "operon-write",
);
assert.equal(
  coldPins.operations.find((operation) => operation.id === "pinned").nextAction,
  "negotiate_exact_operon_capability",
);
assert.equal(
  coldPins.operations.find((operation) => operation.id === "update-batch")
    .authorized,
  true,
);
