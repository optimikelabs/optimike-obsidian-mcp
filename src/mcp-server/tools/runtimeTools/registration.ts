import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { config } from "../../../config/index.js";
import { BaseRowsPatchRuntime } from "../../../services/baseRowsPatchRuntime.js";
import { restBaseRowSelection } from "../../../services/baseRowSelection.js";
import { registerBaseRowsPatchTools } from "../baseRowsPatchTools/index.js";
import { readOnlyFilesStatus } from "../../../services/readOnlyFiles.js";
import { configuredHeadlessMarkdownPlans, configuredHeadlessMarkdownPublications, headlessPublicationSession } from "../../../services/operations/headlessMarkdownPlanPolicy.js";
import { registerNoteCreateTools } from "../noteCreateTools/index.js";
import { registerVaultFileCreateTools } from "../vaultFileCreateTools/index.js";
import { registerNativeNoteMoveTools } from "../nativeNoteMoveTools/index.js";
import { registerNoteDeleteTools } from "../noteDeleteTools/index.js";
import { registerUndoTools } from "../undoTools/index.js";
import {
  MAINTENANCE_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from "../../toolAnnotations.js";
import {
  collectRuntimeStatus,
  projectPublicRuntimeMaintenanceResult,
  projectPublicRuntimeStatus,
  runRuntimeMaintenance,
} from "../../../services/runtimeState.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import type { ObsidianRestApiService } from "../../../services/obsidianRestAPI/service.js";
import {
  collectCapabilityManifest,
  restrictCapabilityManifest,
  resolveToolRegistrationMode,
  type CapabilityProbeDependencies,
} from "../../../services/capabilityManifest.js";
import { resolveToolProfile, restrictedToolNames } from "../../toolProfileRuntime.js";
import {
  registerGovernedNoteReplaceTools,
  type GovernedNoteReplaceRuntime,
} from "../governedNoteReplaceTools/index.js";
import { registerGovernedFrontmatterTools } from "../governedFrontmatterTools/index.js";
import { registerGovernedTextPatchTools } from "../governedTextPatchTools/index.js";
import { registerGovernedBaseFormulaTools } from "../governedBaseFormulaTools/index.js";
import { registerGovernedBaseConfigTools } from "../governedBaseConfigTools/registration.js";
import type { GovernedBaseFormulaRuntime } from "../../../services/baseFormulaProjectionRuntime.js";
import type { GovernedCanvasRuntime } from "../../../services/canvasProjectionRuntime.js";
import { registerGovernedCanvasTools } from "../governedCanvasTools/index.js";
import { configuredFilesystemOperonReads, filesystemOperonService } from "../../../services/operon/filesystemService.js";
import { registerOperonTools } from "../operonTools/index.js";
import { registerOperationCloseTool, registerOperationCockpitTool } from "../operationCockpitTools/index.js";
import { registerSaveJournalAlertsTool } from "../saveJournalAlertsTool/index.js";
import type { PendingOperationSource } from "../../../services/operationCockpit.js";
import { mcpSchema } from "../../mcpSchema.js";
import { headlessSearchEnabled } from "../../../services/headlessVaultSearch.js";
import { configuredHeadlessVaultReader, directVaultFreshness, HeadlessVaultReader } from "../../../services/headlessVaultReader.js";
import { readConfiguredHeadlessSync } from "../../../services/upstreamSyncEvidence.js";

const MaintenanceInputSchema = z.object({
  action: z
    .enum([
      "integrity_check",
      "run_maintenance",
      "checkpoint_wal",
      "refresh_vault_cache",
      "refresh_semantic_cache",
      "refresh_tasks_cache",
      "refresh_all",
    ])
    .describe(
      "Maintenance action to run on the shared local runtime. checkpoint_wal writes the shared cache WAL back and truncates it without deleting data or running VACUUM; run_maintenance also VACUUMs (heavy, needs free disk about the size of the database).",
    ),
});

const RuntimeStatusInputSchema = z
  .object({
    // Used by the local stdio proxy only. The backend recomputes its private
    // target proof and returns a boolean, never this challenge or a vault
    // digest. Normal runtime status callers omit it.
    expectedDestructiveVaultAttestation: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
  })
  .strict();

export async function registerRuntimeTools(
  server: McpServer,
  obsidianService: ObsidianRestApiService | undefined,
  vaultCacheService: VaultCacheService | undefined,
  governedNoteReplaceRuntime: GovernedNoteReplaceRuntime | undefined,
  governedBaseFormulaRuntime: GovernedBaseFormulaRuntime | undefined,
  governedCanvasRuntime: GovernedCanvasRuntime | undefined,
  capabilityProbes?: CapabilityProbeDependencies,
): Promise<void> {
  const profile = resolveToolProfile();
  const registrationMode = resolveToolRegistrationMode(obsidianService);
  const filesystemOperon = configuredFilesystemOperonReads() ? filesystemOperonService(vaultCacheService) : undefined;
  server.registerTool(
    "obsidian_runtime_status",
    {
      description:
        "Returns redacted runtime diagnostics plus the versioned capability manifest and safe image-import policy discovery. Asset policy reports only vault-relative destination/conversion/ingress facts and the observed Obsidian attachment-folder relationship; physical paths, URLs, secrets, note content, and raw configuration are never returned.",
      inputSchema: mcpSchema(RuntimeStatusInputSchema.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (params: z.infer<typeof RuntimeStatusInputSchema>) => {
      const directReader = obsidianService ? undefined : configuredHeadlessVaultReader();
      const searchEnabled = headlessSearchEnabled();
      const searchReader = searchEnabled && config.obsidianVaultPath
        ? directReader ?? new HeadlessVaultReader(config.obsidianVaultPath)
        : undefined;
      const directAvailability = directReader?.isAvailable();
      const [runtimeStatus, upstreamSync, directVaultReadAvailable, searchAvailable] = await Promise.all([
        collectRuntimeStatus(vaultCacheService),
        readConfiguredHeadlessSync(),
        directAvailability,
        searchReader === directReader ? directAvailability : searchReader?.isAvailable(),
      ]);
      const headlessRead = directReader
        ? { ...directVaultFreshness(upstreamSync), available: directVaultReadAvailable }
        : upstreamSync;
      const capabilityManifest = await collectCapabilityManifest({
        profile,
        registrationMode,
        publicationSession: headlessPublicationSession(),
        headlessMarkdownPlanFamilies: governedNoteReplaceRuntime?.planningOnly ? configuredHeadlessMarkdownPlans() : undefined,
        headlessMarkdownPublicationFamilies: governedNoteReplaceRuntime?.planningOnly ? configuredHeadlessMarkdownPublications() : undefined,
        runtimeStatus,
        obsidianService,
        vaultCacheAvailable: Boolean(vaultCacheService),
        directVaultReadAvailable,
        filesystemOperonRead: filesystemOperon ? () => filesystemOperon.configurationReadiness() : undefined,
        directVaultSearchAvailable: searchEnabled && Boolean(searchAvailable),
        probes: capabilityProbes,
        governedRuntimes: {
          note: Boolean(governedNoteReplaceRuntime && !governedNoteReplaceRuntime.planningOnly),
          base: Boolean(governedBaseFormulaRuntime),
          canvas: Boolean(governedCanvasRuntime),
          asset: Boolean(governedNoteReplaceRuntime?.assetImport),
          undo: Boolean(governedNoteReplaceRuntime?.undo),
        },
      });
      const exposed = restrictedToolNames(server);
      // The file list the cache already holds, never a walk of the vault.
      const readOnlyFiles = readOnlyFilesStatus(config.readOnlyFiles.length && vaultCacheService?.isReady()
        ? vaultCacheService.getEntriesByPrefix("").map(entry => entry.path) : undefined);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...projectPublicRuntimeStatus(runtimeStatus, {
                  expectedDestructiveVaultAttestation:
                    params.expectedDestructiveVaultAttestation,
                }),
                ...(governedNoteReplaceRuntime?.undoRecorder && { previousTexts: governedNoteReplaceRuntime.undoRecorder.summary }),
                ...(headlessRead && { headlessRead }),
                ...(searchEnabled && {
                  headlessSearch: {
                    source: "filesystem-direct",
                    available: Boolean(searchAvailable),
                    // Configuration only: loading the index here would cost a search.
                    ...(process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH === "true" && {
                      semanticIndex: {
                        configured: Boolean(process.env.SMART_ENV_GENERATION_POINTER),
                        note: "Separate from semanticCache. Its health is not checked here: read hybridSearch in a ranked search answer.",
                      },
                    }),
                  },
                }),
                ...(governedNoteReplaceRuntime?.planningOnly && {
                  headlessMarkdownPlans: { families: configuredHeadlessMarkdownPlans(),
                    publicationAvailable: configuredHeadlessMarkdownPublications().length > 0,
                    ...(configuredHeadlessMarkdownPublications().length ? { publicationFamilies: configuredHeadlessMarkdownPublications(),
                      // How created notes are kept in their directories (see the headless profile guide).
                      createProtection: config.headlessCreateProtection ?? null } : {}) },
                }),
                ...(readOnlyFiles && { readOnlyFiles }),
                capabilityManifest: exposed
                  ? restrictCapabilityManifest(capabilityManifest, exposed)
                  : capabilityManifest,
              },
              null,
              2,
            ),
          },
        ],
        isError: false,
      };
    },
  );
  server.registerTool(
    "obsidian_runtime_maintenance",
    {
      description:
        "Runs integrity checks, maintenance, or cache refresh actions for the local shared runtime.",
      inputSchema: mcpSchema(MaintenanceInputSchema.shape),
      annotations: MAINTENANCE_TOOL_ANNOTATIONS,
    },
    async (params: z.infer<typeof MaintenanceInputSchema>) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            projectPublicRuntimeMaintenanceResult(
              params.action,
              await runRuntimeMaintenance(params.action, vaultCacheService),
            ),
            null,
            2,
          ),
        },
      ],
      isError: false,
    }),
  );

  const pendingOperationSources: PendingOperationSource[] = [];
  if (governedNoteReplaceRuntime && !governedNoteReplaceRuntime.planningOnly) {
    pendingOperationSources.push(governedNoteReplaceRuntime);
  }
  if (governedBaseFormulaRuntime) {
    pendingOperationSources.push(governedBaseFormulaRuntime);
  }
  if (governedCanvasRuntime) {
    pendingOperationSources.push(governedCanvasRuntime);
  }
  registerOperationCockpitTool(server, pendingOperationSources);
  registerSaveJournalAlertsTool(server, () => governedNoteReplaceRuntime?.publishedReplacements ?? []);
  registerOperationCloseTool(server, governedNoteReplaceRuntime?.planningOnly ? undefined : governedNoteReplaceRuntime);

  const headlessFamilies = configuredHeadlessMarkdownPlans();
  const familyRuntime = (family: typeof headlessFamilies[number]) =>
    governedNoteReplaceRuntime?.planningOnly && !headlessFamilies.includes(family) ? undefined : governedNoteReplaceRuntime;
  await registerGovernedNoteReplaceTools(server, familyRuntime("note-replace"));
  registerNativeNoteMoveTools(server, governedNoteReplaceRuntime?.nativeMove, governedNoteReplaceRuntime?.moveBatch);
  registerNoteDeleteTools(server, governedNoteReplaceRuntime?.noteDelete);
  registerNoteCreateTools(server, governedNoteReplaceRuntime?.noteCreate);
  registerUndoTools(server, governedNoteReplaceRuntime?.undo);
  registerVaultFileCreateTools(server, [governedNoteReplaceRuntime?.baseCreate, governedNoteReplaceRuntime?.canvasCreate]);
  registerBaseRowsPatchTools(
    server,
    governedNoteReplaceRuntime && obsidianService
      ? new BaseRowsPatchRuntime(
          governedNoteReplaceRuntime,
          restBaseRowSelection(obsidianService),
        )
      : undefined,
  );
  await registerGovernedTextPatchTools(server, familyRuntime("text-patch"));
  await registerGovernedFrontmatterTools(server, familyRuntime("frontmatter-patch"));
  await registerGovernedBaseFormulaTools(server, governedBaseFormulaRuntime);
  registerGovernedBaseConfigTools(server, governedBaseFormulaRuntime?.configPatch);
  await registerGovernedCanvasTools(server, governedCanvasRuntime);
  await registerOperonTools(server, vaultCacheService);
}
