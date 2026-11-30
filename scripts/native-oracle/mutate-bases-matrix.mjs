import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { matrixProbe } from "./bases-matrix.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const fixture = join(here, "fixtures", "bases-matrix-1.15.1.utc.json");
const policy = join(repo, "src/services/baseValueOperations.json");
const run = dist => spawnSync(process.execPath, [
  join(here, "replay-bases-matrix.mjs"), "--capture", fixture, "--policy", policy, "--dist", dist,
], { cwd: repo, encoding: "utf8", timeout: 40_000, windowsHide: true,
  env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
});

const source = join(repo, "dist");
const baseline = run(source);
assert.equal(baseline.status, 0, baseline.stderr);
const template = "if (!certifiedOperations.has(signature))";
const features = [...new Set(matrixProbe.cases.map(item => item.feature))];
const policyEntries = JSON.parse(await readFile(policy, "utf8"));
const byOperation = new Set(["==", "!=", ">", ">=", "-", "number", "date", "link", "contains", "startsWith", "isType", "file.inFolder"]);
const mutants = features.filter(name => byOperation.has(name)).map(name => [
  "skip refusal for " + name,
  "if (operation !== " + JSON.stringify(name) + " && !certifiedOperations.has(signature))", name,
]);
mutants.push(
  ["reject on valid shape", "if (certifiedOperations.has(signature))"],
  ["trust known operation regardless of operands", "if (!" + JSON.stringify([...new Set(policyEntries.map(value => value.split(":")[0]))]) + ".includes(operation))"],
);

const scratch = await mkdtemp(join(repo, ".oracle-mutation-"));
try {
  const dist = join(scratch, "dist");
  await cp(source, dist, { recursive: true });
  const file = join(dist, "services/headlessBaseView.js");
  const text = await readFile(file, "utf8");
  assert.equal(text.split(template).length, 2, "Refusal patch site is ambiguous");
  const results = [];
  for (const [name, replacement, operation] of mutants) {
    let mutated = text.replace(template, replacement);
    // These families already had a second refusal further down the evaluator.
    // Bypass that refusal too so the mutation can change externally visible behavior.
    const fallback = operation === "==" || operation === "!="
      ? ['return requiresObsidianBaseQuery("structured_comparison");', "return false;"]
      : operation === "-"
        ? ['requireValueOperation("-", value);', 'requireValueOperation("-", value); if (value instanceof Date) return 0;']
        : operation === "file.inFolder"
          ? [/if \(typeof value !== "string"\)\s+return requiresObsidianBaseQuery\("file.inFolder"\);/u, "if (typeof value !== \"string\") return false;"]
          : undefined;
    if (fallback) {
      const found = typeof fallback[0] === "string" ? mutated.includes(fallback[0]) : fallback[0].test(mutated);
      assert.ok(found, "Missing fallback refusal mutation site: " + name);
      mutated = mutated.replace(...fallback);
    }
    await writeFile(file, mutated);
    const check = run(dist);
    let summary;
    try {
      summary = JSON.parse(check.stdout);
    } catch {
      throw new Error("Mutation could not be scored: " + name);
    }
    const killed = check.status === 1 && summary.unexpected > 0;
    results.push({ name, killed });
  }
  const survivors = results.filter(result => !result.killed);
  console.log(JSON.stringify({ killed: results.length - survivors.length, survivors: survivors.map(result => result.name) }));
  if (survivors.length) process.exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
