import { withinPublicationDirectories, PUBLICATION_SCOPE, PUBLICATION_SCOPE_MESSAGE } from "./headlessPublicationScope.js";
import { resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { getWritePolicyStatus } from "../writePolicy.js";

export const HEADLESS_MARKDOWN_FAMILIES = ["note-replace", "text-patch", "frontmatter-patch", "note-create"] as const;
export type HeadlessMarkdownFamily = typeof HEADLESS_MARKDOWN_FAMILIES[number];

/** Requesting a publication session closes the other write routes even when
 * a missing plan opt-in or an empty directory grant prevents creation. */
export function headlessPublicationSession(): boolean {
  return config.obsidianRuntimeMode === "headless-filesystem" && config.headlessMarkdownApplyFamilies.some(Boolean);
}

export function configuredHeadlessMarkdownPlans() {
  if (config.obsidianRuntimeMode !== "headless-filesystem" || config.mcpWriteMode !== "guarded"
      || !config.obsidianVaultPath || !config.headlessMarkdownPlanAllowedPaths.length) return [];
  return HEADLESS_MARKDOWN_FAMILIES.filter(family => config.headlessMarkdownPlanFamilies.includes(family));
}

/** The filesystem may publish new notes in agent directories. A complete replacement of an existing note
 * (note-replace) is published only when it is named in OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES (off by
 * default); its worker then refuses before any effect without the Linux exchange or the save journal.
 * Patches (text-patch, frontmatter-patch) can still be planned, but publication needs the Desktop backend. */
export function configuredHeadlessMarkdownPublications(): HeadlessMarkdownFamily[] {
  return configuredHeadlessMarkdownPlans().filter(family => (family === "note-create" || family === "note-replace")
    && config.headlessMarkdownApplyFamilies.includes(family));
}

/** Only a sealed creation or complete replacement, without composed frontmatter edits, can be published. */
export function headlessMarkdownPublishable(seal: { family: HeadlessMarkdownFamily; composedFrontmatter: boolean } | undefined) {
  return Boolean(seal && (seal.family === "note-create" || seal.family === "note-replace") && !seal.composedFrontmatter
    && configuredHeadlessMarkdownPublications().includes(seal.family));
}

export async function headlessMarkdownPolicy(family: HeadlessMarkdownFamily, target: string) {
  try { nativeNotePath(target); } catch {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "A visible vault-relative Markdown path is required.",
      { reasonCode: "headless_markdown_invalid_path" });
  }
  const paths = config.headlessMarkdownPlanAllowedPaths;
  let planAllowed = paths.some(prefix => target === prefix || target.startsWith(prefix + "/"));
  if (configuredHeadlessMarkdownPublications().includes(family)) {
    const root = config.obsidianVaultPath!;
    const index = target.lastIndexOf("/");
    const prefixes = config.headlessMarkdownApplyAllowedPathPrefixes;
    if (index < 0 || !prefixes.length) throw new McpError(BaseErrorCode.FORBIDDEN, PUBLICATION_SCOPE_MESSAGE, { reasonCode: PUBLICATION_SCOPE });
    let parent;
    try { parent = await resolveUniqueVaultDiskPath(root, target.slice(0, index), { directoryAliases: true }); }
    catch (error) {
      if (error instanceof McpError && error.details?.reasonCode) throw error;
      throw new McpError(BaseErrorCode.FORBIDDEN, PUBLICATION_SCOPE_MESSAGE, { reasonCode: PUBLICATION_SCOPE });
    }
    if (!await withinPublicationDirectories(root, parent, prefixes)) {
      throw new McpError(BaseErrorCode.FORBIDDEN, PUBLICATION_SCOPE_MESSAGE, { reasonCode: PUBLICATION_SCOPE });
    }
    planAllowed ||= await withinPublicationDirectories(root, parent, paths);
  }
  if (!configuredHeadlessMarkdownPlans().includes(family) || !planAllowed) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The headless Markdown plan is not allowed for this family and path.",
      { reasonCode: "headless_markdown_plan_forbidden" });
  }
  return { family, paths, write: getWritePolicyStatus(), syncMaxAge: config.upstreamSyncWriteMaxAgeSeconds };
}
