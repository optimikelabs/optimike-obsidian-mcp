import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import type { NativeNoteMoveOperationAdapter } from "../../../services/operations/nativeNoteMoveOperationAdapter.js";
import { MOVE_BATCH_MAX, MoveBatchPermission, MoveBatchRefusal, NoteMoveBatch } from "../../../services/operations/noteMoveBatch.js";
import { UndoRefusal } from "../../../services/operations/undoRefusal.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import {
  GOVERNED_PLAN_TOOL_ANNOTATIONS,
  GOVERNED_MUTATION_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";
import { NOTE_NAME_RULES_DESCRIPTION } from "../../../services/noteNameRules.js";

const vaultPath = z.string().min(1).max(1024);
const Plan = z
  .object({
    sourcePath: vaultPath
      .optional()
      .describe("Exact vault-relative Markdown source path."),
    destinationPath: vaultPath
      .optional()
      .describe(
        "Exact absent Markdown destination; missing folders are created. Must satisfy the shared note name rules (see the tool description); the source may keep a legacy name.",
      ),
    moves: z
      .array(z.object({ sourcePath: vaultPath, destinationPath: vaultPath }).strict())
      .min(2)
      .max(MOVE_BATCH_MAX)
      .optional()
      .describe("Several notes at once, instead of sourcePath and destinationPath."),
    idempotencyKey: z.string().min(1).max(256),
  })
  .strict();
const Apply = z
  .object({
    planRef: z.string().min(1).max(128),
    idempotencyKey: z.string().min(1).max(256),
  })
  .strict();
const Status = z.object({ planRef: z.string().min(1).max(128) }).strict();
async function run(toolName: string, operation: () => Promise<unknown>) {
  try {
    return {
      isError: false,
      content: [
        { type: "text" as const, text: JSON.stringify(await operation()) },
      ],
    };
  } catch (error) {
    const payload = publicMcpToolErrorPayload(error, {
      operation: toolName,
      toolName,
      params: {},
    });
    // Sentences, codes and paths of this server's own, or of the request itself.
    if (error instanceof MoveBatchRefusal) {
      payload.error.message = error.message;
      Object.assign(payload.error.details, { items: error.items });
    } else if (error instanceof MoveBatchPermission) {
      payload.error.message = error.message;
      Object.assign(payload.error.details, { setting: error.setting });
    } else if (error instanceof UndoRefusal) {
      payload.error.message = error.message;
      Object.assign(payload.error.details, error.facts);
    }
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  }
}

function plan(
  runtime: NativeNoteMoveOperationAdapter,
  batch: NoteMoveBatch | undefined,
  { moves, sourcePath, destinationPath, idempotencyKey }: z.infer<typeof Plan>,
) {
  const single = sourcePath !== undefined && destinationPath !== undefined;
  if (moves && batch && sourcePath === undefined && destinationPath === undefined)
    return batch.plan(moves, idempotencyKey);
  if (!moves && single)
    return runtime.plan({ sourcePath, destinationPath, idempotencyKey });
  throw new McpError(
    BaseErrorCode.VALIDATION_ERROR,
    "Give either sourcePath and destinationPath, or moves.",
    { reasonCode: "move_input_ambiguous", mutationMayHaveApplied: false },
  );
}
export function registerNativeNoteMoveTools(
  server: McpServer,
  runtime: NativeNoteMoveOperationAdapter | undefined,
  batch?: NoteMoveBatch,
): void {
  if (!runtime) return;
  server.registerTool(
    "obsidian_note_move_plan",
    {
      description:
        `Seal native Markdown moves (rename or relocate; one note, or 2 to 25 with moves) and their bounded observed semantic neighborhoods without moving a note. Obsidian repairs the links, Canvas cards included; missing folders are listed in foldersToCreate. Requires MCP_WRITE_MODE=full and the independent native-move Bridge grant. No global graph transaction or source-content CAS. Unknown/truncated neighborhoods are refused; graph effects outside the sealed neighborhood are not certified. ${NOTE_NAME_RULES_DESCRIPTION}`,
      inputSchema: mcpSchema(Plan.shape),
      annotations: GOVERNED_PLAN_TOOL_ANNOTATIONS,
    },
    (params) =>
      run("obsidian_note_move_plan", async () => plan(runtime, batch, Plan.parse(params))),
  );
  server.registerTool(
    "obsidian_note_move_apply",
    {
      description:
        "Dispatch only the exact sealed native rename once. A batch goes note by note and stops at the first refusal: fix its cause and call again with the same arguments to finish (also when state is in_progress); when nextAction is plan, plan the lines not done with a new idempotencyKey; or take back what was done with obsidian_undo_plan. Native completion does not mean graph verification. Inspect graph_postflight with status after a lost reply; never manufacture a new move request to retry an uncertain effect.",
      inputSchema: mcpSchema(Apply.shape),
      annotations: GOVERNED_MUTATION_TOOL_ANNOTATIONS,
    },
    (params) =>
      run("obsidian_note_move_apply", () => {
        const p = Apply.parse(params);
        return batch && NoteMoveBatch.owns(p.planRef)
          ? batch.apply(p.planRef, p.idempotencyKey)
          : runtime.apply(p.planRef, p.idempotencyKey);
      }),
  );
  server.registerTool(
    "obsidian_note_move_status",
    {
      description:
        "Read/reconcile the durable move outcome and separately observe graph_postflight without executing a rename. Backend restart can leave an unacknowledged move indeterminate.",
      inputSchema: mcpSchema(Status.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    (params) =>
      run("obsidian_note_move_status", () => {
        const { planRef } = Status.parse(params);
        return batch && NoteMoveBatch.owns(planRef) ? batch.status(planRef) : runtime.status(planRef);
      }),
  );
}
