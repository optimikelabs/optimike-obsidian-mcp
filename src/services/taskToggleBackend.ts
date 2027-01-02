import { z } from "zod/v3";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { AtomicWriteBackend } from "./operations/obsidianNoteReplaceOperationAdapter.js";
import type { TaskToggleRefusal } from "./taskLine.js";

const REFUSALS = ["task_already_in_state", "task_never_done", "tasks_plugin_required", "tasks_plugin_unusable",
  "task_requires_obsidian"] as const satisfies readonly TaskToggleRefusal[];

const AnswerSchema = z.object({
  contractVersion: z.literal(1),
  bindingFingerprint: z.string(),
  refusal: z.enum(REFUSALS).optional(),
  lines: z.array(z.string()).max(2).optional(),
}).refine((answer) => (answer.refusal === undefined) !== (answer.lines === undefined));

/** Asks the vault what a click on this task gives, and turns its refusal into one the client can read. */
export async function requestTaskToggle(
  backend: AtomicWriteBackend,
  payload: { path: string; line: string; done: boolean; bindingFingerprint: string },
): Promise<string[]> {
  const status = await backend.status();
  if (!backend.toggleTask || status.taskToggle?.contractVersion !== 1 || !status.taskToggle.supported) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The Atomic Write Bridge cannot tick a task.",
      { reason: "task_toggle_bridge_upgrade_required" });
  }
  const answer = AnswerSchema.parse(await backend.toggleTask(payload));
  if (answer.bindingFingerprint !== payload.bindingFingerprint) {
    throw new McpError(BaseErrorCode.CONFLICT, "The vault changed while the task was read.", { reasonCode: "backend_binding_changed" });
  }
  if (answer.refusal) throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The task was not ticked.", { reason: answer.refusal });
  return answer.lines!;
}
