import { createHash } from "node:crypto";
import { PUBLICATION_SCOPE } from "./headlessPublicationScope.js";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { JSON_SCHEMA, load } from "js-yaml";
import { config } from "../../config/index.js";
import { logger } from "../../utils/internal/logger.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { assertNoFoldedSibling } from "../noteNameMcp.js";
import { createPolicyDigest, type NoteCreatePolicy } from "../noteCreateContract.js";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import type { AtomicWriteReadRequest, AtomicWriteStatusResponse } from "../obsidianRestAPI/types.js";
import { checkConfiguredHeadlessSyncWrite } from "../upstreamSyncEvidence.js";
import { syncReceiptAdmitsSeal, type SealedSyncReceipt } from "../upstreamSyncReceipt.js";
import { PATH_NORMALIZATION_COLLISION, uniqueVaultDiskName, vaultDirectoryName } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import { applyFilesystemDates, datesMatchApplication, describeAppliedDates, describeDateRewrite, normalizeDateKey, readFilesystemDatePolicy, sealFilesystemDates, undatedSha256, type DateRewrite } from "./filesystemDatePolicy.js";
import { assertVaultBinding, filesystemIdentity } from "./filesystemVaultIdentity.js";
import type { FilesystemWriteAuthority, FilesystemWriteCommand } from "./headlessWriteAuthority.js";
import { HeadlessOperationJournal } from "./headlessOperationJournal.js";
import { PUBLISHED_REPLACEMENT } from "./filesystemWriteEffect.js";
import { markedTestVault } from "./headlessReplacePublication.js";
import { configuredHeadlessMarkdownPublications, headlessMarkdownPolicy, type HeadlessMarkdownFamily } from "./headlessMarkdownPlanPolicy.js";
import type { NoteCreationCommand } from "./headlessWriteAuthority.js";
import { checkNoteCreationConfiguration, VERDICT } from "./headlessNoteCreate.js";
import { abandonTrialPublicationIfKept, reconcileServerCreations, saveJournalPlanId, savedCopyOnlyReplayable } from "./publicationJournalTrial.js";
import type { NoteCreateBackend } from "./noteCreateOperationAdapter.js";
import type { AtomicWriteBackend } from "./obsidianNoteReplaceOperationAdapter.js";
import { attemptKey, ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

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
  /** SHA-256 of the sealed content without the lines of the managed date fields. Present (creations and
   * replacements sealed since this field exists): the seal binds every byte but the date values, which the
   * application sets at its own time (`HeadlessMarkdownPlanner.stampAtApplication`). Absent: the sealed bytes are
   * published as they are, dates included. */
  undatedSha256?: string;
  digest: string;
};

/** The bytes an application publishes, recorded on the plan before the effect: their date values were set at
 * `stampedAt`; `sealedSha256` is the sealed content they were derived from (the plan's digest keeps it). `attempt`
 * counts the application attempts that set the date values again after earlier ones were proven to have published
 * nothing (absent: the first); each one has its own worker and save journal identifiers (`saveJournalPlanId`). */
export type HeadlessAppliedDates = { sealedSha256: string; stampedAt: string; dateRewrite: DateRewrite; attempt?: number;
  /** The runtime instance whose apply dated this attempt (ObsidianNoteReplaceJournal.recordAppliedDates). */
  owner?: string;
  /** The attempt was admitted (`planned` → `applying`): if the plan is `planned` again, it gave the plan back. */
  admitted?: true;
  /** No apply may admit this attempt again (ObsidianNoteReplaceJournal.retireAttempt). */
  retired?: true };

/** Receipt only (the plan stays `planned`): another apply of this plan, in another runtime still alive, dated it and
 * may be about to publish. Nothing was started by this apply; send it again in a moment. */
export const APPLY_IN_PROGRESS_RETRY = "headless_apply_in_progress_retry";
export const APPLY_IN_PROGRESS_MESSAGE = "Another apply of this plan is in progress on another server instance, so this one started nothing. Send the same apply again in a moment: it returns that apply's outcome, or applies the plan if that one stopped without starting.";

/** The answer of an admission (`admitApplication`): the admitted plan (`applying`, owned by this apply) and what the
 * family's admission check returned, or the plan to answer with, nothing being started by this apply. */
export type Admission<T> = { admitted: ObsidianNoteReplacePlan; value: T } | { answer: ObsidianNoteReplacePlan };

/** What a family gives `admitApplication`. `command`: the pre-lock admission of the plan as it would be admitted (a
 * refusal is a public reason code). `beforeAdmission`: what must exist before the plan says `applying` (the worker's
 * row of a replacement, the save journal's copy of a creation); an answer stops here, nothing being started.
 * `lostAdmission`: another apply took the plan first, after `beforeAdmission` ran. */
export type AdmissionHooks<T> = {
  command(candidate: ObsidianNoteReplacePlan): Promise<{ refusal: string } | { value: T }>;
  classify(reason: string): "conflict" | "rejected";
  beforeAdmission?(candidate: ObsidianNoteReplacePlan, value: T): ObsidianNoteReplacePlan | undefined;
  lostAdmission?(candidate: ObsidianNoteReplacePlan): void | Promise<void>;
  marks?(): { saveJournalPrepared?: true } | undefined;
};

const applying = new WeakMap<ObsidianNoteReplaceJournal, Map<string, Promise<unknown>>>();
/** The applies of one plan run one after the other in this runtime: an apply sent again while one runs waits for it,
 * then answers the state it left. Across runtimes, the plan journal's comparison-exchanges decide (admitApplication). */
export async function serializedApply<T>(journal: ObsidianNoteReplaceJournal, operationId: string, run: () => Promise<T>): Promise<T> {
  let queue = applying.get(journal);
  if (!queue) applying.set(journal, queue = new Map());
  const previous = queue.get(operationId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  const tail = current.catch(() => undefined);
  queue.set(operationId, tail);
  try { return await current; } finally { if (queue.get(operationId) === tail) queue.delete(operationId); }
}

/** Admit one application of a sealed creation or replacement whose seal leaves the date values to the application.
 * Every decision is a comparison-exchange on the plan as the journal holds it now, never on an older read:
 * - an attempt dated but never admitted, by another runtime that may still be on its way, is left to it: this apply
 *   starts nothing and answers so (APPLY_IN_PROGRESS_RETRY);
 * - the last attempt is admitted as recorded only when the save journal is saturated and keeps its exact copy: the
 *   exact replay is then the only publication the journal still admits (its date values are those of that attempt);
 * - otherwise an earlier attempt is first retired (no apply may admit it any more), then closed for good as one that
 *   never started (`closeAttempt`, under the vault lock), and the save journal abandons its copy; only then does this
 *   apply date the plan, as the next attempt, so the date values are those of the attempt that publishes. An earlier
 *   attempt that did start is not dated over: the plan goes to `outcome_unknown`, and status settles it;
 * - the admission (`planned` → `applying`) checks the attempt too, so only one apply is ever admitted from one state.
 * Seals made before dates at application are admitted as they are. */
export async function admitApplication<T>(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  operationId: string, hooks: AdmissionHooks<T>): Promise<Admission<T>> {
  for (let round = 0; round < 4; round++) {
    let plan = journal.get(operationId);
    if (!plan || plan.status !== "planned") return { answer: plan! };
    let key = attemptKey(plan);
    const settle = (next: "conflict" | "rejected" | "outcome_unknown", reason: string) => {
      try { return journal.transitionAttempt(operationId, key, ["planned"], next, reason); }
      catch (error) { if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error; return journal.get(operationId)!; }
    };
    const dates = plan.headlessDates;
    const live = dates !== undefined && !dates.retired;
    // Dated by another runtime that may still be on its way to the admission: never retired nor dated over here, and
    // never published with its dates by this apply. The answer says so; once that runtime's lease has lapsed, the
    // next apply retires it.
    if (live && !dates.admitted && journal.attemptOwnerMayBeLive(plan) && !savedCopyOnlyReplayable(plan)) {
      return { answer: { ...plan, failure: APPLY_IN_PROGRESS_RETRY } };
    }
    const replay = !plan.headlessMarkdown?.undatedSha256 || (live && savedCopyOnlyReplayable(plan));
    if (!replay) {
      if (dates) {
        try { plan = journal.retireAttempt(operationId, key); }
        catch (error) { if (error instanceof ObsidianNoteReplaceConcurrencyError) continue; throw error; }
        key = attemptKey(plan);
        if (await planner.closeAttempt(plan) === "progressed") return { answer: settle("outcome_unknown", "publication_unverified") };
        if (!abandonTrialPublicationIfKept(plan)) return { answer: settle("rejected", "save_journal_prepare_refused") };
      }
      const stamped = await planner.stampAtApplication(plan);
      if (!stamped) throw new Error("A seal without dates at application has nothing to date.");
      if ("refusal" in stamped) {
        const reason = "headless_markdown_seal_" + stamped.refusal;
        return { answer: settle(hooks.classify(reason), reason) };
      }
      try { plan = journal.recordAppliedDates(operationId, key, stamped.content, stamped.sha256, stamped.dates); }
      catch (error) { if (error instanceof ObsidianNoteReplaceConcurrencyError) continue; throw error; }
      key = attemptKey(plan);
    }
    const checked = await hooks.command(plan);
    if ("refusal" in checked) return { answer: settle(hooks.classify(checked.refusal), checked.refusal) };
    const stop = hooks.beforeAdmission?.(plan, checked.value);
    if (stop) return { answer: stop };
    try { return { admitted: journal.admitAttempt(operationId, key, hooks.marks?.()), value: checked.value }; }
    catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      await hooks.lostAdmission?.(plan);
    }
  }
  return { answer: journal.get(operationId)! };
}

/** Families whose seal leaves the date values to the application. */
const DATES_AT_APPLICATION = new Set<HeadlessMarkdownFamily>(["note-create", "note-replace"]);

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
    };
  }

  async inspectFrontmatterFormat(yaml: string) {
    parseMapping(yaml);
    return { ok: true, contractVersion: 1, bindingFingerprint: this.authority.binding, canonicalYaml: yaml, warnings: [] };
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
    const content = sealFilesystemDates(datePolicy, relative, proposed, Date.now(),
      source && { content: source.content, birthtimeMs: Number(source.stat.birthtimeMs) });
    if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) changed();
    if (!isDeepStrictEqual(basis, await this.observeBasis(basis)) ||
        datePolicy.digest !== (await this.datePolicy()).digest) changed();
    const { receipt } = await this.requireFreshSync();
    const undated = DATES_AT_APPLICATION.has(family) && !composedFrontmatter ? undatedSha256(datePolicy, content) : undefined;
    const seal = {
      family, composedFrontmatter, intentDigest, basis, policyDigest: operationDigest({ permissions, datePolicy: datePolicy.digest }),
      syncReceiptFingerprint: receipt!.fingerprint,
      syncReceipt: { vaultBinding: receipt!.vaultBinding, clientBinding: receipt!.clientBinding, pullStartedAt: receipt!.pullStartedAt },
      projectedSha256: hash(proposed),
      dateRewrite: describeDateRewrite(datePolicy, proposed, content),
      ...(undated ? { undatedSha256: undated } : {}),
    };
    return { content, proof: { ...seal, digest: this.sealDigest(seal, undated ?? hash(content)) } };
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
    return (await this.checkSeal(plan, true)).refusal === undefined;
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
      return { refusal: error instanceof McpError && error.details?.reasonCode === PUBLICATION_SCOPE ? "publish_path_forbidden" : "permission" };
    }
    let datePolicy;
    try { datePolicy = await this.datePolicy(); } catch { return { refusal: "policy" }; }
    if (seal.policyDigest !== operationDigest({ permissions, datePolicy: datePolicy.digest })) return { refusal: "policy" };
    // The plan's bytes (sealed, or stamped at application) differ from the sealed ones only on the date lines.
    if (seal.undatedSha256 !== undefined && undatedSha256(datePolicy, plan.nextContent) !== seal.undatedSha256) return { refusal: "seal" };
    if (!observe) return { datePolicy: datePolicy.digest };
    try { if (!syncReceiptAdmitsSeal(await this.requireFreshSync(), sealedSyncReceipt(seal))) return { refusal: "sync_receipt" }; }
    catch { return { refusal: "sync_receipt" }; }
    try { if (!isDeepStrictEqual(seal.basis, await this.observeBasis(seal.basis))) return { refusal: "basis" }; }
    catch { return { refusal: "basis" }; }
    return { datePolicy: datePolicy.digest };
  }

  /** At application, before any effect: the bytes to publish, with the date values the policy sets taken now (the
   * modification by the same rules as the seal, the creation kept or added). Refused unless they differ from the
   * sealed bytes on the date lines only, and every field the seal set is set again. Undefined for a seal that
   * predates this. A plan already dated by an earlier attempt is dated again only once that attempt is retired
   * (`retireAttempt`): the values are those of the attempt that publishes. The caller records them on the plan
   * before the effect, so status and recovery reason on the bytes of the current attempt. */
  async stampAtApplication(plan: ObsidianNoteReplacePlan):
    Promise<{ refusal: string } | { content: string; sha256: string; dates: HeadlessAppliedDates } | undefined> {
    const seal = plan.headlessMarkdown;
    if (!seal?.undatedSha256) return undefined;
    let datePolicy;
    try { datePolicy = await this.datePolicy(); } catch { return { refusal: "policy" }; }
    let source;
    try { source = seal.basis.sha256 === null ? undefined : await this.snapshot(plan.path); }
    catch { return { refusal: "basis" }; }
    if (source && source.sha256 !== seal.basis.sha256) return { refusal: "basis" };
    const now = Date.now();
    const { content, set, values } = applyFilesystemDates(datePolicy, plan.path, plan.nextContent, now,
      source && { content: source.content, birthtimeMs: Number(source.stat.birthtimeMs) });
    // Every byte but the date lines is the sealed plan (also checked by the seal), and no date value comes from the
    // plan's preview: a field the policy does not set now keeps the replaced note's entry (none for a creation), as the
    // seal's base binds it. A difference there is a plan that is not the sealed one.
    if (!describeDateRewrite(datePolicy, plan.nextContent, content).unchangedOtherwise
        || !datesMatchApplication(datePolicy, content, source?.content ?? "", values)) return { refusal: "seal" };
    // A field the seal dated and the policy no longer dates now (a clock set back): the plan is stale.
    const sealedSet = (seal.dateRewrite?.rewrittenFields ?? []).map(normalizeDateKey);
    if (sealedSet.some(key => !set.includes(key))) return { refusal: "dates" };
    if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) return { refusal: "size" };
    const dateRewrite = seal.dateRewrite
      ? describeAppliedDates(datePolicy, seal.dateRewrite, plan.nextContent, content, source?.content ?? "")
      : describeDateRewrite(datePolicy, plan.nextContent, content);
    const earlier = plan.headlessDates;
    return { content, sha256: hash(content),
      dates: { sealedSha256: earlier?.sealedSha256 ?? plan.afterSha256, stampedAt: new Date(now).toISOString(), dateRewrite,
        ...(earlier ? { attempt: (earlier.attempt ?? 0) + 1 } : {}) } };
  }

  /** Close for good a retired application attempt (ObsidianNoteReplaceJournal.retireAttempt), under the vault lock, as
   * one that never started, so that no late worker can still publish its bytes: a creation's missing record is fenced
   * as never started, a recorded one settled; a replacement's reserved row that never started is abandoned (or, the
   * note having changed since, settled as a conflict), and a missing row stays missing (no apply admits the attempt
   * any more, and the row is reserved before any admission). `progressed`: the attempt started, or its worker settled
   * otherwise; status settles it. A failure to reach the worker is thrown: the attempt stays retired, unclosed, and
   * the next apply closes it again. */
  async closeAttempt(plan: ObsidianNoteReplacePlan): Promise<"closed" | "progressed"> {
    const seal = plan.headlessMarkdown;
    if (seal?.family === "note-create") {
      const found = await this.reconcileNote(plan, true);
      return found.state === "settled" && found.verdict === VERDICT.notPublished ? "closed" : "progressed";
    }
    if (seal?.family !== "note-replace" || seal.basis.sha256 === null) return "progressed";
    const row = this.replacementRow(plan);
    if (!row || row.phase === "abandoned") return "closed";
    if (row.phase !== "planned") return "progressed";
    let current: string | null;
    try { current = (await this.snapshot(plan.path)).sha256; }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error; current = null; }
    const settled = await this.authority.lock.run({ kind: "recover", operationId: this.replacementId(plan),
      expectedCurrent: current, disposition: "abandon",
      plan: { relativePath: plan.path, expectedBefore: seal.basis.sha256, bytes: Buffer.from(plan.nextContent, "utf8") } });
    return settled.phase === "abandoned" || (settled.phase === "conflict" && current !== seal.basis.sha256) ? "closed" : "progressed";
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
    return { command: { relativePath: plan.path, bytes: Buffer.from(plan.nextContent, "utf8"), expectedParent: seal.basis.identity,
      datePolicyDigest: checked.datePolicy, sync: { file: config.upstreamSyncHeartbeatFile, maximumAge, sealed: sealedSyncReceipt(seal) } } };
  }

  /** Pre-lock admission of a sealed replacement (note-replace option). The worker checks again, under the
   * vault lock and before any effect: the base, the exchange, Sync, and the save journal. */
  async replacementCommand(plan: ObsidianNoteReplacePlan):
    Promise<{ refusal: string } | { command: Extract<FilesystemWriteCommand, { kind: "replace" }> }> {
    const seal = plan.headlessMarkdown;
    if (!seal || seal.family !== "note-replace" || seal.composedFrontmatter || seal.basis.sha256 === null) return { refusal: "seal" };
    const checked = await this.checkSeal(plan, false);
    if (checked.refusal) return { refusal: checked.refusal };
    const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;
    if (maximumAge === undefined || !config.headlessCreateSaveJournalDirectory) return { refusal: "sync_receipt" };
    return { command: { kind: "replace", operationId: this.replacementId(plan), relativePath: plan.path,
      expectedBefore: seal.basis.sha256, bytes: Buffer.from(plan.nextContent, "utf8"),
      publication: {
        journal: { planId: saveJournalPlanId(plan), journalRoot: config.headlessCreateSaveJournalDirectory,
          journalModule: config.headlessCreateSaveJournalModule },
        sync: { file: config.upstreamSyncHeartbeatFile, maximumAge, sealed: sealedSyncReceipt(seal) },
      } } };
  }

  /** The worker's identifier of the plan's current publication attempt (see HeadlessAppliedDates.attempt). */
  private replacementId(plan: ObsidianNoteReplacePlan) {
    const attempt = plan.headlessDates?.attempt;
    return operationDigest({ headlessNoteReplace: plan.operationId, binding: this.authority.binding, ...(attempt ? { attempt } : {}) });
  }

  /** Reserve the worker's plan row (idempotent). */
  reserveReplacement(command: Extract<FilesystemWriteCommand, { kind: "replace" }>) {
    const now = new Date().toISOString();
    new HeadlessOperationJournal(this.authority).transaction(tx => {
      if (!tx.read(command.operationId)) tx.insert({ id: command.operationId, key: command.operationId, phase: "planned",
        payload: { planDigest: operationDigest([command.publication ? PUBLISHED_REPLACEMENT : "replace", command.relativePath, command.expectedBefore, hash(command.bytes)]) },
        createdAt: now, updatedAt: now });
    });
  }

  /** Reserve the worker's plan row (idempotent), then run the replacement under the vault lock. */
  replaceNote(command: Extract<FilesystemWriteCommand, { kind: "replace" }>) {
    this.reserveReplacement(command);
    return this.authority.lock.run(command);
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

  /** The vault root holds the test vault marker with this vault's identity (the worker checks it again under the lock). */
  testVaultMarked() { return markedTestVault(this.authority.root, this.authority.binding); }

  /** The worker's row of a replacement, read only. */
  replacementRow(plan: ObsidianNoteReplacePlan) {
    return new HeadlessOperationJournal(this.authority).transaction(tx => tx.read(this.replacementId(plan)));
  }

  async checkCreation() {
    // Activation: a replacement whose worker stopped after its effect is settled now, without writing again.
    if (configuredHeadlessMarkdownPublications().includes("note-replace")) {
      const root = config.headlessCreateSaveJournalDirectory;
      // Fail closed: without the save journal, recovery can prove nothing about a staging file, so it keeps them all.
      if (!root) throw new McpError(BaseErrorCode.CONFIGURATION_ERROR, "Set OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR before publishing note replacements without Obsidian: it keeps both versions first and proves them at recovery.", { reasonCode: "headless_replace_save_journal_unset", mutationMayHaveApplied: false, retryable: false });
      try { await this.recoverReplacements(); }
      catch (error) { logger.warning(`Startup recovery of headless replacements failed (${error instanceof McpError ? error.details?.reasonCode ?? error.code : "error"}).`); }
      await this.reportStagingFiles();
    }
    if (this.authority.creation) await checkNoteCreationConfiguration(this.authority, this.authority.creation);
    // A loss while the server was stopped opens its alert now, for creations and replacements alike: what each
    // prepared path holds is recorded before any status confirms it (save journal setting only; never throws).
    if (this.authority.creation || configuredHeadlessMarkdownPublications().includes("note-replace")) await reconcileServerCreations("startup");
  }

  /** The worker's identifier of the plan's current publication attempt (see HeadlessAppliedDates.attempt). */
  creationId(plan: ObsidianNoteReplacePlan) {
    const attempt = plan.headlessDates?.attempt;
    return operationDigest({ headlessNoteCreate: plan.operationId, binding: this.authority.binding, ...(attempt ? { attempt } : {}) });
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
