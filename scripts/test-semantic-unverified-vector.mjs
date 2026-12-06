// A Smart Connections hit whose recorded read hash matches the current text
// must not present itself as "fresh": nothing ties the stored vector to that
// text, so a vector computed on another input still matches the 32-bit hash.
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

const scratch = await mkdtemp(path.join(os.tmpdir(), "semantic-unverified-"));
const vault = path.join(scratch, "vault");
const source = path.join(vault, ".smart-env");
await mkdir(path.join(source, "embedding_models"), { recursive: true });
await mkdir(path.join(source, "smart_sources"), { recursive: true });
await mkdir(path.join(source, "smart_blocks"), { recursive: true });

const http = createServer(async (req, res) => {
  for await (const _ of req);
  res.writeHead(req.url === "/health" ? 404 : 200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(req.url === "/health" ? { error: "not found" } : { embeddings: [[1, 0, 0, 0]] }));
});
await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
const mockBaseUrl = `http://127.0.0.1:${http.address().port}`;

Object.assign(process.env, {
  NODE_ENV: "test",
  OBSIDIAN_RUNTIME_MODE: "headless-readonly",
  OBSIDIAN_VAULT: vault,
  SMART_ENV_DIR: source,
  OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(scratch, "cache.sqlite"),
  SMART_ENV_CACHE_TTL_MS: "0",
  SEMANTIC_SEARCH_PREWARM: "false",
  ENABLE_QUERY_EMBEDDING: "true",
  MCP_LOG_LEVEL: "error",
  QUERY_EMBEDDER: "auto",
});
for (const name of ["QUERY_EMBEDDER_MODEL", "OLLAMA_BASE_URL", "SMART_ENV_QUERY_FINGERPRINT",
  "SMART_ENV_COMPATIBILITY_CANARY", "SMART_ENV_GENERATION_POINTER"]) delete process.env[name];

const { smartModelFingerprint, smartTextHash } = await import("../dist/services/smartEnvV3.js");
const { getSemanticCacheService } = await import("../dist/services/semanticCache.js");
const { registerSemanticSearchTool } = await import("../dist/mcp-server/tools/semanticSearchTool/registration.js");

const model = { provider_key: "ollama", model_key: "review-embed", dims: 4, max_tokens: 512 };
const fp = smartModelFingerprint(model);
const vectorTime = Date.UTC(2025, 0, 1);
await writeFile(path.join(source, "smart_env.json"),
  JSON.stringify({ embedding_models: { default_model_key: "ollama#review" } }), "utf8");
await writeFile(path.join(source, "embedding_models", "embedding_models.ajson"),
  '"embedding_models:ollama#review": ' + JSON.stringify({ ...model, host: mockBaseUrl }), "utf8");

const writeNote = async (rel, text, mtimeMs = vectorTime) => {
  const full = path.join(vault, ...rel.split("/"));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, text, "utf8");
  await utimes(full, mtimeMs / 1000, mtimeMs / 1000);
};
const floats = (rows) => {
  const buf = Buffer.alloc(rows.length * 16);
  rows.flat().forEach((v, i) => buf.writeFloatLE(v, i * 4));
  return buf;
};
const span = (text, start, end) => text.split("\n").slice(start - 1, end).join("\n");
const record = (notePath, hashedText, fileIndex, blocks) =>
  `${JSON.stringify(`smart_sources:${notePath}`)}: ` + JSON.stringify({
    path: notePath,
    last_read: { hash: smartTextHash(hashedText) },
    metadata: {},
    embedding: { default: { [fp]: { file: fp, file_i: fileIndex, at: vectorTime, read_hash: smartTextHash(hashedText) } } },
    ...(blocks ? { blocks_data: blocks } : {}),
  });

// Divergent.md: its read hash matches the text on disk, but its vector is the
// one of an unrelated input (the query direction), as in the R1 witness.
const divergent = ["# Divergent", "Current text.", "", "## Part", "Answer line."].join("\n");
const changedBefore = "old text";
const changedNow = "new text, edited after the vector";
const sectionHash = smartTextHash(span(divergent, 4, 5));

const server = new McpServer({ name: "unverified-test", version: "1" });
const client = new Client({ name: "unverified-client", version: "1" });
const [ct, st] = InMemoryTransport.createLinkedPair();
const search = async (args = {}) => {
  const raw = await client.callTool({ name: "smart_semantic_search", arguments: { query: "divergent query", top_k: 10, ...args } });
  return { raw, text: raw.content[0].text, value: JSON.parse(raw.content[0].text) };
};

before(async () => {
  await writeNote("Notes/Divergent.md", divergent);
  await writeNote("Notes/Changed.md", changedNow);
  await writeFile(path.join(source, "smart_sources", "smart_sources.ajson"), [
    record("Notes/Divergent.md", divergent, 0, {
      "Notes/Divergent.md#Part": {
        lines: [4, 5],
        last_read: { hash: sectionHash },
        embedding: { default: { [fp]: { file: fp, file_i: 0, at: vectorTime, read_hash: sectionHash } } },
      },
    }),
    record("Notes/Changed.md", changedBefore, 1),
  ].join(",\n"), "utf8");
  await writeFile(path.join(source, "smart_sources", fp), floats([[1, 0, 0, 0], [0.8, 0.6, 0, 0]]));
  await writeFile(path.join(source, "smart_blocks", fp), floats([[0.9, 0.1, 0, 0]]));
  getSemanticCacheService().forceRefresh();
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

const FORBIDDEN = /"(?:vector_freshness|fresh)":\s*(?:"fresh"|\d)/u;

test("hash-matching note hit says its vector is unverified, in fields and in the client text", async () => {
  const { value, text, raw } = await search();
  assert.equal(raw.isError, false, text);
  const [first, second] = value.results;
  assert.equal(first.path, "Notes/Divergent.md");
  assert.equal(first.changed_since_vector, false);
  assert.equal(first.change_method, "read_hash");
  assert.equal(first.vector_freshness, "read_hash_match_unverified");
  assert.equal(value.freshness_basis, "smart_connections_read_hash32_low_byte");
  assert.doesNotMatch(text, FORBIDDEN, "no hit or count may read as fresh without reserve");
  assert.match(text, /"vector_freshness": "read_hash_match_unverified"/u);
  // stale stays stale; ranking and scores unchanged.
  assert.equal(second.path, "Notes/Changed.md");
  assert.equal(second.vector_freshness, "stale");
  assert.ok(first.score > second.score);
  assert.equal(Math.round(first.score * 1e6), 1e6);
  assert.deepEqual(value.result_freshness, { read_hash_match_unverified: 1, stale: 1, unknown: 0 });
  assert.ok(value.freshness_warning, "the stale hit keeps its warning");
});

test("hash-matching note alone carries no stale warning but still no fresh label", async () => {
  const { value, text } = await search({ folders: ["Notes"], top_k: 1 });
  assert.equal(value.results.length, 1);
  assert.equal(value.results[0].vector_freshness, "read_hash_match_unverified");
  assert.equal(value.freshness_warning, undefined);
  assert.doesNotMatch(text, FORBIDDEN);
});

test("hash-matching section hit is labelled the same way", async () => {
  const { value, text } = await search({ granularity: "sections" });
  const section = value.results.find((hit) => hit.kind === "section");
  assert.ok(section, text);
  assert.equal(section.lines_verified, true);
  assert.equal(section.vector_freshness, "read_hash_match_unverified");
  assert.doesNotMatch(text, FORBIDDEN);
});

test("output schema no longer offers a bare fresh value", async () => {
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === "smart_semantic_search");
  const schema = JSON.stringify(tool.outputSchema);
  assert.match(schema, /read_hash_match_unverified/u);
  assert.doesNotMatch(schema, /"fresh"/u);
  assert.match(tool.description, /not verified/iu);
});
