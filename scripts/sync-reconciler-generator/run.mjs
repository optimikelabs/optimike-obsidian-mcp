import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { generate, reduce, valid } from "./scenarios.mjs";
import { exercise, requiredReceptionFindings } from "./fixture.mjs";

const { values } = parseArgs({ options: {
  seed: { type: "string", default: "285" }, count: { type: "string", default: "128" },
  output: { type: "string", default: "sync-scenario-results" }, replay: { type: "string" },
  // Stop once every listed family was found (calibration), e.g. "OR,DF".
  until: { type: "string" },
  // Reduced witnesses kept per family and invariant; later ones are saved unreduced.
  "require-reception-coverage": { type: "boolean", default: false },
  "reduce-limit": { type: "string", default: "3" },
  // Calibration: a corrected build (its dist directory). A failure counts for its
  // family only when that build passes it ("-persists" otherwise).
  "fixed-dist": { type: "string" },
  // Replay only: poll longer after the deadline and print the ledger.
  tail: { type: "string", default: "0" }, verbose: { type: "boolean", default: false },
} });
function integer(value, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw Error("Invalid numeric argument: " + value);
  return number;
}

// The family of a failure, read from the events it needs. On a reduced witness
// every event is necessary, so the fault it holds names the mechanism:
// H1 a write targeting an earlier version, H3 a jump with a loss shown in Sync
// only, DF a wall clock jump, OR a restored earlier version, IF a write left in flight,
// ST a person's version arriving at the moment of the server's upload, CW a person who received, within the window,
// a later upload that carried an earlier write's lines and edited elsewhere.
export function family(violation, events) {
  const has = type => events.some(e => e.type === type);
  if (events.some(e => e.seen) && violation.invariant === "I7") return "CW";
  if (events.some(e => e.simultaneous) && ["I7", "I8"].includes(violation.invariant)) return "ST";
  if (has("jump") && !has("receive") && violation.invariant !== "I5") return "H3";
  if (events.some(e => e.type === "plan" && e.target !== undefined) && !has("jump")) return "H1";
  if (violation.invariant === "I5" || has("jump")) return "DF";
  if (violation.invariant === "I3" || has("restoreTool")) return "OR";
  const id = violation.id;
  const closed = events.some(e => e.id === id && e.type === "confirm");
  if (["I1", "I2"].includes(violation.invariant) && !closed && events.some(e => e.id === id && e.type === "publish")) return "IF";
  return "other";
}

if (values.replay) {
  const { events, failure } = JSON.parse(readFileSync(values.replay, "utf8"));
  if (!valid(events)) throw Error("Invalid event dependencies in replay");
  const inspect = values.verbose ? ({ ledger, note, createdSeen, notifiedSeen, episodeAt, deadline }) => console.log(JSON.stringify({
    episodeAt, deadline,
    writes: ledger.writesFor(note).map(w => ({ op: w.operationId, unconfirmed: !!w.unconfirmed, inFlight: !!w.inFlight })),
    watched: ledger.watched().map(r => ({ path: r.path, untilMs: r.untilMs })),
    proposals: ledger.proposals({}).map(p => ({ id: p.id, state: p.state, head: p.headUid, seen: createdSeen.get(p.id), notified: notifiedSeen.get(p.id),
      findings: p.findings.map(f => ({ kind: f.kind, op: f.operationId, severity: f.severity, reason: f.reason, missing: f.missingLines })) })),
  }, null, 1)) : undefined;
  const { violations, checked, knownLimits } = await exercise(events, { tailMinutes: integer(values.tail, 0, 100_000), inspect });
  console.log(JSON.stringify({ expected: failure, checked, violations, knownLimits }, null, 2));
  process.exitCode = violations.length ? 1 : 0;
} else {
  const seed = integer(values.seed, 0, 0xffffffff), count = integer(values.count, 1, 10_000_000);
  const reduceLimit = integer(values["reduce-limit"], 0, 1000);
  const wanted = values.until ? new Set(values.until.split(",")) : undefined;
  const started = performance.now(), positions = {}, checks = {}, reducedCount = new Map();
  const families = {}, first = {}, knownLimits = {}, watch = { during: 0, after: 0 }, noise = { notified: 0, unconfirmed: 0, scenariosWithUnconfirmed: 0 };
  const receptionCoverage = Object.fromEntries(["confirmed", "unconfirmed"].flatMap(state =>
    ["annotated", "repeated-run"].map(shape => [state + "/" + shape, { scenarios: 0, triggered: 0 }])));
  let executionMs = 0, failedScenarios = 0, groupedEpisodes = 0, ran = 0;
  mkdirSync(values.output, { recursive: true });
  for (let i = 0; i < count; i++) {
    const scenarioSeed = (seed + i) >>> 0;
    const events = generate(scenarioSeed);
    if (!valid(events)) throw Error("Invalid generated scenario " + scenarioSeed);
    const start = performance.now();
    const result = await exercise(events);
    executionMs += performance.now() - start;
    ran++;
    if (result.violations.length) failedScenarios++;
    for (const { reason } of result.knownLimits) knownLimits[reason] = (knownLimits[reason] ?? 0) + 1;
    for (const [clause, { triggered }] of Object.entries(result.receptionCoverage)) {
      receptionCoverage[clause].scenarios++;
      if (triggered) receptionCoverage[clause].triggered++;
    }
    groupedEpisodes += result.groupedEpisodes ?? 0;
    watch.during += result.watch?.during ?? 0;
    watch.after += result.watch?.after ?? 0;
    noise.notified += result.noise?.notified ?? 0;
    noise.unconfirmed += result.noise?.unconfirmed ?? 0;
    if (result.noise?.unconfirmed) noise.scenariosWithUnconfirmed++;
    for (const [pos, { type }] of events.entries()) {
      if (!result.executed[pos]) continue;
      const byPosition = positions[type] ??= {};
      byPosition[pos + 1] = (byPosition[pos + 1] ?? 0) + 1;
    }
    for (const [key, n] of Object.entries(result.checked)) checks[key] = (checks[key] ?? 0) + n;
    const seenHere = new Set();
    // Calibration: a failure the corrected build shares belongs to another family;
    // it is kept unreduced. Otherwise the reduction keeps both conditions (fails
    // here, passes there), so it cannot drift to a neighbouring defect.
    const fixed = values["fixed-dist"];
    const fixedViolations = fixed && result.violations.length ? (await exercise(events, { dist: fixed })).violations : undefined;
    for (const failure of result.violations) {
      const quick = family(failure, events);
      const key = quick + "-" + failure.invariant + "-" + failure.id;
      const same = list => list.some(v => v.invariant === failure.invariant && v.id === failure.id);
      let reduced, reducedFamily = quick, reductionMs;
      if (fixedViolations && same(fixedViolations)) reducedFamily += "-persists";
      else if ((reducedCount.get(quick + failure.invariant) ?? 0) < reduceLimit) {
        reducedCount.set(quick + failure.invariant, (reducedCount.get(quick + failure.invariant) ?? 0) + 1);
        const t = performance.now();
        const reproduces = async candidate => same((await exercise(candidate)).violations)
          && !(fixed && same((await exercise(candidate, { dist: fixed })).violations));
        reduced = await reduce(events, reproduces);
        if (!await reproduces(reduced)) throw Error("Unstable reduction for seed " + scenarioSeed);
        reductionMs = Math.round(performance.now() - t);
        reducedFamily = family(failure, reduced);
      }
      const name = reducedFamily;
      if (!seenHere.has(name)) {
        seenHere.add(name);
        families[name] = (families[name] ?? 0) + 1;
        first[name] ??= { scenarios: ran, seed: scenarioSeed, elapsedMs: Math.round(performance.now() - started),
          executionMs: Math.round(executionMs), failure, reduced, reductionMs };
      }
      const filename = path.join(values.output, scenarioSeed + "-" + key + ".json");
      writeFileSync(filename, JSON.stringify({ seed: scenarioSeed, family: name, failure, original: events, events: reduced ?? events, reduced: !!reduced }, null, 2) + "\n");
    }
    if (wanted && [...wanted].every(f => first[f])) break;
  }
  // The CI budget must exercise each realistic input and produce the findings
  // supported by this detector. Short replays and cross-build calibration can
  // still run without the budget for every shape.
  const requireCoverage = values["require-reception-coverage"] || (ran >= 4096 && !values["fixed-dist"] && !wanted);
  const coverageFailures = requireCoverage ? Object.entries(receptionCoverage)
    .filter(([clause, { scenarios, triggered }]) => !scenarios || requiredReceptionFindings.includes(clause) && !triggered)
    .map(([clause]) => clause) : [];
  const elapsedMs = performance.now() - started;
  const summary = { seed, count: ran, failedScenarios, familiesByScenario: families, firstFound: first, groupedEpisodes, checks, knownLimits, receptionCoverage, coverageFailures,
    watchTicks: watch, noise, positions, executionMs: Math.round(executionMs), elapsedMs: Math.round(elapsedMs),
    scenariosPerMinute: Math.round(ran * 60_000 / elapsedMs), dist: process.env.SYNC_RECONCILER_DIST ?? "dist" };
  writeFileSync(path.join(values.output, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({ ...summary, positions: Object.keys(positions), firstFound: Object.fromEntries(Object.entries(first).map(([k, v]) => [k, { scenarios: v.scenarios, seed: v.seed, elapsedMs: v.elapsedMs }])) }));
  if (coverageFailures.length) console.error("Missing realistic reception coverage: " + coverageFailures.join(", "));
  if (failedScenarios || coverageFailures.length) process.exitCode = 1;
}
