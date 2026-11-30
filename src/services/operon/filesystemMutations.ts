import { randomInt } from "node:crypto";
import { config } from "../../config/index.js";
import type { GovernedNoteReplaceRuntime } from "../../mcp-server/tools/governedNoteReplaceTools/runtime.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { parseToolInput } from "../../utils/internal/toolInputValidation.js";
import { operationDigest, type OperationReceipt } from "../operations/contract.js";
import { atomicExchangeUnavailable } from "../operations/filesystemAtomicExchange.js";
import { FILESYSTEM_OPERON_PROJECTION, OPERON_REPEAT_REGISTRY_PATH } from "../operations/obsidianNoteReplaceJournal.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "../vaultExclusions.js";
import {
  OPERON_CONTRACT_VERSION, OPERON_PUBLIC_INPUT_MESSAGES, OperonCreateTaskSchema, OperonUpdateTaskSchema, OperonTransitionTaskSchema,
  OperonCreatePeriodicTaskSchema, OperonUpdatePeriodicSchedulingSchema, OperonRelocateTaskSchema, OperonUpdateRecurrenceSchema,
  OperonPendingRecoveriesInputSchema, OperonRecoverMutationSchema, OperonTaskSchema, resolveOperonPriorityStableId,
  resolveOperonTransitionIntent, stripOperonTaskProperties, type OperonTask,
} from "./contract.js";
import { formatOperonLocalTime, object, parseOperonMarkdown, type FilesystemConfiguration } from "./filesystemFormat.js";
import { canonicalWeeklySchedule, editTaskSource, renderInlineTask, supportsFilesystemMutationFormat, unsupportedFilesystemMutation, type SimpleTaskEdit } from "./filesystemMutationFormat.js";
import { hasFilesystemSchedule, isScheduledDateTime, isScheduledEstimate, scheduleUpdate, scheduledStatus, shiftSlotToDay } from "./filesystemScheduling.js";
import { FilesystemOperonRelocation, OPERON_RELOCATION_REF } from "./filesystemRelocation.js";
import { FilesystemOperonRepeatTransaction, OPERON_REPEAT_REF } from "./filesystemRepeatTransaction.js";
import { compileRepeatProjection } from "./filesystemRepeatProjection.js";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import type { FilesystemOperonService } from "./filesystemService.js";
import { OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED, OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED, OPERON_REFUSAL_MESSAGES } from "./refusalCodes.js";

const NOTE_REF = "obsidian-note-replace:v1:";
const RECOVERY_REF = "operon-filesystem:v1:";
const journalKey = (key: string) => "optimike:projection:v1:operon:" + operationDigest(key);
const schedulingFields = new Set(["datetimeStart", "datetimeEnd", "estimate"]);
const cacheExclusions = createVaultExclusionMatcher(config.obsidianVaultExcludePatterns);
type Snapshot = Awaited<ReturnType<FilesystemOperonService["mutationSnapshot"]>>;
type WriteAction = "operon_create_task" | "operon_update_task" | "operon_transition_task" |
  "operon_create_periodic_task" | "operon_update_periodic_scheduling" | "operon_update_recurrence";
type ScheduledTaskEdit = SimpleTaskEdit & { noChange?: boolean; schedulingTimeZone?: string; repeatRegistryDigest?: string };
type MutationEdit = { content: string; operonId: string; noChange?: boolean; schedulingTimeZone?: string; repeatRegistryDigest?: string;
  recurrence?: { registry: Awaited<ReturnType<GovernedNoteReplaceRuntime["readForProjection"]>>; registryAfter: string; nextId?: string } };
type Control = { idempotencyKey: string; dryRun: boolean; operonId?: string; expectedRevision?: string };

function conflict(message: string, reasonCode = "revision_conflict"): never {
  throw new McpError(BaseErrorCode.CONFLICT, message, { reasonCode });
}

function invalid(message: string, reasonCode?: string): never {
  throw new McpError(BaseErrorCode.VALIDATION_ERROR, message, reasonCode ? { reasonCode } : undefined);
}

function invalidSchedule(reasonCode: "operon_filesystem_invalid_datetime" | "operon_filesystem_invalid_estimate"): never {
  return invalid(OPERON_REFUSAL_MESSAGES[reasonCode], reasonCode);
}

function authorizePath(path: string) {
  const prefixes = config.operonMutationAllowedPathPrefixes;
  if (prefixes.length && !prefixes.some(prefix => path === prefix || path.startsWith(prefix + "/"))) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The exact Operon path is outside its configured mutation scope.");
  }
}

function requireApplyOptIn() {
  if (!config.operonMutationsEnabled) throw new McpError(BaseErrorCode.FORBIDDEN, "Operon apply requires OPERON_MUTATIONS_ENABLED=true.");
}

function checkConfiguration(view: Snapshot) {
  if (!supportsFilesystemMutationFormat(view.snapshot.operonVersion, view.configuration)) {
    unsupportedFilesystemMutation("Headless Operon writes require the supported 4.6.0 scalar storage configuration.");
  }
}

function exactTask(view: Snapshot, operonId: string, expectedRevision: string) {
  const rows = view.snapshot.tasks.filter(task => task.operonId === operonId);
  if (rows.length > 1) conflict("The Operon ID is duplicated.", "operon_filesystem_duplicate_id");
  const task = rows[0];
  if (!task) throw new McpError(BaseErrorCode.NOT_FOUND, "The exact Operon task does not exist.");
  if (task.revision !== expectedRevision) conflict("The task, its note, or Operon settings changed after the caller's read.");
  return task;
}

function ensureStandalone(view: Snapshot, task: OperonTask, allowRegisteredRecurrence = false) {
  if (view.unsupportedSchedules.has(task)) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
      OPERON_REFUSAL_MESSAGES[OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED],
      { reasonCode: OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED });
  }
  if ((!allowRegisteredRecurrence && (task.recurrence?.repeating || task.recurrence?.seriesId || task.recurrence?.occurrenceDate)) ||
      task.fields.activeTracker || view.activeTrackers.has(task.operonId) || task.parentTask || task.blocking.length || task.blockedBy.length ||
      task.fields.related ||
      view.snapshot.tasks.some(other => other.parentTask === task.operonId || other.blocking.includes(task.operonId) || other.blockedBy.includes(task.operonId))) {
    unsupportedFilesystemMutation("A repeating, tracked or related task requires Operon's native effect planning.");
  }
}

function statusFor(configuration: FilesystemConfiguration, selector: { statusId?: string; status?: string }) {
  const candidates = configuration.workflow.pipelines.filter(pipeline => pipeline.id)
    .flatMap(pipeline => pipeline.statuses.filter(status => status.id &&
      (selector.statusId ? status.id === selector.statusId : status.value === selector.status)));
  if (candidates.length !== 1 || (candidates[0].isFinished && candidates[0].isCancelled)) {
    return invalid("Provide one uniquely configured Operon status.");
  }
  return candidates[0];
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const time = new Date(value + "T00:00:00Z");
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, value.length) === value;
}

function scalarFields(input: Record<string, unknown> | undefined, configuration: FilesystemConfiguration) {
  const fields: Record<string, string | null> = {};
  for (const [key, rawValue] of Object.entries(input ?? {})) {
    const value = rawValue === "" ? null : rawValue;
    if (key === "priority") {
      const id = typeof value === "string" ? resolveOperonPriorityStableId(value, configuration.priorities.items) : undefined;
      const priorities = configuration.priorities.items.filter(item => id && item.id === id);
      if (value !== null && priorities.length !== 1) invalid("Provide one uniquely configured Operon priority.");
      fields.priority = value === null ? null : priorities[0].label;
    } else if (key === "dateDue" || key === "dateStarted") {
      if (value !== null && (typeof value !== "string" || !validDate(value))) {
        invalid("Use a valid local Operon date.");
      }
      fields[key] = value as string | null;
    } else if (key === "estimate" || key === "datetimeStart" || key === "datetimeEnd") {
      if (key === "estimate") {
        if (value !== null && (typeof value !== "string" || !isScheduledEstimate(value))) {
          invalidSchedule("operon_filesystem_invalid_estimate");
        }
        fields.estimate = value === null ? null : String(value);
      } else {
        if (value !== null && (typeof value !== "string" || !isScheduledDateTime(value))) {
          invalidSchedule("operon_filesystem_invalid_datetime");
        }
        fields[key] = value === null ? null : String(value).length === 16 ? value + ":00" : String(value);
      }
    } else {
      unsupportedFilesystemMutation("This field requires Operon's native typed writer.");
    }
  }
  return fields;
}

function writeTimeZone(view: Snapshot) {
  return process.env.OPTIMIKE_VAULT_TIMEZONE?.trim() || view.provenance.timeZone;
}

function scheduleTimeZone(view: Snapshot) {
  const zone = writeTimeZone(view);
  if (!process.env.OPTIMIKE_VAULT_TIMEZONE?.trim()) {
    return unsupportedFilesystemMutation("Set OPTIMIKE_VAULT_TIMEZONE to the Obsidian Desktop time zone before writing scheduled tasks.");
  }
  return zone;
}

/** Operon only supplies a projection and exact CAS base. The shared note
 * runtime owns persistence, locking, date policy, effect proof and recovery. */
export class FilesystemOperonMutations {
  private readonly relocation: FilesystemOperonRelocation;
  private readonly repeat: FilesystemOperonRepeatTransaction;

  constructor(private readonly reader: FilesystemOperonService, private readonly notes: GovernedNoteReplaceRuntime,
    private readonly now = Date.now) {
    this.relocation = new FilesystemOperonRelocation(notes);
    this.repeat = new FilesystemOperonRepeatTransaction(notes);
  }

  async status(forceRefresh: boolean) {
    const status = await this.reader.status(forceRefresh);
    const [configuration, backend] = await Promise.all([
      this.reader.configurationReadiness(), this.notes.filesystemStatus().catch(() => undefined),
    ]);
    const writable = status.ok && configuration.writableFormat === true && backend?.backend.headlessReplacement === "exchange";
    const recovery = !config.operonMutationAllowedPathPrefixes.length;
    return { ...status, snapshot: { ...status.snapshot, capabilities: { ...status.snapshot.capabilities,
      create: writable, update: writable, transition: writable, periodicCreate: writable, periodicUpdate: writable, recurrenceMutation: writable && config.mcpWriteMode === "full", relocate: writable && recovery && config.mcpWriteMode === "full",
      recovery: writable && recovery && config.mcpWriteMode === "full" },
    } };
  }

  createTask(input: unknown) {
    const params = parseToolInput(OperonCreateTaskSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    const task = params.task;
    if (task.source !== "inline" || !task.targetPath || task.fileTemplateId !== undefined ||
        task.targetFolder !== undefined || task.targetDateKey !== undefined || task.properties !== undefined) {
      return unsupportedFilesystemMutation("Headless creation requires an explicit existing inline note; configured routing, templates and file creation require Desktop.");
    }
    return this.execute("operon_create_task", params, task.targetPath, (view, content, timestamp, path) =>
      this.compileCreation(task, view, content, timestamp, path));
  }

  createPeriodicTask(input: unknown) {
    const params = parseToolInput(OperonCreatePeriodicTaskSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    const { task, fields, day, path } = this.periodicRoute(params);
    return this.execute("operon_create_periodic_task", params, path, (view, content, timestamp, path) => {
      const settings = view.periodicSettings;
      const daily = settings.manageDailyNotesWithOperon === true && settings.dailyNoteFormat === "YYYY-MM-DD" &&
        settings.dailyNoteFolder === "" && settings.dailyNoteTemplate === "" && settings.createDailyNotesAsOperonTask === false;
      const weekly = settings.manageWeeklyNotesWithOperon === true && settings.weeklyNoteFormat === "YYYY-MM-DD" &&
        settings.weeklyNoteFolder === "" && settings.weeklyNoteTemplate === "" && settings.createWeeklyNotesAsOperonTask === false;
      if (!daily || (task.periodicKind === "weekly" && !weekly) || settings.inlineTaskHeading !== "New Todo" ||
          settings.inlineTaskDailyNoteAddStartDate !== false || settings.inlineTaskDailyNoteAddScheduledDate !== false) {
        return unsupportedFilesystemMutation("Headless periodic creation requires the canonical Operon-managed ISO route, without templates, parent containers, or automatic day fields.");
      }
      if (!/^# [^\r\n]+\n$/u.test(content)) {
        return unsupportedFilesystemMutation("Only an existing empty periodic note with one title heading is covered by native byte replay.");
      }
      const heading = task.periodicKind === "daily" ? "New Todo" : "[[" + day + "]]";
      return this.compileCreation({ ...task, fields }, view, content + "\n## " + heading + "\n", timestamp, path);
    });
  }

  periodicCreationPath(input: unknown) {
    const params = parseToolInput(OperonCreatePeriodicTaskSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    return this.periodicRoute(params).path;
  }

  private periodicRoute(params: ReturnType<typeof OperonCreatePeriodicTaskSchema.parse>) {
    const task = params.periodic;
    const fields: Record<string, unknown> = { ...task.fields, ...(task.priorityId ? { priority: task.priorityId } : {}) };
    const start = fields.datetimeStart;
    if (typeof start !== "string" || start === "") {
      return unsupportedFilesystemMutation("Headless periodic creation requires a canonical datetimeStart to route the task.");
    }
    if (!isScheduledDateTime(start)) invalidSchedule("operon_filesystem_invalid_datetime");
    const day = task.routeDate ?? start.slice(0, 10);
    if (day !== start.slice(0, 10) || Object.hasOwn(fields, "dateScheduled")) {
      return unsupportedFilesystemMutation("An explicit route date must match the task start. Initial scheduled-day overrides require Desktop.");
    }
    const date = new Date(day + "T00:00:00Z");
    if (task.periodicKind === "weekly") date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    const path = date.toISOString().slice(0, 10) + ".md";
    return { task, fields, day, path };
  }

  updatePeriodicScheduling(input: unknown) {
    const params = parseToolInput(OperonUpdatePeriodicSchedulingSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    const day = params.patch.fields.dateScheduled;
    if (day !== null && !validDate(day)) invalid("Use a valid local Operon day.");
    return this.edit("operon_update_periodic_scheduling", params, (view, task) => {
      if (task.source !== "inline" || view.periodicSettings.createDailyNotesAsOperonTask !== false ||
          view.periodicSettings.createWeeklyNotesAsOperonTask !== false) {
        return unsupportedFilesystemMutation("Periodic container realignment and file-task scheduled-date updates require Desktop.");
      }
      const fields = shiftSlotToDay(task, day);
      const status = scheduledStatus(task, fields, view.configuration);
      if (status && status !== task.status) {
        return unsupportedFilesystemMutation("A scheduled-day change that promotes the task requires Desktop.");
      }
      return { fields, schedulingTimeZone: scheduleTimeZone(view) };
    });
  }

  updateRecurrence(input: unknown) {
    const params = parseToolInput(OperonUpdateRecurrenceSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    if (params.changes.skipDate !== undefined) {
      const skipDate = params.changes.skipDate;
      if (params.scope !== "this-and-following" || Object.keys(params.changes).length !== 1 || !validDate(skipDate)) {
        return unsupportedFilesystemMutation("A skip requires one valid local date and this-and-following scope.");
      }
      return this.execute("operon_update_recurrence", params, undefined, (view, content, timestamp, _path, task) =>
        this.compileRecurrence(view, task!, content, timestamp, { skipDate }));
    }
    const rule = params.changes.repeat;
    if (params.scope !== "this-and-following" || typeof rule !== "string" || !canonicalWeeklySchedule.test(rule) ||
        Object.keys(params.changes).length !== 1) {
      return unsupportedFilesystemMutation("Only a rule-only change to an already registered weekly schedule is covered. Temporal overrides, clearing and skipping require Desktop.");
    }
    assertWriteAllowed({ operation: "operon_update_recurrence", action: params.dryRun ? "dry_run" : "apply",
      destructive: true, allowInReadonly: params.dryRun });
    return this.edit("operon_update_recurrence", params, async (view, task) => {
      const id = task.recurrence?.seriesId;
      const currentRule = task.fields.repeat;
      if (task.source !== "inline" || task.checkbox !== "open" || !task.dates.datetimeStart || !task.dates.datetimeEnd ||
          typeof currentRule !== "string" || !canonicalWeeklySchedule.test(currentRule) || !id ||
          view.snapshot.tasks.filter(row => row.recurrence?.seriesId === id).length !== 1 || task.fields.datetimeRepeatEnd) {
        return unsupportedFilesystemMutation("Headless rule editing requires one open, timed inline occurrence of a canonical weekly series.");
      }
      const registry = await this.reader.registeredRepeatSeries();
      const entry = object(registry.entries[id]);
      const overrides = object(entry.overrides);
      if (entry.seriesId !== id || entry.sourceTaskId !== task.operonId || entry.sourceFormat !== "inline" ||
          entry.inlineCompletionMode !== "keep-completed" || object(entry.baseTemporalTemplate).mode !== "timed" ||
          !Array.isArray(entry.skipDates) || entry.skipDates.length !== 0 ||
          Object.keys(object(overrides.single)).length !== 0 || !Array.isArray(overrides.following) || overrides.following.length !== 0) {
        return unsupportedFilesystemMutation("This recurrence edit requires native series creation, skips or overrides.");
      }
      return { fields: { repeat: rule }, schedulingTimeZone: scheduleTimeZone(view), repeatRegistryDigest: registry.digest };
    });
  }

  async relocateTask(input: unknown) {
    const params = parseToolInput(OperonRelocateTaskSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    if (!params.dryRun) {
      requireApplyOptIn();
      this.requireUnscopedRecovery();
    }
    assertWriteAllowed({ operation: "operon_relocate_task", action: params.dryRun ? "dry_run" : "apply",
      destructive: true, allowInReadonly: params.dryRun });
    authorizePath(params.targetPath);
    const key = journalKey(params.idempotencyKey);
    const intent = operationDigest({ action: "operon_relocate_task", params });
    const existing = this.relocation.find(key);
    if (existing && existing.payload.intent !== intent) conflict("This idempotency key belongs to another request.", "idempotency_key_reused");
    const part = this.notes.findPlanByIdempotencyKey(key);
    if (!existing && part && part.idempotencyIdentity !== operationDigest([intent, "destination"])) {
      conflict("This idempotency key belongs to another request.", "idempotency_key_reused");
    }
    let row = existing;
    if (!row) {
      const view = await this.reader.mutationSnapshot();
      checkConfiguration(view);
      const task = exactTask(view, params.operonId, params.expectedRevision);
      authorizePath(task.path);
      ensureStandalone(view, task);
      if (task.source !== "inline" || task.line === null || !task.dates.datetimeStart ||
          normalizeVaultPathIdentity(task.path).toLowerCase() === normalizeVaultPathIdentity(params.targetPath).toLowerCase()) {
        return unsupportedFilesystemMutation("Headless relocation covers standalone timed inline tasks between distinct existing notes.");
      }
      if (isVaultPathExcluded(params.targetPath, cacheExclusions) || view.configuration.indexing.excludedFolders
        .some(folder => params.targetPath === folder || params.targetPath.startsWith(folder + "/"))) {
        return unsupportedFilesystemMutation("The relocation destination is excluded from indexing.");
      }
      const [source, destination] = await Promise.all([this.notes.readForProjection(task.path), this.notes.readForProjection(params.targetPath)]);
      if (view.sourceDigests.get(task) !== source.sha256) conflict("The task note changed after the index read.");
      const taskLines = source.content.split("\n");
      const index = task.line - 1;
      const line = taskLines[index];
      if ([source.content, destination.content].some(content => /\r|^\uFEFF|^---$|^ {0,3}(?:[\x60]{3,}|~{3,})/mu.test(content)) ||
          !line?.startsWith("- [") || /^\s+\S/u.test(taskLines[index + 1] ?? "")) {
        return unsupportedFilesystemMutation("Only top-level scalar task lines and plain LF notes are covered by the native relocation replay.");
      }
      // The exact source serializer also rejects unsupported inline fields and layout.
      editTaskSource(source.content, task, view.configuration, { fields: {} });
      const destLines = destination.content.split("\n");
      const blankLine = destLines.findIndex((value, index) => !value.trim() &&
        !(index === destLines.length - 1 && value === ""));
      if (blankLine < 0) throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
        OPERON_REFUSAL_MESSAGES.operon_relocation_no_blank_line, { reasonCode: "operon_relocation_no_blank_line" });
      const blank = destLines[blankLine];
      taskLines[index] = "";
      destLines[blankLine] = line;
      const sourceContent = taskLines.join("\n");
      const destinationContent = destLines.join("\n");
      const parsed = parseOperonMarkdown(destinationContent, destination.path, view.configuration);
      if (parsed.invalidFrontmatter || parsed.tasks.filter(item => item.id === task.operonId).length !== 1 ||
          parseOperonMarkdown(sourceContent, source.path, view.configuration).tasks.some(item => item.id === task.operonId)) {
        return unsupportedFilesystemMutation("The relocated task cannot be proven unique at its destination.");
      }
      if (!params.dryRun) await this.requireAtomicExchange();
      row = await this.relocation.seal(key, params.idempotencyKey, intent, view.mutationBinding, stripOperonTaskProperties(task),
        { snapshot: source, content: sourceContent }, { snapshot: destination, content: destinationContent }, line, blank, params.dryRun);
    }
    return this.relocation.apply(row, params, async () => {
      const view = await this.reader.mutationSnapshot();
      return row.payload.binding === view.mutationBinding &&
        ![...view.unsupportedSchedules.keys()].some(task => task.operonId === row.payload.before.operonId);
    });
  }

  private compileCreation(
    task: { description: string; tags?: string[]; fields?: Record<string, unknown>; statusId?: string },
    view: Snapshot, content: string, timestamp: string, path: string,
  ) {
    if (view.extraCreationRules) return unsupportedFilesystemMutation("Configured inline creation templates or required assignees need the native writer.");
    const { status, ...fields } = task.fields ?? {};
    if (status !== undefined && typeof status !== "string") invalid("Status must be an exact configured value.");
    const configuration = view.configuration;
    if (isVaultPathExcluded(path, cacheExclusions) || configuration.indexing.excludedFolders.some(folder => path === folder || path.startsWith(folder + "/"))) {
      return unsupportedFilesystemMutation("The inline destination is excluded from Operon indexing.");
    }
    if (view.snapshot.tasks.some(row => row.path === path && row.line === null)) {
      return unsupportedFilesystemMutation("An Operon file task container can inherit parent fields and requires native creation.");
    }
    const initial = configuration.workflow.pipelines.find(pipeline => pipeline.name === configuration.workflow.defaultPipelineName)?.statuses[0];
    const selected = statusFor(configuration, { statusId: task.statusId ?? (typeof status === "string" ? undefined : initial?.id ?? undefined), status: status as string | undefined });
    if (selected.isFinished || selected.isCancelled) return unsupportedFilesystemMutation("Creating a terminal task requires native creation effects.");
    const schedule = hasFilesystemSchedule(fields);
    const schedulingTimeZone = schedule ? scheduleTimeZone(view) : undefined;
    const scalars = scalarFields(fields, configuration);
    if (schedule && [...schedulingFields].some(key => scalars[key] === null)) {
      return invalid("Omit unset scheduling fields when creating an Operon task.");
    }
    const values = Object.fromEntries(Object.entries(scalars).filter((entry): entry is [string, string] => entry[1] !== null));
    if (!Object.hasOwn(fields, "priority") && configuration.priorities.defaultPriority) {
      const priorities = configuration.priorities.items.filter(item => item.id === configuration.priorities.defaultPriority);
      if (priorities.length !== 1) invalid("The default Operon priority is ambiguous.");
      values.priority = priorities[0].label;
    }
    const operonId = randomInt(36 ** 7).toString(36).padStart(7, "0");
    if (view.snapshot.tasks.some(row => row.operonId === operonId)) conflict("Generated task identity already exists.");
    const line = renderInlineTask(task.description, task.tags ?? [], {
      ...values, operonId, status: selected.value, datetimeCreated: timestamp, datetimeModified: timestamp,
    }, "open");
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const next = content.endsWith("\n") ? content + line + eol : content + (content && content !== "\uFEFF" ? eol : "") + line;
    return { content: next, operonId, schedulingTimeZone };
  }

  updateTask(input: unknown) {
    const params = parseToolInput(OperonUpdateTaskSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    if (params.patch.properties) return unsupportedFilesystemMutation("Unmanaged file properties require the native Operon property contract.");
    return this.edit("operon_update_task", params, (view, task) => {
      const { description, tags } = params.patch;
      const patch = scalarFields(params.patch.fields, view.configuration);
      if (!hasFilesystemSchedule(patch, task)) return { description, tags, fields: patch };
      const timeZone = scheduleTimeZone(view);
      const fields = scheduleUpdate(patch, timeZone, task);
      const status = scheduledStatus(task, fields, view.configuration);
      if (status && status !== task.status) {
        if (view.projectSerials || (task.source === "file" && view.filePipelineRouting)) {
          return unsupportedFilesystemMutation("Scheduling this task can trigger native pipeline routing or project serials.");
        }
        fields.status = status;
      }
      return { description, tags, fields, schedulingTimeZone: timeZone };
    }, Object.keys(params.patch.fields ?? {}).filter(field => schedulingFields.has(field)));
  }

  transitionTask(input: unknown) {
    const params = parseToolInput(OperonTransitionTaskSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    return this.edit("operon_transition_task", params, (view, task, timestamp): ScheduledTaskEdit => {
      const taxonomy = view.configuration.workflow;
      if (view.projectSerials) return unsupportedFilesystemMutation("Configured project serial scopes require Operon's native transition transaction.");
      if (task.source === "file" && view.filePipelineRouting) {
        return unsupportedFilesystemMutation("Configured file-task pipeline destinations require Operon's native transition transaction.");
      }
      const intent = params.intent && resolveOperonTransitionIntent(taxonomy, task, params.intent);
      if (intent && "error" in intent) return invalid(intent.error);
      const selected = statusFor(view.configuration, { statusId: params.statusId ?? (intent || undefined)?.statusId, status: params.status });
      if (selected.value === task.status) return { fields: {}, noChange: true };
      const checkbox = selected.isFinished ? "done" : selected.isCancelled ? "cancelled" : "open";
      if (checkbox !== "open" && (view.pinned?.has(task.operonId) ||
          (task.source === "file" && view.configuration.automation.fileTaskAutoArchiveEnabled))) {
        return unsupportedFilesystemMutation("This terminal transition can change pinned state or archive a file; use Desktop.");
      }
      const schedulingTimeZone = hasFilesystemSchedule(undefined, task) ? scheduleTimeZone(view) : undefined;
      return { checkbox, schedulingTimeZone, fields: { status: selected.value,
        dateCompleted: checkbox === "done" ? task.dates.completed ?? timestamp.slice(0, 10) : null,
        dateCancelled: checkbox === "cancelled" ? task.dates.cancelled ?? timestamp.slice(0, 10) : null } };
    });
  }

  private edit(action: WriteAction, params: Control & { operonId: string }, change: (view: Snapshot, task: OperonTask, timestamp: string) => ScheduledTaskEdit | Promise<ScheduledTaskEdit>,
    scheduleFieldOrder: string[] = []) {
    return this.execute(action, params, undefined, async (view, content, timestamp, _path, task) => {
      const recurringTransition = action === "operon_transition_task" &&
        (task!.recurrence?.repeating || task!.recurrence?.seriesId || task!.recurrence?.occurrenceDate);
      ensureStandalone(view, task!, action === "operon_update_recurrence" || Boolean(recurringTransition));
      const edit = await change(view, task!, timestamp);
      if (recurringTransition) {
        if (edit.checkbox !== "done" || typeof edit.fields.status !== "string" || task!.dates.completed ||
            task!.dates.cancelled || (view.repeatPosition !== undefined && view.repeatPosition !== "above")) {
          return unsupportedFilesystemMutation("Only scheduled recurring completion with the next occurrence above the completed task is covered.");
        }
        const nextId = randomInt(36 ** 7).toString(36).padStart(7, "0");
        if (view.snapshot.tasks.some(row => row.operonId === nextId)) conflict("The new occurrence identity is already in use.");
        return this.compileRecurrence(view, task!, content, timestamp, { doneStatus: edit.fields.status, nextId });
      }
      if (edit.noChange) return { content, operonId: task!.operonId, noChange: true };
      const next = editTaskSource(content, task!, view.configuration, edit);
      if (next === content) return { content, operonId: task!.operonId, noChange: true };
      edit.fields.datetimeModified = timestamp;
      return { content: editTaskSource(content, task!, view.configuration, edit), operonId: task!.operonId,
        schedulingTimeZone: edit.schedulingTimeZone, repeatRegistryDigest: edit.repeatRegistryDigest };
    }, scheduleFieldOrder);
  }

  private async compileRecurrence(view: Snapshot, task: OperonTask, content: string, timestamp: string,
    effect: Parameters<typeof compileRepeatProjection>[6]): Promise<MutationEdit> {
    ensureStandalone(view, task, true);
    const timeZone = scheduleTimeZone(view);
    const registry = await this.notes.readForProjection(OPERON_REPEAT_REGISTRY_PATH).catch(error => {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, OPERON_REFUSAL_MESSAGES.operon_repeat_registry_missing,
        { reasonCode: "operon_repeat_registry_missing" });
    });
    const projected = compileRepeatProjection(task, view.snapshot.tasks, view.configuration, content, registry.content, timestamp, effect);
    const noChange = content === projected.content && registry.content === projected.registry;
    return { content: projected.content, operonId: task.operonId, schedulingTimeZone: timeZone,
      ...(noChange ? { noChange } : { recurrence: { registry, registryAfter: projected.registry, nextId: projected.nextId } }) };
  }

  private async applyRepeat(row: NonNullable<ReturnType<FilesystemOperonRepeatTransaction["find"]>>, params: Control, identity: string) {
    if (row.payload.intent !== identity) conflict("This idempotency key is already bound to an Operon request.", "idempotency_key_reused");
    if (!params.dryRun) this.requireUnscopedRecovery();
    authorizePath(row.payload.before.path);
    return this.repeat.apply(row, params, async () => {
      const view = await this.reader.mutationSnapshot();
      return view.mutationBinding === row.payload.binding && scheduleTimeZone(view) === row.payload.timeZone &&
        (!row.payload.nextId || !view.snapshot.tasks.some(task => task.operonId === row.payload.nextId));
    });
  }

  private async execute(action: WriteAction, params: Control, explicitPath: string | undefined,
    compile: (view: Snapshot, content: string, timestamp: string, path: string, task?: OperonTask) => MutationEdit | Promise<MutationEdit>,
    scheduleFieldOrder: string[] = []) {
    if (!params.dryRun) requireApplyOptIn();
    assertWriteAllowed({ operation: action, action: params.dryRun ? "dry_run" : "apply", allowInGuarded: true, allowInReadonly: params.dryRun });
    const internalKey = journalKey(params.idempotencyKey);
    const identity = operationDigest({ action, params, ...(scheduleFieldOrder.length > 1 ? { scheduleFieldOrder } : {}) });
    const paired = action === "operon_transition_task" || action === "operon_update_recurrence" ? this.repeat.find(internalKey) : undefined;
    if (paired) return this.applyRepeat(paired, params, identity);
    const existing = this.notes.findPlanByIdempotencyKey(internalKey);
    if (existing?.projection?.proof.repeatPart || (existing && existing.idempotencyIdentity !== identity)) {
      conflict("This idempotency key is already bound to an Operon request.", "idempotency_key_reused");
    }
    let ref = existing && NOTE_REF + existing.operationId;
    if (!ref) {
      const view = await this.reader.mutationSnapshot();
      checkConfiguration(view);
      const task = params.operonId ? exactTask(view, params.operonId, params.expectedRevision!) : undefined;
      const path = task?.path ?? explicitPath!;
      authorizePath(path);
      const source = await this.notes.readForProjection(path);
      if (task && view.sourceDigests.get(task) !== source.sha256) conflict("The task note was edited after the index read.");
      if (task?.source === "file" && source.content.startsWith("\uFEFF")) {
        throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Operon file tasks require frontmatter without a BOM.", { reasonCode: "malformed-frontmatter" });
      }
      const timestamp = formatOperonLocalTime(this.now(), writeTimeZone(view));
      const edit = await compile(view, source.content, timestamp, path, task);
      if (edit.schedulingTimeZone && (source.content.includes("\r") || view.configuration.keys.some(key =>
          key.enabled && key.sync !== null && (schedulingFields.has(key.canonicalKey) || key.canonicalKey === "dateScheduled") &&
          key.visiblePropertyName !== key.canonicalKey))) {
        return unsupportedFilesystemMutation("Timed writes require LF and canonical scheduling field names for native byte parity.");
      }
      const previewOnly = params.dryRun || edit.noChange === true;
      if (!previewOnly) await this.requireAtomicExchange();
      const projected = parseOperonMarkdown(edit.content, path, view.configuration);
      if (projected.invalidFrontmatter || projected.tasks.filter(row => row.id === edit.operonId).length !== 1) {
        return unsupportedFilesystemMutation("The proposed task does not resolve to a unique indexed source.");
      }
      if (edit.recurrence && task && (action === "operon_transition_task" || action === "operon_update_recurrence")) {
        if (!params.dryRun) this.requireUnscopedRecovery();
        const nextId = edit.recurrence.nextId;
        if (nextId && projected.tasks.filter(row => row.id === nextId).length !== 1) {
          return unsupportedFilesystemMutation("The projected next occurrence does not resolve to one unique task.");
        }
        const row = await this.repeat.seal(internalKey, params, identity, action, view.mutationBinding, edit.schedulingTimeZone!,
          stripOperonTaskProperties(task), source, edit.content, edit.recurrence.registry, edit.recurrence.registryAfter, nextId);
        return this.applyRepeat(row, params, identity);
      }
      const receipt = await this.notes.plan({ path, nextContent: edit.content, idempotencyKey: internalKey,
        idempotencyIdentity: identity, expectedBeforeSha256: source.sha256, expectedBindingFingerprint: source.bindingFingerprint,
        projection: { contractVersion: 1, kind: FILESYSTEM_OPERON_PROJECTION, publicIdempotencyKey: params.idempotencyKey,
          intentDigest: identity, proof: { action, operonId: edit.operonId, before: task ? stripOperonTaskProperties(task) : null,
            settingsSignature: view.snapshot.settingsSignature, mutationBinding: view.mutationBinding,
            ...(edit.schedulingTimeZone ? { schedulingTimeZone: edit.schedulingTimeZone } : {}),
            ...(edit.repeatRegistryDigest ? { repeatRegistryDigest: edit.repeatRegistryDigest } : {}),
            ...(previewOnly ? { previewOnly: true } : {}), ...(edit.noChange ? { noChange: true } : {}) } },
      }, source.sha256, previewOnly);
      ref = receipt.planRef;
    }
    const sealed = this.requirePlan(ref);
    authorizePath(sealed.path);
    const previous = await this.notes.status(ref);
    if (params.dryRun || sealed.projection!.proof.noChange || previous.phase !== "planned") return this.result(previous, params, Boolean(existing));
    await this.requireAtomicExchange();
    const current = await this.reader.mutationSnapshot();
    if (!await this.matchesMutationBinding(sealed.projection!.proof, current)) conflict("Operon settings or runtime state changed after planning.");
    if (params.operonId) ensureStandalone(current, exactTask(current, params.operonId, params.expectedRevision!), action === "operon_update_recurrence");
    else if (current.snapshot.tasks.some(task => task.operonId === sealed.projection!.proof.operonId)) conflict("The new task identity is already in use.");
    const receipt = await this.notes.apply(ref, internalKey);
    return this.result(receipt, params, false);
  }

  private async matchesMutationBinding(proof: Record<string, unknown>, view: Snapshot) {
    return proof.mutationBinding === view.mutationBinding &&
      (proof.schedulingTimeZone === undefined || proof.schedulingTimeZone === process.env.OPTIMIKE_VAULT_TIMEZONE?.trim()) &&
      (proof.repeatRegistryDigest === undefined || proof.repeatRegistryDigest === (await this.reader.registeredRepeatSeries().catch(() => undefined))?.digest);
  }

  private async requireAtomicExchange() {
    const atomic = await this.notes.filesystemStatus();
    if (atomic.backend.headlessReplacement !== "exchange") throw atomicExchangeUnavailable();
  }

  private requirePlan(ref: string) {
    const plan = this.notes.inspect(ref);
    if (plan.projection?.kind !== FILESYSTEM_OPERON_PROJECTION || plan.projection.proof.relocationPart ||
        plan.projection.proof.repeatPart || !this.notes.ownsFilesystemBinding(plan.bindingFingerprint)) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The filesystem Operon recovery is unknown.");
    }
    return plan;
  }

  recoveryPaths(recoveryRef: string) {
    if (recoveryRef.startsWith(OPERON_RELOCATION_REF)) return this.relocation.paths(recoveryRef);
    if (recoveryRef.startsWith(OPERON_REPEAT_REF)) return this.repeat.paths(recoveryRef);
    return [this.requirePlan(this.noteRef(recoveryRef)).path];
  }

  private noteRef(recoveryRef: string) {
    if (!recoveryRef.startsWith(RECOVERY_REF)) throw new McpError(BaseErrorCode.NOT_FOUND, "The filesystem Operon recovery is unknown.");
    return NOTE_REF + recoveryRef.slice(RECOVERY_REF.length);
  }

  async pendingRecoveries(input: unknown) {
    const params = parseToolInput(OperonPendingRecoveriesInputSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    this.requireUnscopedRecovery();
    if (params.kind) return unsupportedFilesystemMutation("Native task-workflow recoveries require Desktop.");
    const recoveries = this.notes.listPendingOperonPlans().filter(row => {
      const part = this.notes.inspect(row.planRef);
      return !part.projection?.proof.relocationPart && !part.projection?.proof.repeatPart &&
        this.notes.ownsFilesystemBinding(part.bindingFingerprint);
    }).map(row => ({
      recoveryRef: RECOVERY_REF + row.operationId, createdAt: row.createdAt,
      mutationKind: String(this.requirePlan(row.planRef).projection!.proof.action),
    }));
    return { ok: true, source: "filesystem", contractVersion: OPERON_CONTRACT_VERSION, stale: false,
      recoveries: [...recoveries, ...this.relocation.pending(), ...this.repeat.pending()] };
  }

  async recoverMutation(input: unknown) {
    const params = parseToolInput(OperonRecoverMutationSchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    requireApplyOptIn();
    this.requireUnscopedRecovery();
    assertWriteAllowed({ operation: "operon_recover_mutation", action: "recover", destructive: true });
    if (params.recovery.kind !== "developer-api") return unsupportedFilesystemMutation("Native task-workflow recoveries require Desktop.");
    if (params.recoveryRef.startsWith(OPERON_RELOCATION_REF)) {
      return this.relocation.recover(params.recoveryRef, params, journalKey(params.idempotencyKey));
    }
    if (params.recoveryRef.startsWith(OPERON_REPEAT_REF)) {
      return this.repeat.recover(params.recoveryRef, params, journalKey(params.idempotencyKey));
    }
    const ref = this.noteRef(params.recoveryRef);
    const sealed = this.requirePlan(ref);
    if (sealed.status === "planned") conflict("This plan has no dispatched effect to recover.");
    this.notes.bindOperonRecoveryKey(sealed.operationId, journalKey(params.idempotencyKey));
    const before = await this.notes.status(ref);
    if (before.outcome === "committed") return this.result(before, params, true);
    const receipt = await this.notes.recover(ref, sealed.idempotencyKey, "verified", async () => {
      await this.requireAtomicExchange();
      const view = await this.reader.mutationSnapshot();
      if (!await this.matchesMutationBinding(sealed.projection!.proof, view)) return OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED;
      const beforeTask = OperonTaskSchema.safeParse(sealed.projection!.proof.before);
      if (beforeTask.success) {
        const task = exactTask(view, beforeTask.data.operonId, beforeTask.data.revision);
        if (view.unsupportedSchedules.has(task)) return OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED;
        ensureStandalone(view, task, sealed.projection!.proof.action === "operon_update_recurrence");
      } else if (view.snapshot.tasks.some(task => task.operonId === sealed.projection!.proof.operonId)) conflict("The new task identity is already in use.");
    });
    return this.result(receipt, params, false);
  }

  private requireUnscopedRecovery() {
    if (config.operonMutationAllowedPathPrefixes.length) throw new McpError(BaseErrorCode.FORBIDDEN,
      "Operon recovery is blocked while its path allowlist is configured.", { reasonCode: "operon_recovery_blocked_by_path_scope" });
  }

  private async result(receipt: OperationReceipt, requested: { idempotencyKey: string }, replayed: boolean) {
    const base = { contractVersion: OPERON_CONTRACT_VERSION, operationId: receipt.operationId, idempotencyKey: requested.idempotencyKey,
      source: "filesystem", stale: false, planDigest: receipt.planDigest };
    const projection = this.requirePlan(receipt.planRef).projection!;
    if (projection.proof.noChange === true) {
      const dryRun = "dryRun" in requested && requested.dryRun === true;
      return { ...base, ok: true, status: dryRun ? "planned" : replayed ? "already-applied" : "applied",
        requested, before: projection.proof.before, after: projection.proof.before, noChange: true,
        fieldValues: {}, ...(replayed ? { replayed: true } : {}) };
    }
    if (receipt.outcome === "conflict") {
      const reason = receipt.postflight.reason;
      if (reason === OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED || reason === OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED) {
        conflict(OPERON_REFUSAL_MESSAGES[reason], reason);
      }
      conflict("The note changed before the sealed Operon write could commit.");
    }
    if (receipt.postflight.reason === "headless_atomic_exchange_unavailable") throw atomicExchangeUnavailable();
    if (receipt.phase === "planned") return { ...base, ok: true, status: "planned", requested, before: projection.proof.before,
      plan: { path: receipt.target.logicalRef, beforeSha256: receipt.beforeProof.details?.sha256, operonId: projection.proof.operonId }, ...(replayed ? { replayed } : {}) };
    if (receipt.outcome === "committed" && receipt.postflight.status === "verified") {
      // A newer edit can legitimately follow a verified commit. Report an
      // after DTO only when it can still be read against that exact receipt.
      let after: OperonTask | undefined;
      try {
        const view = await this.reader.mutationSnapshot();
        const row = view.snapshot.tasks.find(task => task.operonId === projection.proof.operonId && task.path === receipt.target.logicalRef);
        if (row && view.sourceDigests.get(row) === receipt.afterProof?.details?.sha256 &&
            view.snapshot.settingsSignature === projection.proof.settingsSignature) after = stripOperonTaskProperties(OperonTaskSchema.parse(row));
      } catch { /* the durable operation proof still certifies the commit */ }
      return { ...base, ok: true, status: replayed ? "already-applied" : "applied", requested, before: projection.proof.before,
        ...(after ? { after } : {}), ...(replayed ? { replayed } : {}) };
    }
    const uncertain = receipt.phase === "applying" || receipt.outcome === "outcome_unknown";
    return { ...base, ok: false, status: uncertain ? "outcome-unknown" : "failed", requested: {}, retryable: false,
      error: { code: uncertain ? "outcome_unknown" : "filesystem_mutation_failed", message: uncertain
        ? "The sealed Operon write requires same-plan recovery." : "The sealed Operon write did not commit." },
      ...(uncertain ? { recoveryRef: RECOVERY_REF + receipt.operationId, recoveryRequired: true, mutationMayHaveApplied: true } : {}) };
  }
}
