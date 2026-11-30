import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { z } from "zod/v3";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { RequestContext } from "../utils/index.js";
import { syncReplicaBinding, syncVaultBinding } from "./syncVaultBinding.js";

const timestamp = z.string().datetime({ precision: 3 }).refine(
  value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
);
const receiptSchema = z.object({
  version: z.literal(2),
  vaultBinding: z.string().regex(/^[a-f0-9]{64}$/u),
  replicaBinding: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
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

async function readBoundReceipt(source: SyncEvidenceSource | undefined, vaultBinding: string | undefined, now: () => number) {
  const raw = await source?.read().catch(() => undefined);
  const parsed = receiptSchema.safeParse(raw);
  if (!parsed.success || parsed.data.vaultBinding !== vaultBinding) return undefined;
  const receipt = parsed.data;
  const heartbeat = Date.parse(receipt.heartbeatAt);
  const pull = receipt.lastSuccessfulPull;
  const observedAt = now();
  if (heartbeat > observedAt || (pull && (pull.startedAt > pull.completedAt || pull.completedAt > receipt.heartbeatAt))) {
    return undefined;
  }
  return { receipt, observedAt };
}

export async function readCompletedSyncPass(vault: string, filename: string, now = Date.now) {
  const filenameOnDisk = await realpath(filename).catch(() => undefined);
  if (!filenameOnDisk) return;
  const relative = path.relative(vault, filenameOnDisk);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) return;
  const binding = await syncVaultBinding(vault).catch(() => undefined);
  const receipt = (await readBoundReceipt(heartbeatFileSource(filename), binding, now))?.receipt;
  // The running marker fences observations during a subsequent pass.
  if (receipt?.state === "ok" && receipt.replicaBinding &&
      receipt.replicaBinding === await syncReplicaBinding(vault).catch(() => undefined) &&
      receipt.lastSuccessfulPull?.completedAt === receipt.heartbeatAt) {
    return receipt.lastSuccessfulPull;
  }
  return undefined;
}

export async function observeUpstreamSync(
  source: SyncEvidenceSource | undefined,
  thresholds: { currentSeconds: number; stallSeconds: number },
  vaultBinding: string | undefined,
  now = Date.now,
): Promise<UpstreamSyncEvidence> {
  const unknown: UpstreamSyncEvidence = {
    ...unknownUpstreamSync,
    evidenceSource: source?.id ?? null,
  };
  // Sample the clock after reading so a receipt published during the read is valid.
  const evidence = await readBoundReceipt(source, vaultBinding, now);
  if (!evidence) return unknown;
  const { observedAt, receipt: { heartbeatAt, state, lastSuccessfulPull } } = evidence;
  const heartbeat = Date.parse(heartbeatAt);
  const started = lastSuccessfulPull ? Date.parse(lastSuccessfulPull.startedAt) : null;

  const age = started === null ? null : Math.ceil((observedAt - started) / 1000);
  let upstreamSync: UpstreamSyncEvidence["upstreamSync"] = "unknown";
  if (observedAt - heartbeat > thresholds.stallSeconds * 1000) upstreamSync = "stalled";
  else if (state === "error") upstreamSync = "error";
  else if (age !== null) upstreamSync = age > thresholds.currentSeconds ? "lagging" : "current";
  return {
    upstreamSync,
    lastSuccessfulPullAt: lastSuccessfulPull?.completedAt ?? null,
    lagSecondsUpperBound: age,
    evidenceSource: unknown.evidenceSource,
  };
}

export async function readUpstreamSync(): Promise<UpstreamSyncEvidence> {
  const file = config.upstreamSyncHeartbeatFile;
  if (!file) return unknownUpstreamSync;
  const binding = config.obsidianVaultPath
    ? await syncVaultBinding(config.obsidianVaultPath).catch(() => undefined)
    : undefined;
  return observeUpstreamSync(
    heartbeatFileSource(file),
    { currentSeconds: config.upstreamSyncCurrentSeconds, stallSeconds: config.upstreamSyncStallSeconds },
    binding,
  );
}

export const SYNC_CONFLICT_LIMIT = 100;

export function isSyncConflictPath(relative: string): boolean {
  return !/[:\\\x00-\x1f]/u.test(relative) &&
    relative.split("/").every(part => part && part !== "." && part !== "..") &&
    / \(Conflicted copy [^/]+ \d{12}\)\.md$/u.test(relative);
}

export async function assertHeadlessSyncWriteAllowed(context: RequestContext): Promise<void> {
  const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;
  if (maximumAge === undefined || !config.obsidianRuntimeMode.startsWith("headless-")) return;
  const evidence = await readUpstreamSync();
  if (["unknown", "stalled", "error"].includes(evidence.upstreamSync) ||
      evidence.lagSecondsUpperBound === null || evidence.lagSecondsUpperBound > maximumAge) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Headless write blocked by upstream Sync freshness.", {
      ...context, reasonCode: "upstream_sync_write_blocked", upstreamSync: evidence.upstreamSync,
      syncWriteRefusal: evidence.upstreamSync === "unknown" ? "evidence_unavailable"
        : evidence.upstreamSync === "stalled" || evidence.upstreamSync === "error"
          ? evidence.upstreamSync : "pull_too_old",
    });
  }
}
