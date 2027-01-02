import axios, { type AxiosInstance } from "axios";
import { mkdirSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { logger, requestContextService } from "../../utils/index.js";
import { parseToolInput } from "../../utils/internal/toolInputValidation.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { applyWalSizeLimit } from "../sqliteWal.js";
import { obsidianAnswerReason, obsidianConnectionReason } from "../obsidianConnectionRefusals.js";
import { PUBLIC_OPERON_BRIDGE_REFUSAL_CODES } from "./refusalCodes.js";
import { checkWorkflowFilters } from "./workflowFilters.js";
import {
  OPERON_CONTRACT_VERSION,
  OPERON_PUBLIC_INPUT_MESSAGES,
  OPERON_LEGACY_SNAPSHOT_SCHEMA_VERSION,
  OPERON_SNAPSHOT_SCHEMA_VERSION,
  OperonBridgePageSchema,
  OperonBridgeTaskReadSchema,
  OperonConfigurationSchema,
  OperonQuerySchema,
  OperonStatusSchema,
  OperonRecoveryStatusSchema,
  OperonTaskSchema,
  OperonValidationSchema,
  queryOperonSnapshot,
  stripOperonTaskProperties,
  OperonCapabilitiesSchema,
  OperonAdoptTaskSchema,
  OperonCreatePeriodicTaskSchema,
  OperonUpdatePeriodicSchedulingSchema,
  OperonConvertTaskSchema,
  OperonCreateTaskSchema,
  OperonFilterQuerySchema,
  OperonTaskFinderSchema,
  OperonResolveTaskSchema,
  OperonRelationshipsSchema,
  OperonContextSchema,
  OperonNativeReadEnvelopeSchema,
  OperonRelocateTaskSchema,
  OperonRecoverMutationSchema,
  OperonPendingRecoveriesSchema,
  OperonPendingRecoveriesInputSchema,
  OperonMutationResultSchema,
  OperonTransitionTaskSchema,
  OperonUpdateTaskSchema,
  OperonUpdateTasksSchema,
  OperonSetPinnedSchema,
  OperonSetRelationshipsSchema,
  OperonUpdateRecurrenceSchema,
  isCanonicalOperonVaultRelativePath,
  resolveOperonPriorityStableId,
  resolveOperonWorkflowStatus,
  resolveOperonTransitionIntent,
  type OperonBridgePage,
  type OperonConfiguration,
  type OperonQuery,
  type OperonSnapshotEnvelope,
  type OperonStatus,
  type OperonRecoveryStatus,
  type OperonTask,
  type OperonTaskPage,
  type OperonValidation,
  type OperonAdoptTask,
  type OperonCreatePeriodicTask,
  type OperonUpdatePeriodicScheduling,
  type OperonSetRelationships,
  type OperonUpdateRecurrence,
  type OperonConvertTask,
  type OperonCreateTask,
  type OperonFilterQuery,
  type OperonTaskFinder,
  type OperonResolveTask,
  type OperonRelationships,
  type OperonContext,
  type OperonRelocateTask,
  type OperonPendingRecoveriesInput,
  type OperonRecoverMutation,
  type OperonMutationResult,
  type OperonTransitionTask,
  type OperonUpdateTask,
} from "./contract.js";
import type { z } from "zod/v3";
import { deniedFolders } from "../deniedFolders.js";
import { assertOperonMutationOpen, visibleOperonConfiguration, visibleOperonTasks } from "./deniedTasks.js";

function parseOperonInput<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  return parseToolInput(schema, input, OPERON_PUBLIC_INPUT_MESSAGES);
}

const BRIDGE_PREFIX = "/extensions/optimike-operon-bridge/v1";
const PAGE_SIZE = 500;
const MAX_PAGES = 10_000;
const PRE_DISPATCH_MUTATION_CODES = new Set([
  "task_workflow_capability_unavailable",
  "operon_index_not_settled",
  "operon_mutation_capability_unavailable",
  "capability_pending_approval",
  "mutation_unavailable",
  "recovery_unavailable",
  "task_workflow_recovery_unavailable",
]);
const canonicalVaultRelativePathOrNull = (value: string): string | null => {
  return isCanonicalOperonVaultRelativePath(value) ? value : null;
};
const SNAPSHOT_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS operon_task_snapshot (
  operon_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_mtime INTEGER,
  payload_json TEXT NOT NULL,
  operon_version TEXT NOT NULL,
  bridge_version TEXT NOT NULL,
  snapshot_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operon_snapshot_path
  ON operon_task_snapshot (source_path);
CREATE INDEX IF NOT EXISTS idx_operon_snapshot_mtime
  ON operon_task_snapshot (source_mtime DESC);
CREATE TABLE IF NOT EXISTS operon_snapshot_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS operon_mutation_journal (
  operation_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  operon_id TEXT,
  action TEXT NOT NULL,
  requested_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operon_mutation_created
  ON operon_mutation_journal (created_at DESC);
`;

const CACHE_LIMITATIONS = [
  "Operon is not loaded in headless modes; cached results are a last known snapshot, not live plugin semantics.",
  "Cached results must not be used as proof that a mutation was applied.",
  "Mutation tools require the live Bridge and cannot apply or dry-run against a stale/headless snapshot.",
];

interface SnapshotRow {
  operonId: string;
  payloadJson: string;
}

interface SnapshotMeta {
  snapshotSchemaVersion: number;
  snapshotAt: number;
  generation: number | null;
  settingsSignature: string | null;
  operonVersion: string;
  bridgeVersion: string;
  contractVersion: string;
  status: OperonStatus | null;
  validation: OperonValidation | null;
  configuration: OperonConfiguration | null;
}

type OperonCapabilities = z.infer<typeof OperonCapabilitiesSchema>;
type OperonMutationAction =
  | "adopt"
  | "periodic-create"
  | "periodic-update"
  | "create"
  | "update"
  | "update-batch"
  | "pinned"
  | "transition"
  | "relationships"
  | "recurrence"
  | "convert"
  | "relocate";

/**
 * Refresh bookkeeping shared by every OperonService of one process that reads
 * the same Bridge into the same snapshot database. A different database or
 * Bridge gets its own state, so one context never joins another's refresh.
 *
 * `appliedMutations` counts mutation receipts returned as applied. A refresh
 * "covers" every mutation counted before it fetched its first live status:
 * the Bridge only reports `applied` once the final task is indexed, so any
 * later status and page reads see it. `coveredMutations` is the highest count
 * covered by a refresh that completed; until it catches up, the persisted
 * snapshot is not reused even if its generation still matches.
 */
interface LiveSnapshotState {
  appliedMutations: number;
  coveredMutations: number;
  /**
   * Highest `appliedMutations` value for which a read already waited the
   * whole retry window without seeing it covered. Later reads waiting for the
   * same mutations answer at once instead of waiting again.
   */
  retryWindowSpentFor: number;
  inFlight: {
    covers: number;
    promise: Promise<OperonSnapshotEnvelope>;
  } | null;
}

const liveSnapshotStates = new Map<string, LiveSnapshotState>();

function liveSnapshotState(key: string): LiveSnapshotState {
  let state = liveSnapshotStates.get(key);
  if (!state) {
    state = {
      appliedMutations: 0,
      coveredMutations: 0,
      retryWindowSpentFor: 0,
      inFlight: null,
    };
    liveSnapshotStates.set(key, state);
  }
  return state;
}

/**
 * Live failures that are expected to clear on their own: the index or the
 * settings moved during a read, the index is settling, or the Bridge answers
 * 503 or marks its error retryable. An error without an HTTP answer (Bridge
 * unreachable, connection refused) is durable: reads fall back at once.
 * Duplicate ids, P0 validation, incompatibility and malformed payloads are
 * not transient.
 */
const transientLiveErrors = new WeakSet<object>();

function transient<T extends object>(error: T): T {
  transientLiveErrors.add(error);
  return error;
}

function isTransientLiveError(error: unknown): boolean {
  if (error && typeof error === "object" && transientLiveErrors.has(error)) {
    return true;
  }
  if (!axios.isAxiosError(error)) return false;
  // No HTTP answer at all (connection refused, port closed, reset, client
  // timeout): Obsidian or the Bridge is gone, not settling. Durable.
  if (!error.response) return false;
  const payload = error.response.data as
    | { error?: { retryable?: unknown } }
    | undefined;
  return error.response.status === 503 || payload?.error?.retryable === true;
}

/** Pause between attempts while a confirmed mutation is not yet readable. */
const PENDING_MUTATION_RETRY_DELAY_MS = 400;

/** Error used to stop waiting at the retry deadline or on cancellation. */
class PendingMutationWaitStopped extends Error {}

/**
 * Settles with `promise`, or rejects once `deadline` passes or `signal`
 * aborts. The abandoned promise keeps running (it may be a shared refresh)
 * and its outcome is ignored.
 */
async function beforeDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    const fail = (reason: string) =>
      reject(new PendingMutationWaitStopped(reason));
    if (signal?.aborted) return fail("request cancelled");
    timer = setTimeout(
      () => fail("retry deadline reached"),
      Math.max(0, deadline - Date.now()),
    );
    onAbort = () => fail("request cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, stop]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

async function pauseUnlessAborted(ms: number, signal?: AbortSignal) {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

const PENDING_MUTATION_LIMITATION =
  "This persisted snapshot predates an Operon mutation this server already confirmed; it does not reflect that mutation. Retry once the Operon index settles.";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function liveModeConfigured(): boolean {
  return (
    config.obsidianRuntimeMode === "live" ||
    (config.obsidianRuntimeMode === "hybrid" && Boolean(config.obsidianApiKey))
  );
}

function readOnlyCapabilities(): OperonCapabilities {
  return {
    status: true,
    configuration: true,
    list: true,
    get: true,
    query: true,
    validate: true,
    diagnostics: false,
    finder: false,
    resolve: false,
    relationships: false,
    context: false,
    timers: false,
    adopt: false,
    create: false,
    update: false,
    pinned: false,
    transition: false,
    relationshipMutation: false,
    recurrenceMutation: false,
    convert: false,
    filterQuery: false,
    relocate: false,
    recovery: false,
    periodicCreate: false,
    periodicUpdate: false,
    taskWorkflowRecovery: false,
  };
}

function safeJsonParse(value: string | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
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

interface MutationJournalEntry {
  action: string;
  operonId: string | null;
  requestedJson: string;
  result: OperonMutationResult;
}

function matchesMutationJournalOperonId(
  action: string,
  requestedOperonId: string | null,
  persistedOperonId: string | null,
): boolean {
  if (persistedOperonId === requestedOperonId) return true;
  // Older create/adopt journals replaced the null request target with the
  // resulting task id at completion. Keep those terminal replays compatible:
  // these actions have no caller-selected task identity to confuse with a
  // different task mutation.
  return (
    requestedOperonId === null &&
    persistedOperonId !== null &&
    (action === "create" || action === "adopt" || action === "periodic-create")
  );
}

export class OperonService {
  /**
   * How long a read keeps retrying transient live failures while the
   * persisted snapshot misses a mutation this server already confirmed.
   */
  static pendingMutationReadDeadlineMs = 15_000;

  private readonly dbPath = config.obsidianSharedCacheDbPath;
  private readonly liveState = liveSnapshotState(
    `${config.obsidianBaseUrl.replace(/\/$/u, "")}\n${this.dbPath}`,
  );
  private client: AxiosInstance | null = null;
  private readonly mutationInFlight = new Map<
    string,
    {
      signature: string;
      promise: Promise<OperonMutationResult>;
    }
  >();

  private requestContext(
    operation: string,
    extra: Record<string, unknown> = {},
  ) {
    return requestContextService.createRequestContext({
      operation,
      component: "OperonService",
      ...extra,
    });
  }

  private getClient(): AxiosInstance {
    if (this.client) return this.client;
    if (!config.obsidianApiKey) {
      throw new McpError(
        BaseErrorCode.CONFIGURATION_ERROR,
        "OBSIDIAN_API_KEY is required to query the live Operon Bridge.",
        this.requestContext("operonClientInit"),
      );
    }
    this.client = axios.create({
      baseURL: config.obsidianBaseUrl.replace(/\/$/u, ""),
      headers: {
        Authorization: `Bearer ${config.obsidianApiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      // Operon 3.1.1 can settle a semantic transition/project-serial graph
      // after roughly 80 seconds. Keep the MCP client alive longer than the
      // Bridge's bounded Developer API apply budget.
      timeout: 180_000,
      httpsAgent: new https.Agent({
        rejectUnauthorized: config.obsidianVerifySsl,
      }),
    });
    return this.client;
  }

  private bridgeHttpError(error: unknown, operation: string): never {
    if (!axios.isAxiosError(error) || !error.response) throw error;
    const status = error.response.status;
    const payload =
      error.response.data && typeof error.response.data === "object"
        ? (error.response.data as Record<string, unknown>)
        : null;
    const nativeError =
      payload?.error && typeof payload.error === "object"
        ? (payload.error as Record<string, unknown>)
        : null;
    const descriptor =
      status === 400 || status === 422
        ? {
            code: BaseErrorCode.VALIDATION_ERROR,
            reasonCode: "OPERON_BRIDGE_REQUEST_INVALID",
            message: "The Operon Bridge rejected the request.",
          }
        : status === 401
          ? {
              code: BaseErrorCode.UNAUTHORIZED,
              reasonCode: "OPERON_BRIDGE_UNAUTHORIZED",
              message: "Authentication with the Operon Bridge failed.",
            }
          : status === 403
            ? {
                code: BaseErrorCode.FORBIDDEN,
                reasonCode: "OPERON_BRIDGE_FORBIDDEN",
                message: "The Operon Bridge denied the requested capability.",
              }
            : status === 404
              ? {
                  code: BaseErrorCode.NOT_FOUND,
                  reasonCode: "OPERON_BRIDGE_RESOURCE_NOT_FOUND",
                  message:
                    "The requested Operon Bridge resource was not found.",
                }
              : status === 409
                ? {
                    code: BaseErrorCode.CONFLICT,
                    reasonCode: "OPERON_BRIDGE_CONFLICT",
                    message: "The Operon Bridge reported a state conflict.",
                  }
                : status === 429
                  ? {
                      code: BaseErrorCode.RATE_LIMITED,
                      reasonCode: "OPERON_BRIDGE_RATE_LIMITED",
                      message: "The Operon Bridge rate limited the request.",
                    }
                  : status >= 500
                    ? {
                        code: BaseErrorCode.SERVICE_UNAVAILABLE,
                        reasonCode: "OPERON_BRIDGE_UNAVAILABLE",
                        message:
                          "The Operon Bridge is temporarily unavailable.",
                      }
                    : {
                        code: BaseErrorCode.INTERNAL_ERROR,
                        reasonCode: "OPERON_BRIDGE_REQUEST_FAILED",
                        message:
                          "The Operon Bridge request could not be completed.",
                      };
    // A closed, content-free Bridge refusal code tells the agent what to fix
    // (#152). Anything else keeps the generic status-based reason code.
    const bridgeCode =
      typeof nativeError?.code === "string" &&
      PUBLIC_OPERON_BRIDGE_REFUSAL_CODES.has(nativeError.code)
        ? nativeError.code
        : null;
    const retryable =
      typeof payload?.retryable === "boolean" ? payload.retryable : undefined;
    throw new McpError(
      descriptor.code,
      descriptor.message,
      this.requestContext(operation, {
        httpStatus: status,
        reasonCode: bridgeCode ?? obsidianAnswerReason(error.response) ?? descriptor.reasonCode,
        hasBridgeCode: typeof nativeError?.code === "string",
        ...(retryable === undefined ? {} : { retryable }),
      }),
    );
  }

  private openDb(): DatabaseSync {
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    applyWalSizeLimit(db);
    db.exec(SNAPSHOT_TABLE_SQL);
    return db;
  }

  private readMutationJournal(
    idempotencyKey: string,
  ): MutationJournalEntry | null {
    const db = this.openDb();
    try {
      const row = db
        .prepare(
          `SELECT action, operon_id as operonId, requested_json as requestedJson,
                result_json as resultJson
         FROM operon_mutation_journal WHERE idempotency_key = ?`,
        )
        .get(idempotencyKey) as
        | {
            action?: string;
            operonId?: string | null;
            requestedJson?: string;
            resultJson?: string;
          }
        | undefined;
      if (!row?.resultJson) return null;
      const parsed = OperonMutationResultSchema.safeParse(
        JSON.parse(row.resultJson),
      );
      if (!parsed.success || !row.action || !row.requestedJson) return null;
      return {
        action: row.action,
        operonId: row.operonId ?? null,
        requestedJson: row.requestedJson,
        result: { ...parsed.data, replayed: true },
      };
    } finally {
      db.close();
    }
  }

  private reserveMutationJournal(
    action: string,
    operonId: string | null,
    idempotencyKey: string,
    requested: unknown,
  ): MutationJournalEntry | null {
    const requestedJson = stableJson(requested);
    const now = Date.now();
    const db = this.openDb();
    try {
      const inserted = db
        .prepare(
          `INSERT OR IGNORE INTO operon_mutation_journal (
          operation_id, idempotency_key, operon_id, action, requested_json,
          result_json, status, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `pending:${idempotencyKey}`,
          idempotencyKey,
          operonId,
          action,
          requestedJson,
          "null",
          "in_progress",
          now,
          now,
        ) as { changes: number | bigint };
      if (Number(inserted.changes) === 1) return null;

      const row = db
        .prepare(
          `SELECT action, operon_id as operonId, requested_json as requestedJson,
                result_json as resultJson, status
         FROM operon_mutation_journal WHERE idempotency_key = ?`,
        )
        .get(idempotencyKey) as
        | {
            action?: string;
            operonId?: string | null;
            requestedJson?: string;
            resultJson?: string;
            status?: string;
          }
        | undefined;
      if (
        !row ||
        row.action !== action ||
        !matchesMutationJournalOperonId(
          action,
          operonId,
          row.operonId ?? null,
        ) ||
        row.requestedJson !== requestedJson
      ) {
        // Most often the dry-run key reused for the apply: the dry-run is a
        // separate request with its own journal entry. Say so publicly
        // (closed reason code, #152) instead of a generic conflict.
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Idempotency key was already reserved for a different Operon mutation request.",
          this.requestContext(`operon_${action}`, {
            operonId,
            idempotencyKey,
            reasonCode: "idempotency_key_reused",
            retryable: false,
          }),
        );
      }
      const parsedResult = safeJsonParse(row.resultJson);
      const parsed = OperonMutationResultSchema.safeParse(parsedResult);
      if (row.status !== "in_progress" && parsed.success) {
        return {
          action,
          operonId: row.operonId ?? null,
          requestedJson,
          result: { ...parsed.data, replayed: true },
        };
      }
      throw new McpError(
        BaseErrorCode.CONFLICT,
        "A previous Operon mutation attempt with this idempotency key has an uncertain outcome; inspect the live task before choosing a new key.",
        this.requestContext(`operon_${action}`, {
          operonId,
          idempotencyKey,
          reasonCode: "operon_mutation_outcome_uncertain",
          retryable: false,
          mutationMayHaveApplied: true,
        }),
      );
    } finally {
      db.close();
    }
  }

  private releasePreDispatchMutationReservation(
    action: string,
    operonId: string | null,
    idempotencyKey: string,
    requested: unknown,
  ): boolean {
    const db = this.openDb();
    try {
      const deleted = db
        .prepare(
          `DELETE FROM operon_mutation_journal
           WHERE idempotency_key = ? AND operon_id IS ?
             AND action = ? AND requested_json = ?
             AND operation_id = ? AND status = 'in_progress'
             AND result_json = 'null'`,
        )
        .run(
          idempotencyKey,
          operonId,
          action,
          stableJson(requested),
          `pending:${idempotencyKey}`,
        ) as { changes: number | bigint };
      return Number(deleted.changes) === 1;
    } finally {
      db.close();
    }
  }

  /**
   * The sole proof that an HTTP 503 happened before native dispatch. Keep this
   * stricter than the general mutation-result schema: a stale/misrouted 503
   * must never delete an MCP in-progress journal row.
   */
  private preDispatchReasonFromReceipt(
    receipt: unknown,
    idempotencyKey: string,
  ): string | null {
    const parsed = OperonMutationResultSchema.safeParse(receipt);
    if (!parsed.success || parsed.data.ok !== false) return null;
    const result = parsed.data;
    if (
      result.status !== "not-ready" ||
      result.idempotencyKey !== idempotencyKey ||
      result.retryable !== true ||
      result.mutationMayHaveApplied !== false ||
      !PRE_DISPATCH_MUTATION_CODES.has(result.error.code) ||
      result.recoveryRef !== undefined ||
      result.recoveryRequired !== undefined ||
      result.planDigest !== undefined
    ) {
      return null;
    }
    return result.error.code;
  }

  private claimsPreDispatch(receipt: unknown): boolean {
    return Boolean(
      receipt &&
        typeof receipt === "object" &&
        !Array.isArray(receipt) &&
        (receipt as Record<string, unknown>).mutationMayHaveApplied === false,
    );
  }

  private preDispatchUnavailableMessage(reason: string): string {
    return reason === "capability_pending_approval"
      ? "Pin capability approval is pending in Operon settings; approve the Bridge pin capabilities, then retry the same idempotency key."
      : reason === "task_workflow_capability_unavailable"
      ? "The exact Operon task-workflow grant is pending; retry the same idempotency key."
      : reason === "operon_index_not_settled"
        ? "The Operon live index is not settled yet; retry the same idempotency key."
        : reason === "operon_mutation_capability_unavailable"
          ? "The required Operon mutation capability is unavailable; retry the same idempotency key."
          : "The Operon mutation was unavailable before native dispatch; retry the same idempotency key.";
  }

  private writeMutationJournal(
    action: string,
    operonId: string | null,
    requested: unknown,
    result: OperonMutationResult,
  ): void {
    const now = Date.now();
    const db = this.openDb();
    try {
      const updated = db
        .prepare(
          `UPDATE operon_mutation_journal
         SET operation_id = ?, result_json = ?, status = ?, completed_at = ?
         WHERE idempotency_key = ? AND operon_id IS ?
           AND action = ? AND requested_json = ?
           AND operation_id = ? AND status = 'in_progress'
           AND result_json = 'null'`,
        )
        .run(
          result.operationId,
          JSON.stringify(result),
          result.status,
          now,
          result.idempotencyKey,
          operonId,
          action,
          stableJson(requested),
          `pending:${result.idempotencyKey}`,
        ) as { changes: number | bigint };
      if (Number(updated.changes) !== 1) {
        // A dry-run ("planned") proves nothing was applied: only the key is
        // contested. Any other receipt may follow an applied mutation.
        const provenUnapplied = result.status === "planned";
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Operon mutation journal reservation was lost before completion.",
          this.requestContext(`operon_${action}`, {
            operonId,
            idempotencyKey: result.idempotencyKey,
            reasonCode: provenUnapplied
              ? "idempotency_key_reused"
              : "operon_mutation_outcome_uncertain",
            retryable: false,
            mutationMayHaveApplied: !provenUnapplied,
          }),
        );
      }
    } finally {
      db.close();
    }
  }

  private async executeMutation(
    action: OperonMutationAction,
    operonId: string | null,
    idempotencyKey: string,
    dryRun: boolean,
    path: string,
    payload: Record<string, unknown>,
  ): Promise<OperonMutationResult> {
    const requestedJson = stableJson(payload);
    const signature = stableJson({ action, operonId, payload });
    const existing = this.readMutationJournal(idempotencyKey);
    if (existing) {
      if (
        existing.action !== action ||
        !matchesMutationJournalOperonId(action, operonId, existing.operonId) ||
        existing.requestedJson !== requestedJson
      ) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Idempotency key was already used for a different Operon mutation request.",
          this.requestContext(`operon_${action}`, {
            operonId,
            idempotencyKey,
            reasonCode: "idempotency_key_reused",
            retryable: false,
          }),
        );
      }
      return existing.result;
    }
    const inFlight = this.mutationInFlight.get(idempotencyKey);
    if (inFlight) {
      if (inFlight.signature !== signature) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Idempotency key is currently executing a different Operon mutation request.",
          this.requestContext(`operon_${action}`, {
            operonId,
            idempotencyKey,
            reasonCode: "idempotency_key_reused",
            retryable: false,
          }),
        );
      }
      return inFlight.promise;
    }
    const promise = this.performMutation(
      action,
      operonId,
      idempotencyKey,
      dryRun,
      path,
      payload,
    );
    this.mutationInFlight.set(idempotencyKey, { signature, promise });
    try {
      return await promise;
    } finally {
      if (this.mutationInFlight.get(idempotencyKey)?.promise === promise) {
        this.mutationInFlight.delete(idempotencyKey);
      }
    }
  }

  private mutationOutcomeMismatch(
    action: OperonMutationAction,
    payload: Record<string, unknown>,
    after: OperonTask,
    priorities: OperonConfiguration["configuration"]["priorities"]["items"],
    workflow: OperonConfiguration["configuration"]["workflow"],
  ): string | null {
    const requested =
      action === "adopt"
        ? payload.adoption
        : action === "periodic-create"
          ? payload.periodic
          : action === "periodic-update"
            ? payload.patch
            : action === "create"
              ? payload.task
              : action === "update"
                ? payload.patch
                : payload;
    const request =
      requested && typeof requested === "object" && !Array.isArray(requested)
        ? (requested as Record<string, unknown>)
        : {};
    if (action === "adopt") {
      if (
        typeof request.targetPath !== "string" ||
        after.path !== request.targetPath
      )
        return "Adopted task path does not match targetPath.";
      if (typeof request.line !== "number" || after.line !== request.line)
        return "Adopted task line does not match the requested line.";
    }
    if (action === "create" || action === "periodic-create") {
      if (
        typeof request.description === "string" &&
        after.description !== request.description.trim()
      )
        return "Created task description does not match the request.";
      if (
        action === "create" &&
        (request.source === "inline" || request.source === "file") &&
        after.source !== request.source
      )
        return "Created task source does not match the request.";
    }
    if (
      action === "update" ||
      action === "create" ||
      action === "periodic-create"
    ) {
      if (
        typeof request.description === "string" &&
        after.description !== request.description.trim()
      )
        return "Task description does not match the request.";
      if (Array.isArray(request.tags)) {
        const expectedTags = request.tags
          .map(String)
          .map((tag) => tag.replace(/^#/u, "").trim())
          .filter(Boolean)
          .sort();
        if (stableJson([...after.tags].sort()) !== stableJson(expectedTags))
          return "Task tags do not match the request.";
      }
      const fields =
        request.fields &&
        typeof request.fields === "object" &&
        !Array.isArray(request.fields)
          ? (request.fields as Record<string, unknown>)
          : {};
      for (const [key, value] of Object.entries(fields)) {
        if (key === "status") continue;
        if (Array.isArray(value)) {
          if (
            !Array.isArray(after.fields[key]) ||
            stableJson(after.fields[key]) !== stableJson(value)
          ) {
            return `Managed list field '${key}' does not match the request in value or order.`;
          }
          continue;
        }
        const expectedValue =
          key === "priority"
            ? (resolveOperonPriorityStableId(value, priorities) ??
              String(value).trim())
            : String(value);
        if (after.fields[key] !== expectedValue)
          return `Managed field '${key}' does not match the request.`;
      }
      const properties =
        request.properties &&
        typeof request.properties === "object" &&
        !Array.isArray(request.properties)
          ? (request.properties as Record<string, unknown>)
          : {};
      for (const [key, value] of Object.entries(properties)) {
        if (stableJson(after.properties?.[key]) !== stableJson(value))
          return `Unmanaged property '${key}' does not match the request.`;
      }
    }
    if (
      action === "transition" ||
      action === "create" ||
      action === "periodic-create"
    ) {
      if (typeof request.status === "string") {
        const requestedStatus = resolveOperonWorkflowStatus(
          request.status,
          workflow,
        );
        const statusMatches = requestedStatus
          ? after.status === requestedStatus.value ||
            after.status ===
              `${requestedStatus.pipeline}.${requestedStatus.label}` ||
            after.statusId === requestedStatus.id ||
            after.statusLabel === requestedStatus.label
          : after.status === request.status.trim();
        if (!statusMatches) return "Task status does not match the request.";
      }
      if (
        typeof request.statusId === "string" &&
        after.statusId !== request.statusId.trim()
      )
        return "Task status id does not match the request.";
    }
    if (action === "periodic-update") {
      const requestedFields =
        request.fields &&
        typeof request.fields === "object" &&
        !Array.isArray(request.fields)
          ? (request.fields as Record<string, unknown>)
          : {};
      const scheduled = requestedFields.dateScheduled;
      if (
        (scheduled === null || typeof scheduled === "string") &&
        after.dates.scheduled !== scheduled
      ) {
        return "Periodic task scheduled date does not match the request.";
      }
    }
    if (action === "relationships") {
      const relationships = payload.relationships;
      const expected =
        relationships &&
        typeof relationships === "object" &&
        !Array.isArray(relationships)
          ? (relationships as Record<string, unknown>)
          : {};
      if (Object.prototype.hasOwnProperty.call(expected, "parentTask")) {
        const expectedParent =
          expected.parentTask === null
            ? null
            : String(expected.parentTask).trim();
        if (after.parentTask !== expectedParent)
          return "Task parent relationship does not match the request.";
      }
      for (const field of ["blocking", "blockedBy"] as const) {
        if (!Object.prototype.hasOwnProperty.call(expected, field)) continue;
        const targets = Array.isArray(expected[field])
          ? expected[field].map(String).sort()
          : [];
        if (stableJson([...after[field]].sort()) !== stableJson(targets)) {
          return `Task ${field} relationships do not match the request.`;
        }
      }
    }
    if (action === "recurrence") {
      const changes = payload.changes;
      const requestedChanges =
        changes && typeof changes === "object" && !Array.isArray(changes)
          ? (changes as Record<string, unknown>)
          : {};
      for (const [field, value] of Object.entries(requestedChanges)) {
        if (field === "repeat" || field === "datetimeRepeatEnd") continue;
        if (value === null) {
          if (after.fields[field] !== undefined && after.fields[field] !== "")
            return `Recurrence field '${field}' was not cleared.`;
        } else if (after.fields[field] !== String(value)) {
          return `Recurrence field '${field}' does not match the request.`;
        }
      }
      if (Object.prototype.hasOwnProperty.call(requestedChanges, "repeat")) {
        const repeat = requestedChanges.repeat;
        if (
          repeat === null &&
          (after.recurrence?.repeating === true ||
            after.recurrence?.seriesId != null ||
            after.recurrence?.occurrenceDate != null)
        ) {
          return "The official recurrence state was not cleared.";
        }
        if (
          typeof repeat === "string" &&
          (!after.recurrence?.repeating ||
            !/^rs[a-z0-9]{5}$/u.test(after.recurrence.seriesId ?? ""))
        ) {
          return "The official recurrence state is not active.";
        }
      }
    }
    if (action === "convert") {
      if (
        (request.target === "inline" || request.target === "file") &&
        after.source !== request.target
      )
        return "Converted task source does not match the request.";
      if (
        request.target === "inline" &&
        typeof request.targetPath === "string" &&
        after.path !== request.targetPath
      )
        return "Converted task path does not match targetPath.";
    }
    if (
      action === "relocate" &&
      (after.source !== "inline" ||
        typeof request.targetPath !== "string" ||
        after.path !== request.targetPath)
    ) {
      return "Relocated task was not found at targetPath.";
    }
    return null;
  }

  private async performMutation(
    action: OperonMutationAction,
    operonId: string | null,
    idempotencyKey: string,
    dryRun: boolean,
    path: string,
    payload: Record<string, unknown>,
  ): Promise<OperonMutationResult> {
    if (!liveModeConfigured()) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Operon mutations require the live Obsidian Desktop Bridge.",
        this.requestContext(`operon_${action}`, {
          operonId,
          reasonCode: "operon_filesystem_desktop_required",
          retryable: false,
        }),
      );
    }
    if (!dryRun && !config.operonMutationsEnabled) {
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Operon apply is disabled. Set OPERON_MUTATIONS_ENABLED=true after validating the live Bridge.",
        this.requestContext(`operon_${action}`, { operonId, reasonCode: "mcp_operon_mutations_disabled" }),
      );
    }
    const status = await this.fetchLiveStatus();
    const capability =
      action === "update-batch" ? "update" : action === "relationships"
        ? "relationshipMutation"
        : action === "recurrence"
          ? "recurrenceMutation"
          : action === "periodic-create"
            ? "periodicCreate"
            : action === "periodic-update"
              ? "periodicUpdate"
              : action;
    const taskWorkflowAction =
      action === "adopt" ||
      action === "pinned" ||
      action === "periodic-create" ||
      action === "periodic-update";
    if (
      !status.capabilities[capability] &&
      (!taskWorkflowAction || status.bridge.mutationsEnabled !== true)
    ) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        `Operon Bridge capability is unavailable: ${action}.`,
        this.requestContext(`operon_${action}`, {
          operonId,
          reasonCode: "operon_bridge_capability_unavailable",
          capabilities: status.capabilities,
        }),
      );
    }
    await this.assertMutationPathScope(action, operonId, payload, dryRun);
    const operation =
      action === "pinned" ? "operon_set_pinned" : action === "update-batch" ? "operon_update_tasks" : action === "relationships"
        ? "operon_set_relationships"
        : action === "recurrence"
          ? "operon_update_recurrence"
          : action === "periodic-create"
            ? "operon_create_periodic_task"
            : action === "periodic-update"
              ? "operon_update_periodic_scheduling"
              : (`operon_${action}_task` as const);
    const mutationData =
      action === "create"
        ? payload.task
        : action === "periodic-create"
          ? payload.periodic
          : action === "periodic-update"
            ? payload.patch
            : action === "update"
              ? payload.patch
              : null;
    const mutationRecord =
      mutationData &&
      typeof mutationData === "object" &&
      !Array.isArray(mutationData)
        ? (mutationData as Record<string, unknown>)
        : {};
    const frontmatterKeys = [
      ...(action === "update-batch"
        ? (
            payload.items as Array<{
              patch: { fields?: Record<string, unknown> };
            }>
          ).flatMap((item) => Object.keys(item.patch.fields ?? {}))
        : []),
      ...Object.keys(
        mutationRecord.fields && typeof mutationRecord.fields === "object"
          ? mutationRecord.fields
          : {},
      ),
      ...Object.keys(
        mutationRecord.properties &&
          typeof mutationRecord.properties === "object"
          ? mutationRecord.properties
          : {},
      ),
    ];
    assertWriteAllowed({
      operation,
      action: dryRun ? "dry_run" : "apply",
      target: operonId ?? "new-task",
      destructive: (action === "convert" || action === "recurrence") && !dryRun,
      allowInReadonly: dryRun,
      allowInGuarded:
        dryRun ||
        (action !== "recurrence" &&
          (action !== "periodic-create" ||
            config.operonMutationAllowedPathPrefixes.length === 0) &&
          (action !== "convert" ||
            config.operonMutationAllowedPathPrefixes.length > 0)),
      frontmatterKeys,
      context: this.requestContext(operation, { operonId, idempotencyKey }),
    });
    const reservedResult = this.reserveMutationJournal(
      action,
      operonId,
      idempotencyKey,
      payload,
    );
    if (reservedResult) return reservedResult.result;
    const applyStartedAt = Date.now();
    const response = await this.getClient().post(path, payload, {
      validateStatus: () => true,
    });
    // Timing evidence for the slow-Operon diagnosis (docs/audit-followups-20261027.md, section 6):
    // the native apply and the post-apply snapshot refresh are logged apart.
    logger.info("Operon native apply returned.", {
      ...this.requestContext(operation, { operonId }),
      durationMs: Date.now() - applyStartedAt,
      httpStatus: response.status,
    });
    const preDispatchReason =
      response.status === 503
        ? this.preDispatchReasonFromReceipt(response.data, idempotencyKey)
        : null;
    if (preDispatchReason) {
      const released = this.releasePreDispatchMutationReservation(
        action,
        operonId,
        idempotencyKey,
        payload,
      );
      if (!released) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "The pre-dispatch Operon reservation could not be released safely; inspect the journal before retrying.",
          this.requestContext(operation, { operonId, idempotencyKey }),
        );
      }
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        this.preDispatchUnavailableMessage(preDispatchReason),
        this.requestContext(operation, {
          operonId,
          idempotencyKey,
          responseStatus: response.status,
          preDispatch: true,
          preDispatchReason,
          ...(preDispatchReason === "capability_pending_approval"
            ? { reasonCode: preDispatchReason, retryable: true }
            : {}),
          hasBridgeCode: true,
          mutationMayHaveApplied: false,
        }),
      );
    }
    if (response.status === 503 && this.claimsPreDispatch(response.data)) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Invalid pre-dispatch Operon mutation receipt.",
        this.requestContext(operation, {
          operonId,
          responseStatus: response.status,
          responseShapeValid: false,
          preDispatchClaimed: true,
        }),
      );
    }
    const parsed = OperonMutationResultSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        `Invalid Operon mutation response (${response.status}).`,
        this.requestContext(operation, {
          operonId,
          reasonCode: obsidianAnswerReason(response),
          responseStatus: response.status,
          responseShapeValid: false,
          issueCount: parsed.error.issues.length,
        }),
      );
    }
    const result = parsed.data;
    if (result.idempotencyKey !== idempotencyKey) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Operon Bridge mutation receipt did not match the requested idempotency key.",
        this.requestContext(operation, {
          operonId,
          responseStatus: response.status,
          responseShapeValid: true,
          correlationMatched: false,
        }),
      );
    }
    if (result.status === "applied") {
      if (!result.after) {
        throw new McpError(
          BaseErrorCode.PARSING_ERROR,
          "Operon Bridge reported an applied mutation without a final indexed task.",
          this.requestContext(operation, {
            operonId,
            operationId: result.operationId,
          }),
        );
      }
      if (operonId !== null && result.after.operonId !== operonId) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Operon mutation outcome could not be proven: Final task identity does not match the request.",
          this.requestContext(operation, {
            operonId,
            operationId: result.operationId,
            reasonCode: "operon_mutation_outcome_uncertain",
            retryable: false,
            mutationMayHaveApplied: true,
          }),
        );
      }
      if (action === "update-batch") {
        const items = payload.items as Array<{
          operonId: string;
          patch: Record<string, unknown>;
        }>;
        const tasks = result.afterTasks;
        const configuration = await this.fetchLiveConfiguration();
        if (
          !tasks ||
          tasks.length !== items.length ||
          new Set(tasks.map((task) => task.operonId)).size !== items.length ||
          items.some((item) => {
            const task = tasks.find((task) => task.operonId === item.operonId);
            return (
              !task ||
              this.mutationOutcomeMismatch(
                "update",
                { patch: item.patch },
                task,
                configuration.configuration.priorities.items,
                configuration.configuration.workflow,
              ) !== null
            );
          })
        )
          throw new McpError(
            BaseErrorCode.CONFLICT,
            "Operon batch read-back does not prove every requested target.",
            this.requestContext(operation, {
              reasonCode: "operon_mutation_outcome_uncertain",
              mutationMayHaveApplied: true,
              retryable: false,
            }),
          );
        for (const task of tasks)
          this.assertAllowedMutationPath(task.path, "batch result");
      }
      if (
        action === "pinned" &&
        (result.pinned !== payload.pinned ||
          result.nativeProof?.receipt?.mutationKind !== "task.pinned-state" ||
          result.nativeProof.postflight?.status !== "verified")
      )
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Operon pin receipt does not prove the requested pinned state.",
          this.requestContext(operation, {
            reasonCode: "operon_mutation_outcome_uncertain",
            mutationMayHaveApplied: true,
            retryable: false,
          }),
        );
      const configuration = await this.fetchLiveConfiguration();
      const mismatch = this.mutationOutcomeMismatch(
        action,
        payload,
        result.after,
        configuration.configuration.priorities.items,
        configuration.configuration.workflow,
      );
      if (mismatch) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          `Operon mutation outcome could not be proven: ${mismatch}`,
          this.requestContext(operation, {
            operonId,
            operationId: result.operationId,
            reasonCode: "operon_mutation_outcome_uncertain",
            retryable: false,
            mutationMayHaveApplied: true,
          }),
        );
      }
      this.assertAllowedMutationPath(result.after.path, `${action} result`);
    }
    this.writeMutationJournal(action, operonId, payload, result);
    if (result.status === "applied") {
      // The receipt only states what the Bridge proved (`after`, checked
      // above); it never claims the snapshot is fresh. The refresh runs in the
      // background, coalesced, and reads wait for a refresh covering this
      // mutation before they reuse the persisted snapshot.
      this.liveState.appliedMutations += 1;
      const covers = this.liveState.appliedMutations;
      const refreshStartedAt = Date.now();
      void this.refreshCovering(covers).then(
        () => {
          logger.info("Operon post-apply snapshot refresh finished.", {
            ...this.requestContext(operation, { operonId }),
            durationMs: Date.now() - refreshStartedAt,
            background: true,
          });
        },
        (error: unknown) => {
          logger.warning(
            "Operon mutation succeeded but snapshot refresh failed.",
            {
              ...this.requestContext(operation, {
                operonId,
                operationId: result.operationId,
              }),
              error: errorMessage(error),
            },
          );
        },
      );
    }
    return result;
  }

  private isAllowedMutationPath(candidate: string): boolean {
    const normalized = canonicalVaultRelativePathOrNull(candidate);
    if (!normalized) return false;
    return config.operonMutationAllowedPathPrefixes.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
    );
  }

  private assertAllowedMutationPath(candidate: string, label: string): void {
    if (!canonicalVaultRelativePathOrNull(candidate)) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        `Operon ${label} must be a canonical vault-relative path without '.' or '..': ${candidate}`,
        this.requestContext("assertOperonMutationPathScope", { candidate }),
      );
    }
    if (config.operonMutationAllowedPathPrefixes.length === 0) return;
    if (!this.isAllowedMutationPath(candidate)) {
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        `Operon ${label} is outside OPERON_MUTATION_ALLOWED_PATH_PREFIXES: ${candidate}`,
        this.requestContext("assertOperonMutationPathScope", {
          candidate,
          allowedPathPrefixes: config.operonMutationAllowedPathPrefixes,
        }),
      );
    }
  }

  private assertRecoveryPathScope(operation: string): void {
    if (config.operonMutationAllowedPathPrefixes.length === 0) return;
    throw new McpError(
      BaseErrorCode.FORBIDDEN,
      "Operon recovery is blocked while OPERON_MUTATION_ALLOWED_PATH_PREFIXES is configured because pending recovery records do not expose canonical route evidence. Recovery therefore fails closed before listing, replay, or Bridge apply. Preserve any known recoveryRef and inspect the affected task with authorized reads; do not replay the original mutation or relax the allowlist to bypass this gate.",
      this.requestContext(operation, {
        allowedPathPrefixes: config.operonMutationAllowedPathPrefixes,
        routeEvidence: "unavailable",
        reasonCode: "operon_recovery_blocked_by_path_scope",
        retryable: false,
      }),
    );
  }

  private async isConfiguredFileTaskFolderAllowed(): Promise<boolean> {
    try {
      const configuration = await this.fetchLiveConfiguration();
      const folder =
        configuration.configuration.creation.fileTasksFolder.trim();
      return folder.length > 0 && this.isAllowedMutationPath(folder);
    } catch {
      return false;
    }
  }

  /** The denied folders check needs every task and setting, as they are now. */
  private async assertMutationOpen(
    action: OperonMutationAction, operonId: string | null, payload: Record<string, unknown>,
  ): Promise<void> {
    const status = await this.fetchLiveStatus();
    const [{ tasks }, { configuration }] = await Promise.all([this.fetchAllLiveTasks(status), this.fetchLiveConfiguration()]);
    this.assertStableStatus(status, await this.fetchLiveStatus(), "denied folders check");
    assertOperonMutationOpen(action, operonId, payload, tasks, configuration);
  }

  private async assertMutationPathScope(
    action: OperonMutationAction,
    operonId: string | null,
    payload: Record<string, unknown>,
    dryRun: boolean,
  ): Promise<void> {
    if (deniedFolders().active) await this.assertMutationOpen(action, operonId, payload);
    // Daily/Weekly routing is sealed by Operon and the opaque preview does not
    // provide route evidence MCP can check against configured path prefixes.
    // Preview remains safe, but apply must fail closed before the Bridge POST.
    if (action === "periodic-create") {
      if (dryRun || config.operonMutationAllowedPathPrefixes.length === 0) {
        return;
      }
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Scoped periodic creation requires verifiable route evidence, which the Operon preview does not expose. Clear OPERON_MUTATION_ALLOWED_PATH_PREFIXES or keep this request in dry-run mode.",
        this.requestContext("assertOperonMutationPathScope", {
          action,
          allowedPathPrefixes: config.operonMutationAllowedPathPrefixes,
        }),
      );
    }
    if (config.operonMutationAllowedPathPrefixes.length === 0) return;
    if (action === "update-batch") {
      for (const item of payload.items as Array<{ operonId: string }>)
        await this.assertMutationPathScope("update", item.operonId, {}, dryRun);
      return;
    }

    if (action === "adopt") {
      const adoption = payload.adoption as Record<string, unknown> | undefined;
      if (
        typeof adoption?.targetPath === "string" &&
        adoption.targetPath.length > 0
      ) {
        this.assertAllowedMutationPath(adoption.targetPath, "adopt targetPath");
        return;
      }
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Scoped Operon adoption requires an explicit targetPath.",
        this.requestContext("assertOperonMutationPathScope", { action }),
      );
    }

    if (action === "create") {
      const task = payload.task as Record<string, unknown> | undefined;
      if (
        task?.source === "file" &&
        typeof task.targetFolder === "string" &&
        task.targetFolder.length > 0
      ) {
        this.assertAllowedMutationPath(
          task.targetFolder,
          "create targetFolder",
        );
        return;
      }
      if (
        task?.source === "inline" &&
        typeof task.targetPath === "string" &&
        task.targetPath.length > 0
      ) {
        this.assertAllowedMutationPath(task.targetPath, "create targetPath");
        return;
      }
      if (
        task?.source === "file" &&
        (await this.isConfiguredFileTaskFolderAllowed())
      ) {
        return;
      }
      {
        throw new McpError(
          BaseErrorCode.FORBIDDEN,
          "Scoped Operon mutations require an allowed configured file-task folder (or an explicit targetFolder on a legacy engine), or an allowed targetPath for inline tasks. Official Developer API V1 does not accept targetFolder.",
          this.requestContext("assertOperonMutationPathScope", { action }),
        );
      }
    }

    if (!operonId) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        `Operon ${action} requires an operonId.`,
        this.requestContext("assertOperonMutationPathScope", { action }),
      );
    }
    const response = await this.getClient().get(
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(operonId)}?includeProperties=false`,
    );
    const task = OperonTaskSchema.parse(
      (response.data as { task?: unknown }).task,
    );
    this.assertAllowedMutationPath(task.path, `${action} source`);

    if (action === "convert") {
      const target = payload.target;
      if (
        target === "file" &&
        typeof payload.targetFolder === "string" &&
        payload.targetFolder.length > 0
      ) {
        this.assertAllowedMutationPath(
          payload.targetFolder,
          "convert targetFolder",
        );
        return;
      }
      if (
        target === "file" &&
        (await this.isConfiguredFileTaskFolderAllowed())
      ) {
        return;
      }
      if (
        target === "inline" &&
        typeof payload.targetPath === "string" &&
        payload.targetPath.length > 0
      ) {
        this.assertAllowedMutationPath(
          payload.targetPath,
          "convert targetPath",
        );
        return;
      }
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Scoped Operon conversion requires targetFolder for inline-to-file or targetPath for file-to-inline.",
        this.requestContext("assertOperonMutationPathScope", {
          action,
          operonId,
          target,
        }),
      );
    }

    if (action === "relocate") {
      if (
        typeof payload.targetPath === "string" &&
        payload.targetPath.length > 0
      ) {
        this.assertAllowedMutationPath(
          payload.targetPath,
          "relocate targetPath",
        );
        return;
      }
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Scoped Operon relocation requires targetPath.",
        this.requestContext("assertOperonMutationPathScope", {
          action,
          operonId,
        }),
      );
    }
  }

  private readMeta(db: DatabaseSync): SnapshotMeta | null {
    const rows = db
      .prepare("SELECT key, value FROM operon_snapshot_meta")
      .all() as unknown as Array<{ key: string; value: string }>;
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const snapshotAt = Number(values.get("snapshot_at"));
    if (!Number.isFinite(snapshotAt) || snapshotAt <= 0) return null;
    const snapshotSchemaVersion = Number(
      values.get("snapshot_schema_version") ??
        OPERON_LEGACY_SNAPSHOT_SCHEMA_VERSION,
    );
    const generationRaw = values.get("generation");
    const generation =
      generationRaw === undefined || generationRaw === "null"
        ? null
        : Number(generationRaw);
    const parsedStatus = safeJsonParse(values.get("status_json"));
    const statusResult = parsedStatus
      ? OperonStatusSchema.safeParse(parsedStatus)
      : { success: false as const };
    const parsedValidation = safeJsonParse(values.get("validation_json"));
    const validationResult = parsedValidation
      ? OperonValidationSchema.safeParse(parsedValidation)
      : { success: false as const };
    const parsedConfiguration = safeJsonParse(values.get("configuration_json"));
    const configurationResult = parsedConfiguration
      ? OperonConfigurationSchema.safeParse(parsedConfiguration)
      : { success: false as const };
    return {
      snapshotSchemaVersion,
      snapshotAt,
      generation: Number.isFinite(generation) ? generation : null,
      settingsSignature: values.get("settings_signature") ?? null,
      operonVersion: values.get("operon_version") ?? "unknown",
      bridgeVersion: values.get("bridge_version") ?? "unknown",
      contractVersion: values.get("contract_version") ?? "unknown",
      status: statusResult.success ? statusResult.data : null,
      validation: validationResult.success ? validationResult.data : null,
      configuration: configurationResult.success
        ? configurationResult.data
        : null,
    };
  }

  private loadSnapshot(
    source: "operon-live" | "operon-cache",
  ): OperonSnapshotEnvelope | null {
    const db = this.openDb();
    try {
      const meta = this.readMeta(db);
      if (!meta) return null;
      if (meta.contractVersion !== OPERON_CONTRACT_VERSION) {
        throw new McpError(
          BaseErrorCode.PARSING_ERROR,
          `Operon snapshot contract ${meta.contractVersion} is incompatible with MCP contract ${OPERON_CONTRACT_VERSION}.`,
          this.requestContext("loadOperonSnapshot", { dbPath: this.dbPath }),
        );
      }
      if (
        meta.snapshotSchemaVersion !== OPERON_LEGACY_SNAPSHOT_SCHEMA_VERSION &&
        meta.snapshotSchemaVersion !== OPERON_SNAPSHOT_SCHEMA_VERSION
      ) {
        throw new McpError(
          BaseErrorCode.PARSING_ERROR,
          `Operon snapshot schema ${meta.snapshotSchemaVersion} is incompatible with supported schemas ${OPERON_LEGACY_SNAPSHOT_SCHEMA_VERSION} and ${OPERON_SNAPSHOT_SCHEMA_VERSION}.`,
          this.requestContext("loadOperonSnapshot", { dbPath: this.dbPath }),
        );
      }
      const rows = db
        .prepare(
          `SELECT operon_id as operonId, payload_json as payloadJson
           FROM operon_task_snapshot
           ORDER BY source_path ASC, operon_id ASC`,
        )
        .all() as unknown as SnapshotRow[];
      const tasks: OperonTask[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const parsed = OperonTaskSchema.safeParse(JSON.parse(row.payloadJson));
        if (!parsed.success) {
          throw new McpError(
            BaseErrorCode.PARSING_ERROR,
            `Invalid Operon task snapshot payload for ${row.operonId}.`,
            this.requestContext("loadOperonSnapshot", {
              operonId: row.operonId,
              issueCount: parsed.error.issues.length,
            }),
          );
        }
        if (seen.has(parsed.data.operonId)) {
          throw new McpError(
            BaseErrorCode.CONFLICT,
            `Duplicate operonId in MCP snapshot: ${parsed.data.operonId}.`,
            this.requestContext("loadOperonSnapshot", {
              operonId: parsed.data.operonId,
            }),
          );
        }
        seen.add(parsed.data.operonId);
        tasks.push(parsed.data);
      }
      const now = Date.now();
      const stale = source === "operon-cache";
      return {
        source,
        stale,
        snapshotAt: new Date(meta.snapshotAt).toISOString(),
        snapshotAgeMs: Math.max(0, now - meta.snapshotAt),
        operonVersion: meta.operonVersion,
        bridgeVersion: meta.bridgeVersion,
        contractVersion: OPERON_CONTRACT_VERSION,
        snapshotSchemaVersion: meta.snapshotSchemaVersion as 1 | 2,
        settingsSignature: meta.settingsSignature,
        generation: meta.generation,
        capabilities: stale
          ? readOnlyCapabilities()
          : (meta.status?.capabilities ?? readOnlyCapabilities()),
        limitations: stale
          ? [
              ...new Set([
                ...(meta.status?.limitations ?? []),
                ...(meta.snapshotSchemaVersion ===
                OPERON_LEGACY_SNAPSHOT_SCHEMA_VERSION
                  ? [
                      "Legacy Operon snapshot schema v1 was read through the safe v2 compatibility path; list-valued fields may remain flattened strings until a live refresh replaces the snapshot.",
                    ]
                  : []),
                ...CACHE_LIMITATIONS,
              ]),
            ]
          : (meta.status?.limitations ?? []),
        workflow: meta.configuration?.configuration.workflow ?? null,
        tasks: visibleOperonTasks(tasks),
        ...(deniedFolders().active && { indexedTaskCount: tasks.length }),
      };
    } finally {
      db.close();
    }
  }

  private writeMeta(db: DatabaseSync, key: string, value: string): void {
    db.prepare(
      `INSERT INTO operon_snapshot_meta (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value);
  }

  private saveSnapshot(
    status: OperonStatus,
    tasks: OperonTask[],
    validation: OperonValidation | null,
    configuration: OperonConfiguration,
  ): void {
    const seen = new Set<string>();
    for (const task of tasks) {
      if (seen.has(task.operonId)) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          `Live Operon Bridge returned duplicate operonId ${task.operonId}; existing snapshot was preserved.`,
          this.requestContext("saveOperonSnapshot", {
            operonId: task.operonId,
          }),
        );
      }
      seen.add(task.operonId);
    }
    if (status.index.duplicateConflictCount > 0) {
      throw new McpError(
        BaseErrorCode.CONFLICT,
        `Operon reports ${status.index.duplicateConflictCount} duplicate operonId conflict(s); snapshot refresh was refused.`,
        this.requestContext("saveOperonSnapshot", {
          duplicateConflictCount: status.index.duplicateConflictCount,
        }),
      );
    }

    const db = this.openDb();
    const snapshotAt = Date.now();
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("DELETE FROM operon_task_snapshot");
      const insert = db.prepare(
        `INSERT INTO operon_task_snapshot (
           operon_id, revision, source_path, source_mtime, payload_json,
           operon_version, bridge_version, snapshot_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const task of tasks) {
        insert.run(
          task.operonId,
          task.revision,
          task.path,
          task.sourceMtime,
          JSON.stringify(task),
          status.operon.version ?? "unknown",
          status.bridge.version,
          snapshotAt,
        );
      }
      this.writeMeta(
        db,
        "snapshot_schema_version",
        String(OPERON_SNAPSHOT_SCHEMA_VERSION),
      );
      this.writeMeta(db, "snapshot_at", String(snapshotAt));
      this.writeMeta(db, "generation", String(status.index.generation));
      this.writeMeta(db, "settings_signature", status.settingsSignature ?? "");
      this.writeMeta(db, "operon_version", status.operon.version ?? "unknown");
      this.writeMeta(db, "bridge_version", status.bridge.version);
      this.writeMeta(db, "contract_version", status.contractVersion);
      this.writeMeta(db, "status_json", JSON.stringify(status));
      if (validation)
        this.writeMeta(db, "validation_json", JSON.stringify(validation));
      this.writeMeta(db, "configuration_json", JSON.stringify(configuration));
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Keep the original failure.
      }
      throw error;
    } finally {
      db.close();
    }
  }

  private async fetchBridgeStatus(
    operation: string,
    timeoutMs?: number,
  ): Promise<OperonStatus> {
    const response = await this.getClient().get(`${BRIDGE_PREFIX}/status`, {
      timeout: timeoutMs,
    });
    const parsed = OperonStatusSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Operon Bridge /status returned an incompatible payload.",
        this.requestContext(operation, {
          issueCount: parsed.error.issues.length,
        }),
      );
    }
    return parsed.data;
  }

  private isLiveStatusUsable(status: OperonStatus): boolean {
    return (
      status.ok &&
      status.operon.compatible &&
      status.index.ready &&
      status.capabilities.list &&
      status.capabilities.query &&
      status.index.duplicateConflictCount === 0
    );
  }

  private async fetchLiveStatus(): Promise<OperonStatus> {
    const status = await this.fetchBridgeStatus("fetchLiveOperonStatus");
    if (!status.ok || !status.operon.compatible || !status.index.ready) {
      const error = new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        `Operon Bridge is not ready (present=${status.operon.present}, version=${status.operon.version ?? "unknown"}, compatible=${status.operon.compatible}).`,
        this.requestContext("fetchLiveOperonStatus"),
      );
      throw status.operon.compatible ? transient(error) : error;
    }
    if (!status.capabilities.list || !status.capabilities.query) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Operon Bridge does not expose the required read capabilities.",
        this.requestContext("fetchLiveOperonStatus", { reasonCode: "operon_bridge_capability_unavailable" }),
      );
    }
    if (status.index.duplicateConflictCount > 0) {
      throw new McpError(
        BaseErrorCode.CONFLICT,
        `Operon reports ${status.index.duplicateConflictCount} duplicate operonId conflict(s).`,
        this.requestContext("fetchLiveOperonStatus", {
          duplicateConflictCount: status.index.duplicateConflictCount,
        }),
      );
    }
    return status;
  }

  private async fetchLiveRecoveryStatus(): Promise<OperonRecoveryStatus> {
    const response = await this.getClient().get(
      `${BRIDGE_PREFIX}/recovery-status`,
    );
    const parsed = OperonRecoveryStatusSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Operon Bridge /recovery-status returned an incompatible payload.",
        this.requestContext("fetchLiveOperonRecoveryStatus", {
          issueCount: parsed.error.issues.length,
        }),
      );
    }
    const status = parsed.data;
    if (!status.operon.present || !status.operon.compatible) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        `Operon recovery is unavailable (present=${status.operon.present}, version=${status.operon.version ?? "unknown"}, compatible=${status.operon.compatible}).`,
        this.requestContext("fetchLiveOperonRecoveryStatus"),
      );
    }
    return status;
  }

  private async fetchLiveValidation(): Promise<OperonValidation> {
    const response = await this.getClient().get(`${BRIDGE_PREFIX}/validate`);
    const parsed = OperonValidationSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Operon Bridge /validate returned an incompatible payload.",
        this.requestContext("fetchLiveOperonValidation", {
          issueCount: parsed.error.issues.length,
        }),
      );
    }
    return parsed.data;
  }

  private async fetchLiveConfiguration(): Promise<OperonConfiguration> {
    const response = await this.getClient().get(
      `${BRIDGE_PREFIX}/configuration`,
    );
    const parsed = OperonConfigurationSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Operon Bridge /configuration returned an incompatible payload.",
        this.requestContext("fetchLiveOperonConfiguration", {
          issueCount: parsed.error.issues.length,
        }),
      );
    }
    return parsed.data;
  }

  private assertStableStatus(
    expected: OperonStatus,
    observed: OperonStatus,
    phase: string,
  ): void {
    const changed =
      observed.index.generation !== expected.index.generation ||
      observed.index.taskCount !== expected.index.taskCount ||
      observed.settingsSignature !== expected.settingsSignature ||
      observed.operon.version !== expected.operon.version ||
      observed.bridge.version !== expected.bridge.version;
    if (changed) {
      throw transient(
        new McpError(
          BaseErrorCode.CONFLICT,
          `Operon index or settings changed during ${phase}; retry after the index settles.`,
          this.requestContext("assertStableOperonStatus", {
            reasonCode: "operon_index_not_settled",
            retryable: true,
            phase,
            expectedGeneration: expected.index.generation,
            observedGeneration: observed.index.generation,
            expectedTaskCount: expected.index.taskCount,
            observedTaskCount: observed.index.taskCount,
            expectedSettingsSignature: expected.settingsSignature,
            observedSettingsSignature: observed.settingsSignature,
          }),
        ),
      );
    }
  }

  private async fetchAllLiveTasks(
    expectedStatus: OperonStatus,
  ): Promise<{ tasks: OperonTask[] }> {
    const tasks: OperonTask[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined = undefined;
    let expectedTotal: number | null = null;

    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      const response = (await this.getClient().post(
        `${BRIDGE_PREFIX}/tasks/query`,
        {
          cursor,
          limit: PAGE_SIZE,
          includeProperties: true,
          sort: [
            { field: "path", direction: "asc" },
            { field: "line", direction: "asc" },
          ],
        },
      )) as { data: unknown };
      const parsed = OperonBridgePageSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new McpError(
          BaseErrorCode.PARSING_ERROR,
          "Operon Bridge /tasks/query returned an incompatible payload.",
          this.requestContext("fetchAllLiveOperonTasks", {
            pageIndex,
            issueCount: parsed.error.issues.length,
          }),
        );
      }
      const page: OperonBridgePage = parsed.data;
      if (
        page.generation !== expectedStatus.index.generation ||
        page.settingsSignature !== expectedStatus.settingsSignature
      ) {
        throw transient(
          new McpError(
            BaseErrorCode.CONFLICT,
            "Operon generation or settings changed between snapshot pages.",
            this.requestContext("fetchAllLiveOperonTasks", {
              reasonCode: "operon_index_not_settled",
              retryable: true,
              pageIndex,
              expectedGeneration: expectedStatus.index.generation,
              observedGeneration: page.generation,
              expectedSettingsSignature: expectedStatus.settingsSignature,
              observedSettingsSignature: page.settingsSignature,
            }),
          ),
        );
      }
      expectedTotal ??= page.total;
      if (page.total !== expectedTotal) {
        throw transient(
          new McpError(
            BaseErrorCode.CONFLICT,
            "Operon task count changed while the snapshot was being paged; retry after the index settles.",
            this.requestContext("fetchAllLiveOperonTasks", {
              reasonCode: "operon_index_not_settled",
              retryable: true,
              expectedTotal,
              observedTotal: page.total,
              pageIndex,
            }),
          ),
        );
      }
      tasks.push(...page.tasks);
      if (!page.hasMore) break;
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
        throw new McpError(
          BaseErrorCode.PARSING_ERROR,
          "Operon Bridge returned an invalid or repeated pagination cursor.",
          this.requestContext("fetchAllLiveOperonTasks", {
            pageIndex,
            cursor: page.nextCursor,
          }),
        );
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    if (expectedTotal !== null && tasks.length !== expectedTotal) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        `Operon snapshot pagination ended with ${tasks.length}/${expectedTotal} tasks.`,
        this.requestContext("fetchAllLiveOperonTasks"),
      );
    }
    // The caller fences the pages against the live status read after them.
    return { tasks };
  }

  private sameLiveGeneration(
    snapshot: OperonSnapshotEnvelope | null,
    status: OperonStatus,
  ): boolean {
    return Boolean(
      snapshot &&
        snapshot.snapshotSchemaVersion === OPERON_SNAPSHOT_SCHEMA_VERSION &&
        snapshot.generation === status.index.generation &&
        snapshot.settingsSignature === status.settingsSignature &&
        snapshot.operonVersion === status.operon.version &&
        snapshot.bridgeVersion === status.bridge.version &&
        (snapshot.indexedTaskCount ?? snapshot.tasks.length) === status.index.taskCount,
    );
  }

  private async refreshLiveSnapshot(
    status?: OperonStatus,
  ): Promise<OperonSnapshotEnvelope> {
    const liveStatus = status ?? (await this.fetchLiveStatus());
    // Pages, configuration and validation are independent reads; each Bridge
    // call pays a fixed Operon session cost, so they run together. Each read
    // is checked against the status before them (pages, inside the pager) and
    // the status after them: an index generation, task count or settings
    // change anywhere in between refuses the commit.
    const [pageResult, configuration, validation] = await Promise.all([
      this.fetchAllLiveTasks(liveStatus),
      this.fetchLiveConfiguration(),
      this.fetchLiveValidation(),
    ]);
    const finalStatus = await this.fetchLiveStatus();
    this.assertStableStatus(liveStatus, finalStatus, "snapshot refresh");
    if (
      validation.generation !== finalStatus.index.generation ||
      validation.settingsSignature !== finalStatus.settingsSignature
    ) {
      throw transient(
        new McpError(
          BaseErrorCode.CONFLICT,
          "Operon generation or settings changed before validation completed.",
          this.requestContext("refreshLiveOperonSnapshot", {
            reasonCode: "operon_index_not_settled",
            retryable: true,
            expectedGeneration: finalStatus.index.generation,
            observedGeneration: validation.generation,
            expectedSettingsSignature: finalStatus.settingsSignature,
            observedSettingsSignature: validation.settingsSignature,
          }),
        ),
      );
    }
    if (!validation.ok || validation.summary.P0 > 0) {
      throw new McpError(
        BaseErrorCode.CONFLICT,
        `Operon validation reported ${validation.summary.P0} P0 violation(s); snapshot refresh was refused.`,
        this.requestContext("refreshLiveOperonSnapshot", {
          summary: validation.summary,
        }),
      );
    }
    if (configuration.settingsSignature !== finalStatus.settingsSignature) {
      throw transient(
        new McpError(
          BaseErrorCode.CONFLICT,
          "Operon configuration changed before the snapshot could be committed.",
          this.requestContext("refreshLiveOperonSnapshot", {
            reasonCode: "operon_index_not_settled",
            retryable: true,
            expectedSettingsSignature: finalStatus.settingsSignature,
            observedSettingsSignature: configuration.settingsSignature,
          }),
        ),
      );
    }
    this.saveSnapshot(finalStatus, pageResult.tasks, validation, configuration);
    const snapshot = this.loadSnapshot("operon-live");
    if (!snapshot) {
      throw new McpError(
        BaseErrorCode.INTERNAL_ERROR,
        "Operon snapshot was written but could not be reloaded.",
        this.requestContext("refreshLiveOperonSnapshot"),
      );
    }
    return snapshot;
  }

  /**
   * Returns a refresh that covers the first `required` applied mutations.
   * Concurrent callers share one refresh when it already covers them; a
   * refresh that started earlier is awaited (its outcome ignored) and a new
   * one is started. `status` may seed the new refresh only if it was fetched
   * after those mutations (`status.covers >= required`) and nothing had to be
   * awaited first.
   */
  private async refreshCovering(
    required: number,
    seed?: { status: OperonStatus; covers: number },
  ): Promise<OperonSnapshotEnvelope> {
    const state = this.liveState;
    let usableSeed = seed && seed.covers >= required ? seed : undefined;
    for (;;) {
      const current = state.inFlight;
      if (current && current.covers >= required) return await current.promise;
      if (current) {
        usableSeed = undefined;
        await current.promise.catch(() => undefined);
        continue;
      }
      // No mutation receipt can be counted between here and the first status
      // read below without also being indexed before that read.
      const covers = usableSeed ? usableSeed.covers : state.appliedMutations;
      const flight: NonNullable<LiveSnapshotState["inFlight"]> = {
        covers,
        promise: this.refreshLiveSnapshot(usableSeed?.status)
          .then((snapshot) => {
            state.coveredMutations = Math.max(state.coveredMutations, covers);
            return snapshot;
          })
          .finally(() => {
            if (state.inFlight === flight) state.inFlight = null;
          }),
      };
      state.inFlight = flight;
      return await flight.promise;
    }
  }

  private liveViewOfCachedSnapshot(
    cached: OperonSnapshotEnvelope,
    status: OperonStatus,
  ): OperonSnapshotEnvelope {
    return {
      ...cached,
      source: "operon-live",
      stale: false,
      snapshotAgeMs: Math.max(0, Date.now() - Date.parse(cached.snapshotAt)),
      capabilities: status.capabilities,
      limitations: status.limitations,
    };
  }

  /** True when the persisted snapshot can be served as live for `status`. */
  private cachedSnapshotIsCurrent(
    cached: OperonSnapshotEnvelope | null,
    status: OperonStatus,
    required: number,
  ): cached is OperonSnapshotEnvelope {
    return (
      this.liveState.coveredMutations >= required &&
      this.sameLiveGeneration(cached, status)
    );
  }

  async ensureSnapshot(
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<OperonSnapshotEnvelope> {
    const context = this.requestContext("ensureOperonSnapshot", {
      forceRefresh,
      runtimeMode: config.obsidianRuntimeMode,
    });
    // Every mutation receipt returned before this read must be visible in it.
    const required = this.liveState.appliedMutations;
    let cached = this.loadSnapshot("operon-cache");

    if (!liveModeConfigured()) {
      if (cached) return cached;
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "No live Operon Bridge is configured and no persisted Operon snapshot exists.",
        context,
      );
    }

    const state = this.liveState;
    const deadline = Date.now() + OperonService.pendingMutationReadDeadlineMs;
    // Retry only if no earlier read already spent the window on these same
    // mutations (for example while Obsidian stays closed).
    const retriesAllowed = state.retryWindowSpentFor < required;
    for (let attempt = 1; ; attempt += 1) {
      const pending = state.coveredMutations < required;
      try {
        const attemptResult = (async () => {
          const status = await this.fetchLiveStatus();
          if (
            !forceRefresh &&
            this.cachedSnapshotIsCurrent(cached, status, required)
          ) {
            return this.liveViewOfCachedSnapshot(cached, status);
          }
          return await this.refreshCovering(required, {
            status,
            covers: required,
          });
        })();
        // While a confirmed mutation is uncovered, no attempt may outlive the
        // retry deadline or the caller's cancellation.
        return pending
          ? await beforeDeadline(attemptResult, deadline, signal)
          : await attemptResult;
      } catch (error) {
        // Decide first, then reload: a refresh that completed meanwhile has
        // saved before it raised `coveredMutations`, so a reload after a
        // "covered" answer always returns that newer snapshot.
        const missesConfirmedMutation = state.coveredMutations < required;
        cached = this.loadSnapshot("operon-cache");
        // The persisted snapshot is known to miss a mutation this server has
        // already confirmed: falling back to it would hide that mutation.
        // While the failure is transient (index settling after the write, a
        // second writer, a Bridge 503), retry within the bound.
        const transientMiss =
          missesConfirmedMutation &&
          retriesAllowed &&
          isTransientLiveError(error) &&
          !signal?.aborted;
        if (
          transientMiss &&
          Date.now() + PENDING_MUTATION_RETRY_DELAY_MS < deadline
        ) {
          logger.info(
            "Operon read retries until a confirmed mutation is readable.",
            {
              ...context,
              attempt,
              error: errorMessage(error),
            },
          );
          await pauseUnlessAborted(PENDING_MUTATION_RETRY_DELAY_MS, signal);
          if (!signal?.aborted) continue;
        }
        if (
          missesConfirmedMutation &&
          retriesAllowed &&
          !signal?.aborted &&
          (transientMiss || error instanceof PendingMutationWaitStopped)
        ) {
          state.retryWindowSpentFor = Math.max(
            state.retryWindowSpentFor,
            required,
          );
        }
        logger.warning(
          "Live Operon Bridge unavailable; considering persisted snapshot fallback.",
          {
            ...context,
            error: errorMessage(error),
            cacheAvailable: Boolean(cached),
            missesConfirmedMutation,
          },
        );
        if (cached) {
          return missesConfirmedMutation
            ? this.withPendingMutationLimitation(cached)
            : cached;
        }
        if (error instanceof McpError) throw error;
        throw new McpError(
          BaseErrorCode.SERVICE_UNAVAILABLE,
          `Operon Bridge unavailable and no cache exists: ${errorMessage(error)}`,
          { ...context, reasonCode: obsidianConnectionReason(error) },
        );
      }
    }
  }

  /** Preserve the read snapshot fallback and distinguish a diagnostic deadline. */
  async probeStatus(timeoutMs: number): Promise<Record<string, unknown>> {
    return this.status(false, timeoutMs, { diagnostic: true });
  }

  async status(
    forceRefresh = false,
    probeTimeoutMs?: number,
    { diagnostic = false } = {},
  ): Promise<Record<string, unknown>> {
    if (forceRefresh) {
      const snapshot = await this.ensureSnapshot(true);
      return {
        ok: true,
        source: snapshot.source,
        stale: snapshot.stale,
        snapshot: this.snapshotSummary(snapshot),
      };
    }

    const cached = this.loadSnapshot("operon-cache");
    if (liveModeConfigured()) {
      try {
        const live = await this.fetchBridgeStatus(
          "operonStatus",
          probeTimeoutMs,
        );
        return {
          ok: this.isLiveStatusUsable(live),
          source: "operon-live",
          stale: false,
          live: deniedFolders().active
            // Operon counts every task of the vault.
            ? { ...live, index: { ready: live.index.ready, generation: live.index.generation } }
            : live,
          snapshot: cached ? this.snapshotSummary(cached) : null,
        };
      } catch (error) {
        const timedOut = axios.isAxiosError(error) && !error.response &&
          (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT");
        if (diagnostic && (timedOut || !cached)) throw error;
        return {
          ok: Boolean(cached),
          source: cached ? "operon-cache" : "unavailable",
          stale: Boolean(cached),
          error: {
            code: "live_bridge_unavailable",
            message: errorMessage(error),
          },
          snapshot: cached ? this.snapshotSummary(cached) : null,
          limitations: CACHE_LIMITATIONS,
        };
      }
    }

    return {
      ok: Boolean(cached),
      source: cached ? "operon-cache" : "unavailable",
      stale: Boolean(cached),
      snapshot: cached ? this.snapshotSummary(cached) : null,
      limitations: CACHE_LIMITATIONS,
    };
  }

  /**
   * Read-only preflight of a file-task creation or inline-to-file conversion:
   * the folder the live Operon configuration routes new file tasks to
   * (`creation.fileTasksFolder`, trimmed; `""` when none is configured).
   * Writes nothing; throws when the live configuration cannot be read.
   */
  async configuredFileTaskFolder(): Promise<string> {
    const configuration = await this.fetchLiveConfiguration();
    return configuration.configuration.creation.fileTasksFolder.trim();
  }

  async configuration(forceRefresh = false): Promise<Record<string, unknown>> {
    if (forceRefresh) {
      await this.ensureSnapshot(true);
    }

    if (liveModeConfigured()) {
      try {
        const status = await this.fetchLiveStatus();
        const configuration = await this.fetchLiveConfiguration();
        if (configuration.settingsSignature !== status.settingsSignature) {
          throw new McpError(
            BaseErrorCode.CONFLICT,
            "Operon settings changed while reading the configuration; retry after the plugin settles.",
            this.requestContext("operonConfiguration", {
              reasonCode: "operon_index_not_settled",
              retryable: true,
              expectedSettingsSignature: status.settingsSignature,
              observedSettingsSignature: configuration.settingsSignature,
            }),
          );
        }
        return { ...configuration, configuration: visibleOperonConfiguration(configuration.configuration) };
      } catch (error) {
        const cached = this.readCachedConfiguration();
        if (cached) return cached;
        if (error instanceof McpError) throw error;
        throw new McpError(
          BaseErrorCode.SERVICE_UNAVAILABLE,
          `Operon configuration is unavailable and no cached configuration exists: ${errorMessage(error)}`,
          this.requestContext("operonConfiguration", { reasonCode: obsidianConnectionReason(error) }),
        );
      }
    }

    const cached = this.readCachedConfiguration();
    if (cached) return cached;
    throw new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      "No persisted Operon configuration is available in the current headless runtime.",
      this.requestContext("operonConfiguration"),
    );
  }

  private readCachedConfiguration(): Record<string, unknown> | null {
    const db = this.openDb();
    try {
      const meta = this.readMeta(db);
      if (!meta?.configuration) return null;
      return {
        ok: true,
        contractVersion: OPERON_CONTRACT_VERSION,
        source: "operon-cache",
        stale: true,
        snapshotAt: new Date(meta.snapshotAt).toISOString(),
        snapshotAgeMs: Math.max(0, Date.now() - meta.snapshotAt),
        operonVersion: meta.operonVersion,
        bridgeVersion: meta.bridgeVersion,
        settingsSignature: meta.configuration.settingsSignature,
        configuration: visibleOperonConfiguration(meta.configuration.configuration),
        limitations: [
          ...new Set([...meta.configuration.limitations, ...CACHE_LIMITATIONS]),
        ],
      };
    } finally {
      db.close();
    }
  }

  private snapshotSummary(
    snapshot: OperonSnapshotEnvelope,
  ): Record<string, unknown> {
    return {
      taskCount: snapshot.tasks.length,
      snapshotAt: snapshot.snapshotAt,
      snapshotAgeMs: snapshot.snapshotAgeMs,
      operonVersion: snapshot.operonVersion,
      bridgeVersion: snapshot.bridgeVersion,
      contractVersion: snapshot.contractVersion,
      settingsSignature: snapshot.settingsSignature,
      generation: snapshot.generation,
      capabilities: snapshot.capabilities,
    };
  }

  async query(
    queryInput: unknown,
    signal?: AbortSignal,
  ): Promise<OperonTaskPage> {
    const query = parseOperonInput(OperonQuerySchema, queryInput);
    const snapshot = await this.ensureSnapshot(query.forceRefresh, signal);
    const warnings = checkWorkflowFilters(
      snapshot.tasks,
      query,
      snapshot.workflow ?? null,
      !snapshot.stale,
    );
    const page = queryOperonSnapshot(snapshot, query);
    return { ...page, limitations: [...page.limitations, ...warnings] };
  }

  async querySavedFilter(input: unknown): Promise<Record<string, unknown>> {
    const params: OperonFilterQuery = parseOperonInput(OperonFilterQuerySchema, input);
    if (!liveModeConfigured()) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Saved Operon filters require the live Obsidian Desktop Bridge.",
        this.requestContext("operonQuerySavedFilter", {
          reasonCode: "operon_filesystem_desktop_required",
          retryable: false,
        }),
      );
    }
    // The status snapshot may be cold for this optional grant. Dispatch the
    // exact saved-filter request so the Bridge can negotiate only
    // tasks.filter-query and fail closed if consent is absent.
    const status = await this.fetchLiveStatus();
    const response = await this.getClient()
      .post(`${BRIDGE_PREFIX}/tasks/filter`, params)
      .catch((error: unknown) =>
        this.bridgeHttpError(error, "operonQuerySavedFilter"),
      );
    const parsed = OperonBridgePageSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Operon Bridge saved-filter query returned an incompatible payload.",
        this.requestContext("operonQuerySavedFilter", {
          issueCount: parsed.error.issues.length,
        }),
      );
    }
    return {
      ...parsed.data,
      snapshotAt: new Date().toISOString(),
      snapshotAgeMs: 0,
      operonVersion: status.operon.version ?? "unknown",
      bridgeVersion: status.bridge.version,
      capabilities: { ...status.capabilities, filterQuery: true },
    };
  }

  private async nativeRead(
    operation:
      | "diagnostics"
      | "finder"
      | "resolve"
      | "relationships"
      | "context"
      | "timers",
    method: "get" | "post",
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!liveModeConfigured()) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        `Operon ${operation} requires the live Obsidian Desktop Bridge.`,
        this.requestContext(`operon_${operation}`, {
          reasonCode: "operon_filesystem_desktop_required",
          retryable: false,
        }),
      );
    }
    const status = await this.fetchLiveStatus();
    if (!status.capabilities[operation]) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        `Operon Bridge capability is unavailable: ${operation}.`,
        this.requestContext(`operon_${operation}`, {
          reasonCode: "operon_bridge_capability_unavailable",
          capabilities: status.capabilities,
        }),
      );
    }
    const response =
      method === "get"
        ? await this.getClient().get(path)
        : await this.getClient().post(path, payload ?? {});
    const parsed = OperonNativeReadEnvelopeSchema.safeParse(response.data);
    if (!parsed.success || parsed.data.operation !== operation) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        `Operon Bridge ${operation} returned an incompatible payload.`,
        this.requestContext(`operon_${operation}`, {
          issueCount: parsed.success ? 0 : parsed.error.issues.length,
        }),
      );
    }
    return {
      ...parsed.data,
      operonVersion: status.operon.version ?? "unknown",
      bridgeVersion: status.bridge.version,
      capabilities: status.capabilities,
    };
  }

  async diagnostics(): Promise<Record<string, unknown>> {
    return this.nativeRead(
      "diagnostics",
      "get",
      `${BRIDGE_PREFIX}/diagnostics`,
    );
  }

  async findTasks(input: unknown): Promise<Record<string, unknown>> {
    const params: OperonTaskFinder = parseOperonInput(OperonTaskFinderSchema, input);
    return this.nativeRead(
      "finder",
      "post",
      `${BRIDGE_PREFIX}/tasks/finder`,
      params,
    );
  }

  async resolveTask(input: unknown): Promise<Record<string, unknown>> {
    const params: OperonResolveTask = parseOperonInput(OperonResolveTaskSchema, input);
    return this.nativeRead(
      "resolve",
      "post",
      `${BRIDGE_PREFIX}/entities/resolve`,
      params,
    );
  }

  async relationships(input: unknown): Promise<Record<string, unknown>> {
    const params: OperonRelationships = parseOperonInput(OperonRelationshipsSchema, input);
    return this.nativeRead(
      "relationships",
      "post",
      `${BRIDGE_PREFIX}/relationships`,
      params,
    );
  }

  async context(input: unknown): Promise<Record<string, unknown>> {
    const params: OperonContext = parseOperonInput(OperonContextSchema, input);
    return this.nativeRead(
      "context",
      "post",
      `${BRIDGE_PREFIX}/context`,
      params,
    );
  }

  async timers(): Promise<Record<string, unknown>> {
    return this.nativeRead("timers", "get", `${BRIDGE_PREFIX}/timers`);
  }

  async createTask(input: unknown): Promise<OperonMutationResult> {
    const params: OperonCreateTask = parseOperonInput(OperonCreateTaskSchema, input);
    return this.executeMutation(
      "create",
      null,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks`,
      params,
    );
  }

  async adoptTask(input: unknown): Promise<OperonMutationResult> {
    const params: OperonAdoptTask = parseOperonInput(OperonAdoptTaskSchema, input);
    return this.executeMutation(
      "adopt",
      null,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/adopt`,
      params,
    );
  }

  async createPeriodicTask(input: unknown): Promise<OperonMutationResult> {
    const params: OperonCreatePeriodicTask =
      parseOperonInput(OperonCreatePeriodicTaskSchema, input);
    return this.executeMutation(
      "periodic-create",
      null,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/periodic`,
      params,
    );
  }

  async updatePeriodicScheduling(
    input: unknown,
  ): Promise<OperonMutationResult> {
    const params: OperonUpdatePeriodicScheduling =
      parseOperonInput(OperonUpdatePeriodicSchedulingSchema, input);
    return this.executeMutation(
      "periodic-update",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/periodic-update`,
      params,
    );
  }

  async setPinned(input: unknown): Promise<OperonMutationResult> {
    const params = parseOperonInput(OperonSetPinnedSchema, input);
    return this.executeMutation(
      "pinned",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/pinned`,
      params,
    );
  }

  async updateTasks(input: unknown): Promise<OperonMutationResult> {
    const params = parseOperonInput(OperonUpdateTasksSchema, input);
    return this.executeMutation(
      "update-batch",
      null,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/update-batch`,
      params,
    );
  }

  async updateTask(input: unknown): Promise<OperonMutationResult> {
    const params: OperonUpdateTask = parseOperonInput(OperonUpdateTaskSchema, input);
    return this.executeMutation(
      "update",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/update`,
      params,
    );
  }

  async transitionTask(input: unknown): Promise<OperonMutationResult> {
    const params: OperonTransitionTask = parseOperonInput(OperonTransitionTaskSchema, input);
    const payload = params.intent
      ? (this.journaledTransitionTarget(params) ??
        (await this.resolveTransitionIntent(params)))
      : params;
    return this.executeMutation(
      "transition",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/transition`,
      payload,
    );
  }

  /**
   * A semantic transition whose idempotency key is already journaled keeps
   * the statusId it was first resolved to, without consulting the Bridge:
   * executeMutation then replays the durable receipt for the identical
   * request, or refuses a different one. Returns null when the key is new.
   */
  private journaledTransitionTarget(
    params: OperonTransitionTask,
  ): OperonTransitionTask | null {
    const requestedJson = this.readMutationJournalRequest(params.idempotencyKey);
    if (requestedJson === null) return null;
    let statusId: unknown;
    try {
      const requested: unknown = JSON.parse(requestedJson);
      statusId =
        requested && typeof requested === "object" && !Array.isArray(requested)
          ? (requested as Record<string, unknown>).statusId
          : undefined;
    } catch {
      statusId = undefined;
    }
    return typeof statusId === "string" ? { ...params, statusId } : params;
  }

  private readMutationJournalRequest(idempotencyKey: string): string | null {
    const db = this.openDb();
    try {
      const row = db
        .prepare(
          `SELECT requested_json as requestedJson
         FROM operon_mutation_journal WHERE idempotency_key = ?`,
        )
        .get(idempotencyKey) as { requestedJson?: string } | undefined;
      return typeof row?.requestedJson === "string" ? row.requestedJson : null;
    } finally {
      db.close();
    }
  }

  /**
   * Turns complete / cancel / reopen into the exact statusId of the task's
   * own pipeline, read from the live taxonomy. The resolved statusId is what
   * the Bridge receives and what the postflight verifies.
   */
  private async resolveTransitionIntent(
    params: OperonTransitionTask,
  ): Promise<OperonTransitionTask> {
    if (!liveModeConfigured()) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "A semantic Operon transition requires the live Obsidian Desktop Bridge.",
        this.requestContext("operon_transition", {
          reasonCode: "operon_filesystem_desktop_required",
          retryable: false,
        }),
      );
    }
    const status = await this.fetchLiveStatus();
    // getTask, not getTaskLive: a fast-path miss (index moved, failed or
    // unreadable answer) falls back to the snapshot read instead of being
    // taken for an absent task. Only that read reports NOT_FOUND.
    const live = await this.getTask({ operonId: params.operonId });
    const task = live.task as { pipelineId?: string | null; pipeline?: string | null };
    const resolved = resolveOperonTransitionIntent(
      status.taxonomy,
      task,
      params.intent!,
    );
    if ("error" in resolved) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        resolved.error,
        this.requestContext("operon_transition", {
          operonId: params.operonId,
          intent: params.intent,
        }),
      );
    }
    return { ...params, statusId: resolved.statusId };
  }

  async convertTask(input: unknown): Promise<OperonMutationResult> {
    const params: OperonConvertTask = parseOperonInput(OperonConvertTaskSchema, input);
    return this.executeMutation(
      "convert",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/convert`,
      params,
    );
  }

  async relocateTask(input: unknown): Promise<OperonMutationResult> {
    const params: OperonRelocateTask = parseOperonInput(OperonRelocateTaskSchema, input);
    return this.executeMutation(
      "relocate",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/relocate`,
      params,
    );
  }

  async setRelationships(input: unknown): Promise<OperonMutationResult> {
    const params: OperonSetRelationships =
      parseOperonInput(OperonSetRelationshipsSchema, input);
    return this.executeMutation(
      "relationships",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/relationships`,
      params,
    );
  }

  async updateRecurrence(input: unknown): Promise<OperonMutationResult> {
    const params: OperonUpdateRecurrence =
      parseOperonInput(OperonUpdateRecurrenceSchema, input);
    return this.executeMutation(
      "recurrence",
      params.operonId,
      params.idempotencyKey,
      params.dryRun,
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(params.operonId)}/recurrence`,
      params,
    );
  }

  async pendingRecoveries(
    input: unknown = {},
  ): Promise<Record<string, unknown>> {
    const params: OperonPendingRecoveriesInput =
      parseOperonInput(OperonPendingRecoveriesInputSchema, input);
    this.assertRecoveryPathScope("operon_list_pending_recoveries");
    if (!liveModeConfigured()) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Operon recovery requires the live Obsidian Desktop Bridge.",
        this.requestContext("operonPendingRecoveries", {
          reasonCode: "operon_filesystem_desktop_required",
          retryable: false,
        }),
      );
    }
    const status = await this.fetchLiveRecoveryStatus();
    if (params.kind && !status.capabilities.taskWorkflowRecovery) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Operon Bridge does not expose task-workflow recovery.",
        this.requestContext("operonPendingRecoveries", { reasonCode: "operon_bridge_capability_unavailable" }),
      );
    }
    const requests: Array<{
      family: "developer-api" | "task-workflow";
      path: string;
      query?: Record<string, string>;
    }> = [];
    if (!params.kind && status.capabilities.recovery) {
      requests.push({
        family: "developer-api",
        path: `${BRIDGE_PREFIX}/mutations/pending-recoveries`,
      });
    }
    if (status.capabilities.taskWorkflowRecovery) {
      requests.push({
        family: "task-workflow",
        path: `${BRIDGE_PREFIX}/task-workflows/pending-recoveries`,
        ...(params.kind ? { query: { kind: params.kind } } : {}),
      });
    }
    if (requests.length === 0) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Operon Bridge does not expose official Developer API recovery.",
        this.requestContext("operonPendingRecoveries", { reasonCode: "operon_bridge_capability_unavailable" }),
      );
    }
    const recoveries: Record<string, unknown>[] = [];
    for (const request of requests) {
      const response = await this.getClient().get(
        request.path,
        request.query ? { params: request.query } : undefined,
      );
      const parsed = OperonPendingRecoveriesSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new McpError(
          BaseErrorCode.PARSING_ERROR,
          `Operon Bridge ${request.family} pending-recoveries returned an incompatible payload.`,
          this.requestContext("operonPendingRecoveries", {
            family: request.family,
            issueCount: parsed.error.issues.length,
          }),
        );
      }
      for (const recovery of parsed.data.recoveries) {
        const kind =
          request.family === "developer-api"
            ? "developer-api"
            : (recovery.workflowKind ?? recovery.kind);
        if (!kind) {
          throw new McpError(
            BaseErrorCode.PARSING_ERROR,
            "Operon Bridge task-workflow pending recovery omitted its workflow kind.",
            this.requestContext("operonPendingRecoveries", {
              family: request.family,
            }),
          );
        }
        recoveries.push({
          ...recovery,
          kind,
          recoveryFamily: request.family,
        });
      }
    }
    return {
      ok: true,
      contractVersion: OPERON_CONTRACT_VERSION,
      source: "operon-live",
      stale: false,
      recoveries,
    };
  }

  async recoverMutation(input: unknown): Promise<OperonMutationResult> {
    const params: OperonRecoverMutation =
      parseOperonInput(OperonRecoverMutationSchema, input);
    // Enforce the current path policy before consulting the durable replay
    // journal. Otherwise a result sealed while the allowlist was empty could
    // bypass a later, stricter configuration after restart.
    this.assertRecoveryPathScope("operon_recover_mutation");
    const requested = {
      recoveryRef: params.recoveryRef,
      recovery: params.recovery,
    };
    const requestedJson = stableJson(requested);
    // 3.1 candidates briefly used the same fields flat. Accept their durable
    // journal binding internally so an upgrade does not strand a terminal
    // replay, while the public MCP input remains nested and unambiguous.
    const flatCandidateRequestedJson = stableJson({
      recoveryRef: params.recoveryRef,
      kind: params.recovery.kind,
      ...(params.recovery.kind !== "developer-api" && params.recovery.planDigest
        ? { planDigest: params.recovery.planDigest }
        : {}),
    });
    const legacyDeveloperApiRequestedJson =
      params.recovery.kind === "developer-api"
        ? stableJson({ recoveryRef: params.recoveryRef })
        : null;
    // Recovery is itself idempotent at the MCP boundary. A completed
    // recovery must replay from the durable journal after an MCP restart,
    // without requiring the Bridge to be reachable a second time.
    const existing = this.readMutationJournal(params.idempotencyKey);
    if (existing) {
      if (
        existing.action !== "recover" ||
        !matchesMutationJournalOperonId("recover", null, existing.operonId) ||
        (existing.requestedJson !== requestedJson &&
          existing.requestedJson !== flatCandidateRequestedJson &&
          existing.requestedJson !== legacyDeveloperApiRequestedJson)
      ) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Idempotency key was already used for a different Operon recovery request.",
          this.requestContext("operon_recover_mutation", {
            recoveryRef: params.recoveryRef,
            idempotencyKey: params.idempotencyKey,
            reasonCode: "idempotency_key_reused",
            retryable: false,
          }),
        );
      }
      return existing.result;
    }
    if (!liveModeConfigured()) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Operon recovery requires the live Obsidian Desktop Bridge.",
        this.requestContext("operon_recover_mutation", {
          recoveryRef: params.recoveryRef,
          reasonCode: "operon_filesystem_desktop_required",
          retryable: false,
        }),
      );
    }
    if (!config.operonMutationsEnabled) {
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Operon recovery is disabled. Set OPERON_MUTATIONS_ENABLED=true only after validating the live Bridge.",
        this.requestContext("operon_recover_mutation", {
          recoveryRef: params.recoveryRef,
          reasonCode: "mcp_operon_mutations_disabled",
        }),
      );
    }
    const status = await this.fetchLiveRecoveryStatus();
    const taskWorkflow = params.recovery.kind !== "developer-api";
    if (
      taskWorkflow
        ? !status.capabilities.taskWorkflowRecovery
        : !status.capabilities.recovery
    ) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        taskWorkflow
          ? "Operon Bridge does not expose task-workflow recovery."
          : "Operon Bridge does not expose official Developer API recovery.",
        this.requestContext("operon_recover_mutation", {
          reasonCode: "operon_bridge_capability_unavailable",
          recoveryRef: params.recoveryRef,
        }),
      );
    }
    assertWriteAllowed({
      operation: "operon_recover_mutation",
      action: "apply",
      target: params.recoveryRef,
      allowInReadonly: false,
      allowInGuarded: false,
      context: this.requestContext("operon_recover_mutation", {
        recoveryRef: params.recoveryRef,
        idempotencyKey: params.idempotencyKey,
      }),
    });
    const reservedResult = this.reserveMutationJournal(
      "recover",
      null,
      params.idempotencyKey,
      requested,
    );
    if (reservedResult) return reservedResult.result;
    const response = await this.getClient().post(
      taskWorkflow
        ? `${BRIDGE_PREFIX}/task-workflows/recover`
        : `${BRIDGE_PREFIX}/mutations/recover`,
      taskWorkflow
        ? {
            idempotencyKey: params.idempotencyKey,
            recoveryRef: params.recoveryRef,
            kind: params.recovery.kind,
            ...(params.recovery.kind !== "developer-api" &&
            params.recovery.planDigest
              ? { planDigest: params.recovery.planDigest }
              : {}),
          }
        : {
            idempotencyKey: params.idempotencyKey,
            recoveryRef: params.recoveryRef,
          },
      { validateStatus: () => true },
    );
    const preDispatchReason =
      response.status === 503
        ? this.preDispatchReasonFromReceipt(
            response.data,
            params.idempotencyKey,
          )
        : null;
    if (preDispatchReason) {
      const released = this.releasePreDispatchMutationReservation(
        "recover",
        null,
        params.idempotencyKey,
        requested,
      );
      if (!released) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "The pre-dispatch Operon recovery reservation could not be released safely; inspect the journal before retrying.",
          this.requestContext("operon_recover_mutation", {
            recoveryRef: params.recoveryRef,
            idempotencyKey: params.idempotencyKey,
          }),
        );
      }
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        this.preDispatchUnavailableMessage(preDispatchReason),
        this.requestContext("operon_recover_mutation", {
          recoveryRef: params.recoveryRef,
          idempotencyKey: params.idempotencyKey,
          responseStatus: response.status,
          preDispatch: true,
          preDispatchReason,
          ...(preDispatchReason === "capability_pending_approval"
            ? { reasonCode: preDispatchReason, retryable: true }
            : {}),
          hasBridgeCode: true,
          mutationMayHaveApplied: false,
        }),
      );
    }
    if (response.status === 503 && this.claimsPreDispatch(response.data)) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Invalid pre-dispatch Operon recovery receipt.",
        this.requestContext("operon_recover_mutation", {
          recoveryRef: params.recoveryRef,
          idempotencyKey: params.idempotencyKey,
          responseStatus: response.status,
          responseShapeValid: false,
          preDispatchClaimed: true,
        }),
      );
    }
    const parsed = OperonMutationResultSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        `Invalid Operon recovery response (${response.status}).`,
        this.requestContext("operon_recover_mutation", {
          recoveryRef: params.recoveryRef,
          reasonCode: obsidianAnswerReason(response),
          issueCount: parsed.error.issues.length,
        }),
      );
    }
    if (parsed.data.idempotencyKey !== params.idempotencyKey) {
      throw new McpError(
        BaseErrorCode.PARSING_ERROR,
        "Operon Bridge recovery receipt did not match the requested idempotency key.",
        this.requestContext("operon_recover_mutation", {
          recoveryRef: params.recoveryRef,
          responseShapeValid: true,
          correlationMatched: false,
        }),
      );
    }
    this.writeMutationJournal("recover", null, requested, parsed.data);
    return parsed.data;
  }

  /**
   * One task without a full snapshot refresh. Serves the persisted snapshot
   * when it is current for the live status; otherwise reads the task through
   * the Bridge single-task route, fenced on the live generation and settings
   * observed just before. Returns null whenever the snapshot path must decide
   * (task absent from the live index, index or settings moved, unexpected
   * answer). An unreachable Bridge falls back to the persisted snapshot,
   * labelled stale, exactly as ensureSnapshot does.
   */
  private async getTaskLive(
    operonId: string,
  ): Promise<(Record<string, unknown> & { task: OperonTask }) | null> {
    const required = this.liveState.appliedMutations;
    const cached = this.loadSnapshot("operon-cache");
    let status: OperonStatus;
    try {
      status = await this.fetchLiveStatus();
    } catch (error) {
      const missesConfirmedMutation =
        this.liveState.coveredMutations < required;
      // A transient failure while the cache misses a confirmed mutation:
      // let the snapshot path retry within its bound.
      if (
        missesConfirmedMutation &&
        isTransientLiveError(error) &&
        this.liveState.retryWindowSpentFor < required
      ) {
        return null;
      }
      // Same fallback as ensureSnapshot, without a second status attempt.
      // Reload after deciding: a refresh may have completed meanwhile.
      const latest = this.loadSnapshot("operon-cache");
      logger.warning(
        "Live Operon Bridge unavailable; considering persisted snapshot fallback.",
        {
          ...this.requestContext("getOperonTask", { operonId }),
          error: errorMessage(error),
          cacheAvailable: Boolean(latest),
          missesConfirmedMutation,
        },
      );
      if (!latest) {
        if (error instanceof McpError) throw error;
        throw new McpError(
          BaseErrorCode.SERVICE_UNAVAILABLE,
          `Operon Bridge unavailable and no cache exists: ${errorMessage(error)}`,
          this.requestContext("getOperonTask", { operonId, reasonCode: obsidianConnectionReason(error) }),
        );
      }
      return this.taskFromSnapshot(
        missesConfirmedMutation
          ? this.withPendingMutationLimitation(latest)
          : latest,
        operonId,
      );
    }
    if (this.cachedSnapshotIsCurrent(cached, status, required)) {
      return this.taskFromSnapshot(
        this.liveViewOfCachedSnapshot(cached, status),
        operonId,
      );
    }
    try {
      return await this.readTaskThroughBridge(operonId, status, required);
    } catch (error) {
      logger.debug("Operon single-task read fell back to the snapshot.", {
        ...this.requestContext("getOperonTask", { operonId }),
        error: errorMessage(error),
      });
      return null;
    }
  }

  private withPendingMutationLimitation(
    snapshot: OperonSnapshotEnvelope,
  ): OperonSnapshotEnvelope {
    return {
      ...snapshot,
      limitations: [
        ...new Set([...snapshot.limitations, PENDING_MUTATION_LIMITATION]),
      ],
    };
  }

  private taskFromSnapshot(
    snapshot: OperonSnapshotEnvelope,
    operonId: string,
  ): Record<string, unknown> & { task: OperonTask } {
    const task = snapshot.tasks.find((item) => item.operonId === operonId);
    if (!task) {
      throw new McpError(
        BaseErrorCode.NOT_FOUND,
        `Operon task not found: ${operonId}`,
        this.requestContext("getOperonTask", { operonId }),
      );
    }
    return {
      source: snapshot.source,
      stale: snapshot.stale,
      snapshotAt: snapshot.snapshotAt,
      snapshotAgeMs: snapshot.snapshotAgeMs,
      operonVersion: snapshot.operonVersion,
      bridgeVersion: snapshot.bridgeVersion,
      contractVersion: snapshot.contractVersion,
      capabilities: snapshot.capabilities,
      limitations: snapshot.limitations,
      task,
    };
  }

  private async readTaskThroughBridge(
    operonId: string,
    status: OperonStatus,
    required: number,
  ): Promise<(Record<string, unknown> & { task: OperonTask }) | null> {
    const response = await this.getClient().get(
      `${BRIDGE_PREFIX}/tasks/${encodeURIComponent(operonId)}?includeProperties=true`,
      { validateStatus: () => true },
    );
    if (response.status !== 200) return null;
    const parsed = OperonBridgeTaskReadSchema.safeParse(response.data);
    if (
      !parsed.success ||
      parsed.data.task.operonId !== operonId ||
      parsed.data.generation !== status.index.generation ||
      parsed.data.settingsSignature !== status.settingsSignature ||
      // One task alone does not say where its relations lead: the snapshot does.
      deniedFolders().active
    ) {
      return null;
    }
    // The persisted snapshot is behind: bring it up to date in the background
    // (coalesced) so the next reads of this generation are served from it.
    void this.refreshCovering(required).catch((error: unknown) => {
      logger.warning(
        "Operon background snapshot refresh failed after a task read.",
        {
          ...this.requestContext("getOperonTask", { operonId }),
          error: errorMessage(error),
        },
      );
    });
    return {
      source: "operon-live",
      stale: false,
      snapshotAt: new Date().toISOString(),
      snapshotAgeMs: 0,
      operonVersion: status.operon.version ?? "unknown",
      bridgeVersion: status.bridge.version,
      contractVersion: OPERON_CONTRACT_VERSION,
      capabilities: status.capabilities,
      limitations: status.limitations,
      task: parsed.data.task,
    };
  }

  async getTask(
    options: {
      operonId: string;
      includeProperties?: boolean;
      forceRefresh?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!options.forceRefresh && liveModeConfigured()) {
      const direct = await this.getTaskLive(options.operonId);
      if (direct) {
        return {
          ...direct,
          task: options.includeProperties
            ? direct.task
            : stripOperonTaskProperties(direct.task),
        };
      }
    }
    const result = await this.query(
      {
        operonIds: [options.operonId],
        includeProperties: options.includeProperties ?? false,
        forceRefresh: options.forceRefresh ?? false,
        limit: 1,
      },
      signal,
    );
    if (result.tasks.length === 0) {
      throw new McpError(
        BaseErrorCode.NOT_FOUND,
        `Operon task not found: ${options.operonId}`,
        this.requestContext("getOperonTask", { operonId: options.operonId }),
      );
    }
    return {
      source: result.source,
      stale: result.stale,
      snapshotAt: result.snapshotAt,
      snapshotAgeMs: result.snapshotAgeMs,
      operonVersion: result.operonVersion,
      bridgeVersion: result.bridgeVersion,
      contractVersion: result.contractVersion,
      capabilities: result.capabilities,
      limitations: result.limitations,
      task: result.tasks[0],
    };
  }

  async validate(forceRefresh = false): Promise<Record<string, unknown>> {
    const snapshot = await this.ensureSnapshot(forceRefresh);
    if (snapshot.source === "operon-live") {
      try {
        const live = await this.fetchLiveValidation();
        return {
          ...live,
          snapshotAt: snapshot.snapshotAt,
          snapshotAgeMs: snapshot.snapshotAgeMs,
          operonVersion: snapshot.operonVersion,
          bridgeVersion: snapshot.bridgeVersion,
          capabilities: snapshot.capabilities,
        };
      } catch (error) {
        logger.warning(
          "Live Operon validation failed; using snapshot validation.",
          {
            ...this.requestContext("validateOperonSnapshot"),
            error: errorMessage(error),
          },
        );
      }
    }
    return this.validateSnapshot(snapshot);
  }

  private validateSnapshot(
    snapshot: OperonSnapshotEnvelope,
  ): Record<string, unknown> {
    const ids = new Set(snapshot.tasks.map((task) => task.operonId));
    const violations: Array<Record<string, unknown>> = [];
    for (const task of snapshot.tasks) {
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
    const count = (severity: string): number =>
      violations.filter((violation) => violation.severity === severity).length;
    return {
      ok: count("P0") === 0,
      contractVersion: snapshot.contractVersion,
      source: snapshot.source,
      stale: snapshot.stale,
      snapshotAt: snapshot.snapshotAt,
      snapshotAgeMs: snapshot.snapshotAgeMs,
      taskCount: snapshot.tasks.length,
      operonVersion: snapshot.operonVersion,
      bridgeVersion: snapshot.bridgeVersion,
      capabilities: snapshot.capabilities,
      summary: { P0: count("P0"), P1: count("P1"), P2: count("P2") },
      violations,
      limitations: [
        ...snapshot.limitations,
        "Snapshot validation cannot prove that source files still exist or that the live Operon duplicate registry is clear.",
      ],
    };
  }
}
