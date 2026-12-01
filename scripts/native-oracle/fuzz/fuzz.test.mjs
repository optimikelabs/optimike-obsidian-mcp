import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateCapture } from "../replay.mjs";
import { campaign } from "./campaign.mjs";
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
    assert.deepEqual(materialize({ seed, version: 2 }), corpus);
    validateCapture(native, corpus);
    assert.ok(native.bases.every(({ status }) => status === "observed"));
    captures.push(corpus.corpusDigest);
  }
  assert.notEqual(captures[0], captures[1]);
  assert.throws(() => materialize({ seed: 1, omit: [".obsidian/config"] }), /Unknown/);
});

test("versioned seeds add coverage without changing old reduction recipes", () => {
  const earlier = materialize({ seed: 1729 });
  const current = materialize({ seed: 1729, version: 2 });
  assert.equal(earlier.corpusId, "fuzz-v1-1729");
  for (const [path, source] of Object.entries(earlier.files)) {
    assert.equal(current.files[path], source);
  }
  assert.equal(current.files["Empty.md"], "");
  assert.match(current.files["Crlf.md"], /^---\r\nformat: CRLF\r\n---\r\n/u);
  assert.match(current.files["Bom.md"], /^\uFEFF---\nformat: BOM\n---\n/u);
  assert.ok(current.files["Upper.MD"]);
  assert.ok(current.files["Groupie/Neighbor.md"]);
  assert.match(current.files["Bases/or-supported.base"], /or:\n    - .*\n    - /u);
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

test("a campaign refuses a declared vault before staging or capture", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-campaign-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = new Map(["OBSIDIAN_NATIVE_ORACLE_ENABLED", "OBSIDIAN_VAULT"].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED = "true";
  process.env.OBSIDIAN_VAULT = join(root, "unrelated");
  await assert.rejects(campaign({ seed: ["1729"], deb: "unused.deb", out: join(root, "out") }, {
    scratchRoot: join(root, "scratch"),
    captureNative() { assert.fail("A declared vault must prevent the capture"); },
  }), /^Error: Unset OBSIDIAN_VAULT/u);
  assert.deepEqual(await readdir(root), []);
});

test("a campaign reduces identical CRLF cases for different seeds", async (t) => {
  const optIn = process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED;
  process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED = "true";
  t.after(() => {
    if (optIn === undefined) delete process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED;
    else process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED = optIn;
  });
  const root = await mkdtemp(join(tmpdir(), "oracle-campaign-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "out");
  const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
  const scope = "Crlf.md";

  await campaign({ seed: ["1729", "2718"], deb: "unused.deb", out }, {
    scratchRoot: root,
    async captureNative({ input, capture }) {
      const corpus = materialize(await readJson(input));
      const frontmatter = corpus.files[scope]?.includes("format: CRLF\r\n") ? { format: "CRLF" } : {};
      await writeFile(capture, JSON.stringify({
        corpus: corpus.corpusId, corpusDigest: corpus.corpusDigest, frontmatter,
      }), { flag: "wx" });
    },
    async replay({ input, capture }) {
      const corpus = materialize(await readJson(input));
      const native = await readJson(capture);
      assert.equal(native.corpus, corpus.corpusId);
      assert.equal(native.corpusDigest, corpus.corpusDigest);
      const mismatches = native.frontmatter.format
        ? [{ surface: "frontmatter", scope, native: native.frontmatter, headless: {} }]
        : [];
      return { digest: corpus.corpusDigest, report: { mismatches, refusals: [], unavailable: [] } };
    },
  });

  const summary = await readJson(join(out, "summary.json"));
  assert.deepEqual(summary.map(({ seed }) => seed), [1729, 2718]);
  const captures = [];
  for (const { seed, cases } of summary) {
    assert.equal(cases.length, 1);
    assert.equal(cases[0].scope, scope);
    const path = join(out, "seed-" + seed, cases[0].name);
    const reduced = materialize(await readJson(join(path, "input.json")));
    assert.deepEqual(Object.keys(reduced.files).sort(), ["Crlf.md", "Probe.md", "Ready.md"]);
    const native = await readJson(join(path, "native.json"));
    assert.equal(native.corpus, "fuzz-v2-" + seed);
    assert.equal(native.corpusDigest, reduced.corpusDigest);
    captures.push(native);
  }
  assert.equal(captures[0].corpusDigest, captures[1].corpusDigest);
});
