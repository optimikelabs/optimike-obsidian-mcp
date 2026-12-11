import { createHash } from "node:crypto";
import { createReadStream, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import { z } from "zod/v3";
import { readGenerationEncoderProfile, type SemanticEncoderProfile } from "./semanticEncoderProfile.js";
import { semanticGenerationBudget } from "./semanticGenerationBudget.js";
import { SemanticGenerationError, type SemanticCoverage } from "./semanticGenerationError.js";
import { semanticVaultBinding } from "./semanticVaultBinding.js";
import { readSmartEnvV3, smartBlockVectorFile, smartModelFingerprint } from "./smartEnvV3.js";

const generationIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const fingerprintPattern = /^mf_[a-z0-9]+$/u;
const count = z.number().int().nonnegative().safe();
const isoTime = z.string().datetime({ precision: 3 }).refine(
  value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
);
const vectorFile = z.object({
  count: z.number().int().nonnegative().safe(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
// For display only: a missing or malformed `skipped` never changes admission.
// Counts distinct notes by reason; section entries (blockKey) are not notes.
const skippedNotes = z.array(z.object({ path: z.string(), reason: z.string(), blockKey: z.string().optional() }))
  .transform(entries => {
    const reasons = new Map<string, string>();
    for (const { path, reason, blockKey } of entries) if (blockKey === undefined && !reasons.has(path)) reasons.set(path, reason);
    const counts = new Map<string, number>();
    for (const reason of reasons.values()) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    return Object.fromEntries(counts);
  });
const manifestSchema = z.object({
  generation: z.string().regex(generationIdPattern),
  createdAt: isoTime.optional().catch(undefined),
  builtAt: isoTime,
  skipped: skippedNotes.optional().catch(undefined),
  coverage: z.object({ indexedNotes: count, indexedSections: count, candidateNotes: count.positive() }),
  vaultBinding: vectorFile.shape.sha256,
  model: z.object({
    provider_key: z.enum(["ollama", "openai", "transformers", "xenova"]),
    model_key: z.string().trim().min(1),
    dimensions: z.number().int().positive().safe(),
    max_tokens: z.number().int().nonnegative().safe().optional(),
  }),
  fingerprint: z.string().regex(fingerprintPattern),
  vectors: z.object({
    encoding: z.literal("float32le"),
    notes: vectorFile.extend({ count: z.number().int().positive().safe() }),
    sections: vectorFile,
  }),
});

export type ExternalSemanticGeneration = {
  id: string;
  directory: string;
  cacheKey: string;
  sourceFiles: string[];
  metadataBytes: bigint;
  manifestDigest: string;
  manifestVersion: string;
  manifest: z.infer<typeof manifestSchema> & { encoderProfile?: SemanticEncoderProfile | null };
};

export function fitsSemanticGenerationBudget({ manifest, metadataBytes }: ExternalSemanticGeneration,
  { maxRows } = semanticGenerationBudget()): boolean {
  const { model, vectors } = manifest;
  const rows = vectors.notes.count + vectors.sections.count;
  return rows <= maxRows && model.dimensions <= 4096 &&
    rows * model.dimensions * 4 <= 160 * 1024 * 1024 && metadataBytes <= 48n * 1024n * 1024n;
}

export type SemanticGenerationObservation = Pick<ExternalSemanticGeneration,
  "id" | "directory" | "cacheKey" | "manifest" | "manifestDigest" | "manifestVersion">;

export const DEFAULT_MIN_COVERAGE_PERCENT = 90;
const admissionPolicy = z.object({
  maxAgeSeconds: z.coerce.number().int().positive().safe(),
  minCoveragePercent: z.coerce.number().positive().max(100),
});

export function validateGenerationAdmission(
  manifest: ExternalSemanticGeneration["manifest"],
  { requireFresh = true } = {},
): { checkedAt: string; ageSeconds: number } {
  const policy = admissionPolicy.safeParse({
    maxAgeSeconds: process.env.SMART_ENV_GENERATION_MAX_AGE_SECONDS ?? 86400,
    minCoveragePercent: process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT ?? DEFAULT_MIN_COVERAGE_PERCENT,
  });
  if (!policy.success) throw new Error("Invalid semantic generation age or coverage policy");
  const now = Date.now();
  const ageSeconds = (now - Date.parse(manifest.builtAt)) / 1000;
  if (ageSeconds < 0) throw new Error("Semantic generation build time is in the future");
  if (requireFresh && ageSeconds > policy.data.maxAgeSeconds)
    throw new SemanticGenerationError("semantic_generation_too_old", "Semantic generation exceeds the maximum age");

  const { indexedNotes, indexedSections, candidateNotes } = manifest.coverage;
  if (indexedNotes !== manifest.vectors.notes.count || indexedSections !== manifest.vectors.sections.count ||
      indexedNotes > candidateNotes)
    throw new Error("Semantic generation coverage does not match its vector counts");
  if (indexedNotes / candidateNotes < policy.data.minCoveragePercent / 100)
    throw new SemanticGenerationError("semantic_coverage_insufficient", "Semantic generation coverage is below the configured minimum",
      { coverage: semanticCoverage(manifest, policy.data.minCoveragePercent), generation: { id: manifest.generation, builtAt: manifest.builtAt } });
  return { checkedAt: new Date(now).toISOString(), ageSeconds };
}

/** Real coverage, effective threshold and the producer's exclusion reasons. A gap is shown, never absorbed. */
export function semanticCoverage(manifest: ExternalSemanticGeneration["manifest"],
  minCoveragePercent = admissionPolicy.shape.minCoveragePercent.parse(process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT ?? DEFAULT_MIN_COVERAGE_PERCENT)): SemanticCoverage {
  const { indexedNotes, indexedSections, candidateNotes } = manifest.coverage;
  const excludedNotes = manifest.skipped;
  const explained = Object.values(excludedNotes ?? {}).reduce((sum, notes) => sum + notes, 0);
  return { indexedNotes, indexedSections, candidateNotes, coveragePercent: Math.floor(indexedNotes * 1000 / candidateNotes) / 10,
    minCoveragePercent, defaultMinCoveragePercent: DEFAULT_MIN_COVERAGE_PERCENT,
    ...(excludedNotes && { excludedNotes }), unexplainedExcludedNotes: candidateNotes - indexedNotes - explained };
}

async function validateVaultBinding(manifest: ExternalSemanticGeneration["manifest"]): Promise<void> {
  const vault = process.env.OBSIDIAN_VAULT;
  if (!vault || !path.isAbsolute(vault))
    throw new Error("An absolute OBSIDIAN_VAULT is required to validate the semantic generation");
  const canonicalVault = await fs.realpath(vault);
  const stat = await fs.lstat(canonicalVault, { bigint: true });
  if (!stat.isDirectory() || semanticVaultBinding(canonicalVault, stat) !== manifest.vaultBinding)
    throw new Error("Semantic generation vault binding does not match OBSIDIAN_VAULT");
}

function canonicalProvider(provider: string): string {
  return provider === "xenova" ? "transformers" : provider;
}

export async function captureSemanticGenerationPointer() {
  const pointerPath = process.env.SMART_ENV_GENERATION_POINTER;
  if (pointerPath === undefined) return undefined;
  if (!path.isAbsolute(pointerPath)) throw new Error("Expected an absolute semantic generation pointer path");
  const pointerDir = await fs.realpath(path.dirname(pointerPath));
  const pointer = path.join(pointerDir, path.basename(pointerPath));
  const pointerStat = await fs.lstat(pointer, { bigint: true });
  if (!pointerStat.isFile() || pointerStat.size > 128n)
    throw new Error("Invalid semantic generation pointer");
  // Read the pointer once. Everything else is relative to the captured ID.
  const [line = "", tail, extra] = (await fs.readFile(pointer, "utf8")).split("\n");
  if (tail !== "" || extra !== undefined)
    throw new Error("Semantic generation pointer must contain one terminated line");
  const id = line.replace(/^\uFEFF/u, "").replace(/\r$/u, "");
  if (!generationIdPattern.test(id) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu.test(id))
    throw new Error("Invalid semantic generation ID");
  const directory = path.join(pointerDir, "generations", id);
  return { id, directory, device: pointerStat.dev };
}

export async function observeSemanticGeneration(
  { id, directory, device }: NonNullable<Awaited<ReturnType<typeof captureSemanticGenerationPointer>>>,
  previous?: SemanticGenerationObservation,
  agePolicy?: { requireFresh?: boolean },
): Promise<ExternalSemanticGeneration> {
  if (path.relative(directory, await fs.realpath(directory)) !== "")
    throw new Error("Semantic generation directory must not redirect");

  const requiredFile = async (relative: string) => {
    const file = path.join(directory, relative);
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.dev !== device ||
        path.relative(file, await fs.realpath(file)) !== "")
      throw new Error("Semantic generation files must be regular files on the pointer volume");
    return stat;
  };
  const manifestStat = await requiredFile("generation.json");
  if (manifestStat.size > 48n * 1024n * 1024n) throw new Error("Semantic generation manifest is too large");
  const manifestVersion = manifestVersionOf(manifestStat);
  let manifest: ExternalSemanticGeneration["manifest"];
  let manifestDigest: string;
  if (previous?.directory === directory && previous.manifestVersion === manifestVersion) {
    ({ manifest, manifestDigest } = previous);
  } else {
    const manifestText = await fs.readFile(path.join(directory, "generation.json"), "utf8");
    const raw = JSON.parse(manifestText);
    // null: the generation is sealed, but its encoder profile is invalid or unknown.
    manifest = { ...manifestSchema.parse(raw),
      encoderProfile: readGenerationEncoderProfile(raw) ?? (raw?.lockHash === undefined ? undefined : null) };
    manifestDigest = createHash("sha256").update(manifestText).digest("hex");
  }
  // The pointer selects the generation: no typed refusal may name a manifest it did not select.
  if (manifest.generation !== id) throw new Error("Semantic generation id does not match its pointer");
  validateGenerationAdmission(manifest, agePolicy);
  await validateVaultBinding(manifest);
  const { model, fingerprint, vectors } = manifest;
  if (fingerprint !== smartModelFingerprint(model) ||
      fingerprint !== process.env.SMART_ENV_QUERY_FINGERPRINT?.trim())
    throw new Error("Semantic generation fingerprint does not match the pinned query profile");
  const configuredProvider = process.env.QUERY_EMBEDDER?.trim().toLowerCase() || "auto";
  const configuredModel = process.env.QUERY_EMBEDDER_MODEL?.trim();
  const configuredDimensions = process.env.OPENAI_EMBEDDING_DIMENSIONS?.trim();
  if ((configuredProvider !== "auto" && canonicalProvider(configuredProvider) !== canonicalProvider(model.provider_key)) ||
      (configuredModel && configuredModel !== model.model_key) ||
      (model.provider_key === "openai" && configuredDimensions && Number(configuredDimensions) !== model.dimensions))
    throw new Error("Semantic generation does not match the configured query encoder");

  const shards = (await fs.readdir(path.join(directory, "smart_sources")))
    .filter((name) => /^smart_sources(?:_\d+)?\.ajson$/iu.test(name))
    .sort();
  if (!shards.length || shards.length > 256) throw new Error("Unsupported number of semantic generation source files");
  const sourceFiles = shards.map(name => `smart_sources/${name}`);
  const files = [
    "smart_env.json",
    "embedding_models/embedding_models.ajson",
    ...sourceFiles,
    `smart_sources/${fingerprint}`,
    `smart_blocks/${fingerprint}`,
  ];
  const stats = await Promise.all(files.map(requiredFile));
  const rowBytes = BigInt(model.dimensions) * 4n;
  if (stats.at(-2)!.size !== rowBytes * BigInt(vectors.notes.count) ||
      stats.at(-1)!.size !== rowBytes * BigInt(vectors.sections.count))
    throw new Error("Semantic generation vector file size does not match its manifest");
  const cacheKey = createHash("sha256")
    .update(JSON.stringify([
      "external-smart-env-v3-v1",
      directory,
      id,
      manifestDigest,
      manifestVersion,
      files,
      stats.map(({ dev, ino, size, mtimeNs, ctimeNs }) => [dev, ino, size, mtimeNs, ctimeNs].map(String)),
    ]))
    .digest("hex");
  const metadataBytes = stats.slice(0, -2).reduce((sum, file) => sum + file.size, manifestStat.size);
  return { id, directory, cacheKey, sourceFiles, metadataBytes, manifestDigest, manifestVersion, manifest };
}

function manifestVersionOf({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string {
  return [dev, ino, size, mtimeNs, ctimeNs].join(":");
}

// Whether observing the pointer now would read a manifest other than `previous`, without reading it.
export async function semanticGenerationChanged(previous?: SemanticGenerationObservation): Promise<boolean> {
  const pointer = await captureSemanticGenerationPointer();
  if (!pointer) return false;
  return pointer.directory !== previous?.directory || manifestVersionOf(
    await fs.lstat(path.join(pointer.directory, "generation.json"), { bigint: true })) !== previous.manifestVersion;
}

export async function resolveExternalSemanticGeneration(
  previous?: SemanticGenerationObservation,
): Promise<ExternalSemanticGeneration | undefined> {
  const pointer = await captureSemanticGenerationPointer();
  return pointer && observeSemanticGeneration(pointer, previous);
}

export async function readPinnedManifest(generation: ExternalSemanticGeneration): Promise<unknown> {
  const { directory } = generation;
  const manifestText = await fs.readFile(path.join(directory, "generation.json"), "utf8");
  if (createHash("sha256").update(manifestText).digest("hex") !== generation.manifestDigest)
    throw new Error("Semantic generation manifest changed");
  return JSON.parse(manifestText);
}

export async function readExternalSemanticGeneration(generation: ExternalSemanticGeneration) {
  const { directory, manifest: { model, fingerprint, vectors } } = generation;
  const metadataSchema = z.object({
    sources: z.record(z.object({
      sha256: vectorFile.shape.sha256,
      note: z.object({ provenance: z.string().optional() }),
      blocks: z.record(z.object({ provenance: z.string().optional() })),
    })).optional(),
    artifacts: z.record(z.object({ sha256: vectorFile.shape.sha256 })).optional(),
  });
  const { sources, artifacts } = metadataSchema.parse(await readPinnedManifest(generation));
  const sourceProofs = sources ? new Map(Object.entries(sources)) : undefined;
  const checkChecksum = async (file: string, expected: string, kind: "vector" | "source" = "vector") => {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== expected) throw new Error(`Invalid semantic generation ${kind} checksum`);
  };
  await Promise.all([
    checkChecksum(path.join(directory, "smart_sources", fingerprint), vectors.notes.sha256),
    checkChecksum(smartBlockVectorFile(directory, fingerprint), vectors.sections.sha256),
  ]);
  const index = await readSmartEnvV3(directory, {
    blocks: true,
    compactNotes: true,
    expected: {
      fingerprint,
      model,
      noteCount: vectors.notes.count,
      sectionCount: vectors.sections.count,
    },
  });
  if (index?.blocks?.model !== model.model_key || index.blocks.dimensions !== model.dimensions)
    throw new Error("Semantic generation registry does not match its manifest");
  // Preserve structural refusals before checking the producer source seal.
  const verifySources = sourceProofs ? generation.sourceFiles.map(file => {
    const expected = artifacts?.[file]?.sha256;
    if (!expected) throw new Error("Missing semantic generation source verification");
    return { file, expected };
  }) : [];
  await Promise.all(verifySources.map(({ file, expected }) => checkChecksum(path.join(directory, file), expected, "source")));
  if (sourceProofs && (index.notes.length !== sourceProofs.size ||
      index.notes.some(note => !sourceProofs.has(note.notePath))))
    throw new Error("Semantic generation source proofs do not match note vectors");
  return { ...index, blocks: index.blocks, sourceProofs };
}
