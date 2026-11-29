import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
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
      ...(version === 2 ? [
        { path: "Groupie/Neighbor.md", blocks: ["# Adjacent folder"] },
        { path: "Upper.MD", blocks: ["# Uppercase extension"] },
        { path: "Empty.md", empty: true },
        { path: "Crlf.md", eol: "\r\n", properties: ["format: CRLF"], blocks: ["# CRLF"] },
        { path: "Bom.md", bom: "\uFEFF", properties: ["format: BOM"], blocks: ["# BOM"] },
      ] : []),
    ],
    bases: [
      view("and", "and", ['file.ext == "md"', 'file.inFolder("Group")']),
      view("or", "or", ['file.name == ' + JSON.stringify(target), 'file.path == ' + JSON.stringify(accented)]),
      ...(version === 2 ? [view("or-supported", "or", ['file.inFolder("Group")', 'file.path == "Ready.md"'])] : []),
      view("not", "not", ['file.inFolder("Group/Sub")']),
      view("not-equal", "and", ['file.path != ' + JSON.stringify(pick([nfd, nfd.normalize("NFC"), nbsp]))]),
      view("ext", "and", ['file.ext == ' + JSON.stringify(pick(["md", ".md", "MD"]))]),
      view("name", "and", ['file.name == ' + JSON.stringify(pick(["Subject", "subject", "Subject.md"]))]),
      view("context", "and", ['file.path == this.file.path']),
    ],
  };
}

export function materialize(spec) {
  if (!spec || !Number.isInteger(spec.seed) || spec.seed < 0 || spec.seed > 0xffffffff ||
      (spec.version !== undefined && spec.version !== 2) ||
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
  for (const { path, properties = [], blocks = [], eol = "\n", bom = "", empty = false } of notes) {
    if (dropped.has(path)) continue;
    const yaml = kept(path, "yaml", properties);
    const body = kept(path, "body", blocks).join("\n\n");
    files[path] = empty ? "" : bom +
      ((yaml.length ? "---\n" + yaml.join("\n") + "\n---\n\n" : "") + body + "\n").replaceAll("\n", eol);
  }
  const views = [];
  for (const { path, type, clauses } of bases) {
    if (dropped.has(path)) continue;
    const filters = kept(path, "clause", clauses);
    const text = filters.length ? "filters:\n  " + type + ":\n" +
      filters.map((filter) => "    - '" + filter.replaceAll("'", "''") + "'\n").join("") : "";
    files[path] = text + "views:\n  - type: table\n    name: Rows\n";
    views.push({ path, view: "Rows" });
  }
  return {
    corpusId: "fuzz-v" + version + "-" + spec.seed,
    corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases: views })).digest("hex"),
    files, bases: views, groups,
  };
}

export async function loadCorpus(input) {
  return input ? materialize(JSON.parse(await readFile(input, "utf8"))) : defaultCorpus;
}
