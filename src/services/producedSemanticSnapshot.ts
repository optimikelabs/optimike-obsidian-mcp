import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { endianness } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v3";
import { readPinnedManifest, type ExternalSemanticGeneration } from "./externalSemanticGeneration.js";
import { sourceLine } from "./producedSemanticSource.js";

const count = z.number().int().safe().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const part = z.object({
  row: count, readHash: z.string().regex(/^[a-z0-9]+$/u), inputSha256: sha,
  provenance: z.literal("sc-hash32").optional(),
});
const block = part.extend({ lines: z.tuple([count.positive(), count.positive()]) });
const source = z.object({
  sha256: sha, tags: z.array(z.string()), note: part, blocks: z.record(block),
});
const format = z.object({
  version: z.literal(1), lockHash: sha,
  model: z.record(z.unknown()), identity: z.record(z.unknown()), chunking: z.record(z.unknown()),
  inventoryHashes: z.record(sha), inventoryStamps: z.record(z.string()),
  stats: z.object({ notes: count, sections: count, encoded: count, reused: count, imported: count.optional() }),
  artifacts: z.record(z.object({ size: count, sha256: sha })), sources: z.record(source),
}).passthrough();
type Artifact = z.infer<typeof format>["artifacts"][string];

function requireValid(value: unknown, detail: string): asserts value {
  if (!value) throw new Error("Invalid semantic generation " + detail);
}

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;

function freeze<T>(value: T): Immutable<T> {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as Immutable<T>;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// Authenticate exactly the bytes consumed. A vector buffer is allocated once, with
// its length already checked against both the file and the per-generation budget.
async function readArtifact(file: string, seal: Artifact, consume?: (chunk: Buffer, offset: number) => void) {
  const hash = createHash("sha256");
  let offset = 0;
  for await (const chunk of createReadStream(file)) {
    requireValid(offset + chunk.length <= seal.size, "artifact length");
    hash.update(chunk);
    consume?.(chunk, offset);
    offset += chunk.length;
  }
  requireValid(offset === seal.size && hash.digest("hex") === seal.sha256, "artifact checksum or length");
}

async function vectorRows(file: string, seal: Artifact, dimensions: number) {
  const vectors = new Float32Array(seal.size / 4);
  const bytes = Buffer.from(vectors.buffer);
  await readArtifact(file, seal, (chunk, offset) => chunk.copy(bytes, offset));
  if (endianness() === "BE") bytes.swap32();
  for (let start = 0; start < vectors.length; start += dimensions) {
    let squares = 0;
    for (let i = start; i < start + dimensions; i++) squares += vectors[i] * vectors[i];
    requireValid(Number.isFinite(squares) && Math.abs(Math.sqrt(squares) - 1) <= 1e-5, "vector L2 norm");
  }
  // Typed arrays cannot be frozen. Keep the backing store private. A consumer
  // can retain or mutate its row without changing another search's snapshot.
  return (row: number): Float32Array => {
    if (!Number.isSafeInteger(row) || row < 0 || row >= vectors.length / dimensions)
      throw new RangeError("Invalid semantic vector row");
    return vectors.slice(row * dimensions, (row + 1) * dimensions);
  };
}

function indexProofs(proofs: z.infer<typeof format>["sources"], fingerprint: string, records: Hash) {
  const notes = [];
  const blocks = [];
  for (const [notePath, proof] of Object.entries(proofs)) {
    requireValid(/\.md$/iu.test(notePath) && !/[:\\\x00-\x1f]/u.test(notePath) &&
      notePath.split("/").every(segment => segment && segment !== "." && segment !== ".."), "note path");
    requireValid(proof.note.row === notes.length, "note proof row");
    notes.push({ notePath, row: proof.note.row, tags: proof.tags, readHash: proof.note.readHash });
    for (const [blockKey, item] of Object.entries(proof.blocks)) {
      const [lineStart, lineEnd] = item.lines;
      requireValid(blockKey && !/^#+---frontmatter---/u.test(blockKey), "section key");
      requireValid(item.row === blocks.length && lineEnd >= lineStart, "section proof row or range");
      blocks.push({ notePath, blockKey, row: item.row, lineStart, lineEnd, readHash: item.readHash });
    }
    records.update(sourceLine(notePath, proof, fingerprint));
  }
  return { notes, blocks };
}

/** Cold path for the standalone producer's sealed format. Runs in the search worker. */
export async function readProducedSemanticSnapshot(generation: ExternalSemanticGeneration) {
  const { directory, manifest: summary, sourceFiles } = generation;
  const { fingerprint, model, vectors } = summary;
  const manifest = format.parse(await readPinnedManifest(generation));
  requireValid(isDeepStrictEqual(manifest.model, model), "model record");
  requireValid(digest(JSON.stringify({ model: manifest.model, identity: manifest.identity, chunking: manifest.chunking }))
    === manifest.lockHash, "encoding profile hash");
  const { stats, artifacts } = manifest;
  requireValid(stats.notes === vectors.notes.count && stats.sections === vectors.sections.count &&
    stats.encoded + stats.reused + (stats.imported ?? 0) === stats.notes + stats.sections, "statistics");

  const settings = "smart_env.json";
  const registry = "embedding_models/embedding_models.ajson";
  const noteFile = "smart_sources/" + fingerprint;
  const blockFile = "smart_blocks/" + fingerprint;
  const files = [settings, registry, ...sourceFiles, noteFile, blockFile];
  requireValid(Object.keys(artifacts).length === files.length && files.every(file => Object.hasOwn(artifacts, file)),
    "artifact inventory");
  const activeKey = manifest.model.provider_key + "#producer";
  const activeSettings = JSON.stringify({ embedding_models: { default_model_key: activeKey } }) + "\n";
  const activeRegistry = JSON.stringify("embedding_models:" + activeKey) + ": " + JSON.stringify(manifest.model) + ",\n";
  requireValid(artifacts[settings].sha256 === digest(activeSettings) &&
    artifacts[registry].sha256 === digest(activeRegistry), "active model registry");
  await readArtifact(path.join(directory, settings), artifacts[settings]);
  await readArtifact(path.join(directory, registry), artifacts[registry]);

  // A new note deferred by the producer can lack a stamp, but stamped
  // candidates cannot exceed the declared denominator.
  requireValid(Object.keys(manifest.inventoryStamps).length <= summary.coverage.candidateNotes, "candidate inventory");
  for (const [file, proof] of Object.entries(manifest.sources)) {
    requireValid(manifest.inventoryHashes[file] === proof.sha256, "source inventory hash");
    requireValid(Object.hasOwn(manifest.inventoryStamps, file), "source inventory stamp");
  }
  const expectedRecords = createHash("sha256");
  const { notes, blocks } = indexProofs(manifest.sources, fingerprint, expectedRecords);
  requireValid(notes.length === stats.notes && blocks.length === stats.sections, "source proof counts");
  const records = createHash("sha256");
  for (const file of sourceFiles) {
    let lastByte: number | undefined;
    await readArtifact(path.join(directory, file), artifacts[file], chunk => {
      records.update(chunk);
      lastByte = chunk.at(-1);
    });
    requireValid(lastByte === undefined || lastByte === 10, "unterminated source shard");
  }
  // The canonical records bind each proof to its actual file_i, read_hash,
  // tags and line range, including the absence of undeclared records.
  requireValid(records.digest("hex") === expectedRecords.digest("hex"), "source records");

  for (const [file, declared] of [[noteFile, vectors.notes], [blockFile, vectors.sections]] as const) {
    requireValid(artifacts[file].sha256 === declared.sha256 &&
      artifacts[file].size === declared.count * model.dimensions * 4, "vector seal");
  }
  const noteVector = await vectorRows(path.join(directory, noteFile), artifacts[noteFile], model.dimensions);
  const sectionVector = await vectorRows(path.join(directory, blockFile), artifacts[blockFile], model.dimensions);

  return Object.freeze({
    id: generation.id, cacheKey: generation.cacheKey,
    manifest: freeze({ ...manifest, ...summary }), registry: freeze({ activeKey, model }),
    sourceProofs: freeze(manifest.sources), notes: freeze(notes), blocks: freeze(blocks),
    noteVector, sectionVector,
  });
}

export type ProducedSemanticSnapshot = Awaited<ReturnType<typeof readProducedSemanticSnapshot>>;
