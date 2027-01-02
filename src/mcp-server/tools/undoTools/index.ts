import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { changeTrace } from "../../../services/operations/changeTrace.js";
import { UndoRefusal } from "../../../services/operations/undoRefusal.js";
import type { UndoService } from "../../../services/operations/undoService.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import { mcpSchema } from "../../mcpSchema.js";
import { shortAnswer, withAffectedPaths } from "../../shortAnswer.js";
import { GOVERNED_MUTATION_TOOL_ANNOTATIONS, GOVERNED_PLAN_TOOL_ANNOTATIONS, READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";

const reference = z.string().min(1).max(128);
const key = z.string().min(1).max(256);
const Plan = z.object({ changeRef: reference, idempotencyKey: key }).strict();
const Apply = z.object({ planRef: reference, idempotencyKey: key }).strict();
const Status = z.object({ planRef: reference.optional(), path: z.string().max(1024).optional(), limit: z.number().int().min(1).max(50).optional() }).strict();

async function run(toolName: string, operation: () => unknown) {
  try {
    const answer = await operation();
    return withAffectedPaths({ isError: false, content: [{ type: "text" as const, text: JSON.stringify(shortAnswer(answer)) }] }, answer);
  } catch (error) {
    const payload = publicMcpToolErrorPayload(error, { operation: toolName, toolName, params: {} });
    // These sentences and references are this server's own: they say which change, setting or folder is concerned.
    if (error instanceof UndoRefusal) {
      payload.error.message = error.message;
      Object.assign(payload.error.details, error.facts);
    }
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
  }
}

export function registerUndoTools(server: McpServer, undo: UndoService | undefined): void {
  if (!undo) return;
  server.registerTool("obsidian_undo_plan", {
    description: "Preview reverting one change made through this server: edit, creation, rename/move, deletion or whole batch. Writes nothing. Refuses if the note changed since. changeRef: the change's planRef, or from obsidian_undo_status without arguments. To put a change back (redo), pass that undo's planRef.",
    inputSchema: mcpSchema(Plan.shape), annotations: GOVERNED_PLAN_TOOL_ANNOTATIONS,
  }, (params) => run("obsidian_undo_plan", () => { const input = Plan.parse(params); return undo.plan(input.changeRef, input.idempotencyKey); }));
  server.registerTool("obsidian_undo_apply", {
    description: "Execute the previewed undo. If it stops or the reply is lost, call it again with the same arguments: finished steps are never repeated.",
    inputSchema: mcpSchema(Apply.shape), annotations: GOVERNED_MUTATION_TOOL_ANNOTATIONS,
  }, (params) => run("obsidian_undo_apply", () => { const input = Apply.parse(params); return undo.apply(input.planRef, input.idempotencyKey); }));
  server.registerTool("obsidian_undo_status", {
    description: "Without planRef: recent changes made through this server, newest first; thisConnection marks yours. If several fit the request, ask the person, never just take the first: after an undo it is that undo (kind undo), and undoing it brings the change back. Do that only to redo. With planRef: that undo, step by step.",
    inputSchema: mcpSchema(Status.shape), annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, (params) => run("obsidian_undo_status", () => {
    const { planRef, ...filter } = Status.parse(params);
    return planRef === undefined ? undo.list(filter, changeTrace.getStore()?.connection) : undo.view(planRef);
  }));
}
