import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { link, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

const runtimeMode = process.env.TEST_SEMANTIC_RUNTIME_MODE ?? "headless-readonly";
const scratch = await mkdtemp(path.join(os.tmpdir(), "semantic-policy-"));
const vault = path.join(scratch, "vault");
const source = path.join(vault, ".smart-env");
const dbPath = path.join(scratch, "cache.sqlite");
await mkdir(vault, { recursive: true });
await mkdir(path.join(source, "embedding_models"), { recursive: true });
await mkdir(path.join(source, "smart_sources"), { recursive: true });
await mkdir(path.join(source, "smart_blocks"), { recursive: true });

let nextQueryVec = [1, 0, 0, 0];
const http = createServer(async (req, res) => {
  for await (const chunk of req) void chunk;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ embeddings: [nextQueryVec] }));
});
await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));

Object.assign(process.env, {
  NODE_ENV: "test",
  OBSIDIAN_RUNTIME_MODE: runtimeMode,
  ...(runtimeMode === "live" ? { OBSIDIAN_API_KEY: "synthetic-policy-key" } : {}),
  OBSIDIAN_VAULT: vault,
  SMART_ENV_DIR: source,
  OBSIDIAN_SHARED_CACHE_DB_PATH: dbPath,
  SMART_ENV_CACHE_TTL_MS: "0",
  SEMANTIC_SEARCH_PREWARM: "false",
  ENABLE_QUERY_EMBEDDING: "true",
  MCP_LOG_LEVEL: "error",
  QUERY_EMBEDDER: "auto",
  OBSIDIAN_VAULT_EXCLUDE_PATTERNS: [
    "SecretDir/**",
    "Exclu\u00a0Space/**",
    "Exclu Space2/**",
    "Prive\u0301NFD/**",
    "Priv\u00e9NFC/**",
  ].join(","),
});
delete process.env.QUERY_EMBEDDER_MODEL;
delete process.env.OLLAMA_BASE_URL;

const { smartTextHash } = await import("../dist/services/smartEnvV3.js");
const { getSemanticCacheService } = await import("../dist/services/semanticCache.js");
const { registerSemanticSearchTool } = await import(
  "../dist/mcp-server/tools/semanticSearchTool/registration.js"
);
const { HeadlessVaultReader } = await import("../dist/services/headlessVaultReader.js");
const { logger } = await import("../dist/utils/index.js");

const model = { provider_key: "ollama", model_key: "policy-embed", dims: 4 };
const fingerprint = `mf_${smartTextHash(
  JSON.stringify({ provider_key: "ollama", model_key: "policy-embed", dimensions: 4, max_tokens: 0 }),
)}`;
const vectorTime = Date.UTC(2025, 0, 1);

await writeFile(
  path.join(source, "smart_env.json"),
  JSON.stringify({ embedding_models: { default_model_key: "ollama#policy" } }),
  "utf8",
);
await writeFile(
  path.join(source, "embedding_models", "embedding_models.ajson"),
  '"embedding_models:ollama#policy": ' +
    JSON.stringify({ ...model, host: `http://127.0.0.1:${http.address().port}` }),
  "utf8",
);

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

const record = (notePath, text, fileIndex, tags) =>
  `${JSON.stringify(`smart_sources:${notePath}`)}: ` +
  JSON.stringify({
    path: notePath,
    last_read: { hash: smartTextHash(text) },
    metadata: tags ? { tags } : {},
    embedding: {
      default: {
        [fingerprint]: {
          file: fingerprint,
          file_i: fileIndex,
          at: vectorTime,
          read_hash: smartTextHash(text),
        },
      },
    },
  });

const setIndex = async (records, vectors) => {
  await writeFile(
    path.join(source, "smart_sources", "smart_sources.ajson"),
    records.join(",\n"),
    "utf8",
  );
  await writeFile(path.join(source, "smart_sources", fingerprint), floats(vectors));
  getSemanticCacheService().forceRefresh();
};

const server = new McpServer({ name: "policy-test", version: "1" });
const client = new Client({ name: "policy-client", version: "1" });
const [ct, st] = InMemoryTransport.createLinkedPair();

const search = async (args = {}) => {
  const res = await client.callTool({
    name: "smart_semantic_search",
    arguments: { query: "policy query", top_k: 20, ...args },
  });
  return { isError: Boolean(res.isError), value: JSON.parse(res.content[0].text) };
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

test("finding-1: leading-space folders read their verified disk file without trimming into hidden or excluded files", async () => {
  await writeVault(".hidden/TrimTarget.md", "SENTINEL_TRIM_EXFIL_FROM_HIDDEN");
  await writeVault(" .hidden/TrimTarget.md", "Harmless decoy note");
  await writeVault("SecretDir/TrimExcluded.md", "SENTINEL_TRIM_EXFIL_FROM_EXCLUDED");
  await writeVault(" SecretDir/TrimExcluded.md", "Harmless decoy note 2");
  await writeVault(" LeadingOnly/Note.md", "# Leading space only note");
  await writeVault(".hidden/OnlyHidden.md", "SENTINEL_ONLY_HIDDEN");

  await setIndex(
    [
      record(" .hidden/TrimTarget.md", "Harmless decoy note", 0),
      record(" SecretDir/TrimExcluded.md", "Harmless decoy note 2", 0),
      record(" LeadingOnly/Note.md", "# Leading space only note", 0),
      record(" .hidden/OnlyHidden.md", "SENTINEL_ONLY_HIDDEN", 0),
    ],
    [[1, 0, 0, 0]],
  );

  const res = await search({ top_k: 10 });
  assert.equal(res.isError, false);
  const serialized = JSON.stringify(res.value);
  assert.ok(!serialized.includes("SENTINEL_TRIM_EXFIL_FROM_HIDDEN"), "must not leak hidden file via trim");
  assert.ok(!serialized.includes("SENTINEL_TRIM_EXFIL_FROM_EXCLUDED"), "must not leak excluded file via trim");
  assert.ok(!serialized.includes("SENTINEL_ONLY_HIDDEN"), "must not leak absent leading-space sibling");

  const byPath = new Map(res.value.results.map((r) => [r.path, r]));
  assert.deepEqual([...byPath.keys()].sort(), [
    " .hidden/TrimTarget.md",
    " LeadingOnly/Note.md",
    " SecretDir/TrimExcluded.md",
  ]);
  assert.equal(byPath.get(" .hidden/TrimTarget.md").snippet, "Harmless decoy note");
  assert.equal(byPath.get(" .hidden/TrimTarget.md").change_method, "read_hash");
  assert.equal(byPath.get(" SecretDir/TrimExcluded.md").snippet, "Harmless decoy note 2");
  assert.equal(byPath.get(" SecretDir/TrimExcluded.md").change_method, "read_hash");
  assert.equal(byPath.get(" LeadingOnly/Note.md").snippet, "# Leading space only note");
  assert.equal(byPath.get(" LeadingOnly/Note.md").change_method, "read_hash");
});

test("finding-2: semantic_vault_unavailable reasonCode is returned without leaking the vault path", async () => {
  await writeVault("Notes/Alpha.md", "# Alpha");
  await setIndex([record("Notes/Alpha.md", "# Alpha", 0)], [[1, 0, 0, 0]]);

  const savedVault = process.env.OBSIDIAN_VAULT;
  const secretMarker = "missing-vault-secret-path-368";
  process.env.OBSIDIAN_VAULT = path.join(scratch, secretMarker);
  try {
    const res = await search({ top_k: 5 });
    assert.equal(res.isError, true);
    assert.equal(res.value.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(res.value.error.details.reasonCode, "semantic_vault_unavailable");
    assert.equal(res.value.error.details.indexFreshness.status, "unavailable");
    assert.ok(!JSON.stringify(res.value).includes(secretMarker), "vault path must not leak in error payload");
  } finally {
    process.env.OBSIDIAN_VAULT = savedVault;
  }
});

test("a missing Smart Connections store is a typed, final refusal", async () => {
  const savedSource = process.env.SMART_ENV_DIR;
  delete process.env.SMART_ENV_DIR;
  try {
    const res = await search({ top_k: 5 });
    assert.equal(res.isError, true);
    assert.equal(res.value.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(res.value.error.details.reasonCode, "semantic_index_unavailable");
    assert.equal(res.value.error.details.retryable, false);
    assert.match(res.value.error.message, /SMART_ENV_DIR/u);
    assert.equal(res.value.indexFreshness.freshness, "unavailable");
    // A 4,097-character query exhausts the caller-string scan; the refusal
    // keeps its reasonCode and never tells the client to retry later.
    const long = await search({ query: "q".repeat(4097), top_k: 5 });
    assert.equal(long.value.error.details.reasonCode, "semantic_index_unavailable", "long query keeps reasonCode");
    assert.equal(long.value.error.details.retryable, false);
    assert.doesNotMatch(long.value.error.message, /retry later/iu);
    assert.doesNotMatch(JSON.stringify(long.value), /qqqq/u);
  } finally {
    process.env.SMART_ENV_DIR = savedSource;
  }
});

test("finding-3: exclusion patterns normalize Unicode NFC/NFD and NBSP symmetrically", async () => {
  await writeVault("Priv\u00e9NFD/Note.md", "SENTINEL_NFC_FILE_VS_NFD_PATTERN");
  await writeVault("Prive\u0301NFC/Note.md", "SENTINEL_NFD_FILE_VS_NFC_PATTERN");
  await writeVault("Exclu Space/Note.md", "SENTINEL_SPACE_FILE_VS_NBSP_PATTERN");
  await writeVault("Exclu\u00a0Space2/Note.md", "SENTINEL_NBSP_FILE_VS_SPACE_PATTERN");
  await writeVault("Notes/Allowed.md", "# Allowed note");

  await setIndex(
    [
      record("Priv\u00e9NFD/Note.md", "SENTINEL_NFC_FILE_VS_NFD_PATTERN", 0),
      record("Prive\u0301NFC/Note.md", "SENTINEL_NFD_FILE_VS_NFC_PATTERN", 0),
      record("Exclu Space/Note.md", "SENTINEL_SPACE_FILE_VS_NBSP_PATTERN", 0),
      record("Exclu\u00a0Space2/Note.md", "SENTINEL_NBSP_FILE_VS_SPACE_PATTERN", 0),
      record("Notes/Allowed.md", "# Allowed note", 1),
    ],
    [[1, 0, 0, 0], [0.5, 0.5, 0, 0]],
  );

  const res = await search({ top_k: 20 });
  assert.equal(res.isError, false);
  assert.deepEqual(res.value.results.map((r) => r.path), ["Notes/Allowed.md"]);
  assert.doesNotMatch(JSON.stringify(res.value), /SENTINEL_/);
});

test("finding-4: TOCTOU deletion, hard-link creation, or replacement drops candidate and promotes next rank", async () => {
  const vanishFile = await writeVault("Notes/ToctouVanish.md", "# Will vanish");
  const hardlinkFile = await writeVault("Notes/ToctouHardlink.md", "# Will hardlink");
  const hardlinkTwin = path.join(vault, "Notes", "ToctouHardlinkTwin.md");
  const swapFile = await writeVault("Notes/ToctouSwap.md", "# Original swap text");
  await writeVault("Notes/Alpha.md", "# Alpha fallback");

  const hookName =
    typeof HeadlessVaultReader.prototype.observeReadableNotePath === "function"
      ? "observeReadableNotePath"
      : "isReadableNotePath";
  const origHook = HeadlessVaultReader.prototype[hookName];

  // 4a: file vanishes after identity check -> dropped, rank 2 fills top_k=1
  await setIndex(
    [
      record("Notes/ToctouVanish.md", "# Will vanish", 0),
      record("Notes/Alpha.md", "# Alpha fallback", 1),
    ],
    [[1, 0, 0, 0], [0.8, 0.2, 0, 0]],
  );
  let vanishedOnce = false;
  HeadlessVaultReader.prototype[hookName] = async function (req) {
    const res = await origHook.call(this, req);
    if (res && req === "Notes/ToctouVanish.md" && !vanishedOnce) {
      vanishedOnce = true;
      await rm(vanishFile, { force: true });
    }
    return res;
  };
  try {
    const resVanish = await search({ top_k: 1 });
    assert.equal(resVanish.isError, false);
    assert.deepEqual(resVanish.value.results.map((r) => r.path), ["Notes/Alpha.md"]);
  } finally {
    HeadlessVaultReader.prototype[hookName] = origHook;
  }

  // 4b: file becomes a hard link after identity check -> dropped, rank 2 fills top_k=1
  await setIndex(
    [
      record("Notes/ToctouHardlink.md", "# Will hardlink", 0),
      record("Notes/Alpha.md", "# Alpha fallback", 1),
    ],
    [[1, 0, 0, 0], [0.8, 0.2, 0, 0]],
  );
  let linkedOnce = false;
  HeadlessVaultReader.prototype[hookName] = async function (req) {
    const res = await origHook.call(this, req);
    if (res && req === "Notes/ToctouHardlink.md" && !linkedOnce) {
      linkedOnce = true;
      await link(hardlinkFile, hardlinkTwin);
    }
    return res;
  };
  try {
    const resHardlink = await search({ top_k: 1 });
    assert.equal(resHardlink.isError, false);
    assert.deepEqual(resHardlink.value.results.map((r) => r.path), ["Notes/Alpha.md"]);
  } finally {
    HeadlessVaultReader.prototype[hookName] = origHook;
    await rm(hardlinkTwin, { force: true });
  }

  // 4c: file is replaced with different file/content after identity check -> dropped, rank 2 fills top_k=1
  await setIndex(
    [
      record("Notes/ToctouSwap.md", "# Original swap text", 0),
      record("Notes/Alpha.md", "# Alpha fallback", 1),
    ],
    [[1, 0, 0, 0], [0.8, 0.2, 0, 0]],
  );
  let swappedOnce = false;
  HeadlessVaultReader.prototype[hookName] = async function (req) {
    const res = await origHook.call(this, req);
    if (res && req === "Notes/ToctouSwap.md" && !swappedOnce) {
      swappedOnce = true;
      await rm(swapFile, { force: true });
      await writeFile(swapFile, "SWAPPED_CONTENT_AFTER_CHECK", "utf8");
    }
    return res;
  };
  try {
    const resSwap = await search({ top_k: 1 });
    assert.equal(resSwap.isError, false);
    assert.deepEqual(resSwap.value.results.map((r) => r.path), ["Notes/Alpha.md"]);
    assert.ok(!JSON.stringify(resSwap.value).includes("SWAPPED_CONTENT_AFTER_CHECK"));
  } finally {
    HeadlessVaultReader.prototype[hookName] = origHook;
  }
});

test("finding-5: client response omits excluded_results, freshness and filters ignore unauthorized notes, server logs withheld count", async () => {
  await writeVault(".hidden/Secret.md", "SENTINEL_HIDDEN", vectorTime + 10_000);
  await writeVault("SecretDir/Salary.md", "SENTINEL_SALARY", vectorTime + 10_000);
  await writeVault("Notes/Alpha.md", "# Alpha authorized", vectorTime);

  await setIndex(
    [
      record("SecretDir/Salary.md", "SENTINEL_SALARY", 0, ["#executive-pay"]),
      record(".hidden/Secret.md", "SENTINEL_HIDDEN", 0, ["#hidden-tag"]),
      record("Notes/Alpha.md", "# Alpha authorized", 1, ["#public"]),
    ],
    [[1, 0, 0, 0], [0, 1, 0, 0]],
  );

  const infoLogs = [];
  const origInfo = logger.info.bind(logger);
  logger.info = (msg, ctx) => {
    infoLogs.push({ msg, ctx });
    return origInfo(msg, ctx);
  };
  try {
    const hiddenProbe = await search({ folders: [".hidden"], top_k: 5 });
    assert.equal(hiddenProbe.isError, false);
    assert.equal(hiddenProbe.value.filtered_count, 0);
    assert.equal("excluded_results" in hiddenProbe.value, false);
    assert.deepEqual(hiddenProbe.value.results, []);

    const tagHit = await search({ folders: ["SecretDir"], tags: ["#executive-pay"], top_k: 5 });
    const tagMiss = await search({ folders: ["SecretDir"], tags: ["#wrong-tag"], top_k: 5 });
    assert.equal(tagHit.value.filtered_count, 0);
    assert.equal(tagMiss.value.filtered_count, 0);
    assert.equal("excluded_results" in tagHit.value, false);
    assert.equal("excluded_results" in tagMiss.value, false);

    const tagOnly = await search({ tags: ["#hidden-tag"], top_k: 5 });
    assert.equal(tagOnly.value.filtered_count, 0);

    nextQueryVec = [1, 0, 0, 0];
    const alignSecret = await search({ top_k: 1 });
    assert.equal("excluded_results" in alignSecret.value, false);
    assert.equal(alignSecret.value.indexFreshness.indexedNotes, 1);
    assert.equal(alignSecret.value.indexFreshness.staleNotes, 0);
    assert.equal(alignSecret.value.indexFreshness.missingNotes, 0);
    assert.equal(alignSecret.value.indexFreshness.unknownNotes, 0);
    assert.deepEqual(alignSecret.value.results.map((r) => r.path), ["Notes/Alpha.md"]);

    const withheldLog = infoLogs.find(
      (entry) => entry.ctx?.event === "semantic_results_withheld" && entry.ctx?.count >= 2,
    );
    assert.ok(withheldLog, "server log must record withheld candidate count");
    assert.doesNotMatch(JSON.stringify(withheldLog), /SecretDir|\.hidden|SENTINEL/);
  } finally {
    logger.info = origInfo;
    nextQueryVec = [1, 0, 0, 0];
  }
});

test("finding-6: Unicode NFC/NFD and NBSP spellings read snippets and match folders filter", async () => {
  await writeVault("Notes/Caf\u00e9NFC.md", "# Cafe NFC on disk");
  await writeVault("Notes/Cafe\u0301NFD.md", "# Cafe NFD on disk");
  await writeVault("Notes/Team\u00a0NBSP.md", "# Team NBSP on disk");
  await writeVault("Notes/Team\u202fNNBSP.md", "# Team NNBSP on disk");
  await writeVault("Project\u202fFolder/Child.md", "# Narrow NBSP folder child");

  await setIndex(
    [
      record("Notes/Cafe\u0301NFC.md", "# Cafe NFC on disk", 0),
      record("Notes/Caf\u00e9NFD.md", "# Cafe NFD on disk", 0),
      record("Notes/Team NBSP.md", "# Team NBSP on disk", 0),
      record("Notes/Team NNBSP.md", "# Team NNBSP on disk", 0),
      record("Project\u202fFolder/Child.md", "# Narrow NBSP folder child", 0),
    ],
    [[1, 0, 0, 0]],
  );

  const res = await search({ top_k: 20 });
  assert.equal(res.isError, false);
  assert.equal(res.value.results.length, 5);
  for (const hit of res.value.results) {
    assert.equal(hit.change_method, "read_hash", `expected read_hash for ${hit.path}, got ${hit.change_method}`);
    assert.ok(hit.snippet && hit.snippet.startsWith("# "), `expected snippet for ${hit.path}`);
  }

  const folderAscii = await search({ top_k: 10, folders: ["Project Folder"] });
  assert.deepEqual(folderAscii.value.results.map((r) => r.path), ["Project\u202fFolder/Child.md"]);
  const folderNnbsp = await search({ top_k: 10, folders: ["Project\u202fFolder"] });
  assert.deepEqual(folderNnbsp.value.results.map((r) => r.path), ["Project\u202fFolder/Child.md"]);
});

test("a fractional top_k still fills a withheld rank from below", async () => {
  // The best candidate is indexed but absent from disk, so it is withheld.
  await writeVault("Notes/Alpha.md", "# Alpha");
  await writeVault("Notes/Beta.md", "# Beta");
  await setIndex(
    [
      record("Notes/FractionalGone.md", "# Gone", 0),
      record("Notes/Alpha.md", "# Alpha", 1),
      record("Notes/Beta.md", "# Beta", 2),
    ],
    [[1, 0, 0, 0], [0.9, 0.1, 0, 0], [0.8, 0.2, 0, 0]],
  );
  const res = await search({ top_k: 1.5 });
  assert.equal(res.isError, false);
  assert.deepEqual(res.value.results.map((r) => r.path), ["Notes/Alpha.md"]);
});

test("finding-8: empty OBSIDIAN_VAULT falls back to .smart-env parent and non-.smart-env SMART_ENV_DIR fails closed", async () => {
  await writeVault("Notes/Alpha.md", "# Alpha");
  await setIndex([record("Notes/Alpha.md", "# Alpha", 0)], [[1, 0, 0, 0]]);

  const savedVault = process.env.OBSIDIAN_VAULT;
  const savedSmart = process.env.SMART_ENV_DIR;
  try {
    // 8a: OBSIDIAN_VAULT="" falls back to SMART_ENV_DIR parent when named .smart-env
    process.env.OBSIDIAN_VAULT = "";
    const emptyFallback = await search({ top_k: 5 });
    assert.equal(emptyFallback.isError, false);
    assert.deepEqual(emptyFallback.value.results.map((r) => r.path), ["Notes/Alpha.md"]);

    // 8b: OBSIDIAN_VAULT unset with SMART_ENV_DIR not ending in .smart-env fails with semantic_vault_unavailable
    delete process.env.OBSIDIAN_VAULT;
    const customEnv = path.join(scratch, "custom-env");
    await mkdir(customEnv, { recursive: true });
    process.env.SMART_ENV_DIR = customEnv;
    const nonStandard = await search({ top_k: 5 });
    assert.equal(nonStandard.isError, true);
    assert.equal(nonStandard.value.error.details.reasonCode, "semantic_vault_unavailable");
  } finally {
    process.env.OBSIDIAN_VAULT = savedVault;
    process.env.SMART_ENV_DIR = savedSmart;
  }
});

test("direct search identifies the source and separates hash freshness from encoder compatibility", async () => {
  await writeVault("Fresh.md", "Current text");
  await writeVault("Stale.md", "Edited text");
  await writeVault("Unknown.md", "Identical hash", vectorTime + 2_000);
  await setIndex(
    [
      record("Fresh.md", "Current text", 0),
      record("Stale.md", "Older text", 1),
      record("Unknown.md", "Identical hash", 2),
    ],
    [[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]],
  );
  nextQueryVec = [1, 0, 0, 0];
  const previousFingerprint = process.env.SMART_ENV_QUERY_FINGERPRINT;
  const previousModel = process.env.QUERY_EMBEDDER_MODEL;
  try {
    const listed = (await client.listTools()).tools.find((tool) => tool.name === "smart_semantic_search");
    assert.ok(listed?.outputSchema?.properties?.result_freshness);
    assert.ok(listed?.outputSchema?.properties?.freshness_basis);
    assert.ok(listed?.outputSchema?.properties?.compatibility_basis);

    // SMART_ENV_QUERY_FINGERPRINT is reserved for external semantic generations and
    // neither forges compatibility nor excludes Smart Connections vectors.
    process.env.SMART_ENV_QUERY_FINGERPRINT = fingerprint;
    const unverified = await search();
    assert.equal(unverified.isError, false);
    assert.equal(unverified.value.freshness_basis, "smart_connections_read_hash32_low_byte");
    assert.equal(unverified.value.compatibility_basis, "unverified");
    assert.deepEqual(unverified.value.result_freshness, { read_hash_match_unverified: 1, stale: 1, unknown: 1 });
    assert.match(unverified.value.freshness_warning, /must not be presented as freshly indexed/);
    const byPath = Object.fromEntries(unverified.value.results.map((hit) => [hit.path, hit]));
    assert.equal(byPath["Fresh.md"].vector_freshness, "read_hash_match_unverified");
    assert.equal(byPath["Stale.md"].vector_freshness, "stale");
    assert.equal(byPath["Unknown.md"].vector_freshness, "unknown");
    for (const result of unverified.value.results) {
      assert.equal(result.vector_compatibility, "unknown");
      assert.deepEqual(result.vector_provenance, {
        store: "smart_connections",
        file: `smart_sources/${fingerprint}`,
        model_fingerprint: fingerprint,
      });
    }

    process.env.SMART_ENV_QUERY_FINGERPRINT = "mf_different";
    const stillServed = await search();
    assert.equal(stillServed.isError, false);
    assert.equal(stillServed.value.results.length, 3);
    assert.equal(stillServed.value.incompatible_vectors_excluded, 0);

    // A genuinely different query model excludes all matching vectors and refuses.
    process.env.QUERY_EMBEDDER_MODEL = "other-policy-embed";
    const mismatched = await search();
    assert.equal(mismatched.isError, true);
    assert.equal(mismatched.value.error.details.reasonCode, "semantic_vectors_incompatible");
    assert.match(mismatched.value.error.message, /text search/i);
  } finally {
    if (previousFingerprint === undefined) delete process.env.SMART_ENV_QUERY_FINGERPRINT;
    else process.env.SMART_ENV_QUERY_FINGERPRINT = previousFingerprint;
    if (previousModel === undefined) delete process.env.QUERY_EMBEDDER_MODEL;
    else process.env.QUERY_EMBEDDER_MODEL = previousModel;
  }
});
