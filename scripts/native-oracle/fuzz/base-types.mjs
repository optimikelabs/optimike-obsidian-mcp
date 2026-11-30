// Each type gets boundary values. The seed varies operands, spellings and labels.
export function baseTypeCases(pick) {
  const notes = [];
  const bases = [];
  const marker = pick(["Alpha", "Beta", "Gamma"]);
  const pivot = pick([6, 9, 12]);
  const add = (path, ...properties) => notes.push({ path: path + ".md", properties, blocks: ["# Example"] });
  for (const [name, value] of [
    ["Absent", null], ["Empty", '""'], ["ExplicitNull", "null"],
    ["Number", String(pivot + 2)], ["Digits", JSON.stringify(String(pivot + 1))],
    ["BadNumber", JSON.stringify(marker)], ["Hex", '"0x10"'],
    ["Flag", "true"], ["FlagZero", "false"], ["Array", "[1, 3]"], ["Object", "{a: 1}"],
  ]) add("Value/" + name, ...(value === null ? [] : ["v: " + value]));

  add("Numeric/A-Empty"); add("Numeric/Z-Value", "n: " + pivot);
  add("String/A-Empty"); add("String/Z-Value", "s: " + marker);
  add("Error/A-Missing"); add("Error/B-Wrong", "e: " + marker); add("Error/Z-Number", "e: " + pivot);
  add("Boolean/A-False", "b: false"); add("Boolean/M-Null", "b: null"); add("Boolean/Z-True", "b: true");
  add("Date/Day", "when: 2026-02-03");
  add("Date/Time", "when: 2026-02-03T" + pick(["09", "12", "23"]) + ":30:00");
  add("Refs/A", 'ref: "[[Ready#Part|' + marker + ']]"', 'items: ["[[Ready]]", ' + pivot + ']');
  add("Refs/B", 'ref: "[[ready.md]]"');
  add("Case/Key", pick(["Status", "STATUS", "sTaTuS"]) + ": done");
  add("Folder/Caf\u00e9/Note", "chosen: true"); add("FolderNote", "chosen: true");
  add("Files/Document");
  notes.push(
    { path: "Files/Diagram.canvas", raw: '{"nodes":[],"edges":[]}\n' },
    { path: "Files/Data.json", raw: "{}\n" },
    { path: "Files/Text.txt", raw: "text\n" },
    { path: "Files/Sample.pdf", raw: "%PDF-1.4\n" },
    { path: "Files/Image.png", raw: "" },
  );

  function view(id, directory, extra = {}) {
    const { filter, formulas, fields = [], sort, not } = extra;
    const clauses = [directory ? 'file.inFolder(' + JSON.stringify(directory) + ')' : "note.chosen == true"];
    if (filter) clauses.push(filter);
    bases.push({
      path: "Bases/typed-" + id + ".base", type: "and", clauses, formulas, not, sort,
      columns: [...fields, ...Object.keys(formulas ?? {}).map(key => "formula." + key)],
    });
  }
  const asc = property => [{ property, direction: "ASC" }];
  view("number-sort", "Numeric", { fields: ["note.n"], sort: asc("note.n") });
  view("string-sort", "String", { fields: ["note.s"], sort: asc("note.s") });
  view("error-sort", "Error", { formulas: { n: "number(note.e)" }, sort: asc("formula.n") });
  view("boolean-sort", "Boolean", { fields: ["note.b"], sort: asc("note.b") });
  view("date-formulas", "Date", { formulas: { after: 'note.when > "2026-02-02"', same: 'note.when == "2026-02-03"' } });
  view("date-filter", "Date", { filter: 'note.when > "2026-02-02"' });
  view("mtime-filter", "Date", { filter: 'file.mtime > "2026-01-01"' });
  view("date-precision", "Date", { formulas: { same: 'note.when == date("2026-02-03")' } });
  view("value-formulas", "Value", {
    fields: ["note.v"], formulas: {
      number: "number(note.v)", after: 'note.v > "a"', missing: "note.v > " + pivot,
      greaterNull: "note.v > null", contains: 'note.v.contains("a")',
    },
  });
  view("value-filter", "Value", { filter: 'note.v > "a"' });
  view("link-formulas", "Refs", {
    fields: ["note.items"], formulas: { target: 'note.ref == "[[Ready]]"', cleaned: "link(note.ref)", contains: 'note.ref.contains("Ready")' },
  });
  view("link-filter", "Refs", { filter: 'note.ref == link("Ready")' });
  view("folders", "", { formulas: {
    root: 'file.inFolder("/")', path: 'file.inFolder("/Folder")',
    unicode: 'file.inFolder("Folder/Cafe\u0301")', folder: "file.folder",
  } });
  view("errors", "Error", { formulas: { fallback: 'number(note.e) || true', branch: 'if(number(note.e), "yes", "no")' } });
  view("not-error", "Error", { not: "number(note.e) > " + (pivot + 1) });
  view("key", "Case", { fields: ["note.status"], filter: 'status == "done"' });
  view("attachments", "Files", { fields: ["file.name", "file.ext"], sort: asc("file.name") });
  return { notes, bases };
}
