import { z } from "zod/v3";
import { isDeepStrictEqual } from "node:util";

type Json = Record<string, unknown>;

export const OperonResponseModeField = {
  responseMode: z
    .enum(["compact", "detailed"])
    .optional()
    .describe(
      "Default detailed. compact drops repeated task copies, available capabilities and fixed notices; null and empty task values are omitted. Refusals, uncertain outcomes and warnings stay complete.",
    ),
};

/**
 * Fixed Bridge notices, present in every live answer and still returned by
 * operon_status. Matched on their exact text: any other limitation, such as an
 * unsafe mutation journal, is always returned.
 */
const FIXED_LIVE_NOTICES = new Set([
  "Exact Operon semantics require Obsidian Desktop with Operon loaded; headless clients must treat persisted MCP snapshots as stale fallbacks.",
  "Unmanaged frontmatter properties are returned only for file tasks and only when includeProperties=true.",
  "Official Developer API applies that exceed the Bridge request budget return outcome-unknown with a recoveryRef; recover the same plan before any new mutation.",
  "Elevated or destructive Developer API applies require fresh confirmation in the owning Obsidian vault window; unattended consent fails closed after 45 seconds.",
]);

const isRecord = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Drops null, undefined and empty lists. Never applied to user properties. */
const prune = (value: Json): Json =>
  Object.fromEntries(
    Object.entries(value).filter(
      ([, item]) => item != null && !(Array.isArray(item) && item.length === 0),
    ),
  );

const without = (value: Json, ...keys: string[]): Json =>
  Object.fromEntries(
    Object.entries(value).filter(([key]) => !keys.includes(key)),
  );

/** An absent capability name is available; every unavailable one is named. */
function unavailable(value: Json): Json {
  if (!isRecord(value.capabilities)) return value;
  return {
    ...without(value, "capabilities"),
    unavailableCapabilities: Object.entries(value.capabilities)
      .filter(([, available]) => available !== true)
      .map(([name]) => name),
  };
}

/** Drops the fixed notices only; a list left empty goes too. */
function withoutFixedNotices(value: Json): Json {
  if (!Array.isArray(value.limitations)) return value;
  const { limitations, ...rest } = value;
  const kept = limitations.filter(
    (item) => !FIXED_LIVE_NOTICES.has(item as string),
  );
  return kept.length > 0 ? { ...rest, limitations: kept } : rest;
}

const compactRead = (value: Json): Json =>
  withoutFixedNotices(unavailable(value));

function compactTask(task: Json): Json {
  const result = prune(
    without(task, "sourceKind", "operonVersion", "bridgeVersion"),
  );
  if (isRecord(task.dates)) result.dates = prune(task.dates);
  return result;
}

function compactStatus(value: Json): Json {
  const result = { ...value };
  const { live, snapshot } = value;
  if (isRecord(live)) result.live = unavailable(without(live, "taxonomy"));
  if (!isRecord(snapshot)) return result;
  if (!isRecord(live)) {
    result.snapshot = unavailable(snapshot);
    return result;
  }
  const current: Json = {
    operonVersion: isRecord(live.operon) ? live.operon.version : undefined,
    bridgeVersion: isRecord(live.bridge) ? live.bridge.version : undefined,
    contractVersion: live.contractVersion,
    settingsSignature: live.settingsSignature,
  };
  // A snapshot that differs from the live runtime still says so.
  result.snapshot = Object.fromEntries(
    Object.entries(unavailable(snapshot)).filter(
      ([key, item]) => !(key in current) || current[key] !== item,
    ),
  );
  return result;
}

const trueFlags = (value: Json): Json =>
  Object.fromEntries(
    Object.entries(prune(value)).filter(([, item]) => item !== false),
  );

function compactConfiguration(value: Json): Json {
  const result = compactRead(value);
  const configuration = value.configuration as Json;
  const workflow = configuration.workflow as Json & { pipelines: Json[] };
  const priorities = configuration.priorities as Json & { items: Json[] };
  result.configuration = {
    ...configuration,
    workflow: {
      ...workflow,
      pipelines: workflow.pipelines.map((pipeline) => ({
        ...prune(pipeline),
        statuses: (pipeline.statuses as Json[]).map(trueFlags),
      })),
    },
    priorities: {
      ...priorities,
      items: priorities.items.map((item) => prune(without(item, "color"))),
    },
    keys: (configuration.keys as Json[]).map((key) => ({
      ...trueFlags(
        key.visiblePropertyName === key.canonicalKey
          ? without(key, "visiblePropertyName")
          : key,
      ),
      // Enabled is the common case: only a disabled key says so.
      enabled: key.enabled === false ? false : undefined,
    })),
  };
  return result;
}

/**
 * Requested values next to the current ones, for a dry-run. The receipt cannot
 * tell why it holds no current value under a requested name: the value may not
 * exist, may not have been read, or may be kept under Operon's canonical key.
 */
function plannedChanges(before: Json, requested: Json): Json {
  const planned = (current: unknown, item: unknown) =>
    current === undefined
      ? { beforeUnknown: true, requested: item }
      : { before: current, requested: item };
  const changes: Json = {};
  for (const [group, value] of Object.entries(requested)) {
    if ((group === "fields" || group === "properties") && isRecord(value)) {
      const current = before[group];
      changes[group] = Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          planned(isRecord(current) ? current[key] : undefined, item),
        ]),
      );
    } else {
      changes[group] = planned(before[group], value);
    }
  }
  return changes;
}

/**
 * Every value the mutation moved, including effects nobody requested. An added
 * value has no `before` and a removed one no `after`; null stays null.
 */
function appliedChanges(before: Json, after: Json): Json {
  const changes: Json = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const [previous, next] = [before[key], after[key]];
    if (isDeepStrictEqual(previous, next)) continue;
    if (
      (key === "dates" || key === "fields" || key === "properties") &&
      isRecord(previous) &&
      isRecord(next)
    ) {
      changes[key] = appliedChanges(previous, next);
    } else {
      changes[key] = { before: previous, after: next };
    }
  }
  return changes;
}

function compactPlan(plan: Json, receipt: Json): Json {
  const result: Json = {};
  const omitted: string[] = [];
  for (const [key, value] of Object.entries(withoutFixedNotices(plan))) {
    if (
      (key === "planDigest" || key === "recoveryRef") &&
      value === receipt[key]
    )
      continue;
    if (
      value === null ||
      typeof value !== "object" ||
      /effect|warning|limit|truncat|conflict|block|error|risk|consent/iu.test(key)
    )
      result[key] = value;
    else omitted.push(key);
  }
  return omitted.length > 0 ? { ...result, omitted } : result;
}

function compactProof(proof: Json): Json {
  const groups = proof.groupResults;
  const proven =
    (proof.status === "applied" || proof.status === "already-applied") &&
    Array.isArray(groups) &&
    groups.every((group) => isRecord(group) && group.status === "committed");
  return proven ? without(proof, "groupResults", "receipt") : proof;
}

function compactUpdate(receipt: Json): Json {
  // Refusals and uncertain outcomes are already short: keep every word.
  if (receipt.ok !== true) return receipt;
  const { before, requested, after, plan, nativeProof, ...rest } = receipt;
  const planned = receipt.status === "planned";
  const current = planned ? before : after;
  if (!isRecord(before) || !isRecord(current) || !isRecord(requested))
    return receipt;
  if (
    !planned &&
    (before.properties === undefined) !== (current.properties === undefined)
  )
    return receipt;
  return {
    ...rest,
    task: prune({
      operonId: current.operonId,
      description: current.description,
      path: current.path,
      line: current.line,
      revision: current.revision,
    }),
    changes: planned
      ? plannedChanges(before, requested)
      : // The new revision is returned with the task.
        appliedChanges(
          without(before, "revision", "sourceMtime"),
          without(current, "revision", "sourceMtime"),
        ),
    ...(isRecord(plan) ? { plan: compactPlan(plan, receipt) } : {}),
    ...(isRecord(nativeProof)
      ? { nativeProof: compactProof(nativeProof) }
      : {}),
  };
}

const PROJECTIONS: Readonly<Record<string, (value: Json) => Json>> = {
  operon_status: compactStatus,
  operon_get_configuration: compactConfiguration,
  operon_get_task: (value) => ({
    ...compactRead(value),
    task: compactTask(value.task as Json),
  }),
  operon_validate: compactRead,
  operon_update_task: compactUpdate,
};

/** Serializes a tool result. Without compact, the text is unchanged. */
export function operonResponseText(
  toolName: string,
  params: unknown,
  result: unknown,
): string {
  const project = PROJECTIONS[toolName];
  if (
    !project ||
    !isRecord(params) ||
    params.responseMode !== "compact" ||
    !isRecord(result)
  )
    return JSON.stringify(result, null, 2);
  try {
    return JSON.stringify({ responseMode: "compact", ...project(result) });
  } catch {
    // The operation already ran: a projection failure must never turn its
    // outcome into an error.
    return JSON.stringify(result, null, 2);
  }
}
