import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { currentToolProfileContext } from "./toolProfileContext.js";
import {
  parseToolProfileId,
  OPERON_FILESYSTEM_READ_META,
  selectAvailableToolProfileNames,
  type ToolProfileId,
} from "./toolProfiles.js";

export function resolveToolProfile(raw?: string): ToolProfileId {
  const selected =
    raw?.trim() ||
    currentToolProfileContext() ||
    process.env.MCP_TOOL_PROFILE?.trim() ||
    "standard";
  return parseToolProfileId(selected);
}

export function resolveToolAllowlist(): ReadonlySet<string> | undefined {
  const raw = process.env.MCP_TOOL_ALLOWLIST?.trim();
  if (!raw) return undefined;
  return new Set(raw.split(",").map((name) => name.trim()).filter(Boolean));
}

/**
 * Installs a registration-time exposure gate on one McpServer instance.
 *
 * The SDK's public RegisteredTool handles are authoritative: disabling a tool
 * removes it from tools/list and rejects direct callTool invocation. We keep
 * every registered handle, recompute the selected profile from the concrete
 * names currently present, and intersect it with the optional allowlist after
 * each registration. Canonical/direct fallback resolution therefore uses the
 * complete registered inventory, regardless of registration order.
 *
 * HTTP session creation may provide a request-scoped profile through
 * AsyncLocalStorage; stdio falls back to CLI/env selection.
 */
export function installToolProfileRegistrationGate(
  server: McpServer,
  profile: ToolProfileId = resolveToolProfile(),
  planningOnlyFamilies: readonly string[] = [],
): void {
  const allowlist = resolveToolAllowlist();
  if (profile === "full" && !allowlist) return;

  let operonFilesystemReads = false;
  const handles = new Map<string, RegisteredTool>();
  const originalRegisterTool = server.registerTool.bind(server) as (
    name: string,
    ...rest: unknown[]
  ) => RegisteredTool;

  const reconcile = () => {
    const allowed = new Set(
      selectAvailableToolProfileNames({
        profile,
        availableNames: [...handles.keys()],
        operonFilesystemReads,
        planningOnlyFamilies,
      }),
    );

    for (const [name, handle] of handles) {
      const shouldEnable = allowed.has(name) && (!allowlist || allowlist.has(name));
      if (handle.enabled !== shouldEnable) {
        handle.update({ enabled: shouldEnable });
      }
    }
  };

  const remember = (name: string, handle: RegisteredTool): RegisteredTool => {
    handles.set(name, handle);
    reconcile();
    return handle;
  };

  // One public registration API, for both protocol eras.
  (
    server as unknown as { registerTool: typeof server.registerTool }
  ).registerTool = ((name: string, ...rest: unknown[]) => {
    const metadata = (rest[0] as { _meta?: Record<string, unknown> } | undefined)?._meta;
    if (metadata?.[OPERON_FILESYSTEM_READ_META] === true) operonFilesystemReads = true;
    return remember(name, originalRegisterTool(name, ...rest));
  }) as typeof server.registerTool;
}
