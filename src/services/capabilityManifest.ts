import { isAxiosError } from "axios";
import { config } from "../config/index.js";
import { getQueryEmbedder } from "../adapters/embed/index.js";
import {
  detectOllamaBaseUrlFromSmartEnv,
  semanticSearchHealth,
} from "./semanticSearchHealth.js";
import {
  compileToolProfileNames,
  type ToolProfileId,
} from "../mcp-server/toolProfiles.js";
import { getToolSurfaceEntry } from "../mcp-server/toolSurfaceRegistry.js";
import { supportsNoteBomBridgeVersion } from "./atomicBridgeVersion.js";
import { bridgeUpdates, type BridgeUpdates } from "./bridgeUpdates.js";
import { effectiveAtomicWriteDateProtection } from "./operations/obsidianNoteReplaceOperationAdapter.js";
import type {
  ToolRegistrationMode,
  ToolStaticRequirement,
} from "../mcp-server/toolSurfaceRegistry.js";
import { httpAdmissionController } from "../mcp-server/transports/httpBackpressure.js";
import {
  APPLY_CONFIRMATION_TOOLS,
  applyConfirmationMode,
  type ApplyConfirmationMode,
} from "../mcp-server/applyConfirmation.js";
import { mcpProtocolMode } from "../mcp-server/protocolMode.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { requestContextService } from "../utils/index.js";
import type { ObsidianRestApiService } from "./obsidianRestAPI/service.js";
import type {
  AtomicWriteStatusResponse,
  BaseAtomicStatusResponse,
} from "./obsidianRestAPI/types.js";
import { OperonService } from "./operon/service.js";
import { getSemanticCacheService } from "./semanticCache.js";
import { detectSmartEnvQueryProvider } from "./smartEnvV3.js";

export const CAPABILITY_MANIFEST_CONTRACT_VERSION = 1 as const;
export const CAPABILITY_PROBE_TIMEOUT_MS = 2_500;
/** A semantic cache load older than this is reported as a probe timeout. */
export const SEMANTIC_INITIAL_LOAD_GRACE_MS = 120_000;

export type CapabilityId =
  | "local-rest"
  | "vault-read"
  | "semantic-search"
  | "governed-note-write"
  | "governed-native-move"
  | "governed-note-delete"
  | "governed-undo"
  | "governed-note-create"
  | "governed-base-create"
  | "governed-canvas-create"
  | "governed-base-rows"
  | "governed-frontmatter-write"
  | "governed-canvas-write"
  | "governed-base-write"
  | "governed-asset-import"
  | "operon-read"
  | "operon-write";

export type CapabilityState =
  | "ready"
  | "degraded"
  | "blocked"
  | "unavailable"
  | "hidden";

export type CapabilityReasonCode =
  | "ready"
  | "profile_hidden"
  | "tool_allowlist_hidden"
  | "runtime_mode_unavailable"
  | "runtime_not_initialized"
  | "local_rest_not_used_headless"
  | "local_rest_not_configured"
  | "local_rest_unreachable"
  | "probe_slow"
  | "local_rest_unauthorized"
  | "cache_fallback"
  | "vault_backend_unavailable"
  | "semantic_search_disabled"
  | "semantic_query_embedding_disabled"
  | "semantic_index_unavailable"
  | "semantic_index_loading"
  | "semantic_embedder_unavailable"
  | "semantic_query_unverified"
  | "bridge_unavailable"
  | "bridge_lifecycle_not_ready"
  | "bridge_contract_incompatible"
  | "note_write_bridge_upgrade_required"
  | "bridge_write_disabled"
  | "unsupported_date_property_configuration"
  | "operon_not_present"
  | "operon_incompatible"
  | "operon_index_not_ready"
  | "operon_duplicate_conflicts"
  | "operon_read_capability_missing"
  | "operon_write_capability_missing"
  | "operon_mutations_disabled"
  | "mcp_operon_mutations_disabled"
  | "write_policy_blocked"
  | "asset_import_disabled"
  | "asset_backend_unavailable"
  | "operation_policy_blocked"
  | "operon_capability_not_advertised"
  | "operon_partial_capabilities"
  | "operon_snapshot_fallback"
  | "operon_settings_unavailable"
  | "operon_notes_unreadable"
  | "operon_vault_exclusions_configured"
  | "operon_configuration_invalid"
  | "operon_live_required";

export type CapabilityNextAction =
  | "none"
  | "switch_tool_profile"
  | "review_tool_allowlist"
  | "use_live_runtime"
  | "restart_mcp_runtime"
  | "configure_local_rest"
  | "start_obsidian_and_retry"
  | "verify_local_rest_credentials"
  | "check_vault_filesystem"
  | "refresh_vault_cache"
  | "enable_semantic_search"
  | "enable_query_embedding"
  | "refresh_semantic_index"
  | "retry_capability_probe"
  | "wait_for_semantic_index"
  | "configure_query_embedder"
  | "run_semantic_search"
  | "install_or_enable_bridge"
  | "wait_for_bridge"
  | "update_bridge_contract"
  | "enable_bridge_writes"
  | "review_date_plugin_settings"
  | "load_or_update_operon"
  | "wait_for_operon_index"
  | "resolve_operon_duplicates"
  | "enable_operon_mutations"
  | "enable_mcp_operon_mutations"
  | "enable_write_policy"
  | "enable_asset_import"
  | "verify_asset_backend"
  | "review_operation_policy"
  | "negotiate_exact_operon_capability";

export interface CapabilityManifestEntry {
  id: CapabilityId;
  discoverable: boolean;
  available: boolean;
  authorized: boolean;
  state: CapabilityState;
  reasonCode: CapabilityReasonCode;
  nextAction: CapabilityNextAction;
  preferredTools: readonly string[];
  operations?: readonly CapabilityOperationEntry[];
}

export interface CapabilityOperationEntry {
  id: string;
  tool: string;
  discoverable: boolean;
  available: boolean;
  authorized: boolean;
  reasonCode: CapabilityReasonCode;
  nextAction: CapabilityNextAction;
}

export interface CapabilityManifest {
  contractVersion: typeof CAPABILITY_MANIFEST_CONTRACT_VERSION;
  profile: ToolProfileId;
  registrationMode: ToolRegistrationMode;
  probeTimeoutMs: number;
  summary: {
    ready: number;
    degraded: number;
    blocked: number;
    unavailable: number;
    hidden: number;
  };
  admission: {
    transport: "stdio" | "http";
    state: "not-applicable" | "ready" | "pressured";
    inFlight: number;
    queued: number;
    rejectedQueueFull: number;
    rejectedIdentityQueueFull: number;
    timedOut: number;
    cancelled: number;
  };
  capabilities: readonly CapabilityManifestEntry[];
  /** Present only when Obsidian runs a Bridge older than the one delivered with this server. */
  bridgeUpdates?: BridgeUpdates;
  /**
   * Opt-in apply confirmation of the serving process (behind the stdio proxy:
   * the shared backend). Present only with MCP_PROTOCOL_MODE=dual, so legacy
   * responses are unchanged. "elicit" asks only clients that declare form
   * elicitation, and only for the listed apply tools.
   */
  applyConfirmation?: {
    mode: ApplyConfirmationMode;
    tools: readonly string[];
  };
}

type NormalizedProbe<T> =
  | { state: "ready"; value: T }
  | { state: "unauthorized" }
  | { state: "unavailable" }
  | { state: "timed_out" }
  | { state: "incompatible" };

export interface CapabilityManifestProjectionInput {
  profile: ToolProfileId;
  registrationMode: ToolRegistrationMode;
  profileToolNames: readonly string[];
  modeToolNames: readonly string[];
  visibleToolNames: readonly string[];
  transport: "stdio" | "http";
  cacheReady: boolean;
  directVaultReadAvailable?: boolean;
  filesystemOperonRead?: NormalizedProbe<Record<string, unknown>>;
  directVaultSearchAvailable?: boolean;
  semanticEnabled: boolean;
  queryEmbeddingEnabled: boolean;
  semanticIndex: NormalizedProbe<{
    vectorCount: number;
    embedderReady: boolean;
    queryUnverified?: boolean;
  }>;
  /** A timed-out observation while the cache is loading. */
  semanticIndexLoading?: {
    persistedVectorCount: number;
    /** Query provider checked independently of the load; "unknown" if that check did not finish. */
    queryProvider: "verified" | "unverified" | "unusable" | "unknown";
  };
  semanticLegacyCacheLoading?: boolean;
  operonMutationsEnabled: boolean;
  writeMode: "readonly" | "guarded" | "full";
  operonAllowedPathPrefixesConfigured: boolean;
  assetImportEnabled?: boolean;
  assetRuntimeAvailable?: boolean;
  localRest: NormalizedProbe<{ authenticated: boolean }>;
  atomicWrite: NormalizedProbe<AtomicWriteStatusResponse>;
  baseAtomicWrite: NormalizedProbe<BaseAtomicStatusResponse>;
  operon: NormalizedProbe<Record<string, unknown>>;
  admission: {
    inFlight: number;
    queued: number;
    rejectedQueueFull: number;
    rejectedIdentityQueueFull: number;
    timedOut: number;
    cancelled: number;
  };
}

export interface CapabilityProbeDependencies {
  localRest?: () => Promise<{ authenticated: boolean }>;
  semanticIndex?: () => Promise<{
    vectorCount: number;
    embedderReady: boolean;
    queryUnverified?: boolean;
  }>;
  semanticLoading?: () => {
    startedAt: number;
    persistedVectorCount: number;
    recoveringLegacyCache?: boolean;
    dominantModel?: string;
    dominantDimension?: number;
  } | null;
  semanticQueryProvider?: (
    dominantModel: string | undefined,
    dominantDimension: number | undefined,
  ) => Promise<"verified" | "unverified" | "unusable">;
  atomicWrite?: () => Promise<AtomicWriteStatusResponse>;
  baseAtomicWrite?: () => Promise<BaseAtomicStatusResponse>;
  operon?: () => Promise<Record<string, unknown>>;
}

export interface GovernedRuntimeAvailability {
  note: boolean;
  canvas: boolean;
  base: boolean;
  asset: boolean;
  /** The kept texts are switched on. */
  undo?: boolean;
}

const TOOL_FAMILIES: Readonly<Record<CapabilityId, readonly string[]>> = {
  "local-rest": ["obsidian_runtime_status"],
  "vault-read": [
    "obsidian_read_note",
    "obsidian_list_notes",
    "obsidian_global_search",
  ],
  "semantic-search": ["smart_semantic_search"],
  "governed-base-rows": [
    "bases_rows_patch_plan",
    "bases_rows_patch_apply",
    "bases_rows_patch_status",
  ],
  "governed-note-create": [
    "obsidian_note_create_plan",
    "obsidian_note_create_apply",
    "obsidian_note_create_status",
  ],
  "governed-base-create": [
    "bases_create_plan",
    "bases_create_apply",
    "bases_create_status",
  ],
  "governed-canvas-create": [
    "obsidian_canvas_create_plan",
    "obsidian_canvas_create_apply",
    "obsidian_canvas_create_status",
  ],
  "governed-native-move": [
    "obsidian_note_move_plan",
    "obsidian_note_move_apply",
    "obsidian_note_move_status",
  ],
  "governed-note-delete": [
    "obsidian_note_delete_plan",
    "obsidian_note_delete_apply",
    "obsidian_note_delete_status",
  ],
  "governed-undo": [
    "obsidian_undo_plan",
    "obsidian_undo_apply",
    "obsidian_undo_status",
  ],
  "governed-note-write": [
    "obsidian_note_replace_plan",
    "obsidian_note_replace_apply",
    "obsidian_note_replace_status",
    "obsidian_note_replace_recover",
    "obsidian_text_patch_plan",
    "obsidian_text_patch_apply",
    "obsidian_text_patch_status",
    "obsidian_text_patch_recover",
  ],
  "governed-frontmatter-write": [
    "obsidian_frontmatter_patch_plan",
    "obsidian_frontmatter_patch_apply",
    "obsidian_frontmatter_patch_status",
    "obsidian_frontmatter_patch_recover",
  ],
  "governed-canvas-write": [
    "obsidian_canvas_patch_plan",
    "obsidian_canvas_patch_apply",
    "obsidian_canvas_patch_status",
    "obsidian_canvas_patch_recover",
  ],
  "governed-base-write": [
    "bases_formula_patch_plan",
    "bases_formula_patch_apply",
    "bases_formula_patch_status",
    "bases_formula_patch_recover",
    "bases_config_patch_plan",
    "bases_config_patch_apply",
    "bases_config_patch_status",
    "bases_config_patch_recover",
  ],
  "governed-asset-import": [
    "asset_import_plan",
    "asset_import_apply",
    "asset_import_status",
  ],
  "operon-read": ["operon_status", "operon_get_task", "operon_query_tasks"],
  "operon-write": [
    "operon_adopt_task",
    "operon_create_periodic_task",
    "operon_update_periodic_scheduling",
    "operon_create_task",
    "operon_update_task",
    "operon_set_pinned",
    "operon_update_tasks",
    "operon_transition_task",
    "operon_relocate_task",
    "operon_set_relationships",
    "operon_update_recurrence",
    "operon_convert_task",
    "operon_recover_mutation",
  ],
};

const OPERON_WRITE_OPERATIONS = [
  ["adopt", "operon_adopt_task", "adopt"],
  ["periodic-create", "operon_create_periodic_task", "periodicCreate"],
  ["periodic-update", "operon_update_periodic_scheduling", "periodicUpdate"],
  ["create", "operon_create_task", "create"],
  ["update", "operon_update_task", "update"],
  ["update-batch", "operon_update_tasks", "update"],
  ["pinned", "operon_set_pinned", "pinned"],
  ["transition", "operon_transition_task", "transition"],
  ["relocate", "operon_relocate_task", "relocate"],
  ["relationships", "operon_set_relationships", "relationshipMutation"],
  ["recurrence", "operon_update_recurrence", "recurrenceMutation"],
  ["convert", "operon_convert_task", "convert"],
  ["recovery", "operon_recover_mutation", "recovery"],
] as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function boolean(value: unknown): boolean {
  return value === true;
}

function visible(
  visibleToolNames: ReadonlySet<string>,
  capability: CapabilityId,
): boolean {
  const lifecycleFamilies = new Map<string, string[]>();
  for (const name of TOOL_FAMILIES[capability]) {
    const entry = getToolSurfaceEntry(name);
    if (!entry?.lifecycleRole) {
      if (visibleToolNames.has(name)) return true;
      continue;
    }
    const familyTools = lifecycleFamilies.get(entry.family) ?? [];
    familyTools.push(name);
    lifecycleFamilies.set(entry.family, familyTools);
  }
  return [...lifecycleFamilies.values()].some((familyTools) =>
    familyTools.every((name) => visibleToolNames.has(name)),
  );
}

function entry(
  input: CapabilityManifestProjectionInput,
  id: CapabilityId,
  available: boolean,
  authorized: boolean,
  reasonCode: CapabilityReasonCode,
  nextAction: CapabilityNextAction,
  degraded = false,
): CapabilityManifestEntry {
  const profileAllows = visible(new Set(input.profileToolNames), id);
  const modeAllows = visible(new Set(input.modeToolNames), id);
  const isDiscoverable = visible(new Set(input.visibleToolNames), id);
  if (!profileAllows) {
    return {
      id,
      discoverable: false,
      available,
      authorized,
      state: "hidden",
      reasonCode: "profile_hidden",
      nextAction: "switch_tool_profile",
      preferredTools: TOOL_FAMILIES[id],
    };
  }
  if (!modeAllows) {
    return {
      id,
      discoverable: false,
      available,
      authorized,
      state: "unavailable",
      reasonCode: "runtime_mode_unavailable",
      nextAction: "use_live_runtime",
      preferredTools: TOOL_FAMILIES[id],
    };
  }
  if (!isDiscoverable) {
    return {
      id,
      discoverable: false,
      available,
      authorized,
      state: "unavailable",
      reasonCode: "runtime_not_initialized",
      nextAction: "restart_mcp_runtime",
      preferredTools: TOOL_FAMILIES[id],
    };
  }
  return {
    id,
    discoverable: true,
    available,
    authorized,
    state: !available
      ? "unavailable"
      : !authorized
        ? "blocked"
        : degraded
          ? "degraded"
          : "ready",
    reasonCode,
    nextAction,
    preferredTools: TOOL_FAMILIES[id],
  };
}

function localRestCapability(
  input: CapabilityManifestProjectionInput,
): CapabilityManifestEntry {
  if (input.registrationMode.startsWith("headless-")) {
    return entry(input, "local-rest", false, false, "local_rest_not_used_headless", "none");
  }
  if (input.localRest.state === "timed_out") {
    return entry(input, "local-rest", false, false,
      "probe_slow", "retry_capability_probe");
  }
  if (input.localRest.state === "ready") {
    const authenticated = boolean(record(input.localRest.value).authenticated);
    return entry(
      input,
      "local-rest",
      true,
      authenticated,
      authenticated ? "ready" : "local_rest_unauthorized",
      authenticated ? "none" : "verify_local_rest_credentials",
    );
  }
  if (input.localRest.state === "unauthorized") {
    return entry(
      input,
      "local-rest",
      true,
      false,
      "local_rest_unauthorized",
      "verify_local_rest_credentials",
    );
  }
  const configured = input.registrationMode !== "hybrid-degraded";
  return entry(
    input,
    "local-rest",
    false,
    false,
    configured ? "local_rest_unreachable" : "local_rest_not_configured",
    configured ? "start_obsidian_and_retry" : "configure_local_rest",
  );
}

function vaultReadCapability(
  input: CapabilityManifestProjectionInput,
): CapabilityManifestEntry {
  const directReadTools = ["obsidian_read_note", "obsidian_list_notes"];
  if (input.directVaultReadAvailable && input.visibleToolNames.includes("obsidian_get_frontmatter")) {
    directReadTools.push("obsidian_get_frontmatter");
  }
  if (input.directVaultSearchAvailable) {
    const preferredTools = [
      ...(input.directVaultReadAvailable || input.cacheReady ? directReadTools : []),
      "obsidian_global_search",
    ];
    return { ...entry(input, "vault-read", true, true, "ready", "none"), preferredTools };
  }
  if (input.directVaultReadAvailable !== undefined) {
    const available = input.directVaultReadAvailable;
    return {
      ...entry(input, "vault-read", available, available,
        available ? "ready" : "vault_backend_unavailable",
        available ? "none" : "check_vault_filesystem"),
      preferredTools: directReadTools,
    };
  }
  const restReady =
    input.localRest.state === "ready" &&
    input.localRest.value.authenticated === true;
  if (restReady) {
    return entry(input, "vault-read", true, true, "ready", "none");
  }
  if (input.cacheReady) {
    return entry(
      input,
      "vault-read",
      true,
      true,
      "cache_fallback",
      "refresh_vault_cache",
      true,
    );
  }
  if (input.localRest.state === "timed_out") {
    return entry(input, "vault-read", false, false,
      "probe_slow", "retry_capability_probe");
  }
  return entry(
    input,
    "vault-read",
    false,
    false,
    "vault_backend_unavailable",
    "start_obsidian_and_retry",
  );
}

function semanticCapability(
  input: CapabilityManifestProjectionInput,
): CapabilityManifestEntry {
  if (!input.semanticEnabled) {
    return entry(
      input,
      "semantic-search",
      false,
      false,
      "semantic_search_disabled",
      "enable_semantic_search",
    );
  }
  if (!input.queryEmbeddingEnabled) {
    return entry(
      input,
      "semantic-search",
      false,
      false,
      "semantic_query_embedding_disabled",
      "enable_query_embedding",
    );
  }
  if (input.semanticLegacyCacheLoading) {
    const loading = entry(input, "semantic-search", false, false,
      "semantic_index_loading", "wait_for_semantic_index");
    return loading.discoverable ? { ...loading, state: "degraded" } : loading;
  }
  if (input.semanticIndex.state === "timed_out" && input.semanticIndexLoading) {
    // Queries wait for the in-flight load. Confirm usability with a validated
    // persisted index and a provider that can be built now.
    const { persistedVectorCount, queryProvider } = input.semanticIndexLoading;
    if (persistedVectorCount > 0 && queryProvider === "unusable") {
      return entry(
        input,
        "semantic-search",
        false,
        false,
        "semantic_embedder_unavailable",
        "configure_query_embedder",
      );
    }
    const usable = persistedVectorCount > 0 &&
      (queryProvider === "verified" || queryProvider === "unverified");
    return entry(
      input,
      "semantic-search",
      usable,
      usable,
      "semantic_index_loading",
      "wait_for_semantic_index",
      usable,
    );
  }
  if (input.semanticIndex.state === "timed_out") {
    return entry(
      input,
      "semantic-search",
      false,
      false,
      "probe_slow",
      "retry_capability_probe",
    );
  }
  const validated =
    input.semanticIndex.state === "ready" &&
    Number.isFinite(input.semanticIndex.value.vectorCount) &&
    input.semanticIndex.value.vectorCount > 0;
  const embedderReady =
    input.semanticIndex.state === "ready" &&
    input.semanticIndex.value.embedderReady === true;
  const queryUnverified =
    input.semanticIndex.state === "ready" &&
    input.semanticIndex.value.queryUnverified === true;
  return entry(
    input,
    "semantic-search",
    validated && (embedderReady || queryUnverified),
    validated && (embedderReady || queryUnverified),
    !validated
      ? "semantic_index_unavailable"
      : embedderReady
        ? "ready"
        : queryUnverified
          ? "semantic_query_unverified"
          : "semantic_embedder_unavailable",
    !validated
      ? "refresh_semantic_index"
      : embedderReady
        ? "none"
        : queryUnverified
          ? "run_semantic_search"
          : "configure_query_embedder",
    queryUnverified,
  );
}

/** Active date-plugin settings under which creating or editing a date-managed note is refused. */
function dateSettingsUnsupported(status: unknown): boolean {
  try {
    const dates = effectiveAtomicWriteDateProtection(status);
    return dates.unsupportedIntegrations.length > 0 || dates.unsupportedModifiedPropertyNames.length > 0;
  } catch {
    return false;
  }
}

function atomicCapability(
  input: CapabilityManifestProjectionInput,
  id:
    | "governed-note-write"
    | "governed-native-move"
    | "governed-note-delete"
    | "governed-undo"
    | "governed-note-create"
    | "governed-base-create"
    | "governed-canvas-create"
    | "governed-base-rows"
    | "governed-frontmatter-write"
    | "governed-canvas-write",
): CapabilityManifestEntry {
  if (input.atomicWrite.state === "timed_out") {
    return entry(input, id, false, false,
      "probe_slow", "retry_capability_probe");
  }
  if (input.atomicWrite.state !== "ready") {
    const unauthorized = input.atomicWrite.state === "unauthorized";
    return entry(
      input,
      id,
      false,
      false,
      unauthorized
        ? "local_rest_unauthorized"
        : input.atomicWrite.state === "incompatible"
          ? "bridge_contract_incompatible"
          : "bridge_unavailable",
      unauthorized
        ? "verify_local_rest_credentials"
        : input.atomicWrite.state === "incompatible"
          ? "update_bridge_contract"
          : "install_or_enable_bridge",
    );
  }
  const status = record(input.atomicWrite.value);
  const backend = record(status.backend);
  const lifecycle = record(status.lifecycle);
  const lifecycleReady =
    lifecycle.state === undefined || lifecycle.state === "ready";
  const contractReady =
    status.ok === true &&
    status.contractVersion === 1 &&
    backend.atomicCas === true;
  if ((id === "governed-note-write" || id === "governed-frontmatter-write") &&
      contractReady && lifecycleReady && !supportsNoteBomBridgeVersion(record(status.plugin).version)) {
    return entry(input, id, false, false, "note_write_bridge_upgrade_required", "update_bridge_contract");
  }
  const canvas = id === "governed-canvas-write";
  const native = id === "governed-native-move";
  const create = id === "governed-note-create" || id === "governed-base-create" || id === "governed-canvas-create";
  const del = id === "governed-note-delete";
  // Base/Canvas creation share the note-creation effect with their own Bridge grant.
  const noteCreate = record(
    id === "governed-base-create" ? status.baseCreate
      : id === "governed-canvas-create" ? status.canvasCreate
        : status.noteCreate,
  );
  const nativeMove = record(status.nativeMove);
  const noteDelete = record(status.noteDelete);
  // A Bridge that predates governed deletion has no `noteDelete` capability: closed refusal.
  const trashUsable =
    noteDelete.trashPreference === "local" ||
    noteDelete.trashPreference === "system";
  const available = del
    ? contractReady &&
      lifecycleReady &&
      noteDelete.supported === true &&
      noteDelete.permanentDeletion === false
    : create
    ? contractReady &&
      lifecycleReady &&
      noteCreate.supported === true &&
      noteCreate.exclusiveCreate === true
    : native
      ? contractReady &&
        lifecycleReady &&
        nativeMove.supported === true &&
        nativeMove.preferenceReadable === true
      : canvas
        ? contractReady && lifecycleReady && backend.canvasAtomicCas === true
        : contractReady && lifecycleReady;
  const bridgeAuthorized = del
    ? noteDelete.enabled === true && trashUsable
    : create
    ? noteCreate.enabled === true
    : native
      ? nativeMove.enabled === true
      : canvas
        ? backend.canvasWriteEnabled === true
        : backend.writeEnabled === true;
  const writePolicyAllows = native || del
    ? input.writeMode === "full"
    : input.writeMode !== "readonly";
  const authorized = bridgeAuthorized && writePolicyAllows;
  if (["governed-note-write", "governed-frontmatter-write", "governed-base-rows", "governed-note-create"].includes(id) &&
      available && authorized && dateSettingsUnsupported(status)) {
    return entry(input, id, true, false, "unsupported_date_property_configuration", "review_date_plugin_settings");
  }
  return entry(
    input,
    id,
    available,
    available && authorized,
    !lifecycleReady
      ? "bridge_lifecycle_not_ready"
      : !available
        ? "bridge_contract_incompatible"
        : !writePolicyAllows
          ? "write_policy_blocked"
          : bridgeAuthorized
            ? "ready"
            : "bridge_write_disabled",
    !lifecycleReady
      ? "wait_for_bridge"
      : !available
        ? "update_bridge_contract"
        : !writePolicyAllows
          ? "enable_write_policy"
          : bridgeAuthorized
            ? "none"
            : "enable_bridge_writes",
  );
}

function baseRowsSnapshotBridgeReady(status: Record<string, unknown>): boolean {
  const plugin = record(status.plugin);
  const version = typeof plugin.version === "string" ? plugin.version : "";
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/u.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major === 1 && (minor > 2 || (minor === 2 && patch >= 2));
}

/** Row patches need note CAS writes and Base reads, not a grant to rewrite the Base. */
function baseRowsCapability(
  input: CapabilityManifestProjectionInput,
): CapabilityManifestEntry {
  const note = atomicCapability(input, "governed-base-rows");
  const noteTimedOut = note.reasonCode === "probe_slow";
  if (!note.available && !noteTimedOut) return note;
  const probe = input.baseAtomicWrite;
  if (probe.state === "timed_out") {
    return entry(input, "governed-base-rows", false, false,
      "probe_slow", "retry_capability_probe");
  }
  if (probe.state !== "ready") {
    return entry(
      input,
      "governed-base-rows",
      false,
      false,
      probe.state === "unauthorized"
        ? "local_rest_unauthorized"
        : probe.state === "incompatible"
          ? "bridge_contract_incompatible"
          : "bridge_unavailable",
      probe.state === "unauthorized"
        ? "verify_local_rest_credentials"
        : probe.state === "incompatible"
          ? "update_bridge_contract"
          : "install_or_enable_bridge",
    );
  }
  const status = record(probe.value),
    backend = record(status.backend),
    lifecycle = record(status.lifecycle);
  const live = lifecycle.state === undefined || lifecycle.state === "ready";
  const available =
    live &&
    status.ok === true &&
    status.contractVersion === 1 &&
    backend.atomicCas === true &&
    baseRowsSnapshotBridgeReady(status);
  if (available && noteTimedOut) return note;
  return entry(
    input,
    "governed-base-rows",
    available,
    available && note.authorized,
    !live
      ? "bridge_lifecycle_not_ready"
      : !available
        ? "bridge_contract_incompatible"
        : note.reasonCode,
    !live
      ? "wait_for_bridge"
      : !available
        ? "update_bridge_contract"
        : note.nextAction,
  );
}

function baseCapability(
  input: CapabilityManifestProjectionInput,
): CapabilityManifestEntry {
  if (input.baseAtomicWrite.state === "timed_out") {
    return entry(input, "governed-base-write", false, false,
      "probe_slow", "retry_capability_probe");
  }
  if (input.baseAtomicWrite.state !== "ready") {
    const unauthorized = input.baseAtomicWrite.state === "unauthorized";
    return entry(
      input,
      "governed-base-write",
      false,
      false,
      unauthorized
        ? "local_rest_unauthorized"
        : input.baseAtomicWrite.state === "incompatible"
          ? "bridge_contract_incompatible"
          : "bridge_unavailable",
      unauthorized
        ? "verify_local_rest_credentials"
        : input.baseAtomicWrite.state === "incompatible"
          ? "update_bridge_contract"
          : "install_or_enable_bridge",
    );
  }
  const status = record(input.baseAtomicWrite.value);
  const backend = record(status.backend);
  const lifecycle = record(status.lifecycle);
  const lifecycleReady =
    lifecycle.state === undefined || lifecycle.state === "ready";
  const available =
    status.ok === true &&
    status.contractVersion === 1 &&
    backend.atomicCas === true &&
    lifecycleReady;
  const bridgeAuthorized = backend.writeEnabled === true;
  const writePolicyAllows = input.writeMode !== "readonly";
  const authorized = available && bridgeAuthorized && writePolicyAllows;
  return entry(
    input,
    "governed-base-write",
    available,
    authorized,
    !lifecycleReady
      ? "bridge_lifecycle_not_ready"
      : !available
        ? "bridge_contract_incompatible"
        : !writePolicyAllows
          ? "write_policy_blocked"
          : bridgeAuthorized
            ? "ready"
            : "bridge_write_disabled",
    !lifecycleReady
      ? "wait_for_bridge"
      : !available
        ? "update_bridge_contract"
        : !writePolicyAllows
          ? "enable_write_policy"
          : bridgeAuthorized
            ? "none"
            : "enable_bridge_writes",
  );
}

function assetCapability(
  input: CapabilityManifestProjectionInput,
): CapabilityManifestEntry {
  const id: CapabilityId = "governed-asset-import";
  const available = input.assetRuntimeAvailable === true;
  const enabled = input.assetImportEnabled === true;
  const writePolicyAllows = input.writeMode === "full";
  const profileAllows = visible(new Set(input.profileToolNames), id);
  const modeAllows = visible(new Set(input.modeToolNames), id);

  if (!profileAllows || !modeAllows) {
    return entry(
      input,
      id,
      available,
      false,
      !profileAllows ? "profile_hidden" : "runtime_mode_unavailable",
      !profileAllows ? "switch_tool_profile" : "use_live_runtime",
    );
  }

  if (enabled && !available) {
    return {
      id,
      discoverable: false,
      available: false,
      authorized: false,
      state: "unavailable",
      reasonCode: "asset_backend_unavailable",
      nextAction: "verify_asset_backend",
      preferredTools: TOOL_FAMILIES[id],
    };
  }

  return entry(
    input,
    id,
    available,
    available && enabled && writePolicyAllows,
    !enabled
      ? "asset_import_disabled"
      : !writePolicyAllows
        ? "write_policy_blocked"
        : "ready",
    !enabled
      ? "enable_asset_import"
      : !writePolicyAllows
        ? "enable_write_policy"
        : "none",
  );
}

function operonOperationPolicyAllows(
  input: CapabilityManifestProjectionInput,
  id: string,
): boolean {
  const scoped = input.operonAllowedPathPrefixesConfigured;
  if (scoped && (id === "periodic-create" || id === "recovery")) return false;
  if (input.writeMode === "full") return true;
  if (input.writeMode === "readonly") return false;
  if (id === "convert") return scoped;
  return id !== "recurrence" && id !== "recovery";
}

function unavailableOperonWrite(
  input: CapabilityManifestProjectionInput,
  reasonCode: CapabilityReasonCode,
  nextAction: CapabilityNextAction,
): CapabilityManifestEntry {
  const profileNames = new Set(input.profileToolNames);
  const modeNames = new Set(input.modeToolNames);
  const visibleNames = new Set(input.visibleToolNames);
  const projected = entry(
    input,
    "operon-write",
    false,
    false,
    reasonCode,
    nextAction,
  );
  projected.operations = OPERON_WRITE_OPERATIONS.map(([id, tool]) => ({
    id,
    tool,
    discoverable: visibleNames.has(tool),
    available: false,
    authorized: false,
    reasonCode: !profileNames.has(tool)
      ? "profile_hidden"
      : !modeNames.has(tool)
        ? "runtime_mode_unavailable"
        : !visibleNames.has(tool)
          ? "runtime_not_initialized"
          : reasonCode,
    nextAction: !profileNames.has(tool)
      ? "switch_tool_profile"
      : !modeNames.has(tool)
        ? "use_live_runtime"
        : !visibleNames.has(tool)
          ? "restart_mcp_runtime"
          : nextAction,
  }));
  return projected;
}

function operonCapabilities(input: CapabilityManifestProjectionInput): {
  read: CapabilityManifestEntry;
  write: CapabilityManifestEntry;
} {
  if (input.operon.state === "timed_out") {
    return {
      read: entry(input, "operon-read", false, false,
        "probe_slow", "retry_capability_probe"),
      write: unavailableOperonWrite(input,
        "probe_slow", "retry_capability_probe"),
    };
  }
  if (input.operon.state !== "ready") {
    const reason: CapabilityReasonCode =
      input.operon.state === "unauthorized"
        ? "local_rest_unauthorized"
        : input.operon.state === "incompatible"
          ? "operon_incompatible"
          : "bridge_unavailable";
    const action: CapabilityNextAction =
      input.operon.state === "unauthorized"
        ? "verify_local_rest_credentials"
        : input.operon.state === "incompatible"
          ? "load_or_update_operon"
          : "start_obsidian_and_retry";
    return {
      read: entry(input, "operon-read", false, false, reason, action),
      write: unavailableOperonWrite(input, reason, action),
    };
  }

  const envelope = input.operon.value;
  const live = record(envelope.live);
  const snapshot = record(envelope.snapshot);
  if (Object.keys(live).length === 0 && Object.keys(snapshot).length > 0) {
    const snapshotCapabilities = record(snapshot.capabilities);
    const snapshotReads =
      boolean(snapshotCapabilities.list) && boolean(snapshotCapabilities.query);
    return {
      read: entry(
        input,
        "operon-read",
        snapshotReads,
        snapshotReads,
        snapshotReads
          ? "operon_snapshot_fallback"
          : "operon_read_capability_missing",
        snapshotReads ? "start_obsidian_and_retry" : "load_or_update_operon",
        snapshotReads,
      ),
      write: unavailableOperonWrite(
        input,
        "operon_live_required",
        "start_obsidian_and_retry",
      ),
    };
  }
  const operon = record(live.operon);
  const index = record(live.index);
  const lifecycle = record(live.lifecycle);
  const lifecycleReady = lifecycle.state === undefined || lifecycle.state === "ready";
  const capabilities = record(live.capabilities);
  const bridge = record(live.bridge);
  const present = boolean(operon.present);
  const compatible = boolean(operon.compatible);
  const indexReady = boolean(index.ready);
  const duplicateConflictCount =
    typeof index.duplicateConflictCount === "number"
      ? index.duplicateConflictCount
      : 0;
  const reads = boolean(capabilities.list) && boolean(capabilities.query);
  const readAvailable =
    live.ok === true &&
    lifecycleReady &&
    present &&
    compatible &&
    indexReady &&
    duplicateConflictCount === 0 &&
    reads;
  let readReason: CapabilityReasonCode = "ready";
  let readAction: CapabilityNextAction = "none";
  if (operon.present !== true && operon.present !== false) {
    readReason = "bridge_unavailable";
    readAction = "start_obsidian_and_retry";
  } else if (!present) {
    readReason = "operon_not_present";
    readAction = "load_or_update_operon";
  } else if (!compatible) {
    readReason = "operon_incompatible";
    readAction = "load_or_update_operon";
  } else if (!indexReady) {
    readReason = "operon_index_not_ready";
    readAction = "wait_for_operon_index";
  } else if (duplicateConflictCount > 0) {
    readReason = "operon_duplicate_conflicts";
    readAction = "resolve_operon_duplicates";
  } else if (!reads) {
    readReason = "operon_read_capability_missing";
    readAction = "load_or_update_operon";
  } else if (!lifecycleReady || live.ok !== true) {
    readReason = "bridge_lifecycle_not_ready";
    readAction = "wait_for_bridge";
  }

  const profileNames = new Set(input.profileToolNames);
  const modeNames = new Set(input.modeToolNames);
  const visibleNames = new Set(input.visibleToolNames);
  const mutationsEnabled = boolean(bridge.mutationsEnabled);
  const operations: CapabilityOperationEntry[] = OPERON_WRITE_OPERATIONS.map(
    ([id, tool, capabilityName]) => {
      const profileAllows = profileNames.has(tool);
      const modeAllows = modeNames.has(tool);
      const isDiscoverable = visibleNames.has(tool);
      const advertised = boolean(capabilities[capabilityName]);
      const operationPolicyAllows = operonOperationPolicyAllows(input, id);
      const reasonCode: CapabilityReasonCode = !profileAllows
        ? "profile_hidden"
        : !modeAllows
          ? "runtime_mode_unavailable"
          : !isDiscoverable
            ? "runtime_not_initialized"
            : !readAvailable
              ? readReason
              : !mutationsEnabled
                ? "operon_mutations_disabled"
                : !input.operonMutationsEnabled
                  ? "mcp_operon_mutations_disabled"
                  : input.writeMode === "readonly"
                    ? "write_policy_blocked"
                    : !operationPolicyAllows
                      ? "operation_policy_blocked"
                      : advertised
                        ? "ready"
                        : "operon_capability_not_advertised";
      const nextAction: CapabilityNextAction = !profileAllows
        ? "switch_tool_profile"
        : !modeAllows
          ? "use_live_runtime"
          : !isDiscoverable
            ? "restart_mcp_runtime"
            : !readAvailable
              ? readAction
              : !mutationsEnabled
                ? "enable_operon_mutations"
                : !input.operonMutationsEnabled
                  ? "enable_mcp_operon_mutations"
                  : input.writeMode === "readonly"
                    ? "enable_write_policy"
                    : !operationPolicyAllows
                      ? "review_operation_policy"
                      : advertised
                        ? "none"
                        : "negotiate_exact_operon_capability";
      return {
        id,
        tool,
        discoverable: isDiscoverable,
        available: readAvailable,
        authorized:
          readAvailable &&
          mutationsEnabled &&
          input.operonMutationsEnabled &&
          operationPolicyAllows &&
          advertised,
        reasonCode,
        nextAction,
      };
    },
  );
  const discoverableOperations = operations.filter(
    (operation) => operation.discoverable,
  );
  const authorizedWriteCount = discoverableOperations.filter(
    (operation) => operation.authorized,
  ).length;
  const writeAvailable = readAvailable;
  const writeAuthorized =
    discoverableOperations.length > 0 &&
    authorizedWriteCount === discoverableOperations.length;
  const writeReason: CapabilityReasonCode = !readAvailable
    ? readReason
    : !mutationsEnabled
      ? "operon_mutations_disabled"
      : !input.operonMutationsEnabled
        ? "mcp_operon_mutations_disabled"
        : input.writeMode === "readonly"
          ? "write_policy_blocked"
          : writeAuthorized
            ? "ready"
            : authorizedWriteCount > 0
              ? "operon_partial_capabilities"
              : "operon_capability_not_advertised";
  const writeAction: CapabilityNextAction = !readAvailable
    ? readAction
    : !mutationsEnabled
      ? "enable_operon_mutations"
      : !input.operonMutationsEnabled
        ? "enable_mcp_operon_mutations"
        : input.writeMode === "readonly"
          ? "enable_write_policy"
          : writeAuthorized
            ? "none"
            : "negotiate_exact_operon_capability";

  return {
    read: entry(
      input,
      "operon-read",
      readAvailable,
      readAvailable,
      readReason,
      readAction,
    ),
    write: (() => {
      const projected = entry(
        input,
        "operon-write",
        writeAvailable,
        writeAuthorized,
        writeReason,
        writeAction,
      );
      if (
        projected.state === "blocked" &&
        writeReason === "operon_partial_capabilities"
      ) {
        projected.state = "degraded";
      }
      projected.operations = operations;
      return projected;
    })(),
  };
}

function projectSlowObservation(
  capability: CapabilityManifestEntry,
  input: CapabilityManifestProjectionInput,
): CapabilityManifestEntry {
  const { id, reasonCode } = capability;
  if (reasonCode !== "probe_slow") return capability;

  const governed = id.startsWith("governed-");
  const bridge = governed || (id === "operon-read" && !input.filesystemOperonRead) || id === "operon-write";
  const restUnauthorized = input.localRest.state === "unauthorized" ||
    (input.localRest.state === "ready" && input.localRest.value.authenticated === false);
  const refusal = bridge && restUnauthorized;
  const operonDisabled = id === "operon-write" && !input.operonMutationsEnabled;
  const fullWriteRequired = id === "governed-native-move" || id === "governed-note-delete";
  const policyBlocked = (governed || id === "operon-write") &&
    (input.writeMode === "readonly" || (fullWriteRequired && input.writeMode !== "full"));
  const projection = refusal
    ? { state: "unavailable", reasonCode: "local_rest_unauthorized", nextAction: "verify_local_rest_credentials" } as const
    : operonDisabled
      ? { state: "blocked", reasonCode: "mcp_operon_mutations_disabled", nextAction: "enable_mcp_operon_mutations" } as const
      : policyBlocked
        ? { state: "blocked", reasonCode: "write_policy_blocked", nextAction: "enable_write_policy" } as const
        : { state: "degraded", reasonCode, nextAction: capability.nextAction } as const;
  return {
    ...capability,
    ...projection,
    ...(capability.operations && {
      operations: capability.operations.map((operation) => {
        if (!operation.discoverable) return operation;
        if (projection.reasonCode === "probe_slow" &&
            !operonOperationPolicyAllows(input, operation.id)) {
          return { ...operation, reasonCode: "operation_policy_blocked", nextAction: "review_operation_policy" };
        }
        return { ...operation, reasonCode: projection.reasonCode, nextAction: projection.nextAction };
      }),
    }),
  };
}

export function projectCapabilityManifest(
  input: CapabilityManifestProjectionInput,
): CapabilityManifest {
  const operon = operonCapabilities(input);
  const filesystemOperon = input.filesystemOperonRead;
  // Custom vault exclusions make the read tools refuse every task read with
  // operon_filesystem_inventory_incomplete, whatever the cache state.
  const filesystemExcluded = filesystemOperon?.state === "ready" &&
    boolean(filesystemOperon.value.customExclusions);
  // An Operon configuration file the reads load (data.json, the plugin
  // manifest.json, state/pinned-tasks.json) cannot be parsed: the read tools
  // refuse every task read with operon_filesystem_configuration_invalid.
  const filesystemInvalid = filesystemOperon?.state === "ready" &&
    boolean(filesystemOperon.value.configurationInvalid);
  const filesystemConfigured = filesystemOperon?.state === "ready" &&
    boolean(filesystemOperon.value.configured);
  const filesystemSource = filesystemOperon?.state === "ready" &&
    boolean(filesystemOperon.value.filesystemCache);
  // The probe reads the cache readiness in the same observation as its source
  // and failed notes; the runtime status, collected before the probe, is only
  // a fallback for a probe that does not report it.
  const operonCacheReady = filesystemOperon?.state === "ready" && typeof filesystemOperon.value.cacheReady === "boolean"
    ? filesystemOperon.value.cacheReady : input.cacheReady;
  const filesystemCache = !filesystemInvalid && !filesystemExcluded && filesystemSource && operonCacheReady;
  const filesystemReady = filesystemConfigured && filesystemCache;
  // Without usable Operon settings the read tools still serve the canonical
  // fields decoded from the vault, with their freshness and limitations.
  const filesystemDegraded = !filesystemConfigured && filesystemCache;
  // A cache refresh that failed on listed notes leaves the cache in error, but
  // reads whose scope excludes those notes still answer.
  const filesystemScoped = filesystemOperon?.state === "ready" && !filesystemInvalid && !filesystemExcluded && !operonCacheReady &&
    boolean(filesystemOperon.value.scopedReads);
  const filesystemServes = filesystemReady || filesystemDegraded || filesystemScoped;
  const operonRead = filesystemOperon === undefined ? operon.read :
    entry(input, "operon-read", filesystemServes, filesystemServes,
      filesystemReady ? "ready" : filesystemScoped ? "operon_notes_unreadable" :
        filesystemDegraded ? "operon_settings_unavailable" :
        filesystemInvalid ? "operon_configuration_invalid" :
        filesystemExcluded ? "operon_vault_exclusions_configured" :
        filesystemOperon.state === "timed_out" ? "probe_slow" :
        filesystemConfigured ? "vault_backend_unavailable" : "operon_read_capability_missing",
      filesystemReady ? "none" : filesystemScoped ? "check_vault_filesystem" :
        filesystemDegraded ? "load_or_update_operon" :
        filesystemInvalid ? "check_vault_filesystem" :
        filesystemExcluded ? "use_live_runtime" :
        filesystemOperon.state === "timed_out" ? "retry_capability_probe" :
        filesystemConfigured ? "refresh_vault_cache" : "check_vault_filesystem",
      filesystemDegraded || filesystemScoped);
  const capabilities: CapabilityManifestEntry[] = [
    localRestCapability(input),
    vaultReadCapability(input),
    semanticCapability(input),
    atomicCapability(input, "governed-note-write"),
    atomicCapability(input, "governed-native-move"),
    atomicCapability(input, "governed-note-delete"),
    // Ready to undo an edit; undoing another change needs the grant of its inverse, and its preview says so.
    atomicCapability(input, "governed-undo"),
    atomicCapability(input, "governed-note-create"),
    atomicCapability(input, "governed-base-create"),
    atomicCapability(input, "governed-canvas-create"),
    baseRowsCapability(input),
    atomicCapability(input, "governed-frontmatter-write"),
    atomicCapability(input, "governed-canvas-write"),
    baseCapability(input),
    ...(input.assetRuntimeAvailable === true ||
    input.assetImportEnabled === true
      ? [assetCapability(input)]
      : []),
    operonRead,
    operon.write,
  ].map((capability) => projectSlowObservation(capability, input));
  const admissionPressured =
    input.admission.queued > 0 ||
    input.admission.rejectedQueueFull > 0 ||
    input.admission.rejectedIdentityQueueFull > 0 ||
    input.admission.timedOut > 0 ||
    input.admission.cancelled > 0;
  return {
    contractVersion: CAPABILITY_MANIFEST_CONTRACT_VERSION,
    profile: input.profile,
    registrationMode: input.registrationMode,
    probeTimeoutMs: CAPABILITY_PROBE_TIMEOUT_MS,
    summary: summarizeCapabilities(capabilities),
    admission: {
      transport: input.transport,
      state:
        input.transport === "stdio"
          ? "not-applicable"
          : admissionPressured
            ? "pressured"
            : "ready",
      ...input.admission,
    },
    capabilities,
    ...(mcpProtocolMode() === "dual"
      ? { applyConfirmation: applyConfirmationManifest() }
      : {}),
  };
}

function summarizeCapabilities(capabilities: readonly CapabilityManifestEntry[]): CapabilityManifest["summary"] {
  const summary = { ready: 0, degraded: 0, blocked: 0, unavailable: 0, hidden: 0 };
  for (const { state } of capabilities) summary[state]++;
  return summary;
}

export function restrictCapabilityManifest(
  manifest: CapabilityManifest,
  exposed: ReadonlySet<string>,
): CapabilityManifest {
  const capabilities = manifest.capabilities.map((capability): CapabilityManifestEntry => {
    const preferredTools = capability.preferredTools.filter((name) => exposed.has(name));
    const hidden = capability.discoverable && !visible(exposed, capability.id);
    return {
      ...capability,
      preferredTools,
      ...(capability.operations && {
        operations: capability.operations.filter(({ tool }) => exposed.has(tool)),
      }),
      ...(hidden && {
        discoverable: false,
        state: "hidden",
        reasonCode: "tool_allowlist_hidden",
        nextAction: "review_tool_allowlist",
      }),
    };
  });
  return {
    ...manifest,
    capabilities,
    summary: summarizeCapabilities(capabilities),
    ...(manifest.applyConfirmation && {
      applyConfirmation: {
        ...manifest.applyConfirmation,
        tools: manifest.applyConfirmation.tools.filter((name) => exposed.has(name)),
      },
    }),
  };
}

function applyConfirmationManifest(): NonNullable<CapabilityManifest["applyConfirmation"]> {
  const mode = applyConfirmationMode();
  return { mode, tools: mode === "elicit" ? [...APPLY_CONFIRMATION_TOOLS] : [] };
}

function normalizeProbeError<T>(error: unknown): NormalizedProbe<T> {
  if (isAxiosError(error)) {
    if (!error.response && (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT")) {
      return { state: "timed_out" };
    }
    if (error.response?.status === 401 || error.response?.status === 403) {
      return { state: "unauthorized" };
    }
  }
  if (error instanceof McpError && error.code === BaseErrorCode.TIMEOUT) {
    return { state: "timed_out" };
  }
  if (
    error instanceof McpError &&
    (error.code === BaseErrorCode.UNAUTHORIZED ||
      error.code === BaseErrorCode.FORBIDDEN)
  ) {
    return { state: "unauthorized" };
  }
  if (
    error instanceof McpError &&
    (error.code === BaseErrorCode.PARSING_ERROR ||
      error.code === BaseErrorCode.VALIDATION_ERROR)
  ) {
    return { state: "incompatible" };
  }
  return { state: "unavailable" };
}

async function probe<T>(
  operation: () => Promise<T>,
): Promise<NormalizedProbe<T>> {
  let timeout: NodeJS.Timeout | undefined;
  const bounded = new Promise<NormalizedProbe<T>>((resolve) => {
    timeout = setTimeout(
      () => resolve({ state: "timed_out" }),
      CAPABILITY_PROBE_TIMEOUT_MS,
    );
    timeout.unref();
  });
  const attempted = Promise.resolve()
    .then(operation)
    .then<NormalizedProbe<T>>((value) => ({ state: "ready", value }))
    .catch((error: unknown) => normalizeProbeError<T>(error));
  try {
    return await Promise.race([attempted, bounded]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function runtimeBoolean(
  runtimeStatus: unknown,
  section: string,
  property: string,
): boolean {
  return boolean(record(record(runtimeStatus)[section])[property]);
}

export function resolveToolRegistrationMode(
  obsidianService: ObsidianRestApiService | undefined,
): ToolRegistrationMode {
  if (config.obsidianRuntimeMode === "live") return "live";
  if (config.obsidianRuntimeMode === "hybrid") {
    return obsidianService ? "hybrid-live" : "hybrid-degraded";
  }
  return config.obsidianRuntimeMode;
}

/**
 * Whether a query embedder can be built from the current non-secret
 * configuration for the vault's model; never sends an embedding request.
 */
async function queryProviderHealth(
  dominantModel: string | undefined,
  dominantDimension: number | undefined,
): Promise<"verified" | "unverified" | "unusable"> {
  try {
    const selection = await getQueryEmbedder({
      provider: config.queryEmbedder,
      modelHint: config.queryEmbedderModelHint,
      model: config.queryEmbedderModel,
      vaultModel: dominantModel,
      vaultProvider: config.smartEnvDir
        ? await detectSmartEnvQueryProvider(config.smartEnvDir, dominantModel)
        : undefined,
      dimension: dominantDimension,
      ollamaBaseUrl:
        config.ollamaBaseUrl?.trim() ||
        (config.smartEnvDir
          ? await detectOllamaBaseUrlFromSmartEnv(
              config.smartEnvDir,
              dominantModel,
            )
          : undefined),
      openaiApiKey: config.openaiApiKey,
      openaiBaseUrl: config.openaiBaseUrl,
      openaiDimensions: Number.isFinite(
        Number(config.openaiEmbeddingDimensions),
      )
        ? Number(config.openaiEmbeddingDimensions)
        : undefined,
    });
    const health = semanticSearchHealth(selection.embed, dominantDimension ?? 0);
    return health === "verified"
      ? "verified"
      : health === "unverified"
        ? "unverified"
        : "unusable";
  } catch {
    return "unusable";
  }
}

export async function collectCapabilityManifest(options: {
  headlessMarkdownPlanFamilies?: readonly string[];
  headlessMarkdownPublicationFamilies?: readonly string[];
  publicationSession?: boolean;
  profile: ToolProfileId;
  registrationMode: ToolRegistrationMode;
  runtimeStatus: unknown;
  obsidianService: ObsidianRestApiService | undefined;
  vaultCacheAvailable: boolean;
  directVaultReadAvailable?: boolean;
  filesystemOperonRead?: () => Promise<Record<string, unknown>>;
  directVaultSearchAvailable?: boolean;
  probes?: CapabilityProbeDependencies;
  governedRuntimes: GovernedRuntimeAvailability;
}): Promise<CapabilityManifest> {
  const context = requestContextService.createRequestContext({
    operation: "collectCapabilityManifest",
  });
  const operonService = new OperonService();
  const staticRequirements: ToolStaticRequirement[] = [];
  if (options.vaultCacheAvailable) staticRequirements.push("vault-cache");
  if (config.assetImportEnabled) staticRequirements.push("asset-policy");
  if (options.directVaultReadAvailable !== undefined) staticRequirements.push("direct-vault-read");
  if (config.saveJournalDirectory || config.headlessCreateSaveJournalDirectory) staticRequirements.push("save-journal");
  const profileToolNames = compileToolProfileNames({
    profile: options.profile,
    registrationMode: "live",
    availableStaticRequirements: staticRequirements,
  });
  const modeToolNames = compileToolProfileNames({
    profile: options.profile,
    registrationMode: options.registrationMode,
    operonFilesystemReads: options.filesystemOperonRead !== undefined,
    availableStaticRequirements: staticRequirements,
    planningOnlyFamilies: options.headlessMarkdownPlanFamilies,
    publishingFamilies: options.headlessMarkdownPublicationFamilies,
    publicationSession: options.publicationSession,
  });
  const semanticEnabled = runtimeBoolean(
    options.runtimeStatus,
    "semanticCache",
    "enabled",
  );
  const localRestProbe = options.registrationMode.startsWith("headless-")
    ? undefined
    : options.probes?.localRest ??
      (options.obsidianService
        ? () =>
            options.obsidianService!.probeStatus(
              context,
              CAPABILITY_PROBE_TIMEOUT_MS,
            )
        : undefined);
  const atomicWriteProbe =
    options.probes?.atomicWrite ??
    (options.obsidianService
      ? () =>
          options.obsidianService!.getAtomicWriteStatus(
            context,
            CAPABILITY_PROBE_TIMEOUT_MS,
          )
      : undefined);
  const baseAtomicWriteProbe =
    options.probes?.baseAtomicWrite ??
    (options.obsidianService
      ? () =>
          options.obsidianService!.getBaseAtomicStatus(
            context,
            CAPABILITY_PROBE_TIMEOUT_MS,
          )
      : undefined);
  const operonProbe =
    options.probes?.operon ??
    (() => operonService.probeStatus(CAPABILITY_PROBE_TIMEOUT_MS));
  const semanticIndexProbe =
    semanticEnabled &&
    config.enableQueryEmbedding &&
    modeToolNames.includes("smart_semantic_search")
      ? (options.probes?.semanticIndex ??
        (async () => {
          const readiness = await getSemanticCacheService().probeReadiness();
          const provider = await queryProviderHealth(
            readiness.dominantModel,
            readiness.dominantDimension,
          );
          return {
            ...readiness,
            embedderReady: provider === "verified",
            queryUnverified: provider === "unverified",
          };
        }))
      : undefined;
  const unavailable = Promise.resolve<NormalizedProbe<never>>({
    state: "unavailable",
  });
  // Cold semantic validation can perform synchronous vector decoding on this
  // event loop. Collect the HTTP observations before it can delay their replies.
  const [localRest, atomicWrite, baseAtomicWrite, operon, filesystemOperonRead] = await Promise.all([
    localRestProbe ? probe(localRestProbe) : unavailable,
    atomicWriteProbe ? probe(atomicWriteProbe) : unavailable,
    baseAtomicWriteProbe ? probe(baseAtomicWriteProbe) : unavailable,
    probe(operonProbe),
    options.filesystemOperonRead ? probe(options.filesystemOperonRead) : undefined,
  ]);
  const observeSemanticLoad = () => {
    try {
      return options.probes?.semanticIndex
        ? options.probes.semanticLoading?.()
        : getSemanticCacheService().loadInProgress();
    } catch {
      return undefined;
    }
  };
  const existingLoad = semanticIndexProbe ? observeSemanticLoad() : undefined;
  const semanticIndex = await (semanticIndexProbe && !existingLoad?.recoveringLegacyCache
    ? probe(semanticIndexProbe)
    : unavailable);
  // A prior readiness observation cannot certify a search that must wait for
  // a migration or for its fallback rebuild.
  const loading = existingLoad?.recoveringLegacyCache
    ? existingLoad
    : semanticIndexProbe ? observeSemanticLoad() : undefined;
  const semanticLegacyCacheLoading = loading?.recoveringLegacyCache === true;
  // A probe that lost the race against a cold cache load is not a failure:
  // report the load while it is recent, and a timeout once it is stale.
  let semanticIndexLoading:
    | CapabilityManifestProjectionInput["semanticIndexLoading"]
    | undefined;
  if (
    !semanticLegacyCacheLoading &&
    semanticIndex.state === "timed_out" &&
    loading &&
    Date.now() - loading.startedAt < SEMANTIC_INITIAL_LOAD_GRACE_MS
  ) {
    const checkProvider = options.probes?.semanticIndex
      ? options.probes.semanticQueryProvider
      : queryProviderHealth;
    const provider = checkProvider
      ? await probe(() =>
          checkProvider(loading.dominantModel, loading.dominantDimension),
        )
      : undefined;
    semanticIndexLoading = {
      persistedVectorCount: loading.persistedVectorCount,
      queryProvider: provider?.state === "ready" ? provider.value : "unknown",
    };
  }
  const unavailableGovernedNames = new Set<string>([
    ...(!options.governedRuntimes.note
      ? [
          ...TOOL_FAMILIES["governed-note-write"],
          ...TOOL_FAMILIES["governed-native-move"],
          ...TOOL_FAMILIES["governed-note-delete"],
          ...TOOL_FAMILIES["governed-note-create"],
          ...TOOL_FAMILIES["governed-base-create"],
          ...TOOL_FAMILIES["governed-canvas-create"],
          ...TOOL_FAMILIES["governed-base-rows"],
          ...TOOL_FAMILIES["governed-frontmatter-write"],
        ]
      : []),
    ...(!options.governedRuntimes.undo ? TOOL_FAMILIES["governed-undo"] : []),
    ...(!options.governedRuntimes.canvas
      ? TOOL_FAMILIES["governed-canvas-write"]
      : []),
    ...(!options.governedRuntimes.base
      ? TOOL_FAMILIES["governed-base-write"]
      : []),
    ...(!options.governedRuntimes.asset
      ? TOOL_FAMILIES["governed-asset-import"]
      : []),
  ]);
  const visibleToolNames = modeToolNames.filter(
    (name) => !unavailableGovernedNames.has(name) ||
      (options.headlessMarkdownPlanFamilies?.some(family => family === getToolSurfaceEntry(name)?.family) &&
        (/_(?:plan|status)$/u.test(name) || (/_apply$/u.test(name) &&
          options.headlessMarkdownPublicationFamilies?.includes(getToolSurfaceEntry(name)?.family ?? "") === true))),
  );
  const admission = httpAdmissionController.getSnapshot();
  const pluginVersion = (observed: NormalizedProbe<{ plugin?: unknown }>) =>
    observed.state === "ready" ? record(observed.value.plugin).version : undefined;
  const updates = bridgeUpdates({
    "obsidian-atomic-write-bridge": pluginVersion(atomicWrite),
    "obsidian-bases-bridge": pluginVersion(baseAtomicWrite),
    "optimike-operon-bridge": operon.state === "ready" ? record(record(operon.value.live).bridge).version : undefined,
  });
  const manifest = projectCapabilityManifest({
    profile: options.profile,
    registrationMode: options.registrationMode,
    profileToolNames,
    modeToolNames,
    visibleToolNames,
    transport: config.mcpTransportType,
    cacheReady: runtimeBoolean(options.runtimeStatus, "sharedCache", "ready"),
    directVaultReadAvailable: options.directVaultReadAvailable,
    filesystemOperonRead,
    directVaultSearchAvailable: options.directVaultSearchAvailable,
    semanticEnabled,
    queryEmbeddingEnabled: config.enableQueryEmbedding,
    semanticIndex,
    semanticIndexLoading,
    semanticLegacyCacheLoading,
    operonMutationsEnabled: config.operonMutationsEnabled,
    writeMode: config.mcpWriteMode,
    operonAllowedPathPrefixesConfigured:
      config.operonMutationAllowedPathPrefixes.length > 0,
    assetImportEnabled: config.assetImportEnabled,
    assetRuntimeAvailable: options.governedRuntimes.asset,
    localRest,
    atomicWrite,
    baseAtomicWrite,
    operon,
    admission: {
      inFlight: admission.inFlight,
      queued: admission.queued,
      rejectedQueueFull: admission.rejectedQueueFull,
      rejectedIdentityQueueFull: admission.rejectedIdentityQueueFull,
      timedOut: admission.timedOut,
      cancelled: admission.cancelled,
    },
  });
  return updates ? { ...manifest, bridgeUpdates: updates } : manifest;
}
