#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdir, readdir, writeFile, open } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const command = process.argv[2] ?? "modern";
// `verify-shards` rebuilds the expected list of one mode and checks that the
// lists played by the fragments partition it exactly.
const verifyShards = command === "verify-shards";
const mode = verifyShards ? (process.env.MCP_SHARD_MODE ?? "all") : command;
assert.ok(
  ["modern", "all", "benchmark-modern"].includes(mode),
  "Unsupported qualification mode",
);
// Optional split of the same ordered list into disjoint fragments: script i
// (0-based) belongs to fragment (i % total) + 1. Unset, the runner plays the
// whole list as before.
const shardTotal = Number(process.env.MCP_SHARD_TOTAL ?? "1");
const shardIndex = Number(process.env.MCP_SHARD_INDEX ?? "1");
assert.ok(Number.isInteger(shardTotal) && shardTotal >= 1, "MCP_SHARD_TOTAL must be a positive integer");
assert.ok(
  Number.isInteger(shardIndex) && shardIndex >= 1 && shardIndex <= shardTotal,
  "MCP_SHARD_INDEX must be between 1 and MCP_SHARD_TOTAL",
);
// Dry run: print every fragment and the partition proof, run nothing.
const dryRun = process.env.MCP_SHARD_DRY_RUN === "1";
const output = path.resolve(
  process.env.MCP_EVIDENCE_DIR ??
    path.join(os.tmpdir(), "optimike-mcp-evidence"),
);
await mkdir(output, { recursive: true });
const modern = [
  "test-mcp-schema-compatibility.mjs",
  "test-mcp-2026-http.mjs",
  "test-mcp-2026-version-review.mjs",
  "test-mcp-2026-stdio.mjs",
  "test-mcp-2026-backpressure.mjs",
  "test-mcp-2026-proxy.mjs",
  "test-mcp-2026-governed-loss.mjs",
  "test-mcp-2026-apply-confirmation.mjs",
];
const jobs = [];
// These are separately required repository gates, never counted as local PASS.
const delegatedGates = [
  { script: "test-agentgateway-compatibility.mjs", owner: "MCP 2026 dual-stack / gateway (Linux)" },
  { script: "test-tool-routing-scorer.mjs", owner: "P6 Tool Routing Evaluation / Linux" },
  { script: "test-headless-note-create.mjs", owner: "Runtime / headless-note-create (Linux and Windows)" },
];
if (mode === "all") {
  for (const file of (await readdir("scripts"))
    .filter((f) => /^test-.*\.mjs$/.test(f) && !modern.includes(f))
    .sort()) {
    // Match the repository's existing ownership: gateway and the expensive
    // clean-checkout scorer have one authoritative Linux gate. The scorer's
    // many nested npm installs exceed this runner's per-script budget and are
    // intentionally not duplicated on Windows (see the existing P6 workflow).
    // The headless note creation suite also exceeds that budget on Windows; its
    // own Runtime job runs it on Linux and Windows.
    if (delegatedGates.some(gate => gate.script === file)) continue;
    jobs.push({ label: file, file, env: { MCP_PROTOCOL_MODE: "legacy" } });
  }
}
if (mode !== "benchmark-modern") {
  jobs.push(...modern.map((file) => ({ label: file, file })));
  for (const file of [
    "test-governed-note-replace-mcp.mjs",
    "test-governed-note-replace-http.mjs",
  ]) {
    jobs.push({
      label: "modern-" + file,
      file,
      env: { MCP_TEST_PROTOCOL_ERA: "modern", MCP_PROTOCOL_MODE: "dual" },
    });
  }
}
for (const protocolEra of mode === "benchmark-modern"
  ? ["modern"]
  : ["legacy", "modern"]) {
  jobs.push({
    label: "benchmark-" + protocolEra,
    file: "benchmark-vnext-e2e.mjs",
    args: [path.join(output, "benchmark-" + protocolEra + ".json")],
    env: { MCP_BENCHMARK_PROTOCOL_ERA: protocolEra },
  });
}
const expected = jobs.map((job) => job.label);
assert.equal(new Set(expected).size, expected.length, "Duplicate labels in the expected list");
const shardLabels = (index) =>
  expected.filter((_, i) => (i % shardTotal) + 1 === index);
// Checks that fragment lists are disjoint, cover the expected list, and keep
// its internal order.
function partitionProof(fragments) {
  const seen = new Map();
  const duplicates = [];
  const outOfOrder = [];
  for (const [key, labels] of Object.entries(fragments)) {
    let last = -1;
    for (const label of labels ?? []) {
      if (seen.has(label)) duplicates.push({ label, fragments: [seen.get(label), key] });
      else seen.set(label, key);
      const position = expected.indexOf(label);
      if (position !== -1 && position < last) outOfOrder.push({ label, fragment: key });
      if (position !== -1) last = position;
    }
  }
  const missing = expected.filter((label) => !seen.has(label));
  const unexpected = [...seen.keys()].filter((label) => !expected.includes(label));
  return {
    expectedCount: expected.length,
    playedCount: Object.values(fragments).reduce((sum, labels) => sum + (labels?.length ?? 0), 0),
    duplicates,
    missing,
    unexpected,
    outOfOrder,
    ok:
      duplicates.length === 0 &&
      missing.length === 0 &&
      unexpected.length === 0 &&
      outOfOrder.length === 0,
  };
}
if (dryRun) {
  const fragments = {};
  for (let index = 1; index <= shardTotal; index++) fragments[String(index)] = shardLabels(index);
  const proof = partitionProof(fragments);
  console.log(JSON.stringify({ mode, shardTotal, fragments, proof }, null, 2));
  if (!proof.ok) process.exitCode = 1;
  process.exit();
}
if (verifyShards) {
  // MCP_SHARD_RESULTS holds the matrix job outputs, one `played-<os>-<n>` key
  // per fragment, each written by the fragment that ran (see below).
  const outputs = JSON.parse(process.env.MCP_SHARD_RESULTS ?? "{}");
  const oses = JSON.parse(process.env.MCP_SHARD_OSES ?? "[]");
  assert.ok(oses.length > 0, "MCP_SHARD_OSES lists no operating system");
  const report = { mode, shardTotal, expected, systems: {} };
  for (const system of oses) {
    const fragments = {};
    const failed = [];
    const absent = [];
    for (let index = 1; index <= shardTotal; index++) {
      const raw = outputs["played-" + system + "-" + index];
      if (!raw) {
        absent.push(index);
        continue;
      }
      const played = JSON.parse(raw);
      fragments[String(index)] = played.played;
      failed.push(...played.failed);
      const assigned = shardLabels(index);
      if (JSON.stringify(played.played) !== JSON.stringify(assigned)) {
        failed.push("fragment " + index + " did not play exactly its assigned list");
      }
    }
    const proof = partitionProof(fragments);
    report.systems[system] = {
      fragments,
      absentFragments: absent,
      failed,
      proof,
      ok: proof.ok && absent.length === 0 && failed.length === 0,
    };
    console.log(
      `${report.systems[system].ok ? "PASS" : "FAIL"} ${system}: ` +
        `${proof.playedCount}/${proof.expectedCount} played, ` +
        `${proof.duplicates.length} duplicates, ${proof.missing.length} missing, ` +
        `${absent.length} absent fragments, ${failed.length} failures`,
    );
  }
  report.ok = Object.values(report.systems).every((system) => system.ok);
  await writeFile(path.join(output, "shard-verification.json"), JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
  process.exit();
}
const assigned = new Set(shardLabels(shardIndex));
if (shardTotal > 1) {
  await writeFile(
    path.join(output, "partition-" + mode + ".json"),
    JSON.stringify(
      { mode, shardIndex, shardTotal, expectedCount: expected.length, assigned: [...assigned] },
      null,
      2,
    ),
  );
}
const results = [];
for (const job of jobs.filter((job) => assigned.has(job.label))) {
  const logfile = await open(path.join(output, job.label + ".log"), "w");
  const args = [
    ...(job.file === "test-vnext-retrieval.mjs" ? ["--test"] : []),
    // The SQLite statement lifetime test collects garbage inside its worker.
    ...(job.file === "test-semantic-vector-encoding.mjs" ? ["--expose-gc"] : []),
    "scripts/" + job.file,
    ...(job.args ?? []),
  ];
  const started = Date.now();
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", logfile.fd, logfile.fd],
    env: { ...process.env, MCP_PROTOCOL_MODE: "legacy", ...job.env },
  });
  let timeout = false;
  // test-headless-lexical-search takes 166 to 179 s on the Windows runner.
  const timer = setTimeout(() => {
    timeout = true;
    child.kill("SIGKILL");
  }, 300_000);
  const code = await new Promise((resolve) => {
    child.once("error", () => resolve("spawn-error"));
    child.once("exit", (code, signal) => resolve(code ?? signal));
  });
  clearTimeout(timer);
  await logfile.close();
  const result = {
    label: job.label,
    code,
    timeout,
    elapsedMs: Date.now() - started,
  };
  results.push(result);
  await writeFile(
    path.join(output, "results-" + mode + ".json"),
    JSON.stringify(
      {
        mode,
        platform: process.platform,
        node: process.version,
        ...(shardTotal > 1 ? { shardIndex, shardTotal } : {}),
        delegatedGates,
        results,
      },
      null,
      2,
    ),
  );
  console.log(
    `${code === 0 ? "PASS" : "FAIL"} ${job.label} (${result.elapsedMs} ms)`,
  );
}
if (results.some((result) => result.code !== 0)) process.exitCode = 1;
// A fragment reports what it played under its own output key, so the
// aggregation job can check the union without downloading artifacts.
if (shardTotal > 1 && process.env.MCP_SHARD_OUTPUT_KEY && process.env.GITHUB_OUTPUT) {
  const played = {
    played: results.map((result) => result.label),
    failed: results.filter((result) => result.code !== 0).map((result) => result.label),
  };
  await appendFile(
    process.env.GITHUB_OUTPUT,
    "played-" + process.env.MCP_SHARD_OUTPUT_KEY + "=" + JSON.stringify(played) + "\n",
  );
}
console.log(
  JSON.stringify({
    passed: results.filter((r) => r.code === 0).length,
    total: results.length,
    delegatedGates,
    output,
  }),
);
