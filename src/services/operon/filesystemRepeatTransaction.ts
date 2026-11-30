import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { config } from "../../config/index.js";
import type { GovernedNoteReplaceRuntime } from "../../mcp-server/tools/governedNoteReplaceTools/runtime.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { operationDigest, type OperationReceipt } from "../operations/contract.js";
import { atomicExchangeUnavailable } from "../operations/filesystemAtomicExchange.js";
import { defaultFilesystemJournal, filesystemJournalPath, vaultIdentity } from "../operations/filesystemNoteBackend.js";
import { HeadlessOperationJournal, type HeadlessRow } from "../operations/headlessOperationJournal.js";
import { FILESYSTEM_OPERON_PROJECTION, OPERON_REPEAT_REGISTRY_PATH } from "../operations/obsidianNoteReplaceJournal.js";
import { OPERON_CONTRACT_VERSION, type OperonTask } from "./contract.js";
import { OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED, OPERON_REFUSAL_MESSAGES } from "./refusalCodes.js";

export const OPERON_REPEAT_REF = "operon-filesystem-repeat:v1:";
type Snapshot = Awaited<ReturnType<GovernedNoteReplaceRuntime["readForProjection"]>>;
type Action = "operon_transition_task" | "operon_update_recurrence";
type Request = { idempotencyKey: string; dryRun?: boolean };
type Seal = {
  action: Action;
  intent: string;
  binding: string;
  timeZone: string;
  before: OperonTask;
  noteBeforeHash: string;
  noteRef?: string;
  nextId?: string;
  registryRef: string;
  registryBefore: string;
  preview: boolean;
};
type Row = HeadlessRow<Seal>;
const NOTE_REF = "obsidian-note-replace:v1:";
const inProgress = (receipt: OperationReceipt) => receipt.phase === "applying" || receipt.outcome === "outcome_unknown";
const noReplay = async (): Promise<typeof OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED> =>
  OPERON_FILESYSTEM_RECOVERY_BINDING_CHANGED;
const conflict = (reasonCode: "operon_repeat_conflict" | "operon_repeat_rolled_back" | "idempotency_key_reused"): never => {
  throw new McpError(BaseErrorCode.CONFLICT, OPERON_REFUSAL_MESSAGES[reasonCode], { reasonCode });
};

/** The two child plans provide atomic exchange and crash witnesses. The
 * coordinator records which operation owns both targets until settlement. */
export class FilesystemOperonRepeatTransaction {
  constructor(private readonly notes: GovernedNoteReplaceRuntime) {}

  private journal() {
    const root = realpathSync.native(config.obsidianVaultPath!);
    const filename = config.headlessGovernedJournalPath
      ? filesystemJournalPath(root, config.headlessGovernedJournalPath) : defaultFilesystemJournal(root);
    return new HeadlessOperationJournal<Seal>(filename, vaultIdentity(root) + ":operon-repeat");
  }

  find(key: string) { return this.journal().transaction(tx => tx.read(key, true)); }

  pending() {
    return this.journal().transaction(tx => tx.pending(100)).map(row => ({
      recoveryRef: OPERON_REPEAT_REF + row.id, mutationKind: row.payload.action, createdAt: row.createdAt,
    }));
  }

  private require(ref: string) {
    const row = this.journal().transaction(tx => tx.read(ref.slice(OPERON_REPEAT_REF.length)));
    if (!ref.startsWith(OPERON_REPEAT_REF) || !row) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The filesystem Operon recurrence recovery is unknown.");
    }
    return row;
  }

  paths(ref: string) { return [this.require(ref).payload.before.path, OPERON_REPEAT_REGISTRY_PATH]; }

  private plan(snapshot: Snapshot, content: string, key: string, request: Request, identity: string, action: Action) {
    return this.notes.plan({
      path: snapshot.path, nextContent: content, idempotencyKey: key,
      idempotencyIdentity: identity, expectedBeforeSha256: snapshot.sha256,
      expectedBindingFingerprint: snapshot.bindingFingerprint,
      projection: { contractVersion: 1, kind: FILESYSTEM_OPERON_PROJECTION, publicIdempotencyKey: request.idempotencyKey,
        intentDigest: identity, proof: { action, repeatPart: true,
          ...(key.startsWith("optimike:projection:v1:operon-repeat:") && snapshot.path === OPERON_REPEAT_REGISTRY_PATH
            ? { repeatRollback: true } : {}),
          ...(snapshot.path === OPERON_REPEAT_REGISTRY_PATH ? { repeatRegistryPart: true } : {}),
          ...(request.dryRun ? { previewOnly: true } : {}) } },
    }, snapshot.sha256, request.dryRun);
  }

  async seal(key: string, request: Request, intent: string, action: Action, binding: string, timeZone: string,
    before: OperonTask, note: Snapshot, content: string, registry: Snapshot, registryAfter: string, nextId?: string) {
    const registryRef = (await this.plan(registry, registryAfter, key, request, intent, action)).planRef;
    const noteRef = content === note.content ? undefined : (await this.plan(note, content,
      this.childKey(key, "note"), request, operationDigest([intent, "note"]), action)).planRef;
    const now = new Date().toISOString();
    const payload = { action, intent, binding, timeZone, before, noteBeforeHash: note.sha256, noteRef, nextId, registryRef,
      registryBefore: registry.content, preview: request.dryRun === true };
    const winner = this.journal().transaction(tx => tx.read(key, true) ?? tx.insert({
      id: randomUUID(), key, phase: "planned", payload, createdAt: now, updatedAt: now,
    }));
    if (winner.payload.intent !== intent) conflict("idempotency_key_reused");
    return winner;
  }

  private childKey(key: string, part: string) {
    return "optimike:projection:v1:operon-repeat:" + operationDigest([key, part]);
  }

  async apply(row: Row, request: Request, verifyBinding: () => Promise<boolean>) {
    if (request.dryRun || row.payload.preview || row.phase !== "planned") return this.receipt(row, request, row.phase === "committed");
    const claimed = this.journal().transaction(tx => {
      const current = tx.read(row.id)!;
      return current.phase === "planned" ? tx.claim(current, [row.payload.before.path, OPERON_REPEAT_REGISTRY_PATH]) : current;
    });
    return this.run(claimed, request, verifyBinding);
  }

  recover(ref: string, request: Request, recoveryKey: string) {
    const row = this.require(ref);
    if (row.phase === "planned") conflict("operon_repeat_conflict");
    this.notes.bindOperonRecoveryKey(this.notes.inspect(row.payload.registryRef).operationId, recoveryKey);
    return this.run(row, request);
  }

  private async run(row: Row, request: Request, verifyBinding?: () => Promise<boolean>) {
    if (row.phase !== "applying") return this.receipt(row, request, row.phase === "committed");
    const journal = this.journal();
    const token = randomUUID();
    if (!journal.transaction(tx => tx.beginAttempt(row.id, token))) {
      return this.receipt(journal.transaction(tx => tx.read(row.id)!), request, false);
    }
    const seal = row.payload;
    const finish = (phase: "committed" | "conflict", reason?: string) =>
      this.receipt(journal.transaction(tx => tx.settle(row, phase, reason)), request, false);
    const pending = () => this.receipt(row, request, false);
    const readNote = () => this.notes.readForProjection(seal.before.path);
    const readRegistry = () => this.notes.readForProjection(OPERON_REPEAT_REGISTRY_PATH);

    try {
      return await this.notes.lockFilesystemNotes([seal.before.path, OPERON_REPEAT_REGISTRY_PATH], async () => {
        const registryPlan = this.notes.inspect(seal.registryRef);
        let registry = await this.notes.status(seal.registryRef);
        let note = seal.noteRef ? await this.notes.status(seal.noteRef) : undefined;
        const verifyRegistry = async () => registry.outcome === "committed" &&
          (await readRegistry()).sha256 === registry.afterProof?.details?.sha256;
        if (note?.outcome === "committed") return await verifyRegistry() ? finish("committed") : pending();

        const rollbackKey = this.childKey(row.key, "rollback");
        const rollback = this.notes.findPlanByIdempotencyKey(rollbackKey);
        if (rollback) {
          if (note && inProgress(note)) return pending();
          const result = await this.compensate(NOTE_REF + rollback.operationId, rollbackKey);
          return result.outcome === "committed" ? finish("conflict", "operon_repeat_rolled_back") : pending();
        }

        if ((await this.notes.filesystemStatus()).backend.headlessReplacement !== "exchange") throw atomicExchangeUnavailable();

        if (registry.phase === "planned") {
          const [source, sidecar] = await Promise.all([readNote(), readRegistry()]);
          if (!verifyBinding || !await verifyBinding() || source.sha256 !== seal.noteBeforeHash ||
              sidecar.sha256 !== registryPlan.beforeSha256) return finish("conflict", "operon_repeat_conflict");
          registry = await this.notes.apply(seal.registryRef, registryPlan.idempotencyKey);
        } else if (!verifyBinding && inProgress(registry)) {
          registry = await this.notes.recover(seal.registryRef, registryPlan.idempotencyKey, "verified", noReplay);
        }

        if (registry.postflight.reason === "headless_atomic_exchange_unavailable") throw atomicExchangeUnavailable();
        if (inProgress(registry)) return pending();
        if (registry.outcome !== "committed") return finish("conflict", "operon_repeat_conflict");

        if (!verifyBinding && note && inProgress(note)) {
          const notePlan = this.notes.inspect(seal.noteRef!);
          note = await this.notes.recover(seal.noteRef!, notePlan.idempotencyKey, "verified", noReplay);
        }
        if (note?.outcome === "committed") return await verifyRegistry() ? finish("committed") : pending();
        if (note && inProgress(note)) return pending();
        const sidecar = await readRegistry();
        if (sidecar.sha256 !== registry.afterProof?.details?.sha256) return pending();
        const source = await readNote();
        if (!note && source.sha256 === seal.noteBeforeHash) return finish("committed");

        if (note?.phase === "planned" && verifyBinding && source.sha256 === seal.noteBeforeHash && await verifyBinding()) {
          const notePlan = this.notes.inspect(seal.noteRef!);
          if ((await readRegistry()).sha256 !== sidecar.sha256) return pending();
          const applied = await this.notes.apply(seal.noteRef!, notePlan.idempotencyKey);
          if (applied.outcome === "committed") return await verifyRegistry() ? finish("committed") : pending();
          if (inProgress(applied)) return pending();
        }

        // Never undo an uncertain note effect. The sidecar CAS also protects
        // all unrelated series modified after the first publication.
        const undo = await this.plan(sidecar, seal.registryBefore, rollbackKey, { idempotencyKey: request.idempotencyKey },
          operationDigest([seal.intent, "rollback"]), seal.action);
        const result = await this.compensate(undo.planRef, rollbackKey);
        return result.outcome === "committed" ? finish("conflict", "operon_repeat_rolled_back") : pending();
      });
    } catch (error) {
      if (error instanceof McpError && ["operon_repeat_conflict", "operon_repeat_rolled_back",
        "headless_atomic_exchange_unavailable"].includes(String(error.details?.reasonCode))) throw error;
      return pending();
    } finally {
      journal.transaction(tx => tx.endAttempt(row.id, token));
    }
  }

  private async compensate(ref: string, key: string) {
    const current = await this.notes.status(ref);
    if (current.phase === "planned") return this.notes.apply(ref, key);
    if (inProgress(current)) return this.notes.recover(ref, key);
    return current;
  }

  private receipt(row: Row, request: Request, replayed: boolean) {
    const base = { contractVersion: OPERON_CONTRACT_VERSION, operationId: row.id,
      idempotencyKey: request.idempotencyKey, source: "filesystem", stale: false, planDigest: row.payload.intent };
    if (row.phase === "conflict") conflict(row.reason === "operon_repeat_rolled_back" ? row.reason : "operon_repeat_conflict");
    if (row.phase === "applying") return { ...base, ok: false, status: "outcome-unknown", requested: {},
      error: { code: "outcome_unknown", message: "The Operon note and series registry need same-plan recovery." },
      retryable: false, recoveryRef: OPERON_REPEAT_REF + row.id, recoveryRequired: true, mutationMayHaveApplied: true };
    return { ...base, ok: true, status: row.phase === "planned" ? "planned" : replayed ? "already-applied" : "applied",
      requested: request, before: row.payload.before,
      ...(row.payload.nextId && row.phase === "committed" ? { nextOccurrenceId: row.payload.nextId } : {}),
      ...(row.phase === "planned" ? { plan: { paths: this.paths(OPERON_REPEAT_REF + row.id) } } : {}),
      ...(replayed ? { replayed: true } : {}) };
  }
}
