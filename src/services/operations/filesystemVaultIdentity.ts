import { statSync, type BigIntStats } from "node:fs";
import { operationDigest } from "./contract.js";

export const FILESYSTEM_AUTHORITY = "headless-filesystem" as const;

// NTFS may preserve a replaced entry's creation time (file name tunneling).
export const filesystemIdentity = (stat: BigIntStats) => process.platform === "win32"
  ? `${stat.dev}:${stat.ino}` : `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

export function vaultIdentity(root: string) {
  return operationDigest({ backend: FILESYSTEM_AUTHORITY,
    root: process.platform === "win32" ? root.toLowerCase() : root,
    identity: filesystemIdentity(statSync(root, { bigint: true })) });
}
