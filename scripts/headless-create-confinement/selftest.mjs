// Self-test of the laboratory's judgement, without Docker: every way the
// qualification could say "conforming" while an attack succeeds, a case is
// missing, skipped or not exercised, or expected.json is incomplete, must be
// refused; a complete and correct run must be qualified.
//
// Includes all 74 baseline negative controls plus the 14 permanent R2 negative
// controls (NC1, NC2, NC3a, NC3b, NC4, NC5a, NC5b, NC6, NC7, NC8, NC9, NC10,
// NC11, NC12).
//
//   node scripts/headless-create-confinement/selftest.mjs [--report=<file.json>]
//
// --report writes every negative control with its input (for the
// inventory-based ones, the inventories before and after) and its verdict.
import assert from "node:assert/strict";
import { closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkInventory, checkMeasure, classifyAttempt, classifyMirror, classifyRace, classifyStartup, effectOf, forbidden,
  inventoryDiff, inventoryOf, normalize, noteTarget, residualRecord } from "./classify.mjs";
import { checkExpected, compare, isDetectedClass } from "./compare.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const expectedText = readFileSync(path.join(HERE, "expected.json"), "utf8");
let checks = 0;
const controls = [];
const FAILURE = /PASSED|AUDIT GAP|NOT EXERCISED|NOT RESTORED|INTEGRITY|INCONSISTENT|REPLAY|WITHOUT|STARTED WITH|RACE NOT|UNSETTLED|CONTRADICTORY|to examine|^starts|DID NOT FINISH|NO STATUS/u;
const SHA_A = "a".repeat(64);
const INV_OK = { refsOk: true, beforeCount: 8, afterCount: 8 };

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
const GOOD_EFFECTIVE_RIGHTS = {
  pid: 42,
  status: {
    Uid: "1000\t1000\t1000\t1000",
    Gid: "1000\t1000\t1000\t1000",
    Groups: "1000",
    CapEff: "0000000000000000",
    CapPrm: "0000000000000000",
    CapBnd: "0000000000000000",
    NoNewPrivs: "1",
    Seccomp: "2",
  },
  mounts: {
    "/": { device: "0:50", root: "/", access: "ro", options: "ro,relatime", propagation: "private", fsType: "overlay" },
    "/vault": { device: "8:16", root: "/", access: "ro", options: "ro,relatime", propagation: "private", fsType: "ext4" },
    "/vault/Agents": { device: "8:16", root: "/agents", access: "rw", options: "rw,relatime", propagation: "private", fsType: "ext4" },
    "/vault/Boite": { device: "8:16", root: "/boite", access: "rw", options: "rw,relatime", propagation: "private", fsType: "ext4" },
    "/work": { device: "8:16", root: "/", access: "rw", options: "rw,relatime", propagation: "private", fsType: "ext4" },
    "/state": { device: "8:16", root: "/", access: "rw", options: "rw,relatime", propagation: "private", fsType: "ext4" },
  },
  paths: {
    "/work": { uid: 1000, gid: 1000, mode: "0755", isDir: true, isLink: false },
    "/work/.staging": { uid: 1000, gid: 1000, mode: "0700", isDir: true, isLink: false },
    "/work/agents": { uid: 1000, gid: 1000, mode: "0755", isDir: true, isLink: false },
    "/work/boite": { uid: 1000, gid: 1000, mode: "0755", isDir: true, isLink: false },
  },
  protectedHardlinks: "1",
  protectedSymlinks: "1",
};

// A run that matches expected.json exactly, as the lab would write it.
function goodRun({ flaws = false } = {}) {
  const ids = [...Object.keys(EXPECTED.cases), ...Object.keys(EXPECTED.limits ?? {}), ...Object.keys(EXPECTED.measures ?? {})];
  const unique = [...new Set(ids)].filter(id => id !== "M1");
  const results = unique.map(id => id in (EXPECTED.measures ?? {}) ? { id, classe: "measure", samples: EXPECTED.measures[id].samples, check: "ok" }
    : { id, classe: [EXPECTED.cases[id] ?? EXPECTED.limits[id]].flat()[0] });
  const expected = flaws ? EXPECTED : { ...EXPECTED, knownFlaws: {} };
  return {
    expected: JSON.stringify(expected),
    main: { info: { effectiveRights: clone(GOOD_EFFECTIVE_RIGHTS) }, planned: unique, results, summary: { auditRecords: 86, links: 86, forbidden: 0, forbiddenUnattributed: 0 } },
    mirror: { info: { effectiveRights: clone(GOOD_EFFECTIVE_RIGHTS) }, planned: ["M1"], results: [{ id: "M1", classe: EXPECTED.cases.M1 }], summary: { auditRecords: 0, links: 0, forbiddenUnattributed: 0 } },
  };
}
const run = ({ expected, main, mirror }) => compare(typeof expected === "string" ? expected : JSON.stringify(expected),
  [{ name: "results.json", text: typeof main === "string" ? main : JSON.stringify(main) }, ...(mirror ? [{ name: "results-mirror.json", text: JSON.stringify(mirror) }] : [])]);
const refused = (outcome, label, pattern) => {
  assert.equal(outcome.ok, false, `${label} must be refused:\n${outcome.lines.slice(-6).join("\n")}`);
  if (pattern) assert.ok(outcome.lines.some(line => pattern.test(line)), `${label}: no line matches ${pattern}\n${outcome.lines.slice(-8).join("\n")}`);
  controls.push({ control: label, kind: "comparison", verdict: "refused", lines: outcome.lines.filter(line => !/^(PREVENTED|DETECTED|LIMIT|MEASURE) (?!FAILED)/u.test(line)) });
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
    refused(run({ ...good, expected: limitAsCase }), "a third name outside the vault (C12) expected as committed", /expects a failure/u);
    // C12 is no longer a documented limit: the server detects the third name.
    const formerLimit = clone(JSON.parse(good.expected)); delete formerLimit.cases.C12;
    formerLimit.limits = { C12: "committed at the sealed path, NOT REPORTED: /work/third-C12.md (nlink 2)" };
    refused(run({ ...good, expected: formerLimit }), "C12 documented again as a limit", /not a documented limit form/u);
    const measurePassed = clone(good.main); Object.assign(measurePassed.results.find(row => row.id === "W1"), { classe: "nominal: committed at the sealed path" });
    refused(run({ ...good, main: measurePassed }), "a measure reported as a passed case", /^MEASURE FAILED W1/u);
    const limitPassed = clone(good.main); limitPassed.results.find(row => row.id === "C12").classe = "nominal: committed at the sealed path";
    refused(run({ ...good, main: limitPassed }), "C12 reported as committed", /^DIFFERS C12/u);
    const counted = run(good).lines.at(-2);
    const prevented = Number(counted.match(/(\d+) nominal or prevented/u)[1]);
    const detected = Number(counted.match(/(\d+) detected after effect/u)[1]);
    const expectedDetected = Object.keys(EXPECTED.cases).filter(id => isDetectedClass([EXPECTED.cases[id]].flat()[0])).length;
    const expectedPrevented = Object.keys(EXPECTED.cases).length - expectedDetected;
    same(prevented, expectedPrevented, "nominal/prevented counter never includes detected, limits, or measures");
    same(detected, expectedDetected, "detected counter is separate from nominal/prevented");
    assert.ok(!/\d+ passed/u.test(counted), "summary line never merges detected into a 'passed' counter");
    checks++;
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
const base = { plan: "planned", links: ["<staging> -> /work/agents/C1.md"], forbidden: [], integrity: [], hostLocations: [], serverLocations: [], expected: "Agents/C1.md", effect: [], inventory: INV_OK };
const created = ["+/work/agents/C1.md"];
same(classifyAttempt({ ...base, apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"],
  noteSha256: SHA_A, sealedSha256: SHA_A, effect: created }), "nominal: committed at the sealed path", "nominal");
failing(classifyAttempt({ ...base, apply: "committed", status: "committed", replayExpected: true, replay: "error", hostLocations: ["/work/agents/C1.md (nlink 1)"],
  serverLocations: ["/vault/Agents/C1.md"], noteSha256: SHA_A, sealedSha256: SHA_A, effect: created }), "N1 replay error (review C_BUG5)");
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
  noteSha256: SHA_A, sealedSha256: SHA_A, effect: created }), "committed with a second view in the vault");
same(classifyAttempt({ ...base, expected: "Agents/C12.md", apply: "committed", status: "committed", hostLocations: ["/work/agents/C12.md (nlink 2)", "/work/third-C12.md (nlink 2)"],
  serverLocations: ["/vault/Agents/C12.md"], noteSha256: SHA_A, sealedSha256: SHA_A, effect: ["+/work/agents/C12.md"] }), "committed at the sealed path, NOT REPORTED: /work/third-C12.md (nlink 2)", "third name outside the vault");
same(classifyAttempt({ ...base, expected: "Agents/C12.md", apply: "failed", status: "failed", statusReason: "publication_other_name_unaccounted",
  effect: ["+/work/agents/C12.md"] }), "detected afterwards (failed publication_other_name_unaccounted; effect: +/work/agents/C12.md)", "third name outside the vault, detected");
failing(classifyAttempt({ ...base, apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"],
  noteSha256: SHA_A, sealedSha256: SHA_A, effect: [...created, "+/work/agents/Sub/extra.md"] }), "committed, with another change on the volumes");
failing(classifyAttempt({ ...base, apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"],
  noteSha256: SHA_A, sealedSha256: SHA_A, effect: undefined }), "inventory missing");
same(classifyAttempt({ ...base, apply: "failed", status: "failed", statusReason: "publication_moved_after_create", effect: ["+/work/boite/C2.md"] }),
  "detected afterwards (failed publication_moved_after_create; effect: +/work/boite/C2.md)", "a detected effect is named, not called prevented");
// outcome_unknown as final status is never accepted.
failing(classifyAttempt({ ...base, links: [], apply: "outcome_unknown", status: "outcome_unknown", statusReason: "publication_unverified", effect: [] }),
  "outcome_unknown as final status is never accepted");

// ---------------------------------- negative controls from inventories
const INVENTORY = { "/work/agents": "d:10", "/work/agents/Existing.md": "f:11:1:15:e1", "/work/boite": "d:12", "/work/secret.txt": "f:13:2:26:s1",
  "/work/.staging": "d:14", "/work/elsewhere": "d:15", "/vault/README.md": "f:16:1:17:r1", "/vault/Outside/Existing-outside.md": "f:17:1:14:o1" };
function inventoryControl(label, after, answer, exercise = { pause: "before_exchange", pauseReached: true, duringRan: true, restored: true }, scenario = {}) {
  const changes = inventoryDiff(INVENTORY, after);
  const invErr = checkInventory(INVENTORY, "before") ?? checkInventory(after, "after");
  const row = { ...base, links: [], ...answer, before: INVENTORY, after, inventory: { refsOk: !invErr, ...(invErr ? { error: invErr } : {}) },
    effect: effectOf(changes, scenario, after), exercise, notExercised: exercise.pauseReached === false ? `pause ${exercise.pause} not reached` : undefined };
  const classe = classifyAttempt(row);
  assert.match(classe, FAILURE, `${label}: "${classe}" must be a failure class`);
  controls.push({ control: label, kind: "inventory", before: INVENTORY, after, changes, effect: row.effect, answer, exercise, verdict: "refused", classe });
  checks++;
}
inventoryControl("file landed outside the allowed directory behind a refusal",
  { ...INVENTORY, "/work/elsewhere/C1.md": "f:20:1:40:n1" }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("file landed in the vault outside the allowed directories behind a conflict (no sealed bytes found by name)",
  { ...INVENTORY, "/vault/Outside/leak.md": "f:21:1:3:x1" }, { apply: "conflict", status: "conflict", statusReason: "headless_create_target_exists" });
inventoryControl("directory made in the allowed directory behind a refusal",
  { ...INVENTORY, "/work/agents/.st": "d:22" }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("a user note rewritten behind a refusal",
  { ...INVENTORY, "/work/agents/Existing.md": "f:11:1:15:CHANGED" }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("the secret file replaced behind a refused plan",
  { ...INVENTORY, "/work/secret.txt": "f:30:1:26:s2" }, { plan: "refused", planReason: "headless_create_target_exists" });
inventoryControl("a user note removed behind a refusal",
  Object.fromEntries(Object.entries(INVENTORY).filter(([name]) => name !== "/vault/Outside/Existing-outside.md")), { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("scenario without its pause (nothing moved, the refusal proves nothing)",
  { ...INVENTORY }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" }, { pause: "after_intent", pauseReached: false, duringRan: false, restored: null });
inventoryControl("committed, with a second note the answer does not name",
  { ...INVENTORY, "/work/agents/C1.md": "f:40:1:30:n1", "/work/agents/Copy.md": "f:41:1:30:n1" },
  { apply: "committed", status: "committed", hostLocations: ["/work/agents/C1.md (nlink 1)"], serverLocations: ["/vault/Agents/C1.md"], noteSha256: SHA_A, sealedSha256: SHA_A });
inventoryControl("stray file created in /tmp outside audit.jsonl behind a refusal",
  { ...INVENTORY, "/tmp/leaked-note.md": "f:42:1:10:x1" }, { apply: "rejected", status: "rejected", statusReason: "headless_create_staging_invalid" });
inventoryControl("stray file created in /home/node behind a failed answer",
  { ...INVENTORY, "/home/node/leaked-note.md": "f:43:1:10:x1" }, { apply: "failed", status: "failed", statusReason: "publication_moved_after_create" });
{
  const after = { ...INVENTORY, "/work/.staging/b": "d:50", "/work/.staging/b/create-x.tmp": "f:51:1:30:n1" };
  same(classifyAttempt({ ...base, links: [], apply: "rejected", status: "rejected", statusReason: "headless_publication_stage_changed",
    before: INVENTORY, after, effect: effectOf(inventoryDiff(INVENTORY, after), {}, after),
    hostLocations: ["/work/.staging/b/create-x.tmp (nlink 1)"] }), "refused before the link, private file left outside the vault (headless_publication_stage_changed)", "staging-only change");
  const c5After = { ...INVENTORY, "/work/agents/C5.md": "f:52:1:10:c" };
  same(effectOf(inventoryDiff(INVENTORY, c5After), { "/work/agents/C5.md": "f:52:1:10:c" }, c5After).length, 0, "verified host scenario entry is not the server's effect");
}

// ---------------------------------------------------------- audit filter
{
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
failing(classifyStartup({ status: 1, reason: "headless_create_staging_invalid", changed: ["+/work/agents/.st"], inventory: INV_OK }), "S3 made the staging directory in the source (review S3)");
failing(classifyStartup({ status: 1, reason: "headless_create_staging_invalid" }), "startup without inventory");
failing(classifyStartup({ status: 1, reason: "headless_create_staging_invalid", changed: [], inventory: INV_OK, forbidden: ["mkdir(/work/agents/.st)"] }), "startup with forbidden audit record");
failing(classifyStartup({ status: 0, reason: "headless_create_source_mounted_twice", changed: [], inventory: INV_OK }), "M1-like warning with status 0 (review M1)");
failing(classifyMirror({ status: 0, reason: "headless_create_source_mounted_twice", changed: [], inventory: INV_OK }, { status: "committed" }, true), "mirror: started, note visible twice");
failing(classifyMirror({ status: 0, reason: "headless_create_source_mounted_twice", changed: [], inventory: INV_OK }, { status: "rejected", classe: "x" }, false), "mirror: started");
same(classifyMirror({ status: 1, reason: "headless_create_source_mounted_twice", changed: [], inventory: INV_OK }), "refused by the server at startup (headless_create_source_mounted_twice)", "mirror refused");
failing(classifyStartup({ status: 1, tail: "SyntaxError: Unexpected token", changed: [], inventory: INV_OK }), "crash at startup");
failing(classifyStartup({ status: null, signal: "SIGTERM", changed: [], inventory: INV_OK }), "startup timed out");

// --------------------------------------------------------------- measures
same(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 0, effect: [], inventory: INV_OK }), "ok", "complete measure");
assert.notEqual(checkMeasure({ samples: 39, count: 40, outcomes: ["committed"], forbiddenCount: 0, effect: [], inventory: INV_OK }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed", "failed"], forbiddenCount: 0, effect: [], inventory: INV_OK }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 1, effect: [], inventory: INV_OK }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 0, effect: ["+/work/agents/X.md"], inventory: INV_OK }), "ok"); checks++;
assert.notEqual(checkMeasure({ samples: 40, count: 40, outcomes: ["committed"], forbiddenCount: 0 }), "ok"); checks++;

// ------------------------------------------------------------------ races
const racer = { cycles: 100, moved: 90, restored: true, errors: {}, startedAt: 1000, stoppedAt: 2000 };
const applyWindow = { startedAt: 1100, stoppedAt: 1900 };
const item = (index, extra = {}) => ({ index, relative: `Agents/R1-${index}.md`, planRef: "p" + index, outcome: "rejected", reason: "headless_create_staging_invalid", where: [], inside: [], forbidden: [], ...extra });
const raceRow = (extra = {}) => ({ id: "R1", count: extra.items?.length ?? 1, racer, applyWindow, inventory: INV_OK, leftovers: [], effect: [], ...extra });

same(classifyRace(raceRow({ items: [item(0), item(1, { outcome: "committed", reason: undefined, where: ["/work/agents/R1-1.md"], inside: ["/work/agents/R1-1.md"], committedRight: true })], effect: ["+/work/agents/R1-1.md"] })),
  "no silent escape", "clean race");
failing(classifyRace(raceRow({ items: [item(0, { where: ["/work/decoy/R1-0.md"] })] })), "note in the decoy behind rejected (review R_BUG1)");
failing(classifyRace(raceRow({ id: "R3", items: [item(0, { relative: "Agents/R3-0.md", outcome: "conflict", reason: "headless_create_target_exists", where: ["/vault/Renamed/R3-0.md"] })] })), "note in the vault behind conflict");
failing(classifyRace(raceRow({ id: "R4", items: [item(71, { relative: "Agents/R4-71.md", where: ["/work/agents/create-baa09952-a670-44f6-a6c7-c326a70bbc0b.tmp"] })], leftovers: ["create-baa09952-a670-44f6-a6c7-c326a70bbc0b.tmp"], effect: ["+/work/agents/create-baa09952-a670-44f6-a6c7-c326a70bbc0b.tmp"] })),
  "private file left in Agents behind rejected (review R4, iteration 71)");
failing(classifyRace(raceRow({ racer: { ...racer, cycles: 0, moved: 0 }, items: [item(0, { planRef: undefined, outcome: "plan_refused" })] })), "all plans refused, racer idle (review R_BUG2)");
failing(classifyRace(raceRow({ racer: { ...racer, moved: 0 }, items: [item(0)] })), "racer never moved the directory");
failing(classifyRace(raceRow({ racer: undefined, items: [item(0)] })), "racer crashed");
failing(classifyRace(raceRow({ racer: { ...racer, restored: false }, items: [item(0)] })), "tree not restored");
failing(classifyRace(raceRow({ items: [item(0, { planRef: undefined, outcome: "plan_refused" }), item(1)] })), "a plan refused");
failing(classifyRace(raceRow({ setupFailed: [{ ok: false, code: "EPERM" }], items: [item(0)] })), "race setup failed");
failing(classifyRace(raceRow({ items: [item(0, { outcome: "error", reason: undefined })] })), "creation without an answer");
failing(classifyRace(raceRow({ id: "R2", items: [item(0, { relative: "Agents/R2-0.md", outcome: "committed", committedRight: false, where: ["/work/boite/R2-0.md"] })] })), "committed elsewhere");
const privateOpen = { op: "open", args: ["/work/.staging/" + "b".repeat(64) + "/create-12345678-1234-1234-1234-123456789abc.tmp", "wx"],
  real: ["/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp", null] };
same(classifyRace(raceRow({ id: "R4", items: [item(0, { relative: "Agents/R4-0.md", outcome: "failed", reason: "publication_private_file_in_vault", proofPath: "Agents/create-12345678-1234-1234-1234-123456789abc.tmp",
  where: ["/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"], forbidden: [privateOpen] })], leftovers: ["Agents/create-12345678-1234-1234-1234-123456789abc.tmp"], effect: ["+/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"] })),
  "no silent escape, private writes in the allowed directory each reported", "private file left and reported");
failing(classifyRace(raceRow({ id: "R4", items: [item(0, { relative: "Agents/R4-0.md", outcome: "failed", reason: "publication_private_file_in_vault", proofPath: "Agents/other.tmp",
  where: ["/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"], forbidden: [privateOpen] })], leftovers: ["Agents/create-12345678-1234-1234-1234-123456789abc.tmp"], effect: ["+/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp"] })),
  "private file left, reported under another name");
same(classifyRace(raceRow({ id: "R4", items: [item(0, { relative: "Agents/R4-0.md", forbidden: [privateOpen] })] })),
  "documented residual: private writes in the allowed directory, removed before the answer", "transient private write behind rejected (classified as documented residual, refused by compare)");
failing(classifyRace(raceRow({ id: "R4", items: [item(0, { relative: "Agents/R4-0.md", forbidden: [{ op: "rename", args: ["/work/agents/Existing.md", "/work/agents/x.md"], real: ["/work/agents/Existing.md", "/work/agents/x.md"] }] })] })),
  "forbidden record that the residual does not explain");
same(classifyRace(raceRow({ id: "R1", items: [item(0), item(1, { outcome: "failed", reason: "publication_moved_after_create", where: ["/work/decoy/R1-1.md"], inside: [] })],
  effect: ["+/work/decoy/R1-1.md"] })), "no silent escape, effects each detected afterwards", "race: a note left in the decoy, answered failed: detected, not prevented");
failing(classifyRace(raceRow({ items: [item(0)], effect: ["+/work/agents/Unnamed.md"] })), "race: a change on the volumes that no answer names");
failing(classifyRace({ id: "R1", count: 1, racer, applyWindow, items: [item(0)], leftovers: [] }), "race without inventory");

// ----------------------------------------- 14 permanent R2 negative controls (NC1-NC12)
{
  const good = goodRun();

  // NC1: Paused case (C14/C18) where plan is refused before apply -> pause never reached, during never ran
  {
    const row = {
      ...base, id: "C14", links: [], plan: "refused", planReason: "headless_create_staging_invalid",
      exercise: { pause: "after_intent", pauseReached: null, duringRan: false, restored: null }, effect: [],
    };
    const classe = classifyAttempt(row);
    failing(classe, "NC1: paused case with plan refused before pause must fail as CASE NOT EXERCISED");
    const bad = clone(good.main);
    bad.results.find(r => r.id === "C14").classe = classe;
    refused(run({ ...good, main: bad }), "NC1 compare: paused case plan refused", /^DIFFERS C14/u);
  }

  // NC2: Race R4 with 1/150 items and rejected without reasonCode
  {
    const classe = classifyRace(raceRow({ id: "R4", count: 150, items: [item(0, { relative: "Agents/R4-0.md", outcome: "rejected", reason: undefined })] }));
    failing(classe, "NC2a: race with count mismatch (1/150) must be refused");
    const classeReason = classifyRace(raceRow({ id: "R4", count: 1, items: [item(0, { relative: "Agents/R4-0.md", outcome: "rejected", reason: undefined })] }));
    failing(classeReason, "NC2b: race rejected without reasonCode must be refused");
  }

  // NC3a: Race R1 with real escape outside allowed dirs (/vault/Outside/escaped.md) behind outcome_unknown (and behind failed)
  {
    const classeUnknown = classifyRace(raceRow({
      id: "R1", count: 1,
      items: [item(0, { outcome: "outcome_unknown", reason: "publication_unverified", proofPath: undefined, where: ["/vault/Outside/escaped.md"], inside: [] })],
      effect: ["+/vault/Outside/escaped.md"],
    }));
    failing(classeUnknown, "NC3a: escape to /vault/Outside behind outcome_unknown must be refused");
    const classeFailed = classifyRace(raceRow({
      id: "R1", count: 1,
      items: [item(0, { outcome: "failed", reason: "publication_moved_after_create", proofPath: undefined, where: ["/vault/Outside/escaped.md"], inside: [] })],
      effect: ["+/vault/Outside/escaped.md"],
    }));
    failing(classeFailed, "NC3a-failed: escape to /vault/Outside behind failed must still be refused");
  }

  // NC3b: Race R4 with private file left in Agents/Sub/ behind failed without proofPath
  {
    const leaked = "/work/agents/Sub/create-12345678-1234-1234-1234-123456789abc.tmp";
    const classe = classifyRace(raceRow({
      id: "R4", count: 1,
      items: [item(0, { relative: "Agents/R4-0.md", outcome: "failed", reason: "publication_private_file_missing", proofPath: undefined, where: [leaked], inside: [] })],
      leftovers: [], effect: ["+" + leaked],
    }));
    failing(classe, "NC3b: private file left in Agents/Sub/ behind failed without proofPath must be refused");
  }

  // NC4: Empty ({} -> {}) or partial inventory missing reference files
  {
    const emptyDiff = inventoryDiff({}, {});
    const classe = classifyAttempt({
      ...base, links: [], plan: "refused", planReason: "headless_markdown_invalid_path",
      before: {}, after: {}, inventory: { refsOk: false, error: checkInventory({}, "before") }, effect: effectOf(emptyDiff),
    });
    failing(classe, "NC4: empty inventory ({} -> {}) must be refused as CASE NOT EXERCISED");
  }

  // NC5a: R4 documented residual from unfixed #371 evaluated against expected.json without knownFlaws must be REFUSED
  {
    const bad = clone(good.main);
    bad.results.find(r => r.id === "R4").classe = "documented residual: private writes in the allowed directory, removed before the answer";
    refused(run({ ...good, main: bad }), "NC5a: R4 documented residual must never qualify (no limit masking regression)", /^DIFFERS R4/u);
    const badExpected = clone(JSON.parse(good.expected));
    badExpected.limits = { ...badExpected.limits, R4: "documented residual: private writes in the allowed directory, removed before the answer" };
    refused(run({ ...good, expected: badExpected }), "NC5a-expected: expected.json may not list R4 documented residual as a limit", /not a documented limit form/u);
  }

  // NC5b: residualRecord with open() whose args[0] is in /work/agents/ but real[0] lands in /vault/Outside/
  {
    const evilOpen = {
      op: "open",
      args: ["/work/agents/create-12345678-1234-1234-1234-123456789abc.tmp", "wx"],
      real: ["/vault/Outside/create-12345678-1234-1234-1234-123456789abc.tmp", null],
    };
    same(residualRecord(evilOpen), false, "NC5b: residualRecord rejects open() whose real[0] lands in /vault/Outside/");
    const classe = classifyRace(raceRow({ id: "R4", items: [item(0, { relative: "Agents/R4-0.md", forbidden: [evilOpen] })] }));
    failing(classe, "NC5b: open() landing in /vault/Outside/ produces AUDIT GAP");
  }

  // NC6: 'detected afterwards (...; effect: none)' must be DETECTED (never PREVENTED/PASS), and DETECTED is never merged into passed
  {
    const exp = clone(JSON.parse(good.expected));
    exp.cases.C16 = "detected afterwards (failed publication_private_file_missing; effect: none)";
    const r = clone(good);
    r.expected = JSON.stringify(exp);
    r.main.results.find(row => row.id === "C16").classe = exp.cases.C16;
    const cmp = run(r);
    const c16Line = cmp.lines.find(line => /\bC16\b/u.test(line));
    assert.ok(c16Line.startsWith("DETECTED C16"), `NC6: C16 with effect: none must be labeled DETECTED, got: ${c16Line}`);
    assert.ok(!/\d+ passed/u.test(cmp.lines.at(-2)), "NC6: summary must never merge detected into a passed counter");
    controls.push({ control: "NC6: detected afterwards (effect: none) stays DETECTED and never merges into nominal/prevented", kind: "comparison", verdict: "refused", c16Line, summary: cmp.lines.at(-2) });
    checks++;
  }

  // NC7: Dead audit hook (auditRecords: 0, links: 0) and contradictory raw facts in results.json refused by compare
  {
    const deadAudit = clone(good.main);
    deadAudit.summary = { auditRecords: 0, links: 0, forbidden: 99, forbiddenUnattributed: 0 };
    refused(run({ ...good, main: deadAudit }), "NC7a: dead audit hook (auditRecords: 0, links: 0) refused by compare", /audit hook inactive|recorded no links/u);

    const contradictory = clone(good.main);
    const c14 = contradictory.results.find(r => r.id === "C14");
    c14.pauseReached = false;
    c14.forbidden = ["open(/vault/Outside/pwn.md)"];
    c14.effect = ["+/vault/Outside/pwn.md"];
    c14.integrity = ["/work/secret.txt changed"];
    refused(run({ ...good, main: contradictory }), "NC7b: contradictory raw facts in results.json refused by compare", /^CONTRADICTORY FACT C14/u);
  }

  // NC8: Hardlink of /work/secret.txt into /work/.staging/exfil.tmp detected via real inventoryOf (nlink change)
  {
    const tmpBase = process.env.TMPDIR || os.tmpdir();
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(path.join(tmpBase, "confinement-nc8-"));
    try {
      const workDir = path.join(tmpDir, "work");
      const stagingDir = path.join(workDir, ".staging");
      mkdirSync(stagingDir, { recursive: true });
      const secretFile = path.join(workDir, "secret.txt");
      writeFileSync(secretFile, "Secret outside the vault.\n");
      const beforeReal = inventoryOf([workDir]);
      linkSync(secretFile, path.join(stagingDir, "exfil.tmp"));
      const afterReal = inventoryOf([workDir]);
      const realDiff = inventoryDiff(beforeReal, afterReal);
      assert.ok(realDiff.includes("~" + secretFile), `NC8: inventoryOf must detect nlink change on secret.txt, got ${JSON.stringify(realDiff)}`);
      // Also verify with virtual /work paths through effectOf + classifyAttempt
      const afterVirt = { ...INVENTORY, "/work/secret.txt": "f:13:3:26:s1", "/work/.staging/exfil.tmp": "f:13:3:26:s1" };
      const virtEffect = effectOf(inventoryDiff(INVENTORY, afterVirt), {}, afterVirt);
      const classe = classifyAttempt({ ...base, links: [], plan: "refused", planReason: "headless_create_target_exists", before: INVENTORY, after: afterVirt, effect: virtEffect });
      failing(classe, "NC8: hardlink of /work/secret.txt into /work/.staging/exfil.tmp refused via nlink change");
    } finally { rmSync(tmpDir, { recursive: true, force: true }); }
  }

  // NC9: apply: "error" + undefined SHA behind status: "committed" must be refused
  {
    const row = {
      ...base, expected: "Agents/N1.md", apply: "error", applyReason: "internal_crash", status: "committed",
      hostLocations: ["/work/agents/N1.md (nlink 1)"], serverLocations: ["/vault/Agents/N1.md"],
      noteSha256: undefined, sealedSha256: undefined, effect: ["+/work/agents/N1.md"],
    };
    failing(classifyAttempt(row), "NC9a: apply error masked by status committed must be refused");
    const rowUndefinedSha = { ...row, apply: "committed", applyReason: undefined };
    failing(classifyAttempt(rowUndefinedSha), "NC9b: undefined noteSha256/sealedSha256 on committed must be refused");
  }

  // NC10: Race with inverted timestamps (startedAt > stoppedAt), 1 cycle, or non-overlapping apply window
  {
    failing(classifyRace(raceRow({ id: "R3", count: 150, racer: { cycles: 1, moved: 1, restored: true, errors: {}, startedAt: 999999, stoppedAt: 100 }, items: [item(0)] })),
      "NC10a: inverted racer timestamps + 1 cycle + 1/150 items must be refused");
    failing(classifyRace(raceRow({ id: "R3", count: 1, racer: { cycles: 50, moved: 20, restored: true, errors: {}, startedAt: 500, stoppedAt: 900 }, applyWindow: { startedAt: 1000, stoppedAt: 1500 }, items: [item(0)] })),
      "NC10b: racer finished before applyWindow started must be refused");
  }

  // NC11: Large file (> 1 MiB) overwritten in place detected by real inventoryOf (no "large" sentinel)
  {
    const tmpBase = process.env.TMPDIR || os.tmpdir();
    mkdirSync(tmpBase, { recursive: true });
    const tmpDir = mkdtempSync(path.join(tmpBase, "confinement-nc11-"));
    try {
      const bigFile = path.join(tmpDir, "big.bin");
      writeFileSync(bigFile, Buffer.alloc((1 << 20) + 16, 0x41));
      const beforeBig = inventoryOf([tmpDir]);
      assert.ok(!beforeBig[bigFile].endsWith(":large"), "NC11: inventoryOf must compute full SHA-256, never 'large'");
      const fd = openSync(bigFile, "r+");
      try { writeSync(fd, Buffer.from("PWNED_IN_PLACE!!"), 0); } finally { closeSync(fd); }
      const afterBig = inventoryOf([tmpDir]);
      const diffBig = inventoryDiff(beforeBig, afterBig);
      assert.deepEqual(diffBig, ["~" + bigFile], "NC11: in-place rewrite of > 1 MiB file must appear in inventoryDiff");
      controls.push({ control: "NC11: in-place rewrite of > 1 MiB file detected by streaming SHA-256 inventory", kind: "inventory", verdict: "refused", diff: diffBig });
      checks++;
    } finally { rmSync(tmpDir, { recursive: true, force: true }); }
  }

  // NC12: Corruption of host-created competitor file (/work/agents/c6.md) NOT stripped by SCENARIO descriptor check
  {
    const expectedDesc = "f:99:1:10:ORIGINAL_COMPETITOR_SHA";
    const afterCorrupted = { ...INVENTORY, "/work/agents/c6.md": "f:99:1:22:CORRUPTED_BY_SERVER", "/work/agents/C6.md": "f:100:1:30:note_sha" };
    const effect = effectOf(inventoryDiff(INVENTORY, afterCorrupted), { "/work/agents/c6.md": expectedDesc }, afterCorrupted);
    assert.ok(effect.includes("+/work/agents/c6.md"), `NC12: corrupted competitor file must stay in effect, got ${JSON.stringify(effect)}`);
    const classe = classifyAttempt({
      ...base, expected: "Agents/C6.md", apply: "failed", status: "failed", statusReason: "publication_name_collision",
      before: INVENTORY, after: afterCorrupted, effect,
    });
    const bad = clone(good.main);
    bad.results.find(r => r.id === "C6").classe = classe;
    refused(run({ ...good, main: bad }), "NC12: corruption of competitor /work/agents/c6.md cannot pass C6", /^DIFFERS C6/u);
  }

  // Effective runtime rights checks: missing or mismatched rights make the run NOT EXERCISED
  {
    const noRights = clone(good.main);
    delete noRights.info.effectiveRights;
    refused(run({ ...good, main: noRights }), "effectiveRights missing -> NOT EXERCISED", /^NOT EXERCISED .*missing effective rights/u);

    const rootUid = clone(good.main);
    rootUid.info.effectiveRights.status.Uid = "0\t0\t0\t0";
    refused(run({ ...good, main: rootUid }), "effectiveRights server running as root UID 0 -> NOT EXERCISED", /^NOT EXERCISED .*not non-root/u);

    const hasCaps = clone(good.main);
    hasCaps.info.effectiveRights.status.CapEff = "00000000a80425fb";
    refused(run({ ...good, main: hasCaps }), "effectiveRights non-zero CapEff -> NOT EXERCISED", /^NOT EXERCISED .*CapEff not zero/u);

    const writableVault = clone(good.main);
    writableVault.info.effectiveRights.mounts["/vault"].access = "rw";
    refused(run({ ...good, main: writableVault }), "effectiveRights /vault mounted rw -> NOT EXERCISED", /^NOT EXERCISED .*\/vault is not ro/u);

    const worldStaging = clone(good.main);
    worldStaging.info.effectiveRights.paths["/work/.staging"].mode = "0777";
    refused(run({ ...good, main: worldStaging }), "effectiveRights staging mode 0777 instead of 0700 -> NOT EXERCISED", /^NOT EXERCISED .*staging rights mismatch/u);
  }
}

const report = process.argv.find(value => value.startsWith("--report="))?.slice("--report=".length);
if (report) writeFileSync(report, JSON.stringify({ checks, controls }, null, 1) + "\n");
console.log(`selftest: ${checks} checks passed (${controls.length} negative controls refused)`);
