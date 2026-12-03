import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const text = "Synthetic Markdown paragraph. ".repeat(137) + "\n";
const envelope = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const requests = 200;

async function measure(sample, vault, state) {
  Object.assign(process.env, { OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_VAULT: vault,
    OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:", MCP_SHADOW_STATE_DIR: state, MCP_SHADOW_TARGET_INITIAL_CACHE: "empty" });
  const { ShadowRunner } = await import("../dist/services/shadowParity/runner.js");
  const runner = new ShadowRunner({ sample, queue: 1, intervalMs: 0, budgetMs: 30_000, coldBudgetMs: 30_000 });
  const usage = process.cpuUsage();
  const start = performance.now();
  let samples = 0;
  let seed = 7243;
  const journal = path.join(state, "shadow.jsonl");
  try {
    for (let n = 0; n < requests; n++) {
      const filePath = `Folder-${n % 88}/Note-${n % 100}.md`;
      const job = { tool: "obsidian_read_note", args: { filePath }, live: envelope({ content: text }) };
      const random = Math.random;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      Math.random = () => seed / 2 ** 32;
      const admitted = runner.reserve(job.tool);
      Math.random = random;
      if (!admitted) continue;
      samples++;
      runner.delivered(job);
      await runner.waitForIdle();
    }
    const cpu = process.cpuUsage(usage);
    const records = (await readFile(journal, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    const inconclusive = records.map(line => JSON.parse(line)).filter(record => record.comparable === false).length;
    assert.equal(records.length, samples);
    const expected = new Map([[0, 0], [0.01, 4], [0.1, 20], [1, requests]]);
    assert.equal(samples, expected.get(sample));
    return { sample, requests, samples, inconclusive, wallMs: Math.round(performance.now() - start),
      parentCpuMs: (cpu.user + cpu.system) / 1000,
      parentPeakRssMiB: process.resourceUsage().maxRSS / 1024,
      workerCpuMs: runner.resources?.cpuMs ?? 0, workerPeakRssMiB: (runner.resources?.maxRssKiB ?? 0) / 1024 };
  } finally { await runner.close(); }
}

const [sample, vault, state] = process.argv.slice(2);
if (state) {
  console.log(JSON.stringify(await measure(Number(sample), vault, state)));
} else {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "optimike-shadow-benchmark-")));
  try {
    const vault = path.join(root, "vault");
    for (let folder = 0; folder < 88; folder++) {
      const dir = path.join(vault, "Folder-" + folder);
      await mkdir(dir, { recursive: true });
      await Promise.all(Array.from({ length: 100 }, (_, note) => writeFile(path.join(dir, `Note-${note}.md`), text)));
    }
    for (const rate of [0, 0.01, 0.1, 1]) {
      const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url),
        String(rate), vault, path.join(root, "state-" + rate)], { env: { ...process.env, ...isolatedStateEnv() } });
      const measurement = JSON.parse(stdout);
      console.log(JSON.stringify({ notes: 8800, node: process.version, ...measurement }));
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
