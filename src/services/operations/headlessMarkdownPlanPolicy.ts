import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { getWritePolicyStatus } from "../writePolicy.js";

export const HEADLESS_MARKDOWN_FAMILIES = ["note-replace", "text-patch", "frontmatter-patch", "note-create"] as const;
export type HeadlessMarkdownFamily = typeof HEADLESS_MARKDOWN_FAMILIES[number];

export function configuredHeadlessMarkdownPlans() {
  if (config.obsidianRuntimeMode !== "headless-filesystem" || config.mcpWriteMode !== "guarded"
      || !config.obsidianVaultPath || !config.headlessMarkdownPlanAllowedPaths.length) return [];
  return HEADLESS_MARKDOWN_FAMILIES.filter(family => config.headlessMarkdownPlanFamilies.includes(family));
}

export function headlessMarkdownPolicy(family: HeadlessMarkdownFamily, target: string) {
  try { nativeNotePath(target); } catch {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "A visible vault-relative Markdown path is required.");
  }
  const paths = config.headlessMarkdownPlanAllowedPaths;
  if (!configuredHeadlessMarkdownPlans().includes(family)
      || !paths.some(prefix => target === prefix || target.startsWith(prefix + "/"))) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The headless Markdown plan is not allowed for this family and path.",
      { reasonCode: "headless_markdown_plan_forbidden" });
  }
  return { family, paths, write: getWritePolicyStatus(), syncMaxAge: config.upstreamSyncWriteMaxAgeSeconds };
}
