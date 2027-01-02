import { z } from "zod/v3";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { writeSwitchMessage, writeSwitchRefusal } from "../writeSwitchRefusals.js";
import { asNoteNameMcpError } from "../noteNameMcp.js";
import { NATIVE_MOVE_REFUSALS, nativeMoveBridgeRefusal } from "../nativeNoteMoveRefusals.js";
import {
  NATIVE_MOVE_BASE_NEIGHBORS, NATIVE_MOVE_BASE_REFERENCES, NATIVE_MOVE_MAX_NEIGHBORS, NATIVE_MOVE_PREFIX, nativeDigest, nativeMovePaths, verifyNativeMovePreflight,
  type NativeMoveApply, type NativeMoveObservation, type NativeMovePreflight, type WaitingLink,
} from "../nativeNoteMoveContract.js";
import {
  ObsidianNoteReplaceConcurrencyError, ObsidianNoteReplaceJournal,
  type ObsidianNoteReplacePlan,
} from "./obsidianNoteReplaceJournal.js";
import { effectFenceEpoch } from "./obsidianNoteReplaceOperationAdapter.js";
import { NamesTaken, neighborLimit, sameNameNotes, type MoveWarning } from "./namesTaken.js";
import { CONTENT_CHANGED, undoCaptureRefusal, type UndoCapture } from "./undoRecorder.js";

const KIND = "obsidian.note.move";
const BEING_EDITED = "native_move_note_being_edited";
const KEY_PREFIX = "optimike:projection:v1:native-move:";
const Hash = z.string().regex(/^[a-f0-9]{64}$/u);
const Ref = z.object({
  kind: z.enum(["link", "embed", "frontmatter", "canvas"]),
  targetPath: z.string().max(1024).nullable(),
  unresolvedPath: z.string().max(4096).nullable(), subpath: z.string().max(4096),
  anchor: z.enum(["valid:heading", "valid:block", "valid:footnote", "not_requested", "invalid", "unknown"]),
}).strict();
const Snapshot = z.object({
  contractVersion: z.literal(1), bindingFingerprint: Hash,
  sourcePath: z.string().max(1024), destinationPath: z.string().max(1024), updateLinks: z.boolean(),
  createsFolders: z.array(z.string().max(1024)).max(64).optional(),
  notes: z.union([
    z.array(z.object({ path: z.string().max(1024), sha256: Hash,
      references: z.array(Ref).max(NATIVE_MOVE_BASE_REFERENCES),
      backlinks: z.array(z.object({ sourcePath: z.string().max(1024), count: z.number().int().positive().safe() }).strict()).max(NATIVE_MOVE_BASE_REFERENCES),
      unresolved: z.array(z.object({ linkText: z.string().max(4096), count: z.number().int().positive().safe() }).strict()).max(NATIVE_MOVE_BASE_REFERENCES),
    }).strict()).min(1).max(NATIVE_MOVE_BASE_NEIGHBORS + 1),
    z.array(z.object({ path: z.string().max(1024), sha256: Hash }).strict()).min(1).max(NATIVE_MOVE_MAX_NEIGHBORS + 1),
  ]),
  attracted: z.array(z.string().max(1024)).max(NATIVE_MOVE_MAX_NEIGHBORS).optional(),
  preconditionDigest: Hash, expectedGraphDigest: Hash,
}).strict();
const Observation = z.object({
  contractVersion: z.literal(1), operationId: z.string().uuid(), bindingFingerprint: Hash,
  preconditionDigest: Hash, outcome: z.enum(["committed", "conflict", "rejected", "outcome_unknown"]),
  reason: z.string().regex(/^[a-z_]{1,96}$/u), afterSha256: Hash.optional(),
  graphPostflight: z.enum(["pending", "verified", "failed", "indeterminate"]),
  observedGraphDigest: Hash.optional(), scope: z.literal("sealed_neighborhood_only"), replayAllowed: z.literal(false),
}).strict();
export interface NativeNoteMoveBackend {
  /** Atomic Write Bridge status; its effect-fence epoch is sealed before dispatch. */
  bridgeStatus?(): Promise<unknown>;
  preflight(sourcePath: string, destinationPath: string): Promise<unknown>;
  /** How many files may cite the note this Bridge moves. */
  maxNeighbors?(): Promise<number>;
  /** Links that lead nowhere today and would lead to a note at this path. */
  waiting?(destinationPath: string): Promise<WaitingLink[]>;
  /** Why the Bridge would refuse a move that has this file rewritten; `undefined` when it would not, or when nothing tells. */
  cannotFollow?(path: string): Promise<"citing_file_unsupported" | "move_reference_limit" | undefined>;
  apply(request: NativeMoveApply): Promise<unknown>;
  status(operationId: string, preconditionDigest: string): Promise<unknown>;
  /** Text of a Canvas that cites the moved note, kept for undo like the other citing files. */
  readCanvas?(path: string): Promise<{ path: string; content: string; sha256: string }>;
}
export type NativeMovePlanInput = { sourcePath: string; destinationPath: string; idempotencyKey: string };

function bad(reason: string): never {
  throw new McpError(BaseErrorCode.CONFLICT, "The native move request or its durable identity is invalid.", { reasonCode: reason });
}
function key(value: string): string {
  if (!z.string().min(1).max(256).safeParse(value).success) bad("invalid_native_move_key");
  return KEY_PREFIX + nativeDigest(value);
}
function preflight(value: unknown): NativeMovePreflight {
  const result = Snapshot.safeParse(value);
  if (!result.success) bad("native_move_preflight_invalid");
  return verifyNativeMovePreflight(result.data);
}

/** Reuses the process-owned SQLite journal; never calls the replacement CAS adapter. */
export class NativeNoteMoveOperationAdapter {
  constructor(
    private readonly backend: NativeNoteMoveBackend,
    private readonly journal: ObsidianNoteReplaceJournal,
    private readonly authorize: (phase: "plan" | "apply", sourcePath: string) => void = (phase, sourcePath) =>
      assertWriteAllowed({ operation: phase === "plan" ? "obsidian_note_move_plan" : "obsidian_note_move_apply",
        action: phase, target: sourcePath, targetType: "filePath", destructive: true }),
    private readonly undo?: UndoCapture,
  ) {}

  private sealed(row: ObsidianNoteReplacePlan): NativeMovePreflight {
    if (row.projection?.kind !== KIND || row.projection.contractVersion !== 1) bad("native_move_domain_mismatch");
    const plan = preflight(row.projection.proof.preflight);
    if (row.path !== plan.sourcePath || row.bindingFingerprint !== plan.bindingFingerprint ||
        row.requestDigest !== plan.preconditionDigest || row.beforeSha256 !== plan.notes.find(n => n.path === plan.sourcePath)!.sha256 ||
        row.afterSha256 !== row.beforeSha256) bad("native_move_seal_mismatch");
    return plan;
  }
  private require(reference: string, idempotencyKey?: string): ObsidianNoteReplacePlan {
    if (!reference.startsWith(NATIVE_MOVE_PREFIX)) bad("native_move_reference_invalid");
    const id = reference.slice(NATIVE_MOVE_PREFIX.length);
    if (!z.string().uuid().safeParse(id).success) bad("native_move_reference_invalid");
    const row = this.journal.get(id);
    if (!row) bad("native_move_reference_unavailable");
    this.sealed(row);
    if (idempotencyKey !== undefined && (row.idempotencyKey !== key(idempotencyKey) ||
        row.projection!.publicIdempotencyKey !== idempotencyKey)) bad("native_move_key_mismatch");
    return row;
  }
  private lookup(internalKey: string, identity: string): ObsidianNoteReplacePlan | undefined {
    const row = this.journal.getByIdempotencyKey(internalKey);
    if (!row) return undefined;
    this.sealed(row);
    if (row.idempotencyIdentity !== identity) bad("native_move_key_intent_conflict");
    return row;
  }
  async plan(input: NativeMovePlanInput) {
    let paths: ReturnType<typeof nativeMovePaths>;
    try { paths = nativeMovePaths(input.sourcePath, input.destinationPath); }
    catch (error) { throw asNoteNameMcpError(error); }
    const internalKey = key(input.idempotencyKey);
    const identity = nativeDigest(paths);
    const existing = this.lookup(internalKey, identity);
    if (existing) return this.planned(existing);
    this.authorize("plan", paths.sourcePath);
    let observed: NativeMovePreflight;
    try {
      observed = preflight(await this.backend.preflight(paths.sourcePath, paths.destinationPath));
      if (observed.sourcePath !== paths.sourcePath || observed.destinationPath !== paths.destinationPath) bad("native_move_target_mismatch");
    } catch (error) {
      const winner = this.lookup(internalKey, identity);
      if (winner) return this.planned(winner);
      // Both paths passed the same check here: a Bridge that rejects one speaks of a file citing the note.
      const named = nativeMoveBridgeRefusal(error);
      const refusal = named === NATIVE_MOVE_REFUSALS.invalid_note_path ? NATIVE_MOVE_REFUSALS.citing_file_unsupported : named;
      if (refusal) {
        const [code, reasonCode, hint] = refusal;
        const blockingPath = (error as { details?: { blockingPath?: unknown } }).details?.blockingPath;
        throw new McpError(code, "The native note move was refused by the Bridge policy.",
          { reasonCode, hint, ...(typeof blockingPath === "string" ? { blockingPath } : {}) });
      }
      throw error;
    }
    const winner = this.lookup(internalKey, identity);
    if (winner) return this.planned(winner);
    this.authorize("plan", paths.sourcePath);
    const sourceHash = observed.notes.find(note => note.path === paths.sourcePath)!.sha256;
    const row = this.journal.create({
      idempotencyKey: internalKey, idempotencyIdentity: identity, path: paths.sourcePath,
      beforeSha256: sourceHash,
      // Legacy storage envelope: this is NOT an expected post-rename content hash.
      // All move proofs live in the typed projection; replacement tools reject this domain.
      afterSha256: sourceHash, nextContent: "", bindingFingerprint: observed.bindingFingerprint,
      requestDigest: observed.preconditionDigest,
      projection: { contractVersion: 1, kind: KIND, publicIdempotencyKey: input.idempotencyKey,
        intentDigest: identity, proof: { preflight: observed } },
    });
    return this.planned(row);
  }
  /** What the plan shows: its receipt, and whether the move could be taken back. Without an answer about that, nothing is said. */
  private async planned(row: ObsidianNoteReplacePlan): Promise<ReturnType<NativeNoteMoveOperationAdapter["receipt"]> & { sameNamePaths?: string[]; warnings?: MoveWarning[] }> {
    const sealed = this.sealed(row), others = sameNameNotes(sealed), names = new NamesTaken();
    const receipt = { ...this.receipt(row), ...(row.status === "planned" && others.length ? { sameNamePaths: others } : {}) };
    if (!this.undo?.enabled || row.status !== "planned") return receipt;
    try { await names.affectedBy(this.backend, sealed, sealed.destinationPath); } catch { return receipt; }
    return { ...receipt, ...names.warnings() };
  }
  private observation(value: unknown, row: ObsidianNoteReplacePlan): NativeMoveObservation {
    const result = Observation.safeParse(value);
    if (!result.success) bad("native_move_observation_invalid");
    const observed = result.data;
    const plan = this.sealed(row);
    if (observed.operationId !== row.operationId || observed.bindingFingerprint !== row.bindingFingerprint ||
        observed.preconditionDigest !== row.requestDigest ||
        (observed.outcome === "committed" && !observed.afterSha256) ||
        (observed.graphPostflight === "verified" && (observed.outcome !== "committed" ||
          observed.observedGraphDigest !== plan.expectedGraphDigest))) bad("native_move_observation_identity_mismatch");
    return observed;
  }
  /** The Bridge gives one reason for every outdated seal (texts, links, folders): the notes say whether a text is what changed. */
  private async conflictCause(row: ObsidianNoteReplacePlan, observed: NativeMoveObservation): Promise<string> {
    if (observed.reason === "note_being_edited") return BEING_EDITED;
    try {
      const sealed = this.sealed(row), now = preflight(await this.backend.preflight(sealed.sourcePath, sealed.destinationPath));
      if (sealed.notes.some(({ path, sha256 }) => now.notes.some((note) => note.path === path && note.sha256 !== sha256))) return CONTENT_CHANGED;
    } catch { /* No longer there, or the destination is taken: another cause. */ }
    return "native_move_precondition_conflict";
  }
  /** Files this move leaves as they are, and that the way back would rewrite. They never stop it: unknown or too many, they are left out. */
  private async waitingNotes(plan: NativeMovePreflight): Promise<string[]> {
    if (!this.undo?.enabled) return [];
    try {
      const links = await this.backend.waiting?.(plan.destinationPath) ?? [];
      const paths = [...new Set(links.map((link) => link.path))].filter((path): path is string => path !== null && !plan.notes.some((note) => note.path === path));
      return paths.length > await neighborLimit(this.backend) ? [] : paths;
    } catch { return []; }
  }
  async apply(reference: string, idempotencyKey: string) {
    let row = this.require(reference, idempotencyKey);
    if (row.status !== "planned") return this.status(reference);
    this.authorize("apply", row.path);
    // Refuse an unqualified Bridge before changing the durable operation state.
    const bridge = await this.backend.bridgeStatus?.() as { nativeMove?: { enabled?: unknown } } | undefined;
    if (bridge?.nativeMove?.enabled === false) {
      // Another caller may have taken the plan during that read.
      if (this.require(reference).status !== "planned") return this.status(reference);
      throw writeSwitchRefusal("move_bridge_grant_disabled", writeSwitchMessage("move_bridge_grant_disabled"));
    }
    try { row = this.journal.transition(row.operationId, ["planned"], "applying"); }
    catch (error) {
      if (error instanceof ObsidianNoteReplaceConcurrencyError) return this.status(reference);
      throw error;
    }
    const attemptId = row.executionOwner!.attemptId;
    let observed: NativeMoveObservation | undefined;
    try {
      this.authorize("apply", row.path);
      const plan = this.sealed(row);
      const refused = await this.undo?.before(row, { kind: "move", changeRef: NATIVE_MOVE_PREFIX + row.operationId, tool: "obsidian_note_move",
        newPath: plan.destinationPath }, plan.notes, await this.waitingNotes(plan));
      if (refused) return this.receipt(this.journal.transition(row.operationId, ["applying"], refused.outcome, refused.reason, attemptId));
      // Durable effect-fence token before the request exists; a stale owner stops here.
      const fenceEpoch = this.backend.bridgeStatus ? effectFenceEpoch(await this.backend.bridgeStatus()) : undefined;
      try { row = this.journal.recordEffectAttempt(row.operationId, attemptId, fenceEpoch); }
      catch (error) {
        if (error instanceof ObsidianNoteReplaceConcurrencyError) return this.status(reference);
        throw error;
      }
      observed = this.observation(await this.backend.apply({ contractVersion: 1, operationId: row.operationId,
        sourcePath: plan.sourcePath, destinationPath: plan.destinationPath, bindingFingerprint: row.bindingFingerprint,
        preconditionDigest: row.requestDigest,
        ...(fenceEpoch ? { fence: { contractVersion: 1 as const, epoch: fenceEpoch, attemptId } } : {}) }), row);
      row = this.journal.transition(row.operationId, ["applying"], observed.outcome,
        observed.outcome === "committed" ? undefined
          : observed.outcome === "conflict" ? await this.conflictCause(row, observed) : "native_move_not_committed", attemptId);
    } catch {
      try { row = this.journal.transition(row.operationId, ["applying"], "outcome_unknown", "native_move_reply_unavailable", attemptId); }
      catch (error) {
        if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
        row = this.require(reference, idempotencyKey);
      }
    }
    return this.receipt(row, observed);
  }
  async status(reference: string) {
    return (await this.observe(reference)).receipt;
  }

  /** `conclusive`: the Bridge answered for this exact operation, and is no longer running it. */
  async observe(reference: string) {
    let row = this.require(reference);
    if (!["applying", "outcome_unknown", "committed"].includes(row.status)) return { receipt: this.receipt(row), conclusive: false, running: false };
    let observed: NativeMoveObservation | undefined;
    try {
      observed = this.observation(await this.backend.status(row.operationId, row.requestDigest), row);
      if (observed.outcome === "committed" && row.status !== "committed") {
        row = this.journal.commitAfterVerifiedProof(row.operationId, ["applying", "outcome_unknown"]);
      } else if (observed.outcome === "conflict" && ["applying", "outcome_unknown"].includes(row.status)) {
        // The identity-checked backend receipt proves rejection before dispatch.
        // This is status reconciliation, not a second execution or recovery attempt.
        row = this.journal.transition(row.operationId, ["applying", "outcome_unknown"],
          "conflict", await this.conflictCause(row, observed), row.executionOwner?.attemptId);
      }
    } catch {
      row = this.require(reference);
      observed = undefined;
    }
    return { receipt: this.receipt(row, observed), conclusive: observed !== undefined && observed.reason !== "in_flight", running: observed?.reason === "in_flight" };
  }
  private receipt(row: ObsidianNoteReplacePlan, observed?: NativeMoveObservation) {
    const sealed = this.sealed(row);
    const committed = row.status === "committed";
    return {
      contractVersion: 1, operationKind: KIND, operationId: row.operationId,
      planRef: NATIVE_MOVE_PREFIX + row.operationId, planDigest: row.requestDigest,
      phase: row.status === "planned" ? "planned" : row.status === "applying" ? "applying" : "terminal",
      outcome: row.status === "planned" || row.status === "applying" ? null : row.status,
      target: { sourcePath: sealed.sourcePath, destinationPath: sealed.destinationPath },
      beforeProof: { sourceSha256: row.beforeSha256, neighborhoodDigest: row.requestDigest },
      expectedGraphDigest: sealed.expectedGraphDigest,
      graph_postflight: committed && observed?.outcome === "committed" ? observed.graphPostflight : "indeterminate",
      scope: "sealed_neighborhood_only", updateLinks: sealed.updateLinks,
      affectedPaths: sealed.notes.map(note => note.path),
      ...(sealed.createsFolders ? { foldersToCreate: sealed.createsFolders } : {}),
      limitations: ["no_global_graph_transaction", "native_rename_is_not_source_content_CAS", "backend_acknowledgements_are_process_local"],
      ...undoCaptureRefusal(row),
      ...(row.failure === BEING_EDITED ? { refusal: { reasonCode: NATIVE_MOVE_REFUSALS.note_being_edited[1],
        message: NATIVE_MOVE_REFUSALS.note_being_edited[2], mutationMayHaveApplied: false as const } } : {}),
      applyAllowed: row.status === "planned", recoveryAllowed: false,
      nextAction: row.status === "planned" ? "apply" : ["applying", "outcome_unknown"].includes(row.status) ? "status" : "none",
      admittedAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }
}
