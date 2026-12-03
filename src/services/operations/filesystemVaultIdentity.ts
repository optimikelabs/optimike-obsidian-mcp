import { lstatSync, type BigIntStats } from "node:fs";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { operationDigest } from "./contract.js";

export const FILESYSTEM_AUTHORITY = "headless-filesystem" as const;

// NTFS may preserve a replaced entry's creation time (file name tunneling).
export const filesystemIdentity = (stat: BigIntStats) => process.platform === "win32"
  ? `${stat.dev}:${stat.ino}` : `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

/** Identity, size and modification time in nanoseconds: the version of a file
 * as metadata alone. A write or truncation changes the modification time; a
 * link, rename or unlink changes only the change time, so a moved note keeps
 * this version. */
export const filesystemVersion = (stat: BigIntStats) => `${filesystemIdentity(stat)}:${stat.size}:${stat.mtimeNs}`;

export function vaultIdentity(root: string) {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory()) throw new Error("The vault root must be a directory.");
  return operationDigest({ backend: FILESYSTEM_AUTHORITY,
    root: process.platform === "win32" ? root.toLowerCase() : root,
    identity: filesystemIdentity(stat) });
}

export function assertVaultBinding(root: string, binding: string): void {
  try {
    if (vaultIdentity(root) === binding) return;
  } catch {
    // A missing, inaccessible or redirected root cannot prove its identity.
  }
  throw new McpError(BaseErrorCode.CONFLICT, `The vault root at "${root}" changed or could not be verified. Restore the original directory before attempting this operation again.`,
    { reasonCode: "headless_vault_root_changed", retryable: false, filePath: root });
}
