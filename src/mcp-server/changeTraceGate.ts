import { createHash, randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { changeTrace, type ChangeTrace } from "../services/operations/changeTrace.js";
import type { UndoRecorder } from "../services/operations/undoRecorder.js";
import { normalizeVaultPath } from "../services/vaultInstructions.js";
import { currentVaultInstructionsCall, isReadOnlyWriteCall, vaultInstructionsToolRole } from "./vaultInstructionsGate.js";

/**
 * Lists the writes that undo does not cover, so "undo what you just did" never points at an older change.
 *
 * The covered writes describe themselves to the recorder with their previous text. This gate adds the connection to
 * them, and records every other write that ended or may have ended.
 */

/** Families whose apply keeps its own previous text. */
const COVERED = new Set(["obsidian_text_patch", "obsidian_frontmatter_patch", "obsidian_note_replace", "obsidian_note_create",
  "obsidian_note_delete", "obsidian_note_move", "bases_rows_patch"]);

type Callback = (...args: any[]) => any;
type Payload = Record<string, any>;

function payloadOf(result: any): Payload | undefined {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  try {
    const parsed = JSON.parse(result?.content?.[0]?.text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

/** Every vault path named by the call or its receipt, closest first. */
function pathsOf(...sources: unknown[]): string[] {
  const found = new Set<string>();
  const keys = /^(?:path|file|filePath|targetPath|targetIdentifier|sourcePath|destinationPath|base_id|affectedPaths)$/u;
  const visit = (value: unknown, depth: number): void => {
    if (!value || typeof value !== "object" || depth > 4 || found.size >= 50) return;
    // A receipt on a Base or a Canvas names its file here only: the apply was given a planRef, not a path.
    const { kind, logicalRef } = value as { kind?: unknown; logicalRef?: unknown };
    const target = typeof kind === "string" && kind.startsWith("vault-") && typeof logicalRef === "string" ? normalizeVaultPath(logicalRef) : undefined;
    if (target) found.add(target);
    for (const [key, item] of Object.entries(value)) {
      if (keys.test(key)) for (const one of Array.isArray(item) ? item : [item]) {
        const normalized = typeof one === "string" ? normalizeVaultPath(one) : undefined;
        if (normalized) found.add(normalized);
      } else visit(item, depth + 1);
    }
  };
  for (const source of sources) visit(source, 0);
  return [...found];
}

/** Refusals made before any effect. Every other failure may have written. */
const REFUSED = new Set(["VALIDATION_ERROR", "PARSING_ERROR", "FORBIDDEN", "UNAUTHORIZED", "NOT_FOUND", "CONFLICT", "RATE_LIMITED", "CONFIGURATION_ERROR"]);
function outcomeOfFailure(error: { code?: unknown; details?: { mutationMayHaveApplied?: unknown } } | undefined): "uncertain" | undefined {
  const may = error?.details?.mutationMayHaveApplied;
  return may === true || (may !== false && !REFUSED.has(String(error?.code))) ? "uncertain" : undefined;
}

/** `undefined`: this call proved it wrote nothing. */
function outcomeOf(result: any, payload: Payload | undefined): "committed" | "uncertain" | undefined {
  if (result?.isError === true) return outcomeOfFailure(payload?.error);
  // A task engine refuses with a receipt, not with an error.
  if (payload?.ok === false && payload.mutationMayHaveApplied !== true &&
      ["conflict", "not-found", "invalid-input", "not-ready", "rejected"].includes(payload.status)) return undefined;
  if (payload?.ok === false) return "uncertain";
  const outcome = payload?.outcome ?? payload?.receipt?.outcome;
  if (["conflict", "rejected", "failed", "expired"].includes(outcome)) return undefined;
  if (outcome === "outcome_unknown") return "uncertain";
  const phase = payload?.phase ?? payload?.receipt?.phase;
  return phase === "applying" ? "uncertain" : "committed";
}

/** Adds what the caller must know about undo to the answer of a write that succeeded. */
function withNotice(result: any, recorder: UndoRecorder): any {
  const notice = recorder.untoldLoss, first = result?.content?.[0];
  if (notice === undefined || result?.isError === true || first?.type !== "text") return result;
  let payload: Payload;
  try { payload = JSON.parse(first.text); } catch { return result; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return result;
  recorder.lossTold();
  const text = JSON.stringify({ ...payload, undoNotice: notice }, null, first.text.startsWith("{\n") ? 2 : undefined);
  return { ...result, content: [{ ...first, text }, ...result.content.slice(1)] };
}

/** A stdio server serves one connection: its process is the connection. */
const PROCESS = randomUUID();
/** Undefined when the caller cannot be told apart from another one. */
export function connectionOf(readerKey: string): string | undefined {
  if (readerKey === "identity:unverified") return undefined;
  return createHash("sha256").update(readerKey === "process" ? `process:${PROCESS}` : readerKey).digest("hex");
}

export function installChangeTraceGate(server: McpServer, recorder: UndoRecorder | undefined,
  settings: Parameters<typeof currentVaultInstructionsCall>[0] | undefined): void {
  if (!recorder?.enabled) return;
  const register = server.registerTool.bind(server) as (...args: any[]) => any;
  server.registerTool = ((name: string, configuration: unknown, callback: Callback) => {
    const role = vaultInstructionsToolRole(name);
    const family = role?.kind === "apply" ? role.family : undefined;
    // The undo tools only need the connection: an undo describes itself through the writes it launches.
    if ((role?.kind !== "direct" && !family && !name.startsWith("obsidian_undo_")) || typeof callback !== "function")
      return register(name, configuration, callback);
    return register(name, configuration, async (...args: any[]) => {
      const reader = settings ? currentVaultInstructionsCall(settings, args[1]).reader.key : "process";
      const connection = connectionOf(reader);
      const trace: ChangeTrace = { connection, recorded: false };
      return changeTrace.run(trace, async () => {
        const params: Payload = args[0] && typeof args[0] === "object" ? args[0] : {};
        const reads = role?.kind === "direct" && (params.dryRun === true || isReadOnlyWriteCall(name, params));
        const reference = family && typeof params.planRef === "string" ? params.planRef : undefined;
        let result: any;
        try { result = await callback(...args); }
        catch (error) {
          if (!reads && !trace.recorded && !name.startsWith("obsidian_undo_") && !(family && COVERED.has(family)) && outcomeOfFailure(error as never))
            recorder.other(family ?? name, pathsOf(params), "uncertain", reference);
          throw error;
        }
        if (reads || name === "obsidian_undo_plan" || name === "obsidian_undo_status") return result;
        if (name.startsWith("obsidian_undo_") || (family && COVERED.has(family)) || trace.recorded) return withNotice(result, recorder);
        const payload = payloadOf(result);
        const outcome = outcomeOf(result, payload);
        if (outcome) recorder.other(family ?? name, pathsOf(params, payload), outcome, reference);
        return outcome === "committed" ? withNotice(result, recorder) : result;
      });
    });
  }) as typeof server.registerTool;
}
