import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolveExternalSemanticGeneration, readExternalSemanticGeneration } from "../dist/services/externalSemanticGeneration.js";
import { semanticVaultBinding } from "../dist/services/semanticVaultBinding.js";
import { smartModelFingerprint, smartTextHash } from "../dist/services/smartEnvV3.js";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { sealGeneration, sourceLine, vectorFiles } from "./semantic-index/generation.mjs";

// Run after npm run build. --revert additionally qualifies an unpushed composition with tranche 14.
const revert = process.argv.includes("--revert");
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "headless-route-p1-")));
const vault = path.join(root, "vault");
const receipt = path.join(root, "sync.json");
const pointer = path.join(root, "CURRENT");
const generation = "p1-fixture";
const directory = path.join(root, "generations", generation);
const model = { provider_key: "ollama", model_key: "p1-fixture", dimensions: 2 };
const fingerprint = smartModelFingerprint(model);
const sha = value => createHash("sha256").update(value).digest("hex");
const source = { path: "Human/Source.md", content: "# Signal\nAmberquartz.\n- [ ] File sample {{operonId:: p1task1}}\n" };
const other = { path: "Agents/Existing.md", content: "# Existing\nKeep every byte.\n" };
const created = { path: "Agents/New.md", content: "# Created\r\n\r\nCafé.\r\n" };
const forbidden = { path: "Human/New.md", content: "Outside.\n" };
const query = "colourless beacon";
const encoder = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const known = [query, "Amberquartz"].includes(input.input) || [query, "Amberquartz"].includes(input.input?.[0]);
  res.writeHead(known ? 200 : 400, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ embeddings: [[1, 0]] }));
});
const sessions = new Set();
const results = [];
let live, originalPlan, publishedDirectory;

async function fixture() {
  const put = async (relative, bytes) => {
    const file = path.join(vault, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  };
  await put(source.path, source.content);
  await put(other.path, other.content);
  await put("Rows.base", 'filters: \'file.name == "No such note"\'\nviews:\n  - type: table\n    name: Empty\n');
  await put(".obsidian/community-plugins.json", '["frontmatter-date-manager","operon"]');
  await put(".obsidian/plugins/operon/manifest.json", '{"version":"4.6.0"}');
  await put(".obsidian/plugins/operon/data.json", JSON.stringify({ schemaVersion: 3, settings: {},
    taxonomy: { pipelines: { pipelines: [], defaultPipelineName: "" } } }));
  await put(".obsidian/plugins/frontmatter-date-manager/data.json", JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "Agents",
  }));
  for (const folder of ["smart_sources", "smart_blocks", "embedding_models"]) {
    await mkdir(path.join(directory, folder), { recursive: true });
  }
  const sources = {};
  const records = [source, other].map((doc, row) => {
    const readHash = smartTextHash(doc.content);
    sources[doc.path] = { sha256: sha(doc.content), note: { row, readHash }, blocks: {
      "#Section": { row, lines: [1, doc.content.split("\n").length], readHash },
    } };
    return sourceLine(doc.path, sources[doc.path], fingerprint);
  });
  const vectors = Buffer.alloc(16);
  vectors.writeFloatLE(1, 0);
  vectors.writeFloatLE(1, 12);
  for (const file of Object.values(vectorFiles(fingerprint))) await writeFile(path.join(directory, file), vectors);
  await writeFile(path.join(directory, "smart_sources/smart_sources.ajson"), records.join(""));
  await sealGeneration(directory, { model, fingerprint, builtAt: new Date().toISOString(), generation, sources,
    vaultBinding: semanticVaultBinding(vault, await lstat(vault, { bigint: true })),
    stats: { notes: 2, sections: 2 }, coverage: { indexedNotes: 2, indexedSections: 2, candidateNotes: 2 } });
  await writeFile(pointer + ".new", generation + "\n");
  await rename(pointer + ".new", pointer);
  Object.assign(process.env, { OBSIDIAN_VAULT: vault, SMART_ENV_GENERATION_POINTER: pointer,
    SMART_ENV_QUERY_FINGERPRINT: fingerprint, QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: model.model_key });
  const published = await resolveExternalSemanticGeneration();
  assert.equal(published.id, generation);
  const index = await readExternalSemanticGeneration(published);
  assert.deepEqual(index.notes.map(note => note.notePath).sort(), [other.path, source.path]);
  publishedDirectory = published.directory;
  await new Promise((resolve, reject) => encoder.once("error", reject).listen(0, "127.0.0.1", resolve));
}

async function start(extra = {}) {
  const now = Date.now();
  const iso = offset => new Date(now - offset).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(1000), state: "ok", lastSuccessfulPull: { startedAt: iso(3000), completedAt: iso(2000) } }));
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], cwd: root, stderr: "ignore",
    env: { ...isolatedStateEnv(), APPDATA: root, HOME: root, USERPROFILE: root,
      NODE_ENV: "test", MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full", MCP_WRITE_MODE: "guarded",
      MCP_LOG_LEVEL: "error", MCP_VAULT_INSTRUCTIONS: "off", TZ: "UTC", OPTIMIKE_VAULT_TIMEZONE: "UTC",
      OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
      OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_CACHE_EVENTS_ENABLED: "false",
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
      OBSIDIAN_HEADLESS_DIRECT_READS: "true", OBSIDIAN_HEADLESS_READ_PROVENANCE: "true",
      OBSIDIAN_HEADLESS_SEARCH: "true", OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
      OBSIDIAN_HEADLESS_OPERON_READS: "true", OBSIDIAN_HEADLESS_BASES_SELECTION: "true",
      // Tranche 14 registers revert with the note-replace planning adapter.
      OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: revert ? "note-create,note-replace" : "note-create",
      OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create",
      OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents,Human", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents",
      OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
      MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000",
      SMART_ENV_GENERATION_POINTER: pointer, SMART_ENV_QUERY_FINGERPRINT: fingerprint,
      SMART_ENV_DIR: publishedDirectory, SMART_SEARCH_MODE: "smartenv", SEMANTIC_SEARCH_PREWARM: "false",
      QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: model.model_key, ENABLE_QUERY_EMBEDDING: "true",
      OLLAMA_BASE_URL: "http://127.0.0.1:" + encoder.address().port,
      ...(revert && { OBSIDIAN_HEADLESS_MARKDOWN_REVERT: "true" }), ...extra } });
  const client = new Client({ name: "synthetic-p1", version: "1" });
  sessions.add(client);
  await client.connect(transport);
  return { client, pid: transport.pid };
}
async function close(server) {
  await server.client.close();
  sessions.delete(server.client);
}
async function call(server, name, args) {
  const reply = await server.client.callTool({ name, arguments: args });
  return { error: Boolean(reply.isError), body: JSON.parse(reply.content[0].text) };
}
async function ok(server, name, args) {
  const reply = await call(server, name, args);
  assert.ok(!reply.error, name + " " + JSON.stringify(reply.body));
  return reply.body;
}
async function check(id, run) {
  try { results.push({ id, status: "pass", reason: await run() }); }
  catch (error) {
    results.push({ id, status: "fail", reason: error.message });
    process.exitCode = 1;
  }
}
const create = "obsidian_note_create_";
const plan = (server, doc, idempotencyKey) => ok(server, create + "plan", { ...doc, idempotencyKey });
const apply = (server, row, idempotencyKey) => ok(server, create + "apply", { planRef: row.planRef, idempotencyKey });
const status = (server, row) => ok(server, create + "status", { planRef: row.planRef });
const disk = doc => readFile(path.join(vault, doc.path));
async function verified(row, doc) {
  assert.equal(row.path, doc.path);
  assert.equal(row.outcome, "committed");
  assert.equal(row.effectProof?.digest, sha(doc.content));
  assert.equal(row.effectProof?.kind, "headless-markdown-publication");
  assert.equal(row.postflight, "verified");
  assert.deepEqual(await disk(doc), Buffer.from(doc.content));
}
async function until(get, reason) {
  const end = Date.now() + 20000;
  do {
    const value = await get();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw Error(reason);
}
async function crash(point) {
  const doc = { path: "Agents/" + point + ".md", content: "Crash fixture " + point + "\n" };
  const id = "p1-crash-" + point;
  const marker = path.join(root, point);
  const holder = await start({ OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: point + ":" + marker });
  let pending;
  try {
    const row = await plan(holder, doc, id);
    assert.equal(row.expectedContentSha256, sha(doc.content));
    pending = apply(holder, row, id).catch(() => undefined);
    const worker = await until(async () => Number(await readFile(marker, "utf8").catch(() => "")), "worker pause timed out");
    process.kill(holder.pid, "SIGKILL");
    process.kill(worker, "SIGKILL");
    await pending;
    await until(() => [holder.pid, worker].every(pid => {
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }), "Owned server or worker still alive");
    await close(holder);
    const resumed = await start();
    try {
      const settled = await until(async () => {
        const result = await status(resumed, row);
        return result.phase === "terminal" && result;
      }, "status stayed non-terminal after restart");
      if (settled.outcome === "committed") {
        await verified(settled, doc);
      } else {
        assert.equal(settled.outcome, "failed");
        assert.equal(settled.refusal?.mutationMayHaveApplied, true);
        assert.equal(settled.effectProof, null);
      }
      if (point === "after_stage") await assert.rejects(disk(doc), { code: "ENOENT" });
      else assert.deepEqual(await disk(doc), Buffer.from(doc.content));
      return settled.outcome;
    } finally { await close(resumed); }
  } finally {
    await rm(marker, { force: true });
    await pending;
    if (sessions.has(holder.client)) await close(holder);
  }
}

try {
  await fixture();
  live = await start();
  await check(1, async () => {
    const row = await ok(live, "obsidian_read_note", { filePath: source.path, format: "json" });
    assert.equal(row.content.content, source.content);
    assert.equal(row.sha256, sha(source.content));
    assert.equal(row.provenance.source, "filesystem");
    return "Exact source bytes, SHA-256 and filesystem provenance";
  });
  await check(2, async () => {
    const lexical = await ok(live, "obsidian_global_search", { query: "Amberquartz" });
    assert.deepEqual(lexical.results.map(hit => hit.path.replace(/^\//u, "")), [source.path]);
    const ranked = await until(async () => {
      const reply = await call(live, "obsidian_global_search", { query, mode: "ranked" });
      return reply.body.hybridSearch?.semanticStatus === "slow" ? undefined : reply;
    }, "Hybrid generation or query encoder never became ready");
    if (ranked.error) {
      assert.equal(ranked.body.error.details?.reasonCode, "headless_search_ranked_unavailable");
      assert.equal(ranked.body.results, undefined);
      return "Lexical hit verified; ranked search explicitly refused (headless_search_ranked_unavailable)";
    }
    assert.equal(ranked.body.hybridSearch?.semanticStatus, "ready", "Lexical hit verified, ranked search did not report a ready hybrid generation");
    assert.equal(ranked.body.hybridSearch.generationId, generation);
    assert.equal(ranked.body.results[0]?.path, source.path);
    return "Lexical hit and semantic-only hit in hybrid results";
  });
  await check(3, async () => {
    const row = await ok(live, "smart_semantic_search", { query, top_k: 1 });
    assert.equal(row.vector_count, 2);
    assert.equal(row.results[0].path, source.path);
    assert.equal(row.results[0].score, 1);
    return "Published two-vector generation pinned via SMART_ENV_DIR, synthetic loopback query encoder";
  });
  await check(4, async () => {
    const row = await ok(live, "operon_list_tasks", { forceRefresh: true });
    assert.equal(row.source, "filesystem");
    assert.deepEqual(row.tasks.map(task => [task.operonId, task.path, task.description]), [["p1task1", source.path, "File sample"]]);
    return "Filesystem task ID, description and source note match";
  });
  await check(5, async () => {
    const reply = await call(live, "bases_query", { base_id: "Rows.base", view: "Empty", evaluate: true });
    assert.ok(reply.error, "Expected explicit refusal, received " + reply.body.source + " with " + reply.body.total + " rows");
    assert.match(reply.body.error.details?.reasonCode ?? "", /^(base_row_selection_requires_desktop|base_query_requires_obsidian|base_query_unsupported_local_input)$/u);
    assert.equal(reply.body.rows, undefined);
    return reply.body.error.details.reasonCode;
  });
  await check(6, async () => {
    originalPlan = await plan(live, created, "p1-create-new");
    assert.equal(originalPlan.expectedContentSha256, sha(created.content));
    assert.equal(originalPlan.beforeProof.kind, "observed-path-absence");
    await verified(await apply(live, originalPlan, "p1-create-new"), created);
    await verified(await status(live, originalPlan), created);
    return "Sealed, applied and committed; receipt digest and disk bytes match the independent fixture";
  });
  await check(7, async () => {
    const before = await readdir(path.join(vault, "Human"));
    const reply = await call(live, create + "plan", { ...forbidden, idempotencyKey: "p1-outside" });
    assert.ok(reply.error);
    assert.equal(reply.body.error.details?.reasonCode, "headless_markdown_publish_path_forbidden");
    assert.deepEqual(await readdir(path.join(vault, "Human")), before);
    assert.deepEqual(await disk(source), Buffer.from(source.content));
    await assert.rejects(disk(forbidden), { code: "ENOENT" });
    return "Explicit publication scope refusal; directory entries and human note bytes intact";
  });
  await check(8, async () => {
    const entry = await lstat(path.join(vault, other.path), { bigint: true });
    const reply = await call(live, create + "plan", { path: other.path, content: "Replacement\n", idempotencyKey: "p1-existing" });
    assert.ok(reply.error);
    assert.equal(reply.body.error.details?.reasonCode, "headless_create_target_exists");
    assert.equal((await lstat(path.join(vault, other.path), { bigint: true })).ino, entry.ino);
    assert.deepEqual(await disk(other), Buffer.from(other.content));
    return "Existing target refused; original inode and bytes intact";
  });
  await close(live);
  await check(9, async () => {
    const before = await crash("after_stage");
    const after = await crash("after_exchange");
    return "Real server/worker stops, before publication: " + before + ", after publication: " + after;
  });
  if (revert) await check(10, async () => {
    live = await start();
    const prefix = "obsidian_operation_revert_";
    const idempotencyKey = "p1-revert-created";
    const inverse = await ok(live, prefix + "plan", { path: created.path, operationRef: originalPlan.planRef, idempotencyKey });
    assert.equal(inverse.restores, "absence");
    const args = { planRef: inverse.planRef, idempotencyKey };
    assert.equal((await ok(live, prefix + "apply", args)).outcome, "committed");
    assert.equal((await ok(live, prefix + "status", { planRef: inverse.planRef })).outcome, "committed");
    await assert.rejects(disk(created), { code: "ENOENT" });
    assert.deepEqual(await disk(other), Buffer.from(other.content));
    return "Inverse committed; creation absent, existing note intact";
  });
} catch (error) {
  process.exitCode = 1;
  for (let id = 1; id <= (revert ? 10 : 9); id++) {
    if (!results.some(row => row.id === id)) results.push({ id, status: "not covered", reason: error.message });
  }
} finally {
  for (const client of sessions) await client.close();
  if (encoder.listening) await new Promise(resolve => encoder.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  for (const row of results) console.log(JSON.stringify(row));
}
