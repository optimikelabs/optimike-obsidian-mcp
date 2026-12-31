import { withinPublicationDirectories, PUBLICATION_SCOPE, PUBLICATION_SCOPE_MESSAGE } from "./headlessPublicationScope.js";
import { resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { assertNotReadOnlyFile } from "../readOnlyFiles.js";
import { getWritePolicyStatus } from "../writePolicy.js";

export const HEADLESS_MARKDOWN_FAMILIES = ["note-replace", "text-patch", "frontmatter-patch", "note-create"] as const;
export type HeadlessMarkdownFamily = typeof HEADLESS_MARKDOWN_FAMILIES[number];
/** The families that change an existing note. A targeted patch is sealed as the complete next note, so all three are
 * published by one path: the same worker, exchange, save journal, Sync check, vault authorization and recovery. */
export type HeadlessReplacementFamily = Exclude<HeadlessMarkdownFamily, "note-create">;
export function isHeadlessReplacement(family: HeadlessMarkdownFamily | undefined): family is HeadlessReplacementFamily {
  return family !== undefined && family !== "note-create";
}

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

/** The filesystem may publish new notes in agent directories. A change of an existing note (note-replace, text-patch,
 * frontmatter-patch) is published only when its own family is named in OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES (off
 * by default); its worker then refuses before any effect without the Linux exchange or the save journal. */
export function configuredHeadlessMarkdownPublications(): HeadlessMarkdownFamily[] {
  return configuredHeadlessMarkdownPlans().filter(family => config.headlessMarkdownApplyFamilies.includes(family));
}

/** The published families that change an existing note. */
export function publishedHeadlessReplacements(): HeadlessReplacementFamily[] {
  return configuredHeadlessMarkdownPublications().filter(isHeadlessReplacement);
}

/** A sealed plan can be published when its family is. A body patch composed with frontmatter edits needs both patch
 * families; no other family composes frontmatter edits. */
export function headlessMarkdownPublishable(seal: { family: HeadlessMarkdownFamily; composedFrontmatter: boolean } | undefined) {
  const published = configuredHeadlessMarkdownPublications();
  return Boolean(seal && published.includes(seal.family)
    && (!seal.composedFrontmatter || (seal.family === "text-patch" && published.includes("frontmatter-patch"))));
}

/** A patch sealed before patches were published (4.1.0 and earlier) binds the dates of its preview: it is never
 * published, and must be planned again. A complete replacement sealed then stays publishable, as it always was. */
export function headlessPatchOutdated(seal: { family: HeadlessMarkdownFamily; undatedSha256?: string } | undefined) {
  return isHeadlessReplacement(seal?.family) && seal!.family !== "note-replace" && seal!.undatedSha256 === undefined;
}

export async function headlessMarkdownPolicy(family: HeadlessMarkdownFamily, target: string) {
  assertNotReadOnlyFile(target);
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
