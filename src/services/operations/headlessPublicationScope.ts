import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";

export const PUBLICATION_SCOPE = "headless_markdown_publish_path_forbidden";
export const PUBLICATION_SCOPE_MESSAGE = "Headless publication requires a target inside OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES.";

/** Compare actual on-disk spellings after refusing links in every component. */
export async function withinPublicationDirectories(root: string, parent: string, prefixes: string[]) {
  for (const prefix of prefixes) {
    let directory;
    try { directory = await resolveUniqueVaultDiskPath(root, prefix, { directoryAliases: true }); }
    catch (error) {
      if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) continue;
      throw error;
    }
    if (parent === directory || parent.startsWith(directory + path.sep)) return true;
  }
  return false;
}
