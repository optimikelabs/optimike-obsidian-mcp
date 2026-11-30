import path from "node:path";
import { config } from "../../config/index.js";
import { logger, requestContextService } from "../../utils/index.js";
import { AdapterHistorySource } from "./historyClient.js";
import { SyncReconcilerLedger, type OperationReconciliation } from "./ledger.js";
import { SyncReconciler, type SyncReconcilerStatus } from "./reconciler.js";

export { SyncReconciler } from "./reconciler.js";
export type { OperationReconciliation } from "./ledger.js";

export type SyncReconcilerPublicStatus =
  | { enabled: false }
  | { enabled: true; state: "misconfigured"; missing: string[] }
  | (SyncReconcilerStatus & { state: "running" });

let active: SyncReconciler | undefined;
let misconfigured: string[] | undefined;

/** Start the reconciler for a headless vault when it is configured. */
export function startHeadlessSyncReconciler(vaultRoot: string, journalPath: string): SyncReconciler | undefined {
  const settings = config.syncReconciler;
  if (!settings.enabled || active) return active;
  const missing = [
    ...(settings.obCli ? [] : ["MCP_SYNC_RECONCILER_OB_CLI"]),
    ...(settings.readerPath ? [] : ["MCP_SYNC_RECONCILER_READER_PATH"]),
    // The Sync client keeps one link per remote vault and HOME: the reader needs its own HOME.
    ...(settings.readerHome ? [] : ["MCP_SYNC_RECONCILER_READER_HOME"]),
    ...(settings.serverDevices.length ? [] : ["MCP_SYNC_RECONCILER_SERVER_DEVICES"]),
  ];
  const relative = settings.readerPath ? path.relative(path.resolve(vaultRoot), path.resolve(settings.readerPath)) : "";
  if (settings.readerPath && (!relative || (!relative.startsWith("..") && !path.isAbsolute(relative)))) {
    missing.push("MCP_SYNC_RECONCILER_READER_PATH outside the vault");
  }
  if (settings.readerHome && process.env.HOME && path.resolve(settings.readerHome) === path.resolve(process.env.HOME)) {
    missing.push("MCP_SYNC_RECONCILER_READER_HOME distinct from the server HOME");
  }
  if (missing.length) {
    misconfigured = missing;
    logger.warning("Sync reconciler disabled by its configuration.", requestContextService.createRequestContext({ operation: "SyncReconcilerStart", missing }));
    return undefined;
  }
  active = new SyncReconciler({
    vaultRoot,
    ledger: new SyncReconcilerLedger(`${journalPath}.sync-reconciler.sqlite`),
    history: new AdapterHistorySource({
      obCli: settings.obCli!, readerPath: settings.readerPath!,
      env: { ...readerEnvironment(), HOME: settings.readerHome!, XDG_CONFIG_HOME: path.join(settings.readerHome!, ".config") },
    }),
    serverDevices: settings.serverDevices,
    deltaMs: settings.windowSeconds * 1000,
    watchMs: settings.watchHours * 3_600_000,
    ...(settings.scheduleSeconds ? { scheduleMs: settings.scheduleSeconds.map(seconds => seconds * 1000) } : {}),
  });
  active.start();
  return active;
}

/** The adapter receives only what Node needs, never the server's secrets. */
function readerEnvironment(): NodeJS.ProcessEnv {
  const keep = ["PATH", "TZ", "LANG", "LC_ALL", "NODE_OPTIONS", "SystemRoot", "TEMP", "TMP", "TMPDIR"];
  return Object.fromEntries(keep.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
}

export function activeSyncReconciler(): SyncReconciler | undefined {
  return active;
}

export function syncReconcilerStatus(): SyncReconcilerPublicStatus {
  if (active) return { ...active.status(), state: "running" };
  if (misconfigured) return { enabled: true, state: "misconfigured", missing: misconfigured };
  return { enabled: false };
}

export function operationReconciliation(operationId: string): OperationReconciliation | undefined {
  try { return active?.operation(operationId); } catch { return undefined; }
}
