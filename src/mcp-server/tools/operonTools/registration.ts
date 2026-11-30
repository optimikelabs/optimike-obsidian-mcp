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
import { filesystemOperonService, type FilesystemOperonService } from "../../../services/operon/filesystemService.js";
import { FilesystemOperonMutations } from "../../../services/operon/filesystemMutations.js";
import { unsupportedFilesystemMutation } from "../../../services/operon/filesystemMutationFormat.js";
import type { GovernedNoteReplaceRuntime } from "../governedNoteReplaceTools/runtime.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import { OperonService } from "../../../services/operon/service.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import { mcpSchema, mcpSchemaWithPublicValidation } from "../../mcpSchema.js";

const ForceRefreshSchema = z.object({
  forceRefresh: z.boolean().optional().default(false),
});

const GetTaskSchema = z.object({
  operonId: z.string().min(1),
  includeProperties: z.boolean().optional().default(false),
  forceRefresh: z.boolean().optional().default(false),
});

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
        { type: "text" as const, text: JSON.stringify(result, null, 2) },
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
              ...filesystem?.provenance(),
              ...publicMcpToolErrorPayload(error, {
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

export async function registerOperonTools(
  server: McpServer, headless = false, cache?: VaultCacheService, notes?: GovernedNoteReplaceRuntime,
): Promise<void> {
  const filesystem = headless ? filesystemOperonService(cache) : undefined;
  const runRead: typeof runTool = (name, params, operation) => runTool(name, params, operation, filesystem);
  const service = new OperonService();
  const reader = filesystem ?? service;
  const filesystemWriteMode = headless && config.obsidianRuntimeMode === "headless-filesystem";
  const runMutation = filesystemWriteMode ? runRead : runTool;
  const writer = filesystem && cache && notes?.isFilesystem && filesystemWriteMode
    ? new FilesystemOperonMutations(filesystem, notes) : undefined;
  const mutations = writer ?? service;
  const liveOnly = (reason: string, action: () => Promise<unknown>) => async () => {
    if (!headless) return action();
    if (filesystemWriteMode) return unsupportedFilesystemMutation(reason);
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The Operon mutation requires the live Desktop Bridge.");
  };
  const availableMutation = (operation: () => Promise<unknown>) => writer ? operation : liveOnly(
    "This operation requires the governed headless-filesystem mode with a shared vault cache, or the live Desktop Bridge.",
    operation,
  );
  const recoveryNotice =
    config.operonMutationAllowedPathPrefixes.length > 0
      ? RECOVERY_BLOCKED_NOTICE
      : "";
  server.registerTool(
    "operon_status",
    {
      description: filesystem
        ? "Report filesystem Operon readiness, shared-cache freshness and task count. forceRefresh refreshes the shared cache from the vault copy."
        : "Inspect the live Optimike Operon Bridge and the persisted MCP snapshot. forceRefresh=true rebuilds the snapshot only when Obsidian Desktop, Local REST API, Operon, and the Bridge are available. This surface is read-only.",
      inputSchema: mcpSchema(ForceRefreshSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof ForceRefreshSchema>) =>
      runRead("operon_status", params, () =>
        (writer ?? reader).status(params.forceRefresh),
      ),
  );
  server.registerTool(
    "operon_get_configuration",
    {
      description: filesystem
        ? "Read the synchronized Operon settings, including workflow IDs, field mappings and available saved-filter definitions."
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
        ? "List and filter filesystem-indexed Operon tasks with shared-cache freshness and pagination."
        : "List Operon tasks from a live-generation-validated snapshot or an explicitly stale persisted fallback. Supports pagination and optional filters. No task mutation is performed.",
      inputSchema: mcpSchema(OperonQuerySchema.shape),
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
        ? "Query filesystem-indexed Operon tasks by stable IDs, status, dates, fields and file properties."
        : "Query Operon tasks by identity, text, source, checkbox, stable workflow/status IDs, visible workflow labels, priority, tier, path, tags, parent, dates, canonical/custom fields, or unmanaged file-task properties. Prefer pipelineIds/statusIds from operon_get_configuration so UI language changes do not break automations. fieldEquals matches a whole value (a list only in full and in order); use fieldIncludes for list membership, e.g. fieldIncludes: { assignees: \"Claude\" }. Responses always declare source and freshness.",
      inputSchema: mcpSchema(OperonQuerySchema.shape),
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
        ? "Evaluate a saved Operon filter by exact ID using synchronized settings. Unsupported conditions require the Desktop Bridge."
        : "Evaluate one saved Operon filter through Operon's native filter engine. filterSetId must be an exact ID obtained from Operon's UI/configuration or an operator workflow; Operon 3.2 can execute a filter but does not expose the saved-filter catalog through its official Developer API. optional scopePath limits results to one note or folder. This capability is live-only because headless snapshots cannot reproduce plugin filter semantics.",
      inputSchema: mcpSchema(OperonFilterQuerySchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonFilterQuerySchema>) =>
      runRead("operon_query_saved_filter", params, () =>
        reader.querySavedFilter(params),
      ),
  );
  server.registerTool(
    "operon_get_task",
    {
      description: filesystem
        ? "Read one filesystem-indexed Operon task by its stable operonId."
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
        ? "Check filesystem Operon tasks for duplicate IDs, workflow mismatches and unresolved relationships."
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
      description: filesystem
        ? "Find filesystem-indexed Operon tasks and projects by text, workflow, dates or scope. Ranking is local to the filesystem reader."
        : "Run Operon's native ranked task/project finder with bounded filters, scopes, representations, project mode, cursor, and at most 50 rows. Prefer this over broad text query when ranking, overdue/today/recent scope, or project-tree counts matter.",
      inputSchema: mcpSchema(OperonTaskFinderSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonTaskFinderSchema>) =>
      runRead("operon_find_tasks", params, () => reader.findTasks(params)),
  );
  server.registerTool(
    "operon_resolve_task",
    {
      description: filesystem
        ? "Resolve a filesystem Operon task selector by ID, exact locator, path, note name or local text. Returns resolved, ambiguous or not-found with bounded candidates."
        :
        "Resolve an Operon task selector through the native entity resolver and return resolved, ambiguous, or not-found with bounded candidates. Use before acting when you have a path, note name, locator, search phrase, or uncertain identity instead of guessing an operonId.",
      inputSchema: mcpSchema(OperonResolveTaskSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonResolveTaskSchema>) =>
      runRead("operon_resolve_task", params, () => reader.resolveTask(params)),
  );
  server.registerTool(
    "operon_get_relationships",
    {
      description: filesystem
        ? "Read stored Operon relationships and their derived edges from the shared vault cache. Depth is capped at 3."
        : "Read the bounded native relationship graph for one stable operonId, including explicit, derived, and inferred edges plus hydrated task summaries. Depth is capped at 3 and results at 100.",
      inputSchema: mcpSchema(OperonRelationshipsSchema.shape),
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
      description: filesystem
        ? "Returns an explicit unavailable error because active timer state requires the live Obsidian Desktop Bridge."
        : "Read Operon's native active timer and in-flight timer transition state. This is observation only; timer start, stop, and session edits remain operator-controlled outside MCP.",
      inputSchema: mcpSchema(z.object({})),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => runRead("operon_get_timer_state", {}, () => reader.timers()),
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
      runMutation("operon_adopt_task", params, liveOnly("Adoption needs the native Tasks metadata conversion and sealed workflow.", () => service.adoptTask(params))),
  );
  server.registerTool(
    "operon_create_periodic_task",
    {
      description: writer
        ? "Create a timed inline task in an existing empty Operon-managed ISO Daily or Weekly Note. Requires canonical routes and fields. The route date defaults to the date in datetimeStart. Templates, container tasks and new notes require Desktop."
        : "Create exactly one inline Operon task in the configured Daily or Weekly Note through Operon's sealed periodic-note workflow. Operon owns routing, templates, container identity and receipts; routeDate is optional and distinct from an initial fields.dateScheduled value. Later dateScheduled changes must use operon_update_periodic_scheduling. dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. Apply requires the live Bridge, idempotency and the periodicCreate capability.",
      inputSchema: mcpSchema(OperonCreatePeriodicTaskSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonCreatePeriodicTaskSchema>) =>
      runMutation("operon_create_periodic_task", params, availableMutation(() =>
        mutations.createPeriodicTask(params),
      )),
  );
  server.registerTool(
    "operon_update_periodic_scheduling",
    {
      description: writer
        ? "Set or clear dateScheduled on a standalone inline task with a complete local time slot. Setting the day moves both hours by calendar days. Clearing removes both datetimes. Parent routing requires Desktop."
        : "Set or clear dateScheduled for one exact Operon task. The Bridge first uses Operon's ordinary typed update path and escalates to the sealed periodic-update workflow only when Operon proves Daily/Weekly parent realignment is required. Use this tool, not operon_update_task, for every dateScheduled change. expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema(OperonUpdatePeriodicSchedulingSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonUpdatePeriodicSchedulingSchema>) =>
      runMutation("operon_update_periodic_scheduling", params, availableMutation(() =>
        mutations.updatePeriodicScheduling(params),
      )),
  );
  server.registerTool(
    "operon_create_task",
    {
      description: writer
        ? "Create a standalone inline Operon 4.6.0 task in an explicit existing task.targetPath. Supports portable tags and scalar fields, including local datetimeStart, datetimeEnd and decimal estimate seconds. dryRun defaults to true; use a new idempotencyKey for apply. Apply requires an atomic exchange backend and OPERON_MUTATIONS_ENABLED=true."
        :
        "Create an Operon inline or file task through the loaded engine's supported official API. task.targetPath is the destination Markdown note of an inline task. A file task always goes to Operon's configured file-task folder: do not pass targetPath or targetFolder. targetFolder is legacy-only and rejected by official Developer API V1. fields.related takes Operon task ids; note links go in fields.links. taskFolder is not a supported argument. dateScheduled is reserved for operon_update_periodic_scheduling. dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. Apply requires the live Bridge and an idempotencyKey; no raw Markdown fallback exists.",
      // Keep business refinements in the service, so their safe diagnostics
      // reach the application boundary instead of an opaque SDK refusal.
      inputSchema: mcpSchemaWithPublicValidation(OperonCreateTaskInputSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonCreateTaskSchema>) =>
      runMutation("operon_create_task", params, availableMutation(() => mutations.createTask(params))),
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
      runMutation("operon_set_pinned", params, liveOnly("Pins require Operon's sealed plugin-data transaction.", () => service.setPinned(params))),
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
      runMutation("operon_update_tasks", params, liveOnly("Batch updates require a native batch proof across all sources.", () => service.updateTasks(params))),
  );
  server.registerTool(
    "operon_update_task",
    {
      description: writer
        ? "Update one standalone canonical Operon 4.6.0 task in a sealed filesystem plan. Supports inline description or tags and scalar priority, dateDue, dateStarted, datetimeStart, datetimeEnd and estimate. Use local datetimes and whole seconds as a string. An empty string clears a supported scalar. Updating a time slot can derive other scheduling fields and a configured scheduled status. Use the current filesystem expectedRevision. dryRun defaults to true; use a new idempotencyKey for apply."
        :
        "Change the due date (dateDue, deadline) or other fields of an existing Operon task. Update exactly one ordinary Operon mutation group: description, managed fields/tags, or one unmanaged file property. Do not use this tool for dateScheduled (use operon_update_periodic_scheduling), relationships (use operon_set_relationships), or recurrence fields (use operon_update_recurrence). expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchemaWithPublicValidation(OperonUpdateTaskSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonUpdateTaskSchema>) =>
      runMutation("operon_update_task", params, availableMutation(() => mutations.updateTask(params))),
  );
  server.registerTool(
    "operon_transition_task",
    {
      description: writer
        ? "Transition one standalone canonical Operon 4.6.0 task. Provide one configured statusId, exact status or semantic intent (complete | cancel | reopen) and the current filesystem expectedRevision. Recurrence, dependency and side-effecting transitions require Desktop. dryRun defaults to true; use a new idempotencyKey for apply."
        :
        "Transition an Operon task through Operon's dependency, recurrence, aggregate, and workflow guards. Prefer stable statusId from operon_get_configuration; exact configured status remains supported. To complete, cancel or reopen without naming a status, pass intent (complete | cancel | reopen): it resolves to the matching status of the task's own pipeline. expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchemaWithPublicValidation(OperonTransitionTaskInputSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonTransitionTaskSchema>) =>
      runMutation("operon_transition_task", params, availableMutation(() => mutations.transitionTask(params))),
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
      runMutation("operon_convert_task", params, liveOnly("Conversion requires native source removal, target publication and postflight.", () => service.convertTask(params))),
  );
  server.registerTool(
    "operon_relocate_task",
    {
      description: writer
        ? "Move a standalone timed inline task into the first eligible blank line of another existing plain Markdown note. Apply requires full write mode and seals both note hashes. Recover interruptions with operon_recover_mutation."
        : "Move one inline Operon task to another Markdown note while preserving operonId. expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused. Both Bridge and MCP mutation opt-ins must be enabled for apply.",
      inputSchema: mcpSchema(OperonRelocateTaskSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonRelocateTaskSchema>) =>
      runMutation("operon_relocate_task", params, availableMutation(() =>
        mutations.relocateTask(params),
      )),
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
      runMutation("operon_set_relationships", params, liveOnly("Relationships require reciprocal edge and aggregate updates across affected tasks.", () =>
        service.setRelationships(params),
      )),
  );
  server.registerTool(
    "operon_update_recurrence",
    {
      description: writer
        ? "Change the interval of a registered timed weekly inline series, or add its next unskipped date with changes.skipDate alone and scope this-and-following. Apply requires full write mode. Use different idempotency keys for dry-run and apply."
        : "Set or explicitly clear the recurrence rule for a repeating Operon task or a task that should repeat. Update the rule and its official temporal fields, except dateScheduled, for this-task or this-and-following. dateScheduled is reserved for operon_update_periodic_scheduling. This apply is reserved for full write policy; expectedRevision and idempotencyKey are mandatory; dryRun defaults to true. Use one idempotencyKey for the dry-run and a new one for the apply; reusing the dry-run key returns idempotency_key_reused.",
      inputSchema: mcpSchema(OperonUpdateRecurrenceSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonUpdateRecurrenceSchema>) =>
      runMutation("operon_update_recurrence", params, availableMutation(() =>
        mutations.updateRecurrence(params),
      )),
  );
  server.registerTool(
    "operon_list_pending_recoveries",
    {
      description: writer ? recoveryNotice + "List uncertain sealed filesystem Operon plans. This read does not dispatch a mutation. Use the returned recoveryRef with operon_recover_mutation."
        :
        recoveryNotice +
        "List durable official Operon Developer API mutation recoveries. Read-only: it does not retry or apply anything. Blocked when OPERON_MUTATION_ALLOWED_PATH_PREFIXES is nonempty because recovery records lack canonical route evidence; a refusal is not an empty recovery list. Preserve any known recoveryRef, inspect the affected task with authorized reads, and do not replay the original mutation or relax the allowlist to bypass this gate. When permitted, use the returned recoveryRef only with operon_recover_mutation after inspecting the uncertain outcome.",
      inputSchema: mcpSchema(OperonPendingRecoveriesInputSchema.shape),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonPendingRecoveriesInputSchema>) =>
      runMutation("operon_list_pending_recoveries", params, availableMutation(() => mutations.pendingRecoveries(params))),
  );
  server.registerTool(
    "operon_recover_mutation",
    {
      description: writer ? recoveryNotice + "Reconcile one uncertain filesystem Operon plan by recoveryRef. Use recovery.kind=developer-api and a new idempotencyKey. Requires OPERON_MUTATIONS_ENABLED=true, MCP_WRITE_MODE=full and an empty Operon path allowlist."
        :
        recoveryNotice +
        "Recover exactly one uncertain official Operon mutation by recoveryRef. Set recovery.kind=developer-api for legacy official recovery, or use the exact task-workflow kind returned by pending state and optionally echo its planDigest. This replays the same durable plan only; it never constructs a new mutation. Requires idempotencyKey, OPERON_MUTATIONS_ENABLED=true, MCP_WRITE_MODE=full, and an empty OPERON_MUTATION_ALLOWED_PATH_PREFIXES because current recovery records do not prove their route.",
      inputSchema: mcpSchema(OperonRecoverMutationInputSchema.shape),
      annotations: MUTATION_ANNOTATIONS,
    },
    async (params: z.infer<typeof OperonRecoverMutationSchema>) =>
      runMutation("operon_recover_mutation", params, availableMutation(() => mutations.recoverMutation(params))),
  );
}
