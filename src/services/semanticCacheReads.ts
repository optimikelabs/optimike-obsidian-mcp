import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { SmartBlockIndex } from "./smartEnvV3.js";
import type { SmartVec } from "./smartEnv.js";

export const SEMANTIC_WORKER_TIMEOUT_MS = 30_000;

const SLICE_BUDGET_MS = 8;

export function semanticCacheDbPath(sharedDbPath: string): string {
  const dedicated = path.resolve(sharedDbPath) + ".semantic.sqlite";
  const entry = lstatSync(dedicated, { throwIfNoEntry: false });
  const shared = lstatSync(sharedDbPath, { throwIfNoEntry: false });
  if (
    (entry && (!entry.isFile() || entry.nlink !== 1)) ||
    (shared?.isSymbolicLink() &&
      (!existsSync(sharedDbPath) ||
        (entry && realpathSync(sharedDbPath) === realpathSync(dedicated))))
  ) {
    throw new McpError(
      BaseErrorCode.CONFIGURATION_ERROR,
      "The semantic cache database must be a separate regular file.",
    );
  }
  return dedicated;
}

export function semanticSqliteError(error: unknown): unknown {
  if (
    error instanceof Error &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    [5, 6].includes(error.errcode & 255)
  ) {
    return new McpError(
      BaseErrorCode.TIMEOUT,
      "The SQLite lock for the semantic cache did not clear.",
    );
  }
  return error;
}

export const VECTOR_CACHE_ENCODING = "float64le-base64-v1";

export type SemanticManifestRow = {
  smart_env_dir: string;
  source_signature: string;
  source_file_count: number;
  vector_count: number;
  dominant_model: string | null;
  dominant_dim: number | null;
  refreshed_at: number;
};

export type SemanticReadiness = {
  vectorCount: number;
  dominantModel?: string;
  dominantDimension?: number;
};

export type PackedVector = Omit<SmartVec, "vec"> & {
  vec: number[] | Float64Array;
};

export type SemanticSourceRead = {
  items: PackedVector[];
  readiness: SemanticReadiness;
};

export type SemanticSectionSnapshot = Omit<SmartBlockIndex, "fingerprint"> & {
  storeModifiedAt?: number;
  sourceSignature: string;
  refreshedAt: number;
};

type CacheInputs = { dbPath: string; smartEnvDir: string; signature: string };
type WriteInputs = CacheInputs & {
  generation: number;
  generationState: Int32Array;
  walLimit: number;
};
export type NoteCacheReceipt = {
  sourceSignature: string;
  sourceFileCount: number;
  vectorCount: number;
  dominantModel?: string;
  dominantDim?: number;
  refreshedAt: number;
};
type WorkerInputs = {
  migrateCache: {
    dbPath: string;
    legacyDbPath: string;
    smartEnvDir: string;
    walLimit: number;
  };
  source: { smartEnvDir: string };
  cacheSnapshot: CacheInputs;
  cacheReadiness: CacheInputs;
  sectionSource: { smartEnvDir: string; includeNotes: boolean };
  sectionCache: CacheInputs;
  persistNotes: WriteInputs & { items: PackedVector[]; fileCount: number };
  persistSections: WriteInputs &
    Pick<
      SmartBlockIndex,
      "model" | "fingerprint" | "dimensions" | "refs" | "tagsByNote"
    >;
};
type WorkerOutputs = {
  migrateCache: boolean;
  source: SemanticSourceRead;
  cacheSnapshot: {
    manifest: SemanticManifestRow;
    items: PackedVector[];
  } | null;
  cacheReadiness: SemanticReadiness | null;
  sectionSource: { notes: PackedVector[]; blocks?: SmartBlockIndex } | null;
  sectionCache: SemanticSectionSnapshot | null;
  persistNotes: { receipt: NoteCacheReceipt; items: PackedVector[] } | null;
  persistSections: number | null;
};
export type SemanticWorkerJob = {
  [K in keyof WorkerInputs]: { kind: K; deadlineAt: number } & WorkerInputs[K];
}[keyof WorkerInputs];

export function runSemanticWorker<K extends keyof WorkerInputs>(
  kind: K,
  input: WorkerInputs[K],
  transferList: ArrayBuffer[] = [],
  timeoutMs = SEMANTIC_WORKER_TIMEOUT_MS,
): Promise<WorkerOutputs[K]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL("./semanticCacheReadWorker.js", import.meta.url),
      {
        workerData: {
          kind,
          ...input,
          deadlineAt: Date.now() + timeoutMs,
        },
        transferList,
        execArgv: [],
      },
    );
    const timeout = setTimeout(() => {
      // A stalled native operation can delay termination. Do not keep
      // coalesced requests or process shutdown waiting for the worker.
      worker.unref();
      void worker.terminate().catch(() => undefined);
      reject(
        new McpError(
          BaseErrorCode.TIMEOUT,
          `Semantic worker did not finish within ${timeoutMs / 1000} seconds.`,
        ),
      );
    }, timeoutMs);
    worker.once("message", (result: WorkerOutputs[K]) => {
      clearTimeout(timeout);
      resolve(result);
    });
    worker.once("error", (error) => {
      clearTimeout(timeout);
      reject(semanticSqliteError(error));
    });
    worker.once("exit", (code) => {
      clearTimeout(timeout);
      reject(
        new Error(`Semantic worker exited without a result (code ${code})`),
      );
    });
  });
}

export function transferableVectorBuffers(
  items: readonly PackedVector[],
): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  for (const { vec } of items) {
    if (vec instanceof Float64Array && vec.buffer instanceof ArrayBuffer) {
      buffers.add(vec.buffer);
    }
  }
  return [...buffers];
}

export function readSemanticManifest(
  db: DatabaseSync,
): SemanticManifestRow | null {
  const stmt = db.prepare(`
    SELECT smart_env_dir, source_signature, source_file_count, vector_count, dominant_model, dominant_dim, refreshed_at
    FROM semantic_manifest
    WHERE singleton = 1
  `);
  return (stmt.get() as SemanticManifestRow | undefined) ?? null;
}

// Transfer numeric storage without cloning millions of individual JS values.
// Rebuild the public arrays in short slices for callers that need a snapshot.
export async function unpackSemanticVectors(
  items: PackedVector[],
): Promise<SmartVec[]> {
  const vectors: SmartVec[] = [];
  let sliceStartedAt = performance.now();
  for (const item of items) {
    let vec: number[];
    if (Array.isArray(item.vec)) {
      vec = item.vec;
    } else {
      vec = new Array<number>(item.vec.length);
      for (let i = 0; i < item.vec.length; i++) vec[i] = item.vec[i]!;
    }
    vectors.push({ ...item, vec });
    if (performance.now() - sliceStartedAt >= SLICE_BUDGET_MS) {
      await setImmediate();
      sliceStartedAt = performance.now();
    }
  }
  return vectors;
}

function mostCommon<T>(values: Iterable<T>): T | undefined {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export function pickDominantDimension(
  items: readonly PackedVector[],
): number | undefined {
  return mostCommon(items.map((item) => item.vec.length).filter(Boolean));
}

export function pickDominantModel(
  items: readonly PackedVector[],
): string | undefined {
  return mostCommon(items.flatMap((item) => (item.model ? [item.model] : [])));
}

function isFiniteVector(vec: PackedVector["vec"]): boolean {
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i])) return false;
  }
  return true;
}

export async function summarizeSemanticReadiness(
  items: readonly PackedVector[],
  knownModel?: string,
  knownDimension?: number,
): Promise<SemanticReadiness> {
  let vectorCount = 0;
  let sliceStartedAt = performance.now();
  for (const { vec } of items) {
    if (vec.length > 0 && isFiniteVector(vec)) vectorCount++;
    if (performance.now() - sliceStartedAt >= SLICE_BUDGET_MS) {
      await setImmediate();
      sliceStartedAt = performance.now();
    }
  }
  const dominantDimension = knownDimension ?? pickDominantDimension(items);
  const dimensionItems = dominantDimension
    ? items.filter((item) => item.vec.length === dominantDimension)
    : items;
  return {
    vectorCount,
    dominantModel: knownModel ?? pickDominantModel(dimensionItems),
    dominantDimension,
  };
}

export function requireValidSemanticReadiness(
  readiness: SemanticReadiness,
): SemanticReadiness {
  if (readiness.vectorCount === 0)
    throw new Error("Semantic index contains no valid vectors");
  return readiness;
}
