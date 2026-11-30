export const prefix = "ParityJudgeFixture/";
export const typedNote = prefix + "Typed.md";
export const linksNote = prefix + "Link source.md";
export const linkTarget = prefix + "A/Judge twin.md";
export const taskNote = prefix + "Tasks.md";
export const benchDirectory = "banc-acceptation";
export const benchAnchor = benchDirectory + "/Aurore.md";
export const benchTasks = benchDirectory + "/Echeances.md";
export const realBase = { path: benchDirectory + "/Choix.base", view: "Retenus" };
export const benchMarkers = [benchAnchor, benchTasks, realBase.path];

const rows = (score, label, flag) => "---\njudge_score: " + score + "\njudge_label: " + label +
  "\njudge_flag: " + flag + "\njudge_case: parity_sample\n---\n";
export const basesCases = [
  {
    id: "score", file: "Score.base", view: "Score",
    expression: "note.judge_case == \"parity_sample\" && note.judge_score > 1",
    filter: { judge_score: { gt: 1 }, judge_case: "parity_sample" },
    expected: ["Above.md"], property: "judge_score", type: "number", operator: "gt", operand: 1,
  },
  {
    id: "label", file: "Label.base", view: "Label",
    expression: "note.judge_case == \"parity_sample\" && note.judge_label == \"kept\" && note.judge_flag == true",
    filter: { judge_label: "kept", judge_flag: true, judge_case: "parity_sample" },
    expected: ["Below.md"], property: "judge_label", type: "string", operator: "eq", operand: "kept",
  },
];
const rowFiles = { "Above.md": rows(2, '"kept"', false), "Below.md": rows(0, '"kept"', true), "Text.md": rows(1, "2", true) };
const baseText = (entry) => "filters: '" + entry.expression + "'\nviews:\n  - type: table\n    name: " + entry.view + "\n";
export const taskFile = [
  "- [ ] Early start {{operonId:: jgopen1}} {{status:: Judge.Planned}} {{dateDue:: 2026-11-30}} {{dateStarted:: 2026-11-30}} {{datetimeStart:: 2026-11-30T00:05:00}} {{repeat:: every week}} {{repeatSeriesId:: judgeweekly}} {{repeatOccurrenceDate:: 2026-11-30}}",
  "- [x] Late completion {{operonId:: jgdone1}} {{status:: Judge.Done}} {{dateDue:: 2026-11-29}} {{dateStarted:: 2026-11-29}} {{datetimeStart:: 2026-11-29T23:55:00}}",
  "- [-] Cancelled {{operonId:: jgcanc1}} {{status:: Judge.Cancelled}} {{dateDue:: 2026-12-01}}",
  "- [ ] No Operon ID",
  "- [/] Unsupported custom checkbox {{operonId:: jgslash}}",
  "",
].join("\n");
const linksFiles = {
  "Link source.md": '---\nreference: "[[Judge twin#Heading]]"\n---\n[[Judge twin]]\n[[Judge twin#Heading|Explicit label]]\n![[Judge twin#Heading]]\n[[Judge missing]]\n[[judge twin]]\n[[JUDGE TWIN#heading]]\n[[Judge twin#heading]]\n',
  "A/Judge twin.md": "# Heading\n",
  "Much longer folder/Judge twin.md": "# Heading\n",
};
const typedFile = "---\nscore: 20\nday: 2026-11-30\nlabels: [alpha, beta]\nactive: true\ntext_number: \"020\"\n---\n";
export const syntheticFiles = {
  ...Object.fromEntries(Object.entries({ ...rowFiles, ...linksFiles }).map(([path, content]) => [prefix + path, content])),
  ...Object.fromEntries(basesCases.map((entry) => [prefix + entry.file, baseText(entry)])),
  [taskNote]: taskFile,
  [typedNote]: typedFile,
};

export function syntheticBaseCase(entry) {
  return {
    property: entry.property, type: entry.type, operator: entry.operator, operand: entry.operand,
    valueShape: entry.type === "number" ? "YAML integer" : "quoted text and boolean guard",
    files: { ...rowFiles, [entry.file]: baseText(entry) }, expectedPaths: entry.expected,
    request: { base_id: entry.file, property_only: true, filter: entry.filter },
  };
}

export const syntheticLinkCase = { property: "link", type: "reference", operator: "resolve",
  valueShape: "ambiguous basename, case-folded target, heading, alias, embed and missing target", files: linksFiles };
export const syntheticReadCase = { property: "frontmatter", type: "mapping", operator: "read",
  valueShape: "integer, ISO date, list, boolean, quoted numeric text", files: { "Typed.md": typedFile } };
export const syntheticTaskCase = { property: "task", type: "record", operator: "query",
  valueShape: "inline checkbox, status, Paris wall-clock date and recurrence fields", files: { "Tasks.md": taskFile } };
