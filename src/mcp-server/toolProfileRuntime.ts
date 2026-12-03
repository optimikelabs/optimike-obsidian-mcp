import type {
  ListToolsResult,
  McpServer,
  RegisteredTool,
  RequestTypeMap,
} from "@modelcontextprotocol/server";
import { projectToolDescriptions } from "./toolExposureGuidance.js";
import { currentToolProfileContext } from "./toolProfileContext.js";
import {
  parseToolProfileId,
  OPERON_FILESYSTEM_READ_META,
  TOOL_PROFILE_IDS,
  selectAvailableToolProfileNames,
  type ToolProfileId,
} from "./toolProfiles.js";

// Restricted full-profile backends send the already-selected membership of
// each profile. The proxy consumes it on the backend hop only.
export const TOOL_ALLOWLIST_PROFILES_META = "optimike.net/toolAllowlistProfiles";
export const TOOL_ALLOWLIST_ACTIVE_META = "optimike.net/toolAllowlistActive";
const restrictedToolVisibility = new WeakMap<McpServer, () => ReadonlySet<string>>();

export function restrictedToolNames(server: McpServer): ReadonlySet<string> | undefined {
  return restrictedToolVisibility.get(server)?.();
}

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
  publishingFamilies: readonly string[] = [],
  publicationSession = publishingFamilies.length > 0,
): void {
  const allowlist = resolveToolAllowlist();
  if (profile === "full" && !allowlist && !publicationSession) return;

  let operonFilesystemReads = false;
  const handles = new Map<string, RegisteredTool>();
  const originalRegisterTool = server.registerTool.bind(server) as (
    name: string,
    ...rest: unknown[]
  ) => RegisteredTool;

  const select = (selectedProfile: ToolProfileId) =>
    selectAvailableToolProfileNames({
      profile: selectedProfile,
      availableNames: [...handles.keys()],
      operonFilesystemReads,
      planningOnlyFamilies,
      publishingFamilies,
      publicationSession,
    });

  if (allowlist) {
    const exposedTools = () => new Set(
      [...handles].filter(([, handle]) => handle.enabled).map(([name]) => name),
    );
    restrictedToolVisibility.set(server, exposedTools);

    const register = server.server.setRequestHandler.bind(server.server);
    server.server.setRequestHandler = ((method: string, ...args: unknown[]) => {
      if (method !== "tools/list") return Reflect.apply(register, undefined, [method, ...args]);
      const handler = args[0] as (
        request: RequestTypeMap["tools/list"],
        context: unknown,
      ) => ListToolsResult | Promise<ListToolsResult>;
      return register("tools/list", async (request, context) => {
        const result = await handler(request, context);
        const exposed = exposedTools();
        const tools = result.tools.map((tool) => projectToolDescriptions(tool, exposed));
        const meta = { ...result._meta, [TOOL_ALLOWLIST_ACTIVE_META]: true };
        if (profile !== "full") return { ...result, tools, _meta: meta };
        const memberships = Object.fromEntries(TOOL_PROFILE_IDS.map((id) => [
          id, select(id).filter((name) => exposed.has(name)),
        ]));
        return {
          ...result,
          tools,
          _meta: { ...meta, [TOOL_ALLOWLIST_PROFILES_META]: memberships },
        };
      });
    }) as typeof server.server.setRequestHandler;
  }

  const reconcile = () => {
    const allowed = new Set(select(profile));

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
