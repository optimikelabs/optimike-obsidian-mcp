// Run 2: M1 (no-bridge in-process ONNX, oneshot & service), M2 (M1 + bounded ephemeral live delta), M3 (lexical BM25F + ONNX rerank)
// Includes F1 (separate OS writer), F2 (stopped indexer / budget exceeded / expired / missing), F3 (same-dim mutant + prefix mutant + canary), and D8 zero-write proofs!
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import { createOnnxEncoder, readProcMem } from "./onnx-encoder.mjs";
import { runSearch } from "./m1-m2-search-engine.mjs";
import { runLexicalRerank } from "./m3-lexical-rerank.mjs";
import { snapshotTree, diffTrees } from "./d8-snapshot.mjs";

const W = path.resolve(process.env.HOME, "neonsem-2026-12-07");
const vaultDir = path.join(W, "vault");
const indexDir = path.join(W, "m1-index");
const queriesPath = path.join(W, "bench", "queries.json");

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
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = execFile(cmd, args, {
      env: { ...process.env, HF_HOME: path.join(W, "hf-cache"), NODE_PATH: path.join(W, "node_modules"), ...env },
      maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr, elapsedMs: +(performance.now() - t0).toFixed(1), pid: child.pid });
    });
  });
}

async function stopProc(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  for (let i = 0; i < 30 && child.exitCode === null; i++) await delay(100);
  if (child.exitCode === null) child.kill("SIGKILL");
}

// Reset synthetic vault cleanly before Run 2
const regen = await runExec(process.execPath, [path.join(W, "bench/generate-vault.mjs"), vaultDir]);
if (regen.error) throw new Error("Regen vault failed: " + regen.stderr);
const { queries, f1Scenario } = JSON.parse(await readFile(queriesPath, "utf8"));

await rm(indexDir, { recursive: true, force: true });
await mkdir(indexDir, { recursive: true });

const report = { startedAt: new Date().toISOString(), steps: {} };
let m1Service;

try {
  // ===== 1. M1-oneshot Bootstrap (300 notes, NO HTTP bridge!) =====
  const boot = await runExec(process.execPath, [
    path.join(W, "bench/m1-producer.mjs"),
    "--vault", vaultDir, "--index", indexDir,
    "--model", "Xenova/multilingual-e5-small",
    "--min-note-chars", "300", "--min-block-chars", "300",
  ]);
  if (boot.error) throw new Error("M1 bootstrap failed: " + boot.stderr);
  const bootReceipt = JSON.parse(boot.stdout.trim());
  report.steps.m1Bootstrap300 = { wallElapsedMs: boot.elapsedMs, receipt: bootReceipt };

  // Load server-side in-process ONNX encoder (same shared profile!)
  const tEnc0 = performance.now();
  const encoder = await createOnnxEncoder({ modelId: "Xenova/multilingual-e5-small", cacheDir: path.join(W, "hf-cache"), offline: true });
  const serverModelLoadMs = +(performance.now() - tEnc0).toFixed(1);
  report.steps.serverEncoderStartup = { serverModelLoadMs, profile: encoder.profile, mem: readProcMem() };

  // ===== 2. Benchmark 12 queries on M1 (pure semantic + hybrid) AND M3 (lexical -> ONNX rerank) =====
  const vaultSnap0 = await snapshotTree(vaultDir);
  const indexSnap0 = await snapshotTree(indexDir);

  const m1SemRes = [];
  const m1HybRes = [];
  const m3Res = [];
  for (const q of queries) {
    const rSem = await runSearch({ indexDir, vaultDir, encoder, query: q.query, topK: 5, mode: "semantic", deltaBudget: 0, verifyCanary: q.id === "L1" });
    const rHyb = await runSearch({ indexDir, vaultDir, encoder, query: q.query, topK: 5, mode: "hybrid", deltaBudget: 0 });
    const rM3 = await runLexicalRerank({ vaultDir, encoder, query: q.query, candidateK: 30, topK: 5 });

    const rankOf = (r) => (r.results || []).map(x => x.path).indexOf(q.expected) + 1;
    m1SemRes.push({ id: q.id, kind: q.kind, lang: q.lang, rankTop5: rankOf(rSem), top3: (rSem.results || []).slice(0, 3).map(x => x.path), ms: rSem.timingsMs.total, freshness: rSem.freshness, compatibilityBasis: rSem.compatibilityBasis, canaryCosine: rSem.canaryCosine });
    m1HybRes.push({ id: q.id, kind: q.kind, lang: q.lang, rankTop5: rankOf(rHyb), top3: (rHyb.results || []).slice(0, 3).map(x => x.path), ms: rHyb.timingsMs.total, freshness: rHyb.freshness });
    m3Res.push({ id: q.id, kind: q.kind, lang: q.lang, rankTop5: rankOf(rM3), top3: (rM3.results || []).slice(0, 3).map(x => x.path), lexicalTotal: rM3.lexicalTotal, candidatesReranked: rM3.candidatesReranked, ms: rM3.timingsMs.total });
  }
  const d8BenchVault = diffTrees(vaultSnap0, await snapshotTree(vaultDir));
  const d8BenchIndex = diffTrees(indexSnap0, await snapshotTree(indexDir));

  const summarizeRecall = (arr) => ({
    lexical: arr.filter(r => r.kind === "lexical" && r.rankTop5 > 0).length + "/4",
    semantic: arr.filter(r => r.kind === "semantic" && r.rankTop5 > 0).length + "/4",
    crosslingual: arr.filter(r => r.kind === "crosslingual" && r.rankTop5 > 0).length + "/4",
    total: arr.filter(r => r.rankTop5 > 0).length + "/12",
    avgMs: +(arr.reduce((s, r) => s + r.ms, 0) / arr.length).toFixed(1),
  });

  report.steps.benchmark12 = {
    m1Semantic: { summary: summarizeRecall(m1SemRes), details: m1SemRes },
    m1Hybrid: { summary: summarizeRecall(m1HybRes), details: m1HybRes },
    m3LexicalRerank: { summary: summarizeRecall(m3Res), details: m3Res },
    d8ZeroWrites: { vaultDiffs: d8BenchVault.length, indexDiffs: d8BenchIndex.length },
    serverMemAfterBench: readProcMem(),
  };

  // ===== 3. F1 (Freshness) comparing M2 (immediate!), M3 (immediate!), M1-oneshot, and M1-service =====
  // Separate OS writer modifies f1Target while NO producer is running yet!
  const f1Write = JSON.parse((await runExec(process.execPath, [path.join(W, "bench/writer.mjs"), "single", vaultDir, queriesPath])).stdout.trim());

  // 3a. Snapshot before M2 queries to PROVE D8 (zero disk writes even when M2 re-encodes modified note in memory!)
  const vaultSnapBeforeM2 = await snapshotTree(vaultDir);
  const indexSnapBeforeM2 = await snapshotTree(indexDir);

  // Query M1 (deltaBudget=0) immediately -> MUST NOT serve stale vector as fresh; reports stale_partial!
  const m1BeforeProd = await runSearch({ indexDir, vaultDir, encoder, query: f1Scenario.newSemanticQuery, topK: 5, mode: "semantic", deltaBudget: 0 });
  const m1OldQueryBeforeProd = await runSearch({ indexDir, vaultDir, encoder, query: f1Scenario.oldQuery, topK: 5, mode: "semantic", deltaBudget: 0 });

  // Query M2 (deltaBudget=10) immediately -> MUST find NEW content semantically in T < 0.3s, ZERO writes!
  const m2SemF1 = await runSearch({ indexDir, vaultDir, encoder, query: f1Scenario.newSemanticQuery, topK: 5, mode: "semantic", deltaBudget: 10 });
  const m2TMs = Date.now() - f1Write.tAfter;
  const m2CrossF1 = await runSearch({ indexDir, vaultDir, encoder, query: f1Scenario.newCrossLingualQuery, topK: 5, mode: "semantic", deltaBudget: 10 });
  const m2OldQueryF1 = await runSearch({ indexDir, vaultDir, encoder, query: f1Scenario.oldQuery, topK: 5, mode: "semantic", deltaBudget: 10 });

  const d8M2Vault = diffTrees(vaultSnapBeforeM2, await snapshotTree(vaultDir));
  const d8M2Index = diffTrees(indexSnapBeforeM2, await snapshotTree(indexDir));

  // Query M3 (lexical -> rerank) on BOTH lexical and pure-semantic F1 queries!
  const m3LexF1 = await runLexicalRerank({ vaultDir, encoder, query: f1Scenario.newLexicalQuery, candidateK: 30, topK: 5 });
  const m3SemF1 = await runLexicalRerank({ vaultDir, encoder, query: f1Scenario.newSemanticQuery, candidateK: 30, topK: 5 });
  const m3CrossF1 = await runLexicalRerank({ vaultDir, encoder, query: f1Scenario.newCrossLingualQuery, candidateK: 30, topK: 5 });

  // 3b. Measure M1-oneshot incremental rebuild time for 1 modified note (spawn -> load -> reuse 299 + encode 1 -> swap CURRENT -> exit!)
  const incOneshot = await runExec(process.execPath, [
    path.join(W, "bench/m1-producer.mjs"),
    "--vault", vaultDir, "--index", indexDir,
    "--model", "Xenova/multilingual-e5-small",
    "--min-note-chars", "300", "--min-block-chars", "300",
  ]);
  if (incOneshot.error) throw new Error("M1 incremental oneshot failed: " + incOneshot.stderr);
  const incOneshotReceipt = JSON.parse(incOneshot.stdout.trim());

  const m1AfterOneshot = await runSearch({ indexDir, vaultDir, encoder, query: f1Scenario.newSemanticQuery, topK: 5, mode: "semantic", deltaBudget: 0 });

  // 3c. Measure M1-service incremental rebuild time (--poll-ms 2000 --debounce-ms 500)
  m1Service = spawn(process.execPath, [
    path.join(W, "bench/m1-producer.mjs"),
    "service", "--vault", vaultDir, "--index", indexDir,
    "--model", "Xenova/multilingual-e5-small",
    "--poll-ms", "2000", "--debounce-ms", "500",
    "--min-note-chars", "300", "--min-block-chars", "300",
  ], {
    env: { ...process.env, HF_HOME: path.join(W, "hf-cache"), NODE_PATH: path.join(W, "node_modules") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let svcStdout = "";
  m1Service.stdout.on("data", (d) => { svcStdout += d.toString(); });
  for (let i = 0; i < 60; i++) {
    try { await readFile(path.join(indexDir, "SERVICE.json"), "utf8"); break; }
    catch { await delay(100); }
  }
  const genBeforeSvcEdit = (await readFile(path.join(indexDir, "CURRENT"), "utf8")).trim();
  const svcMemBefore = procMem(m1Service.pid);

  // Separate writer modifies 1 note while M1-service is running
  const svcWrite = JSON.parse((await runExec(process.execPath, [path.join(W, "bench/writer.mjs"), "bulk", vaultDir, queriesPath, "1"])).stdout.trim());
  let svcPublishedMs = null;
  let svcPublishEvent = null;
  const svcDeadline = Date.now() + 20_000;
  while (Date.now() < svcDeadline) {
    const cur = (await readFile(path.join(indexDir, "CURRENT"), "utf8")).trim();
    if (cur !== genBeforeSvcEdit) {
      svcPublishedMs = Date.now() - svcWrite.tAfter;
      const lines = svcStdout.trim().split("\n").map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      svcPublishEvent = lines.find(l => l.event === "published" && l.generation === cur) || { generation: cur };
      break;
    }
    await delay(100);
  }
  const svcMemAfter = procMem(m1Service.pid);

  report.steps.f1Freshness = {
    writer: f1Write,
    m1ImmediateBeforeProducer: {
      freshness: m1BeforeProd.freshness,
      delta: m1BeforeProd.delta,
      warning: m1BeforeProd.warning,
      top3: m1BeforeProd.results.slice(0, 3).map(r => r.path),
      oldQueryExcludedModifiedNote: !m1OldQueryBeforeProd.results.some(r => r.path === f1Scenario.targetPath),
    },
    m2ImmediateLiveDelta: {
      wallTimeFromWriteMs: m2TMs,
      queryTotalMs: m2SemF1.timingsMs.total,
      deltaEncodeMs: m2SemF1.timingsMs.deltaEncode,
      freshness: m2SemF1.freshness,
      indexerHealth: m2SemF1.indexerHealth,
      delta: m2SemF1.delta,
      semanticTargetRank: m2SemF1.results.map(r => r.path).indexOf(f1Scenario.targetPath) + 1,
      crossLingualTargetRank: m2CrossF1.results.map(r => r.path).indexOf(f1Scenario.targetPath) + 1,
      oldQueryTargetGoneFromTop3: !m2OldQueryF1.results.slice(0, 3).some(r => r.path === f1Scenario.targetPath),
      top3Semantic: m2SemF1.results.slice(0, 3),
      d8ZeroWritesDuringDelta: { vaultDiffs: d8M2Vault.length, indexDiffs: d8M2Index.length },
    },
    m3ImmediateLexicalRerank: {
      lexicalQueryRank: m3LexF1.results.map(r => r.path).indexOf(f1Scenario.targetPath) + 1,
      lexicalQueryMs: m3LexF1.timingsMs.total,
      semanticQueryRank: m3SemF1.results.map(r => r.path).indexOf(f1Scenario.targetPath) + 1,
      semanticQueryLexicalTotal: m3SemF1.lexicalTotal,
      crossLingualQueryRank: m3CrossF1.results.map(r => r.path).indexOf(f1Scenario.targetPath) + 1,
      crossLingualLexicalTotal: m3CrossF1.lexicalTotal,
    },
    m1IncrementalOneshot: {
      wallElapsedMs: incOneshot.elapsedMs,
      receipt: incOneshotReceipt,
      afterOneshotFreshness: m1AfterOneshot.freshness,
      afterOneshotRank: m1AfterOneshot.results.map(r => r.path).indexOf(f1Scenario.targetPath) + 1,
    },
    m1ServiceIncremental: {
      timeToNewGenerationMs: svcPublishedMs,
      publishEvent: svcPublishEvent,
      memBefore: svcMemBefore,
      memAfter: svcMemAfter,
    },
  };

  // ===== 4. F2 (Negative): Stop producer service by PID, modify 15 notes (> deltaBudget=10) + expired + missing =====
  await stopProc(m1Service);
  m1Service = null;
  // Wait 200ms so SERVICE.json validUntil (written as observedAt + 0 on SIGTERM!) is definitely in the past
  await delay(200);

  // 4a. Stopped indexer with 0 edits + strict requireLiveIndexer=true -> explicit refusal
  const f2StoppedStrict = await runSearch({ indexDir, vaultDir, encoder, query: "WAL SQLite", deltaBudget: 10, requireLiveIndexer: true });

  // 4b. Stopped indexer + separate writer modifies 15 notes (> M2 deltaBudget=10!)
  const f2BulkWrite = JSON.parse((await runExec(process.execPath, [path.join(W, "bench/writer.mjs"), "bulk", vaultDir, queriesPath, "15"])).stdout.trim());
  const f2BudgetExceeded = await runSearch({ indexDir, vaultDir, encoder, query: "WAL SQLite", deltaBudget: 10, mode: "semantic" });

  // 4c. Expired generation (maxAgeSeconds=0.1)
  await delay(200);
  const f2Expired = await runSearch({ indexDir, vaultDir, encoder, query: "WAL SQLite", deltaBudget: 10, maxAgeSeconds: 0.1 });

  // 4d. Missing index (empty dir)
  const emptyDir = path.join(W, "m1-empty-index");
  await mkdir(emptyDir, { recursive: true });
  const f2Missing = await runSearch({ indexDir: emptyDir, vaultDir, encoder, query: "WAL SQLite", deltaBudget: 10 });
  await rm(emptyDir, { recursive: true, force: true });

  report.steps.f2Negative = {
    stoppedStrictRefusal: f2StoppedStrict,
    bulkWrite15: f2BulkWrite,
    budgetExceeded15vs10: {
      freshness: f2BudgetExceeded.freshness,
      indexerHealth: f2BudgetExceeded.indexerHealth,
      delta: f2BudgetExceeded.delta,
      warning: f2BudgetExceeded.warning,
    },
    expiredGenerationRefusal: f2Expired,
    missingIndexRefusal: f2Missing,
  };

  // ===== 5. F3 (Compatibility): 3 mutants! =====
  // 5a. Different model with SAME 384 dims: TaylorAI/bge-micro-v2 (q8, 384 dims)
  const mutantBge = await createOnnxEncoder({ modelId: "TaylorAI/bge-micro-v2", cacheDir: path.join(W, "hf-cache"), offline: true });
  const f3DifferentModelSameDim = await runSearch({ indexDir, vaultDir, encoder: mutantBge, query: "WAL SQLite", deltaBudget: 10 });

  // 5b. SAME model (Xenova/multilingual-e5-small) but mutated queryPrefix ("") or mutated weightsSha256!
  const mutantWrongPrefix = {
    ...encoder,
    profile: { ...encoder.profile, queryPrefix: "" },
  };
  const f3SameModelWrongPrefix = await runSearch({ indexDir, vaultDir, encoder: mutantWrongPrefix, query: "WAL SQLite", deltaBudget: 10 });

  // 5c. Forged metadata claiming exact same profileSha256, but actually calling BGE vectors -> caught by CANARY witness!
  const forgedEncoder = {
    profile: encoder.profile, // lies and copies exact profile!
    encodeDocument: (t) => mutantBge.encodeDocument(t),
    encodeQuery: (t) => mutantBge.encodeQuery(t),
  };
  const f3ForgedMetadataCaughtByCanary = await runSearch({ indexDir, vaultDir, encoder: forgedEncoder, query: "WAL SQLite", deltaBudget: 10, verifyCanary: true });

  report.steps.f3Compatibility = {
    mutantDifferentModelSame384Dims: f3DifferentModelSameDim,
    mutantSameModelWrongPrefix: f3SameModelWrongPrefix,
    mutantForgedProfileCaughtByCanary: f3ForgedMetadataCaughtByCanary,
  };

  report.finalProcessMem = readProcMem();
  report.finishedAt = new Date().toISOString();
  await writeFile(path.join(W, "results/m1-m2-m3-results.json"), JSON.stringify(report, null, 2), "utf8");

  console.log(JSON.stringify({
    ok: true,
    m1Bootstrap300Ms: report.steps.m1Bootstrap300.receipt.buildMs,
    m1BootstrapTotalWallMs: report.steps.m1Bootstrap300.wallElapsedMs,
    m1BootstrapMem: report.steps.m1Bootstrap300.receipt.mem,
    recallAt5: {
      m1Semantic: report.steps.benchmark12.m1Semantic.summary,
      m1Hybrid: report.steps.benchmark12.m1Hybrid.summary,
      m3LexicalRerank: report.steps.benchmark12.m3LexicalRerank.summary,
    },
    d8Bench: report.steps.benchmark12.d8ZeroWrites,
    f1: {
      m2WallMs: report.steps.f1Freshness.m2ImmediateLiveDelta.wallTimeFromWriteMs,
      m2QueryMs: report.steps.f1Freshness.m2ImmediateLiveDelta.queryTotalMs,
      m2Freshness: report.steps.f1Freshness.m2ImmediateLiveDelta.freshness,
      m2SemanticRank: report.steps.f1Freshness.m2ImmediateLiveDelta.semanticTargetRank,
      m2CrossRank: report.steps.f1Freshness.m2ImmediateLiveDelta.crossLingualTargetRank,
      m2D8: report.steps.f1Freshness.m2ImmediateLiveDelta.d8ZeroWritesDuringDelta,
      m3LexRank: report.steps.f1Freshness.m3ImmediateLexicalRerank.lexicalQueryRank,
      m3SemRank: report.steps.f1Freshness.m3ImmediateLexicalRerank.semanticQueryRank,
      m3CrossRank: report.steps.f1Freshness.m3ImmediateLexicalRerank.crossLingualQueryRank,
      m1OneshotWallMs: report.steps.f1Freshness.m1IncrementalOneshot.wallElapsedMs,
      m1OneshotBuildMs: report.steps.f1Freshness.m1IncrementalOneshot.receipt.buildMs,
      m1ServiceMs: report.steps.f1Freshness.m1ServiceIncremental.timeToNewGenerationMs,
    },
    f2: {
      stoppedStrict: report.steps.f2Negative.stoppedStrictRefusal.reasonCode,
      budgetExceeded: {
        freshness: report.steps.f2Negative.budgetExceeded15vs10.freshness,
        staleExcluded: report.steps.f2Negative.budgetExceeded15vs10.delta.staleExcluded,
        indexerStatus: report.steps.f2Negative.budgetExceeded15vs10.indexerHealth.status,
      },
      expired: report.steps.f2Negative.expiredGenerationRefusal.reasonCode,
      missing: report.steps.f2Negative.missingIndexRefusal.reasonCode,
    },
    f3: {
      diffModel384: report.steps.f3Compatibility.mutantDifferentModelSame384Dims.reasonCode,
      wrongPrefix: report.steps.f3Compatibility.mutantSameModelWrongPrefix.reasonCode,
      forgedCanary: {
        reasonCode: report.steps.f3Compatibility.mutantForgedProfileCaughtByCanary.reasonCode,
        canaryCosine: report.steps.f3Compatibility.mutantForgedProfileCaughtByCanary.canaryCosine,
      },
    },
    serverMem: report.steps.benchmark12.serverMemAfterBench,
    serviceMem: report.steps.f1Freshness.m1ServiceIncremental.memAfter,
  }, null, 2));
} finally {
  await stopProc(m1Service);
}
