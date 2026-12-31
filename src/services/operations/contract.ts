import { createHash } from "node:crypto";
import type { FrontmatterAssessment, FrontmatterChange } from "../obsidianFrontmatterFormat.js";

export const OPERATION_RUNTIME_CONTRACT_VERSION = 1 as const;

export type OperationPhase = "planned" | "applying" | "terminal";

export type OperationOutcome =
  | "committed"
  | "conflict"
  | "rejected"
  | "failed"
  | "outcome_unknown"
  | "compensated"
  | "expired"
  /** Closed after review: no further effect can occur; success is not claimed. */
  | "reviewed_unverified";

export type OperationProof = {
  kind: string;
  digest: string;
  details?: Record<string, boolean | number | string | null>;
};

export type OperationReceipt = {
  contractVersion: typeof OPERATION_RUNTIME_CONTRACT_VERSION;
  operationId: string;
  idempotencyKey: string;
  operationKind: string;
  planRef: string;
  planDigest: string;
  phase: OperationPhase;
  outcome: OperationOutcome | null;
  backend: {
    kind: string;
    bindingFingerprint?: string;
  };
  target: {
    kind: string;
    logicalRef: string;
  };
  beforeProof: OperationProof;
  afterProof?: OperationProof;
  postflight: {
    reason?: "modified_time_settlement";
    checkAfter?: string;
    status:
      | "not_started"
      | "pending"
      | "verified"
      | "compensated"
      | "unverified";
    /** The optional completion add-on installed in Frontmatter Date Manager is older than this server expects. */
    completionAddOn?: { state: "outdated"; message: string };
  };
  refusal?: {
    observedVaultPath?: string;
    reasonCode: string;
    message: string;
    mutationMayHaveApplied: boolean;
  };
  datePreparation?: { kind: "date-manager-before-plan" | "outside-date-management" | "earlier-preparation-released"; message: string; lineEndingsNormalized?: true;
    frontmatterNormalization?: { applied: true; reason: "date_preparation"; sourceSha256: string; preparedSha256: string }
      & Partial<Omit<FrontmatterChange, "cause" | "plugins" | "removedComments">> };
  frontmatterFormat?: FrontmatterAssessment;
  /** What the header loses or may lose beyond the requested values, with its text. Absent when nothing is lost. */
  frontmatterChanges?: FrontmatterChange[];
  /** Headless sealed writes only: what the date policy changed between the
   * submitted content and the content it describes. With `datesSetAt: "apply"`,
   * the date values are set by the application: before it, the sealed preview;
   * from `appliedAt` on, the bytes recorded for publication, whose SHA-256 is
   * `resultSha256`. Without it (older seals), the sealed bytes are published. */
  dateRewrite?: { requestedSha256: string; resultSha256: string; rewrittenFields: string[]; unchangedOtherwise: boolean;
    datesSetAt?: "apply"; appliedAt?: string };
  admittedAt: string;
  updatedAt: string;
  terminalAt?: string;
  recoveryRef?: string;
  recoveryAllowed: boolean;
  applyAllowed: boolean;
};

export interface OperationAdapter<TPlanInput> {
  readonly operationKind: string;
  plan(input: TPlanInput): Promise<OperationReceipt>;
  apply(planRef: string, idempotencyKey: string): Promise<OperationReceipt>;
  status(planRef: string): Promise<OperationReceipt>;
  recover(planRef: string, idempotencyKey: string): Promise<OperationReceipt>;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

export const HEADLESS_VAULT_LOCK_BUSY = "headless_vault_lock_busy";

export function operationDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)), "utf8")
    .digest("hex");
}
