import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import {
  summarizeSemanticReadiness,
  VECTOR_CACHE_ENCODING,
  readSemanticManifest,
  transferableVectorBuffers,
  type PackedVector,
  type SemanticWorkerJob,
} from "./semanticCacheReads.js";
import { readSmartEnvV3, type SmartBlockIndex } from "./smartEnvV3.js";
import {
  loadCachedSections,
  migrateLegacySemanticCache,
  persistNoteCache,
  persistSectionCache,
} from "./semanticCacheWorkerStorage.js";
import { loadSmartEnv } from "./smartEnv.js";
import { rowsOf } from "./sqliteRows.js";

type SemanticVectorRow = {
  note_path: string;
  title: string | null;
  tags_json: string | null;
  model: string | null;
  dim: number;
  vec_json: string;
  source_id: string;
  read_hash: string | null;
  vector_file: string | null;
  model_fingerprint: string | null;
  encoded_at: number | null;
};

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function decodeCachedVector(
  json: string,
  dimension: number,
): PackedVector["vec"] {
  const value: unknown = JSON.parse(json);
  // Existing caches can have JSON numeric arrays, including signed zero.
  if (Array.isArray(value)) return value as number[];
  if (!value || typeof value !== "object")
    throw new Error("Invalid semantic vector cache encoding");
  const row = value as Record<string, unknown>;
  if (
    row.encoding !== VECTOR_CACHE_ENCODING ||
    !Number.isSafeInteger(row.length) ||
    row.length !== dimension ||
    dimension < 0 ||
    typeof row.data !== "string"
  ) {
    throw new Error("Invalid semantic vector cache encoding");
  }
  const bytes = Buffer.from(row.data, "base64");
  if (bytes.length !== dimension * 8 || bytes.toString("base64") !== row.data) {
    throw new Error(
      "Invalid semantic vector cache byte length or base64 encoding",
    );
  }
  if (LITTLE_ENDIAN && bytes.byteOffset % 8 === 0) {
    return new Float64Array(bytes.buffer, bytes.byteOffset, dimension);
  }
  const vec = new Float64Array(dimension);
  for (let i = 0; i < dimension; i++) vec[i] = bytes.readDoubleLE(i * 8);
  return vec;
}

function readCache(
  job: Extract<SemanticWorkerJob, { kind: "cacheSnapshot" | "cacheReadiness" }>,
) {
  const db = new DatabaseSync(job.dbPath, { readOnly: true });
  try {
    // Observe the manifest and the rows from one committed SQLite snapshot.
    db.exec("PRAGMA busy_timeout = 5000; BEGIN;");
    const manifest = readSemanticManifest(db);
    if (
      manifest?.smart_env_dir !== job.smartEnvDir ||
      manifest?.source_signature !== job.signature
    )
      return null;
    const rows = rowsOf<SemanticVectorRow>(
      db.prepare(
        `
      SELECT note_path, title, tags_json, model, dim, vec_json, source_id, read_hash, encoded_at, vector_file, model_fingerprint
      FROM semantic_vectors
      ORDER BY note_path ASC
    `,
      ),
    );
    const items = Array.from(
      rows,
      (row): PackedVector => ({
        id: row.source_id,
        notePath: row.note_path,
        title: row.title ?? undefined,
        tags: row.tags_json
          ? (JSON.parse(row.tags_json) as string[])
          : undefined,
        model: row.model ?? undefined,
        readHash: row.read_hash ?? undefined,
        vectorFile: row.vector_file ?? undefined,
        modelFingerprint: row.model_fingerprint ?? undefined,
        encodedAt: row.encoded_at ?? undefined,
        vec: decodeCachedVector(row.vec_json, row.dim),
      }),
    );
    return { manifest, items };
  } finally {
    db.close();
  }
}

function packVectors(items: PackedVector[]) {
  // Preserve the old interpretation of malformed legacy arrays. Converting a
  // string or null to a number would incorrectly certify a cached vector.
  const numeric = items.filter((item) =>
    item.vec.every((value) => typeof value === "number"),
  );
  const flat = new Float64Array(
    numeric.reduce((size, item) => size + item.vec.length, 0),
  );
  let offset = 0;
  for (const item of numeric) {
    flat.set(item.vec, offset);
    item.vec = flat.subarray(offset, offset + item.vec.length);
    offset += item.vec.length;
  }
  return flat.buffer;
}

function collectSectionBuffers(
  blocks: Pick<SmartBlockIndex, "vectors" | "norms"> | null | undefined,
  transfers: ArrayBuffer[],
): void {
  if (!blocks) return;
  for (const { buffer } of [blocks.vectors, blocks.norms]) {
    if (buffer instanceof ArrayBuffer) transfers.push(buffer);
  }
}

const job = workerData as SemanticWorkerJob;
if (!parentPort)
  throw new Error("Semantic cache reader requires a worker port");
if (job.kind === "migrateCache") {
  parentPort.postMessage(migrateLegacySemanticCache(job));
} else if (job.kind === "source") {
  const items = await loadSmartEnv(job.smartEnvDir);
  const readiness = await summarizeSemanticReadiness(items);
  parentPort.postMessage({ items, readiness }, [packVectors(items)]);
} else if (job.kind === "sectionSource") {
  const index = await readSmartEnvV3(job.smartEnvDir, {
    blocks: true,
    notes: job.includeNotes,
  });
  const transfers: ArrayBuffer[] = [];
  if (index) {
    transfers.push(packVectors(index.notes));
    collectSectionBuffers(index.blocks, transfers);
  }
  parentPort.postMessage(index, transfers);
} else if (job.kind === "sectionCache") {
  const snapshot = await loadCachedSections(job);
  const transfers: ArrayBuffer[] = [];
  collectSectionBuffers(snapshot, transfers);
  parentPort.postMessage(snapshot, transfers);
} else if (job.kind === "persistNotes") {
  const receipt = persistNoteCache(job);
  if (!receipt) {
    parentPort.postMessage(null);
  } else {
    parentPort.postMessage(
      { receipt, items: job.items },
      transferableVectorBuffers(job.items),
    );
  }
} else if (job.kind === "persistSections") {
  parentPort.postMessage(persistSectionCache(job));
} else {
  const snapshot = readCache(job);
  if (!snapshot) {
    parentPort.postMessage(null);
  } else if (job.kind === "cacheReadiness") {
    const { items, manifest } = snapshot;
    parentPort.postMessage(
      await summarizeSemanticReadiness(
        items,
        manifest.dominant_model ?? undefined,
        manifest.dominant_dim ?? undefined,
      ),
    );
  } else {
    parentPort.postMessage(snapshot, [packVectors(snapshot.items)]);
  }
}
