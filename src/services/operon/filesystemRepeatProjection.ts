import { isDeepStrictEqual } from "node:util";
import type { OperonTask } from "./contract.js";
import { object, type FilesystemConfiguration } from "./filesystemFormat.js";
import { editTaskSource, renderInlineTask, unsupportedFilesystemMutation } from "./filesystemMutationFormat.js";
import { isScheduledDateTime, isScheduledEstimate } from "./filesystemScheduleValues.js";

const rule = "mode=schedule|freq=week|interval=1";
const managedFields = new Set(["description", "status", "dateScheduled", "datetimeStart", "datetimeEnd", "estimate",
  "repeat", "repeatSeriesId", "repeatOccurrenceDate", "datetimeCreated", "datetimeModified"]);
const realDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) && isScheduledDateTime(value + "T00:00:00");

function nextWeek(date: string) {
  const day = new Date(date + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() + 7);
  const next = day.toISOString().slice(0, 10);
  if (!realDay(next)) return unsupportedFilesystemMutation("The next weekly occurrence is outside the supported calendar.");
  return next;
}

function registryPayload(content: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(content); }
  catch { return unsupportedFilesystemMutation("The repeat-series registry is not valid JSON."); }
  const value = object(parsed);
  const series = object(value.series);
  if (value.version !== 5 || series !== value.series || Object.keys(value).length !== 2 ||
      JSON.stringify(value, null, "\t") !== content) {
    return unsupportedFilesystemMutation("This repeat-series registry is outside the Operon 4.6 native storage format.");
  }
  return { value, series };
}

export function compileRepeatProjection(
  task: OperonTask,
  tasks: readonly OperonTask[],
  configuration: FilesystemConfiguration,
  source: string,
  registry: string,
  timestamp: string,
  effect: { doneStatus: string; nextId: string } | { skipDate: string },
) {
  const { seriesId: id, occurrenceDate: date } = task.recurrence ?? {};
  const { datetimeStart: start, datetimeEnd: end, scheduled } = task.dates;
  const estimate = task.fields.estimate;
  if (!id || !/^rs[a-z0-9]{5}$/u.test(id) || !realDay(date) || scheduled !== date || task.source !== "inline" ||
      task.line === null || task.checkbox !== "open" || task.fields.repeat !== rule || !start || !end ||
      start.length !== 19 || end.length !== 19 || start.slice(0, 10) !== date || end.slice(0, 10) !== date || end <= start ||
      typeof estimate !== "string" || !isScheduledEstimate(estimate) || task.tags.length ||
      Object.keys(task.fields).some(field => !managedFields.has(field)) || /[\r\uFEFF]/u.test(source) ||
      /\b(?:\d{4}-\d{2}-\d{2}|[Ww](?:5[0-3]|[1-4]\d|[1-9]))\b/u.test(task.description) ||
      configuration.keys.some(key => key.enabled && key.sync !== null && managedFields.has(key.canonicalKey) &&
        key.visiblePropertyName !== key.canonicalKey)) {
    return unsupportedFilesystemMutation("Headless recurrence requires a canonical open, timed weekly inline occurrence with simple fields.");
  }

  const lines = source.split("\n");
  const index = task.line - 1;
  if (!lines[index]?.startsWith("- [ ] ") || /^\s+\S/u.test(lines[index + 1] ?? "")) {
    return unsupportedFilesystemMutation("Nested or noncanonical repeated task layouts require Desktop.");
  }
  editTaskSource(source, task, configuration, { fields: {} });
  const siblings = tasks.filter(other => other.recurrence?.seriesId === id);
  if (siblings.some(other => other !== task && (other.checkbox !== "done" ||
      other.dates.scheduled !== other.recurrence?.occurrenceDate ||
      !realDay(other.recurrence?.occurrenceDate) || other.recurrence.occurrenceDate >= date))) {
    return unsupportedFilesystemMutation("The weekly series has another open occurrence or ambiguous history.");
  }

  const { value, series } = registryPayload(registry);
  const existing = Object.hasOwn(series, id) ? object(series[id]) : undefined;
  const sourceId = existing?.sourceTaskId ?? task.operonId;
  const skipDates = existing?.skipDates ?? [];
  if (!Array.isArray(skipDates) || skipDates.some(day => !realDay(day)) ||
      !isDeepStrictEqual(skipDates, [...new Set(skipDates)].sort()) ||
      !siblings.some(other => other.operonId === sourceId)) {
    return unsupportedFilesystemMutation("The stored recurring series has an unsupported history or skip list.");
  }
  const entry = {
    seriesId: id, sourceTaskId: sourceId, sourceFormat: "inline", baseTitle: null,
    lastMaterializedTitle: task.description, naming: { mode: "plain", template: task.description, weekTokenCase: null },
    skipDates,
    yamlPropertyValueRemovalConfigured: false, yamlPropertyValueRemovals: [],
    baseTemporalTemplate: { mode: "timed", dateShiftDays: 0, startDateShiftDays: 0, endDateShiftDays: 0,
      startTime: start.slice(11), endTime: end.slice(11), estimate },
    inlineCompletionMode: "keep-completed",
    createdAt: existing?.createdAt ?? timestamp, updatedAt: existing?.updatedAt ?? timestamp,
    overrides: { single: {}, following: [] },
  };
  if (existing && (!isDeepStrictEqual(existing, entry) ||
      [entry.createdAt, entry.updatedAt].some(value => typeof value !== "string" || !isScheduledDateTime(value)))) {
    return unsupportedFilesystemMutation("Series overrides, alternate naming, templates and completion modes require Desktop.");
  }

  let next = nextWeek(date);
  let content = source;
  let nextId: string | undefined;
  let updatedSkips = skipDates;
  if ("skipDate" in effect) {
    while (skipDates.includes(next)) next = nextWeek(next);
    if (effect.skipDate !== next) return unsupportedFilesystemMutation("Only the next unskipped weekly occurrence can be skipped headlessly.");
    updatedSkips = [...skipDates, next].sort();
  } else {
    while (skipDates.includes(next)) next = nextWeek(next);
    const pipeline = configuration.workflow.pipelines.find(row => row.id && row.id === task.pipelineId);
    const statuses = pipeline?.statuses.filter(row => row.id && row.isScheduledTarget && !row.isFinished && !row.isCancelled);
    if (statuses?.length !== 1 || !pipeline?.statuses.some(row => row.value === effect.doneStatus && row.isFinished && !row.isCancelled)) {
      return unsupportedFilesystemMutation("Headless recurrence requires one scheduled status and a completion in the same pipeline.");
    }
    nextId = effect.nextId;
    const completed = editTaskSource(source, task, configuration, { checkbox: "done",
      fields: { status: effect.doneStatus, dateCompleted: timestamp.slice(0, 10), datetimeModified: timestamp } });
    const following = renderInlineTask(task.description, [], {
      operonId: nextId, status: statuses[0].value, dateScheduled: next,
      datetimeStart: next + start.slice(10), datetimeEnd: next + end.slice(10), estimate,
      repeat: rule, repeatSeriesId: id, repeatOccurrenceDate: next, datetimeCreated: timestamp, datetimeModified: timestamp,
    }, "open");
    const completedLines = completed.split("\n");
    completedLines.splice(index, 0, following);
    content = completedLines.join("\n");
  }
  const updated = { ...(existing ?? entry), skipDates: updatedSkips, updatedAt: timestamp };
  return { content, nextId, registry: JSON.stringify({ ...value, series: { ...series, [id]: updated } }, null, "\t") };
}
