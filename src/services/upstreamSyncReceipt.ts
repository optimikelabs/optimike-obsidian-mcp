import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod/v3";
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
export const STALL_SECONDS = 600;

export type UpstreamSyncEvidence = {
  upstreamSync: "current" | "lagging" | "stalled" | "error" | "unknown";
  lastSuccessfulPullAt: string | null;
  lagSecondsUpperBound: number | null;
  evidenceSource: "heartbeat-file";
};

export const unknownEvidence: UpstreamSyncEvidence = {
  upstreamSync: "unknown",
  lastSuccessfulPullAt: null,
  lagSecondsUpperBound: null,
  evidenceSource: "heartbeat-file",
};

async function readReceipt(filename: string, requireClientBinding: boolean): Promise<unknown> {
  // lstat also detects Windows reparse points where O_NOFOLLOW is unavailable.
  const entry = requireClientBinding ? await lstat(filename, { bigint: true }) : undefined;
  if (entry && !entry.isFile()) return undefined;
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(4097);
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || (requireClientBinding && stat.nlink !== 1n)) return undefined;
    if (entry && (entry.dev !== stat.dev || entry.ino !== stat.ino)) return undefined;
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
  readonly receiptFingerprint?: string;
};

export async function captureUpstreamSync(
  vaultRoot: string, filename: string, requireClientBinding = false, clock = Date.now,
  fingerprintReceipt = requireClientBinding,
): Promise<UpstreamSyncSample> {
  const [vault, receiptPath] = await Promise.all([realpath(vaultRoot), realpath(filename)]);
  const relative = path.relative(vault, receiptPath);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
    return () => unknownEvidence;
  }

  // Reject aliases in the admission path, including a symlink or junction in
  // a parent directory. Open the configured path so the final no-follow
  // check still applies if the entry changes after realpath.
  if (requireClientBinding && path.relative(filename, receiptPath)) return () => unknownEvidence;
  const [raw, vaultBinding] = await Promise.all([
    readReceipt(requireClientBinding ? filename : receiptPath, requireClientBinding),
    syncVaultBinding(vault),
  ]);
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

  const evaluate = (at = now): UpstreamSyncEvidence => {
    const time = Math.max(at, now);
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
  return Object.assign(evaluate, {
    running: state === "running",
    ...(fingerprintReceipt ? {
      receiptFingerprint: createHash("sha256").update(JSON.stringify(receipt.data)).digest("hex"),
    } : {}),
  });
}

type SyncWriteRefusal = "disabled" | "stalled" | "error" | "running" | "evidence_unavailable" | "pull_too_old";

export type SyncWriteVerdict = { evidence: UpstreamSyncEvidence; refusal?: SyncWriteRefusal; receiptFingerprint?: string };

function evaluateHeadlessSyncWrite(sample: UpstreamSyncSample, maximumAge: number): SyncWriteVerdict {
  const evidence = sample();
  const state = evidence.upstreamSync;
  const refusal = state === "stalled" || state === "error" ? state
    : sample.running ? "running"
    : state === "unknown" || evidence.lagSecondsUpperBound === null ? "evidence_unavailable"
    : evidence.lagSecondsUpperBound > maximumAge ? "pull_too_old"
    : undefined;
  return refusal ? { evidence, refusal } : { evidence, receiptFingerprint: sample.receiptFingerprint };
}

/** For callers already holding the vault write lock. Observe afresh at each admission point. */
export async function readHeadlessSyncWriteVerdict(
  vaultRoot: string, file: string | undefined, maximumAge: number, clock = Date.now,
): Promise<SyncWriteVerdict> {
  if (!Number.isSafeInteger(maximumAge) || maximumAge <= 0 || maximumAge > STALL_SECONDS) {
    return { evidence: unknownEvidence, refusal: "disabled" };
  }
  const sample = file && path.isAbsolute(file)
    ? await captureUpstreamSync(vaultRoot, file, true, clock).catch(() => () => unknownEvidence)
    : () => unknownEvidence;
  return evaluateHeadlessSyncWrite(sample, maximumAge);
}
