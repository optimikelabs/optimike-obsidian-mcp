import { stringify } from "yaml";
const files = { "Probe.md": "[[Ready]]", "Ready.md": "# Ready" };
const probes = [];
const table = { type: "table", name: "Rows" };
const paths = ["z10.md", "A2.md", "b1.md", "z2.md"];
function sample(id, entries, { view = {}, extraViews = [], filters, properties = {}, formulas, request = {} } = {}) {
  const folder = "Cases/" + id;
  const path = "Bases/" + id + ".base";
  files[path] = stringify({
    filters: { and: ['file.inFolder("' + folder + '")', ...(filters ? [filters] : [])] },
    properties,
    ...(formulas && { formulas }),
    views: [{ ...table, ...view }, ...extraViews],
  });
  for (const [name, content] of entries) files[folder + "/" + name] = content;
  probes.push({ id, folder, path, request });
}
const note = (raw) => raw === undefined ? "# No property" : "---\nvalue: " + raw + "\n---\n";
const nameSets = [
  paths, ["Z.md", "a.md", "B.md"], ["z/foo.md", "a/bar.md", "a/foo.md", "z/bar.md"],
  ["10.md", "02.md", "2.md", "1.md"], ["a/Name.md", "A2/name.md", "b/NAME.md"],
  ["a-b.md", "a_b.md", "a b.md", "ab.md"], ["a.md", "å.md", "ä.md", "z.md"],
  ["I.md", "i2.md", "H.md", "J.md"], ["d/z.md", "c/Z.md", "d/a.md", "c/A.md"],
  ["h.md", "ch.md", "i.md", "ll.md"], ["Y.md", "I.md", "J.md", "Z.md"],
  ["aa.md", "z.md", "ae.md", "AB.md"], ["É2.md", "e10.md", "ê1.md", "e2.md"],
  ["α.md", "ф.md", "가.md", "z.md"], ["a.md", "a/Name.md", "A2/name.md", "z.md"], ["a/I.md", "b/i.md", "i2.md", "I10.md"],
  ["a/Part 02.md", "a/Part 2.md", "a/Part 10.md"], ["q.MD", "Q2.md", "x1.md"],
  ["aa/z.md", "ab/a.md", "z/z.md"], ["cs.md", "cz.md", "d.md", "c.md"],
];
const viewOrders = [
  {}, { order: [] }, { order: ["file.path"], sort: [{ property: "file.path", direction: "DESC" }] },
  { order: ["file.name"], sort: [{ property: "file.name", direction: "DESC" }] },
  { order: ["note.value"], sort: [{ property: "value", direction: "ASC" }] },
  { order: ["value"], sort: [{ property: "note.value", direction: "DESC" }] },
  { order: ["file.name"], sort: [{ property: "note.value", direction: "DESC" }] },
  { order: ["file.name", "note.value"], sort: [{ property: "note.value", direction: "DESC" }, { property: "file.name", direction: "DESC" }] },
];
for (const [n, names] of nameSets.entries()) {
  for (const [v, view] of viewOrders.entries()) {
    sample("order-" + n + "-" + v, names.map((name, i) => [name, note([10, 2, 2, -1][i])]),
      { view, properties: { "note.value": {} }, request: (n + v) % 4 === 0 ? { limit: 1, page: 2 } : {} });
  }
}
const values = [undefined, "null", '""', "false", "true", "0", "1", "-2", "10.5", '"01"', '"0"', "'false'", '"alpha"', "alpha",
  "2024-01-02", "2024-02-30", "2024-01-02T23:00:00Z", '"2024-01-02"', "\n  - alpha", "\n  - alpha\n  - beta", '\n  - "[[Ready]]"'];
const literals = ["null", '""', "true", "false", "0", "1", "-2", "10.5", '"01"', '"alpha"', '"2024-01-02"', '"beta"'];
const asNote = (raw) => raw?.startsWith("\n") ? "---\nvalue:" + raw + "\n---\n" : note(raw);
for (const [n, raw] of values.entries()) {
  for (const [i, literal] of literals.entries()) {
    const op = (n + i) % 2 ? "!=" : "==";
    const prop = ["value", "note.value", "note.VALUE"][(n + i) % 3];
    const filter = prop + " " + op + " " + literal;
    sample("filter-" + n + "-" + i, [["A2.md", asNote(raw)], ["b10.md", note("77")]],
      { ...(i % 3 === 0 ? { view: { filters: filter } } : { filters: i % 3 === 1 ? filter : { not: [filter] } }),
        properties: { "note.value": {} } });
  }
  for (const [i, direction] of ["ASC", "DESC"].entries()) {
    sample("mixed-" + n + "-" + i, [["A.md", asNote(raw)], ["B.md", note("7")], ["C.md", note("null")]],
      { view: { order: ["note.value"], sort: [{ property: "note.value", direction }] }, properties: { "note.value": {} } });
  }
}
const malformedViews = [
  { type: "cards", name: "Other", filters: 'file.hasTag("x")', image: "formula.Broken" },
  { type: "custom", name: "Other", filters: "?? broken expression" },
  { type: "table", name: "Other", filters: 123 },
  { type: "table", name: "Other", filters: { and: 0 } },
  { type: "table", name: "Other", filters: { not: ["true", "false"] } },
  { type: "table", name: "Other", order: null },
  { type: "table", name: "Other", order: [123] },
  { type: "table", name: "Other", sort: [null] },
  { type: "table", name: "Other", sort: [123] },
  { type: "table", name: "Other", sort: [{ column: "note.value", direction: "ASC" }] },
  { type: "table", name: "Other", groupBy: { property: "note.value" }, groupOrder: [1] },
  { type: "table", name: "Other", groupBy: { property: "note.value", direction: "ASC" }, groupOrder: [1] },
  { type: "table", name: "Other", summaries: { "note.value": 1 } },
  { type: "table", name: "Other", summaries: { "note.value": "Average" } },
  { type: "table", name: "Other", arbitraryOption: true },
  { type: "table", name: "Rows" }, { type: 12, name: "Other" }, null,
];
for (const [n, extra] of malformedViews.entries()) {
  for (const [i, request] of [{}, { view: "Other" }, { evaluate: true }].entries()) {
    sample("views-" + n + "-" + i, [["a.md", note("2")], ["b.md", note("1")]],
      { extraViews: [extra], request, properties: { "note.value": {} } });
  }
}
for (const [i, view] of [
  { order: ["formula.Broken", "note.value"], columnSize: { "formula.Broken": 123 }, columns: 3, cardSize: 120, image: "formula.Broken", indentProperties: true, rowHeight: "medium" },
  { type: "cards", order: ["formula.Broken", "note.value"], image: "formula.Broken", imageAspectRatio: 1, imageFit: "cover" },
  { type: "list", order: ["formula.Broken", "note.value"], indentProperties: true, bullets: false },
  { sort: [{ property: "formula.Broken", direction: "ASC" }], order: ["formula.Broken"] },
  { sort: [{ property: "formula.Broken", direction: "ASC" }], order: ["note.value"] },
  { groupBy: { property: "note.value", direction: "ASC" }, groupOrder: [1] },
  { order: ["note.value"] }, { limit: 1 }, { unknownOption: "untested" },
  { groupBy: { property: "note.value", direction: "ASC" } },
  { order: ["note.value"], summaries: { "note.value": "Average" }, default: true,
    options: { example: true }, markers: [], separator: "line" },
].entries()) {
  for (const evaluate of [false, true]) {
    sample("display-" + i + "-" + evaluate, [["z.md", note("2")], ["a.md", note("1")]], {
      request: { evaluate }, view, formulas: { Broken: "?????" },
      properties: { "note.value": { displayName: "Value", kind: "note", key: "ignored", type: "ignored", valueType: "ignored" }, "formula.Broken": { displayName: "Broken" } },
    });
  }
}

export function build() { return { files, probes }; }
