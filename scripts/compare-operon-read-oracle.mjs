// Optional local comparison. The independently built Operon oracle stays external.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareSavedFilterIdentity, compileSavedFilter } from "../dist/services/operon/filesystemFilters.js";
import { filesystemTaskForRead, parseOperonMarkdown, projectFilesystemTask, projectFilesystemConfiguration } from "../dist/services/operon/filesystemFormat.js";

const fixtureUrl = new URL("./native-oracle/fixtures/operon-read-markdown.json", import.meta.url);
const filtersUrl = new URL("./native-oracle/fixtures/operon-read-relative-filters.json", import.meta.url);
const existing = JSON.parse(await readFile(new URL("./native-oracle/fixtures/operon-read-filters.json", import.meta.url), "utf8"));
const configuration = projectFilesystemConfiguration(existing);
const backtick = String.fromCharCode(96);
const code = text => backtick + text + backtick;
const id = "{{operonId:: task001}}";
const task = text => "- [ ] " + text + " " + id;

const linkAndFieldEdges = [
  "[text  #tag](two words)",
  "[[nested [[inside #tag]] after  #tag]]",
  "[outer [inner #tag] after](test)",
  "[link " + backtick + "] #code" + backtick + " tag #tag](target)",
  "[ignored #tag](target((deep)))",
  "[img #tag](target (some title))",
  "[img #tag](<target> \"some #title\")",
  "[img #tag](<target with spaces>)",
  "<#hash@example.org>",
  "ab://part#keep xx",
  "Ref #foohttps://example.org/a#frag",
  "abcd\\  #tag",
  "[[wiki {{priority:: A}} #tag]]",
  "[inline {{priority:: A}} #tag](target #tail)",
  "{{note:: [[have }} here]]}}",
  "{{note:: [[nested [[wiki }} text]] title]]}}",
  "{{note:: a]]}}",
  "{{priority::}} {{priority::B}}",
  "{{operonId:: first}} {{operonId:: second}}",
  backtick + "one #before " + backtick + backtick + "two #inner " + backtick + backtick + " end",
  "{{invalid}} #outside",
  "  {{status:: \tCN.Planned}} {{dateDue:: }}",
];

function* cases() {
  yield* [
    task("Voir https://example.org/page#fragment"),
    task(code("{{priority:: A}}")),
    "- [ ] " + code("texte {{operonId:: task001}} #tag"),
    task("{{dateDue:: 2026-03-29 }} {{status::  CN.Planifié}}"),
    "---\noperonId: task001\n...\n",
    "---\noperonId: task001\n--- \n",
    "\ufeff---\noperonId: task001\n---\n",
    task("{{tags:: alpha, beta}}"),
  ];
  yield* linkAndFieldEdges.map(task);
  const prose = ["Un  texte #projet/été #42", code("a  #code"), "https://example.org/a#frag", "<https://example.org/a#frag>",
    "[[Note#titre|un  alias]]", "[libellé  #tag](https://example.org/a#frag)", "%% #truc %%", "<!-- #truc -->", "\\#escape #tag",
    code("before {{priority:: A}} after #tag"), "https://example.org/a{{status:: CN.Planifié}}#frag", "a#b@example.org",
    "www.example.org/x#frag", "9:00-10:00 Rendez-vous #équipe", "9:00 - 10:00 Rendez-vous #équipe"];
  const fields = ["tags:: alpha, beta; gamma", "assignees:: Jean, Paul; Sam", "contexts:: @ici; @là",
    "dateDue:: 2026-03-29 ", "status::  CN.Planifié", "priority::\tA",
    "datetimeStart:: 2026-03-29T02:30:00", "datetimeEnd:: 2026-10-25T02:45:00", "note:: a; b, c"];
  const containers = [value => "[" + value + "]", value => "(" + value + ")", value => "{{" + value + "}}"];
  const checkboxes = [" ", "x", "X", "-", "/"];
  const ids = ["task001", "longtaskidentifier123", "a", " task001 ", "TASK001"];
  for (const [i, text] of prose.entries()) for (const [j, field] of fields.entries()) {
    for (const [k, delimit] of containers.entries()) for (const [l, checkbox] of checkboxes.entries()) {
      for (const [m, indent] of ["", "    ", "\t"].entries()) {
        const identifier = "{{operonId:: " + ids[(i + 2 * j + k + l + m) % ids.length] + "}}";
        const token = (i + j + k + m) % 4 === 0 ? code(identifier) : identifier;
        const eol = (i + j + k + l + m) % 2 ? "\r\n" : "\n";
        yield (i + j + l) % 7 === 0 ? "\ufeff" + indent + "- [" + checkbox + "] " + text + " " + delimit(field) + " " + token + eol
          : indent + "- [" + checkbox + "] " + text + " " + delimit(field) + " " + token + eol;
      }
    }
  }
  for (const bom of ["", "\ufeff"]) for (const end of ["---", "...", "--- ", ""]) {
    for (const eol of ["\n", "\r\n", "\r"]) for (const id of ids.slice(0, 3)) {
      for (const tags of ['"alpha, beta; gamma"', "[alpha, beta]", '["#alpha", alpha]']) {
        for (const body of ["", task("body #tag"), "~~~" + eol + task("fenced") + eol + "~~~"]) {
          yield bom + ["---", "operonId: " + id, "tags: " + tags, "dateDue: '2026-03-29'",
            end, body].join(eol);
        }
      }
    }
  }
}

function* reviewEdges() {
  const edges = [
    "#e\u0301te\u0301 #1\uFE0F\u20E3",
    "<ab:#tag\\>>",
    "\\" + backtick + code("a  #tag") + " b",
    "\\![img #tag](url)",
  ];
  const inlineFields = [
    "{{dateCreated:: 2026-03-01}}",
    "{{taskColor:: #ff0000}} {{taskIcon::  Lucide-star }}",
    "{{pinned:: true}}",
    "{{taskGallery:: [[a.png]]; [Label](doc.pdf)}}",
  ];
  for (const edge of edges) for (const field of inlineFields) yield task(edge + " " + field);
  for (const scalarFields of [
    'taskColor: "#ff0000"\ntaskIcon: " Lucide-star "\ndatetimeCreated: 2026-03-01',
    "status: [CN.Planifié]\nblockedBy: 42\ndatetimeCreated: [2026-03-01, '']",
    "note: [a, '', false]\nrelated: 'a\\;b; c'\ndateCreated: 2026-04-04",
  ]) for (const id of ["task001", "[task001]"]) {
    yield ["---", "operonId: " + id, "tags: [sample, sample]", scalarFields, "---"].join("\n");
  }
}

const listFields = new Set(["assignees", "contexts", "blockedBy", "related", "taskGallery"]);
function comparable(rows) {
  return rows.map(({ id, line, description, checkbox, tags, fields }) => ({
    id, line, description, checkbox, tags: [...tags].sort(),
    fields: Object.fromEntries(Object.entries(fields)
      .filter(([key]) => !["operonId", "description", "tags", "datetimeModified"].includes(key))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, listFields.has(key) && typeof value === "string"
        ? value.split(";").map(item => item.trim()).filter(Boolean) : value])),
  })).sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || a.id.localeCompare(b.id));
}

const path = "Sample.md";
function project(content) {
  const decoded = parseOperonMarkdown(content, path, configuration);
  return {
    refused: decoded.invalidFrontmatter || decoded.unsupportedTaskSyntax,
    tasks: comparable(decoded.tasks.map(raw => {
      const t = projectFilesystemTask(raw, path, { mtime: 0 }, configuration, "Europe/Paris");
      return { id: t.operonId, line: t.line, description: t.description, checkbox: t.checkbox, tags: t.tags,
        fields: { ...t.fields, ...(raw.fields.priority === undefined ? {} : { priority: raw.fields.priority }) } };
    })),
  };
}

const filterPath = "Calendar.md";
const filterContent = [
  ["x", "2026-03-31", "A"],
  ["-", "2026-03-31", "B"],
  [" ", "2026-03-31", "B"],
  [" ", "2026-03-24", "A"],
  [" ", "2026-03-23", "A"],
  [" ", "2026-03-25", "A"],
  [" ", "2026-03-29", "B"],
  [" ", "2026-04-06", "A"],
  [" ", "2026-04-07", "A"],
  [" ", "2026-02-28", "A"],
  [" ", "2026-05-01", "A"],
].map(([box, day, priority], index) =>
  "- [" + box + "] Calendar " + index + " {{operonId:: day" + String(index).padStart(4, "0") + "}} " +
  "{{dateScheduled:: " + day + "}} {{priority:: " + priority + "}}").join("\n");
const instants = ["2026-03-30T22:30:00Z", "2026-03-28T23:30:00Z", "2026-10-24T22:30:00Z"];
const timeZone = "Europe/Paris";
const scheduled = (operator, value) => ({ field: "dateScheduled", fieldType: "date", operator, ...(value === undefined ? {} : { value }) });
const byCheckbox = { field: "checkbox", order: "asc" };
const byPriority = { field: "priority", order: "asc" };
const definition = (conditions, sorts = [], presentation = {}) => ({ rootGroup: { logic: "all", children: conditions }, sorts, ...presentation });
const filterCases = [
  definition([scheduled("isToday"), { field: "status", fieldType: "text", operator: "notContains", value: "log" }],
    [byCheckbox, byPriority], { groupBy: "dateScheduled", groupOrder: "desc" }),
  definition([{ field: "checkbox", fieldType: "checkbox", operator: "isOpen" }, scheduled("underDaysAgo", "7")],
    [byPriority], { groupBy: "happensOn", groupOrder: "desc" }),
  definition([], [{ ...byCheckbox, order: "desc" }], { groupBy: "status", subgroupBy: "priority" }),
  ...["thisWeek", "lastWeek", "nextWeek", "thisMonth", "lastMonth", "nextMonth"].map(op => definition([scheduled(op)])),
  ...["exactlyDaysAgo", "exactlyDaysAway", "underDaysAgo", "underDaysAway", "overDaysAgo", "overDaysAway"]
    .map(op => definition([scheduled(op, "7")])),
];
// operon_query_saved_filter evaluates conditions on the tasks as operon_query_tasks returns them.
const filterTasks = parseOperonMarkdown(filterContent, filterPath, configuration).tasks.map(raw =>
  filesystemTaskForRead(projectFilesystemTask(raw, filterPath, { mtime: 0 }, configuration, timeZone)));
function localFilterIds(filter, instant) {
  const { predicate, compare } = compileSavedFilter(filter, null, configuration, new Date(instant), timeZone);
  return filterTasks.filter(predicate).sort((a, b) => compare(a, b) || compareSavedFilterIdentity(a, b)).map(t => t.operonId);
}

export async function assertOracleReadFixtures() {
  const fixture = JSON.parse(await readFile(fixtureUrl, "utf8"));
  for (const [i, { content, tasks, refused = false }] of fixture.entries()) {
    assert.deepEqual(project(content), { refused, tasks: refused ? [] : tasks }, "Markdown oracle fixture " + (i + 1));
  }
  const filters = JSON.parse(await readFile(filtersUrl, "utf8"));
  for (const { filter, instant, ids } of filters) {
    assert.deepEqual(localFilterIds(filter, instant), ids, JSON.stringify({ filter, instant }));
  }
  console.log(fixture.length + " Markdown fixtures and " + filters.length + " relative/grouped filter fixtures match the oracle");
}

async function compareOracle(oraclePath, option) {
  const { scanNative, evaluateNative } = await import(pathToFileURL(resolve(oraclePath)));
  let total = 0, refused = 0, divergences = 0;
  const samples = [];
  const originalCases = new Set(cases());
  const edgeCases = new Set(reviewEdges());
  for (const content of [...originalCases, ...edgeCases]) {
    const expected = comparable(scanNative([{ path, content, mtime: 0, ctime: 0 }], existing.pipelines).map(t => ({
      id: t.operonId, line: t.primary.format === "yaml" ? null : t.primary.lineNumber + 1, description: t.description,
      checkbox: t.checkbox, tags: t.tags, fields: t.fieldValues,
    })));
    const actual = project(content);
    total++;
    if (actual.refused) refused++;
    else if (JSON.stringify(actual.tasks) !== JSON.stringify(expected)) {
      divergences++;
      if (divergences <= Number(process.env.OPERON_DIFF_SAMPLES ?? 12)) console.log(JSON.stringify({ content, expected, actual: actual.tasks }));
    }
    if (total <= 8 + linkAndFieldEdges.length || total % 113 === 0 || total > originalCases.size) {
      samples.push({ content, tasks: expected, ...(actual.refused ? { refused: true } : {}) });
    }
  }
  console.log(JSON.stringify({ total, originalCases: originalCases.size, edgeCases: edgeCases.size, exact: total - refused - divergences, refused, divergences }));
  assert.ok(total >= 5000);
  if (!divergences && option === "--write-fixture") await writeFile(fixtureUrl, JSON.stringify(samples, null, 2) + "\n");
  if (divergences) process.exitCode = 1;
  const filters = [];
  const originalDate = globalThis.Date;
  const nativeTasks = scanNative([{ path: filterPath, content: filterContent, mtime: 0, ctime: 0 }], existing.pipelines);
  try {
    assert.equal(process.env.TZ, timeZone, "Set TZ=Europe/Paris to evaluate the local dates in the oracle");
    for (const instant of instants) {
      globalThis.Date = class extends originalDate {
        constructor(...args) { super(...(args.length ? args : [instant])); }
        static now() { return originalDate.parse(instant); }
      };
      for (const filter of filterCases) {
        const ids = evaluateNative(filter, nativeTasks, existing.priorities, existing.pipelines);
        assert.deepEqual(localFilterIds(filter, instant), ids, JSON.stringify({ filter, instant }));
        filters.push({ filter, instant, ids });
      }
    }
  } finally {
    globalThis.Date = originalDate;
  }
  if (!divergences && option === "--write-fixture") await writeFile(filtersUrl, JSON.stringify(filters, null, 2) + "\n");
  console.log(filters.length + " relative/grouped filters match the oracle");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [oraclePath, option] = process.argv.slice(2);
  if (oraclePath) await compareOracle(oraclePath, option);
  else await assertOracleReadFixtures();
}
