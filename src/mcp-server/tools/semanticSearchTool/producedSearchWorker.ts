import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { parentPort, type MessagePort } from "node:worker_threads";
import { createBitNetQueryEncoder } from "../../../adapters/embed/bitnet.js";
import { SemanticQueryEncoderError, verifyExternalSemanticQueryEncoder } from "../../../services/externalSemanticQueryEncoder.js";
import { HeadlessVaultReader } from "../../../services/headlessVaultFilesystem.js";
import type { ProducedSemanticSnapshot } from "../../../services/producedSemanticSnapshot.js";
import { SemanticGenerationAcquisition } from "../../../services/semanticGenerationAcquisition.js";
import { SemanticGenerationError } from "../../../services/semanticGenerationError.js";
import { smartTextHash } from "../../../services/smartEnvV3.js";
import { parseVaultExcludePatterns } from "../../../services/vaultExclusions.js";
import { IndexedFiles } from "./freshness.js";
import { collectRanked, headingPath, matchesFilters } from "./ranking.js";
import type { InType, OutType } from "./registration.js";

const store = new SemanticGenerationAcquisition();
const reader = new HeadlessVaultReader(process.env.OBSIDIAN_VAULT ?? "",
  parseVaultExcludePatterns(process.env.OBSIDIAN_VAULT_EXCLUDE_PATTERNS));
const files = new IndexedFiles(reader);
type Freshness = Extract<OutType["indexFreshness"], { freshness: "generation" }>;
type Observation = Pick<Freshness, "replicaObservedAt" | "pendingChanges">;

async function observeReplica(directory: string, snapshot: ProducedSemanticSnapshot): Promise<Observation> {
  const builtAt = { replicaObservedAt: snapshot.manifest.builtAt };
  const receipt = path.resolve(directory, "../..", "SERVICE.json");
  try {
    const info = await lstat(receipt);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error("Invalid inventory receipt");
    const handle = await open(receipt, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    let status;
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.nlink !== 1)
        throw new Error("Inventory receipt changed before opening");
      const buffer = Buffer.alloc(4097);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead >= buffer.length) throw new Error("Invalid inventory receipt length");
      status = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally {
      await handle.close();
    }
    // A one-shot publication or a pointer rotation can leave an older receipt.
    if (status?.version === 1 && status.generation !== snapshot.id) return builtAt;
    const { observedAt, validUntil, pendingChanges } = status;
    const now = Date.now();
    if (status.version !== 1 || ![observedAt, validUntil, pendingChanges].every(Number.isSafeInteger) ||
        observedAt <= 0 || observedAt > now || validUntil < observedAt || pendingChanges < 0)
      throw new Error("Invalid inventory observation");
    if (validUntil <= now)
      throw new SemanticGenerationError("semantic_observation_expired", "The replica observation has expired");
    return { replicaObservedAt: new Date(observedAt).toISOString(), pendingChanges };
  } catch (error) {
    if (error instanceof SemanticGenerationError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return builtAt;
    throw new SemanticGenerationError("semantic_publication_invalid", "The replica observation could not be verified");
  }
}

function cosine(query: readonly number[], vector: Float32Array, queryNorm: number) {
  let dot = 0;
  let squares = 0;
  for (let i = 0; i < vector.length; i++) {
    dot += query[i] * vector[i];
    squares += vector[i] * vector[i];
  }
  return dot / (queryNorm * Math.sqrt(squares));
}

async function rank(snapshot: ProducedSemanticSnapshot, input: InType, query: number[]) {
  const queryNorm = Math.sqrt(query.reduce((sum, value) => sum + value * value, 0));
  const policyNotes = snapshot.notes.filter(note => reader.isPolicyAllowedNotePath(note.notePath));
  const allowed = new Set(policyNotes.map(note => note.notePath));
  const policySections = snapshot.blocks.filter(block => allowed.has(block.notePath));
  const eligible = new Set(policyNotes.filter(note => matchesFilters(input, note.notePath, note.tags))
    .map(note => note.notePath));
  const notes = input.granularity === "sections" ? [] : policyNotes
    .filter(note => eligible.has(note.notePath))
    .map(item => ({ item, score: cosine(query, snapshot.noteVector(item.row), queryNorm) }));
  const sections = input.granularity === "notes" ? [] : policySections
    .filter(block => eligible.has(block.notePath))
    .map(item => ({ item, score: cosine(query, snapshot.sectionVector(item.row), queryNorm) }));

  const checked = new Map<string, Promise<string[] | undefined>>();
  async function currentLines(notePath: string) {
    const observation = await reader.observeReadableNotePath(notePath);
    if (!observation) return undefined;
    const { verified, text } = await files.read(notePath, {
      needText: true, needHash: false, withSnippets: false,
    }, observation);
    if (!verified || text === undefined ||
        createHash("sha256").update(text).digest("hex") !== snapshot.sourceProofs[notePath].sha256) return undefined;
    return text.split("\n");
  }

  type Hit = OutType["results"][number];
  const hits = new Map<object, Hit>();
  const { merged, excludedResults } = await collectRanked(notes, sections, input.top_k, async candidate => {
    const { notePath } = candidate.item;
    let check = checked.get(notePath);
    if (!check) {
      check = currentLines(notePath);
      checked.set(notePath, check);
    }
    const lines = await check;
    if (!lines) return false;
    const common = {
      path: notePath, score: candidate.score, title: path.basename(notePath, path.extname(notePath)),
      vector_at: null, change_method: "sha256" as const,
    };
    const proof = snapshot.sourceProofs[notePath];
    // The generation seals replica bytes. For an imported vector, matching
    // those bytes cannot establish the exact text that Desktop encoded.
    const noteChanged = proof.note.provenance ? null : false;
    if (candidate.kind === "section") {
      const { blockKey, lineStart, lineEnd, readHash } = candidate.item;
      const sectionLines = lines.slice(lineStart - 1, lineEnd);
      if (lineEnd > lines.length || smartTextHash(sectionLines.join("\n")) !== readHash) return false;
      const provenance = proof.blocks[blockKey].provenance;
      hits.set(candidate.item, { ...common, kind: "section", block_key: blockKey, headings: headingPath(blockKey),
        lines: [lineStart, lineEnd], lines_verified: true, changed_since_vector: provenance ? null : false,
        note_vector_at: null, note_changed_since_vector: noteChanged, note_change_method: "sha256",
        vector_provenance: provenance ?? "sha256",
        snippet: input.with_snippets ? sectionLines.map(line => line.replace(/\r$/u, "")).join("\n").slice(0, 1200) : undefined });
    } else {
      hits.set(candidate.item, { ...common, ...(input.granularity === "both" && { kind: "note" as const }),
        changed_since_vector: noteChanged, vector_provenance: proof.note.provenance ?? "sha256",
        snippet: input.with_snippets ? lines.join("\n").slice(0, 300) : undefined });
    }
    return true;
  });
  return {
    withheld: snapshot.notes.length - policyNotes.length +
      snapshot.blocks.length - policySections.length + excludedResults,
    vector_count: policyNotes.length, filtered_count: eligible.size,
    ...(input.granularity !== "notes" && { section_count: policySections.length, section_filtered_count: sections.length }),
    results: merged.map(candidate => hits.get(candidate.item)!),
  };
}

async function search(input?: InType) {
  const start = Date.now();
  const { result, checkedAt, ageSeconds } = await store.withSnapshot(async (snapshot, generation) => {
    if (!await reader.isAvailable())
      throw new SemanticGenerationError("semantic_vault_unavailable", "The vault is unavailable");
    const { model, encoderProfile, coverage, builtAt } = snapshot.manifest;
    const embed = await verifyExternalSemanticQueryEncoder(encoderProfile, createBitNetQueryEncoder(
      process.env.SMART_ENV_QUERY_ENDPOINT ?? "", model.model_key, { revision: process.env.SMART_ENV_QUERY_REVISION },
    ));
    await observeReplica(generation.directory, snapshot);
    if (!input) return { vectorCount: coverage.indexedNotes, embedderReady: false, queryUnverified: true };
    if (input.granularity === "sections" && snapshot.blocks.length === 0)
      throw new SemanticGenerationError("semantic_sections_unavailable", "The generation has no section vectors");
    const embeddingStart = Date.now();
    const vector = await embed(input.query.trim());
    const queryEmbeddingMs = Date.now() - embeddingStart;
    const { withheld, ...ranked } = await rank(snapshot, input, vector);
    // Refresh the observation after encoding, since it can expire in flight.
    const replica = await observeReplica(generation.directory, snapshot);
    return {
      withheld,
      freshness: {
        freshness: "generation" as const, generationId: snapshot.id, publishedAt: builtAt,
        encoderProfile: encoderProfile!, coverage, ...replica,
        status: (replica.pendingChanges || coverage.indexedNotes < coverage.candidateNotes)
          ? "partial" as const : "ready" as const,
      },
      model: model.model_key, dim: model.dimensions,
      query_provider: "bitnet", query_model: model.model_key, query_dim: vector.length,
      ...ranked,
      timings_ms: { total: Date.now() - start, query_embedding: queryEmbeddingMs },
    };
  }, { requireFresh: true });
  if ("freshness" in result) {
    const { freshness, withheld, ...response } = result;
    return { result: { ...response, indexFreshness: { ...freshness, checkedAt, ageSeconds } } satisfies OutType, withheld };
  }
  return { result };
}

parentPort!.on("message", async ({ input, port }: { input?: InType; port: MessagePort }) => {
  try {
    port.postMessage(await search(input));
  } catch (error) {
    const typed = error instanceof SemanticGenerationError || error instanceof SemanticQueryEncoderError;
    port.postMessage({ reasonCode: typed ? error.reasonCode : "semantic_publication_unavailable",
      retryable: typed ? error.retryable : true });
  } finally {
    port.close();
  }
});
