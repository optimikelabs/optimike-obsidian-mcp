/**
 * Semantic search (Smart Connections) — Implémentation réelle
 * - Lit les embeddings dans `.smart-env`
 * - Encode la requête via un embedder configurable (auto: s'aligne sur le modèle du vault)
 * - Classement cosinus, filtres dossier/tag, snippets optionnels
 * - Expose the single canonical `smart_semantic_search` tool
 * Schéma JSON "Codex-friendly" (pas d'integer ni d'unions).
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import path from "path";
import { HeadlessVaultReader } from "../../../services/headlessVaultReader.js";
import type { VaultFileObservation } from "../../../services/headlessVaultFilesystem.js";
import { normalizeVaultPathIdentity } from "../../../services/vaultPathIdentity.js";
import { logger } from "../../../utils/internal/logger.js";
import { requestContextService } from "../../../utils/internal/requestContext.js";
import { type SmartVec } from "../../../services/smartEnv.js";
import {
  getSemanticCacheService,
  type SemanticSectionSnapshot,
} from "../../../services/semanticCache.js";
import {
  detectSmartEnvQueryProvider,
  readSmartEnvV3Model,
  smartModelFingerprint,
  smartTextHash,
  type SmartBlockRef,
} from "../../../services/smartEnvV3.js";
import {
  buildQueryCompatibilityContext,
  evaluateVectorCompatibility,
  probeEncoderHealth,
  publicVectorFile,
  verifyCanaryCompatibility,
  type CompatibilityBasis,
  type IncompatibleReason,
  type StoreModelMeta,
} from "./compatibility.js";
import { getQueryEmbedder } from "../../../adapters/embed/index.js";
import {
  detectOllamaBaseUrlFromSmartEnv,
  recordSemanticSearch,
  validQueryVector,
} from "../../../services/semanticSearchHealth.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";

/**
 * No store or no vector to search. Without SMART_ENV_DIR, retrying cannot
 * succeed; an empty store can still receive vectors, through Sync for example.
 */
function semanticIndexMissing(message: string, configured = true): McpError {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, message, {
    reasonCode: "semantic_index_unavailable",
    ...(!configured && { retryable: false }),
  });
}

async function semanticStage<T>(
  reasonCode: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch {
    throw new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      "Semantic search could not complete.",
      { reasonCode },
    );
  }
}
import { contentChange, inspectIndex, isoTime, noteChange } from "./freshness.js";
import type { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import { READ_ONLY_OPEN_WORLD_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import { mcpSchema } from "../../mcpSchema.js";

const In = z.object({
  query: z.string().min(2, "query too short"),
  top_k: z.number().min(1).max(100).default(20),
  folders: z
    .array(z.string())
    .optional()
    .describe(
      "Vault-relative folder prefixes; matches whole path segments (e.g. 'Projects' covers 'Projects/a.md', not 'ProjectsOld/a.md').",
    ),
  tags: z.array(z.string()).optional(),
  with_snippets: z.boolean().default(true),
  granularity: z
    .enum(["notes", "sections", "both"])
    .default("notes")
    .describe(
      "notes: whole notes (default). sections: the heading sections and paragraphs that match, with heading path and line range [start, end] (1-based, inclusive) in the note. both: notes and sections ranked together.",
    ),
});

const SECTION_SNIPPET_MAX_CHARS = 1200;

const changeMethod = z.enum([
  "read_hash",
  "read_hash_match_mtime_newer",
  "mtime_gt_vector_at_plus_1s",
  "missing",
  "unavailable",
]);
// A matching Smart Connections read hash is the strongest freshness signal
// available, but no receipt ties the stored vector to that text: the label
// carries both the basis and the reserve, never a bare "fresh".
const HASH_MATCH = "read_hash_match_unverified" as const;
const vectorFreshness = z.enum([HASH_MATCH, "stale", "unknown"]);
const vectorCompatibility = z.enum(["compatible", "incompatible", "unknown"]);
const compatibilityBasis = z.enum([
  "canary_vector_match",
  "encoder_health_fingerprint",
  "builtin_profile_fingerprint",
  "unverified",
]);
const incompatibleReason = z.enum([
  "dimension_mismatch",
  "provider_mismatch",
  "model_mismatch",
  "max_tokens_mismatch",
  "fingerprint_mismatch",
  "canary_vector_mismatch",
]);
const FRESHNESS_BASIS = "smart_connections_read_hash32_low_byte" as const;

const Out = z.object({
  freshness_basis: z.literal(FRESHNESS_BASIS).optional(),
  query_model_fingerprint: z.string().nullable().optional(),
  compatibility_basis: compatibilityBasis.optional(),
  result_freshness: z.object({ [HASH_MATCH]: z.number(), stale: z.number(), unknown: z.number() }).optional(),
  incompatible_vectors_excluded: z.number().optional(),
  incompatible_exclusion_reasons: z.array(incompatibleReason).optional(),
  compatibility_warning: z.string().optional(),
  freshness_warning: z.string().optional(),
  indexFreshness: z.union([
    z.object({ freshness: z.literal("not_queried") }),
    z.object({
      freshness: z.literal("approximate"),
      model: z.string().nullable(),
      latestVectorAt: z.string().nullable(),
      storeModifiedAt: z.string().nullable(),
      indexedNotes: z.number(),
      staleNotes: z.number(),
      staleNotesBasis: z.literal("mtime_lower_bound"),
      missingNotes: z.number(),
      unknownNotes: z.number(),
      countedAt: z.string(),
      method: z.literal("mtime_gt_vector_at_plus_1s"),
    }),
  ]),
  model: z.string().optional(),
  dim: z.number().optional(),
  query_provider: z.string().optional(),
  query_model: z.string().optional(),
  query_dim: z.number().optional(),
  ollama_base_url: z.string().optional(),
  vector_count: z.number().optional(),
  filtered_count: z.number().optional(),
  section_count: z.number().optional(),
  section_filtered_count: z.number().optional(),
  timings_ms: z
    .object({
      total: z.number(),
      semantic_cache: z.number().optional(),
      section_cache: z.number().optional(),
      embedder_setup: z.number().optional(),
      query_embedding: z.number().optional(),
      filter: z.number().optional(),
      ranking: z.number().optional(),
      section_ranking: z.number().optional(),
      identity_check: z.number().optional(),
      index_freshness: z.number().optional(),
      snippets: z.number().optional(),
    })
    .optional(),
  results: z.array(
    z.object({
      // Present only when sections were requested.
      kind: z.enum(["note", "section"]).optional(),
      path: z.string(),
      score: z.number(),
      title: z.string().optional(),
      block_key: z.string().optional(),
      headings: z.array(z.string()).optional(),
      lines: z.tuple([z.number(), z.number()]).optional(),
      lines_verified: z.boolean().optional(),
      snippet: z.string().optional(),
      vector_provenance: z.object({
        store: z.literal("smart_connections"),
        file: z.string().nullable(),
        model_fingerprint: z.string().nullable(),
      }),
      vector_freshness: vectorFreshness,
      vector_compatibility: vectorCompatibility,
      vector_at: z.string().nullable(),
      changed_since_vector: z.boolean().nullable(),
      change_method: changeMethod,
      note_vector_at: z.string().nullable().optional(),
      note_changed_since_vector: z.boolean().nullable().optional(),
      note_change_method: changeMethod.optional(),
      snippet_freshness: z.literal("current_text_changed_since_vector").optional(),
    }),
  ),
});

function freshnessFromChange(change: ReturnType<typeof contentChange>): z.infer<typeof vectorFreshness> {
  if (change.change_method !== "read_hash") return "unknown";
  return change.changed_since_vector === false ? HASH_MATCH :
    change.changed_since_vector === true ? "stale" : "unknown";
}

type InType = z.infer<typeof In>;
type OutType = z.infer<typeof Out>;

const vectorNormCache = new WeakMap<number[], number>();

function getEnv() {
  const env = process.env;
  const SMART_ENV_DIR = env.SMART_ENV_DIR;
  const ENABLE_QUERY_EMBEDDING =
    (env.ENABLE_QUERY_EMBEDDING ?? "true").toLowerCase() === "true";
  const QUERY_EMBEDDER_MODEL_HINT = env.QUERY_EMBEDDER_MODEL_HINT;
  const QUERY_EMBEDDER = env.QUERY_EMBEDDER;
  const QUERY_EMBEDDER_MODEL = env.QUERY_EMBEDDER_MODEL;
  const OLLAMA_BASE_URL = env.OLLAMA_BASE_URL;
  const OPENAI_API_KEY = env.OPENAI_API_KEY;
  const OPENAI_BASE_URL = env.OPENAI_BASE_URL;
  const OPENAI_EMBEDDING_DIMENSIONS = env.OPENAI_EMBEDDING_DIMENSIONS;
  const smartEnvVault =
    SMART_ENV_DIR && /[/\\]\.smart-env(?:[/\\].*)?$/u.test(SMART_ENV_DIR)
      ? SMART_ENV_DIR.replace(/[/\\]\.smart-env(?:[/\\].*)?$/u, "")
      : "";
  const OBSIDIAN_VAULT = env.OBSIDIAN_VAULT?.trim() || smartEnvVault;
  const CACHE_TTL = Number.isFinite(Number(env.SMART_ENV_CACHE_TTL_MS))
    ? Number(env.SMART_ENV_CACHE_TTL_MS)
    : 60000;
  const SMART_ENV_COMPATIBILITY_CANARY =
    (env.SMART_ENV_COMPATIBILITY_CANARY ?? "false").toLowerCase() === "true";
  const SEMANTIC_SEARCH_PREWARM_TEXT =
    env.SEMANTIC_SEARCH_PREWARM_TEXT?.trim() ||
    "optimike semantic search warmup";

  return {
    SMART_ENV_DIR,
    ENABLE_QUERY_EMBEDDING,
    QUERY_EMBEDDER,
    QUERY_EMBEDDER_MODEL,
    QUERY_EMBEDDER_MODEL_HINT,
    OLLAMA_BASE_URL,
    OPENAI_API_KEY,
    OPENAI_BASE_URL,
    OPENAI_EMBEDDING_DIMENSIONS,
    OBSIDIAN_VAULT,
    CACHE_TTL,
    SMART_ENV_COMPATIBILITY_CANARY,
    SEMANTIC_SEARCH_PREWARM_TEXT,
  };
}

function nowMs(): number {
  return Date.now();
}

function elapsedSince(startMs: number): number {
  return nowMs() - startMs;
}

function vectorNorm(vector: number[]): number {
  const cached = vectorNormCache.get(vector);
  if (cached !== undefined) return cached;

  let sum = 0;
  for (const value of vector) {
    sum += value * value;
  }

  const norm = Math.sqrt(sum);
  vectorNormCache.set(vector, norm);
  return norm;
}

function cosineWithCachedNorm(
  queryVector: number[],
  queryNorm: number,
  itemVector: number[],
): number {
  const itemNorm = vectorNorm(itemVector);
  if (!queryNorm || !itemNorm) return 0;

  let dot = 0;
  for (let index = 0; index < queryVector.length; index += 1) {
    dot += queryVector[index] * itemVector[index];
  }

  return dot / (queryNorm * itemNorm);
}

function insertRankedTopK<T>(
  ranked: Array<{ item: T; score: number }>,
  candidate: { item: T; score: number },
  limit: number,
): void {
  if (ranked.length >= limit && candidate.score <= ranked[ranked.length - 1]!.score)
    return;
  const insertAt = ranked.findIndex((entry) => candidate.score > entry.score);
  if (insertAt === -1) {
    if (ranked.length < limit) {
      ranked.push(candidate);
    }
    return;
  }

  ranked.splice(insertAt, 0, candidate);
  if (ranked.length > limit) {
    ranked.pop();
  }
}

function pickDominantDimension(items: SmartVec[]): number {
  const counts = new Map<number, number>();
  for (const item of items) {
    const dim = item.vec?.length ?? 0;
    if (!dim) continue;
    counts.set(dim, (counts.get(dim) ?? 0) + 1);
  }

  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return ranked[0]?.[0] ?? 0;
}

function pickDominantModel(items: SmartVec[]): string | undefined {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item.model) continue;
    counts.set(item.model, (counts.get(item.model) ?? 0) + 1);
  }

  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return ranked[0]?.[0];
}

/**
 * Smart Connections block sub-keys chain headings with `#` (`##A#B`) and mark
 * content blocks under a heading `#{n}`. Best effort: a heading whose text
 * contains `#` is split; `block_key` stays the exact identifier.
 */
function headingPath(blockKey: string): string[] {
  return blockKey
    .split("#")
    .map((segment) => segment.trim())
    .filter((segment) => segment && !/^\{\d+\}$/u.test(segment));
}

// Bounds the search for sections that moved, per request: lines hashed while
// relocating. The search is synchronous; past the budget, lines are unverified.
const SECTION_RELOCATION_MAX_LINES_HASHED = 200_000;

/**
 * Where the embedded text of a section is in the note as it reads now. The
 * block hash covers its lines joined with "\n". A matching span is a candidate
 * for the location of the embedded text. When an edit elsewhere shifted the
 * section, the nearest identical span wins. Undefined means no match; null means the search budget was exhausted.
 */
function locateSection(
  noteLines: readonly string[],
  ref: SmartBlockRef,
  budget: { lines: number },
): [number, number] | null | undefined {
  const span = ref.lineEnd - ref.lineStart + 1;
  const lastStart = noteLines.length - span + 1;
  const matches = (start: number) =>
    start >= 1 &&
    start <= lastStart &&
    smartTextHash(noteLines.slice(start - 1, start - 1 + span).join("\n")) ===
      ref.readHash;
  // The span no longer fits in the note: no position can match.
  if (lastStart < 1) return undefined;
  if (matches(ref.lineStart)) return [ref.lineStart, ref.lineEnd];
  // Search outward from the nearest valid position, so the loop is bounded by
  // the note length even when the indexed line is far past its end.
  const center = Math.min(Math.max(ref.lineStart, 1), lastStart);
  for (let delta = 0; center - delta >= 1 || center + delta <= lastStart; delta++) {
    for (const start of delta === 0 ? [center] : [center - delta, center + delta]) {
      if (start < 1 || start > lastStart || start === ref.lineStart) continue;
      if (budget.lines < span) return null;
      budget.lines -= span;
      if (matches(start)) return [start, start + span - 1];
    }
  }
  return undefined;
}

/** A folder matches whole path segments: "A" covers "A/x.md", not "AB/x.md". */
function inFolder(notePath: string, folder: string): boolean {
  const prefix = normalizeVaultPathIdentity(
    folder.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, ""),
  );
  return !prefix || normalizeVaultPathIdentity(notePath).startsWith(prefix + "/");
}

function matchesFilters(
  input: InType,
  notePath: string,
  tags: readonly string[] | undefined,
): boolean {
  const folderOk =
    !input.folders || input.folders.some((folder) => inFolder(notePath, folder));
  const tagsOk =
    !input.tags || (tags ?? []).some((tag) => input.tags?.includes(tag));
  return folderOk && tagsOk;
}

// Above this many ranks, sorting every score is cheaper than inserting.
const INSERTION_RANK_LIMIT = 256;

/** The best `limit` entries, ties kept in input order. */
function bestRanked<T>(
  scored: Array<{ item: T; score: number }>,
  limit: number,
): Array<{ item: T; score: number }> {
  if (limit > INSERTION_RANK_LIMIT || limit >= scored.length)
    return [...scored].sort((left, right) => right.score - left.score).slice(0, limit);
  const ranked: Array<{ item: T; score: number }> = [];
  for (const candidate of scored) insertRankedTopK(ranked, candidate, limit);
  return ranked;
}

let identityReader: { vault: string; reader: HeadlessVaultReader } | undefined;

/** The direct-read path policy, with the configured MCP exclusions. */
function semanticIdentityReader(vault: string): HeadlessVaultReader {
  if (identityReader?.vault !== vault) {
    identityReader = { vault, reader: new HeadlessVaultReader(vault) };
  }
  return identityReader.reader;
}

function scoreSections(
  sections: SemanticSectionSnapshot,
  input: InType,
  queryVector: number[],
  queryNorm: number,
  isAllowed: (notePath: string) => boolean,
  scoreCompatibleSections: boolean,
): { scored: Array<{ item: number; score: number }>; policyCount: number; filteredCount: number } {
  const { refs, vectors, norms, dimensions, tagsByNote } = sections;
  const query = Float64Array.from(queryVector);
  const scored: Array<{ item: number; score: number }> = [];
  let policyCount = 0;
  let filteredCount = 0;
  let lastPath: string | undefined;
  let lastAllowed = false;
  let lastMatch = false;
  for (let row = 0; row < refs.length; row++) {
    const notePath = refs[row]!.notePath;
    if (notePath !== lastPath) {
      lastPath = notePath;
      lastAllowed = isAllowed(notePath);
      lastMatch = lastAllowed && matchesFilters(input, notePath, tagsByNote.get(notePath));
    }
    if (!lastAllowed) continue;
    policyCount += 1;
    if (!lastMatch) continue;
    filteredCount += 1;
    if (!scoreCompatibleSections) continue;
    const norm = norms[row]!;
    let dot = 0;
    const offset = row * dimensions;
    for (let i = 0; i < dimensions; i++) dot += query[i]! * vectors[offset + i]!;
    const score = queryNorm && norm ? dot / (queryNorm * norm) : 0;
    scored.push({ item: row, score });
  }
  return { scored, policyCount, filteredCount };
}

function makeSuccessResult(payload: OutType) {
  return {
    structuredContent: payload,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError: false,
  };
}

function makeErrorResult(error: unknown, params: unknown) {
  const payload = publicMcpToolErrorPayload(error, {
    operation: "smart_semantic_search",
    toolName: "smart_semantic_search",
    params,
  });
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            ...payload,
            error: {
              ...payload.error,
              details: { ...payload.error.details, indexFreshness: { status: "unavailable" } },
            },
            indexFreshness: { freshness: "unavailable" },
          },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

async function performSearch(input: InType, inventoryRevision?: () => string | undefined): Promise<OutType> {
  const startedAt = nowMs();
  const timings: NonNullable<OutType["timings_ms"]> = {
    total: 0,
  };
  const {
    SMART_ENV_DIR,
    ENABLE_QUERY_EMBEDDING,
    QUERY_EMBEDDER,
    QUERY_EMBEDDER_MODEL,
    QUERY_EMBEDDER_MODEL_HINT,
    OLLAMA_BASE_URL,
    OPENAI_API_KEY,
    OPENAI_BASE_URL,
    OPENAI_EMBEDDING_DIMENSIONS,
    OBSIDIAN_VAULT,
    CACHE_TTL,
    SMART_ENV_COMPATIBILITY_CANARY,
  } = getEnv();

  if (!SMART_ENV_DIR) {
    throw semanticIndexMissing("SMART_ENV_DIR is not set", false);
  }

  if (!ENABLE_QUERY_EMBEDDING) {
    throw new Error("ENABLE_QUERY_EMBEDDING=false");
  }

  const query = input.query.trim();
  if (!query) {
    timings.total = elapsedSince(startedAt);
    return {
      indexFreshness: { freshness: "not_queried" },
      model: undefined,
      dim: undefined,
      query_provider: undefined,
      query_model: undefined,
      query_dim: undefined,
      ollama_base_url: undefined,
      vector_count: 0,
      filtered_count: 0,
      timings_ms: timings,
      results: [],
    };
  }

  const semanticCache = getSemanticCacheService();
  const wantNotes = input.granularity !== "sections";
  let sections: SemanticSectionSnapshot | undefined;
  if (input.granularity !== "notes") {
    // Before the note snapshot: one cold source read can then serve both.
    const sectionCacheStartedAt = nowMs();
    sections = await semanticStage("semantic_index_unavailable", () =>
      semanticCache.getSectionSnapshot(),
    );
    timings.section_cache = elapsedSince(sectionCacheStartedAt);
  }
  const semanticCacheStartedAt = nowMs();
  const snapshot = await semanticStage("semantic_index_unavailable", () =>
    semanticCache.getSnapshot(),
  );
  timings.semantic_cache = elapsedSince(semanticCacheStartedAt);
  const items = snapshot.items;
  if (!items.length) {
    throw semanticIndexMissing("No embeddings found in the Smart Connections store");
  }

  const dimension = snapshot.dominantDim ?? pickDominantDimension(items);
  if (!dimension) {
    throw semanticIndexMissing("Embeddings are missing vector data");
  }

  const itemsWithDim = items.filter((item) => item.vec?.length === dimension);
  // A note not encoded yet (empty vector) is neither compatible nor incompatible:
  // it has no vector to judge, as before provenance reporting.
  const itemsOtherDim = items.filter((item) => {
    const length = item.vec?.length ?? 0;
    return length > 0 && length !== dimension;
  });
  const model = snapshot.dominantModel ?? pickDominantModel(itemsWithDim);

  // Refuse before embedding the query: sections need block vectors of the
  // very model the query embedder will match.
  if (
    sections &&
    (!sections.refs.length ||
      sections.dimensions !== dimension ||
      sections.model !== model)
  ) {
    throw new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      "No section vectors of the active Smart Connections model are available; search with granularity notes.",
      { reasonCode: "semantic_sections_unavailable" },
    );
  }

  // Every result must be a note the vault read policy serves: without the
  // vault, no indexed path can be checked.
  const identities = OBSIDIAN_VAULT ? semanticIdentityReader(OBSIDIAN_VAULT) : undefined;
  if (!identities || !(await identities.isAvailable())) {
    throw new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      "The vault is unavailable to check semantic results.",
      { reasonCode: "semantic_vault_unavailable" },
    );
  }

  const openaiDimensions = Number.isFinite(Number(OPENAI_EMBEDDING_DIMENSIONS))
    ? Number(OPENAI_EMBEDDING_DIMENSIONS)
    : undefined;

  const inferredOllamaBaseUrl =
    OLLAMA_BASE_URL?.trim() ||
    (await detectOllamaBaseUrlFromSmartEnv(SMART_ENV_DIR, model));

  const rawStoreModel = await readSmartEnvV3Model(SMART_ENV_DIR);
  const storeModelDims = Number(rawStoreModel?.dims || rawStoreModel?.dimensions || 0);
  const storeModel: StoreModelMeta | null = rawStoreModel
    ? {
        providerKey: rawStoreModel.provider_key,
        modelKey: rawStoreModel.model_key,
        dimensions: Number.isInteger(storeModelDims) && storeModelDims > 0 ? storeModelDims : undefined,
        maxTokens: Number(rawStoreModel.max_tokens || 0),
        fingerprint: rawStoreModel.model_key && storeModelDims > 0 ? smartModelFingerprint(rawStoreModel) : undefined,
      }
    : null;

  const embedderSetupStartedAt = nowMs();
  const selection = await semanticStage(
    "semantic_embedder_configuration_invalid",
    async () =>
      getQueryEmbedder({
        provider: QUERY_EMBEDDER,
        modelHint: QUERY_EMBEDDER_MODEL_HINT,
        model: QUERY_EMBEDDER_MODEL,
        vaultModel: model,
        vaultProvider: await detectSmartEnvQueryProvider(SMART_ENV_DIR, model),
        dimension,
        ollamaBaseUrl: inferredOllamaBaseUrl,
        openaiApiKey: OPENAI_API_KEY,
        openaiBaseUrl: OPENAI_BASE_URL,
        openaiDimensions,
      }),
  );
  timings.embedder_setup = elapsedSince(embedderSetupStartedAt);

  const encoderHealth =
    selection.provider === "ollama"
      ? await probeEncoderHealth(inferredOllamaBaseUrl, CACHE_TTL)
      : null;

  const queryEmbeddingStartedAt = nowMs();
  let queryVector: number[];
  try {
    queryVector = await semanticStage("semantic_query_embedding_failed", () =>
      selection.embed(query),
    );
  } catch (error) {
    recordSemanticSearch(selection.embed, dimension, false);
    throw error;
  }
  timings.query_embedding = elapsedSince(queryEmbeddingStartedAt);

  if (!validQueryVector(queryVector, dimension)) {
    recordSemanticSearch(selection.embed, dimension, false);
    throw new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      "The query encoder returned an invalid vector for the index dimension.",
      { reasonCode: "semantic_query_vector_invalid" },
    );
  }

  const filterStartedAt = nowMs();
  const policyItems = itemsWithDim.filter((item) =>
    identities.isPolicyAllowedNotePath(item.notePath),
  );
  const policyOtherDim = itemsOtherDim.filter((item) =>
    identities.isPolicyAllowedNotePath(item.notePath),
  );
  const policyExcludedNotes =
    itemsWithDim.length - policyItems.length + (itemsOtherDim.length - policyOtherDim.length);
  const filtered = policyItems.filter((item) =>
    matchesFilters(input, item.notePath, item.tags),
  );
  const filteredOtherDim = wantNotes
    ? policyOtherDim.filter((item) => matchesFilters(input, item.notePath, item.tags))
    : [];
  timings.filter = elapsedSince(filterStartedAt);

  const freshnessStartedAt = nowMs();
  const { files, sources, indexFreshness } = await inspectIndex(
    snapshot, sections, identities, inventoryRevision,
  );
  timings.index_freshness = elapsedSince(freshnessStartedAt);

  const canaryVerdict = await verifyCanaryCompatibility({
    enabled: SMART_ENV_COMPATIBILITY_CANARY,
    smartEnvDir: SMART_ENV_DIR,
    sourceSignature: snapshot.sourceSignature,
    ttlMs: CACHE_TTL,
    storeModel,
    items: policyItems,
    dimension,
    identities,
    readNote: (notePath, opts, obs) => files.read(notePath, opts, obs),
    selection,
    health: encoderHealth,
    ollamaBaseUrl: inferredOllamaBaseUrl,
  });

  const compatCtx = buildQueryCompatibilityContext({
    selection,
    dimension,
    storeModel,
    health: encoderHealth,
    canary: canaryVerdict,
  });

  const exclusionReasons = new Set<IncompatibleReason>();
  let incompatibleVectorsExcluded = 0;
  if (filteredOtherDim.length > 0) {
    incompatibleVectorsExcluded += filteredOtherDim.length;
    exclusionReasons.add("dimension_mismatch");
  }

  const rankingStartedAt = nowMs();
  const queryNorm = vectorNorm(queryVector);
  const eligibleNotes: SmartVec[] = [];
  if (wantNotes) {
    for (const item of filtered) {
      const verdict = evaluateVectorCompatibility(compatCtx, {
        fingerprint: item.modelFingerprint,
        model: item.model,
        dim: item.vec.length,
      });
      if (verdict.status === "incompatible") {
        incompatibleVectorsExcluded += 1;
        if (verdict.reason) exclusionReasons.add(verdict.reason);
      } else {
        eligibleNotes.push(item);
      }
    }
  }
  const noteScores = eligibleNotes.map((item) => ({
    item,
    score: cosineWithCachedNorm(queryVector, queryNorm, item.vec),
  }));
  timings.ranking = elapsedSince(rankingStartedAt);

  let sectionScores: Array<{ item: number; score: number }> = [];
  let sectionCount: number | undefined;
  let sectionFilteredCount: number | undefined;
  let policyExcludedSections = 0;
  let sectionCompat: ReturnType<typeof evaluateVectorCompatibility> | undefined;
  if (sections) {
    const sectionRankingStartedAt = nowMs();
    sectionCompat = evaluateVectorCompatibility(compatCtx, {
      fingerprint: sections.fingerprint,
      model: sections.model,
      dim: sections.dimensions,
    });
    const compatibleSections = sectionCompat.status !== "incompatible";
    const sectionRanking = scoreSections(
      sections,
      input,
      queryVector,
      queryNorm,
      (notePath) => identities.isPolicyAllowedNotePath(notePath),
      compatibleSections,
    );
    if (!compatibleSections && sectionRanking.filteredCount > 0) {
      incompatibleVectorsExcluded += sectionRanking.filteredCount;
      if (sectionCompat.reason) exclusionReasons.add(sectionCompat.reason);
    }
    sectionScores = sectionRanking.scored;
    sectionCount = sectionRanking.policyCount;
    sectionFilteredCount = sectionRanking.filteredCount;
    policyExcludedSections = sections.refs.length - sectionRanking.policyCount;
    timings.section_ranking = elapsedSince(sectionRankingStartedAt);
  }

  if (incompatibleVectorsExcluded > 0 && eligibleNotes.length === 0 && sectionScores.length === 0) {
    throw new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      "All matching Smart Connections vectors were excluded by the compatibility checks. Use text search instead.",
      { reasonCode: "semantic_vectors_incompatible" },
    );
  }

  type Candidate =
    | { kind: "note"; item: SmartVec; score: number }
    | { kind: "section"; item: number; score: number };
  // One list, best score first: notes and sections share the query model.
  const rankCandidates = (limit: number): Candidate[] =>
    [
      ...bestRanked(noteScores, limit).map((entry) => ({ kind: "note" as const, ...entry })),
      ...bestRanked(sectionScores, limit).map((entry) => ({ kind: "section" as const, ...entry })),
    ]
      .sort((left, right) => right.score - left.score)
      .slice(0, limit);
  const notePathOf = (entry: Candidate) =>
    entry.kind === "note" ? entry.item.notePath : sections!.refs[entry.item]!.notePath;

  const results: OutType["results"] = [];

  // Before the final top_k, verify each candidate with the direct read policy
  // and read from the verified disk path; withhold any candidate that fails
  // verification or read, then fill the freed ranks from below.
  const identityStartedAt = nowMs();
  const observations = new Map<string, Promise<VaultFileObservation | undefined>>();
  const observeCandidate = (notePath: string) => {
    let observed = observations.get(notePath);
    if (!observed) {
      observed = identities.observeReadableNotePath(notePath);
      observations.set(notePath, observed);
    }
    return observed;
  };
  const currentNotes = new Map<string, Awaited<ReturnType<typeof files.read>>>();
  const needTextForRead = input.with_snippets || input.granularity !== "notes";
  // The schema accepts fractional values; count whole results, as slice() did
  // before the refill loop existed, so every batch takes at least one candidate.
  const topK = Math.floor(input.top_k);
  let merged: Candidate[] = [];
  let excludedResults = 0;
  for (let limit = topK; ; limit *= 4) {
    const candidates = rankCandidates(limit);
    merged = [];
    excludedResults = 0;
    for (let next = 0; next < candidates.length && merged.length < topK; ) {
      const batch = candidates.slice(next, next + topK - merged.length);
      next += batch.length;
      const observedBatch = await Promise.all(
        batch.map((entry) => observeCandidate(notePathOf(entry))),
      );
      const toRead = new Map<string, VaultFileObservation>();
      batch.forEach((entry, index) => {
        const obs = observedBatch[index];
        if (!obs) return;
        const notePath = notePathOf(entry);
        if (!currentNotes.has(notePath) && !toRead.has(notePath)) {
          toRead.set(notePath, obs);
        }
      });
      if (toRead.size > 0) {
        const pendingReads = toRead.entries();
        async function readBatch() {
          for (const [notePath, obs] of pendingReads) {
            currentNotes.set(
              notePath,
              await files.read(
                notePath,
                {
                  needText: needTextForRead,
                  needHash: Boolean(sources.get(notePath)?.readHash),
                  withSnippets: input.with_snippets,
                },
                obs,
              ),
            );
          }
        }
        await Promise.all(Array.from({ length: Math.min(8, toRead.size) }, readBatch));
      }
      batch.forEach((entry, index) => {
        const current = observedBatch[index]
          ? currentNotes.get(notePathOf(entry))
          : undefined;
        if (current?.verified) merged.push(entry);
        else excludedResults += 1;
      });
    }
    if (merged.length >= topK || candidates.length < limit) break;
  }
  timings.identity_check = elapsedSince(identityStartedAt);

  const snippetsStartedAt = nowMs();

  const relocationBudget = { lines: SECTION_RELOCATION_MAX_LINES_HASHED };
  let observedCompatibilityBasis: CompatibilityBasis = "unverified";
  const basisRank: Record<CompatibilityBasis, number> = {
    unverified: 0,
    builtin_profile_fingerprint: 1,
    encoder_health_fingerprint: 2,
    canary_vector_match: 3,
  };
  for (const entry of merged) {
    if (entry.kind === "note") {
      const { item, score } = entry;
      const current = currentNotes.get(item.notePath)!;
      const change = noteChange(current, item);
      const snippet = input.with_snippets ? current.text?.slice(0, 300) : undefined;
      const verdict = evaluateVectorCompatibility(compatCtx, {
        fingerprint: item.modelFingerprint,
        model: item.model,
        dim: item.vec.length,
      });
      if (basisRank[verdict.basis] > basisRank[observedCompatibilityBasis]) {
        observedCompatibilityBasis = verdict.basis;
      }
      results.push({
        ...(sections ? { kind: "note" as const } : {}),
        path: item.notePath,
        score,
        title: item.title,
        vector_provenance: {
          store: "smart_connections",
          file: publicVectorFile(item.vectorFile, item.notePath),
          model_fingerprint: item.modelFingerprint ?? null,
        },
        vector_compatibility: verdict.status,
        vector_freshness: freshnessFromChange(change),
        vector_at: isoTime(item.encodedAt),
        ...change,
        snippet,
        ...(snippet !== undefined && change.changed_since_vector && { snippet_freshness: "current_text_changed_since_vector" as const }),
      });
      continue;
    }
    // Section lines are always checked against the note as it reads now:
    // Smart Connections may not have re-indexed a later edit yet.
    const ref = sections!.refs[entry.item]!;
    const current = currentNotes.get(ref.notePath)!;
    const parent = sources.get(ref.notePath);
    const parentChange = noteChange(current, parent);
    const noteLines = current.text?.split("\n");
    const located = noteLines && locateSection(noteLines, ref, relocationBudget);
    const sectionChange = contentChange(
      current,
      ref.encodedAt,
      noteLines ? (located === null ? null : Boolean(located)) : undefined,
    );
    const sectionFreshness = freshnessFromChange(sectionChange);
    const parentFreshness = freshnessFromChange(parentChange);
    const secVerdict = sectionCompat ?? evaluateVectorCompatibility(compatCtx, {
      fingerprint: sections!.fingerprint,
      model: sections!.model,
      dim: sections!.dimensions,
    });
    if (basisRank[secVerdict.basis] > basisRank[observedCompatibilityBasis]) {
      observedCompatibilityBasis = secVerdict.basis;
    }
    results.push({
      kind: "section",
      path: ref.notePath,
      score: entry.score,
      title: path.basename(ref.notePath, path.extname(ref.notePath)),
      block_key: ref.blockKey,
      headings: headingPath(ref.blockKey),
      lines: located ?? [ref.lineStart, ref.lineEnd],
      lines_verified: Boolean(located),
      vector_at: isoTime(ref.encodedAt),
      vector_provenance: {
        store: "smart_connections",
        file: `smart_blocks/${sections!.fingerprint}`,
        model_fingerprint: sections!.fingerprint,
      },
      vector_compatibility: secVerdict.status,
      vector_freshness: sectionFreshness === "stale"
        ? "stale"
        : sectionFreshness === HASH_MATCH && parentFreshness === HASH_MATCH ? HASH_MATCH : "unknown",
      ...sectionChange,
      note_vector_at: isoTime(parent?.encodedAt),
      note_changed_since_vector: parentChange.changed_since_vector,
      note_change_method: parentChange.change_method,
      snippet:
        input.with_snippets && located
          ? noteLines!
              .slice(located[0] - 1, located[1])
              .map((line) => line.replace(/\r$/u, ""))
              .join("\n")
              .slice(0, SECTION_SNIPPET_MAX_CHARS)
          : undefined,
    });
  }
  timings.snippets = elapsedSince(snippetsStartedAt);
  timings.total = elapsedSince(startedAt);
  recordSemanticSearch(selection.embed, dimension, true);

  const totalWithheld = policyExcludedNotes + policyExcludedSections + excludedResults;
  if (totalWithheld > 0) {
    logger.info(
      "Withheld semantic search candidates outside direct read policy",
      requestContextService.createRequestContext({
        operation: "smart_semantic_search",
        toolName: "smart_semantic_search",
        event: "semantic_results_withheld",
        count: totalWithheld,
        resultCount: results.length,
      }),
    );
  }

  const resultFreshness = { [HASH_MATCH]: 0, stale: 0, unknown: 0 };
  for (const result of results) resultFreshness[result.vector_freshness]++;
  const sortedExclusionReasons = [...exclusionReasons].sort();
  return {
    indexFreshness,
    freshness_basis: FRESHNESS_BASIS,
    query_model_fingerprint: compatCtx.queryFingerprint,
    compatibility_basis: observedCompatibilityBasis,
    result_freshness: resultFreshness,
    incompatible_vectors_excluded: incompatibleVectorsExcluded,
    ...(incompatibleVectorsExcluded > 0 && {
      incompatible_exclusion_reasons: sortedExclusionReasons,
      compatibility_warning: `Excluded ${incompatibleVectorsExcluded} Smart Connections vector(s) before ranking based on compatibility checks (${sortedExclusionReasons.join(", ")}). Complement with text search if matching notes may be missing.`,
    }),
    ...(resultFreshness.stale + resultFreshness.unknown > 0 && {
      freshness_warning: "Stale and unknown semantic hits must not be presented as freshly indexed knowledge, and read_hash_match_unverified hits have vectors that were never checked against their text. Verify the current note or use text search.",
    }),
    model,
    dim: dimension,
    query_provider: selection.provider,
    query_model: selection.model,
    query_dim: queryVector.length,
    ollama_base_url:
      selection.provider === "ollama" ? inferredOllamaBaseUrl : undefined,
    vector_count: policyItems.length,
    filtered_count: filtered.length,
    ...(sections
      ? {
          section_count: sectionCount,
          section_filtered_count: sectionFilteredCount,
        }
      : {}),
    timings_ms: timings,
    results,
  };
}

export type SemanticSearchPrewarmResult = {
  ok: boolean;
  skipped?: string;
  model?: string;
  dim?: number;
  query_provider?: string;
  query_model?: string;
  query_dim?: number;
  vector_count?: number;
  ollama_base_url?: string;
  timings_ms: NonNullable<OutType["timings_ms"]>;
};

export async function prewarmSemanticSearch(): Promise<SemanticSearchPrewarmResult> {
  const startedAt = nowMs();
  const timings: NonNullable<OutType["timings_ms"]> = {
    total: 0,
  };
  const {
    SMART_ENV_DIR,
    ENABLE_QUERY_EMBEDDING,
    QUERY_EMBEDDER,
    QUERY_EMBEDDER_MODEL,
    QUERY_EMBEDDER_MODEL_HINT,
    OLLAMA_BASE_URL,
    OPENAI_API_KEY,
    OPENAI_BASE_URL,
    OPENAI_EMBEDDING_DIMENSIONS,
    SEMANTIC_SEARCH_PREWARM_TEXT,
  } = getEnv();

  const skipped = (reason: string): SemanticSearchPrewarmResult => {
    timings.total = elapsedSince(startedAt);
    return {
      ok: true,
      skipped: reason,
      timings_ms: timings,
    };
  };

  if (!SMART_ENV_DIR) {
    return skipped("SMART_ENV_DIR is not set");
  }

  if (!ENABLE_QUERY_EMBEDDING) {
    return skipped("ENABLE_QUERY_EMBEDDING=false");
  }

  const semanticCacheStartedAt = nowMs();
  const snapshot = await getSemanticCacheService().getSnapshot();
  timings.semantic_cache = elapsedSince(semanticCacheStartedAt);

  if (!snapshot.items.length) {
    return skipped(`No embeddings found in ${SMART_ENV_DIR}`);
  }

  const dimension =
    snapshot.dominantDim ?? pickDominantDimension(snapshot.items);
  if (!dimension) {
    return skipped("Embeddings are missing vector data");
  }

  const itemsWithDim = snapshot.items.filter(
    (item) => item.vec?.length === dimension,
  );
  const model = snapshot.dominantModel ?? pickDominantModel(itemsWithDim);
  const openaiDimensions = Number.isFinite(Number(OPENAI_EMBEDDING_DIMENSIONS))
    ? Number(OPENAI_EMBEDDING_DIMENSIONS)
    : undefined;
  const inferredOllamaBaseUrl =
    OLLAMA_BASE_URL?.trim() ||
    (await detectOllamaBaseUrlFromSmartEnv(SMART_ENV_DIR, model));

  const embedderSetupStartedAt = nowMs();
  const selection = await getQueryEmbedder({
    provider: QUERY_EMBEDDER,
    modelHint: QUERY_EMBEDDER_MODEL_HINT,
    model: QUERY_EMBEDDER_MODEL,
    vaultModel: model,
    vaultProvider: await detectSmartEnvQueryProvider(SMART_ENV_DIR, model),
    dimension,
    ollamaBaseUrl: inferredOllamaBaseUrl,
    openaiApiKey: OPENAI_API_KEY,
    openaiBaseUrl: OPENAI_BASE_URL,
    openaiDimensions,
  });
  timings.embedder_setup = elapsedSince(embedderSetupStartedAt);

  const queryEmbeddingStartedAt = nowMs();
  const warmupVector = await selection.embed(SEMANTIC_SEARCH_PREWARM_TEXT);
  timings.query_embedding = elapsedSince(queryEmbeddingStartedAt);
  timings.total = elapsedSince(startedAt);

  return {
    ok: true,
    model,
    dim: dimension,
    query_provider: selection.provider,
    query_model: selection.model,
    query_dim: warmupVector.length,
    vector_count: itemsWithDim.length,
    ollama_base_url:
      selection.provider === "ollama" ? inferredOllamaBaseUrl : undefined,
    timings_ms: timings,
  };
}

async function handleSearchRequest(params: unknown, inventoryRevision?: () => string | undefined): Promise<OutType> {
  const parsed = In.parse(params);
  return performSearch(parsed, inventoryRevision);
}

export const registerSemanticSearchTool = async (
  server: McpServer,
  _obsidianService: ObsidianRestApiService | undefined,
  vaultCacheService: VaultCacheService | undefined,
): Promise<void> => {
  const inventoryRevision = vaultCacheService && (() => vaultCacheService.getInventoryRevision());
  const register = (name: string, description: string) => {
    server.registerTool(
      name,
      {
        description: description,
        inputSchema: mcpSchema(In.shape),
        outputSchema: mcpSchema(Out.shape),
        annotations: READ_ONLY_OPEN_WORLD_TOOL_ANNOTATIONS,
      },
      async (params: InType, _extra: unknown) => {
        try {
          const payload = await handleSearchRequest(params, inventoryRevision);
          Out.parse(payload);
          return makeSuccessResult(payload);
        } catch (error) {
          return makeErrorResult(error, params);
        }
      },
    );
  };

  register(
    "smart_semantic_search",
    "Searches stored Smart Connections embeddings. In auto mode, selection uses the vault's model settings by default, with an explicit query model override taking precedence. Returns only readable Markdown notes allowed by the direct read policy in every mode (no Canvas files even though live mode reads them, no non-Markdown files, no hidden/excluded paths, no symlinks, junctions or hard links, no snippets from linked files, and no deleted notes; requires a readable local OBSIDIAN_VAULT or fails with semantic_vault_unavailable). Reports vector provenance, hash-based freshness and compatibility assessments. A hit whose recorded Smart Connections read hash matches the current text is labelled read_hash_match_unverified: the stored vector itself is not verified against that text. The response-level compatibility basis is the strongest observed among returned hits. A profile match or a one-note canary does not establish that the query and document encoders share a vector space. Verify current notes or use text search before relying on any semantic hit: read_hash_match_unverified vectors are not verified, stale and unknown ones may be out of date. Set granularity to sections to get the heading sections and paragraphs that answer, with their line range in the note, instead of whole notes.",
  );
};

// Exported for local testing (non-public API).
export const __testHandleSmartSearch = handleSearchRequest;
