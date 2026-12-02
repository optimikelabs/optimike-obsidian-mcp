import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { generate, shortest, valid } from "./scenarios.mjs";
import { exercise } from "./fixture.mjs";

const { values } = parseArgs({ options: {
  seed: { type: "string", default: "285" }, count: { type: "string", default: "128" },
  output: { type: "string", default: "sync-scenario-results" }, replay: { type: "string" },
} });
function integer(value, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw Error("Invalid numeric argument: " + value);
  return number;
}
if (values.replay) {
  const { events, failure } = JSON.parse(readFileSync(values.replay, "utf8"));
  if (!valid(events)) throw Error("Invalid event dependencies in replay");
  const { violations } = await exercise(events);
  console.log(JSON.stringify({ expected: failure, violations }, null, 2));
  process.exitCode = violations.length ? 1 : 0;
} else {
  const seed = integer(values.seed, 0, 0xffffffff), count = integer(values.count, 1, 1_000_000);
  const started = performance.now(), positions = {}, checks = {}, failures = new Map();
  let executionMs = 0, failedScenarios = 0, groupedEpisodes = 0;
  mkdirSync(values.output, { recursive: true });
  for (let i = 0; i < count; i++) {
    const scenarioSeed = (seed + i) >>> 0;
    const events = generate(scenarioSeed);
    if (!valid(events)) throw Error("Invalid generated scenario " + scenarioSeed);
    const start = performance.now();
    const result = await exercise(events);
    executionMs += performance.now() - start;
    if (result.violations.length) failedScenarios++;
    groupedEpisodes += result.groupedEpisodes ?? 0;
    for (const [pos, { type }] of events.entries()) {
      if (!result.executed[pos]) continue;
      const byPosition = positions[type] ??= {};
      byPosition[pos + 1] = (byPosition[pos + 1] ?? 0) + 1;
    }
    for (const [key, n] of Object.entries(result.checked)) checks[key] = (checks[key] ?? 0) + n;
    for (const failure of result.violations) {
      const key = failure.invariant + "-" + failure.id;
      // Retain every failing input. Identical event lists share an exact reduction.
      const identity = key + ":" + JSON.stringify(events);
      let reduced = failures.get(identity);
      if (!reduced) {
        const matches = result => result.violations.some(v => v.invariant === failure.invariant && v.id === failure.id);
        reduced = await shortest(events, async candidate => {
          // Necessary conditions from the independent oracle; never run SQLite
          // to ask if a line was lost in a sequence that never wrote it.
          if (!candidate.some(e => e.id === failure.id && e.type === "publish")) return false;
          if (failure.invariant === "I4" && !candidate.some(e => e.type === "delete")) return false;
          return matches(await exercise(candidate));
        });
        if (!matches(await exercise(reduced))) throw Error("Unstable reduction for seed " + scenarioSeed);
        failures.set(identity, reduced);
      }
      const filename = path.join(values.output, scenarioSeed + "-" + key + ".json");
      writeFileSync(filename, JSON.stringify({ seed: scenarioSeed, failure, original: events, events: reduced }, null, 2) + "\n");
    }
  }
  const elapsedMs = performance.now() - started;
  const summary = { seed, count, failedScenarios, groupedEpisodes, checks, positions, executionMs, elapsedMs,
    scenariosPerMinute: Math.round(count * 60_000 / elapsedMs) };
  writeFileSync(path.join(values.output, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({ ...summary, positions: Object.keys(positions) }));
  if (failedScenarios) process.exitCode = 1;
}
