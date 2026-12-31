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

const NOT_APPLIED = "OBSIDIAN_READ_ONLY_FILES covers writes without Obsidian only. In this runtime mode it protects no file.";

/** What the runtime status says of the protection: nothing when no name is protected. With Obsidian open it is not
 * applied, and the status says so rather than let the owner believe it is. `knownFiles`: the vault's files when the
 * server already holds their list; a protected name none of them has may be misspelled, or protected in advance. */
export function readOnlyFilesStatus(knownFiles?: Iterable<string>) {
  if (!config.readOnlyFiles.length) return undefined;
  const active = config.obsidianRuntimeMode.startsWith("headless-");
  const present = knownFiles && new Set(Array.from(knownFiles, file => foldVaultPathSegment(file.split("/").at(-1)!)));
  const namesWithoutFile = present ? config.readOnlyFiles.filter(name => !present.has(foldVaultPathSegment(name))) : [];
  return { active, names: config.readOnlyFiles,
    ...(namesWithoutFile.length ? { namesWithoutFile } : {}),
    ...(active ? {} : { note: NOT_APPLIED }) };
}

/** The startup warning of a protection that this runtime mode does not apply, if any. */
export function readOnlyFilesWarning(): string | undefined {
  return readOnlyFilesStatus()?.active === false ? "read_only_files_not_applied: " + NOT_APPLIED : undefined;
}
