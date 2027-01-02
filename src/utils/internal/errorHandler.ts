/**
 * @fileoverview This module provides utilities for robust error handling.
 * It defines structures for error context, options for handling errors,
 * and mappings for classifying errors. The main `ErrorHandler` class
 * offers static methods for consistent error processing, logging, and transformation.
 * @module src/utils/internal/errorHandler
 */
import { ASSET_FILE_REASON_CODES } from "../../services/assets/assetFileReasonCodes.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { generateUUID, sanitizeInputForLogging } from "../index.js"; // Import from main barrel file
import { logger } from "./logger.js";
import { isPublicToolInputIssues, type PublicToolInputIssues } from "./toolInputValidation.js";
import { isPublicUnknownWorkflowFilters, type UnknownWorkflowFilters } from "../../services/operon/workflowFilters.js";
import { BASE_FORMULA_ENGINE_REFUSAL, isPublicFormulaCheck, type PublicFormulaCheck } from "../../services/basesEngineContract.js";
import { BASE_QUERY_FILTER_ERROR, isBaseQueryFilterNode } from "../../services/baseQueryFilter.js";
import { DECLARED_BASE_FEATURES } from "../../services/headlessDeclaredBaseFeatures.js";
import {
  NOTE_NAME_REASON_CODES, checkNoteName, isNoteNameHint, isNoteNameReasonCode,
} from "../../services/noteNameRules.js";
import { NATIVE_MOVE_PUBLIC_REASON_CODES, isNativeMoveHint, isPlainVaultPath } from "../../services/nativeNoteMoveRefusals.js";
import { insteadOfTool } from "../../mcp-server/deniedFoldersGate.js";
import { refusalGuidance } from "../../services/refusalGuidance.js";
import { isDatePreparationCheck } from "../../services/datePreparationProvenance.js";
import {
  APPLY_CONFIRMATION_REFUSAL_CODES,
  APPLY_CONFIRMATION_REFUSAL_MESSAGES,
  isApplyConfirmationRefusalCode,
} from "../../services/applyConfirmation.js";
import { DISK_FULL_MESSAGES } from "./diskFullMessages.js";
import { OBSIDIAN_CONNECTION_MESSAGES, isObsidianConnectionReason } from "../../services/obsidianConnectionRefusals.js";
import {
  OPERON_REFUSAL_CODES, OPERON_REFUSAL_MESSAGES, isOperonRefusalCode,
} from "../../services/operon/refusalCodes.js";
import { BASE_REFUSAL_MESSAGES, isBaseRefusalCode } from "../../services/baseRefusals.js";
import { installedBySetup, isWriteSwitchRefusalCode, serverWriteModeMessage, WRITE_SWITCHES, writeSwitchMessage } from "../../services/writeSwitchRefusals.js";
import {
  TEXT_PATCH_REFUSAL_CODES, TEXT_PATCH_REFUSAL_MESSAGES, isPublicTaskCandidates, isTextPatchRefusalCode, type PublicTaskCandidates,
} from "../../services/textPatchRefusals.js";
import {
  activeRequestCorrelationId,
  RequestContext,
} from "./requestContext.js"; // Import RequestContext

/**
 * Defines a generic structure for providing context with errors.
 * This context can include identifiers like `requestId` or any other relevant
 * key-value pairs that aid in debugging or understanding the error's circumstances.
 */
export interface ErrorContext {
  /**
   * A unique identifier for the request or operation during which the error occurred.
   * Useful for tracing errors through logs and distributed systems.
   */
  requestId?: string;

  /**
   * Allows for arbitrary additional context information.
   * Keys are strings, and values can be of any type.
   */
  [key: string]: unknown;
}

/**
 * Configuration options for the `ErrorHandler.handleError` method.
 * These options control how an error is processed, logged, and whether it's rethrown.
 */
export interface ErrorHandlerOptions {
  /**
   * The context of the operation that caused the error.
   * This can include `requestId` and other relevant debugging information.
   */
  context?: ErrorContext;

  /**
   * A descriptive name of the operation being performed when the error occurred.
   * This helps in identifying the source or nature of the error in logs.
   * Example: "UserLogin", "ProcessPayment", "FetchUserProfile".
   */
  operation: string;

  /**
   * The input data or parameters that were being processed when the error occurred.
   * This input will be sanitized before logging to prevent sensitive data exposure.
   */
  input?: unknown;

  /**
   * If true, the (potentially transformed) error will be rethrown after handling.
   * Defaults to `false`.
   */
  rethrow?: boolean;

  /**
   * A specific `BaseErrorCode` to assign to the error, overriding any
   * automatically determined error code.
   */
  errorCode?: BaseErrorCode;

  /**
   * A custom function to map or transform the original error into a new `Error` instance.
   * If provided, this function is used instead of the default `McpError` creation.
   * @param error - The original error that occurred.
   * @returns The transformed error.
   */
  errorMapper?: (error: unknown) => Error;

  /**
   * A correlation UUID the server generated itself (an HTTP request id or the
   * active request correlation), never a caller value. It is the public and
   * logged request id even when caller strings cannot be fully inspected.
   */
  serverRequestId?: string;

  /**
   * If true, stack traces will be included in the logs.
   * Defaults to `false`.
   */
  includeStack?: boolean;

  /**
   * If true, indicates that the error is critical and might require immediate attention
   * or could lead to system instability. This is primarily for logging and alerting.
   * Defaults to `false`.
   */
  critical?: boolean;
}

/**
 * Defines a basic rule for mapping errors based on patterns.
 * Used internally by `COMMON_ERROR_PATTERNS` and as a base for `ErrorMapping`.
 */
export interface BaseErrorMapping {
  /**
   * A string or regular expression to match against the error message.
   * If a string is provided, it's typically used for substring matching (case-insensitive).
   */
  pattern: string | RegExp;

  /**
   * The `BaseErrorCode` to assign if the pattern matches.
   */
  errorCode: BaseErrorCode;

  /**
   * An optional custom message template for the mapped error.
   * (Note: This property is defined but not directly used by `ErrorHandler.determineErrorCode`
   * which focuses on `errorCode`. It's more relevant for custom mapping logic.)
   */
  messageTemplate?: string;
}

/**
 * Extends `BaseErrorMapping` to include a factory function for creating
 * specific error instances and additional context for the mapping.
 * Used by `ErrorHandler.mapError`.
 * @template T The type of `Error` this mapping will produce, defaults to `Error`.
 */
export interface ErrorMapping<T extends Error = Error>
  extends BaseErrorMapping {
  /**
   * A factory function that creates and returns an instance of the mapped error type `T`.
   * @param error - The original error that occurred.
   * @param context - Optional additional context provided in the mapping rule.
   * @returns The newly created error instance.
   */
  factory: (error: unknown, context?: Record<string, unknown>) => T;

  /**
   * Additional static context to be merged or passed to the `factory` function
   * when this mapping rule is applied.
   */
  additionalContext?: Record<string, unknown>;
}

/**
 * Maps standard JavaScript error constructor names to `BaseErrorCode` values.
 * @private
 */
const ERROR_TYPE_MAPPINGS: Readonly<Record<string, BaseErrorCode>> = {
  SyntaxError: BaseErrorCode.VALIDATION_ERROR,
  TypeError: BaseErrorCode.VALIDATION_ERROR,
  ReferenceError: BaseErrorCode.INTERNAL_ERROR,
  RangeError: BaseErrorCode.VALIDATION_ERROR,
  URIError: BaseErrorCode.VALIDATION_ERROR,
  EvalError: BaseErrorCode.INTERNAL_ERROR,
};

/**
 * Array of `BaseErrorMapping` rules to classify errors by message/name patterns.
 * Order matters: more specific patterns should precede generic ones.
 * @private
 */
const COMMON_ERROR_PATTERNS: ReadonlyArray<Readonly<BaseErrorMapping>> = [
  {
    pattern:
      /auth|unauthorized|unauthenticated|not.*logged.*in|invalid.*token|expired.*token/i,
    errorCode: BaseErrorCode.UNAUTHORIZED,
  },
  {
    pattern: /permission|forbidden|access.*denied|not.*allowed/i,
    errorCode: BaseErrorCode.FORBIDDEN,
  },
  {
    pattern: /not found|missing|no such|doesn't exist|couldn't find/i,
    errorCode: BaseErrorCode.NOT_FOUND,
  },
  {
    pattern:
      /invalid|validation|malformed|bad request|wrong format|missing required/i,
    errorCode: BaseErrorCode.VALIDATION_ERROR,
  },
  {
    pattern: /conflict|already exists|duplicate|unique constraint/i,
    errorCode: BaseErrorCode.CONFLICT,
  },
  {
    pattern: /rate limit|too many requests|throttled/i,
    errorCode: BaseErrorCode.RATE_LIMITED,
  },
  {
    pattern: /timeout|timed out|deadline exceeded/i,
    errorCode: BaseErrorCode.TIMEOUT,
  },
  {
    pattern: /service unavailable|bad gateway|gateway timeout|upstream error/i,
    errorCode: BaseErrorCode.SERVICE_UNAVAILABLE,
  },
];

const SAFE_CONTEXT_FIELDS = new Set([
  "requestId",
  "timestamp",
  "operation",
  "toolName",
  "module",
  "transport",
  "writeMode",
  "profile",
]);

const SAFE_ERROR_DETAIL_FIELDS = new Set([
  "requestId",
  "operationId",
  "planRef",
  "recoveryRef",
  "reasonCode",
  "validationIssues",
  // Unknown Operon status or pipeline: the caller's values and the known ones.
  "unknownFilters",
  "filterNode",
  "targetBaseFeature",
  "targetBaseConstruction",
  "targetBaseOffset",
  "declaredBaseFeature",
  "declaredBaseConstruction",
  "declaredBaseOffset",
  // Bases engine refusal: bounded, schema-checked formula diagnosis.
  "formulaCheck",
  // Note-name refusal (shared rule): closed hint and a validated suggestion.
  "hint",
  "suggestedPath",
  "suggestedName",
  // Native move refusal: the one file whose links could not be repaired safely.
  "blockingPath",
  // Tasks with the same text: line, section title and state of each one. Never their text.
  "taskCandidates",
  "taskCandidateCount",
  // Asset host refusal: the hostname the caller itself supplied, nothing more.
  "refusedHost",
  "retryable",
  // UTC instant from which a retryable refusal can be sent again.
  "retryAt",
  "affectedNoteCount",
  "recoveryAllowed",
  "applyAllowed",
  "mutationMayHaveApplied",
  "observedSha256",
  // Closed, content-free sub-cause of date_preparation_unverified.
  "preparationCheck",
  "syncWriteRefusal",
  "httpStatus",
  "planDigest",
  "phase",
  "outcome",
]);

type SafeDetailValue = string | number | boolean | PublicToolInputIssues | PublicFormulaCheck | UnknownWorkflowFilters | PublicTaskCandidates;

const CALLER_DERIVED_PUBLIC_FIELDS = new Set(["suggestedPath", "suggestedName", "blockingPath", "refusedHost", "unknownFilters", "taskCandidates"]);

// A reasonCode is released only from the server's own closed catalogue
// (SAFE_PUBLIC_REASON_CODES), so it carries no caller content. It must survive
// an incomplete caller-string scan, or a long argument would drop it.
const SERVER_CATALOGUE_FIELDS = new Set(["reasonCode"]);


function isDnsHostname(value: string): boolean {
  return (
    value.length <= 253 &&
    /^(?=.*[a-z])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value)
  );
}

const HEADLESS_SEARCH_MESSAGES = new Map([
  ["headless_search_ranked_unavailable", "Ranked search requires direct local filesystem search. Hybrid fusion was not applied. Request exact mode for lexical results."],
  ["headless_search_fresh_read_unavailable", "Fresh reads require direct local filesystem search. Omit freshRead to allow cached content."],
  ["headless_search_invalid_input", "Invalid input for local filesystem search. Check the directory, dates and matching mode."],
  ["headless_search_unsupported_query", "Local filesystem search cannot interpret Obsidian query syntax. Use plain text, or set useRegex for a JavaScript pattern."],
  ["headless_search_no_indexable_terms", "The ranked local filesystem search has no indexable terms. Use exact mode for stop words or single letters."],
  ["headless_search_invalid_regex", "Invalid JavaScript pattern for local filesystem search."],
  ["headless_search_budget", "Local filesystem search exceeded a size limit. Narrow the scope or request fewer results or snippets."],
  ["headless_search_regex_timeout", "Pattern matching in local filesystem search exceeded its time budget."],
  ["headless_search_regex_failed", "Pattern matching in local filesystem search failed."],
  ["headless_search_scan_timeout", "Local filesystem search exceeded its time budget. Narrow the scope or retry."],
  ["headless_search_scope_unavailable", "The requested directory is unavailable to local filesystem search."],
  ["headless_search_scope_ambiguous", "Local filesystem search found ambiguous file or directory names in its scope."],
  ["headless_search_scope_unreadable_note", "Local filesystem search could not read a note. Search requires readable, single-link UTF-8 Markdown."],
  ["headless_search_snapshot_changed", "The scope changed during local filesystem search. Retry the request."],
  ["headless_search_snapshot_unavailable", "Local filesystem search could not read its complete scope."],
  ["headless_search_busy", "Local filesystem search has reached its concurrent request limit."],
  ["headless_search_cancelled", "Local filesystem search was cancelled."],
]);

/** Whether a reason code belongs to the closed list that can leave the server. */
export function isPublicReasonCode(value: string): boolean {
  return SAFE_PUBLIC_REASON_CODES.has(value);
}

/** Each one is classified in refusalGuidance.ts. */
export const SAFE_PUBLIC_REASON_CODES: ReadonlySet<string> = new Set<string>([
  ...HEADLESS_SEARCH_MESSAGES.keys(),
  ...Object.keys(OBSIDIAN_CONNECTION_MESSAGES),
  ...Object.keys(DISK_FULL_MESSAGES),
  "global_search_timeout",
  "global_search_unreadable",
  "undo_note_changed", "undo_path_taken", "undo_note_missing", "undo_folder_missing", "undo_text_expired", "undo_note_too_large",
  "undo_not_recorded", "undo_not_applied", "undo_origin_uncertain", "undo_already_undone", "undo_permission_missing",
  "undo_requires_obsidian", "undo_bridge_update_required", "undo_capture_failed", "undo_plan_unavailable", "undo_key_mismatch",
  "undo_step_refused", "undo_step_uncertain",
  "link_index_building",
  "link_index_refresh_failed",
  "link_index_version_newer",
  "link_snapshot_capacity",
  "link_snapshot_cache_not_ready",
  "link_snapshot_busy",
  "link_snapshot_corrupt",
  "link_snapshot_timeout",
  "link_snapshot_unavailable",
  "invalid_tool_arguments",
  "write_mode_readonly",
  "write_protected_frontmatter_key",
  "write_requires_full_mode",
  "write_requires_file_path",
  "write_content_too_large",
  "write_batch_too_large",
  "mcp_operon_mutations_disabled",
  "operon_bridge_capability_unavailable",
  "path_normalization_collision",
  "headless_entry_changed",
  "headless_markdown_plan_changed",
  "headless_markdown_plan_forbidden",
  "headless_markdown_plan_outdated",
  "headless_markdown_sync_running_retry",
  "headless_markdown_publish_path_forbidden",
  "headless_publication_create_only",
  "hidden_path_write_refused",
  "read_only_file",
  "denied_folder",
  "denied_folder_missing",
  "denied_folders_tool_off",
  "denied_folders_template_code",
  "denied_folders_mismatch",
  "headless_recovery_database_blocked",
  "headless_markdown_invalid_path",
  "headless_create_target_exists",
  "headless_markdown_plan_non_ordinary_path",
  "headless_markdown_plan_protected_key",
  "headless_note_path_spelling",
  "headless_date_policy_unavailable",
  "headless_date_key_unsupported",
  "upstream_sync_write_blocked",
  "proposal_input_invalid",
  "proposal_authority_mismatch",
  "proposal_base_changed",
  "headless_note_case_ambiguous",
  "headless_note_hard_link",
  "frontmatter_requires_obsidian",
  "listing_requires_obsidian",
  "headless_note_too_large",
  "headless_base_file_too_large",
  "headless_note_unsupported_encoding",
  "note_json_requires_obsidian",
  "base_query_invalid_filter",
  "base_query_requires_obsidian",
  "base_schema_requires_obsidian",
  "base_query_filter_bridge_upgrade_required",
  BASE_FORMULA_ENGINE_REFUSAL,
  ...NOTE_NAME_REASON_CODES,
  ...NATIVE_MOVE_PUBLIC_REASON_CODES,
  "move_batch_refused", "move_batch_duplicate", "move_batch_cycle", "move_input_ambiguous", "move_note_changed", "move_note_missing",
  "move_requires_obsidian", "move_step_refused", "move_step_uncertain", "move_links_unverified", "move_unannounced_file",
  ...OPERON_REFUSAL_CODES,
  ...TEXT_PATCH_REFUSAL_CODES,
  ...Object.keys(BASE_REFUSAL_MESSAGES),
  ...Object.keys(WRITE_SWITCHES),
  ...APPLY_CONFIRMATION_REFUSAL_CODES,
  "atomic_bridge_version_unsupported",
  "canvas_field_invalid",
  "canvas_field_unsupported",
  "canvas_node_type_invalid",
  "frontmatter_native_render_invalid",
  "frontmatter_normalization_proof_mismatch",
  "text_patch_normalization_proof_mismatch",
  "note_source_proof_invalid",
  "frontmatter_envelope_invalid",
  "invalid_frontmatter",
  "ambiguous_base_view",
  "base_row_selection_requires_desktop",
  "base_order_locale_unavailable",
  "base_query_row_disappeared",
  "base_query_selection_unavailable",
  "base_view_not_found",
  "ambiguous_delete_comment",
  "ambiguous_trailing_comment",
  "asset_bytes_invalid",
  "asset_conversion_unverified",
  ...ASSET_FILE_REASON_CODES,
  "asset_import_disabled",
  "asset_destination_exists",
  "asset_idempotency_conflict",
  "asset_plan_busy",
  "asset_plan_invalid",
  "asset_plan_not_found",
  "asset_policy_invalid",
  "asset_projection_invalid",
  "asset_proof_invalid",
  "asset_proof_mismatch",
  "asset_source_changed",
  "asset_source_policy_changed",
  "atomic_write_status_not_sealed",
  "backend_binding_changed",
  "base_changed_during_selection",
  "base_or_selection_changed",
  "body_drift",
  "canvas_compiled_content_too_large",
  "canvas_edge_changed_before_incident_removal",
  "canvas_edge_exists",
  "canvas_edge_missing",
  "canvas_edge_node_missing",
  "canvas_edge_reuse_after_incident_removal",
  "canvas_edges_required",
  "canvas_edges_syntax",
  "canvas_entity_id",
  "canvas_entity_projection_mismatch",
  "canvas_geometry_invalid",
  "canvas_graph_invalid_after",
  "canvas_graph_invalid_before",
  "canvas_json_invalid",
  "canvas_node_exists",
  "canvas_node_missing",
  "canvas_node_not_text",
  "canvas_object_required",
  "canvas_operation_id",
  "canvas_patch_duplicate_target",
  "canvas_patch_size",
  "canvas_path_invalid",
  "canvas_plan_not_found",
  "canvas_projection_conflict",
  "canvas_projection_invalid",
  "canvas_projection_mismatch",
  "canvas_root_projection_mismatch",
  "canvas_source_too_large",
  "compiled_base_formula_postcondition",
  "compiled_base_formulas_invalid",
  "create_bridge_unsupported",
  "create_content_invalid",
  "create_domain_mismatch",
  "create_execution_timestamp_missing",
  "create_format_invalid",
  "create_idempotency_conflict",
  "create_key_mismatch",
  "create_markdown_invalid",
  "create_observation_invalid",
  "create_plan_unavailable",
  "create_preflight_identity_mismatch",
  "create_result_identity_mismatch",
  "create_seal_mismatch",
  "date_preparation_failed",
  "duplicate_frontmatter_key",
  "duplicate_patch_target",
  "empty_patch",
  "frontmatter_idempotency_conflict",
  "frontmatter_key_missing",
  "frontmatter_missing",
  "frontmatter_not_mapping",
  "frontmatter_number_non_finite",
  "frontmatter_projection_missing_or_invalid",
  "frontmatter_unclosed",
  "frontmatter_value_too_deep",
  "frontmatter_value_not_well_formed",
  "frontmatter_value_too_large",
  "frontmatter_yaml_invalid",
  "incomplete_or_unsupported_selection",
  "invalid_base_path",
  "invalid_base_snapshot",
  "invalid_base_yaml",
  "invalid_create_key",
  "invalid_create_reference",
  "invalid_native_move_key",
  "invalid_row_key",
  "operon_recovery_blocked_by_path_scope",
  "delete_backlink_limit",
  "delete_domain_mismatch",
  "delete_key_intent_conflict",
  "delete_key_mismatch",
  "delete_note_has_backlinks",
  "delete_note_not_found",
  "delete_observation_identity_mismatch",
  "delete_observation_invalid",
  "delete_path_invalid",
  "delete_physical_path_unsupported",
  "delete_preflight_invalid",
  "delete_reference_invalid",
  "delete_reference_unavailable",
  "delete_seal_mismatch",
  "delete_target_mismatch",
  "delete_trash_preference_permanent",
  "delete_trash_preference_unavailable",
  "invalid_delete_key",
  "markdown_validation_failed",
  "native_move_domain_mismatch",
  "native_move_key_intent_conflict",
  "native_move_key_mismatch",
  "native_move_observation_identity_mismatch",
  "native_move_observation_invalid",
  "native_move_preflight_invalid",
  "native_move_reference_invalid",
  "native_move_reference_unavailable",
  "native_move_seal_mismatch",
  "native_move_target_mismatch",
  "file_create_failed",
  "file_create_parent_missing",
  "file_create_request_invalid",
  "file_create_target_exists",
  "note_create_failed",
  "note_create_request_invalid",
  "note_create_target_exists",
  "note_replace_plan_not_found",
  "overlapping_patch_ranges",
  "query_base_snapshot_mismatch",
  "read_failed",
  "request_rejected",
  "reserved_projection_idempotency_namespace",
  "resource_changed",
  "resource_not_found",
  "row_identity_mismatch",
  "row_not_uniquely_selected",
  "row_projection_invalid",
  "row_reference_domain_mismatch",
  "row_reference_invalid",
  "row_virtual_property",
  "target_block_scalar_unsupported",
  "target_multiline_quoted_scalar_unsupported",
  "text_patch_composition_invalid",
  "text_patch_idempotency_conflict",
  "text_patch_idempotency_key_invalid",
  "text_patch_operation_invalid",
  "text_patch_operation_unsupported",
  "text_patch_path_invalid",
  "text_patch_plan_reference_invalid",
  "text_patch_plan_reference_malformed",
  "text_patch_projection_missing_or_invalid",
  "text_patch_total_too_large",
  "text_patch_value_invalid",
  "text_patch_value_not_well_formed",
  "note_content_not_well_formed",
  "text_patch_value_too_large",
  "too_many_patch_operations",
  "unsupported_date_property_configuration",
  "unsupported_frontmatter_key",
  "unsupported_frontmatter_value",
  "unsupported_top_level_yaml",
  "unsupported_yaml_layout",
  "write_failed",
  "write_not_authorized",
  "yaml_alias_unsupported",
  "yaml_anchor_unsupported",
  "yaml_merge_key_unsupported",
  "yaml_multi_document_unsupported",
  "yaml_tag_unsupported",

  "semantic_index_unavailable",
  "semantic_embedder_configuration_invalid",
  "semantic_query_embedding_failed",
  "semantic_query_vector_invalid",
  "semantic_sections_unavailable",
  "semantic_vault_unavailable",
  "semantic_vectors_incompatible",
  "atomic_write_creation_property_missing",
  "date_preparation_unverified",
  "date_preparation_bridge_upgrade_required",
  "date_preparation_fdm_pending",
  "date_preparation_sync_arriving",
  "date_preparation_not_started",
  "date_preparation_would_remove_comments",
  "date_preparation_would_change_values",
  "note_replace_base_changed",
  "note_write_bridge_upgrade_required",
  "markdown_bom_base_projection_unsupported",
  "note_replace_date_preparation_required",
  "note_replace_date_preparation_locked",
  "effect_attempt_limit_reached",
  "frontmatter_format_capability_missing",
  "frontmatter_format_changed",
  "frontmatter_empty_mapping_date_management",
  "create_dates_require_frontmatter",
  "REVISION_CONFLICT",
  "OPERON_BRIDGE_REQUEST_INVALID",
  "OPERON_BRIDGE_UNAUTHORIZED",
  "OPERON_BRIDGE_FORBIDDEN",
  "OPERON_BRIDGE_RESOURCE_NOT_FOUND",
  "OPERON_BRIDGE_CONFLICT",
  "OPERON_BRIDGE_RATE_LIMITED",
  "OPERON_BRIDGE_UNAVAILABLE",
  "OPERON_BRIDGE_REQUEST_FAILED",
  "EXTERNAL_ROOT_CONFIGURATION_INVALID",
  "EXTERNAL_ROOT_ROOT_UNKNOWN",
  "EXTERNAL_ROOT_ROOT_UNAVAILABLE",
  "EXTERNAL_ROOT_CAPABILITY_DENIED",
  "EXTERNAL_ROOT_PATH_INVALID",
  "EXTERNAL_ROOT_PATH_OUTSIDE_ROOT",
  "EXTERNAL_ROOT_PATH_NOT_ALLOWED",
  "EXTERNAL_ROOT_PATH_LINK_UNSUPPORTED",
  "EXTERNAL_ROOT_NOT_FOUND",
  "EXTERNAL_ROOT_NOT_A_FILE",
  "EXTERNAL_ROOT_NOT_A_DIRECTORY",
  "EXTERNAL_ROOT_TARGET_EXISTS",
  "EXTERNAL_ROOT_PRECONDITION_FAILED",
  "EXTERNAL_ROOT_TOO_LARGE",
  "EXTERNAL_ROOT_UNSUPPORTED",
  "EXTERNAL_ROOT_ENCRYPTED",
  "EXTERNAL_ROOT_INACCESSIBLE",
  "EXTERNAL_ROOT_NON_VERIFIABLE",
  "EXTERNAL_ROOT_TIMEOUT",
]);

const SAFE_OPERATION_PHASES = new Set([
  "planned",
  "applying",
  "recovering",
  "terminal",
]);

const SAFE_OPERATION_OUTCOMES = new Set([
  "committed",
  "compensated",
  "conflict",
  "rejected",
  "failed",
  "outcome_unknown",
]);

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const OPERON_FALLBACK_OPERATION_ID = /^operon-\d{13}-[0-9a-f]+$/u;
const GOVERNED_PLAN_REFERENCE =
  /^(?:obsidian-note-replace|obsidian-frontmatter-patch|obsidian-base-formula-patch|obsidian-base-config-patch|obsidian-canvas-patch|external-move):v1:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const OPERON_RECOVERY_REFERENCE = /^dvr1_[0-9a-f]{48}$/u;

const SAFE_TRANSPORTS = new Set(["stdio", "http", "sse", "streamable-http"]);
const SAFE_WRITE_MODES = new Set(["readonly", "guarded", "full"]);
const SAFE_PROFILES = new Set([
  "minimal",
  "standard",
  "authoring",
  "tasks",
  "full",
]);

/**
 * Error values may be arbitrary Proxies. Both `instanceof` and property reads
 * can execute traps, so this public boundary treats a failed probe as an
 * opaque internal failure rather than letting a second exception escape.
 */
function safelyInstanceOf(value: unknown, constructor: Function): boolean {
  try {
    return value instanceof constructor;
  } catch {
    return false;
  }
}

function isMcpError(value: unknown): value is McpError {
  return safelyInstanceOf(value, McpError);
}

function isNativeError(value: unknown): value is Error {
  return safelyInstanceOf(value, Error);
}

function readOwnDataProperty(value: unknown, field: string): unknown {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return undefined;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function isBaseErrorCode(value: unknown): value is BaseErrorCode {
  return (
    typeof value === "string" &&
    (Object.values(BaseErrorCode) as string[]).includes(value)
  );
}

function safeMcpErrorCode(error: unknown): BaseErrorCode | undefined {
  if (!isMcpError(error)) return undefined;
  const code = readOwnDataProperty(error, "code");
  return isBaseErrorCode(code) ? code : undefined;
}

function safeMcpErrorDetails(
  error: unknown,
): Record<string, unknown> | undefined {
  if (!isMcpError(error)) return undefined;
  const details = readOwnDataProperty(error, "details");
  return details && typeof details === "object"
    ? (details as Record<string, unknown>)
    : undefined;
}

const TARGET_BASE_FEATURES = new Set([
  "base_shape", "base_yaml", "base_yaml_structure", "column_size",
  "evaluate_required", "expression_arity", "expression_date_literal", "expression_context", "expression_depth",
  "expression_file_reference", "expression_function", "expression_reference", "expression_size_or_type",
  "expression_syntax", "expression_token", "file_date_provenance", "filter_depth",
  "filter_group", "formula_cycle", "formula_depth", "formula_identifier",
  "formula_missing", "formulas_shape", "properties_shape", "property_options",
  "property_reference", "request_filter", "request_sort", "sort_direction",
  "sort_shape", "target_execution_unavailable", "unsupported_option", "view_columns",
  "view_identity", "view_limit", "view_missing", "view_type",
  "views_shape",
]);

function isSafeDiagnosticString(field: string, value: string): boolean {
  if (field === "requestId") return UUID.test(value);
  if (field === "timestamp" || field === "retryAt") {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value);
  }
  if (field === "transport") {
    return SAFE_TRANSPORTS.has(value);
  }
  if (field === "writeMode") {
    return SAFE_WRITE_MODES.has(value);
  }
  if (field === "profile") {
    return SAFE_PROFILES.has(value);
  }
  if (field === "planDigest" || field === "observedSha256") return /^[a-f0-9]{64}$/u.test(value);
  if (field === "preparationCheck") return isDatePreparationCheck(value);
  if (field === "reasonCode") return isPublicReasonCode(value);
  if (field === "syncWriteRefusal") {
    return ["disabled", "stalled", "error", "running", "evidence_unavailable", "pull_too_old"].includes(value);
  }
  if (field === "filterNode") return isBaseQueryFilterNode(value);
  if (field === "targetBaseFeature") return TARGET_BASE_FEATURES.has(value);
  if (field === "declaredBaseFeature") return DECLARED_BASE_FEATURES.has(value);
  if (field === "declaredBaseConstruction") {
    return value.length <= 256 && /^(?:base|filters|views|request)(?:\.(?:and|or|not|type|groupBy|filters|filter|sort|view)|\[[0-9]{1,6}\])*$/u.test(value);
  }
  if (field === "targetBaseConstruction") {
    return value.length <= 256 && /^(?:base|filters|views|properties|formulas|request)(?:\.(?:and|or|keys|type|direction|limit|columnSize|order|columns|sort|groupBy|property|filters|evaluate|filter|view)|\[[0-9]{1,6}\])*$/u.test(value);
  }
  if (field === "hint") return isNoteNameHint(value) || isNativeMoveHint(value);
  if (field === "refusedHost") return isDnsHostname(value);
  if (field === "blockingPath") return isPlainVaultPath(value);
  // A suggestion is only released if it satisfies the shared name rule itself.
  if (CALLER_DERIVED_PUBLIC_FIELDS.has(field)) return checkNoteName(value, { extensions: null }).ok;
  if (field === "operationId") {
    return UUID.test(value) || OPERON_FALLBACK_OPERATION_ID.test(value);
  }
  if (field === "planRef") return GOVERNED_PLAN_REFERENCE.test(value);
  if (field === "recoveryRef") {
    return (
      GOVERNED_PLAN_REFERENCE.test(value) ||
      OPERON_RECOVERY_REFERENCE.test(value)
    );
  }
  if (field === "phase") return SAFE_OPERATION_PHASES.has(value);
  if (field === "outcome") return SAFE_OPERATION_OUTCOMES.has(value);
  return false;
}

function isSafeDiagnosticValue(
  field: string,
  value: unknown,
): value is SafeDetailValue {
  if (field === "validationIssues") return isPublicToolInputIssues(value);
  if (field === "unknownFilters") return isPublicUnknownWorkflowFilters(value);
  if (field === "formulaCheck") return isPublicFormulaCheck(value);
  if (field === "taskCandidates") return isPublicTaskCandidates(value);
  if (typeof value === "string") return isSafeDiagnosticString(field, value);
  if (typeof value === "boolean") {
    return new Set([
      "retryable",
      "recoveryAllowed",
      "applyAllowed",
      "mutationMayHaveApplied",
    ]).has(field);
  }
  if (typeof value === "number") {
    if (field === "targetBaseOffset") return Number.isInteger(value) && value >= 0 && value <= 4096;
    if (field === "declaredBaseOffset") return Number.isInteger(value) && value >= 0 && value <= 4096;
    if (field === "affectedNoteCount" || field === "taskCandidateCount") return Number.isInteger(value) && value >= 0 && value <= 1_000_000;
    return (
      field === "httpStatus" &&
      Number.isInteger(value) &&
      value >= 100 &&
      value <= 599
    );
  }
  return false;
}

function safeDiagnosticFields(
  source: Record<string, unknown>,
  allowedFields: ReadonlySet<string>,
  callerStrings?: CallerStringCollection,
): Record<string, SafeDetailValue> {
  const safe: Record<string, SafeDetailValue> = {};
  for (const field of allowedFields) {
    // Read only own data descriptors. Accessors and Proxy traps are caller
    // controlled at this boundary, so evaluating them would turn diagnostics
    // into a new source of failure or data disclosure.
    let value: unknown;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(source, field) ??
        (field === "reasonCode" ? Object.getOwnPropertyDescriptor(source, "reason") : undefined);
      if (!descriptor || !("value" in descriptor)) continue;
      value = descriptor.value;
    } catch {
      continue;
    }
    if (!isSafeDiagnosticValue(field, value)) continue;
    if (
      typeof value === "string" &&
      callerStrings &&
      !CALLER_DERIVED_PUBLIC_FIELDS.has(field) &&
      !SERVER_CATALOGUE_FIELDS.has(field) &&
      isCallerDerivedString(value, callerStrings)
    ) {
      continue;
    }
    safe[field] = value;
  }
  return safe;
}

function publicErrorMessage(code: BaseErrorCode, reasonCode?: unknown, retryable?: unknown): string {
  const message = reasonedPublicErrorMessage(code, reasonCode);
  // A final refusal (retryable: false) never tells the client to retry later.
  if (retryable === false && /\bretry later\b/iu.test(message))
    return "The service cannot complete this request. Retrying will not change the result; see reasonCode, if present.";
  return message;
}

function reasonedPublicErrorMessage(code: BaseErrorCode, reasonCode?: unknown): string {
  const searchMessage = typeof reasonCode === "string" ? HEADLESS_SEARCH_MESSAGES.get(reasonCode) : undefined;
  if (searchMessage) return searchMessage;
  if (isObsidianConnectionReason(reasonCode)) return OBSIDIAN_CONNECTION_MESSAGES[reasonCode];
  if (reasonCode === "disk_full" || reasonCode === "disk_full_after_write") return DISK_FULL_MESSAGES[reasonCode];
  if (reasonCode === "operon_bridge_capability_unavailable")
    return "The installed Operon Bridge does not offer this operation. Ask the vault owner to update it or check its permissions.";
  if (reasonCode === "global_search_unreadable")
    return "None of the candidate notes could be read. Check vault availability and retry.";
  if (reasonCode === "global_search_timeout")
    return "The search timed out and no note was examined. Retry or narrow searchInPath or the query.";
  if (reasonCode === "semantic_index_unavailable")
    return "No usable Smart Connections index: SMART_ENV_DIR is not set, or its store (.smart-env) is missing, empty or unreadable. Let Smart Connections build its index in Obsidian, or set SMART_ENV_DIR, then retry. Use text search meanwhile.";
  if (reasonCode === "semantic_vectors_incompatible")
    return "All matching Smart Connections vectors were excluded by the compatibility checks. Use text search instead, or align the query encoder with the Smart Connections store.";
  if (reasonCode === "asset_file_host_not_allowed")
    return "The download URL that the host gave for this file is on a host this server does not accept (MCP_ASSET_CHATGPT_FILE_HOSTS). Nothing was planned or written, and retrying will not change it. Tell the vault owner the refusedHost so they can check it and add that exact host.";
  if (reasonCode === "asset_file_url_forbidden")
    return "The download URL that the host gave for this file is not a plain HTTPS URL on port 443. Nothing was planned or written.";
  if (reasonCode === "link_snapshot_capacity")
    return "The filesystem link inventory exceeds 50,000 notes or 8 MiB of paths. Reduce the indexed scope before retrying.";
  if (code === BaseErrorCode.SERVICE_UNAVAILABLE && reasonCode === "link_index_building")
    return "The filesystem link index is building. Retry once the build completes.";
  if (code === BaseErrorCode.SERVICE_UNAVAILABLE && reasonCode === "link_index_refresh_failed")
    return "The initial filesystem link index build failed. Refresh the filesystem cache to try again.";
  if (code === BaseErrorCode.SERVICE_UNAVAILABLE && reasonCode === "link_index_version_newer")
    return "The filesystem link index was written by a newer server version that shares this cache. Update or restart this server; it will not rewrite that index.";
  if (code === BaseErrorCode.SERVICE_UNAVAILABLE && reasonCode === "link_snapshot_corrupt")
    return "The filesystem link index contains an invalid reference. Rebuild it with a fresh filesystem cache database.";
  if (reasonCode === "hidden_path_write_refused")
    return "Direct write tools refuse hidden vault paths (a path segment starting with '.'). Retrying will not change the result.";
  if (reasonCode === "read_only_file")
    return "The vault owner protected this file: it can be read, but not changed, created, moved, renamed or deleted here. Nothing was written. Do not retry, and do not try another tool or path: if it must change, ask the vault owner.";
  if (reasonCode === "denied_folder")
    return "The vault owner closed one or more folders to AI access. This request targets such a folder, or cannot be answered without it. Do not look for another route.";
  if (reasonCode === "denied_folder_missing")
    return "A folder listed in OBSIDIAN_DENIED_FOLDERS was renamed, moved or deleted. Vault access stays closed until the owner corrects the setting and restarts the server, or restores the folder.";
  if (reasonCode === "denied_folders_tool_off")
    return "This tool is turned off because the vault owner closed one or more folders to AI access, and its answer cannot be separated from them.";
  if (reasonCode === "denied_folders_template_code")
    return "Nothing was written: the text, or the note, task or template it comes from, holds <%, the start of a Templater command. While the vault owner closes folders to AI access, tools do not write or copy code that a plugin of Obsidian could run on the closed notes.";
  if (reasonCode === "denied_folders_mismatch")
    return installedBySetup()
      ? "The list of folders closed to AI access changed after this session started. Nothing was sent to the vault. Ask the person to restart this AI application: its tools then answer again, with the new list."
      : "This client closes vault folders with OBSIDIAN_DENIED_FOLDERS, but the shared server does not close the same ones. Nothing was sent to it. The owner must give both the same setting, then restart the server.";
  if (reasonCode === "headless_publication_create_only")
    return "Headless publication only allows the configured Markdown note families in configured agent directories.";
  if (reasonCode === "headless_markdown_invalid_path")
    return "Headless publication requires a visible, vault-relative Markdown path.";
  if (reasonCode === "headless_create_target_exists")
    return "Headless creation requires an absent target. The existing note was preserved.";
  if (reasonCode === "headless_markdown_publish_path_forbidden")
    return "Headless publication requires a target inside OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES.";
  if (reasonCode === "headless_entry_changed")
    return "The vault file or directory changed during the initial read and retry. Retry when the filesystem is stable.";
  if (reasonCode === "headless_note_unsupported_encoding")
    return "Direct note reads require UTF-8 Markdown.";
  if (reasonCode === "headless_note_too_large")
    return "This note exceeds the 16 MiB limit for direct note reads.";
  if (reasonCode === "headless_base_file_too_large")
    return "This Base exceeds the 256 KiB limit for direct Base file reads.";
  if (reasonCode === "headless_note_hard_link")
    return "Direct reads refuse notes with multiple hard links.";
  if (reasonCode === "headless_note_case_ambiguous")
    return "Multiple notes match this case-insensitive vault path. Use the exact path.";
  if (reasonCode === "note_json_requires_obsidian")
    return "The JSON note format is not served without Obsidian yet. Read the note with format \"markdown\", or use Obsidian.";
  if (reasonCode === "frontmatter_requires_obsidian")
    return "The Markdown does not establish a matching frontmatter result. Use Obsidian Desktop to read its metadata cache.";
  if (reasonCode === "listing_requires_obsidian")
    return "Without Obsidian, a listing needs the folder path exactly as Obsidian Desktop indexes it (no surrounding spaces, dot segments or leading slash), and a scope without symbolic links, refused names, user exclusions or name collisions, within the read budget. Use Obsidian Desktop for this listing.";
  if (reasonCode === "base_query_requires_obsidian")
    return "This Base query cannot be served exactly without Obsidian. Use Obsidian for this selection.";
  if (reasonCode === "base_schema_requires_obsidian")
    return "Base schemas are only served by Obsidian's Bases Bridge. Open Obsidian Desktop with the live runtime and retry.";
  if (code === BaseErrorCode.VALIDATION_ERROR && reasonCode === "base_query_invalid_filter")
    return BASE_QUERY_FILTER_ERROR;
  if (code === BaseErrorCode.SERVICE_UNAVAILABLE && reasonCode === "base_query_filter_bridge_upgrade_required")
    return "Property-table filters require Bases Bridge 1.3.1 or later. Update the Bridge bundle and retry.";
  if (reasonCode === "base_order_locale_unavailable")
    return "Node.js ICU is missing an Obsidian Desktop locale required to verify row order.";
  if (reasonCode === "base_row_selection_requires_desktop")
    return code === BaseErrorCode.CONFLICT
      ? "The vault changed during selection. This is transient; retry the query."
      : "This Base selection requires the Obsidian Desktop engine.";
  if (code === BaseErrorCode.SERVICE_UNAVAILABLE && reasonCode === "base_query_row_disappeared")
    return "A selected Base row is no longer available. Run the query again.";
  if (code === BaseErrorCode.SERVICE_UNAVAILABLE && reasonCode === "base_query_selection_unavailable")
    return "Obsidian's Bases engine could not select the requested rows.";
  if (code === BaseErrorCode.NOT_FOUND && reasonCode === "base_view_not_found")
    return "The requested Base view was not found.";
  if (code === BaseErrorCode.VALIDATION_ERROR && reasonCode === "invalid_tool_arguments")
    return "Invalid tool arguments. See validationIssues for the field and reason.";
  if (code === BaseErrorCode.VALIDATION_ERROR && reasonCode === BASE_FORMULA_ENGINE_REFUSAL)
    return "Obsidian's Bases engine reports that this plan would add a formula error. Nothing was sealed or written. See formulaCheck for the engine messages, unknown functions and suggestions, then fix the formula using https://help.obsidian.md/bases/functions and https://help.obsidian.md/bases/syntax.";
  if (code === BaseErrorCode.VALIDATION_ERROR && reasonCode === "invalid_frontmatter")
    return "Le frontmatter doit être une table YAML valide sans clés dupliquées.";
  if (reasonCode === "date_preparation_unverified")
    return "La préparation des dates a pu ajouter des dates à la note ou en normaliser l'en-tête, sans vérification possible : les plans sur cette note sont bloqués par un verrou. Relisez la note et dites à la personne ce qui a changé, ou que vous ne pouvez pas le savoir si vous ne l'aviez pas lue avant. Attendez une minute, puis relancez le plan : le verrou se lève dès que cette préparation ne peut plus agir. Avec le profil operational ou full, obsidian_operation_close et datePreparationPaths le lèvent aussi.";
  if (reasonCode === "date_preparation_bridge_upgrade_required")
    return "La note n'a pas encore de date de création et le Bridge installé ne peut pas prouver celle que le gestionnaire de dates écrirait. Rien n'a été modifié et la note n'est pas verrouillée. Demandez au propriétaire du coffre de mettre à jour l'Atomic Write Bridge (0.9.2 ou plus), puis relancez le plan. Ne réessayez pas avant.";
  if (reasonCode === "date_preparation_would_remove_comments")
    return "La note n'a pas encore de date de création, et la faire dater par le plugin de dates supprimerait les commentaires de ses propriétés. Rien n'a été modifié. Demandez au propriétaire du coffre d'ajouter cette date dans Obsidian ou de déplacer ces commentaires dans le corps de la note, puis relancez le plan. Ne réessayez pas avant.";
  if (reasonCode === "date_preparation_would_change_values")
    return "La note n'a pas encore de date de création, et la faire dater par le plugin de dates changerait le texte d'une valeur de ses propriétés, comme 1.50 qui devient 1.5 ou 007 qui devient 7. Rien n'a été modifié. Demandez au propriétaire du coffre d'ajouter lui-même la date de création dans Obsidian, en mode source, puis relancez le plan : il nommera avant l'accord ce que le plugin de dates réécrira. Les guillemets transforment un nombre en texte : ne les conseillez que pour un code ou un numéro de téléphone, comme 007 ou 0612345678. Ne réessayez pas avant.";
  if (reasonCode === "headless_date_key_unsupported")
    return "Nothing was written. This note has a date property whose name is between quotes, or written in another unusual way, and without Obsidian this server cannot update that date. Remove the quotes around the name of that property with obsidian_note_replace_plan, keeping its value, then plan this change again; or make the change while Obsidian is open.";
  if (reasonCode === "create_dates_require_frontmatter")
    return "La note n'a pas été créée. Un plugin de dates est actif dans ce coffre et le contenu n'a aucune propriété : ajoutez au moins une propriété en tête de la note, puis relancez le plan.";
  if (reasonCode === "date_preparation_fdm_pending")
    return "Le gestionnaire de dates ou une autre préparation occupe encore la file ; rien n'a été modifié par cette préparation. Relancez le plan dans une trentaine de secondes.";
  if (reasonCode === "date_preparation_sync_arriving")
    return "Obsidian Sync vient d'apporter cette note, et le gestionnaire de dates n'y écrit rien pendant environ une minute. Rien n'a été modifié et la note n'est pas verrouillée. Relancez le plan à partir de l'heure indiquée dans retryAt (UTC). Si ce refus revient trois fois, arrêtez et dites à la personne qu'Obsidian Sync n'a pas fini d'apporter cette note.";
  if (reasonCode === "date_preparation_not_started")
    return "La préparation des dates n'a pas démarré ; rien n'a été modifié par cette préparation. Relisez la note puis relancez le plan.";
  if (reasonCode === "note_write_bridge_upgrade_required")
    return "Mettez à jour Atomic Write Bridge vers la version 0.10.1 ou plus récente avant de relancer le plan. Cette version vérifie les octets UTF-8 de la note, BOM compris.";
  if (reasonCode === "markdown_bom_base_projection_unsupported")
    return "Governed Base row patches do not support notes with a UTF-8 byte order mark.";
  if (reasonCode === "note_replace_base_changed")
    return "La note a changé depuis la lecture initiale. Relisez-la avec obsidian_read_note et reconstruisez le remplacement à partir du contenu et de l’empreinte renvoyés.";
  if (reasonCode === "note_replace_date_preparation_required")
    return "La note doit recevoir une date de création. Ouvrez-la et enregistrez-la dans Obsidian, attendez que le gestionnaire de dates ait terminé, puis relisez-la avec obsidian_read_note et reconstruisez le remplacement à partir du contenu et de l’empreinte renvoyés.";
  if (reasonCode === "note_replace_date_preparation_locked")
    return "Une préparation de date précédente reste verrouillée. Après une minute de calme, un plan obsidian_text_patch ou obsidian_frontmatter_patch sur cette note lève le verrou ; avec le profil operational ou full, obsidian_operation_close et datePreparationPaths le lèvent aussi. Après résolution, relisez la note avec obsidian_read_note avant de reconstruire le remplacement.";
  if (reasonCode === "effect_attempt_limit_reached")
    return "La limite de tentatives de cette opération est atteinte. Consultez son statut avant toute nouvelle action ; ne rejouez pas un effet incertain.";
  if (reasonCode === "atomic_bridge_version_unsupported")
    return "Les versions du Bridge et du MCP sont incompatibles. Alignez la paire sur le Bridge requis avant de réessayer.";
  if (reasonCode === "atomic_write_creation_property_missing")
    return "La date de création est absente ou sa préparation indisponible. Demandez au propriétaire du coffre de la faire ajouter par le gestionnaire de dates, puis relancez le plan.";
  if (reasonCode === "unsupported_date_property_configuration")
    return "Un plugin de dates actif utilise un réglage que ce serveur ne sait pas vérifier après une écriture. Demandez au propriétaire du coffre de revoir ce réglage (nom de propriété, format de date, fuseau, délai) ou de désactiver le plugin, puis relancez le plan. Ne réessayez pas avant.";
  if (reasonCode === "delete_note_has_backlinks")
    return "The note is linked from other notes. Inspect them with obsidian_note_links, then replan with acknowledgeBacklinks=true to delete it anyway; those links will become unresolved, they are not rewritten.";
  if (reasonCode === "delete_trash_preference_permanent")
    return "The vault's Deleted files preference is permanent deletion. This operation only moves a note to a trash and never deletes outright; ask the vault owner to change the preference.";
  if (reasonCode === "operon_recovery_blocked_by_path_scope")
    return "Operon recovery is disabled by policy while OPERON_MUTATION_ALLOWED_PATH_PREFIXES is set; this is a refusal, not an empty list, and retrying will not change it. Do not replay the original mutation or relax the allowlist. Keep any known recoveryRef, inspect the affected task with authorized reads, and ask the vault owner to review it.";
  if (isOperonRefusalCode(reasonCode)) return OPERON_REFUSAL_MESSAGES[reasonCode];
  if (isApplyConfirmationRefusalCode(reasonCode)) return APPLY_CONFIRMATION_REFUSAL_MESSAGES[reasonCode];
  if (code === BaseErrorCode.VALIDATION_ERROR && isTextPatchRefusalCode(reasonCode))
    return TEXT_PATCH_REFUSAL_MESSAGES[reasonCode];
  if (isBaseRefusalCode(reasonCode)) return BASE_REFUSAL_MESSAGES[reasonCode];
  if (typeof reasonCode === "string" && NATIVE_MOVE_PUBLIC_REASON_CODES.includes(reasonCode))
    return "The note move was refused. See reasonCode and hint.";
  if (isWriteSwitchRefusalCode(reasonCode)) return writeSwitchMessage(reasonCode);
  if (reasonCode === "write_mode_readonly" || reasonCode === "write_requires_full_mode") return serverWriteModeMessage(reasonCode);
  if (code === BaseErrorCode.VALIDATION_ERROR && isNoteNameReasonCode(reasonCode))
    return "The note path is not a valid name on every platform and in Obsidian. See hint and suggestedPath.";
  switch (code) {
    case BaseErrorCode.UNAUTHORIZED:
      return "Authentication is required for this request.";
    case BaseErrorCode.FORBIDDEN:
      return "This request is not authorized.";
    case BaseErrorCode.NOT_FOUND:
      return "The requested resource was not found.";
    case BaseErrorCode.CONFLICT:
      return "The request conflicts with the current resource state.";
    case BaseErrorCode.VALIDATION_ERROR:
    case BaseErrorCode.PARSING_ERROR:
      return "The request could not be validated.";
    case BaseErrorCode.RATE_LIMITED:
      return "The request is rate limited. Retry later.";
    case BaseErrorCode.TIMEOUT:
      return "The request timed out. Its final state may require verification.";
    case BaseErrorCode.SERVICE_UNAVAILABLE:
      return "The service is temporarily unavailable. Retry later.";
    case BaseErrorCode.CONFIGURATION_ERROR:
      return "The service configuration is invalid.";
    case BaseErrorCode.UNKNOWN_ERROR:
    case BaseErrorCode.INTERNAL_ERROR:
    default:
      return "The request could not be completed. Use the request id to inspect server diagnostics.";
  }
}

interface CallerStringCollection {
  strings: Set<string>;
  incomplete: boolean;
}

const MAX_CALLER_STRING_DEPTH = 8;
const MAX_CALLER_STRING_NODES = 512;
const MAX_CALLER_STRINGS = 256;
const MAX_CALLER_STRING_LENGTH = 4096;

function addCallerString(
  value: string,
  collection: CallerStringCollection,
): void {
  if (
    value.length > MAX_CALLER_STRING_LENGTH ||
    collection.strings.size >= MAX_CALLER_STRINGS
  ) {
    collection.incomplete = true;
    return;
  }
  if (value.length > 0) collection.strings.add(value);
}

function collectCallerStrings(
  value: unknown,
  collection: CallerStringCollection,
  seen = new WeakSet<object>(),
  depth = 0,
  state = { nodes: 0 },
): void {
  if (typeof value === "string") {
    addCallerString(value, collection);
    return;
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;
  if (
    depth >= MAX_CALLER_STRING_DEPTH ||
    state.nodes >= MAX_CALLER_STRING_NODES
  ) {
    collection.incomplete = true;
    return;
  }
  seen.add(value);
  state.nodes += 1;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    // Enumeration can execute Proxy traps. If it is not observable safely, do
    // not permit any caller-derived strings through the allowlist later.
    collection.incomplete = true;
    return;
  }
  for (const key of keys) {
    addCallerString(key, collection);
    if (collection.incomplete) return;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      collection.incomplete = true;
      return;
    }
    if (!descriptor || !("value" in descriptor)) {
      collection.incomplete = true;
      return;
    }
    collectCallerStrings(descriptor.value, collection, seen, depth + 1, state);
    if (collection.incomplete) return;
  }
}

function isCallerDerivedString(
  value: string,
  callerStrings: CallerStringCollection,
): boolean {
  if (callerStrings.incomplete) return true;
  for (const callerValue of callerStrings.strings) {
    if (value === callerValue) return true;
    // Long caller values can be reflected inside a structured reference. Short
    // field names (for example `id`) are too collision-prone to use as
    // substring redactors once the destination value has passed a strict
    // generated-reference or finite-catalog validator.
    if (callerValue.length >= 12 && value.includes(callerValue)) return true;
  }
  return false;
}

type ErrorCategory =
  | "mcp"
  | "syntax"
  | "type"
  | "reference"
  | "range"
  | "uri"
  | "eval"
  | "error"
  | "non_error";

function errorCategory(error: unknown): ErrorCategory {
  if (isMcpError(error)) return "mcp";
  if (safelyInstanceOf(error, SyntaxError)) return "syntax";
  if (safelyInstanceOf(error, TypeError)) return "type";
  if (safelyInstanceOf(error, ReferenceError)) return "reference";
  if (safelyInstanceOf(error, RangeError)) return "range";
  if (safelyInstanceOf(error, URIError)) return "uri";
  if (safelyInstanceOf(error, EvalError)) return "eval";
  if (isNativeError(error)) return "error";
  return "non_error";
}

/**
 * Creates a "safe" RegExp for testing error messages.
 * Ensures case-insensitivity and removes the global flag.
 * @param pattern - The string or RegExp pattern.
 * @returns A new RegExp instance.
 * @private
 */
function createSafeRegex(pattern: string | RegExp): RegExp {
  if (safelyInstanceOf(pattern, RegExp)) {
    try {
      const flagsGetter = Object.getOwnPropertyDescriptor(
        RegExp.prototype,
        "flags",
      )?.get;
      const sourceGetter = Object.getOwnPropertyDescriptor(
        RegExp.prototype,
        "source",
      )?.get;
      const source = sourceGetter?.call(pattern);
      let flags = flagsGetter?.call(pattern)?.replace("g", "");
      if (typeof source !== "string" || typeof flags !== "string") {
        return /$a/u;
      }
      if (!flags.includes("i")) {
        flags += "i";
      }
      return new RegExp(source, flags);
    } catch {
      return /$a/u;
    }
  }
  return new RegExp(typeof pattern === "string" ? pattern : "", "i");
}

/**
 * Retrieves a descriptive name for an error object or value.
 * @param error - The error object or value.
 * @returns A string representing the error's name or type.
 * @private
 */
function getErrorName(error: unknown): string {
  if (isMcpError(error)) return "McpError";
  if (safelyInstanceOf(error, SyntaxError)) return "SyntaxError";
  if (safelyInstanceOf(error, TypeError)) return "TypeError";
  if (safelyInstanceOf(error, ReferenceError)) return "ReferenceError";
  if (safelyInstanceOf(error, RangeError)) return "RangeError";
  if (safelyInstanceOf(error, URIError)) return "URIError";
  if (safelyInstanceOf(error, EvalError)) return "EvalError";
  if (isNativeError(error)) return "Error";
  if (error === null) {
    return "NullValueEncountered";
  }
  if (error === undefined) {
    return "UndefinedValueEncountered";
  }
  return typeof error === "object" ? "ObjectEncountered" : "UnknownError";
}

/**
 * Extracts a message string from an error object or value.
 * @param error - The error object or value.
 * @returns The error message string.
 * @private
 */
function getErrorMessage(error: unknown): string {
  if (isNativeError(error)) {
    const message = readOwnDataProperty(error, "message");
    return typeof message === "string" ? message : "Error encountered";
  }
  if (error === null) {
    return "Null value encountered as error";
  }
  if (error === undefined) {
    return "Undefined value encountered as error";
  }
  // Never coerce arbitrary thrown values. Proxy `toString`, `toJSON`, name,
  // constructor and message hooks are all executable caller-controlled code.
  return typeof error === "string" ? error : "Non-Error value encountered";
}

/**
 * A utility class providing static methods for comprehensive error handling.
 */
export class ErrorHandler {
  /**
   * Determines an appropriate `BaseErrorCode` for a given error.
   * Checks `McpError` instances, `ERROR_TYPE_MAPPINGS`, and `COMMON_ERROR_PATTERNS`.
   * Defaults to `BaseErrorCode.INTERNAL_ERROR`.
   * @param error - The error instance or value to classify.
   * @returns The determined error code.
   */
  public static determineErrorCode(error: unknown): BaseErrorCode {
    const mcpCode = safeMcpErrorCode(error);
    if (mcpCode) return mcpCode;

    const errorName = getErrorName(error);
    const errorMessage = getErrorMessage(error);

    if (errorName in ERROR_TYPE_MAPPINGS) {
      return ERROR_TYPE_MAPPINGS[errorName as keyof typeof ERROR_TYPE_MAPPINGS];
    }

    for (const mapping of COMMON_ERROR_PATTERNS) {
      const regex = createSafeRegex(mapping.pattern);
      if (regex.test(errorMessage) || regex.test(errorName)) {
        return mapping.errorCode;
      }
    }
    return BaseErrorCode.INTERNAL_ERROR;
  }

  /**
   * Handles an error with consistent logging and optional transformation.
   * Sanitizes input, determines error code, logs details, and can rethrow.
   * @param error - The error instance or value that occurred.
   * @param options - Configuration for handling the error.
   * @returns The handled (and potentially transformed) error instance.
   */
  public static handleError(
    error: unknown,
    options: ErrorHandlerOptions,
  ): Error {
    const {
      context = {},
      operation,
      input,
      rethrow = false,
      errorCode: explicitErrorCode,
      includeStack = false,
      critical = false,
      errorMapper,
      serverRequestId,
    } = options;

    const initialErrorCode =
      safeMcpErrorCode(error) ||
      explicitErrorCode ||
      ErrorHandler.determineErrorCode(error);
    const callerStrings: CallerStringCollection = {
      strings: new Set<string>(),
      incomplete: false,
    };
    collectCallerStrings(input, callerStrings);
    let sanitizedInput: unknown;
    try {
      sanitizedInput =
        input !== undefined ? sanitizeInputForLogging(input) : undefined;
    } catch {
      // A hostile caller payload must not prevent the public error boundary
      // from returning its correlation id.
      sanitizedInput = { kind: "uninspectable", valueRedacted: true };
    }
    const contextMetadata = safeDiagnosticFields(
      context,
      SAFE_CONTEXT_FIELDS,
      callerStrings,
    );
    const originalDetails = safeMcpErrorDetails(error);
    const errorDetailsMetadata = originalDetails
      ? safeDiagnosticFields(
          originalDetails,
          SAFE_ERROR_DETAIL_FIELDS,
          callerStrings,
        )
      : {};
    const originalErrorCategory = errorCategory(error);
    // Mappers receive the original error so their existing classification contract
    // stays intact. Their result is treated strictly as an untrusted hint and is
    // canonicalized below before it can cross the public boundary.
    let loggedErrorCode = initialErrorCode;
    let mappedDetailsMetadata: Record<string, SafeDetailValue> = {};
    if (errorMapper) {
      try {
        const mapped = errorMapper(error);
        const mappedMcpCode = safeMcpErrorCode(mapped);
        if (mappedMcpCode) {
          loggedErrorCode = mappedMcpCode;
          const mappedDetails = safeMcpErrorDetails(mapped);
          mappedDetailsMetadata = mappedDetails
            ? safeDiagnosticFields(
                mappedDetails,
                SAFE_ERROR_DETAIL_FIELDS,
                callerStrings,
              )
            : {};
        } else if (isNativeError(mapped)) {
          loggedErrorCode = ErrorHandler.determineErrorCode(mapped);
        }
      } catch {
        // A diagnostics mapper is never allowed to replace the original failure.
      }
    }

    const logRequestId =
      typeof serverRequestId === "string" && UUID.test(serverRequestId)
        ? serverRequestId
        : typeof contextMetadata.requestId === "string"
          ? contextMetadata.requestId
          : generateUUID(); // Generate if not provided in context

    const logTimestamp =
      typeof contextMetadata.timestamp === "string"
        ? contextMetadata.timestamp
        : new Date().toISOString(); // Generate if not provided

    const finalError = new McpError(
      loggedErrorCode,
      publicErrorMessage(
        loggedErrorCode,
        errorDetailsMetadata.reasonCode,
        mappedDetailsMetadata.retryable ?? errorDetailsMetadata.retryable,
      ),
      {
        ...contextMetadata,
        ...errorDetailsMetadata,
        ...mappedDetailsMetadata,
        // Always expose the same safe UUID used by the log entry so clients
        // can correlate a failure without receiving backend diagnostics.
        requestId: logRequestId,
      },
    );

    // Prepare log payload, ensuring RequestContext properties are at the top level for logger
    const logPayload: Record<string, unknown> = {
      requestId: logRequestId,
      timestamp: logTimestamp,
      operation,
      input: sanitizedInput,
      critical,
      errorCode: loggedErrorCode,
      // Never log Error.name directly: userland errors can assign it arbitrary
      // caller-derived text. The category is a closed, stable taxonomy.
      originalErrorType: originalErrorCategory,
      finalErrorType: "mcp",
      // Context is allowlisted because some handlers place raw params in it.
      ...Object.fromEntries(
        Object.entries(contextMetadata).filter(
          ([key]) => key !== "requestId" && key !== "timestamp",
        ),
      ),
    };

    // Caller-derived suggestions go to the caller only, never to the log sink.
    logPayload.errorDetails = Object.fromEntries(
      Object.entries(finalError.details ?? {}).filter(
        ([key]) => !CALLER_DERIVED_PUBLIC_FIELDS.has(key),
      ),
    );

    if (includeStack) logPayload.stackAvailable = true;

    // Log using the logger, casting logPayload to RequestContext for compatibility
    // The logger's `error` method expects a RequestContext as its second or third argument.
    logger.error(
      `Error in ${operation}: ${finalError.message}`,
      logPayload as RequestContext,
    );

    if (rethrow) {
      throw finalError;
    }
    return finalError;
  }

  /**
   * Maps an error to a specific error type `T` based on `ErrorMapping` rules.
   * Returns original/default error if no mapping matches.
   * @template T The target error type, extending `Error`.
   * @param error - The error instance or value to map.
   * @param mappings - An array of mapping rules to apply.
   * @param defaultFactory - Optional factory for a default error if no mapping matches.
   * @returns The mapped error of type `T`, or the original/defaulted error.
   */
  public static mapError<T extends Error>(
    error: unknown,
    mappings: ReadonlyArray<ErrorMapping<T>>,
    defaultFactory?: (error: unknown, context?: Record<string, unknown>) => T,
  ): T | Error {
    const errorMessage = getErrorMessage(error);
    const errorName = getErrorName(error);

    for (const mapping of mappings) {
      const regex = createSafeRegex(mapping.pattern);
      if (regex.test(errorMessage) || regex.test(errorName)) {
        return mapping.factory(error, mapping.additionalContext);
      }
    }

    if (defaultFactory) {
      return defaultFactory(error);
    }
    // Ensure a proper Error object is returned
    return isNativeError(error)
      ? error
      : new Error("Unhandled non-Error value");
  }

  /**
   * Formats an error into a consistent object structure for API responses or structured logging.
   * @param error - The error instance or value to format.
   * @returns A structured representation of the error.
   */
  public static formatError(error: unknown): Record<string, unknown> {
    const mcpCode = safeMcpErrorCode(error);
    if (mcpCode) {
      const details = safeMcpErrorDetails(error);
      return {
        code: mcpCode,
        message: publicErrorMessage(
          mcpCode,
          details ? readOwnDataProperty(details, "reasonCode") : undefined,
          details ? readOwnDataProperty(details, "retryable") : undefined,
        ),
        details: details
          ? safeDiagnosticFields(details, SAFE_ERROR_DETAIL_FIELDS)
          : {},
      };
    }

    if (isNativeError(error)) {
      const code = ErrorHandler.determineErrorCode(error);
      return {
        code,
        message: publicErrorMessage(code),
        details: { errorCategory: errorCategory(error) },
      };
    }

    // Handle non-Error types
    return {
      code: BaseErrorCode.UNKNOWN_ERROR,
      message: publicErrorMessage(BaseErrorCode.UNKNOWN_ERROR),
      details: { errorCategory: errorCategory(error) },
    };
  }

  /**
   * Safely executes a function (sync or async) and handles errors using `ErrorHandler.handleError`.
   * The error is always rethrown by default by `handleError` when `rethrow` is true.
   * @template T The expected return type of the function `fn`.
   * @param fn - The function to execute.
   * @param options - Error handling options (excluding `rethrow`, as it's forced to true).
   * @returns A promise resolving with the result of `fn` if successful.
   * @throws {McpError | Error} The error processed by `ErrorHandler.handleError`.
   * @example
   * ```typescript
   * async function fetchData(userId: string, context: RequestContext) {
   *   return ErrorHandler.tryCatch(
   *     async () => {
   *       const response = await fetch(`/api/users/${userId}`);
   *       if (!response.ok) throw new Error(`Failed to fetch user: ${response.status}`);
   *       return response.json();
   *     },
   *     { operation: 'fetchUserData', context, input: { userId } } // rethrow is implicitly true
   *   );
   * }
   * ```
   */
  public static async tryCatch<T>(
    fn: () => Promise<T> | T,
    options: Omit<ErrorHandlerOptions, "rethrow">, // Omit rethrow from options type
  ): Promise<T> {
    try {
      // Await the promise if fn returns one, otherwise resolve directly.
      const result = fn();
      return await Promise.resolve(result);
    } catch (error) {
      // ErrorHandler.handleError will return the error to be thrown.
      // rethrow is true by default when calling handleError this way.
      throw ErrorHandler.handleError(error, { ...options, rethrow: true });
    }
  }
}

/**
 * The shared MCP-tool failure boundary. Tools pass their validated parameters
 * here exactly once: diagnostics retain only safe structural metadata while the
 * client receives a stable code/message/details envelope with no stack or raw
 * request payload.
 */
export function publicMcpToolErrorPayload(
  error: unknown,
  options: {
    operation: string;
    toolName: string;
    params: unknown;
    /** Server-owned HTTP correlation UUID, when this tool callback originated
     * from Streamable HTTP. */
    requestId?: string;
  },
) {
  const requestId = options.requestId ?? activeRequestCorrelationId();
  const handled = ErrorHandler.handleError(error, {
    operation: options.operation,
    input: options.params,
    context: {
      toolName: options.toolName,
      ...(requestId ? { requestId } : {}),
    },
    serverRequestId: requestId,
    includeStack: false,
  });
  const mcpError = isMcpError(handled)
    ? handled
    : new McpError(
        BaseErrorCode.INTERNAL_ERROR,
        publicErrorMessage(BaseErrorCode.INTERNAL_ERROR),
        {},
      );
  const code = safeMcpErrorCode(mcpError) ?? BaseErrorCode.INTERNAL_ERROR;
  const details = safeMcpErrorDetails(mcpError) ?? {};
  const publicDetails = safeDiagnosticFields(details, SAFE_ERROR_DETAIL_FIELDS);
  const reasonCode = publicDetails.reasonCode;
  const indexFreshness = code !== BaseErrorCode.SERVICE_UNAVAILABLE ? undefined
    : reasonCode === "link_index_building" ? { status: "building", relativeTo: "filesystem_cache" }
    : reasonCode === "link_index_refresh_failed" ? { status: "unavailable" } : undefined;
  // From the public reason only: a masked one must not show through the guidance.
  const guidance = refusalGuidance({
    code,
    toolName: options.toolName,
    reasonCode,
    dryRun: readOwnDataProperty(options.params, "dryRun") === true,
    retryable: publicDetails.retryable,
    mutationMayHaveApplied: publicDetails.mutationMayHaveApplied,
  });
  const instead = reasonCode === "denied_folders_tool_off" ? ` ${insteadOfTool(options.toolName)}` : "";
  const text = publicErrorMessage(code, reasonCode, publicDetails.retryable);
  const message = (guidance.nextAction === "retry" ? text : text.replace(/\bRetry later\./u, "Follow nextAction.")) + instead;
  return {
    ok: false,
    requestId:
      typeof publicDetails.requestId === "string"
        ? publicDetails.requestId
        : undefined,
    error: {
      code,
      // The fixed texts speak of a refusal before any write: this one came after a possible change.
      message: guidance.mutationMayHaveApplied
        ? message.replaceAll("Nothing was changed.", "The file may already have changed: read it again first.") : message,
      details: { ...publicDetails, ...(indexFreshness && { indexFreshness }), ...guidance },
    },
  };
}
