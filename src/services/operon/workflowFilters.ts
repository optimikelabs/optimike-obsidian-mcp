import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import {
  normalizeNeedle,
  type OperonConfiguration,
  type OperonQuery,
  type OperonTask,
} from "./contract.js";

type OperonWorkflow = OperonConfiguration["configuration"]["workflow"];
type WorkflowFilter = "statuses" | "statusIds" | "pipelines" | "pipelineIds";

export type UnknownWorkflowFilter = Readonly<{
  filter: WorkflowFilter;
  unknown: readonly string[];
  known: readonly string[];
  knownTruncated?: true;
}>;
export type UnknownWorkflowFilters = readonly UnknownWorkflowFilter[];

const MAX_UNKNOWN = 20;
const MAX_KNOWN = 200;
const MAX_LENGTH = 120;

// Only lists built here may cross the public error boundary: an arbitrary
// McpError (or Bridge response) cannot forge them.
const publicUnknownFilters = new WeakSet<object>();

export function isPublicUnknownWorkflowFilters(
  value: unknown,
): value is UnknownWorkflowFilters {
  return typeof value === "object" && value !== null && publicUnknownFilters.has(value);
}

const shorten = (values: readonly string[], limit: number) =>
  Object.freeze(values.slice(0, limit).map((value) => value.slice(0, MAX_LENGTH)));

/**
 * Tells a status or pipeline that does not exist from one that has no task.
 * A value is known when the Operon configuration declares it or when a task
 * still carries it. `authoritative` means that `workflow` is the configuration
 * these tasks were read with; without it, an unknown value is only reported.
 * Returns the warnings to add to the answer.
 */
export function checkWorkflowFilters(
  tasks: readonly OperonTask[],
  query: Pick<OperonQuery, WorkflowFilter>,
  workflow: OperonWorkflow | null,
  authoritative: boolean,
): string[] {
  const pipelines = workflow?.pipelines ?? [];
  const statuses = pipelines.flatMap((pipeline) => pipeline.statuses);
  const known: Record<WorkflowFilter, (string | null)[]> = {
    statuses: [...statuses.map((status) => status.value), ...tasks.map((task) => task.status)],
    statusIds: [...statuses.map((status) => status.id), ...tasks.map((task) => task.statusId)],
    pipelines: [...pipelines.map((pipeline) => pipeline.name), ...tasks.map((task) => task.pipeline)],
    pipelineIds: [...pipelines.map((pipeline) => pipeline.id), ...tasks.map((task) => task.pipelineId)],
  };
  const labels = [...statuses.map((status) => status.label), ...tasks.map((task) => task.statusLabel)];
  const requested = (Object.keys(known) as WorkflowFilter[]).filter((filter) => query[filter]?.length);
  const refused: UnknownWorkflowFilter[] = [];
  for (const filter of requested) {
    const names = [...new Set(known[filter].filter((name): name is string => Boolean(name?.trim())))];
    const accepted = new Set([...names, ...(filter === "statuses" ? labels : [])].map(normalizeNeedle));
    // A blank value keeps selecting the tasks without a status or pipeline.
    const unknown = (query[filter] ?? []).filter((value) => value.trim() && !accepted.has(normalizeNeedle(value)));
    if (unknown.length === 0) continue;
    refused.push(Object.freeze({
      filter,
      unknown: shorten(unknown, MAX_UNKNOWN),
      known: shorten(names, MAX_KNOWN),
      ...(names.length > MAX_KNOWN && { knownTruncated: true as const }),
    }));
  }
  if (refused.length > 0 && workflow && authoritative) {
    publicUnknownFilters.add(Object.freeze(refused));
    throw new McpError(
      BaseErrorCode.VALIDATION_ERROR,
      "Unknown Operon status or pipeline.",
      { reasonCode: "operon_unknown_workflow_value", unknownFilters: refused },
    );
  }
  const warnings = refused.map(({ filter, unknown }) =>
    `${filter}: no task or available Operon setting has ${unknown.map((value) => JSON.stringify(value)).join(", ")}. ` +
      "The current Operon configuration could not be checked, so this value may be misspelled or newer than this data.");
  if (!workflow && query.statuses?.length)
    warnings.push("The Operon workflow configuration is unavailable. statuses may miss tasks when given a label; prefer the full stored value.");
  return warnings;
}
