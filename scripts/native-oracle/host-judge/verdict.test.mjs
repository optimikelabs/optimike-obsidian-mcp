import assert from "node:assert/strict";
import { test } from "node:test";
import { exitFor, expectedRefusals, minimumComparisons, summarize } from "./verdict.mjs";

const healthy = Array.from({ length: minimumComparisons }, (_, index) => ({ id: "check-" + index, status: "match" }));
const refusal = { id: "view-score", status: "expected-refusal" };

test("documented refusals and empty checks permit a healthy cycle", () => {
  const verdict = summarize([...healthy, refusal, { id: "empty", status: "empty" }]);
  assert.equal(verdict.status, "pass");
  assert.equal(exitFor(verdict.status), 0);
  assert.equal(verdict.expectedRefusals, 1);
  assert.equal(verdict.unexpectedRefusals, 0);
  assert.equal(verdict.comparisons, minimumComparisons);
  assert.equal(verdict.emptyChecks, 1);
  assert.match(expectedRefusals["view-score"].since, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(expectedRefusals["view-score"].rationale);
});

test("lack of coverage and unexpected native refusals exit 3", () => {
  for (const checks of [[], [...healthy, { status: "refusal" }]]) {
    const verdict = summarize(checks);
    assert.equal(verdict.status, "incomplete");
    assert.equal(exitFor(verdict.status), 3);
  }
});

test("server divergence and infrastructure error have distinct nonzero exits", () => {
  const divergent = [...healthy, refusal, { id: "read", status: "divergence" }];
  assert.equal(exitFor(summarize(divergent).status), 2);
  assert.equal(exitFor(summarize(divergent, "stable-snapshot").status), 1);
  assert.equal(exitFor("unknown"), 1);
});
