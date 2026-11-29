import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await mkdtemp(path.join(os.tmpdir(), "optimike-shadow-benchmark-"));
const vault = path.join(root, "vault");
const journal = path.join(root, "journal");
let runner;
try {
  await mkdir(vault);
  await mkdir(journal);
  const text = "Synthetic markdown paragraph. ".repeat(137);
  for (let folder = 0; folder < 100; folder++) {
    const directory = path.join(vault, "Folder-" + folder);
    await mkdir(directory);
    await Promise.all(Array.from({ length: 100 }, (_, note) =>
      writeFile(path.join(directory, "Note-" + note + ".md"), text)));
  }
  Object.assign(process.env, {
    OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_VAULT: vault,
    OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:",
  });
  const { ShadowRunner } = await import("../dist/services/shadowParity/runner.js");
  const settings = { vault, roots: [vault], sample: 1, queue: 1, budgetMs: 1,
    coldBudgetMs: 120_000, intervalMs: 15_000, env: { OBSIDIAN_CACHE_CONCURRENCY: "1" } };
  runner = new ShadowRunner(settings, true);
  const envelope = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const read = { tool: "obsidian_read_note", args: { filePath: "Folder-0/Note-0.md" },
    live: envelope({ content: text }) };
  const coldStarted = performance.now();
  const cold = await runner.run(read, journal);
  const coldWallMs = Math.round(performance.now() - coldStarted);
  assert.deepEqual(cold.categories, ["agreement"]);
  const coldResources = runner.workStatus().resources;
  const warm = [];
  for (let i = 0; i < 2; i++) {
    const started = performance.now();
    const result = await runner.run({ tool: "operon_list_tasks", args: { forceRefresh: true },
      live: envelope({ tasks: [], total: 0 }) }, journal);
    const returnedMs = Math.round(performance.now() - started);
    assert.equal(result.reason, "budget");
    await runner.waitForIdle();
    const { workerStarts, timeouts, backoffMs, resources } = runner.workStatus();
    assert.equal(workerStarts, 1);
    assert.equal(timeouts, i + 1);
    assert.equal(backoffMs, 15_000 * 2 ** (i + 1));
    warm.push({ returnedMs, settledMs: Math.round(performance.now() - started),
      workerStarts, backoffMs, ...resources });
  }
  settings.budgetMs = 5000;
  assert.deepEqual((await runner.run(read, journal)).categories, ["agreement"]);
  assert.equal(runner.workStatus().workerStarts, 1);
  assert.equal(runner.workStatus().timeouts, 0);
  console.log(JSON.stringify({ notes: 10_000, warmBudgetMs: 1, coldWallMs, coldResources, warm }));
} finally {
  await runner?.close();
  await rm(root, { recursive: true, force: true });
}
