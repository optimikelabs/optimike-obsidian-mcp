import { lstatSync } from "node:fs";
import path from "node:path";
import { createFilesystemWriteAuthority, defaultFilesystemAuthorityStateDirectory, filesystemJournalPath } from "../../../services/operations/headlessWriteAuthority.js";
import { HeadlessMarkdownPlanner } from "../../../services/operations/headlessMarkdownPlanner.js";
import { configuredHeadlessMarkdownPlans, configuredHeadlessMarkdownPublications, headlessMarkdownPolicy, isHeadlessReplacement, publishedHeadlessReplacements, type HeadlessMarkdownFamily, type HeadlessReplacementFamily } from "../../../services/operations/headlessMarkdownPlanPolicy.js";
import { measureGovernedPhase } from "../../../services/governedResponse.js";
import { headlessSyncBlocked, headlessSyncRunning } from "../../../services/operations/headlessNoteReplaceApply.js";
import { REPLACEMENT_TOOLS, reconcileServerCreations } from "../../../services/operations/publicationJournalTrial.js";
import { AssetImportOperationAdapter } from "../../../services/assets/assetImportOperation.js";
import { runAssetJob } from "../../../services/assets/workerClient.js";
import type { AssetInspection } from "../../../services/assets/assetImportContract.js";
import {
  ImageProcessingError,
  probeImageProcessingDependencies,
} from "../../../services/assets/imageProcessing.js";
import {
  AssetFileError,
  WindowsAssetFiles,
  type AssetFileReason,
} from "../../../services/assets/windowsAssetFiles.js";
import {
  NoteCreateOperationAdapter,
  type NoteCreateBackend,
} from "../../../services/operations/noteCreateOperationAdapter.js";
import { RestNoteCreateBackend } from "../../../services/operations/restNoteCreateBackend.js";
import { RestVaultFileCreateBackend } from "../../../services/operations/restVaultFileCreateBackend.js";
import { VaultFileCreateOperationAdapter, type VaultFileCreateBackend } from "../../../services/operations/vaultFileCreateOperationAdapter.js";
import { VAULT_FILE_CREATE_PROFILES } from "../../../services/vaultFileCreateContract.js";
import {
  NativeNoteMoveOperationAdapter,
  type NativeNoteMoveBackend,
} from "../../../services/operations/nativeNoteMoveOperationAdapter.js";
import { RestNativeNoteMoveBackend } from "../../../services/operations/restNativeNoteMoveBackend.js";
import { NoteDeleteOperationAdapter, type NoteDeleteBackend } from "../../../services/operations/noteDeleteOperationAdapter.js";
import { NOTE_DELETE_PREFIX } from "../../../services/noteDeleteContract.js";
import { RestNoteDeleteBackend } from "../../../services/operations/restNoteDeleteBackend.js";
import type { SettlementCompletionMode } from "../../../services/operations/obsidianNoteReplaceOperationAdapter.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { load } from "js-yaml";
import { operationDigest } from "../../../services/operations/contract.js";
import { compileFrontmatterPatch, nativeFrontmatterPatchKeys, type FrontmatterPatchOperation } from "../../../services/frontmatterPatchCompiler.js";
import { DatePreparationPlanFailure, frontmatterEnvelope, frontmatterLoss, frontmatterValuesChange, inspectNativeFrontmatter, pluginWrittenForms, withFrontmatter } from "../../../services/obsidianFrontmatterFormat.js";
import { DatePreparationFileStatSchema, dateMatchesFileTime, type DatePreparationCheck } from "../../../services/datePreparationProvenance.js";
import { requestTaskToggle } from "../../../services/taskToggleBackend.js";
import { assertVisibleVaultWritePath } from "../../../services/hiddenVaultPath.js";
import { z } from "zod/v3";
import { config } from "../../../config/index.js";
import { requireNoteBomBridgeVersion } from "../../../services/atomicBridgeVersion.js";
import { validateObsidianMarkdown } from "../../../services/obsidianFormatService.js";
import type { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import {
  type AtomicWriteBackend,
  atomicWriteFileStatProvenance,
  effectFenceEpoch,
  markAtomicWritePreDispatchError,
  effectiveAtomicWriteDateProtection,
  effectiveAtomicWriteProtectedFrontmatterKeys,
  ObsidianNoteReplaceOperationAdapter,
  type ObsidianNoteReplacePlanInput,
} from "../../../services/operations/obsidianNoteReplaceOperationAdapter.js";
import {
  ObsidianNoteReplaceJournal,
  type ObsidianNoteReplacePlan,
  type PendingOperationRowsInput,
  type PendingOperationRowsPage,
  startExecutionLeaseHeartbeat,
} from "../../../services/operations/obsidianNoteReplaceJournal.js";
import { writeSwitchRefusal } from "../../../services/writeSwitchRefusals.js";
import { RestAtomicWriteBackend } from "../../../services/operations/restAtomicWriteBackend.js";
import {
  AdministrativeClosureService,
  type AdministrativeClosureReasonCode,
  type ClosureItemResult,
  type ClosureKindProfile,
  createdFileObservation,
} from "../../../services/operations/administrativeClosure.js";
import { UnsettledOperationObserver } from "../../../services/operations/unsettledOperationObserver.js";
import { deniedFolders } from "../../../services/deniedFolders.js";
import { NOTE_CREATE_PREFIX } from "../../../services/noteCreateContract.js";
import { NATIVE_MOVE_PREFIX, isCanvasPath, verifyNativeMovePreflight } from "../../../services/nativeNoteMoveContract.js";
import type { EffectFenceResolveRequest } from "../../../services/obsidianRestAPI/types.js";
import type { OperationReceipt } from "../../../services/operations/contract.js";
import { CONTENT_CHANGED, UndoCapture, undoFileOf, UndoRecorder } from "../../../services/operations/undoRecorder.js";
import { sealsText, textSha256 } from "../../../services/operations/undoStore.js";
import { resolveLinksThroughBridge, type UndoEngine, type UndoReceipt } from "../../../services/operations/undoEngine.js";
import { NoteMoveBatch } from "../../../services/operations/noteMoveBatch.js";
import { UndoRunner } from "../../../services/operations/undoRunner.js";
import { UndoService } from "../../../services/operations/undoService.js";
import { nativeMoveBridgeRefusal } from "../../../services/nativeNoteMoveRefusals.js";
import { verifyNoteDeletePreflight } from "../../../services/noteDeleteContract.js";
import {
  assertWriteAllowed,
  type WriteOperation,
} from "../../../services/writePolicy.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import { logger, requestContextService } from "../../../utils/index.js";

const PLAN_REF_PREFIX = "obsidian-note-replace:v1:";
export const PROJECTED_IDEMPOTENCY_KEY_PREFIX = "optimike:projection:v1:";

type CallContext =
  | {
      kind: "plan";
      path: string;
      nextContent: string;
      requireNativeFormat?: boolean;
      callerExpectedBeforeSha256?: string;
      atomicWriteStatus?: unknown;
      /** The text is a kept one, not a caller's: see `RESTORE_KEY_PREFIX`. */
      restoring?: boolean;
    }
  | { kind: "apply" | "recover"; path: string; requireNativeFormat?: boolean; pluginFrontmatter?: string; atomicWriteStatus?: unknown; plan: ObsidianNoteReplacePlan };

/** Keys of the plans that give a kept text back. Callers cannot use this namespace. */
const RESTORE_KEY_PREFIX = `${PROJECTED_IDEMPOTENCY_KEY_PREFIX}undo:`;

/** Public tool family and reference of the plans of this journal, by projection. */
const CHANGE_FAMILIES: Readonly<Record<string, readonly [tool: string, prefix: string]>> = {
  "obsidian.note.replace": ["obsidian_note_replace", PLAN_REF_PREFIX],
  "obsidian.frontmatter.patch": ["obsidian_frontmatter_patch", "obsidian-frontmatter-patch:v1:"],
  "obsidian.text.patch": ["obsidian_text_patch", "obsidian-text-patch:v1:"],
  "obsidian.base.rows.patch": ["bases_rows_patch", "obsidian-base-rows-patch:v1:"],
};

type FrontmatterRecord = Record<string, unknown>;

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

type PlanningRead = Awaited<ReturnType<AtomicWriteBackend["read"]>>;

const EARLIER_PREPARATION_RELEASED =
  "Une préparation des dates précédente n'avait pas pu être vérifiée ; son verrou vient d'être levé. Elle a pu ajouter des dates ou réécrire l'en-tête : ce plan part de la note telle qu'elle est maintenant. Dites-le à la personne.";

function verifyPlanningRead(path: string, source: PlanningRead): void {
  if (source.path !== path ||
      source.sha256 !== createHash("sha256").update(source.content, "utf8").digest("hex") ||
      source.size !== Buffer.byteLength(source.content, "utf8")) {
    throw new McpError(BaseErrorCode.CONFLICT, "The planning read could not be verified.", { reason: "note_source_proof_invalid" });
  }
}

function assertCallerBase(expected: string, observed: string): void {
  if (observed !== expected) {
    throw new McpError(BaseErrorCode.CONFLICT, "The note changed since the caller read it.", {
      reasonCode: "note_replace_base_changed",
      observedSha256: observed,
      mutationMayHaveApplied: false,
    });
  }
}

function assertSupportedMarkdownEnvelope(
  content: string,
  phase: "plan" | "effect",
  { allowBom = false } = {},
): void {
  const reason = !allowBom && content.startsWith("\uFEFF")
    ? "markdown_bom_unsupported"
    : /\r(?!\n)/u.test(content)
      ? "markdown_line_ending_unsupported"
      : undefined;
  if (!reason) return;

  throw new McpError(
    phase === "plan" ? BaseErrorCode.VALIDATION_ERROR : BaseErrorCode.FORBIDDEN,
    "The sealed note uses an unsupported Markdown encoding or line ending.",
    { reason },
  );
}

function parseFrontmatter(content: string): FrontmatterRecord {
  const lines = content.split("\n");
  const line = (index: number): string =>
    (lines[index] ?? "").endsWith("\r")
      ? (lines[index] ?? "").slice(0, -1)
      : (lines[index] ?? "");
  if (line(0).replace(/^\uFEFF/u, "") !== "---") return {};

  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (line(index) === "---") {
      end = index;
      break;
    }
  }
  if (end < 0) {
    throw new Error("Frontmatter opening delimiter has no closing delimiter.");
  }

  const parsed = load(lines.slice(1, end).join("\n"));
  if (parsed === undefined || parsed === null) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Frontmatter must be a YAML object.");
  }
  return parsed as FrontmatterRecord;
}

/** Compare the actual preparation against the native serialization of the
 * original, allowing only the manager's simple date lines and its already
 * reported editor line-ending conversion. */
function preparationNonDateBytes(content: string, dateKeys: readonly string[], allowLineEndingConversion: boolean): string {
  const envelope = frontmatterEnvelope(content);
  if (!envelope) return `\0${allowLineEndingConversion ? content.replace(/\r\n/g, "\n") : content}`;
  const body = content.slice(envelope.end + 3).replace(/^\r?\n/u, "");
  const names = new Set(dateKeys.map(normalizeKey));
  const kept: string[] = [];
  for (const line of envelope.yaml.split("\n")) {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    const key = /^([^\s:#][^:]*):(?:\s*(.*))?$/u.exec(clean);
    if (key && names.has(normalizeKey(key[1]))) {
      const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(key[2] ?? "");
      const parts = match?.slice(1).map(part => Number(part ?? "0"));
      const candidate = parts && new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]));
      if (!parts || !candidate || candidate.getUTCFullYear() !== parts[0] || candidate.getUTCMonth() !== parts[1] - 1 ||
          candidate.getUTCDate() !== parts[2] || candidate.getUTCHours() !== parts[3] || candidate.getUTCMinutes() !== parts[4] || candidate.getUTCSeconds() !== parts[5])
        throw new McpError(BaseErrorCode.CONFLICT, "The date preparation produced an unsupported date line.", { reason: "date_preparation_unqualified" });
      continue;
    }
    kept.push(line);
  }
  const yaml = kept.join("\n");
  const comparable = `${yaml}\0${body}`;
  return allowLineEndingConversion ? comparable.replace(/\r\n/g, "\n") : comparable;
}

function preparationDelimiters(content: string, allowLineEndingConversion: boolean): string | undefined {
  const envelope = frontmatterEnvelope(content);
  if (!envelope) return undefined;
  const opening = content.slice(0, envelope.start);
  const ending = /^(---(?:\r?\n|$))/u.exec(content.slice(envelope.end))?.[1] ?? "";
  const result = opening + "\0" + ending;
  return allowLineEndingConversion ? result.replace(/\r\n/g, "\n") : result;
}

function preparationDateValue(content: string, name: string): string | undefined {
  const yaml = frontmatterEnvelope(content)?.yaml ?? "";
  const values = yaml.split(/\r?\n/u).flatMap(line => {
    const match = /^([^\s:#][^:]*):(?:\s*(.*))?$/u.exec(line);
    return match && normalizeKey(match[1]) === normalizeKey(name) ? [match[2] ?? ""] : [];
  });
  if (values.length > 1) throw new Error("duplicate_date");
  return values[0];
}

function preparationDateInWindow(value: string, start: number, end: number, offsetMinutes: number): boolean {
  const local = (ms: number) => new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, 19);
  const length = value.length === 16 ? 16 : 19;
  return value.length === length && value >= local(start).slice(0, length) && value <= local(end).slice(0, length);
}

/** A failed verification of an executed date preparation, by closed sub-cause. */
class PreparationCheckFailure extends Error {
  constructor(readonly check: DatePreparationCheck) { super(check); }
}

function entriesForKey(
  frontmatter: FrontmatterRecord,
  normalizedKey: string,
): Array<{ key: string; value: unknown }> {
  return Object.entries(frontmatter)
    .filter(([key]) => normalizeKey(key) === normalizedKey)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ key, value }));
}

function changedProtectedKeys(
  currentContent: string,
  nextContent: string,
  effectiveProtectedKeys: readonly string[] = config.mcpProtectedFrontmatterKeys,
): string[] {
  const protectedKeys = [
    ...new Set(effectiveProtectedKeys.map(normalizeKey)),
  ].filter(Boolean);
  if (protectedKeys.length === 0) return [];

  const current = parseFrontmatter(currentContent);
  const next = parseFrontmatter(nextContent);
  return protectedKeys.filter(
    (key) =>
      !isDeepStrictEqual(entriesForKey(current, key), entriesForKey(next, key)),
  );
}

function policyOperation(kind: "plan" | "apply" | "recover"): WriteOperation {
  if (kind === "plan") return "obsidian_note_replace_plan";
  if (kind === "recover") return "obsidian_note_replace_recover";
  return "obsidian_note_replace_apply";
}

function assertCurrentWritePolicy(
  kind: "plan" | "apply" | "recover",
  path: string,
  nextContent: string,
): void {
  assertWriteAllowed({
    operation: policyOperation(kind),
    action: kind,
    target: path,
    targetType: "filePath",
    contentLength: nextContent.length,
  });
}

type DateProtection = ReturnType<typeof effectiveAtomicWriteDateProtection>;

function assertDateIntegrationsSupported({ unsupportedIntegrations }: DateProtection): void {
  if (unsupportedIntegrations.length === 0) return;
  const summaries = unsupportedIntegrations.map(
    ({ pluginId, activeRoles }) => `${pluginId} (${activeRoles.join(", ")})`,
  );
  throw new McpError(
    BaseErrorCode.FORBIDDEN,
    `Atomic note replacement cannot safely represent active date-property settings for: ${summaries.join("; ")}`,
    {
      reason: "unsupported_date_property_configuration",
      unsupportedDatePluginConfigurations: unsupportedIntegrations,
    },
  );
}

function assertModifiedDatesSupported({ unsupportedModifiedPropertyNames }: DateProtection): void {
  if (unsupportedModifiedPropertyNames.length === 0) return;
  throw new McpError(
    BaseErrorCode.FORBIDDEN,
    `Atomic note replacement cannot safely settle the active modified-time configuration for: ${unsupportedModifiedPropertyNames.join(", ")}`,
    {
      reason: "unsupported_date_property_configuration",
      unsupportedModifiedProperties: unsupportedModifiedPropertyNames,
    },
  );
}

function validateReplacement(
  currentContent: string,
  nextContent: string,
  phase: "plan" | "effect",
  effectiveProtectedKeys: readonly string[] = config.mcpProtectedFrontmatterKeys,
  dateProtection: DateProtection = {
    createdPropertyNames: [],
    unsupportedModifiedPropertyNames: [],
    unsupportedIntegrations: [],
  },
  // Both notes as Obsidian reads them, when the Bridge can tell: the spelling of a value is not a change.
  asRead: { current: string; next: string } = { current: currentContent, next: nextContent },
): void {
  // Frontmatter and settlement comparisons are line-structural. Reject inputs
  // that those parsers cannot interpret unambiguously before any policy or CAS
  // decision, even when the configured protected-key set happens to be empty.
  assertSupportedMarkdownEnvelope(currentContent, phase, { allowBom: true });
  assertSupportedMarkdownEnvelope(nextContent, phase, { allowBom: currentContent.startsWith("\uFEFF") });

  let validation: ReturnType<typeof validateObsidianMarkdown>;
  try {
    validation = validateObsidianMarkdown(nextContent.replace(/^\uFEFF/u, ""));
  } catch {
    throw new McpError(
      phase === "plan"
        ? BaseErrorCode.VALIDATION_ERROR
        : BaseErrorCode.FORBIDDEN,
      "The sealed next content is not valid conservative Obsidian Markdown.",
      { reason: "markdown_validation_failed" },
    );
  }
  if (!validation.ok) {
    throw new McpError(
      phase === "plan"
        ? BaseErrorCode.VALIDATION_ERROR
        : BaseErrorCode.FORBIDDEN,
      "The sealed next content is not valid conservative Obsidian Markdown.",
      {
        validationErrors: validation.errors.map(({ code, path }) => ({
          code,
          path,
        })),
      },
    );
  }

  let changed: string[];
  try {
    assertDateIntegrationsSupported(dateProtection);
    const currentFrontmatter = parseFrontmatter(asRead.current);
    const missingCreated = dateProtection.createdPropertyNames.filter(
      (key) =>
        entriesForKey(currentFrontmatter, normalizeKey(key)).length !== 1,
    );
    if (missingCreated.length > 0) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "Cette note n'a pas encore de date de création. Ouvrez-la dans Obsidian et enregistrez-la une fois, puis réessayez.",
        {
          reasonCode: "atomic_write_creation_property_missing",
          missingCreatedProperties: missingCreated,
        },
      );
    }
    assertModifiedDatesSupported(dateProtection);
    changed = changedProtectedKeys(
      asRead.current,
      asRead.next,
      effectiveProtectedKeys,
    );
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(
      phase === "plan"
        ? BaseErrorCode.VALIDATION_ERROR
        : BaseErrorCode.FORBIDDEN,
      "Protected frontmatter cannot be compared safely because the YAML structure is invalid.",
      {
        reason:
          error instanceof Error
            ? "frontmatter_parse_failed"
            : "frontmatter_parse_failed_unknown",
      },
    );
  }
  if (changed.length > 0) {
    throw new McpError(
      BaseErrorCode.FORBIDDEN,
      `Atomic note replacement cannot modify protected frontmatter keys: ${changed.join(", ")}`,
      { reasonCode: "write_protected_frontmatter_key", protectedKeys: changed },
    );
  }
}

class GovernedAtomicWriteBackend implements AtomicWriteBackend {
  private readonly callContext = new AsyncLocalStorage<CallContext>();
  private readonly preparationFences = new WeakMap<object, { key: string; attempt: string }>();

  constructor(private readonly delegate: AtomicWriteBackend, private readonly journal: ObsidianNoteReplaceJournal,
    private readonly recorder?: UndoRecorder) {}

  /** Date properties a plugin rewrites by itself, as the Bridge reports them now. */
  static dateKeys(status: Awaited<ReturnType<AtomicWriteBackend["status"]>>): string[] {
    return [...new Set((status.protection?.frontmatterDateProperties.integrations ?? []).flatMap((item) =>
      [item.createdPropertyName, item.modifiedPropertyName, item.viewedPropertyName].filter((key): key is string => !!key)))];
  }

  /** The last step before the effect: the text just read and checked is the text about to be replaced. */
  private keepPreviousText(plan: ObsidianNoteReplacePlan, current: PlanningRead, status: unknown): void {
    if (!this.recorder?.enabled) return;
    if (textSha256(current.content) !== plan.beforeSha256)
      throw new McpError(BaseErrorCode.CONFLICT, "The note changed after the sealed plan was admitted.", { reasonCode: CONTENT_CHANGED });
    const [tool, prefix] = CHANGE_FAMILIES[plan.projection?.kind ?? "obsidian.note.replace"] ?? CHANGE_FAMILIES["obsidian.note.replace"];
    this.recorder.prepare({ operationId: plan.operationId, changeRef: prefix + plan.operationId, kind: "edit", tool, path: plan.path,
      bindingFingerprint: plan.bindingFingerprint, afterText: plan.nextContent,
      ...(plan.pluginFrontmatter === undefined ? {} : { rewrittenTexts: pluginWrittenForms(plan.nextContent, plan.pluginFrontmatter) }),
      dateKeys: current.dateManagement?.managed === false ? [] : GovernedAtomicWriteBackend.dateKeys(status as never),
    }, [{ path: plan.path, text: current.content, role: "self" }]);
  }

  get headlessPlanner() { return this.delegate instanceof HeadlessMarkdownPlanner ? this.delegate : undefined; }

  withContext<T>(
    context: CallContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.callContext.run(context, operation);
  }

  async status() {
    let status = await measureGovernedPhase("bridgeStatus", () => this.delegate.status());
    const context = this.callContext.getStore();
    if (context && !this.headlessPlanner) {
      if (context.requireNativeFormat) requireNoteBomBridgeVersion(status);
      const scope = await this.delegate.read({ contractVersion: 1, path: context.path });
      if (scope.dateManagement?.managed === false) status = { ...status, protection: undefined, settlement: undefined };
    }
    if (context) context.atomicWriteStatus = status;
    return status;
  }

  resolveEffectFence(payload: EffectFenceResolveRequest) {
    if (!this.delegate.resolveEffectFence) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The Atomic Write Bridge effect fence is unavailable.", { reasonCode: "closure_fence_capability_missing" });
    }
    return this.delegate.resolveEffectFence(payload);
  }

  inspectFrontmatterFormat(yaml: string) {
    if (!this.delegate.inspectFrontmatterFormat) throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Native frontmatter format inspection is unavailable.", { reasonCode: "frontmatter_format_capability_missing" });
    return this.delegate.inspectFrontmatterFormat(yaml);
  }

  toggleTask(payload: Parameters<NonNullable<AtomicWriteBackend["toggleTask"]>>[0]) {
    return requestTaskToggle(this.delegate, payload);
  }

  async read(payload: Parameters<AtomicWriteBackend["read"]>[0]) {
    const result = await measureGovernedPhase("noteRead", () => this.delegate.read(payload));
    const context = this.callContext.getStore();
    if (context?.kind === "plan") {
      if (context.path !== payload.path) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "The planning read target differs from the requested note target.",
        );
      }
      assertCurrentWritePolicy("plan", payload.path, context.nextContent);
      if (context.callerExpectedBeforeSha256 !== undefined) {
        verifyPlanningRead(payload.path, result);
        assertCallerBase(context.callerExpectedBeforeSha256, result.sha256);
      }
      if (!context.atomicWriteStatus) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Atomic-write status was not sealed before validating protected frontmatter.",
          { reason: "atomic_write_status_not_sealed" },
        );
      }
      if (context.restoring) return result;
      const asRead = context.requireNativeFormat ? await this.asObsidianReads(result.content, context.nextContent, result.bindingFingerprint) : undefined;
      validateReplacement(
        result.content,
        context.nextContent,
        "plan",
        effectiveAtomicWriteProtectedFrontmatterKeys(
          context.atomicWriteStatus,
          config.mcpProtectedFrontmatterKeys,
        ),
        result.dateManagement?.managed === false ? undefined : effectiveAtomicWriteDateProtection(context.atomicWriteStatus),
        asRead,
      );
    }
    return result;
  }

  private async asObsidianReads(current: string, next: string, bindingFingerprint: string) {
    return { current: (await inspectNativeFrontmatter(this.delegate, current, bindingFingerprint)).content,
      next: (await inspectNativeFrontmatter(this.delegate, next, bindingFingerprint)).content };
  }

  async prepareForPlan(path: string, {
    expectedSource,
    requireNativeFormat = false,
    callerExpectedBeforeSha256,
    allowBomSource = false,
  }: {
    expectedSource?: { sha256: string; bindingFingerprint: string };
    requireNativeFormat?: boolean;
    callerExpectedBeforeSha256?: string;
    allowBomSource?: boolean;
  } = {}) {
    const status = await this.delegate.status();
    if (requireNativeFormat) requireNoteBomBridgeVersion(status);
    const observed = await this.delegate.read({ contractVersion: 1, path });
    verifyPlanningRead(path, observed);
    let source: Omit<PlanningRead, "datePreparation"> & { datePreparation?: OperationReceipt["datePreparation"] } = observed;
    if (!allowBomSource && source.content.startsWith("\uFEFF")) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Governed Base row patches do not support BOM-bearing notes.", {
        reasonCode: "markdown_bom_base_projection_unsupported",
      });
    }
    const strictBase = callerExpectedBeforeSha256 !== undefined;
    if (strictBase) assertCallerBase(callerExpectedBeforeSha256, source.sha256);
    if (this.headlessPlanner) {
      if (expectedSource && (source.sha256 !== expectedSource.sha256 || source.bindingFingerprint !== expectedSource.bindingFingerprint))
        throw new McpError(BaseErrorCode.CONFLICT, "The note changed before headless planning.");
      return source;
    }
    const fenceKey = operationDigest({ domain: "obsidian-date-preparation-v1", path, bindingFingerprint: source.bindingFingerprint });
    const unverified = (check?: DatePreparationCheck) => new McpError(BaseErrorCode.CONFLICT,
      "La préparation des dates a pu modifier ou normaliser la note. Relisez-la ; un plan lancé après une minute de calme lève le verrou.",
      { reasonCode: "date_preparation_unverified", mutationMayHaveApplied: true, ...(check ? { preparationCheck: check } : {}) });
    // Strict planning leaves any existing preparation fence for owner review.
    // Other callers may revoke and release one whose attempt never reached its effect point,
    // or one that can no longer act. The latter uses the same proof as obsidian_operation_close,
    // which the standard and authoring profiles do not offer.
    if (this.journal.hasDatePreparationFence(fenceKey)) {
      if (strictBase) {
        throw new McpError(BaseErrorCode.CONFLICT, "A previous date preparation is still locked.", {
          reasonCode: "note_replace_date_preparation_locked",
          mutationMayHaveApplied: false,
        });
      }
      if (!(await this.releaseUnstartedPreparation(fenceKey, source.bindingFingerprint))) {
        const { result } = await new AdministrativeClosureService(this.journal, this, [])
          .releaseDatePreparationLock(path, { dryRun: false, reasonCode: "automatic_settled" });
        if (result !== "closed") throw unverified();
        // The person may never have seen the refusal that left this lock.
        source = { ...source, datePreparation: { kind: "earlier-preparation-released", message: EARLIER_PREPARATION_RELEASED } };
      }
    }
    if (expectedSource && (source.sha256 !== expectedSource.sha256 || source.bindingFingerprint !== expectedSource.bindingFingerprint))
      throw new McpError(BaseErrorCode.CONFLICT, "The note changed before date preparation.");
    const originalFormat = requireNativeFormat ? await inspectNativeFrontmatter(this.delegate, source.content, source.bindingFingerprint) : undefined;
    if (source.dateManagement?.managed === false) return { ...source, datePreparation: { kind: "outside-date-management" as const, message: ["Note hors gestion des dates.", source.datePreparation?.message].filter(Boolean).join(" ") } };
    const protection = effectiveAtomicWriteDateProtection(status);
    const datePlugins = status.protection?.frontmatterDateProperties;
    const datePluginsKnown = Array.isArray(datePlugins?.integrations) && Array.isArray(datePlugins.unsupportedIntegrations);
    // Without an active date plugin nothing adds a date after the write: none is required, none is prepared.
    if (datePluginsKnown && !datePlugins.integrations.length && !datePlugins.unsupportedIntegrations!.length) return source;
    const created = [...new Set([...protection.createdPropertyNames,
      ...(protection.createdPropertyNames.length || !status.datePreparation?.supported ? [] : config.mcpProtectedFrontmatterKeys.filter(key => /^(création|creation|created)$/iu.test(key)))])];
    const fm = parseFrontmatter(source.content);
    if (!created.some(key => entriesForKey(fm, normalizeKey(key)).length === 0)) return source;
    if (!status.backend.writeEnabled) throw writeSwitchRefusal("note_writes_disabled");
    const bridgeUpgradeRequired = () => new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
      "La note n'a pas encore de date de création et ce Bridge ne fournit pas la preuve nécessaire pour la vérifier. Mettez à jour Atomic Write Bridge (0.9.2 ou plus récent) ; rien n'a été modifié.",
      { reasonCode: "date_preparation_bridge_upgrade_required", mutationMayHaveApplied: false });
    // An unreported date plugin could add its date after the write.
    if (!datePluginsKnown && !protection.createdPropertyNames.length) throw bridgeUpgradeRequired();
    // The plan would be refused anyway: refuse before the date manager touches the note.
    assertDateIntegrationsSupported(protection);
    assertModifiedDatesSupported(protection);
    if (strictBase) {
      throw new McpError(BaseErrorCode.CONFLICT, "The note needs date preparation before strict replacement planning.", {
        reasonCode: "note_replace_date_preparation_required",
        mutationMayHaveApplied: false,
      });
    }
    if (requireNativeFormat && frontmatterEnvelope(originalFormat!.content)?.yaml.trim() === "{}")
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "An empty frontmatter mapping cannot be verified with automatic dates.", { reasonCode: "frontmatter_empty_mapping_date_management" });
    assertCurrentWritePolicy("plan", path, source.content);
    const fail = () => new McpError(BaseErrorCode.VALIDATION_ERROR,
      "Cette note n'a pas encore de date de création. Ouvrez-la dans Obsidian et enregistrez-la une fois, puis réessayez.",
      { reasonCode: "atomic_write_creation_property_missing" });
    // The editor invoked by native dating can silently remove the BOM.
    if (source.content.startsWith("\uFEFF")) throw fail();
    const offset = status.settlement?.modifiedTimeFrontmatter.utcOffsetMinutes;
    if (!this.delegate.prepareDate || protection.unsupportedIntegrations.length || !protection.createdPropertyNames.length ||
        !Number.isInteger(offset) || Math.abs(offset!) > 840) throw fail();
    // An added creation date is accepted only as the exact file creation time
    // observed by the Bridge. Without that proof the result could never be
    // qualified: refuse before any lock, dispatch or effect.
    if (!atomicWriteFileStatProvenance(status)) throw bridgeUpgradeRequired();
    // The proof is the same for every caller. Native inspection, when the
    // caller requires it or the Bridge offers it, only sets the comparison
    // baseline; without it the raw source bytes are the (stricter) baseline.
    const baselineFormat = originalFormat ?? await inspectNativeFrontmatter(this.delegate, source.content, source.bindingFingerprint).catch(() => undefined);
    // The date plugin would write the header again before the caller has agreed to anything: never at the cost of a comment
    // or of the text of a value. Quotes, spacing and list style may change: the plan then says so.
    const preparationLoss = baselineFormat ? frontmatterLoss(source.content, baselineFormat.content) : undefined;
    if (preparationLoss?.removedComments.length)
      throw new McpError(BaseErrorCode.CONFLICT,
        "La note n'a pas encore de date de création, et la faire dater par le plugin de dates supprimerait les commentaires de ses propriétés. Rien n'a été modifié.",
        { reasonCode: "date_preparation_would_remove_comments", mutationMayHaveApplied: false });
    if (baselineFormat?.normalized && frontmatterValuesChange(source.content, baselineFormat.content))
      throw new McpError(BaseErrorCode.CONFLICT,
        "La note n'a pas encore de date de création, et la faire dater par le plugin de dates changerait le texte d'une valeur de ses propriétés. Rien n'a été modifié.",
        { reasonCode: "date_preparation_would_change_values", mutationMayHaveApplied: false });
    let prepared;
    // The lock attempt id is also the Bridge effect-fence token (durable before dispatch).
    const fenceEpoch = effectFenceEpoch(status);
    const attempt = this.journal.acquireDatePreparationFence(fenceKey, fenceEpoch);
    if (!attempt) throw unverified();
    const dispatchedAt = Date.now();
    try {
      prepared = await this.delegate.prepareDate({ contractVersion: 1, path, expectedSha256: source.sha256, bindingFingerprint: source.bindingFingerprint,
        ...(fenceEpoch ? { fence: { contractVersion: 1, epoch: fenceEpoch, attemptId: attempt } } : {}) });
    } catch (error) {
      throw await this.preparationFailure(error, fenceKey, source, fenceEpoch, attempt, unverified, fail);
    }
    if (prepared.datePreparation?.kind !== "date-manager-before-plan") {
      throw await this.preparationFailure(undefined, fenceKey, source, fenceEpoch, attempt, unverified, fail);
    }
    // From here the preparation has acted: every refusal keeps the lock, never replays and names its check.
    const refuse = (check: DatePreparationCheck) => {
      logger.warning("Date preparation could not be verified; the note stays locked until administrative review.",
        requestContextService.createRequestContext({ operation: "governedDatePreparationCheck", preparationCheck: check }));
      return unverified(check);
    };
    // Seal only a fresh read, never the preparation response or the old projection.
    let current;
    try { current = await this.delegate.read({ contractVersion: 1, path }); } catch { throw refuse("fresh_read_mismatch"); }
    if (current.path !== path || current.bindingFingerprint !== source.bindingFingerprint || current.sha256 !== prepared.sha256 ||
        current.sha256 !== createHash("sha256").update(current.content, "utf8").digest("hex") || current.size !== Buffer.byteLength(current.content, "utf8"))
      throw refuse("fresh_read_mismatch");
    try {
      this.verifyPreparation({
        baseline: baselineFormat?.content ?? source.content,
        preparedNormalized: baselineFormat ? (await inspectNativeFrontmatter(this.delegate, current.content, current.bindingFingerprint)).normalized : false,
        current: current.content,
        created,
        dateKeys: (status.protection?.frontmatterDateProperties.integrations ?? []).flatMap(item => [item.createdPropertyName, item.modifiedPropertyName].filter((key): key is string => !!key)),
        lineEndingsNormalized: prepared.datePreparation?.lineEndingsNormalized === true,
        fileStat: prepared.datePreparation?.fileStat,
        window: { dispatchedAt, observedAt: Date.now(), offset: offset! },
      });
    } catch (error) {
      throw refuse(error instanceof PreparationCheckFailure ? error.check
        : error instanceof McpError && (error.details as { reason?: unknown } | undefined)?.reason === "date_preparation_unqualified" ? "format_unqualified"
          : "unclassified");
    }
    const { removedComments: _none, ...rewritten } = preparationLoss ?? { removedComments: [], reformattedProperties: [] };
    const headerLines = (content: string) => frontmatterEnvelope(content)?.yaml.includes("\r\n") ?? false;
    const lineEndings = headerLines(source.content) && !headerLines(current.content) && prepared.datePreparation.lineEndingsNormalized !== true;
    const result = { ...current, ...(prepared.datePreparation?.kind === "date-manager-before-plan" ? { datePreparation: {
      kind: "date-manager-before-plan" as const, message: "Note datée par le gestionnaire de dates avant le plan." + (prepared.datePreparation.lineEndingsNormalized === true
        ? " fins de ligne normalisées par Obsidian pendant la datation." : "") + (source.datePreparation ? ` ${source.datePreparation.message}` : ""),
      ...(prepared.datePreparation.lineEndingsNormalized === true ? { lineEndingsNormalized: true as const } : {}),
      ...(baselineFormat?.normalized || lineEndings ? { frontmatterNormalization: { applied: true as const, reason: "date_preparation" as const, sourceSha256: source.sha256, preparedSha256: current.sha256,
        ...rewritten, ...(lineEndings ? { lineEndings: "LF" as const } : {}) } } : {})
    }} : {}) };
    if (requireNativeFormat) this.preparationFences.set(result, { key: fenceKey, attempt });
    else {
      try { if (!this.journal.releaseVerifiedDatePreparationFence(fenceKey, attempt)) throw unverified(); }
      catch { throw unverified(); }
    }
    return result;
  }

  /**
   * Role-based proof of an executed FDM preparation, common to every caller.
   * Only date lines of the active integrations may change. A creation that was
   * present stays byte-identical; an added creation is exactly the file
   * creation time observed by the Bridge just before the command (no window
   * alternative); an added or changed modification is exactly the observed
   * mtime or falls in the request window, which qualifies its timing only.
   */
  private verifyPreparation(input: {
    baseline: string; preparedNormalized: boolean; current: string; created: readonly string[]; dateKeys: readonly string[];
    lineEndingsNormalized: boolean; fileStat: unknown; window: { dispatchedAt: number; observedAt: number; offset: number };
  }): void {
    const check = (ok: boolean, name: DatePreparationCheck) => { if (!ok) throw new PreparationCheckFailure(name); };
    const createdNames = new Set(input.created.map(normalizeKey));
    const beforeDates = parseFrontmatter(input.baseline);
    const afterDates = parseFrontmatter(input.current);
    for (const key of input.created) {
      const beforeEntries = entriesForKey(beforeDates, normalizeKey(key));
      check(beforeEntries.length === 0 || isDeepStrictEqual(beforeEntries, entriesForKey(afterDates, normalizeKey(key))), "created_drift");
    }
    const dateKeys = [...new Set([...input.dateKeys, ...input.created])];
    const originalDelimiters = preparationDelimiters(input.baseline, input.lineEndingsNormalized);
    // Obsidian writes the lines between the two "---" with LF, even in a CRLF note.
    const baselines = [input.baseline, withFrontmatter(input.baseline, (frontmatterEnvelope(input.baseline)?.yaml ?? "").replace(/\r\n/gu, "\n"))];
    const prepared = preparationNonDateBytes(input.current, dateKeys, input.lineEndingsNormalized);
    check(!input.preparedNormalized && (originalDelimiters === undefined || originalDelimiters === preparationDelimiters(input.current, input.lineEndingsNormalized)) &&
      baselines.some(baseline => preparationNonDateBytes(baseline, dateKeys, input.lineEndingsNormalized) === prepared),
    "non_date_drift");
    check(input.created.every(key => entriesForKey(afterDates, normalizeKey(key)).length === 1), "created_missing_or_duplicate");
    const proof = DatePreparationFileStatSchema.safeParse(input.fileStat);
    // The Bridge clock bounds the creation time: no dependency on the MCP clock.
    check(proof.success && proof.data.ctimeMs <= proof.data.observedAtMs, "provenance_missing_or_invalid");
    const stat = proof.data!;
    for (const key of dateKeys) {
      const isCreated = createdNames.has(normalizeKey(key));
      let beforeDate: string | undefined, afterDate: string | undefined;
      try {
        beforeDate = preparationDateValue(input.baseline, key);
        afterDate = preparationDateValue(input.current, key);
      } catch { throw new PreparationCheckFailure(isCreated ? "created_missing_or_duplicate" : "format_unqualified"); }
      if (beforeDate === afterDate) continue;
      if (isCreated) {
        check(beforeDate === undefined, "created_drift");
        check(afterDate !== undefined && dateMatchesFileTime(afterDate, stat.ctimeMs, stat.ctimeUtcOffsetMinutes), "created_provenance_mismatch");
      } else {
        // The exact-mtime branch needs an mtime the Bridge had already observed.
        check(afterDate !== undefined && (
          (stat.mtimeMs <= stat.observedAtMs && dateMatchesFileTime(afterDate, stat.mtimeMs, stat.mtimeUtcOffsetMinutes)) ||
          preparationDateInWindow(afterDate, input.window.dispatchedAt, input.window.observedAt, input.window.offset)), "modified_provenance_mismatch");
      }
    }
  }

  /**
   * The lock stays only if the preparation may have acted. The Bridge decides:
   * only a revocation verdict `revoked_before_effect` proves that this attempt
   * never reached its effect point and never will. After that point, only its
   * own answer that the date manager is idle and changed nothing, confirmed by a
   * fresh read of the same bytes, releases the lock.
   */
  private async preparationFailure(
    error: unknown, key: string, source: { path: string; sha256: string; bindingFingerprint: string }, fenceEpoch: string | undefined, attempt: string,
    unverified: () => McpError, fail: () => McpError,
  ): Promise<McpError> {
    if (!fenceEpoch) return unverified();
    const details = error instanceof McpError ? error.details as { reasonCode?: unknown; retryAt?: unknown } | undefined : undefined;
    const reason = details?.reasonCode;
    const unchanged = reason === "date_preparation_unchanged" || reason === "date_preparation_sync_arriving" ? source : undefined;
    // Even a Bridge fence refusal is checked: a replayed token may have acted before.
    if (!(await this.releaseUnstartedPreparation(key, source.bindingFingerprint, { epoch: fenceEpoch, attemptId: attempt }, unchanged))) return unverified();
    if (reason === "atomic_write_creation_property_missing" || reason === "date_preparation_unchanged") return fail();
    if (reason === "date_preparation_sync_arriving") {
      return new McpError(BaseErrorCode.CONFLICT,
        "Obsidian Sync vient d'apporter cette note ; rien n'a été modifié. Relancez le plan à partir de l'heure indiquée dans retryAt.",
        { reasonCode: "date_preparation_sync_arriving", retryable: true, mutationMayHaveApplied: false, ...(details?.retryAt ? { retryAt: details.retryAt } : {}) });
    }
    if (reason === "date_preparation_fdm_pending") {
      return new McpError(BaseErrorCode.CONFLICT,
        "Le gestionnaire de dates traite encore cette note (note récente ou modification en attente) ; rien n'a été modifié. Relancez le plan dans une trentaine de secondes.",
        { reasonCode: "date_preparation_fdm_pending" });
    }
    return new McpError(BaseErrorCode.CONFLICT,
      "La préparation des dates n'a pas démarré (note modifiée entre-temps, Bridge indisponible ou gestionnaire de dates en erreur) ; rien n'a été modifié. Relisez la note puis relancez le plan.",
      { reasonCode: "date_preparation_not_started" });
  }

  private async releaseUnstartedPreparation(
    key: string, binding: string, token?: { epoch: string; attemptId: string }, unchanged?: { path: string; sha256: string },
  ): Promise<boolean> {
    const lock = this.journal.getDatePreparationFence(key);
    const target = token ?? (lock?.fenceEpoch ? { epoch: lock.fenceEpoch, attemptId: lock.attemptId } : undefined);
    if (!target || !this.delegate.resolveEffectFence) return false;
    let response;
    try {
      response = await this.delegate.resolveEffectFence({ contractVersion: 1, bindingFingerprint: binding, mode: "revoke", attempts: [target], includeLegacy: false });
    } catch { return false; }
    const result = response?.results?.[0];
    if (response?.bindingFingerprint !== binding || result?.epoch !== target.epoch || result.attemptId !== target.attemptId) return false;
    if (result.verdict !== "revoked_before_effect") {
      if (!unchanged || result.verdict !== "effect_settled") return false;
      try {
        const current = await this.delegate.read({ contractVersion: 1, path: unchanged.path });
        if (current.path !== unchanged.path || current.bindingFingerprint !== binding || current.sha256 !== unchanged.sha256) return false;
      } catch { return false; }
    }
    // Only this revoked attempt's own lock is released; a newer attempt keeps its lock.
    this.journal.resolveDatePreparationFence(key, target.attemptId, {
      contractVersion: 1, closedAt: new Date().toISOString(), reasonCode: result.verdict === "effect_settled" ? "automatic_unchanged" : "automatic_not_started",
      previousState: "date_preparation_unverified", guarantee: "no_further_effect", priorEffect: "none",
      attempts: [{ ...target, verdict: result.verdict }],
    });
    return true;
  }

  releasePreparation(source: { datePreparation?: OperationReceipt["datePreparation"] }): void {
    const fence = this.preparationFences.get(source);
    if (!fence) return;
    try {
      if (!this.journal.releaseVerifiedDatePreparationFence(fence.key, fence.attempt)) throw new Error("fence_release_failed");
      this.preparationFences.delete(source);
    } catch {
      throw new DatePreparationPlanFailure(source.datePreparation!);
    }
  }

  async replace(payload: Parameters<AtomicWriteBackend["replace"]>[0]) {
    try {
      const context = this.callContext.getStore();
      if (!context || context.kind === "plan") {
        throw new McpError(
          BaseErrorCode.FORBIDDEN,
          "Atomic note replacement requires an active governed apply or recover context.",
        );
      }

      assertCurrentWritePolicy(context.kind, payload.path, payload.nextContent);
      const current = await measureGovernedPhase("preDispatchRead", () => this.delegate.read({
        contractVersion: 1,
        path: payload.path,
      }));
      const fenceKey = operationDigest({ domain: "obsidian-date-preparation-v1", path: payload.path, bindingFingerprint: current.bindingFingerprint });
      if (this.journal.hasDatePreparationFence(fenceKey)) {
        throw new McpError(BaseErrorCode.CONFLICT, "La préparation des dates a pu modifier ou normaliser la note. Une revue administrative est nécessaire avant reprise.",
          { reasonCode: "date_preparation_unverified", mutationMayHaveApplied: true });
      }
      if (
        current.path !== payload.path ||
        current.bindingFingerprint !== payload.bindingFingerprint
      ) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "The atomic-write backend identity or target changed before the effect.",
        );
      }
      if (current.sha256 !== payload.expectedSha256) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "The note changed after the sealed plan was admitted.",
          { reasonCode: CONTENT_CHANGED },
        );
      }
      if (!context.atomicWriteStatus) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Atomic-write status was not sealed before validating protected frontmatter.",
          { reason: "atomic_write_status_not_sealed" },
        );
      }
      // A kept text comes from the undo file, never from a caller: it is given back as it was, even if this server would
      // refuse to compose it today (invalid properties, protected keys, no creation date).
      if (!context.plan.idempotencyKey.startsWith(RESTORE_KEY_PREFIX)) {
      const asRead = context.requireNativeFormat || context.pluginFrontmatter !== undefined
        ? await this.asObsidianReads(current.content, payload.nextContent, current.bindingFingerprint) : undefined;
      // The form the date plugin would leave was sealed with the plan: if Obsidian now writes another, the result could not be verified.
      if (context.pluginFrontmatter !== undefined && asRead!.next !== withFrontmatter(payload.nextContent, context.pluginFrontmatter))
        throw new McpError(BaseErrorCode.CONFLICT, "The sealed note no longer matches the native frontmatter format.", { reasonCode: "frontmatter_format_changed" });
      validateReplacement(
        current.content,
        payload.nextContent,
        "effect",
        effectiveAtomicWriteProtectedFrontmatterKeys(
          context.atomicWriteStatus,
          config.mcpProtectedFrontmatterKeys,
        ),
        current.dateManagement?.managed === false ? undefined : effectiveAtomicWriteDateProtection(context.atomicWriteStatus),
        asRead,
      );
      }
      this.keepPreviousText(context.plan, current, context.atomicWriteStatus);
    } catch (error) {
      throw markAtomicWritePreDispatchError(error);
    }
    return measureGovernedPhase("atomicCas", () => this.delegate.replace(payload));
  }
}

function operationIdFromRef(reference: string): string {
  if (!reference.startsWith(PLAN_REF_PREFIX)) {
    throw new Error(
      "The plan reference is not an obsidian.note.replace V1 plan.",
    );
  }
  const operationId = reference.slice(PLAN_REF_PREFIX.length);
  if (!z.string().uuid().safeParse(operationId).success) {
    throw new Error("The note-replacement plan reference is malformed.");
  }
  return operationId;
}

export type GovernedNoteReplacePlanView = {
  operationId: string;
  idempotencyKey: string;
  idempotencyIdentity?: string;
  path: string;
  beforeSha256: string;
  afterSha256: string;
  projectedSha256?: string;
  bindingFingerprint: string;
  status: ObsidianNoteReplacePlan["status"];
  projection?: ObsidianNoteReplacePlan["projection"];
  frontmatterFormat?: ObsidianNoteReplacePlan["frontmatterFormat"];
  frontmatterChanges?: ObsidianNoteReplacePlan["frontmatterChanges"];
};

export class GovernedNoteReplaceRuntime {
  get planningOnly() { return Boolean(this.backend.headlessPlanner); }
  /** Without Obsidian, a family that changes existing notes (complete replacement or patch) is published only when it is
   * named (off by default), in a vault authorized for replacements: test marker or configured identity. */
  get publishedReplacements(): HeadlessReplacementFamily[] {
    const families = this.planningOnly ? publishedHeadlessReplacements() : [];
    return families.length && this.backend.headlessPlanner!.testVaultMarked() ? families : [];
  }

  /** Whether this runtime applies and recovers the family: always with Obsidian, only when published without it. */
  applies(family: HeadlessReplacementFamily) {
    return !this.planningOnly || this.publishedReplacements.includes(family);
  }

  /** While a family is published without Obsidian, a loss of an earlier publication (for example replaced by Sync after
   * committed) opens its alert at its next plan or apply, which already write (save journal setting only; journal only,
   * never the vault; never throws). */
  async reconcilePublications(family: HeadlessReplacementFamily, role: "plan" | "apply") {
    if (this.publishedReplacements.includes(family)) await reconcileServerCreations(`${REPLACEMENT_TOOLS[family]}_${role}`);
  }

  /** Startup refusal of a creation configuration that cannot work. */
  async checkStartup() {
    await this.backend.headlessPlanner?.checkCreation();
  }

  async authorizeHeadlessPlan(family: HeadlessMarkdownFamily, path: string) {
    if (this.planningOnly) await headlessMarkdownPolicy(family, path);
  }
  readonly noteCreate: NoteCreateOperationAdapter | undefined;
  readonly baseCreate: VaultFileCreateOperationAdapter | undefined;
  readonly canvasCreate: VaultFileCreateOperationAdapter | undefined;
  readonly assetImport: AssetImportOperationAdapter | undefined;
  readonly assetImportBackendReason?:
    | AssetFileReason
    | ImageProcessingError["reason"];
  readonly nativeMove: NativeNoteMoveOperationAdapter | undefined;
  readonly noteDelete: NoteDeleteOperationAdapter | undefined;
  /** Absent without Obsidian, or when no text is kept. */
  readonly undo: UndoService | undefined;
  readonly moveBatch: NoteMoveBatch | undefined;
  private closed = false;
  private readonly closure: AdministrativeClosureService;
  private readonly unsettledObserver: UnsettledOperationObserver;
  private readonly stopLeaseHeartbeat: () => void;

  constructor(
    private readonly backend: GovernedAtomicWriteBackend,
    private readonly journal: ObsidianNoteReplaceJournal,
    private readonly adapter: ObsidianNoteReplaceOperationAdapter,
    leaseHeartbeatMs = 5_000,
    private readonly vaultCacheService?: VaultCacheService,
    nativeMoveBackend?: NativeNoteMoveBackend,
    noteCreateBackend?: NoteCreateBackend,
    noteDeleteBackend?: NoteDeleteBackend,
    fileCreateBackends: readonly VaultFileCreateBackend[] = [],
    readonly undoRecorder?: UndoRecorder,
    rest?: ObsidianRestApiService,
  ) {
    const undo = undoRecorder && new UndoCapture(undoRecorder, (path) => isCanvasPath(path) && nativeMoveBackend?.readCanvas
      ? nativeMoveBackend.readCanvas(path) : backend.read({ contractVersion: 1, path }),
      async () => GovernedAtomicWriteBackend.dateKeys(await backend.status()));
    this.noteCreate = noteCreateBackend ? new NoteCreateOperationAdapter(noteCreateBackend, journal, undefined, undefined, backend.headlessPlanner, undefined, undo) : undefined;
    const fileCreate = (kind: "base" | "canvas") => {
      const found = fileCreateBackends.find((item) => item.kind === kind);
      return found ? new VaultFileCreateOperationAdapter(found, journal) : undefined;
    };
    this.baseCreate = fileCreate("base");
    this.canvasCreate = fileCreate("canvas");
    this.noteDelete = noteDeleteBackend ? new NoteDeleteOperationAdapter(noteDeleteBackend, journal, undefined, undo) : undefined;
    this.nativeMove = nativeMoveBackend ? new NativeNoteMoveOperationAdapter(nativeMoveBackend, journal, undefined, undo) : undefined;
    const profiles = this.closureProfiles(noteCreateBackend, fileCreateBackends);
    this.unsettledObserver = new UnsettledOperationObserver(journal, () => backend.status(),
      new Map(profiles.map((profile) => [profile.operationKind, profile])));
    this.closure = new AdministrativeClosureService(journal, backend, profiles,
      ["obsidian-canvas-patch:v1:", "obsidian-base-formula-patch:v1:", "obsidian-base-config-patch:v1:", "oasset:"]);
    if (
      !backend.headlessPlanner && config.assetImportEnabled &&
      config.assetFolder &&
      config.obsidianVaultPath
    ) {
      const policy = {
        vaultRoot: config.obsidianVaultPath,
        assetFolder: config.assetFolder,
        quality: config.assetWebpQuality,
      };
      try {
new WindowsAssetFiles(policy.vaultRoot, policy.assetFolder).probe();
        probeImageProcessingDependencies();
        this.assetImport = new AssetImportOperationAdapter(
          {
            inspect: (filename, binding) =>
              runAssetJob<AssetInspection>({
                kind: "inspect",
                ...policy,
                filename,
                binding,
              }),
            create: (filename, bytes, binding) =>
              runAssetJob({
                kind: "create",
                ...policy,
                filename,
                bytes,
                binding,
              }),
          },
          journal,
          policy,
        );
      } catch (error) {
        this.assetImportBackendReason =
          error instanceof AssetFileError
            ? error.reason
            : error instanceof ImageProcessingError
              ? error.reason
              : "native_backend_unavailable";
      }
    }
    if (undoRecorder && rest && nativeMoveBackend && noteCreateBackend && noteDeleteBackend) {
      const engine = this.undoEngine(rest, nativeMoveBackend, noteCreateBackend, noteDeleteBackend);
      if (undoRecorder.enabled) this.undo = new UndoService(undoRecorder, engine);
      // A batch works without undo: its steps are kept, no text is.
      this.moveBatch = new NoteMoveBatch(new UndoRunner(() => undoRecorder.store, engine, (path) => undoRecorder.isDenied(path)), nativeMoveBackend, this.undo);
    }
    this.stopLeaseHeartbeat = startExecutionLeaseHeartbeat(this.journal, leaseHeartbeatMs, (error) =>
      logger.warning(
        `Governed note-replacement lease renewal failed; the runtime will retry: ${error instanceof Error ? error.message : String(error)}`,
        requestContextService.createRequestContext({
          operation: "governedNoteReplaceLeaseRenewal",
        }),
      ));
  }

  /** Read-only `status` calls for the operations no agent came back for. Not used without Obsidian: headless
   * publication settles under the vault lock and keeps its own reconciliation. */
  startUnsettledObserver(): void {
    if (!this.planningOnly) this.unsettledObserver.start();
  }

  /** Administrative closure: Bridge fence first, then one compare-and-set; never a note write. */
  closeOperation(planRef: string, options: { dryRun: boolean; reasonCode: AdministrativeClosureReasonCode }): Promise<ClosureItemResult> {
    return this.closure.closeOperation(planRef, options);
  }

  releaseDatePreparationLock(path: string, options: { dryRun: boolean; reasonCode: AdministrativeClosureReasonCode }): Promise<ClosureItemResult> {
    return this.closure.releaseDatePreparationLock(path, options);
  }

  private closureProfiles(noteCreateBackend?: NoteCreateBackend, fileCreateBackends: readonly VaultFileCreateBackend[] = []): ClosureKindProfile[] {
    const statusField = (status: unknown, field: "noteCreate" | "nativeMove" | "noteDelete" | "baseCreate" | "canvasCreate") => {
      const value = (status as Record<string, { bindingFingerprint?: unknown } | undefined> | null)?.[field]?.bindingFingerprint;
      return typeof value === "string" ? value : undefined;
    };
    const atomicBinding = (status: unknown) => {
      const value = (status as { backend?: { bindingFingerprint?: unknown } } | null)?.backend?.bindingFingerprint;
      return typeof value === "string" ? value : undefined;
    };
    const observeNote = async (row: ObsidianNoteReplacePlan) => {
      try {
        const read = await this.backend.read({ contractVersion: 1, path: row.path });
        if (read.path !== row.path || read.bindingFingerprint !== row.bindingFingerprint) return { kind: "unavailable" as const };
        return { kind: "note-sha256" as const, sha256: read.sha256,
          matches: read.sha256 === row.afterSha256 ? "after" as const : read.sha256 === row.beforeSha256 ? "before" as const : "neither" as const };
      } catch (error) {
        return error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND ? { kind: "note-absent" as const } : { kind: "unavailable" as const };
      }
    };
    const replaceFamily = (operationKind: string, planRefPrefix: string): ClosureKindProfile => ({
      operationKind, planRefPrefix, binding: atomicBinding, observe: observeNote,
      reconcile: async (operationId) => {
        const reference = PLAN_REF_PREFIX + operationId;
        let conclusive = false;
        await this.refreshCacheAfterCommit(this.required(reference), this.adapter.observeUnattended(reference)
          .then((observed) => { conclusive = observed.conclusive; return observed.receipt; }));
        return conclusive;
      },
    });
    return [
      replaceFamily("obsidian.note.replace", PLAN_REF_PREFIX),
      replaceFamily("obsidian.frontmatter.patch", "obsidian-frontmatter-patch:v1:"),
      replaceFamily("obsidian.text.patch", "obsidian-text-patch:v1:"),
      replaceFamily("obsidian.base.rows.patch", "obsidian-base-rows-patch:v1:"),
      {
        operationKind: "obsidian.note.create", planRefPrefix: NOTE_CREATE_PREFIX,
        binding: (status) => statusField(status, "noteCreate"),
        reconcile: async (operationId) => (await this.noteCreate?.observe(NOTE_CREATE_PREFIX + operationId))?.conclusive,
        observe: async (row) => createdFileObservation(row, await noteCreateBackend?.inspect(row.path)),
      },
      ...fileCreateBackends.map((fileBackend): ClosureKindProfile => {
        const profile = VAULT_FILE_CREATE_PROFILES[fileBackend.kind];
        const runtime = () => fileBackend.kind === "base" ? this.baseCreate : this.canvasCreate;
        return {
          operationKind: profile.operationKind, planRefPrefix: profile.planRefPrefix,
          binding: (status) => statusField(status, profile.statusField),
          reconcile: async (operationId) => (await runtime()?.observe(profile.planRefPrefix + operationId))?.conclusive,
          observe: async (row) => createdFileObservation(row, await fileBackend.inspect(row.path), fileBackend.kind),
        };
      }),
      {
        operationKind: "obsidian.note.move", planRefPrefix: NATIVE_MOVE_PREFIX,
        binding: (status) => statusField(status, "nativeMove"),
        reconcile: async (operationId) => (await this.nativeMove?.observe(NATIVE_MOVE_PREFIX + operationId))?.conclusive,
        observe: async () => ({ kind: "unavailable" as const }),
      },
      {
        operationKind: "obsidian.note.delete", planRefPrefix: NOTE_DELETE_PREFIX,
        binding: (status) => statusField(status, "noteDelete"),
        reconcile: async (operationId) => (await this.noteDelete?.observe(NOTE_DELETE_PREFIX + operationId))?.conclusive,
        observe: async () => ({ kind: "unavailable" as const }),
      },
    ];
  }

  readForProjection(path: string, requireNativeFormat = false) {
    assertVisibleVaultWritePath(path);
    return this.backend.prepareForPlan ? this.backend.prepareForPlan(path, { requireNativeFormat, allowBomSource: requireNativeFormat }) : this.backend.read({ contractVersion: 1, path });
  }

  releasePreparation(source: { datePreparation?: OperationReceipt["datePreparation"] }) {
    this.backend.releasePreparation?.(source);
  }

  inspectFrontmatter(content: string, bindingFingerprint: string) {
    return inspectNativeFrontmatter(this.backend, content, bindingFingerprint);
  }

  /** The lines a click on this task gives. Computes only; the caller seals them in a plan. */
  toggleTask(path: string, request: { line: string; done: boolean }, bindingFingerprint: string): Promise<string[]> {
    return this.backend.toggleTask({ path, ...request, bindingFingerprint });
  }

  async renderFrontmatterEntries(content: string, operations: FrontmatterPatchOperation[], bindingFingerprint: string) {
    if (this.planningOnly) return undefined;
    const result: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const entry of nativeFrontmatterPatchKeys(content, operations)) {
      const json = JSON.stringify({ [entry.key]: entry.value });
      const formatted = await this.inspectFrontmatter(`---\n${json}\n---\n`, bindingFingerprint);
      const envelope = frontmatterEnvelope(formatted.content);
      if (!envelope || !envelope.yaml.startsWith(`${entry.key}:`)) {
        throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The key cannot be represented in the supported native frontmatter patch subset.", { reason: "frontmatter_native_render_invalid" });
      }
      result[entry.normalized] = envelope.yaml;
    }
    return result;
  }

  listPendingOperationRows(
    input: Omit<
      PendingOperationRowsInput,
      | "fallbackOperationKind"
      | "admittedProjectionKinds"
      | "allowUnprojectedFallback"
    >,
  ): PendingOperationRowsPage {
    return this.journal.listPendingOperationRows({
      ...input,
      fallbackOperationKind: "obsidian.note.replace",
      admittedProjectionKinds: [
        "obsidian.frontmatter.patch",
        "obsidian.text.patch",
        "obsidian.note.move",
        "obsidian.note.delete",
        "obsidian.note.create",
        "obsidian.base.create",
        "obsidian.canvas.create",
        "obsidian.base.rows.patch",
        "obsidian.asset.import",
      ],
      allowUnprojectedFallback: true,
    });
  }

  findPlanByIdempotencyKey(
    idempotencyKey: string,
  ): GovernedNoteReplacePlanView | undefined {
    const plan = this.journal.getByIdempotencyKey(idempotencyKey);
    return plan ? this.view(plan) : undefined;
  }

  inspect(reference: string): GovernedNoteReplacePlanView {
    return this.view(this.required(reference));
  }

  /**
   * Read-only apply preflight for a confirmation question: the current write
   * policy and the CAS predicate (same backend target, same before bytes).
   * No journal transition; apply still runs every check and the real CAS.
   */
  async applyPreflightMatches(reference: string): Promise<boolean> {
    const plan = this.required(reference);
    if (this.backend.headlessPlanner) {
      const refusal = await this.backend.headlessPlanner.sealRefusal(plan);
      // Neither a running Sync nor stale evidence says anything about the note: never answered as a changed target.
      if (refusal === "sync_running") throw headlessSyncRunning();
      if (refusal === "sync_receipt") throw headlessSyncBlocked();
      return refusal === undefined;
    }
    assertCurrentWritePolicy("apply", plan.path, plan.nextContent);
    if (plan.frontmatterFormat) requireNoteBomBridgeVersion(await this.backend.status());
    const read = await this.backend.read({ contractVersion: 1, path: plan.path });
    return (
      read.path === plan.path &&
      read.bindingFingerprint === plan.bindingFingerprint &&
      read.sha256 === plan.beforeSha256
    );
  }

  plan(
    input: ObsidianNoteReplacePlanInput,
    callerExpectedBeforeSha256?: string,
  ): Promise<OperationReceipt> {
    assertCurrentWritePolicy("plan", input.path, input.nextContent);
    assertVisibleVaultWritePath(input.path);
    return this.backend.withContext(
      {
        kind: "plan",
        path: input.path,
        nextContent: input.nextContent,
        requireNativeFormat: !!input.frontmatterFormat,
        callerExpectedBeforeSha256,
        restoring: input.idempotencyKey.startsWith(RESTORE_KEY_PREFIX),
      },
      () => this.adapter.plan(input),
    );
  }

  async apply(
    reference: string,
    idempotencyKey: string,
    completionMode: SettlementCompletionMode = "verified",
  ): Promise<OperationReceipt> {
    const plan = this.required(reference);
    if (plan.status === "planned") {
      assertCurrentWritePolicy("apply", plan.path, plan.nextContent);
    }
    const operation = this.backend.withContext({ kind: "apply", path: plan.path, requireNativeFormat: !!plan.frontmatterFormat, pluginFrontmatter: plan.pluginFrontmatter, plan }, () =>
      this.adapter.apply(reference, idempotencyKey, completionMode),
    );
    return this.refreshCacheAfterCommit(plan, operation, true);
  }

  async planPublicDirect(
    input: ObsidianNoteReplacePlanInput,
  ): Promise<OperationReceipt> {
    try { return await this.planReplacement(input); }
    finally { await this.reconcilePublications("note-replace", "plan"); }
  }

  private async planReplacement(
    input: ObsidianNoteReplacePlanInput,
  ): Promise<OperationReceipt> {
    await this.authorizeHeadlessPlan("note-replace", input.path);
    if (input.idempotencyKey.startsWith(PROJECTED_IDEMPOTENCY_KEY_PREFIX)) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "The idempotency key uses a namespace reserved for internal projections.",
        { reason: "reserved_projection_idempotency_namespace" },
      );
    }
    assertCurrentWritePolicy("plan", input.path, input.nextContent);
    assertVisibleVaultWritePath(input.path);
    const { path, expectedBeforeSha256 } = input;
    const strictBase = expectedBeforeSha256 !== undefined;
    const identity = operationDigest({ path, nextContent: input.nextContent, ...(strictBase ? { expectedBeforeSha256 } : {}) });
    const existing = this.findPlanByIdempotencyKey(input.idempotencyKey);
    if (existing?.idempotencyIdentity === identity) return this.status(`${PLAN_REF_PREFIX}${existing.operationId}`);
    if (existing) return this.plan(existing.idempotencyIdentity || strictBase ? { ...input, idempotencyIdentity: identity } : input);
    // Half of a surrogate pair is not UTF-8 text: it would be written as a replacement character.
    if (/\p{Surrogate}/u.test(input.nextContent)) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The next content must be well-formed Unicode: it holds half of a surrogate pair.", { reason: "note_content_not_well_formed" });
    }
    assertSupportedMarkdownEnvelope(input.nextContent, "plan", { allowBom: true });
    if (!validateObsidianMarkdown(input.nextContent.replace(/^\uFEFF/u, "")).ok) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The sealed next content is not valid conservative Obsidian Markdown.", { reason: "markdown_validation_failed" });
    }
    const status = await this.backend.status();
    requireNoteBomBridgeVersion(status);
    const before = await this.backend.read({ contractVersion: 1, path: input.path });
    if (strictBase) {
      verifyPlanningRead(path, before);
      assertCallerBase(expectedBeforeSha256, before.sha256);
    }
    const keys = effectiveAtomicWriteProtectedFrontmatterKeys(status, config.mcpProtectedFrontmatterKeys);
    const beforeFormat = await inspectNativeFrontmatter(this.backend, before.content, before.bindingFingerprint);
    const format = await inspectNativeFrontmatter(this.backend, input.nextContent, before.bindingFingerprint);
    validateReplacement(before.content, input.nextContent, "plan", keys, undefined, { current: beforeFormat.content, next: format.content });
    const source = await this.backend.prepareForPlan(path, {
      expectedSource: before,
      requireNativeFormat: true,
      allowBomSource: true,
      callerExpectedBeforeSha256: expectedBeforeSha256,
    });
    try {
    let nextContent = input.nextContent;
    if (source.datePreparation?.kind === "date-manager-before-plan") {
      const fm = parseFrontmatter(source.content);
      const dateKeys = effectiveAtomicWriteDateProtection(status).createdPropertyNames.concat(
        (status.protection?.frontmatterDateProperties.integrations ?? []).flatMap(i => i.modifiedPropertyName ? [i.modifiedPropertyName] : []));
      // Carry the verified literal forward: YAML would read a seconds-precision
      // value as a timestamp, and the MCP never converts or recalculates dates.
      const operations = dateKeys.flatMap(key => entriesForKey(fm, normalizeKey(key)).map(({key}) => {
        const value = preparationDateValue(source.content, key);
        if (!value) throw new McpError(BaseErrorCode.CONFLICT, "The date manager returned an unsupported date value.");
        return {op: "set" as const, key, value};
      }));
      // The date manager owns these fields: they take Obsidian's own spelling, the caller's other lines keep theirs.
      if (operations.length) nextContent = compileFrontmatterPatch(nextContent, operations,
        await this.renderFrontmatterEntries(nextContent, operations, source.bindingFingerprint)).nextContent;
    }
    const result = await this.plan({ ...input, nextContent, idempotencyIdentity: identity,
      frontmatterFormat: { normalization: { applied: false }, typeWarnings: format.warnings },
      expectedBeforeSha256: source.sha256, expectedBindingFingerprint: source.bindingFingerprint, datePreparation: source.datePreparation }, expectedBeforeSha256);
    if (source.datePreparation?.kind === "date-manager-before-plan" && this.inspect(result.planRef).beforeSha256 !== source.sha256) throw new DatePreparationPlanFailure(source.datePreparation);
    return result;
    } catch (error) {
      if (source.datePreparation?.kind === "date-manager-before-plan") throw new DatePreparationPlanFailure(source.datePreparation);
      throw error;
    } finally { this.backend.releasePreparation(source); }
  }

  /** The governed operations as undo uses them: same plans, same checks, same journal. */
  private undoEngine(rest: ObsidianRestApiService, moves: NativeNoteMoveBackend, creates: NoteCreateBackend, deletes: NoteDeleteBackend): UndoEngine {
    const move = this.nativeMove!, create = this.noteCreate!, trash = this.noteDelete!;
    const operationStatus = async (planRef: string): Promise<UndoReceipt> => {
      if (planRef.startsWith(NATIVE_MOVE_PREFIX)) {
        const { receipt, running } = await move.observe(planRef);
        return { ...receipt, running };
      }
      if (planRef.startsWith(NOTE_CREATE_PREFIX)) return create.status(planRef);
      if (planRef.startsWith(NOTE_DELETE_PREFIX)) return trash.status(planRef);
      return this.status(PLAN_REF_PREFIX + planRef.slice(planRef.lastIndexOf(":") + 1));
    };
    return {
      operationStatus,
      status: () => this.backend.status(),
      dateKeys: (status) => GovernedAtomicWriteBackend.dateKeys(status as never),
      pluginForms: async (path, text) => {
        if (isCanvasPath(path)) return [];
        const note = await this.backend.read({ contractVersion: 1, path }).catch(() => undefined);
        return note?.dateManagement?.managed === false ? [] : this.adapter.pluginForms(text);
      },
      rewrittenForms: (text) => this.adapter.rewrittenForms(text),
      createdFolders: async (planRef) => (await move.status(planRef).catch(() => undefined))?.foldersToCreate ?? [],
      read: async (path) => {
        try {
          const { content, sha256 } = isCanvasPath(path) && moves.readCanvas ? await moves.readCanvas(path) : await this.backend.read({ contractVersion: 1, path });
          return { content, sha256 };
        } catch (error) {
          if (!(error instanceof McpError) || error.code !== BaseErrorCode.NOT_FOUND) throw error;
          if (["resource_not_found", "note_not_found"].includes(String(error.details?.reasonCode))) return undefined;
          // Local REST API answers 404 by itself while the Bridge is not loaded: this says nothing about the note.
          throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The Atomic Write Bridge does not answer.");
        }
      },
      restoreText: ({ path, text, expectedSha256 }) => ({
        plan: async (key) => {
          const idempotencyKey = PROJECTED_IDEMPOTENCY_KEY_PREFIX + key;
          // One attempt is one operation, whatever the note became since it was planned.
          const known = this.journal.getByIdempotencyKey(idempotencyKey);
          if (known) return this.status(PLAN_REF_PREFIX + known.operationId);
          return this.plan({ path, nextContent: text, expectedBeforeSha256: expectedSha256, idempotencyKey, idempotencyIdentity: operationDigest({ key }) });
        },
        apply: (planRef, key) => this.apply(planRef, PROJECTED_IDEMPOTENCY_KEY_PREFIX + key, "deferred"),
      }),
      move: (from, to) => ({
        plan: (idempotencyKey) => move.plan({ sourcePath: from, destinationPath: to, idempotencyKey }),
        apply: (planRef, key) => move.apply(planRef, key),
      }),
      trash: (path, text) => ({
        plan: async (idempotencyKey) => {
          const receipt = await trash.plan({ path, acknowledgeBacklinks: true, idempotencyKey });
          // Someone wrote between the check and this seal: their text must not go to the trash.
          if (!sealsText(receipt.beforeProof.sha256, text))
            throw new McpError(BaseErrorCode.CONFLICT, "The note changed before its deletion was sealed.", { reasonCode: "undo_note_changed" });
          return receipt;
        },
        apply: (planRef, key) => trash.apply(planRef, key),
      }),
      recreate: (path, content, dateKeys) => ({
        plan: async (idempotencyKey) => create.planRestore({ path, content, dateKeys, idempotencyKey, rewrittenTexts: await this.adapter.pluginForms(content) }),
        apply: (planRef, key) => create.apply(planRef, key),
      }),
      effectOver: async (planRef) => {
        const closed = await this.closure.closeOperation(planRef, { dryRun: false, reasonCode: "operator_review" });
        const { priorEffect, attempts } = (closed.evidence ?? {}) as { priorEffect?: unknown; attempts?: { verdict: string }[] };
        if (["closed", "already_closed"].includes(closed.result)) {
          if (priorEffect !== "none" && priorEffect !== "unknown") return "ended";
          // `unknown`: Obsidian restarted since, so nothing can still arrive; the caller has just read that nothing did.
          this.undoRecorder?.settled(planRef.slice(planRef.lastIndexOf(":") + 1), "not_applied");
          return priorEffect;
        }
        // Closing waits for a date plugin after an effect. The note can be judged before: the request itself is over.
        return closed.reasonCode === "closure_effect_settling" && attempts?.every(({ verdict }) => ["effect_settled", "revoked_before_effect", "epoch_unknown"].includes(verdict))
          ? "ended" : undefined;
      },
      checkMove: async (from, free, to, names) => {
        assertWriteAllowed({ operation: "obsidian_note_move_plan", action: "plan", target: from, targetType: "filePath", destructive: true });
        try { return await names.affectedBy(moves, verifyNativeMovePreflight(await moves.preflight(from, free)), to); }
        catch (error) {
          const refusal = nativeMoveBridgeRefusal(error);
          const blockingPath = (error as { details?: { blockingPath?: unknown } }).details?.blockingPath;
          if (refusal) throw new McpError(refusal[0], "The native note move was refused by the Bridge policy.",
            { reasonCode: refusal[1], hint: refusal[2], ...(typeof blockingPath === "string" ? { blockingPath } : {}) });
          throw error;
        }
      },
      checkRecreate: async (path) => { await creates.preflight(path, true); },
      checkTrash: async (path) => {
        assertWriteAllowed({ operation: "obsidian_note_delete_plan", action: "plan", target: path, targetType: "filePath", destructive: true });
        return { backlinks: verifyNoteDeletePreflight(await deletes.preflight(path, true)).backlinks.map((link) => link.sourcePath) };
      },
      resolveLinks: async (source, links) => resolveLinksThroughBridge(rest, await this.backend.status(), source, links),
    };
  }

  async applyPublicDirectPlan(
    reference: string,
    idempotencyKey: string,
    completionMode: SettlementCompletionMode = "deferred",
  ): Promise<OperationReceipt> {
    // Before the apply, never after it: a publication this apply leaves unconfirmed stays prepared until its status.
    await this.reconcilePublications("note-replace", "apply");
    this.requiredPublicDirectPlan(reference);
    return this.apply(reference, idempotencyKey, completionMode);
  }

  async status(reference: string): Promise<OperationReceipt> {
    const plan = this.required(reference);
    return this.refreshCacheAfterCommit(plan, this.adapter.status(reference));
  }

  async statusPublicDirectPlan(reference: string): Promise<OperationReceipt> {
    this.requiredPublicDirectPlan(reference);
    return this.status(reference);
  }

  async recover(
    reference: string,
    idempotencyKey: string,
    completionMode: SettlementCompletionMode = "verified",
  ): Promise<OperationReceipt> {
    const plan = this.required(reference);
    const family = plan.headlessMarkdown?.family;
    if ((this.planningOnly || plan.headlessMarkdown) && !(this.planningOnly && isHeadlessReplacement(family) && this.applies(family))) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Headless Markdown publication is unavailable.");
    }
    if (plan.status === "outcome_unknown") {
      assertCurrentWritePolicy("recover", plan.path, plan.nextContent);
    }
    const operation = this.backend.withContext({ kind: "recover", path: plan.path, requireNativeFormat: !!plan.frontmatterFormat, pluginFrontmatter: plan.pluginFrontmatter, plan }, () =>
      this.adapter.recover(reference, idempotencyKey, completionMode),
    );
    return this.refreshCacheAfterCommit(plan, operation, true);
  }

  async recoverPublicDirectPlan(
    reference: string,
    idempotencyKey: string,
    completionMode: SettlementCompletionMode = "deferred",
  ): Promise<OperationReceipt> {
    this.requiredPublicDirectPlan(reference);
    return this.recover(reference, idempotencyKey, completionMode);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopLeaseHeartbeat();
    this.unsettledObserver.stop();
    this.journal.close();
    this.undoRecorder?.close();
  }

  private required(reference: string): ObsidianNoteReplacePlan {
    const plan = this.journal.get(operationIdFromRef(reference));
    if (!plan) {
      throw new McpError(
        BaseErrorCode.NOT_FOUND,
        "The note-replacement operation plan is unknown or has expired.",
        { reason: "note_replace_plan_not_found" },
      );
    }
    return plan;
  }

  private requiredPublicDirectPlan(reference: string): ObsidianNoteReplacePlan {
    const plan = this.required(reference);
    if (plan.projection) {
      throw new McpError(
        BaseErrorCode.NOT_FOUND,
        "The note-replacement operation plan is unknown or has expired.",
        { reason: "note_replace_plan_not_found" },
      );
    }
    return plan;
  }

  private view(plan: ObsidianNoteReplacePlan): GovernedNoteReplacePlanView {
    return {
      operationId: plan.operationId,
      ...(plan.frontmatterFormat ? { frontmatterFormat: plan.frontmatterFormat } : {}),
      ...(plan.frontmatterChanges ? { frontmatterChanges: plan.frontmatterChanges } : {}),
      idempotencyKey: plan.idempotencyKey,
      ...(plan.idempotencyIdentity
        ? { idempotencyIdentity: plan.idempotencyIdentity }
        : {}),
      path: plan.path,
      beforeSha256: plan.beforeSha256,
      afterSha256: plan.afterSha256,
      ...(plan.headlessMarkdown ? { projectedSha256: plan.headlessMarkdown.projectedSha256 } : {}),
      bindingFingerprint: plan.bindingFingerprint,
      status: plan.status,
      ...(plan.projection
        ? { projection: structuredClone(plan.projection) }
        : {}),
    };
  }

  private async refreshCacheAfterCommit(
    plan: ObsidianNoteReplacePlan,
    operation: Promise<OperationReceipt>,
    refreshPendingAttempt = false,
  ): Promise<OperationReceipt> {
    const result = await operation;
    const mayHaveWritten =
      refreshPendingAttempt &&
      result.postflight.checkAfter !== undefined &&
      (plan.status === "planned" ||
        (plan.status === "outcome_unknown" &&
          this.required(result.planRef).executionStartedAtEpochMs !==
            plan.executionStartedAtEpochMs));
    if (
      (result.outcome !== "committed" && !mayHaveWritten) ||
      !this.vaultCacheService
    ) {
      return result;
    }

    const context = requestContextService.createRequestContext({
      operation: "governedNoteReplaceCacheRefresh",
      operationId: result.operationId,
      filePath: plan.path,
    });
    try {
      await measureGovernedPhase("cacheRefresh", () => this.vaultCacheService!.updateCacheForFile(plan.path, context));
    } catch (error) {
      logger.warning(
        `Background cache refresh failed for '${plan.path}': ${error instanceof Error ? error.message : String(error)}`,
        context,
      );
    }
    return result;
  }
}

export function createGovernedNoteReplaceRuntime(
  obsidianService: ObsidianRestApiService | undefined,
  vaultCacheService?: VaultCacheService,
): GovernedNoteReplaceRuntime | undefined {
  const families = configuredHeadlessMarkdownPlans();
  const authority = !obsidianService && families.length
    ? createFilesystemWriteAuthority(config.obsidianVaultPath!, undefined,
      configuredHeadlessMarkdownPublications().includes("note-create") ? {
        prefixes: config.headlessMarkdownApplyAllowedPathPrefixes, protection: config.headlessCreateProtection,
        staging: config.headlessCreateStagingDirectory ?? path.join(defaultFilesystemAuthorityStateDirectory(), "staging"),
      } : undefined) : undefined;
  if (!obsidianService && !authority) return undefined;
  const planner = authority && new HeadlessMarkdownPlanner(authority);
  // Keep plan-only rows separate from a journal served by Desktop.
  const planJournal = authority && authority.journal + ".markdown-plans";
  const journalPath = planJournal ?? config.obsidianNoteReplaceJournalPath;
  if (authority) {
    if (filesystemJournalPath(authority.root, journalPath) !== journalPath) {
      throw new McpError(BaseErrorCode.CONFIGURATION_ERROR, "The headless Markdown journal path must be canonical.");
    }
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const file = journalPath + suffix;
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.nlink !== 1)) {
        throw new McpError(BaseErrorCode.CONFIGURATION_ERROR, "The headless Markdown journal requires ordinary, single-link state files.");
      }
    }
  }

  // Without Obsidian nothing can be undone yet, so no text is kept.
  const undoRecorder = planner ? undefined : new UndoRecorder(undoFileOf(journalPath),
    { retentionDays: config.obsidianUndoRetentionDays, maxBytes: config.obsidianUndoMaxBytes },
    (path) => deniedFolders().denies(path), deniedFolders().active);
  const journal = new ObsidianNoteReplaceJournal(
    journalPath,
    { executionLeaseMs: config.obsidianNoteReplaceExecutionLeaseMs, plannedRetentionMs: config.obsidianPlannedRetentionMs,
      onSettled: (operationId, outcome) => undoRecorder?.settled(operationId, outcome) },
  );
  const backend = new GovernedAtomicWriteBackend(
    planner ?? new RestAtomicWriteBackend(obsidianService!),
    journal,
    undoRecorder,
  );
  const adapter = new ObsidianNoteReplaceOperationAdapter(
    backend,
    journal,
    undefined,
    { modifiedTimeProtectedKeys: config.mcpProtectedFrontmatterKeys, headlessPlanner: planner },
  );
  const runtime = new GovernedNoteReplaceRuntime(
    backend,
    journal,
    adapter,
    Math.max(
      250,
      Math.min(
        5_000,
        Math.floor(config.obsidianNoteReplaceExecutionLeaseMs / 4),
      ),
    ),
    planner ? undefined : vaultCacheService,
    obsidianService ? new RestNativeNoteMoveBackend(obsidianService) : undefined,
    obsidianService ? new RestNoteCreateBackend(obsidianService) : families.includes("note-create") ? planner : undefined,
    obsidianService ? new RestNoteDeleteBackend(obsidianService) : undefined,
    obsidianService ? [new RestVaultFileCreateBackend(obsidianService, "base"), new RestVaultFileCreateBackend(obsidianService, "canvas")] : [],
    undoRecorder,
    obsidianService,
  );

  // The application lifecycle closes the runtime explicitly. This synchronous
  // exit hook is a final fail-safe for startup paths that terminate through
  // process.exit before graceful shutdown can run.
  process.once("exit", () => runtime.close());
  return runtime;
}
