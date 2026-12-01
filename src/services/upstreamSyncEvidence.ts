import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod/v3";
import { config } from "../config/index.js";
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

async function readReceipt(filename: string): Promise<unknown> {
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(4097);
    if (!(await file.stat()).isFile()) return undefined;
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead < buffer.length) return JSON.parse(buffer.toString("utf8", 0, bytesRead));
    return undefined;
  } finally {
    await file.close();
  }
}

// Retain the sampled receipt; callers can age it without re-reading a newer pull.
export type UpstreamSyncSample = {
  (now?: number): UpstreamSyncEvidence;
  readonly running?: boolean;
};

const unknownSample: UpstreamSyncSample = () => unknownEvidence;

async function observe(vaultRoot: string, filename: string): Promise<UpstreamSyncSample> {
  const [vault, receiptPath] = await Promise.all([realpath(vaultRoot), realpath(filename)]);
  const relative = path.relative(vault, receiptPath);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
    return unknownSample;
  }

  const [raw, vaultBinding] = await Promise.all([readReceipt(receiptPath), syncVaultBinding(vault)]);
  const receipt = receiptSchema.safeParse(raw);
  if (!receipt.success || receipt.data.vaultBinding !== vaultBinding) return unknownSample;

  const { heartbeatAt, state, lastSuccessfulPull } = receipt.data;
  const sampledAt = Date.now();
  const heartbeat = Date.parse(heartbeatAt);
  const started = lastSuccessfulPull ? Date.parse(lastSuccessfulPull.startedAt) : null;
  const completed = lastSuccessfulPull ? Date.parse(lastSuccessfulPull.completedAt) : null;
  if (heartbeat > sampledAt || (started !== null && completed !== null &&
      (started > completed || completed > heartbeat))) return unknownSample;

  const evaluate = (now = sampledAt): UpstreamSyncEvidence => {
    const time = Math.max(now, sampledAt);
    // A running pull leaves the previous successful observation intact.
    const lagSecondsUpperBound = started === null ? null : Math.ceil((time - started) / 1000);
    let upstreamSync: UpstreamSyncEvidence["upstreamSync"] = "unknown";
    if (time - heartbeat > STALL_SECONDS * 1000) upstreamSync = "stalled";
    else if (state === "error") upstreamSync = "error";
    else if (lagSecondsUpperBound !== null) {
      upstreamSync = lagSecondsUpperBound > CURRENT_SECONDS ? "lagging" : "current";
    }
    return {
      upstreamSync,
      lastSuccessfulPullAt: lastSuccessfulPull?.completedAt ?? null,
      lagSecondsUpperBound,
      evidenceSource: "heartbeat-file",
    };
  };
  return Object.assign(evaluate, { running: state === "running" });
}

let inFlight: Promise<UpstreamSyncSample> | undefined;

export async function captureConfiguredHeadlessSync(): Promise<UpstreamSyncSample | undefined> {
  const file = config.upstreamSyncHeartbeatFile;
  if (!config.obsidianRuntimeMode.startsWith("headless-") || !file) return undefined;
  const vault = config.obsidianVaultPath;
  if (!vault || !path.isAbsolute(file)) return unknownSample;
  if (inFlight) return inFlight;

  // Keep the slot occupied until the I/O settles, even after the reply budget.
  const controller = new AbortController();
  const observation = observe(vault, file).catch(() => unknownSample).finally(() => {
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
