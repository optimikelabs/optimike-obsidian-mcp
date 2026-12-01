import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

// Exercise a local build. Each mutation is rebuilt from the original emitted
// bytes and restored before the next test. Run without other dist consumers.
const compare = "dist/services/shadowParity/compare.js";
const guard = "dist/services/shadowParity/sqliteGuard.js";
const runner = "dist/services/shadowParity/runner.js";
const journal = "dist/services/shadowParity/journal.js";
const transport = "dist/mcp-server/transports/shadowTransport.js";
const inactive = "inert across";
const shapes = "only complete public shapes";
const wire = "same stdio wire bytes";
const timeout = "block cannot change";
const sqlite = "SQLite guard isolates";
const cases = [
  ["activation flag ignored", transport, 'process.env.MCP_SHADOW_PARITY !== "true" || ', "", inactive],
  ["sample rate silently defaults to one", transport, 'Number(process.env.MCP_SHADOW_SAMPLE_RATE)', 'Number(process.env.MCP_SHADOW_SAMPLE_RATE ?? 1)', inactive],
  ["note text omitted from comparison", compare, '{ value: typeof data.content === "string" ? data.content :', '{ value: typeof data.content === "string" ? "" :', shapes],
  ["ordered results compared as sets", compare, 'if (a.ordered && !categories.has', 'if (false && a.ordered && !categories.has', shapes],
  ["missing search results accepted as empty", compare, 'if (rows(data.results, data.totalFilesFound) && typeof data.totalMatchesFound === "number")', 'if (typeof data.totalFilesFound === "number")', shapes],
  ["partial note accepted", compare, ' || object(data.provenance).partial === true', '', shapes],
  ["absent property accepted as agreement", compare, 'data.success === true && Object.hasOwn(data, "value")', 'data.success === true', shapes],
  ["inconclusive missing read counted in denominator", journal, 'record.comparable !== false && ', '', 'the journal report never counts'],
  ["timeout labeled agreement", runner, 'categories: ["error"], comparable: false,', 'categories: ["agreement"], comparable: undefined,', timeout],
  ["raw path written into journal", runner, 'value => authenticate("path", value)', 'value => value', wire],
  ["file SQLite construction accepted", guard, 'location !== ":memory:" || ', '', sqlite],
  ["native statement methods escape allowlist", guard, 'return allowMethods({\n                    all:', 'return Object.assign(statement, {\n                    all:', sqlite],
];
let caught = 0;
for (const [description, file, from, to, target] of cases) {
  const original = readFileSync(file, "utf8");
  assert.equal(original.split(from).length, 2, `Cannot target ${description}`);
  try {
    writeFileSync(file, original.replace(from, to), "utf8");
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern", target, "scripts/test-shadow-parity.mjs"],
      { encoding: "utf8", timeout: 240_000, env: { ...process.env, SHADOW_MUTATION_FAST: "1" } });
    if (result.error) throw result.error;
    if (result.status !== 1 || !result.stdout.includes("code: 'ERR_ASSERTION'")) {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      throw new Error(`Mutation did not cause an assertion failure: ${description}`);
    }
    caught++;
    console.log(`Caught: ${description}`);
  } finally { writeFileSync(file, original, "utf8"); }
}
console.log(`Caught ${caught}/${cases.length} shadow parity mutations.`);
