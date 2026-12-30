import type { LocalRestApiPublicApi } from "obsidian-local-rest-api";
import { describeRestRoutes } from "../../shared/restOpenApi";
import { settingsText } from "../../shared/settingsLanguage";
import { acquireBackgroundExecution } from "./background-execution";
import { App, Platform, Plugin, PluginSettingTab, Setting, TFile, getLanguage } from "obsidian";
import {
  OPERON_BRIDGE_CONTRACT_VERSION,
  OPERON_BRIDGE_LEGACY_VERSIONS,
  OPERON_BRIDGE_BLOCKED_MUTATIONS,
  OPERON_BRIDGE_TESTED_VERSION,
  isIndexReady,
  isCanonicalVaultRelativePath,
  isCanonicalVaultMarkdownPath,
  interruptedMutationPayload,
  managedFieldOutcomeMatches,
  MutationReservationRegistry,
  mutationPathValidationError,
  resolveOperonCompatibility,
  resolveMutationPreflight,
  resolvePriorityStableId,
  workflowStatusMatches,
  normalizeTask,
  queryTasks,
  settingsSignature,
  stablePriorityOutcomeMatches,
  shouldAttemptIndexValidation,
  type OperonBridgeTask,
  type OperonTaskQuery,
  type RuntimeIndexedTask,
  type RuntimeIndexDiagnostics,
  type RuntimeKeyMapping,
  type RuntimePipeline,
  type RuntimePriorityDefinition,
  type RuntimeFileTaskTemplate,
  type OperonBridgeConfiguration,
  type OperonCompatibilityAdmission,
  type OperonCompatibilityState,
  type OperonSemanticConfiguration,
  type OperonWorkflowTaxonomy,
  type CachedMutation,
} from "./contract";
import { resolveTaskEnginePlugin } from "./task-engine-runtime";
import {
  genericMutationSnapshot,
  OperonDeveloperApiRuntimeAdapter,
  type DeveloperApiChannelStatus,
  type DeveloperApiReadCapability,
  type DeveloperApiMutationCapability,
  type DeveloperApiMutationResult,
  type DeveloperApiTaskWorkflowKind,
  type TaskWorkflowIdentityStore,
} from "./developer-api-adapter";
import {
  RestExtensionLifecycle,
  RestExtensionPartialMountError,
} from "../../shared/restExtensionLifecycle";

const EXTENSION_ID = "optimike-operon-bridge";
const REST_PREFIX = `/extensions/${EXTENSION_ID}/v1`;
const LOCAL_REST_PLUGIN_ID = "obsidian-local-rest-api";
const MUTATION_JOURNAL_VERSION = 2;
// Bounded settle wait for dry-runs only (never for an apply).
const DRY_RUN_SETTLE_WAIT_MS = 3_000;
const DRY_RUN_SETTLE_POLL_MS = 250;
const MUTATION_JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MUTATION_JOURNAL_LIMIT = 500;
const MUTATION_JOURNAL_MAX_SERIALIZED_CHARS = 16 * 1024 * 1024;
const TASK_WORKFLOW_IDENTITY_STORE_VERSION = 1;
const MUTATION_TERMINAL_STATUSES = new Set([
  "already-applied",
  "applied",
  "conflict",
  "failed",
  "invalid-input",
  "not-found",
  "not-ready",
  "outcome-unknown",
  "planned",
  "rejected",
]);
const MUTATION_SUCCESS_STATUSES = new Set([
  "already-applied",
  "applied",
  "planned",
]);

type MutationJournalState = "absent" | "valid" | "unsafe";

interface OptimikeOperonBridgeSettings {
  mutationsEnabled: boolean;
}

interface PersistedMutationJournalEntry {
  idempotencyKey: string;
  signature: string;
  state: "in-progress" | "terminal";
  updatedAt: string;
  operationId: string;
  requested?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  httpStatus?: number;
  dispatchProvenance?: "proven-pre-dispatch" | "unknown-or-dispatched";
}

interface PersistedTaskWorkflowIdentity {
  key: string;
  operonId: string;
  updatedAt: string;
}

function nativeDispatchProvenance(
  native: DeveloperApiMutationResult,
): "proven-pre-dispatch" | "unknown-or-dispatched" {
  return native.ok === false &&
    native.code === "not-ready" &&
    native.mutationMayHaveApplied === false
    ? "proven-pre-dispatch"
    : "unknown-or-dispatched";
}

const DEFAULT_BRIDGE_SETTINGS: OptimikeOperonBridgeSettings = {
  mutationsEnabled: false,
};

class OptimikeOperonBridgeSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly bridge: OptimikeOperonBridgePlugin,
  ) {
    super(app, bridge);
  }

  display(): void {
    const t = settingsText(getLanguage);
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName(t("Allow task mutations", "Mutations agentiques Operon"))
      .setDesc(
        t(
          "Off by default. Lets the server create and change Operon tasks; reading tasks stays available either way.",
          "Autorise les routes de création et modification. Désactivé par défaut ; les lectures restent disponibles.",
        ),
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.bridge.settings.mutationsEnabled)
          .onChange(async (value) => this.bridge.setMutationsEnabled(value)),
      );
  }
}

interface OperonRuntime {
  plugin: any;
  pluginId: "kairelys" | "operon";
  pluginName: string;
  api: OperonPublicApiV1 | null;
  version: string;
  compatible: boolean;
  compatibilityState: OperonCompatibilityState;
  compatibilityAdmission: OperonCompatibilityAdmission;
  compatibilityReason: string;
  indexer: {
    getAllTasks: () => RuntimeIndexedTask[];
    getTask: (operonId: string) => RuntimeIndexedTask | undefined;
    getGeneration: () => number;
    getIndexV8Diagnostics: () => Promise<RuntimeIndexDiagnostics>;
    validateIndexV8Now?: () => Promise<{ status?: string; code?: string }>;
    getDuplicateRegistry?: () => {
      revision?: number;
      totalConflictCount?: number;
      conflicts?: Array<{ operonId: string; instances?: unknown[] }>;
    };
    taskCount?: number;
  };
  pipelines: RuntimePipeline[];
  keyMappings: RuntimeKeyMapping[];
  priorities: RuntimePriorityDefinition[];
  language: string;
  defaultPipelineName: string | null;
  developerApi?: OperonDeveloperApiRuntimeAdapter;
}

interface BridgeCapabilities {
  status: boolean;
  configuration: boolean;
  list: boolean;
  get: boolean;
  query: boolean;
  validate: boolean;
  diagnostics: boolean;
  finder: boolean;
  resolve: boolean;
  relationships: boolean;
  context: boolean;
  timers: boolean;
  adopt: boolean;
  periodicCreate: boolean;
  periodicUpdate: boolean;
  create: boolean;
  update: boolean;
  pinned: boolean;
  transition: boolean;
  relationshipMutation: boolean;
  recurrenceMutation: boolean;
  convert: boolean;
  filterQuery: boolean;
  relocate: boolean;
  recovery: boolean;
  taskWorkflowRecovery: boolean;
}

interface OperonPublicMutationResult {
  ok: boolean;
  operonId: string | null;
  code:
    | "applied"
    | "not-ready"
    | "not-found"
    | "invalid-input"
    | "conflict"
    | "rejected"
    | "failed";
  message?: string;
}

interface OperonPublicApiV1 {
  version: "1";
  capabilities: () => {
    ready: boolean;
    adopt: boolean;
    create: boolean;
    update: boolean;
    transition: boolean;
    convert: boolean;
    filterQuery: boolean;
    relocate: boolean;
  };
  adoptInlineTask: (
    input: Record<string, unknown>,
  ) => Promise<OperonPublicMutationResult>;
  createTask: (
    input: Record<string, unknown>,
  ) => Promise<OperonPublicMutationResult>;
  updateTask: (
    operonId: string,
    input: Record<string, unknown>,
  ) => Promise<OperonPublicMutationResult>;
  transitionTask: (
    operonId: string,
    input: Record<string, unknown>,
  ) => Promise<OperonPublicMutationResult>;
  convertTask: (
    operonId: string,
    input: Record<string, unknown>,
  ) => Promise<OperonPublicMutationResult>;
  queryFilterSet: (input: Record<string, unknown>) => Promise<{
    ok: boolean;
    code: "ok" | "not-ready" | "not-found" | "invalid-input" | "failed";
    operonIds: string[];
    message?: string;
  }>;
  relocateTask: (
    operonId: string,
    input: Record<string, unknown>,
  ) => Promise<OperonPublicMutationResult>;
}

interface StableTaskRead {
  tasks: OperonBridgeTask[];
  generation: number;
  settingsSignature: string;
}

const STABLE_READ_MAX_ATTEMPTS = 2;

const BASE_LIMITATIONS = [
  "Exact Operon semantics require Obsidian Desktop with Operon loaded; headless clients must treat persisted MCP snapshots as stale fallbacks.",
  "Unmanaged frontmatter properties are returned only for file tasks and only when includeProperties=true.",
  "Official Developer API applies that exceed the Bridge request budget return outcome-unknown with a recoveryRef; recover the same plan before any new mutation.",
  "Elevated or destructive Developer API applies require fresh confirmation in the owning Obsidian vault window; unattended consent fails closed after 45 seconds.",
];

const READ_ONLY_LIMITATIONS = [
  ...BASE_LIMITATIONS,
  "Mutations require the loaded engine's official mutation contract and an explicit opt-in in Optimike Operon Bridge settings.",
];

function boolValue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value ?? "").toLowerCase());
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function numberValue(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readQueryValue(req: any, key: string): unknown {
  const query = req?.query;
  if (typeof query === "function") {
    try {
      return query.call(req, key);
    } catch {
      return undefined;
    }
  }
  if (query && typeof query === "object") return query[key];
  return undefined;
}

function responseStatus(res: any, status: number): any {
  if (typeof res?.status === "function") return res.status(status);
  if (res && "statusCode" in res) res.statusCode = status;
  return res;
}

function sendJson(res: any, status: number, payload: unknown): void {
  const target = responseStatus(res, status);
  if (typeof target?.json === "function") {
    // The Local REST API serializer is outside this plugin's control. Keep a
    // hostile native failure from reaching it directly, including a revoked
    // Proxy or a getter that throws while a route is completing its response.
    let publicPayload: unknown;
    try {
      publicPayload = publicOperonHttpFailurePayload(payload);
    } catch {
      publicPayload = publicOperonErrorPayload(undefined);
    }
    try {
      target.json(publicPayload);
    } catch {
      // A failed serialization must not make the route retry the native
      // mutation or expose the original payload through a framework error.
      target.json(publicOperonErrorPayload(undefined));
    }
    return;
  }
  throw new Error("Local REST API response does not expose json().");
}

type OperonPublicErrorDescriptor = {
  code: string;
  reasonCode: string;
  status: "failed" | "not_found" | "rejected" | "unavailable";
  retryable: boolean;
  message: string;
};

const OPERON_PUBLIC_ERRORS: Record<string, OperonPublicErrorDescriptor> = {
  capability_pending_approval: {
    code: "capability_pending_approval",
    reasonCode: "capability_pending_approval",
    status: "unavailable",
    retryable: true,
    message:
      "Pin capability approval is pending. Approve tasks.pinned.preview and tasks.pinned.apply for the Bridge in Operon settings, then retry.",
  },
  bridge_error: {
    code: "bridge_error",
    reasonCode: "bridge_failure",
    status: "failed",
    retryable: false,
    message: "The Operon Bridge request could not be completed.",
  },
  validation_error: {
    code: "validation_error",
    reasonCode: "request_rejected",
    status: "rejected",
    retryable: false,
    message: "The request could not be validated.",
  },
  not_found: {
    code: "not_found",
    reasonCode: "resource_not_found",
    status: "not_found",
    retryable: false,
    message: "The requested Operon resource was not found.",
  },
  conflict: {
    code: "conflict",
    reasonCode: "state_conflict",
    status: "rejected",
    retryable: false,
    message: "The request conflicts with the current Operon state.",
  },
  // A stale expectedRevision is the most common, fully recoverable mutation
  // refusal (any Operon upgrade, or an edit to a sibling task in the same note,
  // changes the projected revision). Report it as such instead of collapsing it
  // into the generic bridge_failure, which reads like a broken Bridge.
  revision_conflict: {
    code: "revision_conflict",
    reasonCode: "revision_mismatch",
    status: "rejected",
    retryable: true,
    message:
      "expectedRevision does not match the live task revision. Re-read the task, then plan again with its current revision.",
  },
  // Preflight refusals: nothing was dispatched for THIS call. Without their own
  // descriptor they collapsed into bridge_error ("could not be completed"),
  // which agents read as a broken Bridge (#152 follow-up).
  idempotency_key_reused: {
    code: "idempotency_key_reused",
    reasonCode: "idempotency_key_reused",
    status: "rejected",
    retryable: false,
    message:
      "This idempotencyKey was already used for a different mutation request (often the dry-run). This call applied nothing. Use a new idempotencyKey for the apply, or check the earlier request's result first.",
  },
  source_line_conflict: {
    code: "source_line_conflict",
    reasonCode: "source_line_mismatch",
    status: "rejected",
    retryable: true,
    message:
      "expectedLine does not match the live source line. Re-read the task, then plan again.",
  },
  interrupted_in_progress: {
    code: "interrupted_in_progress",
    reasonCode: "outcome_unverified",
    status: "failed",
    retryable: false,
    message:
      "The Bridge restarted while this mutation was in progress; it may have applied. Inspect pending recoveries and recover the same plan before retrying.",
  },
  consent_required: {
    code: "consent_required",
    reasonCode: "consent_unavailable",
    status: "rejected",
    retryable: true,
    message:
      "Operon needs a fresh confirmation in the vault window for this elevated plan. Bring the Obsidian window to the front, then apply again and confirm within 45 seconds.",
  },
  consent_denied: {
    code: "consent_denied",
    reasonCode: "consent_denied",
    status: "rejected",
    retryable: false,
    message:
      "The operator declined this plan in Obsidian. Do not retry it without a new decision.",
  },
  operon_rejected: {
    code: "operon_rejected",
    reasonCode: "native_rejected",
    status: "rejected",
    retryable: false,
    message:
      "Operon rejected the mutation. Re-read the task and the live configuration before planning again.",
  },
  outcome_unknown: {
    code: "outcome_unknown",
    reasonCode: "outcome_unverified",
    status: "failed",
    retryable: false,
    message:
      "The mutation outcome could not be verified. Use the recovery reference before retrying.",
  },
  outcome_unverified: {
    code: "outcome_unverified",
    reasonCode: "outcome_unverified",
    status: "failed",
    retryable: false,
    message:
      "The mutation outcome could not be verified. Use the recovery reference before retrying.",
  },
  // A native failure that may have applied (mutationMayHaveApplied: true) must
  // not read as "could not be completed": a retry with a new key could
  // duplicate a created task (#152 follow-up, 8 production receipts).
  mutation_may_have_applied: {
    code: "outcome_unverified",
    reasonCode: "outcome_unverified",
    status: "failed",
    retryable: false,
    message:
      "The Operon mutation failed and may have applied. Read the task (operon_get_task or operon_find_tasks) and check pending recoveries before any retry; never retry it with a new idempotencyKey.",
  },
  outcome_mismatch: {
    code: "outcome_mismatch",
    reasonCode: "outcome_mismatch",
    status: "failed",
    retryable: false,
    message: "The mutation result did not match its verified postcondition.",
  },
  mutation_journal_persistence_failed: {
    code: "mutation_journal_persistence_failed",
    reasonCode: "receipt_persistence_failed",
    status: "failed",
    retryable: false,
    message:
      "The mutation receipt could not be persisted. Inspect recovery before retrying.",
  },
  mutation_journal_unsafe: {
    code: "mutation_journal_unsafe",
    reasonCode: "mutation_journal_unsafe",
    status: "unavailable",
    retryable: false,
    message:
      "The persisted mutation journal is unsafe. Repair it explicitly before requesting another mutation.",
  },
  task_workflow_capability_unavailable: {
    code: "task_workflow_capability_unavailable",
    reasonCode: "capability_unavailable",
    status: "unavailable",
    retryable: true,
    message: "The required Operon task-workflow capability is unavailable.",
  },
  operon_index_not_settled: {
    code: "operon_index_not_settled",
    reasonCode: "index_not_settled",
    status: "unavailable",
    retryable: true,
    message: "The Operon live index is not settled yet; retry the mutation.",
  },
  operon_mutation_capability_unavailable: {
    code: "operon_mutation_capability_unavailable",
    reasonCode: "mutation_capability_unavailable",
    status: "unavailable",
    retryable: true,
    message: "The required Operon mutation capability is unavailable.",
  },
  mutation_unavailable: {
    code: "mutation_unavailable",
    reasonCode: "mutation_unavailable",
    status: "unavailable",
    retryable: true,
    message: "The requested mutation is currently unavailable.",
  },
  operon_unavailable: {
    code: "operon_unavailable",
    reasonCode: "operon_unavailable",
    status: "unavailable",
    retryable: true,
    message: "Operon is currently unavailable.",
  },
  recovery_unavailable: {
    code: "recovery_unavailable",
    reasonCode: "recovery_unavailable",
    status: "unavailable",
    retryable: true,
    message: "Operon recovery is currently unavailable.",
  },
  operon_configuration_unavailable: {
    code: "operon_configuration_unavailable",
    reasonCode: "configuration_unavailable",
    status: "unavailable",
    retryable: true,
    message: "Operon configuration is currently unavailable.",
  },
  operon_diagnostics_unavailable: {
    code: "operon_diagnostics_unavailable",
    reasonCode: "diagnostics_unavailable",
    status: "unavailable",
    retryable: true,
    message: "Operon diagnostics are currently unavailable.",
  },
  operon_timers_unavailable: {
    code: "operon_timers_unavailable",
    reasonCode: "timers_unavailable",
    status: "unavailable",
    retryable: true,
    message: "Operon timers are currently unavailable.",
  },
  task_workflow_recovery_unavailable: {
    code: "task_workflow_recovery_unavailable",
    reasonCode: "recovery_unavailable",
    status: "unavailable",
    retryable: true,
    message: "Operon task-workflow recovery is currently unavailable.",
  },
  capability_unavailable: {
    code: "capability_unavailable",
    reasonCode: "capability_unavailable",
    status: "unavailable",
    retryable: true,
    message: "The required Operon capability is unavailable.",
  },
  query_error: {
    code: "query_error",
    reasonCode: "query_rejected",
    status: "rejected",
    retryable: false,
    message: "The Operon query could not be completed.",
  },
  filter_query_error: {
    code: "filter_query_error",
    reasonCode: "filter_query_rejected",
    status: "rejected",
    retryable: false,
    message: "The saved-filter query could not be completed.",
  },
  operon_finder_error: {
    code: "operon_finder_error",
    reasonCode: "finder_rejected",
    status: "rejected",
    retryable: false,
    message: "The Operon task lookup could not be completed.",
  },
  operon_resolve_error: {
    code: "operon_resolve_error",
    reasonCode: "resolve_rejected",
    status: "rejected",
    retryable: false,
    message: "The Operon task resolution could not be completed.",
  },
  operon_relationships_error: {
    code: "operon_relationships_error",
    reasonCode: "relationships_rejected",
    status: "rejected",
    retryable: false,
    message: "The Operon relationship query could not be completed.",
  },
  operon_context_error: {
    code: "operon_context_error",
    reasonCode: "context_rejected",
    status: "rejected",
    retryable: false,
    message: "The Operon context query could not be completed.",
  },
};

const OPERON_PUBLIC_ERROR_ALIASES: Record<string, string> = {
  "invalid-input": "validation_error",
  "not-found": "not_found",
  "not-ready": "operon_unavailable",
  "outcome-unknown": "outcome_unknown",
  rejected: "operon_rejected",
};

export function publicOperonErrorPayload(
  _error: unknown,
  requestedCode = "bridge_error",
): Record<string, unknown> {
  const rawCode =
    typeof requestedCode === "string" ? requestedCode : "bridge_error";
  const code = Object.prototype.hasOwnProperty.call(
    OPERON_PUBLIC_ERROR_ALIASES,
    rawCode,
  )
    ? OPERON_PUBLIC_ERROR_ALIASES[rawCode]!
    : rawCode;
  const descriptor = Object.prototype.hasOwnProperty.call(
    OPERON_PUBLIC_ERRORS,
    code,
  )
    ? OPERON_PUBLIC_ERRORS[code]!
    : OPERON_PUBLIC_ERRORS.bridge_error;
  return {
    ok: false,
    contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
    status: descriptor.status,
    retryable: descriptor.retryable,
    error: {
      code: descriptor.code,
      reasonCode: descriptor.reasonCode,
      message: descriptor.message,
    },
    limitations: READ_ONLY_LIMITATIONS,
  };
}

const errorPayload = publicOperonErrorPayload;

const PUBLIC_MUTATION_FAILURE_STATUSES = new Set([
  "conflict",
  "failed",
  "invalid-input",
  "not-found",
  "not-ready",
  "outcome-unknown",
  "rejected",
]);

// These are deliberately narrow: operation ids are Bridge-generated UUIDv4s,
// and recovery refs are the opaque Developer API V1 references accepted by the
// adapter. A value that merely happens to be a string is not receipt evidence.
const PUBLIC_OPERATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PUBLIC_RECOVERY_REF = /^dvr1_[0-9a-f]{48}$/u;
const PUBLIC_PLAN_DIGEST = /^[a-f0-9]{64}$/u;
const PUBLIC_TASK_REVISION = /^fnv1a32:[0-9a-f]{8}$/u;
// Idempotency keys are caller-provided correlation tokens. Keep the public
// receipt contract deliberately narrower than arbitrary request text so a
// malformed direct Bridge caller cannot reflect paths or task content here.
const PUBLIC_IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u;

type SafeField = { readable: boolean; value: unknown };

/**
 * Treat adapter outputs as hostile at the public boundary. `typeof` alone is
 * not enough: revoked Proxies can throw on Array.isArray and property access,
 * while ordinary objects can expose throwing getters. The public error
 * contract is deliberately recoverable from a missing field, never from an
 * attempted coercion of its value.
 */
function safeRecord(value: unknown): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sendStatusJson(res: any, status: number, payload: unknown): void {
  const target = responseStatus(res, status);
  if (typeof target?.json !== "function") {
    throw new Error("Local REST API response does not expose json().");
  }
  target.json(payload);
}

/** Generic mutation bodies are JSON records, never class instances. The
 * immutable clone in `genericMutationSnapshot` has already
 * rejected getters, cycles and uninspectable proxies; this keeps the route
 * containers themselves from quietly accepting an exotic object. */
function safePlainRecord(value: unknown): Record<string, unknown> | null {
  const record = safeRecord(value);
  if (!record) return null;
  try {
    const prototype = Object.getPrototypeOf(record);
    return prototype === Object.prototype || prototype === null ? record : null;
  } catch {
    return null;
  }
}

function safeArray(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeField(
  record: Record<string, unknown> | null,
  key: string,
): SafeField {
  if (!record) return { readable: false, value: undefined };
  try {
    return { readable: true, value: record[key] };
  } catch {
    return { readable: false, value: undefined };
  }
}

type DateScheduledRestrictedRestRoute = "create" | "update" | "recurrence";

function ownDataField(
  record: Record<string, unknown>,
  key: string,
): { present: boolean; value?: unknown } | null {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { present: false };
    if (!("value" in descriptor)) return null;
    return { present: true, value: descriptor.value };
  } catch {
    return null;
  }
}

/**
 * The generic REST routes must not even negotiate/reserve a native mutation for
 * scheduled-date changes. The typed Developer API mapping remains shared with
 * the two periodic workflows, which are the only public REST entry points that
 * may use it.
 */
function restDateScheduledBoundaryError(
  route: DateScheduledRestrictedRestRoute,
  body: Record<string, unknown>,
): string | null {
  const containerKey =
    route === "create" ? "task" : route === "update" ? "patch" : "changes";
  const containerField = ownDataField(body, containerKey);
  if (!containerField || !containerField.present) {
    return `${containerKey} must be an object.`;
  }
  const container = safePlainRecord(containerField.value);
  if (!container) return `${containerKey} must be an object.`;
  if (route === "recurrence") return null;
  const fields = ownDataField(container, "fields");
  if (!fields || !fields.present) return null;
  return safePlainRecord(fields.value) ? null : "fields must be an object.";
}

function genericRestMutationBodySnapshot(
  body: Record<string, unknown>,
): { body: Record<string, unknown> } | { error: string } {
  const snapshot = genericMutationSnapshot(body);
  if (!snapshot.ok) return { error: snapshot.message };
  const record = safePlainRecord(snapshot.snapshot);
  return record
    ? { body: record }
    : { error: "Generic mutation body must be a JSON object." };
}

function safeStringField(
  record: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const field = safeField(record, key);
  return field.readable && typeof field.value === "string"
    ? field.value
    : undefined;
}

function safeBooleanField(
  record: Record<string, unknown> | null,
  key: string,
): boolean | undefined {
  const field = safeField(record, key);
  return field.readable && typeof field.value === "boolean"
    ? field.value
    : undefined;
}

/** `instanceof` can invoke a hostile object's getPrototypeOf trap. Never let
 * an exception classifier become a second failure path for a public route. */
function safeInstanceOf<T extends object>(
  value: unknown,
  constructor: abstract new (...args: any[]) => T,
): value is T {
  try {
    return value instanceof constructor;
  } catch {
    return false;
  }
}

function publicOperationId(value: unknown): string | undefined {
  return typeof value === "string" && PUBLIC_OPERATION_ID.test(value)
    ? value
    : undefined;
}

function publicRecoveryRef(value: unknown): string | undefined {
  return typeof value === "string" && PUBLIC_RECOVERY_REF.test(value)
    ? value
    : undefined;
}

function publicIdempotencyKey(value: unknown): string | undefined {
  return typeof value === "string" && PUBLIC_IDEMPOTENCY_KEY.test(value)
    ? value
    : undefined;
}

function mutationJournalDiagnostic(
  state: MutationJournalState | undefined,
): Record<string, unknown> {
  return state === "unsafe"
    ? {
        state: "unsafe",
        reasonCode: "mutation_journal_unsafe",
        nextAction:
          "Back up and repair or remove the mutation journal explicitly, then reload the Bridge.",
      }
    : { state: state ?? "absent" };
}

function unsafeMutationJournalResponse(
  idempotencyKey: string,
  operationId: string,
): {
  httpStatus: number;
  payload: Record<string, unknown>;
} {
  return {
    httpStatus: 503,
    payload: {
      ok: false,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId,
      ...(publicIdempotencyKey(idempotencyKey) ? { idempotencyKey } : {}),
      status: "not-ready",
      before: null,
      requested: {},
      after: null,
      error: {
        code: "mutation_journal_unsafe",
        message:
          "The persisted mutation journal is unsafe. Repair it explicitly before requesting another mutation.",
      },
      retryable: false,
      mutationMayHaveApplied: false,
      source: "operon-live",
      stale: false,
    },
  };
}

type OperationIdCrypto = {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: (values: Uint8Array) => Uint8Array;
};

export function createOpaqueOperationId(
  cryptoApi: OperationIdCrypto | undefined = globalThis.crypto,
): string {
  const uuid = cryptoApi?.randomUUID?.();
  if (uuid && PUBLIC_OPERATION_ID.test(uuid)) return uuid;
  const bytes = new Uint8Array(16);
  if (!cryptoApi?.getRandomValues)
    throw new Error(
      "A cryptographic random source is required for operation ids.",
    );
  cryptoApi.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

/**
 * Failure receipts cross the same HTTP boundary as ordinary route errors.
 * Keep the durable recovery evidence but never echo the sealed request,
 * task projection, backend message, or arbitrary native result fields.
 */
export function publicOperonMutationFailurePayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const record = safeRecord(payload);
  const rawError = safeRecord(safeField(record, "error").value);
  const requestedCode =
    safeStringField(rawError, "code") ??
    safeStringField(record, "status") ??
    "bridge_error";
  const publicError = publicOperonErrorPayload(undefined, requestedCode) as {
    error: Record<string, unknown>;
  };
  const suppliedStatus = safeStringField(record, "status");
  const status =
    suppliedStatus && PUBLIC_MUTATION_FAILURE_STATUSES.has(suppliedStatus)
      ? suppliedStatus
      : "failed";
  const planDigest = safeStringField(record, "planDigest");
  const operationId = publicOperationId(safeField(record, "operationId").value);
  const recoveryRef = publicRecoveryRef(safeField(record, "recoveryRef").value);
  const idempotencyKey = publicIdempotencyKey(
    safeField(record, "idempotencyKey").value,
  );
  const retryable = safeBooleanField(record, "retryable") === true;
  const mutationMayHaveApplied = safeBooleanField(
    record,
    "mutationMayHaveApplied",
  );
  // Receipts are filtered twice on the HTTP path (durable response, then
  // sendJson): keep the transformation idempotent.
  const alreadyMayHaveApplied =
    safeStringField(rawError, "message") ===
    OPERON_PUBLIC_ERRORS.mutation_may_have_applied!.message;
  if (
    mutationMayHaveApplied === true &&
    (publicError.error.code === OPERON_PUBLIC_ERRORS.bridge_error!.code ||
      alreadyMayHaveApplied)
  ) {
    const uncertain = OPERON_PUBLIC_ERRORS.mutation_may_have_applied!;
    publicError.error = {
      code: uncertain.code,
      reasonCode: uncertain.reasonCode,
      message: uncertain.message,
    };
  }
  const recoveryRequired = safeBooleanField(record, "recoveryRequired");
  const stale = safeBooleanField(record, "stale") === true;
  // A revision conflict may hand back the live revision: it is an opaque
  // content hash, never task text, and saves the caller a re-read before it
  // plans again. Any other value shape is dropped.
  // Public receipts are filtered again at the HTTP boundary (sendJson), where
  // `before` is already gone: keep an already-public currentRevision.
  const liveRevision =
    requestedCode === "revision_conflict"
      ? (safeStringField(
          safeRecord(safeField(record, "before").value),
          "revision",
        ) ?? safeStringField(record, "currentRevision"))
      : undefined;
  const currentRevision =
    typeof liveRevision === "string" && PUBLIC_TASK_REVISION.test(liveRevision)
      ? liveRevision
      : undefined;
  return {
    ok: false,
    contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
    ...(operationId ? { operationId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    status,
    // `requested` remains structurally present for the durable MCP receipt,
    // but must never carry path, task, content, field, or sealed-plan data.
    requested: {},
    retryable,
    ...(mutationMayHaveApplied !== undefined ? { mutationMayHaveApplied } : {}),
    ...(recoveryRequired !== undefined ? { recoveryRequired } : {}),
    ...(recoveryRef ? { recoveryRef } : {}),
    ...(typeof planDigest === "string" && PUBLIC_PLAN_DIGEST.test(planDigest)
      ? { planDigest }
      : {}),
    ...(currentRevision ? { currentRevision } : {}),
    source: "operon-live",
    stale,
    error: publicError.error,
  };
}

/** Applies the public failure boundary to every REST response, including a
 * backend-native failure that happens to be returned with a successful HTTP
 * status. */
export function publicOperonHttpFailurePayload(payload: unknown): unknown {
  const record = safeRecord(payload);
  if (!record) {
    // Primitives and ordinary arrays are not Bridge failure receipts. A
    // non-array object that could not be inspected is hostile/invalid and
    // must not be handed through to the JSON serializer unchanged.
    if (payload && typeof payload === "object" && !safeArray(payload)) {
      return publicOperonErrorPayload(undefined);
    }
    return payload;
  }
  const ok = safeField(record, "ok");
  // A response object whose discriminator cannot be read is unsafe to give to
  // Local REST's JSON serializer. Fail closed with a stable public error.
  if (!ok.readable) return publicOperonErrorPayload(undefined);
  if (ok.value !== false) return payload;
  const isMutationFailure =
    typeof safeField(record, "operationId").value === "string" ||
    typeof safeField(record, "recoveryRef").value === "string" ||
    typeof safeField(record, "mutationMayHaveApplied").value === "boolean" ||
    typeof safeField(record, "recoveryRequired").value === "boolean";
  if (isMutationFailure) return publicOperonMutationFailurePayload(record);
  const rawError = safeRecord(safeField(record, "error").value);
  const requestedCode =
    safeStringField(rawError, "code") ??
    safeStringField(record, "status") ??
    "bridge_error";
  return publicOperonErrorPayload(undefined, requestedCode);
}

class TaskWorkflowCapabilityUnavailableError extends Error {
  constructor(kind: DeveloperApiTaskWorkflowKind) {
    super(
      `Operon task-workflow Developer API capability or recovery support is unavailable: ${kind}; no Markdown or private-API fallback is used.`,
    );
    this.name = "TaskWorkflowCapabilityUnavailableError";
  }
}

class OperonIndexNotSettledError extends Error {
  constructor() {
    super("Operon live index is not settled.");
    this.name = "OperonIndexNotSettledError";
  }
}

class PinnedCapabilityPendingError extends Error {}

class OperonMutationCapabilityUnavailableError extends Error {
  constructor(capability?: string) {
    super(
      `Operon mutation or recovery capability is unavailable${
        capability ? `: ${capability}` : "."
      }`,
    );
    this.name = "OperonMutationCapabilityUnavailableError";
  }
}

/**
 * Per-request proof that this handler, rather than another concurrent request
 * sharing its idempotency key, owns the active Bridge reservation.
 */
type MutationFailureScope = {
  idempotencyKey?: string;
  signature?: string;
  reservationOperationId?: string;
};

type MutationHttpResponse = {
  httpStatus: number;
  payload: Record<string, unknown>;
};

type MutationPreflightFlightOutcome =
  | { kind: "response"; response: MutationHttpResponse }
  | { kind: "error"; error: unknown };

type MutationPreflightFlight = {
  signature: string;
  ownerId: string;
  promise: Promise<MutationPreflightFlightOutcome>;
  resolve: (outcome: MutationPreflightFlightOutcome) => void;
};

type MutationPreflightPreparation<T> =
  | { kind: "ready"; value: T }
  | { kind: "response"; response: MutationHttpResponse };

function sanitizeQuery(input: unknown): OperonTaskQuery {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const source = input as Record<string, unknown>;
  const query: OperonTaskQuery = {};
  const stringArrays = [
    "operonIds",
    "sources",
    "checkboxes",
    "statuses",
    "statusIds",
    "pipelines",
    "pipelineIds",
    "priorities",
    "tiers",
    "pathIncludes",
    "pathExcludes",
    "tagsAny",
    "tagsAll",
  ] as const;
  for (const key of stringArrays) {
    if (Array.isArray(source[key])) {
      (query as Record<string, unknown>)[key] = source[key]
        .map((value) => String(value).trim())
        .filter(Boolean);
    }
  }
  if (typeof source.search === "string") query.search = source.search;
  if (source.parentTask === null || typeof source.parentTask === "string") {
    query.parentTask = source.parentTask;
  }
  if (Array.isArray(source.dates))
    query.dates = source.dates as OperonTaskQuery["dates"];
  if (
    source.fieldEquals &&
    typeof source.fieldEquals === "object" &&
    !Array.isArray(source.fieldEquals)
  ) {
    query.fieldEquals = Object.fromEntries(
      Object.entries(source.fieldEquals as Record<string, unknown>).map(
        ([key, value]) => [
          key,
          Array.isArray(value) ? value.map(String) : String(value),
        ],
      ),
    );
  }
  if (
    source.propertyEquals &&
    typeof source.propertyEquals === "object" &&
    !Array.isArray(source.propertyEquals)
  ) {
    query.propertyEquals = source.propertyEquals as Record<string, unknown>;
  }
  if (Array.isArray(source.sort))
    query.sort = source.sort as OperonTaskQuery["sort"];
  if (typeof source.includeProperties === "boolean")
    query.includeProperties = source.includeProperties;
  if (typeof source.cursor === "string") query.cursor = source.cursor;
  const limit = numberValue(source.limit);
  if (limit !== undefined) query.limit = limit;
  return query;
}

function pickDefined(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    keys
      .filter((key) => source[key] !== undefined)
      .map((key) => [key, source[key]]),
  );
}

export default class OptimikeOperonBridgePlugin extends Plugin {
  settings: OptimikeOperonBridgeSettings = { ...DEFAULT_BRIDGE_SETTINGS };
  private restCleanup: (() => void) | null = null;
  private backgroundCleanup: (() => void) | null = null;
  private restLifecycle: RestExtensionLifecycle<object> | null = null;
  private indexValidationInFlight: Promise<void> | null = null;
  private mutationResults = new Map<string, CachedMutation>();
  private mutationResultTimes = new Map<string, string>();
  private mutationReservations = new MutationReservationRegistry();
  private mutationJournalState: MutationJournalState = "absent";
  private unsafeMutationJournalRaw: unknown = undefined;
  /**
   * Process-local coordination for the asynchronous gates that must precede a
   * durable reservation. These flights are deliberately absent from the
   * journal: a process exit before reservation proves that native dispatch was
   * impossible and must remain safely replayable.
   */
  private mutationPreflightFlights = new Map<string, MutationPreflightFlight>();
  private taskWorkflowIdentities = new Map<
    string,
    { operonId: string; updatedAt: string }
  >();
  private dataWriteChain: Promise<void> = Promise.resolve();
  private dataWriteFailed = false;
  private developerApiAdapter: OperonDeveloperApiRuntimeAdapter | null = null;
  private developerApiPlugin: object | null = null;

  async onload(): Promise<void> {
    const stored = (await this.loadData()) as Record<string, unknown> | null;
    const storedSettings =
      stored?.settings && typeof stored.settings === "object"
        ? (stored.settings as Partial<OptimikeOperonBridgeSettings>)
        : (stored as Partial<OptimikeOperonBridgeSettings> | null);
    this.settings = { ...DEFAULT_BRIDGE_SETTINGS, ...(storedSettings ?? {}) };
    this.restoreMutationJournal(
      stored?.mutationJournal,
      Boolean(
        stored &&
          Object.prototype.hasOwnProperty.call(stored, "mutationJournal"),
      ),
    );
    this.restoreTaskWorkflowIdentities(stored?.taskWorkflowIdentities);
    this.addSettingTab(new OptimikeOperonBridgeSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => {
      this.restLifecycle = new RestExtensionLifecycle({
        probe: () => this.getCommunityPlugin(LOCAL_REST_PLUGIN_ID),
        mount: (provider) => {
          const releaseBackground = acquireBackgroundExecution(Platform.isDesktopApp, name => require(name));
          if (!releaseBackground) console.warn(`[${EXTENSION_ID}] Desktop background execution is unavailable; hidden-window requests may time out.`);
          this.backgroundCleanup = releaseBackground;
          const release = () => {
            releaseBackground?.();
            if (this.backgroundCleanup === releaseBackground) this.backgroundCleanup = null;
          };
          let cleanup: (() => void) | null;
          try { cleanup = this.mountRestExtension(provider); }
          catch (error) {
            if (error instanceof RestExtensionPartialMountError) {
              // Residual routes remain callable until their rollback succeeds.
              throw new RestExtensionPartialMountError(() => { error.cleanup(); release(); });
            }
            release();
            throw error;
          }
          if (!cleanup) { release(); return null; }
          const mountedCleanup = () => {
            cleanup();
            release();
          };
          this.restCleanup = mountedCleanup;
          return () => {
            mountedCleanup();
            if (this.restCleanup === mountedCleanup) this.restCleanup = null;
          };
        },
        onCleanupError: () =>
          console.warn(
            `[${EXTENSION_ID}] Failed to unregister Local REST API routes.`,
          ),
      });
      this.restLifecycle.start();
    });

    this.register(() => {
      const lifecycle = this.restLifecycle;
      if (lifecycle) {
        lifecycle.stop();
      } else if (this.restCleanup) {
        try {
          this.restCleanup();
        } catch {
          console.warn(
            `[${EXTENSION_ID}] Failed to unregister Local REST API routes.`,
          );
        }
      }
      this.backgroundCleanup?.();
      this.backgroundCleanup = null;
      this.restLifecycle = null;
      this.restCleanup = null;
    });
  }

  async setMutationsEnabled(value: boolean): Promise<void> {
    this.settings.mutationsEnabled = value;
    this.queuePersistPluginData();
    await this.dataWriteChain;
  }
  private getCommunityPlugin(id: string): any {
    const manager = (this.app as any).plugins;
    return manager?.plugins?.[id] ?? manager?.getPlugin?.(id) ?? null;
  }

  private readPublicApi(plugin: any): OperonPublicApiV1 | null {
    const api = plugin?.api;
    if (
      api?.version !== "1" ||
      typeof api.capabilities !== "function" ||
      typeof api.createTask !== "function" ||
      typeof api.adoptInlineTask !== "function" ||
      typeof api.updateTask !== "function" ||
      typeof api.transitionTask !== "function" ||
      typeof api.convertTask !== "function" ||
      typeof api.queryFilterSet !== "function" ||
      typeof api.relocateTask !== "function"
    ) {
      return null;
    }
    return api as OperonPublicApiV1;
  }

  private getDeveloperApiAdapter(
    plugin: unknown,
  ): OperonDeveloperApiRuntimeAdapter {
    if (
      this.developerApiAdapter &&
      this.developerApiPlugin ===
        (plugin && typeof plugin === "object" ? plugin : null)
    ) {
      return this.developerApiAdapter;
    }
    const pluginObject = plugin && typeof plugin === "object" ? plugin : null;
    if (!pluginObject)
      throw new Error("Operon plugin instance is unavailable.");
    this.developerApiPlugin = pluginObject;
    this.developerApiAdapter = new OperonDeveloperApiRuntimeAdapter(
      this,
      plugin,
      this.taskWorkflowIdentityStore(),
    );
    return this.developerApiAdapter;
  }

  private getOperonRuntime(): OperonRuntime | null {
    const resolved = resolveTaskEnginePlugin((this.app as any).plugins);
    if (!resolved) return null;
    const plugin = resolved.plugin as any;
    const version = String(plugin?.manifest?.version ?? "").trim();
    const hasDeveloperApiV1 =
      resolved.id === "operon" &&
      OperonDeveloperApiRuntimeAdapter.canHandle(plugin);
    const compatibility = resolveOperonCompatibility({
      pluginId: resolved.id,
      version,
      hasDeveloperApiV1,
    });
    if (resolved.id === "operon" && hasDeveloperApiV1) {
      const developerApi = this.getDeveloperApiAdapter(plugin);
      return {
        plugin,
        pluginId: resolved.id,
        pluginName: resolved.name,
        api: null,
        version,
        compatible: compatibility.state !== "incompatible",
        compatibilityState: compatibility.state,
        compatibilityAdmission: compatibility.admission,
        compatibilityReason: compatibility.reason,
        indexer: developerApi.indexer,
        pipelines: developerApi.pipelines,
        keyMappings: developerApi.keyMappings,
        priorities: developerApi.priorities,
        language: developerApi.language,
        defaultPipelineName: developerApi.defaultPipelineName,
        developerApi,
      };
    }
    if (
      resolved.id === "operon" &&
      compatibility.state === "incompatible" &&
      !plugin?.indexer
    ) {
      return null;
    }
    const indexer = plugin?.indexer;
    if (
      !indexer ||
      typeof indexer.getAllTasks !== "function" ||
      typeof indexer.getTask !== "function" ||
      typeof indexer.getGeneration !== "function" ||
      typeof indexer.getIndexV8Diagnostics !== "function"
    ) {
      return null;
    }
    return {
      plugin,
      pluginId: resolved.id,
      pluginName: resolved.name,
      api: this.readPublicApi(plugin),
      version,
      compatible: compatibility.state !== "incompatible",
      compatibilityState: compatibility.state,
      compatibilityAdmission: compatibility.admission,
      compatibilityReason: compatibility.reason,
      indexer,
      pipelines: Array.isArray(plugin?.settings?.pipelines)
        ? plugin.settings.pipelines
        : [],
      keyMappings: Array.isArray(plugin?.settings?.keyMappings)
        ? plugin.settings.keyMappings
        : [],
      priorities: Array.isArray(plugin?.settings?.priorities)
        ? plugin.settings.priorities
        : [],
      language: String(plugin?.settings?.language ?? "auto").trim() || "auto",
      defaultPipelineName:
        typeof plugin?.settings?.defaultPipelineName === "string"
          ? plugin.settings.defaultPipelineName
          : null,
    };
  }

  private workflowTaxonomy(
    runtime: OperonRuntime | null,
  ): OperonWorkflowTaxonomy | null {
    if (!runtime) return null;
    return {
      language: runtime.language,
      defaultPipelineName: runtime.defaultPipelineName,
      pipelines: runtime.pipelines.map((pipeline) => ({
        id: typeof pipeline.id === "string" ? pipeline.id : null,
        name: pipeline.name,
        description:
          typeof pipeline.description === "string"
            ? pipeline.description
            : null,
        statuses: pipeline.statuses.map((status) => ({
          id: typeof status.id === "string" ? status.id : null,
          label: status.label,
          value: `${pipeline.name}.${status.label}`,
          isFinished: status.isFinished === true,
          isCancelled: status.isCancelled === true,
          isScheduledTarget: status.isScheduledTarget === true,
          isTrackingTarget: status.isTrackingTarget === true,
        })),
      })),
    };
  }

  private semanticConfiguration(
    runtime: OperonRuntime,
  ): OperonSemanticConfiguration {
    if (runtime.developerApi) return runtime.developerApi.semanticConfiguration;
    const settings = runtime.plugin?.settings ?? {};
    const templates =
      typeof runtime.plugin?.getFileTaskTemplateOptions === "function"
        ? (runtime.plugin.getFileTaskTemplateOptions() as RuntimeFileTaskTemplate[])
        : [];
    const filterSets = Array.isArray(settings.filterSets)
      ? settings.filterSets
      : [];
    return {
      language: runtime.language,
      workflow: this.workflowTaxonomy(runtime)!,
      priorities: {
        defaultPriority:
          typeof settings.defaultPriority === "string"
            ? settings.defaultPriority
            : null,
        items: runtime.priorities.map((priority) => ({
          id: typeof priority.id === "string" ? priority.id : null,
          label: String(priority.label ?? ""),
          color: typeof priority.color === "string" ? priority.color : null,
          description:
            typeof priority.description === "string"
              ? priority.description
              : null,
        })),
      },
      keys: runtime.keyMappings.map((mapping) => ({
        canonicalKey: String(mapping.canonicalKey ?? ""),
        visiblePropertyName: String(mapping.visiblePropertyName ?? ""),
        type: typeof mapping.type === "string" ? mapping.type : null,
        sync: typeof mapping.sync === "string" ? mapping.sync : null,
        enabled: mapping.enabled !== false,
        isSystem: mapping.isSystem === true,
        isInternal: mapping.isInternal === true,
      })),
      creation: {
        fileTasksFolder: String(settings.fileTasksFolder ?? ""),
        inlineTaskSaveMode: String(settings.inlineTaskSaveMode ?? ""),
        inlineTaskUseDailyNote: settings.inlineTaskUseDailyNote === true,
        inlineTaskTargetFile: String(settings.inlineTaskTargetFile ?? ""),
        inlineTaskHeading: String(settings.inlineTaskHeading ?? ""),
        inlineTaskDailyNoteAddStartDate:
          settings.inlineTaskDailyNoteAddStartDate === true,
        inlineTaskDailyNoteAddScheduledDate:
          settings.inlineTaskDailyNoteAddScheduledDate === true,
        taskCreatorDefaultToFileTask:
          settings.taskCreatorDefaultToFileTask === true,
        taskCreatorDefaultFileTemplateId:
          typeof settings.taskCreatorDefaultFileTemplateId === "string"
            ? settings.taskCreatorDefaultFileTemplateId
            : null,
        fileTaskTemplateFolder: String(settings.fileTaskTemplateFolder ?? ""),
        fileTaskParentInlineTargetMode: String(
          settings.fileTaskParentInlineTargetMode ?? "",
        ),
        fileTaskParentFileTargetMode: String(
          settings.fileTaskParentFileTargetMode ?? "",
        ),
        availableFileTaskTemplates: templates.map((template) => ({
          id: String(template.id ?? ""),
          name: String(template.name ?? ""),
          path: typeof template.path === "string" ? template.path : null,
          kind: String(template.kind ?? ""),
          pipelineId:
            typeof template.pipelineId === "string"
              ? template.pipelineId
              : null,
          description:
            typeof template.description === "string"
              ? template.description
              : null,
        })),
      },
      automation: {
        autoCompleteParentWhenAllChildrenTerminal:
          settings.autoCompleteParentWhenAllChildrenTerminal === true,
        cascadeCancelToDescendants:
          settings.cascadeCancelToDescendants === true,
        fileTaskAutoArchiveEnabled:
          settings.fileTaskAutoArchiveEnabled === true,
        fileTaskArchiveFolder: String(settings.fileTaskArchiveFolder ?? ""),
        fileTaskArchiveDelaySeconds:
          numberValue(settings.fileTaskArchiveDelaySeconds) ?? 0,
        fileTaskArchiveOnlyFromFileTasksFolder:
          settings.fileTaskArchiveOnlyFromFileTasksFolder === true,
        fileRepeatDestination: String(settings.fileRepeatDestination ?? ""),
        fileRepeatCustomFolder: String(settings.fileRepeatCustomFolder ?? ""),
      },
      indexing: {
        excludedFolders: Array.isArray(settings.excludedFolders)
          ? settings.excludedFolders
              .map((value: unknown) => String(value))
              .filter(Boolean)
          : [],
        fullReindexOnStartup: settings.fullReindexOnStartup === true,
        indexEventDebounceMs: numberValue(settings.indexEventDebounceMs) ?? 0,
      },
      docs: {
        folder: String(settings.operonDocsFolder ?? ""),
        autoUpdateEnabled: settings.operonDocsAutoUpdateEnabled === true,
      },
      views: {
        filters: filterSets
          .map((filter: Record<string, unknown>) => ({
            id: String(filter.id ?? ""),
            name: String(filter.name ?? ""),
            icon: typeof filter.icon === "string" ? filter.icon : null,
            definition: JSON.parse(JSON.stringify(filter)) as Record<
              string,
              unknown
            >,
          }))
          .filter((filter: { id: string }) => Boolean(filter.id)),
      },
    };
  }

  private currentSettingsSignature(runtime: OperonRuntime): string {
    return settingsSignature(this.semanticConfiguration(runtime));
  }

  private configurationPayload(
    runtime: OperonRuntime,
  ): OperonBridgeConfiguration {
    const configuration = this.semanticConfiguration(runtime);
    return {
      ok: true,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      source: "operon-runtime",
      stale: false,
      operonVersion: runtime.version,
      bridgeVersion: this.manifest.version,
      settingsSignature: settingsSignature(configuration),
      configuration,
      limitations: this.limitations(runtime, true),
    };
  }

  private capabilities(
    runtime: OperonRuntime | null,
    ready = false,
  ): BridgeCapabilities {
    const journalAllowsMutations = this.mutationJournalState !== "unsafe";
    if (runtime?.developerApi) {
      const readable = Boolean(runtime.compatible && ready);
      const mutationEnabled = Boolean(
        runtime.compatible &&
          ready &&
          this.settings.mutationsEnabled &&
          journalAllowsMutations,
      );
      const recoveryEnabled = Boolean(
        runtime.compatible &&
          this.settings.mutationsEnabled &&
          journalAllowsMutations,
      );
      const supports = (capability: DeveloperApiMutationCapability): boolean =>
        mutationEnabled &&
        runtime.developerApi!.hasRecoverySupport() &&
        !(
          OPERON_BRIDGE_BLOCKED_MUTATIONS[
            runtime.version as keyof typeof OPERON_BRIDGE_BLOCKED_MUTATIONS
          ] ?? []
        ).includes(capability as never) &&
        runtime.developerApi!.hasMutationCapability(capability);
      return {
        status: true,
        configuration: readable,
        list: readable,
        get: readable,
        query: readable,
        validate: readable,
        diagnostics:
          readable &&
          runtime.developerApi!.hasReadCapability("system.diagnostics"),
        finder:
          readable && runtime.developerApi!.hasReadCapability("tasks.finder"),
        resolve:
          readable &&
          runtime.developerApi!.hasReadCapability("entities.resolve"),
        relationships:
          readable &&
          runtime.developerApi!.hasReadCapability("relationships.read"),
        context:
          readable && runtime.developerApi!.hasReadCapability("context.build"),
        timers:
          readable && runtime.developerApi!.hasReadCapability("timers.read"),
        adopt:
          mutationEnabled &&
          runtime.developerApi!.hasTaskWorkflowCapability("adopt") &&
          runtime.developerApi!.hasTaskWorkflowRecoverySupport("adopt"),
        periodicCreate:
          mutationEnabled &&
          runtime.developerApi!.hasTaskWorkflowCapability("periodic-create") &&
          runtime.developerApi!.hasTaskWorkflowRecoverySupport(
            "periodic-create",
          ),
        periodicUpdate:
          mutationEnabled &&
          runtime.developerApi!.hasTaskWorkflowCapability("periodic-update") &&
          runtime.developerApi!.hasTaskWorkflowRecoverySupport(
            "periodic-update",
          ),
        create: supports("create"),
        update: supports("update"),
        pinned: supports("pinned"),
        transition: supports("transition"),
        relationshipMutation: supports("relationships"),
        recurrenceMutation: supports("recurrence"),
        filterQuery:
          readable && runtime.developerApi!.hasFilterQueryCapability(),
        relocate: supports("relocate"),
        convert: supports("convert"),
        recovery: recoveryEnabled && runtime.developerApi!.hasRecoverySupport(),
        taskWorkflowRecovery:
          recoveryEnabled &&
          (["adopt", "periodic-create", "periodic-update"] as const).some(
            (kind) =>
              runtime.developerApi!.hasTaskWorkflowRecoverySupport(kind),
          ),
      };
    }
    const readable = Boolean(runtime?.compatible && ready);
    const publicCapabilities =
      readable && runtime?.api ? runtime.api.capabilities() : null;
    const mutation =
      this.settings.mutationsEnabled && journalAllowsMutations
        ? publicCapabilities
        : null;
    return {
      status: true,
      configuration: Boolean(runtime?.compatible),
      list: readable,
      get: readable,
      query: readable,
      validate: readable,
      diagnostics: false,
      finder: false,
      resolve: false,
      relationships: false,
      context: false,
      timers: false,
      adopt: Boolean(mutation?.ready && mutation.adopt),
      periodicCreate: false,
      periodicUpdate: false,
      create: Boolean(mutation?.ready && mutation.create),
      update: Boolean(mutation?.ready && mutation.update),
      pinned: false,
      transition: Boolean(mutation?.ready && mutation.transition),
      relationshipMutation: false,
      recurrenceMutation: false,
      filterQuery: Boolean(
        publicCapabilities?.ready && publicCapabilities.filterQuery,
      ),
      relocate: Boolean(mutation?.ready && mutation.relocate),
      convert: Boolean(mutation?.ready && mutation.convert),
      recovery: false,
      taskWorkflowRecovery: false,
    };
  }

  private limitations(runtime: OperonRuntime | null, ready: boolean): string[] {
    if (this.mutationJournalState === "unsafe") {
      return [
        ...READ_ONLY_LIMITATIONS,
        "The persisted mutation journal is unsafe; reads remain available, but every mutation is blocked until explicit operator repair and Bridge reload.",
      ];
    }
    const capabilities = this.capabilities(runtime, ready);
    return capabilities.create ||
      capabilities.update ||
      capabilities.transition ||
      capabilities.relationshipMutation ||
      capabilities.recurrenceMutation ||
      capabilities.adopt ||
      capabilities.periodicCreate ||
      capabilities.periodicUpdate ||
      capabilities.convert ||
      capabilities.relocate
      ? BASE_LIMITATIONS
      : READ_ONLY_LIMITATIONS;
  }

  private async indexState(runtime: OperonRuntime | null): Promise<{
    ready: boolean;
    generation: number | null;
    diagnostics: RuntimeIndexDiagnostics | null;
  }> {
    if (!runtime?.compatible)
      return { ready: false, generation: null, diagnostics: null };
    if (runtime.developerApi) {
      // Index settlement may refresh core mutation sessions, but optional
      // task-workflow consent stays operation-scoped. Only the invoked workflow
      // is negotiated by its mutation guard below.
      await runtime.developerApi.refresh(this.settings.mutationsEnabled, false);
      const generation = runtime.indexer.getGeneration();
      const diagnostics = await runtime.indexer.getIndexV8Diagnostics();
      return {
        generation: generation > 0 ? generation : null,
        diagnostics,
        ready: isIndexReady({
          compatible: runtime.compatible,
          generation,
          diagnostics,
        }),
      };
    }
    const generation = runtime.indexer.getGeneration();
    let diagnostics: RuntimeIndexDiagnostics | null = null;
    try {
      diagnostics = await runtime.indexer.getIndexV8Diagnostics();
    } catch {
      console.warn(`[${EXTENSION_ID}] Operon index diagnostics unavailable.`);
    }
    if (
      shouldAttemptIndexValidation({
        compatible: runtime.compatible,
        generation,
        diagnostics,
        hasValidator: typeof runtime.indexer.validateIndexV8Now === "function",
      })
    ) {
      await this.validateSettledIndex(runtime);
      try {
        diagnostics = await runtime.indexer.getIndexV8Diagnostics();
      } catch {
        console.warn(
          `[${EXTENSION_ID}] Operon index diagnostics unavailable after validation.`,
        );
      }
    }
    return {
      generation,
      diagnostics,
      ready: isIndexReady({
        compatible: runtime.compatible,
        generation,
        diagnostics,
      }),
    };
  }

  private runtimeTaskCount(runtime: OperonRuntime): number {
    return typeof runtime.indexer.taskCount === "number"
      ? runtime.indexer.taskCount
      : runtime.indexer.getAllTasks().length;
  }

  private isSettledRuntimeIndex(
    runtime: OperonRuntime,
    state: {
      ready: boolean;
      diagnostics: RuntimeIndexDiagnostics | null;
    },
  ): boolean {
    return Boolean(
      state.ready &&
        state.diagnostics?.taskCount === this.runtimeTaskCount(runtime),
    );
  }

  private async requireSettledMutationIndex(
    runtime: OperonRuntime,
    settleWaitMs = 0,
  ): Promise<void> {
    // A dry-run may wait a bounded moment for Operon to settle its index after
    // a write (it never dispatches anything). An apply never waits here.
    const deadline = Date.now() + Math.max(0, settleWaitMs);
    for (;;) {
      const state = await this.indexState(runtime);
      if (this.isSettledRuntimeIndex(runtime, state)) return;
      if (Date.now() >= deadline) throw new OperonIndexNotSettledError();
      await new Promise<void>((resolve) => {
        globalThis.setTimeout(resolve, DRY_RUN_SETTLE_POLL_MS);
      });
    }
  }

  private async validateSettledIndex(runtime: OperonRuntime): Promise<void> {
    if (!runtime.indexer.validateIndexV8Now) return;
    if (!this.indexValidationInFlight) {
      this.indexValidationInFlight = runtime.indexer
        .validateIndexV8Now()
        .then((result) => {
          if (result?.status !== "loaded") {
            console.warn(
              `[${EXTENSION_ID}] Operon index validation did not load the active snapshot.`,
            );
          }
        })
        .catch(() => {
          console.warn(`[${EXTENSION_ID}] Operon index validation failed.`);
        })
        .finally(() => {
          this.indexValidationInFlight = null;
        });
    }
    await this.indexValidationInFlight;
  }

  private async statusPayload(): Promise<Record<string, unknown>> {
    const runtime = this.getOperonRuntime();
    const loadedEngine = runtime
      ? null
      : resolveTaskEnginePlugin((this.app as any).plugins);
    const loadedVersion = String(
      (loadedEngine?.plugin as { manifest?: { version?: unknown } } | undefined)
        ?.manifest?.version ?? "",
    ).trim();
    const unavailableCompatibility = loadedEngine
      ? resolveOperonCompatibility({
          pluginId: loadedEngine.id,
          version: loadedVersion,
          hasDeveloperApiV1:
            loadedEngine.id === "operon" &&
            OperonDeveloperApiRuntimeAdapter.canHandle(loadedEngine.plugin),
        })
      : null;
    const indexState = await this.indexState(runtime);
    const registry = runtime?.indexer.getDuplicateRegistry?.();
    const taskCount = runtime ? this.runtimeTaskCount(runtime) : 0;
    const ready = Boolean(
      runtime && this.isSettledRuntimeIndex(runtime, indexState),
    );
    const capabilities = this.capabilities(runtime, ready);
    const contractInvalid =
      runtime?.developerApi?.negotiatedContractState === "invalid";
    const compatibilityReason = contractInvalid
      ? "Operon Developer API V1 contract validation failed."
      : (runtime?.compatibilityReason ??
        "No compatible task-engine runtime is currently available.");
    const reportedCompatibilityState = contractInvalid
      ? "incompatible"
      : (runtime?.compatibilityState ??
        unavailableCompatibility?.state ??
        "incompatible");
    const reportedCompatibilityAdmission = contractInvalid
      ? "none"
      : (runtime?.compatibilityAdmission ??
        unavailableCompatibility?.admission ??
        "none");
    const reportedCompatibilityReason = contractInvalid
      ? compatibilityReason
      : (runtime?.compatibilityReason ??
        unavailableCompatibility?.reason ??
        compatibilityReason);
    const payload: Record<string, any> = {
      ok: Boolean(runtime?.compatible && !contractInvalid && ready),
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      lifecycle: this.restLifecycle?.snapshot() ?? {
        state: this.restCleanup ? "ready" : "unavailable",
        running: false,
        mountGeneration: this.restCleanup ? 1 : 0,
        unloadGeneration: 0,
        consecutiveFailures: 0,
        nextProbeDelayMs: null,
      },
      bridge: {
        id: this.manifest.id,
        version: this.manifest.version,
        mutationsEnabled: this.settings.mutationsEnabled,
        mutationJournal: mutationJournalDiagnostic(this.mutationJournalState),
        mode:
          capabilities.update ||
          capabilities.transition ||
          capabilities.relationshipMutation ||
          capabilities.recurrenceMutation ||
          capabilities.adopt ||
          capabilities.periodicCreate ||
          capabilities.periodicUpdate ||
          capabilities.create ||
          capabilities.convert ||
          capabilities.relocate
            ? "read-write"
            : "read-only",
      },
      operon: {
        present: Boolean(runtime || loadedEngine),
        pluginId: runtime?.pluginId ?? loadedEngine?.id ?? null,
        pluginName: runtime?.pluginName ?? loadedEngine?.name ?? null,
        version: runtime?.version ?? (loadedVersion || null),
        compatible: Boolean(runtime?.compatible && !contractInvalid),
        compatibilityState: reportedCompatibilityState,
        compatibilityAdmission: reportedCompatibilityAdmission,
        compatibilityReason: reportedCompatibilityReason,
        testedAgainst: OPERON_BRIDGE_TESTED_VERSION,
        supportedRange: `operon: Developer API V1 (contractVersion 1, runtimeApi 1) or certified legacy ${OPERON_BRIDGE_LEGACY_VERSIONS.operon.join(", ")}; kairelys legacy: ${OPERON_BRIDGE_LEGACY_VERSIONS.kairelys.join(", ")}`,
      },
      developerApi: runtime?.developerApi?.status ?? null,
      index: {
        ready,
        generation: indexState.generation,
        taskCount,
        duplicateConflictCount: registry?.totalConflictCount ?? 0,
        diagnostics: indexState.diagnostics,
      },
      settingsSignature: runtime
        ? this.currentSettingsSignature(runtime)
        : null,
      taxonomy: this.workflowTaxonomy(runtime),
      capabilities,
      // Negotiated by the Bridge on first use and not negotiated yet: a `false`
      // in `capabilities` for these names means "cold", not "impossible".
      firstUseCapabilities:
        this.settings.mutationsEnabled && runtime?.developerApi
          ? runtime.developerApi.firstUseCapabilities()
          : [],
      source: "operon-runtime",
      stale: false,
      limitations: this.limitations(runtime, ready),
    };
    if (!payload.ok) {
      // A degraded status remains diagnostic without reopening the P0 privacy
      // boundary: runtime diagnostics and user-defined workflow taxonomy are
      // intentionally absent until the same payload is live and validated.
      payload.developerApi = null;
      payload.index.diagnostics = null;
      payload.taxonomy = null;
      payload.limitations = ["Operon runtime is not ready."];
    }
    return payload;
  }

  private async recoveryStatusPayload(): Promise<Record<string, unknown>> {
    const runtime = this.getOperonRuntime();
    const loadedEngine = runtime
      ? null
      : resolveTaskEnginePlugin((this.app as any).plugins);
    const loadedVersion = String(
      (loadedEngine?.plugin as { manifest?: { version?: unknown } } | undefined)
        ?.manifest?.version ?? "",
    ).trim();
    if (
      runtime?.developerApi &&
      runtime.compatible &&
      this.settings.mutationsEnabled
    ) {
      await runtime.developerApi.refreshRecovery();
      for (const kind of [
        "adopt",
        "periodic-create",
        "periodic-update",
      ] as const) {
        await runtime.developerApi.refreshTaskWorkflowRecovery(kind);
      }
    }
    const contractInvalid =
      runtime?.developerApi?.negotiatedContractState === "invalid";
    const capabilities = this.capabilities(runtime, false);
    const compatible = Boolean(runtime?.compatible && !contractInvalid);
    return {
      ok: Boolean(
        compatible &&
          (capabilities.recovery || capabilities.taskWorkflowRecovery),
      ),
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      bridge: {
        id: this.manifest.id,
        version: this.manifest.version,
        mutationJournal: mutationJournalDiagnostic(this.mutationJournalState),
      },
      operon: {
        present: Boolean(runtime || loadedEngine),
        version: runtime?.version ?? (loadedVersion || null),
        compatible,
      },
      capabilities: {
        recovery: capabilities.recovery,
        taskWorkflowRecovery: capabilities.taskWorkflowRecovery,
      },
      source: "operon-runtime",
      stale: false,
    };
  }

  private requireRuntime(): OperonRuntime {
    const runtime = this.getOperonRuntime();
    if (!runtime) {
      throw new Error(
        "Kairélys or Operon is not loaded, or its current runtime index surface is unavailable.",
      );
    }
    if (!runtime.compatible) {
      throw new Error(
        `${runtime.pluginName} ${runtime.version || "unknown"} is incompatible with the Bridge: ${runtime.compatibilityReason}`,
      );
    }
    return runtime;
  }

  private normalizeRuntimeTask(
    runtime: OperonRuntime,
    task: RuntimeIndexedTask,
    includeProperties: boolean,
  ): OperonBridgeTask {
    const abstract = this.app.vault.getAbstractFileByPath(
      task.primary.filePath,
    );
    const file = abstract instanceof TFile ? abstract : null;
    const frontmatter =
      task.primary.format === "yaml" && file
        ? (this.app.metadataCache.getFileCache(file)?.frontmatter as
            | Record<string, unknown>
            | undefined)
        : undefined;
    return normalizeTask({
      task,
      pipelines: runtime.pipelines,
      keyMappings: runtime.keyMappings,
      frontmatter,
      sourceMtime: file?.stat.mtime ?? null,
      operonVersion: runtime.version,
      bridgeVersion: this.manifest.version,
      includeProperties,
    });
  }

  private async allTasksSnapshot(
    includeProperties: boolean,
  ): Promise<StableTaskRead> {
    const runtime = this.requireRuntime();
    for (let attempt = 0; attempt < STABLE_READ_MAX_ATTEMPTS; attempt += 1) {
      const before = await this.indexState(runtime);
      if (!before.ready || before.generation === null) {
        throw new Error(
          "Operon index is still initializing or is not in a verified idle state.",
        );
      }
      const beforeSettings = this.currentSettingsSignature(runtime);
      const tasks = runtime.indexer
        .getAllTasks()
        .map((task) =>
          this.normalizeRuntimeTask(runtime, task, includeProperties),
        );
      const after = await this.indexState(runtime);
      const afterSettings = this.currentSettingsSignature(runtime);
      if (
        !after.ready ||
        after.generation !== before.generation ||
        afterSettings !== beforeSettings ||
        before.diagnostics?.taskCount !== tasks.length ||
        after.diagnostics?.taskCount !== tasks.length
      ) {
        if (attempt + 1 < STABLE_READ_MAX_ATTEMPTS) continue;
        throw new Error(
          "Operon generation or settings changed during the read; retry after the index settles.",
        );
      }
      return {
        tasks,
        generation: before.generation,
        settingsSignature: beforeSettings,
      };
    }
    throw new Error("Operon did not produce a stable task snapshot.");
  }

  private async oneTask(
    operonId: string,
    includeProperties: boolean,
  ): Promise<{
    task: OperonBridgeTask | null;
    generation: number;
    settingsSignature: string;
  }> {
    const runtime = this.requireRuntime();
    for (let attempt = 0; attempt < STABLE_READ_MAX_ATTEMPTS; attempt += 1) {
      const state = await this.indexState(runtime);
      if (!state.ready || state.generation === null) {
        throw new Error(
          "Operon index is still initializing or is not in a verified idle state.",
        );
      }
      const signature = this.currentSettingsSignature(runtime);
      const task = runtime.indexer.getTask(operonId);
      const normalized = task
        ? this.normalizeRuntimeTask(runtime, task, includeProperties)
        : null;
      const after = await this.indexState(runtime);
      if (
        !after.ready ||
        after.generation !== state.generation ||
        this.currentSettingsSignature(runtime) !== signature
      ) {
        if (attempt + 1 < STABLE_READ_MAX_ATTEMPTS) continue;
        throw new Error(
          "Operon generation or settings changed during the read; retry after the index settles.",
        );
      }
      return {
        task: normalized,
        generation: state.generation,
        settingsSignature: signature,
      };
    }
    throw new Error("Operon did not produce a stable task read.");
  }

  private async oneTaskAfterMutation(
    operonId: string,
    includeProperties: boolean,
  ): Promise<{
    task: OperonBridgeTask | null;
    generation: number;
    settingsSignature: string;
  }> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        return await this.oneTask(operonId, includeProperties);
      } catch (error) {
        lastError = error;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 125));
      }
    }
    throw safeInstanceOf(lastError, Error)
      ? lastError
      : new Error("Operon did not reach a verified idle state after mutation.");
  }

  private async validationPayload(
    includeProperties = false,
  ): Promise<Record<string, unknown>> {
    const runtime = this.requireRuntime();
    const snapshot = await this.allTasksSnapshot(includeProperties);
    const tasks = snapshot.tasks;
    const ids = new Set(tasks.map((task) => task.operonId));
    const registry = runtime.indexer.getDuplicateRegistry?.();
    const violations: Array<Record<string, unknown>> = [];

    for (const conflict of registry?.conflicts ?? []) {
      violations.push({
        severity: "P0",
        code: "duplicate_operon_id",
        operonId: conflict.operonId,
        instanceCount: conflict.instances?.length ?? 2,
      });
    }

    for (const task of tasks) {
      if (!this.app.vault.getAbstractFileByPath(task.path)) {
        violations.push({
          severity: "P0",
          code: "source_missing",
          operonId: task.operonId,
          path: task.path,
        });
      }
      if (task.status && !task.pipeline) {
        violations.push({
          severity: "P1",
          code: "unknown_workflow_status",
          operonId: task.operonId,
          status: task.status,
        });
      }
      if (task.parentTask && !ids.has(task.parentTask)) {
        violations.push({
          severity: "P1",
          code: "missing_parent_task",
          operonId: task.operonId,
          parentTask: task.parentTask,
        });
      }
      for (const blocker of task.blockedBy) {
        if (!ids.has(blocker)) {
          violations.push({
            severity: "P2",
            code: "missing_blocker_task",
            operonId: task.operonId,
            blockedBy: blocker,
          });
        }
      }
    }

    const countSeverity = (severity: string): number =>
      violations.filter((violation) => violation.severity === severity).length;
    return {
      ok: countSeverity("P0") === 0,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      source: "operon-runtime",
      stale: false,
      taskCount: tasks.length,
      generation: snapshot.generation,
      settingsSignature: snapshot.settingsSignature,
      summary: {
        P0: countSeverity("P0"),
        P1: countSeverity("P1"),
        P2: countSeverity("P2"),
      },
      violations,
      limitations: this.limitations(runtime, true),
    };
  }

  private bodyRecord(req: any): Record<string, unknown> {
    try {
      return safeRecord(req?.body) ?? {};
    } catch {
      return {};
    }
  }

  private mutationOperationId(): string {
    return createOpaqueOperationId();
  }

  private mutationHttpStatus(payload: Record<string, unknown>): number {
    if (payload.ok === true) return 200;
    switch (payload.status) {
      case "conflict":
        return 409;
      case "not-ready":
        return 503;
      case "outcome-unknown":
      case "failed":
        return 500;
      default:
        return 422;
    }
  }

  private restoreMutationJournal(
    value: unknown,
    present = value !== undefined,
  ): void {
    this.mutationJournalState = present ? "unsafe" : "absent";
    this.unsafeMutationJournalRaw = present ? value : undefined;
    if (!present) return;

    const journal = safePlainRecord(value);
    if (!journal) return;
    try {
      const serialized = JSON.stringify(journal);
      if (
        typeof serialized !== "string" ||
        serialized.length > MUTATION_JOURNAL_MAX_SERIALIZED_CHARS
      ) {
        return;
      }
    } catch {
      return;
    }
    const versionField = ownDataField(journal, "version");
    const entriesField = ownDataField(journal, "entries");
    const journalVersion = versionField?.value;
    if (
      !versionField?.present ||
      (journalVersion !== 1 && journalVersion !== MUTATION_JOURNAL_VERSION) ||
      !entriesField?.present ||
      !safeArray(entriesField.value)
    ) {
      return;
    }

    const entries = entriesField.value as unknown[];
    if (entries.length > MUTATION_JOURNAL_LIMIT) return;

    const cutoff = Date.now() - MUTATION_JOURNAL_RETENTION_MS;
    const retainedKeys = new Set<string>();
    const terminalEntries: PersistedMutationJournalEntry[] = [];
    const interruptedEntries: PersistedMutationJournalEntry[] = [];
    for (const candidate of entries) {
      const entry = safePlainRecord(candidate);
      if (!entry) return;
      const updatedAtField = ownDataField(entry, "updatedAt");
      const updatedAt = updatedAtField?.value;
      if (!updatedAtField?.present || typeof updatedAt !== "string") return;
      const updatedAtMs = Date.parse(updatedAt);
      if (!Number.isFinite(updatedAtMs)) return;
      if (updatedAtMs < cutoff) continue;

      const idempotencyKeyField = ownDataField(entry, "idempotencyKey");
      const signatureField = ownDataField(entry, "signature");
      const stateField = ownDataField(entry, "state");
      const operationIdField = ownDataField(entry, "operationId");
      const idempotencyKey = idempotencyKeyField?.value;
      const signature = signatureField?.value;
      const state = stateField?.value;
      const operationId = operationIdField?.value;
      if (
        !idempotencyKeyField?.present ||
        typeof idempotencyKey !== "string" ||
        !PUBLIC_IDEMPOTENCY_KEY.test(idempotencyKey) ||
        !signatureField?.present ||
        typeof signature !== "string" ||
        signature.length === 0 ||
        signature.length > 65_536 ||
        !operationIdField?.present ||
        typeof operationId !== "string" ||
        !PUBLIC_OPERATION_ID.test(operationId) ||
        (state !== "terminal" && state !== "in-progress") ||
        retainedKeys.has(idempotencyKey)
      ) {
        return;
      }
      retainedKeys.add(idempotencyKey);

      if (state === "terminal") {
        const payloadField = ownDataField(entry, "payload");
        const httpStatusField = ownDataField(entry, "httpStatus");
        const provenanceField = ownDataField(entry, "dispatchProvenance");
        const payload = safePlainRecord(payloadField?.value);
        const httpStatus = httpStatusField?.value;
        const provenance = provenanceField?.value;
        const payloadOk = safeBooleanField(payload, "ok");
        const payloadStatus = safeStringField(payload, "status");
        const payloadOperationId = safeStringField(payload, "operationId");
        const payloadIdempotencyKey = safeStringField(
          payload,
          "idempotencyKey",
        );
      if (
          !payloadField?.present ||
          !payload ||
          payloadOk === undefined ||
          !payloadStatus ||
          !MUTATION_TERMINAL_STATUSES.has(payloadStatus) ||
          payloadOk !== MUTATION_SUCCESS_STATUSES.has(payloadStatus) ||
          payloadOperationId !== operationId ||
          payloadIdempotencyKey !== idempotencyKey ||
          !httpStatusField?.present ||
          !Number.isInteger(httpStatus) ||
          (httpStatus as number) < 100 ||
          (httpStatus as number) > 599 ||
          httpStatus !== this.mutationHttpStatus(payload) ||
          (provenanceField?.present &&
            provenance !== "proven-pre-dispatch" &&
            provenance !== "unknown-or-dispatched")
      ) {
          return;
        }
        terminalEntries.push({
          idempotencyKey,
          signature,
          state,
          updatedAt,
          operationId,
          payload,
          httpStatus: httpStatus as number,
          ...(provenanceField?.present
            ? {
                dispatchProvenance: provenance as
                  | "proven-pre-dispatch"
                  | "unknown-or-dispatched",
              }
            : {}),
        });
        continue;
      }

      const requestedField = ownDataField(entry, "requested");
      const requested = safePlainRecord(requestedField?.value);
      if (!requestedField?.present || !requested) return;
      interruptedEntries.push({
        idempotencyKey,
        signature,
        state,
        updatedAt,
        operationId,
        requested,
      });
    }

    this.mutationJournalState = "valid";
    this.unsafeMutationJournalRaw = undefined;
    for (const entry of terminalEntries) {
        this.mutationResults.set(entry.idempotencyKey, {
          signature: entry.signature,
        payload: entry.payload!,
        httpStatus: entry.httpStatus,
          // Bridge 0.8.2 could persist not-ready/false after native dispatch
          // had begun. Preserve every v1 receipt, but never treat its payload
          // fields as proof that a same-key retry is safe.
          dispatchProvenance:
            journalVersion === MUTATION_JOURNAL_VERSION &&
            entry.dispatchProvenance === "proven-pre-dispatch"
              ? "proven-pre-dispatch"
              : "unknown-or-dispatched",
        });
        this.mutationResultTimes.set(entry.idempotencyKey, entry.updatedAt);
      }
    for (const entry of interruptedEntries) {
        const payload = interruptedMutationPayload({
          idempotencyKey: entry.idempotencyKey,
          operationId: entry.operationId,
        requested: entry.requested!,
        });
        this.mutationResults.set(entry.idempotencyKey, {
          signature: entry.signature,
          payload,
          httpStatus: 500,
        });
        this.mutationResultTimes.set(
          entry.idempotencyKey,
          new Date().toISOString(),
        );
    }
    if (interruptedEntries.length > 0) this.queuePersistPluginData();
  }

  private mutationJournalEntries(): PersistedMutationJournalEntry[] {
    const cutoff = Date.now() - MUTATION_JOURNAL_RETENTION_MS;
    const terminal = [...this.mutationResults.entries()].flatMap(
      ([idempotencyKey, cached]): PersistedMutationJournalEntry[] => {
        const updatedAt = this.mutationResultTimes.get(idempotencyKey);
        if (!updatedAt || Date.parse(updatedAt) < cutoff) return [];
        return [
          {
            idempotencyKey,
            signature: cached.signature,
            state: "terminal",
            updatedAt,
            operationId: String(cached.payload.operationId ?? "unknown"),
            payload: cached.payload,
            httpStatus:
              cached.httpStatus ?? this.mutationHttpStatus(cached.payload),
            dispatchProvenance:
              cached.dispatchProvenance ?? "unknown-or-dispatched",
          },
        ];
      },
    );
    const active = [...this.mutationReservations.entries()].map(
      ([idempotencyKey, flight]): PersistedMutationJournalEntry => ({
        idempotencyKey,
        signature: flight.signature,
        state: "in-progress",
        updatedAt: flight.startedAt,
        operationId: flight.operationId,
        requested: flight.requested,
      }),
    );
    return [...terminal, ...active]
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
      .slice(-MUTATION_JOURNAL_LIMIT);
  }

  private restoreTaskWorkflowIdentities(value: unknown): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const stored = value as Record<string, unknown>;
    if (
      stored.version !== TASK_WORKFLOW_IDENTITY_STORE_VERSION ||
      !Array.isArray(stored.entries)
    )
      return;
    const cutoff = Date.now() - MUTATION_JOURNAL_RETENTION_MS;
    for (const candidate of stored.entries.slice(-MUTATION_JOURNAL_LIMIT)) {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      )
        continue;
      const entry = candidate as unknown as PersistedTaskWorkflowIdentity;
      const updatedAtMs = Date.parse(String(entry.updatedAt ?? ""));
      if (
        !/^(adopt|periodic-create|periodic-update):[0-9a-f]{64}$/u.test(
          String(entry.key ?? ""),
        ) ||
        !/^[a-z0-9]{7}$/u.test(String(entry.operonId ?? "")) ||
        !Number.isFinite(updatedAtMs) ||
        updatedAtMs < cutoff
      )
        continue;
      this.taskWorkflowIdentities.set(entry.key, {
        operonId: entry.operonId,
        updatedAt: entry.updatedAt,
      });
    }
  }

  private taskWorkflowIdentityEntries(): PersistedTaskWorkflowIdentity[] {
    const cutoff = Date.now() - MUTATION_JOURNAL_RETENTION_MS;
    return [...this.taskWorkflowIdentities.entries()]
      .flatMap(([key, value]) =>
        Date.parse(value.updatedAt) < cutoff
          ? []
          : [{ key, operonId: value.operonId, updatedAt: value.updatedAt }],
      )
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
      .slice(-MUTATION_JOURNAL_LIMIT);
  }

  private taskWorkflowIdentityStore(): TaskWorkflowIdentityStore {
    return {
      get: (key) => this.taskWorkflowIdentities.get(key)?.operonId,
      set: async (key, operonId) => {
        this.taskWorkflowIdentities.delete(key);
        this.taskWorkflowIdentities.set(key, {
          operonId,
          updatedAt: new Date().toISOString(),
        });
        while (this.taskWorkflowIdentities.size > MUTATION_JOURNAL_LIMIT) {
          const oldest = this.taskWorkflowIdentities.keys().next().value;
          if (typeof oldest !== "string") break;
          this.taskWorkflowIdentities.delete(oldest);
        }
        this.queuePersistPluginData();
        await this.dataWriteChain;
        if (this.dataWriteFailed) {
          throw new Error(
            "The task-workflow identity receipt could not be persisted durably.",
          );
        }
      },
    };
  }

  private async persistPluginData(): Promise<void> {
    const journalWasAbsent = this.mutationJournalState === "absent";
    await this.saveData({
      settings: this.settings,
      mutationJournal:
        this.mutationJournalState === "unsafe"
          ? this.unsafeMutationJournalRaw
          : {
        version: MUTATION_JOURNAL_VERSION,
        retentionDays: 30,
        entries: this.mutationJournalEntries(),
      },
      taskWorkflowIdentities: {
        version: TASK_WORKFLOW_IDENTITY_STORE_VERSION,
        retentionDays: 30,
        entries: this.taskWorkflowIdentityEntries(),
      },
    });
    if (journalWasAbsent && this.mutationJournalState === "absent") {
      this.mutationJournalState = "valid";
    }
  }

  private queuePersistPluginData(): void {
    this.dataWriteChain = this.dataWriteChain
      .catch(() => undefined)
      .then(() => this.persistPluginData())
      .then(() => {
        this.dataWriteFailed = false;
      })
      .catch(() => {
        this.dataWriteFailed = true;
        console.warn(`[${EXTENSION_ID}] Mutation journal persistence failed.`);
      });
  }

  private cacheMutation(
    idempotencyKey: string,
    signature: string,
    payload: Record<string, unknown>,
    dispatchProvenance:
      | "proven-pre-dispatch"
      | "unknown-or-dispatched" = "unknown-or-dispatched",
  ): void {
    const httpStatus = this.mutationHttpStatus(payload);
    this.mutationResults.set(idempotencyKey, {
      signature,
      payload,
      httpStatus,
      dispatchProvenance,
    });
    this.mutationResultTimes.set(idempotencyKey, new Date().toISOString());
    this.mutationReservations.complete(idempotencyKey, signature, payload);
    if (this.mutationResults.size > MUTATION_JOURNAL_LIMIT) {
      const oldest = this.mutationResults.keys().next().value;
      if (oldest) {
        this.mutationResults.delete(oldest);
        this.mutationResultTimes.delete(oldest);
      }
    }
    this.queuePersistPluginData();
  }

  private mutationReplayOrValidation(
    idempotencyKey: string,
    signature: string,
    requested: Record<string, unknown>,
    validate: () => string | null,
  ) {
    const cached = this.mutationResults.get(idempotencyKey);
    const provenPreDispatch =
      cached?.signature === signature &&
      cached.dispatchProvenance === "proven-pre-dispatch" &&
      safeBooleanField(safeRecord(cached.payload), "ok") === false &&
      safeStringField(safeRecord(cached.payload), "status") === "not-ready" &&
      safeBooleanField(safeRecord(cached.payload), "mutationMayHaveApplied") ===
        false;
    if (this.mutationJournalState === "unsafe") {
      if (cached && !provenPreDispatch) {
        return resolveMutationPreflight({
          cached,
          idempotencyKey,
          signature,
          requested,
          validate,
          operationId: () => this.mutationOperationId(),
        });
      }
      return {
        kind: "response" as const,
        response: unsafeMutationJournalResponse(
          idempotencyKey,
          this.mutationOperationId(),
        ),
      };
    }
    return resolveMutationPreflight({
      cached: provenPreDispatch ? undefined : cached,
      idempotencyKey,
      signature,
      requested,
      validate,
      operationId: () => this.mutationOperationId(),
    });
  }

  private async mutationPreflight(
    idempotencyKey: string,
    signature: string,
    requested: Record<string, unknown>,
    validate: () => string | null,
    failureScope?: MutationFailureScope,
  ) {
    if (this.mutationJournalState === "unsafe") {
      return {
        kind: "response" as const,
        response: unsafeMutationJournalResponse(
          idempotencyKey,
          this.mutationOperationId(),
        ),
      };
    }
    const cached = this.mutationResults.get(idempotencyKey);
    // A prior receipt that proves no native mutation was dispatched is not a
    // terminal idempotency outcome. Keep it durable long enough to tell the
    // original caller what happened, then let the same canonical request
    // reserve and retry once the transient runtime condition clears.
    if (
      cached?.signature === signature &&
      cached.dispatchProvenance === "proven-pre-dispatch" &&
      safeBooleanField(safeRecord(cached.payload), "ok") === false &&
      safeStringField(safeRecord(cached.payload), "status") === "not-ready" &&
      safeBooleanField(safeRecord(cached.payload), "mutationMayHaveApplied") ===
        false
    ) {
      this.mutationResults.delete(idempotencyKey);
      this.mutationResultTimes.delete(idempotencyKey);
      this.queuePersistPluginData();
      await this.dataWriteChain;
      if (this.dataWriteFailed) {
        // Do not silently lose the only durable proof when persistence is
        // unavailable. The caller receives the already safe pre-dispatch
        // receipt and can replay after storage has recovered.
        this.mutationResults.set(idempotencyKey, cached);
        this.mutationResultTimes.set(idempotencyKey, new Date().toISOString());
        throw new Error(
          "The proven pre-dispatch mutation receipt could not be released durably.",
        );
      }
    }
    const terminal = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      validate,
    );
    if (terminal.kind !== "continue") return terminal;
    const reservation = this.mutationReservations.reserve({
      idempotencyKey,
      signature,
      operationId: this.mutationOperationId(),
      requested,
      startedAt: new Date().toISOString(),
    });
    if (reservation.kind === "reserved" && failureScope) {
      failureScope.idempotencyKey = idempotencyKey;
      failureScope.signature = signature;
      failureScope.reservationOperationId = reservation.reservation.operationId;
    }
    if (reservation.kind === "conflict") {
      return resolveMutationPreflight({
        cached: { signature: reservation.reservation.signature, payload: {} },
        idempotencyKey,
        signature,
        requested,
        validate: () => null,
        operationId: () => this.mutationOperationId(),
      });
    }
    if (reservation.kind === "join") {
      return {
        kind: "response" as const,
        response: reservation.reservation.promise.then((payload) => ({
          httpStatus: this.mutationHttpStatus(payload),
          payload,
        })),
      };
    }
    this.queuePersistPluginData();
    await this.dataWriteChain;
    if (this.dataWriteFailed) {
      throw new Error(
        "The durable mutation reservation could not be persisted; no native mutation was dispatched.",
      );
    }
    return terminal;
  }

  private async activeMutationReservationResponse(
    idempotencyKey: string,
    signature: string,
    requested: Record<string, unknown>,
  ): Promise<{
    httpStatus: number;
    payload: Record<string, unknown>;
  } | null> {
    const active = this.mutationReservations.get(idempotencyKey);
    if (!active) return null;
    if (active.signature !== signature) {
      const conflict = resolveMutationPreflight({
        cached: { signature: active.signature, payload: {} },
        idempotencyKey,
        signature,
        requested,
        validate: () => null,
        operationId: () => this.mutationOperationId(),
      });
      return conflict.kind === "response" ? conflict.response : null;
    }
    const payload = await active.promise;
    return { httpStatus: this.mutationHttpStatus(payload), payload };
  }

  private settleMutationPreflightFlight(
    idempotencyKey: string,
    ownerId: string,
    outcome: MutationPreflightFlightOutcome,
  ): void {
    const flight = this.mutationPreflightFlights.get(idempotencyKey);
    if (!flight || flight.ownerId !== ownerId) return;
    this.mutationPreflightFlights.delete(idempotencyKey);
    flight.resolve(outcome);
  }

  private promoteMutationPreflightFlight(
    idempotencyKey: string,
    signature: string,
    ownerId: string,
  ): boolean {
    const flight = this.mutationPreflightFlights.get(idempotencyKey);
    const reservation = this.mutationReservations.get(idempotencyKey);
    if (
      !flight ||
      flight.ownerId !== ownerId ||
      flight.signature !== signature ||
      !reservation ||
      reservation.signature !== signature
    ) {
      return false;
    }
    void reservation.promise.then((payload) => {
      this.settleMutationPreflightFlight(idempotencyKey, ownerId, {
        kind: "response",
        response: {
          httpStatus: this.mutationHttpStatus(payload),
          payload,
        },
      });
    });
    return true;
  }

  /**
   * Serializes the gap between an idempotency lookup and the durable native
   * reservation. Identical callers join the leader; conflicting signatures
   * fail immediately. The leader alone executes live readiness/index/grant
   * probes. Once it has durably reserved, every waiter is promoted to the
   * reservation promise, so later probe failures can never report a false
   * pre-dispatch receipt for a mutation that may already be native.
   */
  private async coordinatedMutationPreflight<T>(options: {
    idempotencyKey: string;
    signature: string;
    requested: Record<string, unknown>;
    failureScope?: MutationFailureScope;
    prepare: () => Promise<MutationPreflightPreparation<T>>;
  }): Promise<
    | { kind: "leader"; value: T }
    | { kind: "response"; response: MutationHttpResponse }
  > {
    const { idempotencyKey, signature, requested, failureScope, prepare } =
      options;
    if (this.mutationJournalState === "unsafe") {
      return {
        kind: "response",
        response: unsafeMutationJournalResponse(
          idempotencyKey,
          this.mutationOperationId(),
        ),
      };
    }
    const current = this.mutationPreflightFlights.get(idempotencyKey);
    if (current) {
      if (current.signature !== signature) {
        const conflict = resolveMutationPreflight({
          cached: { signature: current.signature, payload: {} },
          idempotencyKey,
          signature,
          requested,
          validate: () => null,
          operationId: () => this.mutationOperationId(),
        });
        if (conflict.kind !== "response") {
          throw new Error(
            "The conflicting preflight did not produce a receipt.",
          );
        }
        return conflict;
      }
      const outcome = await current.promise;
      if (outcome.kind === "error") throw outcome.error;
      return outcome;
    }

    const ownerId = this.mutationOperationId();
    let resolve!: (outcome: MutationPreflightFlightOutcome) => void;
    const promise = new Promise<MutationPreflightFlightOutcome>((done) => {
      resolve = done;
    });
    this.mutationPreflightFlights.set(idempotencyKey, {
      signature,
      ownerId,
      promise,
      resolve,
    });

    try {
      const active = await this.activeMutationReservationResponse(
        idempotencyKey,
        signature,
        requested,
      );
      if (active) {
        this.settleMutationPreflightFlight(idempotencyKey, ownerId, {
          kind: "response",
          response: active,
        });
        return { kind: "response", response: active };
      }

      const prepared = await prepare();
      if (prepared.kind === "response") {
        this.settleMutationPreflightFlight(idempotencyKey, ownerId, prepared);
        return prepared;
      }

      const preflight = await this.mutationPreflight(
        idempotencyKey,
        signature,
        requested,
        () => null,
        failureScope,
      );
      if (preflight.kind === "response") {
        const response = await preflight.response;
        this.settleMutationPreflightFlight(idempotencyKey, ownerId, {
          kind: "response",
          response,
        });
        return { kind: "response", response };
      }
      if (preflight.kind === "validation-error") {
        throw new Error(preflight.message);
      }
      if (
        !this.promoteMutationPreflightFlight(idempotencyKey, signature, ownerId)
      ) {
        throw new Error(
          "The durable mutation reservation was not available after preflight.",
        );
      }
      return { kind: "leader", value: prepared.value };
    } catch (error) {
      // Persistence can fail after the in-memory durable reservation exists.
      // In that case promote waiters before rethrowing so the route-level
      // failure handler resolves every caller with the same outcome-unknown
      // receipt. Without a reservation, release only the ephemeral flight:
      // a later same-key retry remains safe.
      if (
        !this.promoteMutationPreflightFlight(idempotencyKey, signature, ownerId)
      ) {
        this.settleMutationPreflightFlight(idempotencyKey, ownerId, {
          kind: "error",
          error,
        });
      }
      throw error;
    }
  }

  private failReservedMutation(
    failureScope: MutationFailureScope,
    _error: unknown,
  ): { httpStatus: number; payload: Record<string, unknown> } | null {
    const { idempotencyKey, signature, reservationOperationId } = failureScope;
    if (!idempotencyKey || !signature || !reservationOperationId) return null;
    const reservation = this.mutationReservations.get(idempotencyKey);
    if (
      !reservation ||
      reservation.signature !== signature ||
      reservation.operationId !== reservationOperationId
    ) {
      return null;
    }
    const payload: Record<string, unknown> = {
      ok: false,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId: reservation.operationId,
      idempotencyKey,
      status: "outcome-unknown",
      before: null,
      requested: reservation.requested,
      after: null,
      error: {
        code: "outcome_unverified",
        message:
          "The Bridge could not prove whether the reserved native mutation was dispatched; inspect recovery before retrying.",
      },
      retryable: false,
      mutationMayHaveApplied: true,
      recoveryRequired: true,
      source: "operon-live",
      stale: false,
    };
    this.cacheMutation(idempotencyKey, reservation.signature, payload);
    return { httpStatus: 500, payload };
  }

  private preDispatchMutationFailure(
    body: Record<string, unknown>,
    failureCode: string,
  ): { httpStatus: number; payload: Record<string, unknown> } | null {
    const idempotencyKey = publicIdempotencyKey(
      safeField(safeRecord(body), "idempotencyKey").value,
    );
    if (!idempotencyKey) return null;
    return {
      httpStatus: 503,
      payload: {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId: this.mutationOperationId(),
        idempotencyKey,
        status: "not-ready",
        before: null,
        requested: {},
        after: null,
        error: {
          code: failureCode,
          message: "The requested mutation is currently unavailable.",
        },
        retryable: true,
        // No Bridge reservation exists at this catch boundary. The native
        // adapter therefore cannot have been called for this request.
        mutationMayHaveApplied: false,
        source: "operon-live",
        stale: false,
      },
    };
  }

  private async sendDurableMutationResponse(
    res: any,
    result: { httpStatus: number; payload: Record<string, unknown> },
  ): Promise<void> {
    await this.dataWriteChain;
    const resultPayload = safeRecord(result.payload);
    const provenPreDispatch =
      safeStringField(resultPayload, "status") === "not-ready" &&
      safeBooleanField(resultPayload, "mutationMayHaveApplied") === false;
    if (!this.dataWriteFailed || provenPreDispatch) {
      sendJson(
        res,
        result.httpStatus,
        safeField(resultPayload, "ok").value === false
          ? publicOperonMutationFailurePayload(result.payload)
          : result.payload,
      );
      return;
    }
    const resultStatus = safeStringField(resultPayload, "status");
    const resultMayHaveApplied = safeBooleanField(
      resultPayload,
      "mutationMayHaveApplied",
    );
    const payload: Record<string, unknown> = {
      ok: false,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      ...(publicOperationId(safeField(resultPayload, "operationId").value)
        ? {
            operationId: publicOperationId(
              safeField(resultPayload, "operationId").value,
            ),
          }
        : {}),
      ...(publicIdempotencyKey(safeField(resultPayload, "idempotencyKey").value)
        ? {
            idempotencyKey: publicIdempotencyKey(
              safeField(resultPayload, "idempotencyKey").value,
            ),
          }
        : {}),
      status: "outcome-unknown",
      error: {
        code: "mutation_journal_persistence_failed",
        message:
          "The native operation returned, but its terminal Bridge receipt could not be persisted durably; inspect native recovery state before retrying.",
      },
      retryable: false,
      mutationMayHaveApplied:
        resultMayHaveApplied === true ||
        resultStatus === "applied" ||
        resultStatus === "already-applied",
      recoveryRequired: true,
    };
    sendJson(res, 500, publicOperonMutationFailurePayload(payload));
  }

  private async sendMutationFailure(
    res: any,
    body: Record<string, unknown>,
    error: unknown,
    fallbackCode: string,
    failureScope: MutationFailureScope,
  ): Promise<void> {
    const taskWorkflowUnavailable = safeInstanceOf(
      error,
      TaskWorkflowCapabilityUnavailableError,
    );
    const failureCode = safeInstanceOf(error, PinnedCapabilityPendingError)
      ? "capability_pending_approval" : taskWorkflowUnavailable
      ? "task_workflow_capability_unavailable"
      : safeInstanceOf(error, OperonIndexNotSettledError)
        ? "operon_index_not_settled"
        : safeInstanceOf(error, OperonMutationCapabilityUnavailableError)
          ? "operon_mutation_capability_unavailable"
          : fallbackCode;
    // Task-workflow grant negotiation normally occurs before this Bridge can
    // reserve a mutation. Keep that fast path only while this request has not
    // acquired a reservation itself; an active reservation for another caller
    // is never sufficient evidence to settle it.
    if (taskWorkflowUnavailable && !failureScope.reservationOperationId) {
      const preDispatch = this.preDispatchMutationFailure(body, failureCode);
      if (preDispatch) {
        sendJson(
          res,
          preDispatch.httpStatus,
          publicOperonMutationFailurePayload(preDispatch.payload),
        );
        return;
      }
      sendJson(res, 503, errorPayload(error, failureCode));
      return;
    }
    const failed = this.failReservedMutation(failureScope, error);
    if (failed) {
      await this.sendDurableMutationResponse(res, failed);
      return;
    }
    const preDispatch = this.preDispatchMutationFailure(body, failureCode);
    if (preDispatch) {
      sendJson(
        res,
        preDispatch.httpStatus,
        publicOperonMutationFailurePayload(preDispatch.payload),
      );
      return;
    }
    sendJson(res, 503, errorPayload(error, fallbackCode));
  }

  private async requireMutationRuntime(
    capability: "adopt" | DeveloperApiMutationCapability,
    settleWaitMs = 0,
  ): Promise<OperonRuntime> {
    if (!this.settings.mutationsEnabled) {
      throw new Error(
        "Operon Bridge mutations are disabled in plugin settings.",
      );
    }
    const runtime = this.requireRuntime();
    if (runtime.developerApi) {
      await this.requireSettledMutationIndex(runtime, settleWaitMs);
      if (
        capability === "adopt" &&
        (!runtime.developerApi.hasTaskWorkflowCapability("adopt") ||
          !runtime.developerApi.hasTaskWorkflowRecoverySupport("adopt"))
      ) {
        await runtime.developerApi.refreshTaskWorkflow("adopt");
      }
      if (
        capability === "adopt" &&
        (!runtime.developerApi.hasTaskWorkflowCapability("adopt") ||
          !runtime.developerApi.hasTaskWorkflowRecoverySupport("adopt"))
      ) {
        throw new TaskWorkflowCapabilityUnavailableError("adopt");
      }
      if (
        capability === "pinned" &&
        !runtime.developerApi.hasMutationCapability("pinned")
      ) {
        await runtime.developerApi.refreshPinned();
        if (
          !runtime.developerApi.hasMutationCapability("pinned") &&
          runtime.developerApi.pinnedApprovalPending
        )
          throw new PinnedCapabilityPendingError();
      }
      if (capability !== "adopt") {
        const blocked = (
          OPERON_BRIDGE_BLOCKED_MUTATIONS[
            runtime.version as keyof typeof OPERON_BRIDGE_BLOCKED_MUTATIONS
          ] ?? []
        ).includes(capability as never);
        if (
          blocked ||
          !runtime.developerApi.hasMutationCapability(capability) ||
          !runtime.developerApi.hasRecoverySupport()
        ) {
          throw new OperonMutationCapabilityUnavailableError(capability);
        }
      }
      return runtime;
    }
    const available = runtime.api?.capabilities();
    if (
      capability === "relationships" ||
      capability === "recurrence" ||
      capability === "pinned" ||
      capability === "update-batch" ||
      !runtime.api ||
      !available?.ready ||
      !available[capability]
    ) {
      throw new OperonMutationCapabilityUnavailableError();
    }
    return runtime;
  }

  private async requireTaskWorkflowRuntime(
    kind: DeveloperApiTaskWorkflowKind,
  ): Promise<OperonRuntime> {
    if (!this.settings.mutationsEnabled) {
      throw new Error(
        "Operon Bridge mutations are disabled in plugin settings.",
      );
    }
    const runtime = this.requireRuntime();
    if (runtime.developerApi) {
      await this.requireSettledMutationIndex(runtime);
      if (
        !runtime.developerApi.hasTaskWorkflowCapability(kind) ||
        !runtime.developerApi.hasTaskWorkflowRecoverySupport(kind)
      ) {
        await runtime.developerApi.refreshTaskWorkflow(kind);
      }
    }
    if (
      !runtime.developerApi ||
      !runtime.developerApi.hasTaskWorkflowCapability(kind) ||
      !runtime.developerApi.hasTaskWorkflowRecoverySupport(kind)
    ) {
      throw new TaskWorkflowCapabilityUnavailableError(kind);
    }
    return runtime;
  }

  private async requireTaskWorkflowRecoveryRuntime(
    kind: DeveloperApiTaskWorkflowKind,
  ): Promise<OperonRuntime> {
    if (!this.settings.mutationsEnabled) {
      throw new Error(
        "Operon Bridge mutations are disabled in plugin settings.",
      );
    }
    const runtime = this.requireRuntime();
    if (runtime.developerApi) {
      // Recovery negotiates its exact additive API independently of health,
      // catalog, and task reads. The operation being recovered may itself
      // have left those read surfaces dirty or otherwise unavailable.
      await runtime.developerApi.refreshTaskWorkflowRecovery(kind);
    }
    if (
      !runtime.developerApi ||
      !runtime.developerApi.hasTaskWorkflowRecoverySupport(kind)
    ) {
      throw new Error(
        `Operon task-workflow Developer API recovery support is unavailable: ${kind}; no Markdown or private-API fallback is used.`,
      );
    }
    return runtime;
  }

  private async requireDeveloperApiMutationRuntime(): Promise<OperonRuntime> {
    if (!this.settings.mutationsEnabled) {
      throw new Error(
        "Operon Bridge mutations are disabled in plugin settings.",
      );
    }
    const runtime = this.requireRuntime();
    if (!runtime.developerApi) {
      throw new Error(
        "Operon Developer API V1 is unavailable; no Public API or Markdown fallback is used for recovery.",
      );
    }
    await runtime.developerApi.refreshRecovery();
    if (!runtime.developerApi.hasRecoverySupport()) {
      throw new Error(
        "Operon Developer API V1 recovery support is unavailable; no Public API or Markdown fallback is used for recovery.",
      );
    }
    return runtime;
  }

  private async executeDeveloperRead(
    operation:
      | "diagnostics"
      | "finder"
      | "resolve"
      | "relationships"
      | "context"
      | "timers",
    capability: DeveloperApiReadCapability,
    execute: (adapter: OperonDeveloperApiRuntimeAdapter) => Promise<unknown>,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const runtime = this.requireRuntime();
    await this.indexState(runtime);
    const adapter = runtime.developerApi;
    if (!adapter || !adapter.hasReadCapability(capability)) {
      throw new Error(
        `Operon Developer API V1 read capability is unavailable: ${capability}.`,
      );
    }
    const result = await execute(adapter);
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new Error(`Operon ${operation} returned an incompatible result.`);
    }
    const record = result as Record<string, unknown>;
    if (record.ok === false) {
      return {
        httpStatus: 422,
        payload: errorPayload(
          new Error(
            typeof (record.error as { reason?: unknown } | undefined)
              ?.reason === "string"
              ? String((record.error as { reason: string }).reason)
              : `Operon ${operation} rejected the read request.`,
          ),
          `operon_${operation}_rejected`,
        ),
      };
    }
    return {
      httpStatus: 200,
      payload: {
        ok: true,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        source: "operon-live",
        stale: false,
        operation,
        result: record,
        limitations: this.limitations(runtime, true),
      },
    };
  }

  /**
   * Operon reports `health.admission` for the session that served the read.
   * Diagnostics are read through a diagnostics-only session, so that admission
   * always shows `writes: false` even when the Bridge holds an active write
   * grant. Expose the Bridge's strongest negotiated session next to it so an
   * operator can tell "writes closed" from "diagnostics session is read-only".
   */
  private withBridgeSessionDiagnostics(
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    const result = safeRecord(payload.result);
    if (payload.ok !== true || !result) return payload;
    let channel: DeveloperApiChannelStatus | undefined;
    try {
      channel = this.getOperonRuntime()?.developerApi?.status;
    } catch {
      return payload;
    }
    if (!channel) return payload;
    return {
      ...payload,
      result: {
        ...result,
        bridgeSession: {
          scope: "bridge-negotiated-session",
          availability: channel.availability ?? null,
          authority: channel.authority ?? null,
          admission: {
            reads: channel.admission?.reads === true,
            writes: channel.admission?.writes === true,
          },
          grantState: channel.grant?.state ?? null,
          note: "health.admission describes the diagnostics-only Developer API session; bridgeSession.admission describes the Bridge's negotiated task session used for mutations.",
        },
      },
    };
  }

  private async executeRecoveryMutation(
    body: Record<string, unknown>,
    failureScope?: MutationFailureScope,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    const recoveryRef = String(body.recoveryRef ?? "").trim();
    if (!idempotencyKey || !recoveryRef) {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error("idempotencyKey and recoveryRef are required."),
          "validation_error",
        ),
      };
    }
    const requested = { recoveryRef };
    const signature = stableJson({ capability: "recovery", requested });
    const replay = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      () => null,
    );
    if (replay.kind === "response") return replay.response;
    const coordination = await this.coordinatedMutationPreflight({
      idempotencyKey,
      signature,
      requested,
      failureScope,
      // Recovery capability negotiation is an exact pre-dispatch gate. The
      // ephemeral flight prevents a same-key caller from racing this await.
      prepare: async () => ({
        kind: "ready",
        value: await this.requireDeveloperApiMutationRuntime(),
      }),
    });
    if (coordination.kind === "response") return coordination.response;
    const runtime = coordination.value;
    const native: DeveloperApiMutationResult =
      await runtime.developerApi!.recoverMutation(recoveryRef);
    const payload: Record<string, unknown> = {
      ok: native.ok,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId: this.mutationOperationId(),
      idempotencyKey,
      status: native.ok
        ? native.code === "already-applied"
          ? "already-applied"
          : "applied"
        : native.code,
      before: null,
      requested,
      after: null,
      ...(native.planDigest ? { planDigest: native.planDigest } : {}),
      ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
      ...(native.message
        ? { error: { code: native.publicErrorCode ?? native.code, message: native.message } }
        : {}),
      retryable: native.retryable,
      ...(native.mutationMayHaveApplied !== undefined
        ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
        : {}),
      ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
      source: "operon-live",
      stale: false,
    };
    this.cacheMutation(
      idempotencyKey,
      signature,
      payload,
      nativeDispatchProvenance(native),
    );
    return {
      httpStatus: native.ok
        ? 200
        : native.code === "not-ready"
          ? 503
          : native.code === "conflict"
            ? 409
            : native.code === "outcome-unknown"
              ? 500
              : 422,
      payload,
    };
  }

  private taskWorkflowKind(
    value: unknown,
  ): DeveloperApiTaskWorkflowKind | null {
    return value === "adopt" ||
      value === "periodic-create" ||
      value === "periodic-update"
      ? value
      : null;
  }

  private async executeTaskWorkflowRecoveryMutation(
    body: Record<string, unknown>,
    failureScope?: MutationFailureScope,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    const recoveryRef = String(body.recoveryRef ?? "").trim();
    const kind = this.taskWorkflowKind(body.kind);
    if (!idempotencyKey || !recoveryRef || !kind) {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error(
            "idempotencyKey, recoveryRef, and kind (adopt, periodic-create, or periodic-update) are required.",
          ),
          "validation_error",
        ),
      };
    }
    const expectedPlanDigest =
      String(body.planDigest ?? "").trim() || undefined;
    const requested = {
      kind,
      recoveryRef,
      ...(expectedPlanDigest ? { planDigest: expectedPlanDigest } : {}),
    };
    const signature = stableJson({
      capability: "task-workflow-recovery",
      requested,
    });
    const replay = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      () => null,
    );
    if (replay.kind === "response") return replay.response;
    const coordination = await this.coordinatedMutationPreflight({
      idempotencyKey,
      signature,
      requested,
      failureScope,
      // The additive workflow recovery grant is also a pre-dispatch gate.
      prepare: async () => ({
        kind: "ready",
        value: await this.requireTaskWorkflowRecoveryRuntime(kind),
      }),
    });
    if (coordination.kind === "response") return coordination.response;
    const runtime = coordination.value;
    const native = await runtime.developerApi!.recoverTaskWorkflow(
      kind,
      recoveryRef,
      expectedPlanDigest,
    );
    const payload: Record<string, unknown> = {
      ok: native.ok,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId: this.mutationOperationId(),
      idempotencyKey,
      status: native.ok
        ? native.code === "already-applied"
          ? "already-applied"
          : "applied"
        : native.code,
      before: null,
      requested,
      after: null,
      ...(native.planDigest ? { planDigest: native.planDigest } : {}),
      ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
      ...(native.message
        ? { error: { code: native.publicErrorCode ?? native.code, message: native.message } }
        : {}),
      retryable: native.retryable,
      ...(native.mutationMayHaveApplied !== undefined
        ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
        : {}),
      ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
      source: "operon-live",
      stale: false,
    };
    this.cacheMutation(
      idempotencyKey,
      signature,
      payload,
      nativeDispatchProvenance(native),
    );
    return {
      httpStatus: native.ok
        ? 200
        : native.code === "not-ready"
          ? 503
          : native.code === "conflict"
            ? 409
            : native.code === "outcome-unknown"
              ? 500
              : 422,
      payload,
    };
  }

  private async executeAdoptMutation(
    body: Record<string, unknown>,
    failureScope?: MutationFailureScope,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    if (!idempotencyKey) {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error("idempotencyKey is required."),
          "validation_error",
        ),
      };
    }
    const requested =
      body.adoption &&
      typeof body.adoption === "object" &&
      !Array.isArray(body.adoption)
        ? (body.adoption as Record<string, unknown>)
        : {};
    const signature = stableJson({
      capability: "adopt",
      dryRun: body.dryRun !== false,
      requested,
    });
    const targetPath = requested.targetPath;
    const line = Number(requested.line);
    const expectedLine = String(requested.expectedLine ?? "");
    const validation = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      () =>
        !isCanonicalVaultMarkdownPath(targetPath) ||
        !Number.isInteger(line) ||
        line < 1 ||
        !expectedLine ||
        /[\r\n]/u.test(expectedLine)
          ? "adoption requires targetPath, a positive one-based line, and one exact expectedLine."
          : null,
    );
    if (validation.kind === "response") return validation.response;
    if (validation.kind === "validation-error") {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error(validation.message),
          "validation_error",
        ),
      };
    }
    const canonicalTargetPath = targetPath as string;
    const coordination = await this.coordinatedMutationPreflight<{
      runtime: OperonRuntime;
      legacyFile: TFile | null;
    }>({
      idempotencyKey,
      signature,
      requested,
      failureScope,
      prepare: async () => {
        const runtime = await this.requireMutationRuntime("adopt");
        const candidate = runtime.developerApi
          ? null
          : this.app.vault.getAbstractFileByPath(canonicalTargetPath);
        if (!runtime.developerApi && !(candidate instanceof TFile)) {
          return {
            kind: "response",
            response: {
              httpStatus: 404,
              payload: errorPayload(
                new Error(
                  `Markdown source file not found: ${canonicalTargetPath}`,
                ),
                "not_found",
              ),
            },
          };
        }
        return {
          kind: "ready",
          value: {
            runtime,
            legacyFile: candidate instanceof TFile ? candidate : null,
          },
        };
      },
    });
    if (coordination.kind === "response") return coordination.response;
    const { runtime, legacyFile } = coordination.value;
    if (runtime.developerApi) {
      const operationId = this.mutationOperationId();
      const native = await runtime.developerApi.executeTaskWorkflow(
        "adopt",
        requested,
        body.dryRun !== false,
      );
      if (body.dryRun !== false || !native.ok || !native.operonId) {
        const payload = {
          ok: native.ok,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: native.ok ? "planned" : native.code,
          before: null,
          requested,
          after: null,
          ...(native.planDigest ? { planDigest: native.planDigest } : {}),
          ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
          ...(native.plan ? { plan: native.plan } : {}),
          ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
          ...(!native.ok
            ? {
                error: {
                  code: native.publicErrorCode ?? native.code,
                  message: native.message ?? "Operon rejected task adoption.",
                },
                retryable: native.retryable,
                ...(native.mutationMayHaveApplied !== undefined
                  ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
                  : {}),
              }
            : {}),
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(
          idempotencyKey,
          signature,
          payload,
          nativeDispatchProvenance(native),
        );
        return {
          httpStatus: native.ok
            ? 200
            : native.code === "not-ready"
              ? 503
              : native.code === "conflict"
                ? 409
                : native.code === "outcome-unknown"
                  ? 500
                  : 422,
          payload,
        };
      }
      let after: OperonBridgeTask | null = null;
      try {
        after = (await this.oneTaskAfterMutation(native.operonId, true)).task;
      } catch (error) {
        const payload = {
          ok: false,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: "failed",
          before: null,
          requested,
          after: null,
          error: {
            code: "outcome_unverified",
            message:
              "The final indexed state could not be proven after the mutation.",
          },
          retryable: false,
          mutationMayHaveApplied: true,
          ...(native.planDigest ? { planDigest: native.planDigest } : {}),
          ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
          ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(idempotencyKey, signature, payload);
        return { httpStatus: 500, payload };
      }
      const locationMatches =
        after?.path === canonicalTargetPath && after?.line === line;
      const payload = {
        ok: Boolean(after && locationMatches),
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status:
          after && locationMatches
            ? native.code === "already-applied"
              ? "already-applied"
              : "applied"
            : "failed",
        before: null,
        requested,
        after,
        ...(native.planDigest ? { planDigest: native.planDigest } : {}),
        ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
        ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
        ...(!after || !locationMatches
          ? {
              error: {
                code: "outcome_mismatch",
                message:
                  "The adopted task was not found at the requested source line.",
              },
              retryable: false,
            }
          : {}),
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: after && locationMatches ? 200 : 500, payload };
    }
    const content = await this.app.vault.cachedRead(legacyFile as TFile);
    const currentLine = content.split("\n")[line - 1];
    const normalizedCurrentLine = currentLine?.endsWith("\r")
      ? currentLine.slice(0, -1)
      : currentLine;
    const operationId = this.mutationOperationId();
    if (normalizedCurrentLine !== expectedLine) {
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "conflict",
        before: null,
        requested,
        after: null,
        error: {
          code: "source_line_conflict",
          message: "expectedLine does not match the live source line.",
        },
        retryable: true,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 409, payload };
    }
    if (body.dryRun !== false) {
      const payload = {
        ok: true,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "planned",
        before: null,
        requested,
        after: null,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 200, payload };
    }

    const result = await runtime.api!.adoptInlineTask(requested);
    if (!result.ok || !result.operonId) {
      const conflict = result.code === "conflict";
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: conflict ? "conflict" : "rejected",
        before: null,
        requested,
        after: null,
        error: {
          code: result.code,
          message: result.message ?? "Operon rejected checkbox adoption.",
        },
        retryable:
          conflict || result.code === "not-ready" || result.code === "failed",
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: conflict ? 409 : 422, payload };
    }

    let afterRead: Awaited<ReturnType<OptimikeOperonBridgePlugin["oneTask"]>>;
    try {
      afterRead = await this.oneTaskAfterMutation(result.operonId, true);
    } catch (error) {
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "failed",
        before: null,
        requested,
        after: null,
        error: {
          code: "outcome_unverified",
          message:
            "The final indexed state could not be proven after the mutation.",
        },
        retryable: false,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 500, payload };
    }
    const after = afterRead.task;
    const locationMatches =
      after?.path === canonicalTargetPath && after?.line === line;
    const payload = {
      ok: Boolean(after && locationMatches),
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId,
      idempotencyKey,
      status: after && locationMatches ? "applied" : "failed",
      before: null,
      requested,
      after,
      ...(!after || !locationMatches
        ? {
            error: {
              code: "outcome_mismatch",
              message:
                "The adopted task was not found at the requested source line.",
            },
            retryable: false,
          }
        : {}),
      source: "operon-live",
      stale: false,
    };
    this.cacheMutation(idempotencyKey, signature, payload);
    return { httpStatus: after && locationMatches ? 200 : 500, payload };
  }

  private async executePeriodicCreateMutation(
    body: Record<string, unknown>,
    failureScope?: MutationFailureScope,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    if (!idempotencyKey) {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error("idempotencyKey is required."),
          "validation_error",
        ),
      };
    }
    const requested =
      body.periodic &&
      typeof body.periodic === "object" &&
      !Array.isArray(body.periodic)
        ? (body.periodic as Record<string, unknown>)
        : {};
    const signature = stableJson({
      capability: "periodic-create",
      dryRun: body.dryRun !== false,
      requested,
    });
    const validation = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      () =>
        typeof requested.description !== "string" ||
        !requested.description.trim() ||
        (requested.periodicKind !== "daily" &&
          requested.periodicKind !== "weekly")
          ? "periodic creation requires description and periodicKind daily or weekly."
          : null,
    );
    if (validation.kind === "response") return validation.response;
    if (validation.kind === "validation-error") {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error(validation.message),
          "validation_error",
        ),
      };
    }
    const coordination = await this.coordinatedMutationPreflight({
      idempotencyKey,
      signature,
      requested,
      failureScope,
      prepare: async () => ({
        kind: "ready",
        value: await this.requireTaskWorkflowRuntime("periodic-create"),
      }),
    });
    if (coordination.kind === "response") return coordination.response;
    const runtime = coordination.value;
    const native = await runtime.developerApi!.executeTaskWorkflow(
      "periodic-create",
      requested,
      body.dryRun !== false,
    );
    return this.taskWorkflowMutationPayload({
      kind: "periodic-create",
      body,
      requested,
      idempotencyKey,
      signature,
      native,
      before: null,
      runtime,
    });
  }

  private async executePeriodicUpdateMutation(
    operonId: string,
    body: Record<string, unknown>,
    failureScope?: MutationFailureScope,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    if (!idempotencyKey || !operonId) {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error("operonId and idempotencyKey are required."),
          "validation_error",
        ),
      };
    }
    const patch =
      body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
        ? (body.patch as Record<string, unknown>)
        : {};
    const requested = { ...patch, operonId };
    const signature = stableJson({
      capability: "periodic-update",
      operonId,
      expectedRevision: body.expectedRevision,
      dryRun: body.dryRun !== false,
      requested,
    });
    const expectedRevision = String(body.expectedRevision ?? "").trim();
    const validation = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      () =>
        mutationPathValidationError("update", requested) ??
        (expectedRevision ? null : "expectedRevision is required."),
    );
    if (validation.kind === "response") return validation.response;
    if (validation.kind === "validation-error") {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error(validation.message),
          "validation_error",
        ),
      };
    }
    const coordination = await this.coordinatedMutationPreflight<{
      runtime: OperonRuntime;
      before: OperonBridgeTask;
    }>({
      idempotencyKey,
      signature,
      requested,
      failureScope,
      prepare: async () => {
        const settleWaitMs = body.dryRun !== false ? DRY_RUN_SETTLE_WAIT_MS : 0;
        const runtime = await this.requireMutationRuntime("update", settleWaitMs);
        if (!runtime.developerApi) {
          throw new OperonMutationCapabilityUnavailableError("update");
        }
        const before = (await this.oneTask(operonId, true)).task;
        return before
          ? { kind: "ready", value: { runtime, before } }
          : {
              kind: "response",
              response: {
                httpStatus: 404,
                payload: errorPayload(
                  new Error(`Operon task not found: ${operonId}`),
                  "not_found",
                ),
              },
            };
      },
    });
    if (coordination.kind === "response") return coordination.response;
    const { runtime, before } = coordination.value;
    if (expectedRevision !== before.revision) {
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId: this.mutationOperationId(),
        idempotencyKey,
        status: "conflict",
        before,
        requested,
        after: before,
        error: {
          code: "revision_conflict",
          message: "expectedRevision does not match the live task revision.",
        },
        retryable: true,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 409, payload };
    }
    const native = await runtime.developerApi!.executeSchedulingUpdate(
      operonId,
      requested,
      body.dryRun !== false,
      async () => {
        await runtime.developerApi!.refreshLiveTaskSnapshot();
        const current = (await this.oneTask(operonId, true)).task;
        return current?.revision === expectedRevision
          ? { ok: true }
          : {
              ok: false,
              message:
                "expectedRevision no longer matches after periodic-update preview; the sealed plan was not applied.",
            };
      },
    );
    return this.taskWorkflowMutationPayload({
      kind: "periodic-update",
      body,
      requested,
      idempotencyKey,
      signature,
      native,
      before,
      runtime,
    });
  }

  private async taskWorkflowMutationPayload(options: {
    kind: "periodic-create" | "periodic-update";
    body: Record<string, unknown>;
    requested: Record<string, unknown>;
    idempotencyKey: string;
    signature: string;
    native: DeveloperApiMutationResult;
    before: OperonBridgeTask | null;
    runtime: OperonRuntime;
  }): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const {
      kind,
      body,
      requested,
      idempotencyKey,
      signature,
      native,
      before,
      runtime,
    } = options;
    const operationId = this.mutationOperationId();
    if (body.dryRun !== false || !native.ok || !native.operonId) {
      const payload = {
        ok: native.ok,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: native.ok ? "planned" : native.code,
        before,
        requested,
        after: null,
        ...(native.planDigest ? { planDigest: native.planDigest } : {}),
        ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
        ...(native.plan ? { plan: native.plan } : {}),
        ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
        ...(!native.ok
          ? {
              error: {
                code: native.publicErrorCode ?? native.code,
                message: native.message ?? `Operon rejected ${kind}.`,
              },
              retryable: native.retryable,
              ...(native.mutationMayHaveApplied !== undefined
                ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
                : {}),
            }
          : {}),
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(
        idempotencyKey,
        signature,
        payload,
        nativeDispatchProvenance(native),
      );
      return {
        httpStatus: native.ok
          ? 200
          : native.code === "not-ready"
            ? 503
            : native.code === "conflict"
              ? 409
              : native.code === "outcome-unknown"
                ? 500
                : 422,
        payload,
      };
    }
    let after: OperonBridgeTask | null = null;
    try {
      after = (await this.oneTaskAfterMutation(native.operonId, true)).task;
    } catch (error) {
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "failed",
        before,
        requested,
        after: null,
        error: {
          code: "outcome_unverified",
          message:
            "The final indexed state could not be proven after the mutation.",
        },
        retryable: false,
        mutationMayHaveApplied: true,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 500, payload };
    }
    const verificationRequest = { ...requested };
    delete verificationRequest.operonId;
    const mismatch = this.mutationOutcomeMismatch(
      kind === "periodic-create" ? "create" : "update",
      after,
      verificationRequest,
      runtime,
    );
    const payload = {
      ok: !mismatch,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId,
      idempotencyKey,
      status: mismatch
        ? "failed"
        : native.code === "already-applied"
          ? "already-applied"
          : "applied",
      before,
      requested,
      after,
      ...(native.planDigest ? { planDigest: native.planDigest } : {}),
      ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
      ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
      ...(mismatch
        ? {
            error: { code: "outcome_mismatch", message: mismatch },
            retryable: false,
          }
        : {}),
      source: "operon-live",
      stale: false,
    };
    this.cacheMutation(idempotencyKey, signature, payload);
    return { httpStatus: mismatch ? 500 : 200, payload };
  }

  private mutationOutcomeMismatch(
    capability: DeveloperApiMutationCapability,
    after: OperonBridgeTask | null,
    requested: Record<string, unknown>,
    runtime: OperonRuntime,
  ): string | null {
    if (!after) return "The final indexed task is missing.";
    if (capability === "create") {
      if (
        typeof requested.description === "string" &&
        after.description !== requested.description.trim()
      ) {
        return "Created task description does not match the request.";
      }
      if (
        (requested.source === "inline" || requested.source === "file") &&
        after.source !== requested.source
      ) {
        return "Created task source does not match the request.";
      }
    }
    if (capability === "update" || capability === "create") {
      if (
        typeof requested.description === "string" &&
        after.description !== requested.description.trim()
      ) {
        return "Task description does not match the request.";
      }
      if (Array.isArray(requested.tags)) {
        const expectedTags = requested.tags
          .map(String)
          .map((tag) => tag.replace(/^#/u, "").trim())
          .filter(Boolean)
          .sort();
        const actualTags = [...after.tags].sort();
        if (stableJson(actualTags) !== stableJson(expectedTags))
          return "Task tags do not match the request.";
      }
      if (!stablePriorityOutcomeMatches(after.priority, requested.priorityId)) {
        return "Task priority does not match the requested stable priority id.";
      }
      const requestedFields =
        requested.fields &&
        typeof requested.fields === "object" &&
        !Array.isArray(requested.fields)
          ? (requested.fields as Record<string, unknown>)
          : {};
      for (const [key, value] of Object.entries(requestedFields)) {
        if (key === "status") continue;
        const expectedValue =
          key === "priority"
            ? (resolvePriorityStableId(value, runtime.priorities) ??
              String(value).trim())
            : value;
        if (!managedFieldOutcomeMatches(after.fields[key], expectedValue))
          return `Managed field '${key}' does not match the request.`;
      }
      const requestedProperties =
        requested.properties &&
        typeof requested.properties === "object" &&
        !Array.isArray(requested.properties)
          ? (requested.properties as Record<string, unknown>)
          : {};
      for (const [key, value] of Object.entries(requestedProperties)) {
        if (stableJson(after.properties?.[key]) !== stableJson(value)) {
          return `Unmanaged property '${key}' does not match the request.`;
        }
      }
    }
    if (capability === "transition" || capability === "create") {
      if (
        typeof requested.status === "string" &&
        !workflowStatusMatches(after, requested.status, runtime.pipelines)
      ) {
        return "Task status does not match the requested status value.";
      }
      if (
        typeof requested.statusId === "string" &&
        !workflowStatusMatches(after, requested.statusId, runtime.pipelines)
      ) {
        return "Task status does not match the requested stable status id.";
      }
    }
    if (capability === "relationships") {
      const expectedParent = Object.prototype.hasOwnProperty.call(
        requested,
        "parentTask",
      )
        ? requested.parentTask === null
          ? null
          : String(requested.parentTask).trim()
        : after.parentTask;
      const expectedBlocking = Object.prototype.hasOwnProperty.call(
        requested,
        "blocking",
      )
        ? Array.isArray(requested.blocking)
          ? requested.blocking.map(String).sort()
          : []
        : [...after.blocking].sort();
      const expectedBlockedBy = Object.prototype.hasOwnProperty.call(
        requested,
        "blockedBy",
      )
        ? Array.isArray(requested.blockedBy)
          ? requested.blockedBy.map(String).sort()
          : []
        : [...after.blockedBy].sort();
      if (after.parentTask !== expectedParent)
        return "Task parent relationship does not match the request.";
      if (
        stableJson([...after.blocking].sort()) !== stableJson(expectedBlocking)
      ) {
        return "Task blocking relationships do not match the request.";
      }
      if (
        stableJson([...after.blockedBy].sort()) !==
        stableJson(expectedBlockedBy)
      ) {
        return "Task blockedBy relationships do not match the request.";
      }
    }
    if (capability === "recurrence") {
      const changes = requested.changes;
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
        return "Recurrence changes are missing from the request.";
      }
      for (const [field, value] of Object.entries(
        changes as Record<string, unknown>,
      )) {
        if (field === "repeat" || field === "datetimeRepeatEnd") continue;
        if (value === null) {
          if (after.fields[field] !== undefined && after.fields[field] !== "") {
            return `Recurrence field '${field}' was not cleared.`;
          }
        } else if (
          stableJson(after.fields[field] ?? null) !== stableJson(String(value))
        ) {
          return `Recurrence field '${field}' does not match the request.`;
        }
      }
    }
    if (capability === "convert") {
      if (
        (requested.target === "inline" || requested.target === "file") &&
        after.source !== requested.target
      ) {
        return "Converted task source does not match the request.";
      }
      if (
        requested.target === "inline" &&
        typeof requested.targetPath === "string" &&
        after.path !== requested.targetPath
      ) {
        return "Converted inline task path does not match targetPath.";
      }
    }
    if (capability === "relocate") {
      if (
        after.source !== "inline" ||
        typeof requested.targetPath !== "string" ||
        after.path !== requested.targetPath
      ) {
        return "Relocated task was not found at targetPath.";
      }
    }
    return null;
  }

  private async recurrenceStateMismatch(
    runtime: OperonRuntime,
    operonId: string,
    requested: Record<string, unknown>,
  ): Promise<string | null> {
    const changes = requested.changes;
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return "Recurrence changes are missing from the request.";
    }
    if (!("repeat" in changes)) return null;
    const expectedRepeat = (changes as Record<string, unknown>).repeat;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const state = await runtime.developerApi?.recurrenceState(operonId);
      if (state) {
        if (
          expectedRepeat === null &&
          !state.repeating &&
          state.seriesId === null &&
          state.occurrenceDate === null
        ) {
          return null;
        }
        if (
          typeof expectedRepeat === "string" &&
          state.repeating &&
          /^rs[a-z0-9]{5}$/u.test(state.seriesId ?? "")
        ) {
          return null;
        }
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 125));
    }
    return expectedRepeat === null
      ? "The official recurrence state was not cleared after apply."
      : "The official recurrence state is not active after apply.";
  }

  private async relationshipInverseMismatch(
    sourceOperonId: string,
    before: OperonBridgeTask,
    after: OperonBridgeTask,
  ): Promise<string | null> {
    const targetIds = new Set([
      ...before.blocking,
      ...before.blockedBy,
      ...after.blocking,
      ...after.blockedBy,
    ]);
    for (const targetOperonId of targetIds) {
      let lastMismatch = `Relationship target '${targetOperonId}' is missing after apply.`;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const target = (await this.oneTaskAfterMutation(targetOperonId, false))
          .task;
        if (target) {
          const blockedByMatches =
            target.blockedBy.includes(sourceOperonId) ===
            after.blocking.includes(targetOperonId);
          const blockingMatches =
            target.blocking.includes(sourceOperonId) ===
            after.blockedBy.includes(targetOperonId);
          if (blockedByMatches && blockingMatches) {
            lastMismatch = "";
            break;
          }
          lastMismatch = !blockedByMatches
            ? `Inverse blockedBy relationship is inconsistent on '${targetOperonId}'.`
            : `Inverse blocking relationship is inconsistent on '${targetOperonId}'.`;
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, 125));
      }
      if (lastMismatch) return lastMismatch;
    }
    return null;
  }

  private async executeExistingMutation(
    capability: Exclude<DeveloperApiMutationCapability, "create">,
    operonId: string,
    body: Record<string, unknown>,
    requested: Record<string, unknown>,
    apply: (api: OperonPublicApiV1) => Promise<OperonPublicMutationResult>,
    failureScope?: MutationFailureScope,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    if (!idempotencyKey) {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error("idempotencyKey is required."),
          "validation_error",
        ),
      };
    }
    const signature = stableJson({
      capability,
      operonId,
      expectedRevision: body.expectedRevision,
      dryRun: body.dryRun !== false,
      requested,
    });
    const expectedRevision = String(body.expectedRevision ?? "").trim();
    const validation = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      () =>
        mutationPathValidationError(capability, requested) ??
        (expectedRevision ? null : "expectedRevision is required."),
    );
    if (validation.kind === "response") return validation.response;
    if (validation.kind === "validation-error") {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error(validation.message),
          "validation_error",
        ),
      };
    }

    const coordination = await this.coordinatedMutationPreflight<{
      runtime: OperonRuntime;
      before: OperonBridgeTask;
    }>({
      idempotencyKey,
      signature,
      requested,
      failureScope,
      prepare: async () => {
        const settleWaitMs = body.dryRun !== false ? DRY_RUN_SETTLE_WAIT_MS : 0;
        const runtime = await this.requireMutationRuntime(capability, settleWaitMs);
        const before = (await this.oneTask(operonId, true)).task;
        return before
          ? { kind: "ready", value: { runtime, before } }
          : {
              kind: "response",
              response: {
                httpStatus: 404,
                payload: errorPayload(
                  new Error(`Operon task not found: ${operonId}`),
                  "not_found",
                ),
              },
            };
      },
    });
    if (coordination.kind === "response") return coordination.response;
    const { runtime, before } = coordination.value;
    const operationId = this.mutationOperationId();
    if (expectedRevision !== before.revision) {
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "conflict",
        before,
        requested,
        after: before,
        error: {
          code: "revision_conflict",
          message: "expectedRevision does not match the live task revision.",
        },
        retryable: true,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 409, payload };
    }
    const batchItems =
      capability === "update-batch"
        ? (requested.items as Array<{
            operonId: string;
            expectedRevision: string;
            patch: Record<string, unknown>;
          }>)
        : [];
    const revisionsMatch = async (): Promise<boolean> => {
      for (const item of batchItems) {
        const live = (await this.oneTask(item.operonId, true)).task;
        if (!live || live.revision !== item.expectedRevision) return false;
      }
      return true;
    };
    if (!(await revisionsMatch())) {
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "conflict",
        requested,
        error: {
          code: "revision_conflict",
          message:
            "A batch expectedRevision does not match the live task revision; no plan was applied.",
        },
        retryable: true,
        mutationMayHaveApplied: false,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 409, payload };
    }
    if (runtime.developerApi) {
      const native = await runtime.developerApi.executeMutation(
        capability,
        operonId,
        requested,
        body.dryRun !== false,
        false,
        capability === "update-batch"
          ? async () => ({
              ok: await revisionsMatch(),
              message:
                "A batch revision changed after preview; no plan was applied.",
            })
          : undefined,
      );
      if (body.dryRun !== false) {
        const payload = {
          ok: native.ok,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: native.ok ? "planned" : native.code,
          before,
          requested,
          after: null,
          ...(native.planDigest ? { planDigest: native.planDigest } : {}),
          ...(native.plan ? { plan: native.plan } : {}),
          ...(!native.ok
            ? {
                error: {
                  code: native.publicErrorCode ?? native.code,
                  message:
                    native.message ?? "Operon rejected the mutation preview.",
                },
                retryable: native.retryable,
                ...(native.mutationMayHaveApplied !== undefined
                  ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
                  : {}),
              }
            : {}),
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(
          idempotencyKey,
          signature,
          payload,
          nativeDispatchProvenance(native),
        );
        return {
          httpStatus: native.ok
            ? 200
            : native.code === "conflict"
              ? 409
              : native.code === "not-ready"
                ? 503
                : 422,
          payload,
        };
      }
      if (!native.ok || !native.operonId) {
        const payload = {
          ok: false,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: native.code,
          before,
          requested,
          after: null,
          ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
          ...(native.planDigest ? { planDigest: native.planDigest } : {}),
          ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
          error: {
            code: native.publicErrorCode ?? native.code,
            message: native.message ?? "Operon rejected the mutation.",
          },
          retryable: native.retryable,
          ...(native.mutationMayHaveApplied !== undefined
            ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
            : {}),
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(
          idempotencyKey,
          signature,
          payload,
          nativeDispatchProvenance(native),
        );
        return {
          httpStatus:
            native.code === "conflict"
              ? 409
              : native.code === "not-ready"
                ? 503
                : native.code === "outcome-unknown"
                  ? 500
                  : 422,
          payload,
        };
      }
      let afterRead: Awaited<ReturnType<OptimikeOperonBridgePlugin["oneTask"]>>;
      try {
        afterRead = await this.oneTaskAfterMutation(native.operonId, true);
      } catch (error) {
        const payload = {
          ok: false,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: "failed",
          before,
          requested,
          after: null,
          error: {
            code: "outcome_unverified",
            message:
              "The final indexed state could not be proven after the mutation.",
          },
          retryable: false,
          mutationMayHaveApplied: true,
          ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
          ...(native.planDigest ? { planDigest: native.planDigest } : {}),
          ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(idempotencyKey, signature, payload);
        return { httpStatus: 500, payload };
      }
      const mismatch = this.mutationOutcomeMismatch(
        capability,
        afterRead.task,
        requested,
        runtime,
      );
      const inverseMismatch =
        native.ok && !mismatch && capability === "relationships"
          ? await this.relationshipInverseMismatch(
              operonId,
              before,
              afterRead.task!,
            )
          : null;
      const recurrenceMismatch =
        native.ok && !mismatch && capability === "recurrence"
          ? await this.recurrenceStateMismatch(runtime, operonId, requested)
          : null;
      const afterTasks: OperonBridgeTask[] = [];
      let batchMismatch: string | null = null;
      if (capability === "update-batch") {
        try {
          for (const item of batchItems) {
            const task = (await this.oneTaskAfterMutation(item.operonId, true))
              .task;
            batchMismatch ??= this.mutationOutcomeMismatch(
              "update",
              task,
              item.patch,
              runtime,
            );
            if (task) afterTasks.push(task);
          }
        } catch {
          batchMismatch = "The final batch indexed state could not be proven.";
        }
      }
      const outcomeMismatch =
        mismatch ?? inverseMismatch ?? recurrenceMismatch ?? batchMismatch;
      const applied = native.ok && !outcomeMismatch;
      const payload = {
        ok: applied,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: applied
          ? native.code === "already-applied"
            ? "already-applied"
            : "applied"
          : "failed",
        before,
        requested,
        after: afterRead.task,
        ...(capability === "update-batch" ? { afterTasks } : {}),
        ...(capability === "pinned" ? { pinned: native.pinned } : {}),
        ...(outcomeMismatch ? { mutationMayHaveApplied: true } : {}),
        ...(native.planDigest ? { planDigest: native.planDigest } : {}),
        ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
        ...(native.nativeProof ? { nativeProof: native.nativeProof } : {}),
        ...(outcomeMismatch
          ? {
              error: { code: "outcome_mismatch", message: outcomeMismatch },
              retryable: false,
            }
          : {}),
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: applied ? 200 : 500, payload };
    }
    if (body.dryRun !== false) {
      const payload = {
        ok: true,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "planned",
        before,
        requested,
        after: null,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 200, payload };
    }

    const result = await apply(runtime.api!);
    let afterRead: Awaited<ReturnType<OptimikeOperonBridgePlugin["oneTask"]>>;
    try {
      afterRead = await this.oneTaskAfterMutation(operonId, true);
    } catch (error) {
      const payload = {
        ok: false,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "failed",
        before,
        requested,
        after: null,
        error: {
          code: "outcome_unverified",
          message:
            "The final indexed state could not be proven after the mutation.",
        },
        retryable: false,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 500, payload };
    }
    const mismatch = result.ok
      ? this.mutationOutcomeMismatch(
          capability,
          afterRead.task,
          requested,
          runtime,
        )
      : null;
    const inverseMismatch =
      result.ok && !mismatch && capability === "relationships"
        ? await this.relationshipInverseMismatch(
            operonId,
            before,
            afterRead.task!,
          )
        : null;
    const outcomeMismatch = mismatch ?? inverseMismatch;
    const applied = result.ok && !outcomeMismatch;
    const payload = {
      ok: applied,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId,
      idempotencyKey,
      status: applied ? "applied" : outcomeMismatch ? "failed" : "rejected",
      before,
      requested,
      after: afterRead.task,
      error: outcomeMismatch
        ? { code: "outcome_mismatch", message: outcomeMismatch }
        : result.ok
          ? undefined
          : {
              code: result.code,
              message: result.message ?? "Operon rejected the mutation.",
            },
      retryable: result.code === "not-ready" || result.code === "failed",
      source: "operon-live",
      stale: false,
    };
    this.cacheMutation(idempotencyKey, signature, payload);
    return { httpStatus: applied ? 200 : outcomeMismatch ? 500 : 422, payload };
  }

  private async executeCreateMutation(
    body: Record<string, unknown>,
    failureScope?: MutationFailureScope,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    if (!idempotencyKey) {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error("idempotencyKey is required."),
          "validation_error",
        ),
      };
    }
    const requested =
      body.task && typeof body.task === "object" && !Array.isArray(body.task)
        ? (body.task as Record<string, unknown>)
        : {};
    const signature = stableJson({
      capability: "create",
      dryRun: body.dryRun !== false,
      requested,
    });
    const validation = this.mutationReplayOrValidation(
      idempotencyKey,
      signature,
      requested,
      () => mutationPathValidationError("create", requested),
    );
    if (validation.kind === "response") return validation.response;
    if (validation.kind === "validation-error") {
      return {
        httpStatus: 400,
        payload: errorPayload(
          new Error(validation.message),
          "validation_error",
        ),
      };
    }
    const coordination = await this.coordinatedMutationPreflight({
      idempotencyKey,
      signature,
      requested,
      failureScope,
      // Runtime/index availability is fully known before a create can reach
      // the native adapter, while the ephemeral flight closes the same-key
      // race across these asynchronous gates.
      prepare: async () => {
        const runtime = await this.requireMutationRuntime("create");
        if (runtime.developerApi) await this.indexState(runtime);
        return { kind: "ready", value: runtime };
      },
    });
    if (coordination.kind === "response") return coordination.response;
    const runtime = coordination.value;
    const operationId = this.mutationOperationId();
    if (runtime.developerApi) {
      const native = await runtime.developerApi.executeMutation(
        "create",
        null,
        requested,
        body.dryRun !== false,
      );
      if (body.dryRun !== false) {
        const payload = {
          ok: native.ok,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: native.ok ? "planned" : native.code,
          before: null,
          requested,
          after: null,
          ...(native.planDigest ? { planDigest: native.planDigest } : {}),
          ...(native.plan ? { plan: native.plan } : {}),
          ...(!native.ok
            ? {
                error: {
                  code: native.publicErrorCode ?? native.code,
                  message:
                    native.message ??
                    "Operon rejected the task creation preview.",
                },
                retryable: native.retryable,
                ...(native.mutationMayHaveApplied !== undefined
                  ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
                  : {}),
              }
            : {}),
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(
          idempotencyKey,
          signature,
          payload,
          nativeDispatchProvenance(native),
        );
        return {
          httpStatus: native.ok
            ? 200
            : native.code === "not-ready"
              ? 503
              : native.code === "conflict"
                ? 409
                : 422,
          payload,
        };
      }
      if (!native.ok || !native.operonId) {
        const payload = {
          ok: false,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: native.code,
          before: null,
          requested,
          after: null,
          ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
          ...(native.planDigest ? { planDigest: native.planDigest } : {}),
          error: {
            code: native.publicErrorCode ?? native.code,
            message: native.message ?? "Operon rejected task creation.",
          },
          retryable: native.retryable,
          ...(native.mutationMayHaveApplied !== undefined
            ? { mutationMayHaveApplied: native.mutationMayHaveApplied }
            : {}),
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(
          idempotencyKey,
          signature,
          payload,
          nativeDispatchProvenance(native),
        );
        return {
          httpStatus:
            native.code === "not-ready"
              ? 503
              : native.code === "outcome-unknown"
                ? 500
                : native.code === "conflict"
                  ? 409
                  : 422,
          payload,
        };
      }
      let afterRead: Awaited<
        ReturnType<OptimikeOperonBridgePlugin["oneTask"]>
      > | null = null;
      try {
        afterRead = await this.oneTaskAfterMutation(native.operonId, true);
      } catch (error) {
        const payload = {
          ok: false,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: "failed",
          before: null,
          requested,
          after: null,
          error: {
            code: "outcome_unverified",
            message:
              "The final indexed state could not be proven after the mutation.",
          },
          retryable: false,
          mutationMayHaveApplied: true,
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(idempotencyKey, signature, payload);
        return { httpStatus: 500, payload };
      }
      const mismatch = this.mutationOutcomeMismatch(
        "create",
        afterRead.task,
        requested,
        runtime,
      );
      const applied = native.ok && !mismatch;
      const payload = {
        ok: applied,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: applied
          ? native.code === "already-applied"
            ? "already-applied"
            : "applied"
          : "failed",
        before: null,
        requested,
        after: afterRead.task,
        ...(native.planDigest ? { planDigest: native.planDigest } : {}),
        ...(native.recoveryRef ? { recoveryRef: native.recoveryRef } : {}),
        ...(mismatch
          ? {
              error: { code: "outcome_mismatch", message: mismatch },
              retryable: false,
            }
          : {}),
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: applied ? 200 : 500, payload };
    }
    if (body.dryRun !== false) {
      const payload = {
        ok: true,
        contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
        operationId,
        idempotencyKey,
        status: "planned",
        before: null,
        requested,
        after: null,
        source: "operon-live",
        stale: false,
      };
      this.cacheMutation(idempotencyKey, signature, payload);
      return { httpStatus: 200, payload };
    }
    const result = await runtime.api!.createTask(requested);
    let afterRead: Awaited<
      ReturnType<OptimikeOperonBridgePlugin["oneTask"]>
    > | null = null;
    if (result.operonId) {
      try {
        afterRead = await this.oneTaskAfterMutation(result.operonId, true);
      } catch (error) {
        const payload = {
          ok: false,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          operationId,
          idempotencyKey,
          status: "failed",
          before: null,
          requested,
          after: null,
          error: {
            code: "outcome_unverified",
            message:
              "The final indexed state could not be proven after the mutation.",
          },
          retryable: false,
          source: "operon-live",
          stale: false,
        };
        this.cacheMutation(idempotencyKey, signature, payload);
        return { httpStatus: 500, payload };
      }
    }
    const mismatch = result.ok
      ? this.mutationOutcomeMismatch(
          "create",
          afterRead?.task ?? null,
          requested,
          runtime,
        )
      : null;
    const applied = result.ok && !mismatch;
    const payload = {
      ok: applied,
      contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
      operationId,
      idempotencyKey,
      status: applied ? "applied" : mismatch ? "failed" : "rejected",
      before: null,
      requested,
      after: afterRead?.task ?? null,
      error: mismatch
        ? { code: "outcome_mismatch", message: mismatch }
        : result.ok
          ? undefined
          : {
              code: result.code,
              message: result.message ?? "Operon rejected task creation.",
            },
      retryable: result.code === "not-ready" || result.code === "failed",
      source: "operon-live",
      stale: false,
    };
    this.cacheMutation(idempotencyKey, signature, payload);
    return { httpStatus: applied ? 200 : mismatch ? 500 : 422, payload };
  }

  private tryMountRestExtension(): void {
    if (this.restCleanup) return;
    const restPlugin = this.getCommunityPlugin(LOCAL_REST_PLUGIN_ID);
    const cleanup = this.mountRestExtension(restPlugin);
    if (cleanup) this.restCleanup = cleanup;
  }

  private mountRestExtension(restPlugin: any): (() => void) | null {
    const getPublicApi =
      typeof restPlugin?.getPublicApi === "function"
        ? restPlugin.getPublicApi.bind(restPlugin)
        : null;
    if (!getPublicApi) return null;
    const nativeApi: LocalRestApiPublicApi | undefined = getPublicApi(this.manifest);
      if (!nativeApi || typeof nativeApi.addRoute !== "function") return null;
      const documentation = describeRestRoutes(nativeApi, this.manifest.id);
      const api = documentation.api;
    if (!api || typeof api.addRoute !== "function") return null;

    try {
    api.addRoute(`${REST_PREFIX}/status`).get(async (_req: any, res: any) => {
      try {
        sendStatusJson(res, 200, await this.statusPayload());
      } catch (error) {
        sendJson(res, 503, errorPayload(error, "operon_unavailable"));
      }
    });

    api
      .addRoute(`${REST_PREFIX}/recovery-status`)
      .get(async (_req: any, res: any) => {
        try {
          sendJson(res, 200, await this.recoveryStatusPayload());
        } catch (error) {
          sendJson(res, 503, errorPayload(error, "recovery_unavailable"));
        }
      });

    api
      .addRoute(`${REST_PREFIX}/configuration`)
      .get(async (_req: any, res: any) => {
        try {
          const runtime = this.requireRuntime();
          const state = await this.indexState(runtime);
          if (!state.ready) {
            throw new Error(
              "Operon Developer API V1 negotiation or live verification did not produce a ready configuration.",
            );
          }
          sendJson(res, 200, this.configurationPayload(runtime));
        } catch (error) {
          sendJson(
            res,
            503,
            errorPayload(error, "operon_configuration_unavailable"),
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/diagnostics`)
      .get(async (_req: any, res: any) => {
        try {
          const result = await this.executeDeveloperRead(
            "diagnostics",
            "system.diagnostics",
            (adapter) => adapter.readDiagnostics(),
          );
          sendJson(
            res,
            result.httpStatus,
            this.withBridgeSessionDiagnostics(result.payload),
          );
        } catch (error) {
          sendJson(
            res,
            503,
            errorPayload(error, "operon_diagnostics_unavailable"),
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/finder`)
      .post(async (req: any, res: any) => {
        try {
          const body = this.bodyRecord(req);
          const requested = pickDefined(body, [
            "text",
            "filters",
            "representations",
            "scope",
            "project",
            "limit",
            "cursor",
          ]);
          const result = await this.executeDeveloperRead(
            "finder",
            "tasks.finder",
            (adapter) => adapter.findTasks(requested),
          );
          sendJson(res, result.httpStatus, result.payload);
        } catch (error) {
          sendJson(res, 400, errorPayload(error, "operon_finder_error"));
        }
      });

    api
      .addRoute(`${REST_PREFIX}/entities/resolve`)
      .post(async (req: any, res: any) => {
        try {
          const body = this.bodyRecord(req);
          const requested = pickDefined(body, ["selector", "limit"]);
          const result = await this.executeDeveloperRead(
            "resolve",
            "entities.resolve",
            (adapter) => adapter.resolveEntity(requested),
          );
          sendJson(res, result.httpStatus, result.payload);
        } catch (error) {
          sendJson(res, 400, errorPayload(error, "operon_resolve_error"));
        }
      });

    api
      .addRoute(`${REST_PREFIX}/relationships`)
      .post(async (req: any, res: any) => {
        try {
          const body = this.bodyRecord(req);
          const operonId = String(body.operonId ?? "").trim();
          if (!operonId) throw new Error("operonId is required.");
          const requested = {
            selector: { kind: "operon-id", operonId },
            ...pickDefined(body, ["kinds", "limit", "depth"]),
          };
          const result = await this.executeDeveloperRead(
            "relationships",
            "relationships.read",
            (adapter) => adapter.readRelationships(requested),
          );
          sendJson(res, result.httpStatus, result.payload);
        } catch (error) {
            sendJson(
              res,
              400,
              errorPayload(error, "operon_relationships_error"),
            );
        }
      });

      api
        .addRoute(`${REST_PREFIX}/context`)
        .post(async (req: any, res: any) => {
      try {
        const body = this.bodyRecord(req);
        const requested = pickDefined(body, [
          "purpose",
          "projection",
          "filters",
          "include",
          "limit",
          "depth",
          "cursor",
        ]);
        const operonId = String(body.operonId ?? "").trim();
        if (operonId) requested.selector = { kind: "operon-id", operonId };
        const result = await this.executeDeveloperRead(
          "context",
          "context.build",
          (adapter) => adapter.buildContext(requested),
        );
        sendJson(res, result.httpStatus, result.payload);
      } catch (error) {
        sendJson(res, 400, errorPayload(error, "operon_context_error"));
      }
    });

    api.addRoute(`${REST_PREFIX}/timers`).get(async (_req: any, res: any) => {
      try {
        const result = await this.executeDeveloperRead(
          "timers",
          "timers.read",
          (adapter) => adapter.readTimers(),
        );
        sendJson(res, result.httpStatus, result.payload);
      } catch (error) {
        sendJson(res, 503, errorPayload(error, "operon_timers_unavailable"));
      }
    });

    api
      .addRoute(`${REST_PREFIX}/mutations/pending-recoveries`)
      .get(async (_req: any, res: any) => {
        try {
          const runtime = await this.requireDeveloperApiMutationRuntime();
          const result = await runtime.developerApi!.pendingRecoveries();
          if (!result.ok) {
            sendJson(
              res,
              503,
              errorPayload(
                new Error(
                  result.message ?? "Operon recovery state is unavailable.",
                ),
                "recovery_unavailable",
              ),
            );
            return;
          }
          sendJson(res, 200, {
            ok: true,
            contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
            source: "operon-live",
            stale: false,
            recoveries: result.recoveries,
          });
        } catch (error) {
          sendJson(res, 503, errorPayload(error, "recovery_unavailable"));
        }
      });

    api
      .addRoute(`${REST_PREFIX}/mutations/recover`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
            const result = await this.executeRecoveryMutation(
              body,
              failureScope,
            );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "recovery_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/task-workflows/pending-recoveries`)
      .get(async (req: any, res: any) => {
        try {
          const rawKind = readQueryValue(req, "kind");
          const decodedKind =
            rawKind === undefined ? null : this.taskWorkflowKind(rawKind);
          if (rawKind !== undefined && !decodedKind) {
            sendJson(
              res,
              400,
              errorPayload(
                new Error(
                  "kind must be adopt, periodic-create, or periodic-update.",
                ),
                "validation_error",
              ),
            );
            return;
          }
          if (!this.settings.mutationsEnabled) {
            throw new Error(
              "Operon Bridge mutations are disabled in plugin settings.",
            );
          }
          const runtime = this.requireRuntime();
          if (!runtime.developerApi) {
            throw new Error(
              "Operon task-workflow Developer API recovery support is unavailable.",
            );
          }
          const recoveryKinds = decodedKind
            ? [decodedKind]
            : (["adopt", "periodic-create", "periodic-update"] as const);
          for (const recoveryKind of recoveryKinds) {
            await runtime.developerApi.refreshTaskWorkflowRecovery(
              recoveryKind,
            );
          }
          const result =
            await runtime.developerApi!.pendingTaskWorkflowRecoveries(
              decodedKind ?? undefined,
            );
          if (!result.ok) {
            sendJson(
              res,
              503,
              errorPayload(
                new Error(
                  result.message ??
                    "Operon task-workflow recovery state is unavailable.",
                ),
                "task_workflow_recovery_unavailable",
              ),
            );
            return;
          }
          sendJson(res, 200, {
            ok: true,
            contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
            source: "operon-live",
            stale: false,
            recoveries: result.recoveries,
          });
        } catch (error) {
          sendJson(
            res,
            503,
            errorPayload(error, "task_workflow_recovery_unavailable"),
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/task-workflows/recover`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const result = await this.executeTaskWorkflowRecoveryMutation(
            body,
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "task_workflow_recovery_unavailable",
            failureScope,
          );
        }
      });

    api.addRoute(`${REST_PREFIX}/tasks`).get(async (req: any, res: any) => {
      try {
        const query: OperonTaskQuery = {
          cursor: String(readQueryValue(req, "cursor") ?? "0"),
          limit: numberValue(readQueryValue(req, "limit")),
          includeProperties: boolValue(
            readQueryValue(req, "includeProperties"),
          ),
        };
        const snapshot = await this.allTasksSnapshot(
          Boolean(query.includeProperties),
        );
        const result = queryTasks(snapshot.tasks, query);
        sendJson(res, 200, {
          ok: true,
          contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
          source: "operon-live",
          stale: false,
          generation: snapshot.generation,
          settingsSignature: snapshot.settingsSignature,
          ...result,
          limitations: this.limitations(this.getOperonRuntime(), true),
        });
      } catch (error) {
        sendJson(res, 503, errorPayload(error, "operon_unavailable"));
      }
    });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId`)
      .get(async (req: any, res: any) => {
        try {
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          if (!operonId) {
            sendJson(
              res,
              400,
              errorPayload(
                new Error("operonId is required."),
                "validation_error",
              ),
            );
            return;
          }
          const result = await this.oneTask(
            operonId,
            boolValue(readQueryValue(req, "includeProperties")),
          );
          if (!result.task) {
            sendJson(
              res,
              404,
              errorPayload(
                new Error(`Operon task not found: ${operonId}`),
                "not_found",
              ),
            );
            return;
          }
          sendJson(res, 200, {
            ok: true,
            contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
            source: "operon-live",
            stale: false,
            generation: result.generation,
            settingsSignature: result.settingsSignature,
            task: result.task,
            limitations: this.limitations(this.getOperonRuntime(), true),
          });
        } catch (error) {
          sendJson(res, 503, errorPayload(error, "operon_unavailable"));
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/query`)
      .post(async (req: any, res: any) => {
        try {
          const query = sanitizeQuery(req?.body ?? {});
          const snapshot = await this.allTasksSnapshot(
            Boolean(query.includeProperties),
          );
          const result = queryTasks(snapshot.tasks, query);
          sendJson(res, 200, {
            ok: true,
            contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
            source: "operon-live",
            stale: false,
            generation: snapshot.generation,
            settingsSignature: snapshot.settingsSignature,
            ...result,
            limitations: this.limitations(this.getOperonRuntime(), true),
          });
        } catch (error) {
          sendJson(res, 400, errorPayload(error, "query_error"));
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/filter`)
      .post(async (req: any, res: any) => {
        try {
          const body = this.bodyRecord(req);
          const filterSetId = String(body.filterSetId ?? "").trim();
          if (!filterSetId) {
            sendJson(
              res,
              400,
              errorPayload(
                new Error("filterSetId is required."),
                "validation_error",
              ),
            );
            return;
          }
          const runtime = this.requireRuntime();
          if (runtime.developerApi) {
            // A force-refresh temporarily rebuilds the additive capability
            // sessions. Wait for the shared live snapshot first so a parallel
            // status/configuration refresh cannot surface a false 503 here.
            const snapshot = await this.allTasksSnapshot(
              boolValue(body.includeProperties),
            );
            if (!runtime.developerApi.hasFilterQueryCapability()) {
              await runtime.developerApi.refreshFilterQuery();
            }
            if (!runtime.developerApi.hasFilterQueryCapability()) {
              sendJson(
                res,
                503,
                errorPayload(
                  new Error(
                    "Operon saved-filter Developer API grant is unavailable.",
                  ),
                  "capability_unavailable",
                ),
              );
              return;
            }
            const nativeResult = await runtime.developerApi.querySavedFilter({
              filterSetId,
              ...(typeof body.scopePath === "string" && body.scopePath.trim()
                ? { scopePath: body.scopePath.trim() }
                : {}),
              includeProperties: boolValue(body.includeProperties),
              limit: Math.min(
                250,
                Math.max(1, Math.trunc(numberValue(body.limit) ?? 100)),
              ),
              ...(typeof body.cursor === "string" && body.cursor
                ? { cursor: body.cursor }
                : {}),
            });
            if (!nativeResult.ok) {
              sendJson(
                res,
                nativeResult.error?.code === "not-found" ? 404 : 422,
                errorPayload(
                  new Error(
                    nativeResult.error?.reason ??
                      nativeResult.error?.message ??
                      nativeResult.error?.code ??
                      "Operon saved-filter query failed.",
                  ),
                  nativeResult.error?.code ?? "filter_query_error",
                ),
              );
              return;
            }
            const nativeGeneration =
              nativeResult.contextRevision?.index?.ramGeneration;
            if (
              Number.isInteger(nativeGeneration) &&
              nativeGeneration !== snapshot.generation
            ) {
              throw new Error(
                "Operon generation changed while evaluating the saved filter; retry.",
              );
            }
            const taskById = new Map(
              snapshot.tasks.map((task) => [task.operonId, task]),
            );
            const tasks = (nativeResult.tasks ?? [])
              .map((task) => taskById.get(task.identity.operonId))
              .filter((task): task is OperonBridgeTask => Boolean(task));
            if (tasks.length !== (nativeResult.tasks ?? []).length) {
              throw new Error(
                "Operon saved-filter results changed before hydration; retry.",
              );
            }
            sendJson(res, 200, {
              ok: true,
              contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
              source: "operon-live",
              stale: false,
              generation: snapshot.generation,
              settingsSignature: snapshot.settingsSignature,
              total: nativeResult.page?.actualCount ?? tasks.length,
              count: tasks.length,
              cursor: typeof body.cursor === "string" ? body.cursor : "",
              ...(nativeResult.page?.nextCursor
                ? { nextCursor: nativeResult.page.nextCursor }
                : {}),
              hasMore: nativeResult.page?.truncated === true,
              tasks,
              limitations: this.limitations(runtime, true),
            });
            return;
          }
          if (
            body.scopePath !== undefined &&
            !isCanonicalVaultRelativePath(body.scopePath)
          ) {
            sendJson(
              res,
              400,
              errorPayload(
                new Error(
                  "scopePath must be an exact canonical vault-relative note or folder path.",
                ),
                "validation_error",
              ),
            );
            return;
          }
          const publicCapabilities = runtime.api?.capabilities();
          if (
            !runtime.api ||
            !publicCapabilities?.ready ||
            !publicCapabilities.filterQuery
          ) {
            sendJson(
              res,
              503,
              errorPayload(
                new Error(
                  "Operon saved-filter query capability is unavailable.",
                ),
                "mutation_unavailable",
              ),
            );
            return;
          }
          const queryGeneration = runtime.indexer.getGeneration();
          const nativeResult = await runtime.api.queryFilterSet({
            filterSetId,
            ...(typeof body.scopePath === "string" && body.scopePath.trim()
              ? { scopePath: body.scopePath.trim() }
              : {}),
          });
          if (!nativeResult.ok) {
            sendJson(
              res,
              nativeResult.code === "not-found" ? 404 : 422,
              errorPayload(
                new Error(nativeResult.message ?? nativeResult.code),
                nativeResult.code,
              ),
            );
            return;
          }
          const snapshot = await this.allTasksSnapshot(
            boolValue(body.includeProperties),
          );
          if (snapshot.generation !== queryGeneration) {
            throw new Error(
              "Operon generation changed while evaluating the saved filter; retry.",
            );
          }
          const taskById = new Map(
            snapshot.tasks.map((task) => [task.operonId, task]),
          );
          const orderedTasks = nativeResult.operonIds
            .map((operonId) => taskById.get(operonId))
            .filter((task): task is OperonBridgeTask => Boolean(task));
            const cursor = Math.max(
              0,
              Math.trunc(numberValue(body.cursor) ?? 0),
            );
          const limit = Math.min(
            500,
            Math.max(1, Math.trunc(numberValue(body.limit) ?? 100)),
          );
          const tasks = orderedTasks.slice(cursor, cursor + limit);
          const nextCursor = cursor + tasks.length;
          sendJson(res, 200, {
            ok: true,
            contractVersion: OPERON_BRIDGE_CONTRACT_VERSION,
            source: "operon-live",
            stale: false,
            generation: snapshot.generation,
            settingsSignature: snapshot.settingsSignature,
            total: orderedTasks.length,
            count: tasks.length,
            cursor: String(cursor),
            ...(nextCursor < orderedTasks.length
              ? { nextCursor: String(nextCursor) }
              : {}),
            hasMore: nextCursor < orderedTasks.length,
            tasks,
            limitations: this.limitations(runtime, true),
          });
        } catch (error) {
          sendJson(res, 400, errorPayload(error, "filter_query_error"));
        }
      });

    api.addRoute(`${REST_PREFIX}/tasks`).post(async (req: any, res: any) => {
      let body = this.bodyRecord(req);
      const failureScope: MutationFailureScope = {};
      try {
        const snapshot = genericRestMutationBodySnapshot(body);
        if ("error" in snapshot) {
          sendJson(
            res,
            400,
            errorPayload(new Error(snapshot.error), "validation_error"),
          );
          return;
        }
        body = snapshot.body;
        const boundaryError = restDateScheduledBoundaryError("create", body);
        if (boundaryError) {
          sendJson(
            res,
            400,
            errorPayload(new Error(boundaryError), "validation_error"),
          );
          return;
        }
        const result = await this.executeCreateMutation(body, failureScope);
        await this.sendDurableMutationResponse(res, result);
      } catch (error) {
        await this.sendMutationFailure(
          res,
          body,
          error,
          "mutation_unavailable",
          failureScope,
        );
      }
    });

    api
      .addRoute(`${REST_PREFIX}/tasks/periodic`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const result = await this.executePeriodicCreateMutation(
            body,
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/adopt`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const result = await this.executeAdoptMutation(body, failureScope);
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api.addRoute(`${REST_PREFIX}/tasks/:operonId/pinned`).post(async (req: any, res: any) => {
      const body = this.bodyRecord(req);
      const failureScope: MutationFailureScope = {};
      try {
        const operonId = decodeURIComponent(
          String(req?.params?.operonId ?? ""),
        ).trim();
        const result = await this.executeExistingMutation(
          "pinned", operonId, body, { pinned: body.pinned },
          async () => { throw new Error("Developer API V1 required."); },
          failureScope,
        );
        await this.sendDurableMutationResponse(res, result);
      } catch (error) {
        await this.sendMutationFailure(res, body, error, "mutation_unavailable", failureScope);
      }
    });

    api.addRoute(`${REST_PREFIX}/tasks/update-batch`).post(async (req: any, res: any) => {
      let body = this.bodyRecord(req);
      const failureScope: MutationFailureScope = {};
      try {
        const snapshot = genericRestMutationBodySnapshot(body);
        if ("error" in snapshot) {
          sendJson(res, 400, errorPayload(new Error(snapshot.error), "validation_error"));
          return;
        }
        body = snapshot.body;
        const requested = { items: body.items };
        const invalid = mutationPathValidationError("update-batch", requested);
        if (invalid) {
          sendJson(res, 400, errorPayload(new Error(invalid), "validation_error"));
          return;
        }
        const first = (body.items as Array<Record<string, unknown>>)[0]!;
        // Keep the existing single-task receipt fields on the first item;
        // every batch target gets its own revision gate and afterTasks read-back.
        const result = await this.executeExistingMutation(
          "update-batch", String(first.operonId),
          { ...body, expectedRevision: first.expectedRevision }, requested,
          async () => { throw new Error("Developer API V1 required."); },
          failureScope,
        );
        await this.sendDurableMutationResponse(res, result);
      } catch (error) {
        await this.sendMutationFailure(res, body, error, "mutation_unavailable", failureScope);
      }
    });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId/update`)
      .post(async (req: any, res: any) => {
        let body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const snapshot = genericRestMutationBodySnapshot(body);
          if ("error" in snapshot) {
            sendJson(
              res,
              400,
              errorPayload(new Error(snapshot.error), "validation_error"),
            );
            return;
          }
          body = snapshot.body;
            const boundaryError = restDateScheduledBoundaryError(
              "update",
              body,
            );
          if (boundaryError) {
            sendJson(
              res,
              400,
              errorPayload(new Error(boundaryError), "validation_error"),
            );
            return;
          }
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          const requested =
            body.patch &&
            typeof body.patch === "object" &&
            !Array.isArray(body.patch)
              ? (body.patch as Record<string, unknown>)
              : {};
          const result = await this.executeExistingMutation(
            "update",
            operonId,
            body,
            requested,
            (operonApi) => operonApi.updateTask(operonId, requested),
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId/periodic-update`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          const result = await this.executePeriodicUpdateMutation(
            operonId,
            body,
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId/transition`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          const requested = {
            ...(String(body.status ?? "").trim()
              ? { status: String(body.status).trim() }
              : {}),
            ...(String(body.statusId ?? "").trim()
              ? { statusId: String(body.statusId).trim() }
              : {}),
          };
          const result = await this.executeExistingMutation(
            "transition",
            operonId,
            body,
            requested,
            (operonApi) => operonApi.transitionTask(operonId, requested),
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId/relationships`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          const requested =
            body.relationships &&
            typeof body.relationships === "object" &&
            !Array.isArray(body.relationships)
              ? (body.relationships as Record<string, unknown>)
              : {};
          const result = await this.executeExistingMutation(
            "relationships",
            operonId,
            body,
            requested,
            async () => {
              throw new Error(
                "Relationship mutation requires Operon Developer API V1.",
              );
            },
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId/recurrence`)
      .post(async (req: any, res: any) => {
        let body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const snapshot = genericRestMutationBodySnapshot(body);
          if ("error" in snapshot) {
            sendJson(
              res,
              400,
              errorPayload(new Error(snapshot.error), "validation_error"),
            );
            return;
          }
          body = snapshot.body;
          const boundaryError = restDateScheduledBoundaryError(
            "recurrence",
            body,
          );
          if (boundaryError) {
            sendJson(
              res,
              400,
              errorPayload(new Error(boundaryError), "validation_error"),
            );
            return;
          }
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          const requested = {
            scope: body.scope,
            changes: body.changes,
          };
          const result = await this.executeExistingMutation(
            "recurrence",
            operonId,
            body,
            requested,
            async () => {
              throw new Error(
                "Recurrence mutation requires Operon Developer API V1.",
              );
            },
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId/convert`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          const requested = {
            target: String(body.target ?? "").trim(),
            ...(body.fileTemplateId
              ? { fileTemplateId: String(body.fileTemplateId) }
              : {}),
              ...(body.targetPath
                ? { targetPath: String(body.targetPath) }
                : {}),
            ...(body.targetFolder
              ? { targetFolder: String(body.targetFolder) }
              : {}),
          };
          const result = await this.executeExistingMutation(
            "convert",
            operonId,
            body,
            requested,
            (operonApi) => operonApi.convertTask(operonId, requested),
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

    api
      .addRoute(`${REST_PREFIX}/tasks/:operonId/relocate`)
      .post(async (req: any, res: any) => {
        const body = this.bodyRecord(req);
        const failureScope: MutationFailureScope = {};
        try {
          const operonId = decodeURIComponent(
            String(req?.params?.operonId ?? ""),
          ).trim();
          const requested = {
            targetPath: body.targetPath,
          };
          const result = await this.executeExistingMutation(
            "relocate",
            operonId,
            body,
            requested,
            (operonApi) => operonApi.relocateTask(operonId, requested),
            failureScope,
          );
          await this.sendDurableMutationResponse(res, result);
        } catch (error) {
          await this.sendMutationFailure(
            res,
            body,
            error,
            "mutation_unavailable",
            failureScope,
          );
        }
      });

      api
        .addRoute(`${REST_PREFIX}/validate`)
        .get(async (req: any, res: any) => {
      try {
        sendJson(
          res,
          200,
          await this.validationPayload(
            boolValue(readQueryValue(req, "includeProperties")),
          ),
        );
      } catch (error) {
        sendJson(res, 503, errorPayload(error, "operon_unavailable"));
      }
    });

    const cleanup = () => api.unregister?.();
    console.info(
      `[${EXTENSION_ID}] REST contract v${OPERON_BRIDGE_CONTRACT_VERSION} mounted at ${REST_PREFIX}.`,
    );
console.info("[" + this.manifest.id + "] optional OpenAPI: " + documentation.publish());
          return cleanup;
    } catch {
      const rollback = () => api.unregister?.();
      try {
        rollback();
      } catch {
        throw new RestExtensionPartialMountError(rollback);
      }
      throw new Error("Local REST API route registration failed.");
    }
  }
}
