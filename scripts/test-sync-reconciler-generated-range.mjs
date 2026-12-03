// Sync reconciler: a second generated range beside the generator workflow's seed 285.
// A part of the Sync reconciler's non-regression cases (see test-sync-reconciler-cases.mjs): the suite runs in parts so that
// no single script approaches the per-script budget of the matrix runner (scripts/run-mcp-2026-tests.mjs) on Windows.
import assert from "node:assert/strict";

// A second generated range beside the workflow's seed 285: the alert-note oracle (I7) and every other invariant on
// scenarios the alert episodes were not written against. GENERATED_EXTRA_SEED and GENERATED_EXTRA_COUNT override it.
if (process.platform !== "win32") {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const seed = process.env.GENERATED_EXTRA_SEED ?? "91001000", count = process.env.GENERATED_EXTRA_COUNT ?? "600";
  const output = mkdtempSync(join(tmpdir(), "sync-extra-range-"));
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./sync-reconciler-generator/run.mjs", import.meta.url)),
    "--seed", seed, "--count", count, "--output", output], { encoding: "utf8", timeout: 900_000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(child.status, 0, `generated range ${seed}+${count}: ${child.stdout.slice(-1500)} ${child.stderr?.slice(-1000)}`);
}

console.log(`sync reconciler cases: ok (generated range)`);
