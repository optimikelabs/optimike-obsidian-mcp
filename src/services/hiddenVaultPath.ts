import { BaseErrorCode, McpError } from "../types-global/errors.js";

/**
 * True when a vault-relative path crosses a hidden segment (`.obsidian`,
 * `.trash`, `.git`…). This is the leading-dot rule of new note names, governed
 * creation and native moves, applied to a path that may already exist.
 */
export function isHiddenVaultPath(relativePath: string): boolean {
  return relativePath.split(/[\\/]/u).some((segment) => segment.startsWith("."));
}

/**
 * The guard of the agent-facing direct write tools (direct filesystem tools,
 * Local REST vault writes, note replacement). Internal writers (shared cache,
 * journals, runtime state, Bridges, Operon) never go through these paths.
 */
export function assertVisibleVaultWritePath(relativePath: string): void {
  if (!isHiddenVaultPath(relativePath)) return;
  throw new McpError(
    BaseErrorCode.FORBIDDEN,
    "Direct write tools refuse hidden vault paths (a path segment starting with '.').",
    { reasonCode: "hidden_path_write_refused" },
  );
}
