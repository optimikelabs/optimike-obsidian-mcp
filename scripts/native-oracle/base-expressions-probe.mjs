import { createHash } from "node:crypto";

const files = { "Ready.md": "# Ready\n", "Probe.md": "[[Ready]]\n" };
const bases = [];
const mtimes = {};
const records = [
  ["Group/Alpha.md", 'value: 0\nrank: 4\nkind: article\nlabels: [red, blue]\nrefs: ["[[Ready|Label]]"]\nref: "[[Ready]]"\nwhen: 2026-02-03'],
  ["Group/Beta.md", 'value: false\nrank: 4\nkind: article\nlabels: [blue]\nrefs: ["Ready"]\nref: "[[Ready|Alias]]"\nwhen: 2026-02-02'],
  ["Group/Gamma.md", 'value: ""\nrank: "7"\nkind: video\nlabels: reddish\nwhen: 2026-02-01'],
  ["Group/Inside/Delta.md", 'value: null\nrank: 2\nkind: video\nlabels: [red]\nwhen: 2026-02-04'],
  ["Group/Epsilon.md", 'rank: invalid\nkind: post'],
  ["Groupie/Zeta.md", 'value: 1\nrank: 9\nkind: article\nlabels: [red]\nwhen: 2026-02-05'],
];
for (const [index, [path, yaml]] of records.entries()) {
  files[path] = "---\n" + yaml + "\n---\n# Sample\n";
  mtimes[path] = 1_770_076_800 + index * 3_600;
}

function base(name, filters, viewFilters, options = {}) {
  const path = "Bases/" + name + ".base";
  const { formulas, sort, columns, ordered = Boolean(sort) } = options;
  const property = (key, value) => value === undefined ? "" : key + ": " + JSON.stringify(value) + "\n";
  files[path] = property("filters", filters) + property("formulas", formulas) +
    "views:\n  - type: table\n    name: Rows\n" +
    (property("filters", viewFilters) + property("sort", sort) + property("order", columns))
      .split(/(?<=\n)/u).filter(Boolean).map((line) => "    " + line).join("");
  bases.push({ path, view: "Rows", ...(columns && { columns }), ...(ordered && { ordered: true }) });
}

files["Group/Eta.md"] = "---\nvalue: true\nrank: 4\nkind: post\nwhen: 2026-02-05T03:00:00+02:00\n---\n# Sample\n";
mtimes["Group/Eta.md"] = 1_770_073_200;
files["Group/Theta.md"] = "---\nkind: post\n---\n# Sample\n";
mtimes["Group/Theta.md"] = 1_770_069_600;
for (const [name, yaml] of [
  ["A-Null", "value: null"], ["B-Negative", "value: -2"], ["C-True", "value: true"],
  ["D-Zero", "value: 0"], ["E-False", "value: false"], ["F-Empty", 'value: ""'],
  ["G-Positive", "value: 3"], ["H-Text", "value: sample"], ["I-StringNumber", 'value: "10"'],
  ["J-Missing", "kind: article"], ["K-StringTwo", 'value: "2"'],
]) files["Types/" + name + ".md"] = "---\n" + yaml + "\n---\n# Type\n";
base("sort-types", 'file.inFolder("Types")', undefined, {
  columns: ["note.value"],
  sort: [{ property: "note.value", direction: "ASC" }],
});
base("null-comparison", 'file.inFolder("Types")', "note.value >= null");
const inGroup = 'file.inFolder("Group")';
base("combined", { and: [inGroup, 'file.ext == "md"'] },
  { or: ['note.kind == "article"', 'file.folder == "Group/Inside"'] });
base("typed-zero", inGroup, "note.value == 0", { columns: ["note.value"] });
base("typed-false", inGroup, "note.value == false");
base("typed-empty", inGroup, 'note.value == ""');
base("typed-null", inGroup, "note.value == null", { columns: ["note.value"] });
base("typed-distinct", inGroup, 'value != null && value != "" && value != 0 && value != false');
base("truth", inGroup, "!note.value");
base("comparison", inGroup, "(rank > 2 && rank >= 4) || rank == 2");
base("contains", inGroup, 'note.labels.contains("red")');
base("starts-with", inGroup, 'file.name.startsWith("Al") || file.path.startsWith("Group/Inside/")');
base("default-order", inGroup, undefined, { columns: ["file.name"], ordered: true });
base("link-value", inGroup, 'note.ref == link("Ready")');
base("link-list", inGroup, 'note.refs.contains(link("Ready"))');
base("link-named", inGroup, 'note.ref == link("Ready", "Visible")');
base("mtime", inGroup, 'file.mtime >= date("2026-02-03T00:00:00Z")', { columns: ["file.mtime"] });
base("formulas", inGroup, undefined, {
  formulas: {
    score: 'if(note.rank.isType("number"), -note.rank, number(note.rank))',
    copy: "formula.score",
    optional: 'if(note.value, "yes")',
    dateValue: "date(note.when)",
    truth: 'if(note.value, "yes", "no")',
    empty: 'if(note.rank.isType("string"), note.rank, null)',
    directDate: "note.when",
    negate: "-note.rank",
    asNumber: "number(note.value)",
    booleanOr: 'false || note.value',
    booleanAnd: 'true && note.value',
    notNull: '!note.value',
    link: 'link("Ready", "Visible")',
    rawRef: "note.ref",
    dateType: 'note.when.isType("date")',
    linkType: 'note.ref.isType("link")',
    stringType: 'note.ref.isType("string")',
  },
  columns: ["formula.score", "formula.copy", "formula.dateValue", "formula.truth", "formula.empty",
    "formula.optional", "formula.directDate", "formula.negate", "formula.asNumber", "formula.booleanOr", "formula.booleanAnd", "formula.notNull", "formula.link", "formula.rawRef", "formula.dateType", "formula.linkType", "formula.stringType"],
});
base("sort-mixed", inGroup, undefined, {
  columns: ["note.value"],
  sort: [{ property: "note.value", direction: "ASC" }],
});
base("sort-booleans", inGroup, "value == null || value.isType(\"boolean\")", {
  columns: ["note.value"],
  sort: [{ property: "note.value", direction: "ASC" }],
});
base("sort-strings", inGroup, "rank == null || rank.isType(\"string\")", {
  columns: ["note.rank"],
  sort: [{ property: "note.rank", direction: "DESC" }],
});
base("sort-dates", inGroup, undefined, {
  columns: ["note.when"],
  sort: [{ property: "note.when", direction: "DESC" }],
});
base("multi-sort", inGroup, undefined, {
  formulas: { score: "number(note.rank)" },
  columns: ["formula.score", "note.kind"],
  sort: [{ property: "formula.score", direction: "DESC" }, { property: "note.kind", direction: "ASC" }],
});

export const baseExpressionsProbe = {
  corpusId: "base-expressions-v1",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases, mtimes })).digest("hex"),
  files, bases, mtimes, readViewsOnly: true,
};
