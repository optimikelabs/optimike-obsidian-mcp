import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
  type RegisteredTool,
  type RequestTypeMap,
} from "@modelcontextprotocol/server";
import { BaseErrorCode } from "../types-global/errors.js";
import { ErrorHandler, publicMcpToolErrorPayload } from "../utils/index.js";
import { withActiveToolName } from "../utils/internal/activeTool.js";
import { getToolSurfaceEntry } from "./toolSurfaceRegistry.js";
import { modernShadowCapture } from "./transports/shadowTransport.js";
import { activeHttpRequestId } from "./transports/httpRequestState.js";

// These are request-local provenance flags, never protocol sessions or grants.
const toolInvocation = new AsyncLocalStorage<{ applicationError: boolean }>();
const sdkBoundaries = new WeakSet<McpServer>();
const applicationBoundaries = new WeakSet<McpServer>();

type Callback = (...args: any[]) => any;
type Registrar = (...args: any[]) => any;

const TOOL_CALL_REFUSALS = {
  tool_not_exposed: {
    code: BaseErrorCode.SERVICE_UNAVAILABLE,
    message: "This tool is unavailable on the current server surface. Refresh the tool list and choose an available tool.",
  },
  tool_requires_obsidian: {
    code: BaseErrorCode.SERVICE_UNAVAILABLE,
    message: "This tool requires Obsidian Desktop. Open Obsidian, connect to the live runtime and refresh the tool list.",
  },
  tool_unknown: {
    code: BaseErrorCode.NOT_FOUND,
    message: "Unknown tool. Refresh the tool list and check the tool name.",
  },
};

type ToolCallRefusal = keyof typeof TOOL_CALL_REFUSALS;

function classifyToolCall(
  name: string,
  handle: RegisteredTool | undefined,
  headless: boolean,
  modern: boolean,
): ToolCallRefusal | undefined {
  if (handle?.enabled || (!headless && modern)) return;
  const tool = getToolSurfaceEntry(name);
  if (!handle && !tool) return "tool_unknown";
  if (!headless) return;
  if (!handle && tool?.registrationModes.every((mode) => mode === "live" || mode === "hybrid-live")) {
    return "tool_requires_obsidian";
  }
  return "tool_not_exposed";
}

function toolCallRefusal(reasonCode: ToolCallRefusal, modern: boolean) {
  const requestId = activeHttpRequestId() ?? randomUUID();
  const details = { reasonCode, retryable: false, requestId };
  const { code, message } = TOOL_CALL_REFUSALS[reasonCode];
  if (modern) throw new ProtocolError(ProtocolErrorCode.InvalidParams, message, details);
  return {
    content: [{
      type: "text" as const,
      text: JSON.stringify({ ok: false, requestId, error: { code, message, details } }),
    }],
    isError: true,
  };
}

function opaqueSdkFailure() {
  const requestId = activeHttpRequestId() ?? randomUUID();
  const handled = ErrorHandler.handleError(
    new Error("MCP SDK tool execution failed."),
    {
      operation: "mcpSdkToolErrorBoundary",
      context: { requestId, toolName: "mcp_sdk" },
      includeStack: false,
    },
  );
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          ok: false,
          requestId,
          error: ErrorHandler.formatError(handled),
        }),
      },
    ],
    isError: true,
  };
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
  classify?: (name: string, modern: boolean) => ToolCallRefusal | undefined,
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
        const refusal = classify?.(request.params.name, modern);
        if (refusal) return toolCallRefusal(refusal, modern);

        return toolInvocation.run({ applicationError: false }, async () => {
          try {
            const result = await callback(request, ...callbackArgs);
            if (
              result?.isError === true &&
              !toolInvocation.getStore()?.applicationError
            ) {
              return opaqueSdkFailure();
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
            return opaqueSdkFailure();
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
  surface?: { headless: boolean },
): void {
  if (applicationBoundaries.has(server)) return;
  // The profile gate updates these same SDK handles, including their enabled state.
  const handles = new Map<string, RegisteredTool>();
  installMcpSdkToolErrorPrivacyBoundary(
    server,
    surface
      ? (name, modern) => classifyToolCall(name, handles.get(name), surface.headless, modern)
      : undefined,
  );
  const register = server.registerTool.bind(server) as Registrar;
  server.registerTool = ((
    name: string,
    configuration: unknown,
    callback: Callback,
  ) => {
    if (typeof callback !== "function")
      throw new Error("Invalid MCP tool callback.");
    const handle: RegisteredTool = register(name, configuration, async (...args: any[]) => {
      let result: any;
      try {
        result = await withActiveToolName(name, () => callback(...args));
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
      return result;
    });
    if (surface) handles.set(name, handle);
    return handle;
  }) as typeof server.registerTool;
  applicationBoundaries.add(server);
}
