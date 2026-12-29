import { writeSync } from "node:fs";

/** A startup error whose message is written for the operator: no secret, no raw dependency message. */
export class StartupFailure extends Error {
  override name = "StartupFailure";
}

/**
 * Names the cause of a failure without its raw message, which can hold a URL,
 * a credential or note text. SQLite's `errstr` is a fixed text per error code.
 */
export function failureCause(error: unknown): string {
  if (error instanceof StartupFailure) return error.message;
  const { errstr, code, details } = (error ?? {}) as {
    errstr?: unknown; code?: unknown; details?: { reasonCode?: unknown };
  };
  if (typeof errstr === "string") return errstr;
  const codes = [code, details?.reasonCode].filter(value =>
    typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{1,80}$/u.test(value));
  return codes.join(", ") || "unexpected error";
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
