import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { compareCaptures } from "./version-tracker.mjs";
import approved from "../../src/services/nativeOracleVersions.json" with { type: "json" };

const capture = async file => JSON.parse(await readFile(new URL("./fixtures/" + file, import.meta.url), "utf8"));

test("detects the introduction of the Bases engine across two real versions", async () => {
  const before = await capture("version-bases-1.8.10.json");
  const after = await capture("version-bases-1.15.1.json");
  assert.equal(before.obsidianVersion, "1.8.10");
  assert.equal(after.obsidianVersion, approved.obsidian);
  assert.equal(after.plugins.basesBridge.status, "loaded");
  assert.equal(after.plugins.basesBridge.version, approved.basesBridge);
  assert.deepEqual(compareCaptures(after, after), []);
  const changes = compareCaptures(before, after);
  assert.ok(changes.some(change => change.path.join(".") === "basesApi" &&
    change.before === "registration-unavailable" && change.after.includes("registerBasesView")));
  const newlyObservable = changes.filter(change => change.path[0] === "bases" && change.path[2] === "status" &&
    change.before === "unavailable" && change.after === "observed");
  assert.equal(newlyObservable.length, after.bases.length);
  assert.ok(newlyObservable.length > 0);
});

test("recorded Operon captures bind to the approved version and corpus", async () => {
  for (const file of ["operon-scheduling-utc.json", "operon-scheduling-paris.json", "operon-scheduling-review-utc.json",
    "operon-scheduling-review-europe-paris.json", "operon-scheduling-seed-1729.json", "operon-scheduling-seed-2718.json"]) {
    const baseline = await capture(file);
    assert.equal(baseline.operon.version, approved.operon);
    assert.equal(baseline.obsidianVersion, approved.obsidian);
    assert.deepEqual(compareCaptures(baseline, baseline), []);
    assert.throws(() => compareCaptures(baseline, { ...baseline, corpusDigest: "incorrect" }), /same corpus/u);
  }
});

test("reports filter membership changes without counting asset digests or tie order", async () => {
  const before = await capture("operon-scheduling-utc.json");
  const after = structuredClone(before);
  after.operon.artifactDigest = "different";
  before.operon.creates = [];
  delete after.operon.creates;
  const filter = after.operon.filters.find(row => row.ids.length > 1);
  filter.ids.reverse();
  assert.deepEqual(compareCaptures(before, after), []);
  filter.ids.pop();
  const changes = compareCaptures(before, after);
  assert.ok(changes.length > 0);
  assert.ok(changes.every(change => change.path.slice(0, 4).join(".") === "operon.filters." + filter.id + ".ids"));
});

test("does not report regenerated periodic IDs in saved-filter results", async () => {
  const before = await capture("operon-scheduling-utc.json");
  const after = structuredClone(before);
  const source = after.operon.periodic[0].sources[0];
  const previousId = /\{\{operonId:: ([a-z0-9]{7})/u.exec(source.after)[1];
  const nextId = "newid42";
  source.after = source.after.replace(previousId, nextId);
  assert.ok(after.operon.filters.some(row => row.ids.includes(previousId)));
  for (const filter of after.operon.filters) filter.ids = filter.ids.map(id => id === previousId ? nextId : id);
  assert.deepEqual(compareCaptures(before, after), []);
});
