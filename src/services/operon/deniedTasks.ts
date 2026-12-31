import { deniedFolderRefusal, deniedFolders } from "../deniedFolders.js";
import type { OperonConfiguration, OperonTask } from "./contract.js";

/** Operon indexes the whole vault. These functions apply the denied folders to its tasks and settings. */

/** Tasks the AI may know, without the relations that lead to the others. */
export function visibleOperonTasks(tasks: OperonTask[]): OperonTask[] {
  const denied = deniedFolders();
  if (!denied.active) return tasks;
  const hidden = new Set(tasks.filter(task => denied.denies(task.path)).map(task => task.operonId));
  const open = (id: string) => !hidden.has(id);
  return tasks.filter(task => open(task.operonId)).map(task => ({
    ...task,
    parentTask: task.parentTask && open(task.parentTask) ? task.parentTask : null,
    blocking: task.blocking.filter(open),
    blockedBy: task.blockedBy.filter(open),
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
 * destination Operon would choose without saying so is refused too.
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
    if (task) open(task.path);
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
    const chosen = request.fileTemplateId ?? creation.taskCreatorDefaultFileTemplateId;
    const template = creation.availableFileTaskTemplates.find(item => item.id === chosen);
    if (template?.path) open(template.path);
  }
}
