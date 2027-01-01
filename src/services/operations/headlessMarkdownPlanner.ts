import { createHash } from "node:crypto";
import { READ_ONLY_FILE } from "../readOnlyFiles.js";
import { PUBLICATION_SCOPE } from "./headlessPublicationScope.js";
import { constants, existsSync, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { JSON_SCHEMA, load } from "js-yaml";
import { config } from "../../config/index.js";
import { logger } from "../../utils/internal/logger.js";
import { StartupFailure } from "../../utils/internal/startupFailure.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { assertNoFoldedSibling } from "../noteNameMcp.js";
import { createPolicyDigest, type NoteCreatePolicy } from "../noteCreateContract.js";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import { hasTasksPluginMark, isTickedStatus, parseTaskItem, toggleWithoutPlugin, type TaskToggleResult } from "../taskLine.js";
import type { AtomicWriteReadRequest, AtomicWriteStatusResponse } from "../obsidianRestAPI/types.js";
import { checkConfiguredHeadlessSyncWrite } from "../upstreamSyncEvidence.js";
import { syncReceiptAdmitsSeal, type SealedSyncReceipt } from "../upstreamSyncReceipt.js";
import { PATH_NORMALIZATION_COLLISION, uniqueVaultDiskName, vaultDirectoryName } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import { addsCreationDate, describeDateRewrite, normalizeDateKey, readFilesystemDatePolicy, sealFilesystemDates, stampSealedDates, undatedSha256, type DateRewrite, type SealedDates } from "./filesystemDatePolicy.js";
import { assertVaultBinding, filesystemIdentity } from "./filesystemVaultIdentity.js";
import type { FilesystemWriteAuthority, FilesystemWriteCommand } from "./headlessWriteAuthority.js";
import { HeadlessOperationJournal } from "./headlessOperationJournal.js";
import { PUBLISHED_REPLACEMENT } from "./filesystemWriteEffect.js";
import { ATOMIC_EXCHANGE_UNAVAILABLE, nativeFilesystemExchange } from "./filesystemAtomicExchange.js";
import { replacementAuthorized, saveJournalFailure } from "./headlessReplacePublication.js";
import { headlessMarkdownPolicy, headlessMarkdownPublishable, headlessPatchOutdated, isHeadlessReplacement, publishedHeadlessReplacements, type HeadlessMarkdownFamily } from "./headlessMarkdownPlanPolicy.js";
import type { NoteCreationCommand } from "./headlessWriteAuthority.js";
import { checkNoteCreationConfiguration } from "./headlessNoteCreate.js";
import { reconcileServerCreations, saveJournalOf } from "./publicationJournalTrial.js";
import type { NoteCreateBackend } from "./noteCreateOperationAdapter.js";
import type { AtomicWriteBackend } from "./obsidianNoteReplaceOperationAdapter.js";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const emptyCreatePolicy: NoteCreatePolicy = { version: 1, utcOffsetMinutes: 0, fields: [] };

type PlanBasis = { path: string; identity: string; sha256: string | null };
export type HeadlessMarkdownSeal = {
  family: HeadlessMarkdownFamily;
  composedFrontmatter: boolean;
  intentDigest: string;
  basis: PlanBasis;
  policyDigest: string;
  syncReceiptFingerprint: string;
  /** The bound facts of the sealed receipt. A newer receipt from the same vault
   * and Sync client, fresh and `ok`, with a pull that started no earlier, still
   * admits the plan. Absent in seals made before this field existed. */
  syncReceipt?: { vaultBinding: string; clientBinding: string; pullStartedAt: string | null };
  projectedSha256: string;
  /** What the date policy changed between the submitted and the sealed
   * content (see `describeDateRewrite`). Absent in seals made before this field existed. */
  dateRewrite?: DateRewrite;
  /** SHA-256 of the sealed content without the lines of the managed date fields. Present: the seal binds every
   * byte but the date values, which the worker of the application sets under the vault lock (`stampSealedDates`).
   * Absent (creations and replacements sealed before this field existed): the sealed bytes are published as they
   * are, dates included. A patch sealed without it dates from a version that never published patches: refused. */
  undatedSha256?: string;
  digest: string;
};

/** The dates of the bytes a committed plan published, copied from its worker's journal at commit: set at `stampedAt`
 * under the vault lock; `sealedSha256` is the sealed content they were derived from (the plan's digest keeps it). */
export type HeadlessAppliedDates = { sealedSha256: string; stampedAt: string; dateRewrite: DateRewrite };

function sealedSyncReceipt(seal: Omit<HeadlessMarkdownSeal, "digest">): SealedSyncReceipt {
  return { fingerprint: seal.syncReceiptFingerprint, ...(seal.syncReceipt ?? {}) };
}

function changed(): never {
  throw new McpError(BaseErrorCode.CONFLICT, "The Markdown plan target or base changed.",
    { reasonCode: "headless_markdown_plan_changed" });
}

function unavailable(): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Headless Markdown publication is unavailable.");
}

function parseMapping(yaml: string): Record<string, unknown> {
  try {
    const value = load(yaml, { schema: JSON_SCHEMA });
    if (value === undefined || (value === null && yaml.split(/\r?\n/u).every(line => {
      const trimmed = line.trim();
      return !trimmed || trimmed.startsWith("#");
    }))) return {};
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The frontmatter must be a valid YAML mapping.",
      { reasonCode: "invalid_frontmatter" });
  }
}

function frontmatter(content: string) {
  return parseMapping(frontmatterEnvelope(content)?.yaml ?? "");
}

/** Read-only subset of the experimental filesystem backend. */
export class HeadlessMarkdownPlanner implements AtomicWriteBackend, NoteCreateBackend {
  constructor(private readonly authority: FilesystemWriteAuthority) {}

  private assertVault() {
    assertVaultBinding(this.authority.root, this.authority.binding);
  }

  private async target(relative: string, allowAbsent = false) {
    this.assertVault();
    const parts = relative.split("/");
    let directory = this.authority.root;
    for (const [index, segment] of parts.entries()) {
      const names = await readdir(directory);
      const last = index === parts.length - 1;
      const name = last || !allowAbsent ? uniqueVaultDiskName(names, segment) : await vaultDirectoryName(directory, names, segment);
      if (last && allowAbsent) {
        if (name !== undefined) {
          if (name !== segment) throw new McpError(BaseErrorCode.CONFLICT, "A sibling uses this vault path identity.",
            { reasonCode: PATH_NORMALIZATION_COLLISION });
          throw new McpError(BaseErrorCode.CONFLICT, "The create target already exists.",
            { reasonCode: "headless_create_target_exists" });
        }
        assertNoFoldedSibling(segment, names);
        return { directory, filename: path.join(directory, segment) };
      }
      if (name === undefined) throw new McpError(BaseErrorCode.NOT_FOUND, "The Markdown plan target does not exist.");
      if ((last || !allowAbsent) && name !== segment) throw new McpError(BaseErrorCode.CONFLICT, "Use the exact spelling of the existing vault path.",
        { reasonCode: "headless_note_path_spelling" });
      const filename = path.join(directory, name);
      const entry = await lstat(filename, { bigint: true });
      if (last) {
        if (!entry.isFile() || entry.nlink !== 1n) this.rejectNonOrdinary();
        return { directory, filename, entry };
      }
      if (!entry.isDirectory()) this.rejectNonOrdinary();
      directory = filename;
    }
    return changed();
  }

  private rejectNonOrdinary(): never {
    throw new McpError(BaseErrorCode.FORBIDDEN, "Governed filesystem paths require ordinary directories and single-link regular files.",
      { reasonCode: "headless_markdown_plan_non_ordinary_path" });
  }

  private async snapshot(relative: string, maxBytes = MAX_NOTE_BYTES) {
    const { filename, entry } = await this.target(relative);
    if (!entry || entry.size > maxBytes || await realpath(filename) !== filename) changed();
    const handle = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || !sameSnapshot(entry, stat)) changed();
      const buffer = Buffer.alloc(Number(stat.size) + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const after = await handle.stat({ bigint: true });
      const current = await this.target(relative);
      if (bytesRead !== Number(stat.size) || !sameSnapshot(stat, after) ||
          !current.entry || !sameSnapshot(stat, current.entry) || await realpath(filename) !== filename) changed();
      this.assertVault();
      const bytes = buffer.subarray(0, bytesRead);
      return { stat, content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        size: bytesRead, sha256: hash(bytes) };
    } finally { await handle.close(); }
  }

  /** Frontmatter keys the engine fills from the date policy. A seal refuses
   * them in the caller's content, so in a sealed creation the engine wrote them. */
  async engineDateKeys(): Promise<string[]> {
    return (await this.datePolicy()).keys;
  }

  private datePolicy() {
    return readFilesystemDatePolicy(async (relative, optional) => {
      try { return (await this.snapshot(relative, 1024 * 1024)).content; }
      catch (error) {
        if (optional && (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND)) return undefined;
        throw error;
      }
    });
  }

  async status(): Promise<AtomicWriteStatusResponse<"headless-filesystem">> {
    this.assertVault();
    return {
      ok: true, contractVersion: 1, plugin: { id: "headless-markdown-planner", version: "1.0.0" },
      backend: { kind: "headless-filesystem", bindingFingerprint: this.authority.binding, atomicCas: false, writeEnabled: false },
      limits: { markdownOnly: true },
      noteCreate: { supported: true, enabled: false, bindingFingerprint: this.authority.binding },
      frontmatterFormat: { contractVersion: 1, supported: true },
      taskToggle: { contractVersion: 1, supported: true },
    };
  }

  async inspectFrontmatterFormat(yaml: string) {
    parseMapping(yaml);
    return { ok: true, contractVersion: 1, bindingFingerprint: this.authority.binding, canonicalYaml: yaml, warnings: [] };
  }

  /** Without Obsidian, only `[ ]` and `[x]`, on a line the Tasks plugin has no part in. */
  async toggleTask({ line, done, bindingFingerprint }: { line: string; done: boolean; bindingFingerprint: string }) {
    this.assertVault();
    const answer = (result: TaskToggleResult) => ({ ok: true, contractVersion: 1, bindingFingerprint, ...result });
    const status = parseTaskItem(line)?.status ?? "";
    if (hasTasksPluginMark(line) || (status !== " " && !isTickedStatus(status)) || await this.tasksPluginEnabled()) {
      return answer({ refusal: "task_requires_obsidian" });
    }
    return answer(toggleWithoutPlugin(line, done));
  }

  /** A copy without this file says nothing about plugins: the marks of the line decide. An unreadable one counts as enabled. */
  private async tasksPluginEnabled(): Promise<boolean> {
    try {
      const enabled: unknown = JSON.parse(await readFile(path.join(this.authority.root, ".obsidian", "community-plugins.json"), "utf8"));
      return !Array.isArray(enabled) || enabled.includes("obsidian-tasks-plugin");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  async read({ path: relative }: AtomicWriteReadRequest) {
    nativeNotePath(relative);
    const { content, size, sha256 } = await this.snapshot(relative);
    return { ok: true as const, contractVersion: 1 as const, path: relative, bindingFingerprint: this.authority.binding,
      content, size, sha256 };
  }

  async preflight(relative: string) {
    await this.absentBasis(relative);
    return { contractVersion: 1, path: relative, bindingFingerprint: this.authority.binding,
      absent: true, enabled: true, policy: emptyCreatePolicy, policyDigest: createPolicyDigest(emptyCreatePolicy) };
  }

  private async absentBasis(relative: string): Promise<PlanBasis> {
    const { directory } = await this.target(relative, true);
    const parent = await lstat(directory, { bigint: true });
    if (!parent.isDirectory() || await realpath(directory) !== directory) changed();
    this.assertVault();
    return { path: relative, identity: filesystemIdentity(parent), sha256: null };
  }

  private async requireFreshSync() {
    const verdict = await checkConfiguredHeadlessSyncWrite(this.authority);
    if (verdict.refusal || !verdict.receiptFingerprint || !verdict.receipt) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Fresh, bound Sync evidence is required to seal a headless Markdown plan.",
        { reasonCode: "upstream_sync_write_blocked", syncWriteRefusal: verdict.refusal ?? "evidence_unavailable",
          mutationMayHaveApplied: false });
    }
    return verdict;
  }

  private async permissions(family: HeadlessMarkdownFamily, relative: string, composedFrontmatter: boolean) {
    return {
      family: await headlessMarkdownPolicy(family, relative),
      ...(composedFrontmatter ? { frontmatter: await headlessMarkdownPolicy("frontmatter-patch", relative) } : {}),
    };
  }

  async seal(family: HeadlessMarkdownFamily, relative: string, proposed: string, expected: string | null,
    intentDigest: string, composedFrontmatter = false) {
    const permissions = await this.permissions(family, relative, composedFrontmatter);
    const datePolicy = await this.datePolicy();
    const source = expected === null ? undefined : await this.snapshot(relative);
    const basis = source
      ? { path: relative, identity: filesystemIdentity(source.stat), sha256: source.sha256 }
      : await this.absentBasis(relative);
    if (basis.sha256 !== expected) changed();
    const before = source ? frontmatter(source.content) : {};
    const after = frontmatter(proposed);
    for (const key of new Set([...datePolicy.keys, ...config.mcpProtectedFrontmatterKeys].map(normalizeDateKey))) {
      const entries = (value: Record<string, unknown>) => Object.entries(value).filter(([name]) => normalizeDateKey(name) === key);
      const old = entries(before);
      if (old.length > 1 || !isDeepStrictEqual(old, entries(after))) {
        throw new McpError(BaseErrorCode.FORBIDDEN, "A protected frontmatter property would change.",
          { reasonCode: "headless_markdown_plan_protected_key" });
      }
    }
    const content = sealFilesystemDates(datePolicy, relative, proposed, Date.now(), source);
    if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) changed();
    if (!isDeepStrictEqual(basis, await this.observeBasis(basis)) ||
        datePolicy.digest !== (await this.datePolicy()).digest) changed();
    const { receipt } = await this.requireFreshSync();
    const undated = undatedSha256(datePolicy, content);
    const dateRewrite = describeDateRewrite(datePolicy, proposed, content);
    // The application's own check, at a time that dates the note: a date line it does not recognize, such as one under
    // a quoted name, would stop every application of this plan.
    const application = stampSealedDates(datePolicy, { policyDigest: datePolicy.digest, undatedSha256: undated, rewrite: dateRewrite, maxBytes: Infinity },
      relative, content, source, Date.now() + 600_000);
    if ("refusal" in application && application.refusal === "seal") {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The date property of this note is written in a form that cannot be dated without Obsidian.",
        { reasonCode: "headless_date_key_unsupported" });
    }
    const seal = {
      family, composedFrontmatter, intentDigest, basis, policyDigest: operationDigest({ permissions, datePolicy: datePolicy.digest }),
      syncReceiptFingerprint: receipt!.fingerprint,
      syncReceipt: { vaultBinding: receipt!.vaultBinding, clientBinding: receipt!.clientBinding, pullStartedAt: receipt!.pullStartedAt },
      projectedSha256: hash(proposed),
      dateRewrite,
      undatedSha256: undated,
    };
    return { content, proof: { ...seal, digest: this.sealDigest(seal, undated) } };
  }

  private async observeBasis(basis: PlanBasis): Promise<PlanBasis> {
    if (basis.sha256 === null) return this.absentBasis(basis.path);
    const { stat, sha256 } = await this.snapshot(basis.path);
    return { path: basis.path, identity: filesystemIdentity(stat), sha256 };
  }

  private sealDigest(seal: Omit<HeadlessMarkdownSeal, "digest">, result: string) {
    return operationDigest({ version: 1, ...seal, binding: this.authority.binding, result });
  }

  /** Observation only. A creation repeats the checks under its effect lock. */
  async matchesSeal(plan: ObsidianNoteReplacePlan): Promise<boolean> {
    return (await this.sealRefusal(plan)) === undefined;
  }

  /** Observation only: why a sealed plan does not verify now. `sync_running` passes by itself: the note was not
   * compared, and the plan stays valid. */
  async sealRefusal(plan: ObsidianNoteReplacePlan): Promise<string | undefined> {
    return (await this.checkSeal(plan, true)).refusal;
  }

  /** The first reason why a sealed plan no longer verifies, or the digest of
   * the date policy it still matches. */
  private async checkSeal(plan: ObsidianNoteReplacePlan, observe: boolean): Promise<{ refusal?: string; datePolicy?: string }> {
    if (!plan.headlessMarkdown || plan.bindingFingerprint !== this.authority.binding) return { refusal: "seal" };
    const { digest, ...seal } = plan.headlessMarkdown;
    const beforeSha256 = seal.basis.sha256 ?? operationDigest({
      kind: "observed-absence", path: plan.path, bindingFingerprint: plan.bindingFingerprint,
    });
    if (seal.basis.path !== plan.path || beforeSha256 !== plan.beforeSha256
        || seal.intentDigest !== (plan.idempotencyIdentity ?? seal.projectedSha256)
        || (plan.projection && plan.projection.intentDigest !== seal.intentDigest)
        || hash(plan.nextContent) !== plan.afterSha256
        || digest !== this.sealDigest(seal, seal.undatedSha256 ?? plan.afterSha256)
        || (seal.undatedSha256 === undefined && plan.headlessDates !== undefined)) return { refusal: "seal" };
    let permissions;
    try { permissions = await this.permissions(seal.family, plan.path, seal.composedFrontmatter); }
    catch (error) {
      const reason = error instanceof McpError ? error.details?.reasonCode : undefined;
      return { refusal: reason === READ_ONLY_FILE ? READ_ONLY_FILE : reason === PUBLICATION_SCOPE ? "publish_path_forbidden" : "permission" };
    }
    let datePolicy;
    try { datePolicy = await this.datePolicy(); } catch { return { refusal: "policy" }; }
    if (seal.policyDigest !== operationDigest({ permissions, datePolicy: datePolicy.digest })) return { refusal: "policy" };
    // The plan's bytes (sealed, or stamped at application) differ from the sealed ones only on the date lines.
    if (seal.undatedSha256 !== undefined && undatedSha256(datePolicy, plan.nextContent) !== seal.undatedSha256) return { refusal: "seal" };
    if (!observe) return { datePolicy: datePolicy.digest };
    try { if (!syncReceiptAdmitsSeal(await this.requireFreshSync(), sealedSyncReceipt(seal))) return { refusal: "sync_receipt" }; }
    catch (error) {
      return { refusal: error instanceof McpError && error.details?.syncWriteRefusal === "running" ? "sync_running" : "sync_receipt" };
    }
    try { if (!isDeepStrictEqual(seal.basis, await this.observeBasis(seal.basis))) return { refusal: "basis" }; }
    catch { return { refusal: "basis" }; }
    return { datePolicy: datePolicy.digest };
  }

  /** Pre-lock admission of a sealed creation. Sync, the date policy, absence,
   * scope and protection are checked again by the worker under the vault lock. */
  async creationCommand(plan: ObsidianNoteReplacePlan): Promise<{ refusal: string } | { command: NoteCreationCommand }> {
    const seal = plan.headlessMarkdown;
    if (!seal || seal.family !== "note-create" || seal.composedFrontmatter || seal.basis.sha256 !== null) return { refusal: "seal" };
    const checked = await this.checkSeal(plan, false);
    if (checked.refusal || !checked.datePolicy) return { refusal: checked.refusal ?? "policy" };
    const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;
    if (maximumAge === undefined) return { refusal: "sync_receipt" };
    const saveJournal = saveJournalOf(plan.operationId);
    return { command: { relativePath: plan.path, bytes: Buffer.from(plan.nextContent, "utf8"), expectedParent: seal.basis.identity,
      datePolicyDigest: checked.datePolicy, sync: { file: config.upstreamSyncHeartbeatFile, maximumAge, sealed: sealedSyncReceipt(seal) },
      ...this.sealedDates(plan, checked.datePolicy), ...(saveJournal ? { saveJournal } : {}) } };
  }

  /** Pre-lock admission of a sealed change of an existing note: a complete replacement, or a patch, whose sealed
   * bytes are the complete next note. The worker checks again, under the vault lock and before any effect: the
   * base, the exchange, Sync, and the save journal. */
  async replacementCommand(plan: ObsidianNoteReplacePlan):
    Promise<{ refusal: string } | { command: Extract<FilesystemWriteCommand, { kind: "replace" }> }> {
    const seal = plan.headlessMarkdown;
    if (!seal || !isHeadlessReplacement(seal.family) || !headlessMarkdownPublishable(seal) || seal.basis.sha256 === null
      || headlessPatchOutdated(seal)) return { refusal: "seal" };
    const checked = await this.checkSeal(plan, false);
    if (checked.refusal || !checked.datePolicy) return { refusal: checked.refusal ?? "policy" };
    if (await this.addsCreationDate(plan)) return { refusal: "dates" };
    const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;
    if (maximumAge === undefined || !config.headlessCreateSaveJournalDirectory) return { refusal: "sync_receipt" };
    return { command: { kind: "replace", operationId: this.replacementId(plan), relativePath: plan.path, ...this.sealedDates(plan, checked.datePolicy),
      expectedBefore: seal.basis.sha256, bytes: Buffer.from(plan.nextContent, "utf8"),
      publication: {
        journal: { planId: plan.operationId, journalRoot: config.headlessCreateSaveJournalDirectory,
          journalModule: config.headlessCreateSaveJournalModule,
          ...(config.headlessReplaceVaultIdentity ? { vaultIdentity: config.headlessReplaceVaultIdentity } : {}) },
        sync: { file: config.upstreamSyncHeartbeatFile, maximumAge, sealed: sealedSyncReceipt(seal) },
      } } };
  }

  /** A plan that gives a creation date to a note that has none (4.1.0 or earlier): its application refuses it, and its
   * status says so before. The worker compares the base again under the lock: a note that changed or left since the
   * seal is its refusal to give. */
  async addsCreationDate(plan: ObsidianNoteReplacePlan): Promise<boolean> {
    const current = await this.snapshot(plan.path).catch(() => undefined);
    return current !== undefined && current.sha256 === plan.headlessMarkdown?.basis.sha256
      && addsCreationDate(await this.datePolicy(), current.content, plan.nextContent);
  }

  /** What the worker needs to date the plan under the vault lock (seals that leave the dates to the application). */
  private sealedDates(plan: ObsidianNoteReplacePlan, policyDigest: string): { dates?: SealedDates } {
    const seal = plan.headlessMarkdown!;
    return seal.undatedSha256 === undefined ? {} : { dates: { policyDigest, undatedSha256: seal.undatedSha256,
      ...(seal.dateRewrite ? { rewrite: seal.dateRewrite } : {}), maxBytes: MAX_NOTE_BYTES } };
  }

  private replacementId(plan: ObsidianNoteReplacePlan) {
    return operationDigest({ headlessNoteReplace: plan.operationId, binding: this.authority.binding });
  }

  /** Reserve the worker's plan row (idempotent). The command carries the row's epoch: a fence by recover since then
   * refuses it under the lock. */
  reserveReplacement(command: Extract<FilesystemWriteCommand, { kind: "replace" }>) {
    const now = new Date().toISOString();
    const epoch = new HeadlessOperationJournal(this.authority).transaction(tx => {
      if (!tx.read(command.operationId)) tx.insert({ id: command.operationId, key: command.operationId, phase: "planned",
        payload: { planDigest: operationDigest([command.publication ? PUBLISHED_REPLACEMENT : "replace", command.relativePath, command.expectedBefore, hash(command.bytes)]) },
        createdAt: now, updatedAt: now });
      return tx.epoch(command.operationId);
    });
    return { ...command, epoch };
  }

  /** Run a reserved replacement under the vault lock, with the epoch read at its reservation, before its admission. */
  replaceNote(command: Extract<FilesystemWriteCommand, { kind: "replace" }> & { epoch: number }) {
    return this.authority.lock.run(command);
  }

  /** Recover of a plan left unknown: its worker row decided under the vault lock (`fence-replace`). */
  fenceReplacement(plan: ObsidianNoteReplacePlan) {
    return this.authority.lock.run({ kind: "fence-replace", operationId: this.replacementId(plan),
      saveJournal: { planId: plan.operationId, journalRoot: config.headlessCreateSaveJournalDirectory!, journalModule: config.headlessCreateSaveJournalModule } });
  }

  /** The dates a worker recorded for the plan's attempt (read once its row is terminal, to copy them at commit). */
  appliedDates(plan: ObsidianNoteReplacePlan) {
    const id = plan.headlessMarkdown?.family === "note-create" ? this.creationId(plan) : this.replacementId(plan);
    return new HeadlessOperationJournal(this.authority).transaction(tx => tx.appliedDates(id));
  }

  /** Settle a replacement whose worker stopped after its effect (activation, or recover), never writing the note again.
   * Only with the save journal: without it a published staging file has no proof and stays. */
  recoverReplacements() {
    const root = config.headlessCreateSaveJournalDirectory;
    return this.authority.lock.recoverOnStartup(root ? { planId: "startup-recover", journalRoot: root, journalModule: config.headlessCreateSaveJournalModule } : undefined);
  }

  /** A6: a staging file is never removed without the save journal's proof, and a lost worker state leaves it named by
   * no row. Each activation lists those under the publication prefixes on stderr, for a person to check. */
  private async reportStagingFiles() {
    const found: string[] = [];
    for (const prefix of config.headlessMarkdownApplyAllowedPathPrefixes ?? []) {
      for (const name of await readdir(path.join(this.authority.root, prefix), { recursive: true }).catch(() => [] as string[])) {
        if (/^\.optimike-[0-9a-f-]{36}\.tmp$/u.test(path.basename(name))) found.push(path.posix.join(prefix, name.split(path.sep).join("/")));
      }
    }
    if (found.length) process.stderr.write(`Kept staging files of note replacements, never removed by this server (one may hold another version of a note; check before removing): ${found.join(", ")}\n`);
  }

  /** Replacements may be published in this vault: its identity is the one set in the configuration or, without that
   * setting, its root holds the test vault marker. The worker asks the same function again under the lock. */
  testVaultMarked() { return replacementAuthorized(this.authority.root, this.authority.binding, config.headlessReplaceVaultIdentity); }

  /** Startup of a vault authorized by its identity in the configuration: every guarantee a replacement needs that can
   * be checked without writing in the vault is checked now, and a missing one refuses to start. A stale Sync receipt or a saturated save journal does not: each replacement is
   * refused while it lasts, and the recovery that follows may be what lifts the saturation. The messages name settings, never the identity nor the vault's path. */
  private checkAuthorizedVault(journalRoot: string) {
    const refuse = (reasonCode: string, message: string) => new StartupFailure(`${reasonCode}: ${message}`);
    if (!this.testVaultMarked()) throw refuse("headless_replace_vault_identity_mismatch",
      "OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY is not the identity of this server's vault: another vault, a copy, a moved vault, or a disk whose number changed. Compute it again only if this is the vault you mean to authorize.");
    if (!config.upstreamSyncHeartbeatFile || !path.isAbsolute(config.upstreamSyncHeartbeatFile) || config.upstreamSyncWriteMaxAgeSeconds === undefined) {
      throw refuse("headless_replace_sync_receipt_unset",
        "Set OBSIDIAN_SYNC_HEARTBEAT_FILE (absolute path) and OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS before authorizing note replacements in a vault: each one needs a fresh Sync receipt.");
    }
    const cause = saveJournalFailure({ planId: "startup-check", journalRoot, journalModule: config.headlessCreateSaveJournalModule }, this.authority.root);
    if (cause) throw refuse("headless_replace_save_journal_unavailable",
      `The save journal of OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR cannot keep both versions of a note now (${cause}): it must open and accept a write.`);
    // Only the native call: this start writes nothing in the vault, so its filesystem answers at the first replacement, which
    // the worker refuses without touching the note when it cannot exchange.
    if (!nativeFilesystemExchange()) throw refuse(ATOMIC_EXCHANGE_UNAVAILABLE,
      "This system has no native call to atomically exchange two files (Linux renameat2 is required).");
  }

  /** A replacement interrupted before its settlement, in a vault where replacements are no longer authorized or published:
   * it is left exactly as it is and named on stderr, for a person. True when there is one. */
  private reportUnsettledReplacement(): boolean {
    try {
      if (!existsSync(this.authority.journal)) return false;
      const journal = new HeadlessOperationJournal(this.authority);
      const pending = journal.transaction(tx => tx.pending());
      if (!pending) return false;
      // Named from the recovery image, whatever directories are still configured.
      let kept = "The file kept next to the note, if any (.optimike-<uuid>.tmp), could not be named";
      try {
        const image = existsSync(journal.recoveryPath()) ? journal.transaction(tx => tx.beforeWrite(pending), true) : undefined;
        if (image) {
          const file = path.posix.join(path.posix.dirname(image.relativePath), image.stageName);
          kept = existsSync(path.join(this.authority.root, file)) ? `The file kept next to the note is ${file}` : `No file is kept next to the note ${image.relativePath}`;
        }
      } catch { /* reported without its name */ }
      process.stderr.write(`headless_replace_unsettled: a note replacement was interrupted (operation ${pending.slice(0, 12)}) and note replacements are no longer enabled for this vault, so nothing was written and nothing was settled. The note holds its earlier version, the replacement, or a later change. The save journal keeps the first two. ${kept}: such a file may be the only copy of another version, so never remove it. To settle the replacement without writing the note again, restore the authorization and the family that published it (note-replace, text-patch or frontmatter-patch), then restart.\n`);
      return true;
    } catch (error) {
      logger.warning(`The state of interrupted headless replacements could not be read (${error instanceof McpError ? error.details?.reasonCode ?? error.code : "error"}).`);
      return false;
    }
  }

  /** The worker's row of a replacement, read only. */
  replacementRow(plan: ObsidianNoteReplacePlan) {
    return new HeadlessOperationJournal(this.authority).transaction(tx => tx.read(this.replacementId(plan)));
  }

  async checkCreation() {
    // Activation: a replacement whose worker stopped after its effect is settled now, without writing again.
    const replacements = publishedHeadlessReplacements().length > 0;
    if (replacements) {
      const root = config.headlessCreateSaveJournalDirectory;
      // Fail closed: without the save journal, recovery can prove nothing about a staging file, so it keeps them all.
      if (!root) throw new McpError(BaseErrorCode.CONFIGURATION_ERROR, "Set OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR before publishing note replacements without Obsidian: it keeps both versions first and proves them at recovery.", { reasonCode: "headless_replace_save_journal_unset", mutationMayHaveApplied: false, retryable: false });
      if (config.headlessReplaceVaultIdentity) {
        // A refusal still names the staging files an interrupted replacement left: no later step of this start would.
        try { this.checkAuthorizedVault(root); } catch (error) { await this.reportStagingFiles(); throw error; }
      }
      // Without authorization (setting emptied, marker removed), an interrupted replacement is reported, never settled.
      if (!this.testVaultMarked()) this.reportUnsettledReplacement();
      else {
        try { await this.recoverReplacements(); }
        catch (error) { logger.warning(`Startup recovery of headless replacements failed (${error instanceof McpError ? error.details?.reasonCode ?? error.code : "error"}).`); }
      }
      await this.reportStagingFiles();
    } else if (this.reportUnsettledReplacement()) await this.reportStagingFiles();
    if (this.authority.creation) await checkNoteCreationConfiguration(this.authority, this.authority.creation);
    // A loss while the server was stopped opens its alert now, for creations and replacements alike: what each
    // prepared path holds is recorded before any status confirms it (save journal setting only; never throws).
    if (this.authority.creation || replacements) await reconcileServerCreations("startup");
  }

  creationId(plan: ObsidianNoteReplacePlan) {
    return operationDigest({ headlessNoteCreate: plan.operationId, binding: this.authority.binding });
  }

  createNote(plan: ObsidianNoteReplacePlan, command: NoteCreationCommand) {
    return this.authority.lock.createNote({ kind: "create-note", operationId: this.creationId(plan), ...command });
  }

  reconcileNote(plan: ObsidianNoteReplacePlan, fence: boolean) {
    return this.authority.lock.createNote({ kind: "reconcile-note-create", operationId: this.creationId(plan), fence });
  }

  async inspect(relative: string) {
    const { content, sha256 } = await this.snapshot(relative);
    return { contractVersion: 1, path: relative, bindingFingerprint: this.authority.binding, exists: true, content, sha256 };
  }

  async replace(): Promise<never> { return unavailable(); }
  async create(): Promise<never> { return unavailable(); }
}

function sameSnapshot(left: BigIntStats, right: BigIntStats) {
  return filesystemIdentity(left) === filesystemIdentity(right) && left.nlink === right.nlink
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
