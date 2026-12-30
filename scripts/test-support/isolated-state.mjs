// Side-effect import for tests and qualification scripts that start the real
// runtime. The durable journals default to a per-profile file under
// %LOCALAPPDATA% (or $XDG_STATE_HOME), one for every temporary vault or port a
// test uses, so unisolated runs leave thousands of orphan databases behind.
// Import this module FIRST: it points both variables at a private temporary
// directory that is removed on exit (set MCP_TEST_KEEP_STATE=1 to keep it).
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_INHERITED_ENV_VARS } from "@modelcontextprotocol/sdk/client/stdio.js";

export const isolatedStateDirectory = mkdtempSync(
  path.join(os.tmpdir(), "optimike-mcp-test-state-"),
);
process.env.LOCALAPPDATA = isolatedStateDirectory;
process.env.XDG_STATE_HOME = isolatedStateDirectory;
// A stdio child started with an explicit `env` only inherits the SDK's own list. It has LOCALAPPDATA on Windows but
// not XDG_STATE_HOME elsewhere, so on Linux and macOS such a child would fall back to the real state directory.
if (!DEFAULT_INHERITED_ENV_VARS.includes("XDG_STATE_HOME")) DEFAULT_INHERITED_ENV_VARS.push("XDG_STATE_HOME");
// The vault lock ignores the two variables above (one lock per vault for an OS
// user). Its test root is honoured only with NODE_ENV=test.
process.env.NODE_ENV = "test";
process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT = path.join(isolatedStateDirectory, "lock-root");

/** For child processes started with an explicit `env` object. */
export const isolatedStateEnv = () => ({
  LOCALAPPDATA: isolatedStateDirectory,
  XDG_STATE_HOME: isolatedStateDirectory,
  OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(isolatedStateDirectory, "lock-root"),
  NODE_ENV: "test",
});

process.on("exit", () => {
  if (process.env.MCP_TEST_KEEP_STATE === "1") return;
  try {
    rmSync(isolatedStateDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // A child that still holds a database open on Windows: the OS temp cleanup will take it.
  }
});
