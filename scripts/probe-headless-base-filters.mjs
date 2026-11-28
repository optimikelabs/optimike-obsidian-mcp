import assert from "node:assert/strict";
import { compileHeadlessBaseSelection } from "../dist/services/headlessBaseRowFilter.js";

// Structure-only synthetic replicas. There are no notes or vault inputs.
const table = { type: "table", name: "Probe" };
const shapes = [
  { views: [table] },
  { filters: 'file.inFolder("Notes")', views: [table] },
  { filters: { and: ['file.inFolder("Notes")', 'file.ext == "md"'] }, views: [{ ...table, filters: 'file.basename != "Scratch"' }] },
  { filters: { or: ['file.path == "Notes/a.md"', 'file.path == "Notes/b.md"'] }, views: [table] },
  { views: [{ ...table, filters: { not: ['file.basename == "Archived"'] } }] },
  { filters: 'file.inFolder("Notes")', formulas: { unused: 'note.rank * 2' }, views: [table] },
  { filters: "formula.rank > 10", views: [table] },
  { filters: "note.review <= today()", views: [table] },
  { filters: 'file.hasTag("example")', views: [table] },
  { filters: 'file.linksTo(link("Example"))', views: [table] },
  { filters: "file.folder == this.file.folder", views: [table] },
  { filters: 'note.labels.contains("example")', views: [table] },
  { filters: 'note.state == "active"', views: [table] },
  { views: [{ ...table, limit: 2, sort: [{ property: "file.path", direction: "ASC" }] }] },
];

let evaluable = 0;
const unsupportedFeatures = new Set();
for (const shape of shapes) {
  try { compileHeadlessBaseSelection(JSON.stringify(shape), "Probe"); evaluable += 1; }
  catch (error) {
    assert.equal(error.details?.reasonCode, "base_row_selection_requires_desktop");
    unsupportedFeatures.add(error.details.feature);
  }
}
const result = { total: shapes.length, evaluable, unsupported: shapes.length - evaluable,
  unsupportedFeatures: [...unsupportedFeatures].sort() };
assert.deepEqual(result, { total: 14, evaluable: 6, unsupported: 8,
  unsupportedFeatures: ["contextual_reference", "date_expression", "formula_reference",
    "link_context", "list_expression", "note_property_expression", "tags", "view_limit"] });
console.log(JSON.stringify(result));
