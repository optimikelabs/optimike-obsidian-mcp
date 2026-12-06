import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

const scratch = await mkdtemp(path.join(os.tmpdir(), "semantic-provenance-"));
const vault = path.join(scratch, "vault");
const source = path.join(vault, ".smart-env");
const dbPath = path.join(scratch, "cache.sqlite");
await mkdir(path.join(source, "embedding_models"), { recursive: true });
await mkdir(path.join(source, "smart_sources"), { recursive: true });
await mkdir(path.join(source, "smart_blocks"), { recursive: true });

let nextQueryVec = [1, 0, 0, 0];
let healthPayload = null;
let embedHandler = null;
let healthHits = 0;

const http = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString("utf8");
  if (req.method === "GET" && req.url === "/health") {
    healthHits += 1;
    if (healthPayload === null) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(healthPayload));
    return;
  }
  const parsed = rawBody ? JSON.parse(rawBody) : {};
  const vec = embedHandler ? embedHandler(req.url, parsed) : nextQueryVec;
  res.writeHead(200, { "Content-Type": "application/json" });
  if (req.url === "/bitnet/embed") {
    res.end(JSON.stringify({ model: parsed.model, results: [{ vector: vec }] }));
  } else {
    res.end(JSON.stringify({ embeddings: [vec] }));
  }
});
await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
const mockBaseUrl = `http://127.0.0.1:${http.address().port}`;

Object.assign(process.env, {
  NODE_ENV: "test",
  OBSIDIAN_RUNTIME_MODE: "headless-readonly",
  OBSIDIAN_VAULT: vault,
  OBSIDIAN_CACHE_SOURCE: "filesystem",
  OBSIDIAN_HEADLESS_READ_PROVENANCE: "false",
  SMART_ENV_DIR: source,
  OBSIDIAN_SHARED_CACHE_DB_PATH: dbPath,
  SMART_ENV_CACHE_TTL_MS: "0",
  SEMANTIC_SEARCH_PREWARM: "false",
  ENABLE_QUERY_EMBEDDING: "true",
  MCP_LOG_LEVEL: "error",
  QUERY_EMBEDDER: "auto",
  OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "SecretDir/**",
});
delete process.env.QUERY_EMBEDDER_MODEL;
delete process.env.OLLAMA_BASE_URL;
delete process.env.SMART_ENV_QUERY_FINGERPRINT;
delete process.env.SMART_ENV_COMPATIBILITY_CANARY;

const { smartModelFingerprint, smartTextHash } = await import("../dist/services/smartEnvV3.js");
const { getSemanticCacheService } = await import("../dist/services/semanticCache.js");
const { registerSemanticSearchTool } = await import(
  "../dist/mcp-server/tools/semanticSearchTool/registration.js"
);

const model = { provider_key: "ollama", model_key: "review-embed", dims: 4, max_tokens: 512 };
const fingerprint = smartModelFingerprint(model);
const vectorTime = Date.UTC(2025, 0, 1);

const writeModelRegistry = async (entry = model) => {
  await writeFile(
    path.join(source, "smart_env.json"),
    JSON.stringify({ embedding_models: { default_model_key: "ollama#review" } }),
    "utf8",
  );
  await writeFile(
    path.join(source, "embedding_models", "embedding_models.ajson"),
    '"embedding_models:ollama#review": ' + JSON.stringify({ ...entry, host: mockBaseUrl }),
    "utf8",
  );
};
await writeModelRegistry();

const writeVault = async (rel, content, mtimeMs = vectorTime) => {
  const full = path.join(vault, ...rel.split("/"));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
  await utimes(full, mtimeMs / 1000, mtimeMs / 1000);
  return full;
};

const floats = (rows) => {
  const buf = Buffer.alloc(rows.length * 16);
  rows.flat().forEach((v, i) => buf.writeFloatLE(v, i * 4));
  return buf;
};

const span = (text, start, end) => text.split("\n").slice(start - 1, end).join("\n");
const block = (text, start, end, fileIndex, at = vectorTime, fp = fingerprint) => ({
  lines: [start, end],
  last_read: { hash: smartTextHash(span(text, start, end)) },
  embedding: {
    default: {
      [fp]: { file: fp, file_i: fileIndex, at, read_hash: smartTextHash(span(text, start, end)) },
    },
  },
});

const record = (notePath, text, fileIndex, blocks_data, { fp = fingerprint } = {}) =>
  `${JSON.stringify(`smart_sources:${notePath}`)}: ` +
  JSON.stringify({
    path: notePath,
    last_read: { hash: smartTextHash(text) },
    metadata: {},
    embedding: {
      default: {
        [fp]: { file: fp, file_i: fileIndex, at: vectorTime, read_hash: smartTextHash(text) },
      },
    },
    ...(blocks_data ? { blocks_data } : {}),
  });

const setIndex = async (records, noteVectors, blockVectors = [], fp = fingerprint) => {
  await writeFile(path.join(source, "smart_sources", "smart_sources.ajson"), records.join(",\n"), "utf8");
  await writeFile(path.join(source, "smart_sources", fp), floats(noteVectors));
  await writeFile(path.join(source, "smart_blocks", fp), floats(blockVectors));
  getSemanticCacheService().forceRefresh();
};

const server = new McpServer({ name: "provenance-test", version: "1" });
const client = new Client({ name: "provenance-client", version: "1" });
const [ct, st] = InMemoryTransport.createLinkedPair();

const call = (args = {}) =>
  client.callTool({ name: "smart_semantic_search", arguments: { query: "provenance query", top_k: 20, ...args } });
const search = async (args = {}) => {
  const raw = await call(args);
  return { isError: Boolean(raw.isError), value: JSON.parse(raw.content[0].text), raw };
};
const withEnv = async (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

before(async () => {
  await registerSemanticSearchTool(server);
  await server.connect(st);
  await client.connect(ct);
});

after(async () => {
  await client.close().catch(() => undefined);
  await server.close().catch(() => undefined);
  http.close();
  getSemanticCacheService().db.close();
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});

const alpha = ["# Alpha", "Intro.", "", "## Target", "The answer line.", "Second line."].join("\n");

test("B1-alias: equivalent Ollama label (:latest) does not exclude vectors", async () => {
  healthPayload = null;
  await writeVault("Notes/A.md", "alpha text");
  await writeVault("Notes/B.md", "beta text");
  await setIndex(
    [record("Notes/A.md", "alpha text", 0), record("Notes/B.md", "beta text", 1)],
    [[1, 0, 0, 0], [0.9, 0.1, 0, 0]],
  );
  const res = await withEnv(
    { QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: "review-embed:latest", OLLAMA_BASE_URL: mockBaseUrl },
    () => search(),
  );
  assert.equal(res.isError, false, JSON.stringify(res.value));
  assert.equal(res.value.results.length, 2);
  assert.equal(res.value.incompatible_vectors_excluded, 0);
  assert.ok(res.value.results.every((h) => h.vector_compatibility === "unknown"));
  assert.equal(res.value.compatibility_basis, "unverified");
});

test("B1-refusal: genuinely different model excludes all vectors and refuses pointing to text search", async () => {
  healthPayload = null;
  await writeVault("Notes/A.md", "alpha text");
  await writeVault("Notes/B.md", "beta text");
  await setIndex(
    [record("Notes/A.md", "alpha text", 0), record("Notes/B.md", "beta text", 1)],
    [[1, 0, 0, 0], [0.9, 0.1, 0, 0]],
  );
  const res = await withEnv(
    { QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: "other-embed", OLLAMA_BASE_URL: mockBaseUrl },
    () => search(),
  );
  assert.equal(res.isError, true, "total incompatibility must refuse, never return silent empty list");
  assert.equal(res.value.error.details.reasonCode, "semantic_vectors_incompatible");
  assert.match(res.value.error.message, /text search/i);
});

test("B1-hybrid-isolation: SMART_ENV_QUERY_FINGERPRINT for hybrid generations never zeroes Smart Connections search", async () => {
  healthPayload = null;
  await writeVault("Notes/A.md", "alpha text");
  await setIndex([record("Notes/A.md", "alpha text", 0)], [[1, 0, 0, 0]]);
  const res = await withEnv({ SMART_ENV_QUERY_FINGERPRINT: "mf_external_generation_other" }, () => search());
  assert.equal(res.isError, false);
  assert.equal(res.value.results.length, 1);
  assert.equal(res.value.incompatible_vectors_excluded, 0);
  assert.equal(res.value.results[0].vector_compatibility, "unknown");
});

test("I1: response exposes freshness_basis for Smart Connections 32-bit low-byte read hash", async () => {
  healthPayload = null;
  const beforeText = "Note en chinois : 中文";
  const changedText = "Note en chinois : 札文"; // same low byte 0x2D, same UTF-8 length
  assert.equal(smartTextHash(beforeText), smartTextHash(changedText));
  await writeVault("Notes/Collide.md", changedText);
  await setIndex([record("Notes/Collide.md", beforeText, 0)], [[1, 0, 0, 0]]);
  const res = await search();
  assert.equal(res.isError, false);
  assert.equal(res.value.freshness_basis, "smart_connections_read_hash32_low_byte");
  assert.equal(res.value.results[0].vector_freshness, "read_hash_match_unverified");
  // Newer mtime still downgrades a colliding hash to unknown.
  await writeVault("Notes/Collide.md", changedText, vectorTime + 5_000);
  const newer = await search();
  assert.equal(newer.value.results[0].vector_freshness, "unknown");
  assert.ok(newer.value.freshness_warning);
});

test("I2-no-forgery: copying model_fingerprint into SMART_ENV_QUERY_FINGERPRINT never produces compatible", async () => {
  healthPayload = null;
  await writeVault("Notes/A.md", "alpha text");
  await setIndex([record("Notes/A.md", "alpha text", 0)], [[1, 0, 0, 0]]);
  const first = await search();
  const exposed = first.value.results[0].vector_provenance.model_fingerprint;
  assert.equal(exposed, fingerprint);
  nextQueryVec = [0, 0, 0.3, 0.7];
  try {
    const forged = await withEnv({ SMART_ENV_QUERY_FINGERPRINT: exposed }, () => search());
    assert.equal(forged.isError, false);
    assert.equal(forged.value.results[0].vector_compatibility, "unknown");
    assert.equal(forged.value.compatibility_basis, "unverified");
  } finally {
    nextQueryVec = [1, 0, 0, 0];
  }
});

test("I2-health: live /health establishes compatibility and detects max_tokens mismatch", async () => {
  await writeVault("Notes/A.md", "alpha text");
  await setIndex([record("Notes/A.md", "alpha text", 0)], [[1, 0, 0, 0]]);

  // Matching /health establishes compatibility via computed fingerprint.
  healthPayload = { model: "review-embed", dims: 4, max_tokens: 512 };
  const matched = await search();
  assert.equal(matched.isError, false, JSON.stringify(matched.value));
  assert.equal(matched.value.compatibility_basis, "encoder_health_fingerprint");
  assert.equal(matched.value.query_model_fingerprint, fingerprint);
  assert.equal(matched.value.results[0].vector_compatibility, "compatible");

  // Mismatched max_tokens in /health excludes and refuses when all candidates excluded.
  healthPayload = { model: "review-embed", dims: 4, max_tokens: 32768 };
  const wrongTokens = await search();
  assert.equal(wrongTokens.isError, true);
  assert.equal(wrongTokens.value.error.details.reasonCode, "semantic_vectors_incompatible");
  assert.match(wrongTokens.value.error.message, /text search/i);
  healthPayload = null;
});

test("I2-provider: provider mismatch between store and query encoder refuses all vectors", async () => {
  healthPayload = null;
  await writeVault("Notes/A.md", "alpha text");
  await setIndex([record("Notes/A.md", "alpha text", 0)], [[1, 0, 0, 0]]);
  const openaiServer = createServer(async (req, res) => {
    for await (const c of req) void c;
    const b64 = Buffer.from(new Float32Array([1, 0, 0, 0]).buffer).toString("base64");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ object: "embedding", index: 0, embedding: b64 }] }));
  });
  await new Promise((resolve) => openaiServer.listen(0, "127.0.0.1", resolve));
  try {
    const res = await withEnv(
      {
        QUERY_EMBEDDER: "openai",
        QUERY_EMBEDDER_MODEL: "review-embed",
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: `http://127.0.0.1:${openaiServer.address().port}`,
      },
      () => search(),
    );
    assert.equal(res.isError, true);
    assert.equal(res.value.error.details.reasonCode, "semantic_vectors_incompatible");
  } finally {
    openaiServer.close();
  }
});

test("I2-canary: empirical witness re-encoding verifies match (>=0.995) and refuses mismatch (<0.995)", async () => {
  healthPayload = null;
  await writeVault("Notes/Witness.md", "Witness body for canary check");
  await setIndex([record("Notes/Witness.md", "Witness body for canary check", 0)], [[0.6, 0.8, 0, 0]]);

  // Encoder returns the exact vector for the witness document input -> compatible via canary.
  embedHandler = (_url, body) =>
    typeof body.input === "string" && body.input.includes("Witness body for canary check")
      ? [0.6, 0.8, 0, 0]
      : [0.6, 0.8, 0, 0];
  try {
    const ok = await withEnv({ SMART_ENV_COMPATIBILITY_CANARY: "true" }, () => search());
    assert.equal(ok.isError, false, JSON.stringify(ok.value));
    assert.equal(ok.value.compatibility_basis, "canary_vector_match");
    assert.equal(ok.value.results[0].vector_compatibility, "compatible");

    // Divergent encoder returns orthogonal vector for the witness -> excluded and refused.
    embedHandler = (_url, body) =>
      typeof body.input === "string" && body.input.includes("Witness body for canary check")
        ? [0, 0, 1, 0]
        : [0.6, 0.8, 0, 0];
    const bad = await withEnv({ SMART_ENV_COMPATIBILITY_CANARY: "true" }, () => search());
    assert.equal(bad.isError, true);
    assert.equal(bad.value.error.details.reasonCode, "semantic_vectors_incompatible");
  } finally {
    embedHandler = null;
  }
});

test("M1 & M5-sections: fresh, edited stale, parent-edited unknown, mixed unknown, incompatible refusal", async () => {
  healthPayload = null;
  await writeVault("Notes/Alpha.md", alpha);
  await setIndex(
    [record("Notes/Alpha.md", alpha, 0, { "#Alpha": block(alpha, 1, 3, 0), "#Alpha##Target": block(alpha, 4, 6, 1) })],
    [[0, 1, 0, 0]],
    [[0, 0, 1, 0], [1, 0, 0, 0]],
  );
  // 1) Both section and parent intact -> fresh
  let res = await search({ granularity: "sections" });
  assert.equal(res.isError, false);
  let target = res.value.results.find((h) => h.block_key === "#Alpha##Target");
  assert.equal(target.vector_freshness, "read_hash_match_unverified");
  assert.equal(res.value.freshness_warning, undefined);

  // 2) Edit elsewhere in note (same mtime) -> section lines verified, vector_freshness is unknown (matches doc!)
  await writeVault("Notes/Alpha.md", alpha.replace("Intro.", "Intro rewritten."));
  getSemanticCacheService().forceRefresh();
  res = await search({ granularity: "sections" });
  target = res.value.results.find((h) => h.block_key === "#Alpha##Target");
  assert.equal(target.lines_verified, true);
  assert.equal(target.changed_since_vector, false);
  assert.equal(target.note_changed_since_vector, true);
  assert.equal(target.vector_freshness, "unknown");
  assert.ok(res.value.freshness_warning);

  // 3) Section text edited -> stale
  await writeVault("Notes/Alpha.md", alpha.replace("The answer line.", "Changed answer line."));
  getSemanticCacheService().forceRefresh();
  res = await search({ granularity: "sections" });
  target = res.value.results.find((h) => h.block_key === "#Alpha##Target");
  assert.equal(target.vector_freshness, "stale");
  assert.ok(res.value.freshness_warning);

  // 4) Incompatible section model -> refuses with semantic_vectors_incompatible
  await writeVault("Notes/Alpha.md", alpha);
  getSemanticCacheService().forceRefresh();
  res = await withEnv(
    { QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: "other-embed", OLLAMA_BASE_URL: mockBaseUrl },
    () => search({ granularity: "sections" }),
  );
  assert.equal(res.isError, true);
  assert.equal(res.value.error.details.reasonCode, "semantic_vectors_incompatible");
});

test("M5-readonly & C10: structuredContent equals text JSON and .smart-env is completely untouched", async () => {
  healthPayload = null;
  await writeVault("Notes/Alpha.md", alpha);
  await setIndex(
    [record("Notes/Alpha.md", alpha, 0, { "#Alpha": block(alpha, 1, 3, 0), "#Alpha##Target": block(alpha, 4, 6, 1) })],
    [[0, 1, 0, 0]],
    [[0, 0, 1, 0], [1, 0, 0, 0]],
  );
  const snap = async () => {
    const out = {};
    const walk = async (dir) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else {
          const s = await stat(full, { bigint: true });
          out[path.relative(source, full)] = [
            createHash("sha256").update(await readFile(full)).digest("hex"),
            String(s.mtimeNs),
            String(s.size),
          ];
        }
      }
    };
    await walk(source);
    return out;
  };
  const beforeSnap = await snap();
  const raw = await call({ granularity: "both" });
  assert.equal(Boolean(raw.isError), false);
  assert.deepEqual(JSON.parse(JSON.stringify(raw.structuredContent)), JSON.parse(raw.content[0].text));
  for (const granularity of ["notes", "sections", "both"]) await search({ granularity });
  getSemanticCacheService().forceRefresh();
  await search({ granularity: "both" });
  const afterSnap = await snap();
  assert.deepEqual(afterSnap, beforeSnap);
});

test("aggregate freshness renews independently of a reused vector snapshot on Markdown revision and expiry", async (t) => {
  const { HeadlessVaultReader } = await import("../dist/services/headlessVaultReader.js");
  const { inspectIndex, noteChange } = await import("../dist/mcp-server/tools/semanticSearchTool/freshness.js");
  const { VaultCacheService } = await import("../dist/services/obsidianRestAPI/vaultCache/index.js");
  const name = "Freshness/One.md";
  const initial = "# Synthetic note\n\nOriginal text.\n";
  const file = await writeVault(name, initial, vectorTime);
  const ref = { notePath: name, vec: new Float32Array([1, 0]), encodedAt: vectorTime, readHash: smartTextHash(initial) };
  const snapshot = {
    sourceSignature: "same-smart-env-signature", dominantDim: 2, items: [ref],
    storeModifiedAt: vectorTime,
  };
  const reader = new HeadlessVaultReader(vault);
  const cache = new VaultCacheService();
  t.after(() => cache.close());
  const inspect = () => inspectIndex(snapshot, undefined, reader, () => cache.getInventoryRevision?.());
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.timers.enable({ apis: ["Date"], now: vectorTime + 60_000 });
  const first = await inspect();
  assert.equal(first.indexFreshness.staleNotes, 0);

  // Dependency signals an edit before the independent observation TTL expires.
  await writeVault(name, "Changed text, not yet encoded.\n", vectorTime + 5_000);
  assert.equal((await cache.updateFileVerified(name, {
    requestId: "freshness-inventory", timestamp: new Date().toISOString(),
  })).ok, true);
  clock += 5;
  t.mock.timers.tick(5);
  const [changed, coalesced] = await Promise.all([inspect(), inspect()]);
  const current = await changed.files.read(name, { needText: true, needHash: true, withSnippets: true });
  assert.equal(noteChange(current, ref).changed_since_vector, true);
  assert.equal(coalesced.indexFreshness.countedAt, changed.indexFreshness.countedAt);

  // An external deletion arrives without a new inventory revision.
  await unlink(file);
  clock += 60_001;
  t.mock.timers.tick(60_001);
  const deleted = await inspect();
  const observed = [changed.indexFreshness.staleNotes, deleted.indexFreshness.missingNotes];
  t.diagnostic(JSON.stringify({ observed, countedAt: [first, changed, deleted].map((r) => r.indexFreshness.countedAt) }));
  assert.deepEqual(observed, [1, 1]);
  assert.ok(first.indexFreshness.countedAt < changed.indexFreshness.countedAt);
  assert.ok(changed.indexFreshness.countedAt < deleted.indexFreshness.countedAt);
  assert.equal((await inspect()).indexFreshness.countedAt, deleted.indexFreshness.countedAt);
});
