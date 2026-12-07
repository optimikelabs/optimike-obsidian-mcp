// Run 1: M0 Conventional Reference (HTTP BitNet bridge + UNMODIFIED repo producer + UNMODIFIED repo MCP server)
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "../repo/node_modules/@modelcontextprotocol/client/dist/index.mjs";
import { StdioClientTransport } from "../repo/node_modules/@modelcontextprotocol/client/dist/stdio.mjs";
import { createBitNetQueryEncoder } from "../repo/dist/adapters/embed/bitnet.js";
import { verifyExternalSemanticQueryEncoder } from "../repo/dist/services/externalSemanticQueryEncoder.js";
import { resolveExternalSemanticGeneration } from "../repo/dist/services/externalSemanticGeneration.js";
import { snapshotTree, diffTrees } from "./d8-snapshot.mjs";

const W = path.resolve(process.env.HOME, "neonsem-2026-12-07");
const R = path.join(W, "repo");
const vaultDir = path.join(W, "vault");
const indexDir = path.join(W, "m0-index");
const cacheDir = path.join(W, "m0-cache");
const queriesPath = path.join(W, "bench", "queries.json");
const { queries, f1Scenario } = JSON.parse(await readFile(queriesPath, "utf8"));

await rm(indexDir, { recursive: true, force: true });
await rm(cacheDir, { recursive: true, force: true });
await mkdir(indexDir, { recursive: true });
await mkdir(cacheDir, { recursive: true });

function procMem(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/status`, "utf8");
    const get = (k) => Number((s.match(new RegExp(`^${k}:\\s+(\\d+)`, "m")) || [])[1] || 0);
    return { pid, vmHwmMiB: +(get("VmHWM") / 1024).toFixed(1), vmRssMiB: +(get("VmRSS") / 1024).toFixed(1) };
  } catch {
    return { pid, exited: true };
  }
}

function runExec(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = execFile(cmd, args, {
      cwd: R,
      env: { ...process.env, ...env },
      maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr, elapsedMs: +(performance.now() - t0).toFixed(1), pid: child.pid });
    });
  });
}

async function startBridge(modelId, portFile, advertisedModel = modelId) {
  await rm(portFile, { force: true });
  const child = spawn(process.execPath, [path.join(W, "bench/m0-bitnet-bridge.mjs"), modelId, portFile, advertisedModel], {
    env: { ...process.env, HF_HOME: path.join(W, "hf-cache"), NODE_PATH: path.join(W, "node_modules") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const info = JSON.parse(await readFile(portFile, "utf8"));
      return { child, info };
    } catch {
      if (child.exitCode !== null) throw new Error(`Bridge exited ${child.exitCode}: ${stderr}`);
      await delay(100);
    }
  }
  child.kill("SIGTERM");
  throw new Error(`Bridge startup timeout: ${stderr}`);
}

async function stopProc(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  for (let i = 0; i < 30 && child.exitCode === null; i++) await delay(100);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function startMcpServer({ endpoint, fingerprint, maxAgeSeconds = "86400", extraEnv = {} }) {
  const client = new Client({ name: "neonsem-m0-client", version: "0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(R, "dist/index.js")],
    cwd: R,
    env: {
      ...process.env,
      OBSIDIAN_RUNTIME_MODE: "headless-readonly",
      OBSIDIAN_VAULT: vaultDir,
      OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "",
      OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(cacheDir, "shared-cache.sqlite"),
      OBSIDIAN_ENABLE_CACHE: "true",
      OBSIDIAN_HEADLESS_DIRECT_READS: "true",
      OBSIDIAN_HEADLESS_READ_PROVENANCE: "true",
      OBSIDIAN_HEADLESS_SEARCH: "true",
      OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
      SMART_ENV_GENERATION_POINTER: path.join(indexDir, "CURRENT"),
      SMART_ENV_QUERY_FINGERPRINT: fingerprint,
      SMART_ENV_GENERATION_MAX_AGE_SECONDS: String(maxAgeSeconds),
      OLLAMA_BASE_URL: endpoint,
      QUERY_EMBEDDER: "auto",
      MCP_WRITE_MODE: "readonly",
      SEMANTIC_SEARCH_PREWARM: "false",
      MCP_TRANSPORT_TYPE: "stdio",
      MCP_TOOL_PROFILE: "full",
      MCP_LOG_LEVEL: "error",
      ...extraEnv,
    },
  });
  await client.connect(transport);
  await delay(800);
  return { client, transport, pid: transport.pid };
}

function parseToolJson(res) {
  const text = (res.content || []).map((c) => c.text || "").join("\n");
  try { return { isError: !!res.isError, json: JSON.parse(text) }; }
  catch { return { isError: !!res.isError, raw: text }; }
}

const report = { startedAt: new Date().toISOString(), mechanism: "M0", steps: {} };
let bridge, mutantBridge, producerSvc, mcp;

try {
  // 1. Start M0 ONNX BitNet bridge
  const tBridge0 = performance.now();
  bridge = await startBridge("Xenova/multilingual-e5-small", path.join(W, "m0-bridge.json"));
  const bridgeStartMs = +(performance.now() - tBridge0).toFixed(1);
  const { endpoint, health } = bridge.info;
  report.steps.bridgeStartup = { bridgeStartMs, pid: bridge.child.pid, endpoint, health, mem: procMem(bridge.child.pid) };

  // 2. Bootstrap 300 notes using UNMODIFIED scripts/semantic-index-producer.mjs
  const prodArgs = [
    path.join(R, "scripts/semantic-index-producer.mjs"),
    "--enable",
    "--vault", vaultDir,
    "--index", indexDir,
    "--endpoint", endpoint,
    "--model", health.model,
    "--revision", "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    "--model-sha256", health.model_sha256,
    "--min-note-chars", "300",
    "--min-block-chars", "300",
  ];
  const bootstrapRes = await runExec(process.execPath, prodArgs, { OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "" });
  if (bootstrapRes.error) throw new Error(`M0 producer bootstrap failed: ${bootstrapRes.stderr}`);
  const bootstrapReceipt = JSON.parse(bootstrapRes.stdout.trim());
  const currentId = (await readFile(path.join(indexDir, "CURRENT"), "utf8")).trim();
  const genManifest = JSON.parse(await readFile(path.join(indexDir, "generations", currentId, "generation.json"), "utf8"));
  const bridgeMetricsAfterBootstrap = await (await fetch(`${endpoint}/__metrics`)).json();

  report.steps.bootstrap300 = {
    elapsedMs: bootstrapRes.elapsedMs,
    receipt: bootstrapReceipt,
    fingerprint: genManifest.fingerprint,
    declaredIdentityInManifest: {
      provider_key: genManifest.model.provider_key,
      tokenizer: genManifest.identity.tokenizer,
      pooling: genManifest.identity.pooling,
      queryPrefix: genManifest.identity.queryPrefix,
    },
    bridgeMetrics: bridgeMetricsAfterBootstrap,
  };

  // 3. Start UNMODIFIED MCP server (`dist/index.js`, headless-readonly, hybrid enabled)
  mcp = await startMcpServer({ endpoint, fingerprint: genManifest.fingerprint });

  // 3a. Verify smart_semantic_search without SMART_ENV_DIR -> typed SERVICE_UNAVAILABLE (fixed since Dec 6!)
  const semToolNoStore = parseToolJson(await mcp.client.callTool({
    name: "smart_semantic_search",
    arguments: { query: "test architecture" },
  }));
  report.steps.smartSemanticSearchWithoutSmartEnvDir = semToolNoStore;

  // 3b. Warmup + 12 benchmark queries via obsidian_global_search(mode="ranked") + D8 snapshot!
  const vaultSnapBefore = await snapshotTree(vaultDir);
  const indexSnapBefore = await snapshotTree(indexDir);

  const warmup = parseToolJson(await mcp.client.callTool({
    name: "obsidian_global_search",
    arguments: { query: "architecture stockage", mode: "ranked", pageSize: 5, freshRead: true },
  }));
  // Wait briefly if first call returned slow while worker loaded generation
  if (warmup.json?.hybridSearch?.semanticStatus === "slow") await delay(1500);

  const queryResults = [];
  for (const q of queries) {
    const tq = performance.now();
    const res = parseToolJson(await mcp.client.callTool({
      name: "obsidian_global_search",
      arguments: { query: q.query, mode: "ranked", pageSize: 5, freshRead: true },
    }));
    const ms = +(performance.now() - tq).toFixed(1);
    const paths = (res.json?.results || []).map((r) => r.path);
    const rank = paths.indexOf(q.expected) + 1; // 0 if not in top 5
    queryResults.push({
      id: q.id, kind: q.kind, lang: q.lang, expected: q.expected,
      rankTop5: rank, top3: paths.slice(0, 3), ms,
      hybridSearch: res.json?.hybridSearch,
    });
  }

  const vaultDiffsD8 = diffTrees(vaultSnapBefore, await snapshotTree(vaultDir));
  const indexDiffsD8 = diffTrees(indexSnapBefore, await snapshotTree(indexDir));
  report.steps.benchmark12 = {
    warmupHybridSearch: warmup.json?.hybridSearch,
    recallAt5ByKind: {
      lexical: queryResults.filter(r => r.kind === "lexical" && r.rankTop5 > 0).length + "/4",
      semantic: queryResults.filter(r => r.kind === "semantic" && r.rankTop5 > 0).length + "/4",
      crosslingual: queryResults.filter(r => r.kind === "crosslingual" && r.rankTop5 > 0).length + "/4",
      total: queryResults.filter(r => r.rankTop5 > 0).length + "/12",
    },
    mcpServerMem: procMem(mcp.pid),
    bridgeMem: procMem(bridge.child.pid),
    d8ZeroWrites: { vaultDiffs: vaultDiffsD8.length, indexDiffs: indexDiffsD8.length },
    details: queryResults,
  };

  // 4. F1 (Freshness): Start UNMODIFIED producer in service mode (--poll-ms 2000 --debounce-ms 500)
  producerSvc = spawn(process.execPath, [
    path.join(R, "scripts/semantic-index-producer.mjs"),
    "service", "--enable",
    "--vault", vaultDir, "--index", indexDir,
    "--endpoint", endpoint, "--model", health.model,
    "--revision", "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    "--model-sha256", health.model_sha256,
    "--min-note-chars", "300", "--min-block-chars", "300",
    "--poll-ms", "2000", "--debounce-ms", "500",
  ], {
    env: { ...process.env, OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let prodStderr = "";
  producerSvc.stderr.on("data", d => { prodStderr += d.toString(); });
  // Wait for SERVICE.json to appear
  for (let i = 0; i < 50; i++) {
    try { await readFile(path.join(indexDir, "SERVICE.json"), "utf8"); break; }
    catch { await delay(100); }
  }
  const prodMemBeforeF1 = procMem(producerSvc.pid);

  // Separate OS writer modifies f1Target!
  const writeOut = await runExec(process.execPath, [path.join(W, "bench/writer.mjs"), "single", vaultDir, queriesPath]);
  const writeInfo = JSON.parse(writeOut.stdout.trim());

  // Immediately query BEFORE producer publishes (prove no silent stale!)
  const immediateBeforeUpdate = parseToolJson(await mcp.client.callTool({
    name: "obsidian_global_search",
    arguments: { query: f1Scenario.newSemanticQuery, mode: "ranked", pageSize: 5, freshRead: true },
  }));

  // Poll until updated generation reflects the new content semantically
  let foundAtMs = null;
  let f1FinalResponse = null;
  let polls = 0;
  const f1Deadline = Date.now() + 30_000;
  while (Date.now() < f1Deadline) {
    polls++;
    const res = parseToolJson(await mcp.client.callTool({
      name: "obsidian_global_search",
      arguments: { query: f1Scenario.newSemanticQuery, mode: "ranked", pageSize: 5, freshRead: true },
    }));
    const paths = (res.json?.results || []).map(r => r.path);
    const hs = res.json?.hybridSearch;
    if (hs?.mode === "hybrid" && hs?.semanticStatus === "ready" && hs?.generationId !== currentId && paths.includes(f1Scenario.targetPath)) {
      foundAtMs = Date.now() - writeInfo.tAfter;
      f1FinalResponse = { rank: paths.indexOf(f1Scenario.targetPath) + 1, top3: paths.slice(0, 3), hybridSearch: hs };
      break;
    }
    await delay(200);
  }
  const prodMemAfterF1 = procMem(producerSvc.pid);
  const newCurrentId = (await readFile(path.join(indexDir, "CURRENT"), "utf8")).trim();
  const newGenManifest = JSON.parse(await readFile(path.join(indexDir, "generations", newCurrentId, "generation.json"), "utf8"));

  report.steps.f1Freshness = {
    writer: writeInfo,
    immediateQueryBeforeProducerPublish: {
      top3: (immediateBeforeUpdate.json?.results || []).slice(0, 3).map(r => r.path),
      hybridSearch: immediateBeforeUpdate.json?.hybridSearch,
    },
    timeToFreshSemanticMs: foundAtMs,
    polls,
    f1FinalResponse,
    oldGenerationId: currentId,
    newGenerationId: newCurrentId,
    incrementalStats: newGenManifest.stats,
    producerMemBefore: prodMemBeforeF1,
    producerMemAfter: prodMemAfterF1,
    producerStderr: prodStderr.trim() || null,
  };

  // 5. F2 (Negative): Stop producer service by PID, modify a note via writer, query immediately!
  await stopProc(producerSvc);
  producerSvc = null;
  const f2WriteOut = await runExec(process.execPath, [path.join(W, "bench/writer.mjs"), "bulk", vaultDir, queriesPath, "1"]);
  const f2WriteInfo = JSON.parse(f2WriteOut.stdout.trim());
  const f2QueryAfterStop = parseToolJson(await mcp.client.callTool({
    name: "obsidian_global_search",
    arguments: { query: "compactage WAL SQLite checkpoint TRUNCATE", mode: "ranked", pageSize: 5, freshRead: true },
  }));
  const f2ServiceJson = JSON.parse(await readFile(path.join(indexDir, "SERVICE.json"), "utf8"));

  // Also test F2b: generation expired (SMART_ENV_GENERATION_MAX_AGE_SECONDS=1 after 2s sleep)
  await mcp.client.close();
  mcp = null;
  await delay(1500);
  const mcpExpired = await startMcpServer({ endpoint, fingerprint: genManifest.fingerprint, maxAgeSeconds: "1" });
  const f2ExpiredQuery1 = parseToolJson(await mcpExpired.client.callTool({
    name: "obsidian_global_search",
    arguments: { query: "compactage WAL SQLite", mode: "ranked", pageSize: 5, freshRead: true },
  }));
  await delay(500);
  const f2ExpiredQuery2 = parseToolJson(await mcpExpired.client.callTool({
    name: "obsidian_global_search",
    arguments: { query: "compactage WAL SQLite", mode: "ranked", pageSize: 5, freshRead: true },
  }));
  await mcpExpired.client.close();

  report.steps.f2Negative = {
    producerStoppedWrite: f2WriteInfo,
    serviceJsonOnStop: f2ServiceJson,
    queryWithStoppedProducerAndStaleNote: {
      top3: (f2QueryAfterStop.json?.results || []).slice(0, 3).map(r => r.path),
      hybridSearch: f2QueryAfterStop.json?.hybridSearch,
    },
    queryWithExpiredMaxAge1s: {
      first: f2ExpiredQuery1.json?.hybridSearch,
      second: f2ExpiredQuery2.json?.hybridSearch,
    },
  };

  // 6. F3 (Compatibility): Mutant bridge with TaylorAI/bge-micro-v2 (q8, SAME 384 dims) forging same model name!
  mutantBridge = await startBridge("TaylorAI/bge-micro-v2", path.join(W, "m0-mutant-bridge.json"), health.model);
  const mutantEndpoint = mutantBridge.info.endpoint;

  // 6a. Strict contract: verifyExternalSemanticQueryEncoder + createBitNetQueryEncoder -> MUST REFUSE!
  process.env.OBSIDIAN_VAULT = vaultDir;
  process.env.SMART_ENV_GENERATION_POINTER = path.join(indexDir, "CURRENT");
  process.env.SMART_ENV_QUERY_FINGERPRINT = genManifest.fingerprint;
  process.env.SMART_ENV_GENERATION_MAX_AGE_SECONDS = "86400";
  const resolvedGen = await resolveExternalSemanticGeneration();
  let f3BitNetContract = null;
  try {
    const bitnetEnc = createBitNetQueryEncoder(mutantEndpoint, health.model, { revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78" });
    await verifyExternalSemanticQueryEncoder(resolvedGen.manifest.encoderProfile, bitnetEnc);
    f3BitNetContract = { refused: false };
  } catch (err) {
    f3BitNetContract = { refused: true, name: err.name, reasonCode: err.reasonCode, retryable: err.retryable, message: err.message };
  }

  // 6b. Test what UNMODIFIED headlessHybridSearchWorker.ts does when pointed at the forged mutant bridge!
  const mcpMutant = await startMcpServer({ endpoint: mutantEndpoint, fingerprint: genManifest.fingerprint });
  const mutWarm = parseToolJson(await mcpMutant.client.callTool({
    name: "obsidian_global_search",
    arguments: { query: "problème thermique nocturne batterie pendant sauvegardes serveur", mode: "ranked", pageSize: 5, freshRead: true },
  }));
  await delay(1000);
  const mutQuery = parseToolJson(await mcpMutant.client.callTool({
    name: "obsidian_global_search",
    arguments: { query: "problème thermique nocturne batterie pendant sauvegardes serveur", mode: "ranked", pageSize: 5, freshRead: true },
  }));
  await mcpMutant.client.close();

  report.steps.f3Compatibility = {
    mutantBridgeHealth: mutantBridge.info.health,
    strictBitNetContractResult: f3BitNetContract,
    unmodifiedHybridWorkerWithForgedSameNameMutant: {
      warmup: mutWarm.json?.hybridSearch,
      second: mutQuery.json?.hybridSearch,
      top3: (mutQuery.json?.results || []).slice(0, 3).map(r => r.path),
      note: "Exposes whether unmodified headlessHybridSearchWorker.ts (which calls ollama.ts /api/embed instead of verifyExternalSemanticQueryEncoder) catches a same-name/same-dim weight mismatch!",
    },
  };

  report.bridgeFinalMem = procMem(bridge.child.pid);
  report.finishedAt = new Date().toISOString();
  await writeFile(path.join(W, "results/m0-results.json"), JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({
    ok: true,
    bootstrap300Ms: report.steps.bootstrap300.elapsedMs,
    recallAt5: report.steps.benchmark12.recallAt5ByKind,
    d8: report.steps.benchmark12.d8ZeroWrites,
    f1Ms: report.steps.f1Freshness.timeToFreshSemanticMs,
    f1ImmediateStatus: report.steps.f1Freshness.immediateQueryBeforeProducerPublish.hybridSearch,
    f2StaleStatus: report.steps.f2Negative.queryWithStoppedProducerAndStaleNote.hybridSearch,
    f2ExpiredStatus: report.steps.f2Negative.queryWithExpiredMaxAge1s.second,
    f3StrictRefusal: report.steps.f3Compatibility.strictBitNetContractResult,
    f3UnmodifiedHybrid: report.steps.f3Compatibility.unmodifiedHybridWorkerWithForgedSameNameMutant.second,
    mems: {
      bridge: report.bridgeFinalMem,
      producer: report.steps.f1Freshness.producerMemAfter,
      mcpServer: report.steps.benchmark12.mcpServerMem,
    },
  }, null, 2));
} finally {
  if (mcp) await mcp.client.close().catch(() => {});
  await stopProc(producerSvc);
  await stopProc(mutantBridge?.child);
  await stopProc(bridge?.child);
}
