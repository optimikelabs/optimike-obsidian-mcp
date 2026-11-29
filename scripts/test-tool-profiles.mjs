import assert from "node:assert/strict";
import {
  TOOL_PROFILE_IDS,
  TOOL_PROFILES,
  compileToolProfile,
  compileToolProfileNames,
  parseToolProfileId,
  profileModeFromCapability,
  selectAvailableToolProfileNames,
} from "../dist/mcp-server/toolProfiles.js";
import { TOOL_REGISTRATION_MODES } from "../dist/mcp-server/toolSurfaceRegistry.js";
import toolCatalog from "../evals/tool-catalog.v1.json" with { type: "json" };

const WITH_CACHE = ["vault-cache"];

// Bases engine reads need live Desktop and belong with the other Base reads.
const LIVE_ENGINE_TOOLS = ["bases_functions", "bases_check"];
const LIVE_ENGINE_MODES = new Set(["live", "hybrid-live"]);
const BASE_READ_PROFILES = new Set(["standard", "authoring", "full", "operational"]);

assert.deepEqual(TOOL_PROFILE_IDS, ["standard", "authoring", "tasks", "full", "operational"]);
for (const profile of TOOL_PROFILE_IDS) {
  assert.equal(TOOL_PROFILES[profile].id, profile);
  assert.ok(TOOL_PROFILES[profile].groups.length > 0);
}

assert.equal(parseToolProfileId("standard"), "standard");
assert.throws(() => parseToolProfileId("standrad"), /Unknown MCP tool profile/);
assert.throws(() => parseToolProfileId(""), /Unknown MCP tool profile/);

for (const registrationMode of TOOL_REGISTRATION_MODES) {
  for (const profile of TOOL_PROFILE_IDS) {
    const names = compileToolProfileNames({
      profile,
      registrationMode,
      availableStaticRequirements: WITH_CACHE,
    });
    for (const name of LIVE_ENGINE_TOOLS) {
      assert.equal(
        names.includes(name),
        LIVE_ENGINE_MODES.has(registrationMode) && BASE_READ_PROFILES.has(profile),
        `${name} membership in ${profile}/${registrationMode}`,
      );
    }
    assert.deepEqual(
      names,
      [...names].sort((left, right) => left.localeCompare(right)),
      `${profile}/${registrationMode} must be deterministically sorted`,
    );
    assert.equal(
      new Set(names).size,
      names.length,
      `${profile}/${registrationMode} must not contain duplicates`,
    );
  }
}

for (const profile of ["standard", "authoring", "tasks"]) {
  for (const registrationMode of TOOL_REGISTRATION_MODES) {
    const names = compileToolProfileNames({
      profile,
      registrationMode,
      availableStaticRequirements: WITH_CACHE,
    });
    assert.ok(
      names.includes("smart_semantic_search"),
      `${profile}/${registrationMode} lost canonical semantic search`,
    );
    assert.ok(
      !names.includes("smart_search") && !names.includes("smart-search"),
      `${profile}/${registrationMode} must not contain removed semantic-search aliases`,
    );
    assert.ok(
      !names.includes("bases_upsert_config"),
      `${profile}/${registrationMode} must keep whole-Base config replacement full-only`,
    );
    if (["live", "hybrid-live", "headless-guarded", "headless-filesystem"].includes(registrationMode)) {
      assert.ok(
        names.includes("obsidian_list_pending_operations"),
        `${profile}/${registrationMode} lost the readonly operation cockpit`,
      );
    } else {
      assert.ok(
        !names.includes("obsidian_list_pending_operations"),
        `${profile}/${registrationMode} exposed a cockpit without governed note journals`,
      );
    }
    for (const hidden of [
      "obsidian_runtime_maintenance",
      "obsidian_admin_filesystem",
      "external_runtime_status",
      "external_read",
      "external_move_plan",
      "external_move_apply",
      "external_move_rollback",
    ]) {
      assert.ok(
        !names.includes(hidden),
        `${profile}/${registrationMode} unexpectedly exposes ${hidden}`,
      );
    }
  }
}

for (const registrationMode of TOOL_REGISTRATION_MODES) {
  const full = compileToolProfileNames({
    profile: "full",
    registrationMode,
    availableStaticRequirements: WITH_CACHE,
  });
  assert.ok(full.includes("smart_semantic_search"));
  assert.ok(!full.includes("smart_search"));
  assert.ok(!full.includes("smart-search"));
  if (
    registrationMode === "live" ||
    registrationMode === "hybrid-live" ||
    registrationMode === "headless-filesystem"
  ) {
    assert.ok(
      full.includes("bases_upsert_config"),
      `${registrationMode}/full must preserve whole-Base compatibility`,
    );
  }
}

for (const profile of TOOL_PROFILE_IDS) {
  for (const registrationMode of TOOL_REGISTRATION_MODES) {
    const entries = compileToolProfile({
      profile,
      registrationMode,
      availableStaticRequirements: WITH_CACHE,
    });
    const lifecycleFamilies = new Map();
    for (const entry of entries) {
      if (!entry.lifecycleRole) continue;
      const roles = lifecycleFamilies.get(entry.family) ?? [];
      roles.push(entry.lifecycleRole);
      lifecycleFamilies.set(entry.family, roles);
    }
    for (const [family, roles] of lifecycleFamilies) {
      const hasRecovery = family === "base-rows"
        ? ["headless-guarded", "headless-filesystem"].includes(registrationMode)
        : ["note-move", "note-delete"].includes(family)
          ? registrationMode === "headless-filesystem"
          : !["note-create", "base-create", "canvas-create"].includes(family);
      assert.deepEqual(
        roles.sort(),
        hasRecovery ? ["apply", "plan", "recover", "status"] : ["apply", "plan", "status"],
        `${profile}/${registrationMode} exposes a partial ${family} lifecycle`,
      );
    }
  }
}

const filesystemOperationNames = ["move", "delete"].flatMap(kind =>
  ["plan", "apply", "status", "recover"].map(role => `obsidian_note_${kind}_${role}`));
for (const mode of ["hybrid-degraded", "headless-readonly", "headless-guarded", "headless-filesystem"]) {
  for (const requirements of [[], WITH_CACHE]) {
    const names = compileToolProfileNames({ profile: "full", registrationMode: mode, availableStaticRequirements: requirements });
    assert.deepEqual(names.filter(name => filesystemOperationNames.includes(name)),
      mode === "headless-filesystem" && requirements.length ? filesystemOperationNames.slice().sort() : [],
      `${mode}: filesystem operations require both the filesystem mode and cache`);
  }
}

for (const profile of ["standard", "authoring"]) {
  const live = compileToolProfileNames({
    profile,
    registrationMode: "live",
    availableStaticRequirements: WITH_CACHE,
  });
  assert.ok(live.includes("obsidian_frontmatter_patch_plan"));
  assert.ok(
    !live.includes("obsidian_manage_frontmatter"),
    `${profile}/live must prefer the governed frontmatter family`,
  );

  const guarded = compileToolProfileNames({
    profile,
    registrationMode: "headless-guarded",
    availableStaticRequirements: WITH_CACHE,
  });
  assert.ok(!guarded.includes("obsidian_manage_frontmatter"));
  assert.ok(guarded.includes("obsidian_frontmatter_patch_plan"));
  assert.ok(guarded.includes("obsidian_note_create_plan"));
  assert.ok(!guarded.includes("obsidian_note_replace_plan"));
  assert.ok(!guarded.includes("obsidian_operation_revert_plan"));

  for (const governed of [
    "obsidian_text_patch_plan",
    "obsidian_text_patch_apply",
    "obsidian_text_patch_status",
    "obsidian_text_patch_recover",
  ]) {
    assert.ok(live.includes(governed), `${profile}/live lost ${governed}`);
    assert.ok(guarded.includes(governed), `${profile}/headless-guarded lost ${governed}`);
  }
  assert.ok(!live.includes("obsidian_update_note"));
  assert.ok(!live.includes("obsidian_search_replace"));
}

const fullLiveNames = compileToolProfileNames({
  profile: "full",
  registrationMode: "live",
  availableStaticRequirements: WITH_CACHE,
});
assert.ok(fullLiveNames.includes("obsidian_update_note"));
assert.ok(fullLiveNames.includes("obsidian_search_replace"));
const partialTextPatch = fullLiveNames.filter(
  (name) => name !== "obsidian_text_patch_recover",
);
const standardDuringPartialRegistration = selectAvailableToolProfileNames({
  profile: "standard",
  availableNames: partialTextPatch,
});
assert.ok(standardDuringPartialRegistration.includes("obsidian_update_note"));
assert.ok(
  standardDuringPartialRegistration.includes("obsidian_search_replace"),
);
assert.ok(
  !standardDuringPartialRegistration.some((name) =>
    name.startsWith("obsidian_text_patch_"),
  ),
);

const authoringLive = compileToolProfileNames({
  profile: "authoring",
  registrationMode: "live",
  availableStaticRequirements: WITH_CACHE,
});
assert.ok(authoringLive.includes("bases_create"));
assert.ok(authoringLive.includes("bases_upsert_rows"));
assert.ok(authoringLive.includes("bases_formula_patch_plan"));
assert.ok(!authoringLive.includes("bases_upsert_config"));

const tasksLive = compileToolProfileNames({
  profile: "tasks",
  registrationMode: "live",
  availableStaticRequirements: WITH_CACHE,
});
for (const required of [
  "operon_list_tasks",
  "operon_query_tasks",
  "operon_create_task",
  "operon_create_periodic_task",
  "operon_update_periodic_scheduling",
  "operon_update_task",
  "operon_transition_task",
  "operon_list_pending_recoveries",
  "operon_recover_mutation",
  "list_all_tasks",
  "query_tasks",
]) {
  assert.ok(
    tasksLive.includes(required),
    `live tasks profile lost ${required}`,
  );
}

const tasksSnapshot = compileToolProfileNames({
  profile: "tasks",
  registrationMode: "headless-readonly",
  availableStaticRequirements: WITH_CACHE,
});
assert.deepEqual(tasksSnapshot, toolCatalog.profiles.tasks.modes["headless-readonly"]);
for (const required of [
  "operon_status",
  "operon_get_configuration",
  "operon_list_tasks",
  "operon_get_task",
  "operon_query_tasks",
  "operon_validate",
  "operon_get_relationships",
  "operon_find_tasks",
  "operon_resolve_task",
  "operon_query_saved_filter",
  "list_all_tasks",
  "query_tasks",
]) {
  assert.ok(
    tasksSnapshot.includes(required),
    `snapshot tasks profile lost ${required}`,
  );
}
for (const liveOnly of [
  "operon_get_diagnostics",
  "operon_build_context",
  "operon_get_timer_state",
  "operon_create_task",
  "operon_create_periodic_task",
  "operon_update_periodic_scheduling",
  "operon_update_task",
  "operon_transition_task",
  "operon_list_pending_recoveries",
  "operon_recover_mutation",
]) {
  assert.ok(
    !tasksSnapshot.includes(liveOnly),
    `snapshot tasks profile must hide live-only tool ${liveOnly}`,
  );
}

const selectedSnapshotTasks = selectAvailableToolProfileNames({
  profile: "tasks",
  registrationMode: "headless-readonly",
  availableNames: compileToolProfileNames({
    profile: "full",
    registrationMode: "headless-readonly",
    availableStaticRequirements: WITH_CACHE,
  }),
});
assert.deepEqual(selectedSnapshotTasks, tasksSnapshot);

const filesystemTaskTools = compileToolProfileNames({
  profile: "tasks", registrationMode: "headless-filesystem", availableStaticRequirements: WITH_CACHE,
});
const filesystemOperonWrites = ["operon_create_task", "operon_update_task", "operon_transition_task",
  "operon_list_pending_recoveries", "operon_recover_mutation"];
assert.deepEqual(filesystemTaskTools.filter(name => name.startsWith("operon_")),
  [...tasksSnapshot.filter(name => name.startsWith("operon_")), ...filesystemOperonWrites].sort((a, b) => a.localeCompare(b)));

const selectedLiveTasks = selectAvailableToolProfileNames({
  profile: "tasks",
  registrationMode: "live",
  availableNames: compileToolProfileNames({
    profile: "full",
    registrationMode: "live",
    availableStaticRequirements: WITH_CACHE,
  }),
});
assert.deepEqual(selectedLiveTasks, tasksLive);

for (const mode of TOOL_REGISTRATION_MODES) {
  const expected = toolCatalog.profiles.tasks.modes[mode];
  assert.deepEqual(compileToolProfileNames({ profile: "tasks", registrationMode: mode, availableStaticRequirements: WITH_CACHE }),
    expected, `tasks/${mode} must match the exact checked-in catalogue`);
  const registrationMode = profileModeFromCapability({ registrationMode: mode });
  assert.equal(registrationMode, mode);
  const availableNames = [...toolCatalog.profiles.full.modes[mode]];
  if (!LIVE_ENGINE_MODES.has(mode)) {
    availableNames.push("obsidian_note_replace_plan", "operon_get_diagnostics", "operon_create_task");
  }
  assert.deepEqual(selectAvailableToolProfileNames({ profile: "tasks", availableNames, registrationMode }),
    expected, `tasks/${mode} must ignore live-only names advertised outside a live mode`);
}

for (const capability of [undefined, {}, { registrationMode: "headless-unknown" }, { registrationMode: true }]) {
  const names = selectAvailableToolProfileNames({ profile: "tasks", availableNames: toolCatalog.profiles.full.modes["headless-filesystem"],
    registrationMode: profileModeFromCapability(capability) });
  assert.ok(!names.includes("operon_get_diagnostics") && !names.includes("operon_create_task"));
}

const noteMetadataReads = ["obsidian_get_frontmatter", "obsidian_note_links"];
for (const profile of ["standard", "authoring", "tasks", "operational", "full"]) {
  for (const mode of ["live", "hybrid-live", "headless-readonly", "headless-guarded", "headless-filesystem"]) {
    const names = compileToolProfileNames({ profile, registrationMode: mode, availableStaticRequirements: WITH_CACHE });
    for (const name of noteMetadataReads) assert.ok(names.includes(name), `${profile}/${mode} lost ${name}`);
  }
  const degraded = compileToolProfileNames({
    profile,
    registrationMode: "hybrid-degraded",
    availableStaticRequirements: WITH_CACHE,
  });
  for (const name of noteMetadataReads) assert.ok(!degraded.includes(name), `${profile}/hybrid-degraded exposed ${name}`);
}

const standardWithoutCache = compileToolProfileNames({
  profile: "standard",
  registrationMode: "live",
  availableStaticRequirements: [],
});
assert.ok(!standardWithoutCache.includes("obsidian_global_search"));
for (const name of LIVE_ENGINE_TOOLS) {
  assert.ok(standardWithoutCache.includes(name), `${name} needs no vault cache`);
}

const readonlyWithoutCache = compileToolProfileNames({
  profile: "standard",
  registrationMode: "headless-readonly",
  availableStaticRequirements: [],
});
assert.deepEqual(readonlyWithoutCache, [
  "obsidian_list_notes", "obsidian_read_note", "obsidian_runtime_status",
  "obsidian_validate_format", "smart_semantic_search",
]);
for (const absent of [
  ...noteMetadataReads,
  "obsidian_global_search",
  "bases_list",
  "bases_get_schema",
  "bases_query",
]) {
  assert.ok(!readonlyWithoutCache.includes(absent));
}

console.log(
  "PASS: profiles are deterministic, removed semantic aliases stay absent, whole-Base config stays full-only, governed families are atomic, and headless tasks expose filesystem Operon reads and no live-only tools",
);

// M5 intentionally belongs to authoring/full, not standard/tasks; partial families stay hidden.
const rowsNames = ["bases_rows_patch_plan", "bases_rows_patch_apply", "bases_rows_patch_status"];
for (const registrationMode of ["headless-guarded", "headless-filesystem"]) {
  const quartet = [...rowsNames, "bases_rows_patch_recover"].sort();
  assert.deepEqual(compileToolProfileNames({ profile: "authoring", registrationMode }).filter(name => name.startsWith("bases_rows_patch_")), quartet);
  assert.deepEqual(selectAvailableToolProfileNames({ profile: "authoring", registrationMode, availableNames: rowsNames }), []);
}
for (const profile of ["authoring", "full"]) {
  assert.deepEqual(selectAvailableToolProfileNames({ profile, availableNames: rowsNames }), [...rowsNames].sort());
  if (profile === "authoring") assert.deepEqual(selectAvailableToolProfileNames({ profile, availableNames: rowsNames.slice(0, 2) }), []);
}
for (const profile of ["standard", "tasks"]) {
  assert.deepEqual(selectAvailableToolProfileNames({ profile, availableNames: rowsNames }), []);
}

for (const profile of ["tasks", "operational", "full"]) {
  const names = compileToolProfileNames({ profile, registrationMode: "live" });
  assert.ok(names.includes("operon_set_pinned"));
  assert.ok(names.includes("operon_update_tasks"));
}
