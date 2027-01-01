import { getToolSurfaceEntry } from "../mcp-server/toolSurfaceRegistry.js";
import { BaseErrorCode } from "../types-global/errors.js";

/**
 * What an agent does after a refusal. Closed list, always in public refusals:
 * - retry: send the same request again, after a short wait;
 * - fix_request: change the request; the same one is refused again;
 * - reread_state: read the operation status, then the target; plan again only if
 *   nothing was applied. With ask_person, the only answer when a write may have happened;
 * - ask_person: a setting, an approval or a repair needs a person;
 * - stop: neither a retry nor a correction makes this request succeed.
 */
export const REFUSAL_NEXT_ACTIONS = ["retry", "fix_request", "reread_state", "ask_person", "stop"] as const;
export type RefusalNextAction = (typeof REFUSAL_NEXT_ACTIONS)[number];

type ReasonCodesByAction = Readonly<Record<RefusalNextAction, readonly string[]>>;

/** Every emission site precedes any vault change, or proves there was none. */
const REFUSED_BEFORE_ANY_WRITE: ReasonCodesByAction = {
  retry: [
    "global_search_timeout", "global_search_unreadable",
    "headless_search_busy", "headless_search_scan_timeout",
    "headless_search_snapshot_changed", "headless_search_snapshot_unavailable",
    "headless_entry_changed", "headless_vault_lock_busy",
    "headless_markdown_sync_running_retry", "publication_not_started_retry",
    "link_index_building", "link_snapshot_busy", "link_snapshot_cache_not_ready",
    "link_snapshot_timeout", "link_snapshot_unavailable",
    "base_query_row_disappeared", "base_query_selection_unavailable",
    "semantic_query_embedding_failed",
    "operon_index_not_settled", "operon_filesystem_cache_partial", "operon_filesystem_note_unreadable",
    "date_preparation_fdm_pending", "date_preparation_sync_arriving", "move_preference_unavailable", "move_note_being_edited", "delete_trash_preference_unavailable",
    "asset_plan_busy", "asset_file_download_failed",
    "vault_instructions_unavailable",
    "undo_capture_failed",
  ],
  fix_request: [
    "invalid_tool_arguments", "tool_not_exposed", "tool_unknown", "vault_instructions_target_unresolved",
    // Search and reads.
    "headless_search_ranked_unavailable", "headless_search_fresh_read_unavailable", "headless_search_invalid_input",
    "headless_search_unsupported_query", "headless_search_no_indexable_terms", "headless_search_invalid_regex",
    "headless_search_budget", "headless_search_regex_timeout", "headless_search_regex_failed",
    "headless_search_scope_unavailable", "headless_search_scope_ambiguous", "headless_search_scope_unreadable_note",
    "headless_note_case_ambiguous", "note_json_requires_obsidian", "semantic_sections_unavailable",
    "base_query_invalid_filter", "base_view_not_found", "invalid_base_path",
    "operon_filesystem_inventory_incomplete", "operon_filesystem_task_link_unsupported", "operon_unknown_workflow_value",
    "operation_cockpit_cursor_invalid", "operation_cockpit_limit_invalid",
    "invalid_alerts_cursor", "alerts_cursor_filter_mismatch", "alerts_cursor_journal_mismatch",
    "include_bytes_needs_alert_id", "alert_not_found",
    // Write policy: the request itself can be brought within the limits.
    "write_protected_frontmatter_key", "write_requires_file_path", "write_content_too_large", "write_batch_too_large",
    // Names and paths.
    "note_name_invalid_type", "note_name_empty", "note_name_empty_segment", "note_name_not_nfc",
    "note_name_control_character", "note_name_forbidden_character", "note_name_link_character",
    "note_name_invisible_character", "note_name_invalid_unicode", "note_name_leading_dot", "note_name_edge_space",
    "note_name_trailing_dot", "note_name_reserved_name", "note_name_extension", "note_name_segment_too_long",
    "note_name_too_long", "note_name_case_collision",
    "headless_note_path_spelling", "headless_markdown_invalid_path", "headless_markdown_plan_protected_key", "headless_date_key_unsupported",
    "move_destination_not_free", "move_path_invalid", "move_same_or_case_only_path", "delete_path_invalid",
    // Text and frontmatter patches.
    "task_line_touched", "operon_task_refused", "task_text_invalid", "task_ambiguous", "literal_not_unique", "frontmatter_touched", "replace_all_intent_required",
    "replace_all_intent_mismatch", "literal_occurrence_invalid", "literal_intent_invalid", "empty_literal_search",
    "empty_patch_text", "regex_unsupported", "too_many_authorized_ranges", "markdown_note_missing",
    "markdown_path_invalid", "markdown_note_too_large", "markdown_bom_unsupported", "markdown_validation_failed",
    "text_patch_idempotency_key_invalid", "text_patch_operation_invalid", "text_patch_operation_unsupported",
    "text_patch_path_invalid", "text_patch_plan_reference_invalid", "text_patch_plan_reference_malformed",
    "text_patch_total_too_large", "text_patch_value_invalid", "text_patch_value_not_well_formed", "note_content_not_well_formed", "text_patch_value_too_large",
    "too_many_patch_operations", "empty_patch", "duplicate_patch_target", "overlapping_patch_ranges",
    "reserved_projection_idempotency_namespace", "proposal_input_invalid",
    "invalid_frontmatter", "frontmatter_not_obsidian_canonical", "frontmatter_envelope_invalid", "frontmatter_missing",
    "frontmatter_native_render_invalid", "frontmatter_empty_mapping_date_management",
    "frontmatter_number_non_finite", "frontmatter_value_not_well_formed", "frontmatter_value_too_deep", "frontmatter_value_too_large",
    "unsupported_frontmatter_key", "unsupported_frontmatter_value",
    // Creation, deletion, move.
    "create_content_invalid", "create_dates_require_frontmatter", "create_domain_mismatch", "create_format_invalid", "create_key_mismatch",
    "create_markdown_invalid", "invalid_create_key", "invalid_create_reference",
    "file_create_parent_missing", "note_create_parent_missing", "file_create_request_invalid", "note_create_request_invalid",
    "delete_domain_mismatch", "delete_key_mismatch", "delete_reference_invalid", "invalid_delete_key",
    "native_move_domain_mismatch", "native_move_key_mismatch", "native_move_reference_invalid", "invalid_native_move_key",
    // Bases and Canvas.
    "base_formula_engine_error", "base_formula_expression_size", "base_formula_name_unsupported",
    "base_formula_operation_count", "duplicate_base_formula_operation",
    "base_config_filter_invalid", "base_config_name_invalid", "base_config_operation_unsupported",
    "base_config_patch_size", "base_config_reference_invalid", "base_config_result_invalid",
    "base_config_value_invalid", "base_config_view_invalid",
    "base_config_view_type_unknown", "base_config_last_view", "base_unreadable_after_edit",
    "invalid_row_key", "row_reference_domain_mismatch", "row_reference_invalid", "row_virtual_property",
    "canvas_compiled_content_too_large", "canvas_edge_node_missing", "canvas_edge_reuse_after_incident_removal",
    "canvas_entity_id", "canvas_field_invalid", "canvas_field_unsupported", "canvas_geometry_invalid",
    "canvas_graph_invalid", "canvas_graph_invalid_after", "canvas_node_not_text", "canvas_node_type_invalid",
    "canvas_operation_id", "canvas_patch_duplicate_target", "canvas_patch_size", "canvas_path_invalid",
    // Assets.
    "asset_file_parameter_required", "asset_file_content_type_invalid", "asset_file_id_invalid",
    "asset_file_mime_invalid", "asset_file_reference_invalid", "asset_file_size_invalid", "asset_file_url_invalid",
    "asset_plan_invalid",
    "undo_already_undone",
    "move_batch_refused", "move_batch_duplicate", "move_batch_cycle", "move_input_ambiguous",
  ],
  reread_state: [
    "vault_instructions_unread", "vault_instructions_changed_since_plan", "vault_instructions_plan_unsealed",
    "apply_confirmation_target_changed",
    "content_changed_since_plan", "literal_not_found", "task_not_found", "frontmatter_key_missing", "frontmatter_format_changed", "note_replace_base_changed",
    "note_source_proof_invalid", "atomic_write_status_not_sealed", "date_preparation_not_started",
    "proposal_authority_mismatch", "proposal_base_changed",
    "create_preflight_identity_mismatch", "note_create_target_exists", "file_create_target_exists",
    "headless_create_target_exists", "headless_markdown_plan_target_missing", "headless_publication_stage_changed",
    "headless_replacement_superseded", "dated_attempt_stopped", "publication_directory_changed",
    "headless_markdown_seal_basis", "headless_markdown_seal_dates", "headless_markdown_seal_policy",
    "headless_markdown_seal_seal", "headless_markdown_seal_size", "headless_markdown_plan_outdated",
    "delete_note_has_backlinks", "delete_note_not_found", "delete_target_mismatch",
    "native_move_target_mismatch", "move_metadata_unavailable",
    "base_changed_during_selection", "base_or_selection_changed", "query_base_snapshot_mismatch",
    "invalid_base_snapshot", "row_not_uniquely_selected", "base_formula_not_found",
    "base_config_target_missing", "base_config_view_exists", "base_config_view_missing",
    "canvas_edge_changed_before_incident_removal", "canvas_edge_exists", "canvas_edge_missing",
    "canvas_node_exists", "canvas_node_missing",
    "asset_destination_exists", "asset_file_reference_changed", "asset_source_changed", "asset_source_policy_changed",
    "undo_origin_uncertain", "move_unannounced_file", "move_note_changed", "move_note_missing",
  ],
  ask_person: [
    "move_citing_file_unsupported",
    "denied_folder_missing", "denied_folders_mismatch",
    // Obsidian Desktop, or a setting of this server.
    "disk_full",
    "tool_requires_obsidian", "listing_requires_obsidian", "frontmatter_requires_obsidian",
    "base_query_requires_obsidian", "base_schema_requires_obsidian", "base_row_selection_requires_desktop",
    "operon_filesystem_desktop_required", "operon_filesystem_filter_unsupported",
    "operon_filesystem_stored_schedule_unsupported",
    "write_mode_readonly", "write_requires_full_mode", "mcp_operon_mutations_disabled",
    "operon_bridge_capability_unavailable", "operon_recovery_blocked_by_path_scope",
    "legacy_base_config_writes_enabled", "base_writes_disabled",
    "headless_publication_create_only", "headless_markdown_plan_forbidden", "headless_markdown_publish_path_forbidden",
    "asset_import_disabled", "asset_file_ingress_disabled", "asset_file_host_not_allowed", "asset_policy_invalid",
    "asset_source_unavailable", "vault_timezone_conflict",
    // Bridge settings, grants and versions.
    "note_writes_disabled", "canvas_writes_disabled",
    "note_create_disabled", "file_create_disabled", "delete_bridge_grant_disabled", "move_bridge_grant_disabled",
    "move_update_links_disabled", "delete_trash_preference_permanent", "create_bridge_unsupported",
    "task_not_shown", "tasks_plugin_required", "tasks_plugin_unusable", "task_never_done", "task_requires_obsidian", "task_toggle_bridge_upgrade_required",
    "base_query_filter_bridge_upgrade_required", "date_preparation_bridge_upgrade_required",
    "date_preparation_would_remove_comments", "date_preparation_would_change_values",
    "note_write_bridge_upgrade_required", "canvas_atomic_capability_missing",
    "capability_pending_approval", "consent_required",
    "apply_confirmation_cancelled", "apply_confirmation_invalid", "apply_confirmation_unavailable",
    // Limits only the owner can work around in Obsidian.
    "delete_backlink_limit", "move_neighborhood_limit", "move_reference_limit", "move_snapshot_byte_limit",
    // Vault content or indexes to repair.
    "atomic_write_creation_property_missing", "note_replace_date_preparation_required",
    "note_replace_date_preparation_locked", "unsupported_date_property_configuration",
    "markdown_line_ending_unsupported", "duplicate_frontmatter_key", "frontmatter_not_mapping",
    "frontmatter_unclosed", "frontmatter_yaml_invalid", "frontmatter_parse_failed", "frontmatter_parse_failed_unknown",
    "headless_note_hard_link", "headless_markdown_plan_non_ordinary_path", "path_normalization_collision",
    "ambiguous_base_view", "invalid_base_yaml", "base_config_yaml_invalid", "base_config_section_invalid", "base_config_view_ambiguous", "base_yaml_invalid",
    "base_yaml_root_not_mapping", "base_formulas_mapping_ambiguous", "base_mixed_line_endings", "duplicate_base_formula",
    "canvas_edges_required", "canvas_edges_syntax", "canvas_nodes_required",
    "canvas_graph_invalid_before", "canvas_json_invalid", "canvas_object_required",
    "operon_filesystem_duplicate_id", "operon_filesystem_cache_unavailable", "operon_filesystem_cache_source_unverified",
    "operon_filesystem_configuration_invalid", "operon_filesystem_configuration_missing",
    "save_journal_absent", "save_journal_reader_in_vault", "save_journal_reader_unavailable", "save_journal_unreadable",
    "base_order_locale_unavailable", "operation_cockpit_projection_invalid",
    "link_index_refresh_failed", "link_index_version_newer", "link_snapshot_capacity", "link_snapshot_corrupt",
    "semantic_index_unavailable", "semantic_embedder_configuration_invalid", "semantic_query_vector_invalid",
    "semantic_vault_unavailable", "semantic_vectors_incompatible", "semantic_coverage_insufficient",
    // Publication without Obsidian: configuration of the machine.
    "upstream_sync_write_blocked", "save_journal_prepare_refused", "headless_atomic_exchange_unavailable",
    "headless_before_image_capacity", "headless_create_allowed_directory_unresolved",
    "headless_create_protection_missing", "headless_create_protection_unavailable", "headless_create_protection_unset",
    "headless_create_source_mounted_twice", "headless_create_staging_invalid", "headless_create_staging_other_volume",
    "headless_replace_previous_unsettled", "headless_replace_save_journal_unset", "headless_replace_vault_unmarked", "headless_vault_lock_path_too_long",
    "undo_note_changed", "undo_path_taken", "undo_note_missing", "undo_folder_missing", "undo_permission_missing",
    "undo_requires_obsidian", "undo_bridge_update_required", "move_requires_obsidian",
  ],
  stop: [
    "task_already_in_state",
    "headless_search_cancelled", "cancelled", "apply_confirmation_declined", "consent_denied",
    "hidden_path_write_refused", "read_only_file", "denied_folder", "denied_folders_tool_off", "denied_folders_template_code", "headless_note_too_large", "headless_base_file_too_large",
    "headless_note_unsupported_encoding", "markdown_bom_base_projection_unsupported",
    "delete_physical_path_unsupported", "move_physical_path_unsupported",
    "incomplete_or_unsupported_selection", "asset_file_url_forbidden", "asset_conversion_unverified",
    // The compiler cannot edit this file safely.
    "ambiguous_delete_comment", "ambiguous_trailing_comment", "body_drift", "target_block_scalar_unsupported",
    "target_multiline_quoted_scalar_unsupported", "unsupported_top_level_yaml", "unsupported_yaml_layout",
    "yaml_alias_unsupported", "yaml_anchor_unsupported", "yaml_merge_key_unsupported",
    "yaml_multi_document_unsupported", "yaml_tag_unsupported",
    "base_config_projection_mismatch", "base_config_source_too_large", "base_config_yaml_unsupported",
    "base_formula_layout_unsupported", "base_last_formula_delete_unsupported", "base_yaml_extension_unsupported",
    "base_yaml_reference_unsupported", "compiled_base_formula_postcondition", "compiled_base_formulas_invalid",
    "canvas_entity_projection_mismatch", "canvas_projection_mismatch", "canvas_root_projection_mismatch",
    "canvas_source_too_large",
    "undo_text_expired", "undo_note_too_large", "undo_not_recorded", "undo_not_applied",
  ],
};

/**
 * At least one emission site can follow a write, or nothing proves otherwise.
 * The action below holds for a call that cannot write; on any other call,
 * `refusalGuidance` answers reread_state (or ask_person).
 */
const WRITE_NOT_EXCLUDED: ReasonCodesByAction = {
  // The connection reasons describe one request; an earlier one of the same call may have written.
  retry: ["local_rest_unreachable", "OPERON_BRIDGE_RATE_LIMITED", "OPERON_BRIDGE_UNAVAILABLE", "EXTERNAL_ROOT_TIMEOUT", "read_failed"],
  fix_request: [
    "OPERON_BRIDGE_REQUEST_INVALID", "request_rejected",
    "EXTERNAL_ROOT_ROOT_UNKNOWN", "EXTERNAL_ROOT_PATH_INVALID", "EXTERNAL_ROOT_PATH_OUTSIDE_ROOT",
    "EXTERNAL_ROOT_NOT_A_FILE", "EXTERNAL_ROOT_NOT_A_DIRECTORY",
  ],
  reread_state: [
    "operon_mutation_outcome_uncertain", "revision_conflict", "source_line_conflict", "REVISION_CONFLICT",
    "OPERON_BRIDGE_CONFLICT", "OPERON_BRIDGE_RESOURCE_NOT_FOUND",
    "resource_changed", "resource_not_found", "write_failed", "backend_binding_changed", "effect_attempt_limit_reached",
    // A plan that is gone may have been applied before it expired.
    "note_replace_plan_not_found", "base_config_plan_not_found", "base_formula_plan_not_found", "canvas_plan_not_found",
    "asset_plan_not_found", "create_plan_unavailable", "delete_reference_unavailable", "native_move_reference_unavailable",
    // The key belongs to an earlier request, applied or not.
    "idempotency_key_reused", "asset_idempotency_conflict", "create_idempotency_conflict", "delete_key_intent_conflict",
    "frontmatter_idempotency_conflict", "native_move_key_intent_conflict", "note_replace_idempotency_conflict",
    "text_patch_idempotency_conflict", "row_identity_mismatch",
    "base_config_projection_conflict", "base_formula_projection_conflict", "canvas_projection_conflict",
    "create_observation_invalid", "create_result_identity_mismatch",
    "delete_observation_identity_mismatch", "delete_observation_invalid", "delete_preflight_invalid",
    "native_move_observation_identity_mismatch", "native_move_observation_invalid", "native_move_preflight_invalid",
    "note_create_failed", "file_create_failed", "date_preparation_completed_plan_unverified",
    "headless_markdown_plan_changed", "headless_operation_file_changed", "headless_operation_pending",
    "headless_vault_lock_overdue", "headless_vault_lock_worker_stopped", "publication_unverified",
    "EXTERNAL_ROOT_NOT_FOUND", "EXTERNAL_ROOT_TARGET_EXISTS", "EXTERNAL_ROOT_PRECONDITION_FAILED",
    "EXTERNAL_ROOT_NON_VERIFIABLE",
    "undo_plan_unavailable", "undo_key_mismatch", "undo_step_refused", "undo_step_uncertain",
    "move_step_refused", "move_step_uncertain", "move_links_unverified",
  ],
  ask_person: [
    "disk_full_after_write",
    "local_rest_unauthorized", "bridge_unavailable",
    "date_preparation_unverified", "date_preparation_unqualified", "date_preparation_failed",
    "atomic_bridge_version_unsupported", "frontmatter_format_capability_missing", "closure_fence_capability_missing",
    "OPERON_BRIDGE_UNAUTHORIZED", "OPERON_BRIDGE_FORBIDDEN", "write_not_authorized", "operation_capacity_reached",
    // The sealed journal entry no longer proves the plan.
    "asset_bytes_invalid", "asset_projection_invalid", "asset_proof_invalid", "asset_proof_mismatch",
    "canvas_projection_invalid", "create_seal_mismatch", "create_execution_timestamp_missing", "delete_seal_mismatch",
    "frontmatter_normalization_proof_mismatch", "frontmatter_projection_missing_or_invalid",
    "native_move_seal_mismatch", "row_projection_invalid", "text_patch_composition_invalid",
    "text_patch_normalization_proof_mismatch", "text_patch_projection_missing_or_invalid",
    "atomic_write_settlement_delay_missing", "atomic_write_settlement_role_binding_missing",
    "sealed_settlement_delay_missing",
    "headless_date_policy_unavailable", "headless_metadata_journal_blocked", "headless_operation_journal_full",
    "headless_recovery_database_blocked", "headless_recovery_path_blocked", "headless_replace_recovery_unproven",
    "headless_vault_root_changed", "displaced_version_kept_on_disk", "recovery_image_unavailable",
    "EXTERNAL_ROOT_CONFIGURATION_INVALID", "EXTERNAL_ROOT_ROOT_UNAVAILABLE", "EXTERNAL_ROOT_CAPABILITY_DENIED",
    "EXTERNAL_ROOT_PATH_NOT_ALLOWED", "EXTERNAL_ROOT_INACCESSIBLE", "EXTERNAL_ROOT_ENCRYPTED",
  ],
  stop: [
    "OPERON_BRIDGE_REQUEST_FAILED", "EXTERNAL_ROOT_PATH_LINK_UNSUPPORTED", "EXTERNAL_ROOT_TOO_LARGE",
    "EXTERNAL_ROOT_UNSUPPORTED",
  ],
};

export type RefusalClass = Readonly<{ nextAction: RefusalNextAction; writeExcluded: boolean }>;

const classified: [string, RefusalClass][] = [];
for (const [table, writeExcluded] of [[REFUSED_BEFORE_ANY_WRITE, true], [WRITE_NOT_EXCLUDED, false]] as const)
  for (const nextAction of REFUSAL_NEXT_ACTIONS)
    for (const reasonCode of table[nextAction]) classified.push([reasonCode, { nextAction, writeExcluded }]);

/**
 * The one classification of refusal reasons. A masked reason is classified for
 * the day it becomes public; until then its refusal is guided by the error code.
 */
export const REFUSAL_CLASSES: ReadonlyMap<string, RefusalClass> = new Map(classified);
if (REFUSAL_CLASSES.size !== classified.length) throw new Error("A refusal reason is classified twice.");

/** A refusal without a public reason: only its error code is known. */
const ACTION_BY_ERROR_CODE: Readonly<Record<BaseErrorCode, RefusalNextAction>> = {
  [BaseErrorCode.VALIDATION_ERROR]: "fix_request",
  [BaseErrorCode.NOT_FOUND]: "reread_state",
  [BaseErrorCode.CONFLICT]: "reread_state",
  [BaseErrorCode.UNAUTHORIZED]: "ask_person",
  [BaseErrorCode.FORBIDDEN]: "ask_person",
  [BaseErrorCode.CONFIGURATION_ERROR]: "ask_person",
  [BaseErrorCode.RATE_LIMITED]: "retry",
  [BaseErrorCode.TIMEOUT]: "retry",
  [BaseErrorCode.SERVICE_UNAVAILABLE]: "retry",
  [BaseErrorCode.PARSING_ERROR]: "stop",
  [BaseErrorCode.INTERNAL_ERROR]: "stop",
  [BaseErrorCode.UNKNOWN_ERROR]: "stop",
};

/** Planning these families can first let the date manager change the note. */
const DATE_PREPARING_FAMILIES = new Set(["note-replace", "text-patch", "frontmatter-patch", "base-rows"]);

/** Whether this call cannot change the vault, whatever refused it. An unknown tool can. */
function callCannotWrite(toolName: string, dryRun: boolean): boolean {
  const tool = getToolSurfaceEntry(toolName);
  if (!tool) return false;
  return tool.annotationClass.startsWith("read-only") ||
    (tool.lifecycleRole === "plan" && !DATE_PREPARING_FAMILIES.has(tool.family)) ||
    (tool.group === "tasks.operon.write" && dryRun);
}

function isRecovery(toolName: string): boolean {
  return toolName === "operon_recover_mutation" || getToolSurfaceEntry(toolName)?.lifecycleRole === "recover";
}

export type RefusalGuidance = {
  nextAction: RefusalNextAction;
  retryable: boolean;
  mutationMayHaveApplied: boolean;
};

/**
 * Guidance of one refusal, from public facts only: a masked reason must not be
 * passed, or the answer would tell it apart. `retryable` and
 * `mutationMayHaveApplied` given by the emission site are kept; missing ones are
 * filled in. Without proof, a call that can write may have written, and is
 * never "retry".
 *
 * One exception: a refused recovery proves nothing about the write it was
 * called to settle, so it always says that this write may have applied.
 */
export function refusalGuidance(refusal: {
  code: BaseErrorCode;
  toolName: string;
  reasonCode?: unknown;
  dryRun?: boolean;
  retryable?: unknown;
  mutationMayHaveApplied?: unknown;
}): RefusalGuidance {
  const { code, toolName, reasonCode } = refusal;
  const reason = typeof reasonCode === "string" ? REFUSAL_CLASSES.get(reasonCode) : undefined;
  let nextAction = reason?.nextAction ?? ACTION_BY_ERROR_CODE[code];
  // The same reason names a lasting limit (FORBIDDEN) or a vault that changed meanwhile.
  if (reasonCode === "base_row_selection_requires_desktop" && code === BaseErrorCode.CONFLICT) nextAction = "retry";
  if (!reason && refusal.retryable === true) nextAction = "retry";
  if (nextAction === "retry" && refusal.retryable === false) nextAction = "stop";

  const mutationMayHaveApplied = isRecovery(toolName) || (typeof refusal.mutationMayHaveApplied === "boolean"
    ? refusal.mutationMayHaveApplied
    : !callCannotWrite(toolName, refusal.dryRun === true) && !reason?.writeExcluded);
  if (mutationMayHaveApplied && nextAction !== "ask_person") nextAction = "reread_state";
  return {
    nextAction,
    retryable: typeof refusal.retryable === "boolean" ? refusal.retryable : nextAction === "retry",
    mutationMayHaveApplied,
  };
}
