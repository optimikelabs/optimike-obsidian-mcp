import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { compareSample, makeSample } from "./cases.mjs";
import { safeRelativePath } from "../snapshot-input.mjs";

const anchor = "banc-acceptation/Aurore.md";
const task = "banc-acceptation/Echeances.md";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sample = makeSample({
  [anchor]: "# Sample\n",
  [task]: "- [ ] Example {{operonId:: sample01}}\n",
  "banc-acceptation/Choix.base": "ignored by the comparison unit test",
}, 0);
sample.sha256 = sha256;
const syntheticView = sample.bases[1];
const above = "ParityJudgeFixture/Above.md";
const below = "ParityJudgeFixture/Below.md";
const native = {
  notes: {
    [anchor]: { contentSha256: sha256(sample.files[anchor]), frontmatter: {}, resolved: { [task]: 1 }, unresolved: {} },
    [task]: { contentSha256: sha256(sample.files[task]), frontmatter: {}, resolved: {}, unresolved: {}, tasks: [{ task: " ", line: 0 }] },
  },
  bases: sample.bases.map((base) => ({ ...base, status: "observed", paths: [above] })),
};

function responses(path, realProperty = {}) {
  const refused = { refused: "base_query_requires_obsidian" };
  return {
    "read-0": { data: { content: { content: sample.files[anchor], frontmatter: realProperty } } },
    "read-1": { data: { content: { content: sample.files[task], frontmatter: {} } } },
    "links-0": { data: { outgoing: [{ resolution: { status: "resolved", targetPath: "/" + task } }], unresolved: [], backlinks: [] } },
    "links-1": { data: { outgoing: [], unresolved: [], backlinks: [{ sourcePath: "/" + anchor, count: 1 }] } },
    "view-0": refused,
    "view-1": refused,
    "property-scan": { data: { rows: [{ file: { path: "/" + path } }] } },
    "operon-inline": { data: { tasks: [{ operonId: "sample01" }], hasMore: false } },
  };
}

test("a view refusal is counted separately from evaluated membership", () => {
  const checks = compareSample(sample, native, responses(above));
  assert.equal(checks.filter(({ status }) => status === "match").length, 12);
  const refusal = checks.find(({ id }) => id === "view-0");
  assert.equal(refusal.status, "refused");
  assert.equal(refusal.fixture.reproduced, true);
  assert.equal(refusal.fixture.request.view, syntheticView.view);
});

test("an inverted numeric predicate yields a reusable case", () => {
  const check = compareSample(sample, native, responses(below)).find(({ id }) => id === "property-scan");
  assert.equal(check.status, "divergence");
  assert.equal(check.fixture.reproduced, true);
  assert.deepEqual(check.fixture.expectedPaths, ["Above.md"]);
  assert.deepEqual(check.fixture.actualPaths, ["Below.md"]);
  assert.deepEqual(check.fixture.request.filter.judge_score, { gt: 1 });
});

test("an arbitrary property and value are absent from published findings", () => {
  const checks = compareSample(sample, native, responses(above, { privateName: "privateValue" }));
  const check = checks.find(({ id }) => id === "read-0-frontmatter");
  assert.equal(check.status, "divergence");
  assert.equal(check.fixture.reproduced, false);
  assert.equal(check.fixture.property, "sample");
  assert.doesNotMatch(JSON.stringify(checks), /privateName|privateValue|Aurore|Echeances/u);
});

test("a partial Operon reply is a refusal", () => {
  const mcp = responses(above);
  mcp["operon-inline"].data.partial = true;
  assert.deepEqual(compareSample(sample, native, mcp).at(-1), {
    id: "operon-inline", status: "refused", side: "mcp", reason: "operon-snapshot-partial",
  });
});

test("snapshot path guard excludes hidden and escaping paths", () => {
  for (const path of ["/a.md", "../a.md", "a/../b.md", ".obsidian/main.js", "a\\b.md", "a//b.md"]) {
    assert.equal(safeRelativePath(path), false);
  }
  assert.equal(safeRelativePath("Group/Café.md"), true);
});
