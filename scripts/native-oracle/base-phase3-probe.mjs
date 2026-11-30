import { createHash } from "node:crypto";
import { baseExpressionsProbe } from "./base-expressions-probe.mjs";

const files = {
  "Ready.md": "# Ready\n",
  "Probe.md": "[[Ready]]\n",
  "Rows/Body.md": '---\nlabels: [red, blue, green]\nflag: false\n---\n[[Ready]] #Topic/Child\n',
  "Rows/Property.md": '---\nlabels: red\nrelated: "[[Ready|Label]]"\ntags: [topic]\nflag: null\n---\n',
  "Rows/None.md": '---\nlabels: []\n---\n',
  "Rows/Embed.md": '![[Ready]]\n',
  "Rows/Comment.md": '%% [[Ready]] #topic %%\n',
  "Host.md": '---\nselection: Property\n---\n![[Bases/context.base]]\n',
};
const bases = [];
function put(name, filter, formulas, host) {
  const path = "Bases/" + name + ".base";
  const columns = formulas && Object.keys(formulas).map(key => "formula." + key);
  files[path] = "filters: " + JSON.stringify(filter) + "\n" +
    (formulas ? "formulas: " + JSON.stringify(formulas) + "\n" : "") +
    "views:\n  - type: table\n    name: Rows\n" +
    (columns ? "    order: " + JSON.stringify(columns) + "\n" : "");
  bases.push({ path, view: "Rows", ...(columns && { columns }), ...(host && { host }) });
}
const folder = 'file.inFolder("Rows")';
const scoped = filter => ({ and: [folder, filter] });
put("has-link", scoped('file.hasLink("Ready.md")'));
put("has-link-short", scoped('file.hasLink("Ready")'));
put("has-link-value", scoped('file.hasLink(link("Ready#Section"))'));
put("has-tag", scoped('file.hasTag("topic", "absent")'));
put("has-tag-sigil", scoped('file.hasTag("#Topic")'));
put("has-property", scoped('file.hasProperty("flag")'));
put("has-property-case", scoped('file.hasProperty("Flag")'));
put("functions", folder, {
  list: "list(note.labels)",
  filtered: 'list(note.labels).filter(index >= 1 && value != "blue")',
  any: 'list(note.labels).containsAny("red", "blue")',
  stringAny: '"red".containsAny("bl", "ed")',
  empty: "note.flag.isEmpty()",
  listEmpty: "list(note.labels).isEmpty()",
  nullAny: 'note.missing.containsAny("red", "blue")',
  filterError: '[1, "oops", 3].filter(number(value) >= 1)',
  filterNull: '[1, null, 3].filter(value >= 2)',
  conversionError: 'link(number("oops")).asFile()',
  literal: '[3, 5, 7].filter(value >= 5 && index >= 1)',
  date: 'date("2026-02-03T16:07:09Z").format("YYYY-MM-DD [at] HH:mm:ss")',
  fileLink: 'file.asLink("Label")',
  resolved: 'link("Ready").asFile().path',
  unresolved: 'link("Absent").asFile().path',
  fileCall: 'file("Ready.md").asLink("Label")',
});
put("clock", 'file.path == "Ready.md"', {
  today: "today()",
  nowDay: 'now().format("YYYY-MM-DD")',
  after: "now() >= today()",
  equalToMidnight: "now() == today()",
  todayType: 'today().isType("date")',
});
put("context", scoped('file.name == this.selection'), { host: "this.file.path" }, "Host.md");

const anchorCases = {
  "root-merge": 'fixture: &defaults\n  filters: file.path == "Ready.md"\n<<: *defaults\n',
  "view-merge": 'fixture: &defaults\n  filters: file.path == "Ready.md"\nfilters: \'file.inFolder("Rows")\'\n',
  "direct-alias": 'fixture: &filter \'file.path == "Ready.md"\'\n',
};
for (const [name, yaml] of Object.entries(anchorCases)) {
  const path = "Bases/" + name + ".base";
  const extra = name === "view-merge" ? "    <<: *defaults\n"
    : name === "direct-alias" ? "    filters: *filter\n" : "";
  files[path] = yaml + "views:\n  - type: table\n    name: Rows\n" + extra;
  bases.push({ path, view: "Rows" });
}

// The same two native values appear in the larger mixed-type table capture.
for (const path of ["Types/B-Negative.md", "Types/E-False.md"]) files[path] = baseExpressionsProbe.files[path];
files["Bases/sort-subset.base"] = 'filters: \'file.inFolder("Types")\'\n' +
  'views:\n  - type: table\n    name: Rows\n    order: [note.value]\n' +
  '    sort: [{property: note.value, direction: ASC}]\n';
bases.push({ path: "Bases/sort-subset.base", view: "Rows", columns: ["note.value"], ordered: true });

export const basePhase3Probe = {
  corpusId: "base-phase3-v1",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases })).digest("hex"),
  files, bases, observeClock: true, readViewsOnly: true, utc: true,
};
