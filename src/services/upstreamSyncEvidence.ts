import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod/v3";
import { config } from "../config/index.js";
import type { FilesystemWriteAuthority, FilesystemWriteDeadlines } from "./operations/headlessWriteAuthority.js";
import { syncVaultBinding } from "./syncVaultBinding.js";

const timestamp = z.string().datetime({ precision: 3 }).refine(value =>
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
);
const binding = z.string().regex(/^[a-f0-9]{64}$/u);
const receiptSchema = z.object({
  version: z.union([z.literal(2), z.literal(3)]),
  vaultBinding: binding,
  clientBinding: binding.nullable().optional(),
  heartbeatAt: timestamp,
  state: z.enum(["ok", "running", "error"]),
  lastSuccessfulPull: z.object({ startedAt: timestamp, completedAt: timestamp }).nullable(),
});

const CURRENT_SECONDS = 180;
const STALL_SECONDS = 600;
const OBSERVATION_TIMEOUT_MS = 750;

type UpstreamSyncEvidence = {
  upstreamSync: "current" | "lagging" | "stalled" | "error" | "unknown";
  lastSuccessfulPullAt: string | null;
  lagSecondsUpperBound: number | null;
  evidenceSource: "heartbeat-file";
};

const unknownEvidence: UpstreamSyncEvidence = {
  upstreamSync: "unknown",
  lastSuccessfulPullAt: null,
  lagSecondsUpperBound: null,
  evidenceSource: "heartbeat-file",
};

async function readReceipt(filename: string, requireClientBinding: boolean): Promise<unknown> {
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(4097);
    const stat = await file.stat();
    if (!stat.isFile() || (requireClientBinding && stat.nlink !== 1)) return undefined;
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead < buffer.length) return JSON.parse(buffer.toString("utf8", 0, bytesRead));
    return undefined;
  } finally {
    await file.close();
  }
}

type UpstreamSyncSample = {
  (): UpstreamSyncEvidence;
  readonly running?: boolean;
};

async function captureUpstreamSync(
  vaultRoot: string, filename: string, requireClientBinding = false, clock = Date.now,
): Promise<UpstreamSyncSample> {
  const [vault, receiptPath] = await Promise.all([realpath(vaultRoot), realpath(filename)]);
  const relative = path.relative(vault, receiptPath);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
    return () => unknownEvidence;
  }

  const [raw, vaultBinding] = await Promise.all([readReceipt(receiptPath, requireClientBinding), syncVaultBinding(vault)]);
  const receipt = receiptSchema.safeParse(raw);
  if (!receipt.success || receipt.data.vaultBinding !== vaultBinding ||
      (requireClientBinding && (receipt.data.version !== 3 || !receipt.data.clientBinding))) return () => unknownEvidence;

  const { heartbeatAt, state, lastSuccessfulPull } = receipt.data;
  const now = clock();
  const heartbeat = Date.parse(heartbeatAt);
  const started = lastSuccessfulPull ? Date.parse(lastSuccessfulPull.startedAt) : null;
  const completed = lastSuccessfulPull ? Date.parse(lastSuccessfulPull.completedAt) : null;
  if (heartbeat > now || (started !== null && completed !== null &&
      (started > completed || completed > heartbeat))) return () => unknownEvidence;

  // A running pull leaves the previous successful observation intact.
  const lagSecondsUpperBound = started === null ? null : Math.ceil((now - started) / 1000);
  let upstreamSync: UpstreamSyncEvidence["upstreamSync"] = "unknown";
  if (now - heartbeat > STALL_SECONDS * 1000) upstreamSync = "stalled";
  else if (state === "error") upstreamSync = "error";
  else if (lagSecondsUpperBound !== null) {
    upstreamSync = lagSecondsUpperBound > CURRENT_SECONDS ? "lagging" : "current";
  }

  const evidence: UpstreamSyncEvidence = {
    upstreamSync,
    lastSuccessfulPullAt: lastSuccessfulPull?.completedAt ?? null,
    lagSecondsUpperBound,
    evidenceSource: "heartbeat-file",
  };
  return Object.assign(() => evidence, { running: state === "running" });
}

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

type SyncWriteRefusal = "disabled" | "stalled" | "error" | "running" | "evidence_unavailable" | "pull_too_old";

export type SyncWriteVerdict = { evidence: UpstreamSyncEvidence; refusal?: SyncWriteRefusal };

function evaluateHeadlessSyncWrite(sample: UpstreamSyncSample, maximumAge: number): SyncWriteVerdict {
  const evidence = sample();
  const state = evidence.upstreamSync;
  const refusal = state === "stalled" || state === "error" ? state
    : sample.running ? "running"
    : state === "unknown" || evidence.lagSecondsUpperBound === null ? "evidence_unavailable"
    : evidence.lagSecondsUpperBound > maximumAge ? "pull_too_old"
    : undefined;
  return { evidence, refusal };
}

/** For callers already holding the vault write lock. Observe afresh at each admission point. */
export async function readHeadlessSyncWriteVerdict(
  vaultRoot: string, file: string | undefined, maximumAge: number, clock = Date.now,
): Promise<SyncWriteVerdict> {
  if (!Number.isSafeInteger(maximumAge) || maximumAge <= 0) {
    return { evidence: unknownEvidence, refusal: "disabled" };
  }
  const sample = file && path.isAbsolute(file)
    ? await captureUpstreamSync(vaultRoot, file, true, clock).catch(() => () => unknownEvidence)
    : () => unknownEvidence;
  return evaluateHeadlessSyncWrite(sample, maximumAge);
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
