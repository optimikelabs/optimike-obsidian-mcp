import assert from "node:assert/strict";
import { test } from "node:test";
import { compareSample as compareAtDate, makeSample } from "./cases.mjs";
import { basesCases, linksNote, linkTarget, prefix, taskNote, typedNote } from "./fixtures.mjs";
import { safeRelativePath } from "../snapshot-input.mjs";
import { summarize } from "./verdict.mjs";

const compareSample = (sample, native, mcp, date = "2026-11-30") => compareAtDate(sample, native, mcp, date);
const anchor = "banc-acceptation/Aurore.md";
const vaultTasks = "banc-acceptation/Echeances.md";
const sample = makeSample({
  [anchor]: "# Example\n",
  [vaultTasks]: "- [ ] Example {{operonId:: sample1}}\n",
  "banc-acceptation/Choix.base": "fixture marker",
}, 0);
const emptyNote = () => ({ frontmatter: {}, resolved: {}, unresolved: {}, links: [], embeds: [], frontmatterLinks: [] });
const expectedLink = { link: "Judge twin|literal", original: "[[Judge twin|label]]", displayText: "label" };
const expectedProperty = { score: 20 };
const rows = (...paths) => ({ data: { total: paths.length, rows: paths.map((path) => ({ file: { path } })) } });
const refusal = { refused: "base_query_requires_obsidian", code: "SERVICE_UNAVAILABLE" };
const read = (fm = {}) => ({ data: { content: { frontmatter: fm } } });
const task = (operonId, checkbox, status = null, due = null, started = null, datetimeStart = null, repeating = false) => ({
  operonId, checkbox, status, dates: { due, started, datetimeStart },
  recurrence: { repeating, seriesId: repeating ? "judgeweekly" : null, occurrenceDate: repeating ? "2026-11-30" : null },
});
const fixedTasks = [
  task("jgopen1", "open", "Judge.Planned", "2026-11-30", "2026-11-30", "2026-11-30T00:05:00", true),
  task("jgdone1", "done", "Judge.Done", "2026-11-29", "2026-11-29", "2026-11-29T23:55:00"),
  task("jgcanc1", "cancelled", "Judge.Cancelled", "2026-12-01"),
];
const taskReply = (...tasks) => ({ data: { tasks, hasMore: false } });
const links = (outgoing = [], unresolved = [], backlinks = []) => ({ data: { outgoing, unresolved, backlinks } });
const native = {
  notes: {
    [anchor]: emptyNote(),
    [vaultTasks]: { ...emptyNote(), tasks: [{ line: 0, task: " " }] },
    [typedNote]: { ...emptyNote(), frontmatter: expectedProperty },
    [linksNote]: { ...emptyNote(), links: [expectedLink], resolved: { [linkTarget]: 1 }, unresolved: { Missing: 1 } },
    [linkTarget]: emptyNote(),
    [taskNote]: { ...emptyNote(), tasks: [" ", "x", "-", " ", "/"].map((task, line) => ({ line, task })) },
  },
  bases: sample.bases.map(({ path, view, entry }) => ({
    path, view, status: "observed", paths: entry ? entry.expected.map((row) => prefix + row) : [anchor],
  })),
};
const baseline = () => ({
  "read-0": read(), "read-1": read(), "read-typed": read(expectedProperty),
  "links-0": links(), "links-1": links(),
  "links-fixed": links([{
    kind: "link", linkText: expectedLink.link, original: expectedLink.original, displayText: expectedLink.displayText,
    resolution: { status: "resolved", targetPath: linkTarget },
  }], [{ linkText: "Missing", count: 1 }]),
  "links-target": links([], [], [{ sourcePath: linksNote, count: 1 }]),
  "view-vault": refusal, "view-score": refusal, "view-label": refusal,
  "scan-score": rows(prefix + "Above.md"), "scan-label": rows(prefix + "Below.md"),
  "operon-vault": taskReply(task("sample1", "open")),
  "operon-fixed": taskReply(...fixedTasks), "operon-midnight": taskReply(fixedTasks[0]),
});
const find = (id, mcp, oracle = native) => compareSample(sample, oracle, mcp).find((check) => check.id === id);

test("the nominal cycle passes with three declared refusals and distinct empty observations", () => {
  const verdict = summarize(compareSample(sample, native, baseline()));
  assert.equal(verdict.status, "pass");
  assert.equal(verdict.expectedRefusals, 3);
  assert.equal(verdict.comparisons, 10);
  assert.ok(verdict.emptyChecks > 0);
});

test("server errors and vanished replies diverge when native computed the request", () => {
  for (const code of ["INTERNAL_ERROR", "NOT_FOUND", "VALIDATION_ERROR", "unknown", "base_query_requires_obsidian"]) {
    const check = find("read-typed", { ...baseline(), "read-typed": { refused: code } });
    assert.equal(check.status, "divergence");
    assert.equal(check.reason, code === "unknown" ? "unclassified" : code);
  }
  const mcp = baseline();
  delete mcp["scan-score"];
  assert.equal(find("scan-score", mcp).reason, "missing-mcp-result");
  assert.equal(find("view-vault", { ...baseline(), "view-vault": { refused: "NOT_FOUND" } }).status, "divergence");
  const wrongOuterCode = { ...refusal, code: "INTERNAL_ERROR" };
  const check = find("view-vault", { ...baseline(), "view-vault": wrongOuterCode });
  assert.equal(check.status, "divergence");
  assert.equal(check.reason, "INTERNAL_ERROR");
});

test("a native refusal is emitted once when both sides cannot observe the view", () => {
  const oracle = { ...native, bases: native.bases.map((base, i) => i === 0 ? { ...base, status: "unavailable" } : base) };
  const checks = compareSample(sample, oracle, baseline()).filter((check) => check.id === "view-vault");
  assert.equal(checks.length, 1);
  assert.equal(checks[0].status, "refusal");
});

test("an inverted numeric predicate produces a bounded synthetic reproduction", () => {
  const { fixture, status } = find("scan-score", { ...baseline(), "scan-score": rows(prefix + "Below.md") });
  assert.equal(status, "divergence");
  assert.equal(fixture.reproduced, true);
  assert.deepEqual(fixture.expectedPaths, basesCases[0].expected);
  assert.deepEqual(fixture.actualPaths, ["Below.md"]);
});

test("a vault view mismatch never receives an unrelated fixture", () => {
  const check = find("view-vault", { ...baseline(), "view-vault": rows("Other.md") });
  assert.equal(check.status, "divergence");
  assert.equal(check.fixture, undefined);
});

test("wrong checkbox, wrong dates and partial Operon replies fail independently", () => {
  for (const changed of [
    { ...fixedTasks[0], checkbox: "done" },
    { ...fixedTasks[0], dates: { ...fixedTasks[0].dates, due: "1999-01-01" } },
    { ...fixedTasks[0], recurrence: { ...fixedTasks[0].recurrence, repeating: false } },
  ]) {
    assert.equal(find("operon-fixed", { ...baseline(), "operon-fixed": taskReply(changed, ...fixedTasks.slice(1)) }).status, "divergence");
  }
  const faulty = baseline();
  faulty["operon-fixed"].data.partial = true;
  assert.equal(find("operon-fixed", faulty).reason, "operon-snapshot-partial");
});

test("vault property names and values are absent from published findings", () => {
  const checks = compareSample(sample, native, { ...baseline(), "read-0": read({ privateName: "privateValue" }) });
  assert.equal(checks.find((check) => check.id === "read-0").status, "divergence");
  assert.doesNotMatch(JSON.stringify(checks), /privateName|privateValue|Aurore|Echeances/u);
});

test("snapshot path guard excludes hidden and escaping paths", () => {
  for (const path of ["/a.md", "../a.md", "a/../b.md", ".obsidian/main.js", "a\\b.md", "a//b.md"]) {
    assert.equal(safeRelativePath(path), false);
  }
  assert.equal(safeRelativePath("Group/Café.md"), true);
});

test("the exact named-view refusal expires at the start of its UTC expiry date", () => {
  const observation = (date) => compareSample(sample, native, baseline(), date).find(({ id }) => id === "view-vault");
  assert.equal(observation("2026-12-13").status, "expected-refusal");
  assert.equal(observation("2026-12-13").expiresOn, "2026-12-14");
  assert.equal(observation("2026-12-14").status, "divergence");
  assert.equal(observation("2026-12-14").reason, "expected-refusal-expired");
});

test("native view failure reasons and the retry survive redaction", () => {
  for (const reason of ["view-did-not-settle", "desktop-view-error", "view-emitted-no-data", "base-open-failed"]) {
    const unavailable = { ...native.bases[0], status: "unavailable", reason, attempts: 2,
      firstReason: "view-emitted-no-data", message: "PRIVATE" };
    const check = find("view-vault", baseline(), { ...native, bases: [unavailable, ...native.bases.slice(1)] });
    assert.deepEqual(check, { id: "view-vault", status: "refusal", side: "native", reason,
      attempts: 2, firstReason: "view-emitted-no-data" });
  }
});

test("an unsupported slash checkbox is excluded by the native projection", () => {
  const changed = { ...baseline(), "operon-fixed": taskReply(...fixedTasks, task("jgslash", "open")) };
  const check = find("operon-fixed", changed);
  assert.equal(check.status, "divergence");
  assert.deepEqual(check.fixture.changedFields, ["membership"]);
});
