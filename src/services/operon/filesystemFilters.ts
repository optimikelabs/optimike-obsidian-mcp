
import type { OperonTask } from "./contract.js";
import { formatOperonLocalTime, object, splitOperonList, storedPriorities, supportsFilesystemField, type FilesystemConfiguration } from "./filesystemFormat.js";

type Predicate = (task: OperonTask) => boolean;
const logic = {
  all: (children: Predicate[], task: OperonTask) => children.every(test => test(task)),
  any: (children: Predicate[], task: OperonTask) => children.some(test => test(task)),
  none: (children: Predicate[], task: OperonTask) => !children.some(test => test(task)),
};

const textOperators: Record<string, (actual: string, target: string) => boolean> = {
  contains: (a, b) => a.includes(b), notContains: (a, b) => !a.includes(b),
  is: (a, b) => a === b, isNot: (a, b) => a !== b,
  startsWith: (a, b) => a.startsWith(b), endsWith: (a, b) => a.endsWith(b),
  hasAnyValue: a => !!a.trim(), hasNoValue: a => !a.trim(),
};
const listOperators: Record<string, (items: string[], target: string) => boolean> = {
  anyContains: (items, value) => items.some(item => item.includes(value)),
  anyStartsWith: (items, value) => items.some(item => item.startsWith(value)),
  anyEndsWith: (items, value) => items.some(item => item.endsWith(value)),
  noneContain: (items, value) => items.every(item => !item.includes(value)),
  noneStartWith: (items, value) => items.every(item => !item.startsWith(value)),
  noneEndWith: (items, value) => items.every(item => !item.endsWith(value)),
  allAre: (items, value) => items.length > 0 && items.every(item => item === value),
  allContain: (items, value) => items.length > 0 && items.every(item => item.includes(value)),
  countIs: (items, value) => items.length === Number(value),
  countNot: (items, value) => items.length !== Number(value),
  countLt: (items, value) => items.length < Number(value),
  countGt: (items, value) => items.length > Number(value),
  hasAnyValue: items => items.length > 0,
  hasNoValue: items => items.length === 0,
};
const numberOperators: Record<string, (actual: number, target: number) => boolean> = {
  eq: (a, b) => a === b, neq: (a, b) => a !== b, lt: (a, b) => a < b, gt: (a, b) => a > b,
  // Operon 4.6 persisted these operator names with inverted comparisons.
  lte: (a, b) => a >= b, gte: (a, b) => a <= b,
  divisible: (a, b) => b !== 0 && a % b === 0, notDivisible: (a, b) => b !== 0 && a % b !== 0,
};
const timeSlotFields = new Set(["datetimeStart", "datetimeEnd"]);
const sortFields = new Set(["checkbox", "description", "status", "priority", "dateDue", "dateScheduled", "datetimeModified", "folders", ...timeSlotFields]);
const checkboxRank = { open: 0, done: 1, cancelled: 2 } as const;

export function localDate(now: Date, timeZone?: string): string {
  return formatOperonLocalTime(now, timeZone).slice(0, 10);
}

function folderPath(path: string): string {
  const normalized = path.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
  const index = normalized.lastIndexOf("/");
  return index < 0 ? "" : normalized.slice(0, index).toLowerCase();
}

function projectTreePredicate(tasks: readonly OperonTask[], target: string): Predicate {
  const needle = target.trim().toLowerCase();
  if (!needle) return () => false;
  const children = new Map<string, string[]>();
  const pending: string[] = [];
  for (const task of tasks) {
    if (task.operonId.toLowerCase().includes(needle) || task.description.toLowerCase().includes(needle)) {
      pending.push(task.operonId);
    }
    const parent = task.parentTask?.trim();
    if (!parent) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(task.operonId);
    children.set(parent, siblings);
  }
  const matches = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (matches.has(id)) continue;
    matches.add(id);
    for (const child of children.get(id) ?? []) pending.push(child);
  }
  return task => matches.has(task.operonId);
}

function compileNode(
  input: unknown, pinned: ReadonlySet<string> | null, today: string | undefined,
  dateTimeFields: Set<string>, configuration: FilesystemConfiguration,
  projectInventory: readonly OperonTask[] | undefined, depth = 0,
): Predicate {
  const node = object(input);
  if (depth > 32) throw new Error("filter depth");
  if (Array.isArray(node.children)) {
    if (Object.keys(node).some(key => !["logic", "children", "id"].includes(key))) throw new Error("unsupported filter group");
    const name = node.logic;
    if (name !== "all" && name !== "any" && name !== "none") throw new Error("group logic");
    const children = node.children.map(child => compileNode(child, pinned, today, dateTimeFields, configuration, projectInventory, depth + 1));
    return task => logic[name](children, task);
  }
  if (Object.keys(node).some(key => !["field", "fieldType", "operator", "value", "id"].includes(key))) {
    throw new Error("unsupported filter condition");
  }
  const { field, fieldType, operator, value } = node;
  if (typeof value === "string" && value.includes("{{")) {
    throw new Error("dynamic filter expression");
  }
  if (typeof field !== "string" || typeof operator !== "string") throw new Error("filter condition");
  if (field.startsWith("file.property:") || field.startsWith("__")) throw new Error("unsupported property projection");
  if (timeSlotFields.has(field) || field === "datetimeCreated" || field === "datetimeModified") dateTimeFields.add(field);
  if (value !== undefined && value !== null && typeof value !== "string") throw new Error("unsupported filter value");
  const target = typeof value === "string" ? value : "";
  if (["contains", "notContains", "is", "isNot", "startsWith", "endsWith", "dateIs", "before", "after",
      "isInFolderTree"].includes(operator) && !target.trim()) throw new Error("missing filter value");
  if (field === "estimate") dateTimeFields.add(field);
  if (fieldType === "folders" && field === "folders" && operator === "isInFolderTree") {
    const folder = target.replace(/\\/gu, "/").trim().replace(/^\/+|\/+$/gu, "").toLowerCase();
    return task => Boolean(folder) && ("/" + folderPath(task.path) + "/").includes("/" + folder + "/");
  }
  // The DTO exposes a stable priority id; the native text condition sees the stored label.
  const read = (task: OperonTask) => field === "description" ? task.description :
    field === "priority" ? storedPriorities.get(task.fields) :
    field === "tags" ? task.tags : (Object.hasOwn(task.fields, field) ? task.fields[field] :
    task.properties && Object.hasOwn(task.properties, field) ? task.properties[field] : undefined);
  if (fieldType === "checkbox" && field === "checkbox") {
    const state = new Map([["isOpen", "open"], ["isDone", "done"], ["isCancelled", "cancelled"]]).get(operator);
    if (state) return task => task.checkbox === state;
  }
  if (fieldType === "pinned" && field === "pinned" && pinned) {
    if (operator === "isPinned") return task => pinned.has(task.operonId);
    if (operator === "isNotPinned") return task => !pinned.has(task.operonId);
  }
  if (fieldType === "projectTree" && field === "projectTree" && operator === "matchesTree" && projectInventory) {
    return projectTreePredicate(projectInventory, target);
  }
  if (!supportsFilesystemField(field, configuration)) throw new Error("unsupported field");
  const mapping = configuration.keys.find(key => key.canonicalKey === field);
  const knownType = field === "tags" ? "tags" :
    timeSlotFields.has(field) || field.startsWith("datetime") ? "datetime" :
    field.startsWith("date") || field === "repeatOccurrenceDate" ? "date" :
    field === "estimate" ? "number" :
    ["blocking", "blockedBy", "assignees", "contexts", "related", "links", "trackers", "taskGallery"].includes(field) ? "list" :
    mapping?.type ?? "text";
  if (fieldType !== knownType || field === "taskGallery" || (mapping && !mapping.isSystem)) {
    throw new Error("unsupported field type");
  }
  if (fieldType === "text" && Object.hasOwn(textOperators, operator)) {
    return task => textOperators[operator](String(read(task) ?? "").toLowerCase(), target.toLowerCase());
  }
  if (fieldType === "number" && field === "estimate") {
    const num = (task: OperonTask) => {
      const raw = read(task);
      return typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
    };
    if (operator === "hasAnyValue") return task => Number.isFinite(num(task));
    if (operator === "hasNoValue") return task => !Number.isFinite(num(task));
    if (Object.hasOwn(numberOperators, operator) &&
        /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(target.trim()) && Number.isFinite(Number(target))) {
      return task => Number.isFinite(num(task)) && numberOperators[operator](num(task), Number(target));
    }
  }
  if (fieldType === "date" || fieldType === "datetime") {
    const matchesDate = compileDateOperator(operator, target, today);
    return task => matchesDate(String(read(task) ?? ""));
  }
  if ((fieldType === "list" || fieldType === "tags") && Object.hasOwn(listOperators, operator)) {
    if (operator.startsWith("count") && !/^(?:0|[1-9]\d*)$/u.test(target)) throw new Error("invalid list count");
    return task => listOperators[operator](splitOperonList(read(task)).map(item => item.toLowerCase()), target.toLowerCase());
  }
  throw new Error("unsupported condition");
}

function compileDateOperator(operator: string, target: string, today?: string): (day: string) => boolean {
  const hasValue = (value: string) => Boolean(value.trim());
  if (operator === "hasAnyValue") return hasValue;
  if (operator === "hasNoValue") return value => !hasValue(value);
  if (operator === "dateIs") return value => value === target;
  if (operator === "before") return value => hasValue(value) && value < target;
  if (operator === "after") return value => hasValue(value) && value > target;
  if (!today) throw new Error("relative date requires an Operon time zone");
  if (operator === "isToday") return value => value === today;
  if (operator === "notToday") return value => hasValue(value) && value !== today;
  if (operator === "beforeToday") return value => hasValue(value) && value < today;
  if (operator === "afterToday") return value => hasValue(value) && value > today;

  // Relative filters compare wall dates. Step through days independently of DST.
  const midnight = new Date(today + "T00:00:00Z");
  const shift = (days: number) => {
    const date = new Date(midnight);
    date.setUTCDate(date.getUTCDate() + days);
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) {
      throw new Error("relative date outside supported range");
    }
    return date.toISOString().slice(0, 10);
  };
  if (operator === "thisWeek" || operator === "lastWeek" || operator === "nextWeek") {
    const week = operator === "lastWeek" ? -1 : operator === "nextWeek" ? 1 : 0;
    const monday = week * 7 - (midnight.getUTCDay() + 6) % 7;
    const start = shift(monday);
    const end = shift(monday + 6);
    return value => {
      const day = value.slice(0, 10);
      return day >= start && day <= end;
    };
  }
  if (operator === "thisMonth" || operator === "lastMonth" || operator === "nextMonth") {
    // Match Operon's calendar rollover when the target month lacks today's day.
    midnight.setUTCMonth(midnight.getUTCMonth() + (operator === "lastMonth" ? -1 : operator === "nextMonth" ? 1 : 0));
    const month = midnight.toISOString().slice(0, 7);
    return value => value.slice(0, 7) === month;
  }
  const relative = /^(exactly|under|over)Days(Ago|Away)$/u.exec(operator);
  if (!relative) throw new Error("unsupported date condition");
  const days = Number.parseInt(target, 10);
  if (Number.isNaN(days)) return () => false;
  const ago = relative[2] === "Ago";
  const boundary = shift(ago ? -days : days);
  if (relative[1] === "exactly") return value => value === boundary;
  if (relative[1] === "over") return value => hasValue(value) && (ago ? value < boundary : value > boundary);
  return value => hasValue(value) && (ago ? value >= boundary && value < today : value > today && value <= boundary);
}

// Conditions served without Obsidian Desktop. Each (field type, operator) pair
// below gave the same result as the native Operon 4.6.0 filter engine in a
// capture stored under scripts/native-oracle/fixtures. A pair that is absent,
// or captured only in a refused or partial case, is not proven: headless mode
// refuses the whole saved filter with operon_filesystem_desktop_required.
// Captures:
//   read-filters  = operon-read-filters.json (cases S01-S22, the identical ones)
//   relative      = operon-read-relative-filters.json (45 relative filters)
//   scheduling    = operon-scheduling-{utc,paris,seed-1729,seed-2718}.json
//                   (filters condition-0 to condition-5 on datetimeStart)
export const PROVEN_HEADLESS_FILTER_CONDITIONS: Readonly<Record<string, readonly string[]>> = {
  checkbox: [
    "isOpen", // read-filters S01, S22; relative
    "isDone", // read-filters S17
  ],
  text: [
    "is", // read-filters S02 (priority), S11 (parentTask)
    "startsWith", // read-filters S03
    "contains", // read-filters S19
    "notContains", // relative (status)
  ],
  tags: [
    "anyContains", // read-filters S04, S05
  ],
  list: [
    "anyContains", // read-filters S12
    "countIs", // read-filters S06
  ],
  folders: [
    "isInFolderTree", // read-filters S13
  ],
  number: [
    "lte", // read-filters S14
  ],
  date: [
    "isToday", // read-filters S09; relative
    "before", // read-filters S21
    "thisWeek", // read-filters S20; relative
    "lastWeek", "nextWeek", "thisMonth", "lastMonth", "nextMonth", // relative
    "exactlyDaysAgo", "exactlyDaysAway", "underDaysAgo", "underDaysAway", "overDaysAgo", "overDaysAway", // relative
  ],
  datetime: [
    "dateIs", // scheduling condition-0, condition-1
    "before", // scheduling condition-2
    "after", // scheduling condition-3
    "hasAnyValue", // scheduling condition-4
    "hasNoValue", // scheduling condition-5
  ],
};

// Group logic served without Obsidian. Every capture above uses one root
// group with logic "all" and no nested group: read-filters S01-S22
// (matchLogic "all"), relative (rootGroup.logic "all"), scheduling (one
// condition or none; test-operon-headless.mjs replays them under "all").
// No capture uses "any", "none" or a nested group: such a filter is refused.
export const PROVEN_HEADLESS_FILTER_LOGIC: readonly string[] = [
  "all", // read-filters S01-S22; relative; scheduling
];

// Sorts served without Obsidian, as (field, order) pairs. A different sort
// changes which tasks land on a truncated page, so a sort key that no capture
// covers is refused like an unproven condition. No sort at all is the native
// default order (read-filters S02-S14, S17-S19, S21; relative; scheduling
// condition-0 to condition-5).
export const PROVEN_HEADLESS_FILTER_SORTS: Readonly<Record<string, readonly ("asc" | "desc")[]>> = {
  checkbox: [
    "asc", // relative 0, 15, 30
    "desc", // relative 2, 17, 32
  ],
  description: [
    "asc", // read-filters S16, S22 (second key)
  ],
  status: [
    "desc", // read-filters S15
  ],
  priority: [
    "asc", // read-filters S20, S22; relative 0, 1, 15, 16, 30, 31
  ],
  dateDue: [
    "asc", // read-filters S01
  ],
  datetimeStart: [
    "asc", // scheduling start-asc
  ],
  datetimeEnd: [
    "desc", // scheduling end-desc
  ],
};

/**
 * True when the saved filter uses only proven group logic, proven condition
 * pairs and proven sorts. Anything else needs the Desktop Bridge.
 */
export function savedFilterHeadlessProven(definition: Record<string, unknown>): boolean {
  const root = object(definition.rootGroup ?? { logic: definition.matchLogic, children: definition.conditions });
  if (typeof root.logic !== "string" || !PROVEN_HEADLESS_FILTER_LOGIC.includes(root.logic) ||
      !Array.isArray(root.children)) return false;
  const conditionsProven = root.children.every(child => {
    const node = object(child);
    if (node.children !== undefined || node.logic !== undefined) return false; // nested group
    const { fieldType, operator } = node;
    return typeof fieldType === "string" && typeof operator === "string" &&
      Object.hasOwn(PROVEN_HEADLESS_FILTER_CONDITIONS, fieldType) &&
      PROVEN_HEADLESS_FILTER_CONDITIONS[fieldType].includes(operator);
  });
  if (!conditionsProven) return false;
  let specs: unknown[];
  try { specs = sortSpecs(definition); } catch { return false; }
  return specs.every(raw => {
    const { field, order } = object(raw);
    return typeof field === "string" && Object.hasOwn(PROVEN_HEADLESS_FILTER_SORTS, field) &&
      (PROVEN_HEADLESS_FILTER_SORTS[field] as readonly unknown[]).includes(order);
  });
}

function sortSpecs(definition: Record<string, unknown>) {
  if (definition.sorts !== undefined && !Array.isArray(definition.sorts)) throw new Error("unsupported sorting");
  return Array.isArray(definition.sorts) && definition.sorts.length ? definition.sorts :
    definition.sortBy ? [{ field: definition.sortBy, order: definition.sortOrder ?? "asc" }] : [];
}

export function compileSavedFilterOrder(
  definition: Record<string, unknown>, configuration: Pick<FilesystemConfiguration, "workflow" | "priorities">,
) {
  const specs = sortSpecs(definition);
  const normalizePriority = (value: string) => value.trim().toLowerCase();
  const priorityRanks = new Map(configuration.priorities.items.map(({ label }, index) => [normalizePriority(label), index]));
  // The parity client can also pass Bridge DTOs, which expose the priority ID.
  const priorityLabels = new Map(configuration.priorities.items.flatMap(({ id, label }) => id ? [[id, label] as const] : []));
  const statuses = configuration.workflow.pipelines.flatMap(pipeline => pipeline.statuses);
  const statusRanks = new Map<string, number>();
  const ambiguous = new Set<string>();
  for (const [index, { value }] of statuses.entries()) {
    if (statusRanks.has(value)) ambiguous.add(value);
    else statusRanks.set(value, index);
  }
  for (const value of ambiguous) statusRanks.delete(value);
  const comparators = specs.map(raw => {
    const spec = object(raw);
    if (Object.keys(spec).some(key => !["field", "order", "id"].includes(key))) throw new Error("unsupported sort option");
    const field = spec.field;
    if (typeof field !== "string" || !sortFields.has(field) ||
        (spec.order !== "asc" && spec.order !== "desc")) throw new Error("unsupported sorting");
    const order = spec.order === "desc" ? -1 : 1;
    if (field === "checkbox") return (left: OperonTask, right: OperonTask) =>
      order * (checkboxRank[left.checkbox] - checkboxRank[right.checkbox]);
    // Folder conditions use the path. Operon 4.6 has no directory sort value.
    if (field === "folders") return () => 0;
    if (field === "description") return (left: OperonTask, right: OperonTask) =>
      order * left.description.localeCompare(right.description, undefined, { sensitivity: "base" });
    const value = (task: OperonTask) => {
      const fieldValue = String(task.fields[field] ?? "");
      return field === "priority" ? storedPriorities.get(task.fields) ?? priorityLabels.get(fieldValue) ?? fieldValue : fieldValue;
    };
    if (field === "status") return (left: OperonTask, right: OperonTask) => {
      const a = value(left).trim();
      const b = value(right).trim();
      const aRank = statusRanks.get(a);
      const bRank = statusRanks.get(b);
      const aBucket = !a ? 2 : aRank === undefined ? 1 : 0;
      const bBucket = !b ? 2 : bRank === undefined ? 1 : 0;
      if (aBucket !== bBucket) return aBucket - bBucket;
      return order * (aRank !== undefined && bRank !== undefined ? aRank - bRank :
        a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }) || a.localeCompare(b));
    };
    if (field === "priority" && priorityRanks.size) return (left: OperonTask, right: OperonTask) =>
      order * ((priorityRanks.get(normalizePriority(value(left))) ?? 999) -
        (priorityRanks.get(normalizePriority(value(right))) ?? 999));
    return (left: OperonTask, right: OperonTask) => {
      return order * value(left).localeCompare(value(right));
    };
  });
  return (a: OperonTask, b: OperonTask) => {
    for (const compare of comparators) {
      const result = compare(a, b);
      if (result) return result;
    }
    return 0;
  };
}

const compareOrdinal = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function compareSavedFilterIdentity(a: OperonTask, b: OperonTask): number {
  // File tasks have no source line. Inline source lines are one-based.
  return compareOrdinal(a.path.normalize("NFC"), b.path.normalize("NFC")) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    compareOrdinal(a.operonId, b.operonId) || compareOrdinal(a.path, b.path);
}

export function compileSavedFilter(
  definition: Record<string, unknown>, pinned: ReadonlySet<string> | null,
  configuration: FilesystemConfiguration, now: Date, timeZone?: string, projectInventory?: readonly OperonTask[],
) {
  // The Developer API returns flat task pages in sort order. Group and
  // subgroup settings are presentation metadata for the Operon UI.
  const dateTimeFields = new Set<string>();
  for (const spec of sortSpecs(definition)) {
    const { field } = object(spec);
    if (typeof field === "string" && (timeSlotFields.has(field) || field === "datetimeModified")) dateTimeFields.add(field);
  }
  const predicate = compileNode(definition.rootGroup ?? {
    logic: definition.matchLogic, children: definition.conditions,
  }, pinned, timeZone ? localDate(now, timeZone) : undefined, dateTimeFields, configuration, projectInventory);
  return { predicate, compare: compileSavedFilterOrder(definition, configuration), dateTimeFields };
}
