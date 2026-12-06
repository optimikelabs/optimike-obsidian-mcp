import { config } from "../../config/index.js";
import { directVaultFreshness } from "../../services/headlessVaultReader.js";
import type { VaultCacheService } from "../../services/obsidianRestAPI/vaultCache/index.js";
import {
  captureConfiguredHeadlessSync, type UpstreamSyncSample,
} from "../../services/upstreamSyncEvidence.js";
import { PATH_NORMALIZATION_COLLISION } from "../../services/vaultPathIdentity.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { publicMcpToolErrorPayload } from "../../utils/internal/errorHandler.js";

export type NoteReadObservation = { sync: UpstreamSyncSample | undefined };

type NoteReadPayload = {
  headlessRead?: ReturnType<typeof directVaultFreshness>;
  observedAt?: number;
  mtime?: number;
};

/** A direct read's NOT_FOUND carries the freshness of the disk it observed. */
function directReadMiss(error: unknown) {
  const headlessRead = error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND
    ? error.details?.headlessRead : undefined;
  return headlessRead && typeof headlessRead === "object"
    ? headlessRead as ReturnType<typeof directVaultFreshness> : undefined;
}

export async function noteReadResult<T extends object>(
  read: (observation?: NoteReadObservation) => Promise<T>,
  cache: VaultCacheService | undefined,
  errorContext: Parameters<typeof publicMcpToolErrorPayload>[1],
) {
  if (!config.obsidianHeadlessReadProvenance) {
    let payload: object;
    try {
      payload = await read();
    } catch (error) {
      const headlessRead = directReadMiss(error);
      if (!headlessRead) throw error;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(
          { ...publicMcpToolErrorPayload(error, errorContext), headlessRead }, null, 2) }],
        isError: true,
      };
    }
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      isError: false,
    };
  }

  const before = cache?.getRefreshEvidence();
  const sync = await captureConfiguredHeadlessSync();
  let payload: object;
  let isError = false;
  try {
    payload = await read({ sync });
  } catch (error) {
    const headlessRead = directReadMiss(error);
    if (!headlessRead && (!(error instanceof McpError) || (error.code !== BaseErrorCode.SERVICE_UNAVAILABLE &&
        error.details?.reasonCode !== PATH_NORMALIZATION_COLLISION))) {
      throw error;
    }
    payload = { ...publicMcpToolErrorPayload(error, errorContext), ...(headlessRead && { headlessRead }) };
    isError = true;
  }

  const { observedAt, mtime, headlessRead, ...result } = payload as NoteReadPayload;
  const after = cache?.getRefreshEvidence();
  const refreshing = before?.refreshing || after?.refreshing ||
    before?.generation !== after?.generation;
  const direct = observedAt !== undefined || headlessRead !== undefined;
  const evidence = sync?.(Date.now());
  const pullAt = evidence?.lastSuccessfulPullAt;
  // A scan started before a known pull cannot establish that its inventory
  // includes that pull, even if the scan finished later.
  const scanPredatesPull = pullAt != null &&
    (before?.lastSuccessfulRefreshStartedAt ?? -Infinity) < Date.parse(pullAt);
  const cachedRead = headlessRead?.freshness === "cached" ? headlessRead : undefined;
  const freshness = direct
    ? {
        partial: Boolean(cachedRead),
        ...(observedAt !== undefined && { observedAt, mtime }),
        ...(cachedRead && { observedAt: cachedRead.observedAt }),
      }
    : {
        // Keep the checkpoint sampled before the action, even if a scan
        // completed while producing this response.
        lastRefreshAt: before?.lastRefreshAt ?? null,
        lastSuccessfulRefreshStartedAt: before?.lastSuccessfulRefreshStartedAt ?? null,
        refreshOrigin: before?.refreshOrigin,
        refreshSource: before?.refreshSource,
        partial: isError || !before?.ready || !after?.ready || Boolean(refreshing) ||
          before.lastRefreshAt === null || scanPredatesPull,
      };
  const response = {
    ...result,
    ...(headlessRead && { headlessRead: directVaultFreshness(evidence, cachedRead) }),
    provenance: {
      // A direct miss observed the disk: its answer is as fresh as a read.
      source: direct ? "filesystem" : isError ? "unknown" : "shared-cache",
      ...evidence,
      ...(sync?.running && { syncRunning: true }),
      ...(refreshing && { refreshing: true }),
      ...freshness,
    },
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }],
    isError,
  };
}
