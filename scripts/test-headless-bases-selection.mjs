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
import { compileHeadlessBaseSelection, requiresDesktop as refuseSelection } from "../dist/services/headlessBaseSelectionCompiler.js";
import { TOOL_PROFILE_IDS } from "../dist/mcp-server/toolProfiles.js";
import { build as buildUtilityCorpus } from "./native-oracle/bases-utility-corpus.mjs";
import { buildBridgeQueryCorpus } from "./native-oracle/bases-bridge-query-corpus.mjs";
import { buildViewSelectionCorpus } from "./native-oracle/bases-view-selection-corpus.mjs";
import { pinnedDigest } from "./native-oracle/corpus.mjs";
import { basesSelectionInput } from "./native-oracle/bases-selection-corpus.mjs";
import { defaultCorpus, materialize } from "./native-oracle/fuzz/corpus.mjs";
import { pathSpacesProbe } from "./native-oracle/path-spaces-probe.mjs";
import { makeSample } from "./native-oracle/host-judge/cases.mjs";
import { benchMarkers } from "./native-oracle/host-judge/fixtures.mjs";
import { compare, loadReplaySelector } from "./native-oracle/replay.mjs";

process.env.OBSIDIAN_RUNTIME_MODE = "live";
process.env.OBSIDIAN_API_KEY = "synthetic-loopback-key";
process.env.OBSIDIAN_BASE_URL = "http://127.0.0.1:1";
const { publicMcpToolErrorPayload } = await import("../dist/utils/internal/errorHandler.js");
const { HeadlessBaseSelectionService } = await import("../dist/services/headlessBaseSelectionService.js");
const { HeadlessVaultReader } = await import("../dist/services/headlessVaultReader.js");
const { BasesQueryDispatchSchema, processBasesQuery } = await import("../dist/mcp-server/tools/basesQueryTool/logic.js");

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

test("inFolder and its negation match the pinned native operator", async () => {
  // Captured with the Obsidian 1.15.1 formula parser and inFolder operator over canonical paths.
  const capture = await fixture("bases-in-folder-1.15.1");
  const base = expression => `filters: ${JSON.stringify(expression)}\nviews:\n  - type: table\n    name: Rows\n`;
  for (const { folder, paths, refusal } of capture.probes) {
    for (const negate of [false, true]) {
      const expression = `${negate ? "!" : ""}file.inFolder(${JSON.stringify(folder)})`;
      const label = `${expression}, ${Array.from(folder, char => char.codePointAt(0).toString(16)).join(" ")}`;
      if (refusal) {
        assert.throws(() => compileHeadlessBaseSelection(base(expression)), requiresDesktop, label);
        continue;
      }
      const expected = negate ? capture.paths.filter(file => !paths.includes(file)) : paths;
      const selection = compileHeadlessBaseSelection(base(expression));
      const actual = capture.paths.filter(file => selection.matches(file
        .replace("North West", "North\u00a0West").replace("Café", "Cafe\u0301")));
      assert.deepEqual(actual, expected, label);
    }
  }
  for (const expression of capture.syntaxRefusals) {
    assert.throws(() => compileHeadlessBaseSelection(base(expression)), requiresDesktop, expression);
  }
});

test("saved filter lexing serves exact native rows or refuses", async t => {
  const capture = await fixture("bases-filter-lexing-1.15.1");
  const focused = process.env.BASES_UTILITY_MUTATION_PROBES?.split(",");
  const cases = capture.cases.filter(({ id }) => !focused || focused.includes(id));
  const totals = new Map();
  const discrepancies = [];
  let nextCase = 0;
  async function replay() {
    const vaults = new Map();
    while (nextCase < cases.length) {
      const { id, vault: vaultId, filter, expected } = cases[nextCase++];
      const files = capture.vaults[vaultId];
      const yaml = `filters: ${JSON.stringify(filter)}\nviews:\n  - type: table\n    name: Rows\n`;
      const group = id.includes("/") ? id.split("/")[0] : "blockers";
      if (!totals.has(group)) totals.set(group, { exact: 0, refused: 0, divergent: 0 });
      const counts = totals.get(group);
      let paths, total, page;
      try {
        // The pinned folder capture records predicate membership. On Windows,
        // use the compiler for the colon-path cases, which cannot exist on disk.
        if (vaultId === "pinned341" || process.platform === "win32" && vaultId.startsWith("bounds-")) {
          const selection = compileHeadlessBaseSelection(yaml);
          paths = Object.keys(files).filter(file => {
            if (!file.includes(":")) return selection.matches(file);
            assert.ok(vaultId.startsWith("bounds-") && selection.filterKeys.size === 0, id);
            const parent = file.slice(0, file.lastIndexOf("/") + 1);
            if (!selection.isOutsideRequiredFolders(parent)) {
              refuseSelection("entry_identity");
            }
            return false;
          });
          if (vaultId !== "pinned341") paths.sort((a, b) => path.posix.basename(a).localeCompare(path.posix.basename(b), "en"));
          total = paths.length;
          page = 1;
        } else {
          if (!vaults.has(vaultId)) {
            const root = await vault(t, files);
            vaults.set(vaultId, { root, service: new HeadlessBaseSelectionService(root) });
          }
          const { root, service } = vaults.get(vaultId);
          await writeFile(path.join(root, "Selection.base"), yaml);
          const result = await service.queryBase("Selection.base", { evaluate: true, limit: 100, page: 1 });
          paths = result.rows.map(row => row.file.path);
          ({ total, page } = result);
        }
      } catch (error) {
        if (!requiresDesktop(error) && error.details?.reasonCode !== "base_order_locale_unavailable") throw error;
        counts.refused++;
        continue;
      }
      if (expected !== "invalid" && page === 1 && total === expected.length &&
          JSON.stringify(paths) === JSON.stringify(expected)) {
        counts.exact++;
      } else {
        counts.divergent++;
        discrepancies.push({ id, filter, expected, paths, total, page });
      }
    }
  }

  // Overlap disk reads with independent vaults so no query races another
  // worker writing Selection.base. Drain every worker before vault cleanup.
  for (const worker of await Promise.allSettled(Array.from({ length: 4 }, replay))) {
    if (worker.status === "rejected") throw worker.reason;
  }
  assert.ok(totals.size, "No captured probes were replayed");
  t.diagnostic(JSON.stringify(Object.fromEntries(totals)));
  assert.deepEqual(discrepancies, [], "Served results disagree with Obsidian 1.15.1");
});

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

const otherFiles = count => count ? [`Obsidian also shows ${count} file(s) that are not notes in this view (Canvas, images, Bases or others). They are not returned or counted here.`] : [];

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
      assert.deepEqual(warnings, entry.path.endsWith("/native-sort.base")
        ? ["Obsidian sorts this view by a property that no column shows. That sort is not applied here: the .base file names it, and `sort` takes it."]
        : otherFiles(entry.paths.length - markdownRows.length), name);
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

// These captures predate the columns of the view in `props`. Each column added since must be one the view shows; the
// captured values, rows, order and warnings stay as recorded.
// The sentences that say what Obsidian's screen adds to these rows came later too: `base:query` never said it.
const capturedWarnings = warnings => warnings.filter(warning => !/^Obsidian (?:shows|sorts) this view /u.test(warning));
function asCaptured(rows, captured, baseText, view) {
  const views = parse(baseText).views, order = (view ? views.find(({ name }) => name === view) : views[0]).order ?? [];
  return rows.map((row, index) => ({ ...row, props: Object.fromEntries(Object.entries(row.props).filter(([key]) => {
    if (Object.hasOwn(captured[index]?.props ?? {}, key)) return true;
    assert.ok(order.includes(key), `${key} is neither captured nor a column of the view`);
    return false;
  })) }));
}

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
      const captured = asCaptured(rows, evidence.expected.rows, input.files[probe.path], probe.request.view);
      assert.deepEqual({ evaluate, total, page, rows: captured, warnings: capturedWarnings(warnings) }, evidence.expected, probe.id);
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
    assert.deepEqual({ evaluate, total, page: actualPage, rows: asCaptured(actualRows, expected, files[base], request.view), warnings: capturedWarnings(warnings) }, {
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
  for (const settings of ['{', '{"userIgnoreFilters":"a.md"}', '{"userIgnoreFilters":["/(a+)+/"]}']) {
    await writeFile(path.join(root, ".obsidian", "app.json"), settings);
    await assert.rejects(service.queryBase("B/ign-only.base", {}),
      error => requiresDesktop(error) && error.details.feature === "obsidian_excluded_files");
  }
});

test("filesystem row scope matches the native base:query handler", async t => {
  // What `base:query` leaves out and the screen shows. The server excludes `*.log`: that file is not counted.
  const others = { "B/markdown-rows.base": 5, "B/attachment-only.base": 2 };
  const capture = await fixture("bases-query-markdown-1.15.1");
  const root = await vault(t, capture.files);
  const service = new HeadlessBaseSelectionService(root);
  for (const { path: base, view, request, expected } of capture.probes) {
    const { evaluate, total, page, rows, warnings } =
      await service.queryBase(base, { view, ...request });
    assert.deepEqual({ evaluate, total, page, rows, warnings }, { ...expected, warnings: otherFiles(others[base]) }, base);
  }
});

test("the columns of the view are returned under the names of the Base, for the page only", async t => {
  const base = (order, extra = "") => `filters: 'file.inFolder("Data")'\n${extra}views:\n  - type: table\n    name: Rows\n    order: [${order}]\n  - type: table\n    name: Other\n    order: [note.Rank]\n`;
  const root = await vault(t, {
    "Plain.base": base("file.name, status, note.score, status, note.status, file.mtime"),
    "Renamed.base": base("status, score", "properties:\n  note.status:\n    displayName: State\n"),
    "Data/a.md": "---\nstatus: open\nscore: 1\nrank: 9\n---\n",
    "Data/b.md": "---\nstatus: done\n---\n",
    // Obsidian and this server may not read this header alike: nothing is guessed.
    "Data/c.md": "---\nstatus: {a: 1}\n---\n",
    ...Object.fromEntries(Array.from({ length: 520 }, (_, index) => [`Data/n${index}.md`, "---\nstatus: many\n---\n"])),
  });
  const read = async (file, request = {}) => JSON.parse(JSON.stringify(await new HeadlessBaseSelectionService(root).queryBase(file, { limit: 20, ...request })));
  const plain = await read("Plain.base");
  assert.equal(plain.total, 523, "a large Base still answers");
  assert.deepEqual(plain.rows.slice(0, 4).map(({ props }) => props), [
    { "file.name": "a", status: "open", "note.score": 1 }, { "file.name": "b", status: "done" }, { "file.name": "c" }, { "file.name": "n0", status: "many" }]);
  assert.deepEqual(plain.warnings, ["Without Obsidian, these columns of the view are not returned: file.mtime.",
    "Without Obsidian, the columns of the view could not be read in 1 note(s) of this page."]);
  assert.deepEqual((await read("Plain.base", { view: "Other" })).rows[0].props, { "note.Rank": 9 }, "the columns of the view that was asked, whatever the case of the property");
  const renamed = await read("Renamed.base", { filter: { "file.path": "Data/a.md" } }).catch(error => error);
  assert.deepEqual(renamed.rows?.[0].props, { "note.status": "open", score: 1 }, "a column already returned under another name is not repeated");
});

test("without Obsidian too, what a view shows and the rows lack is said", async t => {
  const root = await vault(t, {
    "Views.base": `filters: 'file.inFolder("Data")'\nviews:\n  - type: table\n    name: Grouped\n    order: [file.name, status]\n    groupBy: {property: note.status, direction: DESC}\n` +
      "  - type: table\n    name: Sorted\n    order: [file.name]\n    sort: [{property: note.score, direction: DESC}]\n    limit: 1\n",
    "Data/a.md": "---\nstatus: open\nscore: 1\n---\n", "Data/b.md": "---\nstatus: done\nscore: 2\n---\n",
  });
  const read = view => new HeadlessBaseSelectionService(root).queryBase("Views.base", { view, evaluate: false });
  assert.deepEqual((await read("Grouped")).warnings,
    ['Obsidian shows this view in groups, by note.status (DESC). These rows are not grouped; the group of a row is its "status".']);
  assert.deepEqual((await read("Sorted")).warnings,
    ["Obsidian sorts this view by a property that no column shows. That sort is not applied here: the view is limited to 1, and these rows may not be the ones Obsidian shows."]);
});

test("without Obsidian too, a request reads a property as its column shows it", async t => {
  const root = await vault(t, {
    "Views.base": `filters: 'file.inFolder("Data")'\nviews:\n  - type: table\n    name: V\n    order: [file.name, note.Prio]\n`,
    "Data/a.md": "---\nprio: 3\n---\n", "Data/b.md": "---\nprio: 1\n---\n", "Data/c.md": "---\nPrio: 2\n---\n",
  });
  const read = async request => (await new HeadlessBaseSelectionService(root).queryBase("Views.base", { view: "V", evaluate: false, ...request })).rows.map(({ file, props }) => file.name + props["note.Prio"]);
  for (const prop of ["note.Prio", "prio"]) {
    assert.deepEqual(await read({ sort: [{ prop, dir: "asc" }] }), ["b1", "c2", "a3"]);
    assert.deepEqual(await read({ filter: { [prop]: { gte: 2 } }, sort: [{ prop, dir: "desc" }] }), ["a3", "c2"]);
  }
});

test("without Obsidian, the other files a view shows are announced, never those of an ignored folder", async t => {
  const root = await vault(t, {
    "Views.base": `filters: 'file.inFolder("Data")'\nviews:\n  - type: table\n    name: All\n  - type: table\n    name: Short\n    limit: 1\n  - type: table\n    name: Notes\n    filters: 'file.ext == "md"'\n  - type: table\n    name: Open\n    filters: 'status == "open"'\n`,
    "Data/a.canvas": "{}", "Data/b.md": "---\nstatus: open\n---\n", "Data/c.png": "x", "Data/Ignored/d.png": "x", "Other/e.png": "x",
    ".obsidian/app.json": JSON.stringify({ userIgnoreFilters: ["Data/Ignored/"] }),
  });
  const warnings = async view => (await new HeadlessBaseSelectionService(root).queryBase("Views.base", { view, evaluate: false })).warnings;
  const [said] = otherFiles(2);
  assert.deepEqual(await warnings("All"), [said]);
  assert.deepEqual(await warnings("Short"), ["Obsidian can also show files that are not notes in this view (Canvas, images, Bases or others). They are not returned or counted here. They can take places in the view limit of 1, so these rows may not be the ones on screen."]);
  assert.deepEqual(await warnings("Notes"), []);
  assert.deepEqual(await warnings("Open"), []);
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
const obsidianRequired = "base_query_requires_obsidian";
const requiresObsidian = feature => error => error.code === "SERVICE_UNAVAILABLE" &&
  error.details?.reasonCode === obsidianRequired && (!feature || error.details.feature === feature);

// The default headless route: no Obsidian and no opt-in setting.
function publicRoute(root, baseId = "Pilot.base") {
  const selection = new HeadlessBaseSelectionService(root, false, true);
  return request => processBasesQuery(BasesQueryDispatchSchema.parse({ base_id: baseId, ...request }), {}, undefined, selection);
}
const firstRows = async (query, request) => (await query(request)).rows.map(row => row.file.path);

test("the default route reads property values, frontmatter keys and identities from disk", async t => {
  const root = await vault(t, { "Pilot.base": pilotBase, "A.md": pilotNote(1), "B.md": pilotNote(9) });
  const query = publicRoute(root);
  for (const [dir, expected] of [["desc", ["B.md", 9]], ["asc", ["A.md", 1]]]) {
    const result = await query({ filter: { type: "pilot" }, sort: [{ prop: "note.score", dir }], limit: 1 });
    assert.equal(result.source, "filesystem-selection");
    assert.deepEqual([result.total, result.rows.map(row => [row.file.path, row.props["note.score"]])], [2, [expected]]);
    assert.deepEqual(await firstRows(query, { filter: { "note.score": expected[1] } }), [expected[0]]);
  }
  const request = { filter: { type: "pilot" }, sort: [{ prop: "score", dir: "desc" }], limit: 1 };
  const note = pilotNote(1).replace("type: pilot", "type: pilot\ntitle: Été");
  await writeFile(path.join(root, "A.md"), note);
  assert.deepEqual(await firstRows(query, request), ["B.md"]);
  await writeFile(path.join(root, "A.md"), note.replace("title: Été", "title: Été\nmeta:\n  rank: 7"));
  await assert.rejects(query(request), requiresObsidian("note_frontmatter"));
  await writeFile(path.join(root, "A.md"), note.replace("title: Été", "client name: Été"));
  assert.deepEqual(await firstRows(query, request), ["B.md"]);
  // These unread single-line values need no proof until a query reads them.
  await writeFile(path.join(root, "A.md"), note.replace("title: Été", "topics: [alpha, beta]\nsource: \"[[B]]\""));
  assert.deepEqual(await firstRows(query, request), ["B.md"]);
  await writeFile(path.join(root, "A.md"), pilotNote(1).replace("type: pilot", "type: false"));
  assert.deepEqual(await query(request).then(result => [result.total, result.rows.map(row => row.file.path)]), [1, ["B.md"]]);
  await writeFile(path.join(root, "A.md"), pilotNote('"1"'));
  await assert.rejects(query(request), requiresObsidian("request_sort_type"));

  await rename(path.join(root, "A.md"), path.join(root, "Café Note.md"));
  await writeFile(path.join(root, "Café Note.md"), pilotNote(10));
  const { rows: [first] } = await query(request);
  assert.deepEqual(first.file, { path: "Café Note.md", name: "Café Note" });
  await writeFile(path.join(root, "Café Note.md"), pilotNote(-1));
  await assert.rejects(query(request), { code: "CONFLICT", details: { reasonCode: "path_normalization_collision" } });
});

test("the default route refuses a native listing order it cannot prove", async t => {
  const root = await vault(t, { "Pilot.base": pilotBase, "Row10.md": pilotNote(1), "Row2.md": pilotNote(9) });
  const query = publicRoute(root);
  const listing = await query({ evaluate: false, limit: 1 });
  assert.deepEqual([listing.total, listing.rows[0].file.path], [2, "Row2.md"]);
  for (const [index, digits] of ["9".repeat(80), "1" + "0".repeat(80)].entries()) {
    await rename(path.join(root, ["Row10.md", "Row2.md"][index]), path.join(root, "N" + digits + ".md"));
  }
  await assert.rejects(query({ evaluate: false, limit: 1 }), requiresObsidian("native_order_numeric_width"));
  // A folder shared by every tied row cannot decide their order.
  const dated = await vault(t, { "Pilot.base": pilotBase, "2026/Z.md": pilotNote(1), "2026/a.md": pilotNote(1), "2026/B.md": pilotNote(1) });
  assert.deepEqual(await firstRows(publicRoute(dated), { evaluate: false }), ["2026/a.md", "2026/B.md", "2026/Z.md"]);
});

test("the default route serves the selector's exact page or refuses (240 cases, seed 341)", async t => {
  const names = ["Row1.md", "Row2.md", "Row10.md", "A.md", "B.md", "C.md"];
  const root = await vault(t, { "Pilot.base": pilotBase, ".obsidian/app.json": "{}" });
  const strict = new HeadlessBaseSelectionService(root);
  const query = publicRoute(root);
  const files = [];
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
    const parsed = BasesQueryDispatchSchema.parse({ base_id: "Pilot.base", ...request });
    const expected = await strict.queryBase("Pilot.base", parsed).catch(error => error);
    const actual = await query(request).catch(error => error);
    if (expected instanceof Error) {
      assert.ok(actual instanceof Error, label);
      const desktop = requiresDesktop(expected);
      assert.equal(actual.details?.reasonCode, desktop ? obsidianRequired : expected.details?.reasonCode, label);
      assert.equal(actual.details?.feature, expected.details?.feature, label);
      refused++;
      continue;
    }
    const page = result => [result.total, result.page, result.rows];
    assert.deepEqual(page(actual), page(expected), label);
    matched++;
  }
  assert.ok(matched > 0 && refused > 0, "exercise both exact pages and refusals");
  t.diagnostic(`${matched} exact pages, ${refused} refusals`);
});

const call = async (client, args) => {
  const reply = await client.callTool({ name: "bases_query", arguments: args });
  return { isError: reply.isError, payload: JSON.parse(reply.content[0].text) };
};

test("the five runtime modes and every tool profile preserve the default Bases dispatch", { concurrency: 3 }, async t => {
  const sample = makeSample(Object.fromEntries(benchMarkers.map(file => [file, ""])), 0);
  const root = await vault(t, {
    "Pilot.base": 'filters:\n  and:\n    - \'file.ext == "md"\'\nviews:\n  - type: table\n    name: Pilot\n',
    "ViewFilter.base": 'views:\n  - type: table\n    name: Selected\n    filters: \'file.hasTag("outside")\'\n',
    "Rows.base": 'filters: \'file.path == "A.md"\'\nviews:\n  - type: table\n    name: Rows\n',
    "Empty.base": 'filters: \'file.path == "Missing.md"\'\nviews:\n  - type: table\n    name: Empty\n',
    "Formula.base": 'formulas:\n  twice: \'note.score * 2\'\nviews:\n  - type: table\n    name: Formula\n',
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
  let runs = 0;
  async function run(mode, profile, enabled, verify, vaultPath = root, settings = {}) {
    // The next process can start before the preceding child fully exits on Windows.
    const database = path.join(root, ".scratch", [mode, profile, enabled, ++runs].join("-") + ".sqlite");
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
          ...settings,
        },
      }));
      await verify(client, (await client.listTools()).tools.some(tool => tool.name === "bases_query"));
    } catch (error) {
      throw new Error([mode, profile, enabled].join(" / "), { cause: error });
    } finally {
      await client.close();
    }
  }
  const obsidianRefusal = ["SERVICE_UNAVAILABLE", obsidianRequired];
  const page = payload => payload.error ? [payload.error.code, payload.error.details.reasonCode]
    : [payload.total, payload.rows.map(row => row.file.path.replace(/^\//u, ""))];

  // The warm shared cache holds an excluded or stale inventory. These replies
  // must come from the disk read of the current request.
  const diskSelection = () => t.test("the default route never serves a page the disk selector would not serve", async t => {
    const rankBase = 'filters: \'file.ext == "md"\'\nproperties:\n  note.rank: {}\nviews:\n  - type: table\n    name: Rows\n';
    const rankNote = rank => `---\nrank: ${rank}\n---\n`;
    const capture = await fixture("bases-query-markdown-1.15.1");
    const [probe] = capture.probes;
    const request = { base_id: probe.path, view: probe.view, evaluate: false, ...probe.request };
    const captured = await vault(t, capture.files);
    await t.test("an excluded Markdown row refuses instead of shrinking the total", async () => {
      await run("headless-guarded", "operational", false, async client => {
        const { payload } = await call(client, request);
        assert.deepEqual(page(payload), [probe.expected.total, probe.expected.rows.map(row => row.file.path)]);
      }, captured);
      await run("headless-guarded", "operational", false, async client => {
        assert.deepEqual(page((await call(client, request)).payload), obsidianRefusal);
      }, captured, { OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "C/markdown-rows/upper.MD" });
      const built = await vault(t, { "P.base": rankBase, "a.md": rankNote(1), "build/b.md": rankNote(2) });
      await run("headless-guarded", "operational", false, async client => {
        assert.deepEqual(page((await call(client, { base_id: "P.base", evaluate: false })).payload), obsidianRefusal);
      }, built);
    });
    await t.test("a rename or a new collision is visible to the next query", async () => {
      const renamed = await vault(t, { "P.base": rankBase, "a.md": rankNote(1), "Café.md": rankNote(2) });
      const scan = { base_id: "P.base", evaluate: false, sort: [{ prop: "rank", dir: "asc" }], limit: 1, page: 2 };
      await run("headless-guarded", "operational", false, async client => {
        assert.deepEqual(page((await call(client, scan)).payload), [2, ["Café.md"]]);
        await rename(path.join(renamed, "Café.md"), path.join(renamed, "New Name.md"));
        assert.deepEqual(page((await call(client, scan)).payload), [2, ["New Name.md"]]);
        await writeFile(path.join(renamed, "New Name.md"), rankNote(3));
        assert.deepEqual(page((await call(client, scan)).payload), ["CONFLICT", "path_normalization_collision"]);
      }, renamed);
    });
    await t.test("file properties come from the file, not from its frontmatter", async () => {
      const spoofed = await vault(t, {
        "P.base": 'filters: \'file.ext == "md"\'\nproperties:\n  file.ext: {}\n  file.folder: {}\nviews:\n  - type: table\n    name: Rows\n',
        "X.md": "---\nfile.ext: pdf\nfile.folder: Other\n---\n",
      });
      await run("headless-guarded", "operational", false, async client => {
        const { payload } = await call(client, { base_id: "P.base", evaluate: false });
        assert.deepEqual(payload.rows.map(({ props }) => [props["file.ext"], props["file.folder"]]), [["md", ""]]);
      }, spoofed);
      // Desktop projects the configured file.ext column on every row.
      await run("headless-guarded", "operational", false, async client => {
        const { payload } = await call(client, request);
        assert.deepEqual(payload.rows?.map(row => row.props), probe.expected.rows.map(row => row.props));
      }, captured);
    });
  });
  const folderSelection = () => t.test("inFolder normalizes spaces before selecting rows in every headless route", async () => {
    const folderRoot = await vault(t, { "Team A/A.md": "", "Team A/Z.MD": "", "Other.md": "" });
    for (const [mode, enabled] of [
      ["headless-readonly", false], ["headless-guarded", false],
      ["headless-filesystem", false], ["headless-readonly", true],
    ]) {
      await run(mode, "operational", enabled, async client => {
        for (const space of ["\u00a0", "\u202f"]) {
          for (const negate of [false, true]) {
            const expression = `${negate ? "!" : ""}file.inFolder("Team${space}A")`;
            await writeFile(path.join(folderRoot, "Folders.base"),
              `filters: ${JSON.stringify(expression)}\nviews:\n  - type: table\n    name: Rows\n`);
            const { payload } = await call(client, { base_id: "Folders.base" });
            assert.deepEqual(page(payload), negate ? [1, ["Other.md"]] : [2, ["Team A/A.md", "Team A/Z.MD"]]);
          }
        }
      }, folderRoot);
    }
  });
  const compoundSelection = () => t.test("host judge Bases with compound stored expressions require Obsidian", async t => {
    const judgeRoot = await vault(t, { ...sample.files,
      "Combined.base": 'filters: \'note.judge_score > 1\'\nviews:\n  - type: table\n    name: Both\n    filters: \'note.judge_flag == true\'\n',
    });
    const requests = sample.requests.filter(item => /^(view|scan)-(score|label)$/u.test(item.id));
    requests.push({ id: "combined", args: { base_id: "Combined.base", filter: { judge_case: "parity_sample" } } });
    await run("headless-guarded", "operational", false, async client => {
      for (const { id, args } of requests) assert.deepEqual(page((await call(client, args)).payload), obsidianRefusal, id);
    }, judgeRoot);
  });

  function checkEvaluatedFormulas(client, mode) {
    return t.test("evaluated formulas require Obsidian in " + mode, async () => {
      for (const evaluate of [true, undefined]) {
        const reply = await call(client, { base_id: "Formula.base", evaluate });
        assert.equal(reply.isError, true, JSON.stringify(reply.payload));
        assert.deepEqual(page(reply.payload), obsidianRefusal);
        assert.equal(reply.payload.error.details.feature, undefined);
      }
    });
  }

  async function checkProfile(client, registered, profile) {
    assert.equal(registered, profile !== "tasks", profile);
    if (!registered) return;
    const reply = await call(client, args);
    assert.equal(reply.isError, false, profile);
    assert.equal(reply.payload.source, "filesystem-selection", profile);
    assert.equal(reply.payload.freshness, "local-disk", profile);
    assert.deepEqual(page(reply.payload), [1, ["A.md"]], profile);
  }

  function checkFullProfile() {
    return run("headless-readonly", "full", false, async (client, registered) => {
      const refusal = async args => {
        const { payload } = await call(client, args);
        assert.equal(payload.error?.details.reasonCode, obsidianRequired, JSON.stringify(payload));
        assert.equal(payload.rows, undefined);
      };
      await t.test("default view without an explicit view name", async () => {
        const { payload } = await call(client, { base_id: "Empty.base" });
        assert.deepEqual([payload.source, payload.total, payload.rows], ["filesystem-selection", 0, []]);
      });
      await t.test("validate nested request filter before refusing selection", async () => {
        const { payload } = await call(client, { base_id: "Empty.base", filter: { not: { status: { unsupported: "open" } } } });
        assert.equal(payload.error.code, "VALIDATION_ERROR");
        assert.equal(payload.error.details.reasonCode, "base_query_invalid_filter");
        assert.equal(payload.error.details.filterNode, "filter.not.property[0]");
      });
      await t.test("a missing base_id names the field", async () => {
        const { payload } = await call(client, { view: "Empty" });
        assert.equal(payload.error.code, "VALIDATION_ERROR");
        assert.equal(payload.error.details.reasonCode, "invalid_tool_arguments");
        assert.deepEqual(payload.error.details.validationIssues, [{ path: "base_id", message: "Required" }]);
      });
      await t.test("unknown view with evaluation disabled", () => refusal({ ...args, view: "Missing" }));
      await t.test("empty view with evaluation disabled", async () => {
        const { payload } = await call(client, { base_id: "Empty.base", view: "Empty", evaluate: false });
        assert.deepEqual([payload.total, payload.rows], [0, []]);
      });
      await t.test("a client filter cannot mask an unsupported stored view filter", () =>
        refusal({ base_id: "ViewFilter.base", filter: { label: "open" }, evaluate: false }));
      await t.test("Markdown-only base and client property filter", async () => {
        const { payload } = await call(client, { base_id: "Pilot.base", filter: { label: "open" } });
        assert.deepEqual(payload.rows?.map(row => row.file.path), ["A.md"]);
      });
      await t.test("an unevaluated listing omits formulas", async () => {
        const { payload } = await call(client, { base_id: "Formula.base", evaluate: false });
        assert.deepEqual(page(payload), [2, ["A.md", "B.md"]]);
      });
      await checkEvaluatedFormulas(client, "headless-readonly");
      await checkProfile(client, registered, "full");
    });
  }

  async function checkOtherProfiles() {
    for (const profile of TOOL_PROFILE_IDS.filter(profile => profile !== "full")) {
      await run("headless-readonly", profile, false, (client, registered) =>
        checkProfile(client, registered, profile));
    }
  }

  async function checkModes() {
    for (const mode of ["live", "hybrid", "headless-guarded", "headless-filesystem"]) {
      for (const enabled of [false, true]) {
        await run(mode, "full", enabled, async (client, registered) => {
          assert.equal(registered, true, mode);
          const reply = await call(client, args);
          const desktop = ["live", "hybrid"].includes(mode);
          assert.equal(reply.isError, false, mode);
          assert.equal(reply.payload.source, desktop ? "engine" : "filesystem-selection", mode);
          assert.deepEqual(page(reply.payload), [1, [desktop ? "Desktop.md" : "A.md"]], mode);
          if (enabled && (mode === "headless-guarded" || mode === "headless-filesystem")) {
            await checkEvaluatedFormulas(client, mode);
          }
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
  }

  // Each group owns its MCP clients and cache databases. Keep the fixture
  // server alive until all groups have closed their clients, even on failure.
  const checks = await Promise.allSettled([
    (async () => {
      await diskSelection();
      await compoundSelection();
      await checkFullProfile();
    })(),
    (async () => {
      await folderSelection();
      await checkOtherProfiles();
    })(),
    checkModes(),
  ]);
  for (const check of checks) {
    if (check.status === "rejected") throw check.reason;
  }
});

test("bases_query says the Sync state exactly as the direct reads do", async t => {
  const { config } = await import("../dist/config/index.js");
  const { readConfiguredHeadlessSync } = await import("../dist/services/upstreamSyncEvidence.js");
  const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
  const root = await vault(t, { "Rows.base": "views:\n  - type: table\n    name: Rows\n", "A.md": "# A\n" });
  const receiptDirectory = await realpath(await mkdtemp(path.join(os.tmpdir(), "base-sync-receipt-")));
  const receiptPath = path.join(receiptDirectory, "receipt.json");
  const saved = [config.obsidianRuntimeMode, config.obsidianVaultPath, config.upstreamSyncHeartbeatFile];
  t.after(async () => {
    [config.obsidianRuntimeMode, config.obsidianVaultPath, config.upstreamSyncHeartbeatFile] = saved;
    await rm(receiptDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const receipt = async pulledAgoMs => {
    const pulled = new Date(Date.now() - pulledAgoMs).toISOString();
    await writeFile(receiptPath, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(root),
      clientBinding: "a".repeat(64), heartbeatAt: new Date().toISOString(), state: "ok",
      lastSuccessfulPull: { startedAt: pulled, completedAt: pulled } }));
  };
  const query = () => new HeadlessBaseSelectionService(root).queryBase("Rows.base", {});
  const evidence = ["upstreamSync", "lastSuccessfulPullAt", "lagSecondsUpperBound", "evidenceSource"];
  config.obsidianVaultPath = root;

  // No receipt configured: the answer is the one of main.
  config.obsidianRuntimeMode = "headless-readonly";
  config.upstreamSyncHeartbeatFile = undefined;
  const bare = await query();
  assert.equal(bare.upstreamSync, "unknown");
  assert.deepEqual(evidence.filter(key => key in bare), ["upstreamSync"]);

  for (const [pulledAgoMs, state] of [[10_000, "current"], [240_000, "lagging"]]) {
    await receipt(pulledAgoMs);
    config.upstreamSyncHeartbeatFile = receiptPath;
    const reads = await readConfiguredHeadlessSync();
    const answer = await query();
    assert.equal(reads.upstreamSync, state);
    for (const key of ["upstreamSync", "lastSuccessfulPullAt", "evidenceSource"]) assert.equal(answer[key], reads[key], key);
    assert.ok(Math.abs(answer.lagSecondsUpperBound - reads.lagSecondsUpperBound) <= 1, "lag");
    assert.equal(answer.freshness, "local-disk");
    assert.equal(answer.source, "filesystem-selection");
    assert.deepEqual(answer.rows.map(row => row.file.path), ["A.md"]);
  }

  // A receipt does not matter outside the headless modes, as for the reads.
  config.obsidianRuntimeMode = "live";
  const live = await query();
  assert.equal(live.upstreamSync, "unknown");
  assert.deepEqual(evidence.filter(key => key in live), ["upstreamSync"]);
});
