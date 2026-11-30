import { createHash } from "node:crypto";
import { reviewCases, reviewCreates } from "./review-cases.mjs";

export const operonBundleDigest = "6cad50fbad44e56c67f21f4fc0d22f945e89d7f6465ee229d4faa0ec87a55dcc";

export const instant = "2026-03-29T03:05:06.000Z";
const start = "2026-03-29T01:30:00";
const end = "2026-03-29T04:30:00";
const from = datetimeStart => ({ datetimeStart, estimate: 7200 });
const slot = " {{dateScheduled:: 2026-03-29}} {{datetimeStart:: " + start + "}} {{datetimeEnd:: " + end + "}} {{estimate:: 7200}}";

function generatedCases(seed) {
  // Vary minute, second, duration and patch order while always hitting midnight,
  // both sides of the spring gap and the end of the day.
  return [0, 1, 2, 3, 23].map(hour => {
    const sample = createHash("sha256").update(seed + ":" + hour).digest();
    const two = value => String(value).padStart(2, "0");
    const datetimeStart = "2026-03-29T" + [hour, sample[0] % 60, sample[1] % 60].map(two).join(":");
    const estimate = 3601 + sample.readUInt16LE(2) % 14_400;
    const fields = sample[4] % 2 ? { datetimeStart, estimate } : { estimate, datetimeStart };
    return { name: "seed-" + seed + "-" + hour, fields };
  });
}

export function operonScheduleProbe(timeZone, seed) {
  const cases = seed === undefined ? [
    { name: "spring", fields: from(start) },
    { name: "fall", fields: from("2026-10-25T02:30:00") },
    { name: "midnight", fields: from("2026-03-29T00:00:00") },
    { name: "rollover", fields: from("2026-03-29T23:59:59") },
    { name: "minutes", fields: { datetimeStart: "2026-03-29T12:00" } },
    { name: "change-estimate", stored: slot, fields: { estimate: 3600 } },
    { name: "change-end", stored: slot, fields: { datetimeEnd: "2026-03-29T05:30:00" } },
    { name: "clear-estimate", stored: slot, fields: { estimate: null } },
    { name: "clear-start", stored: slot, fields: { datetimeStart: null } },
    { name: "clear-end", stored: slot, fields: { datetimeEnd: null } },
    { name: "orphan-end", stored: " {{datetimeEnd:: " + end + "}}", fields: { description: "Renamed" } },
    { name: "missing-day", stored: " {{datetimeStart:: " + start + "}}", fields: { tags: ["schedule"] } },
    { name: "wrong-day", stored: " {{dateScheduled:: 2026-03-28}} {{datetimeStart:: " + start + "}}", fields: { description: "Renamed" } },
    { name: "file-update", source: "file", fields: from(start) },
    { name: "file-clear", source: "file", stored: slot, fields: { datetimeStart: null } },
    { name: "file-complete", source: "file", stored: slot, operation: "transition", status: "Finished" },
    { name: "complete", stored: slot, operation: "transition", status: "Finished", intent: "complete" },
    { name: "cancel", stored: slot, operation: "transition", status: "Dropped", intent: "cancel" },
    { name: "reopen", stored: slot.replace(" {{datetimeStart", " {{dateCancelled:: 2026-03-29}} {{datetimeStart"),
      beforeStatus: "Dropped", beforeCheckbox: "-", operation: "transition", status: "Planned" },
    { name: "relocate", stored: slot, operation: "relocate-inline" },
    { name: "move-time", stored: slot, fields: { datetimeStart: "2026-03-30T00:00:00" } },
    { name: "repeat-complete", stored: slot + " {{repeat:: mode=schedule|freq=week|interval=1}} {{repeatSeriesId:: rstest1}} {{repeatOccurrenceDate:: 2026-03-29}}", operation: "transition", status: "Finished" },
  ] : seed === 265 ? reviewCases() : generatedCases(seed);
  const files = {
    "Move.md": "# Destination\n\n\n",
    "2026-03-29.md": "# Daily fixture\n",
    "2026-03-23.md": "# Weekly fixture\n",
    "Create.md": "# Creation fixture\n",
    "Blank.md": "# Empty slot\n\n- [ ] Blank {{operonId:: blank01}} {{status:: Project.Planned}}\n",
  };
  for (const [index, scenario] of cases.entries()) {
    const name = scenario.name;
    scenario.path = name + ".md";
    scenario.id = "task" + String(index).padStart(3, "0");
    const status = "Project." + (scenario.beforeStatus ?? (scenario.name === "spring" ? "Brainstorming" : "Planned"));
    const yamlSlot = [...(scenario.stored ?? "").matchAll(/\{\{(\w+):: ([^{}]+)\}\}/gu)]
      .map(([, key, value]) => key + ": " + value + "\n").join("");
    files[scenario.path] = scenario.source === "file"
      ? "---\noperonId: " + scenario.id + "\nstatus: " + status + "\n" + yamlSlot + "---\n\n# " + name + "\n"
      : "# " + name + "\n\n- [" + (scenario.beforeCheckbox ?? " ") + "] " + (scenario.text ?? "Fixture") + " {{operonId:: " + scenario.id + "}} {{status:: " + status + "}}" + (scenario.stored ?? "") + "\n";
  }
  for (const scenario of cases) if (scenario.crlf) files[scenario.path] = files[scenario.path].replaceAll("\n", "\r\n");
  if (seed === 265) for (const create of reviewCreates) files["Create-" + create.id + ".md"] = "# Creation fixture\n";
  const filters = [
    { id: "start-asc", conditions: [], sorts: [{ field: "datetimeStart", order: "asc" }] },
    { id: "end-desc", conditions: [], sorts: [{ field: "datetimeEnd", order: "desc" }] },
    ...[
      ["dateIs", "2026-03-29T01:30:00"], ["dateIs", "2026-03-29"],
      ["before", "2026-03-29T03:00:00"], ["after", "2026-03-29T03:00:00"],
      ["hasAnyValue"], ["hasNoValue"],
    ].map(([operator, value], index) => ({ id: "condition-" + index,
      sorts: [], conditions: [{ field: "datetimeStart", fieldType: "datetime", operator, value }] })),
  ];
  const operon = { timeZone, instant, cases, filters, ...(seed === 265 ? { creates: reviewCreates } : {}) };
  return {
    bases: [], corpusId: "operon-schedule-v1", files, operon,
    corpusDigest: createHash("sha256").update(JSON.stringify({ files, operon })).digest("hex"),
  };
}


export function operonWorkflowProbe(timeZone, seed) {
  const original = operonScheduleProbe(timeZone);
  const beforeGap = " {{dateScheduled:: 2026-03-22}} {{datetimeStart:: 2026-03-22T01:30:00}} {{datetimeEnd:: 2026-03-22T03:30:00}} {{estimate:: 7200}}";
  const weekly = index => " {{repeat:: mode=schedule|freq=week|interval=1}} {{repeatSeriesId:: rswork" + index + "}} {{repeatOccurrenceDate:: 2026-03-22}}";
  const generated = seed === undefined ? [] : generatedCases(seed).map(({ name, fields }, index) => {
    const start = fields.datetimeStart;
    const minutes = Number(start.slice(14, 16));
    const end = new Date(Date.parse(start + "Z") + fields.estimate * 1000).toISOString().slice(0, 19);
    const stored = " {{dateScheduled:: " + start.slice(0, 10) + "}} {{datetimeStart:: " + start + "}}" +
      " {{datetimeEnd:: " + end + "}} {{estimate:: " + fields.estimate + "}}";
    if (index === 1 || index === 4) {
      return { name, operation: "update", stored, fields: { dateScheduled: index === 1 ? "2026-03-28" : "2026-03-30" } };
    }
    if (index === 2) {
      return { name, operation: "update-recurrence", seriesId: "rsseed1",
        stored: stored + " {{repeat:: mode=schedule|freq=week|interval=1}} {{repeatSeriesId:: rsseed1}} {{repeatOccurrenceDate:: 2026-03-29}}",
        fields: { repeat: "mode=schedule|freq=week|interval=" + (2 + minutes % 5) } };
    }
    return { name, operation: "relocate-inline", stored };
  });
  const cases = seed === undefined ? [
    { name: "reschedule", operation: "update", fields: { dateScheduled: "2026-03-29" }, stored: beforeGap },
    { name: "clear-schedule", operation: "update", fields: { dateScheduled: null }, stored: beforeGap },
    { name: "complete-across-gap", operation: "transition", status: "Finished", seriesId: "rswork1", stored: beforeGap + weekly(1) },
    { name: "complete-registered", operation: "transition", status: "Finished", seriesId: "rswork4", stored: beforeGap + weekly(4) },
    { name: "change-repeat", operation: "update-recurrence", fields: { repeat: "mode=schedule|freq=week|interval=2" },
      seriesId: "rswork2", stored: beforeGap + weekly(2) },
    { name: "skip-repeat", operation: "skip-recurrence", seriesId: "rswork3", skips: ["2026-03-29"], stored: beforeGap + weekly(3) },
    { name: "relocation-paragraph", operation: "relocate-inline", stored: slot, destinationBody: "# Other note\n\nParagraph.\n\n## Later\n" },
    { name: "relocation-empty", operation: "relocate-inline", stored: slot, destinationBody: "" },
    { name: "relocation-no-slot", operation: "relocate-inline", stored: slot, destinationBody: "Heading\nParagraph" },
    { name: "skip-registered", operation: "skip-recurrence", seriesId: "rswork5", register: true,
      skips: ["2026-03-29"], stored: beforeGap + weekly(5) },
    { name: "complete-after-skip", operation: "transition", status: "Finished", seriesId: "rswork6", register: true,
      baselineSkips: ["2026-03-29"], stored: beforeGap + weekly(6) },
    { name: "complete-autumn", operation: "transition", status: "Finished", seriesId: "rswork7", register: true,
      instant: "2026-10-25T03:05:06.000Z", stored: (beforeGap + weekly(7)).replaceAll("2026-03-22", "2026-10-18") },
    { name: "complete-in-existing-registry", operation: "transition", status: "Finished", seriesId: "rswork8",
      emptyRegistry: true, stored: beforeGap + weekly(8) },
  ] : generated;
  const files = { "Blank.md": original.files["Blank.md"], "2026-03-29.md": original.files["2026-03-29.md"],
    "2026-03-23.md": original.files["2026-03-23.md"] };
  for (const [index, scenario] of cases.entries()) {
    scenario.path = scenario.name + ".md";
    scenario.id = "flow" + String(index).padStart(3, "0");
    files[scenario.path] = "# " + scenario.name + "\n\n- [ ] Fixture {{operonId:: " + scenario.id + "}} {{status:: Project.Planned}}" + scenario.stored + "\n";
    if (scenario.operation === "relocate-inline") {
      scenario.destination = "Destination " + index + ".md";
      files[scenario.destination] = scenario.destinationBody ?? "# Destination\n\n\n";
      scenario.destinationLine = files[scenario.destination].split("\n").findIndex(line => !line.trim());
    }
  }
  const operon = { timeZone, instant, cases, filters: [], workflows: seed === undefined };
  return { bases: [], corpusId: "operon-workflows-v1", files, operon,
    corpusDigest: createHash("sha256").update(JSON.stringify({ files, operon })).digest("hex") };
}
