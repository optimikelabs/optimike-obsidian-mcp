import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExternalSemanticQueryEncoder } from "../../services/externalSemanticQueryEncoder.js";
import {
  projectTransformersEncoderProfile, sealedTransformersModels, type TransformersProducerProfile,
} from "../../services/semanticEncoderProfile.js";

type EmbedFunction = (text: string) => Promise<number[]>;

// Query-side profile of the Smart Connections built-in models (Smart Environment
// transformers_v4 adapter). A query must reuse the exact pooling, normalisation,
// prefix and revision of the stored document vectors, so unknown models are refused.
type TransformersModelProfile = {
  revision?: string;
  pooling: "mean" | "cls";
  normalize: boolean;
  queryPrefix: string;
};

const TRANSFORMERS_MODELS: Record<string, TransformersModelProfile> = {
  "TaylorAI/bge-micro-v2": { pooling: "mean", normalize: true, queryPrefix: "" },
  "Snowflake/snowflake-arctic-embed-xs": {
    pooling: "cls",
    normalize: true,
    queryPrefix: "Represent this sentence for searching relevant passages: ",
  },
  "Snowflake/snowflake-arctic-embed-s": {
    revision: "e596f507467533e48a2e17c007f0e1dacc837b33",
    pooling: "cls",
    normalize: true,
    queryPrefix: "Represent this sentence for searching relevant passages: ",
  },
  "Xenova/multilingual-e5-small": { pooling: "mean", normalize: true, queryPrefix: "query: " },
  "onnx-community/granite-embedding-97m-multilingual-r2-ONNX": {
    revision: "536a9f241cb3f02a9c5995a1e708c784bd274859",
    pooling: "cls",
    normalize: true,
    queryPrefix: "",
  },
  "onnx-community/DenseOn-ONNX": {
    revision: "8606070c911ab26c582ce23db387abd3885541f2",
    pooling: "cls",
    normalize: true,
    queryPrefix: "query: ",
  },
};

const TRANSFORMERS_PACKAGE = "@huggingface/transformers";

// fp32 reproduces Smart Connections scores exactly; q8 drifts enough to reorder the top 3.
const DTYPE = "fp32";

const assertPackageInstalled = (): void => {
  try {
    import.meta.resolve(TRANSFORMERS_PACKAGE);
  } catch {
    throw new Error(
      `The Smart Connections built-in model needs the optional package ${TRANSFORMERS_PACKAGE}. ` +
        `Install it next to the MCP (npm install ${TRANSFORMERS_PACKAGE}), or use QUERY_EMBEDDER=ollama or openai.`,
    );
  }
};

type FeatureExtractor = (
  text: string,
  options: { pooling: "mean" | "cls"; normalize: boolean },
) => Promise<{ data: ArrayLike<number> }>;

const embedderCache = new Map<string, EmbedFunction>();

export const getEmbedder = async (model: string): Promise<EmbedFunction> => {
  const modelId = model?.trim();
  const profile = modelId ? TRANSFORMERS_MODELS[modelId] : undefined;
  if (!modelId || !profile) {
    throw new Error(
      `Unsupported Smart Connections built-in model "${modelId ?? ""}": its query profile is unknown.`,
    );
  }
  assertPackageInstalled();

  const offline = process.env.MCP_SHADOW_INTERNAL_WORKER === "1" && process.permission &&
    !process.permission.has("fs.write") ? process.env.MCP_SHADOW_MODEL_ROOT : undefined;
  const cached = embedderCache.get(modelId);
  if (cached) return cached;

  // The model is loaded on the first query only: diagnostics stay cheap and offline.
  let extractor: Promise<FeatureExtractor> | null = null;
  const loadExtractor = (): Promise<FeatureExtractor> => {
    extractor ??= (async () => {
      const { env, pipeline } = (await import(TRANSFORMERS_PACKAGE)) as {
        env: { localModelPath: string; allowRemoteModels: boolean; useFSCache: boolean };
        pipeline: (task: string, model: string, options: Record<string, unknown>) => Promise<FeatureExtractor>;
      };
      if (offline) {
        env.localModelPath = offline;
        env.allowRemoteModels = false;
        env.useFSCache = false;
      }
      return pipeline("feature-extraction", modelId, {
        dtype: DTYPE,
        ...(offline && { local_files_only: true }),
        ...(profile.revision ? { revision: profile.revision } : {}),
      });
    })().catch((error) => {
      extractor = null;
      throw error;
    });
    return extractor;
  };

  const embed: EmbedFunction = async (text: string) => {
    const input = text.trim();
    if (!input) return [];
    const run = await loadExtractor();
    const output = await run(profile.queryPrefix + input, {
      pooling: profile.pooling,
      normalize: profile.normalize,
    });
    return Array.from(output.data);
  };

  embedderCache.set(modelId, embed);
  return embed;
};

async function fileSha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// ONNX Runtime loads a shared provider library (CUDA, TensorRT and their bridge) only for a session that
// asks for that provider; the CPU path never does. onnxruntime-node's postinstall adds three of them to the
// binding's directory on linux/x64, unless the install skips it, so they stay outside the identity.
const SHARED_PROVIDER = /^(?:lib)?onnxruntime_providers_\w+\.(?:so|dll|dylib)$/u;

// The N-API binding loads the ONNX Runtime library beside it, which may load the DLLs shipped there on Windows:
// the CPU runtime identity covers every other file of the binding's directory, by name and content.
async function runtimeSha256(binding: string): Promise<string> {
  const directory = path.dirname(binding);
  const names = (await readdir(directory)).filter(name => !SHARED_PROVIDER.test(name)).sort();
  if (!names.includes(path.basename(binding))) throw new Error("The ONNX Runtime binding is missing");
  const hash = createHash("sha256");
  for (const name of names) hash.update(name + "\0" + await fileSha256(path.join(directory, name)) + "\n");
  return hash.digest("hex");
}

type SealedPipeline = FeatureExtractor & { tokenizer: (text: string) => { input_ids: { dims: number[] } } };

// A producer generation may seal one of these models. The weights come only
// from modelDir, are hashed before loading and run with the sealed dtype.
export function createSealedTransformersEncoder(modelDir: string, modelId: string) {
  const spec = sealedTransformersModels[modelId];
  if (!spec || !path.isAbsolute(modelDir)) throw new Error("Unknown sealed Transformers model or relative model directory");
  const root = path.join(modelDir, modelId);
  let profile: Promise<TransformersProducerProfile> | undefined;
  let extractor: Promise<SealedPipeline> | undefined;
  const readProfile = () => profile ??= (async () => {
    assertPackageInstalled();
    const transformers = fileURLToPath(import.meta.resolve(TRANSFORMERS_PACKAGE));
    const ort = createRequire(transformers).resolve("onnxruntime-node");
    const binding = path.resolve(path.dirname(ort), "..", "bin", "napi-v6", process.platform, process.arch,
      "onnxruntime_binding.node");
    return {
      model: { provider_key: "transformers", model_key: modelId, dimensions: spec.dimensions, max_tokens: spec.maxTokens },
      identity: {
        revision: spec.revision,
        modelSha256: await fileSha256(path.join(root, spec.weightsFile)),
        tokenizerSha256: await fileSha256(path.join(root, "tokenizer.json")),
        dtype: spec.dtype, documentPrefix: spec.documentPrefix, queryPrefix: spec.queryPrefix,
        pooling: spec.pooling, normalization: "L2", queryContext: spec.maxTokens,
        runtime: "onnxruntime-node", backend: TRANSFORMERS_PACKAGE, queryDevice: "cpu", documentDevice: "cpu",
        cpuRuntimeSha256: await runtimeSha256(binding),
      },
    } as const;
  })().catch(error => { profile = undefined; throw error; });
  const load = () => extractor ??= (async () => {
    const { identity } = await readProfile();
    if (identity.modelSha256 !== spec.weightsSha256 || identity.tokenizerSha256 !== spec.tokenizerSha256)
      throw new Error("Local Transformers model files do not match the sealed model");
    const { env, pipeline } = (await import(TRANSFORMERS_PACKAGE)) as {
      env: object; pipeline: (task: string, model: string, options: object) => Promise<SealedPipeline>;
    };
    Object.assign(env, { localModelPath: modelDir, allowRemoteModels: false, useFSCache: false });
    // The sealed identity covers only the CPU runtime library: an unhashed local config.json must not pick another device.
    return pipeline("feature-extraction", modelId, { dtype: spec.dtype, device: "cpu", local_files_only: true });
    // A failed load forgets the file hashes too: the next load hashes the files it will read.
  })().catch(error => { extractor = undefined; profile = undefined; throw error; });

  // Transformers.js 4.3.1 spreads every token of an input into one array push: a very long note raises RangeError
  // instead of being refused. No vocabulary piece holds "▁" after its first character, so the Unigram lattice breaks
  // at every space and an input cut where a whitespace run starts counts exactly, chunk by chunk. A word of
  // CHUNK non-control characters holds more than maxTokens tokens: a piece spans at most 16 characters and, assumed
  // rather than proved, a normalizer rule maps at most 4 characters to one. Past maxTokens the count is a lower bound.
  const CHUNK = 4 * 16 * spec.maxTokens;
  const space = /[ \t\n\r]/u;
  async function count(input: string): Promise<number> {
    const { tokenizer } = await load();
    const one = (text: string) => tokenizer(text).input_ids.dims.at(-1)!;
    let total = 2;
    for (let start = 0; start < input.length;) {
      let end = input.length;
      if (end - start > CHUNK) for (end = start + CHUNK; end > start && !(space.test(input[end]!) && !space.test(input[end - 1]!)); end--);
      if (end === start) {
        const word = /^\s*\S*/u.exec(input.slice(start))![0];
        if (word.replace(/\p{Cc}/gu, "").length >= CHUNK) return spec.maxTokens + 1;
        end = start + word.length;
      }
      total += one(input.slice(start, end)) - 2;
      if (total > spec.maxTokens) return total;
      start = end;
    }
    return total;
  }

  return {
    profile: readProfile,
    tokens: count,
    // An input over the model context is refused before inference.
    async encode(input: string): Promise<{ tokens: number; vector?: number[] }> {
      const run = await load();
      const tokens = await count(input);
      if (tokens > spec.maxTokens) return { tokens };
      const output = await run(input, { pooling: spec.pooling, normalize: true });
      return { tokens, vector: Array.from(output.data) };
    },
  };
}

export function createTransformersQueryEncoder(modelDir: string, modelId: string): ExternalSemanticQueryEncoder {
  const encoder = createSealedTransformersEncoder(modelDir, modelId);
  return {
    readProfile: async () => projectTransformersEncoderProfile(await encoder.profile()),
    async encodeQuery(query) {
      const input = sealedTransformersModels[modelId]!.queryPrefix + query;
      const { tokens, vector } = await encoder.encode(input);
      return { vector, tokens, truncated: !vector, prefix_applied: false, device: "cpu",
        input_sha256: createHash("sha256").update(input).digest("hex") };
    },
  };
}
