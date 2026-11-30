import type { CallToolResultSchema } from "@modelcontextprotocol/core";
import type { z } from "zod/v4";
import { config } from "../config/index.js";
import { readUpstreamSyncSample, unknownUpstreamSync, type UpstreamSyncSample } from "../services/upstreamSyncEvidence.js";

type CallToolResult = z.infer<typeof CallToolResultSchema>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  if (!text.trimStart().startsWith("{")) return undefined;
  try {
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function sourceFor(tool: string, payload: Record<string, unknown> | undefined, isError: boolean) {
  if (isError) return "unknown";
  if (tool.startsWith("external_")) return "external-filesystem";
  if (tool === "obsidian_validate_format") return "validator";
  if (tool === "obsidian_runtime_maintenance" || tool === "obsidian_runtime_status") return "runtime";
  if (tool === "smart_semantic_search") {
    const mode = object(payload?.provenance)?.mode;
    return mode === "lexical" ? "filesystem" : mode === "hybrid" ? "hybrid-index" : "semantic-index";
  }
  if (tool === "obsidian_list_pending_operations" || tool === "operon_list_pending_recoveries" ||
      (tool.endsWith("_status") && !tool.startsWith("operon_"))) return "operation-journal";
  return "filesystem";
}

export async function captureToolSyncEvidence(tool: string): Promise<UpstreamSyncSample | undefined> {
  if (!config.obsidianRuntimeMode.startsWith("headless-")) return;
  if (tool.startsWith("external_") || tool === "obsidian_validate_format") return () => unknownUpstreamSync;
  return readUpstreamSyncSample();
}

export function withHeadlessToolProvenance(
  tool: string,
  result: CallToolResult,
  sample: UpstreamSyncSample | undefined,
): CallToolResult {
  if (!sample) return result;

  const block = result.content?.length === 1 ? result.content[0] : undefined;
  const payload = block?.type === "text" ? jsonObject(block.text) : undefined;
  const structured = object(result.structuredContent);
  const existing = object(payload?.provenance) ?? object(structured?.provenance);
  const resultPayload = payload ?? structured;
  const source = resultPayload?.source === "local-fallback" ? "local-fallback"
    : existing?.source ?? sourceFor(tool, resultPayload, result.isError === true);
  const provenance = { source, ...sample(Date.now()) };
  const add = (value: Record<string, unknown>) => ({
    ...value,
    provenance: { ...object(value.provenance), ...provenance },
  });
  return {
    ...result,
    ...(structured ? { structuredContent: add(structured) } : {}),
    ...(payload && block?.type === "text"
      ? { content: [{ ...block, text: JSON.stringify(add(payload), null, /^\s*\{\r?\n/u.test(block.text) ? 2 : undefined) }] }
      : { _meta: { ...result._meta, "optimike/provenance": provenance } }),
  };
}
