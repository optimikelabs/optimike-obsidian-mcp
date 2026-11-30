import { normalizeVaultPathIdentity, isVaultPathCollision, PATH_NORMALIZATION_COLLISION } from "../vaultPathIdentity.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { NATIVE_MOVE_PREFIX, nativeDigest } from "../nativeNoteMoveContract.js";
import { NOTE_DELETE_PREFIX } from "../noteDeleteContract.js";
import { assertNewNotePath } from "../noteNameMcp.js";
import { HEADLESS_LINK_COVERAGE_INCOMPLETE, incompleteHeadlessLinkCoverageError } from "../headlessLinkCoverage.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { assertHeadlessSyncWriteAllowed } from "../upstreamSyncEvidence.js";
import { requestContextService } from "../../utils/index.js";
import type { VaultCacheService } from "../obsidianRestAPI/vaultCache/service.js";
import type { MarkdownLinkReference } from "../obsidianRestAPI/vaultCache/markdownLinkReferences.js";
import { MarkdownLinkResolver } from "../obsidianRestAPI/vaultCache/markdownLinkResolver.js";
import { HeadlessOperationJournal, type HeadlessRow } from "./headlessOperationJournal.js";
import { headlessVaultWriteLock } from "./headlessWriteAuthority.js";
import { VaultImageTransaction, type VaultImageEdit } from "./vaultImageTransaction.js";
import {
  applyLinkEdits, rewriteIncoming,
} from "./headlessMoveLinks.js";
import {
  HeadlessVaultFiles, filesystemConflict, foldedPath, readVaultAppSettings, safeRelativePath, startProbeCleanup, vaultBinding,
} from "./headlessVaultFiles.js";

const PREVIEW_LIMIT = 12;
const BACKLINK_LIMIT = 100;
const BACKLINK_INSPECTION_LIMIT = 1000;
type RecoveryAction = "resume" | "abandon" | "rollback";
const PREFIX = { move: NATIVE_MOVE_PREFIX, delete: NOTE_DELETE_PREFIX };
const WRITE_OPERATIONS = {
  move: { plan: "obsidian_note_move_plan", apply: "obsidian_note_move_apply" },
  delete: { plan: "obsidian_note_delete_plan", apply: "obsidian_note_delete_apply" },
} as const;
type Intent = { kind: "move"; source: string; destination: string } |
  { kind: "delete"; source: string; acknowledged: boolean };
type Rewrite = NonNullable<ReturnType<typeof rewriteIncoming>["rewrite"]> & { path: string; beforeHash: string };
type Snapshot = {
  intent: Intent; destination: string; beforeHash: string; identity: string; size: number;
  sourceImage?: string;
  settings: ReturnType<typeof readVaultAppSettings>; rewrites: Rewrite[];
  graphProofs?: Array<{ path: string; digest: string }>;
  backlinks: Array<{ sourcePath: string; count: number }>;
};

function graphProof(references: readonly MarkdownLinkReference[], note: string, resolver: MarkdownLinkResolver): string {
  return nativeDigest(references.map(ref =>
    [resolver.resolve(note, ref.linkPath)?.path ?? null, ref.subpath, ref.kind]));
}

function planConflictReason(error: McpError) {
  if (isVaultPathCollision(error)) return PATH_NORMALIZATION_COLLISION;
  if (error.details?.reasonCode === "headless_destination_exists") return "headless_destination_exists";
  return error.details?.reasonCode === HEADLESS_LINK_COVERAGE_INCOMPLETE
    ? HEADLESS_LINK_COVERAGE_INCOMPLETE : "headless_plan_stale";
}

function inverseEdits(rewrite: Rewrite) {
  let shift = 0;
  return [...rewrite.edits].reverse().map(edit => {
    const start = edit.start + shift;
    shift += edit.after.length - (edit.end - edit.start);
    return { start, end: start + edit.after.length, before: rewrite.beforeText.slice(edit.start, edit.end) };
  }).reverse();
}

export class HeadlessNoteOperations {
  private readonly context = requestContextService.createRequestContext({ operation: "HeadlessNoteOperations" });

  constructor(private readonly root: string, private readonly journalPath: string, private readonly cache: VaultCacheService) {
    void startProbeCleanup(root);
  }

  private bound() {
    const binding = vaultBinding(this.root);
    return {
      files: new HeadlessVaultFiles(binding.canonical),
      journal: new HeadlessOperationJournal<Snapshot>(this.journalPath, binding.fingerprint),
      fingerprint: binding.fingerprint,
    };
  }

  private authorize(kind: Intent["kind"], phase: "plan" | "apply", source: string) {
    assertWriteAllowed({ operation: WRITE_OPERATIONS[kind][phase], action: phase,
      target: source, targetType: "filePath", destructive: true });
  }

  private requireCompleteLinks(note: string, content: string, bytes: number, editable = false) {
    const source = this.cache.extractFilesystemLinkSource(content, bytes, editable);
    if (!source.complete) {
      const indexCoverage = { limitedSourceCount: 1, limitedSources: [{ path: note, reason: source.limitReason ?? "region" }] };
      throw incompleteHeadlessLinkCoverageError(indexCoverage);
    }
    return source.references;
  }

  private async capture(intent: Intent, files: HeadlessVaultFiles, native = !config.headlessAllowTransientAbsence): Promise<Snapshot> {
    const diskPath = (relative: string, moveDestination = false) =>
      path.relative(files.root, files.locate(relative, false, moveDestination)).split(path.sep).join("/");
    const sourcePath = diskPath(intent.source);
    intent = intent.kind === "move"
      ? { ...intent, source: sourcePath, destination: diskPath(intent.destination, true) }
      : { ...intent, source: sourcePath };
    const settings = readVaultAppSettings(files.root);
    const inspectLinks = intent.kind === "delete" || settings.updateLinks;
    const inventory = await this.cache.readFilesystemMoveInventory(intent.source, intent.kind === "move" ? intent.destination : undefined,
      inspectLinks ? BACKLINK_INSPECTION_LIMIT : 0);
    if (inspectLinks && inventory.sources.length > BACKLINK_INSPECTION_LIMIT) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Too many candidate notes for bounded link inspection.",
        { reasonCode: "headless_backlink_inspection_limit" });
    }
    if (intent.kind === "delete" && settings.trashPreference !== "local") {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Select Obsidian's vault trash before planning headless deletion.",
        { reasonCode: "headless_trash_preference_unsupported" });
    }
    const source = "/" + intent.source;
    if (!inventory.paths.includes(source) || !this.cache.allowsHeadlessOperationSource(intent.source)) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The source is outside the filesystem link inventory.");
    }
    const original = files.state(intent.source, { readBytes: native || settings.updateLinks && intent.kind === "move" &&
      intent.source.toLowerCase().endsWith(".md") });
    if (!original) throw new McpError(BaseErrorCode.NOT_FOUND, "Source file unavailable.");
    const before = MarkdownLinkResolver.fromPaths(inventory.paths);
    const isTrash = (value: string) => foldedPath(value).startsWith(foldedPath(settings.trashFolder) + "/");
    if (isTrash(intent.source)) filesystemConflict("The source is already in the vault trash.");
    const destination = intent.kind === "move" ? intent.destination : this.trashDestination(intent.source, files, settings.trashFolder);
    if (intent.kind === "move" && (isTrash(destination) || !this.cache.allowsHeadlessOperationSource(destination))) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The destination is outside the filesystem link inventory.");
    }
    if (files.state(destination, { allowMissingParents: intent.kind === "delete" })) {
      filesystemConflict("The destination already exists.", "headless_destination_exists");
    }
    const after = MarkdownLinkResolver.fromPaths(inventory.paths.filter(item => item !== source).concat("/" + destination));
    const snapshot: Snapshot = { intent, destination, beforeHash: original.hash, identity: original.identity,
      size: original.size, settings, rewrites: [], backlinks: [], graphProofs: [] };
    if (native) snapshot.sourceImage = original.bytes!.toString("base64");
    const scoped = new Set(inventory.sources);
    if (intent.kind === "move" && intent.source.toLowerCase().endsWith(".md")) scoped.add(source);
    for (const indexedPath of scoped) {
      if (!inspectLinks || (intent.kind === "delete" && indexedPath === source)) continue;
      await yieldToEventLoop();
      const note = indexedPath.slice(1);
      const state = note === intent.source ? original : files.state(note, { readBytes: true });
      if (!state?.bytes) filesystemConflict("An indexed backlink source disappeared.");
      const content = state.bytes.toString("utf8");
      const links = this.requireCompleteLinks(note, content, state.size, intent.kind === "move");
      if (intent.kind === "delete") {
        const count = links.filter(ref => before.resolve(indexedPath, ref.linkPath)?.path === source).length;
        if (count) snapshot.backlinks.push({ sourcePath: note, count });
      } else {
        const { rewrite, references } = rewriteIncoming(content, indexedPath, source, "/" + destination, before, after,
          settings, links, next => this.requireCompleteLinks(note, next, Buffer.byteLength(next)));
        const resultPath = indexedPath === source ? "/" + destination : indexedPath;
        snapshot.graphProofs!.push({ path: resultPath.slice(1), digest: graphProof(references, resultPath, after) });
        if (!rewrite) continue;
        if (!Buffer.from(content).equals(state.bytes)) {
          throw new McpError(BaseErrorCode.VALIDATION_ERROR, "A backlink source is not valid UTF-8.");
        }
        snapshot.rewrites.push({ path: note, beforeHash: state.hash, ...rewrite });
      }
      if (snapshot.rewrites.length > BACKLINK_LIMIT || snapshot.backlinks.length > BACKLINK_LIMIT) {
        throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Too many notes to rewrite or report as backlinks.",
          { reasonCode: "headless_backlink_limit" });
      }
    }
    if (Buffer.byteLength(JSON.stringify(snapshot)) > 4 * 1024 * 1024) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The operation exceeds the sealed plan size limit.");
    }
    return snapshot;
  }

  private trashDestination(source: string, files: HeadlessVaultFiles, folder: string): string {
    const { dir, name, ext } = path.posix.parse(source);
    for (let suffix = 0; suffix <= 1000; suffix++) {
      const candidate = path.posix.join(folder, dir, name + (suffix ? `.${suffix}` : "") + ext);
      try {
        if (!files.state(candidate, { allowMissingParents: true })) return candidate;
      } catch (error) {
        if (!(error instanceof McpError && error.code === BaseErrorCode.CONFLICT &&
            error.message === "Use the exact case of the existing vault path.")) throw error;
      }
    }
    return filesystemConflict("No collision-free trash destination is available.");
  }

  async planMove(input: { sourcePath: string; destinationPath: string; idempotencyKey: string }) {
    const source = safeRelativePath(input.sourcePath);
    const destination = safeRelativePath(input.destinationPath);
    assertNewNotePath(destination, { extensions: null });
    if (foldedPath(source) === foldedPath(destination) ||
        path.posix.extname(source).toLowerCase() !== path.posix.extname(destination).toLowerCase()) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Choose a different destination with the same extension.");
    }
    return this.plan({ kind: "move", source, destination }, input.idempotencyKey);
  }

  async planDelete(input: { path: string; acknowledgeBacklinks?: boolean; idempotencyKey: string }) {
    const source = safeRelativePath(input.path);
    if (!source.toLowerCase().endsWith(".md")) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Deletion requires a Markdown note.");
    }
    return this.plan({ kind: "delete", source, acknowledged: input.acknowledgeBacklinks === true }, input.idempotencyKey);
  }

  private async plan(intent: Intent, key: string) {
    this.authorize(intent.kind, "plan", intent.source);
    const { files, journal } = this.bound();
    const internalKey = this.key(intent.kind, key);
    const replay = (existing: HeadlessRow<Snapshot>) => {
      const identity = (value: Intent) => value.kind === "move"
        ? { ...value, source: normalizeVaultPathIdentity(value.source), destination: normalizeVaultPathIdentity(value.destination) }
        : { ...value, source: normalizeVaultPathIdentity(value.source) };
      if (nativeDigest(identity(intent)) !== nativeDigest(identity(existing.payload.intent))) {
        filesystemConflict("The idempotency key names another request.");
      }
      return this.receipt(existing);
    };
    const existing = journal.transaction(tx => tx.read(internalKey, true));
    if (existing) return replay(existing);
    const payload = await this.capture(intent, files);
    if (payload.sourceImage === undefined) files.probeHardLinks(intent.source, payload.destination, intent.kind === "delete");
    else this.imageAuthority(files, payload).assertSupported(this.imageEdits(payload));
    return journal.transaction(tx => {
      const winner = tx.read(internalKey, true);
      if (winner) return replay(winner);
      const now = new Date().toISOString();
      const refused = intent.kind === "delete" && payload.backlinks.length > 0 && !intent.acknowledged;
      return this.receipt(tx.insert({ id: randomUUID(), key: internalKey, phase: refused ? "rejected" : "planned",
        payload, createdAt: now, updatedAt: now }));
    });
  }

  private key(kind: Intent["kind"], key: string) {
    return nativeDigest([kind, key]);
  }

  private get(kind: Intent["kind"], ref: string, journal: HeadlessOperationJournal<Snapshot>, key?: string) {
    const prefix = PREFIX[kind];
    if (typeof ref !== "string" || !ref.startsWith(prefix) || !/^[a-f0-9-]{36}$/u.test(ref.slice(prefix.length))) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid plan reference.",
        { reasonCode: "headless_plan_ref_invalid" });
    }
    const id = ref.slice(prefix.length);
    const row = journal.transaction(tx => tx.read(id));
    if (!row || row.payload.intent.kind !== kind) throw new McpError(BaseErrorCode.NOT_FOUND, "Plan unavailable.");
    if (key !== undefined && row.key !== this.key(kind, key)) filesystemConflict("The idempotency key does not match.");
    return row;
  }

  async apply(kind: Intent["kind"], ref: string, key: string) {
    return headlessVaultWriteLock(this.root, this.journalPath).run(() => this.applyUnderVaultLock(kind, ref, key));
  }

  private async applyUnderVaultLock(kind: Intent["kind"], ref: string, key: string) {
    const { files, journal, fingerprint } = this.bound();
    const row = this.get(kind, ref, journal, key);
    if (row.phase !== "planned") return this.status(kind, ref);
    this.authorize(kind, "apply", row.payload.intent.source);
    const revision = journal.transaction(tx => {
      tx.ensureVaultAvailable();
      return tx.revision();
    });
    let eligible = false;
    let conflictReason = "headless_plan_stale";
    try {
      const fresh = await this.capture(row.payload.intent, files, row.payload.sourceImage !== undefined);
      eligible = nativeDigest(fresh) === nativeDigest(row.payload) && this.allBefore(files, row.payload);
    }
    catch (error) {
      if (!(error instanceof McpError && [BaseErrorCode.NOT_FOUND, BaseErrorCode.CONFLICT, BaseErrorCode.VALIDATION_ERROR].includes(error.code))) throw error;
      conflictReason = planConflictReason(error);
    }
    if (this.bound().fingerprint !== fingerprint) filesystemConflict("The configured vault changed.");
    if (eligible) {
      await assertHeadlessSyncWriteAllowed(this.context, this.root);
      if (row.payload.sourceImage !== undefined) this.imageAuthority(files, row.payload).assertSupported(this.imageEdits(row.payload));
    }
    const claimed = journal.transaction(tx => {
      const current = tx.read(row.id)!;
      if (current.phase !== "planned") return { row: current, run: false };
      if (tx.revision() !== revision) filesystemConflict("The vault graph changed during validation. Recheck the same plan.");
      if (!eligible) {
        return { row: tx.settle(current, "conflict", conflictReason), run: false };
      }
      return { row: tx.claim(current, this.paths(current.payload)), run: true };
    });
    if (!claimed.run) return this.receipt(claimed.row);
    return this.runPending(files, journal, claimed.row, "apply");
  }

  async status(kind: Intent["kind"], ref: string) {
    return headlessVaultWriteLock(this.root, this.journalPath).run(() => this.statusUnderVaultLock(kind, ref));
  }

  private async statusUnderVaultLock(kind: Intent["kind"], ref: string) {
    const { files, journal } = this.bound();
    const row = this.get(kind, ref, journal);
    const result = await (row.phase === "applying" ? this.runPending(files, journal, row, "status") :
      this.withCache(row, files, journal));
    const probeCleanup = files.orphanedLegacyProbes();
    return probeCleanup ? { ...result, probeCleanup } : result;
  }

  async recover(kind: Intent["kind"], ref: string, key: string, action: RecoveryAction = "resume") {
    return headlessVaultWriteLock(this.root, this.journalPath).run(() => this.recoverUnderVaultLock(kind, ref, key, action));
  }

  private async recoverUnderVaultLock(kind: Intent["kind"], ref: string, key: string, action: RecoveryAction) {
    const { files, journal } = this.bound();
    const row = this.get(kind, ref, journal, key);
    if (action === "rollback") return this.rollbackImages(row, files, journal);
    if (row.phase === "applying") this.authorize(kind, "apply", row.payload.intent.source);
    if (row.phase === "applying" && action === "resume") await assertHeadlessSyncWriteAllowed(this.context, this.root);
    await files.cleanProbes(this.paths(row.payload));
    if (row.phase !== "applying") return this.withCache(row, files, journal);
    return this.runPending(files, journal, row, action);
  }

  private paths(plan: Snapshot) {
    return [plan.intent.source, plan.destination, ...plan.rewrites.map(item => item.path)];
  }

  private allBefore(files: HeadlessVaultFiles, plan: Snapshot) {
    const source = files.state(plan.intent.source);
    return source?.hash === plan.beforeHash && source.identity === plan.identity &&
      !files.state(plan.destination, { allowMissingParents: plan.intent.kind === "delete" }) &&
      plan.rewrites.every(item => files.state(item.path)?.hash === item.beforeHash);
  }

  private observe(files: HeadlessVaultFiles, plan: Snapshot) {
    const source = files.state(plan.intent.source);
    const target = files.state(plan.destination, { allowMissingParents: plan.intent.kind === "delete" });
    const validSource = source?.identity === plan.identity && source.hash === plan.beforeHash;
    const movedRewrite = plan.rewrites.find(item => item.path === plan.intent.source);
    const publishedOriginal = target?.hash === plan.beforeHash &&
      (plan.sourceImage !== undefined || target.identity === plan.identity);
    const moved = !source && (publishedOriginal || (!!movedRewrite && target?.hash === movedRewrite.afterHash));
    if (!(validSource && (!target || publishedOriginal) || moved)) return { safe: false, complete: false };
    let complete = !!moved;
    for (const rewrite of plan.rewrites) {
      const current = files.state(rewrite.path === plan.intent.source && moved ? plan.destination : rewrite.path);
      if (current?.hash === rewrite.afterHash) continue;
      if (current?.hash !== rewrite.beforeHash) return { safe: false, complete: false };
      complete = false;
    }
    return { safe: true, complete };
  }

  private async runPending(files: HeadlessVaultFiles, journal: HeadlessOperationJournal<Snapshot>,
    row: HeadlessRow<Snapshot>, action: "apply" | "status" | RecoveryAction) {
    const token = randomUUID();
    const attempt = journal.transaction(tx =>
      tx.beginAttempt(row.id, token) ? { published: tx.published(row.id) } : undefined);
    if (!attempt) {
      const current = journal.transaction(tx => tx.read(row.id))!;
      return current.phase === "applying" ? this.receipt(current, false, false, "headless_operation_pending")
        : this.withCache(current, files, journal);
    }
    const plan = row.payload;
    let published = attempt.published;
    const noEffect = () => this.noEffect(files, plan, published);
    const settle = (phase: HeadlessRow<Snapshot>["phase"], reason?: string) =>
      journal.transaction(tx => tx.settle(row, phase, reason));
    try {
      if (plan.sourceImage !== undefined) return await this.runImages(files, journal, row, action, settle);
      try {
        for (const target of this.paths(plan)) files.locate(target, plan.intent.kind === "delete");
      } catch (error) {
        if (isVaultPathCollision(error)) return this.receipt(row, false, true, PATH_NORMALIZATION_COLLISION);
        // Observation below handles other missing or inaccessible paths.
      }
      let observed = this.tryObserve(files, plan);
      if (observed.complete) return await this.withCache(settle("committed"), files, journal);
      if (action === "abandon") {
        if (observed.safe) filesystemConflict("The sealed operation can still be recovered.", "headless_operation_pending");
        for (const item of plan.rewrites) {
          try { files.cleanStage(item.path === plan.intent.source ? plan.destination : item.path, row.id); }
          catch { /* Manual repair also covers inaccessible staging paths. */ }
        }
        return await this.withCache(settle("abandoned", "headless_manual_repair_required"), files, journal);
      }
      if (!observed.safe || action === "status") {
        if (noEffect()) {
          return this.receipt(settle("conflict", "headless_plan_stale"));
        }
        return this.receipt(row, false, observed.safe,
          observed.safe ? undefined : "headless_manual_repair_required");
      }
      if (action === "resume" && noEffect()) {
        try {
          const fresh = await this.capture(plan.intent, files, false);
          if (nativeDigest(fresh) !== nativeDigest(plan)) return this.receipt(settle("conflict", "headless_plan_stale"));
        } catch (error) {
          if (!(error instanceof McpError) || error.code === BaseErrorCode.SERVICE_UNAVAILABLE) throw error;
          return this.receipt(settle("conflict", planConflictReason(error)));
        }
      }
      try {
        await yieldToEventLoop();
        if (files.state(plan.intent.source)) {
          if (plan.intent.kind === "delete") files.createTrashParents(plan.destination);
          files.relocate(plan.intent.source, plan.destination, plan.beforeHash, plan.identity, () => {
            journal.transaction(tx => tx.markPublished(row.id));
            published = true;
          });
        }
        for (const rewrite of plan.rewrites) {
          await yieldToEventLoop();
          const target = rewrite.path === plan.intent.source ? plan.destination : rewrite.path;
          files.cleanStage(target, row.id);
          const state = files.state(target, { readBytes: true });
          if (state?.hash === rewrite.afterHash) continue;
          if (!state?.bytes || state.hash !== rewrite.beforeHash) filesystemConflict("A rewritten file changed.");
          files.replace(target, rewrite.beforeHash, Buffer.from(applyLinkEdits(state.bytes.toString("utf8"), rewrite.edits)), row.id);
        }
      } catch (error) {
        if (isVaultPathCollision(error)) return this.receipt(row, false, true, PATH_NORMALIZATION_COLLISION);
        if (noEffect()) {
          const reason = error instanceof McpError && error.details?.reasonCode === "hard_links_unsupported"
            ? "hard_links_unsupported" : "headless_plan_stale";
          return this.receipt(settle("conflict", reason));
        }
      }
      observed = this.tryObserve(files, plan);
      return observed.complete ? await this.withCache(settle("committed"), files, journal)
        : this.receipt(row, false, observed.safe, observed.safe ? undefined : "headless_manual_repair_required");
    } finally {
      journal.transaction(tx => tx.endAttempt(row.id, token));
    }
  }

  private imageAuthority(files: HeadlessVaultFiles, plan: Snapshot) {
    return new VaultImageTransaction(files.root, this.journalPath, undefined,
      plan.intent.kind === "delete" ? plan.settings.trashFolder : undefined);
  }

  private imageEdits(plan: Snapshot): VaultImageEdit[] {
    const source = Buffer.from(plan.sourceImage!, "base64");
    const moved = plan.rewrites.find(edit => edit.path === plan.intent.source);
    return [
      { path: plan.destination, before: null, after: moved ? Buffer.from(applyLinkEdits(moved.beforeText, moved.edits)) : source },
      { path: plan.intent.source, before: source, after: null },
      ...plan.rewrites.filter(edit => edit !== moved).map(edit => ({
        path: edit.path, before: Buffer.from(edit.beforeText), after: Buffer.from(applyLinkEdits(edit.beforeText, edit.edits)),
      })),
    ];
  }

  private async runImages(files: HeadlessVaultFiles, journal: HeadlessOperationJournal<Snapshot>, row: HeadlessRow<Snapshot>,
    action: "apply" | "status" | RecoveryAction,
    settle: (phase: HeadlessRow<Snapshot>["phase"], reason?: string) => HeadlessRow<Snapshot>) {
    const authority = this.imageAuthority(files, row.payload);
    const observed = authority.has(row.id) ? authority.status(row.id) : undefined;
    if (action === "abandon") {
      if (observed?.state !== "uncertain") filesystemConflict("The sealed transaction can still be recovered.", "headless_operation_pending");
      return this.withCache(settle("abandoned", "headless_manual_repair_required"), files, journal);
    }
    if (action === "status") {
      if (observed?.state === "committed") {
        await authority.cleanupCommitted(row.id);
        return this.withCache(settle("committed"), files, journal);
      }
      if (observed?.state === "conflict") return this.receipt(settle("conflict", "headless_plan_stale"));
      return { ...this.receipt(row, false, observed?.state !== "uncertain",
        observed?.state === "uncertain" ? "headless_manual_repair_required" : undefined),
        ...(observed ? { transaction: observed } : {}) };
    }
    const seal = observed ?? await authority.seal(this.imageEdits(row.payload), row.id);
    const applied = await authority.apply(row.id, seal.digest);
    if (applied.state === "committed") return { ...await this.withCache(settle("committed"), files, journal), transaction: applied };
    if (applied.state === "conflict") return { ...this.receipt(settle("conflict", "headless_plan_stale")), transaction: applied };
    return { ...this.receipt(row, false, false, "headless_manual_repair_required"), transaction: applied };
  }

  private async rollbackImages(row: HeadlessRow<Snapshot>, files: HeadlessVaultFiles, journal: HeadlessOperationJournal<Snapshot>) {
    this.authorize(row.payload.intent.kind, "apply", row.payload.intent.source);
    if (row.phase === "abandoned" && row.reason === "headless_transaction_rolled_back") return this.withCache(row, files, journal);
    if (row.payload.sourceImage === undefined || !["committed", "applying"].includes(row.phase)) {
      filesystemConflict("The operation has no reversible transaction.", "headless_transaction_conflict");
    }
    const authority = this.imageAuthority(files, row.payload);
    const seed = nativeDigest(["rollback", row.id]).slice(0, 32);
    const inverseId = [seed.slice(0, 8), seed.slice(8, 12), seed.slice(12, 16), seed.slice(16, 20), seed.slice(20)].join("-");
    const inverse = await authority.revertPlan(row.id, inverseId);
    const rollback = await authority.apply(inverse.id, inverse.digest);
    if (rollback.state !== "committed") return { ...this.receipt(row), rollback };
    const settled = journal.transaction(tx => tx.settle(row, "abandoned", "headless_transaction_rolled_back"));
    return { ...await this.withCache(settled, files, journal), rollback };
  }

  private noEffect(files: HeadlessVaultFiles, plan: Snapshot, published: boolean): boolean {
    if (published) return false;
    try {
      const source = files.state(plan.intent.source);
      // Before the durable publication mark, no replacement or removal
      // could have run. Legacy journal rows still require the original inode.
      return !!source && (!!plan.graphProofs || source.identity === plan.identity) &&
        !files.state(plan.destination, { allowMissingParents: plan.intent.kind === "delete" });
    } catch { return false; }
  }

  private tryObserve(files: HeadlessVaultFiles, plan: Snapshot) {
    try { return this.observe(files, plan); }
    catch { return { safe: false, complete: false }; }
  }

  private async withCache(row: HeadlessRow<Snapshot>, files: HeadlessVaultFiles, journal: HeadlessOperationJournal<Snapshot>) {
    if (row.phase !== "committed" && row.phase !== "abandoned") return this.receipt(row);
    if (row.postflightVerified !== undefined) return this.receipt(row);
    const plan = row.payload;
    const complete = row.phase === "committed" && this.tryObserve(files, plan).complete;
    let verified = complete && plan.intent.kind === "delete";
    try {
      await this.cache.refreshFilesystemMovePaths(this.paths(plan), plan.settings.trashFolder);
      if (complete && plan.intent.kind === "move" && plan.settings.updateLinks && plan.graphProofs) {
        const resolver = MarkdownLinkResolver.fromPaths(await this.cache.readFilesystemResolutionTargets());
        let graphMatches = true;
        for (const proof of plan.graphProofs) {
          await yieldToEventLoop();
          const state = files.state(proof.path, { readBytes: true });
          const projection = state?.bytes && this.cache.extractFilesystemLinkSource(state.bytes.toString("utf8"), state.size);
          if (!projection || !projection.complete || graphProof(projection.references, "/" + proof.path, resolver) !== proof.digest) {
            graphMatches = false;
            break;
          }
        }
        verified = graphMatches;
      }
      if (row.phase === "committed") verified = journal.transaction(tx => tx.recordPostflight(row.id, verified));
      return { ...this.receipt(row, verified), cache: "refreshed" };
    } catch {
      return { ...this.receipt(row, verified), cache: "unavailable" };
    }
  }

  private receipt(row: HeadlessRow<Snapshot>, verified = row.postflightVerified ?? false, recoverable = false, reason = row.reason) {
    const { intent, destination, beforeHash, size, settings, rewrites, backlinks } = row.payload;
    const digest = nativeDigest(row.payload);
    const pending = row.phase === "applying";
    const needsRepair = reason === "headless_manual_repair_required";
    const affectedPaths = [...new Set(this.paths(row.payload))];
    const common = {
      contractVersion: 1, operationKind: `obsidian.note.${intent.kind}`, operationId: row.id,
      planRef: PREFIX[intent.kind] + row.id, planDigest: digest, affectedPaths,
      phase: row.phase === "planned" ? "planned" : "terminal",
      outcome: row.phase === "planned" ? null : pending ? "outcome_unknown" : row.phase,
      ...(row.postflightVerified !== undefined ? { cache: "recorded", postflightSource: "recorded" } as const : {}),
      ...(reason ? { reasonCode: reason } : {}),
      applyAllowed: row.phase === "planned", recoveryAllowed: pending && recoverable,
      abandonAllowed: pending && needsRepair,
      nextAction: row.phase === "planned" ? "apply" : needsRepair ? "manual_repair" : pending ? recoverable ? "recover" : "status" : "none",
      admittedAt: row.createdAt, updatedAt: row.updatedAt,
    };
    if (intent.kind === "move") {
      return { ...common,
        ...(needsRepair ? { repairProofs: rewrites.map(item => ({
          path: item.path === intent.source ? destination : item.path,
          ...(item.path === intent.source ? { originalPath: item.path } : {}),
          beforeSha256: item.beforeHash, afterSha256: item.afterHash,
          ...(row.phase === "abandoned" && typeof item.beforeText === "string" ? { inverseEdits: inverseEdits(item) } : {}),
        })) } : {}), target: { sourcePath: intent.source, destinationPath: destination },
        beforeProof: { sourceSha256: beforeHash, neighborhoodDigest: digest },
        expectedGraphDigest: nativeDigest(row.payload.graphProofs ?? rewrites.map(rewrite => [rewrite.path, rewrite.afterHash])),
        graph_postflight: verified ? "verified" : "indeterminate",
        scope: "sealed_neighborhood_only", updateLinks: settings.updateLinks,
        preview: { noteCount: rewrites.length, rewriteCount: rewrites.reduce((sum, item) => sum + item.count, 0),
          truncated: rewrites.length > PREVIEW_LIMIT,
          notes: rewrites.slice(0, PREVIEW_LIMIT).map(item => ({ path: item.path, ...item.sample })) },
        limitations: ["indexed_markdown_sources_only", "external_writers_do_not_share_locks"],
      };
    }
    return { ...common, target: { path: intent.source },
      beforeProof: { sha256: beforeHash, byteLength: size, preconditionDigest: digest },
      incomingLinks: { acknowledged: intent.acknowledged, sourceCount: backlinks.length,
        count: backlinks.reduce((total, item) => total + item.count, 0), sources: backlinks.slice(0, BACKLINK_LIMIT),
        truncated: backlinks.length > BACKLINK_LIMIT },
      trash: { preference: settings.trashPreference, destination: "vault_trash_folder", path: destination },
      postflight: { status: verified ? "verified" : "indeterminate",
        reason: row.phase === "rejected" ? "delete_note_has_backlinks" : null },
      limitations: ["indexed_markdown_sources_only", "external_writers_do_not_share_locks"],
    };
  }
}
