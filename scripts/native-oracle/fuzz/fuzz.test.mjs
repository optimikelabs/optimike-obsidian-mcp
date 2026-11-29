import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { validateCapture } from "../replay.mjs";
import { materialize } from "./corpus.mjs";
import { difference, minimize } from "./reduce.mjs";

test("fixed seed captures match the deterministic generator", async () => {
  const captures = [];
  for (const seed of [1729, 2718]) {
    const uri = new URL("../fixtures/fuzz/seed-" + seed, import.meta.url);
    const input = JSON.parse(await readFile(new URL(uri.href + ".input.json"), "utf8"));
    const native = JSON.parse(await readFile(new URL(uri.href + ".native.json"), "utf8"));
    const corpus = materialize(input);
    assert.equal(input.seed, seed);
    assert.deepEqual(materialize({ seed }), corpus);
    validateCapture(native, corpus);
    assert.ok(native.bases.every(({ status }) => status === "observed"));
    captures.push(corpus.corpusDigest);
  }
  assert.notEqual(captures[0], captures[1]);
  assert.throws(() => materialize({ seed: 1, omit: [".obsidian/config"] }), /Unknown/);
});

test("minimization removes files and source units while preserving the same difference", async () => {
  const initial = { seed: 1729 };
  const { groups } = materialize(initial);
  const subject = groups.find(({ id }) => id === "Subject.md");
  const supportingNote = groups.find(({ id }) => id.startsWith("Target "));
  const required = new Set([subject.id, "Subject.md:body:0", supportingNote.id]);
  const mismatch = { surface: "body-links", scope: subject.id, native: ["actual reference"], headless: [] };
  const competing = { ...mismatch, native: ["different reference"] };
  const evaluate = async ({ omit = [] }) => ({
    report: { mismatches: [[...required].every((id) => !omit.includes(id)) ? mismatch : competing] },
  });
  const { spec, result } = await minimize(initial, mismatch, evaluate);
  const { files, bases } = materialize(spec);
  assert.deepEqual(Object.keys(files).sort(), ["Probe.md", "Ready.md", subject.id, supportingNote.id].sort());
  assert.match(files[subject.id], /^\[\[Target [^#]+#Part\|Shown [^\]]+\]\]\n$/u);
  assert.equal(bases.length, 0);
  assert.equal(difference(result.report.mismatches[0]), difference(mismatch));
});

test("a deletion specification cannot change a path, add content or remove readiness probes", () => {
  for (const spec of [{ seed: 0, files: {} }, { seed: -1 }, { seed: 0, omit: ["Probe.md"] }]) {
    assert.throws(() => materialize(spec));
  }
});
