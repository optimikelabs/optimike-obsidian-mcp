import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import {
  OperonAdoptTaskSchema,
  OperonCreatePeriodicTaskSchema,
  OperonUpdatePeriodicSchedulingSchema,
  OperonConvertTaskSchema,
  OperonConvertTaskInputSchema,
  OperonCreateTaskSchema,
  OperonCreateTaskInputSchema,
  OperonFilterQuerySchema,
  FilesystemOperonFilterQuerySchema,
  OperonRelocateTaskSchema,
  OperonRecoverMutationInputSchema,
  OperonRecoverMutationSchema,
  OperonPendingRecoveriesInputSchema,
  OperonTaskFinderSchema,
  OperonResolveTaskSchema,
  OperonRelationshipsSchema,
  OperonContextSchema,
  OperonContextInputSchema,
  OperonQuerySchema,
  OperonTransitionTaskSchema,
  OperonTransitionTaskInputSchema,
  OperonUpdateTaskSchema,
  OperonUpdateTasksSchema,
  OperonSetPinnedSchema,
  OperonSetRelationshipsSchema,
  OperonSetRelationshipsInputSchema,
  OperonUpdateRecurrenceSchema,
} from "../../../services/operon/contract.js";
import { config } from "../../../config/index.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import {
  configuredFilesystemOperonReads,
  filesystemOperonService,
  type FilesystemOperonService,
} from "../../../services/operon/filesystemService.js";
import { OPERON_FILESYSTEM_READ_META } from "../../toolProfiles.js";
import { OperonService } from "../../../services/operon/service.js";
import { obsidianConnectionReason } from "../../../services/obsidianConnectionRefusals.js";
import { McpError } from "../../../types-global/errors.js";
import { ErrorHandler, publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import { mcpSchema } from "../../mcpSchema.js";
import { OperonResponseModeField, operonResponseText } from "./compactResponse.js";

const ForceRefreshSchema = z.object({
  forceRefresh: z.boolean().optional().default(false),
  ...OperonResponseModeField,
});

const GetTaskSchema = z.object({
  operonId: z.string().min(1),
  includeProperties: z.boolean().optional().default(false),
  forceRefresh: z.boolean().optional().default(false),
  ...OperonResponseModeField,
});

// Keep the advertised schema, and let the filesystem reader validate the raw
// request so a refused filter keeps the same provenance as successful reads.
function filesystemReadInput<S extends z.ZodRawShape>(shape: S) {
  const advertised = mcpSchema(shape);
  return {
    "~standard": {
      ...advertised["~standard"],
      validate: (input: unknown) => ({ value: input as z.output<z.ZodObject<S>> }),
    },
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MUTATION_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const DESTRUCTIVE_MUTATION_ANNOTATIONS = {
  ...MUTATION_ANNOTATIONS,
  destructiveHint: true,
} as const;

/** A raw request failure keeps its error code and gains the reason, when it is known. */
function namedConnectionFailure(error: unknown): unknown {
  const reasonCode = obsidianConnectionReason(error);
  return reasonCode
    ? new McpError(ErrorHandler.determineErrorCode(error), "The Operon Bridge could not be reached.", { reasonCode })
    : error;
}

async function runTool(
  toolName: string,
  params: unknown,
  operation: () => Promise<unknown>,
  filesystem?: FilesystemOperonService,
) {
  try {
    const result = await operation();
    return {
      content: [
        {
          type: "text" as const,
          text: operonResponseText(toolName, params, result),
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
            {
              ...filesystem?.provenance(error),
              ...publicMcpToolErrorPayload(namedConnectionFailure(error), {
                operation: toolName,
                toolName,
                params,
              }),
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }
}

/**
 * Recovery fails closed whenever the mutation allowlist is configured (records
 * carry no route evidence). The tools stay discoverable, as for every policy
 * refusal, but their description says so up front instead of leaving the agent
 * to learn it from a refusal.
 */
const RECOVERY_BLOCKED_NOTICE =
  "UNAVAILABLE in this runtime: OPERON_MUTATION_ALLOWED_PATH_PREFIXES is set, so every call is refused with reasonCode operon_recovery_blocked_by_path_scope (a refusal, not an empty list; retrying cannot succeed). Do not call it; ask the vault owner to review uncertain Operon mutations. ";

/** Shared by the two task-list tools, with and without Obsidian. */
const TASK_COUNT_GUIDANCE =
  " Use this tool to count or list tasks by status, date or priority: total is the count, even when the page is shorter. A text search in notes does not count tasks correctly. statuses accepts the full value (\"Project.Planned\") or the visible label (\"Planned\", in every pipeline that has it); an unknown status is named in the answer with the known ones, never a silent 0.";

export async function registerOperonTools(server: McpServer, cache?: VaultCacheService, readsOnly = false): Promise<void> {
  const filesystem = configuredFilesystemOperonReads() ? filesystemOperonService(cache) : undefined;
  const service = new OperonService();
  const reader = filesystem ?? service;
  const runRead: typeof runTool = (name, params, operation) => runTool(name, params, operation, filesystem);
  const recoveryNotice =
    config.operonMutationAllowedPathPrefixes.length > 0
      ? RECOVERY_BLOCKED_NOTICE
      : "";
  server.registerTool(
    "operon_status",
    {
      description: filesystem
        ? "Report the local Operon settings and filesystem cache readiness. forceRefresh rebuilds the shared cache."
        : "Inspect the live Optimike Operon Bridge and the persisted MCP snapshot. forceRefresh=true rebuilds the snapshot only when Obsidian Desktop, Local REST API, Operon, and the Bridge are available. This surface is read-only.",
      inputSchema: mcpSchema(ForceRefreshSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof ForceRefreshSchema>) =>
      runRead("operon_status", params, () =>
        reader.status(params.forceRefresh),
      ),
  );
  server.registerTool(
    "operon_get_configuration",
    {
      description: filesystem
        ? "Read task-semantic Operon settings stored in the synchronized vault copy."
        : "Read the task-semantic Operon configuration from the live plugin runtime: language, stable workflow/status IDs, priority definitions, canonical-to-visible key mappings, creation targets/templates, task automations, excluded folders, and documentation location. A saved-filter catalog is included only when the official runtime exposes one. Falls back only to an explicitly stale persisted snapshot.",
      inputSchema: mcpSchema(ForceRefreshSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof ForceRefreshSchema>) =>
      runRead("operon_get_configuration", params, () =>
        reader.configuration(params.forceRefresh),
      ),
  );
  server.registerTool(
    "operon_list_tasks",
    {
      description: filesystem
        ? "List tasks decoded from the local Operon format. Supports pagination and returns filesystem provenance." + TASK_COUNT_GUIDANCE
        : "List Operon tasks from a live-generation-validated snapshot or an explicitly stale persisted fallback. Supports pagination and optional filters. No task mutation is performed." + TASK_COUNT_GUIDANCE,
      inputSchema: filesystem
        ? filesystemReadInput(OperonQuerySchema.shape)
        : mcpSchema(OperonQuerySchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (
      params: z.infer<typeof OperonQuerySchema>,
      ctx?: { mcpReq?: { signal?: AbortSignal } },
    ) =>
      runRead("operon_list_tasks", params, () =>
        reader.query(params, ctx?.mcpReq?.signal),
      ),
  );
  server.registerTool(
    "operon_query_tasks",
    {
      description: filesystem
        ? "Query local Operon tasks with supported fields, dates, relations and list membership. Unsupported fields are refused." + TASK_COUNT_GUIDANCE
        : "Query Operon tasks by identity, text, source, checkbox, stable workflow/status IDs, visible workflow labels, priority, tier, path, tags, parent, dates, canonical/custom fields, or unmanaged file-task properties. Prefer pipelineIds/statusIds from operon_get_configuration so UI language changes do not break automations. fieldEquals matches a whole value (a list only in full and in order); use fieldIncludes for list membership, e.g. fieldIncludes: { assignees: \"Claude\" }. Responses always declare source and freshness." + TASK_COUNT_GUIDANCE,
      inputSchema: filesystem
        ? filesystemReadInput(OperonQuerySchema.shape)
        : mcpSchema(OperonQuerySchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (
      params: z.infer<typeof OperonQuerySchema>,
      ctx?: { mcpReq?: { signal?: AbortSignal } },
    ) =>
      runRead("operon_query_tasks", params, () =>
        reader.query(params, ctx?.mcpReq?.signal),
      ),
  );
  server.registerTool(
    "operon_query_saved_filter",
    {
      description: filesystem
        ? "Saved Operon filters require the live Obsidian Desktop Bridge. Without it, this tool always refuses with operon_filesystem_desktop_required; use operon_query_tasks for local reads."
        : "Evaluate one saved Operon filter through Operon's native filter engine. filterSetId must be an exact ID obtained from Operon's UI/configuration or an operator workflow; Operon 3.2 can execute a filter but does not expose the saved-filter catalog through its official Developer API. optional scopePath limits results to one note or folder. This capability is live-only because headless snapshots cannot reproduce plugin filter semantics.",
      inputSchema: filesystem
        ? filesystemReadInput(FilesystemOperonFilterQuerySchema.shape)
        : mcpSchema(OperonFilterQuerySchema.shape),
      ...(filesystem && { _meta: { [OPERON_FILESYSTEM_READ_META]: true } }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonFilterQuerySchema> & { forceRefresh?: boolean }) =>
      runRead("operon_query_saved_filter", params, () =>
        reader.querySavedFilter(params),
      ),
  );
  if (readsOnly) return;
  server.registerTool(
    "operon_get_task",
    {
      description: filesystem
        ? "Read one local Operon task by stable operonId. Its revision describes the filesystem read authority."
        : "Read one Operon task by stable operonId: from the live-generation-validated snapshot when it is current, otherwise from a live single-task read fenced on the same index generation, or from the last persisted stale fallback.",
      inputSchema: mcpSchema(GetTaskSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (
      params: z.infer<typeof GetTaskSchema>,
      ctx?: { mcpReq?: { signal?: AbortSignal } },
    ) =>
      runRead("operon_get_task", params, () =>
        reader.getTask(params, ctx?.mcpReq?.signal),
      ),
  );
  server.registerTool(
    "operon_validate",
    {
      description: filesystem
        ? "Check the local Operon inventory for duplicate IDs, workflow mismatches and unresolved relationships."
        : "Validate the live Operon duplicate/source/workflow graph when available, otherwise run a limited snapshot-only validation and state its limitations.",
      inputSchema: mcpSchema(ForceRefreshSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof ForceRefreshSchema>) =>
      runRead("operon_validate", params, () =>
        reader.validate(params.forceRefresh),
      ),
  );

  server.registerTool(
    "operon_get_diagnostics",
    {
      description:
        "Read the loaded Operon's native runtime diagnostics through Developer API V1. Use this for lifecycle, persistence, capability/grant, catalog, and transport diagnosis; it never modifies the vault. result.health.admission describes the diagnostics-only session (writes is always false there); result.bridgeSession.admission, when present, describes the Bridge session used for mutations.",
      inputSchema: mcpSchema(z.object({})),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () =>
      runTool("operon_get_diagnostics", {}, () => service.diagnostics()),
  );
  server.registerTool(
    "operon_find_tasks",
    {
      description:
        "Run Operon's native ranked task/project finder with bounded filters, scopes, representations, project mode, cursor, and at most 50 rows. Prefer this over broad text query when ranking, overdue/today/recent scope, or project-tree counts matter.",
      inputSchema: mcpSchema(OperonTaskFinderSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonTaskFinderSchema>) =>
      runTool("operon_find_tasks", params, () => service.findTasks(params)),
  );
  server.registerTool(
    "operon_resolve_task",
    {
      description:
        "Resolve an Operon task selector through the native entity resolver and return resolved, ambiguous, or not-found with bounded candidates. Use before acting when you have a path, note name, locator, search phrase, or uncertain identity instead of guessing an operonId.",
      inputSchema: mcpSchema(OperonResolveTaskSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonResolveTaskSchema>) =>
      runTool("operon_resolve_task", params, () => service.resolveTask(params)),
  );
  server.registerTool(
    "operon_get_relationships",
    {
      description: filesystem
        ? "Read explicit and derived Operon relationships stored in the vault copy. Desktop-inferred edges require the live Bridge."
        : "Read the bounded native relationship graph for one stable operonId, including explicit, derived, and inferred edges plus hydrated task summaries. Depth is capped at 3 and results at 100.",
      inputSchema: filesystem
        ? filesystemReadInput(OperonRelationshipsSchema.shape)
        : mcpSchema(OperonRelationshipsSchema.shape),
      ...(filesystem && { _meta: { [OPERON_FILESYSTEM_READ_META]: true } }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonRelationshipsSchema>) =>
      runRead("operon_get_relationships", params, () =>
        reader.relationships(params),
      ),
  );
  server.registerTool(
    "operon_build_context",
    {
      description:
        "Build a bounded native Operon context pack for exact-task, neighborhood, project analysis, planning workload, or creation context. Only notes, links, and custom fields may be hydrated; source Markdown, tracker history, reminders, placement, and mutation-readiness packs are intentionally excluded.",
      inputSchema: mcpSchema(OperonContextInputSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonContextSchema>) =>
      runTool("operon_build_context", params, () => service.context(params)),
  );

  server.registerTool(
    "operon_get_timer_state",
    {
      description:
        "Read Operon's native active timer and in-flight timer transition state. This is observation only; timer start, stop, and session edits remain operator-controlled outside MCP.",
      inputSchema: mcpSchema(z.object({})),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => runTool("operon_get_timer_state", {}, () => service.timers()),
  );
  server.registerTool(
    "operon_adopt_task",
    {
      description:
        "Adopt one existing plain Markdown or Obsidian Tasks checkbox in place through Operon's official sealed task-workflow preview/apply contract. Requires an exact one-based line and expectedLine precondition, plus idempotencyKey; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. No raw Markdown or CLI fallback exists.",
      inputSchema: mcpSchema(OperonAdoptTaskSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonAdoptTaskSchema>) =>
      runTool("operon_adopt_task", params, () => service.adoptTask(params)),
  );
  server.registerTool(
    "operon_create_periodic_task",
    {
      description:
        "Create exactly one inline Operon task in the configured Daily or Weekly Note through Operon's sealed periodic-note workflow. Operon owns routing, templates, container identity and receipts; routeDate is optional and distinct from an initial fields.dateScheduled value. Later dateScheduled changes must use operon_update_periodic_scheduling. dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. Apply requires the live Bridge, idempotency and the periodicCreate capability.",
      inputSchema: mcpSchema(OperonCreatePeriodicTaskSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonCreatePeriodicTaskSchema>) =>
      runTool("operon_create_periodic_task", params, () =>
        service.createPeriodicTask(params),
      ),
  );
  server.registerTool(
    "operon_update_periodic_scheduling",
    {
      description:
        "Set or clear dateScheduled for one exact Operon task. The Bridge first uses Operon's ordinary typed update path and escalates to the sealed periodic-update workflow only when Operon proves Daily/Weekly parent realignment is required. Use this tool, not operon_update_task, for every dateScheduled change. expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema(OperonUpdatePeriodicSchedulingSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonUpdatePeriodicSchedulingSchema>) =>
      runTool("operon_update_periodic_scheduling", params, () =>
        service.updatePeriodicScheduling(params),
      ),
  );
  server.registerTool(
    "operon_create_task",
    {
      description:
        "Create an Operon inline or file task through the loaded engine's supported official API. task.targetPath is the destination Markdown note of an inline task. A file task always goes to Operon's configured file-task folder: do not pass targetPath or targetFolder. targetFolder is legacy-only and rejected by official Developer API V1. fields.related takes Operon task ids; note links go in fields.links. taskFolder is not a supported argument. dateScheduled is reserved for operon_update_periodic_scheduling. dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. Apply requires the live Bridge and an idempotencyKey; no raw Markdown fallback exists.",
      // Keep business refinements in the service, so their safe diagnostics
      // reach the application boundary instead of an opaque SDK refusal.
      inputSchema: mcpSchema(OperonCreateTaskInputSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonCreateTaskSchema>) =>
      runTool("operon_create_task", params, () => service.createTask(params)),
  );
  server.registerTool(
    "operon_set_pinned",
    {
      description:
        "Pin or unpin one exact Operon task in plugin data through Developer API V1. Requests a separate pin session on first use; approve pending capabilities in Operon settings. expectedRevision protects the exact target. dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. Native sealed postflight verifies pinned state; read pins through operon_query_saved_filter.",
      inputSchema: mcpSchema(OperonSetPinnedSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonSetPinnedSchema>) =>
      runTool("operon_set_pinned", params, () => service.setPinned(params)),
  );
  server.registerTool(
    "operon_update_tasks",
    {
      description:
        "Update managed fields on 2 to 64 distinct exact Operon tasks in one sealed Developer API update-batch plan. Each item needs operonId, expectedRevision and patch, with the same field rules as operon_update_task. A stale revision refuses the whole plan. No unmanaged properties, scheduled dates, relationships or recurrence changes. dryRun defaults to true; use one idempotencyKey for the dry-run and a new one for the apply (otherwise idempotency_key_reused).",
      inputSchema: mcpSchema(OperonUpdateTasksSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonUpdateTasksSchema>) =>
      runTool("operon_update_tasks", params, () => service.updateTasks(params)),
  );
  server.registerTool(
    "operon_update_task",
    {
      description:
        "Change the due date (dateDue, deadline) or other fields of an existing Operon task. Update exactly one ordinary Operon mutation group: description, managed fields/tags, or one unmanaged file property. Do not use this tool for dateScheduled (use operon_update_periodic_scheduling), relationships (use operon_set_relationships), or recurrence fields (use operon_update_recurrence). expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema({ ...OperonUpdateTaskSchema.shape, ...OperonResponseModeField }),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonUpdateTaskSchema>) =>
      runTool("operon_update_task", params, () => service.updateTask(params)),
  );
  server.registerTool(
    "operon_transition_task",
    {
      description:
        "Transition an Operon task through Operon's dependency, recurrence, aggregate, and workflow guards. Prefer stable statusId from operon_get_configuration; exact configured status remains supported. To complete, cancel or reopen without naming a status, pass intent (complete | cancel | reopen): it resolves to the matching status of the task's own pipeline. expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema(OperonTransitionTaskInputSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonTransitionTaskSchema>) =>
      runTool("operon_transition_task", params, () =>
        service.transitionTask(params),
      ),
  );
  server.registerTool(
    "operon_convert_task",
    {
      description:
        "Convert an Operon task between inline and file forms through Operon's transition-safe conversion path. Apply is destructive and requires MCP_WRITE_MODE=full; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema(OperonConvertTaskInputSchema.shape),
      annotations: DESTRUCTIVE_MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonConvertTaskSchema>) =>
      runTool("operon_convert_task", params, () => service.convertTask(params)),
  );
  server.registerTool(
    "operon_relocate_task",
    {
      description:
        "Move one inline Operon task to another Markdown note while preserving operonId. expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. Both Bridge and MCP mutation opt-ins must be enabled for apply.",
      inputSchema: mcpSchema(OperonRelocateTaskSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonRelocateTaskSchema>) =>
      runTool("operon_relocate_task", params, () =>
        service.relocateTask(params),
      ),
  );
  server.registerTool(
    "operon_set_relationships",
    {
      description:
        "Replace or explicitly clear parentTask, blocking, or blockedBy through Operon Developer API V1. The tool rejects duplicate, self, and contradictory dependency targets; expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema(OperonSetRelationshipsInputSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonSetRelationshipsSchema>) =>
      runTool("operon_set_relationships", params, () =>
        service.setRelationships(params),
      ),
  );
  server.registerTool(
    "operon_update_recurrence",
    {
      description:
        "Set or explicitly clear the recurrence rule for a repeating Operon task or a task that should repeat. Update the rule and its official temporal fields, except dateScheduled, for this-task or this-and-following. dateScheduled is reserved for operon_update_periodic_scheduling. This apply is reserved for full write policy; expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema(OperonUpdateRecurrenceSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonUpdateRecurrenceSchema>) =>
      runTool("operon_update_recurrence", params, () =>
        service.updateRecurrence(params),
      ),
  );
  server.registerTool(
    "operon_list_pending_recoveries",
    {
      description:
        recoveryNotice +
        "List durable official Operon Developer API mutation recoveries. Read-only: it does not retry or apply anything. Blocked when OPERON_MUTATION_ALLOWED_PATH_PREFIXES is nonempty because recovery records lack canonical route evidence; a refusal is not an empty recovery list. Preserve any known recoveryRef, inspect the affected task with authorized reads, and do not replay the original mutation or relax the allowlist to bypass this gate. When permitted, use the returned recoveryRef only with operon_recover_mutation after inspecting the uncertain outcome.",
      inputSchema: mcpSchema(OperonPendingRecoveriesInputSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonPendingRecoveriesInputSchema>) =>
      runTool("operon_list_pending_recoveries", params, () =>
        service.pendingRecoveries(params),
      ),
  );
  server.registerTool(
    "operon_recover_mutation",
    {
      description:
        recoveryNotice +
        "Recover exactly one uncertain official Operon mutation by recoveryRef. Set recovery.kind=developer-api for legacy official recovery, or use the exact task-workflow kind returned by pending state and optionally echo its planDigest. This replays the same durable plan only; it never constructs a new mutation. Requires idempotencyKey, OPERON_MUTATIONS_ENABLED=true, MCP_WRITE_MODE=full, and an empty OPERON_MUTATION_ALLOWED_PATH_PREFIXES because current recovery records do not prove their route.",
      inputSchema: mcpSchema(OperonRecoverMutationInputSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonRecoverMutationSchema>) =>
      runTool("operon_recover_mutation", params, () =>
        service.recoverMutation(params),
      ),
  );
}
