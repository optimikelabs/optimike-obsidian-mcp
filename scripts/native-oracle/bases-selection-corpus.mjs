import { readiness } from "./snapshot-input.mjs";

const files = {
  ...readiness,
  "Data/Alpha.md": '---\nscore: 10\nlabel: "open"\nactive: true\n---\n',
  "Data/Beta.md": '---\nscore: 2\nlabel: ""\nactive: false\n---\n',
  "Data/Gamma.md": '---\nscore: 2\nactive: true\n---\n',
  "Data/Target.md": "---\nscore: 30\n---\n",
  "Typed/Properties.md": '---\nwhen: 2026-02-03\nitems: [red, blue]\nrelated: "[[Target]]"\nscore: 8\ntags: [front/tag]\n---\n\n#body/tag\n',
  "Data2/Neighbor.md": "# Neighbor\n",
  "Data/Asset.txt": "Non-Markdown candidate.\n",
};
const group = 'file.inFolder("Data")';
const markdown = 'file.ext == "md"';
const base = [{ type: "table", name: "Rows" }];
const definitions = [
  ["and", { and: [markdown, group] }],
  ["or", { or: ['file.path == "Data/Beta.md"', 'file.path == "Data/Gamma.md"'] }],
  ["not", { and: [markdown, group, { not: ['file.path == "Data/Target.md"'] }] }],
  ["number", { and: [group, 'note.score >= 10'] }],
  ["date", 'date(note.when) < date("2026-03-01")'],
  ["list", 'note.items.contains("red")'],
  ["missing", { and: [markdown, group, "note.label == null"] }],
  ["empty", { and: [markdown, group, 'note.label == ""'] }],
  ["link", 'note.related == link("Target")'],
  ["formula", { and: [group, "formula.double >= 20"] }, base, { formulas: { double: "note.score * 2" } }],
  ["formula-column", 'file.path == "Data/Alpha.md"', base, { formulas: { double: "note.score * 2" } }],
  ["formula-case", "formula.parsed != null", base, { formulas: { parsed: 'Date("2026-02-03")' } }],
  ["sort-numeric", { and: [group, markdown, 'file.path != "Data/Gamma.md"'] }],
  ["sort-ties", { and: [group, markdown] }],
  ["native-sort", { and: [group, markdown] }, [{ ...base[0], sort: [{ property: "note.score", direction: "DESC" }] }]],
  ["limit", { and: [group, markdown] }, [{ ...base[0], limit: 1 }]],
  ["sorted-limit", { and: [group, markdown] }, [{ ...base[0], sort: [{ property: "note.score", direction: "ASC" }], limit: 2 }]],
  ["folder", group],
  ["front-tag", 'file.hasTag("front/tag")'],
  ["body-tag", 'file.hasTag("body/tag")'],
  ["single-projection", 'file.path == "Data/Alpha.md"', base, {
    properties: { "note.score": {}, "note.label": {}, "note.active": {}, "note.missing": {}, "file.ext": {}, "file.folder": {} },
  }],
  ["null-vs-missing", { and: [group, markdown] }],
  ["other-view", markdown, [{ ...base[0], filters: 'file.path == "Data/Gamma.md"' }]],
];
const quote = value => "'" + value.replaceAll("'", "''") + "'";
// JSON is valid YAML for data nodes; keep the view type on its own line for the capture tool.
const bases = definitions.map(([id, filters, views = base, extra = {}]) => {
  const path = `Bases/${id}.base`;
  const meta = Object.entries(extra).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join("");
  files[path] = `filters: ${typeof filters === "string" ? quote(filters) : JSON.stringify(filters)}\n${meta}views:\n` +
    views.map(({ type, name, ...config }) => `  - type: ${type}\n    name: ${name}\n` +
      Object.entries(config).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}\n`).join("")).join("");
  return { path, view: views[0].name };
});
export const basesSelectionInput = { files, bases };
