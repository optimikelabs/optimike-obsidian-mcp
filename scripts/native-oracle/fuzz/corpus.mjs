import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { baseTypeCases } from "./base-types.mjs";
import { bases, corpusDigest, corpusId, files } from "../corpus.mjs";

export const defaultCorpus = { bases, corpusDigest, corpusId, files };

function grammar(seed, version) {
  let state = seed;
  const next = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state;
  };
  const pick = (values) => values[next() % values.length];
  const suffix = seed.toString(16);
  const target = "Target " + suffix;
  const accented = "Group/Caf\u00e9 " + suffix + ".md";
  const nfd = "Group/Sub/Re\u0301sume\u0301 " + suffix + ".md";
  const nbsp = "Group/Sub/Non\u00a0breaking " + suffix + ".md";
  const hidden = ".hidden/Secret " + suffix + ".md";
  const wiki = "[[" + target + "]]";
  const view = (id, type, clauses) => ({
    path: "Bases/" + id + ".base", type, clauses,
  });
  const threshold = version >= 3 ? pick([0, 2, 4, 6]) : 0;
  const marker = version >= 3 ? pick(["red", "blue", "green"]) : "";
  const expressions = version >= 3 ? [
    view("expressions", "and", [
      'file.inFolder("Generated")',
      '(note.rank > ' + threshold + ' && note.labels.contains(' + JSON.stringify(marker) + ')) || (!note.enabled && note.value != null)',
    ]),
    view("link-expressions", "and", [
      'file.folder.startsWith("Generated")',
      'note.ref == link("Ready") || note.rank >= ' + threshold,
    ]),
    { ...view("formulas", "and", ['file.inFolder("Generated")']), formulas: {
      score: 'if(note.rank.isType("number"), -note.rank, number(note.rank))',
      copy: "formula.score", when: "date(note.when)",
    }, sort: [{ property: "formula.score", direction: pick(["ASC", "DESC"]) },
      { property: "file.name", direction: "ASC" }], columns: ["formula.score", "formula.copy", "formula.when"] },
  ] : [];
  const phase3 = version >= 5 ? [
    view("membership", "and", [
      'file.inFolder("Generated")',
      'file.hasLink("Ready") && file.hasProperty("rank") && file.hasTag(' + JSON.stringify(marker) + ')',
    ]),
    { ...view("list-methods", "and", ['file.inFolder("Generated")']), formulas: {
      kept: 'list(note.labels).filter(value != ' + JSON.stringify(marker) + ' && index >= 0)',
      any: 'list(note.labels).containsAny(' + JSON.stringify(marker) + ', "absent")',
      empty: "formula.kept.isEmpty()",
      day: 'date(note.when).format("YYYY-MM-DD")',
      current: "now() >= today()",
      target: 'link("Ready").asFile().asLink("Label")',
    }, columns: ["formula.kept", "formula.any", "formula.empty", "formula.day", "formula.current", "formula.target"] },
    { ...view("embedded", "and", ['file.inFolder("Generated")', "file.name == this.selection"]), host: "Host.md" },
  ] : [];
  const typed = version >= 4 ? baseTypeCases(pick) : { notes: [], bases: [] };
  return {
    notes: [
      { path: "Subject.md", properties: [
        "flag: " + pick(["true", "false", "yes", "~"]),
        "count: " + pick(["0o17", "017", "1e3", "-2.5", "0x10"]),
        "date: 2026-02-03",
        "when: " + pick(["2026-02-03T08:45:00-05:00", "2026-02-03 08:45:00", "2026-02-03T08:45:00Z"]),
        'plain: "' + wiki + '"',
        'prose: "before ' + wiki + ' after"',
        'items: ["' + wiki + '", "[[' + target + '#Part|Label]]"]',
        'obj: {nested: [{inner: "' + wiki + '"}]}',
        'defaults: &fixture {value: "' + wiki + '", labels: [red, blue]}\ninherit: {<<: *fixture}',
        "tags: [one, nested/tag]",
      ], blocks: [
        "[[" + target + "#Part|Shown " + suffix + "]]",
        "![[" + target + "#^point]]",
        "%% " + wiki + " %%",
        "%%\n[[Multiline " + suffix + "]]\n%%",
        "> " + pick([wiki, "%% " + wiki + " %%", "![[" + target + "]]"]),
        "```md\n" + wiki + "\n```",
        pick(["a <span>" + wiki + "</span>", "<i>%% " + wiki + " %%</i>"]),
        pick(["$" + wiki + "$", "$$\n" + wiki + "\n$$"]),
        "[[Does not exist#fragment]]",
        "%%\n" + wiki + " #unterminated",
      ] },
      { path: target + ".md", blocks: ["# Part\n\nText ^point"] },
      { path: accented, blocks: ["# Composed\n\n" + wiki] },
      { path: nfd, blocks: ["# Decomposed"] },
      { path: nbsp, blocks: ["# Non-breaking space"] },
      { path: "group/Case " + suffix + ".md", blocks: ["# Lowercase folder"] },
      { path: hidden, blocks: ["# Hidden file"] },
      ...(version >= 2 ? [
        { path: "Groupie/Neighbor.md", blocks: ["# Adjacent folder"] },
        { path: "Upper.MD", blocks: ["# Uppercase extension"] },
        { path: "Empty.md", empty: true },
        { path: "Crlf.md", eol: "\r\n", properties: ["format: CRLF"], blocks: ["# CRLF"] },
        { path: "Bom.md", bom: "\uFEFF", properties: ["format: BOM"], blocks: ["# BOM"] },
      ] : []),
      ...(version >= 3 ? [0, 1, 2, 3].map(index => ({
        path: "Generated/Row " + (index + 1) + ".md",
        properties: [
          "rank: " + pick(["4", '"8"', "2", "0"]),
          "value: " + pick(["0", "false", '""', "null", "1"]),
          "enabled: " + pick(["true", "false"]),
          "labels: " + pick(["[red, blue]", "[blue]", "[green]"]),
          'ref: "[[Ready]]"',
          "when: 2026-02-0" + (index + 1) + "T01:00:00Z",
        ],
        blocks: ["# Generated row", ...(version >= 5 ? ["#" + pick(["red", "blue", "green"])] : [])],
      })) : []),
      ...(version >= 5 ? [{
        path: "Host.md", properties: ["selection: Row " + pick([1, 2, 3, 4])],
        blocks: ["![[Bases/embedded.base]]"],
      }] : []),
      ...typed.notes,
    ],
    bases: [
      view("and", "and", ['file.ext == "md"', 'file.inFolder("Group")']),
      view("or", "or", ['file.name == ' + JSON.stringify(target), 'file.path == ' + JSON.stringify(accented)]),
      ...(version >= 2 ? [view("or-supported", "or", ['file.inFolder("Group")', 'file.path == "Ready.md"'])] : []),
      view("not", "not", ['file.inFolder("Group/Sub")']),
      view("not-equal", "and", ['file.path != ' + JSON.stringify(pick([nfd, nfd.normalize("NFC"), nbsp]))]),
      view("ext", "and", ['file.ext == ' + JSON.stringify(pick(["md", ".md", "MD"]))]),
      view("name", "and", ['file.name == ' + JSON.stringify(pick(["Subject", "subject", "Subject.md"]))]),
      view("context", "and", ['file.path == this.file.path']),
      ...expressions,
      ...phase3,
      ...typed.bases,
    ],
  };
}

export function materialize(spec) {
  if (!spec || !Number.isInteger(spec.seed) || spec.seed < 0 || spec.seed > 0xffffffff ||
      (spec.version !== undefined && ![2, 3, 4, 5].includes(spec.version)) ||
      Object.keys(spec).some((key) => key !== "seed" && key !== "omit" && key !== "version")) {
    throw new Error("Expected a generated corpus specification with an unsigned 32-bit seed");
  }
  const version = spec.version ?? 1;
  const { notes, bases } = grammar(spec.seed, version);
  const groups = [...notes, ...bases].map(({ path, properties = [], blocks = [], clauses = [] }) => ({
    id: path,
    parts: [
      ...properties.map((_, i) => path + ":yaml:" + i),
      ...blocks.map((_, i) => path + ":body:" + i),
      ...clauses.map((_, i) => path + ":clause:" + i),
    ],
  }));
  const valid = new Set(groups.flatMap(({ id, parts }) => [id, ...parts]));
  const omit = spec.omit ?? [];
  if (!Array.isArray(omit) || omit.some((id) => !valid.has(id)) || new Set(omit).size !== omit.length) {
    throw new Error("Unknown or repeated corpus deletion");
  }
  const dropped = new Set(omit);
  const kept = (path, type, values) => values.filter((_, i) => !dropped.has(path + ":" + type + ":" + i));
  const files = { "Ready.md": "# Readiness target\n", "Probe.md": "[[Ready]]\n" };
  for (const { path, properties = [], blocks = [], eol = "\n", bom = "", empty = false, raw } of notes) {
    if (dropped.has(path)) continue;
    const yaml = kept(path, "yaml", properties);
    const body = kept(path, "body", blocks).join("\n\n");
    files[path] = raw ?? (empty ? "" : bom +
      ((yaml.length ? "---\n" + yaml.join("\n") + "\n---\n\n" : "") + body + "\n").replaceAll("\n", eol));
  }
  const views = [];
  for (const { path, type, clauses, formulas, columns, sort, host, not } of bases) {
    if (dropped.has(path)) continue;
    const selected = kept(path, "clause", clauses);
    const filters = not ? [...selected, { not: [not] }] : selected;
    const text = filters.length ? "filters:\n  " + type + ":\n" +
      filters.map((filter) => typeof filter === "string"
        ? "    - '" + filter.replaceAll("'", "''") + "'\n"
        : "    - " + JSON.stringify(filter) + "\n").join("") : "";
    files[path] = text + (formulas ? "formulas: " + JSON.stringify(formulas) + "\n" : "") +
      "views:\n  - type: table\n    name: Rows\n" +
      (sort ? "    sort: " + JSON.stringify(sort) + "\n" : "") +
      (columns?.length ? "    order: " + JSON.stringify(columns) + "\n" : "");
    views.push({ path, view: "Rows", ...(columns?.length && { columns }), ...(sort && { ordered: true }), ...(host && { host }) });
  }
  const mtimes = version >= 4 ? Object.fromEntries(Object.keys(files).map(path => [path, 1_770_076_800])) : undefined;
  return {
    corpusId: "fuzz-v" + version + "-" + spec.seed,
    corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases: views, ...(mtimes && { mtimes }) })).digest("hex"),
    files, bases: views, groups, ...(version >= 3 && { utc: true }), ...(mtimes && { mtimes }), ...(version >= 5 && { observeClock: true }),
  };
}

export async function loadCorpus(input) {
  return input ? materialize(JSON.parse(await readFile(input, "utf8"))) : defaultCorpus;
}
