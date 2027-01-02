import { randomUUID } from "node:crypto";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { HEADLESS_MARKDOWN_FAMILIES } from "../services/operations/headlessMarkdownPlanPolicy.js";
import { refusalGuidance } from "../services/refusalGuidance.js";
import { BaseErrorCode } from "../types-global/errors.js";
import {
  getToolSurfaceEntry,
  TOOL_REGISTRATION_MODES,
  toolCanRegisterInMode,
  type ToolRegistrationMode,
} from "./toolSurfaceRegistry.js";
import { activeHttpRequestId } from "./transports/httpRequestState.js";

export const TOOL_CALL_SURFACE_META = "optimike.net/toolCallSurface";

export interface ToolCallSurface {
  registrationMode: ToolRegistrationMode;
  headlessNoteLinks?: true;
}

export function readToolCallSurface(value: unknown): ToolCallSurface | undefined {
  if (!value || typeof value !== "object" || !("registrationMode" in value)) return;
  const registrationMode = TOOL_REGISTRATION_MODES.find((mode) => mode === value.registrationMode);
  if (!registrationMode) return;
  return {
    registrationMode,
    ...("headlessNoteLinks" in value && value.headlessNoteLinks === true && { headlessNoteLinks: true }),
  };
}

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

export type ToolCallRefusal = keyof typeof TOOL_CALL_REFUSALS;

export function classifyUnavailableTool(
  name: string,
  registered: boolean,
  surface?: ToolCallSurface,
): ToolCallRefusal {
  if (registered) return "tool_not_exposed";
  const tool = getToolSurfaceEntry(name);
  if (!tool) return "tool_unknown";
  const mode = surface?.registrationMode;
  if (
    mode && (mode.startsWith("headless-") || mode === "hybrid-degraded") &&
    !toolCanRegisterInMode(tool, mode, HEADLESS_MARKDOWN_FAMILIES) &&
    tool.registrationModes.includes("live") &&
    !(name === "obsidian_note_links" && surface?.headlessNoteLinks)
  ) {
    return "tool_requires_obsidian";
  }
  return "tool_not_exposed";
}

export function toolCallRefusal(
  reasonCode: ToolCallRefusal,
  modern: boolean,
  name: string,
  surface?: ToolCallSurface,
) {
  const requestId = activeHttpRequestId() ?? randomUUID();
  const { code, message: defaultMessage } = TOOL_CALL_REFUSALS[reasonCode];
  const details = { reasonCode, requestId, ...refusalGuidance({ code, toolName: name, reasonCode, retryable: false }) };
  const message = reasonCode === "tool_requires_obsidian" &&
    name === "obsidian_note_links" && surface?.registrationMode === "headless-readonly"
    ? "Open Obsidian Desktop and connect to the live runtime, or enable the headless link index with a filesystem cache. Then refresh the tool list."
    // Set by the installer, which keeps the standard tools only.
    : reasonCode === "tool_not_exposed" && process.env.MCP_BACKEND_ENTRY
      ? "This tool is not part of this installation, which offers the standard tools only. Nothing was changed. Choose a tool of the list."
      : defaultMessage;
  if (modern) throw new ProtocolError(ProtocolErrorCode.InvalidParams, message, details);
  return {
    content: [{
      type: "text" as const,
      text: JSON.stringify({ ok: false, requestId, error: { code, message, details } }),
    }],
    isError: true,
  };
}
