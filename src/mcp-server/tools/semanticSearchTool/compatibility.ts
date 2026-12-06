import { promises as fs } from "node:fs";
import path from "node:path";
import type { HeadlessVaultReader } from "../../../services/headlessVaultReader.js";
import type { SmartVec } from "../../../services/smartEnv.js";
import { smartModelFingerprint, smartTextHash } from "../../../services/smartEnvV3.js";
import { validQueryVector } from "../../../services/semanticSearchHealth.js";
import type { QueryEmbedderSelection } from "../../../adapters/embed/index.js";

export type IncompatibleReason =
  | "dimension_mismatch"
  | "provider_mismatch"
  | "model_mismatch"
  | "max_tokens_mismatch"
  | "fingerprint_mismatch"
  | "canary_vector_mismatch";

export type CompatibilityBasis =
  | "canary_vector_match"
  | "encoder_health_fingerprint"
  | "builtin_profile_fingerprint"
  | "unverified";

export type EncoderHealthReport = {
  model: string;
  dims: number;
  maxTokens?: number;
  modelSha256?: string;
  gpuModelSha256?: string;
  runtimeSha256?: string;
  queryDevice?: string;
  documentDevice?: string;
};

export type StoreModelMeta = {
  providerKey?: string;
  modelKey?: string;
  dimensions?: number;
  maxTokens: number;
  fingerprint?: string;
};

export type CanaryVerdict = {
  status: "matched" | "mismatched" | "unavailable";
  cosine?: number;
};

export const CANARY_COSINE_THRESHOLD = 0.995;

// Matches Smart Connections built-in Transformers models in src/adapters/embed/transformers.ts.
const BUILTIN_TRANSFORMERS_PROFILES: Record<string, { maxTokens: number; symmetric: boolean }> = {
  "TaylorAI/bge-micro-v2": { maxTokens: 512, symmetric: true },
  "Snowflake/snowflake-arctic-embed-xs": { maxTokens: 512, symmetric: false },
  "Snowflake/snowflake-arctic-embed-s": { maxTokens: 512, symmetric: false },
  "Xenova/multilingual-e5-small": { maxTokens: 512, symmetric: false },
  "onnx-community/granite-embedding-97m-multilingual-r2-ONNX": { maxTokens: 512, symmetric: true },
  "onnx-community/DenseOn-ONNX": { maxTokens: 512, symmetric: false },
};

const V3_VECTOR_FILE = /^smart_(?:sources|blocks)\/mf_[a-z0-9]+$/u;
const LEGACY_CONTAINER_FILE = /^(?:vectors|embeddings|smart_sources|smart_blocks|smart_env|index)\.(?:ajson|json|jsonl|ndjson)$/iu;
const LEGACY_SUBDIRS = new Set(["multi", "vectors", "cache"]);
const SHA256_HEX = /^[a-f0-9]{64}$/u;

export function canonicalProvider(provider?: string): string {
  const normalized = (provider ?? "").trim().toLowerCase();
  if (normalized === "xenova") return "transformers";
  return normalized;
}

/**
 * Normalizes equivalent model labels so aliases such as Ollama's implicit
 * `:latest` tag do not falsely classify compatible vectors as incompatible.
 */
export function canonicalModelName(model: string, provider?: string): string {
  let value = model.trim().toLowerCase();
  const prov = canonicalProvider(provider);
  if (!prov || prov === "ollama") {
    value = value.replace(/^(?:registry\.ollama\.ai\/)?library\//u, "");
    value = value.replace(/:latest$/u, "");
  } else if (prov === "openai") {
    value = value.replace(/^openai\//u, "");
  }
  return value;
}

/**
 * Prevents legacy Smart Connections vector filenames from disclosing excluded,
 * hidden, or unrelated note names (#368). V3 store paths (`smart_sources/<fp>`,
 * `smart_blocks/<fp>`) contain no note names and pass through unchanged.
 */
export function publicVectorFile(
  vectorFile: string | undefined,
  notePath: string,
): string | null {
  if (!vectorFile) return null;
  const normalized = vectorFile.replace(/\\/gu, "/").replace(/^\/+/u, "");
  if (V3_VECTOR_FILE.test(normalized)) return normalized;

  const slash = normalized.indexOf("/");
  const subdir = slash === -1 ? "" : normalized.slice(0, slash);
  const basename = slash === -1 ? normalized : normalized.slice(slash + 1);
  if (!basename || basename.includes("/")) {
    return LEGACY_SUBDIRS.has(subdir) ? subdir : null;
  }
  if (LEGACY_CONTAINER_FILE.test(basename)) {
    return normalized;
  }
  const stem = basename.replace(/\.(?:ajson|json|jsonl|ndjson)$/iu, "");
  const expectedStem = notePath
    .replace(/[^A-Za-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  if (expectedStem && stem.toLowerCase() === expectedStem.toLowerCase()) {
    return normalized;
  }
  return LEGACY_SUBDIRS.has(subdir) ? subdir : null;
}

const healthCache = new Map<string, { expiresAt: number; report: EncoderHealthReport | null }>();

export async function probeEncoderHealth(
  baseUrl: string | undefined,
  ttlMs: number,
): Promise<EncoderHealthReport | null> {
  if (!baseUrl) return null;
  let origin: URL;
  try {
    origin = new URL(baseUrl);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password) {
    return null;
  }
  const cacheKey = origin.origin;
  const effectiveTtl = Math.min(Math.max(ttlMs, 0), 60_000);
  const now = Date.now();
  if (effectiveTtl > 0) {
    const cached = healthCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.report;
  }

  let report: EncoderHealthReport | null = null;
  try {
    const response = await fetch(new URL("/health", origin), {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    });
    if (response.ok) {
      const raw = (await response.json()) as Record<string, unknown> | null;
      if (
        raw &&
        typeof raw === "object" &&
        typeof raw.model === "string" &&
        raw.model.trim().length > 0 &&
        typeof raw.dims === "number" &&
        Number.isSafeInteger(raw.dims) &&
        raw.dims > 0
      ) {
        const maxTokens =
          typeof raw.max_tokens === "number" &&
          Number.isSafeInteger(raw.max_tokens) &&
          raw.max_tokens > 0
            ? raw.max_tokens
            : undefined;
        report = {
          model: raw.model.trim(),
          dims: raw.dims,
          maxTokens,
          modelSha256:
            typeof raw.model_sha256 === "string" && SHA256_HEX.test(raw.model_sha256)
              ? raw.model_sha256
              : undefined,
          gpuModelSha256:
            typeof raw.gpu_model_sha256 === "string" && SHA256_HEX.test(raw.gpu_model_sha256)
              ? raw.gpu_model_sha256
              : undefined,
          runtimeSha256:
            typeof raw.runtime_sha256 === "string" && SHA256_HEX.test(raw.runtime_sha256)
              ? raw.runtime_sha256
              : undefined,
          queryDevice: typeof raw.query_device === "string" ? raw.query_device : undefined,
          documentDevice: typeof raw.document_device === "string" ? raw.document_device : undefined,
        };
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch {
    report = null;
  }

  if (effectiveTtl > 0) {
    healthCache.set(cacheKey, { expiresAt: now + effectiveTtl, report });
  }
  return report;
}

export function builtinTransformersProfile(model: string): { maxTokens: number; symmetric: boolean } | undefined {
  return BUILTIN_TRANSFORMERS_PROFILES[model.trim()];
}

function smartNoteInput(notePath: string, text: string): string {
  return notePath.split("/").join(" > ").replace(/\.md$/u, "") + ":\n" + text;
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  let dot = 0;
  let normL = 0;
  let normR = 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    dot += a * b;
    normL += a * a;
    normR += b * b;
  }
  const denom = Math.sqrt(normL) * Math.sqrt(normR);
  return denom === 0 ? 0 : dot / denom;
}

// A witness verdict describes one encoder at one moment: it expires like the
// `/health` report it depends on, so a replaced or repaired encoder is re-checked.
const CANARY_MAX_TTL_MS = 60_000;
const canaryCache = new Map<string, { verdict: CanaryVerdict; expiresAt: number }>();

// Every field the encoder reports can change the witness route or its
// admissibility (devices, max_tokens, weights): all of them key the verdict.
function encoderIdentity(health: EncoderHealthReport | null): string {
  if (!health) return "";
  return JSON.stringify(
    Object.entries(health)
      .filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

export function readCachedCanary(key: string, now = Date.now()): CanaryVerdict | undefined {
  const entry = canaryCache.get(key);
  if (!entry) return undefined;
  if (now >= entry.expiresAt) {
    canaryCache.delete(key);
    return undefined;
  }
  return entry.verdict;
}

export function storeCachedCanary(key: string, verdict: CanaryVerdict, ttlMs: number, now = Date.now()): void {
  if (!(ttlMs > 0)) return;
  canaryCache.set(key, { verdict, expiresAt: now + Math.min(ttlMs, CANARY_MAX_TTL_MS) });
}

async function hasSmartEnvExcludedHeadings(smartEnvDir: string): Promise<boolean> {
  try {
    const settings = JSON.parse(await fs.readFile(path.join(smartEnvDir, "smart_env.json"), "utf8")) as {
      smart_sources?: { excluded_headings?: unknown };
    };
    const excluded = settings?.smart_sources?.excluded_headings;
    return excluded !== undefined && excluded !== "";
  } catch {
    return true;
  }
}

async function encodeCanaryDocument(
  docInput: string,
  selection: QueryEmbedderSelection,
  health: EncoderHealthReport | null,
  ollamaBaseUrl: string | undefined,
): Promise<number[] | null> {
  if (selection.provider === "ollama" && health?.documentDevice && health.modelSha256 && ollamaBaseUrl) {
    try {
      const origin = new URL(ollamaBaseUrl);
      const isCuda = health.documentDevice === "cuda";
      const route = isCuda ? "/bitnet/embed-batch" : "/bitnet/embed";
      const payload = isCuda
        ? { model: health.model, items: [{ purpose: "document", input: docInput }] }
        : { model: health.model, input: docInput, purpose: "document" };
      const response = await fetch(new URL(route, origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const data = (await response.json()) as { results?: Array<{ vector?: number[] }> };
      const vec = data?.results?.[0]?.vector;
      return Array.isArray(vec) ? vec : null;
    } catch {
      return null;
    }
  }
  if (selection.provider === "ollama" || selection.provider === "openai") {
    try {
      return await selection.embed(docInput);
    } catch {
      return null;
    }
  }
  if (selection.provider === "transformers") {
    const profile = builtinTransformersProfile(selection.model);
    if (!profile?.symmetric) return null;
    try {
      return await selection.embed(docInput);
    } catch {
      return null;
    }
  }
  return null;
}

export async function verifyCanaryCompatibility(options: {
  enabled: boolean;
  smartEnvDir: string;
  sourceSignature: string;
  ttlMs: number;
  storeModel: StoreModelMeta | null;
  items: SmartVec[];
  dimension: number;
  identities: HeadlessVaultReader;
  readNote: (
    notePath: string,
    opts: { needText: boolean; needHash: boolean; withSnippets: boolean },
    obs?: Awaited<ReturnType<HeadlessVaultReader["observeReadableNotePath"]>>,
  ) => Promise<{ verified?: boolean; text?: string; hash?: string; mtime?: number }>;
  selection: QueryEmbedderSelection;
  health: EncoderHealthReport | null;
  ollamaBaseUrl: string | undefined;
}): Promise<CanaryVerdict> {
  const {
    enabled,
    smartEnvDir,
    sourceSignature,
    ttlMs,
    storeModel,
    items,
    dimension,
    identities,
    readNote,
    selection,
    health,
    ollamaBaseUrl,
  } = options;
  if (!enabled || !storeModel?.fingerprint) return { status: "unavailable" };

  const cacheKey = [
    sourceSignature,
    storeModel.fingerprint,
    selection.provider,
    selection.model,
    ollamaBaseUrl ?? "",
    encoderIdentity(health),
  ].join("|");
  if (ttlMs > 0) {
    const cached = readCachedCanary(cacheKey);
    if (cached) return cached;
  }

  if (await hasSmartEnvExcludedHeadings(smartEnvDir)) {
    return { status: "unavailable" };
  }

  let checked = 0;
  for (const item of items) {
    if (checked >= 5) break;
    if (
      item.modelFingerprint !== storeModel.fingerprint ||
      !item.readHash ||
      !identities.isPolicyAllowedNotePath(item.notePath)
    ) {
      continue;
    }
    const obs = await identities.observeReadableNotePath(item.notePath);
    if (!obs) continue;
    checked += 1;
    const current = await readNote(
      item.notePath,
      { needText: true, needHash: true, withSnippets: true },
      obs,
    );
    if (!current.verified || current.text === undefined) continue;
    const hash = current.hash ?? smartTextHash(current.text);
    if (hash !== item.readHash) continue;
    if (
      item.encodedAt !== undefined &&
      current.mtime !== undefined &&
      current.mtime > item.encodedAt + 1000
    ) {
      continue;
    }
    const docInput = smartNoteInput(item.notePath, current.text);
    const maxTokens = health?.maxTokens ?? storeModel.maxTokens;
    if (maxTokens > 0 && Buffer.byteLength(docInput, "utf8") + 4 > maxTokens) {
      continue;
    }
    const encoded = await encodeCanaryDocument(docInput, selection, health, ollamaBaseUrl);
    if (!encoded || !validQueryVector(encoded, dimension)) {
      return { status: "unavailable" };
    }
    const sim = cosineSimilarity(encoded, item.vec);
    const verdict: CanaryVerdict =
      sim >= CANARY_COSINE_THRESHOLD
        ? { status: "matched", cosine: sim }
        : { status: "mismatched", cosine: sim };
    storeCachedCanary(cacheKey, verdict, ttlMs);
    return verdict;
  }

  return { status: "unavailable" };
}

export type QueryCompatibilityContext = {
  selection: QueryEmbedderSelection;
  dimension: number;
  storeModel: StoreModelMeta | null;
  health: EncoderHealthReport | null;
  queryFingerprint: string | null;
  queryFingerprintBasis: CompatibilityBasis;
  queryMaxTokens: number;
  canary: CanaryVerdict;
};

export function buildQueryCompatibilityContext(options: {
  selection: QueryEmbedderSelection;
  dimension: number;
  storeModel: StoreModelMeta | null;
  health: EncoderHealthReport | null;
  canary: CanaryVerdict;
}): QueryCompatibilityContext {
  const { selection, dimension, storeModel, health, canary } = options;

  let queryFingerprint: string | null = null;
  let queryFingerprintBasis: CompatibilityBasis = "unverified";
  let queryMaxTokens = 0;
  // Smart Connections hashes the provider spelling it recorded (for example
  // `xenova`, an alias of `transformers`). Reuse that spelling when it names
  // the same provider, so an alias never becomes a fingerprint mismatch.
  const providerKey = (canonical: string) =>
    storeModel?.providerKey && canonicalProvider(storeModel.providerKey) === canonical
      ? storeModel.providerKey
      : canonical;

  if (selection.provider === "ollama" && health) {
    queryMaxTokens = health.maxTokens ?? 0;
    queryFingerprint = smartModelFingerprint({
      provider_key: providerKey("ollama"),
      model_key: health.model,
      dims: health.dims,
      max_tokens: queryMaxTokens,
    });
    queryFingerprintBasis = "encoder_health_fingerprint";
  } else if (selection.provider === "transformers") {
    const profile = builtinTransformersProfile(selection.model);
    if (profile) {
      queryMaxTokens = profile.maxTokens;
      queryFingerprint = smartModelFingerprint({
        provider_key: providerKey("transformers"),
        model_key: selection.model,
        dims: dimension,
        max_tokens: profile.maxTokens,
      });
      queryFingerprintBasis = "builtin_profile_fingerprint";
    }
  }

  return {
    selection,
    dimension,
    storeModel,
    health,
    queryFingerprint,
    queryFingerprintBasis,
    queryMaxTokens,
    canary,
  };
}

export function evaluateVectorCompatibility(
  ctx: QueryCompatibilityContext,
  vector: {
    fingerprint?: string;
    model?: string;
    dim: number;
  },
): {
  status: "compatible" | "incompatible" | "unknown";
  reason?: IncompatibleReason;
  basis: CompatibilityBasis;
} {
  const { selection, dimension, storeModel, health, queryFingerprint, queryFingerprintBasis, queryMaxTokens, canary } = ctx;
  const matchesStoreRecord = Boolean(
    storeModel &&
      ((vector.fingerprint && storeModel.fingerprint === vector.fingerprint) ||
        (!vector.fingerprint && storeModel.modelKey && vector.model === storeModel.modelKey)),
  );
  const vectorProvider = matchesStoreRecord ? storeModel?.providerKey : undefined;
  const vectorMaxTokens = matchesStoreRecord ? (storeModel?.maxTokens ?? 0) : 0;

  if (vector.dim !== dimension || (health && health.dims !== dimension)) {
    return { status: "incompatible", reason: "dimension_mismatch", basis: "unverified" };
  }

  if (vectorProvider && canonicalProvider(vectorProvider) !== canonicalProvider(selection.provider)) {
    return { status: "incompatible", reason: "provider_mismatch", basis: "unverified" };
  }

  const modelProvider = vectorProvider ?? selection.provider;
  if (vector.model) {
    const canonicalVectorModel = canonicalModelName(vector.model, modelProvider);
    if (
      health &&
      canonicalModelName(health.model, selection.provider) !== canonicalVectorModel
    ) {
      return { status: "incompatible", reason: "model_mismatch", basis: "unverified" };
    }
    if (canonicalModelName(selection.model, selection.provider) !== canonicalVectorModel) {
      return { status: "incompatible", reason: "model_mismatch", basis: "unverified" };
    }
  }

  if (vectorMaxTokens > 0 && queryMaxTokens > 0 && vectorMaxTokens !== queryMaxTokens) {
    return { status: "incompatible", reason: "max_tokens_mismatch", basis: "unverified" };
  }

  const exactModelNameMatch = Boolean(
    vector.model &&
      (health ? health.model === vector.model : selection.model === vector.model),
  );
  const comparableMaxTokens =
    (vectorMaxTokens === 0 && queryMaxTokens === 0) ||
    (vectorMaxTokens > 0 && queryMaxTokens > 0);
  if (
    vector.fingerprint &&
    queryFingerprint &&
    exactModelNameMatch &&
    comparableMaxTokens &&
    vector.fingerprint !== queryFingerprint
  ) {
    return { status: "incompatible", reason: "fingerprint_mismatch", basis: "unverified" };
  }

  if (matchesStoreRecord && canary.status === "mismatched") {
    return { status: "incompatible", reason: "canary_vector_mismatch", basis: "unverified" };
  }

  if (matchesStoreRecord && canary.status === "matched") {
    return { status: "compatible", basis: "canary_vector_match" };
  }

  if (vector.fingerprint && queryFingerprint && vector.fingerprint === queryFingerprint) {
    return { status: "compatible", basis: queryFingerprintBasis };
  }

  return { status: "unknown", basis: "unverified" };
}
