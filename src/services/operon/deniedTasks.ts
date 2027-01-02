import { assertNoTemplateCodeCopied, deniedFolderRefusal, deniedFolders } from "../deniedFolders.js";
import type { OperonConfiguration, OperonTask } from "./contract.js";

/** Operon indexes the whole vault. These functions apply the denied folders to its tasks and settings. */

/** What Operon computes from the subtasks of a task and stores in its fields. */
const SUBTASK_TOTALS = /^(?:progress|totalEstimate|totalDuration|direct\w*SubtaskCount|tree\w*DescendantCount)$/u;

/** Tasks the AI may know, without the relations that lead to the others. */
export function visibleOperonTasks(tasks: OperonTask[]): OperonTask[] {
  const denied = deniedFolders();
  if (!denied.active) return tasks;
  const byId = new Map(tasks.map(task => [task.operonId, task]));
  const hidden = new Set(tasks.filter(task => denied.denies(task.path)).map(task => task.operonId));
  const open = (id: string) => !hidden.has(id);
  /** Tasks with a closed one somewhere below them. */
  const above = new Set<string>();
  for (const id of hidden)
    for (let parent = byId.get(id)?.parentTask; parent && !above.has(parent); parent = byId.get(parent)?.parentTask) above.add(parent);
  /** `fields` repeats the relations as they are stored. A field made only of task identifiers is one, whatever its name. */
  const visibleFields = (task: OperonTask) => Object.fromEntries(Object.entries(task.fields).flatMap(([key, value]) => {
    if (above.has(task.operonId) && SUBTASK_TOTALS.test(key)) return [];
    const ids = (Array.isArray(value) ? value : value.split(/[\s,;]+/u)).map(id => id.trim()).filter(Boolean);
    if (ids.every(open) || !ids.every(id => byId.has(id))) return [[key, value]];
    const left = ids.filter(open);
    return left.length === 0 ? [] : [[key, Array.isArray(value) ? left : left.join(", ")]];
  }));
  return tasks.filter(task => open(task.operonId)).map(task => ({
    ...task,
    parentTask: task.parentTask && open(task.parentTask) ? task.parentTask : null,
    blocking: task.blocking.filter(open),
    blockedBy: task.blockedBy.filter(open),
    fields: visibleFields(task),
  }));
}

/** Drops every setting that names a denied folder; the workflow names no place and stays whole. */
export function visibleOperonConfiguration<T extends OperonConfiguration["configuration"]>(configuration: T): T {
  const denied = deniedFolders();
  if (!denied.active) return configuration;
  const names = (value: unknown): boolean => typeof value === "string" ? value !== "" && denied.denies(value)
    : Array.isArray(value) ? value.some(names)
      : !!value && typeof value === "object" && Object.values(value).some(names);
  const project = (value: unknown): unknown => typeof value === "string" ? (names(value) ? "" : value)
    : Array.isArray(value) ? value.filter(item => !names(item)).map(project)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, project(item)]))
        : value;
  return {
    ...configuration,
    ...Object.fromEntries((["creation", "automation", "indexing", "docs", "views"] as const)
      .map(section => [section, project(configuration[section])])),
  };
}

function strings(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") for (const part of value.split(/[\s,;[\]]+/u)) found.add(part);
  else if (value && typeof value === "object") Object.values(value).forEach(item => strings(item, found));
  return found;
}

/**
 * Refuses an Operon change that could touch a denied folder: its task, a task
 * linked to it (Operon completes parents, moves dates and unblocks), its
 * destination, its template, or the folder Operon archives into. A
 * destination Operon would choose without saying so is refused too, and so
 * is a new file made from a text that holds template code.
 */
export function assertOperonMutationOpen(
  action: string, operonId: string | null, payload: Record<string, unknown>,
  allTasks: readonly OperonTask[], { creation, automation }: OperonConfiguration["configuration"],
): void {
  const denied = deniedFolders();
  const refuse = (): never => { throw deniedFolderRefusal(); };
  const open = (place: string) => { if (denied.denies(place, true)) refuse(); };

  if (automation.fileTaskAutoArchiveEnabled) open(automation.fileTaskArchiveFolder);
  if (automation.fileRepeatCustomFolder) open(automation.fileRepeatCustomFolder);

  const byId = new Map(allTasks.map(task => [task.operonId, task]));
  const linked = new Map<string, Set<string>>();
  const link = (from: string, to: string) => linked.set(from, (linked.get(from) ?? new Set()).add(to));
  for (const task of allTasks) {
    for (const other of [task.parentTask, ...task.blocking, ...task.blockedBy]) {
      if (other) { link(task.operonId, other); link(other, task.operonId); }
    }
  }
  const mentioned = strings(payload);
  const reached = new Set([...(operonId ? [operonId] : []), ...[...mentioned].filter(id => byId.has(id))]);
  for (const id of reached) {
    const task = byId.get(id);
    if (task) {
      open(task.path);
      // Its next occurrence is a copy of the note.
      if (task.source === "file" && task.recurrence?.repeating !== false) denied.assertCopyable(task.path);
    }
    // A task this snapshot does not know cannot be placed.
    else if (id === operonId) refuse();
    for (const other of linked.get(id) ?? []) reached.add(other);
  }

  const request = (payload.task ?? payload.adoption ?? payload) as Record<string, unknown>;
  const places = [request.targetPath, request.targetFolder].filter((place): place is string => typeof place === "string" && place !== "");
  places.forEach(open);
  const toFile = action === "create" ? request.source === "file" : action === "convert" && request.target === "file";
  if (["create", "convert", "adopt", "relocate"].includes(action) && places.length === 0) {
    const configured = (toFile ? creation.fileTasksFolder : creation.inlineTaskUseDailyNote ? "" : creation.inlineTaskTargetFile).trim();
    if (action === "relocate" || action === "adopt" || configured === "") refuse();
    open(configured);
  }
  if (toFile) {
    // The fields of the converted task become the new note.
    assertNoTemplateCodeCopied(JSON.stringify(operonId ? byId.get(operonId) : ""));
    const chosen = request.fileTemplateId ?? creation.taskCreatorDefaultFileTemplateId;
    const template = creation.availableFileTaskTemplates.find(item => item.id === chosen);
    if (template?.path) {
      open(template.path);
      denied.assertCopyable(template.path);
    }
  }
}
