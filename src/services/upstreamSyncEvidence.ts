import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../config/index.js";
import type { FilesystemWriteAuthority, FilesystemWriteDeadlines } from "./operations/headlessWriteAuthority.js";
import {
  captureUpstreamSync, unknownEvidence,
  type SyncWriteVerdict, type UpstreamSyncEvidence, type UpstreamSyncSample,
} from "./upstreamSyncReceipt.js";

export type { UpstreamSyncSample };

const OBSERVATION_TIMEOUT_MS = 750;

const unknownSample: UpstreamSyncSample = () => unknownEvidence;

let inFlight: Promise<UpstreamSyncSample> | undefined;

export async function captureConfiguredHeadlessSync(): Promise<UpstreamSyncSample | undefined> {
  if (!config.obsidianRuntimeMode.startsWith("headless-")) return;
  return captureBoundedUpstreamSync(config.obsidianVaultPath, config.upstreamSyncHeartbeatFile);
}

// Shadow parity observes the receipt in its coordinator so its worker can
// replay without filesystem permission for the external heartbeat file.
export async function captureBoundedUpstreamSync(
  vault?: string, file?: string, fingerprintReceipt = false,
): Promise<UpstreamSyncSample | undefined> {
  if (!file) return;
  if (!vault || !path.isAbsolute(file)) return unknownSample;
  if (inFlight) return inFlight;

  // Keep the slot occupied until the I/O settles, even after the reply budget.
  const controller = new AbortController();
  const observation = captureUpstreamSync(vault, file, false, undefined, fingerprintReceipt).catch(() => unknownSample).finally(() => {
    controller.abort();
    inFlight = undefined;
  });
  inFlight = Promise.race([
    observation,
    delay(OBSERVATION_TIMEOUT_MS, unknownSample, { signal: controller.signal }).catch(() => unknownSample),
  ]);
  return inFlight;
}

export async function readConfiguredHeadlessSync(): Promise<UpstreamSyncEvidence | undefined> {
  return (await captureConfiguredHeadlessSync())?.();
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

export function isSyncConflictPath(relative: string): boolean {
  return !/[:\\\x00-\x1f]/u.test(relative) &&
    relative.split("/").every(part => part && part !== "." && part !== "..") &&
    / \(Conflicted copy [^/]+ \d{12}\)\.md$/u.test(relative);
}
