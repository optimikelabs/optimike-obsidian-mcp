import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

const scratch = await mkdtemp(path.join(os.tmpdir(), "semantic-provenance-legacy-"));
const vault = path.join(scratch, "vault");
const source = path.join(vault, ".smart-env");
const dbPath = path.join(scratch, "cache.sqlite");
await mkdir(path.join(source, "multi"), { recursive: true });
await mkdir(path.join(vault, "SecretDir"), { recursive: true });
await mkdir(path.join(vault, "OnlyWrongDim"), { recursive: true });
await mkdir(path.join(vault, "OnlyUnencoded"), { recursive: true });

await writeFile(path.join(vault, "Public.md"), "# Public", "utf8");
await writeFile(path.join(vault, "RootLeak.md"), "# Root leak", "utf8");
await writeFile(path.join(vault, "MatchedName.md"), "# Matched name", "utf8");
await writeFile(path.join(vault, "OnlyWrongDim", "OtherDim.md"), "# Other dim", "utf8");
await writeFile(path.join(vault, "OtherModel.md"), "# Other model", "utf8");
await writeFile(path.join(vault, "SecretDir", "Plan confidentiel.md"), "# Secret", "utf8");

// 1) Legacy file in multi/ named after an excluded note holds Public.md's vector (I3)
await writeFile(
  path.join(source, "multi", "SecretDir_Plan_confidentiel_md.ajson"),
  '"smart_sources:Public.md": ' + JSON.stringify({ path: "Public.md", embedding: [1, 0, 0, 0], model: "legacy-embed" }),
  "utf8",
);
// 2) Legacy file at store root named after an excluded note holds RootLeak.md's vector (I3)
await writeFile(
  path.join(source, "SecretDir_Root_secret_md.ajson"),
  '"smart_sources:RootLeak.md": ' + JSON.stringify({ path: "RootLeak.md", embedding: [0.95, 0.05, 0, 0], model: "legacy-embed" }),
  "utf8",
);
// 3) Legacy file named after the returned note itself -> safe to retain
await writeFile(
  path.join(source, "multi", "MatchedName_md.ajson"),
  '"smart_sources:MatchedName.md": ' + JSON.stringify({ path: "MatchedName.md", embedding: [0.9, 0.1, 0, 0], model: "legacy-embed" }),
  "utf8",
);
// 4) Legacy vector with a different dimension (M2 / I2)
await writeFile(
  path.join(source, "multi", "OtherDim_md.ajson"),
  '"smart_sources:OnlyWrongDim/OtherDim.md": ' + JSON.stringify({ path: "OnlyWrongDim/OtherDim.md", embedding: [1, 0], model: "legacy-embed" }),
  "utf8",
);
// 5) Legacy vector with a different model (B1 partial exclusion warning)
await writeFile(
  path.join(source, "multi", "OtherModel_md.ajson"),
  '"smart_sources:OtherModel.md": ' + JSON.stringify({ path: "OtherModel.md", embedding: [0.8, 0.2, 0, 0], model: "other-legacy-embed" }),
  "utf8",
);
// 6) Excluded note with different dimension must NOT be counted (#368)
await writeFile(
  path.join(source, "multi", "SecretDir_HiddenDim_md.ajson"),
  '"smart_sources:SecretDir/Plan confidentiel.md": ' + JSON.stringify({ path: "SecretDir/Plan confidentiel.md", embedding: [1, 0], model: "legacy-embed" }),
  "utf8",
);

// 7) Note not encoded yet (empty vector): neither compatible nor incompatible
await writeFile(path.join(vault, "OnlyUnencoded", "Pending.md"), "# Pending", "utf8");
await writeFile(
  path.join(source, "multi", "Pending_md.ajson"),
  '"smart_sources:OnlyUnencoded/Pending.md": ' + JSON.stringify({ path: "OnlyUnencoded/Pending.md", embedding: [], model: "legacy-embed" }),
  "utf8",
);

const http = createServer(async (req, res) => {
  for await (const c of req) void c;
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ embeddings: [[1, 0, 0, 0]] }));
});
await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));

Object.assign(process.env, {
  NODE_ENV: "test",
  OBSIDIAN_RUNTIME_MODE: "headless-readonly",
  OBSIDIAN_VAULT: vault,
  SMART_ENV_DIR: source,
  OBSIDIAN_SHARED_CACHE_DB_PATH: dbPath,
  SMART_ENV_CACHE_TTL_MS: "0",
  SEMANTIC_SEARCH_PREWARM: "false",
  ENABLE_QUERY_EMBEDDING: "true",
  MCP_LOG_LEVEL: "error",
  QUERY_EMBEDDER: "ollama",
  QUERY_EMBEDDER_MODEL: "legacy-embed",
  OLLAMA_BASE_URL: `http://127.0.0.1:${http.address().port}`,
  OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "SecretDir/**",
});

const { getSemanticCacheService } = await import("../dist/services/semanticCache.js");
const { registerSemanticSearchTool } = await import(
  "../dist/mcp-server/tools/semanticSearchTool/registration.js"
);

const server = new McpServer({ name: "legacy-provenance-test", version: "1" });
const client = new Client({ name: "legacy-provenance-client", version: "1" });
const [ct, st] = InMemoryTransport.createLinkedPair();

const search = async (args = {}) => {
  const raw = await client.callTool({
    name: "smart_semantic_search",
    arguments: { query: "legacy query", top_k: 20, ...args },
  });
  return { isError: Boolean(raw.isError), value: JSON.parse(raw.content[0].text) };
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

test("I3 & B1-partial & M2 (legacy store): excluded filename never leaks; different dimension and model excluded, counted, and warned", async () => {
  const res = await search();
  assert.equal(res.isError, false, JSON.stringify(res.value));
  const serialized = JSON.stringify(res.value);
  assert.ok(!serialized.includes("SecretDir"), "excluded directory name must never leak");
  assert.ok(!serialized.includes("confidentiel"), "excluded note name must never leak");
  assert.ok(!serialized.includes("Root_secret"), "root excluded filename must never leak");

  const byPath = Object.fromEntries(res.value.results.map((h) => [h.path, h]));
  assert.equal(byPath["Public.md"].vector_provenance.file, "multi", "unrelated multi/ filename must redact to subdir");
  assert.equal(byPath["RootLeak.md"].vector_provenance.file, null, "unrelated root filename must redact to null");
  assert.equal(byPath["MatchedName.md"].vector_provenance.file, "multi/MatchedName_md.ajson", "filename derived from returned path may stay");

  // Both OtherDim.md (dimension_mismatch) and OtherModel.md (model_mismatch) excluded and counted, SecretDir NOT counted
  assert.equal(res.value.incompatible_vectors_excluded, 2);
  assert.deepEqual(res.value.incompatible_exclusion_reasons, ["dimension_mismatch", "model_mismatch"]);
  assert.ok(res.value.compatibility_warning, "partial exclusion must emit compatibility_warning");
  assert.match(res.value.compatibility_warning, /2/);
  assert.match(res.value.compatibility_warning, /dimension_mismatch/);
  assert.match(res.value.compatibility_warning, /model_mismatch/);
  assert.match(res.value.compatibility_warning, /text search/i);
});

test("legacy store: a note not encoded yet is not counted incompatible and never causes a refusal", async () => {
  const res = await search({ folders: ["OnlyUnencoded"] });
  assert.equal(res.isError, false, JSON.stringify(res.value));
  assert.equal(res.value.results.length, 0);
  assert.ok(!res.value.incompatible_vectors_excluded, "an empty vector must not be counted as excluded");
  assert.equal(res.value.compatibility_warning, undefined);
});

test("B1-dim-total: folder containing only wrong-dimension vectors refuses with semantic_vectors_incompatible", async () => {
  const res = await search({ folders: ["OnlyWrongDim"] });
  assert.equal(res.isError, true, "folder where all matching vectors have another dimension must refuse");
  assert.equal(res.value.error.details.reasonCode, "semantic_vectors_incompatible");
  assert.match(res.value.error.message, /text search/i);
});
