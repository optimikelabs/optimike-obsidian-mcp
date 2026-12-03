import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { JSON_SCHEMA, load } from "js-yaml";
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { assertNoFoldedSibling } from "../noteNameMcp.js";
import { createPolicyDigest, type NoteCreatePolicy } from "../noteCreateContract.js";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import type { AtomicWriteReadRequest, AtomicWriteStatusResponse } from "../obsidianRestAPI/types.js";
import { checkConfiguredHeadlessSyncWrite } from "../upstreamSyncEvidence.js";
import { syncReceiptAdmitsSeal, type SealedSyncReceipt } from "../upstreamSyncReceipt.js";
import { PATH_NORMALIZATION_COLLISION, uniqueVaultDiskName } from "../vaultPathIdentity.js";
import { operationDigest, type OperationProof } from "./contract.js";
import { REMOVAL_RACE_DETECTION_UNAVAILABLE } from "./filesystemAtomicExchange.js";
import { normalizeDateKey, readFilesystemDatePolicy, sealFilesystemDates } from "./filesystemDatePolicy.js";
import { assertVaultBinding, filesystemIdentity } from "./filesystemVaultIdentity.js";
import {
  HEADLESS_TRANSIENT_FILESYSTEM_ERROR, publicationPlanDigest, REMOVAL_RACED_EXTERNAL_CHANGE, SYNC_RUNNING_RETRY, usableIdentity,
} from "./headlessMarkdownPublication.js";
import { HeadlessOperationJournal } from "./headlessOperationJournal.js";
import type { FilesystemWriteAuthority, FilesystemWriteResult, MarkdownPublication } from "./headlessWriteAuthority.js";
import {
  headlessMarkdownPolicy, headlessMarkdownPublishable, headlessMarkdownRecoveryEnabled, type HeadlessMarkdownFamily,
} from "./headlessMarkdownPlanPolicy.js";
import type { NoteCreateBackend } from "./noteCreateOperationAdapter.js";
import type { AtomicWriteBackend } from "./obsidianNoteReplaceOperationAdapter.js";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

const MAX_NOTE_BYTES = 5 * 1024 * 1024;
export const HEADLESS_PUBLICATION_PROOF = "headless-markdown-publication";
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const emptyCreatePolicy: NoteCreatePolicy = { version: 1, utcOffsetMinutes: 0, fields: [] };

/** Why a sealed plan no longer verifies. Returned to callers as a reason code. */
export type HeadlessSealRefusal = "seal" | "binding" | "vault_root" | "permission" | "policy" | "sync_receipt" | "basis"
  | "target_missing" | "protected_field" | "publication_disabled"
  /** Sync is running right now: the plan stays applicable, retry the same apply. */
  | "sync_running";
export type HeadlessPublicationOutcome =
  | { status: "committed"; proof?: OperationProof }
  | { status: "pending" }
  | { status: "outcome_unknown"; reason: string }
  | { status: "retry"; reason: string }
  | { status: "conflict" | "rejected" | "failed"; reason: string; mutationMayHaveApplied: boolean };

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
  /** Revert opt-in: the exact basis bytes, covered by the seal digest. */
  revertBefore?: string;
  /** A governed reversion restores exact earlier bytes or the earlier absence. */
  revert?: "bytes" | "absence";
  digest: string;
};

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
      const name = uniqueVaultDiskName(names, segment);
      const last = index === parts.length - 1;
      if (last && allowAbsent) {
        if (name !== undefined) {
          if (name !== segment) throw new McpError(BaseErrorCode.CONFLICT, "A sibling uses this vault path identity.",
            { reasonCode: PATH_NORMALIZATION_COLLISION });
          changed();
        }
        assertNoFoldedSibling(segment, names);
        return { directory, filename: path.join(directory, segment) };
      }
      if (name === undefined) throw new McpError(BaseErrorCode.NOT_FOUND, "The Markdown plan target does not exist.");
      if (name !== segment) throw new McpError(BaseErrorCode.CONFLICT, "Use the exact spelling of the existing vault path.",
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
      return { stat, bytes, content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        size: bytesRead, sha256: hash(bytes) };
    } finally { await handle.close(); }
  }

  /** Frontmatter keys the engine itself fills from the date policy. A seal
   * refuses any of them in the caller's content, so in a sealed creation they
   * were written by the engine, not supplied by the caller. */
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

  /** The receipt facts every seal records, so the #311 renewal rule applies to it. */
  private async sealedReceipt() {
    const { receipt } = await this.requireFreshSync();
    return {
      syncReceiptFingerprint: receipt!.fingerprint,
      syncReceipt: { vaultBinding: receipt!.vaultBinding, clientBinding: receipt!.clientBinding, pullStartedAt: receipt!.pullStartedAt },
    };
  }

  private permissions(family: HeadlessMarkdownFamily, relative: string, composedFrontmatter: boolean) {
    return {
      family: headlessMarkdownPolicy(family, relative),
      ...(composedFrontmatter ? { frontmatter: headlessMarkdownPolicy("frontmatter-patch", relative) } : {}),
    };
  }

  async seal(family: HeadlessMarkdownFamily, relative: string, proposed: string, expected: string | null,
    intentDigest: string, composedFrontmatter = false) {
    const permissions = this.permissions(family, relative, composedFrontmatter);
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
    const seal = {
      family, composedFrontmatter, intentDigest, basis, policyDigest: operationDigest({ permissions, datePolicy: datePolicy.digest }),
      ...await this.sealedReceipt(),
      projectedSha256: hash(proposed),
      ...(config.headlessMarkdownRevert && source && source.size <= 2 * 1024 * 1024 ? { revertBefore: Buffer.from(source.bytes).toString("base64") } : {}),
    };
    return { content, proof: { ...seal, digest: this.sealDigest(seal, hash(content)) } };
  }

  private absence(relative: string) {
    return operationDigest({ kind: "observed-absence", path: relative, bindingFingerprint: this.authority.binding });
  }

  /** Seal the exact inverse of a verified publication: its basis bytes, or the
   * absence it created, against the note as it holds the published state now.
   * Any other current state is an external change and is never overwritten. */
  async sealRevert(source: ObsidianNoteReplacePlan, intentDigest: string) {
    const origin = source.headlessMarkdown;
    if (!origin || source.bindingFingerprint !== this.authority.binding) changed();
    // The retained image is used only under the source seal, recomputed here:
    // an image and its basis digest rewritten together in the journal never restore.
    const { digest: sourceDigest, ...sourceSeal } = origin;
    if (sourceDigest !== this.sealDigest(sourceSeal, source.afterSha256)) {
      throw new McpError(BaseErrorCode.CONFLICT, "The source operation no longer matches its seal.",
        { reasonCode: "headless_revert_source_unverified", mutationMayHaveApplied: false });
    }
    const restoreAbsence = origin.basis.sha256 === null;
    const restored = origin.revertBefore === undefined ? undefined : Buffer.from(origin.revertBefore, "base64");
    if (!restoreAbsence && (!restored || hash(restored) !== origin.basis.sha256)) {
      throw new McpError(BaseErrorCode.CONFLICT, "The operation has no retained before image to restore.",
        { reasonCode: "headless_revert_image_unavailable", mutationMayHaveApplied: false });
    }
    const permissions = this.permissions(origin.family, source.path, false);
    const datePolicy = await this.datePolicy();
    const published = origin.revert === "absence" ? null : source.afterSha256;
    let basis: PlanBasis;
    let current: Awaited<ReturnType<HeadlessMarkdownPlanner["snapshot"]>> | undefined;
    try {
      current = await this.snapshot(source.path);
      basis = { path: source.path, identity: filesystemIdentity(current.stat), sha256: current.sha256 };
    } catch (error) {
      if (!(error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND)) throw error;
      basis = await this.absentBasis(source.path);
    }
    if (basis.sha256 !== published) {
      throw new McpError(BaseErrorCode.CONFLICT, "The note changed after this operation. A revert would overwrite that change.",
        { reasonCode: "headless_revert_target_changed", mutationMayHaveApplied: false });
    }
    if (published !== null) {
      // Same bytes are not enough: the note must be the very file this operation
      // published (the stage identity of its intent), as in tranche 13.
      const intent = new HeadlessOperationJournal(this.authority).transaction(tx => tx.publication(this.publicationId(source)));
      if (intent?.state !== "published" || !usableIdentity(intent.stageIdentity) || intent.stageIdentity !== basis.identity) {
        throw new McpError(BaseErrorCode.CONFLICT,
          "The note at this path is not the file this operation published, even if its bytes match. A revert would remove or overwrite another writer's file.",
          { reasonCode: "headless_revert_identity_mismatch", mutationMayHaveApplied: false });
      }
    }
    const afterSha256 = restored && !restoreAbsence ? hash(restored) : this.absence(source.path);
    const seal = {
      family: origin.family, composedFrontmatter: false, intentDigest, basis,
      policyDigest: operationDigest({ permissions, datePolicy: datePolicy.digest }),
      ...await this.sealedReceipt(),
      projectedSha256: afterSha256,
      ...(current ? { revertBefore: Buffer.from(current.bytes).toString("base64") } : {}),
      revert: restoreAbsence ? "absence" as const : "bytes" as const,
    };
    if (!isDeepStrictEqual(basis, await this.observeBasis(basis)) || datePolicy.digest !== (await this.datePolicy()).digest) changed();
    return {
      content: restored && !restoreAbsence ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(restored) : "",
      beforeSha256: basis.sha256 ?? this.absence(source.path), afterSha256,
      proof: { ...seal, digest: this.sealDigest(seal, afterSha256) },
    };
  }

  private async observeBasis(basis: PlanBasis): Promise<PlanBasis> {
    if (basis.sha256 === null) return this.absentBasis(basis.path);
    const { stat, sha256 } = await this.snapshot(basis.path);
    return { path: basis.path, identity: filesystemIdentity(stat), sha256 };
  }

  private sealDigest(seal: Omit<HeadlessMarkdownSeal, "digest">, result: string) {
    return operationDigest({ version: 1, ...seal, binding: this.authority.binding, result });
  }

  /** Observation only. Publication repeats the checks under its effect lock. */
  async matchesSeal(plan: ObsidianNoteReplacePlan): Promise<boolean> {
    return !("refusal" in await this.sealRefusal(plan, true));
  }

  /** The first reason why a sealed plan no longer verifies, in a fixed order. */
  async sealRefusal(plan: ObsidianNoteReplacePlan, sameReceipt: boolean):
    Promise<{ refusal: HeadlessSealRefusal } | { datePolicy: Awaited<ReturnType<HeadlessMarkdownPlanner["datePolicy"]>> }> {
    if (!plan.headlessMarkdown) return { refusal: "seal" };
    if (plan.bindingFingerprint !== this.authority.binding) return { refusal: "binding" };
    try { this.assertVault(); } catch { return { refusal: "vault_root" }; }
    const { digest, ...seal } = plan.headlessMarkdown;
    const beforeSha256 = seal.basis.sha256 ?? operationDigest({
      kind: "observed-absence", path: plan.path, bindingFingerprint: plan.bindingFingerprint,
    });
    if (seal.basis.path !== plan.path || beforeSha256 !== plan.beforeSha256
        || seal.intentDigest !== (plan.idempotencyIdentity ?? seal.projectedSha256)
        || (plan.projection && plan.projection.intentDigest !== seal.intentDigest)
        || (seal.revert === "absence" ? plan.nextContent !== "" || plan.afterSha256 !== this.absence(plan.path)
          : hash(plan.nextContent) !== plan.afterSha256)
        || digest !== this.sealDigest(seal, plan.afterSha256)) return { refusal: "seal" };
    let permissions;
    try { permissions = this.permissions(seal.family, plan.path, seal.composedFrontmatter); }
    catch { return { refusal: "permission" }; }
    let datePolicy;
    try { datePolicy = await this.datePolicy(); } catch { return { refusal: "policy" }; }
    if (seal.policyDigest !== operationDigest({ permissions, datePolicy: datePolicy.digest })) return { refusal: "policy" };
    if (sameReceipt) {
      try { if (!syncReceiptAdmitsSeal(await this.requireFreshSync(), sealedSyncReceipt(seal))) return { refusal: "sync_receipt" }; }
      catch (error) {
        return { refusal: error instanceof McpError && error.details?.syncWriteRefusal === "running" ? "sync_running" : "sync_receipt" };
      }
    }
    try {
      if (!isDeepStrictEqual(seal.basis, await this.observeBasis(seal.basis))) return { refusal: "basis" };
    } catch (error) {
      return { refusal: error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND ? "target_missing" : "basis" };
    }
    return { datePolicy };
  }

  /** Pre-lock admission of a publication. The worker repeats the root, Sync,
   * date policy, identity and CAS checks under the vault lock. */
  async publicationRefusal(plan: ObsidianNoteReplacePlan):
    Promise<{ refusal: HeadlessSealRefusal } | { command: MarkdownPublication }> {
    if (!headlessMarkdownPublishable(plan.headlessMarkdown)) return { refusal: "publication_disabled" };
    const checked = await this.sealRefusal(plan, true);
    if ("refusal" in checked) return checked;
    const seal = plan.headlessMarkdown!;
    const managed = new Set(checked.datePolicy.keys.map(normalizeDateKey));
    const protectedKeys = [...new Set(config.mcpProtectedFrontmatterKeys.map(normalizeDateKey))].filter(key => !managed.has(key));
    const removal = seal.revert === "absence";
    if (!removal) try {
      const before = seal.basis.sha256 === null ? {} : frontmatter((await this.snapshot(plan.path)).content);
      const after = frontmatter(plan.nextContent);
      for (const key of protectedKeys) {
        const entries = (value: Record<string, unknown>) => Object.entries(value).filter(([name]) => normalizeDateKey(name) === key);
        if (!isDeepStrictEqual(entries(before), entries(after))) return { refusal: "protected_field" };
      }
    } catch { return { refusal: "basis" }; }
    const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;
    if (maximumAge === undefined) return { refusal: "sync_receipt" };
    return { command: {
      relativePath: plan.path, expectedBefore: seal.basis.sha256, expectedIdentity: seal.basis.identity,
      bytes: removal ? null : Buffer.from(plan.nextContent, "utf8"), datePolicyDigest: checked.datePolicy.digest,
      sync: { file: config.upstreamSyncHeartbeatFile, maximumAge, sealed: sealedSyncReceipt(seal) },
      ...(headlessMarkdownRecoveryEnabled() ? { recovery: true } : {}),
    } };
  }

  publicationId(plan: ObsidianNoteReplacePlan) {
    return operationDigest({ headlessMarkdownPublication: plan.operationId, binding: this.authority.binding });
  }

  /** Durable authority row for one plan. The worker refuses a row it cannot match. */
  private publicationRow(plan: ObsidianNoteReplacePlan, command: MarkdownPublication) {
    const id = this.publicationId(plan);
    const now = new Date().toISOString();
    const after = command.bytes === null ? null : plan.afterSha256;
    const planDigest = publicationPlanDigest(command.relativePath, command.expectedBefore, after);
    return new HeadlessOperationJournal(this.authority).transaction(tx => tx.read(id) ?? tx.insert({
      id, key: id, phase: "planned", createdAt: now, updatedAt: now,
      payload: { planDigest, ...(command.expectedBefore ? { beforeHash: command.expectedBefore } : {}), ...(after ? { afterHash: after } : {}) },
    }));
  }

  /** Map the authority journal to a public outcome. Only a verified commit is success. */
  private outcome(result: FilesystemWriteResult): HeadlessPublicationOutcome {
    if (result.phase === "committed") {
      // The application receipt names the Sync receipt admitted before the effect.
      const intent = new HeadlessOperationJournal(this.authority).transaction(tx => tx.publication(result.operationId));
      return { status: "committed", ...(intent?.state === "published" ? { proof: {
        kind: HEADLESS_PUBLICATION_PROOF, digest: intent.afterSha256 ?? operationDigest({ kind: "observed-absence", path: intent.path,
          bindingFingerprint: this.authority.binding }),
        details: { publicationRank: intent.rank, syncReceiptFingerprint: intent.syncReceiptFingerprint,
          syncReceiptRenewed: intent.syncReceiptRenewed },
      } } : {}) };
    }
    if (result.phase === "idle") return { status: "pending" };
    const publication = result.publication
      ?? new HeadlessOperationJournal(this.authority).transaction(tx => tx.publication(result.operationId))?.state;
    const reason = result.reason ?? "publication_not_started";
    // A raced removal may have removed a foreign file, even when the note itself
    // was never published: never a plain conflict.
    if (reason === REMOVAL_RACED_EXTERNAL_CHANGE) return { status: "failed", reason, mutationMayHaveApplied: true };
    if (publication === "unconfirmed" || publication === "intent" || publication === "published") {
      return { status: "failed", reason: publication === "published" ? "publication_unconfirmed" : reason, mutationMayHaveApplied: true };
    }
    return { status: result.phase === "conflict" ? "conflict" : "rejected", reason, mutationMayHaveApplied: false };
  }

  private afterFailure(id: string, error: unknown): HeadlessPublicationOutcome {
    // The worker answered that Sync was running before any intent and left
    // its row planned: nothing ran, and the same apply may be sent again.
    if (error instanceof McpError && error.details?.reasonCode === SYNC_RUNNING_RETRY) {
      try {
        // Planned: before any intent. Applying: a resume refused before any effect, still reserved.
        const phase = new HeadlessOperationJournal(this.authority).transaction(tx => tx.read(id))?.phase;
        if (phase === "planned" || phase === "applying") {
          return { status: "retry", reason: SYNC_RUNNING_RETRY };
        }
      } catch { return { status: "outcome_unknown", reason: "publication_unverified" }; }
    }
    let row;
    try {
      row = new HeadlessOperationJournal(this.authority).transaction(tx => {
        const current = tx.read(id);
        // A worker that never recorded an intent cannot have changed the note.
        // Fence the row so no late worker can start this publication.
        if (current?.phase === "planned") return tx.settle(current, "rejected", "publication_not_started");
        return current;
      });
    } catch { return { status: "outcome_unknown", reason: "publication_unverified" }; }
    const reason = error instanceof McpError && typeof error.details?.reasonCode === "string"
      && /^[a-z][a-z0-9_]{0,95}$/u.test(error.details.reasonCode) ? error.details.reasonCode : "publication_not_started";
    if (!row || row.phase === "rejected") {
      return { status: error instanceof McpError && error.code === BaseErrorCode.CONFLICT ? "conflict" : "rejected",
        reason, mutationMayHaveApplied: false };
    }
    // Still reserved: a cleanup error, or a runtime that cannot detect a
    // removal race, names itself; anything else is unverified.
    if (row.phase === "applying") {
      return { status: "outcome_unknown", reason: reason === HEADLESS_TRANSIENT_FILESYSTEM_ERROR || reason === REMOVAL_RACE_DETECTION_UNAVAILABLE
        ? reason : "publication_unverified" };
    }
    return this.outcome({ operationId: row.id, phase: row.phase as FilesystemWriteResult["phase"], reason: row.reason });
  }

  async publish(plan: ObsidianNoteReplacePlan, command: MarkdownPublication): Promise<HeadlessPublicationOutcome> {
    let row;
    try { row = this.publicationRow(plan, command); }
    catch { return { status: "rejected", reason: "headless_publication_intent_unavailable", mutationMayHaveApplied: false }; }
    try {
      return this.outcome(await this.authority.lock.run({ kind: "publish", operationId: row.id, ...command }));
    } catch (error) { return this.afterFailure(row.id, error); }
  }

  /** Status reconciliation, under the lock, without any new write. With
   * `hold`, a publication proven unsent stays reserved for explicit recovery. */
  async reconcile(plan: ObsidianNoteReplacePlan, abandonUnstarted: boolean, hold = false): Promise<HeadlessPublicationOutcome> {
    try {
      return this.outcome(await this.authority.lock.run({
        kind: "reconcile-publication", operationId: this.publicationId(plan), abandonUnstarted: abandonUnstarted && !hold,
        ...(hold ? { hold } : {}),
      }));
    } catch (error) {
      // A cleanup error, or a runtime that cannot detect a removal race,
      // leaves the publication open and names itself.
      const reason = error instanceof McpError ? error.details?.reasonCode : undefined;
      return reason === HEADLESS_TRANSIENT_FILESYSTEM_ERROR || reason === REMOVAL_RACE_DETECTION_UNAVAILABLE
        ? { status: "outcome_unknown", reason } : { status: "pending" };
    }
  }

  /** Explicit recovery: resume only with a fresh admission of the same seal,
   * otherwise settle from the journal and the observed note. */
  async recover(plan: ObsidianNoteReplacePlan): Promise<HeadlessPublicationOutcome> {
    let resume: MarkdownPublication | undefined;
    let refusal: string | undefined;
    if (plan.status === "outcome_unknown") {
      const admitted = await this.publicationRefusal(plan);
      // Like a first apply: a running Sync changes nothing, the same recover can be sent again.
      if ("refusal" in admitted && admitted.refusal === "sync_running") return { status: "retry", reason: SYNC_RUNNING_RETRY };
      if ("command" in admitted) resume = admitted.command;
      else refusal = "headless_markdown_seal_" + admitted.refusal;
    }
    const id = this.publicationId(plan);
    try {
      if (resume) this.publicationRow(plan, resume);
      return this.outcome(await this.authority.lock.run({
        kind: "recover-publication", operationId: id, ...(resume ? { resume } : {}), ...(refusal ? { refusal } : {}),
      }));
    } catch (error) { return this.afterFailure(id, error); }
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
