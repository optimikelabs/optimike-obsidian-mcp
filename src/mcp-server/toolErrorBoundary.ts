import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  ProtocolError,
  type McpServer,
  type RegisteredTool,
  type RequestTypeMap,
} from "@modelcontextprotocol/server";
import { ErrorHandler, publicMcpToolErrorPayload } from "../utils/index.js";
import { configuredHeadlessMarkdownPublications } from "../services/operations/headlessMarkdownPlanPolicy.js";
import { allowedInPublicationSession, getToolSurfaceEntry } from "./toolSurfaceRegistry.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { withActiveToolName } from "../utils/internal/activeTool.js";
import {
  classifyUnavailableTool,
  TOOL_CALL_SURFACE_META,
  toolCallRefusal,
  type ToolCallSurface,
} from "./toolCallRefusals.js";
import { modernShadowCapture } from "./transports/shadowTransport.js";
import { activeHttpRequestId } from "./transports/httpRequestState.js";
import { refusalForListedTools } from "./refusalToolNames.js";
import { refusalGuidance } from "../services/refusalGuidance.js";
import { deferToolInputValidation } from "./mcpSchema.js";
import { parseToolInputAsync } from "../utils/internal/toolInputValidation.js";
import { OPERON_PUBLIC_INPUT_MESSAGES } from "../services/operon/contract.js";

// Messages a refused input may show: Zod's constant message for a missing
// field and the closed author-written Operon messages. Others are replaced.
const PUBLIC_TOOL_INPUT_MESSAGES: ReadonlySet<string> = new Set(["Required", ...OPERON_PUBLIC_INPUT_MESSAGES]);

// These are request-local provenance flags, never protocol sessions or grants.
const toolInvocation = new AsyncLocalStorage<{ applicationError: boolean }>();
const sdkBoundaries = new WeakSet<McpServer>();
const applicationBoundaries = new WeakSet<McpServer>();

type Callback = (...args: any[]) => any;
type Registrar = (...args: any[]) => any;

function opaqueSdkFailure(toolName: string) {
  const requestId = activeHttpRequestId() ?? randomUUID();
  const handled = ErrorHandler.handleError(
    new Error("MCP SDK tool execution failed."),
    {
      operation: "mcpSdkToolErrorBoundary",
      context: { requestId, toolName: "mcp_sdk" },
      includeStack: false,
    },
  );
  const error = ErrorHandler.formatError(handled);
  const guidance = refusalGuidance({ code: BaseErrorCode.INTERNAL_ERROR, toolName });
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          ok: false,
          requestId,
          error: { ...error, details: { ...(error.details as object), ...guidance } },
        }),
      },
    ],
    isError: true,
  };
}

export function publicationToolRefusal(name: string) {
  if (allowedInPublicationSession(getToolSurfaceEntry(name), configuredHeadlessMarkdownPublications())) return undefined;
  const error = new McpError(BaseErrorCode.FORBIDDEN, "Only the configured Markdown note families may be published headlessly.",
    { reasonCode: "headless_publication_create_only" });
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(
    publicMcpToolErrorPayload(error, { operation: "headlessPublicationAdmission", toolName: name, params: {}, requestId: activeHttpRequestId() }),
  ) }] };
}

/**
 * Install before any tools. Uses only public SDK registration APIs; no access
 * to createToolError, _registeredTools or _toolHandlersInitialized. The SDK's
 * input/output validation and raw error messages are untrusted.
 * An application callback's deliberately returned error is distinguished by
 * request-local provenance, retaining governed recovery metadata unchanged.
 */
export function installMcpSdkToolErrorPrivacyBoundary(
  server: McpServer,
  { refuseUnavailable, publicationSession = false }: {
    refuseUnavailable?: (name: string, modern: boolean) => ReturnType<typeof toolCallRefusal> | undefined;
    /** The publication admission refusal precedes any other visibility check. */
    publicationSession?: boolean;
  } = {},
): void {
  if (sdkBoundaries.has(server)) return;
  if (
    typeof server.server?.assertCanSetRequestHandler !== "function" ||
    typeof server.server?.setRequestHandler !== "function"
  ) {
    throw new Error("Unsupported MCP SDK public request-handler boundary.");
  }
  server.server.assertCanSetRequestHandler("tools/call");
  const captureShadow = modernShadowCapture();
  const register = server.server.setRequestHandler.bind(
    server.server,
  ) as Registrar;
  server.server.setRequestHandler = ((method: string, ...args: any[]) => {
    if (method !== "tools/call") return register(method, ...args);
    const callback = args.at(-1) as Callback;
    if (typeof callback !== "function")
      throw new Error("Invalid MCP tool request-handler boundary.");
    return register(
      method,
      ...args.slice(0, -1),
      async (request: RequestTypeMap["tools/call"], ...callbackArgs: any[]) => {
        const modern = server.server.getNegotiatedProtocolVersion() === "2026-07-28";
        const refusal = (publicationSession ? publicationToolRefusal(request.params.name) : undefined) ??
          refuseUnavailable?.(request.params.name, modern);
        if (refusal) return refusal;

        return toolInvocation.run({ applicationError: false }, async () => {
          try {
            const result = await callback(request, ...callbackArgs);
            if (
              result?.isError === true &&
              !toolInvocation.getStore()?.applicationError
            ) {
              return opaqueSdkFailure(request.params.name);
            }
            captureShadow?.(request, result);
            return result;
          } catch (error) {
            if (modern) {
              // Modern unknown/disabled tools are protocol errors, not tool
              // execution errors. Preserve that distinction without echoing the
              // SDK's caller-controlled message or arbitrary data.
              let code = -32603;
              try {
                if (error instanceof ProtocolError && error.code === -32602)
                  code = -32602;
              } catch {
                /* opaque */
              }
              throw new ProtocolError(
                code,
                code === -32602
                  ? "The requested tool is unknown or unavailable."
                  : "The request could not be completed.",
                { requestId: activeHttpRequestId() ?? randomUUID() },
              );
            }
            return opaqueSdkFailure(request.params.name);
          }
        });
      },
    );
  }) as typeof server.server.setRequestHandler;
  sdkBoundaries.add(server);
}

/** Preserve the established application error envelope before SDK handling. */
export function installMcpToolPublicErrorBoundary(
  server: McpServer,
  surface?: ToolCallSurface & { advertiseOnCatalogue?: boolean; publicationSession?: boolean },
): void {
  if (applicationBoundaries.has(server)) return;
  // The profile gate updates these same SDK handles, including their enabled state.
  const handles = new Map<string, RegisteredTool>();
  if (surface?.advertiseOnCatalogue) {
    const { advertiseOnCatalogue: _, publicationSession: __, ...metadata } = surface;
    const setHandler = server.server.setRequestHandler.bind(server.server) as Registrar;
    server.server.setRequestHandler = ((method: string, ...args: any[]) => {
      if (method !== "tools/list") return setHandler(method, ...args);
      const callback = args.at(-1) as Callback;
      return setHandler(method, ...args.slice(0, -1), async (...parameters: any[]) => {
        const result = await callback(...parameters);
        return { ...result, _meta: { ...result._meta, [TOOL_CALL_SURFACE_META]: metadata } };
      });
    }) as typeof server.server.setRequestHandler;
  }
  installMcpSdkToolErrorPrivacyBoundary(server, {
    publicationSession: surface?.publicationSession,
    refuseUnavailable: surface && ((name, modern) => {
      const handle = handles.get(name);
      if (handle?.enabled) return;
      const reason = classifyUnavailableTool(name, Boolean(handle), surface);
      // Keep modern Desktop's established generic protocol error for unknown names.
      if (modern && reason === "tool_unknown" &&
          (surface.registrationMode === "live" || surface.registrationMode === "hybrid-live")) return;
      return toolCallRefusal(reason, modern, name, surface);
    }),
  });
  const register = server.registerTool.bind(server) as Registrar;
  server.registerTool = ((
    name: string,
    configuration: unknown,
    callback: Callback,
  ) => {
    if (typeof callback !== "function")
      throw new Error("Invalid MCP tool callback.");
    const input = deferToolInputValidation((configuration as { inputSchema?: unknown } | undefined)?.inputSchema);
    const registered = input ? { ...(configuration as object), inputSchema: input.accepting } : configuration;
    const handle: RegisteredTool = register(name, registered, async (...args: any[]) => {
      let result: any;
      try {
        // With an input schema, the SDK passes (arguments, context).
        const parsed = input && args.length > 1
          ? [await parseToolInputAsync(input.schema, args[0], PUBLIC_TOOL_INPUT_MESSAGES), ...args.slice(1)]
          : args;
        result = await withActiveToolName(name, () => callback(...parsed));
      } catch (error) {
        result = {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                publicMcpToolErrorPayload(error, {
                  operation: `mcpTool:${name}`,
                  toolName: name,
                  params: args.length > 1 ? args[0] : undefined,
                  requestId: activeHttpRequestId(),
                }),
              ),
            },
          ],
          isError: true,
        };
      }
      const state = toolInvocation.getStore();
      if (state) state.applicationError = result?.isError === true;
      return surface ? refusalForListedTools(result, (tool) => handles.get(tool)?.enabled === true) : result;
    });
    if (surface) handles.set(name, handle);
    return handle;
  }) as typeof server.registerTool;
  applicationBoundaries.add(server);
}
