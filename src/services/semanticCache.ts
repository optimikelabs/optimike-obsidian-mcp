import { createHash } from "node:crypto";
import { existsSync, mkdirSync, promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../config/index.js";
import {
  logger,
  requestContextService,
  type RequestContext,
} from "../utils/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { SmartVec } from "./smartEnv.js";
import {
  pickDominantDimension,
  pickDominantModel,
  summarizeSemanticReadiness,
  requireValidSemanticReadiness,
  runSemanticWorker,
  SEMANTIC_WORKER_TIMEOUT_MS,
  semanticCacheDbPath,
  semanticSqliteError,
  transferableVectorBuffers,
  readSemanticManifest,
  unpackSemanticVectors,
  type SemanticManifestRow,
  type SemanticReadiness,
  type SemanticSourceRead,
  type PackedVector,
  type SemanticSectionSnapshot,
} from "./semanticCacheReads.js";
import { readSectionManifest } from "./semanticCacheWorkerStorage.js";
import { applyWalSizeLimit } from "./sqliteWal.js";

export type { SemanticSectionSnapshot } from "./semanticCacheReads.js";

export type SemanticCacheSnapshot = {
  storeModifiedAt?: number;
  sourceSignature: string;
  sourceFileCount: number;
  vectorCount: number;
  dominantModel?: string;
  dominantDim?: number;
  refreshedAt: number;
  items: SmartVec[];
};

type SmartEnvSourceState = {
  storeModifiedAt: number;
  sectionStoreModifiedAt: number;
  signature: string;
  fileCount: number;
  /** Notes signature inputs plus the block vector files; scanned on request. */
  sectionSignature?: string;
};

const SUBDIRS = [
  "",
  "multi",
  "vectors",
  "cache",
  "smart_sources",
  "embedding_models",
];
const SECTION_SUBDIR = "smart_blocks";
const EXTS = [".ajson", ".json", ".jsonl", ".ndjson"];

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS semantic_manifest (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  smart_env_dir TEXT NOT NULL,
  source_signature TEXT NOT NULL,
  source_file_count INTEGER NOT NULL,
  vector_count INTEGER NOT NULL,
  dominant_model TEXT,
  dominant_dim INTEGER,
  refreshed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS semantic_vectors (
  note_path TEXT PRIMARY KEY,
  title TEXT,
  tags_json TEXT,
  model TEXT,
  dim INTEGER NOT NULL,
  vec_json TEXT NOT NULL,
  source_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  read_hash TEXT,
  vector_file TEXT,
  model_fingerprint TEXT,
  encoded_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_semantic_vectors_dim ON semantic_vectors (dim);
CREATE INDEX IF NOT EXISTS idx_semantic_vectors_model ON semantic_vectors (model);
CREATE TABLE IF NOT EXISTS semantic_section_manifest (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  smart_env_dir TEXT NOT NULL,
  source_signature TEXT NOT NULL,
  model TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  dim INTEGER NOT NULL,
  section_count INTEGER NOT NULL,
  refreshed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS semantic_sections (
  ord INTEGER PRIMARY KEY,
  note_path TEXT NOT NULL,
  block_key TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  file_index INTEGER NOT NULL,
  read_hash TEXT NOT NULL,
  encoded_at INTEGER
);
CREATE TABLE IF NOT EXISTS semantic_section_tags (
  note_path TEXT PRIMARY KEY,
  tags_json TEXT NOT NULL
);
`;

let semanticCacheServiceSingleton: SemanticCacheService | null = null;

// The cache is derived data. Version its source signature with the row encoding
// so an older release rebuilds from the source rather than reading an encoding
// it cannot interpret. No source or public vector representation is changed.
function makeSourceSignature(
  entries: Array<{ path: string; mtimeMs: number; size: number }>,
): string {
  return (
    createHash("sha1")
      // A reader-contract change must invalidate persisted snapshots even when
      // the vault files themselves have not changed.
      .update("smart-env-v3:last-read-v2:float64le-base64-v1:provenance-v1\n")
      .update(JSON.stringify(entries))
      .digest("hex")
  );
}

async function scanSmartEnvSourceState(
  baseDir: string,
  includeSections = false,
): Promise<SmartEnvSourceState> {
  const entries: Array<{ path: string; mtimeMs: number; size: number }> = [];
  const paths: string[] = [];

  for (const subdir of includeSections ? [...SUBDIRS, SECTION_SUBDIR] : SUBDIRS) {
    const directory = subdir ? path.join(baseDir, subdir) : baseDir;
    let files: string[] = [];
    try {
      files = await fs.readdir(directory);
    } catch {
      continue;
    }

    for (const file of files) {
      const vectorFile =
        (subdir === "smart_sources" || subdir === SECTION_SUBDIR) &&
        /^mf_[a-z0-9]+$/i.test(file);
      if (
        !vectorFile &&
        (subdir === SECTION_SUBDIR ||
          !EXTS.some((extension) => file.toLowerCase().endsWith(extension)))
      ) {
        continue;
      }
      paths.push(path.join(directory, file));
    }
  }

  // Bound filesystem concurrency instead of serializing thousands of stat calls.
  for (let offset = 0; offset < paths.length; offset += 32) {
    await Promise.all(
      paths.slice(offset, offset + 32).map(async (fullPath) => {
        try {
          const stat = await fs.stat(fullPath);
          entries.push({
            path: path.relative(baseDir, fullPath).replace(/\\/g, "/"),
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        } catch {
          // A vanished file is handled just as in the sequential scan.
        }
      }),
    );
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  // The note signature keeps its exact inputs, so existing note caches stay
  // valid; the section signature adds the block vector files (mtime, size).
  const noteEntries = entries.filter(
    (entry) => !entry.path.startsWith(`${SECTION_SUBDIR}/`),
  );
  return {
    storeModifiedAt: noteEntries.reduce((max, file) => Math.max(max, file.mtimeMs), 0),
    sectionStoreModifiedAt: entries.reduce((max, file) => Math.max(max, file.mtimeMs), 0),
    signature: makeSourceSignature(noteEntries),
    fileCount: noteEntries.length,
    sectionSignature: includeSections
      ? createHash("sha1")
          .update("smart-env-v3:sections-v2\n")
          .update(JSON.stringify(entries))
          .digest("hex")
      : undefined,
  };
}

export class SemanticCacheService {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private legacyImportAttempted = false;
  private legacyImportFailed = false;
  private pendingLegacyImport: Promise<void> | null = null;
  private readonly ttlMs: number;
  private memorySnapshot: SemanticCacheSnapshot | null = null;
  private memorySnapshotLoadedAt = 0;
  private pendingSnapshot: Promise<SemanticCacheSnapshot> | null = null;
  private readonly generationState = new Int32Array(new SharedArrayBuffer(4));
  private pendingNoteAdoption: Promise<void> | null = null;

  private get refreshGeneration(): number {
    return Atomics.load(this.generationState, 0);
  }
  private pendingSource: {
    generation: number;
    signature: string;
    promise: Promise<SemanticSourceRead>;
  } | null = null;
  private readiness: {
    value: {
      vectorCount: number;
      dominantModel?: string;
      dominantDimension?: number;
    };
    observedAt: number;
  } | null = null;
  private pendingReadiness: Promise<{
    vectorCount: number;
    dominantModel?: string;
    dominantDimension?: number;
  }> | null = null;
  // Start of the oldest snapshot refresh or readiness validation still in
  // flight; null when none is running.
  private loadStartedAt: number | null = null;
  // Section vectors are loaded on the first section query only: a notes-only
  // runtime never pays their memory.
  private sectionSnapshot: SemanticSectionSnapshot | null = null;
  private sectionSnapshotLoadedAt = 0;
  private pendingSections: Promise<SemanticSectionSnapshot> | null = null;

  constructor(
    private readonly smartEnvDir: string,
    private readonly legacyDbPath: string,
    ttlMs: number,
    private readonly legacyImportTimeoutMs = SEMANTIC_WORKER_TIMEOUT_MS,
  ) {
    this.dbPath = semanticCacheDbPath(legacyDbPath);
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 0;");
      // Only a new database needs schema creation. No semantic busy wait is
      // allowed on the MCP thread, including simultaneous process startup.
      if (!this.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE name = 'semantic_section_tags' AND type = 'table'",
      ).get()) {
        this.db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
        this.db.exec(SCHEMA_SQL);
        this.db.exec("COMMIT");
      }
      this.db.exec("PRAGMA synchronous = NORMAL;");
      applyWalSizeLimit(this.db);
    } catch (error) {
      this.db.close();
      throw semanticSqliteError(error);
    }
    this.ttlMs = Number.isFinite(ttlMs) ? Math.max(ttlMs, 0) : 60000;
  }

  private ensureLegacyImport(): Promise<void> | undefined {
    if (this.pendingLegacyImport) return this.pendingLegacyImport;
    if (this.legacyImportAttempted) return;
    this.legacyImportAttempted = true;

    const { user_version: version } = this.db.prepare("PRAGMA user_version").get()!;
    if (Number(version) >= 1 || !existsSync(this.legacyDbPath)) return;

    this.pendingLegacyImport = runSemanticWorker("migrateCache", {
      dbPath: this.dbPath,
      legacyDbPath: this.legacyDbPath,
      smartEnvDir: this.smartEnvDir,
      walLimit: config.sqliteJournalSizeLimitBytes,
    }, [], this.legacyImportTimeoutMs).catch(() => false).then((committed) => {
      if (!committed) {
        // A failed import is attempted once per process. Let the query reuse a
        // valid dedicated snapshot or rebuild it from Smart Environment.
        this.legacyImportFailed = true;
        logger.warning("Legacy semantic cache import did not complete. Continuing from the dedicated cache or Smart Environment.");
      }
    }).finally(() => {
      this.pendingLegacyImport = null;
    });
    return this.pendingLegacyImport;
  }

  public async getSnapshot(
    context?: RequestContext,
  ): Promise<SemanticCacheSnapshot> {
    if (!this.smartEnvDir) {
      throw new Error("SMART_ENV_DIR is not configured");
    }

    const now = Date.now();

    if (
      this.memorySnapshot &&
      (this.ttlMs === 0 || now - this.memorySnapshotLoadedAt < this.ttlMs)
    ) {
      return this.memorySnapshot;
    }

    // All concurrent callers share one refresh, including its failure.
    if (this.pendingSnapshot) return this.pendingSnapshot;
    this.loadStartedAt ??= now;
    const pending = this.refreshSnapshot(context);
    this.pendingSnapshot = pending;
    try {
      return await pending;
    } finally {
      if (this.pendingSnapshot === pending) this.pendingSnapshot = null;
      this.releaseLoadMarker();
    }
  }

  private releaseLoadMarker(): void {
    if (!this.pendingSnapshot && !this.pendingSections) this.legacyImportFailed = false;
    if (!this.pendingSnapshot && !this.pendingSections && !this.pendingReadiness)
      this.loadStartedAt = null;
  }

  /**
   * Observational view of a load still in flight, for capability inspection.
   * It never starts a load. persistedVectorCount comes from the manifest of
   * the last snapshot this cache persisted for the same Smart Env directory:
   * evidence that an index was already validated, not a new validation.
   */
  public loadInProgress(): {
    startedAt: number;
    persistedVectorCount: number;
    recoveringLegacyCache: boolean;
    dominantModel?: string;
    dominantDimension?: number;
  } | null {
    if (this.loadStartedAt === null) return null;
    const manifest = this.readManifest();
    const own = manifest && manifest.smart_env_dir === this.smartEnvDir;
    return {
      startedAt: this.loadStartedAt,
      recoveringLegacyCache:
        this.pendingLegacyImport !== null ||
        (this.legacyImportFailed && Boolean(this.pendingSnapshot || this.pendingSections)),
      persistedVectorCount: own ? Number(manifest.vector_count) || 0 : 0,
      dominantModel: own ? (manifest.dominant_model ?? undefined) : undefined,
      dominantDimension: own ? (manifest.dominant_dim ?? undefined) : undefined,
    };
  }

  private async refreshSnapshot(
    context?: RequestContext,
  ): Promise<SemanticCacheSnapshot> {
    const generation = this.refreshGeneration;
    const opContext =
      context ??
      requestContextService.createRequestContext({
        operation: "SemanticCacheService.getSnapshot",
      });

    const migration = this.ensureLegacyImport();
    if (migration) await migration;
    const sourceState = await scanSmartEnvSourceState(this.smartEnvDir);
    // A section read may already own the note write for these files.
    await this.pendingNoteAdoption?.catch(() => undefined);
    if (generation !== this.refreshGeneration)
      return this.refreshSnapshot(context);

    if (this.memorySnapshot?.sourceSignature === sourceState.signature) {
      // A TTL refresh is a new observation even if no vectors changed.
      this.memorySnapshot = { ...this.memorySnapshot };
      this.memorySnapshotLoadedAt = Date.now();
      return this.memorySnapshot;
    }

    const manifest = this.readManifest();
    if (
      manifest &&
      manifest.source_signature === sourceState.signature &&
      manifest.smart_env_dir === this.smartEnvDir
    ) {
      const snapshot = await this.loadSnapshotFromDb(sourceState.signature, opContext);
      if (generation !== this.refreshGeneration) return this.refreshSnapshot(context);
      if (snapshot) {
        snapshot.storeModifiedAt = sourceState.storeModifiedAt;
        this.memorySnapshot = snapshot;
        this.memorySnapshotLoadedAt = Date.now();
        return snapshot;
      }
    }

    logger.info("Refreshing semantic cache from .smart-env", {
      ...opContext,
      smartEnvDir: this.smartEnvDir,
      sourceFileCount: sourceState.fileCount,
    });
    const source = await this.loadSource(generation, sourceState.signature);
    if (generation !== this.refreshGeneration) return this.refreshSnapshot(context);
    const snapshot = await this.persistSnapshot(source.items, sourceState, generation);
    if (generation !== this.refreshGeneration || !snapshot) return this.refreshSnapshot(context);
    this.memorySnapshot = snapshot;
    this.memorySnapshotLoadedAt = Date.now();
    return snapshot;
  }

  /**
   * Section (block) vectors of the active model. Call it before getSnapshot:
   * when both caches are stale, the single source read made here also
   * publishes the note snapshot of the same files.
   */
  public async getSectionSnapshot(
    context?: RequestContext,
  ): Promise<SemanticSectionSnapshot> {
    if (!this.smartEnvDir) {
      throw new Error("SMART_ENV_DIR is not configured");
    }
    if (
      this.sectionSnapshot &&
      (this.ttlMs === 0 ||
        Date.now() - this.sectionSnapshotLoadedAt < this.ttlMs)
    ) {
      return this.sectionSnapshot;
    }
    if (this.pendingSections) return this.pendingSections;
    this.loadStartedAt ??= Date.now();
    const pending = this.refreshSections(context);
    this.pendingSections = pending;
    try {
      return await pending;
    } finally {
      if (this.pendingSections === pending) this.pendingSections = null;
      this.releaseLoadMarker();
    }
  }

  private async refreshSections(
    context?: RequestContext,
  ): Promise<SemanticSectionSnapshot> {
    const generation = this.refreshGeneration;
    const opContext =
      context ??
      requestContextService.createRequestContext({
        operation: "SemanticCacheService.getSectionSnapshot",
      });
    const migration = this.ensureLegacyImport();
    if (migration) await migration;
    const sourceState = await scanSmartEnvSourceState(this.smartEnvDir, true);
    const signature = sourceState.sectionSignature!;
    if (generation !== this.refreshGeneration)
      return this.refreshSections(context);
    if (this.sectionSnapshot?.sourceSignature === signature) {
      this.sectionSnapshotLoadedAt = Date.now();
      return this.sectionSnapshot;
    }

    const manifest = readSectionManifest(this.db);
    if (
      manifest &&
      manifest.source_signature === signature &&
      manifest.smart_env_dir === this.smartEnvDir
    ) {
      const snapshot = await this.tryLoadSectionsFromDb(signature, opContext);
      if (generation !== this.refreshGeneration)
        return this.refreshSections(context);
      if (snapshot) return this.publishSections({ ...snapshot, storeModifiedAt: sourceState.sectionStoreModifiedAt });
    }

    logger.info("Refreshing semantic section cache from .smart-env", {
      ...opContext,
      smartEnvDir: this.smartEnvDir,
      sourceFileCount: sourceState.fileCount,
    });
    const readStartedAt = Date.now();
    const index = await this.loadSectionSource(
      this.memorySnapshot?.sourceSignature !== sourceState.signature,
    );
    if (generation !== this.refreshGeneration)
      return this.refreshSections(context);
    if (index?.notes.length) {
      try {
        await this.adoptNotesFromSectionRead(index.notes, sourceState, readStartedAt, generation);
      } catch {
        logger.warning("Could not populate the note cache from the section read. Continuing with sections.", opContext);
      }
      if (generation !== this.refreshGeneration) return this.refreshSections(context);
    }
    const blocks = index?.blocks;
    const metadata = {
      model: blocks?.model ?? "",
      fingerprint: blocks?.fingerprint ?? "",
      dimensions: blocks?.dimensions ?? 0,
      refs: blocks?.refs ?? [],
      tagsByNote: blocks?.tagsByNote ?? new Map<string, string[]>(),
    };
    const refreshedAt = await runSemanticWorker("persistSections", {
      ...this.cacheWriteInput(signature, generation),
      ...metadata,
    });
    if (generation !== this.refreshGeneration) return this.refreshSections(context);
    if (refreshedAt === null) throw new McpError(BaseErrorCode.TIMEOUT, "Semantic section cache write expired.");
    return this.publishSections({
      ...metadata,
      storeModifiedAt: sourceState.sectionStoreModifiedAt,
      sourceSignature: signature,
      refreshedAt,
      vectors: blocks?.vectors ?? new Float32Array(0),
      norms: blocks?.norms ?? new Float32Array(0),
    });
  }

  // The single source read of a section refresh (notes included on request).
  private loadSectionSource(includeNotes: boolean) {
    return runSemanticWorker("sectionSource", { smartEnvDir: this.smartEnvDir, includeNotes });
  }

  private publishSections(
    snapshot: SemanticSectionSnapshot,
  ): SemanticSectionSnapshot {
    this.sectionSnapshot = snapshot;
    this.sectionSnapshotLoadedAt = Date.now();
    return snapshot;
  }

  /**
   * The section read parsed every current note vector of the same files: use
   * it instead of parsing the sources a second time for the note snapshot.
   * A note refresh already in flight publishes its own result instead, and a
   * note snapshot published after this read started may hold newer files.
   */
  private async adoptNotesFromSectionRead(
    items: PackedVector[],
    sourceState: SmartEnvSourceState,
    readStartedAt: number,
    generation: number,
  ): Promise<void> {
    if (
      this.pendingSnapshot ||
      this.memorySnapshotLoadedAt >= readStartedAt ||
      this.memorySnapshot?.sourceSignature === sourceState.signature
    ) return;

    const pending = this.finishNoteAdoption(items, sourceState, generation);
    this.pendingNoteAdoption = pending;
    try {
      await pending;
    } finally {
      this.pendingNoteAdoption = null;
    }
  }

  private async finishNoteAdoption(
    items: PackedVector[],
    sourceState: SmartEnvSourceState,
    generation: number,
  ): Promise<void> {
    const manifest = this.readManifest();
    const snapshot = manifest?.source_signature === sourceState.signature &&
      manifest.smart_env_dir === this.smartEnvDir
      ? {
          sourceSignature: manifest.source_signature,
          sourceFileCount: manifest.source_file_count,
          vectorCount: items.length,
          storeModifiedAt: sourceState.storeModifiedAt,
          dominantModel: pickDominantModel(items),
          dominantDim: pickDominantDimension(items),
          refreshedAt: manifest.refreshed_at,
          items: await unpackSemanticVectors(items),
        }
      : await this.persistSnapshot(items, sourceState, generation);
    if (generation !== this.refreshGeneration) return;
    this.memorySnapshot = snapshot;
    this.memorySnapshotLoadedAt = Date.now();
  }

  /**
   * Section references and vectors must still match the signature. A changed
   * or unreadable cache falls back to the authoritative source.
   */
  private async tryLoadSectionsFromDb(
    signature: string,
    context: RequestContext,
  ): Promise<SemanticSectionSnapshot | null> {
    try {
      return await runSemanticWorker("sectionCache", {
        dbPath: this.dbPath,
        smartEnvDir: this.smartEnvDir,
        signature,
      });
    } catch (error) {
      if (error instanceof McpError && error.code === BaseErrorCode.TIMEOUT) throw error;
      logger.warning("Semantic section cache could not be read. Trying Smart Environment sources.", { ...context });
      return null;
    }
  }

  /**
   * Validates the semantic source that a query would use without refreshing or
   * persisting the cache. Capability inspection must remain observational.
   */
  public async probeReadiness(): Promise<{
    vectorCount: number;
    dominantModel?: string;
    dominantDimension?: number;
  }> {
    if (!this.smartEnvDir) {
      throw new Error("SMART_ENV_DIR is not configured");
    }

    const now = Date.now();
    if (
      this.memorySnapshot &&
      (this.ttlMs === 0 || now - this.memorySnapshotLoadedAt < this.ttlMs)
    ) {
      return requireValidSemanticReadiness(
        await summarizeSemanticReadiness(
          this.memorySnapshot.items,
          this.memorySnapshot.dominantModel,
          this.memorySnapshot.dominantDim,
        ),
      );
    }

    // Observational cache only: no DB writes, no query snapshot publication.
    // A late successful probe can answer the next bounded health request.
    if (
      this.readiness &&
      now - this.readiness.observedAt < Math.min(this.ttlMs || 60_000, 60_000)
    )
      return { ...this.readiness.value };
    // A query already loading the snapshot (the startup prewarm, typically)
    // answers the probe too: one cache decode or source read instead of two.
    // The probe itself still writes nothing.
    if (this.pendingSnapshot) {
      const snapshot = await this.pendingSnapshot;
      return requireValidSemanticReadiness(
        await summarizeSemanticReadiness(
          snapshot.items,
          snapshot.dominantModel,
          snapshot.dominantDim,
        ),
      );
    }
    if (this.pendingReadiness) return { ...(await this.pendingReadiness) };
    this.loadStartedAt ??= now;
    const pending = this.validateReadiness();
    this.pendingReadiness = pending;
    try {
      return { ...(await pending) };
    } finally {
      if (this.pendingReadiness === pending) this.pendingReadiness = null;
      this.releaseLoadMarker();
    }
  }

  private async validateReadiness(): Promise<{
    vectorCount: number;
    dominantModel?: string;
    dominantDimension?: number;
  }> {
    const generation = this.refreshGeneration;
    const sourceState = await scanSmartEnvSourceState(this.smartEnvDir);
    const manifest = this.readManifest();
    let value: SemanticReadiness | null = null;
    if (
      manifest?.source_signature === sourceState.signature &&
      manifest.smart_env_dir === this.smartEnvDir
    ) {
      try {
        value = await runSemanticWorker("cacheReadiness", {
          dbPath: this.dbPath,
          smartEnvDir: this.smartEnvDir,
          signature: sourceState.signature,
        });
      } catch (error) {
        if (error instanceof McpError && error.code === BaseErrorCode.TIMEOUT) throw error;
        this.logSemanticSourceFallback();
      }
    }
    // A probe falls back to the authoritative source without writing.
    if (generation !== this.refreshGeneration) return this.validateReadiness();
    if (!value) {
      const source = await this.loadSource(generation, sourceState.signature);
      value = source.readiness;
      if (generation !== this.refreshGeneration) return this.validateReadiness();
    }
    requireValidSemanticReadiness(value);
    this.readiness = { value, observedAt: Date.now() };
    return value;
  }

  // Share only an in-flight read of authoritative sources. A probe never starts
  // persistence or retains a query snapshot, and invalidated generations cannot
  // reuse an older read. Files can change without a new generation, so a read
  // is shared only by callers that observed the same source signature: a query
  // never persists an older read under a newer signature.
  private async loadSource(
    generation: number,
    signature: string,
  ): Promise<SemanticSourceRead> {
    if (
      this.pendingSource?.generation === generation &&
      this.pendingSource.signature === signature
    )
      return this.pendingSource.promise;
    const pending = {
      generation,
      signature,
      promise: runSemanticWorker("source", { smartEnvDir: this.smartEnvDir }),
    };
    this.pendingSource = pending;
    try {
      return await pending.promise;
    } finally {
      if (this.pendingSource === pending) this.pendingSource = null;
    }
  }

  public getPersistedVectorCount(): number {
    const manifest = this.readManifest();
    return manifest?.smart_env_dir === this.smartEnvDir ? Number(manifest.vector_count) : 0;
  }

  public getStats(): Record<string, unknown> {
    const stored = this.readManifest();
    const manifest = stored?.smart_env_dir === this.smartEnvDir ? stored : null;
    return {
      enabled: Boolean(this.smartEnvDir),
      smartEnvDir: this.smartEnvDir,
      ttlMs: this.ttlMs,
      manifest: manifest
        ? {
            sourceSignature: manifest.source_signature,
            sourceFileCount: manifest.source_file_count,
            vectorCount: manifest.vector_count,
            dominantModel: manifest.dominant_model ?? undefined,
            dominantDim: manifest.dominant_dim ?? undefined,
            refreshedAt: manifest.refreshed_at,
          }
        : null,
      memorySnapshotLoadedAt: this.memorySnapshotLoadedAt || undefined,
    };
  }

  public runIntegrityCheck(): { ok: boolean; result: string } {
    const row = this.db.prepare("PRAGMA integrity_check;").get() as
      | { integrity_check?: string }
      | undefined;
    const result = row?.integrity_check ?? "unknown";
    return { ok: result === "ok", result };
  }

  public runMaintenance(): { vacuum: boolean; analyze: boolean } {
    this.db.exec("VACUUM;");
    this.db.exec("ANALYZE;");
    return { vacuum: true, analyze: true };
  }

  public forceRefresh(): void {
    Atomics.add(this.generationState, 0, 1);
    this.readiness = null;
    this.memorySnapshot = null;
    this.memorySnapshotLoadedAt = 0;
    this.sectionSnapshot = null;
    this.sectionSnapshotLoadedAt = 0;
  }

  private readManifest(): SemanticManifestRow | null {
    return readSemanticManifest(this.db);
  }

  private logSemanticSourceFallback(context?: RequestContext): void {
    logger.warning(
      "Semantic cache could not be read. Trying Smart Environment sources.",
      context ?? requestContextService.createRequestContext({
        operation: "SemanticCacheService.loadSnapshotFromDb",
      }),
    );
  }

  private async loadSnapshotFromDb(
    signature: string,
    context: RequestContext,
  ): Promise<SemanticCacheSnapshot | null> {
    try {
      const result = await runSemanticWorker("cacheSnapshot", {
        dbPath: this.dbPath,
        smartEnvDir: this.smartEnvDir,
        signature,
      });
      if (!result) return null;
      const { manifest, items } = result;
      return {
        sourceSignature: manifest.source_signature,
        sourceFileCount: manifest.source_file_count,
        vectorCount: manifest.vector_count,
        dominantModel: manifest.dominant_model ?? undefined,
        dominantDim: manifest.dominant_dim ?? undefined,
        refreshedAt: manifest.refreshed_at,
        items: await unpackSemanticVectors(items),
      };
    } catch (error) {
      if (error instanceof McpError && error.code === BaseErrorCode.TIMEOUT) throw error;
      this.logSemanticSourceFallback(context);
      return null;
    }
  }

  private cacheWriteInput(signature: string, generation: number) {
    return {
      dbPath: this.dbPath,
      smartEnvDir: this.smartEnvDir,
      signature,
      generation,
      generationState: this.generationState,
      walLimit: config.sqliteJournalSizeLimitBytes,
    };
  }

  private async persistSnapshot(
    items: PackedVector[],
    sourceState: SmartEnvSourceState,
    generation: number,
  ): Promise<SemanticCacheSnapshot | null> {
    const result = await runSemanticWorker("persistNotes", {
      ...this.cacheWriteInput(sourceState.signature, generation),
      items,
      fileCount: sourceState.fileCount,
    }, transferableVectorBuffers(items));
    if (generation !== this.refreshGeneration) return null;
    if (!result) throw new McpError(BaseErrorCode.TIMEOUT, "Semantic note cache write expired.");
    const unpacked = await unpackSemanticVectors(result.items);
    return { ...result.receipt, storeModifiedAt: sourceState.storeModifiedAt, items: unpacked };
  }

}

export function getSemanticCacheService(): SemanticCacheService {
  if (!config.smartEnvDir) {
    throw new Error("SMART_ENV_DIR is not configured");
  }
  if (!semanticCacheServiceSingleton) {
    semanticCacheServiceSingleton = new SemanticCacheService(
      config.smartEnvDir,
      config.obsidianSharedCacheDbPath,
      config.smartEnvCacheTtlMs,
    );
  }
  return semanticCacheServiceSingleton;
}
