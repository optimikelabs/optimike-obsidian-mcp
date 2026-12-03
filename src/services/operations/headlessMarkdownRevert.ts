import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { operationDigest } from "./contract.js";
import { applyHeadlessMarkdown, headlessMarkdownRefusal, reconcileHeadlessMarkdown, recoverHeadlessMarkdown } from "./headlessMarkdownApply.js";
import type { HeadlessMarkdownPlanner } from "./headlessMarkdownPlanner.js";
import { UNCONFIRMABLE_PUBLICATION_REASONS } from "./headlessOperationJournal.js";
import type { ObsidianNoteReplaceJournal, ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

export const HEADLESS_REVERT_PREFIX = "obsidian-operation-revert:v1:";
const KIND = "obsidian.operation.revert";
const OPERATIONS = {
  plan: "obsidian_operation_revert_plan", apply: "obsidian_operation_revert_apply", recover: "obsidian_operation_revert_recover",
} as const;
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

function refuse(reasonCode: string, message: string): never {
  throw new McpError(BaseErrorCode.CONFLICT, message, { reasonCode, mutationMayHaveApplied: false });
}

/**
 * Governed inverse of one verified headless Markdown publication: restore its
 * exact basis bytes, or the absence it created, at the same path. The inverse
 * is itself a sealed publication: same Sync receipt rule, same lock, same
 * atomic exchange (or exclusive move), and a CAS on the published state. A
 * note changed by anyone since is refused, never overwritten.
 */
export class HeadlessMarkdownRevert {
  constructor(
    private readonly journal: ObsidianNoteReplaceJournal,
    private readonly planner: HeadlessMarkdownPlanner,
    private readonly recovery: () => boolean,
  ) {}

  private require(ref: string, key?: string) {
    const id = ref.startsWith(HEADLESS_REVERT_PREFIX) ? UUID.exec(ref)?.[1] : undefined;
    const row = id && ref === HEADLESS_REVERT_PREFIX + id ? this.journal.get(id) : undefined;
    if (!row?.headlessMarkdown?.revert || row.projection?.kind !== KIND
      || (key !== undefined && row.projection.publicIdempotencyKey !== key)) {
      refuse("headless_revert_plan_mismatch", "The revert plan or idempotency key does not match.");
    }
    return row;
  }

  private authorize(action: "plan" | "apply" | "recover", row: Pick<ObsidianNoteReplacePlan, "path" | "nextContent">, removal: boolean) {
    // Like a guarded delete with an expected hash: a removal is admitted only
    // for this server's own verified creation, still holding its exact bytes.
    assertWriteAllowed({ operation: OPERATIONS[action], action, target: row.path, targetType: "filePath",
      destructive: removal, allowInGuarded: removal, contentLength: row.nextContent.length });
  }

  async plan(input: { path: string; operationRef: string; idempotencyKey: string }) {
    const id = UUID.exec(input.operationRef)?.[1];
    const source = id ? this.journal.get(id) : undefined;
    if (!source?.headlessMarkdown || source.path !== input.path) {
      refuse("headless_revert_source_mismatch", "A headless Markdown operation at this exact path is required.");
    }
    if (source.status !== "committed") {
      refuse("headless_revert_source_unverified", "Only a verified headless publication can be reverted.");
    }
    const key = "optimike:projection:v1:revert:" + operationDigest(input.idempotencyKey);
    const identity = operationDigest({ revert: source.operationId, path: source.path });
    const replay = this.journal.getByIdempotencyKey(key);
    if (replay) {
      if (replay.idempotencyIdentity !== identity) refuse("headless_revert_idempotency_conflict", "The idempotency key belongs to another revert.");
      return this.receipt(replay);
    }
    const removal = source.headlessMarkdown.basis.sha256 === null;
    this.authorize("plan", { path: source.path, nextContent: "" }, removal);
    const sealed = await this.planner.sealRevert(source, identity);
    const row = this.journal.create({
      path: source.path, idempotencyKey: key, idempotencyIdentity: identity,
      beforeSha256: sealed.beforeSha256, afterSha256: sealed.afterSha256, nextContent: sealed.content,
      bindingFingerprint: source.bindingFingerprint, headlessMarkdown: sealed.proof,
      requestDigest: operationDigest({ identity, before: sealed.beforeSha256, after: sealed.afterSha256, binding: source.bindingFingerprint }),
      projection: { contractVersion: 1, kind: KIND, publicIdempotencyKey: input.idempotencyKey, intentDigest: identity,
        proof: { sourceOperationId: source.operationId, restoreAbsence: removal } },
    });
    return this.receipt(row);
  }

  async apply(ref: string, key: string) {
    let row = this.require(ref, key);
    if (row.status === "planned") this.authorize("apply", row, row.headlessMarkdown!.revert === "absence");
    row = await applyHeadlessMarkdown(this.journal, this.planner, row, this.recovery());
    return this.receipt(row);
  }

  async status(ref: string) {
    return this.receipt(await reconcileHeadlessMarkdown(this.journal, this.planner, this.require(ref), this.recovery()));
  }

  async recover(ref: string, key: string) {
    if (!this.recovery()) throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Headless Markdown recovery is unavailable.");
    let row = this.require(ref, key);
    this.authorize("recover", row, row.headlessMarkdown!.revert === "absence");
    row = await recoverHeadlessMarkdown(this.journal, this.planner, row);
    return this.receipt(row);
  }

  private receipt(row: ObsidianNoteReplacePlan) {
    const phase = row.status === "planned" || row.status === "applying" ? row.status : "terminal";
    const refusal = headlessMarkdownRefusal(row);
    const restoreAbsence = row.headlessMarkdown?.revert === "absence";
    return {
      contractVersion: 1, operationKind: KIND, operationId: row.operationId, planRef: HEADLESS_REVERT_PREFIX + row.operationId,
      planDigest: row.requestDigest, idempotencyKey: row.projection?.publicIdempotencyKey,
      target: { kind: "vault-markdown-note", logicalRef: row.path },
      sourceOperationId: row.projection?.proof.sourceOperationId,
      restores: restoreAbsence ? "absence" : "before-bytes",
      beforeProof: { kind: "note-sha256", digest: row.beforeSha256 },
      afterProof: { kind: restoreAbsence ? "observed-path-absence" : "note-sha256", digest: row.afterSha256 },
      phase, outcome: phase === "terminal" ? row.status : null,
      ...(refusal ? { refusal } : {}),
      postflight: { status: row.status === "committed" ? "verified" : phase === "terminal" ? "unverified"
        : phase === "applying" ? "pending" : "not_started" },
      applyAllowed: row.status === "planned",
      recoveryAllowed: this.recovery() && (row.status === "outcome_unknown"
        || (row.status === "failed" && !UNCONFIRMABLE_PUBLICATION_REASONS.has(row.failure ?? ""))),
      admittedAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }
}
