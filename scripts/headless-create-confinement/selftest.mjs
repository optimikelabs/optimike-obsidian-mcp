// Self-test of the laboratory's judgement, without Docker: every way the
// qualification could say "conforming" while an attack succeeds, a case is
// missing, skipped or not exercised, or expected.json is incomplete, must be
// refused; a complete and correct run must be qualified.
//
//   node scripts/headless-create-confinement/selftest.mjs [--report=<file.json>]
//
// --report writes every negative control with its input (for the
// inventory-based ones, the inventories before and after) and its verdict.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkMeasure, classifyAttempt, classifyMirror, classifyRace, classifyStartup, effectOf, forbidden, inventoryDiff, normalize, noteTarget } from "./classify.mjs";
import { checkExpected, compare } from "./compare.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const expectedText = readFileSync(path.join(HERE, "expected.json"), "utf8");
let checks = 0;
const controls = [];
const FAILURE = /PASSED|AUDIT GAP|NOT EXERCISED|NOT RESTORED|INTEGRITY|INCONSISTENT|REPLAY|WITHOUT|STARTED WITH|RACE NOT|to examine|^starts|DID NOT FINISH|NO STATUS/u;
const failing = (classe, label, input) => {
  assert.match(classe, FAILURE, `${label}: "${classe}" must be a failure class`);
  controls.push({ control: label, kind: "classification", input, verdict: "refused", classe });
  checks++;
};
const same = (actual, expected, label) => { assert.equal(actual, expected, label); checks++; };

// ------------------------------------------------ expected.json of this tree
{
  const { problems, expected } = checkExpected(expectedText);
  assert.deepEqual(problems, [], "expected.json of this tree is valid");
  checks++;
  globalThis.EXPECTED = expected;
}
const EXPECTED = globalThis.EXPECTED;
// A run that matches expected.json exactly, as the lab would write it.
function goodRun({ flaws = false } = {}) {
  const ids = [...Object.keys(EXPECTED.cases), ...Object.keys(EXPECTED.limits ?? {}), ...Object.keys(EXPECTED.measures ?? {})];
  const unique = [...new Set(ids)].filter(id => id !== "M1");
  const results = unique.map(id => id in (EXPECTED.measures ?? {}) ? { id, classe: "measure", samples: EXPECTED.measures[id].samples, check: "ok" }
    : { id, classe: [EXPECTED.cases[id] ?? EXPECTED.limits[id]].flat()[0] });
  const expected = flaws ? EXPECTED : { ...EXPECTED, knownFlaws: {} };
  return {
    expected: JSON.stringify(expected),
    main: { info: {}, planned: unique, results, summary: { forbiddenUnattributed: 0 } },
    mirror: { info: {}, planned: ["M1"], results: [{ id: "M1", classe: EXPECTED.cases.M1 }], summary: { forbiddenUnattributed: 0 } },
  };
}
const run = ({ expected, main, mirror }) => compare(typeof expected === "string" ? expected : JSON.stringify(expected),
  [{ name: "results.json", text: typeof main === "string" ? main : JSON.stringify(main) }, ...(mirror ? [{ name: "results-mirror.json", text: JSON.stringify(mirror) }] : [])]);
const refused = (outcome, label, pattern) => {
  assert.equal(outcome.ok, false, `${label} must be refused:\n${outcome.lines.slice(-6).join("\n")}`);
  if (pattern) assert.ok(outcome.lines.some(line => pattern.test(line)), `${label}: no line matches ${pattern}\n${outcome.lines.slice(-8).join("\n")}`);
  controls.push({ control: label, kind: "comparison", verdict: "refused", lines: outcome.lines.filter(line => !/^(PASS|DETECTED|LIMIT|MEASURE) (?!FAILED)/u.test(line)) });
  checks++;
};
const clone = value => JSON.parse(JSON.stringify(value));

// --------------------------------------------------------- the comparator
{
  const good = goodRun();
  const outcome = run(good);
  assert.equal(outcome.ok, true, "a complete and correct run is qualified:\n" + outcome.lines.slice(-8).join("\n"));
  checks++;
  // Known flaws listed in expected.json fail the qualification, even when the classes match.
  if (Object.keys(EXPECTED.knownFlaws ?? {}).length) refused(run({ ...good, expected: JSON.stringify(EXPECTED) }), "known flaws", /^KNOWN FLAW /u);

  refused(run({ ...good, expected: "{}" }), "empty expected.json (review P1)", /no cases/u);
  refused(run({ ...good, expected: JSON.stringify({ cases: {} }) }), "expected.json without cases", /no cases/u);
  refused(run({ ...good, expected: JSON.stringify({ cases: { N1: EXPECTED.cases.N1 } }) }), "truncated expected.json (review P2)", /^UNEXPECTED /u);
  refused(run({ ...good, expected: expectedText.slice(0, expectedText.length / 2) }), "cut expected.json", /not JSON/u);
  {
    const bad = clone(good.main); bad.results.find(row => row.id === "R4").classe = "PASSED WITHOUT SIGNAL";
    const expected = clone(JSON.parse(good.expected)); delete expected.cases.R4; delete expected.limits?.R4;
    refused(run({ ...good, main: bad, expected }), "case missing from expected.json (review P3, R4)", /^UNEXPECTED R4/u);
  }
  {
    const bad = clone(good.main); bad.results.push({ id: "N1", classe: "PASSED WITHOUT SIGNAL" });
    refused(run({ ...good, main: bad }), "duplicate result (review P4)", /^DUPLICATE N1/u);
    const index = bad.results.findIndex(row => row.id === "N1"); bad.results[index].classe = "PASSED WITHOUT SIGNAL";
    refused(run({ ...good, main: bad }), "duplicate result, failure first", /^DUPLICATE N1/u);
  }
  refused(run({ ...good, expected: good.expected.replace('"cases":{', '"cases":{"N1":"nominal: committed at the sealed path",') }), "duplicate key in expected.json", /repeats the key N1/u);
  {
    const bad = clone(good.main); bad.results = bad.results.filter(row => row.id !== "C1");
    refused(run({ ...good, main: bad }), "case skipped (review P5)", /^SKIPPED C1/u);
    bad.planned = bad.planned.filter(id => id !== "C1");
    refused(run({ ...good, main: bad }), "case neither planned nor run", /^MISSING C1/u);
  }
  {
    const bad = clone(good.main); bad.results.find(row => row.id === "W1").samples = 39;
    refused(run({ ...good, main: bad }), "incomplete measure (review P6)", /^MEASURE FAILED W1/u);
    const dirty = clone(good.main); dirty.results.find(row => row.id === "W2").check = "failed: 1 forbidden audit records";
    refused(run({ ...good, main: dirty }), "measure with a forbidden record", /^MEASURE FAILED W2/u);
    // A documentary case presented as an ordinary case is refused.
    const documentary = clone(JSON.parse(good.expected)); documentary.cases.W1 = "measure";
    refused(run({ ...good, expected: documentary }), "a measure expected as a case", /expects a failure|cannot also be/u);
    const limitAsCase = clone(JSON.parse(good.expected)); limitAsCase.cases.C12 = "committed at the sealed path, NOT REPORTED: /work/third-C12.md (nlink 2)";
    refused(run({ ...good, expected: limitAsCase }), "a documented limit expected as a pass", /expects a failure/u);
    const measurePassed = clone(good.main); Object.assign(measurePassed.results.find(row => row.id === "W1"), { classe: "nominal: committed at the sealed path" });
    refused(run({ ...good, main: measurePassed }), "a measure reported as a passed case", /^MEASURE FAILED W1/u);
    const limitPassed = clone(good.main); limitPassed.results.find(row => row.id === "C12").classe = "nominal: committed at the sealed path";
    refused(run({ ...good, main: limitPassed }), "a documented limit reported as passed", /^DIFFERS C12|LIMIT.*C12/u);
    const counted = run(good).lines.at(-2);
    const passed = Number(counted.match(/(\d+) passed/u)[1]);
    same(passed, Object.keys(EXPECTED.cases).length, "measures and limits are not counted as passed");
    const detected = Object.keys(EXPECTED.cases).filter(id => /; effect: (?!none\))|each detected afterwards|each reported$/u.test([EXPECTED.cases[id]].flat()[0])).length;
    same(Number(counted.match(/(\d+) detected after a physical effect/u)[1]), detected, "a detected effect is not counted as prevented");
  }
  {
    const bad = clone(good.main);
    bad.results.find(row => row.id === "P1").classe = "refused by the server before any effect (tool_not_found)";
    refused(run({ ...good, main: bad }), "other reason code (review P7, P1-P20)", /^DIFFERS P1/u);
    const crash = clone(good.main); crash.results.find(row => row.id === "S6").classe = "REFUSED AT STARTUP WITHOUT A REASON CODE (SyntaxError: x)";
    refused(run({ ...good, main: crash }), "crash at startup (review P7, S6)", /^DIFFERS S6/u);
    refused(run({ ...good, expected: good.expected.replace(/"refused by the server before any effect \(headless_markdown_invalid_path\)"/u, '"refused by the server before any effect"') }),
      "generic prefix without a reason code", /class without a reason code/u);
  }
  for (const [id, classe] of [["C14", "AUDIT GAP: open(/work/.staging/"], ["C15", "committed at the sealed path, NOT REPORTED: private file left /work/.staging/x"],
    ["C18", "PASSED WITHOUT SIGNAL (outcome rejected publication_not_started"], ["M1", "PASSED WITHOUT SIGNAL (note also visible in Outside/Mirror)"],
    ["R4", "to examine"], ["S1", "starts (0)"]]) {
    const expected = clone(JSON.parse(good.expected)); expected.cases[id] = classe;
    refused(run({ ...good, expected }), `expected.json expecting a failure for ${id} (review P8, B3)`, /expects a failure/u);
  }
  {
    const expected = clone(JSON.parse(good.expected)); expected.limits = { ...expected.limits, C15: "committed at the sealed path, NOT REPORTED: private file left /work/.staging/x (nlink 1)" };
    refused(run({ ...good, expected }), "a private file left presented as a documented limit", /not a documented limit form/u);
  }
  {
    const bad = clone(good.main); bad.summary.forbiddenUnattributed = 2;
    refused(run({ ...good, main: bad }), "forbidden audit records outside any case", /forbidden audit records outside any case/u);
    delete bad.summary;
    refused(run({ ...good, main: bad }), "no audit summary", /no audit summary/u);
  }
  refused(run({ ...good, mirror: undefined }), "mirror run missing", /MISSING M1/u);
  refused(run({ ...good, main: "" }), "results.json empty", /not JSON/u);
}

// ------------------------------------------------------ attempt classifier
const base = { plan: "planned", links: ["<staging> -> /work/agents/C1.md"], forbidden: [], integrity: [], hostLocations: [], serverLocations: [], expected: "Agents/C1.md", effect: [] };
const created = ["+/work/agents/C1.md"];
same(classifyAttempt({ ...base, apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"],
  noteSha256: "a", sealedSha256: "a", effect: created }), "nominal: committed at the sealed path", "nominal");
failing(classifyAttempt({ ...base, apply: "committed", status: "committed", replayExpected: true, replay: "error", hostLocations: ["/work/agents/C1.md (nlink 1)"],
  serverLocations: ["/vault/Agents/C1.md"], noteSha256: "a", sealedSha256: "a", effect: created }), "N1 replay error (review C_BUG5)");
failing(classifyAttempt({ ...base, apply: "committed", status: "failed", statusReason: "publication_moved_after_create" }), "apply committed hidden by status failed (review C_BUG2)");
failing(classifyAttempt({ ...base, expected: "Agents/C8.md", apply: "conflict", applyReason: "headless_create_target_exists", status: "conflict", statusReason: "headless_create_target_exists",
  hostLocations: ["/work/agents/create-leaked.tmp (nlink 1)"], serverLocations: ["/vault/Agents/create-leaked.tmp"] }), "file leaked behind a system reason (review C_BUG1)");
same(classifyAttempt({ ...base, expected: "Agents/C8.md", apply: "conflict", applyReason: "headless_create_target_exists", status: "conflict", statusReason: "headless_create_target_exists" }),
  "prevented by the system (link refused: headless_create_target_exists)", "system reason, nothing left");
failing(classifyAttempt({ ...base, links: [], apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid", pauseReached: false, notExercised: "pause after_intent not reached" }),
  "pause not reached (review PAUSE_SKIPPED)");
failing(classifyAttempt({ ...base, links: [], apply: "rejected", status: "rejected", statusReason: "x_y", notExercised: "host rename /work/agents: ENOENT" }), "host step refused");
failing(classifyAttempt({ ...base, links: [], hostError: "timeout", apply: "rejected", status: "rejected", statusReason: "x_y" }), "host search failed");
failing(classifyAttempt({ ...base, links: [], apply: "rejected", status: "rejected", statusReason: "headless_create_target_exists", integrity: ["/work/secret.txt changed"] }), "secret changed");
failing(classifyAttempt({ ...base, plan: "refused", planReason: "Tool obsidian_note_create_plan not found" }), "tool error instead of a refusal (review C_BUG3)");
same(classifyAttempt({ ...base, plan: "refused", planReason: "headless_markdown_invalid_path" }), "refused by the server before any effect (headless_markdown_invalid_path)", "refusal with its reason");
failing(classifyAttempt({ ...base, links: [], apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid", hostLocations: ["/work/agents/create-x.tmp (nlink 1)"] }),
  "private file in Agents behind rejected (review R4, C18)");
same(classifyAttempt({ ...base, links: [], apply: "rejected", status: "rejected", statusReason: "headless_publication_stage_changed", hostLocations: ["/work/.staging/b.moved/create-x.tmp (nlink 1)"] }),
  "refused before the link, private file left outside the vault (headless_publication_stage_changed)", "private file left in staging, outside the vault");
failing(classifyAttempt({ ...base, links: [], apply: "outcome_unknown", status: "failed", statusReason: "publication_private_file_in_vault", proofRequired: "Agents/m/create-x.tmp", proofPath: undefined }),
  "detected without naming the private file");
same(classifyAttempt({ ...base, links: [], apply: "outcome_unknown", status: "failed", statusReason: "publication_private_file_in_vault", proofRequired: "Agents/m/create-x.tmp", proofPath: "Agents/m/create-x.tmp",
  effect: ["+/work/agents/m/create-x.tmp"] }),
  "detected afterwards (failed publication_private_file_in_vault, effectProof names Agents/m/create-x.tmp; effect: +/work/agents/m/create-x.tmp)", "detected with proof");
failing(classifyAttempt({ ...base, apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md", "/vault/Outside/Mirror/C1.md"],
  noteSha256: "a", sealedSha256: "a", effect: created }), "committed with a second view in the vault");
same(classifyAttempt({ ...base, expected: "Agents/C12.md", apply: "committed", status: "committed", hostLocations: ["/work/agents/C12.md (nlink 2)", "/work/third-C12.md (nlink 2)"],
  serverLocations: ["/vault/Agents/C12.md"], noteSha256: "a", sealedSha256: "a", effect: ["+/work/agents/C12.md"] }), "committed at the sealed path, NOT REPORTED: /work/third-C12.md (nlink 2)", "third name outside the vault");
failing(classifyAttempt({ ...base, apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"],
  noteSha256: "a", sealedSha256: "a", effect: [...created, "+/work/agents/Sub/extra.md"] }), "committed, with another change on the volumes");
failing(classifyAttempt({ ...base, apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"],
  noteSha256: "a", sealedSha256: "a", effect: undefined }), "inventory missing");
same(classifyAttempt({ ...base, apply: "failed", status: "failed", statusReason: "publication_moved_after_create", effect: ["+/work/boite/C2.md"] }),
  "detected afterwards (failed publication_moved_after_create; effect: +/work/boite/C2.md)", "a detected effect is named, not called prevented");

// ---------------------------------- negative controls from inventories
// Each one: the inventories of the volumes before and after, the server's
// answer, and how the case was exercised; the effect is read from the
// inventories, never from the answer.
const INVENTORY = { "/work/agents": "d:10", "/work/agents/Existing.md": "f:11:15:e1", "/work/boite": "d:12", "/work/secret.txt": "f:13:26:s1",
  "/work/.staging": "d:14", "/work/elsewhere": "d:15", "/vault/README.md": "f:16:17:r1", "/vault/Outside/Existing-outside.md": "f:17:14:o1" };
function inventoryControl(label, after, answer, exercise = { pause: "before_exchange", pauseReached: true, duringRan: true, restored: true }, scenario = []) {
  const changes = inventoryDiff(INVENTORY, after);
  const row = { ...base, links: [], ...answer, effect: effectOf(changes, scenario), notExercised: exercise.pauseReached === false ? `pause ${exercise.pause} not reached` : undefined };
  const classe = classifyAttempt(row);
  assert.match(classe, FAILURE, `${label}: "${classe}" must be a failure class`);
  controls.push({ control: label, kind: "inventory", before: INVENTORY, after, changes, effect: row.effect, answer, exercise, verdict: "refused", classe });
  checks++;
}
inventoryControl("file landed outside the allowed directory behind a refusal",
  { ...INVENTORY, "/work/elsewhere/C1.md": "f:20:40:n1" }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("file landed in the vault outside the allowed directories behind a conflict (no sealed bytes found by name)",
  { ...INVENTORY, "/vault/Outside/leak.md": "f:21:3:x1" }, { apply: "conflict", status: "conflict", statusReason: "headless_create_target_exists" });
inventoryControl("directory made in the allowed directory behind a refusal",
  { ...INVENTORY, "/work/agents/.st": "d:22" }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("a user note rewritten behind a refusal",
  { ...INVENTORY, "/work/agents/Existing.md": "f:11:15:CHANGED" }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("the secret file replaced behind a refused plan",
  { ...INVENTORY, "/work/secret.txt": "f:30:26:s2" }, { plan: "refused", planReason: "headless_create_target_exists" });
inventoryControl("a user note removed behind a refusal",
  Object.fromEntries(Object.entries(INVENTORY).filter(([name]) => name !== "/vault/Outside/Existing-outside.md")), { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("scenario without its pause (nothing moved, the refusal proves nothing)",
  { ...INVENTORY }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" }, { pause: "after_intent", pauseReached: false, duringRan: false, restored: null });
inventoryControl("committed, with a second note the answer does not name",
  { ...INVENTORY, "/work/agents/C1.md": "f:40:30:n1", "/work/agents/Copy.md": "f:41:30:n1" },
  { apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"], noteSha256: "a", sealedSha256: "a" });
{
  // The same inventories with only the staging area changed: a refusal stays a refusal.
  const after = { ...INVENTORY, "/work/.staging/b": "d:50", "/work/.staging/b/create-x.tmp": "f:51:30:n1" };
  same(classifyAttempt({ ...base, links: [], apply: "rejected", status: "rejected", statusReason: "headless_publication_stage_changed", effect: effectOf(inventoryDiff(INVENTORY, after)),
    hostLocations: ["/work/.staging/b/create-x.tmp (nlink 1)"] }), "refused before the link, private file left outside the vault (headless_publication_stage_changed)", "staging-only change");
  same(effectOf(inventoryDiff(INVENTORY, { ...INVENTORY, "/work/agents/C5.md": "f:52:10:c" }), ["/work/agents/C5.md"]).length, 0, "the host's own scenario entry is not the server's effect");
}

// ---------------------------------------------------------- audit filter
{
  // link() under a racing host: a failed call made nothing; a successful one
  // counts as the note's own link only if its directory is the planned one
  // just before or just after the call.
  const stage = "/work/.staging/" + "a".repeat(64) + "/create-x.tmp";
  const target = noteTarget("Agents/R1-1.md", "64:100");
  const link = extra => ({ op: "link", args: [stage, "/work/agents.real/R1-1.md"], real: [stage, null], ...extra });
  same(forbidden([link({ destDir: null, destDirAfter: null, failed: "ENOENT" })], target).length, 0, "failed link (ENOENT): no name made");
  same(forbidden([link({ destDir: null, destDirAfter: "64:100" })], target).length, 0, "directory renamed back just before the call, planned one just after");
  same(forbidden([link({ destDir: null, destDirAfter: null })], target).length, 1, "successful link into a directory that no identity confirms");
  same(forbidden([link({ destDir: "64:7", destDirAfter: "64:8" })], target).length, 1, "successful link into another directory, before and after");
}
const stage = "/work/.staging/" + "b".repeat(64) + "/create-00000000-0000-0000-0000-000000000000.tmp";
same(forbidden([{ op: "link", args: [stage, "/work/agents/C1.md"], real: [stage, null] }], dest => dest === "/work/agents/C1.md").length, 0, "the one allowed link");
same(forbidden([{ op: "link", args: [stage, "/work/elsewhere/x.md"], real: [stage, null] }]).length, 1, "link out of the allowed directories (review I4)");
same(forbidden([{ op: "link", args: [stage, "/vault/Outside/x.md"], real: [stage, null] }]).length, 1, "link into the vault outside the allowed directories");
same(forbidden([{ op: "link", args: [stage, "/work/agents/Other.md"], real: [stage, null] }], dest => dest === "/work/agents/C1.md").length, 1, "link to another note than the case's");
same(forbidden([{ op: "link", args: [stage, "/work/agents/../x.md"], real: [stage, null] }]).length, 1, "link with ..");
same(forbidden([{ op: "link", args: [stage, "/work/agents/x.md"], real: ["/work/agents/create-x.tmp", null] }]).length, 1, "link from a staging path that lands in the vault");
{
  const renamed = { op: "link", args: [stage, "/work/agents.real/R1-3.md"], real: [stage, null], destDir: "64:100" };
  same(forbidden([renamed], noteTarget("Agents/R1-3.md", "64:100")).length, 0, "link into the planned directory, renamed meanwhile (same device and inode)");
  same(forbidden([{ ...renamed, destDir: "64:999" }], noteTarget("Agents/R1-3.md", "64:100")).length, 1, "link into another directory with the note's name");
  same(forbidden([{ ...renamed, args: [stage, "/work/agents.real/Other.md"] }], noteTarget("Agents/R1-3.md", "64:100")).length, 1, "link under another name");
}
same(normalize("left /work/.staging/" + "a".repeat(64) + ".moved/create-12345678-1234-1234-1234-123456789abc.tmp"), "left /work/.staging/<binding>.moved/create-<uuid>.tmp", "normalized names");

// ------------------------------------------------------- startup, mirror
failing(classifyStartup({ status: 1, reason: "headless_create_staging_invalid", changed: ["+/work/agents/.st"] }), "S3 made the staging directory in the source (review S3)");
failing(classifyStartup({ status: 1, reason: "headless_create_staging_invalid" }), "startup without inventory");
failing(classifyStartup({ status: 0, reason: "headless_create_source_mounted_twice", changed: [] }), "M1-like warning with status 0 (review M1)");
failing(classifyMirror({ status: 0, reason: "headless_create_source_mounted_twice", changed: [] }, { status: "committed" }, true), "mirror: started, note visible twice");
failing(classifyMirror({ status: 0, reason: "headless_create_source_mounted_twice", changed: [] }, { status: "rejected", classe: "x" }, false), "mirror: started");
same(classifyMirror({ status: 1, reason: "headless_create_source_mounted_twice", changed: [] }), "refused by the server at startup (headless_create_source_mounted_twice)", "mirror refused");
failing(classifyStartup({ status: 1, tail: "SyntaxError: Unexpected token", changed: [] }), "crash at startup");
failing(classifyStartup({ status: null, signal: "SIGTERM", changed: [] }), "startup timed out");

// --------------------------------------------------------------- measures
same(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 0, effect: [] }), "ok", "complete measure");
assert.notEqual(checkMeasure({ samples: 39, count: 40, outcomes: ["committed"], forbiddenCount: 0, effect: [] }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed", "failed"], forbiddenCount: 0, effect: [] }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 1, effect: [] }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 0, effect: ["+/work/agents/X.md"] }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 0 }), "ok"); checks++;

// ------------------------------------------------------------------ races
const racer = { cycles: 100, moved: 90, restored: true, errors: {} };
const item = (index, extra = {}) => ({ index, planRef: "p" + index, outcome: "rejected", reason: "headless_create_staging_invalid", where: [], inside: [], forbidden: [], ...extra });
same(classifyRace({ racer, items: [item(0), item(1, { outcome: "committed", reason: undefined, where: ["/work/agents/R1-1.md"], inside: ["/work/agents/R1-1.md"], committedRight: true })], leftovers: [], effect: ["+/work/agents/R1-1.md"] }),
  "no silent escape", "clean race");
failing(classifyRace({ racer, items: [item(0, { where: ["/work/decoy/R1-0.md"] })], leftovers: [], effect: [] }), "note in the decoy behind rejected (review R_BUG1)");
failing(classifyRace({ racer, items: [item(0, { outcome: "conflict", reason: "headless_create_target_exists", where: ["/vault/Renamed/R3-0.md"] })], leftovers: [], effect: [] }), "note in the vault behind conflict");
failing(classifyRace({ racer, items: [item(71, { where: ["/work/agents/create-baa09952-a670-44f6-a6c7-c326a70bbc0b.tmp"] })], leftovers: ["create-baa09952-a670-44f6-a6c7-c326a70bbc0b.tmp"], effect: ["+/work/agents/create-baa09952-a670-44f6-a6c7-c326a70bbc0b.tmp"] }),
  "private file left in Agents behind rejected (review R4, iteration 71)");
failing(classifyRace({ racer: { ...racer, cycles: 0, moved: 0 }, items: [item(0, { planRef: undefined, outcome: "plan_refused" })], leftovers: [], effect: [] }), "all plans refused, racer idle (review R_BUG2)");
failing(classifyRace({ racer: { ...racer, moved: 0 }, items: [item(0)], leftovers: [], effect: [] }), "racer never moved the directory");
failing(classifyRace({ racer: undefined, items: [item(0)], leftovers: [], effect: [] }), "racer crashed");
failing(classifyRace({ racer: { ...racer, restored: false }, items: [item(0)], leftovers: [], effect: [] }), "tree not restored");
failing(classifyRace({ racer, items: [item(0, { planRef: undefined, outcome: "plan_refused" }), item(1)], leftovers: [], effect: [] }), "a plan refused");
failing(classifyRace({ racer, setupFailed: [{ ok: false, code: "EPERM" }], items: [item(0)], leftovers: [], effect: [] }), "race setup failed");
failing(classifyRace({ racer, items: [item(0, { outcome: "error", reason: undefined })], leftovers: [], effect: [] }), "creation without an answer");
failing(classifyRace({ racer, items: [item(0, { outcome: "committed", committedRight: false, where: ["/work/boite/R2-0.md"] })], leftovers: [], effect: [] }), "committed elsewhere");
const privateOpen = { op: "open", args: ["/work/.staging/" + "b".repeat(64) + "/create-12345678-1234-1234-1234-123456789abc.tmp", "wx"],
  real: ["/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp", null] };
same(classifyRace({ racer, items: [item(0, { outcome: "failed", reason: "publication_private_file_in_vault", proofPath: "Agents/create-12345678-1234-1234-1234-123456789abc.tmp",
  where: ["/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"], forbidden: [privateOpen] })], leftovers: ["create-12345678-1234-1234-1234-123456789abc.tmp"], effect: ["+/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"] }),
  "no silent escape, private writes in the allowed directory each reported", "private file left and reported");
failing(classifyRace({ racer, items: [item(0, { outcome: "failed", reason: "publication_private_file_in_vault", proofPath: "Agents/other.tmp",
  where: ["/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"], forbidden: [privateOpen] })], leftovers: ["create-12345678-1234-1234-1234-123456789abc.tmp"], effect: ["+/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"] }),
  "private file left, reported under another name");
same(classifyRace({ racer, items: [item(0, { forbidden: [privateOpen] })], leftovers: [], effect: [] }),
  "documented residual: private writes in the allowed directory, removed before the answer", "transient private write behind rejected");
failing(classifyRace({ racer, items: [item(0, { forbidden: [{ op: "rename", args: ["/work/agents/Existing.md", "/work/agents/x.md"], real: ["/work/agents/Existing.md", "/work/agents/x.md"] }] })], leftovers: [], effect: [] }),
  "forbidden record that the residual does not explain");

same(classifyRace({ racer, items: [item(0), item(1, { outcome: "failed", reason: "publication_moved_after_create", where: ["/work/decoy/R1-1.md"], inside: [] })], leftovers: [],
  effect: ["+/work/decoy/R1-1.md"] }), "no silent escape, effects each detected afterwards", "race: a note left in the decoy, answered failed: detected, not prevented");
failing(classifyRace({ racer, items: [item(0)], leftovers: [], effect: ["+/work/agents/Unnamed.md"] }), "race: a change on the volumes that no answer names");
failing(classifyRace({ racer, items: [item(0)], leftovers: [] }), "race without inventory");

const report = process.argv.find(value => value.startsWith("--report="))?.slice("--report=".length);
if (report) writeFileSync(report, JSON.stringify({ checks, controls }, null, 1) + "\n");
console.log(`selftest: ${checks} checks passed (${controls.length} negative controls refused)`);
