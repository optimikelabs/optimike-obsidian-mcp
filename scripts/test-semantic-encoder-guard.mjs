import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import workerThreads from "node:worker_threads";
import { sealGeneration, sourceLine, vectorFiles } from "./semantic-index/generation.mjs";
import { activateGeneration } from "./fixtures/semantic-generation-pointer.mjs";
import { semanticVaultBinding } from "../dist/services/semanticVaultBinding.js";
import { smartModelFingerprint, smartTextHash } from "../dist/services/smartEnvV3.js";
import {
  projectTransformersEncoderProfile, readBitNetHealthProfile, readGenerationEncoderProfile,
  sealedTransformersModels, transformersOverLength,
} from "../dist/services/semanticEncoderProfile.js";

const sha256 = content => createHash("sha256").update(content).digest("hex");
const run = promisify(execFile);
const e5 = "Xenova/multilingual-e5-small";
const spec = sealedTransformersModels[e5];

function seal(profile, overLength = transformersOverLength) {
  const chunking = { overLength };
  return { ...profile, chunking, lockHash: sha256(JSON.stringify({ model: profile.model, identity: profile.identity, chunking })) };
}

async function sealedGeneration(root, vault, id, docs, profile) {
  const directory = path.join(root, "generations", id);
  for (const folder of ["smart_sources", "smart_blocks", "embedding_models"]) await mkdir(path.join(directory, folder), { recursive: true });
  const fingerprint = smartModelFingerprint(profile.model);
  const files = vectorFiles(fingerprint);
  const vector = score => Buffer.from(new Float32Array([score, Math.sqrt(1 - score ** 2)]).buffer);
  const sources = {};
  const notes = [];
  const sections = [];
  const records = docs.map(doc => {
    const lines = doc.content.split("\n");
    const source = { sha256: sha256(doc.content), note: { row: notes.length, readHash: smartTextHash(doc.content) },
      blocks: { "#Part": { row: sections.length, lines: [1, lines.length], readHash: smartTextHash(lines.join("\n")) } } };
    notes.push(vector(doc.score));
    sections.push(vector(doc.score));
    sources[doc.path] = source;
    return sourceLine(doc.path, source, fingerprint);
  });
  await writeFile(path.join(directory, files.notes), Buffer.concat(notes));
  await writeFile(path.join(directory, files.sections), Buffer.concat(sections));
  await writeFile(path.join(directory, "smart_sources/smart_sources.ajson"), records.join(""));
  await sealGeneration(directory, {
    ...seal(profile, "skip inputs that exceed the BitNet context"), fingerprint, builtAt: new Date().toISOString(),
    generation: id, vaultBinding: semanticVaultBinding(vault, await lstat(vault, { bigint: true })),
    stats: { notes: notes.length, sections: sections.length }, sources,
    coverage: { indexedNotes: notes.length, indexedSections: sections.length, candidateNotes: notes.length },
  });
  return fingerprint;
}

// F3: a same-dimension query encoder whose sealed profile differs must never
// be mixed into a sealed generation's hybrid ranking.
test("headless hybrid search refuses a query encoder that differs from the sealed generation", { timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "encoder-guard-")));
  const vault = path.join(root, "vault");
  const model = "synthetic-bitnet";
  const health = { model, model_sha256: "a".repeat(64), dims: 2, max_tokens: 512, query_context: 512,
    document_device: "cpu", query_device: "cpu", runtime: "bitnet.cpp", backend: "cpu", runtime_sha256: "b".repeat(64) };
  let mutant = false;
  const routes = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    routes.push(req.url);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") res.end(JSON.stringify(mutant ? { ...health, model_sha256: "c".repeat(64) } : health));
    else if (req.url === "/bitnet/embed") res.end(JSON.stringify({ model, results: [
      { vector: [1, 0], tokens: 4, truncated: false, prefix_applied: false }] }));
    else res.end(JSON.stringify({ embeddings: [[1, 0]] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // Event ordering, never elapsed time, decides each outcome. The 150 ms semantic grace runs in the lexical
  // worker; this wrapper never lets it expire, so a search that posts a semantic job waits for the job's
  // reply (or returns at once on the "loading" notice of a cold generation load). The job's report to the
  // supervisor, which follows its reply, marks the end of the job.
  const NativeWorker = workerThreads.Worker;
  let semanticPosts = 0;
  let outcome;
  workerThreads.Worker = class extends NativeWorker {
    constructor(url, options) {
      if (url.href.endsWith("/headlessHybridSearchWorker.js")) {
        super(url, options);
        this.semantic = true;
        return;
      }
      super([
        "const { workerData: { url } } = require('node:worker_threads');",
        "const setTimer = globalThis.setTimeout;",
        "globalThis.setTimeout = (callback, ms, ...args) => setTimer(callback, ms === 150 ? 2 ** 31 - 1 : ms, ...args);",
        "import(url);",
      ].join("\n"), { ...options, eval: true, workerData: { ...options?.workerData, url: url.href } });
    }

    postMessage(...args) {
      if (this.semantic) {
        semanticPosts++;
        const worker = this;
        outcome = new Promise(resolve => worker.on("message", function report(message) {
          if (message === "encoding") return;
          worker.off("message", report);
          resolve(message);
        }));
      }
      return super.postMessage(...args);
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    workerThreads.Worker = NativeWorker;
    syncBuiltinESMExports();
  });
  try {
    const docs = [{ path: "Notes/A.md", content: "# A\nAlpha.\n", score: 0.9 }, { path: "Notes/B.md", content: "# B\nBeta.\n", score: 0.1 }];
    for (const doc of docs) {
      await mkdir(path.dirname(path.join(vault, doc.path)), { recursive: true });
      await writeFile(path.join(vault, doc.path), doc.content);
    }
    const fingerprint = await sealedGeneration(root, vault, "sealed", docs, readBitNetHealthProfile(health, model, "rev-1"));
    const pointer = path.join(root, "CURRENT");
    await activateGeneration(pointer, "sealed");
    Object.assign(process.env, {
      OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_HEADLESS_SEARCH: "true", OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
      OBSIDIAN_VAULT: vault, SMART_ENV_GENERATION_POINTER: pointer, SMART_ENV_QUERY_FINGERPRINT: fingerprint,
      QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: model, ENABLE_QUERY_EMBEDDING: "true",
      OLLAMA_BASE_URL: "http://127.0.0.1:" + server.address().port,
    });
    const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
    // One search, then the end of the semantic job it posted: the next search finds the worker idle.
    const search = async () => {
      const posts = semanticPosts;
      const { hybridSearch } = await searchHeadless({ query: "zzqxw", mode: "ranked", responseMode: "compact", page: 1,
        pageSize: 10, maxMatchesPerFile: 1, contextLength: 50, freshRead: true }, { sinceDate: null, untilDate: null });
      assert.equal(semanticPosts, posts + 1, "each search posts one semantic job");
      return { hybridSearch, report: await outcome };
    };
    // The cold search loads the generation; its job verifies the encoder and ends. The loaded generation serves the next one.
    assert.equal((await search()).report.failure, undefined);
    const { hybridSearch: verified, report } = await search();
    assert.equal(report.failure, undefined);
    assert.equal(verified.mode, "hybrid", JSON.stringify(verified));
    assert.equal(verified.generationId, "sealed");
    assert.ok(routes.includes("/health") && routes.includes("/bitnet/embed") && !routes.includes("/api/embed"));

    mutant = true;
    const { hybridSearch: refused, report: refusal } = await search();
    assert.match(refusal.failure.reason, /query_encoder_profile_mismatch/u);
    assert.equal(refused.mode, "lexical", JSON.stringify(refused));
    assert.equal(refused.semanticStatus, "unavailable");
    assert.match(refused.reason, /query_encoder_profile_mismatch/u);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a sealed Transformers profile pins dtype, prefixes, weights and tokenizer", async () => {
  const { verifyExternalSemanticQueryEncoder } = await import("../dist/services/externalSemanticQueryEncoder.js");
  const identity = { revision: spec.revision, modelSha256: spec.weightsSha256, tokenizerSha256: spec.tokenizerSha256,
    dtype: spec.dtype, documentPrefix: "", queryPrefix: "query: ", pooling: "mean", normalization: "L2", queryContext: 512,
    runtime: "onnxruntime-node", backend: "@huggingface/transformers", queryDevice: "cpu", documentDevice: "cpu",
    cpuRuntimeSha256: "d".repeat(64) };
  const profile = { model: { provider_key: "transformers", model_key: e5, dimensions: 384, max_tokens: 512 }, identity };
  const sealed = readGenerationEncoderProfile(seal(profile));
  assert.equal(sealed.provider, "transformers");
  assert.equal(sealed.query.prefix, "query: ");
  assert.equal(sealed.query.runtime.backend, "@huggingface/transformers dtype=q8");
  assert.equal(sealed.tokenizer, "tokenizer.json sha256:" + spec.tokenizerSha256);
  assert.equal(readGenerationEncoderProfile(seal(profile, "skip inputs that exceed the BitNet context")), undefined);

  const unit = Array.from({ length: 384 }, (_, i) => (i ? 0 : 1));
  const declaring = (change, reply) => ({
    readProfile: async () => projectTransformersEncoderProfile({ ...profile, identity: { ...identity, ...change } }),
    encodeQuery: async () => reply,
  });
  for (const change of [{ dtype: "fp32" }, { queryPrefix: "passage: " }, { modelSha256: "e".repeat(64) },
    { tokenizerSha256: "f".repeat(64) }]) {
    await assert.rejects(verifyExternalSemanticQueryEncoder(sealed, declaring(change)),
      { reasonCode: "query_encoder_profile_mismatch" }, JSON.stringify(change));
  }
  const tooLong = await verifyExternalSemanticQueryEncoder(sealed,
    declaring({}, { vector: undefined, tokens: 600, truncated: true, prefix_applied: false, device: "cpu" }));
  await assert.rejects(tooLong("long query"), { reasonCode: "query_encoder_truncated" });
  const accepted = await verifyExternalSemanticQueryEncoder(sealed,
    declaring({}, { vector: unit, tokens: 4, truncated: false, prefix_applied: false, device: "cpu" }));
  assert.deepEqual(await accepted("query"), unit);

  // Local files that differ from the sealed model are refused before loading.
  const modelDir = await mkdtemp(path.join(os.tmpdir(), "encoder-model-"));
  try {
    await mkdir(path.join(modelDir, e5, "onnx"), { recursive: true });
    await writeFile(path.join(modelDir, e5, spec.weightsFile), "not the sealed weights");
    await writeFile(path.join(modelDir, e5, "tokenizer.json"), "{}");
    const { createSealedTransformersEncoder, createTransformersQueryEncoder } = await import("../dist/adapters/embed/transformers.js");
    await assert.rejects(verifyExternalSemanticQueryEncoder(sealed, createTransformersQueryEncoder(modelDir, e5)),
      error => ["query_encoder_profile_mismatch", "query_encoder_profile_unknown"].includes(error.reasonCode));
    await assert.rejects(createSealedTransformersEncoder(modelDir, e5).encode("text"), /sealed model|optional package/u);
    assert.throws(() => createSealedTransformersEncoder(modelDir, "TaylorAI/bge-micro-v2"), /Unknown sealed/u);
  } finally {
    await rm(modelDir, { recursive: true, force: true });
  }
});

// A copy of the built loader over a synthetic install: fixture packages stand in for @huggingface/transformers
// and onnxruntime-node at the module boundary, so the loader hashes real files and no model is downloaded.
async function loaderOverFixtureInstall(root, runtimeFiles, tokenizerStub = false) {
  const hf = path.join(root, "node_modules", "@huggingface", "transformers");
  const ort = path.join(root, "node_modules", "onnxruntime-node");
  const bin = path.join(ort, "bin", "napi-v6", process.platform, process.arch);
  const loader = path.join(root, "dist", "adapters", "embed", "transformers.js");
  for (const directory of [hf, path.join(ort, "dist"), bin, path.dirname(loader), path.join(root, "dist", "services")])
    await mkdir(directory, { recursive: true });
  await writeFile(path.join(hf, "package.json"), JSON.stringify({ name: "@huggingface/transformers", type: "module", main: "index.js" }));
  // The stub tokenizer counts one token per word plus five per ㌚ (NFKC makes it five characters) and, like
  // Transformers.js 4.3.1, raises RangeError on a huge count; one fixed input raises another error.
  await writeFile(path.join(hf, "index.js"), tokenizerStub
    ? "export const env = {};\nexport const calls = [];\nexport const tokenized = [];\nexport async function pipeline(task, model, options) {\n  calls.push(options);\n  const run = async () => ({ data: [1] });\n" +
      "  run.tokenizer = text => {\n    tokenized.push(text.length);\n    if (text === \"fixture: TypeError\") throw new TypeError(\"fixture\");\n" +
      "    const n = 2 + (text.match(/\\S+/g) ?? []).length + 5 * (text.match(/\\u331a/g) ?? []).length;\n" +
      "    if (n > 20000) throw new RangeError(\"Maximum call stack size exceeded\");\n    return { input_ids: { dims: [1, n] } };\n  };\n  return run;\n}\n"
    : "export const env = {};\nexport async function pipeline() { throw new Error(\"fixture\"); }\n");
  await writeFile(path.join(ort, "package.json"), JSON.stringify({ name: "onnxruntime-node", main: "dist/index.js" }));
  await writeFile(path.join(ort, "dist", "index.js"), "module.exports = {};\n");
  for (const [name, content] of Object.entries(runtimeFiles)) await writeFile(path.join(bin, name), content);
  await copyFile(new URL("../dist/adapters/embed/transformers.js", import.meta.url), loader);
  const real = JSON.stringify(new URL("../dist/services/semanticEncoderProfile.js", import.meta.url).href);
  await writeFile(path.join(root, "dist", "services", "semanticEncoderProfile.js"), `export * from ${real};\n` + (tokenizerStub
    ? `import { sealedTransformersModels as sealed } from ${real};\nexport const sealedTransformersModels = { [${JSON.stringify(e5)}]: ` +
      `{ ...sealed[${JSON.stringify(e5)}], weightsSha256: ${JSON.stringify(sha256("weights A"))}, tokenizerSha256: ${JSON.stringify(sha256("{}"))} } };\n` : ""));
  const modelDir = path.join(root, "models");
  await mkdir(path.dirname(path.join(modelDir, e5, spec.weightsFile)), { recursive: true });
  await writeFile(path.join(modelDir, e5, spec.weightsFile), "weights A");
  await writeFile(path.join(modelDir, e5, "tokenizer.json"), "{}");
  return { bin, modelDir, stub: pathToFileURL(path.join(hf, "index.js")).href, ...(await import(pathToFileURL(loader).href)) };
}

test("a failed sealed Transformers load forgets its file hashes", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "encoder-install-")));
  try {
    const { modelDir, createSealedTransformersEncoder } = await loaderOverFixtureInstall(root, { "onnxruntime_binding.node": "binding" });
    const encoder = createSealedTransformersEncoder(modelDir, e5);
    assert.equal((await encoder.profile()).identity.modelSha256, sha256("weights A"));
    await assert.rejects(encoder.encode("text"), /do not match the sealed model/u);
    await writeFile(path.join(modelDir, e5, spec.weightsFile), "weights B");
    assert.equal((await encoder.profile()).identity.modelSha256, sha256("weights B"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an input over the character limit is refused without a tokenizer call, one up to it gets a single direct call", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "encoder-install-")));
  try {
    const { modelDir, stub, createSealedTransformersEncoder } = await loaderOverFixtureInstall(root,
      { "onnxruntime_binding.node": "binding" }, true);
    const { tokenized } = await import(stub);
    const encoder = createSealedTransformersEncoder(modelDir, e5);
    const limit = 4 * 16 * spec.maxTokens;
    // 2 000 000 characters: the stub raises RangeError when asked for 1 000 000 tokens at once.
    const refused = await encoder.encode("w ".repeat(1_000_000));
    assert.ok(refused.tokens > spec.maxTokens && !refused.vector);
    // One character over the limit: refused too, and the tokenizer is never asked.
    assert.equal(await encoder.tokens("w ".repeat(limit / 2) + "w"), spec.maxTokens + 1);
    assert.deepEqual(tokenized, []);
    // Exactly the limit, and under it: the count of one direct call, as on main.
    assert.equal(await encoder.tokens("w ".repeat(limit / 2)), 2 + limit / 2);
    assert.equal(await encoder.tokens("a b\n\n c"), 5);
    assert.deepEqual(tokenized, [limit, 7]);
    // A \v is no whitespace to the normalizer, and a split before it undercounts: no split, one call under the
    // limit, a refusal over it.
    const vt = "développement\v".repeat(400);
    assert.equal(await encoder.tokens("lab > longue:\n" + vt), 2 + 3 + 400);
    assert.equal(await encoder.tokens("lab > longue:\n" + vt + "\u0001".repeat(33_000)), spec.maxTokens + 1);
    assert.deepEqual(tokenized, [limit, 7, 14 + vt.length]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a tokenizer RangeError under the character limit refuses the input as over the context, another error propagates", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "encoder-install-")));
  try {
    const { modelDir, createSealedTransformersEncoder } = await loaderOverFixtureInstall(root,
      { "onnxruntime_binding.node": "binding" }, true);
    const encoder = createSealedTransformersEncoder(modelDir, e5);
    // 24 080 units, under the 32 768-unit limit, so the tokenizer is called and raises RangeError.
    const expanding = "㌚".repeat(24_080);
    assert.ok(expanding.length <= 4 * 16 * spec.maxTokens);
    assert.equal(await encoder.tokens(expanding), spec.maxTokens + 1);
    assert.deepEqual(await encoder.encode(expanding), { tokens: spec.maxTokens + 1 });
    // The encoder stays usable, and any other error reaches the caller.
    assert.equal((await encoder.encode("one note")).tokens, 4);
    await assert.rejects(encoder.tokens("fixture: TypeError"), TypeError);
    await assert.rejects(encoder.encode("fixture: TypeError"), TypeError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the sealed Transformers encoder asks for the CPU device, whatever an unhashed config.json says", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "encoder-install-")));
  try {
    const { modelDir, stub, createSealedTransformersEncoder } = await loaderOverFixtureInstall(root,
      { "onnxruntime_binding.node": "binding" }, true);
    await writeFile(path.join(modelDir, e5, "config.json"), JSON.stringify({ device: "cuda", "transformers.js_config": { device: "webgpu" } }));
    const { calls } = await import(stub);
    const encoder = createSealedTransformersEncoder(modelDir, e5);
    assert.equal((await encoder.encode("one note")).tokens, 4);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { dtype: spec.dtype, device: "cpu", local_files_only: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the CPU runtime identity covers the ONNX Runtime library but no GPU provider library", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "encoder-install-")));
  try {
    const { bin, modelDir, createSealedTransformersEncoder } = await loaderOverFixtureInstall(root,
      { "onnxruntime_binding.node": "binding", "libonnxruntime.so.1": "runtime" });
    const identity = async () => (await createSealedTransformersEncoder(modelDir, e5).profile()).identity.cpuRuntimeSha256;
    const installed = await identity();
    // onnxruntime-node's postinstall adds these on linux/x64 unless the install skips it.
    for (const provider of ["cuda", "shared", "tensorrt"]) await writeFile(path.join(bin, `libonnxruntime_providers_${provider}.so`), provider);
    assert.equal(await identity(), installed);
    await appendFile(path.join(bin, "libonnxruntime.so.1"), " patched");
    assert.notEqual(await identity(), installed);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the producer's transformers backend needs a local model directory and refuses other files", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "encoder-producer-")));
  const vault = path.join(root, "vault");
  const index = path.join(root, "index");
  const modelDir = path.join(root, "models");
  try {
    await mkdir(vault);
    await writeFile(path.join(vault, "Note.md"), "# Note\n" + "Synthetic text. ".repeat(40));
    await mkdir(path.join(modelDir, e5, "onnx"), { recursive: true });
    await writeFile(path.join(modelDir, e5, spec.weightsFile), "not the sealed weights");
    await writeFile(path.join(modelDir, e5, "tokenizer.json"), "{}");
    const producer = (...extra) => run(process.execPath, ["scripts/semantic-index-producer.mjs", "--enable",
      "--backend", "transformers", "--vault", vault, "--index", index, "--revision", spec.revision,
      "--model-sha256", spec.weightsSha256, ...extra]).then(() => assert.fail("The producer must refuse"), error => error.stderr);
    assert.match(await producer("--model", e5), /Missing or invalid required option/u);
    assert.match(await producer("--model", e5, "--model-dir", modelDir, "--endpoint", "http://127.0.0.1:1"),
      /Missing or invalid required option/u);
    assert.match(await producer("--model", "TaylorAI/bge-micro-v2", "--model-dir", modelDir), /requires a sealed model/u);
    assert.match(await producer("--model", e5, "--model-dir", modelDir), /does not match|optional package/u);
    assert.deepEqual(await readdir(path.join(index, "generations")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ONNX Runtime native telemetry is disabled on the main thread before worker threads and in Dockerfiles", async () => {
  const probe = `
    import { Worker } from "node:worker_threads";
    await import(process.argv[1]);
    const mainValue = process.env.ORT_DISABLE_TELEMETRY ?? null;
    const workerValue = await new Promise((resolve, reject) => {
      const worker = new Worker(
        'import { parentPort } from "node:worker_threads"; parentPort.postMessage(process.env.ORT_DISABLE_TELEMETRY ?? null);',
        { eval: true },
      );
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    console.log(JSON.stringify({ mainValue, workerValue }));
  `;
  const cleanEnv = { ...process.env };
  delete cleanEnv.ORT_DISABLE_TELEMETRY;
  const emptyCwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "ort-probe-")));
  try {
    for (const moduleFile of [
      pathToFileURL(path.resolve("dist/adapters/embed/transformers.js")).href,
      pathToFileURL(path.resolve("dist/services/headlessVaultSearch.js")).href,
    ]) {
      const { stdout } = await run(process.execPath, ["--input-type=module", "-e", probe, moduleFile], { env: cleanEnv, cwd: emptyCwd });
      assert.deepEqual(JSON.parse(stdout.trim()), { mainValue: "1", workerValue: "1" }, moduleFile);
    }
    const transformersUrl = pathToFileURL(path.resolve("dist/adapters/embed/transformers.js")).href;
    const blankEnv = { ...cleanEnv, ORT_DISABLE_TELEMETRY: "   " };
    const blankRes = await run(process.execPath, ["--input-type=module", "-e", probe, transformersUrl], { env: blankEnv, cwd: emptyCwd });
    assert.deepEqual(JSON.parse(blankRes.stdout.trim()), { mainValue: "1", workerValue: "1" });
    const optInEnv = { ...cleanEnv, ORT_DISABLE_TELEMETRY: "0" };
    const optInRes = await run(process.execPath, ["--input-type=module", "-e", probe, transformersUrl], { env: optInEnv, cwd: emptyCwd });
    assert.deepEqual(JSON.parse(optInRes.stdout.trim()), { mainValue: "0", workerValue: "0" });
  } finally {
    await rm(emptyCwd, { recursive: true, force: true });
  }
  for (const dockerfile of ["Dockerfile", "scripts/headless-create-confinement/Dockerfile"]) {
    const content = await readFile(dockerfile, "utf8");
    assert.match(content, /^ENV\s+ORT_DISABLE_TELEMETRY=1\s*$/mu, dockerfile);
  }
});
