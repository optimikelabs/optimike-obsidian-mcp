import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { foldVaultPathSegment } from "./vaultPathIdentity.js";

export const READ_ONLY_FILE = "read_only_file";
export const READ_ONLY_FILE_MESSAGE = "The vault owner protected this file: it can be read, but not changed, created, moved, renamed or deleted here. Nothing was written. Do not retry, and do not try another tool or path: if it must change, ask the vault owner.";

/**
 * `OBSIDIAN_READ_ONLY_FILES`: file names the owner protects in the whole
 * vault, whatever their folder. The only decision of that rule. Every write
 * without Obsidian asks it: the governed Markdown policy at the plan and at the
 * application, and `VaultFileService` for the direct tools. Reads never do.
 */
export function isReadOnlyFile(filePath: string): boolean {
  if (!config.readOnlyFiles.length) return false;
  const name = foldVaultPathSegment(filePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? "");
  return config.readOnlyFiles.some(entry => foldVaultPathSegment(entry) === name);
}

export function assertNotReadOnlyFile(filePath: string): void {
  if (isReadOnlyFile(filePath)) {
    throw new McpError(BaseErrorCode.FORBIDDEN, READ_ONLY_FILE_MESSAGE,
      { reasonCode: READ_ONLY_FILE, mutationMayHaveApplied: false, retryable: false });
  }
}

/** What the runtime status says of the protection: nothing when no name is protected. With Obsidian open it is not
 * applied, and the status says so rather than let the owner believe it is. */
export function readOnlyFilesStatus() {
  if (!config.readOnlyFiles.length) return undefined;
  const active = config.obsidianRuntimeMode.startsWith("headless-");
  return { active, names: config.readOnlyFiles,
    ...(active ? {} : { note: "Not applied in this runtime mode: OBSIDIAN_READ_ONLY_FILES covers writes without Obsidian only." }) };
}
