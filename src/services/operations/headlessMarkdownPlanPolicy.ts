import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { nativeFilesystemExchange } from "./filesystemAtomicExchange.js";
import { getWritePolicyStatus } from "../writePolicy.js";

export const HEADLESS_MARKDOWN_FAMILIES = ["note-replace", "text-patch", "frontmatter-patch", "note-create"] as const;
export type HeadlessMarkdownFamily = typeof HEADLESS_MARKDOWN_FAMILIES[number];

/** The governed inverse of headless publications, a surface family of its own. */
export const HEADLESS_REVERT_FAMILY = "operation-revert";
export type HeadlessSurfaceFamily = HeadlessMarkdownFamily | typeof HEADLESS_REVERT_FAMILY;

function planFamilies() {
  if (config.obsidianRuntimeMode !== "headless-filesystem" || config.mcpWriteMode !== "guarded"
      || !config.obsidianVaultPath || !config.headlessMarkdownPlanAllowedPaths.length) return [];
  return HEADLESS_MARKDOWN_FAMILIES.filter(family => config.headlessMarkdownPlanFamilies.includes(family));
}

function publicationFamilies(): HeadlessMarkdownFamily[] {
  return planFamilies().filter(family => config.headlessMarkdownApplyFamilies.includes(family)
    && (family === "note-create" || nativeFilesystemExchange() !== undefined));
}

/** Revert is a fourth opt-in over publishing families. */
export function headlessMarkdownRevertEnabled() {
  return config.headlessMarkdownRevert && publicationFamilies().length > 0;
}

const withRevert = <T extends string>(families: T[], enabled: boolean): (T | typeof HEADLESS_REVERT_FAMILY)[] =>
  enabled ? [...families, HEADLESS_REVERT_FAMILY] : families;

export function configuredHeadlessMarkdownPlans() {
  return withRevert(planFamilies(), headlessMarkdownRevertEnabled());
}

/** Publication is a second, explicit opt-in over a planning family. A
 * replacement also needs a native atomic name exchange on this platform. */
export function configuredHeadlessMarkdownPublications(): HeadlessSurfaceFamily[] {
  return withRevert(publicationFamilies(), headlessMarkdownRevertEnabled());
}

/** Explicit recovery is a third opt-in over publishing families. It tracks the
 * dispatch point of every publication and exposes recover where the family has one. */
export function headlessMarkdownRecoveryEnabled() {
  return config.headlessMarkdownRecovery && publicationFamilies().length > 0;
}

export function configuredHeadlessMarkdownRecoveries(): HeadlessSurfaceFamily[] {
  return headlessMarkdownRecoveryEnabled() ? configuredHeadlessMarkdownPublications().filter(family => family !== "note-create") : [];
}

export function headlessMarkdownPublishable(seal: { family: HeadlessMarkdownFamily; composedFrontmatter: boolean } | undefined) {
  const families = publicationFamilies();
  return Boolean(seal && families.includes(seal.family) && (!seal.composedFrontmatter || families.includes("frontmatter-patch")));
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
