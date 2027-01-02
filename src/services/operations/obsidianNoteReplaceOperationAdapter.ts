import { z } from "zod/v3";
import { DatePreparationStatusSchema } from "../datePreparationProvenance.js";
import type { HeadlessMarkdownPlanner } from "./headlessMarkdownPlanner.js";
import { receiptDateRewrite } from "./filesystemDatePolicy.js";
import { applyHeadlessNoteReplace, headlessNoteReplaceRefusal, headlessSealedDatesRefusal, reconcileHeadlessNoteReplace, recoverHeadlessNoteReplace } from "./headlessNoteReplaceApply.js";
import { isReadOnlyFile } from "../readOnlyFiles.js";
import { headlessMarkdownPublishable, headlessPatchOutdated, isHeadlessReplacement } from "./headlessMarkdownPlanPolicy.js";
import { createHash } from "node:crypto";
import type {
  AtomicWriteCasRequest,
  AtomicWriteCasResponse,
  EffectFenceResolveRequest,
  EffectFenceResolveResponse,
  AtomicWriteReadRequest,
  AtomicWriteReadResponse,
  AtomicWriteStatusResponse,
} from "../obsidianRestAPI/types.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { assertVisibleVaultWritePath } from "../hiddenVaultPath.js";
import { NOTE_WRITE_BRIDGE_UPGRADE_REQUIRED, supportedAtomicBridgeVersion } from "../atomicBridgeVersion.js";
import { writeSwitchRefusal } from "../writeSwitchRefusals.js";
import {
  OPERATION_RUNTIME_CONTRACT_VERSION,
  operationDigest,
  type OperationAdapter,
  type OperationOutcome,
  type OperationPhase,
  type OperationReceipt,
} from "./contract.js";
import {
  ObsidianNoteReplaceConcurrencyError,
  ObsidianNoteReplaceJournal,
  noteReplaceIdempotencyConflict,
  type ObsidianNoteReplacePlan,
  type ObsidianNoteReplaceProjection,
} from "./obsidianNoteReplaceJournal.js";
import { CONTENT_CHANGED, undoCaptureFailure, undoCaptureRefusal } from "./undoRecorder.js";
import {
  resolveModifiedTimeSettlement,
  type ModifiedTimeSettlementEvidence,
  type ModifiedTimeSettlementPolicy,
} from "./modifiedTimeSettlement.js";
import { frontmatterEnvelope, frontmatterLoss, inspectNativeFrontmatter, pluginWrittenForms } from "../obsidianFrontmatterFormat.js";

const SHA256 = /^[a-f0-9]{64}$/u;
const DatePluginIdSchema = z.enum([
  "update-time-on-edit",
  "frontmatter-date-manager",
  "update-time",
]);
const DatePropertyRoleSchema = z.enum(["created", "modified", "viewed"]);
const FrontmatterPropertyNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\p{L}_](?:[\p{L}\p{M}\p{N}_. -]*[\p{L}\p{M}\p{N}_.-])?$/u)
  .refine((value) => value.trim() === value)
  .refine((value) => !/[,:\r\n]/u.test(value))
  .refine((value) => !/^(?:null|true|false|yes|no|on|off)$/iu.test(value));

export type AtomicResourceProfile = {
  operationKind: string;
  planRefPrefix: string;
  targetKind: string;
  beforeProofKind: string;
  afterProofKind: string;
  backendKind: string;
  requiredExtension: string;
  targetLabel: string;
  /** Public reason when the Bridge setting that allows these writes is off. */
  writesDisabledReason: "note_writes_disabled" | "canvas_writes_disabled" | "base_writes_disabled";
};

const NOTE_PROFILE: AtomicResourceProfile = {
  operationKind: "obsidian.note.replace",
  planRefPrefix: "obsidian-note-replace:v1:",
  targetKind: "vault-markdown-note",
  beforeProofKind: "note-sha256",
  afterProofKind: "atomic-note-replacement-verified",
  backendKind: "obsidian-vault-process",
  requiredExtension: ".md",
  targetLabel: "Markdown note",
  writesDisabledReason: "note_writes_disabled",
};

const StatusSchema = z
  .object({
    ok: z.literal(true),
    contractVersion: z.literal(1),
    plugin: z.object({ id: z.string().min(1), version: z.string().min(1) }),
    backend: z.object({
      bindingFingerprint: z.string().regex(SHA256),
    }).and(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("obsidian-vault-process"), atomicCas: z.literal(true), writeEnabled: z.boolean() }),
      z.object({ kind: z.literal("headless-filesystem"), atomicCas: z.literal(false), writeEnabled: z.literal(false) }),
    ])),
    limits: z.object({ markdownOnly: z.literal(true) }),
    // Unknown shapes are dropped, never fatal: they only withdraw the capability.
    datePreparation: DatePreparationStatusSchema.optional().catch(undefined),
    effectFence: z
      .object({
        contractVersion: z.literal(1),
        supported: z.literal(true),
        epoch: z.string().uuid(),
      })
      .passthrough()
      .optional(),
    settlement: z
      .object({
        contractVersion: z.literal(1),
        modifiedTimeFrontmatter: z.object({
          integrations: z
            .array(
              z.object({
                pluginId: DatePluginIdSchema,
                propertyName: FrontmatterPropertyNameSchema,
                settlementObservationDelayMs: z
                  .number()
                  .int()
                  .min(0)
                  .max(4 * 60 * 1000)
                  .optional(),
              }),
            )
            .max(3),
          utcOffsetMinutes: z
            .number()
            .int()
            .min(-14 * 60)
            .max(14 * 60),
        }),
      })
      .optional(),
    protection: z
      .object({
        contractVersion: z.literal(1),
        frontmatterDateProperties: z.object({
          integrations: z
            .array(
              z
                .object({
                  pluginId: DatePluginIdSchema,
                  createdPropertyName: FrontmatterPropertyNameSchema.optional(),
                  modifiedPropertyName:
                    FrontmatterPropertyNameSchema.optional(),
                  viewedPropertyName: FrontmatterPropertyNameSchema.optional(),
                })
                .refine(
                  (integration) =>
                    integration.createdPropertyName !== undefined ||
                    integration.modifiedPropertyName !== undefined ||
                    integration.viewedPropertyName !== undefined,
                ),
            )
            .max(3),
          unsupportedIntegrations: z
            .array(
              z.object({
                pluginId: DatePluginIdSchema,
                activeRoles: z.array(DatePropertyRoleSchema).min(1).max(3),
              }),
            )
            .max(3)
            .optional(),
        }),
      })
      .optional(),
  })
  .passthrough();

const ReadSchema = z
  .object({
    dateManagement: z.object({ managed: z.boolean(), reason: z.string().optional() }).optional(),
    ok: z.literal(true),
    contractVersion: z.literal(1),
    path: z.string().min(1),
    content: z.string(),
    sha256: z.string().regex(SHA256),
    size: z.number().int().nonnegative(),
    bindingFingerprint: z.string().regex(SHA256),
    completion: z.object({contractVersion: z.literal(1), kind: z.literal('fdm-completion-v1'),
      token: z.string().uuid(), epoch: z.string().uuid(), generation: z.number().int().nonnegative(), state: z.enum(['complete','pending'])})
      .refine(value => value.state !== 'complete' || value.generation > 0).optional(),
  })
  .passthrough();

const CasSchema = z
  .object({
    ok: z.literal(true),
    contractVersion: z.literal(1),
    path: z.string().min(1),
    beforeSha256: z.string().regex(SHA256),
    afterSha256: z.string().regex(SHA256),
    size: z.number().int().nonnegative(),
    bindingFingerprint: z.string().regex(SHA256),
    completionToken: z.string().uuid().optional(),
  })
  .passthrough();

/**
 * True only when the Bridge advertises the file-stat provenance of date
 * preparation (Atomic Write Bridge 0.9.2, contract version 1). Without it an
 * added creation date cannot be qualified and no preparation is started.
 */
export function atomicWriteFileStatProvenance(status: unknown): boolean {
  const parsed = StatusSchema.safeParse(status);
  const datePreparation = parsed.success ? parsed.data.datePreparation : undefined;
  return datePreparation?.contractVersion === 1 && datePreparation.supported === true &&
    datePreparation.fileStatProvenance?.contractVersion === 1;
}

/** The Bridge effect-fence epoch, when the Bridge can check tokens at the effect point. */
export function effectFenceEpoch(status: unknown): string | undefined {
  const version = (status as { plugin?: { version?: unknown } } | null)?.plugin?.version;
  if (!supportedAtomicBridgeVersion(version)) return undefined;
  const fence = (status as { effectFence?: unknown } | null)?.effectFence;
  if (!fence || typeof fence !== "object") return undefined;
  const value = fence as Record<string, unknown>;
  return value.contractVersion === 1 && value.supported === true &&
    typeof value.epoch === "string" && z.string().uuid().safeParse(value.epoch).success
    ? value.epoch
    : undefined;
}

// An in-process, one-use marker issued only by the trusted policy wrapper.
// Never trust caller/upstream error properties as evidence of non-dispatch.
const preDispatchErrors = new WeakSet<Error>();
export function markAtomicWritePreDispatchError(error: unknown): Error {
  const failure =
    error instanceof Error
      ? error
      : new Error("Atomic-write pre-dispatch check failed.");
  preDispatchErrors.add(failure);
  return failure;
}

export interface AtomicWriteBackend {
  status(): Promise<AtomicWriteStatusResponse<"obsidian-vault-process" | "headless-filesystem">>;
  read(payload: AtomicWriteReadRequest): Promise<AtomicWriteReadResponse>;
  inspectFrontmatterFormat?(yaml: string): Promise<unknown>;
  /** The lines that replace one task line, or a refusal. Never writes. */
  toggleTask?(payload: { path: string; line: string; done: boolean; bindingFingerprint: string }): Promise<unknown>;
  prepareDate?(payload: { contractVersion: 1; path: string; expectedSha256: string; bindingFingerprint: string;
    fence?: { contractVersion: 1; epoch: string; attemptId: string } }): Promise<AtomicWriteReadResponse>;
  resolveEffectFence?(payload: EffectFenceResolveRequest): Promise<EffectFenceResolveResponse>;
  replace(payload: AtomicWriteCasRequest): Promise<AtomicWriteCasResponse>;
}

export type ObsidianNoteReplacePlanInput = {
  path: string;
  nextContent: string;
  idempotencyKey: string;
  datePreparation?: OperationReceipt["datePreparation"];
  frontmatterFormat?: OperationReceipt["frontmatterFormat"];
  frontmatterChanges?: OperationReceipt["frontmatterChanges"];
  expectedBeforeSha256?: string;
  expectedBindingFingerprint?: string;
  idempotencyIdentity?: string;
  projection?: ObsidianNoteReplaceProjection;
};

export type ObsidianNoteReplaceAdapterOptions = {
  headlessPlanner?: HeadlessMarkdownPlanner;
  modifiedTimeProtectedKeys?: readonly string[];
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
};

function normalizedKey(value: string): string {
  return value.trim().toLowerCase();
}

function hasSettlementObservationDelay<
  T extends { settlementObservationDelayMs?: number },
>(value: T): value is T & { settlementObservationDelayMs: number } {
  return value.settlementObservationDelayMs !== undefined;
}

function effectiveProtectedFrontmatterKeysFromStatus(
  status: z.infer<typeof StatusSchema>,
  configuredKeys: readonly string[],
): string[] {
  const keys = new Map<string, string>();
  const add = (value: string | undefined): void => {
    if (!value) return;
    const normalized = normalizedKey(value);
    if (normalized && !keys.has(normalized)) keys.set(normalized, value);
  };
  configuredKeys.forEach(add);
  status.settlement?.modifiedTimeFrontmatter.integrations.forEach(
    (integration) => add(integration.propertyName),
  );
  status.protection?.frontmatterDateProperties.integrations.forEach(
    (integration) => {
      add(integration.createdPropertyName);
      add(integration.modifiedPropertyName);
      add(integration.viewedPropertyName);
    },
  );
  return [...keys.values()];
}

export function effectiveAtomicWriteProtectedFrontmatterKeys(
  status: unknown,
  configuredKeys: readonly string[],
): string[] {
  return effectiveProtectedFrontmatterKeysFromStatus(
    StatusSchema.parse(status),
    configuredKeys,
  );
}

export type AtomicWriteDateProtection = {
  createdPropertyNames: string[];
  unsupportedModifiedPropertyNames: string[];
  unsupportedIntegrations: Array<{
    pluginId: z.infer<typeof DatePluginIdSchema>;
    activeRoles: Array<z.infer<typeof DatePropertyRoleSchema>>;
  }>;
};

export function effectiveAtomicWriteDateProtection(
  status: unknown,
): AtomicWriteDateProtection {
  const parsed = StatusSchema.parse(status);
  const settlementIntegrations = new Set(
    (parsed.settlement?.modifiedTimeFrontmatter.integrations ?? [])
      .filter(hasSettlementObservationDelay)
      .map(
        (integration) =>
          `${integration.pluginId}\u0000${normalizedKey(integration.propertyName)}`,
      ),
  );
  const created = new Map<string, string>();
  const unsupportedModified = new Map<string, string>();
  const unsupportedIntegrations = new Map<
    z.infer<typeof DatePluginIdSchema>,
    Set<z.infer<typeof DatePropertyRoleSchema>>
  >();
  for (const integration of parsed.protection?.frontmatterDateProperties
    .unsupportedIntegrations ?? []) {
    const roles =
      unsupportedIntegrations.get(integration.pluginId) ??
      new Set<z.infer<typeof DatePropertyRoleSchema>>();
    integration.activeRoles.forEach((role) => roles.add(role));
    unsupportedIntegrations.set(integration.pluginId, roles);
  }
  for (const integration of parsed.protection?.frontmatterDateProperties
    .integrations ?? []) {
    if (integration.createdPropertyName) {
      created.set(
        normalizedKey(integration.createdPropertyName),
        integration.createdPropertyName,
      );
    }
    if (
      integration.modifiedPropertyName &&
      !settlementIntegrations.has(
        `${integration.pluginId}\u0000${normalizedKey(integration.modifiedPropertyName)}`,
      )
    ) {
      unsupportedModified.set(
        normalizedKey(integration.modifiedPropertyName),
        integration.modifiedPropertyName,
      );
    }
  }
  return {
    createdPropertyNames: [...created.values()],
    unsupportedModifiedPropertyNames: [...unsupportedModified.values()],
    unsupportedIntegrations: [...unsupportedIntegrations.entries()].map(
      ([pluginId, activeRoles]) => ({
        pluginId,
        activeRoles: [...activeRoles.values()],
      }),
    ),
  };
}

function settlementPolicy(
  status: z.infer<typeof StatusSchema>,
  protectedKeys: readonly string[],
): ModifiedTimeSettlementPolicy | undefined {
  const advertised = status.settlement?.modifiedTimeFrontmatter;
  if (!advertised) return undefined;
  if (
    advertised.integrations.some(
      (integration) => integration.settlementObservationDelayMs === undefined,
    )
  ) {
    throw new McpError(
      BaseErrorCode.FORBIDDEN,
      "The Atomic Write Bridge does not advertise a bounded settlement observation delay. Upgrade the Bridge to 0.3.0 or later before governed writes.",
      { reason: "atomic_write_settlement_delay_missing" },
    );
  }
  const dateProtections =
    status.protection?.frontmatterDateProperties.integrations ?? [];
  // A settlement property is safe only when it is exclusively a modified
  // property across the complete supported integration set.  Comparing the
  // plugin id here would allow two plugins to claim the same normalized key
  // with different roles, making the observed post-CAS change ambiguous.
  const createdOrViewedPropertyNames = new Set(
    dateProtections.flatMap((protection) =>
      [protection.createdPropertyName, protection.viewedPropertyName]
        .filter((name): name is string => Boolean(name))
        .map(normalizedKey),
    ),
  );
  const hasExactModifiedRoleBinding = (
    settlementIntegration: (typeof advertised.integrations)[number],
  ): boolean => {
    const settlementPropertyName = normalizedKey(
      settlementIntegration.propertyName,
    );
    const matchingModifiedRoles = dateProtections.filter(
      (protection) =>
        protection.pluginId === settlementIntegration.pluginId &&
        normalizedKey(protection.modifiedPropertyName ?? "") ===
          settlementPropertyName,
    );
    if (matchingModifiedRoles.length !== 1) return false;
    return !createdOrViewedPropertyNames.has(settlementPropertyName);
  };
  if (
    advertised.integrations.some(
      (integration) => !hasExactModifiedRoleBinding(integration),
    )
  ) {
    throw new McpError(
      BaseErrorCode.FORBIDDEN,
      "The Atomic Write Bridge did not provide an unambiguous modified-time settlement role binding.",
      { reason: "atomic_write_settlement_role_binding_missing" },
    );
  }
  const protectedSet = new Set(
    effectiveProtectedFrontmatterKeysFromStatus(status, protectedKeys)
      .map(normalizedKey)
      .filter(Boolean),
  );
  const integrations = advertised.integrations
    .filter(hasSettlementObservationDelay)
    .filter((integration) =>
      protectedSet.has(normalizedKey(integration.propertyName)),
    );
  if (integrations.length === 0) return undefined;
  return {
    contractVersion: 1,
    integrations,
    utcOffsetMinutes: advertised.utcOffsetMinutes,
  };
}

function sameSettlementPolicy(
  left: ModifiedTimeSettlementPolicy | undefined,
  right: ModifiedTimeSettlementPolicy | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function hasBoundedSettlementObservationDelays(
  policy: ModifiedTimeSettlementPolicy | undefined,
): boolean {
  return (
    policy === undefined ||
    policy.integrations.every((integration) => {
      const delay: unknown = integration.settlementObservationDelayMs;
      return (
        typeof delay === "number" &&
        Number.isInteger(delay) &&
        delay >= 0 &&
        delay <= 4 * 60 * 1000
      );
    })
  );
}

const TARGET_CHANGED = "The atomic-write backend instance or logical target changed.";
/** The Bridge that answered an unattended observation serves another vault: that says nothing about this row. */
class ForeignTargetError extends Error {}

function sameBackendTarget(
  plan: ObsidianNoteReplacePlan,
  read: z.infer<typeof ReadSchema>,
): boolean {
  return (
    read.bindingFingerprint === plan.bindingFingerprint &&
    read.path === plan.path
  );
}

function planRef(profile: AtomicResourceProfile, operationId: string): string {
  return `${profile.planRefPrefix}${operationId}`;
}

function operationIdFromRef(
  profile: AtomicResourceProfile,
  reference: string,
): string {
  if (!reference.startsWith(profile.planRefPrefix)) {
    throw new Error(
      `The operation plan reference is not a ${profile.operationKind} plan.`,
    );
  }
  const operationId = reference.slice(profile.planRefPrefix.length);
  if (!z.string().uuid().safeParse(operationId).success) {
    throw new Error(
      `The ${profile.operationKind} plan reference is malformed.`,
    );
  }
  return operationId;
}

function state(plan: ObsidianNoteReplacePlan): {
  phase: OperationPhase;
  outcome: OperationOutcome | null;
} {
  if (plan.status === "planned") return { phase: "planned", outcome: null };
  if (plan.status === "applying") return { phase: "applying", outcome: null };
  return { phase: "terminal", outcome: plan.status };
}

function planDigest(
  profile: AtomicResourceProfile,
  plan: ObsidianNoteReplacePlan,
): string {
  return operationDigest({
    ...(plan.datePreparation ? { datePreparation: plan.datePreparation } : {}),
    ...(plan.frontmatterFormat ? { frontmatterFormat: plan.frontmatterFormat } : {}),
    ...(plan.frontmatterChanges ? { frontmatterChanges: plan.frontmatterChanges } : {}),
    ...(plan.headlessMarkdown ? { headlessMarkdown: plan.headlessMarkdown } : {}),
    contractVersion: OPERATION_RUNTIME_CONTRACT_VERSION,
    operationKind: profile.operationKind,
    operationId: plan.operationId,
    idempotencyKey: plan.idempotencyKey,
    backendBinding: plan.bindingFingerprint,
    path: plan.path,
    beforeSha256: plan.beforeSha256,
    // The sealed bytes: the plan's digest does not change when its application sets the date values.
    afterSha256: plan.headlessDates?.sealedSha256 ?? plan.afterSha256,
    requestDigest: plan.requestDigest,
    ...(plan.idempotencyIdentity
      ? { idempotencyIdentity: plan.idempotencyIdentity }
      : {}),
    ...(plan.projection
      ? { projectionDigest: operationDigest(plan.projection) }
      : {}),
  });
}

export type SettlementCompletionMode = "deferred" | "verified";

/** Epochs seen for operations whose completion is still awaited. */
const observedCompletionEpochs = new Map<string, string>();
const CURRENT_COMPLETION_ADD_ON = 3;
/** The add-on for Frontmatter Date Manager writes its version in its epoch, a version 8 UUID. A random UUID comes from an earlier one. */
function completionAddOnNotice(plan: ObsidianNoteReplacePlan): Pick<OperationReceipt["postflight"], "completionAddOn"> {
  const proved = plan.effectProof?.kind === "fdm-completion-v1" ? plan.effectProof.details?.epoch : undefined;
  const epoch = typeof proved === "string" ? proved : observedCompletionEpochs.get(plan.operationId);
  if (!epoch || (epoch[14] === "8" && Number.parseInt(epoch.slice(15, 18), 16) >= CURRENT_COMPLETION_ADD_ON)) return {};
  return { completionAddOn: { state: "outdated",
    message: "Le module de fin de traitement installé dans Frontmatter Date Manager est ancien : une modification de propriété seule peut rester en attente cinq minutes. Demandez au propriétaire du coffre de le remplacer : node scripts/install-fdm-completion.mjs install (docs/fdm-completion.md)." } };
}

function receipt(
  profile: AtomicResourceProfile,
  plan: ObsidianNoteReplacePlan,
): OperationReceipt {
  const current = state(plan);
  const terminal = current.phase === "terminal";
  const recoverable =
    plan.status === "applying" || plan.status === "outcome_unknown";
  const digest = planDigest(profile, plan);
  const settlementCheckAt =
    plan.modifiedTimeSettlementPolicy &&
    plan.settlementObservationStartedAtEpochMs !== undefined &&
    (plan.status === "applying" || plan.status === "outcome_unknown") &&
    hasBoundedSettlementObservationDelays(plan.modifiedTimeSettlementPolicy)
      ? plan.settlementObservationStartedAtEpochMs +
        Math.max(
          0,
          ...plan.modifiedTimeSettlementPolicy.integrations.map(
            (i) => i.settlementObservationDelayMs,
          ),
        )
      : undefined;
  const committedSha256 =
    plan.modifiedTimeSettlementEvidence?.observedSha256 ?? plan.afterSha256;
  return {
    contractVersion: OPERATION_RUNTIME_CONTRACT_VERSION,
    operationId: plan.operationId,
    idempotencyKey: plan.idempotencyKey,
    operationKind: profile.operationKind,
    planRef: planRef(profile, plan.operationId),
    planDigest: digest,
    ...(plan.datePreparation ? { datePreparation: plan.datePreparation } : {}),
    ...(plan.frontmatterFormat ? { frontmatterFormat: plan.frontmatterFormat } : {}),
    ...(plan.frontmatterChanges ? { frontmatterChanges: plan.frontmatterChanges } : {}),
    ...(receiptDateRewrite(plan) ? { dateRewrite: receiptDateRewrite(plan) } : {}),
    phase: current.phase,
    outcome: current.outcome,
    ...(headlessNoteReplaceRefusal(plan) ? { refusal: headlessNoteReplaceRefusal(plan) } : {}),
    ...(plan.status === "rejected" && plan.failure === NOTE_WRITE_BRIDGE_UPGRADE_REQUIRED
      ? {
          refusal: {
            reasonCode: NOTE_WRITE_BRIDGE_UPGRADE_REQUIRED,
            message: "Mettez à jour Atomic Write Bridge vers la version 0.10.1 ou plus récente, puis créez un nouveau plan avec une nouvelle clé d’idempotence.",
            mutationMayHaveApplied: false as const,
          },
        }
      : {}),
    ...undoCaptureRefusal(plan),
    backend: {
      kind: plan.headlessMarkdown ? "headless-filesystem" : profile.backendKind,
      bindingFingerprint: plan.bindingFingerprint,
    },
    target: { kind: profile.targetKind, logicalRef: plan.path },
    beforeProof: {
      kind: profile.beforeProofKind,
      digest: operationDigest({
        path: plan.path,
        sha256: plan.beforeSha256,
        bindingFingerprint: plan.bindingFingerprint,
      }),
      details: { sha256: plan.beforeSha256 },
    },
    ...(plan.status === "committed"
      ? {
          afterProof: {
            kind: profile.afterProofKind,
            digest: operationDigest({
              path: plan.path,
              sha256: committedSha256,
              bindingFingerprint: plan.bindingFingerprint,
            }),
            details: {
              sha256: committedSha256,
              ...(plan.effectProof?.kind === 'fdm-completion-v1' ? {
                completionKind: plan.effectProof.kind,
                completionDigest: plan.effectProof.digest,
                completionEpoch: plan.effectProof.details?.epoch ?? null,
                completionGeneration: plan.effectProof.details?.generation ?? null,
              } : {}),
              ...(plan.modifiedTimeSettlementEvidence
                ? {
                    sealedSha256: plan.afterSha256,
                    settlementKind: plan.modifiedTimeSettlementEvidence.kind,
                    settlementPropertyName:
                      plan.modifiedTimeSettlementEvidence.propertyName,
                    settlementPluginId:
                      plan.modifiedTimeSettlementEvidence.pluginId,
                    settlementObservedAt:
                      plan.modifiedTimeSettlementEvidence.observedAt,
                    ...(plan.modifiedTimeSettlementEvidence.frontmatterRewritten
                      ? { settlementFrontmatterRewritten: true } : {}),
                    ...(plan.modifiedTimeSettlementEvidence
                      .authorizedFrontmatterFormatKeys
                      ? {
                          settlementAuthorizedFormatKeyCount:
                            plan.modifiedTimeSettlementEvidence
                              .authorizedFrontmatterFormatKeys.length,
                        }
                      : {}),
                  }
                : {}),
            },
          },
        }
      : {}),
    postflight: {
      ...(settlementCheckAt !== undefined
        ? {
            reason: "modified_time_settlement" as const,
            checkAfter: new Date(plan.settlementDeferred?.completionToken
              ? Date.now() + 250 : settlementCheckAt).toISOString(),
          }
        : {}),
      status:
        plan.status === "committed"
          ? "verified"
          : plan.status === "applying"
            ? "pending"
            : terminal
              ? "unverified"
              : "not_started",
      ...completionAddOnNotice(plan),
    },
    admittedAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    ...(terminal ? { terminalAt: plan.updatedAt } : {}),
    ...(recoverable ? { recoveryRef: planRef(profile, plan.operationId) } : {}),
    recoveryAllowed: recoverable,
    applyAllowed: plan.status === "planned" && (!plan.headlessMarkdown
      || (isHeadlessReplacement(plan.headlessMarkdown.family) && headlessMarkdownPublishable(plan.headlessMarkdown)
        && !headlessPatchOutdated(plan.headlessMarkdown) && !isReadOnlyFile(plan.path))),
  };
}

function validateInput(
  profile: AtomicResourceProfile,
  input: ObsidianNoteReplacePlanInput,
): void {
  if (
    !input.path ||
    !input.path.toLowerCase().endsWith(profile.requiredExtension)
  ) {
    throw new Error(`path must identify a ${profile.targetLabel}.`);
  }
  assertVisibleVaultWritePath(input.path);
  if (!input.idempotencyKey.trim()) {
    throw new Error("idempotencyKey is required.");
  }
  if (Buffer.byteLength(input.nextContent, "utf8") > 5 * 1024 * 1024) {
    throw new Error("nextContent exceeds the bridge limit.");
  }
  for (const [name, value] of [
    ["expectedBeforeSha256", input.expectedBeforeSha256],
    ["expectedBindingFingerprint", input.expectedBindingFingerprint],
    ["idempotencyIdentity", input.idempotencyIdentity],
  ] as const) {
    if (value !== undefined && !SHA256.test(value)) {
      throw new Error(name + " must be a lowercase SHA-256 digest.");
    }
  }
  if (input.projection) {
    if (
      input.projection.contractVersion !== 1 ||
      !input.projection.kind ||
      input.projection.kind.length > 128 ||
      !input.projection.publicIdempotencyKey ||
      input.projection.publicIdempotencyKey.length > 256 ||
      !SHA256.test(input.projection.intentDigest) ||
      input.projection.intentDigest !== input.idempotencyIdentity
    ) {
      throw new Error(
        "projection metadata is malformed or not bound to the idempotency identity.",
      );
    }
    if (
      Buffer.byteLength(JSON.stringify(input.projection), "utf8") >
      128 * 1024
    ) {
      throw new Error("projection metadata exceeds the private journal limit.");
    }
  }
}

export class ObsidianNoteReplaceOperationAdapter
  implements OperationAdapter<ObsidianNoteReplacePlanInput>
{
  readonly operationKind: string;

  constructor(
    private readonly backend: AtomicWriteBackend,
    private readonly journal: ObsidianNoteReplaceJournal,
    private readonly profile: AtomicResourceProfile = NOTE_PROFILE,
    private readonly options: ObsidianNoteReplaceAdapterOptions = {},
  ) {
    this.operationKind = profile.operationKind;
  }

  private replayIfDurableWinner(
    input: ObsidianNoteReplacePlanInput,
    afterSha256: string,
  ): OperationReceipt | undefined {
    const existing = this.journal.getByIdempotencyKey(input.idempotencyKey);
    if (!existing) return undefined;
    const identityBound =
      existing.idempotencyIdentity !== undefined ||
      input.idempotencyIdentity !== undefined;
    const matches = identityBound
      ? existing.path === input.path &&
        existing.idempotencyIdentity !== undefined &&
        existing.idempotencyIdentity === input.idempotencyIdentity
      : existing.path === input.path && existing.afterSha256 === afterSha256;
    if (!matches) throw noteReplaceIdempotencyConflict();
    return receipt(this.profile, existing);
  }

  async plan(input: ObsidianNoteReplacePlanInput): Promise<OperationReceipt> {
    validateInput(this.profile, input);
    const afterSha256 = createHash("sha256")
      .update(input.nextContent, "utf8")
      .digest("hex");
    const initialReplay = this.replayIfDurableWinner(input, afterSha256);
    if (initialReplay) return initialReplay;
    let status;
    try {
      status = StatusSchema.parse(await this.backend.status());
    } catch (error) {
      const replay = this.replayIfDurableWinner(input, afterSha256);
      if (replay) return replay;
      throw error;
    }
    const statusReplay = this.replayIfDurableWinner(input, afterSha256);
    if (statusReplay) return statusReplay;
    if (!status.backend.writeEnabled && !this.options.headlessPlanner) {
      const replay = this.replayIfDurableWinner(input, afterSha256);
      if (replay) return replay;
      throw writeSwitchRefusal(this.profile.writesDisabledReason);
    }
    let read;
    try {
      read = ReadSchema.parse(
        await this.backend.read({ contractVersion: 1, path: input.path }),
      );
    } catch (error) {
      const replay = this.replayIfDurableWinner(input, afterSha256);
      if (replay) return replay;
      throw error;
    }
    const readReplay = this.replayIfDurableWinner(input, afterSha256);
    if (readReplay) return readReplay;
    if (
      read.bindingFingerprint !== status.backend.bindingFingerprint ||
      read.path !== input.path
    ) {
      const replay = this.replayIfDurableWinner(input, afterSha256);
      if (replay) return replay;
      throw new Error(
        "Atomic-write backend identity or target changed during planning.",
      );
    }
    if (
      input.expectedBeforeSha256 !== undefined &&
      read.sha256 !== input.expectedBeforeSha256
    ) {
      const replay = this.replayIfDurableWinner(input, afterSha256);
      if (replay) return replay;
      throw new McpError(
        BaseErrorCode.CONFLICT,
        `The ${this.profile.targetLabel} changed after the domain projection was compiled.`,
      );
    }
    if (
      input.expectedBindingFingerprint !== undefined &&
      read.bindingFingerprint !== input.expectedBindingFingerprint
    ) {
      const replay = this.replayIfDurableWinner(input, afterSha256);
      if (replay) return replay;
      throw new McpError(
        BaseErrorCode.CONFLICT,
        "The atomic-write backend changed after the domain projection was compiled.",
      );
    }
    const modifiedTimeSettlementPolicy = read.dateManagement?.managed === false ? undefined : settlementPolicy(
      status,
      this.options.modifiedTimeProtectedKeys ?? [],
    );
    const pluginRewrite = this.profile === NOTE_PROFILE && modifiedTimeSettlementPolicy?.integrations.length
      ? await this.pluginRewrite(input.nextContent, read.bindingFingerprint) : undefined;
    const frontmatterChanges = [...(input.frontmatterChanges ?? []), ...(pluginRewrite
      ? [{ cause: "date_plugin_rewrite" as const, plugins: modifiedTimeSettlementPolicy!.integrations.map(item => item.pluginId), ...pluginRewrite.loss }] : [])];
    // Bind every configured/dynamic protected date/key at admission. Older
    // plans without this sealed list keep their original strict settlement.
    const allowsProjectedFormatting =
      input.projection?.kind === "obsidian.frontmatter.patch" ||
      (input.projection?.kind === "obsidian.text.patch" &&
        Object.hasOwn(input.projection, "frontmatterProof"));
    const sealedProjection = allowsProjectedFormatting
      ? {
          ...input.projection!,
          normalizationProtectedFrontmatterKeys:
            effectiveProtectedFrontmatterKeysFromStatus(
              status,
              this.options.modifiedTimeProtectedKeys ?? [],
            ),
        }
      : input.projection;
    const family = input.projection?.kind === "obsidian.text.patch" ? "text-patch"
      : input.projection?.kind === "obsidian.frontmatter.patch" ? "frontmatter-patch" : "note-replace";
    const sealed = await this.options.headlessPlanner?.seal(
      family, input.path, input.nextContent, read.sha256, input.idempotencyIdentity ?? afterSha256,
      family === "text-patch" && !!input.projection && Object.hasOwn(input.projection, "frontmatterProof"),
    );
    const nextContent = sealed?.content ?? input.nextContent;
    const finalSha256 = sealed ? createHash("sha256").update(nextContent, "utf8").digest("hex") : afterSha256;
    const requestDigest = operationDigest({
      ...(sealed ? { headlessMarkdown: sealed.proof } : {}),
      operationKind: this.operationKind,
      path: input.path,
      beforeSha256: read.sha256,
      afterSha256: finalSha256,
      ...(input.frontmatterFormat ? { frontmatterFormat: input.frontmatterFormat } : {}),
      ...(pluginRewrite ? { pluginFrontmatter: pluginRewrite.yaml } : {}),
      bindingFingerprint: read.bindingFingerprint,
      ...(input.idempotencyIdentity
        ? { idempotencyIdentity: input.idempotencyIdentity }
        : {}),
      ...(sealedProjection
        ? { projectionDigest: operationDigest(sealedProjection) }
        : {}),
      ...(modifiedTimeSettlementPolicy
        ? {
            modifiedTimeSettlementPolicy,
          }
        : {}),
    });
    return receipt(
      this.profile,
      this.journal.create({
        idempotencyKey: input.idempotencyKey,
        requestDigest,
        ...(input.datePreparation ? { datePreparation: input.datePreparation } : {}),
        ...(input.frontmatterFormat ? { frontmatterFormat: input.frontmatterFormat } : {}),
        ...(frontmatterChanges.length ? { frontmatterChanges } : {}),
        ...(pluginRewrite ? { pluginFrontmatter: pluginRewrite.yaml } : {}),
        ...(input.idempotencyIdentity
          ? { idempotencyIdentity: input.idempotencyIdentity }
          : {}),
        ...(sealedProjection ? { projection: sealedProjection } : {}),
        path: input.path,
        beforeSha256: read.sha256,
        afterSha256: finalSha256,
        nextContent,
        ...(sealed ? { headlessMarkdown: sealed.proof } : {}),
        bindingFingerprint: read.bindingFingerprint,
        ...(modifiedTimeSettlementPolicy
          ? { modifiedTimeSettlementPolicy }
          : {}),
      }),
    );
  }

  async apply(
    reference: string,
    idempotencyKey: string,
    completionMode: SettlementCompletionMode = "verified",
  ): Promise<OperationReceipt> {
    const plan = this.required(reference, idempotencyKey);
    if (plan.headlessMarkdown || this.options.headlessPlanner) {
      return receipt(this.profile, await applyHeadlessNoteReplace(this.journal, this.headlessReplacement(plan), plan));
    }
    if (plan.status === "committed") return receipt(this.profile, plan);
    if (plan.status !== "planned") {
      if (plan.status === "applying") {
        // A second caller may be observing a live executor. Reconcile only
        // terminal proof; never classify an in-flight apply as interrupted.
        return receipt(
          this.profile,
          await this.reconcileForMode(plan, completionMode),
        );
      }
      return receipt(this.profile, plan);
    }
    // A switch turned off since the plan leaves the plan usable. Anything else
    // is judged by `execute`, which reads the status again once it owns the plan.
    const before = await this.readStatus().then((status) => ({ status }), (error: unknown) => ({ error }));
    if ("status" in before && !before.status.backend.writeEnabled &&
        before.status.backend.bindingFingerprint === plan.bindingFingerprint) {
      // Another caller may have taken the plan during that read: only a plan
      // still in `planned` proves that nothing was changed.
      const current = this.required(reference);
      if (current.status !== "planned") return receipt(this.profile, current);
      throw writeSwitchRefusal(this.profile.writesDisabledReason);
    }
    let applying: ObsidianNoteReplacePlan;
    try {
      applying = this.journal.transition(
        plan.operationId,
        ["planned"],
        "applying",
      );
    } catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      const current = this.journal.get(plan.operationId);
      if (!current) throw error;
      return receipt(this.profile, current);
    }
    return receipt(
      this.profile,
      await this.execute(applying, false, completionMode, "error" in before ? before : undefined),
    );
  }

  private async readStatus() {
    return StatusSchema.parse(await this.backend.status());
  }

  /**
   * `status` for a row nobody asked about. An explicit caller may learn that the target changed; here the open vault
   * is incidental, so another vault leaves the row as it is. `conclusive` is true once the note was read after its
   * sealed delay: observing the same row again would teach nothing more.
   */
  async observeUnattended(reference: string): Promise<{ receipt: OperationReceipt; conclusive: boolean }> {
    const plan = this.required(reference);
    const remaining = this.modifiedTimeSettlementObservationRemainingMs(plan);
    const tokenLive = plan.settlementDeferred?.completionToken !== undefined && !this.completionTokenExpired(plan);
    // An infinite delay was never sealed: no later moment is worth waiting for.
    const due = !tokenLive && (remaining === 0 || !Number.isFinite(remaining));
    try {
      return { receipt: await this.status(reference, true), conclusive: due };
    } catch (error) {
      if (!due || !(error instanceof McpError) || error.code !== BaseErrorCode.NOT_FOUND) throw error;
      return { receipt: receipt(this.profile, this.required(reference)), conclusive: true };
    }
  }

  private completionTokenExpired(plan: ObsidianNoteReplacePlan): boolean {
    return (this.options.now ?? Date.now)() - (plan.settlementObservationStartedAtEpochMs ?? 0) >= 300_000;
  }

  async status(reference: string, unattended = false): Promise<OperationReceipt> {
    const plan = this.required(reference);
    if (isHeadlessReplacement(plan.headlessMarkdown?.family) && this.options.headlessPlanner) {
      const settled = await reconcileHeadlessNoteReplace(this.journal, this.options.headlessPlanner, plan);
      const answer = receipt(this.profile, settled);
      return answer.applyAllowed && await this.options.headlessPlanner.addsCreationDate(settled).catch(() => false)
        ? { ...answer, applyAllowed: false, refusal: headlessSealedDatesRefusal() } : answer;
    }
    if (plan.status === "applying" || plan.status === "outcome_unknown") {
      try {
        return receipt(this.profile, await this.reconcile(plan, undefined, undefined, unattended));
      } catch (error) {
        if (error instanceof ForeignTargetError) throw error;
        const started = plan.settlementObservationStartedAtEpochMs;
        if (plan.status === "applying" && plan.settlementDeferred && started !== undefined &&
            (this.options.now ?? Date.now)() - started >= 300_000) {
          return receipt(this.profile, this.uncertain(plan, "Deferred postflight observation was unavailable beyond its bounded lifetime.", this.requiredExecutionAttemptId(plan)));
        }
        throw error;
      }
    }
    return receipt(this.profile, plan);
  }

  /** Only a change of an existing note whose families are published; every other headless plan stays refused. */
  private headlessReplacement(plan: ObsidianNoteReplacePlan) {
    const planner = this.options.headlessPlanner;
    const seal = plan.headlessMarkdown;
    if (!planner || !isHeadlessReplacement(seal?.family) || !headlessMarkdownPublishable(seal)) {
      // One patch family alone publishes its apply tool, which can then receive a composed plan it must not publish.
      if (planner && seal?.composedFrontmatter) throw new McpError(BaseErrorCode.FORBIDDEN,
        "This plan changes the body and the frontmatter: applying it needs both text-patch and frontmatter-patch in OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES.",
        { reasonCode: "headless_markdown_plan_forbidden", retryable: false, ...(plan.status === "planned" ? { mutationMayHaveApplied: false } : {}) });
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Headless Markdown publication is unavailable.");
    }
    return planner;
  }

  async recover(
    reference: string,
    idempotencyKey: string,
    completionMode: SettlementCompletionMode = "verified",
  ): Promise<OperationReceipt> {
    let plan = this.required(reference, idempotencyKey);
    if (plan.headlessMarkdown || this.options.headlessPlanner) {
      return receipt(this.profile, await recoverHeadlessNoteReplace(this.journal, this.headlessReplacement(plan), plan));
    }
    if (plan.status === "committed") return receipt(this.profile, plan);
    if (plan.status !== "applying" && plan.status !== "outcome_unknown") {
      return receipt(this.profile, plan);
    }
    if (
      !hasBoundedSettlementObservationDelays(plan.modifiedTimeSettlementPolicy)
    ) {
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "The sealed plan predates bounded settlement observation delays and cannot be recovered safely. Re-plan with Atomic Write Bridge 0.3.0 or later.",
        { reason: "sealed_settlement_delay_missing" },
      );
    }
    plan = await this.reconcileForMode(plan, completionMode);
    if (plan.status === "applying") {
      // A live executor still owns this plan. Only a persisted interruption
      // marker (outcome_unknown) authorizes exact-plan re-execution.
      return receipt(this.profile, plan);
    }
    if (plan.status !== "outcome_unknown") {
      return receipt(this.profile, plan);
    }
    plan = this.beginModifiedTimeSettlementObservationOrReload(plan);
    if (plan.status !== "outcome_unknown") {
      return receipt(this.profile, plan);
    }
    if (
      completionMode === "deferred" &&
      this.modifiedTimeSettlementObservationRemainingMs(plan) > 0
    ) {
      return receipt(this.profile, plan);
    }
    await this.awaitModifiedTimeSettlementObservation(plan);
    const read = ReadSchema.parse(
      await this.backend.read({ contractVersion: 1, path: plan.path }),
    );
    if (!sameBackendTarget(plan, read)) {
      return receipt(
        this.profile,
        this.transitionOrReload(
          plan,
          [plan.status],
          "conflict",
          "Recovery found a different backend instance or logical target.",
        ),
      );
    }
    if (read.sha256 === plan.afterSha256) {
      return receipt(
        this.profile,
        this.transitionOrReload(plan, [plan.status], "committed"),
      );
    }
    const settlement = this.modifiedTimeSettlement(plan, read.content);
    if (settlement) {
      return receipt(
        this.profile,
        this.commitWithModifiedTimeSettlementOrReload(plan, settlement),
      );
    }
    if (read.sha256 !== plan.beforeSha256) {
      return receipt(
        this.profile,
        this.uncertain(
          plan,
          "Recovery found a hash matching neither sealed proof after the original request may have been sent.",
        ),
      );
    }
    let applying: ObsidianNoteReplacePlan;
    try {
      applying = this.journal.transition(
        plan.operationId,
        [plan.status],
        "applying",
      );
    } catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      const current = this.journal.get(plan.operationId);
      if (!current) throw error;
      return receipt(this.profile, current);
    }
    return receipt(
      this.profile,
      await this.execute(applying, true, completionMode),
    );
  }

  private required(
    reference: string,
    idempotencyKey?: string,
  ): ObsidianNoteReplacePlan {
    const plan = this.journal.get(operationIdFromRef(this.profile, reference));
    if (!plan)
      throw new Error(`Unknown ${this.profile.operationKind} operation plan.`);
    if (
      idempotencyKey !== undefined &&
      plan.idempotencyKey !== idempotencyKey
    ) {
      throw new Error("The idempotency key does not match the sealed plan.");
    }
    return plan;
  }

  private async execute(
    plan: ObsidianNoteReplacePlan,
    recoveredFromUnknown: boolean,
    completionMode: SettlementCompletionMode,
    unreadableStatus?: { error: unknown },
  ): Promise<ObsidianNoteReplacePlan> {
    const executionAttemptId = this.requiredExecutionAttemptId(plan);
    let casDispatched = false;
    try {
      // The Bridge just failed to answer: do not wait for it a second time.
      if (unreadableStatus) throw unreadableStatus.error;
      const status = await this.readStatus();
      if (status.backend.bindingFingerprint !== plan.bindingFingerprint) {
        return this.transitionOrReload(
          plan,
          ["applying"],
          "rejected",
          "The atomic-write backend instance no longer matches the sealed plan.",
          executionAttemptId,
        );
      }
      if (!status.backend.writeEnabled) {
        return this.transitionOrReload(
          plan,
          ["applying"],
          "rejected",
          `Atomic ${this.profile.targetLabel} writes were disabled before apply.`,
          executionAttemptId,
        );
      }
      if (
        !sameSettlementPolicy(
          plan.modifiedTimeSettlementPolicy,
          settlementPolicy(
            status,
            this.options.modifiedTimeProtectedKeys ?? [],
          ),
        )
      ) {
        return this.transitionOrReload(
          plan,
          ["applying"],
          "rejected",
          "The configured modified-time settlement policy changed after planning.",
          executionAttemptId,
        );
      }
      // The token is durable before the request exists. An executor that no
      // longer owns the applying plan (interruption sweep, closure) stops here.
      const fenceEpoch = effectFenceEpoch(status);
      try {
        plan = this.journal.recordEffectAttempt(
          plan.operationId,
          executionAttemptId,
          fenceEpoch,
        );
      } catch (error) {
        if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
        return this.journal.get(plan.operationId) ?? plan;
      }
      casDispatched = true;
      const rawResult = await this.backend.replace({
        contractVersion: 1,
        path: plan.path,
        bindingFingerprint: plan.bindingFingerprint,
        expectedSha256: plan.beforeSha256,
        nextContent: plan.nextContent,
        ...(fenceEpoch
          ? { fence: { contractVersion: 1, epoch: fenceEpoch, attemptId: executionAttemptId } }
          : {}),
      });
      plan = this.beginModifiedTimeSettlementObservationOrReload(
        plan,
        executionAttemptId,
      );
      if (
        plan.status !== "applying" ||
        plan.executionOwner?.attemptId !== executionAttemptId
      ) {
        return plan;
      }
      const result = CasSchema.parse(rawResult);
      if (
        result.bindingFingerprint !== plan.bindingFingerprint ||
        result.path !== plan.path ||
        result.beforeSha256 !== plan.beforeSha256 ||
        result.afterSha256 !== plan.afterSha256
      ) {
        throw new Error(
          "Atomic-write postflight did not match the sealed plan.",
        );
      }
      if (plan.modifiedTimeSettlementPolicy) {
        const completionToken = this.profile.operationKind === "obsidian.note.replace" &&
          plan.modifiedTimeSettlementPolicy.integrations.length === 1 &&
          plan.modifiedTimeSettlementPolicy.integrations[0].pluginId === "frontmatter-date-manager"
            ? result.completionToken : undefined;
        if (
          this.modifiedTimeSettlementObservationRemainingMs(plan) > 0 &&
          (completionMode === "deferred" || completionToken)
        ) {
          plan = this.deferSettlementOrReload(
            plan, executionAttemptId, "postflight", recoveredFromUnknown, completionToken,
          );
          return completionMode === "verified"
            ? this.awaitCompletionWithinOriginalWindow(plan)
            : plan;
        }
        await this.awaitModifiedTimeSettlementObservation(plan);
        const reconciled = await this.reconcile(plan, executionAttemptId);
        if (reconciled.status !== "applying") return reconciled;
        return this.uncertain(
          plan,
          "The post-write observation did not reach either sealed proof.",
          executionAttemptId,
        );
      }
      return this.transitionOrReload(
        plan,
        ["applying"],
        "committed",
        undefined,
        executionAttemptId,
      );
    } catch (error) {
      if (error instanceof Error && preDispatchErrors.delete(error)) {
        casDispatched = false;
      }
      if (
        casDispatched &&
        plan.modifiedTimeSettlementPolicy &&
        plan.settlementObservationStartedAtEpochMs === undefined
      ) {
        plan = this.beginModifiedTimeSettlementObservationOrReload(
          plan,
          executionAttemptId,
        );
        if (
          plan.status !== "applying" ||
          plan.executionOwner?.attemptId !== executionAttemptId
        ) {
          return plan;
        }
      }
      const conflict =
        error instanceof McpError && error.code === BaseErrorCode.CONFLICT;
      if (conflict) {
        if (!casDispatched) {
          return this.transitionOrReload(
            plan,
            ["applying"],
            "conflict",
            error.details?.reasonCode === CONTENT_CHANGED ? CONTENT_CHANGED : error.message,
            executionAttemptId,
          );
        }
        if (
          completionMode === "deferred" &&
          this.modifiedTimeSettlementObservationRemainingMs(plan) > 0
        ) {
          return this.deferSettlementOrReload(
            plan,
            executionAttemptId,
            "cas_conflict",
            recoveredFromUnknown,
          );
        }
        let reconciled: ObsidianNoteReplacePlan;
        try {
          await this.awaitModifiedTimeSettlementObservation(plan);
          reconciled = await this.reconcileCasConflict(
            plan,
            executionAttemptId,
            recoveredFromUnknown,
          );
        } catch (reconciliationError) {
          return this.uncertain(
            plan,
            `CAS conflict reconciliation failed: ${reconciliationError instanceof Error ? reconciliationError.message : String(reconciliationError)}`,
            executionAttemptId,
          );
        }
        if (reconciled.status !== "applying") return reconciled;
        return this.transitionOrReload(
          plan,
          ["applying"],
          "conflict",
          CONTENT_CHANGED,
          executionAttemptId,
        );
      }
      // A first apply refused by the Bridge version check cannot have sent a CAS.
      // An earlier attempt may have written during recovery, so keep it uncertain.
      if (!recoveredFromUnknown && !casDispatched && error instanceof McpError &&
          error.details?.reasonCode === NOTE_WRITE_BRIDGE_UPGRADE_REQUIRED) {
        return this.transitionOrReload(
          plan,
          ["applying"],
          "rejected",
          NOTE_WRITE_BRIDGE_UPGRADE_REQUIRED,
          executionAttemptId,
        );
      }
      const unkept = casDispatched ? undefined : undoCaptureFailure(error);
      if (unkept) {
        // An earlier uncertain attempt may have written: this refusal then settles nothing.
        return recoveredFromUnknown
          ? this.uncertain(plan, unkept, executionAttemptId)
          : this.transitionOrReload(plan, ["applying"], "rejected", unkept, executionAttemptId);
      }
      // Likewise for a date plugin turned on after the plan: refused before the first CAS, nothing was sent.
      const datePluginTurnedOn =
        !recoveredFromUnknown && !casDispatched && error instanceof McpError &&
        error.details?.reasonCode === "atomic_write_creation_property_missing";
      const rejected = datePluginTurnedOn ||
        (error instanceof McpError && error.code === BaseErrorCode.FORBIDDEN);
      if (rejected) {
        return this.transitionOrReload(
          plan,
          ["applying"],
          "rejected",
          error.message,
          executionAttemptId,
        );
      }
      if (casDispatched) {
        if (
          completionMode === "deferred" &&
          this.modifiedTimeSettlementObservationRemainingMs(plan) > 0
        ) {
          return this.uncertain(
            plan,
            error instanceof Error ? error.message : String(error),
            executionAttemptId,
          );
        }
        await this.awaitModifiedTimeSettlementObservation(plan);
        const reconciled = await this.reconcile(plan, executionAttemptId).catch(
          () => plan,
        );
        if (reconciled.status !== "applying") {
          return reconciled;
        }
      }
      return this.uncertain(
        plan,
        error instanceof Error ? error.message : String(error),
        executionAttemptId,
      );
    }
  }

  private deferSettlementOrReload(
    plan: ObsidianNoteReplacePlan,
    executionAttemptId: string,
    kind: "postflight" | "cas_conflict",
    recoveredFromUnknown: boolean,
    completionToken?: string,
  ): ObsidianNoteReplacePlan {
    try {
      return this.journal.deferSettlement(
        plan.operationId,
        executionAttemptId,
        { kind, recoveredFromUnknown, ...(completionToken ? {completionToken} : {}) },
      );
    } catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      const current = this.journal.get(plan.operationId);
      if (!current) throw error;
      return current;
    }
  }

  private async reconcileCasConflict(
    plan: ObsidianNoteReplacePlan,
    executionAttemptId: string,
    recoveredFromUnknown: boolean,
    unattended = false,
  ): Promise<ObsidianNoteReplacePlan> {
    const read = ReadSchema.parse(
      await this.backend.read({ contractVersion: 1, path: plan.path }),
    );
    const matchesTarget = sameBackendTarget(plan, read);
    if (!matchesTarget && unattended) throw new ForeignTargetError();
    if (!matchesTarget) return this.transitionOrReload(plan, ["applying"], "conflict", TARGET_CHANGED, executionAttemptId);
    if (this.modifiedTimeSettlementObservationRemainingMs(plan) > 0) return plan;
    if (read.sha256 === plan.afterSha256) {
      return this.transitionOrReload(
        plan,
        ["applying"],
        "committed",
        undefined,
        executionAttemptId,
      );
    }
    const settlement = this.modifiedTimeSettlement(plan, read.content);
    if (settlement) {
      return this.commitWithModifiedTimeSettlementOrReload(
        plan,
        settlement,
        executionAttemptId,
      );
    }
    if (recoveredFromUnknown && read.sha256 !== plan.beforeSha256) {
      return this.uncertain(
        plan,
        "CAS conflict reconciliation found neither sealed hash after an earlier uncertain attempt.",
        executionAttemptId,
      );
    }
    return plan;
  }

  private async reconcileForMode(
    plan: ObsidianNoteReplacePlan,
    completionMode: SettlementCompletionMode,
  ): Promise<ObsidianNoteReplacePlan> {
    if (plan.settlementDeferred && completionMode === "verified") {
      if (plan.status === "applying" && plan.settlementDeferred.completionToken) {
        return this.awaitCompletionWithinOriginalWindow(plan);
      }
      await this.awaitModifiedTimeSettlementObservation(plan);
    }
    return this.reconcile(plan);
  }

  /** A blocking caller gets the same durable completion proof as status. Its
   * wait budget never exceeds the original sealed observation window. If FDM
   * is still pending at that deadline, return applying for later status rather
   * than inventing completion or holding a request for the token's full TTL. */
  private async awaitCompletionWithinOriginalWindow(
    plan: ObsidianNoteReplacePlan,
  ): Promise<ObsidianNoteReplacePlan> {
    const attemptId = plan.executionOwner?.attemptId;
    const sleep = this.options.sleep ?? ((ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)));
    while (plan.status === "applying") {
      const current = this.journal.get(plan.operationId);
      if (!current || current.status !== "applying" || current.executionOwner?.attemptId !== attemptId) return current ?? plan;
      plan = await this.reconcile(current);
      if (plan.status !== "applying") return plan;
      const remaining = this.modifiedTimeSettlementObservationRemainingMs(plan);
      if (remaining <= 0) return plan;
      if (!Number.isFinite(remaining)) throw new Error("Completion observation has no sealed deadline.");
      await sleep(Math.min(250, remaining));
    }
    return plan;
  }

  private async reconcile(
    plan: ObsidianNoteReplacePlan,
    executionAttemptId?: string,
    completionRead?: z.infer<typeof ReadSchema>,
    unattended = false,
  ): Promise<ObsidianNoteReplacePlan> {
    // The sealed delay cannot yield terminal proof yet. Avoid redundant backend reads.
    const early = plan.modifiedTimeSettlementPolicy && this.modifiedTimeSettlementObservationRemainingMs(plan) > 0;
    const token = plan.settlementDeferred?.kind === 'postflight' ? plan.settlementDeferred.completionToken : undefined;
    // The Bridge forgets a completion token after this lifetime. The token can prove nothing more, but the note still
    // can: fall through to the sealed-hash comparison instead of giving up without reading it.
    const tokenExpired = !!token && this.completionTokenExpired(plan);
    if ((early || token) && !tokenExpired && !completionRead) {
      if (!token) return plan;
      try {
        const read = ReadSchema.parse(await this.backend.read({contractVersion: 1, path: plan.path, completionToken: token}));
        if (!sameBackendTarget(plan, read) || read.sha256 !== createHash('sha256').update(read.content, 'utf8').digest('hex')) return plan;
        if (read.completion?.token === token) {
          observedCompletionEpochs.set(plan.operationId, read.completion.epoch);
          if (observedCompletionEpochs.size > 512) observedCompletionEpochs.delete(observedCompletionEpochs.keys().next().value!);
        }
        // A known outstanding effect never becomes safe merely because the old delay elapsed.
        if (read.completion?.token === token && read.completion.state === 'pending') return plan;
        if (read.completion?.token === token && read.completion.state === 'complete') completionRead = read;
        else if (early) return plan;
      } catch { return plan; } // Probe failure retains the original bounded wait; never retries a write.
    }
    if (
      plan.status === "applying" &&
      plan.settlementDeferred &&
      executionAttemptId === undefined
    ) {
      const attemptId = this.requiredExecutionAttemptId(plan);
      const reconciled =
        plan.settlementDeferred.kind === "cas_conflict"
          ? await this.reconcileCasConflict(
              plan,
              attemptId,
              plan.settlementDeferred.recoveredFromUnknown,
              unattended,
            )
          : await this.reconcile(plan, attemptId, completionRead, unattended);
      if (reconciled.status !== "applying") return reconciled;
      return plan.settlementDeferred.kind === "cas_conflict"
        ? this.transitionOrReload(
            plan,
            ["applying"],
            "conflict",
            CONTENT_CHANGED,
            attemptId,
          )
        : this.uncertain(
            plan,
            "Deferred postflight did not reach either sealed proof.",
            attemptId,
          );
    }
    const read = completionRead ?? ReadSchema.parse(
      await this.backend.read({ contractVersion: 1, path: plan.path }),
    );
    const observesLiveExecutor =
      plan.status === "applying" && executionAttemptId === undefined;
    if (!sameBackendTarget(plan, read)) {
      if (observesLiveExecutor) return plan;
      if (unattended) throw new ForeignTargetError();
      return this.transitionOrReload(
        plan,
        [plan.status],
        "conflict",
        TARGET_CHANGED,
        executionAttemptId,
      );
    }
    if (
      plan.modifiedTimeSettlementPolicy &&
      this.modifiedTimeSettlementObservationRemainingMs(plan) > 0 && !completionRead
    ) {
      return plan;
    }
    if (completionRead && executionAttemptId) {
      const settlement = read.sha256 === plan.afterSha256 ? undefined : this.modifiedTimeSettlement(plan, read.content);
      if (read.sha256 === plan.afterSha256 || settlement) {
        try {
          return this.journal.commitWithCompletionProof(plan.operationId, executionAttemptId, {
            kind: 'fdm-completion-v1', digest: operationDigest({epoch: read.completion!.epoch, generation: read.completion!.generation, sha256: read.sha256}),
            details: {epoch: read.completion!.epoch, generation: read.completion!.generation, sha256: read.sha256, observedAt: new Date((this.options.now ?? Date.now)()).toISOString()},
          }, settlement);
        } catch (error) {
          if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
          return this.journal.get(plan.operationId) ?? plan;
        }
      }
    }
    if (read.sha256 === plan.afterSha256) {
      if (observesLiveExecutor) {
        return this.commitAfterVerifiedProofOrReload(plan);
      }
      return this.transitionOrReload(
        plan,
        [plan.status],
        "committed",
        undefined,
        executionAttemptId,
      );
    }
    const settlement = this.modifiedTimeSettlement(plan, read.content);
    if (settlement) {
      if (observesLiveExecutor) {
        return this.commitWithModifiedTimeSettlementOrReload(plan, settlement);
      }
      return this.commitWithModifiedTimeSettlementOrReload(
        plan,
        settlement,
        executionAttemptId,
      );
    }
    if (read.sha256 !== plan.beforeSha256) {
      if (observesLiveExecutor) return plan;
      return this.uncertain(
        plan,
        `The ${this.profile.targetLabel} hash matches neither the sealed before nor after proof.`,
        executionAttemptId,
      );
    }
    return plan;
  }

  /** An active date plugin writes the whole header again through Obsidian, which drops comments and spelling.
   * That exact form is sealed next to the requested one; undefined when both are the same. Obsidian also writes the
   * lines between the two "---" with LF, whatever the rest of the note uses. */
  private async pluginRewrite(content: string, bindingFingerprint: string) {
    if (!this.backend.inspectFrontmatterFormat || !frontmatterEnvelope(content)) return undefined;
    let format;
    try {
      format = await inspectNativeFrontmatter(this.backend as Required<Pick<AtomicWriteBackend, "status" | "inspectFrontmatterFormat">>, content, bindingFingerprint);
    } catch (error) {
      // A Bridge without the format capability: only the date line may differ after the write, as before.
      if (error instanceof McpError && error.details?.reasonCode === "frontmatter_format_capability_missing") return undefined;
      throw error;
    }
    const windowsLines = frontmatterEnvelope(content)!.yaml.includes("\r\n");
    if (!format.normalized && !windowsLines) return undefined;
    return { yaml: frontmatterEnvelope(format.content)!.yaml,
      loss: { ...frontmatterLoss(content, format.content), ...(windowsLines ? { lineEndings: "LF" as const } : {}) } };
  }

  /** What an active date plugin would leave of this text once it has saved its date; empty when it changes nothing else. */
  async pluginForms(content: string): Promise<string[]> {
    const status = StatusSchema.parse(await this.backend.status());
    if (!settlementPolicy(status, this.options.modifiedTimeProtectedKeys ?? [])?.integrations.length) return [];
    return this.rewrittenForms(content, status.backend.bindingFingerprint);
  }
  /** What Obsidian leaves of this text when it writes the header again; empty when it changes nothing, or cannot read the header. */
  async rewrittenForms(content: string, bindingFingerprint?: string): Promise<string[]> {
    const rewrite = await this.pluginRewrite(content, bindingFingerprint ?? StatusSchema.parse(await this.backend.status()).backend.bindingFingerprint)
      .catch((error) => { if (error instanceof McpError && error.code === BaseErrorCode.VALIDATION_ERROR) return undefined; throw error; });
    return rewrite ? pluginWrittenForms(content, rewrite.yaml) : [];
  }

  private modifiedTimeSettlement(
    plan: ObsidianNoteReplacePlan,
    observedContent: string,
  ): ModifiedTimeSettlementEvidence | undefined {
    if (
      !plan.modifiedTimeSettlementPolicy ||
      !hasBoundedSettlementObservationDelays(
        plan.modifiedTimeSettlementPolicy,
      ) ||
      plan.executionStartedAtEpochMs === undefined ||
      !plan.nextContent
    ) {
      return undefined;
    }
    const window = {
      applyStartedAtEpochMs: plan.executionStartedAtEpochMs,
      settlementObservedAtEpochMs: (this.options.now ?? Date.now)(),
    };
    const exact = resolveModifiedTimeSettlement(plan.nextContent, observedContent, plan.modifiedTimeSettlementPolicy, window);
    if (exact || plan.pluginFrontmatter === undefined) return exact;
    // The same words, with the line endings of the note or with the LF Obsidian writes: nothing else is compared loosely.
    const forms = pluginWrittenForms(plan.nextContent, plan.pluginFrontmatter);
    for (const rewritten of forms) {
      const dated = resolveModifiedTimeSettlement(rewritten, observedContent, plan.modifiedTimeSettlementPolicy, window);
      if (dated) return { ...dated, frontmatterRewritten: true };
    }
    // The plugin may write the header again and leave the same date (same minute).
    const integration = plan.modifiedTimeSettlementPolicy.integrations[0];
    return integration && forms.includes(observedContent)
      ? { contractVersion: 1, kind: "modified-time-frontmatter", pluginId: integration.pluginId, propertyName: integration.propertyName,
        observedSha256: createHash("sha256").update(observedContent, "utf8").digest("hex"),
        observedAt: new Date(window.settlementObservedAtEpochMs).toISOString(), frontmatterRewritten: true }
      : undefined;
  }

  private async awaitModifiedTimeSettlementObservation(
    plan: ObsidianNoteReplacePlan,
  ): Promise<void> {
    const remainingMs = this.modifiedTimeSettlementObservationRemainingMs(plan);
    if (!Number.isFinite(remainingMs)) {
      throw new Error(
        "Modified-time settlement observation was not started after the CAS attempt.",
      );
    }
    const sleep =
      this.options.sleep ??
      ((milliseconds: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
    // A timer may fire slightly before the wall-clock deadline: sleep out any remainder.
    for (
      let remaining = remainingMs;
      remaining > 0;
      remaining = this.modifiedTimeSettlementObservationRemainingMs(plan)
    ) {
      await sleep(remaining);
    }
  }

  private modifiedTimeSettlementObservationRemainingMs(
    plan: ObsidianNoteReplacePlan,
  ): number {
    if (!plan.modifiedTimeSettlementPolicy) {
      return 0;
    }
    if (
      !hasBoundedSettlementObservationDelays(plan.modifiedTimeSettlementPolicy)
    ) {
      return Number.POSITIVE_INFINITY;
    }
    if (plan.settlementObservationStartedAtEpochMs === undefined) {
      return Number.POSITIVE_INFINITY;
    }
    const observationDelayMs = Math.max(
      0,
      ...plan.modifiedTimeSettlementPolicy.integrations.map(
        (integration) => integration.settlementObservationDelayMs,
      ),
    );
    const now = this.options.now ?? Date.now;
    return Math.max(
      0,
      plan.settlementObservationStartedAtEpochMs + observationDelayMs - now(),
    );
  }

  private beginModifiedTimeSettlementObservationOrReload(
    plan: ObsidianNoteReplacePlan,
    expectedExecutionAttemptId?: string,
  ): ObsidianNoteReplacePlan {
    if (!plan.modifiedTimeSettlementPolicy) return plan;
    if (plan.settlementObservationStartedAtEpochMs !== undefined) return plan;
    if (plan.status !== "applying" && plan.status !== "outcome_unknown") {
      return this.journal.get(plan.operationId) ?? plan;
    }
    try {
      return this.journal.beginModifiedTimeSettlementObservation(
        plan.operationId,
        [plan.status],
        expectedExecutionAttemptId,
      );
    } catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      return this.journal.get(plan.operationId) ?? plan;
    }
  }

  private commitWithModifiedTimeSettlementOrReload(
    plan: ObsidianNoteReplacePlan,
    evidence: ModifiedTimeSettlementEvidence,
    expectedExecutionAttemptId?: string,
  ): ObsidianNoteReplacePlan {
    if (plan.status !== "applying" && plan.status !== "outcome_unknown") {
      return this.journal.get(plan.operationId) ?? plan;
    }
    try {
      return this.journal.commitWithModifiedTimeSettlement(
        plan.operationId,
        [plan.status],
        evidence,
        expectedExecutionAttemptId,
      );
    } catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      return this.journal.get(plan.operationId) ?? plan;
    }
  }

  private uncertain(
    plan: ObsidianNoteReplacePlan,
    failure: string,
    executionAttemptId?: string,
  ): ObsidianNoteReplacePlan {
    if (plan.status === "outcome_unknown") return plan;
    if (plan.status === "applying" && executionAttemptId === undefined) {
      return plan;
    }
    return this.transitionOrReload(
      plan,
      ["applying"],
      "outcome_unknown",
      failure,
      executionAttemptId,
    );
  }

  private transitionOrReload(
    observed: ObsidianNoteReplacePlan,
    expected: ObsidianNoteReplacePlan["status"][],
    next: ObsidianNoteReplacePlan["status"],
    failure?: string,
    expectedExecutionAttemptId?: string,
  ): ObsidianNoteReplacePlan {
    try {
      return this.journal.transition(
        observed.operationId,
        expected,
        next,
        failure,
        expectedExecutionAttemptId,
      );
    } catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      const current = this.journal.get(observed.operationId);
      if (!current) throw error;
      return current;
    }
  }

  private commitAfterVerifiedProofOrReload(
    observed: ObsidianNoteReplacePlan,
  ): ObsidianNoteReplacePlan {
    try {
      return this.journal.commitAfterVerifiedProof(observed.operationId, [
        "applying",
        "outcome_unknown",
      ]);
    } catch (error) {
      if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
      const current = this.journal.get(observed.operationId);
      if (!current) throw error;
      return current;
    }
  }

  private requiredExecutionAttemptId(plan: ObsidianNoteReplacePlan): string {
    const executionAttemptId = plan.executionOwner?.attemptId;
    if (plan.status !== "applying" || !executionAttemptId) {
      throw new ObsidianNoteReplaceConcurrencyError();
    }
    return executionAttemptId;
  }
}
