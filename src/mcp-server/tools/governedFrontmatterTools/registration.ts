import {
  GovernedResponseFields,
  governedResponse,
} from "../../../services/governedResponse.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import {
  GOVERNED_MUTATION_TOOL_ANNOTATIONS,
  GOVERNED_PLAN_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from "../../toolAnnotations.js";
import {
  GovernedFrontmatterRuntime,
  type GovernedFrontmatterPlanInput,
} from "../../../services/frontmatterProjectionRuntime.js";
import type { FrontmatterJsonValue } from "../../../services/frontmatterPatchCompiler.js";
import type { GovernedNoteReplaceRuntime } from "../governedNoteReplaceTools/runtime.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import { preparationPlanRejection } from "../../../services/obsidianFrontmatterFormat.js";
import { mcpSchema } from "../../mcpSchema.js";

const JsonValueSchema: z.ZodType<FrontmatterJsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string().max(262_144),
    z.array(JsonValueSchema).max(256),
    z
      .record(JsonValueSchema)
      .refine(
        (value) => Object.keys(value).length <= 256,
        "Frontmatter objects support at most 256 keys.",
      ),
  ]),
);

export const FrontmatterOperationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set"),
    key: z.string().min(1).max(256),
    value: JsonValueSchema,
  }),
  z.object({
    op: z.literal("delete"),
    key: z.string().min(1).max(256),
  }),
]);

const PlanSchema = z.object({
  ...GovernedResponseFields,
  path: z
    .string()
    .min(1)
    .max(1024)
    .describe("Vault-relative path of one existing Markdown note."),
  operations: z
    .array(FrontmatterOperationSchema)
    .min(1)
    .max(64)
    .describe(
      "Bounded top-level set/delete intentions. Each key may appear at most once; unsupported YAML fails closed.",
    ),
  idempotencyKey: z
    .string()
    .min(1)
    .max(256)
    .describe("Caller-owned key binding one canonical frontmatter intent."),
});

const ApplySchema = z.object({
  ...GovernedResponseFields,
  completionMode: z
    .enum(["deferred", "verified"])
    .optional()
    .describe(
      "Default deferred: return after the CAS attempt, with postflight.checkAfter when date settlement is pending. Call status at or after that time; only committed/verified certifies success. verified waits within the sealed observation window and can exceed client timeouts; a still-pending completion signal returns applying for later status.",
    ),
  planRef: z
    .string()
    .min(1)
    .describe("Opaque reference returned by obsidian_frontmatter_patch_plan."),
  idempotencyKey: z
    .string()
    .min(1)
    .max(256)
    .describe("The exact public idempotency key bound during planning."),
});

const StatusSchema = z.object({
  ...GovernedResponseFields,
  planRef: z
    .string()
    .min(1)
    .describe("Opaque reference returned by obsidian_frontmatter_patch_plan."),
});

async function runTool(
  toolName: string,
  params: unknown,
  operation: () => Promise<unknown>,
) {
  try {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            await governedResponse(toolName, params, operation),
            null,
            (params as { responseMode?: string })?.responseMode !== "detailed"
              ? undefined
              : 2,
          ),
        },
      ],
      isError: false,
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            (toolName === "obsidian_frontmatter_patch_plan" ? preparationPlanRejection(error) : undefined) ?? publicMcpToolErrorPayload(error, {
              operation: toolName,
              toolName,
              params,
            }),
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }
}

export async function registerGovernedFrontmatterTools(
  server: McpServer,
  noteRuntime: GovernedNoteReplaceRuntime | undefined,
): Promise<void> {
  if (!noteRuntime) return;
  const runtime = new GovernedFrontmatterRuntime(noteRuntime);
  server.registerTool(
    "obsidian_frontmatter_patch_plan",
    {
      description:
        noteRuntime.planningOnly ? "Seal a top-level Markdown frontmatter patch against the exact path and base. Dates are prepared in the sealed bytes. The vault is unchanged." :
        "Plan a patch of top-level frontmatter keys in one existing Markdown note. Values use Obsidian's native format. Existing noncanonical frontmatter is normalized in the sealed plan and announced in frontmatterFormat.normalization; type issues are warnings. After that normalization only authorized ranges change. It returns an opaque planRef without applying the requested patch. Missing creation dates may first be prepared by the active vault date manager, with normalization reported in datePreparation. A Bridge that cannot prove the added creation date refuses with date_preparation_bridge_upgrade_required before any change (ask the vault owner to update the Atomic Write Bridge); date_preparation_unverified names the failed check in preparationCheck.",
      inputSchema: mcpSchema(PlanSchema.shape),
      annotations: GOVERNED_PLAN_TOOL_ANNOTATIONS,
    },
    async (params: GovernedFrontmatterPlanInput) =>
      runTool("obsidian_frontmatter_patch_plan", params, () =>
        runtime.plan(params),
      ),
  );
  if (noteRuntime.applies("frontmatter-patch")) {
    server.registerTool(
      "obsidian_frontmatter_patch_apply",
      {
        description:
          "Apply only the exact sealed frontmatter plan. The target, operations, compiled Markdown, hashes, and projection proof cannot be replaced after planning. After a lost response call status, not a new mutation.",
        inputSchema: mcpSchema(ApplySchema.shape),
        annotations: GOVERNED_MUTATION_TOOL_ANNOTATIONS,
      },
      async (params: z.infer<typeof ApplySchema>) =>
        runTool("obsidian_frontmatter_patch_apply", params, () =>
          runtime.apply(
            params.planRef,
            params.idempotencyKey,
            params.completionMode,
          ),
        ),
    );
  }
  server.registerTool(
    "obsidian_frontmatter_patch_status",
    {
      description:
        "Read and reconcile the durable status of one governed frontmatter plan without executing a new mutation.",
      inputSchema: mcpSchema(StatusSchema.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (params: z.infer<typeof StatusSchema>) =>
      runTool("obsidian_frontmatter_patch_status", params, () =>
        runtime.status(params.planRef),
      ),
  );
  if (noteRuntime.applies("frontmatter-patch")) {
    server.registerTool(
      "obsidian_frontmatter_patch_recover",
      {
        description: noteRuntime.planningOnly
          ? "Settle the exact same sealed frontmatter plan after an uncertain outcome (a lost response or a stopped worker): under the vault lock, the worker's recovery reads the note and its staging file and settles from them with the save journal's proof, without writing the note again. It is not undo; obsidian_frontmatter_patch_status only reads."
          : "Recover the exact same sealed frontmatter plan after an uncertain outcome. Recovery inherits P0 fencing and reconciliation; it is not undo and accepts no new patch intent.",
        inputSchema: mcpSchema(ApplySchema.shape),
        annotations: GOVERNED_MUTATION_TOOL_ANNOTATIONS,
      },
      async (params: z.infer<typeof ApplySchema>) =>
        runTool("obsidian_frontmatter_patch_recover", params, () =>
          runtime.recover(
            params.planRef,
            params.idempotencyKey,
            params.completionMode,
          ),
        ),
    );
  }
}
