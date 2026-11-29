import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { config } from "../../config/index.js";
import type { GovernedNoteReplaceRuntime } from "../../mcp-server/tools/governedNoteReplaceTools/runtime.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { operationDigest, type OperationReceipt } from "../operations/contract.js";
import { atomicExchangeUnavailable } from "../operations/filesystemAtomicExchange.js";
import { defaultFilesystemJournal, filesystemJournalPath, vaultIdentity } from "../operations/filesystemNoteBackend.js";
import { HeadlessOperationJournal, type HeadlessRow } from "../operations/headlessOperationJournal.js";
import { FILESYSTEM_OPERON_PROJECTION } from "../operations/obsidianNoteReplaceJournal.js";
import { OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED } from "./refusalCodes.js";
import { OPERON_CONTRACT_VERSION, type OperonTask } from "./contract.js";

export const OPERON_RELOCATION_REF = "operon-filesystem-relocation:v1:";
const NOTE_REF = "obsidian-note-replace:v1:";
const ACTION = "operon_relocate_task";

type Snapshot = Awaited<ReturnType<GovernedNoteReplaceRuntime["readForProjection"]>>;
type Change = { snapshot: Snapshot; content: string };
type Seal = {
  intent: string;
  binding: string;
  before: OperonTask;
  sourceRef: string;
  destinationRef: string;
  taskLine: string;
  blank: string;
  rollbackKey: string;
};

function conflict(message: string, reasonCode = "operon_relocation_conflict"): never {
  throw new McpError(BaseErrorCode.CONFLICT, message, { reasonCode });
}

export class FilesystemOperonRelocation {
  constructor(private readonly notes: GovernedNoteReplaceRuntime) {}

  private journal() {
    const root = realpathSync.native(config.obsidianVaultPath!);
    const filename = config.headlessGovernedJournalPath
      ? filesystemJournalPath(root, config.headlessGovernedJournalPath) : defaultFilesystemJournal(root);
    return new HeadlessOperationJournal<Seal>(filename, vaultIdentity(root) + ":operon-relocation");
  }

  find(key: string) { return this.journal().transaction(tx => tx.read(key, true)); }

  pending() {
    return this.journal().transaction(tx => tx.pending(100)).map(row => ({
      recoveryRef: OPERON_RELOCATION_REF + row.id, mutationKind: ACTION, createdAt: row.createdAt,
    }));
  }

  private require(ref: string) {
    const row = this.journal().transaction(tx => tx.read(ref.slice(OPERON_RELOCATION_REF.length)));
    if (!ref.startsWith(OPERON_RELOCATION_REF) || !row) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The filesystem Operon relocation is unknown.");
    }
    return row;
  }

  paths(ref: string) {
    const { sourceRef, destinationRef } = this.require(ref).payload;
    return [this.notes.inspect(sourceRef).path, this.notes.inspect(destinationRef).path];
  }

  async seal(key: string, publicKey: string, intent: string, binding: string, task: OperonTask,
    source: Change, destination: Change, taskLine: string, blank: string, preview: boolean) {
    const planPart = async (change: Change, part: string, internalKey: string) => {
      const { snapshot, content } = change;
      const identity = operationDigest([intent, part]);
      const receipt = await this.notes.plan({
        path: snapshot.path, nextContent: content, idempotencyKey: internalKey,
        idempotencyIdentity: identity, expectedBeforeSha256: snapshot.sha256,
        expectedBindingFingerprint: snapshot.bindingFingerprint,
        projection: { contractVersion: 1, kind: FILESYSTEM_OPERON_PROJECTION, publicIdempotencyKey: publicKey,
          intentDigest: identity, proof: { action: ACTION, relocationPart: part, ...(preview ? { previewOnly: true } : {}) } },
      }, snapshot.sha256, preview);
      return NOTE_REF + receipt.operationId;
    };
    const destinationRef = await planPart(destination, "destination", key);
    const sourceRef = await planPart(source, "source", "optimike:projection:v1:operon-relocation:" + operationDigest([key, "source"]));
    const now = new Date().toISOString();
    const rollbackKey = "optimike:projection:v1:operon-relocation:" + operationDigest([key, "rollback"]);
    const payload = { intent, binding, before: task, sourceRef, destinationRef, taskLine, blank, rollbackKey };
    return this.journal().transaction(tx => tx.read(key, true) ?? tx.insert({
      id: randomUUID(), key, phase: "planned", payload, createdAt: now, updatedAt: now,
    }));
  }

  async apply(row: HeadlessRow<Seal>, requested: { idempotencyKey: string; dryRun: boolean }, verifyBinding: () => Promise<boolean>) {
    if (requested.dryRun || row.phase !== "planned") return this.receipt(row, requested, row.phase === "committed");
    const { sourceRef, destinationRef } = row.payload;
    const claimed = this.journal().transaction(tx => {
      const current = tx.read(row.id)!;
      return current.phase === "planned" ? tx.claim(current, [this.notes.inspect(sourceRef).path, this.notes.inspect(destinationRef).path]) : current;
    });
    return this.run(claimed, requested, false, verifyBinding);
  }

  recover(ref: string, requested: { idempotencyKey: string }, key: string) {
    const row = this.require(ref);
    if (row.phase === "planned") conflict("This relocation has no dispatched effect to recover.");
    this.notes.bindOperonRecoveryKey(this.notes.inspect(row.payload.destinationRef).operationId, key);
    return this.run(row, requested, true);
  }

  private async run(row: HeadlessRow<Seal>, requested: { idempotencyKey: string }, recover: boolean,
    verifyBinding?: () => Promise<boolean>) {
    if (row.phase !== "applying") return this.receipt(row, requested, row.phase === "committed");
    const journal = this.journal();
    const token = randomUUID();
    if (!journal.transaction(tx => tx.beginAttempt(row.id, token))) {
      return this.receipt(journal.transaction(tx => tx.read(row.id)!), requested, false);
    }
    const seal = row.payload;
    const finish = (phase: "committed" | "conflict", reason?: string) =>
      this.receipt(journal.transaction(tx => tx.settle(row, phase, reason)), requested, false);
    const source = this.notes.inspect(seal.sourceRef);
    const destination = this.notes.inspect(seal.destinationRef);
    const read = async (path: string) => this.notes.readForProjection(path);
    const settlePart = async (ref: string) => this.notes.status(ref);

    try {
      return await this.notes.lockFilesystemNotes([source.path, destination.path], async () => {
        let [first, second] = await Promise.all([settlePart(seal.destinationRef), settlePart(seal.sourceRef)]);
        const verifyCommit = async (left: OperationReceipt, right: OperationReceipt) =>
          (await read(destination.path)).sha256 === left.afterProof?.details?.sha256 &&
          (await read(source.path)).sha256 === right.afterProof?.details?.sha256;
        if (first.outcome === "committed" && second.outcome === "committed") {
          return await verifyCommit(first, second) ? finish("committed") : this.receipt(row, requested, false);
        }

        const rollback = this.notes.findPlanByIdempotencyKey(seal.rollbackKey);
        if (rollback) {
          const ref = NOTE_REF + rollback.operationId;
          const sourceStillHasTask = (await read(source.path)).content.split("\n").includes(seal.taskLine);
          const result = sourceStillHasTask ? await this.finishRollback(ref, seal.rollbackKey) : await settlePart(ref);
          if (result.outcome === "committed") return finish("conflict", "operon_relocation_rolled_back");
          return this.receipt(row, requested, false);
        }

        if ((await this.notes.filesystemStatus()).backend.headlessReplacement !== "exchange") throw atomicExchangeUnavailable();

        if (recover && first.outcome === "outcome_unknown") {
          first = await this.notes.recover(seal.destinationRef, destination.idempotencyKey, "verified",
            async () => OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED);
        }
        if (recover && second.outcome === "outcome_unknown") {
          second = await this.notes.recover(seal.sourceRef, source.idempotencyKey, "verified",
            async () => OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED);
          if (second.outcome === "outcome_unknown" || second.phase === "applying") return this.receipt(row, requested, false);
          if (second.outcome === "committed") return await verifyCommit(first, second)
            ? finish("committed") : this.receipt(row, requested, false);
        }
        if (first.phase === "planned") {
          if (recover) return finish("conflict", "operon_relocation_interrupted_before_write");
          const hashesMatch = (await read(source.path)).sha256 === source.beforeSha256 &&
            (await read(destination.path)).sha256 === destination.beforeSha256;
          if (!hashesMatch || !await verifyBinding?.()) return finish("conflict");
          const applied = await this.notes.apply(seal.destinationRef, destination.idempotencyKey);
          if (applied.outcome !== "committed") {
            return applied.outcome === "conflict" ? finish("conflict") : this.receipt(row, requested, false);
          }
        } else if (first.outcome !== "committed") {
          if (first.outcome === "conflict" || first.outcome === "failed" || first.outcome === "rejected") return finish("conflict");
          // Reconcile an attempted first write without starting a new one.
          return this.receipt(row, requested, false);
        }

        const target = await read(destination.path);
        const published = await settlePart(seal.destinationRef);
        if (target.sha256 !== published.afterProof?.details?.sha256) return this.receipt(row, requested, false);
        const currentSource = await read(source.path);
        if (!recover && currentSource.sha256 === source.beforeSha256 && await verifyBinding?.()) {
          const applied = await this.notes.apply(seal.sourceRef, source.idempotencyKey);
          if (applied.outcome === "committed") return await verifyCommit(published, applied)
            ? finish("committed") : this.receipt(row, requested, false);
          if (applied.outcome !== "conflict") return this.receipt(row, requested, false);
        }

        // A rollback can only remove the published copy if the exact original
        // task is still present. Refuse to overwrite intervening edits on either side.
        const original = await read(source.path);
        const sourceCopies = original.content.split("\n").filter(line => line === seal.taskLine).length;
        const destinationLines = target.content.split("\n");
        const line = destinationLines.indexOf(seal.taskLine);
        if (sourceCopies !== 1 || line < 0 || line !== destinationLines.lastIndexOf(seal.taskLine)) {
          return this.receipt(row, requested, false);
        }
        destinationLines[line] = seal.blank;
        const rollbackContent = destinationLines.join("\n");
        const rollbackPlan = await this.notes.plan({
          path: destination.path, nextContent: rollbackContent, idempotencyKey: seal.rollbackKey,
          idempotencyIdentity: seal.intent, expectedBeforeSha256: target.sha256, expectedBindingFingerprint: target.bindingFingerprint,
          projection: { contractVersion: 1, kind: FILESYSTEM_OPERON_PROJECTION, publicIdempotencyKey: requested.idempotencyKey,
            intentDigest: seal.intent, proof: { action: ACTION, relocationPart: "rollback" } },
        }, target.sha256);
        if ((await read(source.path)).sha256 !== original.sha256) return this.receipt(row, requested, false);
        const result = await this.finishRollback(rollbackPlan.planRef, seal.rollbackKey);
        return result.outcome === "committed" ? finish("conflict", "operon_relocation_rolled_back") : this.receipt(row, requested, false);
      });
    } catch (error) {
      if (error instanceof McpError && error.code === BaseErrorCode.CONFLICT &&
          (error.details?.reasonCode === "operon_relocation_rolled_back" ||
           error.details?.reasonCode === "operon_relocation_interrupted_before_write" ||
           error.details?.reasonCode === "operon_relocation_conflict")) throw error;
      if (error instanceof McpError && error.details?.reasonCode === "headless_atomic_exchange_unavailable") throw error;
      return this.receipt(row, requested, false);
    } finally {
      journal.transaction(tx => tx.endAttempt(row.id, token));
    }
  }

  private async finishRollback(ref: string, key: string): Promise<OperationReceipt> {
    const status = await this.notes.status(ref);
    if (status.phase === "planned") return this.notes.apply(ref, key);
    if (status.outcome === "outcome_unknown") return this.notes.recover(ref, key);
    return status;
  }

  private receipt(row: HeadlessRow<Seal>, requested: { idempotencyKey: string }, alreadyApplied: boolean) {
    const base = { contractVersion: OPERON_CONTRACT_VERSION, operationId: row.id, idempotencyKey: requested.idempotencyKey,
      source: "filesystem", stale: false, planDigest: row.payload.intent };
    if (row.phase === "conflict") {
      conflict(row.reason === "operon_relocation_rolled_back" ? "The relocation was rolled back. The original task was preserved."
        : "The relocation could not publish both sealed notes.", row.reason);
    }
    if (row.phase === "applying") return { ...base, ok: false, status: "outcome-unknown", requested: {},
      error: { code: "outcome_unknown", message: "The two-note Operon relocation needs same-plan recovery." },
      retryable: false, recoveryRef: OPERON_RELOCATION_REF + row.id, recoveryRequired: true, mutationMayHaveApplied: true };
    return { ...base, ok: true, status: row.phase === "planned" ? "planned" : alreadyApplied ? "already-applied" : "applied",
      requested, before: row.payload.before,
      ...(row.phase === "planned" ? { plan: { paths: this.paths(OPERON_RELOCATION_REF + row.id) } } : {}) };
  }
}
