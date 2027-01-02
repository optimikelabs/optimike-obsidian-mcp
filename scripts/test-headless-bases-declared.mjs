import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
process.env.OBSIDIAN_VAULT = os.tmpdir();
process.env.MCP_LOG_LEVEL = "error";
const { HeadlessBaseSelectionService } = await import("../dist/services/headlessBaseSelectionService.js");
const { compileDeclaredBase, DECLARED_BASE_FEATURES } = await import("../dist/services/headlessDeclaredBaseCompiler.js");
const { DeclaredPropertyIndex } = await import("../dist/services/headlessDeclaredPropertyIndex.js");
const { publicMcpToolErrorPayload } = await import("../dist/utils/internal/errorHandler.js");
const { BasesQueryDispatchSchema, processBasesQuery } = await import("../dist/mcp-server/tools/basesQueryTool/logic.js");

const desktopRequired = "base_row_selection_requires_desktop";

async function vault(t, files) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "base-declared-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return root;
}
const base = (filters, view = {}, extra = "") =>
  `${extra}filters: ${JSON.stringify(filters)}\nviews:\n  - type: table\n    name: Secret view name\n` +
  Object.entries(view).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}\n`).join("");
const declared = root => new HeadlessBaseSelectionService(root, false, false, { declaredTier: true });
const paths = result => result.rows.map(row => row.file.path);
const note = properties => "---\n" + properties + "\n---\nBody.\n";

test("the declared tier reads every admitted construction of the closed grammar", async t => {
  const root = await vault(t, {
    "Projets/Été 2026.md": note("collection:\n  - [[Projets]]\nstatut: actif\nrang: 5\néchéance: 2026-12-31\nentité: \"[[Client A]]\"\nlu: true"),
    "Projets/Beta.md": note("collection: \"[[Projets]]\"\nstatut: maturation\nrang: \"3\"\ntags: [alpha, beta]"),
    "Projets/Gamma.md": note("collection: [\"[[Hub/Projets|Projets]]\"]\nstatut: sommeil\nrang: 1\nnotes_liees: []"),
    "Projets/Delta TP.md": note("collection: [\"[[Projets]]\"]\nstatut: actif\nrang: 4"),
    "Archive/Old.md": note("collection: [\"[[Projets]]\"]\nstatut: actif\nrang: 9"),
    "Other.md": note("collection: [\"[[Sources]]\"]\nstatut: actif"),
    "Joined.md": note("collection: \"[[Sources]], [[Clippings]]\"\nstatut: actif"),
  });
  const cases = [
    [{ and: ['collection.contains(link("Projets"))', '!file.inFolder("Archive")'] },
      ["Projets/Beta.md", "Projets/Delta TP.md", "Projets/Gamma.md", "Projets/Été 2026.md"]],
    [{ or: ['statut == "maturation"', 'statut == "sommeil"'] }, ["Projets/Beta.md", "Projets/Gamma.md"]],
    [{ not: ['statut == "actif"'] }, ["Projets/Beta.md", "Projets/Gamma.md"]],
    [{ not: ['statut == "actif"', 'statut == "sommeil"'] }, ["Projets/Beta.md"]],
    ['(rang >= 4 && statut == "actif") || note.rang < 2', ["Archive/Old.md", "Projets/Delta TP.md", "Projets/Gamma.md", "Projets/Été 2026.md"]],
    ["rang > 2 && rang <= 4", ["Projets/Beta.md", "Projets/Delta TP.md"]],
    ['statut != "actif"', ["Projets/Beta.md", "Projets/Gamma.md"]],
    ['échéance == "2026-12-31"', ["Projets/Été 2026.md"]],
    ['entité == link("Client A")', ["Projets/Été 2026.md"]],
    ["lu", ["Projets/Été 2026.md"]],
    ["lu != true", ["Archive/Old.md", "Joined.md", "Other.md", "Projets/Beta.md", "Projets/Delta TP.md", "Projets/Gamma.md"]],
    ["notes_liees", []],
    ['tags.contains("beta")', ["Projets/Beta.md"]],
    ['list(collection).contains(link("Hub/Projets"))', ["Archive/Old.md", "Projets/Beta.md", "Projets/Delta TP.md", "Projets/Gamma.md", "Projets/Été 2026.md"]],
    ['file.hasProperty("tags")', ["Projets/Beta.md"]],
    ['file.name.contains("tp")', ["Projets/Delta TP.md"]],
    // Obsidian 1.16.2: a note's file.name has no extension, in filters and columns.
    ['file.name == "Beta" || file.basename == "Gamma"', ["Projets/Beta.md", "Projets/Gamma.md"]],
    ['file.name == "Beta.md"', []],
    ['file.name.endsWith(".md")', []],
    ['file.path.startsWith("Projets/É")', ["Projets/Été 2026.md"]],
    ['file.basename.endsWith("TP")', ["Projets/Delta TP.md"]],
    ['file.folder == "Archive" && file.ext == "md"', ["Archive/Old.md"]],
    ["!file.path.contains('/')", ["Joined.md", "Other.md"]],
  ];
  let served = 0;
  for (const [filter, expected] of cases) {
    await writeFile(path.join(root, "Q.base"), base({ and: [filter] }));
    const result = await declared(root).queryBase("Q.base", { evaluate: true, limit: 50 });
    // A filter the strict selector proves keeps its exact answer; it must agree.
    if (result.source === "filesystem-declared") served++;
    else assert.equal(result.source, "filesystem-selection", JSON.stringify(filter));
    assert.deepEqual(paths(result), expected, JSON.stringify(filter));
  }
  assert.ok(served >= cases.length - 2, `${served} declared replies`);
});

test("a filter that expects .md in file.name gets a warning, and the same rows", async t => {
  const root = await vault(t, { "Note.md": note("rang: 1"), "Index.md": note("rang: 2") });
  for (const [filter, warned, expected] of [
    ['file.name == "Note.md"', true, []],
    ["'Index.md' != file.name", true, ["Index.md", "Note.md"]],
    ['rang > 0 && !file.name.endsWith(".md")', true, ["Index.md", "Note.md"]],
    ['file.name == "Note"', false, ["Note.md"]],
    ['file.path == "Note.md"', false, ["Note.md"]],
  ]) {
    await writeFile(path.join(root, "Q.base"), JSON.stringify({ filters: { and: [filter] }, views: [{ type: "table", name: "Rows" }] }), "utf8");
    const result = await declared(root).queryBase("Q.base", {});
    assert.deepEqual(paths(result), expected, filter);
    assert.equal(/file\.name has no extension/u.test(result.warnings.join("\n")), warned, filter);
  }
});

test("a declared reply is labeled: evaluate false, formulas omitted, path order, ignored limit", async t => {
  const root = await vault(t, {
    "Q.base": "formulas:\n  score: 'rang * 2'\nproperties:\n  formula.score: {}\n  note.statut: {}\n" +
      "filters: 'rang > 0'\nviews:\n  - type: table\n    name: Rows\n    limit: 1\n" +
      "    order: [file.name, entité, formula.score, file.mtime]\n    sort:\n      - property: formula.score\n        direction: DESC\n" +
      "    groupBy:\n      property: statut\n      direction: ASC\n",
    "b.md": note("rang: 2\nentité: \"[[Client]]\"\nstatut: actif"),
    "a.md": note("rang: 3\nstatut: actif"),
    "c.md": note("rang: 1\nentité:\n  - [[Client]]"),
  });
  const result = await declared(root).queryBase("Q.base", { evaluate: true, limit: 2, page: 1 });
  assert.equal(result.evaluate, false);
  assert.equal(result.selectionTier, "declared");
  assert.equal(result.freshness, "local-disk");
  assert.equal(result.upstreamSync, "unknown");
  assert.equal(result.declared.desktopIdentical, false);
  assert.equal(result.declared.order, "path");
  assert.deepEqual(result.declared.omittedFormulas, ["formula.score"]);
  assert.deepEqual(result.declared.omittedColumns, ["file.mtime"]);
  assert.equal(result.declared.viewLimitIgnored, 1);
  assert.equal(result.declared.groupingIgnored, true);
  assert.equal(result.total, 3);
  assert.deepEqual(paths(result), ["a.md", "b.md"]);
  assert.deepEqual(result.rows[1].props, { "file.name": "b", "note.entité": "[[Client]]", "note.statut": "actif" });
  assert.match(result.warnings.join("\n"), /not proven identical/u);
  assert.match(result.warnings.join("\n"), /deterministic by vault path/u);
  assert.match(result.warnings.join("\n"), /view limit is ignored/u);
  const second = await declared(root).queryBase("Q.base", { limit: 2, page: 2 });
  assert.deepEqual(second.rows.map(row => [row.file.path, row.props["note.entité"]]), [["c.md", ["[[Client]]"]]]);
  // A request filter and sort still apply, then the path breaks ties.
  const sorted = await declared(root).queryBase("Q.base", { filter: { statut: "actif" }, sort: [{ prop: "rang", dir: "desc" }] });
  assert.deepEqual(paths(sorted), ["a.md", "b.md"]);
  assert.equal(sorted.declared.order, "request-sort-then-path");
});

test("the strict selector keeps priority; the declared tier answers only its refusals", async t => {
  const root = await vault(t, {
    "Strict.base": base('file.ext == "md"', {}, ""),
    "Accents.base": base({ and: ['entité == "Été"'] }),
    "A.md": note("statut: actif\nentité: Été"),
  });
  const strict = await declared(root).queryBase("Strict.base", { evaluate: false });
  assert.equal(strict.source, "filesystem-selection");
  assert.equal(strict.selectionTier, undefined);
  // Without the option, the same Base outside strict selection still refuses.
  await assert.rejects(new HeadlessBaseSelectionService(root).queryBase("Accents.base", { evaluate: true }),
    error => error.details?.reasonCode === desktopRequired && error.details.declaredBaseFeature === undefined);
  await assert.rejects(new HeadlessBaseSelectionService(root, false, true).queryBase("Accents.base", {}),
    error => error.details?.reasonCode === "base_query_requires_obsidian");
  assert.deepEqual(paths(await declared(root).queryBase("Accents.base", { evaluate: true })), ["A.md"]);
  // The target compiler takes precedence and never serves rows.
  const target = new HeadlessBaseSelectionService(root, true, false, { declaredTier: true });
  assert.equal(target.declaredTier, false);
  await assert.rejects(target.queryBase("Accents.base", { evaluate: true }),
    error => error.details?.feature === "evaluate_required" || error.details?.feature === "target_execution_unavailable");
});

test("constructions outside the grammar refuse with a position, never the expression or the view name", async t => {
  const refusals = [
    ['formula.score > 1', "formula_reference"],
    ['this.file == file', "expression_context"],
    ["file.links.contains(link(\"A\"))", "file_links"],
    ["file.backlinks.contains(link(\"A\"))", "file_links"],
    ['file.hasLink(this.file)', "link_or_tag_method"],
    ['file.hasTag("x")', "link_or_tag_method"],
    ['file.tags.contains("x")', "file_tags"],
    ['file.ctime > 0', "file_dates"],
    ['file.mtime > 0', "file_dates"],
    ['échéance < today()', "date_function"],
    ['échéance < now()', "date_function"],
    ['échéance == date("2026-01-01")', "date_function"],
    ['file.name.replace(/^A/, "")', "string_transform"],
    ['statut.split(",").contains("a")', "string_transform"],
    ['tags.map(value).contains("a")', "list_transform"],
    ['tags.filter(value).contains("a")', "list_transform"],
    ['parent.isType("array")', "type_test"],
    ['tags[0] == "a"', "index_expression"],
    ['file == "A.md"', "file_object"],
    ['number(rang) > 1', "function"],
    ['rang >', "expression_syntax"],
  ];
  for (const [expression, feature] of refusals) {
    const yaml = base({ and: ['statut == "actif"', { or: [expression] }] });
    assert.throws(() => compileDeclaredBase(yaml), error => {
      assert.equal(error.feature, feature, expression);
      assert.equal(error.at, "filters.and[1].or[0]", expression);
      return true;
    }, expression);
  }
  const root = await vault(t, {
    "Q.base": "filters:\n  and:\n    - 'rang > 0'\nviews:\n  - type: table\n    name: Secret view name\n    filters:\n      or:\n        - 'formula.private_score > 3'\n",
    "Grouped.base": "views:\n  - type: table\n    name: G\n    groupBy:\n      property: statut\n      direction: ASC\n    groupOrder: [a]\n",
    "A.md": note("rang: 1"),
  });
  for (const [service, code] of [[declared(root), "FORBIDDEN"],
    [new HeadlessBaseSelectionService(root, false, true, { declaredTier: true }), "SERVICE_UNAVAILABLE"]]) {
    const error = await service.queryBase("Q.base", { evaluate: true }).catch(failure => failure);
    assert.equal(error.code, code);
    const payload = publicMcpToolErrorPayload(error, { operation: "BasesQuery", toolName: "bases_query", params: {} });
    assert.equal(payload.error.details.declaredBaseFeature, "formula_reference");
    assert.equal(payload.error.details.declaredBaseConstruction, "views[0].filters.or[0]");
    const text = JSON.stringify(payload);
    assert.doesNotMatch(text, /private_score|Secret view name/u);
  }
  await assert.rejects(declared(root).queryBase("Grouped.base", {}),
    error => error.details.declaredBaseFeature === "grouped_row_selection");
  assert.ok(DECLARED_BASE_FEATURES.has("formula_reference"));
});

test("accented paths, Unicode keys, unquoted links and malformed notes", async t => {
  const notes = {};
  // More than the strict selector's 500 property notes, with no positive folder filter.
  for (let i = 0; i < 620; i++) notes[`Notes/N${String(i).padStart(4, "0")}.md`] = note(`statut: ${i % 3 ? "clos" : "actif"}`);
  const root = await vault(t, {
    ...notes,
    "Réunions/Café #1 [brouillon].md": note("collection:\n  - [[Réunions]]\nstatut: actif\nentité: Été"),
    "Réunions/Second.md": note("collection:\n  - \"[[Réunions]]\"\nstatut: actif"),
    "Réunions/Cassé.md": "---\ncollection: [[[Réunions]]\nstatut: : actif\n---\n",
    "Réunions/Mapped.md": note("collection:\n  nested: value\nstatut: actif"),
    "Réunions/NFD.md": note("état: ok\ncollection: [\"[[Réunions]]\"]\nstatut: actif"),
    "R.base": base({ and: ['collection.contains(link("Réunions"))', 'statut == "actif"'] }),
    "Accents.base": base({ and: ['état == "ok" || entité == "Été"'] }),
    "All.base": base({ and: ['statut == "actif"'] }),
  });
  const result = await declared(root).queryBase("R.base", {});
  assert.deepEqual(paths(result), ["Réunions/Café #1 [brouillon].md", "Réunions/NFD.md", "Réunions/Second.md"]);
  assert.equal(result.declared.atypicalNotes, 2);
  assert.equal(result.declared.malformedFrontmatter, 1);
  assert.match(result.warnings.join("\n"), /2 notes have a property value/u);
  assert.match(result.warnings.join("\n"), /1 candidate notes have frontmatter that does not parse/u);
  assert.deepEqual(paths(await declared(root).queryBase("Accents.base", {})),
    ["Réunions/Café #1 [brouillon].md", "Réunions/NFD.md"]);
  const all = await declared(root).queryBase("All.base", { limit: 500 });
  assert.equal(all.total, 207 + 4);
  assert.equal(all.rows.length, 500 > all.total ? all.total : 500);
});

test("Obsidian and server exclusions, hidden folders and links leaving the vault", async t => {
  const outside = await vault(t, { "Outside.md": note("état: actif") });
  const root = await vault(t, {
    ".obsidian/app.json": JSON.stringify({ userIgnoreFilters: ["Ignored/"] }),
    ".hidden/H.md": note("état: actif"),
    "Ignored/I.md": note("état: actif"),
    "tmp/T.md": note("état: actif"),
    "Kept/K.md": note("état: actif"),
    "Q.base": base({ and: ['état == "actif"'] }),
  });
  await symlink(outside, path.join(root, "Linked"), "junction");
  const result = await declared(root).queryBase("Q.base", {});
  assert.deepEqual(paths(result), ["Kept/K.md"]);
  assert.ok(result.declared.excludedByServerPolicy >= 1);
  assert.equal(result.declared.skippedEntries, 1);
  await writeFile(path.join(root, ".obsidian/app.json"), JSON.stringify({ userIgnoreFilters: ["/(a|b)+/"] }));
  await assert.rejects(declared(root).queryBase("Q.base", {}),
    error => error.details.declaredBaseFeature === "obsidian_excluded_files");
});

test("the property index rereads a note as soon as it changes", async t => {
  const root = await vault(t, { "A.md": note("état: actif"), "Q.base": base({ and: ['état == "actif"'] }) });
  const service = declared(root);
  const first = await service.queryBase("Q.base", {});
  assert.deepEqual(paths(first), ["A.md"]);
  const warm = await service.queryBase("Q.base", {});
  assert.deepEqual(warm.declared.propertyIndex, { reused: 1, refreshed: 0 });
  await writeFile(path.join(root, "A.md"), note("état: clos"));
  const stamp = new Date(Date.now() + 5_000);
  await utimes(path.join(root, "A.md"), stamp, stamp);
  const edited = await service.queryBase("Q.base", {});
  assert.deepEqual(paths(edited), []);
  assert.equal(edited.declared.propertyIndex.refreshed, 1);
  // The index stays bounded and evicts the oldest entry when full.
  await writeFile(path.join(root, "B.md"), note("état: actif"));
  await writeFile(path.join(root, "C.md"), note("état: actif"));
  const index = new DeclaredPropertyIndex(2);
  for (const name of ["A.md", "B.md", "C.md"]) await index.read(path.join(root, name));
  assert.equal(index.size, 2);
  const afterEvict = { reused: 0, refreshed: 0 };
  await index.read(path.join(root, "A.md"), afterEvict);
  assert.deepEqual(afterEvict, { reused: 0, refreshed: 1 });
});

test("unsupported request filters and sorts refuse upfront instead of returning empty or unsorted rows", async t => {
  const root = await vault(t, {
    "Q.base": base({ and: ['statut == "actif"'] }),
    "A.md": note("statut: actif"),
    "B.md": note("statut: actif"),
  });
  const service = declared(root);
  for (const [request, feature, at] of [
    [{ filter: { "file.mtime": { gt: 0 } } }, "file_dates", "request.filter"],
    [{ filter: { "file.ctime": { gt: 0 } } }, "file_dates", "request.filter"],
    [{ filter: { "file.size": { gt: 0 } } }, "file_field", "request.filter"],
    [{ filter: { and: ["file.mtime > 0"] } }, "file_dates", "request.filter"],
    [{ filter: { and: ['file.hasTag("x")'] } }, "request_filter", "request.filter"],
    [{ sort: [{ prop: "file.mtime", dir: "desc" }] }, "file_dates", "request.sort"],
    [{ sort: [{ prop: "file.ctime", dir: "asc" }] }, "file_dates", "request.sort"],
    [{ sort: [{ prop: "file.size", dir: "desc" }] }, "file_field", "request.sort"],
    [{ sort: [{ prop: "file.links", dir: "asc" }] }, "file_links", "request.sort"],
    [{ sort: [{ prop: "file.tags", dir: "asc" }] }, "file_tags", "request.sort"],
    [{ sort: [{ prop: "formula.score", dir: "desc" }] }, "request_formula", "request.sort"],
  ]) {
    const error = await service.queryBase("Q.base", request).catch(failure => failure);
    assert.equal(error?.details?.declaredBaseFeature, feature, JSON.stringify(request));
    assert.equal(error?.details?.declaredBaseConstruction, at, JSON.stringify(request));
    const payload = publicMcpToolErrorPayload(error, { operation: "BasesQuery", toolName: "bases_query", params: {} });
    assert.equal(payload.error.details.declaredBaseFeature, feature, JSON.stringify(request));
    assert.equal(payload.error.details.declaredBaseConstruction, at, JSON.stringify(request));
  }
});

test("negated client filters keep malformed and atypical notes out and count them", async t => {
  const root = await vault(t, {
    // Saved filter has a formula column so strict selection refuses and declared tier answers.
    "Q.base": "formulas:\n  f: 'n'\nfilters:\n  and:\n    - 'file.ext == \"md\"'\nviews:\n  - type: table\n    name: Rows\n",
    "Good.md": note("n: 1"),
    "Two.md": note("n: 2"),
    "Broken.md": "---\nn: [\n---\nBody.\n",
    "Mapped.md": note("n:\n  nested: 1"),
  });
  const service = declared(root);
  const negated = await service.queryBase("Q.base", { filter: { not: { n: 2 } } });
  assert.deepEqual(paths(negated), ["Good.md"]);
  assert.equal(negated.declared.atypicalNotes, 2);
  assert.equal(negated.declared.malformedFrontmatter, 1);

  const negatedExpr = await service.queryBase("Q.base", { filter: { not: "n == 2" } });
  assert.deepEqual(paths(negatedExpr), ["Good.md"]);
  assert.equal(negatedExpr.declared.atypicalNotes, 2);
  assert.equal(negatedExpr.declared.malformedFrontmatter, 1);

  // Strong Kleene: a file-level false short-circuits the atypical branch.
  const narrowed = await service.queryBase("Q.base", {
    filter: { and: [{ "file.name": "Good" }, { not: { n: 2 } }] },
  });
  assert.deepEqual(paths(narrowed), ["Good.md"]);
  assert.equal(narrowed.declared.atypicalNotes, undefined);
  assert.equal(narrowed.declared.malformedFrontmatter, undefined);
});

test("path normalization collisions refuse with CONFLICT instead of duplicating row identities", async t => {
  // NBSP vs space coexists on Linux, Windows and macOS.
  const root = await vault(t, {
    "Q.base": base({ and: ['statut == "actif"'] }),
    "Team A.md": note("statut: actif"),
    "Team\u00a0A.md": note("statut: actif"),
  });
  await assert.rejects(declared(root).queryBase("Q.base", {}), error =>
    error.code === "CONFLICT" && error.details?.reasonCode === "path_normalization_collision");

  // Colliding .base definitions also fail with CONFLICT.
  const baseRoot = await vault(t, {
    "My Base.base": base({ and: ['statut == "actif"'] }),
    "My\u00a0Base.base": base({ and: ['statut == "actif"'] }),
    "A.md": note("statut: actif"),
  });
  await assert.rejects(declared(baseRoot).queryBase("My Base.base", {}), error =>
    error.code === "CONFLICT" && error.details?.reasonCode === "path_normalization_collision");

  // NFC vs NFD coexists on Linux and Windows (skipped only when the OS folds filenames).
  const unicodeRoot = await vault(t, {
    "Q.base": base({ and: ['statut == "actif"'] }),
    "Caf\u00e9.md": note("statut: actif"),
    "Cafe\u0301.md": note("statut: actif"),
  });
  const { readdir } = await import("node:fs/promises");
  const diskEntries = (await readdir(unicodeRoot)).filter(name => name.endsWith(".md"));
  if (diskEntries.length === 2) {
    await assert.rejects(declared(unicodeRoot).queryBase("Q.base", {}), error =>
      error.code === "CONFLICT" && error.details?.reasonCode === "path_normalization_collision");
  }
});

test("client filter parity (file.name basename, explicit null vs absent), NBSP inFolder and unquoted aliased links", async t => {
  const root = await vault(t, {
    "Q.base": "formulas:\n  f: 'statut'\nfilters:\n  and:\n    - 'statut == \"actif\"'\nviews:\n  - type: table\n    name: Rows\n",
    "Alpha.md": note("statut: actif\nlabel: null"),
    "Alpha-2.md": note("statut: actif"),
    "Team A/Aliased.md": note("statut: actif\ncollection:\n  - [[Target|Display Alias]]\n  - [[Folder/Deep#Section|Deep Alias]]"),
    "Folder.base": base({ and: ['file.inFolder("Team\u00a0A")'] }),
    "Links.base": base({ and: ['collection.contains(link("Target"))', 'collection.contains(link("Deep"))'] }),
  });
  const service = declared(root);
  assert.deepEqual(paths(await service.queryBase("Q.base", { filter: { "file.name": "Alpha" } })), ["Alpha.md"]);
  assert.deepEqual(paths(await service.queryBase("Q.base", { filter: { "file.name": "Alpha.md" } })), []);
  assert.deepEqual(paths(await service.queryBase("Q.base", { filter: { "note.label": null } })), ["Alpha.md"]);
  const sorted = await service.queryBase("Q.base", {
    filter: { "file.name": ["Alpha", "Alpha-2"] },
    sort: [{ prop: "file.name", dir: "asc" }],
  });
  assert.deepEqual(paths(sorted), ["Alpha.md", "Alpha-2.md"]);
  assert.deepEqual(paths(await service.queryBase("Folder.base", {})), ["Team A/Aliased.md"]);
  assert.deepEqual(paths(await service.queryBase("Links.base", {})), ["Team A/Aliased.md"]);

  // Mixed YAML numbers and numeric strings sort transitively (never cyclic 2 < 10 < "11" < 2).
  const mixedRoot = await vault(t, {
    "M.base": "formulas:\n  f: 'v'\nfilters:\n  and:\n    - 'file.ext == \"md\"'\nviews:\n  - type: table\n    name: Rows\n",
    "a-str11.md": note('v: "11"'),
    "b-num2.md": note("v: 2"),
    "c-num10.md": note("v: 10"),
    "d-str2.md": note('v: "2"'),
    "e-null.md": note("v: null"),
    "f-bool.md": note("v: true"),
  });
  const asc = await declared(mixedRoot).queryBase("M.base", { sort: [{ prop: "v", dir: "asc" }] });
  assert.deepEqual(paths(asc), ["f-bool.md", "b-num2.md", "c-num10.md", "a-str11.md", "d-str2.md", "e-null.md"]);
  const desc = await declared(mixedRoot).queryBase("M.base", { sort: [{ prop: "v", dir: "desc" }] });
  assert.deepEqual(paths(desc), ["e-null.md", "d-str2.md", "a-str11.md", "c-num10.md", "b-num2.md", "f-bool.md"]);
});

test("concurrent property index reads keep weight bounded and per-query counters isolated", async t => {
  const root = await vault(t, {
    "Q.base": base({ and: ['état == "actif"'] }),
    "A.md": note("état: actif"),
    "B.md": note("état: actif"),
    "C.md": note("état: actif"),
    "D.md": note("état: actif"),
  });
  // Concurrent reads of the same file must not double-count weight or empty the cache.
  const index = new DeclaredPropertyIndex(2, 450);
  await Promise.all(Array.from({ length: 12 }, () => index.read(path.join(root, "A.md"))));
  assert.equal(index.size, 1);
  const stats = { reused: 0, refreshed: 0 };
  await index.read(path.join(root, "A.md"), stats);
  assert.deepEqual(stats, { reused: 1, refreshed: 0 });

  // A concurrent write while another read is in flight must never serve stale properties to a newer reader.
  const raceRoot = await vault(t, { "Race.md": note("n: 1") });
  const raceFile = path.join(raceRoot, "Race.md");
  let releaseFirst;
  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  let reads = 0;
  const { readFile } = await import("node:fs/promises");
  const raceIndex = new DeclaredPropertyIndex(10, 1024 * 1024, async (file) => {
    const content = await readFile(file, "utf8");
    if (++reads === 1) {
      firstStarted();
      await gate;
    }
    return content;
  });
  const q1Stats = { reused: 0, refreshed: 0 };
  const q2Stats = { reused: 0, refreshed: 0 };
  const q3Stats = { reused: 0, refreshed: 0 };
  const q1Promise = raceIndex.read(raceFile, q1Stats);
  await started;
  await writeFile(raceFile, note("n: 222"));
  const q2Promise = raceIndex.read(raceFile, q2Stats);
  releaseFirst();
  const [q1, q2] = await Promise.all([q1Promise, q2Promise]);
  assert.equal(q1.properties.n, 1);
  assert.equal(q2.properties.n, 222);
  assert.deepEqual(q1Stats, { reused: 0, refreshed: 1 });
  assert.deepEqual(q2Stats, { reused: 0, refreshed: 1 });
  const q3 = await raceIndex.read(raceFile, q3Stats);
  assert.equal(q3.properties.n, 222);
  assert.deepEqual(q3Stats, { reused: 1, refreshed: 0 });

  // Concurrent warm queries each report their own reused count without cross-talk.
  const service = declared(root);
  await service.queryBase("Q.base", {});
  const [first, second] = await Promise.all([service.queryBase("Q.base", {}), service.queryBase("Q.base", {})]);
  assert.deepEqual(first.declared.propertyIndex, { reused: 4, refreshed: 0 });
  assert.deepEqual(second.declared.propertyIndex, { reused: 4, refreshed: 0 });
});

test("bases_query reports the Sync state exactly as the direct reads do", async t => {
  const { config } = await import("../dist/config/index.js");
  const { readConfiguredHeadlessSync } = await import("../dist/services/upstreamSyncEvidence.js");
  const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
  const root = await vault(t, { "Q.base": base({ and: ['état == "actif"'] }), "A.md": note("état: actif") });
  const receiptDirectory = await realpath(await mkdtemp(path.join(os.tmpdir(), "base-declared-receipt-")));
  const receiptPath = path.join(receiptDirectory, "receipt.json");
  const saved = [config.obsidianVaultPath, config.upstreamSyncHeartbeatFile];
  t.after(async () => {
    [config.obsidianVaultPath, config.upstreamSyncHeartbeatFile] = saved;
    await rm(receiptDirectory, { recursive: true, force: true });
  });
  config.obsidianVaultPath = root;
  const pulled = new Date(Date.now() - 10_000).toISOString();
  await writeFile(receiptPath, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(root),
    clientBinding: "a".repeat(64), heartbeatAt: new Date().toISOString(), state: "ok",
    lastSuccessfulPull: { startedAt: pulled, completedAt: pulled } }));
  config.upstreamSyncHeartbeatFile = receiptPath;
  const reads = await readConfiguredHeadlessSync();
  const answer = await declared(root).queryBase("Q.base", {});
  assert.equal(answer.source, "filesystem-declared");
  for (const key of ["upstreamSync", "lastSuccessfulPullAt", "evidenceSource"]) assert.equal(answer[key], reads[key], key);
  assert.equal(answer.upstreamSync, "current");
});

test("the public route validates the request before the declared tier", async t => {
  const root = await vault(t, { "Q.base": base({ and: ['état == "actif"'] }), "A.md": note("état: actif") });
  const service = declared(root);
  const run = request => processBasesQuery(BasesQueryDispatchSchema.parse({ base_id: "Q.base", ...request }), {}, undefined, service);
  assert.deepEqual(paths(await run({})), ["A.md"]);
  await assert.rejects(run({ filter: { not: { statut: { unsupported: 1 } } } }), error => error.node !== undefined);
  await assert.rejects(run({ sort: [{ prop: "formula.x" }] }), error => error.details.declaredBaseFeature === "request_formula");
});

test("the server enables the declared tier only with its setting, in every headless mode", { concurrency: 1 }, async t => {
  const root = await vault(t, {
    "Q.base": "formulas:\n  f: 'rang'\nfilters:\n  and:\n    - 'statut == \"actif\"'\nviews:\n  - type: table\n    name: Rows\n",
    "A.md": note("statut: actif"), "B.md": note("statut: clos"),
  });
  async function run(mode, settings, verify) {
    const client = new Client({ name: "declared-fixture", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: ["dist/index.js"],
        env: { ...getDefaultEnvironment(), ...isolatedStateEnv(),
          OBSIDIAN_RUNTIME_MODE: mode, OBSIDIAN_VAULT: root, OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, ".scratch", mode + Object.keys(settings).join("-") + ".sqlite"),
          OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_EVENTS_ENABLED: "false",
          OBSIDIAN_API_KEY: "synthetic-loopback-key", OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
          MCP_TRANSPORT_TYPE: "stdio", MCP_PROTOCOL_MODE: "legacy", MCP_WRITE_MODE: "readonly",
          MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false", ...settings },
      }));
      const tools = (await client.listTools()).tools;
      const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
      await verify(call, tools.find(tool => tool.name === "bases_query")?.description ?? "");
    } finally {
      await client.close();
    }
  }
  for (const mode of ["headless-readonly", "headless-guarded", "headless-filesystem"]) {
    await run(mode, { OBSIDIAN_HEADLESS_BASES_DECLARED: "true" }, async (call, description) => {
      assert.match(description, /labeled declared rows/u, mode);
      const reply = await call("bases_query", { base_id: "Q.base" });
      assert.deepEqual([reply.source, reply.evaluate, reply.total], ["filesystem-declared", false, 1], mode);
      assert.deepEqual(reply.declared.omittedFormulas, ["formula.f"], mode);
      const schema = await call("bases_get_schema", { base_id: "Q.base" });
      assert.equal(schema.error.details.reasonCode, "base_schema_requires_obsidian", mode);
    });
  }
  await run("headless-readonly", {}, async (call, description) => {
    assert.doesNotMatch(description, /declared/u);
    const reply = await call("bases_query", { base_id: "Q.base" });
    assert.equal(reply.error.details.reasonCode, "base_query_requires_obsidian");
  });
  await run("headless-readonly", { OBSIDIAN_HEADLESS_BASES_DECLARED: "true", OBSIDIAN_HEADLESS_BASES_TARGET: "true" },
    async (call, description) => {
      assert.match(description, /does not serve rows/u);
      const reply = await call("bases_query", { base_id: "Q.base" });
      assert.equal(reply.error.details.reasonCode, desktopRequired);
      assert.equal(reply.rows, undefined);
    });
});
