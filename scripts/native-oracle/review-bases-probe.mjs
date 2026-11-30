// Corpus différentiel de contre-vérification PR #264 (coffre synthétique).
import { createHash } from "node:crypto";

const files = { "Ready.md": "# Ready\n", "Probe.md": "[[Ready]]\n" };
const bases = [];
const mtimes = {};
let tick = 0;
const note = (path, yaml) => {
  files[path] = (yaml === null ? "" : "---\n" + yaml + "\n---\n") + "# Sample\n";
  mtimes[path] = 1_770_076_800 + (tick++) * 3_600;
};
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

// 1. Tri numérique ASC / DESC avec null et absent
note("N/a1.md", "n: 3"); note("N/a2.md", "n: 1"); note("N/a3.md", "other: 1");
note("N/a4.md", "n: null"); note("N/a5.md", "n: 2"); note("N/a6.md", "n: -1.5");
base("n-asc", 'file.inFolder("N")', undefined, { columns: ["note.n"], sort: [{ property: "note.n", direction: "ASC" }] });
base("n-desc", 'file.inFolder("N")', undefined, { columns: ["note.n"], sort: [{ property: "note.n", direction: "DESC" }] });

// 2. Tri de chaînes : casse, accents, numérique, vide, null
for (const [file, v] of [["s1", "apple"], ["s2", "Banana"], ["s3", "éclair"], ["s4", "Zebra"], ["s5", "item10"],
  ["s6", "item9"], ["s7", "Item9"], ["s8", '""'], ["s9", "null"], ["s10", "eclair"], ["s11", "a b"], ["s12", "a-b"], ["s13", "_x"]]) {
  note("Str/" + file + ".md", "s: " + v);
}
base("str-asc", 'file.inFolder("Str")', undefined, { columns: ["note.s"], sort: [{ property: "note.s", direction: "ASC" }] });

// 3. Booléens avec null : faux placé en dernier par le chemin
note("Bool/A-Null.md", "b: null"); note("Bool/M-True.md", "b: true"); note("Bool/Z-False.md", "b: false");
note("Bool/B-Missing.md", "x: 1");
base("bool-asc", 'file.inFolder("Bool")', undefined, { columns: ["note.b"], sort: [{ property: "note.b", direction: "ASC" }] });

// 4. Erreurs de formule triées ASC
note("Err/e1.md", 'e: "x"'); note("Err/e2.md", 'e: "5"'); note("Err/e3.md", 'e: "2"'); note("Err/e4.md", "y: 1");
base("err-asc", 'file.inFolder("Err")', undefined, { formulas: { num: "number(note.e)" }, columns: ["formula.num"],
  sort: [{ property: "formula.num", direction: "ASC" }] });

// 5. Égalités au tri : départage chemin vs nom
note("Tie/B/Aaa.md", "r: 1"); note("Tie/A/Zzz.md", "r: 1"); note("Tie/C/aab.md", "r: 1"); note("Tie/D/Aaa.md", "r: 1");
note("Tie/item10.md", "r: 1"); note("Tie/item9.md", "r: 1");
base("tie-sort", 'file.inFolder("Tie")', undefined, { columns: ["note.r"], sort: [{ property: "note.r", direction: "ASC" }] });
base("tie-sort-desc", 'file.inFolder("Tie")', undefined, { columns: ["note.r"], sort: [{ property: "note.r", direction: "DESC" }] });
base("tie-default", 'file.inFolder("Tie")', undefined, { columns: ["file.name"], ordered: true });

// 6. Dates : formats, validité, comparaison avec chaînes
for (const [file, v] of [["d1", "2026-02-03"], ["d2", "2026-02-03T10:00"], ["d3", "2026-02-03 05:00:00"],
  ["d4", '"2026-02-03"'], ["d5", "2026-02-30"], ["d6", "2026-02-03T10:00:00Z"], ["d7", "2026-2-3"],
  ["d8", "2026-02-03T10:00:00.123+05:30"], ["d9", '"not a date"']]) note("Dt/" + file + ".md", "d: " + v);
base("dates", 'file.inFolder("Dt")', undefined, {
  formulas: { isDate: 'note.d.isType("date")', isStr: 'note.d.isType("string")', asDate: "date(note.d)",
    gtStr: 'note.d > "2026-02-02"', eqDate: 'note.d == date("2026-02-03")', geDate: 'note.d >= date("2026-02-03")',
    eqStr: 'note.d == "2026-02-03"' },
  columns: ["note.d", "formula.isDate", "formula.isStr", "formula.asDate", "formula.gtStr", "formula.eqDate", "formula.geDate", "formula.eqStr"],
});
base("dates-gt-string", 'file.inFolder("Dt")', 'note.d > "2026-02-02"');
base("mtime-gt-string", 'file.inFolder("Dt")', 'file.mtime > "2026-01-01"');

// 7. Comparaisons et coercitions entre types
for (const [file, v] of [["c01", "1"], ["c02", '"1"'], ["c03", "true"], ["c04", "abc"], ["c05", '"10"'], ["c06", "9"],
  ["c07", '"1.0"'], ["c08", '" 7 "'], ["c09", "[1, 2]"], ["c10", "{a: 1}"], ["c11", "B"], ["c12", "a"], ["c13", "1.5e3"],
  ["c14", '"0x10"'], ["c16", "false"], ["c17", '""'], ["c18", "0"]]) note("Cmp/" + file + ".md", "v: " + v);
note("Cmp/c15.md", "w: 1");
base("cmp-formulas", 'file.inFolder("Cmp")', undefined, {
  formulas: {
    num: "number(note.v)", neg: "-note.v", isNum: 'note.v.isType("number")', isStr: 'note.v.isType("string")',
    isList: 'note.v.isType("list")', isObj: 'note.v.isType("object")', isBool: 'note.v.isType("boolean")',
    cont1: 'note.v.contains("1")', contB: 'note.v.contains("b")', contNum: "note.v.contains(1)", sw: 'note.v.startsWith("a")',
    orV: "false || note.v", andV: 'note.v && "x"', notV: "!note.v",
    eqS1: 'note.v == "1"', eqTrue: "note.v == true", eq1: "note.v == 1", gt9: "note.v > 9", gtS9: 'note.v > "9"',
    gtA: 'note.v > "a"', geB: 'note.v >= "B"', eqEmpty: 'note.v == ""', eqZero: "note.v == 0", gtNull: "note.v > null",
  },
  columns: ["note.v", "formula.num", "formula.neg", "formula.isNum", "formula.isStr", "formula.isList", "formula.isObj", "formula.isBool",
    "formula.cont1", "formula.contB", "formula.contNum", "formula.sw", "formula.orV", "formula.andV", "formula.notV",
    "formula.eqS1", "formula.eqTrue", "formula.eq1", "formula.gt9", "formula.gtS9", "formula.gtA", "formula.geB",
    "formula.eqEmpty", "formula.eqZero", "formula.gtNull"],
});
base("cmp-gt9", 'file.inFolder("Cmp")', "note.v > 9");
base("cmp-gtA", 'file.inFolder("Cmp")', 'note.v > "a"');
base("cmp-eqS1", 'file.inFolder("Cmp")', 'note.v == "1"');

// 8. Liens, contains sur liens, résolution
files["L/Target.md"] = "# T\n"; files["Sub/Target.md"] = "# T2\n";
note("L/l1.md", 'ref: "[[Ready#Head]]"\nrefs: ["[[Ready]]", "Ready"]\nlabels: [Red, blue]\ns: Hello World');
note("L/l2.md", 'ref: "[[ready]]"\ns: hello');
note("L/l3.md", 'ref: "[[Ready.md]]"');
note("L/l4.md", 'ref: "[[L/Target]]"');
note("L/l5.md", "ref: Ready");
note("L/l6.md", 'ref: "[[Missing Note]]"');
note("L/l7.md", 'ref: "[[Ready|Shown]]"\nrefs: ["[[Ready|X]]"]');
base("links", 'file.inFolder("L")', undefined, {
  formulas: {
    eqLink: 'note.ref == link("Ready")', eqStr: 'note.ref == "Ready"', eqRaw: 'note.ref == "[[Ready]]"',
    refContains: 'note.ref.contains("Ready")', refsStr: 'note.refs.contains("Ready")', refsLink: 'note.refs.contains(link("Ready"))',
    labelsRed: 'note.labels.contains("red")', sWorld: 'note.s.contains("world")', sWorldCap: 'note.s.contains("World")',
    linkCase: 'link("ready") == link("Ready")', linkMd: 'link("Ready.md") == link("Ready")', linkOf: "link(note.ref)",
    linkPath: 'link("L/Target")', rawRef: "note.ref", refs: "note.refs", isLink: 'note.ref.isType("link")',
  },
  columns: ["formula.eqLink", "formula.eqStr", "formula.eqRaw", "formula.refContains", "formula.refsStr", "formula.refsLink",
    "formula.labelsRed", "formula.sWorld", "formula.sWorldCap", "formula.linkCase", "formula.linkMd", "formula.linkOf",
    "formula.linkPath", "formula.rawRef", "formula.refs", "formula.isLink", "note.labels"],
});
base("link-eq-filter", 'file.inFolder("L")', 'note.ref == link("Ready")');

// 9. file.inFolder : sous-dossiers, casse, barres, NFC/NFD
note("F/x.md", "k: 1"); note("F/Sub/y.md", "k: 1"); note("Fx/z.md", "k: 1"); note("Lower/q.md", "k: 1");
note("Café/n.md", "k: 1"); note("Cafés/m.md", "k: 1"); note("Root.md", "k: 1");
base("in-folder", undefined, "note.k == 1", {
  formulas: { inF: 'file.inFolder("F")', inFslash: 'file.inFolder("F/")', inSlashF: 'file.inFolder("/F")',
    inRoot: 'file.inFolder("/")', inEmpty: 'file.inFolder("")', inFSub: 'file.inFolder("F/Sub")', inLower: 'file.inFolder("lower")',
    inCafeNFC: 'file.inFolder("Café")', inCafeNFD: 'file.inFolder("Café")', inFile: 'file.inFolder("F/x.md")',
    folder: "file.folder", name: "file.name", ext: "file.ext" },
  columns: ["formula.inF", "formula.inFslash", "formula.inSlashF", "formula.inRoot", "formula.inEmpty", "formula.inFSub",
    "formula.inLower", "formula.inCafeNFC", "formula.inCafeNFD", "formula.inFile", "formula.folder", "formula.name", "formula.ext"],
});

// 10. Court-circuit, priorité, erreurs dans les filtres
note("E/e1.md", "r: invalid"); note("E/e2.md", "r: 5"); note("E/e3.md", "q: 1");
base("errors", 'file.inFolder("E")', undefined, {
  formulas: { orShort: "true || number(note.r)", andShort: "false && number(note.r)", gt3: "number(note.r) > 3",
    notErr: "!number(note.r)", ifErr: 'if(number(note.r), "t", "f")', eqNull: "number(note.r) == null",
    orErr: 'number(note.r) || "fb"', negneg: "-(-note.r)", negTrue: "-true", prec1: "!note.r == false",
    prec2: "1 == 1 == true", prec3: "2 > 1 == true", prec4: "false || true && false", errEqErr: "number(note.r) == number(note.r)" },
  columns: ["formula.orShort", "formula.andShort", "formula.gt3", "formula.notErr", "formula.ifErr", "formula.eqNull",
    "formula.orErr", "formula.negneg", "formula.negTrue", "formula.prec1", "formula.prec2", "formula.prec3", "formula.prec4", "formula.errEqErr"],
});
base("err-not-filter", 'file.inFolder("E")', { not: ["number(note.r) > 100"] });
base("err-neq-filter", 'file.inFolder("E")', "number(note.r) != 3");
base("err-bare-filter", 'file.inFolder("E")', "number(note.r)");

// 11. Casse des clés de propriété
note("K/k1.md", "Status: done"); note("K/k2.md", "status: open");
base("key-case", 'file.inFolder("K")', undefined, {
  formulas: { lower: "note.status", upper: "note.Status", bare: "status" },
  columns: ["formula.lower", "formula.upper", "formula.bare"],
});

export const cvProbe = {
  corpusId: "cv264-probe-v1",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases, mtimes })).digest("hex"),
  files, bases, mtimes, readViewsOnly: true,
};
