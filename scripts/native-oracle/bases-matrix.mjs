import { createHash } from "node:crypto";

const samples = {
  null: "null", missing: "note.absent", error: 'number("invalid")',
  boolean: "note.flag", number: "note.rank", string: "note.text",
  date: "note.day", datetime: "note.instant", link: "note.ref",
  list: "note.items", object: "note.obj",
};
const types = Object.keys(samples);
const cases = [];
function add(feature, signature, formula) {
  cases.push({ key: "c" + cases.length, feature, signature, formula });
}
const combinations = (length, callback, prefix = []) => {
  if (prefix.length === length) return callback(prefix);
  for (const type of types) combinations(length, callback, [...prefix, type]);
};
for (const op of ["==", "!=", ">", ">=", "&&", "||"]) {
  combinations(2, ([a, b]) => add(op, [a, b], "(" + samples[a] + ") " + op + " (" + samples[b] + ")"));
}
for (const op of ["!", "-"]) {
  combinations(1, ([a]) => add(op, [a], op + "(" + samples[a] + ")"));
}
for (const [name, arity] of [["if", 2], ["if", 3], ["number", 1], ["date", 1], ["link", 1], ["link", 2]]) {
  combinations(arity, args => add(name, args, name + "(" + args.map(arg => samples[arg]).join(", ") + ")"));
}
for (const name of ["contains", "startsWith", "isType"]) {
  combinations(2, ([receiver, arg]) =>
    add(name, [receiver, arg], "(" + samples[receiver] + ")." + name + "(" + samples[arg] + ")"));
}
combinations(1, ([arg]) => add("file.inFolder", [arg], "file.inFolder(" + samples[arg] + ")"));

for (const [type, receiver] of Object.entries(samples)) {
  for (const label of ["null", "boolean", "number", "string", "date", "link", "list", "object"]) {
    add("isType", [type, "string"], "(" + receiver + ").isType(" + JSON.stringify(label) + ")");
  }
}
for (const [type, variant] of [
  ["boolean", "false"], ["number", "0"], ["string", '"0"'],
  ["date", 'date("2026-03-29")'], ["datetime", 'date("2026-10-25T02:30:00+01:00")'],
  ["link", 'link("Ready#Other")'],
]) {
  for (const op of ["==", "!=", ">", ">="]) {
    add(op, [type, type], "(" + samples[type] + ") " + op + " (" + variant + ")");
    add(op, [type, type], "(" + variant + ") " + op + " (" + samples[type] + ")");
  }
}

for (const [feature, formula] of [
  ["unicode.folder-nfc", 'file.inFolder("/Café")'],
  ["unicode.folder-nfd", 'file.inFolder("/Cafe\u0301")'],
  ["unicode.path-nfc", 'file.path == "Café/Probe.md"'],
  ["unicode.path-nfd", 'file.path == "Cafe\u0301/Probe.md"'],
  ["unicode.strings", '"Café" == "Cafe\u0301"'],
  ["date.spring-gap", 'date("2026-03-29T02:30:00")'],
  ["date.spring-before", 'date("2026-03-29T01:59:59")'],
  ["date.spring-after", 'date("2026-03-29T03:00:00")'],
  ["date.autumn-fold", 'date("2026-10-25T02:30:00")'],
  ["date.autumn-before", 'date("2026-10-25T02:30:00+02:00")'],
  ["date.autumn-after", 'date("2026-10-25T02:30:00+01:00")'],
  ["date.day-equality", 'date("2026-03-29") == date("2026-03-29T23:30:00Z")'],
]) add(feature, [], formula);

const properties = {
  "Probe": ["true", "3", "Ready", "2026-03-29", "2026-03-29T03:15:00+02:00", "Ready#Title|Alias", "[Ready, 3, true]", "{example: Ready}"],
  "Empty": ["false", "0", "", "2026-03-28", "2026-03-29T01:59:59", "Ready#Other", "[]", "{}"],
  "Numeric": ["true", "-2", "0x10", "2026-10-25", "2026-10-25T02:30:00+01:00", "Missing", "[false, 0]", "{example: 1}"],
  "Unicode": ["false", "1", "Cafe\u0301", "2026-10-25", "2026-10-25T02:30:00+02:00", "Ready", "[Café, false]", "{example: null}"],
};
const notes = Object.fromEntries(Object.entries(properties).map(([name, [flag, rank, text, day, instant, ref, items, obj]]) => [
  "Café/" + name + ".md",
  "---\nflag: " + flag + "\nrank: " + rank + "\ntext: " + JSON.stringify(text) + "\nday: " + day +
    "\ninstant: " + instant + "\nref: " + JSON.stringify("[[" + ref + "]]") + "\nitems: " + items + "\nobj: " + obj + "\n---\n",
]));
const files = { "Ready.md": "# Ready\n", "Probe.md": "[[Ready]]\n",
  ...Object.fromEntries(Object.entries(notes).map(([path, content]) => [path.normalize("NFD"), content])),
};
const bases = [];
for (let i = 0; i < cases.length; i += 56) {
  const chunk = cases.slice(i, i + 56);
  const path = "Bases/Matrix-" + i + ".base";
  const formulas = Object.fromEntries(chunk.map(({ key, formula }) => [key, formula]));
  const columns = chunk.map(({ key }) => "formula." + key);
  files[path] = "filters: 'file.inFolder(\"Café\")'\nformulas: " + JSON.stringify(formulas) +
    "\nviews:\n  - type: table\n    name: Matrix\n    order: " + JSON.stringify(columns) + "\n";
  bases.push({ path, view: "Matrix", columns });
}
export const matrixProbe = {
  corpusId: "bases-native-matrix-v2",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases })).digest("hex"),
  files, bases, cases, notes, readViewsOnly: true, utc: true,
};
