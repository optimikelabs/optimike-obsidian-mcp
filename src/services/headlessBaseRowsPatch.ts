import { randomUUID } from "node:crypto";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { config } from "../config/index.js";
import { BASE_ROWS_KIND, BASE_ROWS_PREFIX } from "./baseRowsPatchRuntime.js";
import { compileHeadlessBaseSelection } from "./headlessBaseRowFilter.js";
import { indexVaultPathIdentities, isVaultPathCollision, normalizeVaultPathIdentity, PATH_NORMALIZATION_COLLISION, refuseVaultPathCollision } from "./vaultPathIdentity.js";
import { canonicalizeFrontmatterPatchOperations, compileFrontmatterPatch, type FrontmatterPatchOperation } from "./frontmatterPatchCompiler.js";
import { nativeNotePath } from "./nativeNoteMoveContract.js";
import { assertWriteAllowed } from "./writePolicy.js";
import { operationDigest, type OperationReceipt } from "./operations/contract.js";
import { normalizeDateKey } from "./operations/filesystemDatePolicy.js";
import { ObsidianNoteReplaceConcurrencyError, displacedFilesystemEdit, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan } from "./operations/obsidianNoteReplaceJournal.js";
import type { FilesystemNoteBackend } from "./operations/filesystemNoteBackend.js";
import type { GovernedNoteReplaceRuntime } from "../mcp-server/tools/governedNoteReplaceTools/runtime.js";

export const BASE_ROW_CHILD_KIND = "obsidian.base.rows.patch.child";
export const BASE_ROW_CHILD_PREFIX = "obsidian-base-row-child:v1:";
export const MAX_HEADLESS_BASE_ROWS = 16;
const childPrefix = "obsidian-note-replace:v1:";
const keyNamespace = "optimike:projection:v1:headless-base-rows:";
type RowInput = { path: string; operations: FrontmatterPatchOperation[] };
export type HeadlessBaseRowsInput = { baseId: string; view: string; rows: RowInput[]; idempotencyKey: string };
type RowSeal = { path: string; operationId: string; beforeSha256: string; changedKeys: string[]; patchDigest: string };
type BatchProof = { headlessBatch: true; view: string; rows: RowSeal[] };

function conflict(reasonCode: string) {
  return new McpError(BaseErrorCode.CONFLICT, "The headless Base row plan or its selection changed.", { reasonCode });
}

function authorize(phase: "plan" | "apply" | "recover", path: string, keys: string[], batchCount: number) {
  if (keys.some(key => /^(?:file|formula|computed)\./iu.test(key) ||
      ["création", "modification"].includes(normalizeDateKey(key)))) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "Virtual and date-managed properties cannot be patched directly.");
  }
  assertWriteAllowed({ operation: phase === "plan" ? "bases_rows_patch_plan" : "bases_rows_patch_apply",
    action: phase, target: path, targetType: "filePath", frontmatterKeys: keys, batchCount });
}

function batchProof(row: ObsidianNoteReplacePlan): BatchProof {
  const proof = row.projection?.proof;
  if (row.projection?.kind !== BASE_ROWS_KIND || proof?.headlessBatch !== true) throw conflict("base_rows_reference_invalid");
  return proof as BatchProof;
}

function pending(state: ObsidianNoteReplacePlan["status"]) {
  return state === "applying" || state === "outcome_unknown";
}

export function canRevertBaseRow(row: ObsidianNoteReplacePlan) {
  return row.status === "committed" || (row.status === "outcome_unknown" &&
    Boolean(row.filesystem?.divergentObservation?.sha256) &&
    (row.filesystem?.localStageMode !== "exchange" || Boolean(displacedFilesystemEdit(row))));
}

function operatorOnly(row: ObsidianNoteReplacePlan | undefined) {
  return row?.status === "outcome_unknown" && Boolean(row.filesystem?.stagedIdentity);
}

/** A batch is an ordered set of private note CAS plans in the same durable journal. */
export class HeadlessBaseRowsPatch {
  constructor(private readonly notes: GovernedNoteReplaceRuntime, private readonly backend: FilesystemNoteBackend,
    private readonly journal: ObsidianNoteReplaceJournal) {}

  private require(ref: string, key?: string) {
    const id = ref.slice(BASE_ROWS_PREFIX.length);
    if (!ref.startsWith(BASE_ROWS_PREFIX) || !/^[a-f0-9-]{36}$/u.test(id)) throw conflict("base_rows_reference_invalid");
    const row = this.journal.get(id);
    if (!row || key !== undefined && row.projection?.publicIdempotencyKey !== key) throw conflict("base_rows_reference_invalid");
    batchProof(row);
    return row;
  }

  private child(seal: RowSeal, intentDigest: string) {
    const row = this.journal.get(seal.operationId);
    if (!row || row.projection?.kind !== BASE_ROW_CHILD_KIND ||
        row.projection.intentDigest !== intentDigest || row.path !== seal.path || row.beforeSha256 !== seal.beforeSha256) {
      if (!row) return undefined; // A retained batch may outlive an expired child.
      throw conflict("base_rows_child_mismatch");
    }
    return row;
  }

  async plan(input: HeadlessBaseRowsInput) {
    const paths = new Set<string>();
    // Cached reads can prefix their vault-relative paths with a single slash.
    const targets = input.rows.map(row => ({ ...row, path: nativeNotePath(row.path.replace(/^\//u, "")) }));
    const index = indexVaultPathIdentities(targets.map(row => row.path));
    const rows = targets.map(row => {
      const path = normalizeVaultPathIdentity(row.path);
      if (index.collisionFor(path)) refuseVaultPathCollision();
      const identity = path.toLowerCase();
      if (paths.has(identity)) throw conflict("base_rows_duplicate_path");
      paths.add(identity);
      const operations = canonicalizeFrontmatterPatchOperations(row.operations.map(operation => ({
        ...operation, key: operation.key.trim().replace(/^note\./iu, ""),
      })));
      authorize("plan", path, operations.map(op => op.key), input.rows.length);
      return { path, operations };
    });
    const key = keyNamespace + operationDigest(input.idempotencyKey);
    const intent = operationDigest({ baseId: input.baseId, view: input.view, rows });
    const existing = this.journal.getByIdempotencyKey(key);
    if (existing) {
      if (existing.idempotencyIdentity !== intent) throw conflict("base_rows_idempotency_conflict");
      return this.status(BASE_ROWS_PREFIX + existing.operationId);
    }
    const base = await this.backend.readBase(input.baseId);
    const selected = compileHeadlessBaseSelection(base.yaml, input.view);
    for (const row of rows) await this.backend.assertExistingNotePath(row.path);
    if (rows.map(row => selected(row.path)).includes(false)) throw conflict("base_row_not_selected");
    const compiledRows = [];
    for (const row of rows) {
      const source = await this.notes.readForProjection(row.path);
      const compiled = compileFrontmatterPatch(source.content, row.operations);
      compiledRows.push({ path: row.path, source, compiled });
    }
    // A failed or interrupted seal has no public parent. A retry gets fresh
    // private keys even when the old child plans have not expired yet.
    const generation = randomUUID();
    const seals: RowSeal[] = [];
    for (const row of compiledRows) {
      const { source, compiled } = row;
      const child = await this.notes.plan({
        path: row.path, nextContent: compiled.nextContent, expectedBeforeSha256: source.sha256,
        expectedBindingFingerprint: base.bindingFingerprint,
        idempotencyKey: key + ":" + operationDigest([generation, row.path]),
        idempotencyIdentity: intent,
        projection: { contractVersion: 1, kind: BASE_ROW_CHILD_KIND, publicIdempotencyKey: input.idempotencyKey,
          intentDigest: intent, proof: { patchDigest: compiled.proof.patchDigest, batchKey: key,
            changedKeys: compiled.proof.changedKeys } },
      });
      const durable = this.notes.inspect(child.planRef);
      seals.push({ path: row.path, operationId: child.operationId, beforeSha256: durable.beforeSha256,
        patchDigest: compiled.proof.patchDigest, changedKeys: compiled.proof.changedKeys });
    }
    const proof: BatchProof = { headlessBatch: true, view: input.view, rows: seals };
    try {
      return this.receipt(this.journal.create({
        path: input.baseId, idempotencyKey: key, idempotencyIdentity: intent, requestDigest: operationDigest({ intent, proof, base: base.sha256 }),
        beforeSha256: base.sha256, afterSha256: base.sha256, bindingFingerprint: base.bindingFingerprint, nextContent: "",
        projection: { contractVersion: 1, kind: BASE_ROWS_KIND, publicIdempotencyKey: input.idempotencyKey, intentDigest: intent, proof },
      }));
    } catch (error) {
      if (!(error instanceof McpError) || error.details?.reason !== "note_replace_idempotency_conflict") throw error;
      const winner = this.journal.getByIdempotencyKey(key);
      if (!winner || winner.idempotencyIdentity !== intent) throw conflict("base_rows_idempotency_conflict");
      return this.status(BASE_ROWS_PREFIX + winner.operationId);
    }
  }

  private receipt(batch: ObsidianNoteReplacePlan, observed = new Map<string, OperationReceipt>()) {
    const proof = batchProof(batch);
    let canRecover = pending(batch.status);
    const rows = proof.rows.map(seal => {
      const row = this.child(seal, batch.projection!.intentDigest);
      const receipt = observed.get(seal.operationId);
      const status = row?.status ?? "expired";
      if (operatorOnly(row)) canRecover = false;
      return { path: seal.path, status, beforeSha256: seal.beforeSha256, patchDigest: seal.patchDigest,
        changedKeys: seal.changedKeys,
        ...(status === "committed" ? { afterSha256: row?.filesystem?.stagedSha256 } : {}),
        ...(row && canRevertBaseRow(row) && config.obsidianRuntimeMode === "headless-filesystem" && !row.filesystem?.restoredByPlanRef
          ? { revertOperationRef: BASE_ROW_CHILD_PREFIX + seal.operationId } : {}),
        ...((receipt?.postflight.reason ?? row?.failure) ? { reason: receipt?.postflight.reason ?? row?.failure } : {}) };
    });
    const committed = rows.filter(row => row.status === "committed").length;
    const phase = batch.status === "planned" ? "planned" : batch.status === "applying" ? "applying" : "terminal";
    return { contractVersion: 1, operationKind: BASE_ROWS_KIND, operationId: batch.operationId,
      planRef: BASE_ROWS_PREFIX + batch.operationId, planDigest: batch.requestDigest, phase,
      outcome: phase !== "terminal" ? null : batch.status === "failed" && committed > 0 ? "partial" : batch.status,
      applyAllowed: batch.status === "planned", recoveryAllowed: canRecover,
      ...(batch.failure ? { reason: batch.failure } : {}),
      backend: { kind: "headless-filesystem", bindingFingerprint: batch.bindingFingerprint },
      selection: { baseId: batch.path, view: proof.view, baseSha256: batch.beforeSha256, source: "local-disk-strict-filters" },
      rows, postflight: { status: batch.status === "committed" ? "verified" : batch.status === "planned" ? "not_started" : "unverified" },
      atomicity: "per-note", limitations: ["no_multi_file_transaction", "view_membership_is_preflight_only"] };
  }

  async status(ref: string) {
    const initial = this.require(ref);
    if (!pending(initial.status)) return this.receipt(initial);
    const proof = batchProof(initial);
    return this.backend.withBatchLocks(proof.rows.map(row => row.path), async () => {
      const row = this.require(ref);
      return this.receipt(pending(row.status) ? await this.reconcile(row) : row);
    });
  }

  private async reconcile(batch: ObsidianNoteReplacePlan) {
    const proof = batchProof(batch);
    let complete = true;
    for (const seal of proof.rows) {
      const child = this.child(seal, batch.projection!.intentDigest);
      const divergent = operatorOnly(child) && child?.filesystem?.divergentObservation !== undefined;
      if (child && pending(child.status) && !divergent) await this.notes.status(childPrefix + child.operationId);
      const observed = this.child(seal, batch.projection!.intentDigest);
      if (operatorOnly(observed)) {
        this.journal.settleUnpublishedFilesystem(batch.operationId, "failed", "base_rows_child_requires_operator");
        return this.journal.get(batch.operationId)!;
      }
      if (observed?.status !== "committed") complete = false;
    }
    if (complete) {
      try { return this.journal.commitAfterVerifiedProof(batch.operationId, ["applying", "outcome_unknown"]); }
      catch (error) { if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error; }
    }
    return this.journal.get(batch.operationId)!;
  }

  apply(ref: string, key: string) { return this.execute(ref, key, false); }
  recover(ref: string, key: string) { return this.execute(ref, key, true); }

  private async execute(ref: string, key: string, recovery: boolean) {
    const proof = batchProof(this.require(ref, key));
    for (const row of proof.rows) authorize(recovery ? "recover" : "apply", row.path, row.changedKeys, proof.rows.length);
    return this.backend.withBatchLocks(proof.rows.map(row => row.path), async () => {
      let current = this.require(ref, key);
      if (pending(current.status)) current = await this.reconcile(current);
      if (recovery ? !pending(current.status) : current.status !== "planned") return this.receipt(current);
      const intent = current.projection!.intentDigest;
      const candidates: ObsidianNoteReplacePlan[] = [];
      let blocked = false;
      for (const seal of proof.rows) {
        const child = this.child(seal, intent);
        if (child?.status === "committed") continue;
        if (child?.status === "applying" && child.filesystem?.stagedIdentity) return this.receipt(current);
        if (child && (child.status === "planned" || pending(child.status) && !child.filesystem?.stagedIdentity)) {
          candidates.push(child);
        } else {
          blocked = true;
        }
      }
      if (blocked) return this.stop(current, recovery, "base_rows_child_unavailable");

      let base;
      try { base = await this.backend.readBase(current.path); } catch (error) {
        if (isVaultPathCollision(error)) {
          this.stop(current, recovery, PATH_NORMALIZATION_COLLISION);
          throw error;
        }
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (!base || base.sha256 !== current.beforeSha256 || base.bindingFingerprint !== current.bindingFingerprint) {
        return this.stop(current, recovery, "base_rows_selection_changed");
      }
      const selected = compileHeadlessBaseSelection(base.yaml, proof.view);
      for (const child of candidates) {
        assertWriteAllowed({ operation: "bases_rows_patch_apply", action: recovery ? "recover" : "apply",
          target: child.path, targetType: "filePath", contentLength: child.nextContent.length });
        let matches: boolean;
        try {
          matches = selected(child.path) && await this.backend.matchesBatchBefore(child);
        } catch (error) {
          if (isVaultPathCollision(error)) {
            if (child.status === "planned") {
              this.journal.transition(child.operationId, ["planned"], "conflict", PATH_NORMALIZATION_COLLISION);
            }
            this.stop(current, recovery, PATH_NORMALIZATION_COLLISION);
          }
          throw error;
        }
        if (!matches) {
          if (child.status === "planned") this.journal.transition(child.operationId, ["planned"], "conflict", "base_rows_before_changed");
          blocked = true;
        }
      }
      if (blocked) return this.stop(current, recovery, "base_rows_before_changed");

      await this.backend.requireFreshSync();
      if (!recovery) current = this.journal.transition(current.operationId, ["planned"], "applying");
      const receipts = new Map<string, OperationReceipt>();
      for (const candidate of candidates) {
        let child = this.journal.get(candidate.operationId)!;
        // All batch paths are locked. No live child executor can own this row.
        if (child.status === "applying") {
          try {
            child = this.journal.transition(child.operationId, ["applying"], "outcome_unknown",
              "base_rows_interrupted_before_stage", child.executionOwner?.attemptId);
          } catch (error) {
            if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
            child = this.journal.get(child.operationId)!;
          }
        }
        const childRef = childPrefix + child.operationId;
        const receipt = child.status === "planned" ? await this.notes.apply(childRef, child.idempotencyKey)
          : await this.notes.recover(childRef, child.idempotencyKey);
        receipts.set(child.operationId, receipt);
        if (receipt.outcome !== "committed") {
          if (receipt.outcome === "outcome_unknown" || receipt.phase === "applying") {
            return this.receipt(await this.reconcile(current), receipts);
          }
          return this.stop(current, true, "base_rows_child_failed", receipts);
        }
      }
      return this.receipt(await this.reconcile(current), receipts);
    });
  }

  private stop(batch: ObsidianNoteReplacePlan, started: boolean, reason: string, receipts?: Map<string, OperationReceipt>) {
    const anyCommitted = batchProof(batch).rows.some(row => this.child(row, batch.projection!.intentDigest)?.status === "committed");
    const outcome = anyCommitted ? "failed" : "conflict";
    if (started) this.journal.settleUnpublishedFilesystem(batch.operationId, outcome, reason);
    else this.journal.transition(batch.operationId, ["planned"], outcome, reason);
    return this.receipt(this.journal.get(batch.operationId)!, receipts);
  }
}
