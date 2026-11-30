import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { z } from "zod/v3";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { RequestContext } from "../utils/index.js";
import { syncVaultBinding } from "./syncVaultBinding.js";
import { vaultTimeZone } from "./vaultTimeZone.js";
import { UPSTREAM_SYNC_WRITE_BLOCKED } from "./operations/contract.js";

const timestamp = z.string().datetime({ precision: 3 }).refine(
  value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
);
const receiptSchema = z.object({
  version: z.union([z.literal(2), z.literal(3)]),
  vaultBinding: z.string().regex(/^[a-f0-9]{64}$/u),
  clientBinding: z.string().regex(/^[a-f0-9]{64}$/u).nullable().optional(),
  heartbeatAt: timestamp,
  state: z.enum(["ok", "running", "error"]),
  lastSuccessfulPull: z.object({ startedAt: timestamp, completedAt: timestamp }).nullable(),
});
export const upstreamSyncSchema = z.object({
  upstreamSync: z.enum(["current", "lagging", "stalled", "error", "unknown"]),
  lastSuccessfulPullAt: timestamp.nullable(),
  lagSecondsUpperBound: z.number().int().nonnegative().safe().nullable(),
  evidenceSource: z.literal("heartbeat-file").nullable(),
});

export const unknownUpstreamSync = {
  upstreamSync: "unknown",
  lastSuccessfulPullAt: null,
  lagSecondsUpperBound: null,
  evidenceSource: null,
} as const;

export type SyncEvidenceSource = {
  id: UpstreamSyncEvidence["evidenceSource"] & string;
  read(): Promise<unknown>;
};

export type UpstreamSyncEvidence = z.infer<typeof upstreamSyncSchema>;

export function heartbeatFileSource(filename: string): SyncEvidenceSource {
  return {
    id: "heartbeat-file",
    async read() {
      const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        const buffer = Buffer.alloc(4097);
        if (!(await file.stat()).isFile()) return;
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead < buffer.length) return JSON.parse(buffer.toString("utf8", 0, bytesRead));
      } finally {
        await file.close();
      }
    },
  };
}

export type UpstreamSyncSample = {
  (now?: number): UpstreamSyncEvidence;
  readonly running?: boolean;
};

async function captureUpstreamSync(
  source: SyncEvidenceSource | undefined,
  thresholds: { currentSeconds: number; stallSeconds: number },
  vaultBinding: string | undefined,
  now = Date.now,
  requireClientBinding = false,
): Promise<UpstreamSyncSample> {
  const unknown: UpstreamSyncEvidence = {
    ...unknownUpstreamSync,
    evidenceSource: source?.id ?? null,
  };
  const raw = await source?.read().catch(() => undefined);
  const parsed = receiptSchema.safeParse(raw);
  if (!parsed.success || parsed.data.vaultBinding !== vaultBinding ||
      (requireClientBinding && (parsed.data.version !== 3 || !parsed.data.clientBinding))) return () => unknown;
  const { heartbeatAt, state, lastSuccessfulPull } = parsed.data;
  const sampledAt = now();
  const heartbeat = Date.parse(heartbeatAt);
  const started = lastSuccessfulPull ? Date.parse(lastSuccessfulPull.startedAt) : null;
  const completed = lastSuccessfulPull ? Date.parse(lastSuccessfulPull.completedAt) : null;
  if (heartbeat > sampledAt || (started !== null && completed !== null &&
      (started > completed || completed > heartbeat))) return () => unknown;

  const evaluate = (observedAt = sampledAt): UpstreamSyncEvidence => {
    const time = Math.max(sampledAt, observedAt);
    const age = started === null ? null : Math.ceil((time - started) / 1000);
    let upstreamSync: UpstreamSyncEvidence["upstreamSync"] = "unknown";
    if (time - heartbeat > thresholds.stallSeconds * 1000) upstreamSync = "stalled";
    else if (state === "error") upstreamSync = "error";
    else if (age !== null) upstreamSync = age > thresholds.currentSeconds ? "lagging" : "current";
    return {
      upstreamSync,
      lastSuccessfulPullAt: lastSuccessfulPull?.completedAt ?? null,
      lagSecondsUpperBound: age,
      evidenceSource: unknown.evidenceSource,
    };
  };
  return Object.assign(evaluate, { running: state === "running" });
}

export async function observeUpstreamSync(
  source: SyncEvidenceSource | undefined,
  thresholds: { currentSeconds: number; stallSeconds: number },
  vaultBinding: string | undefined,
  now = Date.now,
  requireClientBinding = false,
): Promise<UpstreamSyncEvidence> {
  return (await captureUpstreamSync(source, thresholds, vaultBinding, now, requireClientBinding))();
}

export async function readUpstreamSyncSample(
  requireClientBinding = false,
  vaultRoot = config.obsidianVaultPath,
): Promise<UpstreamSyncSample> {
  const file = config.upstreamSyncHeartbeatFile;
  if (!file) return () => unknownUpstreamSync;
  const binding = vaultRoot
    ? await syncVaultBinding(vaultRoot).catch(() => undefined)
    : undefined;
  if (requireClientBinding) {
    if (!binding || !vaultRoot) return () => unknownUpstreamSync;
    const evidencePath = await realpath(file).catch(() => undefined);
    if (!evidencePath) return () => unknownUpstreamSync;
    const canonicalVault = await realpath(vaultRoot).catch(() => undefined);
    if (!canonicalVault) return () => unknownUpstreamSync;
    const relative = path.relative(canonicalVault, evidencePath);
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
      return () => unknownUpstreamSync;
    }
  }
  return captureUpstreamSync(
    heartbeatFileSource(file),
    { currentSeconds: config.upstreamSyncCurrentSeconds, stallSeconds: config.upstreamSyncStallSeconds },
    binding,
    Date.now,
    requireClientBinding,
  );
}

export async function readUpstreamSync(
  requireClientBinding = false,
  vaultRoot = config.obsidianVaultPath,
): Promise<UpstreamSyncEvidence> {
  return (await readUpstreamSyncSample(requireClientBinding, vaultRoot))();
}

export const SYNC_CONFLICT_LIMIT = 100;

export function isSyncConflictPath(relative: string): boolean {
  return !/[:\\\x00-\x1f]/u.test(relative) &&
    relative.split("/").every(part => part && part !== "." && part !== "..") &&
    / \(Conflicted copy [^/]+ \d{12}\)\.md$/u.test(relative);
}

export function readHeadlessSyncWriteSample(vaultRoot = config.obsidianVaultPath): Promise<UpstreamSyncSample> {
  vaultTimeZone();
  return readUpstreamSyncSample(true, vaultRoot);
}

type SyncWriteRefusal = "stalled" | "error" | "running" | "evidence_unavailable" | "pull_too_old";

export function evaluateHeadlessSyncWrite(sample: UpstreamSyncSample, now?: number) {
  const evidence = sample(now);
  const maximumAge = config.upstreamSyncWriteMaxAgeSeconds ?? config.upstreamSyncCurrentSeconds;
  const state = evidence.upstreamSync;
  // Land PRs #274 and #280 together so clients see "running" for an
  // active Sync pass from the first release of this write guard.
  const refusal: SyncWriteRefusal | undefined = state === "stalled" || state === "error" ? state
    : sample.running ? "running"
    : state === "unknown" || evidence.lagSecondsUpperBound === null ? "evidence_unavailable"
    : evidence.lagSecondsUpperBound > maximumAge ? "pull_too_old"
    : undefined;
  return { evidence, refusal };
}

export async function assertHeadlessSyncWriteAllowed(context: RequestContext, vaultRoot = config.obsidianVaultPath): Promise<void> {
  if (!config.obsidianRuntimeMode.startsWith("headless-")) return;
  const { evidence, refusal } = evaluateHeadlessSyncWrite(await readHeadlessSyncWriteSample(vaultRoot));
  if (refusal) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Headless write blocked by upstream Sync freshness.", {
      ...context, reasonCode: UPSTREAM_SYNC_WRITE_BLOCKED, upstreamSync: evidence.upstreamSync,
      retryable: true, syncWriteRefusal: refusal,
    });
  }
}
