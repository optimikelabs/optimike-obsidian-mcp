import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, symlink, unlink, utimes, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { activateGeneration } from "./fixtures/semantic-generation-pointer.mjs";
import { fitsSemanticGenerationBudget, readExternalSemanticGeneration, resolveExternalSemanticGeneration } from "../dist/services/externalSemanticGeneration.js";
import { readSmartEnvV3, smartTextHash } from "../dist/services/smartEnvV3.js";
import { fuseHybrid } from "../dist/services/headlessHybridSearch.js";
import { bitnetClient } from "./semantic-index/bitnet.mjs";
import { scanBootstrap } from "./semantic-index/bootstrap.mjs";
import { describeArtifact, sourceFile, sourceLine } from "./semantic-index/generation.mjs";
import { selectSmartEnvBlocks } from "./semantic-index/smart-env-selection.mjs";
import { inventory, lineWindows } from "./semantic-index/vault.mjs";
import { pruneGenerations, runIndexService } from "./semantic-index/service.mjs";

const cli = fileURLToPath(new URL("./semantic-index-producer.mjs", import.meta.url));
const model = "fixture-model";
const weights = "a".repeat(64);
const fixtureQueryPrefix = "Instruct: Given a search query, retrieve relevant documents that answer the query\nQuery: ";
const hash = input => createHash("sha256").update(input).digest("hex");
const note = text => `# Heading\n\n${text}\n`;
const producerTimeout = Number(process.env.SEMANTIC_INDEX_TEST_TIMEOUT_MS ?? 20_000);
assert.ok(Number.isInteger(producerTimeout) && producerTimeout > 0 && producerTimeout <= 2 ** 31 - 1,
  "SEMANTIC_INDEX_TEST_TIMEOUT_MS must be a positive timer delay in milliseconds");

async function fixture(t, env = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "semantic-index-test-"));
  const vault = path.join(root, "vault");
  const index = path.join(root, "index");
  await mkdir(vault);
  const health = {
    model, dims: 2, max_tokens: 256, model_sha256: weights, document_device: "cuda", query_device: "cpu",
    query_context: 128, runtime: "fixture", backend: "fixture", runtime_sha256: "b".repeat(64),
    gpu_worker_sha256: "c".repeat(64), gpu_model_sha256: "d".repeat(64),
  };
  const requests = [];
  const queryRequests = [];
  const httpRequests = [];
  const batches = [];
  let beforeEncode;
  let beforeEncodeMatches;
  let transformRow = row => row;
  let transformQueryRow = row => row;
  let refuseBatch = () => false;
  let serviceBusy = false;
  const server = createServer(async (req, res) => {
    httpRequests.push(req.url);
    res.setHeader("content-type", "application/json");
    try {
      if (req.method === "GET" && req.url === "/health") return res.end(JSON.stringify(health));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(req.method, "POST");
      assert.equal(body.model, model);
      if (req.url === "/bitnet/embed" && body.purpose !== "document") {
        queryRequests.push(body);
        assert.deepEqual(Object.keys(body), ["model", "input"]);
        if (serviceBusy) {
          res.statusCode = Number.isInteger(serviceBusy) ? serviceBusy : 503;
          return res.end(JSON.stringify({ error: "busy" }));
        }
        const row = transformQueryRow({
          vector: [0, 1],
          tokens: 9,
          truncated: false,
          prefix_applied: false,
          device: health.query_device,
          input_sha256: hash(body.input),
        });
        return res.end(JSON.stringify({ model, results: [row] }));
      }
      assert.equal(req.url, health.document_device === "cuda" ? "/bitnet/embed-batch" : "/bitnet/embed");
      const items = body.items ?? [body];
      assert.ok(items.length >= 1 && items.length <= 4);
      batches.push(items);
      for (const item of items) {
        assert.equal(item.purpose, "document");
        assert.equal(item.entity_kind, item.source_path.includes("#") ? "block" : "source");
        requests.push(item);
      }
      if (beforeEncode && beforeEncodeMatches(items)) {
        const callback = beforeEncode;
        beforeEncode = undefined;
        await callback();
      }
      if (serviceBusy) {
        res.statusCode = 503;
        return res.end(JSON.stringify({ error: "busy" }));
      }
      if (refuseBatch(items)) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: "input too large" }));
      }
      const cuda = health.document_device === "cuda";
      const results = items.map(item => transformRow({
        vector: parseInt(hash(item.input)[0], 16) % 2 ? [0, 1] : [1, 0],
        tokens: 3,
        truncated: false,
        // BitNet's native CPU encoder returns the worker result. Device and
        // provenance fields are added to the audit log, not the response.
        ...(cuda && { device: "cuda" }),
      }, item));
      res.end(JSON.stringify({ model, results, ...(!cuda && { embeddings: results.map(row => row.vector) }) }));
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  function launch(...args) {
    const { promise, resolve } = Promise.withResolvers();
    const child = execFile(process.execPath, [
      "--disable-warning=ExperimentalWarning", cli,
      "--vault", vault, "--index", index, "--endpoint", `http://127.0.0.1:${server.address().port}`,
      "--model", model, "--revision", "fixture-revision", "--model-sha256", weights,
      "--min-note-chars", "1", "--min-block-chars", "0", ...args,
    ], {
      timeout: producerTimeout,
      windowsHide: true,
      env: { ...process.env, OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "", ...env },
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    return { child, result: promise };
  }
  const start = (...args) => launch("--enable", ...args);
  async function run(...args) {
    const result = await start(...args).result;
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  }
  async function fail(pattern, ...args) {
    const result = await start(...args).result;
    assert.equal(result.error?.code, 1);
    assert.match(result.stderr, pattern);
  }
  const put = (name, text) => writeFile(path.join(vault, name), text, "utf8");
  const current = async () => {
    const raw = await readFile(path.join(index, "CURRENT"), "utf8");
    assert.equal(raw, raw.trim() + "\n");
    return raw.slice(0, -1);
  };
  const generation = id => path.join(index, "generations", id);
  const manifest = async id => JSON.parse(await readFile(path.join(generation(id), "generation.json"), "utf8"));
  async function load(id) {
    const { fingerprint, model, vectors } = await manifest(id);
    return readSmartEnvV3(generation(id), {
      blocks: true, expected: { fingerprint, model, noteCount: vectors.notes.count, sectionCount: vectors.sections.count },
    });
  }
  const state = async () => JSON.parse(await readFile(path.join(index, "SERVICE.json"), "utf8")
    .catch(error => { if (error.code !== "ENOENT") throw error; return "null"; }));
  async function until(predicate) {
    const events = watch(index, { signal: AbortSignal.timeout(15_000) });
    try {
      const status = await state();
      if (status && predicate(status)) return status;
      for await (const { filename } of events) {
        if (filename && filename !== "SERVICE.json") continue;
        const next = await state();
        if (next && predicate(next)) return next;
      }
    } finally {
      await events.return();
    }
    assert.fail("Service observation never matched: " + JSON.stringify(await state()));
  }
  async function withService(callback, ...args) {
    const service = start("service", "--poll-ms", "50", "--debounce-ms", "50", ...args);
    try {
      await callback(service);
    } finally {
      service.child.kill("SIGKILL");
      await service.result;
    }
  }
  return {
    root, vault, index, requests, queryRequests, httpRequests, batches, health, launch, start, run, fail, put, current, generation, manifest, load,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    withService, until,
    beforeEncode(callback, matches = () => true) {
      beforeEncode = callback;
      beforeEncodeMatches = matches;
    },
    transformRow(callback) { transformRow = callback; },
    transformQueryRow(callback) { transformQueryRow = callback; },
    refuseBatch(callback) { refuseBatch = callback; },
    setBusy(value) { serviceBusy = value; },
  };
}

test("without --enable the producer refuses before creating an index or contacting the encoder", async t => {
  const f = await fixture(t);
  const bytes = note("The producer must leave this file untouched.");
  await f.put("Read only.md", bytes);
  for (const mode of [[], ["service"], ["bootstrap", "--from-smart-env", f.vault]]) {
    const { error, stderr } = await f.launch(...mode).result;
    assert.deepEqual(await readdir(f.root), ["vault"]);
    assert.deepEqual(f.httpRequests, []);
    assert.equal(await readFile(path.join(f.vault, "Read only.md"), "utf8"), bytes);
    assert.equal(error?.code, 1);
    assert.match(stderr, /requires --enable/u);
  }
});

function isolateReaderEnv(t, vault) {
  const env = ["SMART_ENV_GENERATION_POINTER", "SMART_ENV_QUERY_FINGERPRINT", "OBSIDIAN_VAULT",
    "SMART_ENV_GENERATION_MAX_AGE_SECONDS", "SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT",
    "QUERY_EMBEDDER", "QUERY_EMBEDDER_MODEL", "OPENAI_EMBEDDING_DIMENSIONS"];
  const saved = new Map(env.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of env) delete process.env[key];
  process.env.OBSIDIAN_VAULT = vault;
}

test("the opt-in reader pins and validates the producer's generation", async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);

  await f.put("Published.md", note("A synthetic vector."));
  const { generation: id } = await f.run();
  const { fingerprint } = await f.manifest(id);
  process.env.SMART_ENV_QUERY_FINGERPRINT = fingerprint;
  assert.equal(await resolveExternalSemanticGeneration(), undefined);

  const pointer = path.join(f.index, "CURRENT");
  process.env.SMART_ENV_GENERATION_POINTER = pointer;
  const generation = await resolveExternalSemanticGeneration();
  assert.equal(generation.id, id);
  const snapshot = await readExternalSemanticGeneration(generation);
  assert.deepEqual(snapshot.notes.map(row => row.notePath), ["Published.md"]);
  assert.ok(snapshot.blocks.refs.length > 0);

  process.env.SMART_ENV_QUERY_FINGERPRINT = "mf_wrong";
  await assert.rejects(resolveExternalSemanticGeneration, /pinned query profile/u);
  process.env.SMART_ENV_QUERY_FINGERPRINT = fingerprint;

  await writeFile(pointer, id, "utf8");
  await assert.rejects(resolveExternalSemanticGeneration, /one terminated line/u);
  const vectorFile = path.join(f.generation(id), "smart_sources", fingerprint);
  const changed = await readFile(vectorFile);
  changed[0] ^= 1;
  await writeFile(vectorFile, changed);
  await assert.rejects(readExternalSemanticGeneration(generation), /vector checksum/u);
});

test("external query encoding requires a matching profile and validates every encoded input and vector", async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  Object.assign(f.health, {
    openblas_dll_sha256: "e".repeat(64), flash_attention: false, blas_attention: true, clear_kv_data: true,
  });
  await f.put("Published.md", note("A synthetic vector."));
  const { generation: id } = await f.run();
  const manifest = await f.manifest(id);
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  process.env.SMART_ENV_QUERY_FINGERPRINT = manifest.fingerprint;
  const { encoderProfile: expected } = (await resolveExternalSemanticGeneration()).manifest;
  const { createBitNetQueryEncoder } = await import("../dist/adapters/embed/bitnet.js");
  const { verifyExternalSemanticQueryEncoder } = await import("../dist/services/externalSemanticQueryEncoder.js");
  const encoder = createBitNetQueryEncoder(f.endpoint, model, { revision: "fixture-revision" });
  const refuse = (call, reasonCode, retryable = false) =>
    assert.rejects(call, { name: "SemanticQueryEncoderError", reasonCode, retryable });
  const manifestFile = path.join(f.generation(id), "generation.json");
  await writeFile(manifestFile, JSON.stringify({
    ...manifest, identity: { ...manifest.identity, queryPrefix: "Altered without updating the seal." },
  }));
  const unsealed = (await resolveExternalSemanticGeneration()).manifest.encoderProfile;
  const metadataRequests = f.httpRequests.length;
  await refuse(() => verifyExternalSemanticQueryEncoder(unsealed, encoder), "generation_encoder_profile_unknown");
  assert.equal(f.httpRequests.length, metadataRequests);
  const { model: oldModel, chunking } = manifest;
  const identity = { ...manifest.identity, queryPrefix: "A distinct sealed query prefix: " };
  await writeFile(manifestFile, JSON.stringify({
    ...manifest, identity, lockHash: hash(JSON.stringify({ model: oldModel, identity, chunking })),
  }));
  const alternate = await resolveExternalSemanticGeneration();
  assert.equal(alternate.manifest.fingerprint, manifest.fingerprint);
  assert.equal(alternate.manifest.encoderProfile.query.prefix, identity.queryPrefix);
  const cudaIdentity = { ...manifest.identity, queryDevice: "cuda" };
  await writeFile(manifestFile, JSON.stringify({
    ...manifest, identity: cudaIdentity, lockHash: hash(JSON.stringify({ model: oldModel, identity: cudaIdentity, chunking })),
  }));
  const { encoderProfile: cudaProfile } = (await resolveExternalSemanticGeneration()).manifest;
  await writeFile(manifestFile, JSON.stringify(manifest));

  for (const [patch, reasonCode] of [
    [{ runtime_sha256: undefined }, "query_encoder_profile_unknown"],
    [{ model_sha256: "f".repeat(64) }, "query_encoder_profile_mismatch"],
    [{ runtime: "new-runtime" }, "query_encoder_profile_mismatch"],
    [{ backend: "new-backend" }, "query_encoder_profile_mismatch"],
    [{ runtime_sha256: "f".repeat(64) }, "query_encoder_profile_mismatch"],
    [{ openblas_dll_sha256: "f".repeat(64) }, "query_encoder_profile_mismatch"],
    [{ flash_attention: true }, "query_encoder_profile_mismatch"],
    [{ blas_attention: false }, "query_encoder_profile_mismatch"],
  ]) {
    const original = Object.fromEntries(Object.keys(patch).map(key => [key, f.health[key]]));
    Object.assign(f.health, patch);
    await refuse(async () => {
      const embed = await verifyExternalSemanticQueryEncoder(expected, encoder);
      await embed("Synthetic query");
    }, reasonCode);
    assert.equal(f.queryRequests.length, 0, JSON.stringify(patch));
    Object.assign(f.health, original);
  }
  // Recorded from the same fixture before changing the reader's profile projection.
  assert.equal(manifest.lockHash, "38a4e7bfe58da3fc4baf74ac26ca07e5aaaef0e7ec378ce3a8bff754597e82d1");
  assert.deepEqual(expected, {
    version: 1,
    provider: "ollama",
    model,
    dimensions: 2,
    revision: "fixture-revision",
    modelSha256: weights,
    tokenizer: "GGUF Gemma 3 vocabulary, llama_tokenize with special tokens, BOS and EOS",
    pooling: "last causal token (EOS)",
    normalization: "L2",
    document: {
      prefix: "",
      prefixApplications: 0,
      context: 256,
      truncation: "reject",
      weightsSha256: "d".repeat(64),
      runtime: {
        runtime: "fixture", backend: "fixture", device: "cuda", binarySha256: "c".repeat(64),
        blasSha256: null, flashAttention: false, blasAttention: true,
      },
    },
    query: {
      prefix: fixtureQueryPrefix,
      prefixApplications: 1,
      context: 128,
      truncation: "reject",
      weightsSha256: weights,
      runtime: {
        runtime: "fixture", backend: "fixture", device: "cpu", binarySha256: "b".repeat(64),
        blasSha256: "e".repeat(64), flashAttention: false, blasAttention: true,
      },
    },
  });
  assert.deepEqual(expected, await encoder.readProfile());
  await refuse(() => verifyExternalSemanticQueryEncoder(alternate.manifest.encoderProfile, encoder),
    "query_encoder_profile_mismatch");
  f.health.query_device = "cuda";
  await verifyExternalSemanticQueryEncoder(cudaProfile, encoder);
  const oldWorker = f.health.gpu_worker_sha256;
  f.health.gpu_worker_sha256 = "f".repeat(64);
  await refuse(() => verifyExternalSemanticQueryEncoder(cudaProfile, encoder), "query_encoder_profile_mismatch");
  Object.assign(f.health, { query_device: "cpu", gpu_worker_sha256: oldWorker });
  const otherRevision = createBitNetQueryEncoder(f.endpoint, model, { revision: "other-revision" });
  await refuse(() => verifyExternalSemanticQueryEncoder(expected, otherRevision), "query_encoder_profile_mismatch");
  assert.equal(f.queryRequests.length, 0);

  // The documents are already encoded. The live document device and its digests may change.
  Object.assign(f.health, { document_device: "cpu", gpu_worker_sha256: undefined, gpu_model_sha256: undefined });
  f.health.clear_kv_data = false;
  const embed = await verifyExternalSemanticQueryEncoder(expected, encoder);
  const query = "Synthetic query";
  assert.deepEqual(await embed(query), [0, 1]);
  assert.deepEqual(f.queryRequests, [{ model, input: fixtureQueryPrefix + query }]);
  f.transformQueryRow(({ input_sha256, ...row }) => row);
  assert.deepEqual(await embed(query), [0, 1]);

  for (const [changes, reasonCode] of [
    [{ input_sha256: hash(fixtureQueryPrefix + fixtureQueryPrefix + query) }, "query_encoder_prefix_mismatch"],
    [{ prefix_applied: true }, "query_encoder_prefix_mismatch"],
    [{ truncated: true }, "query_encoder_truncated"],
    [{ tokens: 129 }, "query_encoder_truncated"],
    [{ tokens: "9" }, "query_encoder_response_invalid"],
    [{ device: "cuda" }, "query_encoder_response_invalid"],
    [{ vector: [0, 0] }, "query_vector_invalid"],
    [{ vector: [1] }, "query_vector_invalid"],
    [{ vector: [1, 1] }, "query_vector_invalid"],
    [{ vector: [0, null] }, "query_vector_invalid"],
  ]) {
    const calls = f.queryRequests.length;
    f.transformQueryRow(row => ({ ...row, ...changes }));
    await refuse(() => embed(query), reasonCode);
    assert.equal(f.queryRequests.length, calls + 1);
  }
  for (const status of [429, 503]) {
    f.setBusy(status);
    await refuse(() => embed(query), "query_encoder_unavailable", true);
  }
  f.setBusy(false);

  const { document: _document, ...queryProfile } = expected;
  f.transformQueryRow(row => ({ ...row, profile_sha256: hash(JSON.stringify(queryProfile)) }));
  assert.deepEqual(await embed(query), [0, 1]);
  for (const serialized of [
    JSON.stringify(queryProfile, (_, value) => value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value),
    JSON.stringify(queryProfile).replace(/":/g, '": ').replace(/,"/g, ', "'),
  ]) {
    f.transformQueryRow(row => ({ ...row, profile_sha256: hash(serialized) }));
    await assert.rejects(() => embed(query), {
      reasonCode: "query_encoder_profile_mismatch", retryable: false, message: /JSON.stringify.*schema order/u,
    });
  }

  f.transformQueryRow(row => row);
  const embedNaN = await verifyExternalSemanticQueryEncoder(expected, {
    ...encoder,
    async encodeQuery(...args) {
      return { ...await encoder.encodeQuery(...args), vector: [0, NaN] };
    },
  });
  await refuse(() => embedNaN(query), "query_vector_invalid");
});

test("query encoder classifies transient fetch failures during health and encoding", async t => {
  const { createBitNetQueryEncoder } = await import("../dist/adapters/embed/bitnet.js");
  const encoder = createBitNetQueryEncoder("http://127.0.0.1:1", model, { revision: "fixture-revision" });
  for (const error of [
    new DOMException("Deadline reached", "TimeoutError"),
    new TypeError("fetch failed", { cause: Object.assign(new Error("Transient I/O"), { code: "EIO" }) }),
  ]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw error; });
    const retryable = { reasonCode: "query_encoder_unavailable", retryable: true };
    await assert.rejects(() => encoder.readProfile(), retryable);
    await assert.rejects(() => encoder.encodeQuery("Synthetic query"), retryable);
    fetch.mock.restore();
  }
});

test("reader rejects missing, stale, partial and foreign generations", async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  await f.put("Published.md", note("A synthetic vector."));
  const { generation: id } = await f.run();
  const manifest = await f.manifest(id);
  const manifestFile = path.join(f.generation(id), "generation.json");
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  process.env.SMART_ENV_QUERY_FINGERPRINT = manifest.fingerprint;
  assert.equal((await resolveExternalSemanticGeneration()).id, id);

  for (const [changes, refusal] of [
    [{ builtAt: undefined }, /builtAt/u],
    [{ builtAt: "invalid" }, /builtAt/u],
    [{ builtAt: "2020-01-01T00:00:00.000Z" }, /maximum age/u],
    [{ builtAt: new Date(Date.now() + 60_000).toISOString() }, /in the future/u],
    [{ coverage: undefined }, /coverage/u],
    [{ coverage: { ...manifest.coverage, candidateNotes: 0 } }, /coverage/u],
    [{ coverage: { ...manifest.coverage, candidateNotes: 100_000 } }, /configured minimum/u],
    [{ coverage: { ...manifest.coverage, indexedSections: 0 } }, /vector counts/u],
    [{ vaultBinding: undefined }, /vaultBinding/u],
  ]) {
    await writeFile(manifestFile, JSON.stringify({ ...manifest, ...changes }), "utf8");
    await assert.rejects(resolveExternalSemanticGeneration, refusal);
  }

  process.env.SMART_ENV_GENERATION_MAX_AGE_SECONDS = "1";
  await writeFile(manifestFile, JSON.stringify({
    ...manifest, builtAt: new Date(Date.now() - 2_000).toISOString(),
  }), "utf8");
  await assert.rejects(resolveExternalSemanticGeneration, /maximum age/u);
  delete process.env.SMART_ENV_GENERATION_MAX_AGE_SECONDS;

  process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = "50";
  await writeFile(manifestFile, JSON.stringify({
    ...manifest, coverage: { ...manifest.coverage, candidateNotes: 2 },
  }), "utf8");
  assert.equal((await resolveExternalSemanticGeneration()).manifest.coverage.candidateNotes, 2);
  process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = "0.0064";
  await writeFile(manifestFile, JSON.stringify({
    ...manifest, coverage: { ...manifest.coverage, candidateNotes: 15_625 },
  }), "utf8");
  assert.equal((await resolveExternalSemanticGeneration()).manifest.coverage.candidateNotes, 15_625);
  const otherVault = path.join(f.root, "other-vault");
  await mkdir(otherVault);
  await writeFile(path.join(otherVault, "Published.md"), note("A synthetic vector."), "utf8");
  process.env.OBSIDIAN_VAULT = otherVault;
  await assert.rejects(resolveExternalSemanticGeneration, /vault binding does not match OBSIDIAN_VAULT/u);
  delete process.env.OBSIDIAN_VAULT;
  await assert.rejects(resolveExternalSemanticGeneration, /absolute OBSIDIAN_VAULT is required/u);
});

test("reader rejects hostile paths, missing rows, wrong vector sizes and incompatible registry", async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  await f.put("A.md", note("First note."));
  await f.put("B.md", note("Second note."));
  const { generation: id } = await f.run("--min-block-chars", "1000");
  const { fingerprint } = await f.manifest(id);
  const directory = f.generation(id);
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  process.env.SMART_ENV_QUERY_FINGERPRINT = fingerprint;
  const generation = await resolveExternalSemanticGeneration();
  assert.equal((await readExternalSemanticGeneration(generation)).notes.length, 2);

  const sources = path.join(directory, "smart_sources", "smart_sources.ajson");
  const sourceRecords = await readFile(sources, "utf8");
  assert.match(sourceRecords, /"path":"A\.md"/u);
  const hostile = sourceRecords.replace('"smart_sources:A.md"', '"smart_sources:../x.md"')
    .replace('"path":"A.md"', '"path":"../x.md"');
  await writeFile(sources, hostile, "utf8");
  await assert.rejects(() => readExternalSemanticGeneration(generation), /Invalid Smart Environment source record/u);
  const remaining = sourceRecords.split("\n").filter(line => !line.startsWith('"smart_sources:A.md"')).join("\n");
  assert.notEqual(remaining, sourceRecords);
  await writeFile(sources, remaining, "utf8");
  await assert.rejects(() => readExternalSemanticGeneration(generation), /note vectors do not match its manifest/u);
  await writeFile(sources, sourceRecords, "utf8");

  const vectors = path.join(directory, "smart_sources", fingerprint);
  const bytes = await readFile(vectors);
  await writeFile(vectors, Buffer.concat([bytes, Buffer.of(0)]));
  await assert.rejects(resolveExternalSemanticGeneration, /vector file size does not match its manifest/u);
  await writeFile(vectors, bytes);

  const registry = path.join(directory, "embedding_models", "embedding_models.ajson");
  const registryText = await readFile(registry, "utf8");
  const changedRegistry = registryText.replace('"provider_key":"ollama"', '"provider_key":"openai"');
  assert.notEqual(registryText, changedRegistry);
  await writeFile(registry, changedRegistry, "utf8");
  await assert.rejects(() => readExternalSemanticGeneration(generation), /registry does not match its manifest/u);
});

test("remote BitNet needs HTTPS or an explicit cleartext override", async t => {
  const f = await fixture(t);
  await f.fail(/remote BitNet endpoint requires HTTPS/u, "--endpoint", "http://192.0.2.1:8080");
  assert.deepEqual(await readdir(f.root), ["vault"]);
  const signal = new AbortController().signal;
  assert.doesNotThrow(() => bitnetClient("https://example.test", model, "fixture", weights, signal));
  assert.doesNotThrow(() => bitnetClient("http://[::1]:8080", model, "fixture", weights, signal));
  assert.doesNotThrow(() => bitnetClient("http://192.0.2.1:8080", model, "fixture", weights, signal, true));
  // The query encoder refuses a cleartext host name under the same reason code and says why.
  const { createBitNetQueryEncoder } = await import("../dist/adapters/embed/bitnet.js");
  assert.throws(() => createBitNetQueryEncoder("http://localhost:8080", model, { revision: "fixture" }),
    { reasonCode: "query_encoder_profile_unknown", message: /literal loopback .*not a host name such as localhost/u });
  assert.doesNotThrow(() => createBitNetQueryEncoder("http://127.0.0.1:8080", model, { revision: "fixture" }));
});

test("the producer excludes MCP default and configured paths before encoding", async t => {
  const f = await fixture(t, { OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "private/**,Draft*.md" });
  await mkdir(path.join(f.vault, "private"));
  await mkdir(path.join(f.vault, "screenshots"));
  await f.put("private/Secret.md", note("Excluded by configured directory pattern."));
  await f.put("screenshots/Secret.md", note("Excluded by the default MCP policy."));
  await f.put("Draft-secret.md", note("Excluded by configured filename pattern."));
  await f.put("Keep.md", note("Included."));
  const { generation: id } = await f.run();
  assert.deepEqual(Object.keys((await f.manifest(id)).sources), ["Keep.md"]);
  assert.ok(f.requests.length > 0);
  assert.ok(f.requests.every(item => /^Keep\.md(?:#|$)/u.test(item.source_path)));
});

test("service polls changes, backs off, and atomically replaces the generation under the producer lock", async t => {
  const f = await fixture(t);
  await f.put("Edit.md", "# A\n\nOriginal.\n# B\n\nKept.\n");
  await f.put("Remove.md", note("Removed."));
  await f.put("Move.md", note("Moved."));
  const first = await f.run();
  const release = Promise.withResolvers();
  await f.withService(async service => {
    try {
      await f.until(status => status.pendingChanges === 0 && status.generation === first.generation);
      const unchangedRequests = f.requests.length;
      await f.fail(/already has a producer lock/u);
      assert.equal(f.requests.length, unchangedRequests, "an unchanged poll encodes nothing");
      f.setBusy(true);
      await f.put("Edit.md", "# A\n\nEdited.\n# B\n\nKept.\n");
      await unlink(path.join(f.vault, "Remove.md"));
      await rename(path.join(f.vault, "Move.md"), path.join(f.vault, "Moved.md"));
      const backedOff = await f.until(status => status.lastError === "embedding_busy");
      assert.equal(backedOff.pendingChanges, 4);
      assert.ok(backedOff.retryAt > backedOff.observedAt, "a busy response schedules a later build, independently of the next poll");
      assert.equal(await f.current(), first.generation, "a busy embedder must leave CURRENT intact");
      const attempts = f.requests.length;
      const arrived = Promise.withResolvers();
      f.beforeEncode(async () => { arrived.resolve(); await release.promise; });
      f.setBusy(false);
      await Promise.race([arrived.promise, service.result.then(result => assert.fail(result.stderr || "Service exited early"))]);
      assert.equal(await f.current(), first.generation, "readers see the old generation during embedding");
      release.resolve();
      const published = await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
      assert.equal(await f.current(), published.generation);
      assert.equal(published.lastError, null);
      assert.deepEqual((await f.load(published.generation)).notes.map(row => row.notePath).sort(), ["Edit.md", "Moved.md"]);
      assert.deepEqual((await f.load(first.generation)).notes.map(row => row.notePath).sort(), ["Edit.md", "Move.md", "Remove.md"]);
      assert.ok(f.requests.slice(attempts).every(row => !row.input.includes("Kept.") || row.entity_kind === "source"),
        "unchanged sections reuse their existing vectors");
      assert.equal((await f.manifest(published.generation)).coverage.indexedNotes, 2);
    } finally {
      release.resolve();
    }
  }, "--max-deletion-percent", "100");
});

test("service publishes consistent included notes despite a new arrival and keeps observing during embedding", async t => {
  const f = await fixture(t);
  const firstText = note("Original.");
  await f.put("Edit.md", firstText);
  const first = await f.run();
  const release = Promise.withResolvers();
  await f.withService(async service => {
    try {
      const initial = await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
      const before = f.requests.length;
      await utimes(path.join(f.vault, "Edit.md"), new Date(1000), new Date(1000));
      const touchedAt = Date.now();
      const touched = await f.until(status => status.observedAt > Math.max(initial.observedAt, touchedAt));
      assert.equal(touched.pendingChanges, 0);
      assert.equal(await f.current(), first.generation);
      assert.equal(f.requests.length, before, "an mtime-only change needs no embedding");
      const arrived = Promise.withResolvers();
      f.beforeEncode(async () => { arrived.resolve(); await release.promise; });
      await f.put("Edit.md", note("Edited."));
      await Promise.race([arrived.promise, service.result.then(result => assert.fail(result.stderr || "Service exited early"))]);
      const inFlight = await f.until(status => status.generation === first.generation && status.pendingChanges === 1);
      await f.put("Arrival.md", note("Created while the encoder was busy."));
      await f.until(status => status.generation === first.generation && status.pendingChanges === 2 &&
        status.observedAt > inFlight.observedAt);
      const finishSecond = Promise.withResolvers();
      f.beforeEncode(() => finishSecond.promise, items => items.some(item => item.source_path === "Arrival.md"));
      release.resolve();
      try {
        const partial = await f.until(status => status.generation !== first.generation && status.pendingChanges === 1);
        assert.deepEqual(Object.keys((await f.manifest(partial.generation)).sources), ["Edit.md"]);
      } finally {
        finishSecond.resolve();
      }
      const converged = await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
      assert.deepEqual(Object.keys((await f.manifest(converged.generation)).sources), ["Arrival.md", "Edit.md"]);
    } finally {
      release.resolve();
    }
  });
});

test("included content drift is retried with the debounce instead of embedding backoff", async t => {
  const f = await fixture(t);
  await f.put("Edit.md", note("Original."));
  const first = await f.run();
  await f.withService(async () => {
    await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
    // Encoder requests order each step. The first build's request changes the note, so that build drifts.
    // The retry's request, which encodes the final text, is held: the service published the drift before
    // starting the retry and cannot clear it while the retry runs, so the status is read without racing it.
    const retried = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.beforeEncode(async () => {
      await f.put("Edit.md", note("Final contents."));
      f.beforeEncode(async () => { retried.resolve(); await release.promise; },
        items => items.some(item => item.input.includes("Final contents.")));
    });
    await f.put("Edit.md", note("First edit."));
    await retried.promise;
    const drift = await f.until(status => status.lastError === "source_drift");
    assert.equal(drift.generation, first.generation);
    assert.equal(drift.retryAt, null, "source drift does not schedule exponential backoff");
    release.resolve();
    const next = await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
    assert.equal((await f.manifest(next.generation)).sources["Edit.md"].sha256, hash(note("Final contents.")));
    assert.deepEqual(new Set(await readdir(path.join(f.index, "generations"))), new Set([first.generation, next.generation]));
  }, "--debounce-ms", "200");
});

test("a changing note retains its published vectors while stable changes publish without duplicate encoding", async t => {
  const f = await fixture(t);
  await f.put("A-Hot.md", note("Original hot note"));
  await f.put("B-Stable.md", note("Original stable note"));
  const refusal = { path: "A-Hot.md", reason: "document_too_long", blockKey: "#Heading" };
  f.refuseBatch(items => items.some(item => item.source_path === refusal.path + refusal.blockKey));
  const first = await f.run();
  assert.deepEqual(first.skipped, [refusal]);
  f.refuseBatch(() => false);
  // As if an earlier producer version had built the first generation.
  const firstManifest = path.join(f.generation(first.generation), "generation.json");
  await writeFile(firstManifest, JSON.stringify({ ...await f.manifest(first.generation), producerVersion: "0.0.0-other" }) + "\n");
  const from = f.requests.length;
  const holdHot = Promise.withResolvers();
  await f.withService(async () => {
    try {
      await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
      f.beforeEncode(async () => {
        await f.put("A-Hot.md", note("Second draft"));
        f.beforeEncode(() => holdHot.promise, items => items.some(item => item.input.includes("Second draft")));
      });
      await Promise.all([
        f.put("A-Hot.md", note("First draft")),
        f.put("B-Stable.md", note("Published change")),
      ]);
      const partial = await f.until(status => status.generation !== first.generation && status.pendingChanges === 1);
      const manifest = await f.manifest(partial.generation);
      assert.equal(manifest.sources["A-Hot.md"].sha256, hash(note("Original hot note")));
      // The retained note keeps its section refusal. Chunked by another producer version, it is never resumed:
      // the generation that retains it records no producer version.
      assert.deepEqual(manifest.skipped, [refusal]);
      assert.equal(manifest.producerVersion, undefined);
      assert.equal(manifest.sources["B-Stable.md"].sha256, hash(note("Published change")));
      assert.deepEqual((await f.load(partial.generation)).notes.map(row => row.notePath), ["A-Hot.md", "B-Stable.md"]);
      const encoded = f.requests.slice(from).filter(row => row.source_path.startsWith("B-Stable.md")).map(row => row.input);
      assert.ok(encoded.length > 0);
      assert.equal(encoded.length, new Set(encoded).size, "the rebuilt staging directory reuses encoded stable vectors");
    } finally {
      holdHot.resolve();
    }
  });
});

test("retirement keeps CURRENT, the newest retired generation, and generations within reader grace", async t => {
  const f = await fixture(t);
  await f.put("Edit.md", note("One"));
  const one = await f.run();
  await f.put("Edit.md", note("Two"));
  const two = await f.run();
  await pruneGenerations(f.index, two.generation, 1, 5000, 3, 1000);
  await f.put("Edit.md", note("Three"));
  const three = await f.run();
  assert.equal((await pruneGenerations(f.index, three.generation, 1, 5000, 3, 5999)).room, false);
  assert.equal((await f.load(one.generation)).notes[0].notePath, "Edit.md", "a pinned reader keeps access during grace");
  assert.equal((await pruneGenerations(f.index, three.generation, 1, 5000, 3, 6000)).room, true);
  assert.deepEqual(new Set(await readdir(path.join(f.index, "generations"))), new Set([two.generation, three.generation]));
  assert.equal(await f.current(), three.generation);
});

test("pruning enforces the configured hard cap even when older generations are in grace", async t => {
  const f = await fixture(t);
  for (const text of ["One", "Two", "Three", "Four"]) {
    await f.put("Edit.md", note(text));
    await f.run();
  }
  const current = await f.current();
  const result = await pruneGenerations(f.index, current, 1, 60_000, 3, 1000);
  const retained = await readdir(path.join(f.index, "generations"));
  assert.equal(result.room, false);
  assert.equal(retained.length, 3);
  assert.ok(retained.includes(current));
});

test("corrupt retirement state is quarantined and reported while the service keeps publishing", async t => {
  const f = await fixture(t);
  await f.put("Edit.md", note("Before"));
  const first = await f.run();
  const filename = path.join(f.index, "RETIREMENTS.json");
  const backups = [1, 2, 3].map(at => `RETIREMENTS.json.corrupt-${at}-${randomUUID()}`);
  for (const [i, backup] of backups.entries()) await writeFile(path.join(f.index, backup), String(i));
  await writeFile(filename, "null");
  await f.withService(async () => {
    await f.until(status => status.maintenanceWarning === "retirements_rebuilt");
    const entries = await readdir(f.index);
    const quarantines = entries.filter(name => name.startsWith("RETIREMENTS.json.corrupt-"));
    const quarantine = quarantines.find(name => !backups.includes(name));
    assert.ok(quarantine);
    assert.deepEqual(new Set(quarantines), new Set([quarantine, ...backups.slice(1)]));
    assert.equal(await readFile(path.join(f.index, quarantine), "utf8"), "null");
    assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), {});
    await f.put("Edit.md", note("After"));
    await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
  });
});

async function holdWindowsReader(filename) {
  const program = [
    "$stream = [IO.File]::Open($env:OPTIMIKE_TEST_READ_FILE, 'Open', 'Read', 'Read')",
    "try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $stream.Dispose() }",
  ].join("; ");
  const reader = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", program], {
    windowsHide: true,
    timeout: producerTimeout,
    env: { ...process.env, OPTIMIKE_TEST_READ_FILE: filename },
  });
  const exited = once(reader, "close");
  const release = async () => {
    if (!reader.stdin.writableEnded) reader.stdin.end("\n");
    await exited;
  };
  try {
    const [output] = await Promise.race([once(reader.stdout, "data"), exited.then(() => assert.fail("Reader exited early"))]);
    assert.match(String(output), /ready/u);
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

async function withWindowsReader(filename, callback) {
  const release = await holdWindowsReader(filename);
  try {
    await callback();
  } finally {
    await release();
  }
}

if (process.platform === "win32") {
  test("a locked retired generation stays recorded at capacity until the Windows reader releases it", async t => {
    const f = await fixture(t);
    await f.put("Edit.md", note("Before"));
    const first = await f.run();
    const sources = path.join(f.generation(first.generation), "smart_sources");
    const [file] = await readdir(sources);
    await f.withService(async service => {
      await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
      let retired;
      await withWindowsReader(path.join(sources, file), async () => {
        await f.put("Edit.md", note("After"));
        const next = await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
        retired = next.generation;
        await f.put("Edit.md", note("Pending at capacity"));
        const blocked = await Promise.race([
          f.until(status => status.maintenanceWarning === "generation_prune_blocked" && status.pendingChanges === 1),
          service.result.then(result => assert.fail(result.stderr || "Service exited early")),
        ]);
        assert.equal(blocked.generation, retired);
        const remaining = JSON.parse(await readFile(path.join(f.index, "RETIREMENTS.json"), "utf8"));
        assert.ok(Number.isSafeInteger(remaining[first.generation]));
        assert.deepEqual(new Set(await readdir(path.join(f.index, "generations"))), new Set([first.generation, retired]));
      });
      await f.until(status => status.generation !== retired && status.pendingChanges === 0 &&
        status.maintenanceWarning !== "generation_prune_blocked");
      assert.ok(!(await readdir(path.join(f.index, "generations"))).includes(first.generation));
    }, "--keep-generations", "0", "--max-generations", "2", "--reader-grace-seconds", "1");
  });

  test("a corrupt retirement receipt held open on Windows is recovered after the reader releases it", async t => {
    const f = await fixture(t);
    await f.put("Edit.md", note("Before"));
    const first = await f.run();
    const filename = path.join(f.index, "RETIREMENTS.json");
    await writeFile(filename, "null");
    const release = await holdWindowsReader(filename);
    try {
      await f.withService(async service => {
        await f.put("Edit.md", note("After"));
        await Promise.race([
          f.until(status => status.maintenanceWarning === "retirements_recovery_blocked" && status.pendingChanges === 1),
          service.result.then(result => assert.fail(result.stderr || "Service exited early")),
        ]);
        assert.equal(await f.current(), first.generation);
        assert.equal(await readFile(filename, "utf8"), "null");
        await release();
        await f.until(status => status.maintenanceWarning === "retirements_rebuilt" &&
          status.generation !== first.generation && status.pendingChanges === 0);
      });
    } finally {
      await release();
    }
  });

  test("a Windows reader can deny status replacement without stopping publication", async t => {
    const f = await fixture(t);
    await f.put("Edit.md", note("Before"));
    const first = await f.run();
    await f.withService(async () => {
      await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
      await withWindowsReader(path.join(f.index, "SERVICE.json"), async () => {
        // CURRENT must change while the reader still denies deletion of SERVICE.json.
        await f.put("Edit.md", note("After"));
        const events = watch(f.index, { signal: AbortSignal.timeout(12_000) });
        try {
          if (await f.current() === first.generation) {
            for await (const { filename } of events) {
              if (filename === "CURRENT" && await f.current() !== first.generation) break;
            }
          }
        } finally {
          await events.return();
        }
        assert.notEqual(await f.current(), first.generation);
      });
      await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
    });
  });
}

test("service recognizes a rename and requires a fresh single-use authorization for deletion", async t => {
  const f = await fixture(t);
  for (const name of ["A", "B", "C"]) await f.put(name + ".md", note(name));
  const first = await f.run();
  const marker = path.join(f.index, "ALLOW_DELETIONS");
  await f.withService(async () => {
    await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
    await rename(path.join(f.vault, "A.md"), path.join(f.vault, "Renamed.md"));
    const renamed = await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
    assert.ok((await f.manifest(renamed.generation)).sources["Renamed.md"]);
    await writeFile(marker, first.generation + "\n");
    await unlink(path.join(f.vault, "B.md"));
    await f.until(status => status.lastError === "deletion_guard");
    assert.equal(await f.current(), renamed.generation, "a marker for the previous generation cannot authorize deletion");
    await writeFile(marker, renamed.generation + "\n");
    const authorized = await f.until(status => status.generation !== renamed.generation && status.pendingChanges === 0);
    assert.ok(!(await readdir(f.index)).includes("ALLOW_DELETIONS"));
    await unlink(path.join(f.vault, "C.md"));
    await f.until(status => status.lastError === "deletion_guard");
    assert.equal(await f.current(), authorized.generation);
  }, "--max-deletions", "0");
});

test("service reports reader_budget, keeps CURRENT and publishes once an inventory change brings it back under budget", async t => {
  const env = {};
  const f = await fixture(t, env);
  await f.put("a.md", note("Alpha words"));
  const first = await f.run();
  env.SMART_ENV_GENERATION_MAX_ROWS = String(first.notes + first.sections);
  await f.withService(async () => {
    await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
    await f.put("b.md", note("Beta words"));
    const refused = await f.until(status => status.lastError === "reader_budget");
    assert.equal(refused.generation, first.generation);
    assert.equal(await f.current(), first.generation);
    // Once the change that crossed the budget is undone, the service publishes again.
    await unlink(path.join(f.vault, "b.md"));
    await f.put("a.md", note("Alpha words, edited"));
    const published = await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
    assert.equal(published.lastError, null);
  });
});

test("runIndexService suppresses retries past the backoff deadline while an over-budget inventory is unchanged", async t => {
  const f = await fixture(t);
  await f.put("a.md", note("Alpha words"));
  const first = await f.run();
  const active = { directory: f.generation(first.generation), manifest: await f.manifest(first.generation) };
  await f.put("b.md", note("Beta words"));

  let mono = 1_000;
  let wall = 1_700_000_000_000;
  let nextStep;
  let stepReached;
  const reached = () => new Promise(resolve => { stepReached = resolve; });
  const clock = {
    now: () => mono,
    wallNow: () => wall,
    wait: (_ms, signal) => new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? Object.assign(Error("aborted"), { name: "AbortError" }));
      const onAbort = () => reject(signal.reason ?? Object.assign(Error("aborted"), { name: "AbortError" }));
      signal.addEventListener("abort", onAbort, { once: true });
      nextStep = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      stepReached?.();
    }),
  };

  let builds = 0;
  const edited = note("Alpha words, edited");
  const controller = new AbortController();
  const scan = () => inventory(f.vault, [], () => false);
  const build = async () => {
    builds++;
    if (builds === 1) throw Object.assign(Error("over reader budget"), { code: "READER_BUDGET" });
    const latest = await scan();
    return {
      ...active,
      manifest: {
        ...active.manifest,
        vaultBinding: latest.binding,
        inventoryStamps: Object.fromEntries(latest.files),
        inventoryHashes: { "a.md": hash(edited) },
      },
    };
  };
  let waitDone = reached();
  const service = runIndexService({
    index: f.index, vault: f.vault, active, scan, build, allowDeletions: async () => false,
    pollMs: 50, debounceMs: 50, keep: 2, graceMs: 60_000, maxGenerations: 4, controller, clock,
  });
  try {
    const step = async (advanceMs = 0) => {
      await waitDone;
      mono += advanceMs;
      wall += advanceMs;
      waitDone = reached();
      nextStep();
    };
    // Iteration 1 observes b.md and starts debounce; iteration 2 starts build #1 past debounce.
    await step(100);
    await step(50);
    // Iteration 3 processes the READER_BUDGET rejection and arms retryAt = mono + 1000.
    // Iterations 4 and 5 run strictly past the retry deadline with unchanged inventory: no retry starts.
    await step(5_000);
    await step(5_000);
    await waitDone;
    assert.equal(builds, 1);
    const blocked = JSON.parse(await readFile(path.join(f.index, "SERVICE.json"), "utf8"));
    assert.equal(blocked.lastError, "reader_budget");
    assert.equal(blocked.retryAt, null);
    // Changing the inventory clears overBudgetInventory and launches build #2 past debounce.
    await unlink(path.join(f.vault, "b.md"));
    await f.put("a.md", edited);
    await step(100);
    await step(100);
    await step(50);
    await waitDone;
    assert.equal(builds, 2);
    const recovered = JSON.parse(await readFile(path.join(f.index, "SERVICE.json"), "utf8"));
    assert.equal(recovered.lastError, null);
    assert.equal(recovered.pendingChanges, 0);
  } finally {
    controller.abort();
    await service;
  }
});

test("service recovers when an edit observed during an over-budget build brings the vault back under the reader budget", async t => {
  const env = {};
  const f = await fixture(t, env);
  await f.put("a.md", note("Alpha words"));
  const first = await f.run();
  env.SMART_ENV_GENERATION_MAX_ROWS = String(first.notes + first.sections);
  await f.put("b.md", note("Beta words"));
  await f.put("c.md", note("Gamma words"));
  let intercepted = false;
  f.beforeEncode(async () => {
    if (intercepted) return;
    intercepted = true;
    // The service starts with two pending additions (b.md and c.md). Replace them with one edited note and
    // release the encoder only after SERVICE.json observes pendingChanges === 1.
    await f.put("a.md", note("Alpha words, edited"));
    await unlink(path.join(f.vault, "b.md"));
    await unlink(path.join(f.vault, "c.md"));
    await f.until(status => status.pendingChanges === 1);
  });
  await f.withService(async () => {
    const refused = await f.until(status => status.lastError === "reader_budget");
    assert.equal(refused.generation, first.generation);
    assert.equal(await f.current(), first.generation);
    const published = await f.until(status => status.generation !== first.generation && status.pendingChanges === 0);
    assert.equal(published.lastError, null);
    assert.deepEqual((await f.load(published.generation)).notes.map(row => row.notePath), ["a.md"]);
  });
});

test("first build sends exact note/block inputs and the Smart Env reader resolves vectors and line hashes", async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.vault, "Folder"));
  const text = "---\r\ntags: [fixture]\r\n---\r\n# A\r\n## B\r\n- Text\r\n~~~\r\n# inside fence\r\n~~~";
  await f.put("Folder/Example.md", text);
  const receipt = await f.run();
  assert.equal(await f.current(), receipt.generation);
  const loaded = await f.load(receipt.generation);
  assert.deepEqual(loaded.notes.map(row => [row.notePath, row.tags]), [["Folder/Example.md", ["fixture"]]]);
  const sent = new Map(f.requests.map(row => [row.source_path, row.input]));
  assert.equal(sent.get("Folder/Example.md"), "Folder > Example:\n" + text);
  const block = loaded.blocks.refs.find(ref => ref.blockKey === "#A#B#{1}");
  const blockText = text.split("\n").slice(5).join("\n");
  assert.deepEqual([block.lineStart, block.lineEnd, block.readHash], [6, 9, smartTextHash(blockText)]);
  assert.equal(sent.get("Folder/Example.md#A#B#{1}"), "Folder > Example > A > B\n" + blockText);
  assert.ok(loaded.blocks.refs.every(ref => !/frontmatter|inside fence/u.test(ref.blockKey)));
  assert.equal((await f.manifest(receipt.generation)).sources["Folder/Example.md"].sha256, hash(text));
  assert.deepEqual(await readdir(path.join(f.vault, "Folder")), ["Example.md"]);
});

test("incremental rebuild reuses exact unchanged inputs, including blocks after a sibling edit", async t => {
  const f = await fixture(t);
  await f.put("a.md", "# A\n\nAlpha\n# B\n\nBeta\n");
  await f.put("b.md", note("Unchanged"));
  const first = await f.run();
  const firstLoaded = await f.load(first.generation);
  f.requests.length = 0;
  await f.put("a.md", "# A\n\nAlpha corrected\n# B\n\nBeta\n");
  const second = await f.run();
  assert.equal(second.encoded, f.requests.length);
  assert.ok(second.reused > 0 && second.encoded > 0);
  assert.ok(f.requests.every(row => row.source_path.startsWith("a.md") && row.input.includes("corrected")));
  const secondLoaded = await f.load(second.generation);
  assert.deepEqual(secondLoaded.notes.find(row => row.notePath === "b.md"), firstLoaded.notes.find(row => row.notePath === "b.md"));
  assert.ok(await f.manifest(first.generation));
});

test("a deleted note and its block references leave the next generation", async t => {
  const f = await fixture(t);
  await f.put("remove.md", note("Remove me"));
  await f.put("stay.md", note("Keep me"));
  const first = await f.run();
  await unlink(path.join(f.vault, "remove.md"));
  const second = await f.run("--max-deletion-percent", "50");
  const loaded = await f.load(second.generation);
  assert.deepEqual(loaded.notes.map(row => row.notePath), ["stay.md"]);
  assert.ok(loaded.blocks.refs.length && loaded.blocks.refs.every(row => row.notePath === "stay.md"));
  assert.equal((await f.load(first.generation)).notes[0].notePath, "remove.md");
});

test("removing the last note preserves CURRENT because the external reader rejects empty generations", async t => {
  const f = await fixture(t);
  await f.put("last.md", note("Last note"));
  const first = await f.run();
  await unlink(path.join(f.vault, "last.md"));
  await f.fail(/requires at least one Markdown note/u);
  assert.equal(await f.current(), first.generation);
  assert.equal((await f.load(first.generation)).notes[0].notePath, "last.md");
});

test("a generation that would make a readable CURRENT exceed the reader budget is refused before CURRENT moves", async t => {
  const env = {};
  const f = await fixture(t, env);
  isolateReaderEnv(t, f.vault);
  await f.put("a.md", note("Alpha words"));
  await f.put("b.md", note("Beta words"));
  const rows = result => result.notes + result.sections;
  // Without CURRENT nothing is readable yet, and a CURRENT already over the budget has nothing left to protect:
  // both publish, whatever their size.
  env.SMART_ENV_GENERATION_MAX_ROWS = "1";
  const first = await f.run();
  assert.ok(rows(first) > 1);
  await f.put("b.md", note("Beta words, edited"));
  const second = await f.run();
  assert.equal(await f.current(), second.generation);

  // Under a budget that CURRENT fits, a generation one note larger is sealed, checked against the reader's own
  // limits and refused: CURRENT, its generation and its readers stay as they were, with no orphan generation.
  env.SMART_ENV_GENERATION_MAX_ROWS = String(rows(second));
  await f.put("c.md", note("Gamma words"));
  const before = await readdir(path.join(f.index, "generations"));
  const result = await f.start().result;
  assert.equal(result.error?.code, 1);
  const refused = new RegExp(`exceeds the reader memory budget \\((\\d+) vector rows for at most ${rows(second)}\\); ` +
    "CURRENT was preserved\\. Raise SMART_ENV_GENERATION_MAX_ROWS for the reader and the producer", "u").exec(result.stderr);
  assert.ok(refused, result.stderr);
  const needed = Number(refused[1]);
  assert.ok(needed > rows(second));
  assert.ok(!result.stderr.includes(f.root));
  assert.equal(await f.current(), second.generation);
  assert.deepEqual(await readdir(path.join(f.index, "generations")), before);
  assert.deepEqual((await readdir(f.index)).filter(name => /^\.(?:staging|CURRENT)-/u.test(name)), []);
  process.env.SMART_ENV_QUERY_FINGERPRINT = (await f.manifest(second.generation)).fingerprint;
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  const readable = await resolveExternalSemanticGeneration();
  assert.equal(readable.id, second.generation);
  assert.ok(fitsSemanticGenerationBudget(readable, { maxRows: rows(second) }));
  assert.deepEqual((await readExternalSemanticGeneration(readable)).notes.map(row => row.notePath).sort(), ["a.md", "b.md"]);

  // An invalid budget is refused like the reader refuses it, before anything is encoded.
  const requests = f.requests.length;
  env.SMART_ENV_GENERATION_MAX_ROWS = "0";
  await f.fail(/SMART_ENV_GENERATION_MAX_ROWS must be an integer from 1 to 88000\./u);
  assert.equal(f.requests.length, requests);
  // Within the budget, the same change publishes.
  env.SMART_ENV_GENERATION_MAX_ROWS = String(needed);
  const third = await f.run();
  assert.equal(await f.current(), third.generation);
  assert.equal(rows(third), needed);
});

test("renaming drops old references and encodes the new breadcrumb instead of reusing old vectors", async t => {
  const f = await fixture(t);
  await f.put("old.md", note("Same body"));
  await f.run();
  f.requests.length = 0;
  await rename(path.join(f.vault, "old.md"), path.join(f.vault, "new.md"));
  const second = await f.run("--allow-deletions");
  const loaded = await f.load(second.generation);
  assert.deepEqual(loaded.notes.map(row => row.notePath), ["new.md"]);
  assert.ok(loaded.blocks.refs.length && loaded.blocks.refs.every(ref => ref.notePath === "new.md"));
  assert.equal(second.reused, 0);
  assert.ok(f.requests.length && f.requests.every(row => row.input.startsWith("new")));
});

test("a note lost between inventory and open aborts instead of publishing a deletion", async t => {
  const f = await fixture(t);
  await f.put("a.md", note("Alpha"));
  for (const letter of ["b", "c", "d", "e"]) await f.put(letter + ".md", note(letter));
  const first = await f.run();
  await f.put("a.md", note("Changed"));
  f.beforeEncode(() => unlink(path.join(f.vault, "e.md")));
  await f.fail(/ENOENT/u);
  assert.equal(await f.current(), first.generation);
  assert.equal((await f.load(first.generation)).notes.length, 5);
});

test("a changed source or replacement vault volume refuses publication", async t => {
  const f = await fixture(t);
  await f.put("a.md", note("Alpha"));
  const first = await f.run();
  await f.put("a.md", note("Changed"));
  f.beforeEncode(() => f.put("a.md", note("Changed again during embedding")));
  await f.fail(/Vault inventory changed/u);
  assert.equal(await f.current(), first.generation);
  assert.deepEqual(await readdir(path.join(f.index, "generations")), [first.generation],
    "verification after sealing must remove the unpublished generation");
  await rename(f.vault, path.join(f.root, "offline-vault"));
  await mkdir(f.vault);
  await f.fail(/Vault root or volume differs/u);
  assert.equal(await f.current(), first.generation);
});

test("a killed writer and a competing invocation leave the previous pointer and generation readable", async t => {
  const f = await fixture(t);
  await f.put("a.md", note("Alpha"));
  const first = await f.run();
  await f.put("a.md", note("Changed"));
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.beforeEncode(async () => { arrived.resolve(); await release.promise; });
  const running = f.start();
  try {
    await Promise.race([arrived.promise, running.result.then(result => assert.fail(result.stderr || "Writer exited early"))]);
    await f.fail(new RegExp(`already has a producer lock \\(PID ${running.child.pid}, started \\d{4}-`, "u"));
    assert.equal(await f.current(), first.generation);
    assert.ok(running.child.kill("SIGKILL"));
    assert.equal((await running.result).error?.signal, "SIGKILL");
  } finally {
    release.resolve();
    await running.result;
  }
  assert.equal(await f.current(), first.generation);
  assert.equal((await f.load(first.generation)).notes[0].notePath, "a.md");
  assert.deepEqual(await readdir(path.join(f.index, "generations")), [first.generation]);
  await f.fail(/already has a producer lock/u);
  await utimes(path.join(f.index, ".producer.lock"), new Date(1000), new Date(1000));
  const recovered = await f.run();
  assert.equal(await f.current(), recovered.generation);
  assert.notEqual(recovered.generation, first.generation);
});

if (process.platform !== "win32") {
  test("a service stop aborts an in-flight encode and relinquishes the lease", async t => {
    const f = await fixture(t);
    await f.put("A.md", note("Before"));
    const first = await f.run();
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    await f.withService(async service => {
      try {
        await f.until(status => status.generation === first.generation && status.pendingChanges === 0);
        f.beforeEncode(async () => { arrived.resolve(); await release.promise; });
        await f.put("A.md", note("After"));
        await Promise.race([arrived.promise, service.result.then(result => assert.fail(result.stderr || "Service exited early"))]);
        assert.ok(service.child.kill("SIGTERM"));
        assert.ifError((await service.result).error);
        assert.equal(await f.current(), first.generation);
        assert.ok(!(await readdir(f.index)).includes(".producer.lock"));
      } finally {
        release.resolve();
      }
    });
  });
}

test("pointer replacement exposes a complete generation or preserves CURRENT if a reader denies replacement", async t => {
  const f = await fixture(t);
  await f.put("a.md", note("Alpha"));
  const first = await f.run();
  await f.put("b.md", note("Beta"));
  const reader = await open(path.join(f.index, "CURRENT"), "r");
  let second;
  try {
    const attempt = await f.start().result;
    assert.equal((await reader.readFile("utf8")).trim(), first.generation);
    if (attempt.error) {
      assert.equal(process.platform, "win32");
      assert.match(attempt.stderr, /CURRENT replacement failed \((EPERM|EACCES|EBUSY)\)/u);
      assert.equal(await f.current(), first.generation);
      assert.deepEqual((await f.load(first.generation)).notes.map(row => row.notePath), ["a.md"]);
    } else {
      second = JSON.parse(attempt.stdout);
    }
  } finally {
    await reader.close();
  }
  second ??= await f.run();
  assert.equal(await f.current(), second.generation);
  assert.deepEqual((await f.load(second.generation)).notes.map(row => row.notePath), ["a.md", "b.md"]);
});

test("encoding identity drift requires a full rebuild and wrong weight identity still fails closed", async t => {
  const f = await fixture(t);
  await f.put("a.md", note("Alpha"));
  const first = await f.run();
  f.health.gpu_worker_sha256 = "e".repeat(64);
  await f.fail(/Use --rebuild/u);
  assert.equal(await f.current(), first.generation);
  const second = await f.run("--rebuild");
  assert.equal(second.reused, 0);
  assert.equal(second.encoded, first.encoded);
  f.health.model_sha256 = "f".repeat(64);
  await f.fail(/does not match the expected model/u, "--rebuild");
  assert.equal(await f.current(), second.generation);
});

test("CPU accepts native rows without device metadata and removes excluded heading text", async t => {
  const f = await fixture(t);
  f.health.document_device = "cpu";
  await f.put("included.md", "# Parent\n\nVisible\n## Omit\n\nSecret text\n# Omit\n\nFirst secret\n# Omit\n\nDuplicate secret\n# Next\n\nOther text");
  await f.put("excluded.md", note("Excluded file"));
  const built = await f.run("--exclude-heading", "Omit", "--exclude-path", "excluded.md");
  assert.ok(f.requests.length);
  assert.ok(f.requests.every(row => !/secret|excluded file/iu.test(row.input)));
  const loaded = await f.load(built.generation);
  assert.deepEqual(loaded.notes.map(row => row.notePath), ["included.md"]);
  assert.ok(loaded.blocks.refs.every(ref => !ref.blockKey.includes("Omit") && ref.blockKey !== "#Parent"));
});

test("malformed or incompatible vectors still abort publication", async t => {
  const f = await fixture(t);
  await f.put("a.md", note("Alpha"));
  const first = await f.run();
  await f.put("a.md", note("Changed"));
  f.transformRow(row => ({ ...row, vector: [0, 0] }));
  await f.fail(/Invalid BitNet vector/u);
  f.transformRow(row => ({ ...row, device: undefined }));
  await f.fail(/truncated or incompatible/u);
  assert.equal(await f.current(), first.generation);
});

test("a readable partial vault cannot drop nine of ten active notes without approval", async t => {
  const f = await fixture(t);
  for (let n = 0; n < 10; n++) await f.put(`note-${n}.md`, note("Synthetic note " + n));
  const first = await f.run();
  assert.ok(f.batches.some(items => items.length === 4 &&
    new Set(items.filter(item => item.entity_kind === "source").map(item => item.source_path)).size === 4));
  for (let n = 1; n < 10; n++) await unlink(path.join(f.vault, `note-${n}.md`));
  await f.fail(/Deletion limit exceeded \(9 of 10/u, "--rebuild");
  await f.fail(/Deletion limit exceeded/u, "--max-deletion-percent", "100", "--max-deletions", "8");
  assert.equal(await f.current(), first.generation);
  const second = await f.run("--allow-deletions");
  assert.equal(second.deletions, 9);
  assert.deepEqual((await f.load(second.generation)).notes.map(row => row.notePath), ["note-0.md"]);
});

for (const [label, replaceBody, truncate] of [
  ["invalid UTF-8", Buffer.from([0xe9, 0x20]), false],
  ["BitNet truncation", note("Changed input exceeds the context"), true],
]) {
  test(`mass ${label} trips the deletion guard after encoding and before a generation is sealed`, async t => {
    const f = await fixture(t);
    await f.put("keep.md", note("Keep this note"));
    for (let i = 0; i < 10; i++) await f.put(`changed-${i}.md`, note("Original input"));
    const first = await f.run();
    for (let i = 0; i < 10; i++) await f.put(`changed-${i}.md`, replaceBody);
    if (truncate) {
      f.transformRow((row, item) => item.source_path.startsWith("changed-")
        ? { ...row, truncated: true, tokens: f.health.max_tokens } : row);
    }
    await f.fail(/Deletion limit exceeded \(10 of 11 active notes not publishable\)/u);
    assert.equal(await f.current(), first.generation);
    assert.deepEqual(await readdir(path.join(f.index, "generations")), [first.generation]);
    const second = await f.run("--allow-deletions");
    assert.equal(second.deletions, 10);
    assert.equal(second.skipped.length, 10);
    assert.ok(second.skipped.every(item => item.reason === (truncate ? "document_too_long" : "invalid_utf8")));
    assert.deepEqual((await f.load(second.generation)).notes.map(row => row.notePath), ["keep.md"]);
  });
}

test("jsbrains note selection compares a strict byte minimum and does not count size-policy skips as deletions", async t => {
  const f = await fixture(t);
  await f.put("shrunk.md", "s".repeat(301));
  await f.put("multi.md", "é".repeat(151));
  await f.put("equal.md", "é".repeat(150));
  const first = await f.run("--min-note-chars", "0");
  assert.deepEqual((await f.load(first.generation)).notes.map(row => row.notePath), ["multi.md", "shrunk.md"]);
  assert.deepEqual(first.skipped, [{ path: "equal.md", reason: "note_below_min_size" }]);
  await f.put("shrunk.md", "s".repeat(300));
  const second = await f.run("--min-note-chars", "0");
  assert.equal(second.deletions, 0);
  assert.ok(second.skipped.some(item => item.path === "shrunk.md" && item.reason === "note_below_min_size"));
  assert.deepEqual((await f.load(second.generation)).notes.map(row => row.notePath), ["multi.md"]);
});

test("a truncated input, HTTP context refusal and invalid UTF-8 are reported while valid notes publish", async t => {
  const f = await fixture(t);
  await f.put("good.md", note("A valid source"));
  await f.put("too-long.md", note("Synthetic over-budget source"));
  await f.put("oversize.md", note("Synthetic oversized body"));
  await f.put("bad.md", Buffer.from([0xc3, 0x28]));
  f.refuseBatch(items => items.some(item => item.source_path === "oversize.md"));
  f.transformRow((row, item) => ["too-long.md", "good.md#Heading"].includes(item.source_path)
    ? { ...row, truncated: true, tokens: f.health.max_tokens } : row);
  const receipt = await f.run();
  const skipped = [
    { path: "bad.md", reason: "invalid_utf8" },
    { path: "oversize.md", reason: "document_too_long" },
    { path: "too-long.md", reason: "document_too_long" },
    { path: "good.md", reason: "document_too_long", blockKey: "#Heading" },
  ];
  assert.deepEqual(receipt.skipped, skipped);
  assert.deepEqual((await f.manifest(receipt.generation)).skipped, skipped);
  const loaded = await f.load(receipt.generation);
  assert.deepEqual(loaded.notes.map(row => row.notePath), ["good.md"]);
  assert.ok(loaded.blocks.refs.length && loaded.blocks.refs.every(row => row.notePath === "good.md"));
  assert.ok(f.requests.every(item => !/^(bad\.md|(?:too-long|oversize)\.md#)/u.test(item.source_path)));
});

test("jsbrains block selection uses inclusive size and suppresses parents only when selected descendants match both edges", async t => {
  const f = await fixture(t);
  await f.put("covered.md", "# Covered\n- 12345678\n- abcdefgh");
  await f.put("gap.md", "# Gap\n\n- 12345678\n- abcdefgh");
  await f.put("short-edge.md", "# Edge\n- 12345678\n- short");
  const result = await f.run("--min-block-chars", "10");
  const keys = (await f.load(result.generation)).blocks.refs.map(row => row.notePath + row.blockKey);
  assert.deepEqual(keys, [
    "covered.md#Covered#{1}", "covered.md#Covered#{2}",
    "gap.md#Gap", "gap.md#Gap#{1}", "gap.md#Gap#{2}",
    "short-edge.md#Edge", "short-edge.md#Edge#{1}",
  ]);
});

test("an index inside the vault is refused before any directory is created", async t => {
  const f = await fixture(t);
  await f.fail(/must be disjoint/u, "--index", path.join(f.vault, "new", "index"));
  assert.deepEqual(await readdir(f.vault), []);
});

test("refuse an index beneath another vault and reject a linked vault subtree", async t => {
  const f = await fixture(t);
  const another = path.join(f.root, "another");
  await mkdir(path.join(another, ".obsidian"), { recursive: true });
  await f.fail(/outside any Obsidian vault/u, "--index", path.join(another, "missing", "index"));
  assert.deepEqual(await readdir(another), [".obsidian"]);
  await f.put("valid.md", note("Valid text"));
  await symlink(another, path.join(f.vault, "link"), process.platform === "win32" ? "junction" : "dir");
  await f.fail(/Symbolic links require an explicit path exclusion/u);
  const receipt = await f.run("--exclude-path", "link");
  assert.equal((await f.load(receipt.generation)).notes.length, 1);
});

if (process.platform !== "win32") {
  test("strict-reader-incompatible POSIX names are reported and never enter generation records", async t => {
    const f = await fixture(t);
    const invalid = ["bad:name.md", "bad\\name.md", "bad\x1fname.md"];
    for (const name of invalid) await f.put(name, note("Skip this input"));
    await f.put("ok.md", note("Keep this input"));
    const receipt = await f.run();
    assert.deepEqual(receipt.skipped, invalid.sort().map(path => ({ path, reason: "invalid_note_path" })));
    assert.deepEqual((await f.load(receipt.generation)).notes.map(row => row.notePath), ["ok.md"]);
  });
}

if (process.getuid?.() > 0 && process.platform !== "win32") {
  test("EACCES reading an indexed note preserves CURRENT instead of classifying it as skipped content", async t => {
    const f = await fixture(t);
    await f.put("locked.md", note("Cannot read"));
    await f.put("okay.md", note("Can read"));
    const first = await f.run();
    const file = path.join(f.vault, "locked.md");
    await chmod(file, 0o000);
    try {
      await f.fail(/EACCES/u, "--allow-deletions");
      assert.equal(await f.current(), first.generation);
    } finally {
      await chmod(file, 0o600);
    }
  });
}

async function smartEnvFixture(f, { maxTokens = 256, settings = {}, extraNames = [], changeRule = (_, rule) => rule } = {}) {
  const directory = path.join(f.root, "desktop");
  for (const sub of ["smart_sources", "smart_blocks", "embedding_models"]) {
    await mkdir(path.join(directory, sub), { recursive: true });
  }
  const profile = { provider_key: "ollama", model_key: model, dimensions: 2, max_tokens: maxTokens };
  const fingerprint = "mf_" + smartTextHash(JSON.stringify(profile));
  await writeFile(path.join(directory, "smart_env.json"), JSON.stringify({
    embedding_models: { default_model_key: "fixture" },
    ...settings,
  }));
  await writeFile(path.join(directory, "embedding_models", "embedding_models.ajson"),
    '"embedding_models:fixture": ' + JSON.stringify(profile) + ',\n');
  const records = [];
  const notes = [];
  const sections = [];
  function addRow(rows, input, text, at) {
    const vector = Buffer.alloc(8);
    vector.writeFloatLE(1, parseInt(hash(input)[0], 16) % 2 * 4);
    const readHash = smartTextHash(text);
    const ref = { file: fingerprint, file_i: rows.length, read_hash: readHash, at };
    rows.push(vector);
    return { last_read: { hash: readHash }, embedding: { default: { [fingerprint]: ref } } };
  }
  for (const name of ["fresh", "changed", "excluded", "deleted", "outside", ...extraNames]) {
    const text = name === "excluded" ? "# Heading\n\nexcluded\n# Private\n\nRemoved from the input\n" : note(name);
    const relative = name + ".md";
    const at = name === "fresh" ? Date.UTC(2026, 9, 31, 23) : Date.UTC(2026, 10, 1);
    if (name !== "outside") await f.put(relative, text);
    const block = text.split("\n").slice(2, name === "excluded" ? 3 : 4).join("\n");
    const source = {
      path: relative,
      ...addRow(notes, name + ":\n" + text, text, at),
      block_embedding_selection: changeRule(name, {
        version: 2, min_chars: 0, max_input_chars: Math.floor(maxTokens * 3.7), source_key: relative,
        requires_reimport: false,
      }),
      blocks_data: {
        "#Heading": { lines: [1, name === "excluded" ? 3 : 4], should_embed: false },
        "#Heading#{1}": {
          lines: [3, name === "excluded" ? 3 : 4], size: block.length, should_embed: true,
          ...addRow(sections, name + " > Heading\n" + block, block, at),
        },
      },
    };
    if (name === "fresh") {
      source.blocks_data["#Retired"] = { lines: [1, 4], ...addRow(sections, "retired", block) };
    }
    records.push(JSON.stringify("smart_sources:" + relative) + ": " + JSON.stringify(source) + ",\n");
  }
  await writeFile(path.join(directory, "smart_sources", "smart_sources.ajson"), records.join(""));
  await writeFile(path.join(directory, "smart_sources", "smart_sources_1.ajson"), '"smart_sources:deleted.md": null,\n');
  await writeFile(path.join(directory, "smart_sources", fingerprint), Buffer.concat(notes));
  await writeFile(path.join(directory, "smart_blocks", fingerprint), Buffer.concat(sections));
  return directory;
}

test("bootstrap imports fresh rows and encodes stale, transformed and tombstoned inputs", async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  const desktop = await smartEnvFixture(f);
  await f.put("changed.md", note("edited"));
  const receipt = await f.run("bootstrap", "--from-smart-env", desktop, "--exclude-heading", "Private");
  const manifest = await f.manifest(receipt.generation);
  assert.deepEqual(manifest.bootstrap.imported, { notes: 1, sections: 2 });
  assert.equal(manifest.bootstrap.verification.status, "passed");
  assert.equal(manifest.bootstrap.verification.sampleCount, 3);
  assert.equal(manifest.bootstrap.verification.medianCosine, 1);
  assert.equal(manifest.bootstrap.encoded.notes, 3);
  assert.equal(manifest.sources["fresh.md"].note.provenance, "sc-hash32");
  assert.equal(manifest.sources["fresh.md"].blocks["#Heading#{1}"].provenance, "sc-hash32");
  assert.equal(manifest.sources["changed.md"].note.provenance, undefined);
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  process.env.SMART_ENV_QUERY_FINGERPRINT = manifest.fingerprint;
  const generation = await resolveExternalSemanticGeneration();
  assert.ok(generation.manifest.encoderProfile);
  const { sourceProofs } = await readExternalSemanticGeneration(generation);
  assert.equal(sourceProofs.get("fresh.md").note.provenance, "sc-hash32");
  assert.equal(sourceProofs.get("fresh.md").blocks["#Heading#{1}"].provenance, "sc-hash32");
  assert.equal(sourceProofs.get("changed.md").note.provenance, undefined);
  assert.equal(manifest.stats.encoded, f.requests.length - 3);
  assert.equal(await f.current(), receipt.generation);
  const loaded = await f.load(receipt.generation);
  assert.equal(loaded.notes.length, 4);
  assert.ok(f.requests.every(row => !row.input.includes("Removed from the input")));
  assert.ok(loaded.blocks.refs.some(row => row.notePath === "fresh.md" && row.blockKey === "#Heading#{1}"));
  assert.ok(!loaded.blocks.refs.some(row => row.notePath === "fresh.md" && row.blockKey === "#Heading"));
  f.requests.length = 0;
  const incremental = await f.run("--exclude-heading", "Private");
  assert.equal(incremental.encoded, 0);
  assert.equal((await f.manifest(incremental.generation)).sources["fresh.md"].note.provenance, "sc-hash32");
  assert.equal(f.requests.length, 0);
  await f.fail(/requires an index without CURRENT/u, "bootstrap", "--from-smart-env", desktop);
  assert.equal(await f.current(), incremental.generation);
  assert.equal(f.requests.length, 0);
});

test("bootstrap records readable rows and protects active notes when a refresh refuses their encoding", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f);
  f.transformRow((row, item) => item.source_path === "excluded.md"
    ? { ...row, truncated: true, tokens: f.health.max_tokens } : row);
  const receipt = await f.run("bootstrap", "--from-smart-env", desktop, "--exclude-heading", "Private");
  const { bootstrap, stats, skipped } = await f.manifest(receipt.generation);
  assert.deepEqual(skipped, [{ path: "excluded.md", reason: "document_too_long" }]);
  assert.equal(bootstrap.imported.sections, 2);
  assert.equal(stats.notes + stats.sections, stats.imported + stats.encoded);
  const loaded = await f.load(receipt.generation);
  assert.ok(!loaded.notes.some(row => row.notePath === "excluded.md"));
  assert.ok(!loaded.blocks.refs.some(row => row.notePath === "excluded.md"));

  await f.put("fresh.md", note("Changed after the bootstrap"));
  f.transformRow((row, item) => ["excluded.md", "fresh.md"].includes(item.source_path)
    ? { ...row, truncated: true, tokens: f.health.max_tokens } : row);
  await f.fail(/Deletion limit exceeded \(1 of 3 active notes not publishable\)/u, "--exclude-heading", "Private");
  assert.equal(await f.current(), receipt.generation);
  assert.deepEqual(await readdir(path.join(f.index, "generations")), [receipt.generation]);
  const refresh = await f.run("--exclude-heading", "Private", "--allow-deletions");
  const refreshed = await f.load(refresh.generation);
  assert.equal(refresh.deletions, 1);
  assert.ok(!refreshed.notes.some(row => row.notePath === "fresh.md"));
  assert.ok(!refreshed.blocks.refs.some(row => row.notePath === "fresh.md"));
});

test("bootstrap applies the producer's strict source size cutoff to note candidates", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f);
  const args = ["bootstrap", "--from-smart-env", desktop, "--min-note-chars", String(note("fresh").length)];
  const preview = await f.run(...args, "--verify-only");
  assert.deepEqual(preview.excludedNotes, { invalidPath: 0, invalidUtf8: 0, belowMinSize: 1 });
  const receipt = await f.run(...args);
  const manifest = await f.manifest(receipt.generation);
  const loaded = await f.load(receipt.generation);
  assert.deepEqual(manifest.skipped, [{ path: "fresh.md", reason: "note_below_min_size" }]);
  assert.equal(manifest.bootstrap.imported.notes, 2);
  assert.ok(!loaded.notes.some(row => row.notePath === "fresh.md"));
  assert.ok(f.requests.every(item => !item.source_path.startsWith("fresh.md")));
});

test("bootstrap queues all rows when the Smart Env fingerprint differs", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f, { maxTokens: 512 });
  const receipt = await f.run("bootstrap", "--from-smart-env", desktop);
  const { bootstrap, stats } = await f.manifest(receipt.generation);
  assert.deepEqual(bootstrap.imported, { notes: 0, sections: 0 });
  assert.equal(bootstrap.verification.status, "no-imports");
  assert.equal(stats.encoded, stats.notes + stats.sections);
});

test("bootstrap reports incompatible selection rules and requires explicit re-encoding to publish", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f, {
    changeRule(name, rule) {
      if (name === "fresh") return { ...rule, version: 3 };
      if (name === "changed") return { ...rule, min_chars: 1 };
      if (name === "excluded") return { ...rule, max_input_chars: rule.max_input_chars - 1 };
      if (name === "unversioned") return undefined;
      return rule;
    },
    extraNames: ["unversioned"],
  });
  const args = ["bootstrap", "--from-smart-env", desktop];
  const preview = await f.run(...args, "--verify-only");
  assert.equal(preview.sectionsWithRuleMismatch, 4);
  assert.deepEqual(preview.imported, { notes: 4, sections: 0 });
  await assert.rejects(f.current(), { code: "ENOENT" });
  f.requests.length = 0;
  await f.fail(/selection rule mismatch for 4 section\(s\)/u, ...args);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await readdir(path.join(f.index, "generations")), []);
  const receipt = await f.run(...args, "--allow-selection-mismatch", "--max-samples", "20");
  const manifest = await f.manifest(receipt.generation);
  assert.equal(manifest.bootstrap.sectionsWithRuleMismatch, 4);
  assert.deepEqual(manifest.bootstrap.imported, { notes: 4, sections: 0 });
  assert.equal(manifest.bootstrap.encoded.sections, 6);
  assert.ok(f.requests.some(row => row.source_path === "fresh.md#Heading#{1}"));
  assert.equal(manifest.sources["fresh.md"].blocks["#Heading#{1}"].provenance, undefined);
});

test("bootstrap samples a rare encoding month in both vector types within the configured cap", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f, { extraNames: Array.from({ length: 52 }, (_, index) => "recent-" + index) });
  const args = ["bootstrap", "--from-smart-env", desktop, "--verify-only"];
  await f.fail(/--max-samples requires bootstrap/u, "--max-samples", "20");
  await f.fail(/from 20 to 500/u, ...args, "--max-samples", "19");
  await f.fail(/from 20 to 500/u, ...args, "--max-samples", "501");

  const limited = await f.run(...args, "--max-samples", "20");
  assert.equal(limited.verification.sampleCount, 20);
  assert.deepEqual(limited.verification.strata, [
    { kind: "notes", period: "2026-10", candidates: 1, planned: 1, compared: 1 },
    { kind: "notes", period: "2026-11", candidates: 54, planned: 9, compared: 9 },
    { kind: "sections", period: "2026-10", candidates: 1, planned: 1, compared: 1 },
    { kind: "sections", period: "2026-11", candidates: 54, planned: 9, compared: 9 },
  ]);
  assert.ok(f.requests.some(row => row.source_path === "fresh.md"));
  assert.ok(f.requests.some(row => row.source_path === "fresh.md#Heading#{1}"));
  f.requests.length = 0;
  const standard = await f.run(...args);
  assert.equal(standard.verification.sampleCount, 100);
  assert.equal(f.requests.length, 100);
});

test("bootstrap re-encodes the renamed note and its section with the new breadcrumb", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f);
  await rename(path.join(f.vault, "fresh.md"), path.join(f.vault, "renamed.md"));
  const receipt = await f.run("bootstrap", "--from-smart-env", desktop);
  const manifest = await f.manifest(receipt.generation);
  assert.equal(manifest.sources["fresh.md"], undefined);
  assert.equal(manifest.sources["renamed.md"].note.provenance, undefined);
  assert.deepEqual(f.requests.filter(row => row.source_path.startsWith("renamed.md")).map(row => row.input), [
    "renamed:\n" + note("fresh"),
    "renamed > Heading\nfresh\n",
  ]);
});

test("bootstrap detects a vector file change before accepting its scanned candidates", async t => {
  const f = await fixture(t);
  const desktop = await realpath(await smartEnvFixture(f));
  const profile = { provider_key: "ollama", model_key: model, dimensions: 2, max_tokens: 256 };
  const fingerprint = "mf_" + smartTextHash(JSON.stringify(profile));
  const vault = await realpath(f.vault);
  const scan = await inventory(vault, []);
  const entries = [...scan.files];
  scan.files[Symbol.iterator] = function* () {
    yield* entries;
    appendFileSync(path.join(desktop, "smart_sources", fingerprint), Buffer.alloc(8));
  };
  await assert.rejects(scanBootstrap(desktop, vault, scan, {
    fingerprint, model: profile,
    chunking: { minNoteChars: 1, minBlockChars: 0, excludedHeadings: [],
      smartEnvSelection: { embedBlocks: true }, blockMaxTokens: 256 },
  }), /Smart Environment changed during bootstrap scan/u);
});

test("Smart Environment range selection favors a child when the parent would lose more text", () => {
  const blocks = [
    ["#", [1, 2], "abcdefghijkl\nno", "Doc"],
    ["##{1}", [1, 1], "abcdefghijkl", "Doc"],
    ["##{2}", [2, 2], "no", "Doc"],
  ];
  assert.deepEqual([...selectSmartEnvBlocks(blocks, 3, 4)], ["##{1}"]);
  assert.deepEqual([...selectSmartEnvBlocks(blocks, 3, 5)], ["#"]);
});

test("bootstrap refuses publication on one bad sampled vector before encoding any misses", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f);
  f.transformRow((row, item) => item.source_path === "fresh.md" ? { ...row, vector: row.vector.reverse() } : row);
  await f.fail(/Bootstrap verification failed/u, "bootstrap", "--from-smart-env", desktop);
  await assert.rejects(f.current(), { code: "ENOENT" });
  assert.deepEqual(await readdir(path.join(f.index, "generations")), []);
  assert.ok(f.requests.every(row => !row.source_path.startsWith("deleted.md")));
});

test("bootstrap verification-only measures coverage without encoding misses or publishing", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f);
  await f.put("invalid.md", Buffer.from([0xff]));
  const receipt = await f.run("bootstrap", "--from-smart-env", desktop, "--verify-only", "--max-samples", "38");
  assert.deepEqual(receipt.imported, { notes: 3, sections: 3 });
  assert.deepEqual(receipt.toEncode, { notes: 1, sections: 2 });
  assert.deepEqual(receipt.sectionSelection, {
    shared: 3, smartEnvOnly: 1, producerOnly: 2, smartEnvOutsideCorpus: 1,
  });
  assert.deepEqual(receipt.excludedNotes, { invalidPath: 0, invalidUtf8: 1, belowMinSize: 0 });
  assert.equal(f.requests.length, 6);
  await assert.rejects(f.current(), { code: "ENOENT" });
  assert.deepEqual(await readdir(path.join(f.index, "generations")), []);
});

test("bootstrap and its refresh mirror Smart Environment exclusions and Desktop fence keys", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f, { settings: {
    smart_sources: { file_exclusions_list: ["deleted.md"], folder_exclusions_list: ["hidden-*"] },
    smart_blocks: { embed_blocks: true, min_chars: 0 },
    gitignore_exclusions: ["archive"],
  } });
  await mkdir(path.join(f.vault, "hidden-archive"));
  await mkdir(path.join(f.vault, "archive"));
  await f.put("archive/keep.md", note("The parent matches but this file does not"));
  await f.put("hidden-archive/keep.md", note("Excluded by folder glob"));
  await f.put("ignore#hash.md", note("Excluded by key syntax"));
  await f.put("fenced.md", "# Outer\n~~~\n# Desktop heading\nVisible content\n~~~");
  const receipt = await f.run("bootstrap", "--from-smart-env", desktop);
  const loaded = await f.load(receipt.generation);
  assert.deepEqual(loaded.notes.map(row => row.notePath), ["archive/keep.md", "changed.md", "excluded.md", "fenced.md", "fresh.md"]);
  assert.ok(loaded.blocks.refs.some(row => row.notePath === "fenced.md" && row.blockKey === "#Desktop heading#{1}"));
  assert.ok(f.requests.every(row => !/^(?:hidden-archive\/|ignore#hash\.md|deleted\.md)/u.test(row.source_path)));
  f.requests.length = 0;
  const refresh = await f.run();
  assert.equal(refresh.encoded, 0);
  assert.equal(f.requests.length, 0);
});

test("bootstrap honors disabled block embedding even when the store still has block vectors", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f, { settings: { smart_blocks: { embed_blocks: false } } });
  const receipt = await f.run("bootstrap", "--from-smart-env", desktop);
  assert.equal(receipt.notes, 4);
  assert.equal(receipt.sections, 0);
  assert.ok(f.requests.every(row => row.entity_kind === "source"));
});

test("bootstrap stops when the bridge serves the sample from its cache", async t => {
  const f = await fixture(t);
  const desktop = await smartEnvFixture(f);
  f.transformRow(row => ({ ...row, cache_hit: true }));
  const result = await f.start("bootstrap", "--from-smart-env", desktop, "--verify-only").result;
  assert.equal(result.error?.code, 1);
  assert.match(result.stderr, /requires uncached/u);
  assert.equal(JSON.parse(result.stdout).verification.status, "incomplete");
  assert.equal(f.requests.length, 1);
  await assert.rejects(f.current(), { code: "ENOENT" });
});

async function acquisitionFixture(t, { notes = 1, sections = true } = {}) {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  for (let i = 0; i < notes; i++) await f.put(`N${i}.md`, note("Synthetic source #fixture."));
  const { generation: id } = await f.run(...(sections ? [] : ["--min-block-chars", "1000"]));
  const manifest = await f.manifest(id);
  const pointer = path.join(f.index, "CURRENT");
  process.env.SMART_ENV_GENERATION_POINTER = pointer;
  process.env.SMART_ENV_QUERY_FINGERPRINT = manifest.fingerprint;
  const activate = next => activateGeneration(pointer, next);
  return { ...f, id, manifest, pointer, activate,
    save: m => writeFile(path.join(f.generation(id), "generation.json"), JSON.stringify(m)) };
}

function searchWorker(t, pauseLoads = [], pauseManifest) {
  const worker = new Worker(new URL("./fixtures/semantic-generation-acquisition-worker.mjs", import.meta.url),
    { workerData: { pauseLoads, pauseManifest }, execArgv: [] });
  t.after(() => worker.terminate());
  function begin(options = {}) {
    const { port1, port2 } = new MessageChannel();
    const first = once(port1, "message").then(([message]) => message);
    worker.postMessage({ ...options, port: port2 }, [port2]);
    async function finish() {
      try {
        let reply = await first;
        if (reply.pinned) {
          const next = once(port1, "message");
          port1.postMessage("release");
          [reply] = await next;
        }
        if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
        return reply.result;
      } finally {
        port1.close();
      }
    }
    return { first, finish };
  }
  return { begin, acquire: options => begin(options).finish(),
    loading: () => once(worker, "message").then(([message]) => message) };
}

const invalidPublication = { reasonCode: "semantic_publication_invalid", retryable: false };

test("acquisition refuses a produced manifest without its encoding and source proofs", async t => {
  const f = await acquisitionFixture(t);
  const reader = searchWorker(t);
  for (const [label, change] of [
    ["unsupported version", m => { m.version++; }],
    ["encoding lock", m => { m.lockHash = "0".repeat(64); }],
    ["absent inventory hashes", m => { delete m.inventoryHashes; }],
    ["absent inventory stamps", m => { delete m.inventoryStamps; }],
    ["absent proofs", m => { delete m.sources; }],
    ["absent artifacts", m => { delete m.artifacts; }],
    ["wrong stats", m => { m.stats.sections++; }],
    ["wrong disposition counts", m => { m.stats.encoded++; }],
    ["registry seal", m => { m.artifacts["smart_env.json"].sha256 = "0".repeat(64); }],
    ["wrong proof row", m => { m.sources["N0.md"].note.row++; }],
    ["wrong block range", m => { Object.values(m.sources["N0.md"].blocks)[0].lines[1]++; }],
    ["unknown provenance", m => { m.sources["N0.md"].note.provenance = "unknown"; }],
    ["missing input seal", m => { delete m.sources["N0.md"].note.inputSha256; }],
    ["missing section proof", m => { m.sources["N0.md"].blocks = {}; }],
    ["vector seal disagrees", m => { m.vectors.sections.sha256 = "0".repeat(64); }],
    ["artifact length", m => { m.artifacts["smart_env.json"].size++; }],
    ["unresealed model identity", m => { m.identity.revision += " changed"; }],
    ["indexed notes exceed candidates", m => { m.coverage.indexedNotes = ++m.vectors.notes.count; }],
    ["source digest contradicts inventory", m => { m.sources["N0.md"].sha256 = "0".repeat(64); }],
    ["unreported candidate", m => { m.inventoryStamps["Other.md"] = "synthetic"; }],
    ["foreign vault", m => { m.vaultBinding = "0".repeat(64); }],
    ["wrong coverage counts", m => { m.coverage.indexedSections++; }],
  ]) await t.test(label, async () => {
    const m = structuredClone(f.manifest);
    change(m);
    await f.save(m);
    await assert.rejects(reader.acquire(), invalidPublication);
  });
});

test("acquisition refuses sealed vector rows that violate unit L2", async t => {
  const f = await acquisitionFixture(t);
  const reader = searchWorker(t);
  for (const [kind, folder, scale] of [["notes", "smart_sources", 0], ["sections", "smart_blocks", 2]]) {
    const relative = folder + "/" + f.manifest.fingerprint;
    const disk = path.join(f.generation(f.id), relative);
    const original = await readFile(disk);
    const vector = Buffer.from(original);
    for (let offset = 0; offset < f.manifest.model.dimensions * 4; offset += 4) {
      vector.writeFloatLE(vector.readFloatLE(offset) * scale, offset);
    }
    const manifest = structuredClone(f.manifest);
    manifest.artifacts[relative].sha256 = manifest.vectors[kind].sha256 = hash(vector);
    await writeFile(disk, vector);
    await f.save(manifest);
    await assert.rejects(reader.acquire(), invalidPublication);
    await writeFile(disk, original);
  }
});

test("acquisition classifies transient manifest reads as retryable and reloads", async t => {
  const f = await acquisitionFixture(t);
  const reader = searchWorker(t);
  for (const readError of [
    ...["EMFILE", "EIO", "EAGAIN", "EBUSY", "ETIMEDOUT"].map(code => ({ code })),
    { name: "TimeoutError" },
  ]) {
    await t.test(JSON.stringify(readError), async () => {
      await assert.rejects(reader.acquire({ readError }), { reasonCode: "semantic_publication_unavailable", retryable: true });
    });
  }
  assert.equal((await reader.acquire()).id, f.id);
});

test("every sealed file participates in warm acquisition, including the section vector file", async t => {
  const f = await acquisitionFixture(t);
  const reader = searchWorker(t);
  const valid = await reader.acquire({ checkImmutable: true });
  assert.deepEqual(valid.tags, ["fixture"]);
  assert.ok(valid.blocks > 0);
  for (const file of Object.keys(f.manifest.artifacts)) {
    const disk = path.join(f.generation(f.id), file);
    const original = await readFile(disk);
    const corrupt = Buffer.from(original);
    corrupt[0] ^= 1;
    await writeFile(disk, corrupt);
    await assert.rejects(reader.acquire(), invalidPublication, file);
    await writeFile(disk, original);
  }
  const blockFile = path.join(f.generation(f.id), "smart_blocks", f.manifest.fingerprint);
  await unlink(blockFile);
  await assert.rejects(reader.acquire(), invalidPublication);
  await mkdir(blockFile);
  await assert.rejects(reader.acquire(), invalidPublication);
  await writeFile(f.pointer, f.id);
  await assert.rejects(reader.acquire(), invalidPublication);
});

test("acquisition admits zero declared sections and rechecks age and note coverage on warm hits", async t => {
  const f = await acquisitionFixture(t, { notes: 9, sections: false });
  // One short candidate has no vector; use the real producer's denominator.
  await f.put("Short.md", "");
  const { generation: id } = await f.run("--min-block-chars", "1000");
  const file = path.join(f.generation(id), "generation.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(manifest.coverage, { indexedNotes: 9, candidateNotes: 10, indexedSections: 0 });
  const reader = searchWorker(t);
  const builtAt = Date.parse(manifest.builtAt);
  const limit = builtAt + 86_400_000;
  const first = await reader.acquire({ now: limit });
  assert.equal(first.blocks, 0);
  assert.equal((await reader.acquire({ now: limit })).loads, 1);
  await assert.rejects(reader.acquire({ now: limit + 1, requireFresh: true }), { reasonCode: "semantic_generation_too_old" });
  const reply = await reader.acquire({ now: limit - 1, nowAfterUse: limit + 120_000 });
  assert.equal(reply.checkedAt, new Date(limit + 120_000).toISOString());
  assert.equal(reply.ageSeconds, 86_520);
  assert.equal((await reader.acquire({ now: limit + 1 })).ageSeconds, 86_400.001);
  await assert.rejects(reader.acquire({ now: limit - 1, nowAfterUse: limit + 1, requireFresh: true }),
    { reasonCode: "semantic_generation_too_old", retryable: false });
  assert.equal((await reader.acquire({ now: limit, requireFresh: true })).ageSeconds, 86_400);
  await assert.rejects(reader.acquire({ now: builtAt - 1 }), invalidPublication);
  await reader.acquire({ now: builtAt });
  await assert.rejects(reader.acquire({ minCoverage: 90.0001 }), { reasonCode: "semantic_coverage_insufficient" });
  for (let i = 9; i < 89; i++) await f.put(`N${i}.md`, note("Synthetic source."));
  for (let i = 1; i < 10; i++) await f.put(`Short${i}.md`, "");
  const below = await f.run("--min-block-chars", "1000");
  const next = JSON.parse(await readFile(path.join(f.generation(below.generation), "generation.json"), "utf8"));
  assert.equal(next.coverage.indexedNotes, 89);
  assert.equal(next.coverage.candidateNotes, 99);
  await assert.rejects(reader.acquire({ minCoverage: 90, now: Date.parse(next.builtAt) }),
    { reasonCode: "semantic_coverage_insufficient" });
});

test("acquisition reads the configured row cap before loading a generation", async t => {
  const f = await acquisitionFixture(t, { notes: 2 });
  const rows = f.manifest.vectors.notes.count + f.manifest.vectors.sections.count;
  assert.ok(rows >= 2, "a cap of one row less is a valid setting");
  const reader = searchWorker(t);
  await assert.rejects(reader.acquire({ maxRows: rows - 1 }), invalidPublication);
  const admitted = await reader.acquire({ maxRows: rows });
  assert.equal(admitted.id, f.id);
  assert.equal(admitted.loads, 1, "the refused generation was never loaded");
});

test("atomic rotation coalesces cold B, preserves leased A and refuses a third active generation", { timeout: 30_000 }, async t => {
  const f = await acquisitionFixture(t);
  await f.put("Second.md", note("Another synthetic note."));
  const { generation: b } = await f.run();
  await f.put("Third.md", note("Third synthetic note."));
  const { generation: c } = await f.run();
  await f.activate(f.id);
  const reader = searchWorker(t, [f.id, b]);
  const gateA = reader.loading();
  const a = reader.begin({ hold: true });
  const pausedA = await gateA;
  assert.equal(pausedA.id, f.id);
  await f.activate(b);
  const gateB = reader.loading();
  const one = reader.begin();
  const pausedB = await gateB;
  const requested = reader.loading();
  const two = reader.begin({ announce: true });
  assert.equal((await requested).requested, true);
  assert.equal(pausedB.id, b);
  pausedB.port.postMessage("release");
  const [first, second] = await Promise.all([one.finish(), two.finish()]);
  assert.equal(first.key, second.key);
  assert.equal(second.notes, 2);
  assert.equal(second.loads, 1);
  pausedA.port.postMessage("release");
  assert.equal((await a.first).pinned, f.id);
  const warm = reader.begin({ hold: true });
  assert.equal((await warm.first).pinned, b);
  await f.activate(c);
  await assert.rejects(reader.acquire(), { reasonCode: "semantic_generation_busy", retryable: true });
  assert.equal((await a.finish()).notes, 1);
  assert.equal((await reader.acquire()).notes, 3);
  const pinnedB = await warm.finish();
  assert.equal(pinnedB.key, second.key);
  assert.equal(pinnedB.loads, 1);
});

test("purged cold A fails before delivery and an unreadable B never serves warm A", async t => {
  const f = await acquisitionFixture(t);
  await f.put("Second.md", note("Another synthetic note."));
  const { generation: b } = await f.run();
  await f.activate(f.id);
  const warm = searchWorker(t);
  assert.equal((await warm.acquire()).id, f.id);
  const cold = searchWorker(t, [f.id]);
  const gate = cold.loading();
  const pending = cold.begin();
  const paused = await gate;
  await f.activate(b);
  await rm(f.generation(f.id), { recursive: true });
  paused.port.postMessage("release");
  await assert.rejects(pending.finish(), { reasonCode: "semantic_generation_disappeared", retryable: true });
  const file = path.join(f.generation(b), "generation.json");
  await writeFile(file, "{");
  await assert.rejects(warm.acquire(), invalidPublication);
});

test("B is immediately usable while A is still reading its first manifest", { timeout: 30_000 }, async t => {
  const f = await acquisitionFixture(t);
  await f.put("Second.md", note("Another synthetic note."));
  const { generation: b } = await f.run();
  await f.activate(f.id);
  const reader = searchWorker(t, [], f.id);
  const gate = reader.loading();
  const a = reader.begin();
  const paused = await gate;
  await f.activate(b);
  try {
    assert.equal((await reader.acquire()).id, b);
  } finally { paused.port.postMessage("release"); }
  assert.equal((await a.finish()).id, f.id);
  assert.equal((await reader.acquire()).loads, 1);
});

// Whatever looks like a frontmatter, every nonblank line of a windowed note is in a window, or the refusal of the
// note names it: no line is ever left out in silence.
test("long-note windows start at line 1 and cover every nonblank line, or name the line that refuses the note", async () => {
  const body = Array.from({ length: 40 }, (_, i) => "line " + i).join("\n");
  const rule = body + "\n\n---\n\nEnd.\n";
  const cases = {
    "frontmatter": "---\ntags: [a]\n---\n# Title\n\n" + rule,
    "closing fence indented": "---\ntags: [a]\n ---\n" + rule,
    "BOM": "\uFEFF---\ntags: [a]\n---\n" + rule,
    "opening fence with trailing spaces": "--- \ntags: [a]\n---\n" + rule,
    "empty frontmatter": "---\n---\n" + rule,
    "CRLF": ("---\ntags: [a]\n---\n" + rule).replace(/\n/gu, "\r\n"),
    "frontmatter wider than a window": "---\n" + Array.from({ length: 30 }, (_, i) => "key" + i + ": value").join("\n") + "\n---\nBody line\n",
    "unclosed frontmatter": "---\ntags: [a]\n" + body + "\n",
    "the parser's frontmatter key as a heading on line 1": "# ---frontmatter---\n" + rule,
    "frontmatter, then that heading": "---\ntags: [a]\n---\n# ---frontmatter---\n" + rule,
    "a rule on line 1 and another below": "---\n\nOpening paragraph.\n\n" + body + "\n---\n\nEnd.\n",
    "no frontmatter": rule,
    "a frontmatter line over the context": "---\ntitle: " + "x".repeat(90) + "\n---\n" + rule,
  };
  const tokens = async input => input.length;
  for (const [name, raw] of Object.entries(cases)) {
    const lines = raw.split("\n");
    const { windows, overLength } = await lineWindows("Dir/Fm.md", raw, 80, tokens);
    assert.ok(windows.length > 1, name);
    const covered = new Set();
    for (const [i, window] of windows.entries()) {
      assert.equal(window.key, "#{w" + (i + 1) + "}", name);
      assert.ok(window.input.length <= 80 && window.input.startsWith("Dir > Fm\n"), name);
      assert.equal(window.text, lines.slice(window.range[0] - 1, window.range[1]).join("\n"), name);
      for (let line = window.range[0]; line <= window.range[1]; line++) covered.add(line);
    }
    lines.forEach((line, i) => assert.ok(!line.trim() || covered.has(i + 1) || overLength.includes(i + 1),
      `${name}: line ${i + 1} is neither in a window nor named in the refusal`));
    // A line over the context is split into windows of its own: no case refuses its note.
    assert.deepEqual(overLength, [], name);
    assertFragmentsCover(windows, lines, name);
    // A note without a line over the context gets exactly the windows of the producer before the split (#397).
    const legacy = await legacyLineWindows("Dir/Fm.md", raw, 80, tokens);
    if (!legacy.overLength.length) assert.deepEqual({ windows, overLength }, legacy, name);
  }
});

// lineWindows as published before a line over the context was split: the reference for every note without one.
async function legacyLineWindows(relative, raw, maxTokens, tokens) {
  const lines = raw.split("\n");
  const prefix = relative.split("/").join(" > ").replace(".md", "") + "\n";
  const windows = [];
  const overLength = [];
  const fits = async (start, end) => await tokens(prefix + lines.slice(start, end).join("\n")) <= maxTokens;
  for (let start = 0; start < lines.length;) {
    if (!lines[start].trim()) {
      start++;
      continue;
    }
    if (!await fits(start, start + 1)) {
      overLength.push(start + 1);
      start++;
      continue;
    }
    let end = start + 1;
    while (end < lines.length && (lines[end].trim() ? await fits(start, end + 1) : true)) end++;
    while (end > start + 1 && !lines[end - 1].trim()) end--;
    const text = lines.slice(start, end).join("\n");
    windows.push({ key: "#{w" + (windows.length + 1) + "}", range: [start + 1, end], text, input: prefix + text });
    start = end;
  }
  return { windows, overLength };
}

// The windows of a split line all name that line, carry its whole text (what the reader hashes), and their inputs,
// after the breadcrumb, are well-formed slices that rebuild the line exactly, in order.
function assertFragmentsCover(windows, lines, name, prefix = "Dir > Fm\n") {
  const byLine = new Map();
  for (const window of windows) {
    if (window.input === prefix + window.text) continue;
    assert.equal(window.range[0], window.range[1], name);
    assert.equal(window.text, lines[window.range[0] - 1], name);
    assert.ok(window.input.startsWith(prefix), name);
    if (!byLine.has(window.range[0])) byLine.set(window.range[0], []);
    byLine.get(window.range[0]).push(window.input.slice(prefix.length));
  }
  for (const [line, fragments] of byLine) {
    assert.ok(fragments.length >= 2, `${name}: line ${line}`);
    assert.equal(fragments.join(""), lines[line - 1], `${name}: line ${line} is rebuilt by its windows`);
    assert.ok(fragments.every(fragment => fragment.length && fragment.isWellFormed()), `${name}: line ${line} has a broken fragment`);
  }
  return byLine;
}

test("long-note windows split a line over the context at sentence, then word, then code point boundaries", async () => {
  const words = input => 2 + (input.match(/\S+/gu) ?? []).length;
  const units = async input => input.length;
  // About 1 200 tokens of French prose with accents and punctuation, on one line between short lines.
  const sentences = Array.from({ length: 80 }, (_, i) =>
    `Phrase ${i} : l'été à Lyon, Zoé écrit « bonjour » ; puis elle repart, sûre d'elle${[".", " !", " ?", "…"][i % 4]}`);
  const prose = sentences.join(" ");
  const raw = "---\ntags: [a]\n---\n# Prose\n\nIntro line.\n" + prose + "\nAfter line.\n\nEnd.\n";
  const lines = raw.split("\n");
  assert.ok(words("Dir > Fm\n" + prose) > 1_100);
  const first = await lineWindows("Dir/Fm.md", raw, 512, async input => words(input));
  assert.deepEqual(first.overLength, []);
  assert.deepEqual(first, await lineWindows("Dir/Fm.md", raw, 512, async input => words(input)), "deterministic");
  const fragments = assertFragmentsCover(first.windows, lines, "prose").get(7);
  assert.equal(fragments.length, 3);
  assert.ok(first.windows.every(window => words(window.input) <= 512));
  // Each cut ends a sentence; the windows of line 7 sit between the window that ends at line 6 and the one after it.
  fragments.slice(0, -1).forEach(fragment => assert.match(fragment, /[.!?…] $/u));
  assert.deepEqual(first.windows.map(window => window.range), [[1, 6], [7, 7], [7, 7], [7, 7], [8, 10]]);
  assert.deepEqual(first.windows.map(window => window.key), ["#{w1}", "#{w2}", "#{w3}", "#{w4}", "#{w5}"]);

  // Without a sentence end in the second half of the room, a word boundary; without one, a code point boundary.
  const plain = "word ".repeat(1_500).trim();
  const byWord = assertFragmentsCover((await lineWindows("Dir/Fm.md", plain, 512, async input => words(input))).windows,
    [plain], "words").get(1);
  assert.ok(byWord.slice(0, -1).every(fragment => fragment.endsWith("word ")));
  const solid = "x".repeat(5_000);
  const bySize = await lineWindows("Dir/Fm.md", solid, 512, units);
  assert.deepEqual(bySize.windows.map(window => window.input.length), [...Array(9).fill(512), 9 + 5_000 - 9 * 503]);
  assertFragmentsCover(bySize.windows, [solid], "no space");

  // Room for 71 UTF-16 units after the breadcrumb: a naive cut would fall inside a surrogate pair, or before a
  // combining mark, a variation selector or a zero-width joiner.
  for (const [name, line] of Object.entries({
    "surrogate pairs": "😀".repeat(500),
    "joined emoji and marks": "e\u0301👩\u200d👩\u200d👧❤\ufe0f".repeat(60) + "é".repeat(71),
    "one unit, then pairs": "a" + "𝔸".repeat(500),
  })) {
    const { windows, overLength } = await lineWindows("Dir/Fm.md", line, 80, units);
    assert.deepEqual(overLength, [], name);
    const pieces = assertFragmentsCover(windows, [line], name).get(1);
    assert.ok(windows.every(window => window.input.length <= 80), name);
    pieces.slice(1).forEach(piece => assert.doesNotMatch(piece, /^[\p{M}\u200d]/u, name));
    pieces.slice(0, -1).forEach(piece => assert.doesNotMatch(piece, /\u200d$/u, name));
  }

  // A code point that alone exceeds the context, or a breadcrumb that fills it, cannot be split: the line refuses
  // its note as before, named, after a bounded number of calls, and the lines around it are still windowed.
  let calls = 0;
  const heavy = async input => (calls++, input.length + 1_000 * (input.match(/\u331a/gu) ?? []).length);
  const blocked = "Before.\n" + "x".repeat(100) + "\u331a" + "y".repeat(100) + "\nAfter.\n";
  const refused = await lineWindows("Dir/Fm.md", blocked, 80, heavy);
  assert.deepEqual(refused.overLength, [2]);
  assert.deepEqual(refused.windows.map(window => window.range), [[1, 1], [3, 3]]);
  assert.ok(calls < 100, `${calls} calls`);
  assert.deepEqual((await lineWindows("Dir/Fm.md", "a\nbb\n", 9, units)).overLength, [1, 2]);
  // A line that would need more than 16 windows (here 17 × 71 units) is refused whole: it is not prose, and its
  // windows would cost encoder time and reader rows for little meaning.
  assert.deepEqual((await lineWindows("Dir/Fm.md", "x".repeat(16 * 71), 80, units)).overLength, []);
  assert.deepEqual((await lineWindows("Dir/Fm.md", "x".repeat(16 * 71 + 1), 80, units)), { windows: [], overLength: [1] });
});

test("long-note windows bound the split windows of a note, retry a line without the sentence preference, and refuse blank fragments", async () => {
  const units = async input => input.length;
  const words = async input => 2 + (input.match(/\S+/gu) ?? []).length;
  // After the breadcrumb "Dir > Fm\n" (9 units), a context of 80 units leaves 71: this line needs exactly 16 windows.
  const full = "x".repeat(16 * 71);
  const four = Array(4).fill(full).join("\n");
  let calls = 0;
  const counted = async input => (calls++, input.length);
  const accepted = await lineWindows("Dir/Fm.md", four, 80, counted);
  const acceptedCalls = calls;
  assert.deepEqual(accepted.overLength, []);
  assert.equal(accepted.windows.length, 64);
  // A note gets at most 64 windows from split lines: past them, one more split line refuses the note as before splitting
  // existed, every line over the context named, and that line is not split (no tokenizer call beyond its own check).
  calls = 0;
  const five = await lineWindows("Dir/Fm.md", four + "\nshort\n" + full, 80, counted);
  assert.deepEqual(five.overLength, [1, 2, 3, 4, 6]);
  assert.ok(calls <= acceptedCalls + 3, `${calls} calls for ${acceptedCalls}`);
  // The same holds when the last line alone would fit 16 windows but not the room the note has left (4 of 64).
  const fifteen = "x".repeat(15 * 71);
  const partial = await lineWindows("Dir/Fm.md", [fifteen, fifteen, fifteen, fifteen, "x".repeat(5 * 71)].join("\n"), 80, units);
  assert.deepEqual(partial.overLength, [1, 2, 3, 4, 5]);
  // Lines refused on their own are still the only ones named next to lines that split within the room.
  const mixed = await lineWindows("Dir/Fm.md", [fifteen, "x".repeat(16 * 71 + 1)].join("\n"), 80, units);
  assert.deepEqual(mixed.overLength, [2]);

  // Seventeen sentences of 256 words: cut at sentence ends they would take 17 windows; without the sentence
  // preference, 9 windows of at most 509 words fit, so the line is indexed instead of refusing its note.
  const sentences = ("a ".repeat(255) + "a. ").repeat(17).trim();
  const retried = await lineWindows("Dir/Fm.md", sentences, 512, words);
  assert.deepEqual(retried.overLength, []);
  const pieces = assertFragmentsCover(retried.windows, [sentences], "sentences").get(1);
  assert.ok(pieces.length <= 16, `${pieces.length} windows`);
  for (const window of retried.windows) assert.ok(await words(window.input) <= 512);

  // A word or sentence start never detaches a combining mark or follows a zero-width joiner: here the longest
  // fragment that fits ends right before the mark or the joiner, which a naive word or sentence cut would keep.
  for (const [name, relative, line] of [
    ["combining mark after spaces", "Y.md", "a ".repeat(509) + "    \u0301mot suite"],
    ["joiner after a sentence", "W.md", "a ".repeat(508) + "a. " + "\u200dmot suite"],
  ]) {
    const { windows, overLength } = await lineWindows(relative, line, 512, words);
    assert.deepEqual(overLength, [], name);
    const parts = assertFragmentsCover(windows, [line], name, relative[0] + "\n").get(1);
    parts.slice(1).forEach(part => assert.doesNotMatch(part, /^[\p{M}\u200d]/u, name));
    parts.slice(0, -1).forEach(part => assert.doesNotMatch(part, /\u200d$/u, name));
  }

  // A fragment of blanks only would weigh in the note row like a window of words: its line refuses the note, named.
  const blank = await lineWindows("Dir/Fm.md", "Before.\nabc" + " ".repeat(1_000) + "fin\nAfter.\n", 80, units);
  assert.deepEqual(blank.overLength, [2]);
});

// The producer, its Transformers.js client and the sealed encoder run for real; only the external package
// @huggingface/transformers is a fixture (and onnxruntime-node's binding file, which the encoder hashes), as in
// test-semantic-encoder-guard.mjs. The stub tokenizer counts one token per word plus two specials and five per ㌚
// (NFKC makes it five characters), and like Transformers.js 4.3.1 raises RangeError on a huge count. The sealed
// file hashes are swapped for the fixture's, for the encoder alone. No model, no network.
const e5 = "Xenova/multilingual-e5-small";
const e5Revision = "761b726dd34fb83930e26aab4e9ac3899aa1fa78";
const e5Dimensions = 384;
async function transformersPackageFixture(root) {
  const hf = path.join(root, "node_modules", "@huggingface", "transformers");
  const ort = path.join(root, "node_modules", "onnxruntime-node");
  const bin = path.join(ort, "bin", "napi-v6", process.platform, process.arch);
  const modelDir = path.join(root, "models");
  for (const directory of [hf, path.join(ort, "dist"), bin, path.join(modelDir, e5, "onnx")]) await mkdir(directory, { recursive: true });
  await writeFile(path.join(hf, "package.json"), JSON.stringify({ name: "@huggingface/transformers", type: "module", main: "index.js" }));
  await writeFile(path.join(hf, "index.js"), `import { createHash } from "node:crypto";
export const env = {};
import { appendFileSync } from "node:fs";
export async function pipeline() {
  const run = async input => {
    const bytes = [...createHash("sha512").update(input).digest()];
    const raw = Array.from({ length: ${e5Dimensions} }, (_, i) => bytes[i % bytes.length] - 127.5 + (i % 7));
    const norm = Math.hypot(...raw);
    return { data: Float32Array.from(raw, value => value / norm) };
  };
  run.tokenizer = text => {
    if (process.env.SEMANTIC_TEST_TOKEN_LOG) appendFileSync(process.env.SEMANTIC_TEST_TOKEN_LOG, JSON.stringify(text.split("\\n")[0]) + "\\n");
    const n = 2 + (text.match(/\\S+/gu) ?? []).length + 5 * (text.match(/\\u331a/gu) ?? []).length;
    if (n > 20000) throw new RangeError("Maximum call stack size exceeded");
    return { input_ids: { dims: [1, n] } };
  };
  return run;
}
`);
  await writeFile(path.join(ort, "package.json"), JSON.stringify({ name: "onnxruntime-node", main: "dist/index.js" }));
  await writeFile(path.join(ort, "dist", "index.js"), "module.exports = {};\n");
  await writeFile(path.join(bin, "onnxruntime_binding.node"), "binding");
  await writeFile(path.join(modelDir, e5, "onnx", "model_quantized.onnx"), "weights A");
  await writeFile(path.join(modelDir, e5, "tokenizer.json"), "{}");
  const real = JSON.stringify(new URL("../dist/services/semanticEncoderProfile.js", import.meta.url).href);
  await writeFile(path.join(root, "profile.mjs"), `export * from ${real};
import { sealedTransformersModels as sealed } from ${real};
export const sealedTransformersModels = { ...sealed, ${JSON.stringify(e5)}: { ...sealed[${JSON.stringify(e5)}],
  weightsSha256: ${JSON.stringify(hash("weights A"))}, tokenizerSha256: ${JSON.stringify(hash("{}"))} } };
`);
  // URLs, not paths: Node on Windows reads C:\... as a URL of scheme "c:".
  await writeFile(path.join(root, "hooks.mjs"), `export async function resolve(specifier, context, next) {
  if (specifier === "@huggingface/transformers") return { url: ${JSON.stringify(pathToFileURL(path.join(hf, "index.js")).href)}, shortCircuit: true };
  if (specifier === "../../services/semanticEncoderProfile.js" && context.parentURL?.endsWith("/dist/adapters/embed/transformers.js"))
    return { url: ${JSON.stringify(pathToFileURL(path.join(root, "profile.mjs")).href)}, shortCircuit: true };
  return next(specifier, context);
}
`);
  await writeFile(path.join(root, "register.mjs"), "import { register } from \"node:module\";\nregister(\"./hooks.mjs\", import.meta.url);\n");
  return { modelDir, register: pathToFileURL(path.join(root, "register.mjs")).href, weightsSha256: hash("weights A") };
}

test("--long-note-windows publishes windows as sections and their normalized mean as the note row, splits a line over the context, and names a refused line", { timeout: 120_000 }, async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  const install = await transformersPackageFixture(path.join(f.root, "install"));
  assert.match(install.register, /^file:\/\/\//u);
  const local = (...args) => promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", install.register,
    cli, "--enable", "--backend", "transformers", "--model-dir", install.modelDir, "--vault", f.vault, "--index", f.index, "--model", e5,
    "--revision", e5Revision, "--model-sha256", install.weightsSha256, "--min-note-chars", "1", "--min-block-chars", "0", ...args],
  { timeout: producerTimeout, env: { ...process.env, OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "" } })
    .then(({ stdout }) => JSON.parse(stdout), error => assert.fail(error.stderr));
  const refuses = (pattern, ...args) => local(...args).then(() => assert.fail("The producer must refuse"), error => {
    assert.match(error.message, pattern);
  });
  const sentence = i => `Paragraph ${i} ` + "word ".repeat(38).trim();
  const paragraphs = Array.from({ length: 30 }, (_, i) => sentence(i)).join("\n\n");
  await f.put("Long.md", `---\ntags: [x]\n---\n# Long\n\n${paragraphs}\n`);
  await f.put("Short.md", "# Short\n\nA few synthetic words.\n");
  await f.put("Wide.md", `# Wide\n\n${sentence(1)}\n\n${"overlong ".repeat(600)}\n\n${sentence(2)}\n`);
  // 24 080 ㌚ stay under the 32 768-unit limit, so the tokenizer is called on line 5 and raises RangeError.
  await f.put("Crash.md", `# Crash\n\n${sentence(3)}\n\n${"\u331a".repeat(24_080)}\n\n${sentence(4)}\n`);
  // The window of line 3 alone (breadcrumb, then the line) is exactly 512 tokens in Edge.md, 513 in Over.md.
  await f.put("Edge.md", `# Edge\n\n${"edge ".repeat(509).trim()}\n`);
  await f.put("Over.md", `# Over\n\n${"over ".repeat(510).trim()}\n`);
  // One paragraph of about 1 200 tokens of prose on a single line, with accents, punctuation and emoji.
  const prose = Array.from({ length: 80 }, (_, i) => `Phrase ${i} : l'été à Lyon, Zoé écrit « bonjour » 😀 ; puis elle repart.`).join(" ");
  await f.put("Prose.md", `---\ntags: [prose]\n---\n# Prose\n\n${sentence(5)}\n${prose}\n\n${sentence(6)}\n`);
  const refusals = (result, file) => result.skipped.filter(entry => entry.path === file).map(entry => [entry.reason, entry.lines]);

  const plain = await local();
  // Without the option, a note over the context is refused whole, as before.
  assert.deepEqual(plain.skipped.map(entry => [entry.path, entry.reason, entry.lines]).sort(), ["Crash.md", "Edge.md", "Long.md", "Over.md",
    "Prose.md", "Wide.md"].map(file => [file, "document_too_long", undefined]));
  // A generation built without the option is never resumed under it.
  await refuses(/Encoding profile changed/u, "--long-note-windows");
  const windowed = await local("--long-note-windows", "--rebuild");
  const [before, after] = await Promise.all([f.manifest(plain.generation), f.manifest(windowed.generation)]);
  assert.notEqual(before.lockHash, after.lockHash);
  assert.equal(before.chunking.longNotes, undefined);
  // The lockHash covers the windowing rule: a generation built by #397, whose note rows averaged windows taken after the
  // frontmatter, is never resumed as one built from line 1.
  const lockHash = chunking => hash(JSON.stringify({ model: after.model, identity: after.identity, chunking }));
  assert.equal(lockHash(after.chunking), after.lockHash);
  assert.notEqual(lockHash({ ...after.chunking, longNotes: "over-context note: consecutive line windows within max_tokens as sections, " +
    "note row = L2-normalized mean of window rows" }), after.lockHash);

  // A line that cannot be split into at most 16 windows refuses its note, the line named first, with no orphan
  // section row: a RangeError of the tokenizer counts as over the context, and the run still ends at 0 with the
  // other notes published.
  assert.deepEqual(refusals(windowed, "Crash.md"), [["document_too_long", [5, 5]], ["document_too_long", undefined]]);
  assert.equal(windowed.skipped.length, 2);
  const loaded = await f.load(windowed.generation);
  assert.deepEqual(loaded.notes.map(row => row.notePath).sort(), ["Edge.md", "Long.md", "Over.md", "Prose.md", "Short.md", "Wide.md"]);
  assert.ok(loaded.blocks.refs.every(ref => ref.notePath !== "Crash.md"));
  assert.equal(loaded.blocks.refs.length, windowed.sections);
  assert.ok(loaded.blocks.refs.filter(ref => ref.notePath === "Short.md").every(ref => !ref.blockKey.startsWith("#{w")));
  const spans = file => loaded.blocks.refs.filter(ref => ref.notePath === file).map(ref => [ref.blockKey, ref.lineStart, ref.lineEnd]);
  // A line of exactly the context fits its window; one token more and it is split in two windows of that line.
  assert.deepEqual(spans("Edge.md"), [["#{w1}", 1, 1], ["#{w2}", 3, 3]]);
  assert.deepEqual(spans("Over.md"), [["#{w1}", 1, 1], ["#{w2}", 3, 3], ["#{w3}", 3, 3]]);
  assert.deepEqual(spans("Wide.md"), [["#{w1}", 1, 3], ["#{w2}", 5, 5], ["#{w3}", 5, 5], ["#{w4}", 7, 7]]);
  assert.deepEqual(spans("Prose.md"), [["#{w1}", 1, 6], ["#{w2}", 7, 7], ["#{w3}", 7, 7], ["#{w4}", 7, 7], ["#{w5}", 9, 9]]);
  // Every window of a split line carries the read hash of the whole line, the range the reader verifies.
  const contents = new Map();
  for (const file of ["Edge.md", "Long.md", "Over.md", "Prose.md", "Short.md", "Wide.md", "Crash.md"]) {
    contents.set(file, await readFile(path.join(f.vault, file), "utf8"));
  }
  for (const ref of loaded.blocks.refs) {
    assert.equal(ref.readHash, smartTextHash(contents.get(ref.notePath).split("\n").slice(ref.lineStart - 1, ref.lineEnd).join("\n")),
      `${ref.notePath}${ref.blockKey}`);
  }
  // The hybrid reader verifies every note and section of the generation: none is stale, coverage counts the split notes
  // (6 of 7 notes, Crash.md refused: the minimum is lowered for this fixture alone).
  const { fingerprint } = after;
  process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = "80";
  process.env.SMART_ENV_QUERY_FINGERPRINT = fingerprint;
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  const generation = await resolveExternalSemanticGeneration();
  assert.equal(generation.id, windowed.generation);
  const external = await readExternalSemanticGeneration(generation);
  const documents = [...contents].filter(([file]) => file !== "Crash.md").map(([file, content]) => ({ path: file, content }));
  const semantic = {
    generation,
    notes: external.notes.map((item, i) => ({ path: item.notePath, readHash: item.readHash,
      sha256: external.sourceProofs.get(item.notePath).sha256, score: 1 - i / 100 })),
    sections: external.blocks.refs.map((ref, i) => ({ path: ref.notePath, lineStart: ref.lineStart, lineEnd: ref.lineEnd,
      readHash: ref.readHash, score: 1 - i / 1000 })),
  };
  const { provenance } = fuseHybrid(documents, [], semantic, () => {});
  assert.equal(provenance.semanticStatus, "ready", provenance.reason);
  assert.equal(provenance.staleNotes, 0);
  assert.equal(provenance.coverage.indexedNotes, 6);
  assert.equal(provenance.coverage.indexedSections, windowed.sections);
  // An edited split line makes its windows stale, never silently fresh.
  const edited = documents.map(document => document.path !== "Prose.md" ? document
    : { ...document, content: document.content.replace("Phrase 40 :", "Phrase 40 edited :") });
  const stale = fuseHybrid(edited, [], semantic, () => {}).provenance;
  assert.equal(stale.semanticStatus, "partial");
  assert.equal(stale.staleNotes, 1);

  // Windows become the sections of the long note, from line 1 with its frontmatter, with file line numbers.
  const rows = loaded.blocks.refs.map((ref, i) => ({ ...ref, vector: loaded.blocks.vectors.subarray(i * e5Dimensions, (i + 1) * e5Dimensions) }))
    .filter(row => row.notePath === "Long.md");
  assert.ok(rows.length >= 3);
  assert.deepEqual(rows.map(row => row.blockKey), rows.map((_, i) => `#{w${i + 1}}`));
  assert.equal(rows[0].lineStart, 1);
  rows.slice(1).forEach((row, i) => assert.ok(row.lineStart > rows[i].lineEnd));
  // The note row is the L2-normalized mean of the window rows.
  const sum = Array.from({ length: e5Dimensions }, (_, i) => rows.reduce((total, row) => total + row.vector[i], 0));
  const norm = Math.hypot(...sum);
  const note = loaded.notes.find(row => row.notePath === "Long.md").vec;
  assert.equal(note.length, e5Dimensions);
  assert.ok(Math.abs(Math.hypot(...note) - 1) < 1e-6);
  sum.forEach((value, i) => assert.ok(Math.abs(note[i] - value / norm) < 1e-6, `dimension ${i}`));

  // Windows need the transformers backend and no excluded heading.
  await refuses(/requires --backend transformers/u, "--long-note-windows", "--exclude-heading", "Long");
  await assert.rejects(f.run("--long-note-windows", "--rebuild"), /requires --backend transformers/u);
});

// Everything a generation publishes, except its id and times.
async function publishedState(index, id) {
  const directory = path.join(index, "generations", id);
  const { generation, createdAt, builtAt, ...manifest } = JSON.parse(await readFile(path.join(directory, "generation.json"), "utf8"));
  assert.equal(generation, id);
  assert.ok(createdAt && builtAt);
  const files = {};
  for (const file of Object.keys(manifest.artifacts).sort()) files[file] = hash(await readFile(path.join(directory, file)));
  return { manifest, files };
}

const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
const activeManifestFile = async index => path.join(index, "generations",
  (await readFile(path.join(index, "CURRENT"), "utf8")).trim(), "generation.json");

// Resumption witness. From the same previous generation, the run that resumes unchanged notes (`index`) publishes
// exactly what a run that cannot resume them publishes: the same previous generation without producerVersion.
// Both publish what a fresh index publishes, apart from the encoded and reused counts.
async function resumptionWitness(root, index, produce, ...args) {
  const plain = path.join(root, "plain-" + randomUUID());
  const fresh = path.join(root, "fresh-" + randomUUID());
  await cp(index, plain, { recursive: true });
  const manifestFile = await activeManifestFile(plain);
  const { producerVersion, ...previous } = JSON.parse(await readFile(manifestFile, "utf8"));
  assert.match(producerVersion, /^\d+\.\d+\.\d+/u);
  await writeFile(manifestFile, JSON.stringify(previous) + "\n");
  const resumed = await produce(index, ...args);
  const unresumed = await produce(plain, ...args);
  const rebuilt = await produce(fresh, ...args.filter(arg => arg !== "--rebuild"));
  const state = await publishedState(index, resumed.generation);
  assert.deepEqual(state, await publishedState(plain, unresumed.generation));
  const counts = ({ manifest: { stats: { encoded, reused, ...stats }, ...manifest }, files }) => ({ manifest: { ...manifest, stats }, files });
  assert.deepEqual(counts(state), counts(await publishedState(fresh, rebuilt.generation)));
  assert.equal(state.manifest.producerVersion, packageVersion);
  await Promise.all([plain, fresh].map(directory => rm(directory, { recursive: true, force: true })));
  return { resumed, unresumed, state };
}

// A generation of another producer version may have chunked the same bytes differently: here, other tags.
async function forgeOtherProducer(index, relative) {
  const manifestFile = await activeManifestFile(index);
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.producerVersion = "0.0.0-other";
  manifest.sources[relative].tags = ["chunked-by-another-version"];
  const directory = path.dirname(manifestFile);
  await writeFile(path.join(directory, sourceFile), Object.entries(manifest.sources)
    .map(([source, value]) => sourceLine(source, value, manifest.fingerprint)).join(""));
  manifest.artifacts[sourceFile] = await describeArtifact(path.join(directory, sourceFile));
  await writeFile(manifestFile, JSON.stringify(manifest) + "\n");
}

test("an unchanged long note is resumed without tokenizing it, and the generation is the one a non-resuming run publishes", { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  const install = await transformersPackageFixture(path.join(f.root, "install"));
  const tokenLog = path.join(f.root, "tokens.log");
  // Each run reports the notes it tokenized, from the first line of each tokenizer input (the breadcrumb).
  async function produce(index, ...args) {
    await writeFile(tokenLog, "");
    const result = await promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", install.register,
      cli, "--enable", "--backend", "transformers", "--model-dir", install.modelDir, "--vault", f.vault, "--index", index, "--model", e5,
      "--revision", e5Revision, "--model-sha256", install.weightsSha256, "--min-note-chars", "1", "--min-block-chars", "0",
      "--long-note-windows", ...args],
    { timeout: producerTimeout, env: { ...process.env, OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "", SEMANTIC_TEST_TOKEN_LOG: tokenLog } })
      .then(({ stdout }) => JSON.parse(stdout), error => assert.fail(error.stderr));
    const lines = (await readFile(tokenLog, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    return { ...result, tokenized: new Set(lines.map(line => /^(?:passage: )?Notes > (\w+)/u.exec(line)[1])) };
  }
  await mkdir(path.join(f.vault, "Notes"));
  const sentence = (i, word) => `Paragraph ${i} ` + `${word} `.repeat(38).trim();
  const long = (name, size) => `---\ntags: [long]\n---\n# ${name}\n\n` +
    Array.from({ length: size }, (_, i) => sentence(i, name)).join("\n\n") + "\n";
  const short = name => `# ${name}\n\nShort #tag-${name} words.\n\n## Detail\n\n${"detail ".repeat(8)}\n`;
  const names = Array.from({ length: 40 }, (_, i) => "n" + String(i).padStart(2, "0"));
  for (const [i, name] of names.entries()) await f.put(`Notes/${name}.md`, i % 3 ? short(name) : long(name, 12 + i));
  const base = await produce(f.index);
  assert.equal(base.notes, 40);
  assert.ok(base.sections > 40);

  // Nothing changed: no note is tokenized again, where the run without resumption tokenizes them all.
  const unchanged = await resumptionWitness(f.root, f.index, produce);
  assert.deepEqual(unchanged.resumed.tokenized, new Set());
  assert.equal(unchanged.unresumed.tokenized.size, 40);
  assert.equal(unchanged.resumed.encoded, 0);
  assert.equal(unchanged.resumed.notes, 40);

  // One long note changed: only it is tokenized.
  await f.put("Notes/n03.md", long("n03", 16));
  const one = await resumptionWitness(f.root, f.index, produce);
  assert.deepEqual(one.resumed.tokenized, new Set(["n03"]));
  assert.equal(one.unresumed.tokenized.size, 40);

  // A changed note, an added note, a deleted note and a moved note (same bytes, another path: chunked again).
  await f.put("Notes/n06.md", long("n06", 9));
  await f.put("Notes/added.md", short("added"));
  await unlink(path.join(f.vault, "Notes/n10.md"));
  await rename(path.join(f.vault, "Notes/n12.md"), path.join(f.vault, "Notes/moved.md"));
  const mixed = await resumptionWitness(f.root, f.index, produce);
  assert.equal(mixed.resumed.notes, 40);
  assert.deepEqual(mixed.resumed.tokenized, new Set(["n06", "added", "moved"]));

  // A note changed, then restored byte for byte.
  const original = await readFile(path.join(f.vault, "Notes/n09.md"), "utf8");
  await f.put("Notes/n09.md", original + "\nEdited.\n");
  await produce(f.index);
  await f.put("Notes/n09.md", original);
  await resumptionWitness(f.root, f.index, produce);

  // A previous generation of another producer version is never resumed, even for unchanged bytes.
  await forgeOtherProducer(f.index, "Notes/n01.md");
  const other = await resumptionWitness(f.root, f.index, produce);
  assert.deepEqual(other.state.manifest.sources["Notes/n01.md"].tags, ["tag-n01"]);
  // Another encoding profile (lockHash) requires --rebuild, which resumes nothing.
  const profile = await resumptionWitness(f.root, f.index, produce, "--min-block-chars", "40", "--rebuild");
  assert.notEqual(profile.state.manifest.lockHash, other.state.manifest.lockHash);
  assert.equal(profile.resumed.reused, 0);
  // --rebuild under the same profile resumes nothing either.
  const rebuilt = await resumptionWitness(f.root, f.index, produce, "--min-block-chars", "40", "--rebuild");
  assert.equal(rebuilt.resumed.reused, 0);
  const resumedAgain = await resumptionWitness(f.root, f.index, produce, "--min-block-chars", "40");
  assert.equal(resumedAgain.resumed.encoded, 0);
  assert.deepEqual(resumedAgain.resumed.tokenized, new Set());

  // The reader serves the resumed generation with sha256 freshness and the coverage of a fresh build.
  const { fingerprint } = resumedAgain.state.manifest;
  process.env.SMART_ENV_QUERY_FINGERPRINT = fingerprint;
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  const generation = await resolveExternalSemanticGeneration();
  assert.equal(generation.id, resumedAgain.resumed.generation);
  const index = await readExternalSemanticGeneration(generation);
  const documents = [];
  for (const name of (await readdir(path.join(f.vault, "Notes"))).sort()) {
    documents.push({ path: "Notes/" + name, content: await readFile(path.join(f.vault, "Notes", name), "utf8") });
  }
  const semantic = {
    generation,
    notes: index.notes.map((item, i) => ({ path: item.notePath, readHash: item.readHash,
      sha256: index.sourceProofs.get(item.notePath).sha256, score: 1 - i / 100 })),
    sections: index.blocks.refs.map((ref, i) => ({ path: ref.notePath, lineStart: ref.lineStart, lineEnd: ref.lineEnd,
      readHash: ref.readHash, score: 1 - i / 1000 })),
  };
  const { provenance } = fuseHybrid(documents, [], semantic, () => {});
  assert.equal(provenance.semanticStatus, "ready", provenance.reason);
  assert.equal(provenance.freshness, "sha256");
  assert.equal(provenance.staleNotes, 0);
  assert.deepEqual(provenance.coverage, { indexedNotes: 40, candidateNotes: 40, indexedSections: resumedAgain.resumed.sections,
    coveragePercent: 100, minCoveragePercent: 90, defaultMinCoveragePercent: 90, excludedNotes: {}, unexplainedExcludedNotes: 0 });
});

// A generation published before lines over the context were split, under the same encoding profile: the note
// with such a line has no source, its inventory stamp and hash, and a refusal for the line and one for the note.
async function forgeRefusedByLine(index, vault, relative, line) {
  const manifestFile = await activeManifestFile(index);
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  assert.equal(manifest.sources[relative], undefined);
  const scan = await inventory(vault, manifest.chunking.excludedPaths);
  manifest.inventoryStamps[relative] = scan.files.get(relative);
  manifest.inventoryHashes[relative] = hash(await readFile(path.join(vault, relative)));
  manifest.skipped.push({ path: relative, reason: "document_too_long", lines: [line, line] }, { path: relative, reason: "document_too_long" });
  manifest.coverage.candidateNotes++;
  await writeFile(manifestFile, JSON.stringify(manifest) + "\n");
}

test("a note refused for one line over the context by an earlier generation is split and indexed, unchanged notes still resumed", { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  const install = await transformersPackageFixture(path.join(f.root, "install"));
  const tokenLog = path.join(f.root, "tokens.log");
  async function produce(index, ...args) {
    await writeFile(tokenLog, "");
    const result = await promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", install.register,
      cli, "--enable", "--backend", "transformers", "--model-dir", install.modelDir, "--vault", f.vault, "--index", index, "--model", e5,
      "--revision", e5Revision, "--model-sha256", install.weightsSha256, "--min-note-chars", "1", "--min-block-chars", "0",
      "--long-note-windows", ...args],
    { timeout: producerTimeout, env: { ...process.env, OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "", SEMANTIC_TEST_TOKEN_LOG: tokenLog } })
      .then(({ stdout }) => JSON.parse(stdout), error => assert.fail(error.stderr));
    const lines = (await readFile(tokenLog, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    return { ...result, tokenized: new Set(lines.map(line => /^(?:passage: )?Notes > (\w+)/u.exec(line)[1])) };
  }
  await mkdir(path.join(f.vault, "Notes"));
  const sentence = (i, word) => `Paragraph ${i} ` + `${word} `.repeat(38).trim();
  const long = (name, size) => `---\ntags: [long]\n---\n# ${name}\n\n` +
    Array.from({ length: size }, (_, i) => sentence(i, name)).join("\n\n") + "\n";
  const short = name => `# ${name}\n\nShort #tag-${name} words.\n`;
  for (let i = 0; i < 12; i++) await f.put(`Notes/n${String(i).padStart(2, "0")}.md`, i % 3 ? short("n" + i) : long("n" + i, 14 + i));
  const base = await produce(f.index);
  assert.equal(base.notes, 12);

  // Line 7 of the paragraph note is about 1 200 tokens: the earlier producer refused the whole note for it.
  const paragraph = Array.from({ length: 80 }, (_, i) => `Phrase ${i} : l'été à Lyon, Zoé écrit « bonjour » ; puis elle repart.`).join(" ");
  await f.put("Notes/para.md", `---\ntags: [para]\n---\n# Para\n\n${sentence(1, "para")}\n${paragraph}\n\n${sentence(2, "para")}\n`);
  await forgeRefusedByLine(f.index, f.vault, "Notes/para.md", 7);

  // Only the refused note is tokenized; it is published as the fresh index publishes it, with no refusal left.
  const healed = await resumptionWitness(f.root, f.index, produce);
  assert.deepEqual(healed.resumed.tokenized, new Set(["para"]));
  assert.equal(healed.resumed.notes, 13);
  assert.deepEqual(healed.resumed.skipped, []);
  const para = healed.state.manifest.sources["Notes/para.md"];
  assert.deepEqual(Object.entries(para.blocks).map(([key, block]) => [key, block.lines]),
    [["#{w1}", [1, 6]], ["#{w2}", [7, 7]], ["#{w3}", [7, 7]], ["#{w4}", [7, 7]], ["#{w5}", [9, 9]]]);
  // Its windows and its note row are the only rows encoded: every other row is reused.
  assert.equal(healed.resumed.encoded, 6);
  assert.equal(healed.resumed.reused, base.notes + base.sections);

  // From then on the split note is resumed like any other: nothing is tokenized or encoded again.
  const again = await resumptionWitness(f.root, f.index, produce);
  assert.deepEqual(again.resumed.tokenized, new Set());
  assert.equal(again.resumed.encoded, 0);
  assert.deepEqual(again.state.manifest.sources["Notes/para.md"], para);
});

test("a note recovered by splitting that would push a resumed generation over the reader budget leaves CURRENT readable", { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  isolateReaderEnv(t, f.vault);
  const saved = process.env.SMART_ENV_GENERATION_MAX_ROWS;
  t.after(() => {
    if (saved === undefined) delete process.env.SMART_ENV_GENERATION_MAX_ROWS;
    else process.env.SMART_ENV_GENERATION_MAX_ROWS = saved;
  });
  delete process.env.SMART_ENV_GENERATION_MAX_ROWS;
  const install = await transformersPackageFixture(path.join(f.root, "install"));
  const produce = (...args) => promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", install.register,
    cli, "--enable", "--backend", "transformers", "--model-dir", install.modelDir, "--vault", f.vault, "--index", f.index, "--model", e5,
    "--revision", e5Revision, "--model-sha256", install.weightsSha256, "--min-note-chars", "1", "--min-block-chars", "0",
    "--long-note-windows", ...args], { timeout: producerTimeout, env: { ...process.env, OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "" } });
  await mkdir(path.join(f.vault, "Notes"));
  const sentence = (i, word) => `Paragraph ${i} ` + `${word} `.repeat(38).trim();
  for (let i = 0; i < 6; i++) await f.put(`Notes/n${i}.md`, `# n${i}\n\n${sentence(i, "n" + i)}\n`);
  const base = JSON.parse((await produce()).stdout);
  const rows = base.notes + base.sections;
  // The earlier producer refused this note for its line 7 of about 1 200 tokens; split, it adds a note row and 5 windows.
  const paragraph = Array.from({ length: 80 }, (_, i) => `Phrase ${i} : l'été à Lyon, Zoé écrit « bonjour » ; puis elle repart.`).join(" ");
  await f.put("Notes/para.md", `---\ntags: [para]\n---\n# Para\n\n${sentence(1, "para")}\n${paragraph}\n\n${sentence(2, "para")}\n`);
  await forgeRefusedByLine(f.index, f.vault, "Notes/para.md", 7);

  // The resumed run recovers it, seals a generation of rows + 6 and refuses to publish it under a budget of rows + 5.
  process.env.SMART_ENV_GENERATION_MAX_ROWS = String(rows + 5);
  await assert.rejects(produce(), error => {
    assert.match(error.stderr, new RegExp(`\\(${rows + 6} vector rows for at most ${rows + 5}\\); CURRENT was preserved`, "u"));
    return true;
  });
  assert.equal((await readFile(path.join(f.index, "CURRENT"), "utf8")).trim(), base.generation);
  assert.deepEqual(await readdir(path.join(f.index, "generations")), [base.generation]);
  // The hybrid reader still admits CURRENT under that budget.
  process.env.SMART_ENV_QUERY_FINGERPRINT = (await f.manifest(base.generation)).fingerprint;
  process.env.SMART_ENV_GENERATION_POINTER = path.join(f.index, "CURRENT");
  process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = "80";
  const generation = await resolveExternalSemanticGeneration();
  assert.equal(generation.id, base.generation);
  assert.ok(fitsSemanticGenerationBudget(generation));
  // With room for its rows, the same run publishes it.
  process.env.SMART_ENV_GENERATION_MAX_ROWS = String(rows + 6);
  const healed = JSON.parse((await produce()).stdout);
  assert.equal(healed.notes + healed.sections, rows + 6);
  assert.deepEqual(healed.skipped, []);
});

test("a resumed note keeps its section refusals in place among four-item batches, next to notes refused at scan", { timeout: 120_000 }, async t => {
  const f = await fixture(t);
  f.refuseBatch(items => items.some(item => item.source_path === "c-refused.md#Too long"));
  const produce = (index, ...args) => f.run("--index", index, ...args);
  const names = Array.from({ length: 24 }, (_, i) => "n" + String(i).padStart(2, "0"));
  for (const name of names) await f.put(name + ".md", `# ${name}\n\nFirst ${name}.\n# Second\n\nMore ${name}.\n`);
  await f.put("c-refused.md", "# Kept\n\nKept text.\n# Too long\n\nRefused text.\n# Last\n\nLast text.\n");
  await writeFile(path.join(f.vault, "c-invalid.md"), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
  await f.put("d-same-key.md", "# Too long\n\nThe same section key in another note is not refused.\n");
  const base = await produce(f.index);
  assert.deepEqual(base.skipped, [{ path: "c-invalid.md", reason: "invalid_utf8" },
    { path: "c-refused.md", reason: "document_too_long", blockKey: "#Too long" }]);

  const unchanged = await resumptionWitness(f.root, f.index, produce);
  assert.deepEqual(unchanged.resumed.skipped, base.skipped);
  assert.equal(unchanged.resumed.encoded, 0);
  // A note changed before the refused one, inside its four-note batch.
  await f.put("c-before.md", "# Before\n\nAdded before the refusal.\n");
  await f.put("n23.md", "# n23\n\nChanged.\n");
  const changed = await resumptionWitness(f.root, f.index, produce);
  assert.deepEqual(changed.resumed.skipped, base.skipped);
  assert.ok(f.batches.some(batch => batch.length === 4));
});
