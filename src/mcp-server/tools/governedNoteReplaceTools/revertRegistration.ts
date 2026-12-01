import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import type { HeadlessMarkdownRevert } from "../../../services/operations/headlessMarkdownRevert.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import { mcpSchema } from "../../mcpSchema.js";
import { GOVERNED_MUTATION_TOOL_ANNOTATIONS, GOVERNED_PLAN_TOOL_ANNOTATIONS, READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";

const ref = z.string().min(1).max(128);
const key = z.string().min(1).max(256);
const Plan = z.object({ path: z.string().min(1).max(1024), operationRef: ref, idempotencyKey: key }).strict();
const Apply = z.object({ planRef: ref, idempotencyKey: key }).strict();
const Status = z.object({ planRef: ref }).strict();

async function respond(toolName: string, operation: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await operation()) }], isError: false };
  } catch (error) {
    return { content: [{ type: "text" as const, text: JSON.stringify(publicMcpToolErrorPayload(error, {
      operation: toolName, toolName, params: {},
    })) }], isError: true };
  }
}

/** Headless only, behind the revert opt-in. Recover also needs the recovery opt-in. */
export function registerHeadlessRevertTools(server: McpServer, runtime: HeadlessMarkdownRevert, recover: boolean) {
  server.registerTool("obsidian_operation_revert_plan", {
    description: "Seal the exact inverse of a committed headless Markdown operation at its path: its earlier bytes, or the absence it created. Pass the operation's planRef as operationRef. Supply no content. Refused if the note changed since.",
    inputSchema: mcpSchema(Plan.shape), annotations: GOVERNED_PLAN_TOOL_ANNOTATIONS,
  }, params => respond("obsidian_operation_revert_plan", () => runtime.plan(Plan.parse(params))));
  server.registerTool("obsidian_operation_revert_apply", {
    description: "Apply the exact sealed revert. Reuse its planRef and idempotencyKey. A note changed by another writer is never overwritten.",
    inputSchema: mcpSchema(Apply.shape), annotations: GOVERNED_MUTATION_TOOL_ANNOTATIONS,
  }, params => respond("obsidian_operation_revert_apply", () => {
    const { planRef, idempotencyKey } = Apply.parse(params);
    return runtime.apply(planRef, idempotencyKey);
  }));
  server.registerTool("obsidian_operation_revert_status", {
    description: "Read and reconcile the same sealed revert without writing. Use this first after a timeout.",
    inputSchema: mcpSchema(Status.shape), annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, params => respond("obsidian_operation_revert_status", () => runtime.status(Status.parse(params).planRef)));
  if (!recover) return;
  server.registerTool("obsidian_operation_revert_recover", {
    description: "Recover the same sealed revert after an uncertain outcome, only when its receipt allows it. Check status first.",
    inputSchema: mcpSchema(Apply.shape), annotations: GOVERNED_MUTATION_TOOL_ANNOTATIONS,
  }, params => respond("obsidian_operation_revert_recover", () => {
    const { planRef, idempotencyKey } = Apply.parse(params);
    return runtime.recover(planRef, idempotencyKey);
  }));
}
