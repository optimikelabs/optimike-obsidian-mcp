import { createHash } from "node:crypto";
import { stringify } from "yaml";
import { build as buildUtilityCorpus } from "./bases-utility-corpus.mjs";
import { basesSelectionInput } from "./bases-selection-corpus.mjs";

export function buildViewSelectionCorpus() {
  const files = { "Probe.md": "[[Ready]]", "Ready.md": "# Ready" };
  const probes = [];
  const table = { type: "table", name: "Rows" };
  const note = (score, meta = "") => "---\nscore: " + score + "\n" + meta + "---\n";
  const ordered = [
    ["A one.md", note(9)], ["B two.md", note(2)], ["c three.md", note(2)], ["z last.md", note(1)],
  ];
  const byScore = { order: ["note.score"], sort: [{ property: "note.score", direction: "ASC" }] };

  function sample(id, options = {}) {
    const folder = "Cases/" + id;
    const path = "Bases/" + id + ".base";
    const expand = text => typeof text === "string" ? text.replaceAll("@case", folder) : text;
    const { entries = ordered, filter, viewFilter, view = {}, request = {}, extraViews = [],
      property = "note.score" } = options;
    files[path] = stringify({
      filters: { and: ['file.inFolder("' + folder + '")', ...(filter ? [expand(filter)] : [])] },
      ...(property && { properties: { [property]: {} } }),
      views: [{ ...table, ...view, ...(viewFilter && { filters: expand(viewFilter) }) }, ...extraViews],
    });
    for (const [file, content] of entries) files[folder + "/" + file] = content;
    probes.push({ id, folder, path, view: request.view ?? table.name, request, property });
  }

  sample("limit-native-sort", { view: { ...byScore, limit: 2 } });
  sample("limit-default-sort", { view: { limit: 2 } });
  sample("limit-at-size", { view: { ...byScore, limit: 4 } });
  sample("limit-above-size", { view: { ...byScore, limit: 9 }, request: { evaluate: true } });
  sample("limit-zero", { view: { ...byScore, limit: 0 } });
  sample("limit-negative", { view: { ...byScore, limit: -1 } });
  sample("limit-fraction", { view: { ...byScore, limit: 1.5 } });
  sample("limit-quoted", { view: { ...byScore, limit: "2" } });
  sample("limit-null", { view: { ...byScore, limit: null } });
  sample("limit-overflow", { view: { ...byScore, limit: 2 ** 53 } });
  sample("limit-empty-selection", { view: { ...byScore, limit: 1 }, viewFilter: 'file.path == "@case/absent.md"' });
  sample("limit-request-sort", { view: { ...byScore, limit: 3 }, request: { sort: [{ prop: "note.score", dir: "desc" }] } });
  sample("limit-request-filter", { view: { ...byScore, limit: 2 }, request: { filter: { "note.score": { gt: 1 } } } });
  sample("limit-file-filter", { view: { ...byScore, limit: 1 }, request: { filter: { "file.path": "Cases/limit-file-filter/B two.md" } } });
  sample("limit-outside-request-sort", { view: { ...byScore, limit: 1 }, entries: [["a.md", note(1, "other: 3\n")], ["b.md", note(2)]],
    request: { sort: [{ prop: "note.other" }] } });
  sample("limit-page-two", { view: { ...byScore, limit: 3 }, request: { limit: 1, page: 2 } });
  sample("limit-page-empty", { view: { ...byScore, limit: 2 }, request: { limit: 2, page: 2 } });
  sample("limit-named-view", { view: { limit: 1 }, extraViews: [{ ...table, ...byScore, name: "Other", limit: 3 }], request: { view: "Other" } });
  sample("limit-inactive-view", { extraViews: [{ ...table, name: "Other", limit: 1 }] });
  sample("limit-inactive-invalid", { extraViews: [{ ...table, name: "Other", limit: "invalid" }] });
  sample("limit-cards", { view: { type: "cards", ...byScore, limit: 2 } });
  sample("limit-list", { view: { type: "list", ...byScore, limit: 2 } });
  sample("limit-grouped", { view: { ...byScore, limit: 2, groupBy: { property: "note.score", direction: "DESC" } } });
  sample("limit-grouped-default", { view: { limit: 2, groupBy: { property: "note.score", direction: "DESC" } } });
  for (const [id, limit] of [["int32", 2 ** 31], ["uint32", 2 ** 32 + 1], ["safe", Number.MAX_SAFE_INTEGER]]) {
    sample("limit-" + id, { view: { ...byScore, limit } });
  }
  const manyTies = Array.from({ length: 41 }, (_, i) =>
    ["Part " + (41 - i) + ".md", note((i * 3) % 5)]);
  for (const [id, direction, limit] of [
    ["one", "ASC", 1], ["four", "ASC", 4], ["five", "DESC", 5], ["seventeen", "DESC", 17], ["forty", "ASC", 40],
  ]) {
    sample("limit-many-ties-" + id, { entries: manyTies, request: { limit: 100 },
      view: { order: byScore.order, sort: [{ property: "note.score", direction }], limit } });
  }
  sample("limit-multi-sort", { view: {
    order: ["note.score", "file.name"],
    sort: [...byScore.sort, { property: "file.name", direction: "DESC" }],
    limit: 2,
  } });
  sample("limit-below-missing", { entries: [["a.md", "# No score"], ["b.md", note(1)], ["c.md", note(2)]],
    view: { order: byScore.order, sort: [{ property: "note.score", direction: "DESC" }], limit: 2 } });
  sample("limit-path-tie", { view: { limit: 1 }, entries: [["part 02.md", note(9)], ["part 2.md", note(1)]] });
  sample("limit-accented-order", { view: { limit: 1 }, entries: [["été.md", note(1)], ["z.md", note(2)]] });

  const paths = [
    ["Section one/a.md", note(1)], ["Section one/Child/b.md", note(2)],
    ["Section one-more/c.md", note(3)], ["section One-extra/d.md", note(4)],
    ["White\u00a0Space/f.md", note(7)], ["Narrow\u202fSpace/g.md", note(8)],
    ["Étage nord/Été.md", note(5)], ["Étage sud/e.md", note(6)],
  ];
  for (const [id, filter] of [
    ["prefix-partial", 'file.path.startsWith("@case/Section one")'],
    ["prefix-slash", 'file.path.startsWith("@case/Section one/")'],
    ["prefix-case", 'file.path.startsWith("@case/section One")'],
    ["prefix-space-and-accent", 'file.path.startsWith("@case/Étage nord/É")'],
    ["prefix-accent-case", 'file.path.startsWith("@case/étage nord/")'],
    ["prefix-decomposed", 'file.path.startsWith("@case/E\u0301tage nord/")'],
    ["prefix-missing", 'file.path.startsWith("@case/beyond")'],
    ["prefix-empty", 'file.path.startsWith("")'],
    ["prefix-absolute", 'file.path.startsWith("/@case/")'],
    ["prefix-extension", 'file.path.startsWith("@case/Section one/a.md")'],
    ["prefix-normalized-space", 'file.path.startsWith("@case/White Space/")'],
    ["prefix-literal-nbsp", 'file.path.startsWith("@case/White\u00a0Space/")'],
    ["prefix-literal-nnbsp", 'file.path.startsWith("@case/Narrow\u202fSpace/")'],
    ["prefix-dynamic", 'file.path.startsWith(file.folder)'],
    ["prefix-non-string", 'file.path.startsWith(42)'],
    ["negate-prefix", '!file.path.startsWith("@case/Section one")'],
    ["negate-wrapped-prefix", '!(file.path.startsWith("@case/Section one"))'],
    ["negate-double-prefix", '!!file.path.startsWith("@case/Section one/")'],
    ["negate-path-comparison", '! (file.path != "@case/Section one/a.md")'],
    ["negate-bare-comparison", '!file.path == "@case/Section one/a.md"'],
    ["negate-unknown-function", '!file.hasTag("synthetic")'],
    ["negate-boolean-expression", '!(file.path.startsWith("@case/Section one") || file.ext == "md")'],
  ]) sample(id, { entries: paths, viewFilter: filter, request: { sort: [{ prop: "note.score" }] } });

  const notes = [
    ["a-present.md", note(1, "Flag: true\n")], ["b-missing.md", note(2)],
    ["c-false.md", note(3, "flag: false\n")], ["d-null.md", note(4, "flag: null\n")],
    ["e-empty-text.md", note(5, 'flag: ""\n')], ["f-zero.md", note(6, "flag: 0\n")],
    ["g-list.md", note(7, "flag:\n  - item\n")], ["h-other.md", note(8, "flagged: true\n")],
    ["j-accent.md", note(9, "café: true\n")], ["k-accent.md", note(10, "CAFÉ: false\n")],
    ["m-reserved.md", note(11, "file: true\ntags:\n  - item\n")],
    ["n-two-casings.md", note(12, "flag: null\nFLAG: true\n")],
  ];
  for (const [id, filter] of [
    ["property-present", 'file.hasProperty("flag")'],
    ["property-case", 'file.hasProperty("FLAG")'],
    ["property-no-prefix", 'file.hasProperty("fla")'],
    ["property-qualified", 'file.hasProperty("note.flag")'],
    ["property-accent", 'file.hasProperty("café")'],
    ["property-accent-upper", 'file.hasProperty("CAFÉ")'],
    ["property-special", 'file.hasProperty("tags")'],
    ["property-file", 'file.hasProperty("file")'],
    ["property-inherited", 'file.hasProperty("constructor")'],
    ["property-metadata-position", 'file.hasProperty("position")'],
    ["property-empty", 'file.hasProperty("")'],
    ["property-dynamic", 'file.hasProperty(file.name)'],
    ["property-non-string", 'file.hasProperty(null)'],
    ["negate-presence", '!file.hasProperty("flag")'],
    ["negate-in-folder", '!file.inFolder("@case/Empty")'],
    ["negate-wrapped-value", '!(note.score == 2)'],
  ]) sample(id, { entries: notes, filter });
  sample("prefix-root-negation", { filter: '!file.path.startsWith("@case/A")' });
  sample("property-only-scan", { entries: notes, filter: '!!file.hasProperty("flag")', property: null });
  sample("property-authored-position", { entries: [["a.md", note(1, "position: center\n")], ["b.md", note(2)]],
    filter: 'file.hasProperty("position")' });
  sample("property-body-tag", { entries: [["a.md", note(1) + "\n#body/tag\n"], ["b.md", note(2, "tags:\n  - item\n")]],
    filter: 'file.hasProperty("tags")' });
  sample("property-spaced-key", { entries: [["a.md", note(1, "team name: true\n")], ["b.md", note(2)]],
    filter: 'file.hasProperty("team name")' });
  sample("property-explicit-list-empty", { entries: [["a.md", note(1, "flag: []\n")], ["b.md", note(2)]],
    filter: 'file.hasProperty("flag")' });
  sample("property-implicit-null", { entries: [["a.md", note(1, "flag:\n")], ["b.md", note(2)]],
    filter: 'file.hasProperty("flag")' });
  sample("property-object", { entries: [["a.md", note(1, "flag: { item: true }\n")], ["b.md", note(2)]],
    filter: 'file.hasProperty("flag")' });
  sample("property-path-tristate", {
    entries: [["a.md", note(1, "flag: false\n")], ["b.md", note(2)], ["c.md", note(3)]],
    view: { limit: 1, ...byScore, filters: { and: [
      { or: ['file.hasProperty("flag")', 'file.path == "Cases/property-path-tristate/b.md"'] },
      '!file.path.startsWith("Cases/property-path-tristate/a")',
    ] } },
  });

  // This formerly refused case is also part of the preceding utility corpus.
  const utility = buildUtilityCorpus();
  const legacy = utility.probes.find(({ id }) => id === "display-7-false");
  Object.assign(files, Object.fromEntries(Object.entries(utility.files).filter(([file]) =>
    file === legacy.path || file.startsWith(legacy.folder + "/"))));
  probes.push({ ...legacy, view: "Rows", property: "note.value" });

  // The historical view API applies a hidden saved sort where base:query
  // ignores it. Reuse those inputs and capture the runtime's actual boundary.
  for (const id of ["limit", "sorted-limit"]) {
    const path = "Bases/" + id + ".base";
    files[path] = basesSelectionInput.files[path];
    probes.push({ id: "historical-" + id, path, folder: "Data", view: "Rows", request: {}, property: null });
  }
  Object.assign(files, Object.fromEntries(Object.entries(basesSelectionInput.files).filter(([file]) =>
    file.startsWith("Data/"))));

  return {
    files, bases: [], nativeQueries: probes, corpusId: "bases-view-selection",
    corpusDigest: createHash("sha256").update(JSON.stringify({ files, probes })).digest("hex"),
  };
}
