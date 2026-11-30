import type { installHeadlessOracleGate } from "../../headlessOracleGate.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { BaseRowsPatchRuntime } from "../../../services/baseRowsPatchRuntime.js";
import { restBaseRowSelection } from "../../../services/baseRowSelection.js";
import { registerBaseRowsPatchTools } from "../baseRowsPatchTools/index.js";
import { registerNoteCreateTools } from "../noteCreateTools/index.js";
import { registerVaultFileCreateTools } from "../vaultFileCreateTools/index.js";
import { registerNativeNoteMoveTools } from "../nativeNoteMoveTools/index.js";
import { registerNoteDeleteTools } from "../noteDeleteTools/index.js";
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
  resolveToolRegistrationMode,
  type CapabilityProbeDependencies,
} from "../../../services/capabilityManifest.js";
import { resolveToolProfile } from "../../toolProfileRuntime.js";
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
import { registerOperonTools } from "../operonTools/index.js";
import { registerOperationCloseTool, registerOperationCockpitTool } from "../operationCockpitTools/index.js";
import { registerFilesystemRevertTools } from "../operationCockpitTools/revert.js";
import type { PendingOperationSource } from "../../../services/operationCockpit.js";
import { mcpSchema } from "../../mcpSchema.js";
import { config } from "../../../config/index.js";
import { HeadlessNoteOperations } from "../../../services/operations/headlessNoteOperations.js";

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
  oracleVersions?: Awaited<ReturnType<typeof installHeadlessOracleGate>>,
): Promise<void> {
  const profile = resolveToolProfile();
  const registrationMode = resolveToolRegistrationMode(obsidianService);
  const headless = registrationMode === "headless-filesystem" && vaultCacheService && config.obsidianVaultPath
    ? new HeadlessNoteOperations(config.obsidianVaultPath, config.obsidianNoteReplaceJournalPath, vaultCacheService)
    : undefined;
  server.registerTool(
    "obsidian_runtime_status",
    {
      description:
        "Returns redacted runtime diagnostics plus the versioned capability manifest and safe image-import policy discovery. Asset policy reports only vault-relative destination/conversion/ingress facts and the observed Obsidian attachment-folder relationship; physical paths, URLs, secrets, note content, and raw configuration are never returned.",
      inputSchema: mcpSchema(RuntimeStatusInputSchema.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (params: z.infer<typeof RuntimeStatusInputSchema>) => {
      const runtimeStatus = await collectRuntimeStatus(vaultCacheService);
      const capabilityManifest = await collectCapabilityManifest({
        profile,
        registrationMode,
        runtimeStatus,
        externalGeneration: runtimeStatus.externalGeneration,
        obsidianService,
        vaultCacheAvailable: Boolean(vaultCacheService),
        oracleVersions: oracleVersions?.policy === "strict" ? oracleVersions : undefined,
        probes: { atomicWrite: governedNoteReplaceRuntime?.isFilesystem
          ? () => governedNoteReplaceRuntime.filesystemStatus() : undefined, ...capabilityProbes },
        governedRuntimes: {
          note: Boolean(governedNoteReplaceRuntime),
          base: Boolean(governedBaseFormulaRuntime),
          canvas: Boolean(governedCanvasRuntime),
          asset: Boolean(governedNoteReplaceRuntime?.assetImport),
        },
      });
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
                capabilityManifest,
                ...(oracleVersions ? { oracleVersions } : {}),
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
  if (governedNoteReplaceRuntime) {
    pendingOperationSources.push(governedNoteReplaceRuntime);
  }
  if (governedBaseFormulaRuntime) {
    pendingOperationSources.push(governedBaseFormulaRuntime);
  }
  if (governedCanvasRuntime) {
    pendingOperationSources.push(governedCanvasRuntime);
  }
  registerOperationCockpitTool(server, pendingOperationSources, governedNoteReplaceRuntime?.isFilesystem === true);
  registerOperationCloseTool(server, governedNoteReplaceRuntime?.isFilesystem ? undefined : governedNoteReplaceRuntime);
  registerFilesystemRevertTools(server, registrationMode === "headless-filesystem" ? governedNoteReplaceRuntime?.filesystemRevert : undefined);

  await registerGovernedNoteReplaceTools(server, registrationMode === "headless-guarded" ? undefined : governedNoteReplaceRuntime);
  registerNativeNoteMoveTools(server, headless ? {
    plan: input => headless.planMove(input),
    apply: (ref, key) => headless.apply("move", ref, key),
    status: ref => headless.status("move", ref),
    recover: (ref, key, action) => headless.recover("move", ref, key, action),
  } : governedNoteReplaceRuntime?.nativeMove);
  registerNoteDeleteTools(server, headless ? {
    plan: input => headless.planDelete(input),
    apply: (ref, key) => headless.apply("delete", ref, key),
    status: ref => headless.status("delete", ref),
    recover: (ref, key, action) => headless.recover("delete", ref, key, action),
  } : governedNoteReplaceRuntime?.noteDelete);
  registerNoteCreateTools(server, governedNoteReplaceRuntime?.noteCreate);
  registerVaultFileCreateTools(server, [governedNoteReplaceRuntime?.baseCreate, governedNoteReplaceRuntime?.canvasCreate]);
  registerBaseRowsPatchTools(
    server,
    governedNoteReplaceRuntime && obsidianService
      ? new BaseRowsPatchRuntime(
          governedNoteReplaceRuntime,
          restBaseRowSelection(obsidianService),
        )
      : undefined,
    governedNoteReplaceRuntime?.headlessBaseRows,
  );
  await registerGovernedTextPatchTools(server, governedNoteReplaceRuntime);
  await registerGovernedFrontmatterTools(server, governedNoteReplaceRuntime);
  await registerGovernedBaseFormulaTools(server, governedBaseFormulaRuntime);
  registerGovernedBaseConfigTools(server, governedBaseFormulaRuntime?.configPatch);
  await registerGovernedCanvasTools(server, governedCanvasRuntime);
  await registerOperonTools(server, registrationMode.startsWith("headless-"), vaultCacheService, governedNoteReplaceRuntime);
}
