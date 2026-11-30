import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { files } from "./corpus.mjs";
import { renameProbe } from "./rename-probe.mjs";
import { basePhase3Probe } from "./base-phase3-probe.mjs";
import { cvProbe as reviewBases } from "./review-bases-probe.mjs";
import { cvProbe as reviewBases2 } from "./review-bases2-probe.mjs";
import { baseExpressionsProbe } from "./base-expressions-probe.mjs";
import { pathSpacesProbe } from "./path-spaces-probe.mjs";
import { compare, projectReferences, validateCapture, verifyExceptions } from "./replay.mjs";

const capture = JSON.parse(readFileSync(new URL("./fixtures/obsidian-1.15.1.json", import.meta.url), "utf8"));

function compareNote(path, note) {
  return compare(
    { ...capture, files: [path], notes: { [path]: capture.notes[path] }, bases: [] },
    { inventory: [path], notes: { [path]: note }, hasLinks: !!note.links, hasSelector: true },
  );
}

test("a normalized path collision is recorded as an explicit read refusal", () => {
  const path = "Caf\u00e9/Item.md";
  const reason = "path_normalization_collision";
  const report = compareNote(path, { status: "refused", reason });
  assert.deepEqual(report.mismatches, []);
  assert.deepEqual(report.refusals, [{ surface: "note-content", scope: path, reason }]);
});

test("Desktop matches a narrow no-break space as an ordinary space and preserves figure and ideographic spaces", () => {
  const spaces = JSON.parse(readFileSync(new URL("./fixtures/path-spaces-1.15.1.json", import.meta.url), "utf8"));
  validateCapture(spaces, pathSpacesProbe);
  assert.deepEqual(spaces.bases.map(view => view.paths), [
    [], ["Spaces/202FA B.md"],
    ["Spaces/2007A\u2007B.md"], [],
    ["Spaces/3000A\u3000B.md"], [],
  ]);
});

test("even with the right path, the other disk spelling fails content and property comparison", () => {
  const path = "Caf\u00e9/Item.md";
  const actual = {
    contentSha256: createHash("sha256").update(files[path]).digest("hex"),
    frontmatter: { oracle: true, spelling: "NFC" },
    tags: [],
  };
  const drift = compareNote(path, actual);
  assert.deepEqual(drift.mismatches.map(({ surface }) => surface), ["note-content", "frontmatter"]);
  const allowed = drift.mismatches.map(({ surface, headless }) => ({
    kind: "mismatch", surface, scopes: [path], headless, rationale: "Known composed-file response",
  }));
  const withLinksUnavailable = {
    kind: "unavailable", surface: "link-index", scopes: [null],
    reason: "headless-link-index-absent", rationale: "Link comparison is irrelevant in this test.",
  };
  verifyExceptions(drift, [...allowed, withLinksUnavailable]);
  const newContent = createHash("sha256").update("Third content").digest("hex");
  assert.throws(
    () => verifyExceptions(compareNote(path, { ...actual, contentSha256: newContent }), [...allowed, withLinksUnavailable]),
    /Unexpected oracle result: .*note-content/u,
  );
});

test("the first position of two identical wikilinks is checked", () => {
  const path = "Other.md";
  const actual = headlessWithLinks(path);
  const { body } = actual.links;
  assert.deepEqual(compareNote(path, actual).mismatches, []);
  body[0].position = { ...body[0].position, start: { ...body[0].position.start, offset: 0 } };
  assert.deepEqual(compareNote(path, actual).mismatches.map(({ surface }) => surface), ["link-position"]);
});

test("applying the ignored root merge changes the Markdown row set", () => {
  const view = capture.bases.find(({ path }) => path === "Bases/merge-root.base");
  const paths = capture.files.filter((path) => path.startsWith("Projets/") && path.endsWith(".md"));
  const target = { ...capture, files: [], notes: {}, bases: [view] };
  const report = compare(target, {
    inventory: [], notes: {}, hasLinks: true, hasSelector: true,
    queries: [{ selection: { status: "selected", paths } }],
  });
  assert.throws(() => verifyExceptions(report, []), /base-row-selector.*Bases\/merge-root\.base#Rows/u);
});

test("a view unavailable on Desktop needs a scoped exception with the observed reason", () => {
  const view = { path: "Bases/merge-root.base", view: "Rows", status: "unavailable", reason: "view-did-not-settle" };
  const report = compare(
    { ...capture, files: [], notes: {}, bases: [view] },
    { inventory: [], notes: {}, hasLinks: true, hasSelector: true, queries: [] },
  );
  assert.throws(() => verifyExceptions(report, []), /native-bases.*view-did-not-settle/u);
  verifyExceptions(report, [{
    kind: "unavailable", surface: "native-bases", scopes: ["Bases/merge-root.base#Rows"],
    reason: "view-did-not-settle", rationale: "A synthetic unavailable view tests the strict gate.",
  }]);
});

test("capture validation rejects missing per-note resolution data", () => {
  const incomplete = structuredClone(capture);
  delete incomplete.notes["Other.md"].resolved;
  assert.throws(() => validateCapture(incomplete), /missing link resolution data/u);
});

test("the native capture keeps a property named position", () => {
  assert.equal(capture.notes["Properties.md"].frontmatter.position, "center");
});


function headlessWithLinks(path, change = () => {}) {
  const note = capture.notes[path];
  const outgoing = [
    ...note.links.map((link) => ({ ...link, kind: "link" })),
    ...note.embeds.map((embed) => ({ ...embed, kind: "embed" })),
    ...note.frontmatterLinks.map((link) => ({ ...link, kind: "frontmatter", frontmatterKey: link.key })),
  ].map((ref) => ({ ...ref, linkText: ref.link }));
  change(outgoing);
  return {
    ...note,
    links: {
      ...projectReferences(outgoing), resolved: note.resolved, unresolved: note.unresolved,
      backlinks: Object.hasOwn(note.resolved, path) ? { [path]: note.resolved[path] } : {},
    },
  };
}

test("a wrong property alias fails the comparison", () => {
  const path = "Properties.md";
  assert.deepEqual(compareNote(path, headlessWithLinks(path)).mismatches, []);
  const actual = headlessWithLinks(path, (outgoing) => {
    const property = outgoing.find((ref) => ref.frontmatterKey === "items.1");
    assert.equal(property.displayText, "alias");
    property.displayText = "Other";
  });
  assert.deepEqual(compareNote(path, actual).mismatches.map(({ surface }) => surface), ["property-links"]);
});

test("a missing body alias fails the comparison", () => {
  const path = "Other.md";
  assert.deepEqual(compareNote(path, headlessWithLinks(path)).mismatches, []);
  const actual = headlessWithLinks(path, (outgoing) => {
    const body = outgoing.find((ref) => ref.original === "[[Target|Shown]]");
    assert.equal(body.displayText, "Shown");
    delete body.displayText;
  });
  assert.deepEqual(compareNote(path, actual).mismatches.map(({ surface }) => surface), ["body-links"]);
});

test("the standalone NFD file is served at the NFC path and only the NFC literal matches", () => {
  const raw = Object.keys(files).find((path) => path.startsWith("Unicode/Solo/"));
  const displayed = raw.normalize("NFC");
  assert.notEqual(displayed, raw);
  assert.ok(!Object.hasOwn(files, displayed), "The NFC display must have no second source file");
  assert.equal(capture.notes[displayed].frontmatter.spelling, "NFD-only");
  assert.equal(capture.notes[displayed].contentSha256, createHash("sha256").update(files[raw]).digest("hex"));
  for (const [id, paths] of [
    ["standalone-eq-nfd", []], ["standalone-eq-nfc", [displayed]],
    ["standalone-ne-nfd", [displayed]], ["standalone-ne-nfc", []],
  ]) {
    assert.deepEqual(capture.bases.find((base) => base.path === `Bases/${id}.base`), {
      path: `Bases/${id}.base`, view: "Rows", status: "observed", paths,
    });
  }
});

test("the accented rows retain the content of a filename containing NBSP", () => {
  const raw = Object.keys(files).find((path) => path.startsWith("Unicode/") && path.includes("\u00a0"));
  const displayed = raw.replace("\u00a0", " ");
  assert.equal(capture.notes[displayed].contentSha256, createHash("sha256").update(files[raw]).digest("hex"));
  const folder = capture.bases.find(({ path }) => path === "Bases/unicode-folder.base");
  const nbspLiteral = capture.bases.find(({ path }) => path === "Bases/unicode-nbsp-path.base");
  const spaceLiteral = capture.bases.find(({ path }) => path === "Bases/unicode-space-path.base");
  assert.equal(folder.status, "observed");
  assert.ok(folder.paths.includes(displayed));
  assert.equal(nbspLiteral.status, "observed");
  assert.deepEqual(nbspLiteral.paths, []);
  assert.equal(spaceLiteral.status, "observed");
  assert.deepEqual(spaceLiteral.paths, [displayed]);
});


test("the rename capture belongs to the fixed synthetic probe", () => {
  const probe = JSON.parse(readFileSync(new URL("./fixtures/rename-links-1.15.1.json", import.meta.url), "utf8"));
  const { from, to, dependent, before } = probe.rename;
  assert.deepEqual({ from, to, dependent }, renameProbe.rename);
  assert.equal(probe.corpusDigest, renameProbe.corpusDigest);
  assert.equal(before, renameProbe.files[dependent]);
  assert.equal(probe.obsidianVersion, capture.obsidianVersion);
  assert.ok(probe.rename.after.includes("[[Renamed#A#B]]"));
});

test("unavailable Bases row properties allow only the recorded refusal reason", () => {
  const expected = { kind: "unavailable", surface: "base-frontmatter", scopes: [null],
    reason: "base_query_requires_obsidian", rationale: "This runtime requires Desktop for persisted Bases." };
  const report = compare({ ...capture, files: [], notes: {}, bases: [] }, {
    inventory: [], notes: {}, hasLinks: true, hasSelector: true, basePropertiesUnavailable: true,
  });
  verifyExceptions(report, [expected]);
  assert.throws(() => verifyExceptions(report, []), /base_query_requires_obsidian/u);
});


test("ordered table observations catch reversed rows with unchanged membership and values", () => {
  const tables = JSON.parse(readFileSync(new URL("./fixtures/base-expressions-1.15.1.json", import.meta.url), "utf8"));
  validateCapture(tables, baseExpressionsProbe);
  const view = tables.bases.find(({ path }) => path === "Bases/multi-sort.base");
  const expected = { ...tables, files: [], notes: {}, bases: [view] };
  const headless = { inventory: [], notes: {}, hasLinks: true, hasSelector: true, queries: [{
    query: { status: "selected", paths: view.paths, rows: view.rows },
  }] };
  assert.deepEqual(compare(expected, headless).mismatches, []);
  headless.queries[0].query.rows = view.rows.toReversed();
  assert.deepEqual(compare(expected, headless).mismatches.map(({ surface }) => surface), ["local-bases-values"]);
});

test("an allowed query refusal requires the recorded unsupported feature", () => {
  const report = { mismatches: [], unavailable: [], refusals: [{
    surface: "local-bases-query", scope: "Bases/sort-types.base#Rows",
    reason: "base_query_requires_obsidian", feature: "sort_mixed_types",
  }] };
  const allow = [{ kind: "refusal", ...report.refusals[0], scopes: [report.refusals[0].scope], rationale: "Mixed types" }];
  verifyExceptions(report, allow);
  report.refusals[0].feature = "sort";
  assert.throws(() => verifyExceptions(report, allow), /local-bases-query/u);
});


test("the Desktop mixed sort changes the order of the same rows when the population changes", () => {
  const supplemental = JSON.parse(readFileSync(new URL("./fixtures/base-phase3-1.15.1.json", import.meta.url), "utf8"));
  const original = JSON.parse(readFileSync(new URL("./fixtures/base-expressions-1.15.1.json", import.meta.url), "utf8"));
  validateCapture(supplemental, basePhase3Probe);
  const subset = supplemental.bases.find(view => view.path === "Bases/sort-subset.base").rows;
  const paths = new Set(subset.map(row => row.path));
  const full = original.bases.find(view => view.path === "Bases/sort-types.base").rows.filter(row => paths.has(row.path));
  assert.equal(subset.length, 2);
  assert.deepEqual(full, subset.toReversed());
});

test("native review captures match their corpus and record both timezones", () => {
  for (const [name, corpus] of [["review-bases", reviewBases], ["review-bases2", reviewBases2]]) {
    const load = suffix => JSON.parse(readFileSync(new URL("./fixtures/" + name + "-1.15.1" + suffix + ".json", import.meta.url), "utf8"));
    const utc = load("");
    const paris = load(".paris");
    validateCapture(utc, corpus);
    validateCapture(paris, corpus);
    assert.equal(utc.timeZone, "UTC");
    assert.equal(paris.timeZone, "Europe/Paris");
    const project = capture => capture.bases.find(view => /^Bases\/date/u.test(view.path)).rows[0].values["note.d"];
    assert.notDeepEqual(project(utc), project(paris));
  }
});

test("the named query comparison detects omitted attachments", () => {
  const review = JSON.parse(readFileSync(new URL("./fixtures/review-bases2-1.15.1.json", import.meta.url), "utf8"));
  const view = review.bases.find(item => item.path === "Bases/attachments.base");
  const missing = compare({ ...review, files: [], notes: {}, bases: [view] }, {
    inventory: [], notes: {}, hasLinks: true, hasSelector: true,
    queries: [{ query: { status: "selected", paths: ["Att/a.md"], rows: view.rows.slice(0, 1) } }],
  });
  assert.deepEqual(missing.mismatches.map(m => m.surface), ["local-bases-query", "local-bases-values"]);
});
