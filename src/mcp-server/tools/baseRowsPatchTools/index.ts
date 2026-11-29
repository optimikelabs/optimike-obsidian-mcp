import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import {
  BaseRowsPatchRuntime,
  type BaseRowsPatchInput,
} from "../../../services/baseRowsPatchRuntime.js";
import { BaseRowTargetSchema } from "../../../services/baseRowSelection.js";
import { MAX_HEADLESS_BASE_ROWS, type HeadlessBaseRowsPatch, type HeadlessBaseRowsInput } from "../../../services/headlessBaseRowsPatch.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import { parseToolInput } from "../../../utils/internal/toolInputValidation.js";
import {
  GOVERNED_PLAN_TOOL_ANNOTATIONS,
  GOVERNED_MUTATION_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";

// Canonical compiler performs depth/type/size/prototype validation before any admission.
const Operation = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("set"),
      key: z.string().min(1).max(256),
      value: z.unknown(),
    })
    .strict(),
  z
    .object({ op: z.literal("delete"), key: z.string().min(1).max(256) })
    .strict(),
]);
const Plan = BaseRowTargetSchema.extend({
  operations: z
    .array(Operation)
    .min(1)
    .max(64)
    .describe(
      "Raw top-level frontmatter keys; not Base display names or file/formula properties.",
    ),
  idempotencyKey: z.string().min(1).max(256),
}).strict();
const BatchPlan = Plan.omit({ path: true, operations: true }).extend({
  rows: z.array(Plan.pick({ path: true, operations: true }))
    .min(1, "Provide 1–16 rows.").max(MAX_HEADLESS_BASE_ROWS, "Provide 1–16 rows."),
}).strict();
const Status = z.object({ planRef: z.string().min(1).max(128) }).strict();
const Apply = Status.extend({
  idempotencyKey: z.string().min(1).max(256),
}).strict();
const publicInputMessages = new Set(["Provide 1–16 rows."]);
export function isBaseRowsPatchPlanInput(value: Record<string, unknown>) {
  return (Object.hasOwn(value, "rows") ? BatchPlan : Plan).safeParse(value).success;
}
function validatedByHandler<S extends z.ZodTypeAny>(schema: S) {
  const input = mcpSchema(schema);
  return { "~standard": { ...input["~standard"], validate: (value: unknown) => ({ value }) } };
}
async function run(toolName: string, operation: () => Promise<unknown>) {
  try {
    return {
      isError: false,
      content: [
        { type: "text" as const, text: JSON.stringify(await operation()) },
      ],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            publicMcpToolErrorPayload(error, {
              operation: toolName,
              toolName,
              params: {},
            }),
          ),
        },
      ],
    };
  }
}
export function registerBaseRowsPatchTools(
  server: McpServer,
  runtime: BaseRowsPatchRuntime | undefined,
  headless?: HeadlessBaseRowsPatch,
) {
  if (!runtime && !headless) return;
  server.registerTool(
    "bases_rows_patch_plan",
    {
      description: headless ? "Seal top-level property patches for 1–16 exact Markdown rows with existing frontmatter in one Base table view. The local authority checks the Base and view filters and refuses unsupported syntax. No note is written." :
        "Seal a property patch for one exact existing Markdown row in an explicit Base/view. Uses a complete, warning-free supported-filter Bridge snapshot (max 500 rows, freshness unknown), not a native engine guarantee. No note write, creation or deletion. Reuses the durable note CAS journal.",
      inputSchema: headless ? validatedByHandler(BatchPlan) : validatedByHandler(Plan),
      annotations: GOVERNED_PLAN_TOOL_ANNOTATIONS,
    },
    (params: unknown) =>
      run("bases_rows_patch_plan", () =>
        headless ? headless.plan(parseToolInput(BatchPlan, params, publicInputMessages) as HeadlessBaseRowsInput)
          : runtime!.plan(parseToolInput(Plan, params, publicInputMessages) as BaseRowsPatchInput),
      ),
  );
  server.registerTool(
    "bases_rows_patch_apply",
    {
      description: headless ? "Preflight all sealed rows under their locks, then publish each note with its own CAS and journal receipt. No multi-file atomic commit. A conflicted preflight writes no rows. Use status and recover after an interruption." :
        "Revalidate the sealed Base and selected path, then apply one note-content CAS. Top-level set/delete only. No Base write or multi-file transaction. Waits within the sealed note observation window, using a supported completion signal when available; a still-pending signal returns applying for later status. Unknown or completed attempts are observed, never blindly replayed; no synthetic recovery.",
      inputSchema: mcpSchema(Apply.shape),
      annotations: {
        ...GOVERNED_MUTATION_TOOL_ANNOTATIONS,
        destructiveHint: false,
      },
    },
    (params) =>
      run("bases_rows_patch_apply", () => {
        const p = Apply.parse(params);
        return (headless ?? runtime)!.apply(p.planRef, p.idempotencyKey);
      }),
  );
  server.registerTool(
    "bases_rows_patch_status",
    {
      description: headless ? "Reconcile a sealed headless batch and report each row's durable state. Status does not start unattempted rows." :
        "Observe/reconcile the durable row patch without changing any note. Reports note postflight, not continued view membership; a patched row may legitimately leave the view. Does not expose internal child recovery or private idempotency keys.",
      inputSchema: mcpSchema(Status.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    (params) =>
      run("bases_rows_patch_status", () =>
        (headless ?? runtime)!.status(Status.parse(params).planRef),
      ),
  );
  if (headless) server.registerTool("bases_rows_patch_recover", {
    description: "Resume the same interrupted headless batch after checking its remaining note hashes and Base. Never replay a verified publication. Pass the original planRef and idempotencyKey.",
    inputSchema: mcpSchema(Apply.shape),
    annotations: { ...GOVERNED_MUTATION_TOOL_ANNOTATIONS, destructiveHint: false },
  }, params => run("bases_rows_patch_recover", () => {
    const p = Apply.parse(params);
    return headless.recover(p.planRef, p.idempotencyKey);
  }));
}
