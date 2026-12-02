import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { files } from "./corpus.mjs";
import { renameProbe, renamePropertyProbe } from "./rename-probe.mjs";
import { pathSpacesProbe } from "./path-spaces-probe.mjs";
import { compare, projectReferences, projectSelectorRows, validateCapture, verifyExceptions, verifyReplayProfile } from "./replay.mjs";

const capture = JSON.parse(readFileSync(new URL("./fixtures/obsidian-1.15.1.json", import.meta.url), "utf8"));

test("the harness projects Desktop aliases and rejects a selector that collapses figure spaces", () => {
  const diskNotes = ["Cafe\u0301\u202fA.md", "Figure\u2007Space.md"];
  assert.deepEqual(projectSelectorRows([...diskNotes, "Caf\u00e9 A.md"], diskNotes),
    ["Caf\u00e9 A.md", "Figure\u2007Space.md"]);
  assert.throws(() => projectSelectorRows(["Figure Space.md"], diskNotes, { basePath: "Bases/Spaces.base", view: "Rows" }),
    error => /outside its synthetic Markdown candidates/u.test(error.message) &&
      error.diagnostic?.basePath === "Bases/Spaces.base" && error.diagnostic?.view === "Rows" &&
      error.diagnostic?.row === 1 && error.diagnostic?.path === "Figure Space.md");
});

function compareNote(path, note) {
  const native = capture.notes[path];
  const actual = { fileStat: native.stat, ...note, frontmatter: { ...note.frontmatter } };
  delete actual.frontmatter.position;
  return compare(
    { ...capture, files: [path], notes: { [path]: native }, bases: [] },
    { inventory: [path], notes: { [path]: actual }, hasLinks: !!note.links, hasSelector: true },
  );
}

test("reference replay detects mismatched native note size and fractional mtime", () => {
  const path = "Properties.md";
  const native = capture.notes[path];
  assert.equal(native.stat.size, Buffer.byteLength(files[path]));
  assert.equal(native.stat.mtime, 1700000000124);
  assert.ok(native.diskStat.mtimeMs > 1700000000123.5 && native.diskStat.mtimeMs < native.stat.mtime);
  const actual = { ...headlessWithLinks(path), fileStat: { mtime: native.stat.mtime - 1, size: native.stat.size + 1 } };
  assert.deepEqual(compareNote(path, actual).mismatches.map(({ surface }) => surface), ["note-size", "note-mtime"]);
});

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

test("the main replay rejects an exact exp report and names the missing row", async () => {
  const profile = JSON.parse(readFileSync(new URL("./fixtures/allowed-exceptions-identity.json", import.meta.url), "utf8"));
  const report = { mismatches: [], refusals: [], unavailable: [] };
  for (const { kind, surface, scopes, reason, headless } of profile) {
    for (const scope of scopes) {
      if (kind === "mismatch") report.mismatches.push({ surface, scope, headless });
      if (kind === "refusal") report.refusals.push({ surface, scope, reason });
      if (kind === "unavailable") report.unavailable.push({ surface, scope, reason });
    }
  }
  await verifyReplayProfile(report, "exp");
  await assert.rejects(verifyReplayProfile(report, "main"), /Oracle exception no longer matches: \["unavailable","link-index",null,"headless-link-index-absent"\]/u);
});

test("the native property rename capture covers exactly the synthetic probe", () => {
  const probe = JSON.parse(readFileSync(new URL("./fixtures/rename-property-links-1.15.1.json", import.meta.url), "utf8"));
  assert.equal(probe.corpusDigest, renamePropertyProbe.corpusDigest);
  assert.equal(probe.obsidianVersion, capture.obsidianVersion);
  for (const path of renamePropertyProbe.rename.dependents) {
    assert.equal(probe.rename.notes[path].before, renamePropertyProbe.files[path]);
  }
});
