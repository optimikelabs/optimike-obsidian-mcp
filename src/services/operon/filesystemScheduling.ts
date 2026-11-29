import type { OperonTask } from "./contract.js";
import { formatOperonLocalTime, type FilesystemConfiguration } from "./filesystemFormat.js";
import { unsupportedFilesystemMutation } from "./filesystemMutationFormat.js";

type Patch = Record<string, string | null>;
const keys = ["datetimeStart", "datetimeEnd", "estimate"] as const;
const millisecondsPerDay = 86_400_000;

function wallTime(value: string): number {
  if (!/^(?:19|20)\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/u.test(value)) return NaN;
  const canonical = value.length === 16 ? value + ":00" : value;
  const time = new Date(canonical + "Z");
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 19) === canonical ? time.getTime() : NaN;
}

export const isScheduledDateTime = (value: string) => Number.isFinite(wallTime(value));

export const isScheduledEstimate = (value: string) =>
  /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)) && Number(value) <= 31_536_000;

export function hasFilesystemSchedule(fields: Record<string, unknown> | undefined, task?: OperonTask) {
  return Boolean(task?.fields.datetimeStart || task?.fields.datetimeEnd ||
    keys.some(key => Object.hasOwn(fields ?? {}, key)));
}

function localEpoch(value: string, zone: string) {
  const wall = wallTime(value);
  const offsets = new Set([wall - millisecondsPerDay, wall, wall + millisecondsPerDay].map(instant =>
    wallTime(formatOperonLocalTime(instant, zone)) - instant));
  const candidates = [...offsets].filter(Number.isFinite).map(offset => wall - offset).sort((a, b) => a - b);
  // A repeated wall time uses the earlier instant. A skipped wall time advances by the gap.
  const exact = candidates.find(candidate => wallTime(formatOperonLocalTime(candidate, zone)) === wall);
  const epoch = exact ?? candidates.find(candidate => wallTime(formatOperonLocalTime(candidate, zone)) > wall);
  if (epoch === undefined) return unsupportedFilesystemMutation("This local time is outside the supported scheduling range.");
  return epoch;
}

export function scheduleUpdate(patch: Patch, zone: string, task?: OperonTask): Patch {
  const value = (key: typeof keys[number]) =>
    Object.hasOwn(patch, key) ? patch[key] : String(task?.fields[key] ?? "") || null;
  const start = value("datetimeStart");
  const end = value("datetimeEnd");
  const estimate = value("estimate");
  if ((start && !isScheduledDateTime(start)) || (end && !isScheduledDateTime(end)) ||
      (estimate && !isScheduledEstimate(estimate))) {
    return unsupportedFilesystemMutation("The existing time slot or estimate uses a format outside the native replay coverage.");
  }

  const last = Object.keys(patch).filter(key => keys.some(schedulingKey => schedulingKey === key)).at(-1);
  const result = { ...patch };
  if (!start || (last === "estimate" && !estimate)) {
    if (start) result.datetimeStart = null;
    if (end) result.datetimeEnd = null;
    return result;
  }

  if (estimate && (last === "datetimeStart" || last === "estimate")) {
    const derived = formatOperonLocalTime(localEpoch(start, zone) + Number(estimate) * 1000, zone);
    if (!isScheduledDateTime(derived)) return unsupportedFilesystemMutation("The resulting time slot is outside the supported scheduling range.");
    result.datetimeEnd = derived;
  } else if (end && (last === "datetimeEnd" || last === "datetimeStart")) {
    const seconds = (localEpoch(end, zone) - localEpoch(start, zone)) / 1000;
    if (seconds > 0 && !isScheduledEstimate(String(seconds))) {
      return unsupportedFilesystemMutation("The resulting estimate is outside the supported scheduling range.");
    }
    result.estimate = seconds > 0 ? String(seconds) : null;
  }
  result.dateScheduled = start.slice(0, 10);
  return result;
}

export function scheduledStatus(task: OperonTask, fields: Patch, configuration: FilesystemConfiguration) {
  if (task.checkbox !== "open" || task.fields.dateScheduled || !fields.dateScheduled) return undefined;
  const { pipelines, defaultPipelineName } = configuration.workflow;
  const matching = pipelines.filter(pipeline => pipeline.id &&
    pipeline.statuses.some(status => status.id && status.value === task.status));
  const pipeline = matching.length === 1 ? matching[0] : pipelines.find(row => row.id && row.name === defaultPipelineName);
  const targets = pipeline?.statuses.filter(status => status.id && !status.isCancelled && !status.isFinished && status.isScheduledTarget);
  return targets?.length === 1 ? targets[0].value : undefined;
}


export function shiftSlotToDay(task: OperonTask, day: string | null): Patch {
  const { datetimeStart: start, datetimeEnd: end } = task.dates;
  if (!start || !end || !isScheduledDateTime(start) || !isScheduledDateTime(end) || start.length !== 19 || end.length !== 19) {
    return unsupportedFilesystemMutation("Headless scheduled-date updates require both canonical start and end datetimes.");
  }
  if (day === null) return { dateScheduled: null, datetimeStart: null, datetimeEnd: null };
  const delta = wallTime(day + "T00:00:00") - wallTime(start.slice(0, 10) + "T00:00:00");
  if (!Number.isFinite(delta)) return unsupportedFilesystemMutation("The new slot day is outside the supported scheduling range.");
  const shiftedEnd = new Date(wallTime(end) + delta).toISOString().slice(0, 19);
  if (!isScheduledDateTime(shiftedEnd)) return unsupportedFilesystemMutation("The shifted end is outside the supported scheduling range.");
  return { dateScheduled: day, datetimeStart: day + start.slice(10), datetimeEnd: shiftedEnd };
}
