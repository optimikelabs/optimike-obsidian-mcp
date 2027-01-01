/**
 * @module VaultCacheService
 * @description
 * Persists vault content on disk and keeps only a bounded hot cache in RAM.
 */

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { config } from "../../../config/index.js";
import { deniedFolders } from "../../deniedFolders.js";
import {
  createVaultExclusionMatcher,
  isVaultPathExcluded,
  normalizeVaultRelativePath,
} from "../../vaultExclusions.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import {
  logger,
  RequestContext,
  requestContextService,
  retryWithDelay,
} from "../../../utils/index.js";
import { NoteJson, ObsidianRestApiService } from "../index.js";
import { closeHeadlessLinkQueries, HeadlessLinkIndexer, readHeadlessNoteLinks } from "../headlessNoteLinks.js";
import { CacheEventSupervisor } from "./eventSupervisor.js";
import {
  applyWalSizeLimit,
  checkpointWal,
  type WalCheckpointResult,
} from "../../sqliteWal.js";

export interface CacheEntry {
  content: string;
  ctime: number;
  mtime: number;
  size: number;
  hash: string;
}

export interface CacheIndexEntry {
  path: string;
  ctime: number;
  mtime: number;
  size: number;
  hash: string;
}

type CacheRow = CacheIndexEntry & { content: string };
type FilesystemNoteObservation = CacheRow & {
  ctimeSource: "filesystem-reported-birthtime" | "filesystem-change-time";
};
type CacheRefreshSource = "rest" | "filesystem";
type CacheReadinessStatus = "empty" | "building" | "ready" | "error";
export type CacheUpdateResult =
  | { ok: true; disposition: "updated" | "absent" | "excluded" }
  | {
      ok: false;
      reason: "invalid_path" | "read_failed" | "queue_full" | "closed";
    };

/** Decoded vault paths only; never normalize a traversal into an allowed path. */
export function normalizedCacheFilePath(input: string): string | null {
  if (
    typeof input !== "string" ||
    input.length > 4096 ||
    /[\u0000-\u001f]/u.test(input)
  )
    return null;
  const value = input.replace(/\\/gu, "/").replace(/^\//u, "");
  const parts = value.split("/");
  if (
    !value ||
    value.startsWith("/") ||
    /^[a-z]:/iu.test(value) ||
    parts.some((part) => !part || part === "." || part === "..") ||
    !value.toLowerCase().endsWith(".md")
  )
    return null;
  return "/" + value;
}

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS file_cache (
  path TEXT PRIMARY KEY,
  ctime INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL,
  hash TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_file_cache_mtime ON file_cache (mtime DESC);
CREATE TABLE IF NOT EXISTS shared_cache_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const SHARED_CACHE_SCHEMA_VERSION = "2026-03-18.1";

// Durable triggers also see inventory writes from processes that don't
// request provenance. Writes to derived caches never change this counter.
const TRACK_INVENTORY_SQL = ["INSERT", "UPDATE", "DELETE"].map(event => {
  const stateChanged = event === "UPDATE"
    ? "OLD.key = 'refresh_state' OR NEW.key = 'refresh_state'"
    : `${event === "INSERT" ? "NEW" : "OLD"}.key = 'refresh_state'`;
  const bump = `
    INSERT INTO shared_cache_metadata (key, value, updated_at)
    VALUES ('inventory_generation', '1', unixepoch() * 1000)
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1, updated_at = excluded.updated_at;
  `;
  return `
    CREATE TRIGGER IF NOT EXISTS inventory_file_${event} AFTER ${event} ON file_cache
    BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS inventory_state_${event} AFTER ${event} ON shared_cache_metadata
    WHEN ${stateChanged}
    BEGIN ${bump} END;
  `;
}).join("\n");

function computeContentHash(content: string): string {
  return createHash("sha1").update(content).digest("hex");
}

function normalizeDirPath(dirPath: string): string {
  const candidate = dirPath === "" ? "/" : dirPath;
  const normalized = path.posix.normalize(
    candidate.startsWith("/") ? candidate : `/${candidate}`,
  );
  return normalized === "." ? "/" : normalized;
}

function getVaultRoot(): string | undefined {
  return config.obsidianVaultPath
    ? path.resolve(config.obsidianVaultPath)
    : undefined;
}

function vaultRelativePathFromAbsolute(
  filePath: string,
  vaultRoot: string,
): string {
  return `/${path.relative(vaultRoot, filePath).replace(/\\/g, "/")}`;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let index = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(concurrency, 1), items.length || 1) },
    async () => {
      while (index < items.length) {
        const currentIndex = index;
        index += 1;
        results[currentIndex] = await worker(items[currentIndex]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/**
 * Disk-backed vault cache with a bounded in-memory hot set.
 */
export class VaultCacheService {
  private readonly metadataCache = new Map<string, CacheIndexEntry>();
  private readonly contentHotCache = new Map<string, CacheEntry>();
  private readonly hotCacheLimit = config.obsidianContentHotCacheLimit;
  private readonly obsidianService: ObsidianRestApiService | undefined;
  protected readonly db: DatabaseSync;
  private linkIndexer?: HeadlessLinkIndexer;
  private readonly vaultExclusionMatcher = createVaultExclusionMatcher(
    config.obsidianVaultExcludePatterns,
  );
  private isCacheReady = false;
  private isBuilding = false;
  private refreshGeneration = 0;
  private localInventoryRevision = 0;
  private snapshotInventoryGeneration?: number;
  private inventoryGenerationQuery?: StatementSync;
  private refreshCheckpoint?: {
    at: number;
    startedAt: number | null;
    source: CacheRefreshSource | undefined;
    origin: "startup-snapshot" | "process-refresh";
  };
  private lastRefreshStartedAt: number | null = null;
  private lastRefreshCompletedAt: number | null = null;
  private lastRefreshDurationMs: number | null = null;
  private lastRefreshError: string | null = null;
  private lastRefreshFileCount = 0;
  private lastRefreshFailedPaths: string[] = [];
  private refreshIntervalId: NodeJS.Timeout | null = null;
  private cacheWriteTail: Promise<void> = Promise.resolve();
  private queuedCacheWrites = 0;
  private refreshRequested = false;
  private forceRefreshRequested = false;
  private refreshRun: Promise<void> | null = null;
  private closing = false;
  private closed = false;
  private incrementalFailures = 0;
  private uncertaintyGeneration = 0;
  private eventWorkPending = false;
  private lastRefreshFailedFiles = 0;
  private eventSupervisor: CacheEventSupervisor | null = null;
  private eventStop: Promise<void> = Promise.resolve();

  constructor(obsidianService?: ObsidianRestApiService, private readonly isolatedLinkIndex = false) {
    this.obsidianService = obsidianService;
    this.db = this.initializeDatabase();
    this.ensureMetadata();
    this.loadMetadataSnapshot();
    logger.info(
      "VaultCacheService initialized with persistent shared store.",
      requestContextService.createRequestContext({
        operation: "VaultCacheServiceInit",
        cachePath: config.obsidianSharedCacheDbPath,
      }),
    );
  }

  public startPeriodicRefresh(): void {
    if (this.closing || this.closed) return;
    const refreshIntervalMs =
      config.obsidianCacheRefreshIntervalMin * 60 * 1000;
    if (this.refreshIntervalId) {
      logger.warning(
        "Periodic refresh is already running.",
        requestContextService.createRequestContext({
          operation: "startPeriodicRefresh",
        }),
      );
      return;
    }
    if (
      config.obsidianCacheEventsEnabled &&
      this.obsidianService &&
      (config.obsidianRuntimeMode === "live" ||
        config.obsidianRuntimeMode === "hybrid")
    ) {
      this.eventSupervisor ??= new CacheEventSupervisor(this.obsidianService, {
        accepts: (candidate, folder) =>
          this.acceptsEventPath(candidate, folder),
        update: (candidate) =>
          this.updateFileVerified(
            candidate,
            requestContextService.createRequestContext({
              operation: "eventCacheRefresh",
            }),
          ),
        reconcile: async () => {
          await this.refreshCache(true);
          return this.lastRefreshError === null && this.isCacheReady;
        },
        uncertain: () => this.markFreshnessUncertain(),
        pending: () => this.markEventWorkPending(),
        settled: () => this.settleEventWork(),
      });
      this.eventSupervisor.start();
    }
    this.refreshIntervalId = setInterval(
      () => this.refreshCache().catch(() => undefined),
      refreshIntervalMs,
    );
    logger.info(
      `Vault cache periodic refresh scheduled every ${config.obsidianCacheRefreshIntervalMin} minutes.`,
      requestContextService.createRequestContext({
        operation: "startPeriodicRefresh",
      }),
    );
    // An index kept from an earlier run misses what changed while no server ran. Comparing dates and sizes on the disk
    // takes about a second for 9,000 notes; through the API it takes one call per note, and waits for the interval.
    if (this.lastRefreshStartedAt === null && getVaultRoot() && this.pickRefreshSource() === "filesystem") {
      void this.refreshCache().catch(() => undefined);
    }
  }

  public stopPeriodicRefresh(): void {
    this.eventStop = this.eventSupervisor?.stop() ?? Promise.resolve();
    const context = requestContextService.createRequestContext({
      operation: "stopPeriodicRefresh",
    });
    if (this.refreshIntervalId) {
      clearInterval(this.refreshIntervalId);
      this.refreshIntervalId = null;
      logger.info("Stopped periodic cache refresh.", context);
      return;
    }
    logger.info("Periodic cache refresh was not running.", context);
  }

  private isPubliclyReady(): boolean {
    return this.isCacheReady &&
      !this.isBuilding &&
      !this.refreshRun &&
      !this.refreshRequested &&
      !this.eventWorkPending &&
      !this.lastRefreshError;
  }

  public isReady(): boolean {
    return this.isPubliclyReady();
  }

  public getIsBuilding(): boolean {
    return this.isBuilding;
  }

  public getReadinessStatus(): CacheReadinessStatus {
    if (this.lastRefreshError) return "error";
    if (this.isBuilding || this.refreshRun || this.refreshRequested || this.eventWorkPending) return "building";
    if (this.isPubliclyReady()) return "ready";
    return "empty";
  }

  public async waitUntilReady(timeoutMs = 60000, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (this.isPubliclyReady()) {
        return true;
      }
      if (!this.isBuilding && !this.refreshRun && !this.refreshRequested && !this.eventWorkPending && this.lastRefreshError) {
        return false;
      }
      await delay(250, undefined, { signal });
    }
    return this.isPubliclyReady();
  }

  public getCachedFileCount(): number {
    return this.metadataCache.size;
  }

  public getLastRefreshFailedPaths(): readonly string[] {
    return this.lastRefreshFailedPaths;
  }

  public getFilesystemVaultRoot(): string | undefined {
    return getVaultRoot();
  }

  private linkIndexSetup() {
    return {
      databasePath: config.obsidianSharedCacheDbPath,
      vaultRoot: this.getFilesystemVaultRoot(),
      excludePatterns: config.obsidianVaultExcludePatterns,
    };
  }

  public enableHeadlessLinkIndex(): void {
    if (this.linkIndexer) return;
    this.linkIndexer = new HeadlessLinkIndexer(this.linkIndexSetup());
    if (this.readMetadataValue("last_refresh_source") === "filesystem") this.scheduleLinkRefresh(true);
  }

  public readHeadlessLinks(path: string, limit: number) {
    const index = this.linkIndexer;
    if (!index) return;
    return readHeadlessNoteLinks({ ...this.linkIndexSetup(), path, limit }).catch(error => {
      if (index.lastRefreshFailed && error instanceof McpError && error.details?.reasonCode === "link_index_building") {
        throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The initial link index build failed. Refresh the filesystem cache to try again.",
          { reasonCode: "link_index_refresh_failed", retryable: false, indexFreshness: { status: "unavailable" } });
      }
      throw error;
    });
  }

  private async proveLinkIndexVaultIdentity(): Promise<string> {
    const root = getVaultRoot();
    if (!root) throw new Error("link_index_vault_unavailable");
    const stat = await fs.stat(root, { bigint: true });
    if (!stat.isDirectory()) throw new Error("link_index_vault_unavailable");
    const identity = stat.dev + ":" + stat.ino;
    const previous = this.readMetadataValue("link_index_vault_identity");
    if (previous !== undefined && previous !== identity) throw new Error("link_index_vault_changed");
    return identity;
  }

  private newerLinkIndexReported = false;

  private scheduleLinkRefresh(scanFiles: boolean, changedPath?: string): void {
    if (!this.closing) void this.linkIndexer?.refresh(scanFiles, changedPath).catch(error => this.reportLinkIndexFailure(error));
  }

  private reportLinkIndexFailure(error: unknown): void {
    if (this.newerLinkIndexReported || !(error instanceof McpError) || error.details?.reasonCode !== "link_index_version_newer") return;
    this.newerLinkIndexReported = true;
    logger.warning(
      "The filesystem link index was written by a newer server version sharing this cache. This server leaves it untouched and refuses link queries; update or restart it.",
      requestContextService.createRequestContext({ operation: "linkIndexVersion" }),
    );
  }

  public getRefreshEvidence() {
    // The local inventory and hot entries do not follow foreign commits.
    const shared = !this.closed && this.snapshotInventoryGeneration !== this.readInventoryGeneration();
    return {
      lastRefreshAt: this.refreshCheckpoint?.at ?? null,
      lastSuccessfulRefreshStartedAt: this.refreshCheckpoint?.startedAt ?? null,
      refreshSource: this.refreshCheckpoint?.source,
      refreshOrigin: this.refreshCheckpoint?.origin,
      refreshing: Boolean(this.isBuilding || this.refreshRun || this.refreshRequested ||
        this.eventWorkPending || (shared && this.readMetadataValue("refresh_state") === "building")),
      ready: !this.closed && !this.closing && !shared && !this.queuedCacheWrites && this.isPubliclyReady(),
      generation: this.refreshGeneration,
    };
  }

  /** Local inventory commits and, when tracked, the durable shared revision. */
  public getInventoryRevision(): string | undefined {
    if (this.closing || this.closed) return undefined;
    const local = String(this.localInventoryRevision);
    if (!config.obsidianHeadlessReadProvenance) return local;
    try {
      return `${local}:${this.readInventoryGeneration()}`;
    } catch {
      // Freshness still has a bounded filesystem recheck if SQLite is unavailable.
      return local;
    }
  }

  private readInventoryGeneration(): number {
    this.inventoryGenerationQuery ??= this.db.prepare(
      "SELECT CAST(value AS INTEGER) AS generation FROM shared_cache_metadata WHERE key = 'inventory_generation'",
    );
    const row = this.inventoryGenerationQuery.get() as { generation: number } | undefined;
    return row?.generation ?? 0;
  }

  public getStats(): Record<string, unknown> {
    const eventCache = this.eventSupervisor?.snapshot() ?? {
      state: config.obsidianCacheEventsEnabled ? "not_applicable" : "disabled",
    };
    return {
      eventCache,
      dbPath: config.obsidianSharedCacheDbPath,
      refreshSource: this.readMetadataValue("last_refresh_source"),
      configuredRefreshSource: config.obsidianCacheSource,
      refreshConcurrency: config.obsidianCacheConcurrency,
      vaultExcludePatterns: config.obsidianVaultExcludePatterns,
      schemaVersion:
        this.readMetadataValue("schema_version") ?? SHARED_CACHE_SCHEMA_VERSION,
      status: this.getReadinessStatus(),
      ready: this.isPubliclyReady(),
      building: this.isBuilding,
      inMemoryFileCount: this.metadataCache.size,
      cachedFileCount: this.metadataCache.size,
      hotCacheSize: this.contentHotCache.size,
      hotCacheLimit: this.hotCacheLimit,
      lastRefreshAt: this.readMetadataNumber("last_refresh_at"),
      lastRefreshStartedAt: this.lastRefreshStartedAt,
      lastRefreshCompletedAt: this.lastRefreshCompletedAt,
      lastRefreshDurationMs: this.lastRefreshDurationMs,
      lastRefreshError: this.lastRefreshError,
      lastRefreshFileCount: this.lastRefreshFileCount,
      lastRefreshFailedFiles: this.lastRefreshFailedFiles,
      incrementalFailures: this.incrementalFailures,
      pendingCacheWrites: this.queuedCacheWrites,
      freshness:
        this.lastRefreshError ||
        this.eventWorkPending ||
        this.refreshRun ||
        this.refreshRequested ||
        this.isBuilding
          ? "uncertain"
          : this.isCacheReady
            ? "observed"
            : "unknown",
    };
  }

  public runIntegrityCheck(): { ok: boolean; result: string } {
    const row = this.db.prepare("PRAGMA integrity_check;").get() as
      | { integrity_check?: string }
      | undefined;
    const result = row?.integrity_check ?? "unknown";
    return { ok: result === "ok", result };
  }

  public runMaintenance(): {
    vacuum: boolean;
    analyze: boolean;
    checkpoint: string;
  } {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    this.db.exec("VACUUM;");
    this.db.exec("ANALYZE;");
    return {
      vacuum: true,
      analyze: true,
      checkpoint: "truncate",
    };
  }

  /** Non-destructive WAL checkpoint; see `checkpointWal`. */
  public runWalCheckpoint(): WalCheckpointResult {
    return checkpointWal(this.db, config.obsidianSharedCacheDbPath);
  }

  public async rebuildFromSource(): Promise<void> {
    this.isCacheReady = false;
    this.contentHotCache.clear();
    await this.refreshCache(true);
  }

  public findMatchingPath(filePath: string): string | undefined {
    const normalizedInput = normalizeDirPath(filePath);
    if (this.metadataCache.has(normalizedInput)) {
      return normalizedInput;
    }

    const normalized = normalizedInput.toLowerCase();
    for (const candidate of this.metadataCache.keys()) {
      if (candidate.toLowerCase() === normalized) {
        return candidate;
      }
    }
    return undefined;
  }

  public getEntriesByPrefix(prefix?: string): CacheIndexEntry[] {
    const normalizedPrefix = prefix ? normalizeDirPath(prefix) : undefined;
    return [...this.metadataCache.values()].filter((entry) => {
      if (!normalizedPrefix || normalizedPrefix === "/") {
        return true;
      }
      return entry.path.startsWith(normalizedPrefix);
    });
  }

  public async getEntry(filePath: string): Promise<CacheEntry | undefined> {
    if (
      !normalizedCacheFilePath(filePath) ||
      isVaultPathExcluded(filePath, this.vaultExclusionMatcher)
    )
      return undefined;
    const cached = this.contentHotCache.get(filePath);
    if (cached) {
      this.touchHotCache(filePath, cached);
      return cached;
    }

    const stmt = this.db.prepare(
      "SELECT path, ctime, mtime, size, hash, content FROM file_cache WHERE path = ?",
    );
    const row = stmt.get(filePath) as CacheRow | undefined;
    if (!row) {
      return undefined;
    }

    const entry: CacheEntry = {
      content: row.content,
      ctime: row.ctime,
      mtime: row.mtime,
      size: row.size,
      hash: row.hash,
    };
    this.touchHotCache(filePath, entry);
    return entry;
  }

  /** Legacy post-write callers do not reinterpret a cache failure as a failed mutation. */
  public async updateCacheForFile(
    filePath: string,
    context: RequestContext,
  ): Promise<void> {
    await this.updateFileVerified(filePath, context);
  }

  private async serializeCacheWrite<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing || this.closed) throw new Error("cache_closed");
    if (this.queuedCacheWrites >= 1024) throw new Error("cache_queue_full");
    this.queuedCacheWrites++;
    if (config.obsidianHeadlessReadProvenance) this.refreshGeneration++;
    const run = this.cacheWriteTail.then(work);
    this.cacheWriteTail = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      const result = await run;
      this.localInventoryRevision++;
      return result;
    } finally {
      this.queuedCacheWrites--;
    }
  }

  /** Only finite reason codes are retained; no source path or upstream payload. */
  public markFreshnessUncertain(): void {
    this.uncertaintyGeneration++;
    this.lastRefreshError = "cache_freshness_uncertain";
    if (!this.closed) this.writeRefreshState("uncertain");
  }

  public markEventWorkPending(): void {
    // Repeated hints share a durable pending epoch; no full scan per event.
    if (this.closed || this.closing) return;
    if (!this.eventWorkPending) {
      this.writeRefreshState("pending-events");
      this.eventWorkPending = true;
    }
  }

  public settleEventWork(): void {
    this.eventWorkPending = false;
    if (!this.closed && !this.closing && !this.isBuilding && !this.refreshRun &&
        this.isCacheReady && this.lastRefreshError === null) {
      this.writeRefreshState("complete");
    }
  }

  public async updateFileVerified(
    filePath: string,
    context: RequestContext,
  ): Promise<CacheUpdateResult> {
    const normalizedPath = normalizedCacheFilePath(filePath);
    if (!normalizedPath) return { ok: false, reason: "invalid_path" };
    if (this.closing || this.closed) return { ok: false, reason: "closed" };
    if (this.queuedCacheWrites >= 1024) {
      this.markFreshnessUncertain();
      return { ok: false, reason: "queue_full" };
    }
    try {
      return await this.serializeCacheWrite(
        async (): Promise<CacheUpdateResult> => {
          // A denied folder that cannot be found closes every path: that is no reason to forget notes.
          deniedFolders().assertLocated();
          if (isVaultPathExcluded(normalizedPath, this.vaultExclusionMatcher)) {
            this.deleteRow(normalizedPath);
            this.scheduleLinkRefresh(false, normalizedPath);
            return { ok: true, disposition: "excluded" };
          }
          let vaultIdentity: string | undefined;
          try {
            vaultIdentity = this.linkIndexer ? await this.proveLinkIndexVaultIdentity() : undefined;
            const source = this.pickRefreshSource();
            if (vaultIdentity && source !== "filesystem") throw new Error("link_index_vault_unavailable");
            // Local REST can briefly miss a just-written file before indexing.
            // Preserve the legacy bounded retries; never retry arbitrary failures.
            const read = () => this.readCacheRow(normalizedPath, source, context);
            const row = source === "rest"
              ? await retryWithDelay(read, {
                  operationName: "proactiveCacheUpdate",
                  context,
                  maxRetries: 3,
                  delayMs: 300,
                  shouldRetry: (error: unknown) => error instanceof McpError &&
                    (error.code === BaseErrorCode.NOT_FOUND ||
                     error.code === BaseErrorCode.SERVICE_UNAVAILABLE),
                })
              : await read();
            if (vaultIdentity && (await this.proveLinkIndexVaultIdentity()) !== vaultIdentity) {
              throw new Error("link_index_vault_changed");
            }
            this.upsertRow(row);
            this.scheduleLinkRefresh(false, normalizedPath);
            return { ok: true, disposition: "updated" };
          } catch (error) {
            const missing =
              (error instanceof McpError &&
                error.code === BaseErrorCode.NOT_FOUND) ||
              (error as NodeJS.ErrnoException)?.code === "ENOENT";
            if (missing && this.linkIndexer) {
              // An individual absence is not evidence while a scan has lost
              // coverage or the filesystem at this path cannot be proved.
              const state = this.readMetadataValue("refresh_state");
              const current = await this.proveLinkIndexVaultIdentity().catch(() => undefined);
              const verified = this.readMetadataValue("link_index_vault_identity");
              if (!vaultIdentity || current !== vaultIdentity || verified !== current ||
                (state !== "complete" && state !== "pending-events")) {
                this.markFreshnessUncertain();
                return { ok: false, reason: "read_failed" };
              }
            }
            if (missing) {
              this.deleteRow(normalizedPath);
              this.scheduleLinkRefresh(false, normalizedPath);
              return { ok: true, disposition: "absent" };
            }
            this.incrementalFailures++;
            this.markFreshnessUncertain();
            return { ok: false, reason: "read_failed" };
          }
        },
      );
    } catch {
      this.incrementalFailures++;
      this.markFreshnessUncertain();
      return {
        ok: false,
        reason: this.closing || this.closed ? "closed" : "queue_full",
      };
    }
  }

  public async observeCachedFilesystemNote(filePath: string, context: RequestContext) {
    const normalized = normalizedCacheFilePath(filePath);
    if (!normalized || !this.acceptsEventPath(normalized, false)) return undefined;
    try {
      return await this.readCacheRow(normalized, "filesystem", context, true);
    } catch {
      return undefined;
    }
  }

  private async readCacheRow(
    filePath: string, source: "filesystem", context: RequestContext, observeBirthtime: true,
  ): Promise<FilesystemNoteObservation>;
  private async readCacheRow(
    filePath: string, source: CacheRefreshSource, context: RequestContext,
  ): Promise<CacheRow>;
  private async readCacheRow(
    filePath: string,
    source: CacheRefreshSource,
    context: RequestContext,
    observeBirthtime = false,
  ): Promise<CacheRow | FilesystemNoteObservation> {
    if (source === "filesystem") {
      const root = getVaultRoot();
      if (!root) throw new Error("filesystem_unavailable");
      const absolutePath = path.join(root, filePath.slice(1));
      const [realRoot, realFile] = await Promise.all([
        fs.realpath(root),
        fs.realpath(absolutePath),
      ]);
      const relative = path.relative(realRoot, realFile);
      if (
        relative.startsWith(".." + path.sep) ||
        relative === ".." ||
        path.isAbsolute(relative)
      ) {
        throw new Error("filesystem_outside_vault");
      }
      // Reject static symlinks/junctions in the read path. This is not a native
      // handle-relative mutation primitive and confers no write authorization.
      let component = root;
      for (const segment of filePath.slice(1).split("/")) {
        component = path.join(component, segment);
        if ((await fs.lstat(component)).isSymbolicLink())
          throw new Error("filesystem_link_refused");
      }
      const handle = await fs.open(absolutePath, "r");
      try {
        const before = await handle.stat();
        if (!before.isFile()) throw new Error("not_a_file");
        const content = await handle.readFile("utf8");
        const [after, current] = await Promise.all([
          handle.stat(),
          fs.stat(absolutePath),
        ]);
        if (
          (observeBirthtime && (before.ctimeMs !== after.ctimeMs || after.ctimeMs !== current.ctimeMs)) ||
          before.ino !== current.ino ||
          before.dev !== current.dev ||
          before.mtimeMs !== after.mtimeMs ||
          before.size !== after.size ||
          after.mtimeMs !== current.mtimeMs ||
          after.size !== current.size
        ) {
          throw new Error("read_changed");
        }
        const row: CacheRow = {
          path: filePath,
          ctime: Math.round(after.ctimeMs),
          mtime: Math.round(after.mtimeMs),
          size: after.size,
          hash: computeContentHash(content),
          content,
        };
        if (!observeBirthtime) return row;
        const hasBirthtime = Number.isFinite(after.birthtimeMs) && after.birthtimeMs > 0;
        return {
          ...row,
          ctime: hasBirthtime ? Math.round(after.birthtimeMs) : row.ctime,
          ctimeSource: hasBirthtime ? "filesystem-reported-birthtime" : "filesystem-change-time",
        };
      } finally {
        await handle.close();
      }
    }
    if (!this.obsidianService) throw new Error("rest_unavailable");
    const note = (await this.obsidianService.getFileContent(
      filePath,
      "json",
      context,
    )) as NoteJson;
    if (
      !note ||
      typeof note.content !== "string" ||
      !note.stat ||
      ![note.stat.ctime, note.stat.mtime, note.stat.size].every(
        (value) => Number.isFinite(value) && value >= 0,
      )
    ) {
      throw new Error("invalid_note_response");
    }
    if (
      typeof (note as { path?: unknown }).path === "string" &&
      normalizedCacheFilePath((note as { path: string }).path) !== filePath
    )
      throw new Error("note_identity_mismatch");
    return {
      path: filePath,
      content: note.content,
      hash: computeContentHash(note.content),
      ctime: note.stat.ctime,
      mtime: note.stat.mtime,
      size: note.stat.size,
    };
  }

  private acceptsEventPath(candidate: string, folder: boolean): boolean {
    const probe = normalizedCacheFilePath(
      folder ? candidate + "/__cache_probe__.md" : candidate,
    );
    return (
      !!probe &&
      !isVaultPathExcluded(
        folder ? candidate + "/" : candidate,
        this.vaultExclusionMatcher,
      )
    );
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.stopPeriodicRefresh();
    this.closing = true;
    await this.eventStop;
    await this.refreshRun?.catch(() => undefined);
    await this.cacheWriteTail;
    if (this.linkIndexer) {
      await this.linkIndexer.close();
      await closeHeadlessLinkQueries(config.obsidianSharedCacheDbPath);
    }
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  public async buildVaultCache(): Promise<void> {
    const initialBuildContext = requestContextService.createRequestContext({
      operation: "buildVaultCache.initialCheck",
    });
    if (this.isBuilding) {
      logger.warning(
        "Cache build already in progress. Skipping.",
        initialBuildContext,
      );
      return;
    }
    if (this.isCacheReady && this.lastRefreshError === null) {
      logger.info("Cache already built. Skipping.", initialBuildContext);
      return;
    }
    await this.refreshCache(true);
  }

  public refreshCache(forceContentRead = false): Promise<void> {
    if (this.closing || this.closed) return Promise.resolve();
    this.refreshRequested = true;
    this.forceRefreshRequested ||= forceContentRead;
    if (!this.refreshRun) {
      this.refreshRun = (async () => {
        while (this.refreshRequested && !this.closing) {
          const force = this.forceRefreshRequested;
          this.refreshRequested = false;
          this.forceRefreshRequested = false;
          try {
            await this.serializeCacheWrite(async () => {
              deniedFolders().assertLocated();
              await this.performRefresh(force);
            });
          } catch {
            this.markFreshnessUncertain();
          }
        }
      })().finally(() => {
        this.refreshRun = null;
        // A request may arrive between loop completion and this microtask.
        // Chain it into the same returned promise rather than dropping it.
        if (this.refreshRequested && !this.closing)
          return this.refreshCache(this.forceRefreshRequested);
      });
    }
    return this.refreshRun;
  }

  private async performRefresh(isInitialBuild = false): Promise<void> {
    const context = requestContextService.createRequestContext({
      operation: "refreshCache",
      isInitialBuild,
    });

    if (this.isBuilding) {
      logger.warning("Cache refresh already in progress. Skipping.", context);
      return;
    }

    // Existing uncertainty cannot be discharged by an mtime/size-only scan.
    // Promote just that scan to content reproof; healthy periodic scans keep
    // their metadata optimization and SSE coverage remains a separate signal.
    const previousState = this.readMetadataValue("refresh_state");
    isInitialBuild ||= this.lastRefreshError !== null || !this.isCacheReady ||
      (previousState !== "complete" && previousState !== "pending-events");
    this.isBuilding = true;
    const uncertaintyAtStart = this.uncertaintyGeneration;
    const startedAt = Date.now();
    this.lastRefreshStartedAt = startedAt;
    this.lastRefreshCompletedAt = null;
    this.lastRefreshDurationMs = null;
    this.lastRefreshError = null;
    this.lastRefreshFailedFiles = 0;
    if (isInitialBuild) {
      this.isCacheReady = false;
    }

    logger.info("Starting persistent vault cache refresh process...", context);

    try {
      const foreignPaths = this.beginInventoryRefresh();
      isInitialBuild ||= foreignPaths !== undefined;
      if (foreignPaths !== undefined) this.isCacheReady = false;
      const startTime = Date.now();
      const vaultIdentity = this.linkIndexer || this.isolatedLinkIndex ? await this.proveLinkIndexVaultIdentity() : undefined;
      const refreshSource = this.pickRefreshSource();
      if (vaultIdentity && refreshSource !== "filesystem") throw new Error("link_index_vault_unavailable");
      // A local Operon snapshot needs filesystem bytes even when old REST
      // rows happen to have identical mtimes and sizes.
      const reproveOperonSource =
        config.operonHeadlessReads && config.obsidianRuntimeMode.startsWith("headless-") &&
        refreshSource === "filesystem" && this.readMetadataValue("last_refresh_source") !== "filesystem";
      const remoteFiles =
        refreshSource === "filesystem"
          ? await this.listAllMarkdownFilesFromFilesystem(context)
          : await this.listAllMarkdownFiles("/", context);
      if (vaultIdentity && remoteFiles.length === 0 && this.metadataCache.size > 0
        && this.readMetadataValue("link_index_vault_identity") === undefined) {
        throw new Error("link_index_empty_inventory_unverified");
      }
      const remoteFileSet = new Set(remoteFiles);
      const cachedFileSet = new Set(this.metadataCache.keys());
      for (const foreignPath of foreignPaths ?? []) cachedFileSet.add(foreignPath);

      let filesAdded = 0;
      let filesUpdated = 0;
      let filesRemoved = 0;

      const pruneAbsent = () => {
        for (const cachedFile of cachedFileSet) {
          if (!remoteFileSet.has(cachedFile)) {
            this.deleteRow(cachedFile);
            filesRemoved++;
          }
        }
      };
      if (!vaultIdentity) pruneAbsent();

      const processFile = async (
        filePath: string,
      ): Promise<"added" | "updated" | "skipped" | "failed"> => {
        try {
          const cachedEntry = this.metadataCache.get(filePath);
          if (refreshSource === "filesystem") {
            const vaultRoot = getVaultRoot();
            if (!vaultRoot) {
              return "failed";
            }
            const absolutePath = path.join(
              vaultRoot,
              filePath.replace(/^\/+/u, ""),
            );
            const stats = await fs.stat(absolutePath);
            const remoteMtime = Math.round(stats.mtimeMs);
            const remoteSize = stats.size;
            const needsRefresh =
              isInitialBuild || reproveOperonSource ||
              !cachedEntry ||
              cachedEntry.mtime !== remoteMtime ||
              cachedEntry.size !== remoteSize;

            if (!needsRefresh) {
              return "skipped";
            }

            this.upsertRow(
              await this.readCacheRow(filePath, refreshSource, context),
            );
            return cachedEntry ? "updated" : "added";
          }

          if (!this.obsidianService) {
            throw new McpError(
              BaseErrorCode.SERVICE_UNAVAILABLE,
              "Obsidian REST API service is unavailable for REST cache refresh.",
              context,
            );
          }

          const fileMetadata = await this.obsidianService.getFileMetadata(
            filePath,
            context,
          );

          if (!fileMetadata) {
            logger.warning(
              `Skipping file during cache refresh due to missing or invalid metadata: ${filePath}`,
              { ...context, filePath },
            );
            return "failed";
          }

          const remoteMtime = fileMetadata.mtime;
          const remoteSize = fileMetadata.size;
          const needsRefresh =
            isInitialBuild ||
            !cachedEntry ||
            cachedEntry.mtime !== remoteMtime ||
            cachedEntry.size !== remoteSize;

          if (!needsRefresh) {
            return "skipped";
          }

          this.upsertRow(
            await this.readCacheRow(filePath, refreshSource, context),
          );

          return cachedEntry ? "updated" : "added";
        } catch (error) {
          logger.error(
            `Failed to process file during cache refresh: ${filePath}. Skipping. Error: ${error instanceof Error ? error.message : String(error)}`,
            { ...context, filePath, refreshSource },
          );
          return "failed";
        }
      };

      const outcomes =
        refreshSource === "filesystem"
          ? await mapWithConcurrency(
              remoteFiles,
              config.obsidianCacheConcurrency,
              processFile,
            )
          : [];

      if (refreshSource === "rest") {
        for (const filePath of remoteFiles) {
          const outcome = await processFile(filePath);
          outcomes.push(outcome);
        }
      }

      filesAdded += outcomes.filter((outcome) => outcome === "added").length;
      filesUpdated += outcomes.filter(
        (outcome) => outcome === "updated",
      ).length;

      const duration = (Date.now() - startTime) / 1000;
      const failedPaths: string[] = [];
      let failedCount = 0;
      for (let i = 0; i < outcomes.length; i++) {
        if (outcomes[i] === "failed") {
          failedCount++;
          const failedPath = remoteFiles[i]?.replace(/^\//u, "");
          if (failedPath && failedPaths.length < 200) failedPaths.push(failedPath);
        }
      }
      this.lastRefreshFailedFiles = failedCount;
      this.lastRefreshFailedPaths = failedPaths.sort((a, b) => a.localeCompare(b));
      this.lastRefreshError = this.lastRefreshFailedFiles
        ? "cache_refresh_incomplete"
        : this.uncertaintyGeneration !== uncertaintyAtStart
          ? "cache_freshness_uncertain"
          : null;
      if (vaultIdentity && this.lastRefreshError === null) {
        if ((await this.proveLinkIndexVaultIdentity()) !== vaultIdentity) throw new Error("link_index_vault_changed");
        if (this.uncertaintyGeneration !== uncertaintyAtStart) this.lastRefreshError = "cache_freshness_uncertain";
        else pruneAbsent();
      }
      this.isCacheReady = this.lastRefreshError === null;
      this.lastRefreshCompletedAt = Date.now();
      this.lastRefreshDurationMs = Math.round(duration * 1000);
      this.lastRefreshFileCount = this.metadataCache.size;
      // Commit completeness with its evidence. An interrupted scan retains
      // 'building'; partial work never advances the last successful checkpoint.
      let successfulAt: number | undefined;
      let completedGeneration: number | undefined;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (config.obsidianHeadlessReadProvenance &&
            this.snapshotInventoryGeneration !== this.readInventoryGeneration()) {
          this.lastRefreshError = "cache_freshness_uncertain";
          this.isCacheReady = false;
        }
        this.upsertMetadataValue("last_refresh_failed_files", String(this.lastRefreshFailedFiles));
        this.upsertMetadataValue("refresh_state", this.isCacheReady
          ? (this.eventWorkPending ? "pending-events" : "complete") : "incomplete");
        if (this.isCacheReady) {
          successfulAt = Date.now();
          this.upsertMetadataValue("last_refresh_at", String(successfulAt));
          this.upsertMetadataValue("last_refresh_source", refreshSource);
          if (vaultIdentity) this.upsertMetadataValue("link_index_vault_identity", vaultIdentity);
          if (config.obsidianHeadlessReadProvenance) {
            this.upsertMetadataValue("last_refresh_window", JSON.stringify([successfulAt, startedAt, refreshSource]));
            completedGeneration = this.readInventoryGeneration();
          }
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      if (this.isCacheReady && refreshSource === "filesystem") this.scheduleLinkRefresh(true);
      if (successfulAt !== undefined && completedGeneration !== undefined) {
        this.snapshotInventoryGeneration = completedGeneration;
        this.refreshCheckpoint = { at: successfulAt, startedAt, source: refreshSource, origin: "process-refresh" };
      }
      logger.info(
        `${
          isInitialBuild ? "Initial vault cache build" : "Vault cache refresh"
        } completed in ${duration.toFixed(2)}s via ${refreshSource}. Added: ${filesAdded}, Updated: ${filesUpdated}, Removed: ${filesRemoved}. Total indexed: ${this.metadataCache.size}.`,
        context,
      );
    } catch (error) {
      this.lastRefreshError = "cache_refresh_failed";
      this.lastRefreshFailedPaths = [];
      this.isCacheReady = false;
      this.writeRefreshState("incomplete");
      logger.error(
        `Critical error during vault cache refresh. Cache may be incomplete. Error: ${error instanceof Error ? error.message : String(error)}`,
        context,
      );
      if (isInitialBuild) {
        this.isCacheReady = false;
      }
    } finally {
      this.isBuilding = false;
    }
  }

  private initializeDatabase(): DatabaseSync {
    const dbPath = config.obsidianSharedCacheDbPath;
    if (dbPath !== ":memory:") {
      const dirPath = path.dirname(dbPath);
      if (!existsSync(dirPath)) mkdirSync(dirPath, { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    applyWalSizeLimit(db);
    db.exec(CREATE_SCHEMA_SQL);
    if (config.obsidianHeadlessReadProvenance) db.exec(TRACK_INVENTORY_SQL);
    return db;
  }

  private ensureMetadata(): void {
    if (config.obsidianHeadlessReadProvenance &&
        this.readMetadataValue("schema_version") === SHARED_CACHE_SCHEMA_VERSION) return;
    this.upsertMetadataValue("schema_version", SHARED_CACHE_SCHEMA_VERSION);
  }

  private loadMetadataSnapshot(): void {
    const loadRows = () => this.db.prepare(
      "SELECT path, ctime, mtime, size, hash FROM file_cache ORDER BY path ASC",
    ).all() as unknown as CacheIndexEntry[];
    let rows: CacheIndexEntry[];
    let state: string | undefined;
    if (config.obsidianHeadlessReadProvenance) {
      // Read the inventory and its checkpoint from the same SQLite view.
      this.db.exec("BEGIN");
      try {
        rows = loadRows();
        this.snapshotInventoryGeneration = this.readInventoryGeneration();
        state = this.readMetadataValue("refresh_state");
        this.loadRefreshCheckpoint();
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } else {
      rows = loadRows();
    }
    this.metadataCache.clear();
    for (const row of rows) {
      if (
        !normalizedCacheFilePath(row.path) ||
        isVaultPathExcluded(row.path, this.vaultExclusionMatcher)
      ) {
        // Direct SQLite readers must not see content hidden only in memory.
        this.deleteRow(row.path);
        continue;
      }
      this.metadataCache.set(row.path, row);
    }
    if (!config.obsidianHeadlessReadProvenance) state = this.readMetadataValue("refresh_state");
    this.lastRefreshFailedFiles = Math.max(0, this.readMetadataNumber("last_refresh_failed_files") ?? 0);
    this.lastRefreshError = state && state !== "complete"
      ? "cache_refresh_unverified"
      : null;
    // Existing stores without a marker remain usable; once this version has
    // observed uncertainty, a new process cannot silently erase that evidence.
    this.isCacheReady = !this.lastRefreshError &&
      (this.metadataCache.size > 0 || state === "complete");
  }

  private loadRefreshCheckpoint(): void {
    const at = this.readMetadataNumber("last_refresh_at");
    if (at === undefined) return;
    const source = this.readMetadataValue("last_refresh_source");
    let startedAt: number | null = null;
    try {
      // Older runtimes can advance the completion without updating the window.
      const window: unknown = JSON.parse(this.readMetadataValue("last_refresh_window") ?? "null");
      if (Array.isArray(window) && window[0] === at && window[2] === source &&
          typeof window[1] === "number" && window[1] > 0 && window[1] <= at) {
        startedAt = window[1];
      }
    } catch {
      // Legacy or invalid window. Only the completion is usable.
    }
    this.refreshCheckpoint = {
      at, startedAt,
      source: source === "filesystem" || source === "rest" ? source : undefined,
      origin: "startup-snapshot",
    };
  }

  private touchHotCache(filePath: string, entry: CacheEntry): void {
    this.contentHotCache.delete(filePath);
    this.contentHotCache.set(filePath, entry);
    if (this.contentHotCache.size <= this.hotCacheLimit) {
      return;
    }

    const firstKey = this.contentHotCache.keys().next().value;
    if (firstKey) {
      this.contentHotCache.delete(firstKey);
    }
  }

  private upsertRow(row: CacheRow): void {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO file_cache (path, ctime, mtime, size, hash, content, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        ctime = excluded.ctime,
        mtime = excluded.mtime,
        size = excluded.size,
        hash = excluded.hash,
        content = excluded.content,
        updated_at = excluded.updated_at
    `);
    this.writeInventory(() => stmt.run(
      row.path,
      row.ctime,
      row.mtime,
      row.size,
      row.hash,
      row.content,
      now,
    ));

    const indexEntry: CacheIndexEntry = {
      path: row.path,
      ctime: row.ctime,
      mtime: row.mtime,
      size: row.size,
      hash: row.hash,
    };
    this.metadataCache.set(row.path, indexEntry);
    this.touchHotCache(row.path, {
      content: row.content,
      ctime: row.ctime,
      mtime: row.mtime,
      size: row.size,
      hash: row.hash,
    });
  }

  private readMetadataValue(key: string): string | undefined {
    const stmt = this.db.prepare(
      "SELECT value FROM shared_cache_metadata WHERE key = ?",
    );
    const row = stmt.get(key) as { value?: string } | undefined;
    return row?.value;
  }

  private readMetadataNumber(key: string): number | undefined {
    const raw = this.readMetadataValue(key);
    if (!raw) {
      return undefined;
    }
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }

  private upsertMetadataValue(key: string, value: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO shared_cache_metadata (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    stmt.run(key, value, Date.now());
  }

  private deleteRow(filePath: string): void {
    const stmt = this.db.prepare("DELETE FROM file_cache WHERE path = ?");
    this.writeInventory(() => stmt.run(filePath));
    this.metadataCache.delete(filePath);
    this.contentHotCache.delete(filePath);
  }

  private writeRefreshState(state: string): void {
    this.writeInventory(() => this.upsertMetadataValue("refresh_state", state));
  }

  private writeInventory(write: () => void): void {
    if (!config.obsidianHeadlessReadProvenance) {
      write();
      return;
    }

    // Check and advance under the same lock as the write. A local change must
    // never make an already stale in-memory inventory appear current.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ownsSnapshot = this.snapshotInventoryGeneration === this.readInventoryGeneration();
      write();
      const generation = ownsSnapshot ? this.readInventoryGeneration() : undefined;
      this.db.exec("COMMIT");
      if (generation !== undefined) this.snapshotInventoryGeneration = generation;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private beginInventoryRefresh(): string[] | undefined {
    if (!config.obsidianHeadlessReadProvenance) {
      this.upsertMetadataValue("refresh_state", "building");
      return undefined;
    }

    // A foreign generation requires a full reproof, including rows the local
    // inventory has never seen. A write after this baseline invalidates the scan.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const foreignPaths = this.snapshotInventoryGeneration === this.readInventoryGeneration()
        ? undefined
        : (this.db.prepare("SELECT path FROM file_cache").all() as { path: string }[]).map(row => row.path);
      this.upsertMetadataValue("refresh_state", "building");
      const generation = this.readInventoryGeneration();
      this.db.exec("COMMIT");
      this.snapshotInventoryGeneration = generation;
      return foreignPaths;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async listAllMarkdownFiles(
    dirPath: string,
    context: RequestContext,
    visitedDirs: Set<string> = new Set(),
  ): Promise<string[]> {
    const operation = "listAllMarkdownFiles";
    const opContext = { ...context, operation, dirPath };
    const normalizedPath = normalizeDirPath(dirPath);

    if (visitedDirs.has(normalizedPath)) {
      logger.warning(
        `Cycle detected or directory already visited during cache build: ${normalizedPath}. Skipping.`,
        opContext,
      );
      return [];
    }
    visitedDirs.add(normalizedPath);

    let markdownFiles: string[] = [];
    try {
      const entries = await this.obsidianService!.listFiles(
        normalizedPath,
        opContext,
      );
      for (const entry of entries) {
        if (
          typeof entry !== "string" ||
          entry.startsWith("/") ||
          entry
            .replace(/\\/gu, "/")
            .split("/")
            .some((part) => part === ".." || part === ".")
        ) {
          throw new Error("invalid_inventory_entry");
        }
        const fullPath = path.posix.join(normalizedPath, entry);
        if (isVaultPathExcluded(fullPath, this.vaultExclusionMatcher)) continue;
        if (entry.endsWith("/")) {
          const subDirFiles = await this.listAllMarkdownFiles(
            fullPath,
            opContext,
            visitedDirs,
          );
          markdownFiles = markdownFiles.concat(subDirFiles);
        } else if (entry.toLowerCase().endsWith(".md")) {
          if (!normalizedCacheFilePath(fullPath))
            throw new Error("invalid_inventory_entry");
          markdownFiles.push(fullPath);
        }
      }
      return markdownFiles;
    } catch (error) {
      const errMsg = `Failed to list directory during cache build scan: ${normalizedPath}`;
      const err = error as McpError | Error;
      if (err instanceof McpError && err.code === BaseErrorCode.NOT_FOUND) {
        throw new Error("inventory_incomplete");
      }
      if (err instanceof Error) {
        logger.error(errMsg, err, opContext);
      } else {
        logger.error(errMsg, opContext);
      }
      const errorCode =
        err instanceof McpError ? err.code : BaseErrorCode.INTERNAL_ERROR;
      throw new McpError(
        errorCode,
        `${errMsg}: ${err instanceof Error ? err.message : String(err)}`,
        opContext,
      );
    }
  }

  private pickRefreshSource(): CacheRefreshSource {
    if (config.obsidianCacheSource === "rest") {
      return "rest";
    }
    if (config.obsidianCacheSource === "filesystem") {
      return getVaultRoot() && existsSync(getVaultRoot()!)
        ? "filesystem"
        : "rest";
    }
    const vaultRoot = getVaultRoot();
    if (vaultRoot && existsSync(vaultRoot)) {
      return "filesystem";
    }
    if (!this.obsidianService) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "No vault filesystem path is available and Obsidian REST API service is disabled.",
        requestContextService.createRequestContext({
          operation: "pickRefreshSource",
        }),
      );
    }
    return "rest";
  }

  private async listAllMarkdownFilesFromFilesystem(
    context: RequestContext,
  ): Promise<string[]> {
    const vaultRoot = getVaultRoot();
    if (!vaultRoot) {
      return [];
    }

    const markdownFiles: string[] = [];
    const walk = async (directory: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        logger.warning(
          `Failed to read local vault directory during cache refresh: ${directory}`,
          {
            ...context,
            operation: "listAllMarkdownFilesFromFilesystem",
            error: error instanceof Error ? error.message : String(error),
          },
        );
        throw new Error("inventory_incomplete");
      }

      for (const entry of entries) {
        const relativePath = normalizeVaultRelativePath(
          path.relative(vaultRoot, path.join(directory, entry.name)),
        );
        if (isVaultPathExcluded(relativePath, this.vaultExclusionMatcher)) {
          continue;
        }
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          markdownFiles.push(
            vaultRelativePathFromAbsolute(fullPath, vaultRoot),
          );
        }
      }
    };

    await walk(vaultRoot);
    markdownFiles.sort((a, b) => a.localeCompare(b));
    return markdownFiles;
  }
}
