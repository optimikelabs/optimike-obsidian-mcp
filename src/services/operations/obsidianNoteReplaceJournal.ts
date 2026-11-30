import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { FILESYSTEM_REVERT_PLAN_PREFIX, HEADLESS_VAULT_LOCK_BUSY, type OperationProof, type OperationReceipt, type OperationDurability } from "./contract.js";
import type {
  ModifiedTimeSettlementEvidence,
  ModifiedTimeSettlementPolicy,
} from "./modifiedTimeSettlement.js";

export const FILESYSTEM_OPERON_PROJECTION = "operon.filesystem.mutation";

// Retain the exact child rows still referenced by the sealed batch.
export const BASE_BATCH_CHILD_OWNER = `SELECT 1 FROM obsidian_note_replace_plans AS parent
      WHERE parent.idempotency_key = json_extract(obsidian_note_replace_plans.payload_json, '$.projection.proof.batchKey')
        AND EXISTS (SELECT 1 FROM json_each(parent.payload_json, '$.projection.proof.rows') AS sealed
          WHERE json_extract(sealed.value, '$.operationId') = obsidian_note_replace_plans.operation_id)`;

export const HEADLESS_RETENTION_STATES = `(status IN ('committed', 'conflict', 'rejected', 'failed', 'expired') OR (
  status = 'outcome_unknown'
  AND json_type(payload_json, '$.filesystem.divergentObservation') IS NOT NULL
  AND json_type(payload_json, '$.filesystem.displacedEditRecoverable') IS NULL
  AND (json_extract(payload_json, '$.filesystem.witnessesCleaned') = 1
    OR json_type(payload_json, '$.filesystem.localStage') IS NULL)))`;

export type ObsidianNoteReplaceStatus =
  | "planned"
  | "applying"
  | "committed"
  | "conflict"
  | "rejected"
  | "failed"
  | "expired"
  | "outcome_unknown"
  /** Administrative closure after review: no further effect can occur, success is not claimed. */
  | "reviewed_unverified";

/**
 * Write attempts whose effect-fence token was durably recorded before dispatch.
 * `untracked` is sticky: an execution started by a build without this record
 * (or before it) may have dispatched without any token.
 */
export type EffectTracking = {
  contractVersion: 1;
  untracked: boolean;
  lastExecutionStartedAtEpochMs?: number;
  attempts: Array<{ attemptId: string; epoch?: string; recordedAt: string }>;
};

export const MAX_RECORDED_EFFECT_ATTEMPTS = 32;

export type AdministrativeClosureEvidence = {
  contractVersion: 1;
  closedAt: string;
  reasonCode: "operator_review" | "historical_cleanup";
  previousOutcome: "outcome_unknown";
  guarantee: "no_further_effect";
  priorEffect: "none" | "may_have_occurred" | "unknown";
  bridge: { pluginVersion: string; bindingFingerprint: string; epoch: string };
  attempts: Array<{ attemptId: string; epoch: string; verdict: string; settledAgoMs?: number }>;
  legacy?: { requireFence: true; strictForMs: number; unfencedInFlight: 0 };
  observation:
    | { kind: "note-sha256"; sha256: string; matches?: "before" | "after" | "neither" }
    | { kind: "note-absent" }
    | { kind: "unavailable" };
};

export type ObsidianNoteReplaceProjection = {
  contractVersion: 1;
  kind: string;
  publicIdempotencyKey: string;
  intentDigest: string;
  proof: Record<string, unknown>;
  normalizationProtectedFrontmatterKeys?: string[];
  /** Governed Base plans: Obsidian engine check made before sealing. */
  engineCheck?: Record<string, unknown>;
};

export type ObsidianNoteReplacePlan = {
  operationId: string;
  idempotencyKey: string;
  requestDigest: string;
  datePreparation?: import("./contract.js").OperationReceipt["datePreparation"];
  frontmatterFormat?: import("./contract.js").OperationReceipt["frontmatterFormat"];
  idempotencyIdentity?: string;
  projection?: ObsidianNoteReplaceProjection;
  path: string;
  beforeSha256: string;
  afterSha256: string;
  nextContent: string;
  filesystem?: {
    policyDigest: string;
    beforeContent?: string;
    projectedSha256?: string;
    stagedIdentity?: string;
    stagedSha256?: string;
    stagedContent?: string;
    durabilityManagedKeys?: readonly string[];
    durabilitySkippedReason?: "size_budget";
    publicationConfirmed?: true;
    localStage?: true;
    localStageMode?: "exchange" | "legacy";
    stagedDiskPath?: string;
    backupVerified?: true;
    witnessesCleaned?: true;
    exchangeRollback?: { identity: string; sha256: string; bytesBase64: string };
    displacedObservation?: { sha256: string; bytesBase64: string };
    displacedEditRecoverable?: true;
    // Private evidence. null means publication was followed by absence.
    divergentObservation?: { sha256: string; bytesBase64: string; modifiedAt?: string } | null;
    replacesConcurrentEdit?: import("./contract.js").ConcurrentEditReplacement;
    displacedSourceOperationId?: string;
    restoredByPlanRef?: string;
  };
  bindingFingerprint: string;
  status: ObsidianNoteReplaceStatus;
  createdAt: string;
  updatedAt: string;
  failure?: string;
  executionOwner?: {
    instanceId: string;
    attemptId: string;
  };
  modifiedTimeSettlementPolicy?: ModifiedTimeSettlementPolicy;
  executionStartedAtEpochMs?: number;
  settlementObservationStartedAtEpochMs?: number;
  // Persisted only after the CAS attempt has returned; no live executor remains.
  settlementDeferred?: {
    kind: "postflight" | "cas_conflict";
    recoveredFromUnknown: boolean;
    completionToken?: string;
  };
  modifiedTimeSettlementEvidence?: ModifiedTimeSettlementEvidence;
  effectProof?: OperationProof;
  effectTracking?: EffectTracking;
  administrativeClosure?: AdministrativeClosureEvidence;
};

export type TextPatchProposalIdentity = {
  id: string;
  intentDigest: string;
  publicIdempotencyKey: string;
  path: string;
  beforeSha256: string;
  bindingFingerprint: string;
};

export type TextPatchProposalTrace = TextPatchProposalIdentity & {
  operationId: string | null;
  planRef: string | null;
  planDigest: string | null;
  terminalStatus: ObsidianNoteReplaceStatus | null;
};

export type TextPatchProposalSeal = {
  identity: TextPatchProposalIdentity;
  reference: (plan: ObsidianNoteReplacePlan) => { planRef: string; planDigest: string };
};

type NewPlan = Omit<ObsidianNoteReplacePlan, "operationId" | "status" | "createdAt" | "updatedAt">;

export class ObsidianNoteReplaceConcurrencyError extends Error {
  constructor() {
    super("The note replacement state changed concurrently.");
  }
}

export function displacedFilesystemEdit(plan: ObsidianNoteReplacePlan) {
  return plan.status === "outcome_unknown" && plan.filesystem?.displacedEditRecoverable
    ? plan.filesystem.displacedObservation : undefined;
}

export function replacedConcurrentEdit(plan: ObsidianNoteReplacePlan) {
  if (plan.filesystem?.restoredByPlanRef) return undefined;
  const observed = plan.filesystem?.divergentObservation;
  if (displacedFilesystemEdit(plan)) {
    return observed && observed.sha256 !== plan.filesystem?.stagedSha256
      ? { sha256: observed.sha256, observedAt: plan.updatedAt, modifiedAt: observed.modifiedAt } : undefined;
  }
  return plan.filesystem?.replacesConcurrentEdit;
}

export function noteReplaceIdempotencyConflict(): McpError {
  return new McpError(
    BaseErrorCode.CONFLICT,
    "The idempotency key is already bound to a different note replacement.",
    { reason: "note_replace_idempotency_conflict" },
  );
}

export type ObsidianNoteReplaceJournalOptions = {
  now?: () => number;
  terminalRetentionMs?: number;
  trackUpstreamDurability?: boolean;
  plannedRetentionMs?: number;
  proposalConflictRetentionMs?: number;
  proposalTraceRetentionMs?: number;
  purgeIntervalMs?: number;
  executionLeaseMs?: number;
  executionSweepIntervalMs?: number;
  sqliteBusyTimeoutMs?: number;
  startupRetryWindowMs?: number;
  startupRetryDelayMs?: number;
  filesystemWitnessesAbsent?: (plan: ObsidianNoteReplacePlan) => boolean;
};

export type PendingOperationKind =
  | "obsidian.operation.revert"
  | typeof FILESYSTEM_OPERON_PROJECTION
  | "obsidian.note.replace"
  | "obsidian.frontmatter.patch"
  | "obsidian.base.formula.patch"
  | "obsidian.base.config.patch"
  | "obsidian.canvas.patch"
  | "obsidian.text.patch"
  | "obsidian.note.move"
  | "obsidian.note.delete"
  | "obsidian.note.create"
  | "obsidian.base.create"
  | "obsidian.canvas.create"
  | "obsidian.base.rows.patch"
  | "obsidian.asset.import";

export type PendingOperationRow = {
  operationId: string;
  status: "planned" | "applying" | "outcome_unknown";
  createdAt: string;
  updatedAt: string;
  operationKind: PendingOperationKind;
};

export type PendingOperationRowsInput = {
  /**
   * The operation kind assigned by the owning journal when its private row has
   * no admitted projection kind.
   */
  fallbackOperationKind: PendingOperationKind;
  /** Projection kinds that are valid for this specific owning journal. */
  admittedProjectionKinds: readonly PendingOperationKind[];
  /** Only the Note journal owns native rows without a projection envelope. */
  allowUnprojectedFallback: boolean;
  limit: number;
  operationKind?: PendingOperationKind;
  status?: PendingOperationRow["status"];
  createdBefore?: string;
  after?: Pick<
    PendingOperationRow,
    "updatedAt" | "operationKind" | "operationId"
  >;
};

export type PendingOperationRowsPage = {
  rows: PendingOperationRow[];
  hasMore: boolean;
};

const STABLE_TERMINAL = new Set<ObsidianNoteReplaceStatus>([
  "committed",
  "conflict",
  "rejected",
  "failed",
  "expired",
]);

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_STARTUP_RETRY_WINDOW_MS = 15_000;
const SQLITE_STARTUP_RETRY_DELAY_MS = 50;
const MAX_PENDING_OPERATION_ROWS_LIMIT = 100;
export const DURABILITY_IMAGE_BYTES = 256 * 1024;
export const MAX_RETAINED_EVICTION_IMAGES = 2048;
export const DURABILITY_WINDOW_MS = 24 * 60 * 60 * 1000;

export type DurabilityImage = {
  sequence: number;
  operationId: string;
  path: string;
  beforeHash: string;
  afterHash: string;
  before: string | null;
  written: string;
  managedKeys: string;
  reverts: string | null;
};

export const NOTE_REPLACE_TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
function isTransientSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const sqliteError = error as Error & {
    code?: string;
    errcode?: number;
  };
  return (
    sqliteError.errcode === 5 ||
    sqliteError.errcode === 6 ||
    /SQLITE_(?:BUSY|LOCKED)|database(?: table| schema)? is locked/iu.test(
      `${sqliteError.code ?? ""} ${sqliteError.message}`,
    )
  );
}

function waitSynchronously(milliseconds: number): void {
  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    0,
    0,
    milliseconds,
  );
}

function sameRequestInput(
  existing: ObsidianNoteReplacePlan,
  input: Pick<
    ObsidianNoteReplacePlan,
    "path" | "afterSha256" | "idempotencyIdentity"
  >,
): boolean {
  if (
    existing.idempotencyIdentity !== undefined ||
    input.idempotencyIdentity !== undefined
  ) {
    return (
      existing.path === input.path &&
      existing.idempotencyIdentity !== undefined &&
      existing.idempotencyIdentity === input.idempotencyIdentity
    );
  }
  return (
    existing.path === input.path && existing.afterSha256 === input.afterSha256
  );
}

export class ObsidianNoteReplaceJournal {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly terminalRetentionMs: number;
  private readonly plannedRetentionMs: number;
  private readonly proposalConflictRetentionMs: number;
  private readonly proposalTraceRetentionMs: number;
  private readonly purgeIntervalMs: number;
  private readonly executionLeaseMs: number;
  private readonly executionSweepIntervalMs: number;
  private readonly sqliteBusyTimeoutMs: number;
  private readonly startupRetryWindowMs: number;
  private readonly startupRetryDelayMs: number;
  private readonly filesystemWitnessesAbsent?: ObsidianNoteReplaceJournalOptions["filesystemWitnessesAbsent"];
  private readonly executionOwner = { instanceId: randomUUID() };
  private nextPurgeAt = 0;
  private nextExecutionSweepAt = 0;
  private walCheckpointRequired = false;
  private closed = false;

  constructor(
    readonly databasePath: string,
    private readonly options: ObsidianNoteReplaceJournalOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.filesystemWitnessesAbsent = options.filesystemWitnessesAbsent;
    this.terminalRetentionMs =
      options.terminalRetentionMs ?? NOTE_REPLACE_TERMINAL_RETENTION_MS;
    this.plannedRetentionMs = options.plannedRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
    this.proposalConflictRetentionMs = options.proposalConflictRetentionMs ?? 90 * 24 * 60 * 60 * 1000;
    this.proposalTraceRetentionMs = options.proposalTraceRetentionMs ?? 365 * 24 * 60 * 60 * 1000;
    this.purgeIntervalMs = options.purgeIntervalMs ?? 60 * 60 * 1000;
    this.executionLeaseMs = options.executionLeaseMs ?? 30_000;
    this.executionSweepIntervalMs = options.executionSweepIntervalMs ?? 1_000;
    this.sqliteBusyTimeoutMs = Math.max(
      1,
      Math.floor(options.sqliteBusyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS),
    );
    this.startupRetryWindowMs = Math.max(
      this.sqliteBusyTimeoutMs,
      Math.floor(
        options.startupRetryWindowMs ?? SQLITE_STARTUP_RETRY_WINDOW_MS,
      ),
    );
    this.startupRetryDelayMs = Math.max(
      1,
      Math.floor(options.startupRetryDelayMs ?? SQLITE_STARTUP_RETRY_DELAY_MS),
    );
    mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(databasePath);
    try {
      // This policy must exist before WAL negotiation, schema creation, lease
      // writes, or any other statement that can encounter another MCP process.
      this.db.exec(`PRAGMA busy_timeout=${this.sqliteBusyTimeoutMs}`);
      this.initializeWithContentionRetry();
    } catch (error) {
      this.db.close();
      throw error;
    }
    for (const privatePath of [
      databasePath,
      `${databasePath}-wal`,
      `${databasePath}-shm`,
    ]) {
      if (!existsSync(privatePath)) continue;
      try {
        chmodSync(privatePath, 0o600);
      } catch {
        // Windows ACLs remain authoritative when POSIX modes are unavailable.
      }
    }
  }

  private initializeWithContentionRetry(): void {
    const deadline = Date.now() + this.startupRetryWindowMs;
    for (;;) {
      try {
        this.db.exec("PRAGMA journal_mode=WAL");
        this.db.exec("PRAGMA synchronous=FULL");
        this.db.exec("PRAGMA secure_delete=ON");
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS obsidian_note_replace_plans (
            operation_id TEXT PRIMARY KEY,
            idempotency_key TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `);
        if (this.options.trackUpstreamDurability) this.db.exec(`
          DROP INDEX IF EXISTS obsidian_filesystem_content_history;
          DROP INDEX IF EXISTS obsidian_upstream_durability_queue;
          DROP INDEX IF EXISTS obsidian_upstream_evictions;
          CREATE TABLE IF NOT EXISTS obsidian_upstream_images (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL UNIQUE,
            binding TEXT NOT NULL, path TEXT NOT NULL, committed_at TEXT NOT NULL,
            before_hash TEXT NOT NULL, after_hash TEXT NOT NULL,
            written TEXT NOT NULL, managed_keys TEXT NOT NULL, recovery_expired INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE INDEX IF NOT EXISTS obsidian_upstream_path ON obsidian_upstream_images(binding, path, sequence);
          CREATE TABLE IF NOT EXISTS obsidian_upstream_observations (
            operation_id TEXT PRIMARY KEY, checked_pass_at TEXT NOT NULL, status TEXT NOT NULL,
            evidence_pass_at TEXT, present_passes INTEGER NOT NULL, evicted_at TEXT, reason TEXT, degraded_at TEXT
          ) STRICT;
        `);
        if (this.options.trackUpstreamDurability) {
          for (const [table, column, definition] of [
            ["obsidian_upstream_observations", "reason", "TEXT"],
            ["obsidian_upstream_observations", "degraded_at", "TEXT"],
            ["obsidian_upstream_images", "recovery_expired", "INTEGER NOT NULL DEFAULT 0"],
          ] as const) {
            const hasColumn = () => this.db.prepare(`PRAGMA table_info(${table})`).all()
              .some(entry => entry.name === column);
            if (hasColumn()) continue;
            try {
              this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
            } catch (error) {
              if (!hasColumn()) throw error;
            }
          }
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS operon_filesystem_recovery_keys (
            idempotency_key TEXT PRIMARY KEY,
            operation_id TEXT NOT NULL REFERENCES obsidian_note_replace_plans(operation_id) ON DELETE CASCADE
          ) STRICT
        `);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS obsidian_text_patch_proposals (
            id TEXT PRIMARY KEY,
            intent_digest TEXT NOT NULL,
            public_key TEXT NOT NULL UNIQUE,
            path TEXT NOT NULL,
            before_sha256 TEXT NOT NULL,
            binding_fingerprint TEXT NOT NULL,
            operation_id TEXT UNIQUE,
            plan_ref TEXT,
            plan_digest TEXT,
            terminal_status TEXT,
            retained_since TEXT,
            CHECK (
              (operation_id IS NULL AND plan_ref IS NULL AND plan_digest IS NULL AND terminal_status IS 'conflict')
              OR (operation_id IS NOT NULL AND plan_ref IS NOT NULL AND plan_digest IS NOT NULL)
            )
          ) STRICT
        `);
        this.ensureProposalRetentionColumn();
        this.db.exec(`
          CREATE TRIGGER IF NOT EXISTS obsidian_text_patch_proposal_trace_on_purge
          AFTER DELETE ON obsidian_note_replace_plans
          BEGIN
            UPDATE obsidian_text_patch_proposals
            SET terminal_status = OLD.status, retained_since = OLD.updated_at
            WHERE operation_id = OLD.operation_id;
          END;
          DROP TRIGGER IF EXISTS obsidian_text_patch_proposal_retention;
        `);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS obsidian_note_replace_runtime_leases (
            instance_id TEXT PRIMARY KEY,
            heartbeat_at TEXT NOT NULL,
            expires_at TEXT
          )
        `);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS obsidian_date_preparation_fences (
            target_digest TEXT PRIMARY KEY,
            attempt_id TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `);
        // Released preparation locks keep their review evidence (no note content).
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS obsidian_date_preparation_fence_reviews (
            target_digest TEXT NOT NULL,
            attempt_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            reviewed_at TEXT NOT NULL,
            evidence_json TEXT NOT NULL,
            PRIMARY KEY (target_digest, attempt_id)
          )
        `);
        this.ensureExecutionLeaseExpiryColumn();
        this.ensureDatePreparationFenceEpochColumn();
        this.renewExecutionLease();
        this.markInterruptedPlans();
        this.maybePurgeTerminalPlans();
        return;
      } catch (error) {
        if (!isTransientSqliteContention(error) || Date.now() >= deadline) {
          throw error;
        }
        waitSynchronously(
          Math.min(
            this.startupRetryDelayMs,
            Math.max(1, deadline - Date.now()),
          ),
        );
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.markOwnedPlansInterrupted();
    this.db
      .prepare(
        "DELETE FROM obsidian_note_replace_runtime_leases WHERE instance_id = ?",
      )
      .run(this.executionOwner.instanceId);
    this.db.close();
  }

  renewExecutionLease(): void {
    if (this.closed) return;
    const now = this.now();
    const heartbeatAt = new Date(now).toISOString();
    const expiresAt = new Date(now + this.executionLeaseMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO obsidian_note_replace_runtime_leases
           (instance_id, heartbeat_at, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(instance_id) DO UPDATE SET
           heartbeat_at = excluded.heartbeat_at,
           expires_at = excluded.expires_at`,
      )
      .run(this.executionOwner.instanceId, heartbeatAt, expiresAt);
  }

  /** A dispatched FDM preparation is never automatically replayed after an
   * uncertain response, including after restart. The target is stored hashed. */
  hasDatePreparationFence(targetDigest: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM obsidian_date_preparation_fences WHERE target_digest = ?").get(targetDigest);
  }

  /** The attempt id doubles as the Bridge effect-fence token when an epoch is known. */
  acquireDatePreparationFence(targetDigest: string, fenceEpoch?: string): string | undefined {
    const attempt = randomUUID();
    const result = this.db.prepare("INSERT OR IGNORE INTO obsidian_date_preparation_fences (target_digest, attempt_id, created_at, fence_epoch) VALUES (?, ?, ?, ?)")
      .run(targetDigest, attempt, new Date(this.now()).toISOString(), fenceEpoch ?? null);
    return Number(result.changes) === 1 ? attempt : undefined;
  }

  getDatePreparationFence(targetDigest: string): { attemptId: string; createdAt: string; fenceEpoch?: string } | undefined {
    const row = this.db.prepare("SELECT attempt_id, created_at, fence_epoch FROM obsidian_date_preparation_fences WHERE target_digest = ?")
      .get(targetDigest) as { attempt_id: string; created_at: string; fence_epoch: string | null } | undefined;
    return row ? { attemptId: row.attempt_id, createdAt: row.created_at, ...(row.fence_epoch ? { fenceEpoch: row.fence_epoch } : {}) } : undefined;
  }

  getDatePreparationFenceReview(targetDigest: string): { attemptId: string; reviewedAt: string; evidence: unknown } | undefined {
    const row = this.db.prepare("SELECT attempt_id, reviewed_at, evidence_json FROM obsidian_date_preparation_fence_reviews WHERE target_digest = ? ORDER BY reviewed_at DESC LIMIT 1")
      .get(targetDigest) as { attempt_id: string; reviewed_at: string; evidence_json: string } | undefined;
    return row ? { attemptId: row.attempt_id, reviewedAt: row.reviewed_at, evidence: JSON.parse(row.evidence_json) } : undefined;
  }

  /** Atomically release one exact preparation lock and keep its review evidence. */
  resolveDatePreparationFence(targetDigest: string, attempt: string, evidence: unknown): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT created_at FROM obsidian_date_preparation_fences WHERE target_digest = ? AND attempt_id = ?")
        .get(targetDigest, attempt) as { created_at: string } | undefined;
      if (!row) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db.prepare("INSERT INTO obsidian_date_preparation_fence_reviews (target_digest, attempt_id, created_at, reviewed_at, evidence_json) VALUES (?, ?, ?, ?, ?)")
        .run(targetDigest, attempt, row.created_at, new Date(this.now()).toISOString(), JSON.stringify(evidence));
      this.db.prepare("DELETE FROM obsidian_date_preparation_fences WHERE target_digest = ? AND attempt_id = ?").run(targetDigest, attempt);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  releaseVerifiedDatePreparationFence(targetDigest: string, attempt: string): boolean {
    return Number(this.db.prepare("DELETE FROM obsidian_date_preparation_fences WHERE target_digest = ? AND attempt_id = ?").run(targetDigest, attempt).changes) === 1;
  }

  create(
    input: NewPlan,
    maximumActiveProjectionRows?: number,
  ): ObsidianNoteReplacePlan {
    this.maybePurgeTerminalPlans();
    const existing = this.getByIdempotencyKey(input.idempotencyKey);
    return this.insertPlan(input, existing, maximumActiveProjectionRows);
  }

  getTextPatchProposal(id: string): TextPatchProposalTrace | undefined {
    this.maybePurgeTerminalPlans();
    return this.selectTextPatchProposal(id);
  }

  private selectTextPatchProposal(id: string): TextPatchProposalTrace | undefined {
    return this.db.prepare(`SELECT id, intent_digest AS intentDigest, public_key AS publicIdempotencyKey,
      path, before_sha256 AS beforeSha256, binding_fingerprint AS bindingFingerprint,
      operation_id AS operationId, plan_ref AS planRef, plan_digest AS planDigest,
      terminal_status AS terminalStatus FROM obsidian_text_patch_proposals WHERE id = ?`)
      .get(id) as TextPatchProposalTrace | undefined;
  }

  recordTextPatchProposalConflict(identity: TextPatchProposalIdentity): void {
    this.insertTextPatchProposal(identity, null, null, "conflict");
  }

  createTextPatchProposalPlan(input: NewPlan, seal: TextPatchProposalSeal): ObsidianNoteReplacePlan {
    const { identity } = seal;
    if (identity.path !== input.path ||
        identity.beforeSha256 !== input.beforeSha256 ||
        identity.bindingFingerprint !== input.bindingFingerprint ||
        input.projection?.kind !== "obsidian.text.patch" ||
        input.projection.publicIdempotencyKey !== identity.publicIdempotencyKey) {
      throw new McpError(BaseErrorCode.CONFLICT, "The plan does not match the proposal identity.");
    }
    this.maybePurgeTerminalPlans();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A proposal conflict or expired trace also owns its ID. Never associate
      // an existing ordinary plan, even if a caller used this key before import existed.
      if (this.selectTextPatchProposal(identity.id) || this.selectByIdempotencyKey(input.idempotencyKey)) {
        throw noteReplaceIdempotencyConflict();
      }
      const plan = this.insertPlan(input);
      const reference = seal.reference(plan);
      this.insertTextPatchProposal(identity, plan.operationId, reference, null);
      this.db.exec("COMMIT");
      return plan;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private insertTextPatchProposal(
    identity: TextPatchProposalIdentity,
    operationId: string | null,
    reference: { planRef: string; planDigest: string } | null,
    terminalStatus: "conflict" | null,
  ): void {
    this.db.prepare(`INSERT INTO obsidian_text_patch_proposals
      (id, intent_digest, public_key, path, before_sha256, binding_fingerprint,
       operation_id, plan_ref, plan_digest, terminal_status, retained_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(identity.id, identity.intentDigest, identity.publicIdempotencyKey,
        identity.path, identity.beforeSha256, identity.bindingFingerprint,
        operationId, reference?.planRef ?? null, reference?.planDigest ?? null, terminalStatus,
        terminalStatus ? new Date(this.now()).toISOString() : null);
  }

  private insertPlan(
    input: NewPlan,
    existing?: ObsidianNoteReplacePlan,
    maximumActiveProjectionRows?: number,
  ): ObsidianNoteReplacePlan {
    if (existing) {
      if (!sameRequestInput(existing, input)) {
        throw noteReplaceIdempotencyConflict();
      }
      return existing;
    }
    if (
      maximumActiveProjectionRows !== undefined &&
      (!Number.isInteger(maximumActiveProjectionRows) ||
        maximumActiveProjectionRows < 1 ||
        maximumActiveProjectionRows > 100 ||
        !input.projection?.kind)
    ) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "Invalid operation capacity policy.",
      );
    }
    const now = new Date(this.now()).toISOString();
    const plan: ObsidianNoteReplacePlan = {
      ...input,
      operationId: randomUUID(),
      status: "planned",
      createdAt: now,
      updatedAt: now,
      effectTracking: { contractVersion: 1, untracked: false, attempts: [] },
    };
    const operon = input.projection?.kind === FILESYSTEM_OPERON_PROJECTION;
    const insertValues = maximumActiveProjectionRows === undefined
      ? operon ? "SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM operon_filesystem_recovery_keys WHERE idempotency_key = ?)"
        : "VALUES (?, ?, ?, ?, ?, ?)"
      : "SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM obsidian_note_replace_plans WHERE status IN ('planned','applying','outcome_unknown') AND json_extract(payload_json, '$.projection.kind') = ?) < ?";
    const inserted = this.db
      .prepare(
        `INSERT INTO obsidian_note_replace_plans
         (operation_id, idempotency_key, status, payload_json, created_at, updated_at)
         ${insertValues}
         ON CONFLICT(idempotency_key) DO NOTHING`,
      )
      .run(
        plan.operationId,
        plan.idempotencyKey,
        plan.status,
        JSON.stringify(plan),
        plan.createdAt,
        plan.updatedAt,
        ...(operon && maximumActiveProjectionRows === undefined ? [input.idempotencyKey] : []),
        ...(maximumActiveProjectionRows === undefined ? [] : [input.projection!.kind, maximumActiveProjectionRows]),
      );
    if (inserted.changes === 1) return plan;

    // Another process won the same-key race after our optimistic lookup.
    // SQLite serializes the conflicting insert; reload its durable winner
    // instead of surfacing a UNIQUE constraint as an MCP INTERNAL_ERROR.
    const winner = this.selectByIdempotencyKey(input.idempotencyKey);
    if (!winner) {
      if (operon && this.operonRecoveryOwner(input.idempotencyKey)) throw this.operonKeyConflict();
      if (maximumActiveProjectionRows !== undefined) {
        throw new McpError(
          BaseErrorCode.SERVICE_UNAVAILABLE,
          "Private operation capacity reached.",
          { reason: "operation_capacity_reached" },
        );
      }
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    if (!sameRequestInput(winner, input)) {
      throw noteReplaceIdempotencyConflict();
    }
    return winner;
  }

  private operonRecoveryOwner(key: string) {
    const row = this.db.prepare("SELECT operation_id FROM operon_filesystem_recovery_keys WHERE idempotency_key = ?").get(key);
    return row?.operation_id;
  }

  private operonKeyConflict() {
    return new McpError(BaseErrorCode.CONFLICT, "The Operon idempotency key is already in use.", { reasonCode: "idempotency_key_reused" });
  }

  bindOperonRecoveryKey(operationId: string, key: string) {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const owner = this.operonRecoveryOwner(key);
      if ((owner && owner !== operationId) || this.selectByIdempotencyKey(key)) throw this.operonKeyConflict();
      if (!owner) this.db.prepare("INSERT INTO operon_filesystem_recovery_keys VALUES (?, ?)").run(key, operationId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get(operationId: string): ObsidianNoteReplacePlan | undefined {
    this.maybeMarkInterruptedPlans();
    this.maybePurgeTerminalPlans();
    return this.readPlan(operationId);
  }

  upstreamDurabilityQueue(binding: string, pull: { startedAt: string; completedAt: string }): DurabilityImage[] {
    // Select the batch before reading any note images or extracting JSON.
    return this.db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT i.operation_id, coalesce(o.checked_pass_at, '') AS last_checked, i.sequence
      FROM obsidian_upstream_images i LEFT JOIN obsidian_upstream_observations o USING(operation_id)
      WHERE i.binding = ? AND i.committed_at < ? AND i.committed_at >= ?
        AND coalesce(o.checked_pass_at, '') < ? AND o.evicted_at IS NULL
      ORDER BY last_checked, i.sequence LIMIT 8
    )
    SELECT i.sequence, i.operation_id AS operationId, i.path, i.before_hash AS beforeHash,
      i.after_hash AS afterHash, i.written, i.managed_keys AS managedKeys,
      json_extract(p.payload_json, '$.filesystem.beforeContent') AS before,
      json_extract(p.payload_json, '$.projection.proof.revertsOperationId') AS reverts
      FROM candidates c JOIN obsidian_upstream_images i USING(operation_id)
      JOIN obsidian_note_replace_plans p USING(operation_id)
      ORDER BY c.last_checked, c.sequence`)
      .all(binding, pull.startedAt, new Date(this.now() - DURABILITY_WINDOW_MS).toISOString(), pull.completedAt) as DurabilityImage[];
  }

  relatedFilesystemImages(binding: string, image: DurabilityImage, earlier: boolean): DurabilityImage[] {
    const order = earlier ? "DESC" : "ASC";
    const operator = earlier ? "<" : ">";
    return this.db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT operation_id FROM obsidian_upstream_images
      WHERE binding = ? AND path = ? AND recovery_expired = 0 AND sequence ${operator} ? ORDER BY sequence ${order} LIMIT 9
    )
    SELECT i.sequence, i.operation_id AS operationId, i.path, i.before_hash AS beforeHash,
      i.after_hash AS afterHash, i.written, i.managed_keys AS managedKeys,
      json_extract(p.payload_json, '$.filesystem.beforeContent') AS before,
      json_extract(p.payload_json, '$.projection.proof.revertsOperationId') AS reverts
      FROM candidates c JOIN obsidian_upstream_images i USING(operation_id)
      JOIN obsidian_note_replace_plans p USING(operation_id)
      ORDER BY i.sequence ${order}`).all(binding, image.path, image.sequence) as DurabilityImage[];
  }

  durabilityStatus(operationId: string, skippedReason?: string):
    Pick<OperationReceipt, "durability" | "durabilityObservation" | "durabilityMonitoringEndsAt" | "durabilityReason"> {
    const row = this.options.trackUpstreamDurability ? this.db.prepare(`
      SELECT i.operation_id, i.committed_at, i.recovery_expired, o.checked_pass_at, o.status, o.evidence_pass_at, o.present_passes, o.reason
      FROM obsidian_upstream_images i LEFT JOIN obsidian_upstream_observations o USING(operation_id)
      WHERE i.operation_id = ?`).get(operationId) : undefined;
    if (!row) return { durability: "unknown", ...(skippedReason ? { durabilityReason: skippedReason } : {}) };
    const endsAt = Date.parse(String(row.committed_at)) + DURABILITY_WINDOW_MS;
    const expired = this.now() >= endsAt && row.status !== "evicted_upstream";
    return {
      durability: expired ? "unknown" : (row.status as OperationDurability | null) ?? "pending_upstream",
      durabilityMonitoringEndsAt: new Date(endsAt).toISOString(),
      ...(expired ? { durabilityReason: "observation_window_expired" } :
        row.recovery_expired ? { durabilityReason: "recovery_image_expired" } :
        typeof row.reason === "string" ? { durabilityReason: row.reason } : {}),
      ...(row.checked_pass_at ? { durabilityObservation: {
        checkedPassAt: String(row.checked_pass_at), evidencePassAt: row.evidence_pass_at as string | null,
        presentPasses: Number(row.present_passes),
      } } : {}),
    };
  }

  recentUpstreamObservations(binding: string, cutoff: string) {
    const row = this.db.prepare(`SELECT
      count(*) FILTER (WHERE o.evicted_at >= ?) AS evictions,
      count(*) FILTER (WHERE o.degraded_at >= ?) AS degradations
      FROM obsidian_upstream_observations o JOIN obsidian_upstream_images i USING(operation_id)
      WHERE i.binding = ?`).get(cutoff, cutoff, binding);
    return { recentEvictions: Number(row?.evictions ?? 0), recentDegradations: Number(row?.degradations ?? 0) };
  }

  private readPlan(operationId: string): ObsidianNoteReplacePlan | undefined {
    const row = this.db
      .prepare(
        "SELECT payload_json FROM obsidian_note_replace_plans WHERE operation_id = ?",
      )
      .get(operationId) as { payload_json: string } | undefined;
    return row
      ? (JSON.parse(row.payload_json) as ObsidianNoteReplacePlan)
      : undefined;
  }

  getByIdempotencyKey(key: string): ObsidianNoteReplacePlan | undefined {
    this.maybeMarkInterruptedPlans();
    this.maybePurgeTerminalPlans();
    return this.selectByIdempotencyKey(key);
  }

  private selectByIdempotencyKey(key: string): ObsidianNoteReplacePlan | undefined {
    const row = this.db
      .prepare(
        "SELECT payload_json FROM obsidian_note_replace_plans WHERE idempotency_key = ?",
      )
      .get(key) as { payload_json: string } | undefined;
    return row
      ? (JSON.parse(row.payload_json) as ObsidianNoteReplacePlan)
      : undefined;
  }

  /**
   * Read the bounded operation-cockpit projection without parsing a private
   * plan in JavaScript. This intentionally does not renew leases, sweep
   * interrupted work, purge retention, or checkpoint the journal.
   */
  listPendingOperationRows(
    input: PendingOperationRowsInput,
  ): PendingOperationRowsPage {
    this.assertOpen();
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > MAX_PENDING_OPERATION_ROWS_LIMIT
    ) {
      throw new RangeError(
        `Pending operation row limit must be an integer from 1 to ${MAX_PENDING_OPERATION_ROWS_LIMIT}.`,
      );
    }

    if (
      input.admittedProjectionKinds.length < 1 ||
      input.admittedProjectionKinds.length > 12 ||
      new Set(input.admittedProjectionKinds).size !==
        input.admittedProjectionKinds.length
    ) {
      throw new RangeError(
        "Pending operation projection kinds must be a non-empty unique bounded set.",
      );
    }

    const projectionKind = "json_extract(payload_json, '$.projection.kind')";
    const admittedPlaceholders = input.admittedProjectionKinds
      .map(() => "?")
      .join(", ");
    const operationKind = `COALESCE(${projectionKind}, ?)`;
    const parameters: Array<string | number> = [
      input.fallbackOperationKind,
      ...input.admittedProjectionKinds,
    ];
    const filters: string[] = [];
    if (input.operationKind) { filters.push("operation_kind = ?"); parameters.push(input.operationKind); }
    if (input.status) { filters.push("status = ?"); parameters.push(input.status); }
    if (input.createdBefore) { filters.push("created_at <= ?"); parameters.push(input.createdBefore); }
    let afterClause = "";
    if (input.after) {
      filters.push(`(updated_at < ?
          OR (updated_at = ? AND operation_kind > ?)
          OR (updated_at = ? AND operation_kind = ? AND operation_id > ?))`);
      parameters.push(
        input.after.updatedAt,
        input.after.updatedAt,
        input.after.operationKind,
        input.after.updatedAt,
        input.after.operationKind,
        input.after.operationId,
      );
    }
    if (filters.length) afterClause = `WHERE ${filters.join(" AND ")}`;
    parameters.push(input.limit + 1);
    const rows = this.db
      .prepare(
        `WITH pending_operations AS (
           SELECT operation_id, status, created_at, updated_at,
                  ${operationKind} AS operation_kind
           FROM obsidian_note_replace_plans
           WHERE status IN ('planned', 'applying', 'outcome_unknown')
             AND (
               ${projectionKind} IN (${admittedPlaceholders})
               ${input.allowUnprojectedFallback ? "OR json_type(payload_json, '$.projection') IS NULL" : ""}
             )
         )
         SELECT operation_id, status, created_at, updated_at, operation_kind
         FROM pending_operations
         ${afterClause}
         ORDER BY updated_at DESC, operation_kind ASC, operation_id ASC
         LIMIT ?`,
      )
      .all(...parameters) as Array<{
      operation_id: string;
      status: PendingOperationRow["status"];
      created_at: string;
      updated_at: string;
      operation_kind: PendingOperationKind;
    }>;
    const hasMore = rows.length > input.limit;
    return {
      rows: rows.slice(0, input.limit).map((row) => ({
        operationId: row.operation_id,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        operationKind: row.operation_kind,
      })),
      hasMore,
    };
  }

  transition(
    operationId: string,
    expected: ObsidianNoteReplaceStatus[],
    next: ObsidianNoteReplaceStatus,
    failure?: string,
    expectedExecutionAttemptId?: string,
  ): ObsidianNoteReplacePlan {
    return this.transitionInternal(
      operationId,
      expected,
      next,
      failure,
      expectedExecutionAttemptId,
      false,
      undefined,
    );
  }

  beginModifiedTimeSettlementObservation(
    operationId: string,
    expected: Array<"applying" | "outcome_unknown">,
    expectedExecutionAttemptId?: string,
  ): ObsidianNoteReplacePlan {
    this.maybePurgeTerminalPlans();
    const current = this.get(operationId);
    if (!current || !expected.some((status) => status === current.status)) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    if (
      current.status === "applying" &&
      (!expectedExecutionAttemptId ||
        current.executionOwner?.attemptId !== expectedExecutionAttemptId)
    ) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    if (current.settlementObservationStartedAtEpochMs !== undefined) {
      return current;
    }
    const updated: ObsidianNoteReplacePlan = {
      ...current,
      settlementObservationStartedAtEpochMs: this.now(),
      updatedAt: new Date(this.now()).toISOString(),
    };
    const placeholders = expected.map(() => "?").join(", ");
    const result = this.db
      .prepare(
        `UPDATE obsidian_note_replace_plans
         SET payload_json = ?, updated_at = ?
         WHERE operation_id = ? AND status IN (${placeholders})
           AND payload_json = ?`,
      )
      .run(
        JSON.stringify(updated),
        updated.updatedAt,
        operationId,
        ...expected,
        JSON.stringify(current),
      );
    if (Number(result.changes) !== 1) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    return updated;
  }

  recordFilesystemStage(operationId: string, attemptId: string, stagedIdentity: string, stagedSha256: string,
    stagedContent?: string, localStageMode?: "exchange" | "legacy", stagedDiskPath?: string, durabilityManagedKeys?: readonly string[]): void {
    this.updateFilesystemAttempt(operationId, attemptId, { stagedIdentity, stagedSha256, stagedContent,
      ...(stagedContent === undefined ? {} : { localStage: true, localStageMode, stagedDiskPath, durabilityManagedKeys }) });
  }

  confirmFilesystemPublication(operationId: string, attemptId: string): void {
    this.updateFilesystemAttempt(operationId, attemptId, { publicationConfirmed: true });
  }

  recordFilesystemDivergence(operationId: string, observation: Exclude<NonNullable<ObsidianNoteReplacePlan["filesystem"]>["divergentObservation"], undefined>,
    displacedObservation?: { sha256: string; bytesBase64: string }, disposition?: "conflict" | "restore-displaced"): void {
    this.transitionInternal(operationId, ["applying", "outcome_unknown"], disposition === "conflict" ? "conflict" : "outcome_unknown",
      "headless_postflight_diverged", undefined, true, undefined, undefined, { divergentObservation: observation, displacedObservation,
        ...(disposition === "restore-displaced" ? { displacedEditRecoverable: true } : {}) });
  }

  settleUnpublishedFilesystem(operationId: string, status: "conflict" | "failed", reason = "headless_not_published"): void {
    this.transitionInternal(operationId, ["applying", "outcome_unknown"], status,
      reason, undefined, true, undefined);
  }

  settleUnstagedFilesystemRecovery(operationId: string, reason = "The note changed before the interrupted operation reached publication."): ObsidianNoteReplacePlan {
    return this.transitionInternal(operationId, ["outcome_unknown"], "conflict",
      reason, undefined, false, undefined,
      undefined, undefined, true);
  }

  settleFilesystemLockBusy(plan: ObsidianNoteReplacePlan): void {
    const current = this.get(plan.operationId);
    const attemptId = plan.executionOwner?.attemptId;
    if (!current || !attemptId || current.filesystem?.stagedIdentity) return;
    const ownsAttempt = current.status === "applying" && current.executionOwner?.attemptId === attemptId;
    const interruptedAttempt = current.status === "outcome_unknown" && current.executionStartedAtEpochMs === plan.executionStartedAtEpochMs &&
      current.effectTracking?.attempts.at(-1)?.attemptId === attemptId;
    if (ownsAttempt || interruptedAttempt) {
      this.transitionInternal(plan.operationId, [current.status], "failed", HEADLESS_VAULT_LOCK_BUSY, attemptId, false, undefined);
    }
  }

  recordFilesystemExchangeRollback(operationId: string, displaced: NonNullable<NonNullable<ObsidianNoteReplacePlan["filesystem"]>["exchangeRollback"]>): void {
    const row = this.get(operationId);
    if (!row?.filesystem || !["applying", "outcome_unknown"].includes(row.status)) throw new ObsidianNoteReplaceConcurrencyError();
    const updated = { ...row, filesystem: { ...row.filesystem, exchangeRollback: displaced } };
    const result = this.db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE operation_id = ? AND payload_json = ?")
      .run(JSON.stringify(updated), operationId, JSON.stringify(row));
    if (Number(result.changes) !== 1) throw new ObsidianNoteReplaceConcurrencyError();
  }

  interruptedFilesystemReplacements(): string[] {
    const rows = this.db.prepare(`SELECT operation_id FROM obsidian_note_replace_plans
      WHERE (status IN ('applying', 'outcome_unknown') OR
        (status = 'conflict' AND json_type(payload_json, '$.filesystem.divergentObservation') IS NOT NULL))
        AND json_extract(payload_json, '$.filesystem.localStage') = 1
        AND COALESCE(json_extract(payload_json, '$.projection.kind'), '') <> 'obsidian.note.create'
        AND json_type(payload_json, '$.filesystem.witnessesCleaned') IS NULL`).all();
    return rows.map(row => String(row.operation_id));
  }

  verifyFilesystemBackup(operationId: string): void {
    const row = this.get(operationId);
    if (!row?.filesystem || !["applying", "outcome_unknown"].includes(row.status)) throw new ObsidianNoteReplaceConcurrencyError();
    const updated = { ...row, filesystem: { ...row.filesystem, backupVerified: true } };
    const result = this.db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE operation_id = ? AND payload_json = ?")
      .run(JSON.stringify(updated), operationId, JSON.stringify(row));
    if (Number(result.changes) !== 1) throw new ObsidianNoteReplaceConcurrencyError();
  }

  confirmFilesystemWitnessCleanup(operationId: string): void {
    const row = this.get(operationId);
    if (!row?.filesystem || row.filesystem.divergentObservation === undefined) throw new ObsidianNoteReplaceConcurrencyError();
    const updated = { ...row, filesystem: { ...row.filesystem, witnessesCleaned: true } };
    const result = this.db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE operation_id = ? AND payload_json = ?")
      .run(JSON.stringify(updated), operationId, JSON.stringify(row));
    if (Number(result.changes) !== 1) throw new ObsidianNoteReplaceConcurrencyError();
  }

  private updateFilesystemAttempt(operationId: string, attemptId: string, evidence: Partial<NonNullable<ObsidianNoteReplacePlan["filesystem"]>>): void {
    const current = this.get(operationId);
    if (!current?.filesystem || current.status !== "applying" ||
        current.executionOwner?.attemptId !== attemptId) throw new ObsidianNoteReplaceConcurrencyError();
    const updated = { ...current, filesystem: { ...current.filesystem, ...evidence } };
    const result = this.db.prepare(
      "UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE operation_id = ? AND status = 'applying' AND payload_json = ?",
    ).run(JSON.stringify(updated), operationId, JSON.stringify(current));
    if (Number(result.changes) !== 1) throw new ObsidianNoteReplaceConcurrencyError();
  }

  deferSettlement(
    operationId: string,
    expectedExecutionAttemptId: string,
    deferred: NonNullable<ObsidianNoteReplacePlan["settlementDeferred"]>,
  ): ObsidianNoteReplacePlan {
    const current = this.get(operationId);
    if (
      !current ||
      current.status !== "applying" ||
      current.executionOwner?.attemptId !== expectedExecutionAttemptId ||
      current.settlementObservationStartedAtEpochMs === undefined
    ) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    const updated: ObsidianNoteReplacePlan = {
      ...current,
      settlementDeferred: deferred,
      updatedAt: new Date(this.now()).toISOString(),
    };
    const result = this.db
      .prepare(
        `UPDATE obsidian_note_replace_plans SET payload_json = ?, updated_at = ?
       WHERE operation_id = ? AND status = 'applying' AND payload_json = ?`,
      )
      .run(
        JSON.stringify(updated),
        updated.updatedAt,
        operationId,
        JSON.stringify(current),
      );
    if (Number(result.changes) !== 1)
      throw new ObsidianNoteReplaceConcurrencyError();
    return updated;
  }

  commitWithModifiedTimeSettlement(
    operationId: string,
    expected: Array<"applying" | "outcome_unknown">,
    evidence: ModifiedTimeSettlementEvidence,
    expectedExecutionAttemptId?: string,
  ): ObsidianNoteReplacePlan {
    return this.transitionInternal(
      operationId,
      expected,
      "committed",
      undefined,
      expectedExecutionAttemptId,
      expectedExecutionAttemptId === undefined,
      evidence,
    );
  }

  commitWithCompletionProof(
    operationId: string,
    expectedExecutionAttemptId: string,
    effectProof: OperationProof,
    settlementEvidence?: ModifiedTimeSettlementEvidence,
  ): ObsidianNoteReplacePlan {
    return this.transitionInternal(operationId, ['applying'], 'committed', undefined,
      expectedExecutionAttemptId, false, settlementEvidence, effectProof);
  }

  commitAfterVerifiedProof(
    operationId: string,
    expected: Array<"applying" | "outcome_unknown">,
    effectProof?: OperationProof,
  ): ObsidianNoteReplacePlan {
    return this.transitionInternal(
      operationId,
      expected,
      "committed",
      undefined,
      undefined,
      true,
      undefined,
      effectProof,
    );
  }

  /**
   * Record the effect-fence token of the live attempt BEFORE its dispatch. The
   * compare-and-set fails once the attempt no longer owns an applying plan, so
   * a stale executor never dispatches after an interruption sweep.
   */
  recordEffectAttempt(
    operationId: string,
    expectedExecutionAttemptId: string,
    fenceEpoch: string | undefined,
  ): ObsidianNoteReplacePlan {
    const current = this.get(operationId);
    if (
      !current ||
      current.status !== "applying" ||
      current.executionOwner?.attemptId !== expectedExecutionAttemptId
    ) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    const tracking: EffectTracking = current.effectTracking ?? {
      contractVersion: 1,
      // A historical plan may already have unrecorded dispatches.
      untracked: true,
      lastExecutionStartedAtEpochMs: current.executionStartedAtEpochMs,
      attempts: [],
    };
    if (tracking.attempts.some((item) => item.attemptId === expectedExecutionAttemptId)) {
      return current;
    }
    if (tracking.attempts.length >= MAX_RECORDED_EFFECT_ATTEMPTS) {
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "The operation reached its bounded number of write attempts.",
        { reason: "effect_attempt_limit_reached" },
      );
    }
    const updated: ObsidianNoteReplacePlan = {
      ...current,
      effectTracking: {
        ...tracking,
        attempts: [
          ...tracking.attempts,
          {
            attemptId: expectedExecutionAttemptId,
            ...(fenceEpoch ? { epoch: fenceEpoch } : {}),
            recordedAt: new Date(this.now()).toISOString(),
          },
        ],
      },
      updatedAt: new Date(this.now()).toISOString(),
    };
    const result = this.db
      .prepare(
        `UPDATE obsidian_note_replace_plans SET payload_json = ?, updated_at = ?
         WHERE operation_id = ? AND status = 'applying' AND payload_json = ?`,
      )
      .run(
        JSON.stringify(updated),
        updated.updatedAt,
        operationId,
        JSON.stringify(current),
      );
    if (Number(result.changes) !== 1) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    return updated;
  }

  /**
   * Administrative closure. The caller must have proven, through the Bridge
   * effect fence, that no recorded or legacy attempt can still produce an
   * effect. The compare-and-set on the exact observed payload fails if any
   * new attempt, recovery or reconciliation happened in between.
   */
  closeAdministratively(
    observed: ObsidianNoteReplacePlan,
    evidence: AdministrativeClosureEvidence,
  ): ObsidianNoteReplacePlan {
    this.assertOpen();
    if (observed.status !== "outcome_unknown") {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    const updated: ObsidianNoteReplacePlan = {
      ...observed,
      status: "reviewed_unverified",
      updatedAt: new Date(this.now()).toISOString(),
      executionOwner: undefined,
      nextContent: "",
      administrativeClosure: evidence,
    };
    const result = this.db
      .prepare(
        `UPDATE obsidian_note_replace_plans
         SET status = 'reviewed_unverified', payload_json = ?, updated_at = ?
         WHERE operation_id = ? AND status = 'outcome_unknown' AND payload_json = ?`,
      )
      .run(
        JSON.stringify(updated),
        updated.updatedAt,
        observed.operationId,
        JSON.stringify(observed),
      );
    if (Number(result.changes) !== 1) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    this.walCheckpointRequired = true;
    this.checkpointSensitiveFrames();
    return updated;
  }

  private transitionInternal(
    operationId: string,
    expected: ObsidianNoteReplaceStatus[],
    next: ObsidianNoteReplaceStatus,
    failure: string | undefined,
    expectedExecutionAttemptId: string | undefined,
    verifiedCommitWithoutOwner: boolean,
    settlementEvidence: ModifiedTimeSettlementEvidence | undefined,
    effectProof?: OperationProof,
    filesystemUpdate?: Partial<NonNullable<ObsidianNoteReplacePlan["filesystem"]>>,
    requireUnstagedFilesystem = false,
  ): ObsidianNoteReplacePlan {
    this.maybePurgeTerminalPlans();
    const current = this.get(operationId);
    if (!current || !expected.includes(current.status)) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    if (requireUnstagedFilesystem && (!current.filesystem || current.filesystem.stagedIdentity)) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    if (next === "committed" && current.filesystem?.divergentObservation !== undefined) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    if (
      current.status === "applying" &&
      !verifiedCommitWithoutOwner &&
      (!expectedExecutionAttemptId ||
        current.executionOwner?.attemptId !== expectedExecutionAttemptId)
    ) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    const nowMs = this.now();
    const stage = current.filesystem;
    const upstreamCommit = this.options.trackUpstreamDurability && next === "committed" &&
      stage?.stagedSha256 && (stage.stagedContent !== undefined || current.projection?.proof.restoreAbsence === true);
    const upstreamWithinBudget = upstreamCommit && Buffer.byteLength(stage?.beforeContent ?? "") +
      Buffer.byteLength(stage?.stagedContent ?? "") <= DURABILITY_IMAGE_BYTES;
    const retainUpstreamImage = upstreamCommit && upstreamWithinBudget;
    const updated: ObsidianNoteReplacePlan = {
      ...current,
      status: next,
      updatedAt: new Date(nowMs).toISOString(),
      ...(next === "applying"
        ? {
            executionOwner: {
              ...this.executionOwner,
              attemptId: randomUUID(),
            },
            executionStartedAtEpochMs: nowMs,
            settlementObservationStartedAtEpochMs: undefined,
            settlementDeferred: undefined,
            ...(current.effectTracking ||
            current.executionStartedAtEpochMs === undefined
              ? {
                  effectTracking: {
                    // A plan never executed before has no unrecorded dispatch.
                    ...(current.effectTracking ?? {
                      contractVersion: 1 as const,
                      untracked: false,
                      attempts: [],
                    }),
                    // A start this tracker did not see may have dispatched without a token.
                    untracked:
                      (current.effectTracking?.untracked ?? false) ||
                      current.executionStartedAtEpochMs !==
                        current.effectTracking?.lastExecutionStartedAtEpochMs,
                    lastExecutionStartedAtEpochMs: nowMs,
                  },
                }
              : {}),
          }
        : { executionOwner: undefined }),
      ...(settlementEvidence
        ? { modifiedTimeSettlementEvidence: settlementEvidence }
        : {}),
      ...(effectProof ? { effectProof } : {}),
      ...(current.filesystem ? { filesystem: { ...current.filesystem, ...filesystemUpdate,
        ...(STABLE_TERMINAL.has(next) ? { durabilityManagedKeys: undefined } : {}),
        ...(upstreamCommit && !upstreamWithinBudget ? { durabilitySkippedReason: "size_budget" as const } : {}),
        ...(STABLE_TERMINAL.has(next) && current.filesystem.divergentObservation === undefined && filesystemUpdate?.divergentObservation === undefined && !current.filesystem.exchangeRollback
          ? { stagedContent: undefined } : {}) } } : {}),
      ...(STABLE_TERMINAL.has(next) ? { nextContent: "" } : {}),
      ...(failure ? { failure } : { failure: undefined }),
    };
    const displacedSourceId = next === "committed" ? current.filesystem?.displacedSourceOperationId : undefined;
    if (displacedSourceId || retainUpstreamImage) {
      // A crash must expose both terminal rows or neither. Keep the original
      // bytes and record the exact restore that resolved the divergence.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.persistTransition(current, updated);
        if (retainUpstreamImage) {
          this.db.prepare(`INSERT INTO obsidian_upstream_images
            (operation_id, binding, path, committed_at, before_hash, after_hash, written, managed_keys)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(operationId, current.bindingFingerprint,
            stage!.stagedDiskPath ?? current.path, updated.updatedAt, current.beforeSha256, stage!.stagedSha256!,
            stage!.stagedContent ?? "", JSON.stringify(stage!.durabilityManagedKeys ?? []));
          // Keep 512 ordinary images (up to 128 MiB of published bytes).
          this.db.exec(`DELETE FROM obsidian_upstream_images WHERE operation_id IN (
            SELECT i.operation_id FROM obsidian_upstream_images i
            LEFT JOIN obsidian_upstream_observations o USING(operation_id)
            WHERE o.evicted_at IS NULL ORDER BY i.sequence DESC LIMIT -1 OFFSET 512
          );
            DELETE FROM obsidian_upstream_observations WHERE operation_id NOT IN
              (SELECT operation_id FROM obsidian_upstream_images);`);
        }
        const source = displacedSourceId ? this.readPlan(displacedSourceId) : undefined;
        if (source?.status === "outcome_unknown" && source.filesystem?.divergentObservation) {
          this.persistTransition(source, {
            ...source,
            status: "conflict",
            updatedAt: updated.updatedAt,
            filesystem: {
              ...source.filesystem,
              restoredByPlanRef: FILESYSTEM_REVERT_PLAN_PREFIX + operationId,
            },
          });
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } else {
      this.persistTransition(current, updated);
    }
    if (STABLE_TERMINAL.has(next)) {
      this.walCheckpointRequired = true;
      this.checkpointSensitiveFrames();
    }
    return updated;
  }

  private persistTransition(current: ObsidianNoteReplacePlan, updated: ObsidianNoteReplacePlan): void {
    const result = this.db
      .prepare(
        `UPDATE obsidian_note_replace_plans
         SET status = ?, payload_json = ?, updated_at = ?
         WHERE operation_id = ? AND status = ?
           AND payload_json = ?`,
      )
      .run(
        updated.status,
        JSON.stringify(updated),
        updated.updatedAt,
        current.operationId,
        current.status,
        JSON.stringify(current),
      );
    if (Number(result.changes) !== 1) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("The note replacement journal is closed.");
    }
  }

  private maybePurgeTerminalPlans(): void {
    if (this.walCheckpointRequired) this.checkpointSensitiveFrames();
    const now = this.now();
    if (now < this.nextPurgeAt) return;
    const cutoff = new Date(now - this.terminalRetentionMs).toISOString();
    const expiredAt = new Date(now).toISOString();
    // This atomic update fences an apply's planned -> applying transition.
    // Never expire an already dispatched or uncertain operation.
    const expired = this.plannedRetentionMs === 0 ? { changes: 0 } : this.db.prepare(`UPDATE obsidian_note_replace_plans
      SET status = 'expired', updated_at = ?,
          payload_json = json_set(payload_json, '$.status', 'expired', '$.updatedAt', ?, '$.nextContent', '')
      WHERE status = 'planned' AND created_at < ?
        AND NOT EXISTS (${BASE_BATCH_CHILD_OWNER} AND parent.status IN ('applying', 'outcome_unknown'))`)
      .run(expiredAt, expiredAt, new Date(now - this.plannedRetentionMs).toISOString());
    this.db.prepare(`DELETE FROM obsidian_note_replace_runtime_leases
      WHERE expires_at IS NOT NULL AND expires_at <= ?`).run(expiredAt);
    const result = this.db
      .prepare(
        `DELETE FROM obsidian_note_replace_plans
         WHERE status IN ('committed', 'conflict', 'rejected', 'failed', 'expired')
           AND NOT EXISTS (${BASE_BATCH_CHILD_OWNER})
           AND json_type(payload_json, '$.filesystem') IS NULL
           AND updated_at < ?`,
      )
      .run(cutoff);
    // Older traces had no timestamp. Give them a full window from the first
    // sweep after upgrade. Live and unresolved plans never enter this sweep.
    this.db.prepare(`UPDATE obsidian_text_patch_proposals SET retained_since = ?
      WHERE terminal_status IS NOT NULL AND retained_since IS NULL`).run(expiredAt);
    const purgedProposals = this.db.prepare(`DELETE FROM obsidian_text_patch_proposals
      WHERE (operation_id IS NULL AND retained_since < ?)
         OR (operation_id IS NOT NULL AND retained_since < ?)`)
      .run(new Date(now - this.proposalConflictRetentionMs).toISOString(),
        new Date(now - this.proposalTraceRetentionMs).toISOString());
    const purgedFilesystem = this.purgeFilesystemPlans(cutoff);
    if (purgedFilesystem && this.options.trackUpstreamDurability) this.db.exec(`
      DELETE FROM obsidian_upstream_images WHERE operation_id NOT IN (SELECT operation_id FROM obsidian_note_replace_plans);
      DELETE FROM obsidian_upstream_observations WHERE operation_id NOT IN (SELECT operation_id FROM obsidian_upstream_images);
    `);
    if (Number(result.changes) > 0 || Number(expired.changes) > 0 || Number(purgedProposals.changes) > 0 || purgedFilesystem) {
      this.walCheckpointRequired = true;
      this.checkpointSensitiveFrames();
    }
    this.nextPurgeAt = now + this.purgeIntervalMs;
  }

  private purgeFilesystemPlans(cutoff: string): boolean {
    if (!this.filesystemWitnessesAbsent) return false;
    const rows = this.db.prepare(`SELECT operation_id, payload_json FROM obsidian_note_replace_plans
      WHERE NOT EXISTS (${BASE_BATCH_CHILD_OWNER}) AND updated_at < ? AND json_type(payload_json, '$.filesystem') = 'object'
      AND ${HEADLESS_RETENTION_STATES}`)
      .all(cutoff) as Array<{ operation_id: string; payload_json: string }>;
    const remove = this.db.prepare("DELETE FROM obsidian_note_replace_plans WHERE operation_id = ? AND payload_json = ?");
    let removed = false;
    for (const row of rows) {
      if (this.filesystemWitnessesAbsent(JSON.parse(row.payload_json) as ObsidianNoteReplacePlan)) {
        // No filesystem effect. Keep any row changed since reading it.
        if (Number(remove.run(row.operation_id, row.payload_json).changes) > 0) removed = true;
      }
    }
    return removed;
  }

  private markInterruptedPlans(): void {
    const updatedAt = new Date(this.now()).toISOString();
    const update = this.db.prepare(
      `UPDATE obsidian_note_replace_plans
       SET status = 'outcome_unknown', payload_json = ?, updated_at = ?
       WHERE operation_id = ? AND status = 'applying' AND payload_json = ?`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          "SELECT operation_id, payload_json FROM obsidian_note_replace_plans WHERE status = 'applying'",
        )
        .all() as Array<{ operation_id: string; payload_json: string }>;
      for (const row of rows) {
        const current = JSON.parse(row.payload_json) as ObsidianNoteReplacePlan;
        // A deferred observer needs no lease. Its attempt fence still prevents replay.
        if (
          current.settlementDeferred ||
          this.executionOwnerHasFreshLease(current.executionOwner)
        )
          continue;
        const interrupted: ObsidianNoteReplacePlan = {
          ...current,
          status: "outcome_unknown",
          updatedAt,
          executionOwner: undefined,
          failure:
            "The process restarted while apply was in progress; exact-plan recovery is required.",
        };
        update.run(
          JSON.stringify(interrupted),
          updatedAt,
          row.operation_id,
          row.payload_json,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private maybeMarkInterruptedPlans(): void {
    const now = this.now();
    if (now < this.nextExecutionSweepAt) return;
    this.markInterruptedPlans();
    this.nextExecutionSweepAt = now + this.executionSweepIntervalMs;
  }

  private markOwnedPlansInterrupted(): void {
    const updatedAt = new Date(this.now()).toISOString();
    const update = this.db.prepare(
      `UPDATE obsidian_note_replace_plans
       SET status = 'outcome_unknown', payload_json = ?, updated_at = ?
       WHERE operation_id = ? AND status = 'applying' AND payload_json = ?`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          "SELECT operation_id, payload_json FROM obsidian_note_replace_plans WHERE status = 'applying'",
        )
        .all() as Array<{ operation_id: string; payload_json: string }>;
      const owned = rows.filter((row) => {
        const plan = JSON.parse(row.payload_json) as ObsidianNoteReplacePlan;
        return (
          !plan.settlementDeferred &&
          plan.executionOwner?.instanceId === this.executionOwner.instanceId
        );
      });
      for (const row of owned) {
        const current = JSON.parse(row.payload_json) as ObsidianNoteReplacePlan;
        const interrupted: ObsidianNoteReplacePlan = {
          ...current,
          status: "outcome_unknown",
          updatedAt,
          executionOwner: undefined,
          failure:
            "The owning runtime closed while apply was in progress; exact-plan recovery is required.",
        };
        update.run(
          JSON.stringify(interrupted),
          updatedAt,
          row.operation_id,
          row.payload_json,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private executionOwnerHasFreshLease(
    owner: ObsidianNoteReplacePlan["executionOwner"],
  ): boolean {
    if (!owner?.instanceId) return false;
    const row = this.db
      .prepare(
        "SELECT expires_at FROM obsidian_note_replace_runtime_leases WHERE instance_id = ?",
      )
      .get(owner.instanceId) as { expires_at: string | null } | undefined;
    if (!row) return false;
    const expiresAt = Date.parse(row.expires_at ?? "");
    return Number.isFinite(expiresAt) && expiresAt > this.now();
  }

  private ensureExecutionLeaseExpiryColumn(): void {
    const hasExpiry = () =>
      (
        this.db
          .prepare("PRAGMA table_info(obsidian_note_replace_runtime_leases)")
          .all() as Array<{ name: string }>
      ).some((column) => column.name === "expires_at");
    if (hasExpiry()) return;
    try {
      this.db.exec(
        "ALTER TABLE obsidian_note_replace_runtime_leases ADD COLUMN expires_at TEXT",
      );
    } catch (error) {
      // Another process may have completed the same additive migration after
      // our schema read. Only suppress that race when the column now exists.
      if (!hasExpiry()) throw error;
    }
  }

  private ensureDatePreparationFenceEpochColumn(): void {
    const hasEpoch = () =>
      (
        this.db
          .prepare("PRAGMA table_info(obsidian_date_preparation_fences)")
          .all() as Array<{ name: string }>
      ).some((column) => column.name === "fence_epoch");
    if (hasEpoch()) return;
    try {
      this.db.exec(
        "ALTER TABLE obsidian_date_preparation_fences ADD COLUMN fence_epoch TEXT",
      );
    } catch (error) {
      // Another process may have completed the same additive migration.
      if (!hasEpoch()) throw error;
    }
  }

  private ensureProposalRetentionColumn(): void {
    const hasRetention = () =>
      (this.db.prepare("PRAGMA table_info(obsidian_text_patch_proposals)").all() as Array<{ name: string }>)
        .some((column) => column.name === "retained_since");
    if (hasRetention()) return;
    try {
      this.db.exec("ALTER TABLE obsidian_text_patch_proposals ADD COLUMN retained_since TEXT");
    } catch (error) {
      if (!hasRetention()) throw error;
    }
  }

  private checkpointSensitiveFrames(): void {
    const result = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
      busy?: number;
    };
    this.walCheckpointRequired = Number(result.busy ?? 0) !== 0;
  }
}
