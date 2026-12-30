import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { RequestContext } from "../utils/index.js";

export type WriteOperation =
  | "asset_import_plan"
  | "asset_import_apply"
  | "obsidian_delete_note"
  | "obsidian_move_note"
  | "obsidian_note_move_plan"
  | "obsidian_note_move_apply"
  | "obsidian_note_delete_plan"
  | "obsidian_note_delete_apply"
  | "obsidian_note_create_plan"
  | "obsidian_note_create_apply"
  | "bases_create_plan"
  | "bases_create_apply"
  | "obsidian_canvas_create_plan"
  | "obsidian_canvas_create_apply"
  | "obsidian_operation_close"
  | "obsidian_admin_filesystem"
  | "obsidian_manage_canvas"
  | "obsidian_update_note"
  | "obsidian_search_replace"
  | "obsidian_manage_frontmatter"
  | "obsidian_batch_frontmatter"
  | "obsidian_manage_tags"
  | "obsidian_note_replace_plan"
  | "obsidian_note_replace_apply"
  | "obsidian_note_replace_recover"
  | "obsidian_text_patch_plan"
  | "obsidian_text_patch_apply"
  | "obsidian_text_patch_recover"
  | "obsidian_frontmatter_patch_plan"
  | "obsidian_frontmatter_patch_apply"
  | "obsidian_frontmatter_patch_recover"
  | "bases_rows_patch_plan"
  | "bases_rows_patch_apply"
  | "bases_formula_patch_plan"
  | "bases_formula_patch_apply"
  | "bases_formula_patch_recover"
  | "bases_config_patch_plan"
  | "bases_config_patch_apply"
  | "bases_config_patch_recover"
  | "obsidian_canvas_patch_plan"
  | "obsidian_canvas_patch_apply"
  | "obsidian_canvas_patch_recover"
  | "bases_create"
  | "bases_upsert_config"
  | "bases_upsert_rows"
  | "operon_adopt_task"
  | "operon_create_periodic_task"
  | "operon_update_periodic_scheduling"
  | "operon_create_task"
  | "operon_update_task"
  | "operon_set_pinned"
  | "operon_update_tasks"
  | "operon_transition_task"
  | "operon_convert_task"
  | "operon_relocate_task"
  | "operon_set_relationships"
  | "operon_update_recurrence"
  | "operon_recover_mutation"
  | "external_move_apply"
  | "external_move_rollback";

type GuardCheck = {
  operation: WriteOperation;
  action: string;
  target?: string;
  destructive?: boolean;
  targetType?: string;
  contentLength?: number;
  batchCount?: number;
  frontmatterKeys?: string[];
  allowInReadonly?: boolean;
  allowInGuarded?: boolean;
  guardedReason?: string;
  context?: RequestContext;
};

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

function protectedKeyMatches(keys: string[] | undefined): string[] {
  if (!keys?.length) return [];
  const protectedKeys = new Set(
    config.mcpProtectedFrontmatterKeys.map((key) => normalizeKey(key)),
  );
  return keys.filter((key) => protectedKeys.has(normalizeKey(key)));
}

function reject(check: GuardCheck, reasonCode: string, reason: string): never {
  throw new McpError(
    BaseErrorCode.FORBIDDEN,
    `${check.operation} blocked by MCP_WRITE_MODE=${config.mcpWriteMode}: ${reason}`,
    {
      ...(check.context ?? {}),
      writeMode: config.mcpWriteMode,
      operation: check.operation,
      action: check.action,
      target: check.target,
      reasonCode,
    },
  );
}

export function assertWriteAllowed(check: GuardCheck): void {
  const blockedKeys = protectedKeyMatches(check.frontmatterKeys);
  if (blockedKeys.length > 0) {
    reject(
      check,
      "write_protected_frontmatter_key",
      `protected frontmatter keys cannot be modified: ${blockedKeys.join(", ")}`,
    );
  }
  if (config.mcpWriteMode === "full") {
    return;
  }

  if (config.mcpWriteMode === "readonly") {
    if (check.allowInReadonly) return;
    reject(check, "write_mode_readonly", "server is running in read-only mode");
  }

  if (check.allowInGuarded) {
    return;
  }

  if (check.destructive) {
    reject(check, "write_requires_full_mode", "destructive operations require MCP_WRITE_MODE=full");
  }

  if (check.targetType && check.targetType !== "filePath") {
    reject(
      check,
      "write_requires_file_path",
      "guarded mode requires an explicit vault-relative filePath target",
    );
  }

  if (
    typeof check.contentLength === "number" &&
    check.contentLength > config.mcpGuardedMaxWriteChars
  ) {
    reject(
      check,
      "write_content_too_large",
      `write content is ${check.contentLength} characters, above MCP_GUARDED_MAX_WRITE_CHARS=${config.mcpGuardedMaxWriteChars}`,
    );
  }

  if (
    typeof check.batchCount === "number" &&
    check.batchCount > config.mcpGuardedMaxBatchOperations
  ) {
    reject(
      check,
      "write_batch_too_large",
      `batch contains ${check.batchCount} operations, above MCP_GUARDED_MAX_BATCH_OPERATIONS=${config.mcpGuardedMaxBatchOperations}`,
    );
  }

  if (check.guardedReason) {
    reject(check, "write_requires_full_mode", check.guardedReason);
  }
}

export function getWritePolicyStatus(): Record<string, unknown> {
  return {
    mode: config.mcpWriteMode,
    guardedMaxWriteChars: config.mcpGuardedMaxWriteChars,
    guardedMaxBatchOperations: config.mcpGuardedMaxBatchOperations,
    protectedFrontmatterKeys: config.mcpProtectedFrontmatterKeys,
  };
}
