import { existsSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  pickDominantDimension,
  pickDominantModel,
  readSemanticManifest,
  VECTOR_CACHE_ENCODING,
  type NoteCacheReceipt,
  type PackedVector,
  type SemanticSectionSnapshot,
  type SemanticWorkerJob,
} from "./semanticCacheReads.js";
import {
  readSmartBlockVectors,
  smartBlockVectorFile,
  type SmartBlockRef,
} from "./smartEnvV3.js";
import { rowsOf } from "./sqliteRows.js";

type WriteJob = Extract<
  SemanticWorkerJob,
  { kind: "persistNotes" | "persistSections" }
>;

function writeCache<T>(
  job: WriteJob,
  write: (db: DatabaseSync) => T,
): T | null {
  const canWrite = () =>
    Date.now() < job.deadlineAt &&
    Atomics.load(job.generationState, 0) === job.generation;
  if (!canWrite()) return null;

  const db = new DatabaseSync(job.dbPath);
  try {
    configureWriter(db, job.walLimit);

    // One writer at a time. Recheck under the SQLite lock before any writes,
    // and before commit. Closing an uncommitted connection rolls it back.
    db.exec("BEGIN IMMEDIATE");
    if (!canWrite()) return null;
    upgradeFreshnessColumns(db);
    const receipt = write(db);
    if (!canWrite()) return null;
    db.exec("COMMIT");
    // Invalidation can occur during the native commit. The durable rows are
    // stamped with the observed source signature. Never publish an invalidated
    // receipt to memory; the next read rechecks the signature on disk.
    return Atomics.load(job.generationState, 0) === job.generation
      ? receipt
      : null;
  } finally {
    db.close();
  }
}

function configureWriter(
  db: DatabaseSync,
  walLimit: number,
  busyTimeoutMs = 5000,
): void {
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA synchronous = NORMAL;`);
  if (walLimit > 0)
    db.exec(`PRAGMA journal_size_limit = ${Math.floor(walLimit)};`);
}

// Derived databases from earlier releases retain their tables. Upgrade under
// the worker's writer lock; the new source signatures force a one-time refill.
function upgradeFreshnessColumns(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('semantic_vectors') WHERE name = 'encoded_at'").get()) {
    db.exec("ALTER TABLE semantic_vectors ADD COLUMN read_hash TEXT; ALTER TABLE semantic_vectors ADD COLUMN encoded_at INTEGER");
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('semantic_vectors') WHERE name = 'vector_file'").get()) {
    db.exec("ALTER TABLE semantic_vectors ADD COLUMN vector_file TEXT; ALTER TABLE semantic_vectors ADD COLUMN model_fingerprint TEXT");
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('semantic_sections') WHERE name = 'encoded_at'").get())
    db.exec("ALTER TABLE semantic_sections ADD COLUMN encoded_at INTEGER");
}

const legacyTables = {
  semantic_manifest:
    "singleton, smart_env_dir, source_signature, source_file_count, vector_count, dominant_model, dominant_dim, refreshed_at",
  semantic_vectors:
    "note_path, title, tags_json, model, dim, vec_json, source_id, updated_at",
  semantic_section_manifest:
    "singleton, smart_env_dir, source_signature, model, fingerprint, dim, section_count, refreshed_at",
  semantic_sections:
    "ord, note_path, block_key, line_start, line_end, file_index, read_hash",
  semantic_section_tags: "note_path, tags_json",
} as const;

type LegacyTable = keyof typeof legacyTables;

function copyLegacyTable(
  source: DatabaseSync,
  target: DatabaseSync,
  table: LegacyTable,
  deadlineAt: number,
): boolean {
  if (Date.now() >= deadlineAt) return false;
  let columns: string = legacyTables[table];
  if ((table === "semantic_vectors" || table === "semantic_sections") &&
      source.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'encoded_at'").get(table)) {
    columns += table === "semantic_vectors" ? ", read_hash, encoded_at" : ", encoded_at";
  }
  if (table === "semantic_vectors" &&
      source.prepare("SELECT 1 FROM pragma_table_info('semantic_vectors') WHERE name = 'vector_file'").get()) {
    columns += ", vector_file, model_fingerprint";
  }
  const placeholders = columns
    .split(", ")
    .map(() => "?")
    .join(", ");
  const insert = target.prepare(
    `INSERT INTO ${table} (${columns}) VALUES (${placeholders})`,
  );
  target.exec(`DELETE FROM ${table}`);
  for (const row of rowsOf<Record<string, SQLInputValue>>(
    source.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`),
  )) {
    if (Date.now() >= deadlineAt) return false;
    insert.run(...(Object.values(row) as SQLInputValue[]));
  }
  return true;
}

function importFromWal(
  source: DatabaseSync,
  target: DatabaseSync,
  smartEnvDir: string,
  deadlineAt: number,
): boolean {
  source.exec("BEGIN");
  const tableNames = new Set(
    source
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  const has = (tables: readonly LegacyTable[]) =>
    tables.every((table) => tableNames.has(table));

  const noteTables = ["semantic_vectors", "semantic_manifest"] as const;
  if (!readSemanticManifest(target) && has(noteTables)) {
    const manifest = readSemanticManifest(source);
    if (
      manifest?.smart_env_dir === smartEnvDir &&
      source.prepare("SELECT COUNT(*) AS count FROM semantic_vectors").get()!
        .count === manifest.vector_count
    ) {
      for (const table of noteTables)
        if (!copyLegacyTable(source, target, table, deadlineAt)) return false;
    }
  }
  const sectionTables = [
    "semantic_sections",
    "semantic_section_tags",
    "semantic_section_manifest",
  ] as const;
  if (!readSectionManifest(target) && has(sectionTables)) {
    const manifest = readSectionManifest(source);
    if (
      manifest?.smart_env_dir === smartEnvDir &&
      source.prepare("SELECT COUNT(*) AS count FROM semantic_sections").get()!
        .count === manifest.section_count
    ) {
      for (const table of sectionTables)
        if (!copyLegacyTable(source, target, table, deadlineAt)) return false;
    }
  }
  return true;
}

export function migrateLegacySemanticCache(
  job: Extract<SemanticWorkerJob, { kind: "migrateCache" }>,
): boolean {
  const target = new DatabaseSync(job.dbPath);
  try {
    // Use the dedicated writer lock to elect one importer across processes.
    // Wait inside the worker, then check whether the other importer finished.
    configureWriter(target, job.walLimit, Math.max(0, job.deadlineAt - Date.now()));
    target.exec("BEGIN IMMEDIATE");
    if (Number(target.prepare("PRAGMA user_version").get()?.user_version) >= 1)
      return true;
    if (Date.now() >= job.deadlineAt) return false;
    upgradeFreshnessColumns(target);
    if (existsSync(job.legacyDbPath)) {
      const source = new DatabaseSync(job.legacyDbPath, { readOnly: true });
      try {
        source.exec("PRAGMA busy_timeout = 500;");
        // A rollback-journal reader could stall a shared-cache writer. Leave
        // such legacy data alone and let queries refill the derived cache.
        if (
          source.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal" &&
          !importFromWal(source, target, job.smartEnvDir, job.deadlineAt)
        ) {
          return false;
        }
      } finally {
        source.close();
      }
    }
    if (Date.now() >= job.deadlineAt) return false;
    target.exec("PRAGMA user_version = 1; COMMIT;");
    return true;
  } finally {
    target.close();
  }
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function encodeCachedVector(vec: PackedVector["vec"]): string {
  let bytes: Buffer;
  if (LITTLE_ENDIAN) {
    const doubles = vec instanceof Float64Array ? vec : new Float64Array(vec);
    bytes = Buffer.from(doubles.buffer, doubles.byteOffset, doubles.byteLength);
  } else {
    bytes = Buffer.allocUnsafe(vec.length * 8);
    for (let i = 0; i < vec.length; i++) bytes.writeDoubleLE(vec[i]!, i * 8);
  }
  return JSON.stringify({
    encoding: VECTOR_CACHE_ENCODING,
    length: vec.length,
    data: bytes.toString("base64"),
  });
}

export function persistNoteCache(
  job: Extract<WriteJob, { kind: "persistNotes" }>,
): NoteCacheReceipt | null {
  const { items } = job;
  const dominantModel = pickDominantModel(items);
  const dominantDim = pickDominantDimension(items);
  return writeCache(job, (db) => {
    const refreshedAt = Date.now();
    db.prepare("DELETE FROM semantic_vectors").run();
    const insertStmt = db.prepare(`
        INSERT INTO semantic_vectors (
          note_path, title, tags_json, model, dim, vec_json, source_id, updated_at, read_hash, encoded_at, vector_file, model_fingerprint
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

    for (const item of items) {
      insertStmt.run(
        item.notePath,
        item.title ?? null,
        item.tags ? JSON.stringify(item.tags) : null,
        item.model ?? null,
        item.vec.length,
        encodeCachedVector(item.vec),
        item.id,
        refreshedAt,
        item.readHash ?? null,
        item.encodedAt ?? null,
        item.vectorFile ?? null,
        item.modelFingerprint ?? null,
      );
    }

    db.prepare(
      `
        INSERT INTO semantic_manifest (
          singleton, smart_env_dir, source_signature, source_file_count, vector_count, dominant_model, dominant_dim, refreshed_at
        )
        VALUES (1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          smart_env_dir = excluded.smart_env_dir,
          source_signature = excluded.source_signature,
          source_file_count = excluded.source_file_count,
          vector_count = excluded.vector_count,
          dominant_model = excluded.dominant_model,
          dominant_dim = excluded.dominant_dim,
          refreshed_at = excluded.refreshed_at
      `,
    ).run(
      job.smartEnvDir,
      job.signature,
      job.fileCount,
      items.length,
      dominantModel ?? null,
      dominantDim ?? null,
      refreshedAt,
    );

    return {
      sourceSignature: job.signature,
      sourceFileCount: job.fileCount,
      vectorCount: items.length,
      dominantModel,
      dominantDim,
      refreshedAt,
    };
  });
}

export function persistSectionCache(
  job: Extract<WriteJob, { kind: "persistSections" }>,
): number | null {
  const { signature, model, fingerprint, dimensions, refs, tagsByNote } = job;
  return writeCache(job, (db) => {
    const refreshedAt = Date.now();
    db.prepare("DELETE FROM semantic_sections").run();
    db.prepare("DELETE FROM semantic_section_tags").run();
    const insertSection = db.prepare(`
        INSERT INTO semantic_sections (ord, note_path, block_key, line_start, line_end, file_index, read_hash, encoded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
    refs.forEach((ref, index) =>
      insertSection.run(
        index,
        ref.notePath,
        ref.blockKey,
        ref.lineStart,
        ref.lineEnd,
        ref.fileIndex,
        ref.readHash,
        ref.encodedAt ?? null,
      ),
    );
    const insertTags = db.prepare(
      "INSERT INTO semantic_section_tags (note_path, tags_json) VALUES (?, ?)",
    );
    for (const [notePath, tags] of tagsByNote)
      insertTags.run(notePath, JSON.stringify(tags));
    db.prepare(
      `
        INSERT INTO semantic_section_manifest (
          singleton, smart_env_dir, source_signature, model, fingerprint, dim, section_count, refreshed_at
        )
        VALUES (1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          smart_env_dir = excluded.smart_env_dir,
          source_signature = excluded.source_signature,
          model = excluded.model,
          fingerprint = excluded.fingerprint,
          dim = excluded.dim,
          section_count = excluded.section_count,
          refreshed_at = excluded.refreshed_at
      `,
    ).run(
      job.smartEnvDir,
      signature,
      model,
      fingerprint,
      dimensions,
      refs.length,
      refreshedAt,
    );
    return refreshedAt;
  });
}

type SemanticSectionManifestRow = {
  smart_env_dir: string;
  source_signature: string;
  model: string;
  fingerprint: string;
  dim: number;
  section_count: number;
  refreshed_at: number;
};

export function readSectionManifest(
  db: DatabaseSync,
): SemanticSectionManifestRow | null {
  const row = db
    .prepare(
      `SELECT smart_env_dir, source_signature, model, fingerprint, dim, section_count, refreshed_at
         FROM semantic_section_manifest WHERE singleton = 1`,
    )
    .get() as SemanticSectionManifestRow | undefined;
  return row ?? null;
}

function readSectionRefs(
  job: Extract<SemanticWorkerJob, { kind: "sectionCache" }>,
) {
  const db = new DatabaseSync(job.dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN;");
    const manifest = readSectionManifest(db);
    if (
      manifest?.smart_env_dir !== job.smartEnvDir ||
      manifest.source_signature !== job.signature
    )
      return null;
    const refs = (
      db
        .prepare(
          `SELECT note_path, block_key, line_start, line_end, file_index, read_hash, encoded_at
             FROM semantic_sections ORDER BY ord ASC`,
        )
        .all() as Array<{
        note_path: string;
        block_key: string;
        line_start: number;
        line_end: number;
        file_index: number;
        read_hash: string;
        encoded_at: number | null;
      }>
    ).map(
      (row): SmartBlockRef => ({
        notePath: row.note_path,
        blockKey: row.block_key,
        lineStart: row.line_start,
        lineEnd: row.line_end,
        fileIndex: row.file_index,
        readHash: row.read_hash,
        encodedAt: row.encoded_at ?? undefined,
      }),
    );
    if (refs.length !== manifest.section_count)
      throw new Error("Section cache row count mismatch");
    const tagsByNote = new Map<string, string[]>();
    for (const row of db
      .prepare("SELECT note_path, tags_json FROM semantic_section_tags")
      .all() as Array<{ note_path: string; tags_json: string }>)
      tagsByNote.set(row.note_path, JSON.parse(row.tags_json) as string[]);
    return { manifest, refs, tagsByNote };
  } finally {
    db.close();
  }
}

export async function loadCachedSections(
  job: Extract<SemanticWorkerJob, { kind: "sectionCache" }>,
): Promise<SemanticSectionSnapshot | null> {
  const cached = readSectionRefs(job);
  if (!cached) return null;
  const { manifest, refs, tagsByNote } = cached;
  const rows = refs.length
    ? await readSmartBlockVectors(
        smartBlockVectorFile(job.smartEnvDir, manifest.fingerprint),
        refs,
        manifest.dim,
      )
    : { refs, vectors: new Float32Array(0), norms: new Float32Array(0) };
  if (rows.refs.length !== refs.length)
    throw new Error("Section vectors no longer match the cache");
  return {
    sourceSignature: manifest.source_signature,
    model: manifest.model,
    fingerprint: manifest.fingerprint,
    dimensions: manifest.dim,
    refreshedAt: manifest.refreshed_at,
    tagsByNote,
    ...rows,
  };
}
