import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../config/index.js";
import type { FilesystemWriteAuthority, FilesystemWriteDeadlines } from "./operations/headlessWriteAuthority.js";
import {
  captureUpstreamSync, unknownEvidence,
  type SyncWriteVerdict, type UpstreamSyncEvidence,
} from "./upstreamSyncReceipt.js";

const OBSERVATION_TIMEOUT_MS = 750;

let inFlight: Promise<UpstreamSyncEvidence> | undefined;

export async function readConfiguredHeadlessSync(): Promise<UpstreamSyncEvidence | undefined> {
  const file = config.upstreamSyncHeartbeatFile;
  if (!config.obsidianRuntimeMode.startsWith("headless-") || !file) return undefined;
  const vault = config.obsidianVaultPath;
  if (!vault || !path.isAbsolute(file)) return unknownEvidence;
  if (inFlight) return inFlight;

  // Keep the slot occupied until the I/O settles, even after the reply budget.
  const controller = new AbortController();
  const observation = captureUpstreamSync(vault, file).then(sample => sample()).catch(() => unknownEvidence).finally(() => {
    controller.abort();
    inFlight = undefined;
  });
  inFlight = Promise.race([
    observation,
    delay(OBSERVATION_TIMEOUT_MS, unknownEvidence, { signal: controller.signal }).catch(() => unknownEvidence),
  ]);
  return inFlight;
}

/** An admission snapshot only. Future effects must read again under their own held lock. */
export function checkConfiguredHeadlessSyncWrite(
  authority: FilesystemWriteAuthority, options?: FilesystemWriteDeadlines,
): Promise<SyncWriteVerdict> {
  const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;
  if (config.obsidianRuntimeMode !== "headless-filesystem" || config.mcpWriteMode === "readonly" || maximumAge === undefined) {
    return Promise.resolve({ evidence: unknownEvidence, refusal: "disabled" });
  }
  return authority.lock.checkSyncAdmission(config.upstreamSyncHeartbeatFile, maximumAge, options);
}
