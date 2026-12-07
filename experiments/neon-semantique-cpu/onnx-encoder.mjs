import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

export const PROFILES = {
  "Xenova/multilingual-e5-small": {
    provider: "transformers",
    model: "Xenova/multilingual-e5-small",
    revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    dtype: "q8",
    dims: 384,
    maxTokens: 512,
    pooling: "mean",
    normalize: true,
    queryPrefix: "query: ",
    documentPrefix: "",
    onnxRelPath: "onnx/model_quantized.onnx",
    tokenizerRelPath: "tokenizer.json",
  },
  "TaylorAI/bge-micro-v2": {
    provider: "transformers",
    model: "TaylorAI/bge-micro-v2",
    revision: "3edf6d7de0faa426b09780416fe61009f26ae589",
    dtype: "q8",
    dims: 384,
    maxTokens: 512,
    pooling: "mean",
    normalize: true,
    queryPrefix: "",
    documentPrefix: "",
    onnxRelPath: "onnx/model_quantized.onnx",
    tokenizerRelPath: "tokenizer.json",
  },
};

export function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function sha256File(filePath) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) h.update(chunk);
  return h.digest("hex");
}

export function readProcMem() {
  const s = readFileSync("/proc/self/status", "utf8");
  const get = (k) => Number((s.match(new RegExp(`^${k}:\\s+(\\d+)`, "m")) || [])[1] || 0);
  return {
    vmHwmMiB: +(get("VmHWM") / 1024).toFixed(1),
    vmRssMiB: +(get("VmRSS") / 1024).toFixed(1),
    heapUsedMiB: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
  };
}

export function canonicalProfileDigest(profile) {
  const ordered = {
    version: 1,
    provider: profile.provider,
    model: profile.model,
    revision: profile.revision,
    dtype: profile.dtype,
    dims: profile.dims,
    maxTokens: profile.maxTokens,
    pooling: profile.pooling,
    normalize: profile.normalize,
    queryPrefix: profile.queryPrefix,
    documentPrefix: profile.documentPrefix,
    weightsSha256: profile.weightsSha256,
    tokenizerSha256: profile.tokenizerSha256,
    runtimeSha256: profile.runtimeSha256,
  };
  return sha256Text(JSON.stringify(ordered));
}

async function findOnnxRuntimeSha256() {
  const base = path.join(process.env.NEON_NODE_MODULES || path.resolve(process.env.HOME, "neonsem-2026-12-07/node_modules"),
    "onnxruntime-node/bin/napi-v6/linux", process.arch === "arm64" ? "arm64" : "x64", "onnxruntime_binding.node");
  return sha256File(base);
}

export async function createOnnxEncoder({
  modelId = "Xenova/multilingual-e5-small",
  cacheDir = process.env.HF_HOME,
  offline = true,
  overrideProfile = {},
} = {}) {
  const base = PROFILES[modelId];
  if (!base) throw new Error(`Unsupported ONNX model: ${modelId}`);
  const cfg = { ...base, ...overrideProfile };

  const { env, pipeline } = await import("@huggingface/transformers");
  env.cacheDir = cacheDir;
  if (offline) {
    env.allowRemoteModels = false;
    env.localModelPath = cacheDir;
  }

  const extractor = await pipeline("feature-extraction", cfg.model, {
    dtype: cfg.dtype,
    ...(offline ? { local_files_only: true } : {}),
  });

  const modelDir = path.join(cacheDir, cfg.model);
  const weightsPath = path.join(modelDir, cfg.onnxRelPath);
  const tokenizerPath = path.join(modelDir, cfg.tokenizerRelPath);
  const [weightsSha256, tokenizerSha256, runtimeSha256] = await Promise.all([
    sha256File(weightsPath),
    sha256File(tokenizerPath),
    findOnnxRuntimeSha256(),
  ]);

  const profile = {
    version: 1,
    provider: cfg.provider,
    model: cfg.model,
    revision: cfg.revision,
    dtype: cfg.dtype,
    dims: cfg.dims,
    maxTokens: cfg.maxTokens,
    pooling: cfg.pooling,
    normalize: cfg.normalize,
    queryPrefix: cfg.queryPrefix,
    documentPrefix: cfg.documentPrefix,
    weightsSha256: overrideProfile.weightsSha256 ?? weightsSha256,
    tokenizerSha256: overrideProfile.tokenizerSha256 ?? tokenizerSha256,
    runtimeSha256,
  };
  profile.profileSha256 = canonicalProfileDigest(profile);

  async function encodeRaw(fullText) {
    const tok = extractor.tokenizer(fullText, { truncation: false });
    const tokens = tok.input_ids.dims[1];
    if (tokens > cfg.maxTokens) {
      return { vector: null, tokens, truncated: true };
    }
    const out = await extractor(fullText, { pooling: cfg.pooling, normalize: cfg.normalize });
    const vector = Array.from(out.data);
    return { vector, tokens, truncated: false, inputSha256: sha256Text(fullText) };
  }

  return {
    profile,
    async encodeDocument(text) {
      return encodeRaw(cfg.documentPrefix + text);
    },
    async encodeQuery(text) {
      return encodeRaw(cfg.queryPrefix + text);
    },
    async encodeExact(fullText) {
      return encodeRaw(fullText);
    },
    async dispose() {
      if (typeof extractor.dispose === "function") await extractor.dispose();
    },
  };
}
