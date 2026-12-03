import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdir, mkdtemp, writeFile, rename, rm, realpath, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { compileHeadlessBaseSelection } from "../dist/services/headlessBaseSelectionCompiler.js";
import { TOOL_PROFILE_IDS } from "../dist/mcp-server/toolProfiles.js";
import { build as buildUtilityCorpus } from "./native-oracle/bases-utility-corpus.mjs";
import { buildBridgeQueryCorpus } from "./native-oracle/bases-bridge-query-corpus.mjs";
import { buildViewSelectionCorpus } from "./native-oracle/bases-view-selection-corpus.mjs";
import { pinnedDigest } from "./native-oracle/corpus.mjs";
import { basesSelectionInput } from "./native-oracle/bases-selection-corpus.mjs";
import { defaultCorpus, materialize } from "./native-oracle/fuzz/corpus.mjs";
import { pathSpacesProbe } from "./native-oracle/path-spaces-probe.mjs";
import { compare, loadReplaySelector } from "./native-oracle/replay.mjs";

process.env.OBSIDIAN_RUNTIME_MODE = "live";
process.env.OBSIDIAN_API_KEY = "synthetic-loopback-key";
process.env.OBSIDIAN_BASE_URL = "http://127.0.0.1:1";
const { publicMcpToolErrorPayload } = await import("../dist/utils/internal/errorHandler.js");
const { HeadlessBaseSelectionService } = await import("../dist/services/headlessBaseSelectionService.js");
const { HeadlessVaultReader } = await import("../dist/services/headlessVaultReader.js");
const { LocalBasesService } = await import("../dist/services/localBasesService.js");
const { config } = await import("../dist/config/index.js");

import { compareSample, makeSample } from "./native-oracle/host-judge/cases.mjs";
import { benchMarkers, prefix } from "./native-oracle/host-judge/fixtures.mjs";

const oracle = new URL("./native-oracle/fixtures/", import.meta.url);
const fixture = async file => JSON.parse(await readFile(new URL(file + ".json", oracle), "utf8"));
const desktopRequired = "base_row_selection_requires_desktop";
const requiresDesktop = error => error.details?.reasonCode === desktopRequired;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function vault(t, files) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "base-selection-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, { flag: "wx" });
  }
  return root;
}

test("historical oracle replay reports an absent legacy selector with the strict compiler installed", async () => {
  const native = await fixture("obsidian-1.15.1");
  const select = await loadReplaySelector("dist");
  // Exercise the real discovery and reporting without starting a link-index worker.
  const report = compare(native, {
    inventory: Object.keys(native.notes), notes: {}, queries: native.bases.map(() => ({})),
    hasSelector: Boolean(select),
  });
  assert.ok(report.unavailable.some(item =>
    item.surface === "base-row-selector" && item.reason === "row-selector-absent" && !item.scope));
});

function projection(row, properties, observation) {
  const extension = path.posix.extname(row);
  const slash = row.lastIndexOf("/");
  const basename = path.posix.basename(row, extension);
  return {
    file: { path: row, name: basename },
    props: Object.fromEntries(properties.flatMap(key => {
      const known = {
        "file.ext": extension.slice(1).toLowerCase(),
        "file.folder": slash === -1 ? "" : row.slice(0, slash),
      };
      const value = key.startsWith("file.") ? known[key] :
        observation.notes[row]?.frontmatter[key.replace(/^note\./u, "")];
      return value === undefined ? [] : [[key, value]];
    })),
  };
}

test("accepted disk selections agree with the Markdown rows in historical Bases view captures", async t => {
  const captures = [
    [defaultCorpus, await fixture("obsidian-1.15.1")],
    [pathSpacesProbe, await fixture("path-spaces-1.15.1")],
    ...await Promise.all([1729, 2718].map(async seed => [
      materialize(await fixture("fuzz/seed-" + seed + ".input")),
      await fixture("fuzz/seed-" + seed + ".native"),
    ])),
    [{ ...basesSelectionInput, corpusDigest: digest(basesSelectionInput) }, await fixture("bases-selection-1.15.1")],
  ];
  let identical = 0;
  let refused = 0;
  let count = 0;
  for (const [corpus, observation] of captures) {
    assert.equal(observation.corpusDigest, corpus.corpusDigest);
    assert.equal(observation.obsidianVersion, "1.15.1");
    assert.equal(observation.basesApi, "Plugin.registerBasesView/BasesView.data.data");
    const root = await vault(t, corpus.files);
    const service = new HeadlessBaseSelectionService(root);
    for (const entry of observation.bases) {
      assert.equal(entry.status, "observed", entry.path);
      const name = observation.corpus + "/" + entry.path;
      const yaml = corpus.files[entry.path];
      let compiled;
      try {
        compiled = compileHeadlessBaseSelection(yaml, entry.view);
      } catch (error) {
        assert.equal(error.details?.reasonCode, desktopRequired, name);
      }
      // The view API and base:query can choose different rows under a limit.
      // The direct base:query test replays these stored views in full.
      if (compiled?.viewLimit !== undefined) continue;
      count++;
      if (compiled && !compiled.filterKeys.size) {
        // Check native membership independently, even when the public query
        // must refuse because native order or path identity is ambiguous.
        assert.deepEqual(observation.files.filter(compiled.matches).sort(), entry.paths, name);
      }
      const sortable = observation.corpus === "snapshot-parity" &&
        ["/and.base", "/not.base", "/sort-numeric.base", "/sort-ties.base", "/null-vs-missing.base"].some(suffix => entry.path.endsWith(suffix));
      const eligibleSort = sortable && entry.path.endsWith("/sort-numeric.base");
      const request = { view: entry.view, evaluate: true,
        ...(sortable && { sort: [{ prop: "note.score", dir: "desc" }] }),
        ...(eligibleSort && { limit: 1, page: 2 }),
      };
      const markdownRows = entry.paths.filter(row => Object.hasOwn(observation.notes, row));
      // Historical Bases view captures contain sorted membership only.
      // Compare pagination only for the captured deterministic numeric sort.
      if (eligibleSort) {
        assert.deepEqual(markdownRows.map(row => observation.notes[row].frontmatter.score).sort((a, b) => b - a),
          [30, 10, 2], name);
      }
      let result;
      try {
        result = await service.queryBase(entry.path, request);
      } catch (error) {
        assert.ok([desktopRequired, "path_normalization_collision"].includes(error.details?.reasonCode), name);
        assert.ok(!eligibleSort && !entry.path.endsWith("/single-projection.base") &&
          !entry.path.endsWith("/other-view.base"), "qualified case was refused: " + name);
        refused++;
        continue;
      }
      assert.ok(compiled, "an unsupported Base was accepted: " + name);
      assert.ok(!entry.path.endsWith("/formula-column.base"), "native formula output was omitted: " + name);
      const expectedRows = eligibleSort ? ["Data/Alpha.md"] : markdownRows;
      const { warnings, baseSnapshot, ...resultCore } = JSON.parse(JSON.stringify(result));
      assert.deepEqual(warnings, [], name);
      assert.deepEqual(baseSnapshot, {
        contractVersion: 1, path: entry.path,
        sha256: createHash("sha256").update(yaml).digest("hex"),
        bindingFingerprint: createHash("sha256").update("filesystem-selection\0" + root).digest("hex"),
      }, name);
      resultCore.rows.sort((a, b) => a.file.path < b.file.path ? -1 : 1);
      assert.deepEqual(resultCore, {
        source: "filesystem-selection", freshness: "local-disk", upstreamSync: "unknown",
        evaluate: true, total: markdownRows.length, page: eligibleSort ? 2 : 1,
        rows: expectedRows.map(row => projection(row, compiled.properties, observation)),
      }, name);
      identical++;
    }
  }
  assert.ok(count >= 40 && identical > 0 && refused > 0);
  t.diagnostic("Native captures " + count + ", identical " + identical +
    ", refused " + refused + ", accepted discrepancies 0");
});

test("filesystem answers and refusals match the native Bases query utility corpus", async t => {
  const capture = await fixture("bases-utility-1.15.1");
  const input = buildUtilityCorpus();
  assert.equal(digest(input), capture.corpusSha256);
  const expected = new Map(capture.probes.map(probe => [probe.id, probe]));
  for (const probe of selectedProbes(input.probes)) {
    const evidence = expected.get(probe.id);
    assert.ok(evidence, probe.id);
    const files = Object.fromEntries(Object.entries(input.files).filter(([file]) =>
      file === probe.path || file.startsWith(probe.folder + "/")));
    const root = await vault(t, files);
    const query = () => new HeadlessBaseSelectionService(root).queryBase(probe.path, probe.request);
    if (evidence.requiresDesktop) {
      await assert.rejects(query, error => requiresDesktop(error) &&
        error.details.feature === evidence.requiresDesktop, probe.id);
    } else {
      const result = await query().catch(error => {
        if (!requiresDesktop(error)) throw error;
        assert.fail(probe.id + ": unexpected refusal " + error.details.feature);
      });
      const { evaluate, total, page, rows, warnings } = JSON.parse(JSON.stringify(result));
      assert.deepEqual({ evaluate, total, page, rows, warnings }, evidence.expected, probe.id);
    }
  }
});

function selectedProbes(probes) {
  const ids = process.env.BASES_UTILITY_MUTATION_PROBES?.split(",");
  if (!ids) return probes;
  const filtered = probes.filter(probe => ids.includes(probe.id));
  assert.equal(filtered.length, ids.length, "unknown mutation probe");
  return filtered;
}

test("view limits and file predicates replay the Desktop base:query captures", async t => {
  const capture = await fixture("bases-view-selection-1.15.1");
  const input = buildViewSelectionCorpus();
  assert.equal(capture.obsidianVersion, "1.15.1");
  assert.equal(capture.basesApi, "base:query");
  assert.equal(capture.corpus, input.corpusId);
  assert.equal(capture.corpusDigest, input.corpusDigest);
  assert.equal(capture.artifact.sha256, pinnedDigest);
  assert.deepEqual(capture.nativeQueries.map(({ id }) => id), input.nativeQueries.map(({ id }) => id));

  // Explicit refusals keep the admitted syntax and inputs bounded, including
  // cases where Desktop happens to return rows for an unsupported expression.
  const refused = {
    "limit-negative": "view_limit", "limit-fraction": "view_limit", "limit-quoted": "view_limit",
    "limit-null": "view_limit", "limit-overflow": "view_limit",
    "limit-path-tie": "native_row_order", "limit-accented-order": "native_order_locale",
    "prefix-decomposed": "non_nfc_path_literal", "prefix-dynamic": "filter_expression",
    "prefix-non-string": "filter_expression", "negate-bare-comparison": "filter_expression",
    "negate-unknown-function": "tags", "negate-boolean-expression": "filter_expression",
    "property-dynamic": "file_name_semantics", "property-non-string": "filter_expression",
    "property-explicit-list-empty": "note_frontmatter",
    "property-implicit-null": "note_frontmatter", "property-object": "note_frontmatter",
  };
  const observations = new Map(capture.nativeQueries.map(probe => [probe.id, probe]));
  let accepted = 0;
  let declined = 0;
  for (const probe of selectedProbes(input.nativeQueries)) {
    const { id, path: base, folder, request, property = "note.score" } = probe;
    const evidence = observations.get(id);
    const files = Object.fromEntries(Object.entries(input.files).filter(([file]) =>
      file === base || file.startsWith(folder + "/")));
    const root = await vault(t, files);
    const query = () => new HeadlessBaseSelectionService(root).queryBase(base, request);
    if (Object.hasOwn(refused, id)) {
      await assert.rejects(query, error => requiresDesktop(error) &&
        error.details.feature === refused[id], id);
      declined++;
      continue;
    }

    assert.ok(Array.isArray(evidence.rows), id + ": missing native rows");
    const rows = evidence.rows.map(({ path }) => {
      const { name, frontmatter } = capture.notes[path];
      return { file: { path, name }, frontmatter };
    });
    const filtered = rows.filter(({ file, frontmatter }) =>
      (request.filter?.["file.path"] === undefined || file.path === request.filter["file.path"]) &&
      (request.filter?.["note.score"] === undefined || frontmatter.score > request.filter["note.score"].gt));
    if (request.sort) filtered.sort((a, b) => {
      for (const { prop, dir } of request.sort) {
        const key = prop.slice("note.".length);
        const difference = a.frontmatter[key] - b.frontmatter[key];
        if (difference) return dir === "desc" ? -difference : difference;
      }
      return 0;
    });
    const page = request.page ?? 1;
    const storedLimit = parse(files[base]).views.find(view => view.name === probe.view).limit;
    const limit = Math.max(1, Math.min(500, request.limit ?? storedLimit ?? 20));
    const start = (page - 1) * limit;
    const expected = filtered.slice(start, start + limit).map(({ file, frontmatter }) => {
      const key = property?.slice("note.".length);
      const props = key && Object.hasOwn(frontmatter, key) ? { [property]: frontmatter[key] } : {};
      return { file, props };
    });
    const result = await query().catch(error => assert.fail(id + ": unexpected refusal " + error.details?.feature));
    const { evaluate, total, page: actualPage, rows: actualRows, warnings } = JSON.parse(JSON.stringify(result));
    assert.deepEqual({ evaluate, total, page: actualPage, rows: actualRows, warnings }, {
      evaluate: Boolean(request.evaluate), total: filtered.length, page, rows: expected, warnings: [],
    }, id);
    accepted++;
  }
  t.diagnostic("Native base:query: " + accepted + " identical, " + declined +
    " refused, 0 accepted discrepancies");
});

test("pagination and scoped inventory match the captured Bridge query route", async t => {
  const capture = await fixture("bases-bridge-query-1.15.1");
  const input = buildBridgeQueryCorpus();
  assert.equal(capture.obsidianVersion, "1.15.1");
  assert.equal(capture.basesApi, "Bridge.handleBaseQuery");
  assert.equal(capture.corpusDigest, input.corpusDigest);
  assert.equal(capture.artifact.sha256, pinnedDigest);
  assert.match(capture.bridgeSha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(capture.nativeQueries.map(({ id }) => id), input.nativeQueries.map(({ id }) => id));
  const evidence = new Map(capture.nativeQueries.map(probe => [probe.id, probe]));
  assert.ok(evidence.get("scope-overlap-parent").rows.some(row => row.file.path === "Shelf/Good old/x: 1.md"));
  let accepted = 0;
  let declined = 0;
  for (const { id, path: base, request, refused, colon } of selectedProbes(input.nativeQueries)) {
    if (colon && process.platform === "win32") continue;
    const folders = colon ? /^(?:Shelf|Loose)\//u : id.startsWith("page-capped") ? /^Large\//u : /^Pagination\//u;
    const files = Object.fromEntries(Object.entries(input.files).filter(([file]) => file === base || folders.test(file)));
    const root = await vault(t, files);
    const query = () => new HeadlessBaseSelectionService(root).queryBase(base, request);
    const { status, ...observed } = evidence.get(id);
    assert.equal(status, 200, id + ": Bridge status");
    if (refused) {
      await assert.rejects(query, error => requiresDesktop(error) && error.details.feature === refused, id);
      declined++;
    } else {
      const result = await query().catch(error => assert.fail(id + ": unexpected refusal " + error.details?.feature));
      const { evaluate, total, page, rows, warnings } = JSON.parse(JSON.stringify(result));
      assert.deepEqual({ id, evaluate, total, page, rows, warnings }, observed, id);
      accepted++;
    }
  }
  t.diagnostic("Bridge route: " + accepted + " identical, " + declined + " refused, 0 accepted discrepancies");
});

test("unsafe directory identities still refuse a scoped Base", { skip: process.platform === "win32" }, async t => {
  const input = buildBridgeQueryCorpus();
  const base = "Bases/scope-root.base";
  const root = await vault(t, {
    [base]: input.files[base], "Shelf/Good/a.md": "# Safe note", "Other: directory/hidden.md": "# Unsafe parent",
  });
  const result = new HeadlessBaseSelectionService(root).queryBase(base, {});
  await assert.rejects(result, error => requiresDesktop(error) && error.details.feature === "entry_identity");
});

test("stored sort visibility in order is case-sensitive", async t => {
  // Native review case f2-*-v5: note.V in order does not activate a sort on note.v.
  const root = await vault(t, {
    "Rows.base": [
      'filters: \'file.inFolder("Data")\'',
      "views:",
      "  - type: table",
      "    name: Rows",
      "    order: [note.V]",
      "    sort: [{ property: note.v, direction: ASC }]",
    ].join("\n"),
    "Data/a.md": "---\nv: 2\n---\n",
    "Data/b.md": "---\nv: 1\n---\n",
  });
  const result = await new HeadlessBaseSelectionService(root).queryBase("Rows.base", {});
  assert.deepEqual(result.rows.map(row => row.file.path), ["Data/a.md", "Data/b.md"]);
});

test("native tie order refuses when the ICU is missing a Desktop locale", async t => {
  const { Collator } = Intl;
  const supportedLocalesOf = Collator.supportedLocalesOf.bind(Collator);
  const nativeCompare = Object.getOwnPropertyDescriptor(Collator.prototype, "compare").get;
  const fallback = new Collator("en-US", { usage: "sort", sensitivity: "base", numeric: true });

  // Simulate reduced ICU: the locale is unavailable and its collator silently
  // falls back to English, where i precedes y. Lithuanian treats them as equal at base sensitivity.
  t.mock.method(Collator, "supportedLocalesOf", (locales, options) =>
    supportedLocalesOf(locales, options).filter(locale => locale !== "lt"));
  t.mock.getter(Collator.prototype, "compare", function () {
    return nativeCompare.call(this.resolvedOptions().locale === "lt" ? fallback : this);
  });
  // Load a separate instance so this test always exercises initialization.
  const { establishNativeTieOrder } = await import("../dist/services/headlessBaseOrder.js?incomplete-icu");
  const rows = ["i", "y"].map(name => ({
    file: { path: "Data/" + name + ".md", name },
    props: {}, sortValues: [], viewValues: [],
  }));
  assert.throws(() => establishNativeTieOrder(rows, () => 0, [], [], false),
    error => {
      const { error: publicError } = publicMcpToolErrorPayload(error, {
        operation: "bases_query", toolName: "bases_query", params: {},
      });
      return publicError?.details?.reasonCode === "base_order_locale_unavailable" &&
        /ICU is missing an Obsidian Desktop locale/u.test(publicError.message);
    });
});

test("qualified request property filters distinguish missing from empty and refresh from disk", async t => {
  const root = await vault(t, basesSelectionInput.files);
  const service = new HeadlessBaseSelectionService(root);
  const id = "Bases/null-vs-missing.base";
  const request = { filter: { "note.label": "" }, evaluate: false };
  const names = async filter => (await service.queryBase(id, { ...request, filter })).rows.map(row => row.file.name);
  assert.deepEqual(await names(request.filter), ["Beta"]);
  assert.deepEqual(await names({ and: [{ "note.score": { gt: 9 } }, { "note.active": true }] }), ["Alpha"]);
  assert.deepEqual(await names({ "note.label": null }), []);
  assert.deepEqual(await names({ and: [{ not: { "note.label": "" } }, { "note.score": 2 }] }), ["Gamma"]);
  const beta = path.join(root, "Data/Beta.md");
  const target = path.join(root, "Data/Gamma.md");
  const replacement = path.join(root, "Data/Gamma.tmp");
  const original = await readFile(beta, "utf8");
  await writeFile(replacement, '---\nscore: 2\nlabel: "closed"\n---\n');
  await rename(replacement, target);
  assert.deepEqual(await names({ and: [{ "note.label": "closed" }, { "note.score": 2 }] }), ["Gamma"]);
  assert.equal(await readFile(beta, "utf8"), original);
  await writeFile(path.join(root, "Typed.base"),
    'filters: \'file.path == "Typed/Properties.md"\'\nviews:\n  - type: table\n    name: Rows\n');
  for (const [prop, value] of [["when", "2026-02-03"], ["items", "red"], ["related", "[[Target]]"]]) {
    const filter = { and: [{ "file.path": "Typed/Properties.md" }, { ["note." + prop]: value }] };
    await assert.rejects(service.queryBase("Typed.base", { filter }), requiresDesktop);
  }
  await assert.rejects(service.queryBase(id, { filter: { and: ['file.hasTag("x")'] } }), requiresDesktop);
  const sorted = await service.queryBase(id, { sort: [{ prop: "note.score" }] });
  assert.deepEqual(sorted.rows.map(row => row.file.name), ["Beta", "Gamma", "Alpha", "Target"]);
  assert.equal(await readFile(beta, "utf8"), original);
});

test("ambiguity, excluded candidates, and incomplete requests never return partial selections", async t => {
  const base = 'filters: \'file.inFolder("Data")\'\nviews:\n  - type: table\n    name: Primary\n  - type: table\n    name: Second\n    filters: \'file.path == "Data/a.md"\'\n';
  const root = await vault(t, { "Rows.base": base, "Data/a.md": "# a", "Data/b.md": "# b" });
  const service = new HeadlessBaseSelectionService(root);
  await assert.rejects(service.queryBase("Rows.base", { view: "second" }), requiresDesktop);
  assert.deepEqual((await service.queryBase("Rows.base", {})).rows.map(row => row.file.path), ["Data/a.md", "Data/b.md"]);
  assert.deepEqual((await service.queryBase("Rows.base", { view: "Second" })).rows.map(row => row.file.path), ["Data/a.md"]);

  const unqualified = base.replace('name: Primary', 'name: Primary\n    filters: \'file.hasTag("x")\'');
  await writeFile(path.join(root, "Unqualified.base"), unqualified);
  await assert.rejects(service.queryBase("Unqualified.base", {}), requiresDesktop);
  assert.equal((await service.queryBase("Unqualified.base", { view: "Second" })).total, 1);

  await writeFile(path.join(root, "Data", "a\u00a0note.md"), "NFC identity");
  await writeFile(path.join(root, "Data", "a note.md"), "Second spelling");
  await assert.rejects(service.queryBase("Rows.base", {}), {
    details: { reasonCode: "path_normalization_collision" },
  });
  assert.equal((await service.queryBase("Rows.base", { view: "Second" })).rows.length, 1);

  await mkdir(path.join(root, "tmp"));
  await writeFile(path.join(root, "tmp", "Excluded.md"), "Excluded from MCP, potentially visible on Desktop");
  assert.equal((await service.queryBase("Rows.base", { view: "Second" })).total, 1);
  await writeFile(path.join(root, "Excluded.base"),
    'filters: \'file.path == "tmp/Excluded.md"\'\nviews:\n  - type: table\n    name: Rows\n');
  await assert.rejects(service.queryBase("Excluded.base", {}), error =>
    requiresDesktop(error) && error.details.feature === "excluded_entries");
  await writeFile(path.join(root, "Mixed.base"),
    'filters:\n  or:\n    - \'file.path == "tmp/Excluded.md"\'\n    - \'file.path == "Data/a.md"\'\nviews:\n  - type: table\n    name: Rows\n');
  const filtered = await service.queryBase("Mixed.base", { filter: { "file.path": "Data/a.md" } });
  assert.deepEqual(filtered.rows.map(row => row.file.path), ["Data/a.md"]);
  assert.equal(await readFile(path.join(root, "Rows.base"), "utf8"), base);
  const aliasVault = await vault(t, { "Rows.base": base });
  await symlink(root, path.join(aliasVault, "Data"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(new HeadlessBaseSelectionService(aliasVault).queryBase("Rows.base", {}), requiresDesktop);
});

test("numeric directions lead to different first rows and the root folder is empty", async t => {
  const root = await vault(t, {
    "Rows.base": 'filters: \'file.ext == "md"\'\nproperties:\n  file.folder: {}\nviews:\n  - type: table\n    name: Rows\n',
    "Low.md": "\uFEFF---\nscore: 2\n---\n",
    "Mid.md": "---\nscore: 10\n---\n",
    "High.md": "---\nscore: 30\n---\n",
  });
  const service = new HeadlessBaseSelectionService(root);
  for (const [dir, name] of [["asc", "Low"], ["desc", "High"]]) {
    const result = await service.queryBase("Rows.base", { limit: 1, sort: [{ prop: "score", dir }] });
    assert.deepEqual(result.rows, [{ file: { path: name + ".md", name }, props: { "file.folder": "" } }]);
  }
});

test("native exclusions and supported selection options match the captured rows", async t => {
  const capture = await fixture("bases-exclusions-1.15.1");
  assert.equal(capture.obsidianVersion, "1.15.1");
  const root = await vault(t, capture.files);
  const service = new HeadlessBaseSelectionService(root);
  for (const { path: base, view, request, expected } of capture.probes) {
    const result = JSON.parse(JSON.stringify(await service.queryBase(base, { view, ...request })));
    const { evaluate, total, page, rows } = result;
    assert.deepEqual({ evaluate, total, page, rows }, expected, base);
  }
  await assert.rejects(service.queryBase("B/unused-formula.base", {
    evaluate: true, sort: [{ prop: "note.score" }],
  }), error => requiresDesktop(error) && error.details.feature === "formulas");
  assert.equal((await service.queryBase("B/column-width-view-sort.base", {})).total, 2);
  await writeFile(path.join(root, "C", "column-width-view-sort", "b.md"), "---\nscore: 2\n---\n");
  assert.equal((await service.queryBase("B/column-width-view-sort.base", { sort: [{ prop: "note.score" }] })).total, 2);
  const sortedCapture = capture.probes.find(probe => probe.path === "B/ign-sorted.base");
  const cached = cachedBase(t, root, Object.keys(capture.files), sortedCapture.path);
  const scan = { filter: { score: { gte: 1 } }, sort: [{ prop: "note.score", dir: "asc" }], limit: 1 };
  const result = await cached(scan);
  assert.deepEqual([result.total, result.rows.map(row => row.file.path.slice(1))],
    [sortedCapture.expected.total, sortedCapture.expected.rows.map(row => row.file.path)]);
  for (const settings of ['{', '{"userIgnoreFilters":"a.md"}', '{"userIgnoreFilters":["/(a+)+/"]}']) {
    await writeFile(path.join(root, ".obsidian", "app.json"), settings);
    await assert.rejects(service.queryBase("B/ign-only.base", {}),
      error => requiresDesktop(error) && error.details.feature === "obsidian_excluded_files");
    await assert.rejects(cached(scan), requiresCacheFallback);
  }
});

test("filesystem row scope matches the native base:query handler", async t => {
  const capture = await fixture("bases-query-markdown-1.15.1");
  const root = await vault(t, capture.files);
  const service = new HeadlessBaseSelectionService(root);
  for (const { path: base, view, request, expected } of capture.probes) {
    const { evaluate, total, page, rows, warnings } =
      await service.queryBase(base, { view, ...request });
    assert.deepEqual({ evaluate, total, page, rows, warnings }, expected, base);
  }
});

test("settings exclusions match normalized paths and ambiguous configuration is refused", async t => {
  const root = await vault(t, {
    "Rows.base": 'filters: \'file.inFolder("Data")\'\nproperties:\n  note.score: {}\nviews:\n  - type: table\n    name: Rows\n',
    "Data/Prefix/a.md": "---\nscore: 1\n---\n",
    "Data/Regex.md": "---\nscore: 2\n---\n",
    "Data/trimmed.md": "---\nscore: 3\n---\n",
    "Data/cafe\u0301.md": "---\nscore: 4\n---\n",
    "Data/with\u00a0space.md": "---\nscore: 5\n---\n",
    "Data/keep.md": "---\nscore: 6\n---\n",
    ".obsidian/app.json": JSON.stringify({ userIgnoreFilters: [
      "data/prefix/", "/^data/regex\\.md$/", "  Data/trimmed.md  ", "Data/caf\u00e9.md", "Data/with space.md",
    ] }),
  });
  const service = new HeadlessBaseSelectionService(root);
  const request = { sort: [{ prop: "note.score", dir: "asc" }] };
  const expected = [{ file: { path: "Data/keep.md", name: "keep" }, props: { "note.score": 6 } }];
  assert.deepEqual((await service.queryBase("Rows.base", request)).rows, expected);

  const alternate = path.join(root, ".alternate");
  await mkdir(alternate);
  await writeFile(path.join(alternate, "app.json"), "{}");
  await assert.rejects(service.queryBase("Rows.base", request), error =>
    requiresDesktop(error) && error.details.feature === "obsidian_config_directory");
  await rm(path.join(alternate, "app.json"));

  const settings = path.join(root, ".obsidian", "app.json");
  await writeFile(settings, "\uFEFF" + await readFile(settings, "utf8"));
  await assert.rejects(service.queryBase("Rows.base", request), error =>
    requiresDesktop(error) && error.details.feature === "obsidian_excluded_files");
});

test("frontmatter key coercion and double BOMs cannot silently change selection", async t => {
  const root = await vault(t, {
    "Rows.base": 'filters: \'file.path == "A.md"\'\nproperties:\n  note.null: {}\n  note.true: {}\n  note.v: {}\nviews:\n  - type: table\n    name: Rows\n',
    "A.md": "\uFEFF---\nTrue: yes\nv: 1\n---\n",
  });
  const service = new HeadlessBaseSelectionService(root);
  const read = request => service.queryBase("Rows.base", request);
  assert.deepEqual(JSON.parse(JSON.stringify((await read({})).rows)), [
    { file: { path: "A.md", name: "A" }, props: { "note.true": "yes", "note.v": 1 } },
  ]);
  assert.equal((await read({ filter: { "note.true": "yes" } })).total, 1);

  const note = path.join(root, "A.md");
  for (const [header, request] of [
    ["null: abc", { filter: { "note.null": "abc" } }],
    ["Null: abc", {}],
    ["NULL:\n  - abc", { sort: [{ prop: "note.null", dir: "desc" }] }],
    ["~: abc", {}],
    ["007: abc", {}],
    ["0x10: abc", {}],
    ["other: 0b101", {}],
    ["true: abc\nTrue: xyz", {}],
    [": abc", {}],
    ['"": abc', {}],
  ]) {
    await writeFile(note, "---\n" + header + "\nv: 1\n---\n");
    await assert.rejects(read(request), error =>
      requiresDesktop(error) && error.details.feature === "note_frontmatter", header);
  }
  await writeFile(note, "\uFEFF\uFEFF---\nv: 1\n---\n");
  await assert.rejects(read({ filter: { "note.v": 1 } }), error =>
    requiresDesktop(error) && error.details.feature === "note_frontmatter");
});

for (const [feature, target, content] of [
  ["note_changed", "A.md", "---\nscore: 3\n---\n"],
  ["inventory_changed", "New.md", "# added"],
  ["base_changed", "Rows.base", "# edited"],
  ["obsidian_config_changed", ".obsidian/app.json", '{"userIgnoreFilters":["A.md"]}'],
]) {
  test("declines a real write during selection: " + feature, async t => {
    const root = await vault(t, {
      "Rows.base": 'filters: \'file.ext == "md"\'\nproperties:\n  score: {}\nviews:\n  - type: table\n    name: Rows\n',
      "A.md": "---\nscore: 1\n---\n",
      ".obsidian/app.json": "{}",
    });
    const readNote = HeadlessVaultReader.prototype.readNote;
    let written = false;
    t.mock.method(HeadlessVaultReader.prototype, "readNote", async function (...args) {
      const snapshot = await readNote.apply(this, args);
      if (!written) {
        written = true;
        await writeFile(path.join(root, target), content);
      }
      return snapshot;
    });
    const service = new HeadlessBaseSelectionService(root);
    await assert.rejects(service.queryBase("Rows.base", {}), {
      details: { reasonCode: desktopRequired, feature, retryable: true },
    });
    assert.equal(await readFile(path.join(root, target), "utf8"), content);
  });
}

const pilotBase = 'filters: \'file.ext == "md"\'\nproperties:\n  note.score: {}\nviews:\n  - type: table\n    name: Pilot\n';
const pilotNote = (score, rank = 0) => `---\ntype: pilot\nscore: ${score}\nrank: ${rank}\n---\n`;
const requiresCacheFallback = { details: { reasonCode: "base_query_requires_obsidian" } };

function cachedBase(t, root, files, baseId = "Pilot.base") {
  const previous = config.obsidianVaultPath;
  config.obsidianVaultPath = root;
  t.after(() => { config.obsidianVaultPath = previous; });
  const cache = new LocalBasesService({
    isReady: () => true,
    waitUntilReady: async () => true,
    getEntriesByPrefix: () => files.map(file => ({ path: "/" + file })),
    getEntry: async file => ({ content: await readFile(path.join(root, file.slice(1)), "utf8") }),
  });
  return request => cache.queryBase(baseId, request, {});
}

for (const [dir, expected, behavior] of [
  ["desc", ["/B.md", 9], "Unicode in frontmatter"],
  ["asc", ["/A.md", 1], "native default listing order"],
]) {
  test("cache property sort resolves note.score before taking the first " + dir + " row, with " + behavior, async t => {
    const root = await vault(t, { "Pilot.base": pilotBase, "A.md": pilotNote(1), "B.md": pilotNote(9) });
    const files = ["A.md", "B.md"];
    const query = cachedBase(t, root, files);
    const result = await query({ filter: { type: "pilot" }, sort: [{ prop: "note.score", dir }], limit: 1 });
    assert.equal(result.total, 2);
    assert.deepEqual(result.rows.map(row => [row.file.path, row.props.score]), [expected]);
    const qualifiedFilter = await query({ filter: { "note.score": expected[1] } });
    assert.deepEqual(qualifiedFilter.rows.map(row => row.file.path), [expected[0]]);
    if (dir === "desc") {
      const request = { filter: { type: "pilot" }, sort: [{ prop: "score", dir }], limit: 1 };
      const note = pilotNote(1).replace("type: pilot", "type: pilot\ntitle: Été");
      await writeFile(path.join(root, "A.md"), note);
      assert.deepEqual((await query(request)).rows.map(row => row.file.path), ["/B.md"]);
      await writeFile(path.join(root, "A.md"), note.replace("title: Été", "title: Été\nmeta:\n  rank: 7"));
      await assert.rejects(query(request), requiresCacheFallback);
      await assert.rejects(new HeadlessBaseSelectionService(root).queryBase("Pilot.base", request), {
        details: { reasonCode: desktopRequired, feature: "note_frontmatter" },
      });
      await writeFile(path.join(root, "A.md"), note.replace("title: Été", "client name: Été"));
      assert.deepEqual((await query(request)).rows.map(row => row.file.path), ["/B.md"]);
      assert.deepEqual((await new HeadlessBaseSelectionService(root).queryBase("Pilot.base", request)).rows
        .map(row => row.file.path), ["B.md"]);
      await writeFile(path.join(root, "A.md"), note);
      assert.deepEqual((await query({ filter: { "note.title": "Été" } })).rows.map(row => row.file.path), ["/A.md"]);
      await assert.rejects(query({ filter: { "note.SCORE": 1 } }), requiresCacheFallback);
      await writeFile(path.join(root, "A.md"), note.replace("title: Été", "title: Été\ncafé: 7\nteam name: 7\nmeta:\n  rank: 7"));
      for (const reference of ["note.team name", "note.café", "note.meta.rank"]) {
        await assert.rejects(query({ filter: { [reference]: 7 } }), requiresCacheFallback);
      }
    } else {
      await rename(path.join(root, "A.md"), path.join(root, "Row10.md"));
      await rename(path.join(root, "B.md"), path.join(root, "Row2.md"));
      files.splice(0, files.length, "Row10.md", "Row2.md");
      const listing = await query({ evaluate: false, limit: 1 });
      assert.deepEqual([listing.total, listing.rows[0].file.path], [2, "/Row2.md"]);

      for (const [index, digits] of ["9".repeat(80), "1" + "0".repeat(80)].entries()) {
        const long = "N" + digits + ".md";
        await rename(path.join(root, files[index]), path.join(root, long));
        files[index] = long;
      }
      const request = { evaluate: false, limit: 1 };
      await assert.rejects(query(request), requiresCacheFallback);
      await assert.rejects(new HeadlessBaseSelectionService(root).queryBase("Pilot.base", request), {
        details: { reasonCode: desktopRequired, feature: "native_order_numeric_width" },
      });

      const alias = "Cafe\u0301\u00a0Note.md";
      await rename(path.join(root, files[0]), path.join(root, alias));
      files[0] = alias;
      const scan = { filter: { type: "pilot" }, sort: [{ prop: "score", dir }], limit: 1 };
      const { rows: [first] } = await query(scan);
      assert.deepEqual([first.file, first.props["file.path"], first.props["file.name"]],
        [{ path: "/Café Note.md", name: "Café Note" }, "/Café Note.md", "Café Note"]);
      await writeFile(path.join(root, "Café Note.md"), pilotNote(-1));
      files.push("Café Note.md");
      await assert.rejects(query(scan), { details: { reasonCode: "path_normalization_collision" } });
    }
  });
}

test("cache property scans refuse unresolvable request references and mixed types", async t => {
  const root = await vault(t, { "Pilot.base": pilotBase, "A.md": pilotNote(1), "B.md": pilotNote('"9"') });
  const query = cachedBase(t, root, ["A.md", "B.md"]);
  for (const prop of ["note.score", "note.unknown", "file.name", "formula.score"]) {
    await assert.rejects(query({ filter: { type: "pilot" }, sort: [{ prop, dir: "desc" }], limit: 1 }), requiresCacheFallback);
    // Validation covers every branch even when an earlier predicate already matches.
    await assert.rejects(query({ filter: { or: [{ type: "pilot" }, { [prop]: 1 }] } }), requiresCacheFallback);
  }
  await writeFile(path.join(root, "A.md"), pilotNote(1).replace("type: pilot", "type: false"));
  await writeFile(path.join(root, "B.md"), pilotNote(9));
  const request = { filter: { type: "pilot" }, sort: [{ prop: "score", dir: "desc" }], limit: 1 };
  const result = await query(request);
  assert.deepEqual([result.total, result.rows.map(row => row.file.path)], [1, ["/B.md"]]);
});

test("cache property pages agree with the strict selector or refuse (240 cases, seed 341)", async t => {
  const names = ["Row1.md", "Row2.md", "Row10.md", "A.md", "B.md", "C.md"];
  const root = await vault(t, { "Pilot.base": pilotBase, ".obsidian/app.json": "{}" });
  const strict = new HeadlessBaseSelectionService(root);
  const files = [];
  const cache = cachedBase(t, root, files);
  let state = 341;
  const randomInt = max => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 0x100000000 * max);
  };
  let matched = 0;
  let refused = 0;
  for (let iteration = 0; iteration < 240; iteration++) {
    await Promise.all(files.splice(0).map(file => rm(path.join(root, file))));
    const offset = randomInt(names.length);
    const size = 2 + randomInt(names.length - 1);
    const mixed = randomInt(4) === 0;
    for (let i = 0; i < size; i++) {
      const file = names[(i + offset) % names.length];
      const score = randomInt(6) - 2;
      files.unshift(file);
      await writeFile(path.join(root, file), pilotNote(mixed && i === 0 ? JSON.stringify(String(score)) : score, randomInt(3)));
    }
    const props = ["note.score", "score", "note.rank", "note.unknown"];
    const sort = [{ prop: props[randomInt(props.length)], dir: randomInt(2) ? "asc" : "desc" }];
    if (randomInt(2)) sort.push({ prop: "note.rank", dir: randomInt(2) ? "asc" : "desc" });
    const family = randomInt(5);
    const pagination = { limit: 1 + randomInt(size), page: 1 + randomInt(3) };
    const request = family === 0 ? { ...pagination, evaluate: false } : { ...pagination, filter: { type: "pilot" }, sort };
    const settings = { userIgnoreFilters: family === 1 ? [files[randomInt(files.length)]] : [] };
    await writeFile(path.join(root, ".obsidian", "app.json"), JSON.stringify(settings));
    const label = `seed 341, case ${iteration}: ${JSON.stringify(request)}`;
    let actual;
    try {
      actual = await cache(request);
    } catch (error) {
      assert.equal(error.details?.reasonCode, requiresCacheFallback.details.reasonCode, label);
      refused++;
      continue;
    }
    const expected = await strict.queryBase("Pilot.base", request);
    const page = (result, cacheRow) => [result.total, result.page, result.rows.map(row =>
      cacheRow ? [row.file.path.slice(1), row.props.score] : [row.file.path, row.props["note.score"]])];
    assert.deepEqual(page(actual, true), page(expected, false), label);
    matched++;
  }
  assert.ok(matched > 0 && refused > 0, "exercise both exact pages and refusals");
  t.diagnostic(`${matched} exact pages, ${refused} refusals`);
});

const call = async (client, args) => {
  const reply = await client.callTool({ name: "bases_query", arguments: args });
  return { isError: reply.isError, payload: JSON.parse(reply.content[0].text) };
};

test("the five runtime modes and every tool profile preserve the default Bases dispatch", async t => {
  const sample = makeSample(Object.fromEntries(benchMarkers.map(file => [file, ""])), 0);
  const root = await vault(t, {
    "Pilot.base": 'filters:\n  and:\n    - \'file.ext == "md"\'\nviews:\n  - type: table\n    name: Pilot\n',
    "ViewFilter.base": 'views:\n  - type: table\n    name: Selected\n    filters: \'file.hasTag("outside")\'\n',
    "Rows.base": 'filters: \'file.path == "A.md"\'\nviews:\n  - type: table\n    name: Rows\n',
    "Empty.base": 'filters: \'file.path == "Missing.md"\'\nviews:\n  - type: table\n    name: Empty\n',
    "A.md": "---\nlabel: \"open\"\n---\n",
    "B.md": "# B",
  });
  const fakeDesktop = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method === "POST" && request.url.includes("/bases/") && request.url.endsWith("/query")) {
      response.end(JSON.stringify({ source: "engine", evaluate: false, page: 1, total: 1, rows: [
        { file: { path: "Desktop.md", name: "Desktop" }, props: {} },
      ] }));
    } else if (request.url === "/") {
      response.end(JSON.stringify({
        service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "1.15.1", self: "test" },
      }));
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  await new Promise(resolve => fakeDesktop.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => fakeDesktop.close(resolve)));
  const env = { ...getDefaultEnvironment(), ...isolatedStateEnv() };
  const args = { base_id: "Rows.base", evaluate: false };
  async function run(mode, profile, enabled, verify, vaultPath = root) {
    // The next process can start before the preceding child fully exits on Windows.
    const database = path.join(root, ".scratch", [mode, profile, enabled].join("-") + ".sqlite");
    const client = new Client({ name: "bases-dispatch-fixture", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: ["dist/index.js"],
        env: {
          ...env,
          OBSIDIAN_RUNTIME_MODE: mode,
          OBSIDIAN_VAULT: vaultPath,
          OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_SHARED_CACHE_DB_PATH: database,
          OBSIDIAN_ENABLE_CACHE: "true",
          OBSIDIAN_CACHE_EVENTS_ENABLED: "false",
          OBSIDIAN_API_KEY: "synthetic-loopback-key",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:" + fakeDesktop.address().port,
          MCP_TRANSPORT_TYPE: "stdio",
          MCP_PROTOCOL_MODE: "legacy",
          MCP_WRITE_MODE: "readonly",
          MCP_TOOL_PROFILE: profile,
          MCP_LOG_LEVEL: "error",
          SEMANTIC_SEARCH_PREWARM: "false",
          ...(enabled && { OBSIDIAN_HEADLESS_BASES_SELECTION: "true" }),
        },
      }));
      await verify(client, (await client.listTools()).tools.some(tool => tool.name === "bases_query"));
    } catch (error) {
      throw new Error([mode, profile, enabled].join(" / "), { cause: error });
    } finally {
      await client.close();
    }
  }

  await t.test("cache property scans and views replay the host judge", async t => {
    const judgeRoot = await vault(t, { ...sample.files,
      "Combined.base": 'filters: \'note.judge_score > 1\'\nviews:\n  - type: table\n    name: Both\n    filters: \'note.judge_flag == true\'\n',
    });
    const entries = sample.bases.filter(base => base.entry);
    const native = { notes: {}, bases: entries.map(({ path, view, entry }) =>
      ({ path, view, status: "observed", paths: entry.expected.map(name => prefix + name) })) };
    const results = {};
    await run("headless-guarded", "operational", false, async client => {
      await t.test("apply both stored filters to a wider client scan", async () => {
        const { payload } = await call(client, { base_id: "Combined.base", filter: { judge_case: "parity_sample" } });
        assert.deepEqual([payload.total, payload.rows], [0, []]);
      });
      for (const { id, args } of sample.requests.filter(item => /^(view|scan)-(score|label)$/u.test(item.id))) {
        const { isError, payload } = await call(client, args);
        results[id] = isError ? { refused: payload.error.details.reasonCode, code: payload.error.code } : { data: payload };
      }
    }, judgeRoot);
    // Replay the dated oracle contract; its temporary expected refusals expire in production.
    for (const { id, status } of compareSample(sample, native, results, "2026-11-30").filter(check => check.id in results)) {
      await t.test(id, () => assert.equal(status, id.startsWith("scan-") ? "match" : "expected-refusal"));
    }
  });
  await run("headless-readonly", "full", false, async client => {
    const refusal = async args => {
      const { payload } = await call(client, args);
      assert.equal(payload.error?.details.reasonCode, "base_query_requires_obsidian", JSON.stringify(payload));
      assert.equal(payload.rows, undefined);
    };
    await t.test("unsupported default view without an explicit view name", () => refusal({ base_id: "Empty.base" }));
    await t.test("validate nested request filter before refusing selection", async () => {
      const { payload } = await call(client, { base_id: "Empty.base", filter: { not: { status: { unsupported: "open" } } } });
      assert.equal(payload.error.code, "VALIDATION_ERROR");
      assert.equal(payload.error.details.reasonCode, "base_query_invalid_filter");
      assert.equal(payload.error.details.filterNode, "filter.not.property[0]");
    });
    await t.test("unknown view with evaluation disabled", () => refusal({ ...args, view: "Missing" }));
    await t.test("empty view with evaluation disabled", async () => {
      const { payload } = await call(client, { base_id: "Empty.base", view: "Empty", evaluate: false });
      if (payload.error) assert.equal(payload.error.details.reasonCode, "base_query_requires_obsidian");
      else assert.deepEqual([payload.total, payload.rows], [0, []]);
    });
    await t.test("a client filter cannot mask an unsupported stored view filter", () =>
      refusal({ base_id: "ViewFilter.base", filter: { label: "open" }, evaluate: false }));
    await t.test("Markdown-only base and client property filter", async () => {
      const { payload } = await call(client, { base_id: "Pilot.base", filter: { label: "open" } });
      assert.deepEqual(payload.rows?.map(row => row.file.path), ["/A.md"]);
    });
  });
  for (const mode of ["headless-filesystem", "headless-guarded", "headless-readonly"]) {
    await t.test("local fallback refuses evaluated rows in " + mode, () =>
      run(mode, "full", mode !== "headless-readonly", async client => {
        for (const evaluate of [true, undefined]) {
          const reply = await call(client, { base_id: "Empty.base", view: "Empty", evaluate });
          assert.equal(reply.isError, true, JSON.stringify(reply.payload));
          assert.equal(reply.payload.error.details.reasonCode, "base_query_requires_obsidian");
          assert.equal(reply.payload.rows, undefined);
        }
      }));
  }
  for (const profile of TOOL_PROFILE_IDS) {
    await run("headless-readonly", profile, false, async (client, registered) => {
      assert.equal(registered, profile !== "tasks", profile);
      if (!registered) return;
      const reply = await call(client, args);
      assert.equal(reply.isError, false, profile);
      assert.equal(reply.payload.source, "local-fallback", profile);
      assert.equal(reply.payload.total, 1, profile);
      assert.equal(reply.payload.freshness, undefined, profile);
      assert.deepEqual(reply.payload.rows.map(row => row.file.path).sort(), ["/A.md"], profile);
    });
  }
  for (const mode of ["live", "hybrid", "headless-guarded", "headless-filesystem"]) {
    for (const enabled of [false, true]) {
      await run(mode, "full", enabled, async (client, registered) => {
        assert.equal(registered, true, mode);
        const reply = await call(client, args);
        const desktop = ["live", "hybrid"].includes(mode);
        assert.equal(reply.isError, false, mode);
        assert.equal(reply.payload.source, desktop ? "engine" : "local-fallback", mode);
        assert.equal(reply.payload.total, 1, mode);
        if (desktop) assert.equal(reply.payload.rows[0].file.path, "Desktop.md");
      });
    }
  }
  await run("headless-readonly", "full", true, async (client, registered) => {
    assert.equal(registered, true);
    const reply = await call(client, args);
    assert.equal(reply.isError, false);
    assert.equal(reply.payload.source, "filesystem-selection");
    assert.equal(reply.payload.freshness, "local-disk");
    assert.deepEqual(reply.payload.rows.map(row => row.file.path), ["A.md"]);
    const empty = await call(client, { base_id: "Empty.base", view: "Empty", evaluate: true });
    assert.equal(empty.isError, false);
    assert.equal(empty.payload.source, "filesystem-selection");
    assert.equal(empty.payload.total, 0);
    assert.deepEqual(empty.payload.rows, []);
    const refusal = await call(client, { ...args, view: "wrong" });
    assert.equal(refusal.isError, true);
    assert.equal(refusal.payload.error.details.reasonCode, desktopRequired);
  });
});
