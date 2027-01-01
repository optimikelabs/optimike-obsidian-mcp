import { z } from "zod/v3";
import { load } from "js-yaml";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { validateObsidianMarkdown } from "../obsidianFormatService.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { writeSwitchRefusal } from "../writeSwitchRefusals.js";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { assertNewNotePath } from "../noteNameMcp.js";
import { NOTE_CREATE_PREFIX, NOTE_CREATE_MAX_BYTES, createPolicyDigest, noteCreateHash, observeCreateContent, validateCreatePolicy, validateNoteCreate,
  type NoteCreateApply, type NoteCreatePreflight } from "../noteCreateContract.js";
import { operationDigest } from "./contract.js";
import { frontmatterEnvelope, inspectNativeFrontmatter, rejectNonCanonical } from "../obsidianFrontmatterFormat.js";
import { isReadOnlyFile } from "../readOnlyFiles.js";
import { configuredHeadlessMarkdownPublications, headlessMarkdownPolicy, headlessMarkdownPublishable } from "./headlessMarkdownPlanPolicy.js";
import { applyHeadlessNoteCreate, headlessNoteCreateRefusal, reconcileHeadlessNoteCreate, unavailable } from "./headlessNoteCreateApply.js";
import { reconcileServerCreations } from "./publicationJournalTrial.js";
import { normalizeDateKey, receiptDateRewrite } from "./filesystemDatePolicy.js";
import type { HeadlessMarkdownPlanner } from "./headlessMarkdownPlanner.js";
import { effectFenceEpoch, type AtomicWriteBackend, type SettlementCompletionMode } from "./obsidianNoteReplaceOperationAdapter.js";
import { ObsidianNoteReplaceJournal, ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";
import { undoCaptureRefusal, type UndoCapture } from "./undoRecorder.js";
import { withoutDates } from "./undoText.js";

/** Newly created user-authored frontmatter is a change from the empty document.
 * Parse YAML, including quoted and merged keys, instead of a regex key scan.
 */
export function noteCreateFrontmatterKeys(content: string): string[] {
  if (!/^---\r?\n/u.test(content)) return [];
  const lines = content.split(/\r?\n/u);
  const end = lines.findIndex((line, i) => i > 0 && line === "---");
  if (end < 0) throw new Error("invalid_create_frontmatter");
  const value: unknown = load(lines.slice(1, end).join("\n"));
  if (value === undefined || value === null) return [];
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_create_frontmatter");
  return Object.keys(value);
}

const KIND = "obsidian.note.create";
const HASH = z.string().regex(/^[a-f0-9]{64}$/u);
const Policy = z.object({ version: z.literal(1), utcOffsetMinutes: z.number().int().min(-840).max(840),
  fields: z.array(z.object({ pluginId: z.enum(["update-time-on-edit", "frontmatter-date-manager", "update-time"]),
    propertyName: z.string().min(1).max(128), role: z.enum(["created", "modified"]), delayMs: z.number().int().min(0).max(240000),
  }).strict()).max(6) }).strict();
const Preflight = z.object({ contractVersion: z.literal(1), path: z.string().max(1024), bindingFingerprint: HASH, vaultBindingFingerprint: HASH.optional(),
  absent: z.literal(true), enabled: z.literal(true), policy: Policy, policyDigest: HASH }).strict();
// Keep the wire response compatible with strict MCP v3.12/v3.14 schemas. The
// vault binding is sealed locally after it is obtained from the Bridge status.
const WirePreflight = Preflight.omit({ vaultBindingFingerprint: true }).strict();
const Inspection = z.object({ contractVersion: z.literal(1), path: z.string().max(1024), bindingFingerprint: HASH,
  // Optional only for rolling compatibility with the immediately preceding
  // Bridge contract. It is deliberately ignored for reconciliation.
  policyDigest: HASH.optional(),
  exists: z.boolean(), content: z.string().max(NOTE_CREATE_MAX_BYTES).optional(), sha256: HASH.optional() }).strict();
const Result = z.object({ contractVersion: z.literal(1), operationId: z.string().uuid(), path: z.string().max(1024),
  bindingFingerprint: HASH, policyDigest: HASH, contentSha256: HASH,
  outcome: z.enum(["created", "conflict", "outcome_unknown"]), reason: z.string().regex(/^[a-z_]{1,96}$/u) }).strict();
export interface NoteCreateBackend extends Pick<AtomicWriteBackend, "status" | "inspectFrontmatterFormat"> {
  preflight(path: string, restore?: true): Promise<unknown>;
  create(request: NoteCreateApply): Promise<unknown>;
  inspect(path: string): Promise<unknown>;
}
export type NoteCreatePlanInput = { path: string; content: string; idempotencyKey: string };
function bad(reason: string): never { throw new McpError(reason === "create_markdown_invalid" || reason === "invalid_create_key" || reason === "invalid_create_reference" ? BaseErrorCode.VALIDATION_ERROR : BaseErrorCode.CONFLICT, "The sealed creation could not be admitted or verified.", { reasonCode: reason }); }
function internalKey(value: string): string {
  if (!z.string().min(1).max(256).safeParse(value).success) bad("invalid_create_key");
  return "optimike:projection:v1:note-create:" + noteCreateHash(value);
}
const intent = (path: string, hash: string) => operationDigest({ path, contentSha256: hash });
const absence = (p: Pick<NoteCreatePreflight, "path" | "bindingFingerprint">) => operationDigest({ kind: "observed-absence", ...p });
/** The longest sealed settlement delay: the window that starts once the created note is first observed. */
const observationDelay = (plan: NoteCreatePreflight) => Math.max(0, ...plan.policy.fields.map(field => field.delayMs));
// A blocking (verified) apply never sleeps longer than the sealed window plus this timer-jitter allowance,
// even if the clock stalls or moves back; it then returns the still-pending receipt for a later status.
const VERIFIED_WAIT_TOLERANCE_MS = 1000;
type CreatePostflightStatus = "pending" | "verified" | "unverified";

/** Durable control is shared with other governed note operations; effects use exclusive create only. */
export class NoteCreateOperationAdapter {
  constructor(private readonly backend: NoteCreateBackend, private readonly journal: ObsidianNoteReplaceJournal,
    private readonly now = Date.now,
    private readonly authorize: (phase: "plan" | "apply", path: string, content: string, keys?: string[]) => void =
      (phase, path, content, keys) =>
        assertWriteAllowed({ operation: phase === "plan" ? "obsidian_note_create_plan" : "obsidian_note_create_apply",
          action: phase, target: path, targetType: "filePath", contentLength: content.length,
          // The Bridge may add qualified timestamp fields after the exclusive
          // create. They are observed postflight, not authored by this MCP
          // request. User-supplied protected keys remain rejected because they
          // are parsed directly from the sealed content here.
          frontmatterKeys: keys ?? noteCreateFrontmatterKeys(content) }),
    private readonly headlessPlanner?: HeadlessMarkdownPlanner,
    private readonly sleep: (milliseconds: number) => Promise<void> =
      milliseconds => new Promise<void>(resolve => setTimeout(resolve, milliseconds)),
    private readonly undo?: UndoCapture,
  ) {}
  get planningOnly() { return Boolean(this.headlessPlanner); }
  get publishable() { return this.planningOnly && configuredHeadlessMarkdownPublications().includes("note-create"); }
  private sealed(row: ObsidianNoteReplacePlan): NoteCreatePreflight {
    if (row.projection?.kind !== KIND || row.projection.contractVersion !== 1) bad("create_domain_mismatch");
    const plan = Preflight.parse(row.projection.proof.preflight);
    nativeNotePath(plan.path); validateCreatePolicy(plan.policy);
    if (createPolicyDigest(plan.policy) !== plan.policyDigest || row.path !== plan.path || row.bindingFingerprint !== plan.bindingFingerprint ||
        row.idempotencyIdentity !== intent(row.path, row.headlessMarkdown?.projectedSha256 ?? row.afterSha256) || row.projection.intentDigest !== row.idempotencyIdentity ||
        row.beforeSha256 !== absence({ path: row.path, bindingFingerprint: row.bindingFingerprint }) ||
        row.requestDigest !== operationDigest({ ...plan, contentSha256: row.headlessDates?.sealedSha256 ?? row.afterSha256,
          ...(row.headlessMarkdown ? { headlessMarkdown: row.headlessMarkdown } : {}),
          ...(Object.hasOwn(row.projection.proof, "typeWarnings") ? { typeWarnings: row.projection.proof.typeWarnings } : {}) }) ||
        (["planned", "applying", "outcome_unknown"].includes(row.status) && noteCreateHash(row.nextContent) !== row.afterSha256)) bad("create_seal_mismatch");
    return plan;
  }
  /**
   * Plans giving back the exact text of a note this server deleted. Its text comes from the undo file, never from a
   * caller: invalid properties, a BOM or a name today's rules refuse are given back as they were.
   */
  async planRestore(input: NoteCreatePlanInput & { dateKeys: readonly string[]; rewrittenTexts?: readonly string[] }) {
    nativeNotePath(input.path);
    const key = internalKey(input.idempotencyKey), hash = noteCreateHash(input.content), identity = intent(input.path, hash);
    const winner = () => {
      const row = this.journal.getByIdempotencyKey(key);
      if (row) { this.sealed(row); if (row.idempotencyIdentity !== identity) bad("create_idempotency_conflict"); }
      return row;
    };
    const old = winner(); if (old) return this.receipt(old);
    this.authorize("plan", input.path, input.content, []);
    let plan: NoteCreatePreflight;
    try { plan = WirePreflight.parse(await this.backend.preflight(input.path, true)); }
    catch (error) { const existing = winner(); if (existing) return this.receipt(existing); throw error; }
    if (plan.path !== input.path || plan.policy.fields.length || createPolicyDigest(plan.policy) !== plan.policyDigest) bad("create_preflight_identity_mismatch");
    plan = { ...plan, vaultBindingFingerprint: await this.vaultBindingForCreate(plan.bindingFingerprint) };
    const row = this.journal.create({ idempotencyKey: key, idempotencyIdentity: identity, path: input.path, nextContent: input.content,
      beforeSha256: absence({ path: input.path, bindingFingerprint: plan.bindingFingerprint }), afterSha256: hash, bindingFingerprint: plan.bindingFingerprint,
      requestDigest: operationDigest({ ...plan, contentSha256: hash }),
      projection: { contractVersion: 1, kind: KIND, publicIdempotencyKey: input.idempotencyKey, intentDigest: identity,
        proof: { preflight: plan, restore: { dateKeys: [...input.dateKeys], 
          undatedSha256: [...new Set([input.content, ...input.rewrittenTexts ?? []].map((text) => noteCreateHash(withoutDates(text, input.dateKeys))))].join(" ") } } } });
    return this.receipt(row);
  }
  private restoring(row: ObsidianNoteReplacePlan): { dateKeys: string[]; undatedSha256: string } | undefined {
    return row.projection?.proof.restore as { dateKeys: string[]; undatedSha256: string } | undefined;
  }
  private require(ref: string, key?: string): ObsidianNoteReplacePlan {
    if (!ref.startsWith(NOTE_CREATE_PREFIX) || !z.string().uuid().safeParse(ref.slice(NOTE_CREATE_PREFIX.length)).success) bad("invalid_create_reference");
    const row = this.journal.get(ref.slice(NOTE_CREATE_PREFIX.length));
    if (!row) bad("create_plan_unavailable");
    this.sealed(row);
    if (key !== undefined && (row.idempotencyKey !== internalKey(key) || row.projection!.publicIdempotencyKey !== key)) bad("create_key_mismatch");
    return row;
  }
  private async vaultBindingForCreate(expectedCreateBinding: string): Promise<string> {
    const status = await this.backend.status();
    const vault = HASH.safeParse(status?.backend?.bindingFingerprint);
    if (!vault.success || status?.noteCreate?.supported !== true || status.noteCreate.bindingFingerprint !== expectedCreateBinding)
      bad("create_preflight_identity_mismatch");
    if (!this.headlessPlanner && status.noteCreate.enabled !== true) throw writeSwitchRefusal("note_create_disabled");
    return vault.data;
  }
  async plan(input: NoteCreatePlanInput) {
    // A loss of an earlier creation (for example replaced by Sync after committed) opens its alert at the next
    // plan or apply, which already write (save journal setting only; journal only, never the vault; never throws).
    try { return await this.planCreation(input); }
    finally { if (this.headlessPlanner) await reconcileServerCreations("obsidian_note_create_plan"); }
  }
  private async planCreation(input: NoteCreatePlanInput) {
    if (this.headlessPlanner) await headlessMarkdownPolicy("note-create", input.path);
    assertNewNotePath(input.path);
    validateNoteCreate(input.path, input.content, { version: 1, utcOffsetMinutes: 0, fields: [] });
    if (!validateObsidianMarkdown(input.content).ok) bad("create_markdown_invalid");
    const key = internalKey(input.idempotencyKey), hash = noteCreateHash(input.content), identity = intent(input.path, hash);
    const winner = () => {
      const row = this.journal.getByIdempotencyKey(key);
      if (row) { this.sealed(row); if (row.idempotencyIdentity !== identity) bad("create_idempotency_conflict"); }
      return row;
    };
    const old = winner(); if (old) return this.receipt(old);
    this.authorize("plan", input.path, input.content);
    let plan: NoteCreatePreflight;
    try { plan = WirePreflight.parse(await this.backend.preflight(input.path)); }
    catch (error) { const existing = winner(); if (existing) return this.receipt(existing); throw error; }
    if (plan.path !== input.path || createPolicyDigest(plan.policy) !== plan.policyDigest) bad("create_preflight_identity_mismatch");
    // The Bridge refuses this creation too: without a header, the dates a plugin adds cannot be told from another change.
    if (plan.policy.fields.length && !frontmatterEnvelope(input.content))
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "A note created while a date plugin is active needs at least one property.",
        { reasonCode: "create_dates_require_frontmatter", mutationMayHaveApplied: false });
    validateNoteCreate(input.path, input.content, plan.policy);
    plan = { ...plan, vaultBindingFingerprint: await this.vaultBindingForCreate(plan.bindingFingerprint) };
    const format = await inspectNativeFrontmatter(this.backend, input.content, plan.vaultBindingFingerprint);
    rejectNonCanonical(format);
    if (plan.policy.fields.length && frontmatterEnvelope(input.content)?.yaml.trim() === "{}")
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "An empty frontmatter mapping cannot be verified with automatic dates.", { reasonCode: "frontmatter_empty_mapping_date_management" });
    this.authorize("plan", input.path, input.content);
    const sealed = await this.headlessPlanner?.seal("note-create", input.path, input.content, null, identity);
    const nextContent = sealed?.content ?? input.content;
    const afterSha256 = sealed ? noteCreateHash(nextContent) : hash;
    const headlessMarkdown = sealed ? { headlessMarkdown: sealed.proof } : {};
    const row = this.journal.create({ idempotencyKey: key, idempotencyIdentity: identity, path: input.path,
      nextContent, beforeSha256: absence({ path: input.path, bindingFingerprint: plan.bindingFingerprint }), afterSha256,
      ...headlessMarkdown,
      bindingFingerprint: plan.bindingFingerprint, requestDigest: operationDigest({ ...plan, contentSha256: afterSha256, typeWarnings: format.warnings, ...headlessMarkdown }),
      projection: { contractVersion: 1, kind: KIND, publicIdempotencyKey: input.idempotencyKey, intentDigest: identity, proof: { preflight: plan, typeWarnings: format.warnings } } });
    return this.receipt(row);
  }
  async apply(ref: string, key: string, completionMode: SettlementCompletionMode = "deferred") {
    // Before the apply, never after it: a publication this apply leaves unconfirmed stays prepared until its status.
    if (this.headlessPlanner) await reconcileServerCreations("obsidian_note_create_apply");
    const receipt = await this.applyCreation(ref, key);
    // Headless publication settles before it answers: its postflight is never pending, so verified has nothing to wait for.
    return completionMode === "verified" ? this.awaitSettlementWithinWindow(ref, receipt) : receipt;
  }
  /** A blocking caller gets the same durable proof as status, never more: it waits for the sealed
   * observation window, then observes once. A settlement still pending at that bound stays in its
   * pending receipt with postflight.checkAfter for a later status; nothing is retried or certified early. */
  private async awaitSettlementWithinWindow(ref: string, receipt: ReturnType<NoteCreateOperationAdapter["receipt"]>) {
    const checkAfter = receipt.postflight.status === "pending" ? receipt.postflight.checkAfter : undefined;
    if (checkAfter === undefined) return receipt;
    const deadline = Date.parse(checkAfter);
    const maxWindow = observationDelay(this.sealed(this.require(ref)));
    let budget = Math.min(Math.max(0, deadline - this.now()), maxWindow) + VERIFIED_WAIT_TOLERANCE_MS;
    for (let remaining = deadline - this.now(); remaining > 0 && budget > 0; remaining = deadline - this.now()) {
      const wait = Math.min(remaining, budget);
      budget -= wait;
      await this.sleep(wait);
    }
    return this.status(ref);
  }
  private async applyCreation(ref: string, key: string) {
    let row = this.require(ref, key);
    if (row.headlessMarkdown || this.headlessPlanner) {
      if (!this.headlessPlanner || row.headlessMarkdown?.family !== "note-create" || !headlessMarkdownPublishable(row.headlessMarkdown)) unavailable();
      if (row.status === "planned") {
        // The sealed content holds the dates the engine prepared from the date
        // policy; the seal refuses those keys from the caller. Every other key,
        // protected ones included, is checked here.
        const engine = new Set((await this.headlessPlanner.engineDateKeys()).map(normalizeDateKey));
        this.authorize("apply", row.path, row.nextContent,
          noteCreateFrontmatterKeys(row.nextContent).filter(name => !engine.has(normalizeDateKey(name))));
      }
      row = await applyHeadlessNoteCreate(this.journal, this.headlessPlanner, row);
      return this.receipt(row, row.status === "committed" ? "verified" : "unverified");
    }
    if (row.status !== "planned") return this.status(ref);
    const admitted = this.sealed(row), restore = this.restoring(row);
    this.authorize("apply", row.path, row.nextContent, restore && []);
    if (!admitted.vaultBindingFingerprint) bad("create_preflight_identity_mismatch");
    try {
      if (await this.vaultBindingForCreate(admitted.bindingFingerprint) !== admitted.vaultBindingFingerprint) bad("create_preflight_identity_mismatch");
    } catch (error) {
      // Another caller may have taken the plan during that read.
      if (this.require(ref).status !== "planned") return this.status(ref);
      throw error;
    }
    const format = restore ? undefined : await inspectNativeFrontmatter(this.backend, row.nextContent, admitted.vaultBindingFingerprint);
    if (format?.normalized) throw new McpError(BaseErrorCode.CONFLICT, "The sealed note no longer matches the native frontmatter format.", { reasonCode: "frontmatter_format_changed" });
    try { row = this.journal.transition(row.operationId, ["planned"], "applying"); }
    catch (error) { if (error instanceof ObsidianNoteReplaceConcurrencyError) return this.status(ref); throw error; }
    const attempt = row.executionOwner!.attemptId;
    let dispatched = false;
    try {
      const plan = this.sealed(row);
      this.authorize("apply", row.path, row.nextContent, restore && []);
      const refused = await this.undo?.before(row, { kind: "create", changeRef: NOTE_CREATE_PREFIX + row.operationId, tool: "obsidian_note_create",
        afterText: row.nextContent }, []);
      if (refused) return this.receipt(this.journal.transition(row.operationId, ["applying"], refused.outcome, refused.reason, attempt));
      // Durable effect-fence token before the request exists; a stale owner stops here.
      const fenceEpoch = effectFenceEpoch(await this.backend.status());
      row = this.journal.recordEffectAttempt(row.operationId, attempt, fenceEpoch);
      dispatched = true;
      const result = Result.parse(await this.backend.create({ contractVersion: 1, operationId: row.operationId, path: row.path,
        content: row.nextContent, contentSha256: row.afterSha256, bindingFingerprint: row.bindingFingerprint, policyDigest: plan.policyDigest,
        ...(restore ? { restore: true as const } : {}),
        ...(fenceEpoch ? { fence: { contractVersion: 1 as const, epoch: fenceEpoch, attemptId: attempt } } : {}) }));
      if (result.operationId !== row.operationId || result.path !== row.path || result.bindingFingerprint !== row.bindingFingerprint ||
          result.contentSha256 !== row.afterSha256 || result.policyDigest !== plan.policyDigest) bad("create_result_identity_mismatch");
      if (result.outcome !== "created") {
        row = this.journal.transition(row.operationId, ["applying"], result.outcome, "create_not_acknowledged", attempt);
      } else if (restore) {
        // The Bridge read its own exact bytes back before answering. A date plugin may already have changed them since.
        row = this.journal.commitAfterVerifiedProof(row.operationId, ["applying"], { kind: "note-create-observed-state", digest: result.contentSha256,
          details: { match: "exact", authorAttribution: "not_proven", observedAt: new Date(this.now()).toISOString() } });
        return this.receipt(row, "verified");
      }
    } catch {
      try { row = this.journal.transition(row.operationId, ["applying"], dispatched ? "outcome_unknown" : "rejected", "create_dispatch_unverified", attempt); }
      catch (error) { if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error; }
    }
    const receipt = await this.status(ref);
    // The exclusive create returned and only its date settlement is awaited. Without this mark the row still
    // looks owned by this process, and closing or restarting it would report the creation as interrupted.
    if (receipt.postflight.status === "pending" && receipt.phase === "applying") {
      try { this.journal.deferSettlement(row.operationId, attempt, { kind: "postflight", recoveredFromUnknown: false }); }
      catch (error) { if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error; }
    }
    return receipt;
  }
  async status(ref: string) {
    return (await this.observe(ref)).receipt;
  }

  /** `conclusive`: the note, or its absence, was read after the sealed delay. Reading again would teach nothing more. */
  async observe(ref: string) {
    let row = this.require(ref), conclusive = false;
    if (row.headlessMarkdown && this.headlessPlanner) {
      row = await reconcileHeadlessNoteCreate(this.journal, this.headlessPlanner, row);
      return { receipt: this.receipt(row, row.status === "committed" ? "verified" : "unverified"), conclusive };
    }
    if (!["applying", "outcome_unknown", "committed"].includes(row.status)) return { receipt: this.receipt(row), conclusive };
    const plan = this.sealed(row), delay = observationDelay(plan), inspectStartedAt = this.now();
    const hadObservationWindow = row.settlementObservationStartedAtEpochMs !== undefined;
    // Before checkAfter, return durable metadata without rereading or certifying pre-deadline bytes.
    if (row.status !== "committed" && delay > 0 && hadObservationWindow &&
        inspectStartedAt < row.settlementObservationStartedAtEpochMs! + delay) {
      return { receipt: this.receipt(row, "pending"), conclusive };
    }
    let postflight: CreatePostflightStatus = "unverified";
    try {
      const observation = Inspection.parse(await this.backend.inspect(row.path));
      // The current automatic-date policy is an apply-time fence, not a
      // reconciliation identity. A lost response can be observed after the
      // plugin is disabled/reconfigured or the local UTC offset changes.
      // Reconcile only against the sealed plan policy and the observed bytes.
      if (observation.path !== row.path || observation.bindingFingerprint !== row.bindingFingerprint ||
          (observation.exists && (observation.content === undefined || noteCreateHash(observation.content) !== observation.sha256))) bad("create_observation_invalid");
      if (row.status === "committed") {
        postflight = observation.exists && observation.sha256 === row.effectProof?.digest ? "verified" : "unverified";
      } else if (observation.exists) {
        const start = row.executionStartedAtEpochMs;
        if (start === undefined) { conclusive = true; bad("create_execution_timestamp_missing"); }
        if (row.settlementObservationStartedAtEpochMs === undefined) {
          row = this.journal.beginModifiedTimeSettlementObservation(row.operationId,
            ["applying", "outcome_unknown"], row.executionOwner?.attemptId);
        }
        const settled = delay === 0 || (hadObservationWindow && inspectStartedAt - row.settlementObservationStartedAtEpochMs! >= delay);
        conclusive = settled;
        const restore = this.restoring(row);
        const match = !settled ? undefined
          : restore && restore.undatedSha256.split(" ").includes(noteCreateHash(withoutDates(observation.content!, restore.dateKeys)))
            ? { kind: "date-settled" as const, sha256: observation.sha256! }
            : observeCreateContent(row.nextContent, observation.content!, plan.policy, start, this.now());
        if (match) {
          row = this.journal.commitAfterVerifiedProof(row.operationId, ["applying", "outcome_unknown"], {
            kind: "note-create-observed-state", digest: match.sha256,
            details: { match: match.kind, authorAttribution: "not_proven", observedAt: new Date(this.now()).toISOString() },
          });
          postflight = "verified";
        } else if (!settled) postflight = "pending";
        else if (row.status === "applying") {
          // A settled mismatch cannot prove creation, but must not leave the
          // attempt applying forever. Keep status-only reconciliation possible.
          row = this.journal.transition(row.operationId, ["applying"], "outcome_unknown",
            "create_postflight_unverified", row.executionOwner?.attemptId);
        }
      } else {
        // After a lost reply the note may still appear until the delay has passed.
        const from = row.settlementObservationStartedAtEpochMs ?? row.executionStartedAtEpochMs;
        conclusive = from === undefined || inspectStartedAt >= from + delay;
        if (row.status === "applying" && row.settlementDeferred) {
          // The created note was observed, then disappeared before it settled: nothing left can prove it.
          row = this.journal.transition(row.operationId, ["applying"], "outcome_unknown",
            "create_postflight_note_absent", row.executionOwner?.attemptId);
        }
      }
    } catch { row = this.require(ref); }
    return { receipt: this.receipt(row, postflight), conclusive };
  }
  private receipt(row: ObsidianNoteReplacePlan, postflight: CreatePostflightStatus = "unverified") {
    const plan = this.sealed(row);
    // Same contract as the other governed writes: a pending settlement names when status can decide it.
    const checkAt = postflight === "pending" && row.settlementObservationStartedAtEpochMs !== undefined
      ? row.settlementObservationStartedAtEpochMs + observationDelay(plan) : undefined;
    const refusal = headlessNoteCreateRefusal(row) ?? undoCaptureRefusal(row).refusal;
    const applyAllowed = row.status === "planned" && (!row.headlessMarkdown
      || (headlessMarkdownPublishable(row.headlessMarkdown) && !isReadOnlyFile(row.path)));
    return { contractVersion: 1, operationKind: KIND, operationId: row.operationId, planRef: NOTE_CREATE_PREFIX + row.operationId,
      planDigest: row.requestDigest, path: row.path, phase: row.status === "planned" ? "planned" : row.status === "applying" ? "applying" : "terminal",
      outcome: ["planned", "applying"].includes(row.status) ? null : row.status,
      beforeProof: { kind: "observed-path-absence", digest: row.beforeSha256 },
      expectedContentSha256: row.afterSha256, effectProof: row.effectProof ?? null,
      postflight: {
        ...(checkAt !== undefined ? { reason: "modified_time_settlement" as const, checkAfter: new Date(checkAt).toISOString() } : {}),
        status: postflight,
      },
      automaticDateFields: plan.policy.fields.map(field => ({ propertyName: field.propertyName, role: field.role })),
      typeWarnings: row.projection?.proof.typeWarnings ?? [],
      applyAllowed, recoveryAllowed: false,
      ...(refusal ? { refusal } : {}),
      ...(row.headlessMarkdown?.undatedSha256 ? { dateRewrite: receiptDateRewrite(row) } : {}),
      nextAction: row.status === "planned" ? applyAllowed ? "apply" : "none"
        : ["applying", "outcome_unknown"].includes(row.status) ? "status" : "none",
      indexing: "not_certified", authorAttribution: "not_proven", admittedAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }
}
