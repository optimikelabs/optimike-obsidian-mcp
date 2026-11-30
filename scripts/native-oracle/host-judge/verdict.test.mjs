import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { exitFor, expectedRefusals, incompleteStreak, minimumComparisons, summarize } from "./verdict.mjs";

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

test("only consecutive published incomplete verdicts carry a streak of two", () => {
  const previous = { schemaVersion: 2, status: "incomplete", faultInjection: false, recordedAt: "2026-11-30T08:00:00Z" };
  const now = { ...previous, recordedAt: "2026-11-30T08:30:00Z" };
  assert.equal(incompleteStreak(now), 1);
  assert.equal(incompleteStreak(now, previous), 2);
  assert.equal(incompleteStreak(now, { ...previous, status: "pass" }), 1);
  assert.equal(incompleteStreak(now, { ...previous, faultInjection: true }), 1);
  assert.equal(incompleteStreak(now, now), 1);
  assert.equal(incompleteStreak({ ...now, status: "divergence" }, previous), 0);
});

test("native views retry once on observation failures but not on structural refusals", async () => {
  const module = {};
  const source = readFileSync(new URL("../plugin.cjs", import.meta.url), "utf8");
  runInNewContext(source, { module, require: () => ({ Plugin: class {} }) });
  const read = module.exports.prototype.readSnapshotBase;
  const exercise = async (reason, second) => {
    let attempts = 0;
    const first = { status: "unavailable", reason };
    const host = { readBase: async (...args) => {
      assert.deepEqual(args, ["Synthetic.base", "Rows"]);
      return attempts++ === 0 ? first : second;
    } };
    return { result: await read.call(host, "Synthetic.base", "Rows"), attempts };
  };
  const recovered = await exercise("view-did-not-settle", { status: "observed", paths: ["A.md"] });
  assert.equal(recovered.result.status, "observed");
  assert.equal(recovered.result.firstReason, "view-did-not-settle");
  assert.equal(recovered.attempts, 2);
  const unresolved = await exercise("view-emitted-no-data", { status: "unavailable", reason: "desktop-view-error" });
  assert.equal(unresolved.result.reason, "desktop-view-error");
  assert.equal(unresolved.result.attempts, 2);
  const structural = await exercise("snapshot-view-not-first-table");
  assert.equal(structural.attempts, 1);
});
