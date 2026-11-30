// Corpus différentiel n°2 de contre-vérification PR #264.
import { createHash } from "node:crypto";

const files = { "Ready.md": "# Ready\n", "Probe.md": "[[Ready]]\n" };
const bases = [];
const mtimes = {};
let tick = 0;
const note = (path, yaml) => { files[path] = "---\n" + yaml + "\n---\n# S\n"; mtimes[path] = 1_770_076_800 + (tick++) * 3_600; };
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
// Pièces jointes non Markdown
note("Att/a.md", "k: 1");
files["Att/c.canvas"] = '{"nodes":[],"edges":[]}\n';
files["Att/data.json"] = '{"a":1}\n';
files["Att/doc.txt"] = "plain\n";
base("attachments", 'file.inFolder("Att")', undefined, { columns: ["file.name", "file.ext"] });
base("attachments-sorted", 'file.inFolder("Att")', undefined, { columns: ["file.name"], sort: [{ property: "file.name", direction: "DESC" }] });
// Booléens DESC avec null
note("Bool/A-Null.md", "b: null"); note("Bool/M-True.md", "b: true"); note("Bool/Z-False.md", "b: false"); note("Bool/B-Missing.md", "x: 1");
base("bool-desc", 'file.inFolder("Bool")', undefined, { columns: ["note.b"], sort: [{ property: "note.b", direction: "DESC" }] });
// Granularité des dates
note("Dt/t1.md", "d: 2026-02-03T23:30:00"); note("Dt/t2.md", "d: 2026-02-04T00:30:00"); note("Dt/t3.md", "d: 2026-02-03T09:00:00");
base("date-granularity", 'file.inFolder("Dt")', undefined, {
  formulas: { eqDay: 'note.d == date("2026-02-03")', eqHour: 'note.d == date("2026-02-03T10:00:00")',
    gtHour: 'note.d > date("2026-02-03T10:00:00")', neDay: 'note.d != date("2026-02-03")' },
  columns: ["note.d", "formula.eqDay", "formula.eqHour", "formula.gtHour", "formula.neDay"],
  sort: [{ property: "note.d", direction: "ASC" }],
});
// Identifiants nus réservés
note("Id/i1.md", "file: x\nformula: y\nnote: z");
base("bare-ids", 'file.inFolder("Id")', undefined, {
  formulas: { f: "file == null", fn: 'file.name == "i1"' }, columns: ["formula.f", "formula.fn"],
});
export const cvProbe = {
  corpusId: "cv264-probe-v2",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases, mtimes })).digest("hex"),
  files, bases, mtimes, readViewsOnly: true,
};
