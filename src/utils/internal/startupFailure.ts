import { writeSync } from "node:fs";
import { constants } from "node:os";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { isPublicReasonCode } from "./errorHandler.js";

/** A startup error whose message is written for the operator: no secret, no raw dependency message. */
export class StartupFailure extends Error {
  override name = "StartupFailure";
}

/** Refusals of a configuration for writing without Obsidian. Their messages are fixed texts of this server. */
const CONFIGURATION_REFUSALS = new Set([
  "headless_create_allowed_directory_unresolved",
  "headless_create_protection_missing",
  "headless_create_protection_unavailable",
  "headless_create_protection_unset",
  "headless_create_source_mounted_twice",
  "headless_create_staging_invalid",
  "headless_create_staging_other_volume",
  "headless_replace_save_journal_unset",
]);

/** SQLite primary result codes. An extended code keeps its primary code in the low byte. */
const SQLITE_CAUSES = new Map([
  [3, "access permission denied"],
  [5, "database is locked"],
  [6, "database table is locked"],
  [7, "out of memory"],
  [8, "attempt to write a readonly database"],
  [10, "disk I/O error"],
  [11, "database disk image is malformed"],
  [13, "database or disk is full"],
  [14, "unable to open database file"],
  [26, "file is not a database"],
]);

const KNOWN_CODES = new Set<string>([
  ...Object.keys(constants.errno),
  ...Object.values(BaseErrorCode),
  // Name resolution, and Node errors a listener or a database can raise.
  "ENOTFOUND", "EAI_AGAIN", "ERR_INVALID_URL", "ERR_SOCKET_BAD_PORT", "ERR_SQLITE_ERROR",
]);

/**
 * Names the cause of a failure from closed lists only. Any other text of the
 * error can hold a private path, a URL, a credential or note text.
 */
export function failureCause(error: unknown): string {
  if (error instanceof StartupFailure) return error.message;
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  if (error instanceof McpError) {
    const reason = error.details?.reasonCode;
    if (typeof reason === "string" && CONFIGURATION_REFUSALS.has(reason)) return `${reason}: ${error.message}`;
    if (typeof reason === "string" && isPublicReasonCode(reason)) return reason;
  }
  if (code === "ERR_SQLITE_ERROR" && typeof errcode === "number") {
    const cause = SQLITE_CAUSES.get(errcode & 0xff);
    if (cause) return cause;
  }
  return typeof code === "string" && KNOWN_CODES.has(code) ? code : "unexpected error";
}

/** Stdio clients see only stderr when the server stops: stdout is reserved for MCP. */
export function reportFatal(what: string, error: unknown): void {
  try {
    // Synchronous, so the line is out before process.exit.
    writeSync(2, `${what}: ${failureCause(error)}\n`);
  } catch {
    // The client may have closed stderr. The exit code still reports the failure.
  }
}
