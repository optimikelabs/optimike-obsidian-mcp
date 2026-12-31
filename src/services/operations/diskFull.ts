import { statfsSync } from "node:fs";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { DISK_FULL_MESSAGES } from "../../utils/internal/diskFullMessages.js";

/** Under this much free space, a write that SQLite could not finish is a full disk, whatever code it gives. */
const NO_SPACE_BYTES = 1024 * 1024;
const SQLITE_FULL = 13, SQLITE_IOERR = 10, SQLITE_CANTOPEN = 14, SQLITE_IOERR_SHMSIZE = 4874;

/** `file`: the database the error comes from. */
export function isDiskFull(error: unknown, file: string): boolean {
  if (error instanceof McpError) return false;
  const { code, errcode = 0 } = (error ?? {}) as { code?: string; errcode?: number };
  if (code === "ENOSPC" || errcode % 256 === SQLITE_FULL || errcode === SQLITE_IOERR_SHMSIZE) return true;
  if (![SQLITE_IOERR, SQLITE_CANTOPEN].includes(errcode % 256)) return false;
  try {
    const { bavail, bsize } = statfsSync(path.dirname(file));
    return bavail * bsize < NO_SPACE_BYTES;
  } catch { return false; }
}

export function diskFullRefusal(mutationMayHaveApplied: boolean): McpError {
  const reasonCode = mutationMayHaveApplied ? "disk_full_after_write" : "disk_full";
  return new McpError(BaseErrorCode.FORBIDDEN, DISK_FULL_MESSAGES[reasonCode], { reasonCode, mutationMayHaveApplied, retryable: false });
}
