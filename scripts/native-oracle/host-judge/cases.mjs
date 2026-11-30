import { isDeepStrictEqual } from "node:util";
import { basesCases, linksNote, linkTarget, prefix, realBase, syntheticBaseCase, syntheticFiles,
  syntheticLinkCase, syntheticReadCase, syntheticTaskCase, taskNote, typedNote } from "./fixtures.mjs";
import { expectedRefusals, refusalActive } from "./verdict.mjs";

const anchor = "banc-acceptation/Aurore.md";
const vaultTasks = "banc-acceptation/Echeances.md";
const midnight = "2026-11-30";
const sorted = (values) => [...values].sort();
const relative = (path) => path.replace(/^\/+/u, "");
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const empty = (value) => Object.keys(value).length === 0;
const requireShape = (condition) => { if (!condition) throw new Error("invalid-reply"); };

export function makeSample(files, offset) {
  if (![anchor, vaultTasks, realBase.path].every((path) => Object.hasOwn(files, path))) {
    throw new Error("missing-test-vault-markers");
  }
  if (Object.keys(files).some((path) => path.startsWith(prefix))) throw new Error("reserved-fixture-path");
  const notes = sorted(Object.keys(files).filter((path) => /\.md$/iu.test(path) && path !== anchor));
  const selected = [anchor, ...Array.from({ length: Math.min(notes.length, 3) }, (_, i) => notes[(offset + i) % notes.length])];
  const bases = [
    { ...realBase, id: "vault" },
    ...basesCases.map((entry) => ({ id: entry.id, path: prefix + entry.file, view: entry.view, entry })),
  ];
  const requests = [];
  const add = (id, tool, args) => requests.push({ id, tool, args });
  const read = (id, filePath) => add(id, "obsidian_read_note", { filePath, format: "json", includeStat: false });
  const links = (id, filePath) => add(id, "obsidian_note_links", { filePath, limit: 1000, requireComplete: true });
  for (const [index, path] of selected.entries()) {
    read("read-" + index, path);
    links("links-" + index, path);
  }
  read("read-typed", typedNote);
  links("links-fixed", linksNote);
  links("links-target", linkTarget);
  for (const { id, path, view, entry } of bases) {
    add("view-" + id, "bases_query", { base_id: path, view, limit: 500 });
    if (entry) add("scan-" + id, "bases_query", { base_id: path, property_only: true, filter: entry.filter, limit: 500 });
  }
  const tasks = (id, path, options = {}) => add(id, "operon_query_tasks", {
    pathIncludes: [path], sources: ["inline"], forceRefresh: true, limit: 500, ...options,
  });
  tasks("operon-vault", vaultTasks);
  tasks("operon-fixed", taskNote, { includeProperties: true });
  tasks("operon-midnight", taskNote, { dates: [{ field: "due", on: midnight }] });
  return { selected, requests, bases, files: { ...files, ...syntheticFiles } };
}

function linkReference(kind, link, original, label, property) {
  return JSON.stringify([kind, link, original, original.includes("|") ? label ?? null : null, property ?? null]);
}

function countLinks(result) {
  const resolved = new Map();
  for (const link of result.outgoing) {
    if (link.resolution.status !== "resolved") continue;
    const path = relative(link.resolution.targetPath);
    resolved.set(path, (resolved.get(path) ?? 0) + 1);
  }
  return {
    references: sorted(result.outgoing.map((link) => linkReference(
      link.kind, link.linkText, link.original, link.displayText, link.frontmatterKey))),
    resolved: Object.fromEntries(resolved),
    unresolved: Object.fromEntries(result.unresolved.map(({ linkText, count }) => [linkText, count])),
    backlinks: Object.fromEntries(result.backlinks.map(({ sourcePath, count }) => [relative(sourcePath), count])),
  };
}

function nativeLinks(notes, path) {
  const note = notes[path];
  const references = [
    ...note.links.map((link) => [link, "link"]),
    ...note.embeds.map((link) => [link, "embed"]),
    ...note.frontmatterLinks.map((link) => [link, "frontmatter"]),
  ].map(([link, kind]) => linkReference(kind, link.link, link.original, link.displayText, link.key));
  return {
    references: sorted(references), resolved: note.resolved, unresolved: note.unresolved,
    backlinks: Object.fromEntries(Object.entries(notes).flatMap(([source, item]) =>
      item.resolved[path] === undefined ? [] : [[source, item.resolved[path]]])),
  };
}

function valueShape(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:$|[T ])/u.test(value)) {
    return { type: "string", valueShape: value.length === 10 ? "ISO date" : "ISO datetime" };
  }
  if (Array.isArray(value)) return { type: "array", valueShape: "list" };
  if (value === null) return { type: "null" };
  if (typeof value === "number") return { type: "number", valueShape: Number.isInteger(value) ? "integer" : "decimal" };
  return { type: typeof value };
}

function frontmatterCase(expected, actual) {
  const key = [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
    .find((name) => !isDeepStrictEqual(expected[name], actual[name]));
  return { property: "sample", operator: "read", native: valueShape(expected[key]),
    headless: valueShape(actual[key]), reproduced: false };
}

const checkedReasons = new Set([
  "base_query_requires_obsidian", "base_row_selection_requires_desktop", "snapshot-view-not-first-table",
  "view-registration-unavailable", "base-file-not-in-vault",
  "view-did-not-settle", "desktop-view-error", "view-emitted-no-data", "base-open-failed",
  "path_normalization_collision", "operon_filesystem_configuration_invalid", "operon-snapshot-partial",
  "SERVICE_UNAVAILABLE", "VALIDATION_ERROR", "NOT_FOUND", "CONFLICT", "INTERNAL_ERROR",
  "transport-error", "invalid-reply", "native-frontmatter-missing", "native-note-missing",
  "native-link-control-empty", "native-view-missing", "native-base-control-unexpected", "native-task-control-missing",
]);
const safeReason = (reason) => checkedReasons.has(reason) ? reason : "unclassified";
const taskSort = (tasks) => [...tasks].sort((a, b) => a.id.localeCompare(b.id));
// Compare only the markers recognized by the persisted Operon reader.
const checkbox = { " ": "open", x: "done", X: "done", "-": "cancelled" };

function nativeTasks(note, text) {
  const lines = text.split(/\r?\n/u);
  return taskSort(note.tasks.flatMap(({ task, line }) => {
    const fields = new Map(Array.from(lines[line].matchAll(/\{\{\s*([A-Za-z]+)::\s*([^}]+?)\s*\}\}/gu),
      ([, name, value]) => [name, value]));
    const id = fields.get("operonId");
    const marker = checkbox[task];
    if (!id || !/^[a-z0-9]{7}$/u.test(id) || !marker) return [];
    const field = (name) => fields.get(name) ?? null;
    return [{ id, checkbox: marker, status: field("status"), due: field("dateDue"), started: field("dateStarted"),
      datetimeStart: field("datetimeStart"), recurrence: { repeating: Boolean(field("repeat")),
        seriesId: field("repeatSeriesId"), occurrenceDate: field("repeatOccurrenceDate") } }];
  }));
}

function mcpTasks(result) {
  requireShape(Array.isArray(result.tasks) && !result.hasMore);
  return taskSort(result.tasks.map(({ operonId, checkbox, status, dates, recurrence }) => {
    requireShape(typeof operonId === "string" && record(dates) && record(recurrence));
    return { id: operonId, checkbox, status, due: dates.due, started: dates.started,
      datetimeStart: dates.datetimeStart, recurrence };
  }));
}

function basePaths(result) {
  requireShape(Array.isArray(result.rows) && Number.isInteger(result.total) &&
    result.total === result.rows.length && result.rows.every(({ file }) => typeof file?.path === "string"));
  return sorted(result.rows.map((row) => relative(row.file.path)));
}

export function compareSample(sample, native, mcp, utcDate = new Date().toISOString().slice(0, 10)) {
  const checks = [];
  const refuse = (id, reason, view) => checks.push({
    id, status: "refusal", side: "native", reason: safeReason(reason),
    ...(view?.attempts === 2 && { attempts: 2, firstReason: safeReason(view.firstReason) }),
  });
  const diverge = (id, reason, fixture) => checks.push({
    id, status: "divergence", ...(reason && { reason }), ...(fixture && { fixture }),
  });
  const compare = (id, expected, actual, fixture) => {
    if (isDeepStrictEqual(expected, actual)) checks.push({ id, status: empty(expected) ? "empty" : "match" });
    else diverge(id, undefined, fixture?.(expected, actual));
  };
  function observe(id, process, fixture) {
    if (!Object.hasOwn(mcp, id)) return diverge(id, "missing-mcp-result", fixture);
    const response = mcp[id];
    if (response?.refused !== undefined) {
      const expected = Object.hasOwn(expectedRefusals, id) ? expectedRefusals[id] : undefined;
      if (expected?.code === response.refused && expected.mcpCode === response.code) {
        if (refusalActive(expected, utcDate)) {
          checks.push({ id, status: "expected-refusal", reason: expected.code, mcpCode: expected.mcpCode,
            since: expected.since, expiresOn: expected.expiresOn, rationale: expected.rationale });
        } else {
          diverge(id, utcDate >= expected.expiresOn ? "expected-refusal-expired" : "expected-refusal-not-yet-active", fixture);
        }
      } else {
        const reason = response.code && response.code !== "SERVICE_UNAVAILABLE" ? response.code : response.refused;
        diverge(id, safeReason(reason), fixture);
      }
      return;
    }
    if (response?.error !== undefined) return diverge(id, safeReason(response.error), fixture);
    try {
      requireShape(record(response?.data));
      process(response.data);
    } catch {
      diverge(id, "invalid-reply", fixture);
    }
  }

  function read(id, path, fixed = false) {
    const expected = native.notes[path]?.frontmatter;
    if (!record(expected) || (fixed && empty(expected))) return refuse(id, "native-frontmatter-missing");
    const fixture = fixed ? syntheticReadCase : undefined;
    observe(id, (response) => {
      requireShape(record(response.content) && record(response.content.frontmatter));
      compare(id, expected, response.content.frontmatter, fixed ? () => fixture : frontmatterCase);
    }, fixture);
  }

  function links(id, path, required = []) {
    const note = native.notes[path];
    if (!note) return refuse(id, "native-note-missing");
    const expected = nativeLinks(native.notes, path);
    if (required.some((key) => empty(expected[key]))) return refuse(id, "native-link-control-empty");
    const fixture = required.length ? syntheticLinkCase : undefined;
    observe(id, (response) => {
      const actual = countLinks(response);
      for (const key of Object.keys(expected)) compare(id + "-" + key, expected[key], actual[key], () => fixture);
    }, fixture);
  }

  for (const [index, path] of sample.selected.entries()) {
    read("read-" + index, path);
    links("links-" + index, path);
  }
  read("read-typed", typedNote, true);
  links("links-fixed", linksNote, ["references", "resolved", "unresolved"]);
  links("links-target", linkTarget, ["backlinks"]);

  for (const { id: name, path, view, entry } of sample.bases) {
    const id = "view-" + name;
    const scan = "scan-" + name;
    const expected = native.bases.find((item) => item.path === path && item.view === view);
    if (expected?.status !== "observed" || !Array.isArray(expected.paths)) {
      refuse(id, expected?.reason ?? "native-view-missing", expected);
      if (entry) refuse(scan, expected?.reason ?? "native-view-missing", expected);
      continue;
    }
    const fixture = entry && syntheticBaseCase(entry);
    observe(id, (response) => compare(id, expected.paths, basePaths(response),
      fixture && (() => ({ ...fixture, request: { base_id: entry.file, view } }))));
    if (!entry) continue;
    const nativeRows = expected.paths.map((row) => row.slice(prefix.length));
    if (!isDeepStrictEqual(nativeRows, entry.expected)) {
      refuse(scan, "native-base-control-unexpected");
      continue;
    }
    observe(scan, (response) => {
      const known = basePaths(response).map((row) => row.startsWith(prefix) && Object.hasOwn(syntheticFiles, row)
        ? row.slice(prefix.length) : "(unexpected row)");
      compare(scan, nativeRows, known, () => ({ ...fixture, actualPaths: known,
        reproduced: !known.includes("(unexpected row)") }));
    }, fixture);
  }

  function tasks(id, path, date) {
    const fixed = path === taskNote;
    const fixture = fixed ? syntheticTaskCase : undefined;
    const note = native.notes[path];
    if (!Array.isArray(note?.tasks)) return refuse(id, "native-task-control-missing");
    const expected = nativeTasks(note, sample.files[path]).filter((task) => !date || task.due === date);
    if (fixed && expected.length !== (date ? 1 : 3)) return refuse(id, "native-task-control-missing");
    observe(id, (response) => {
      if (response.stale || response.partial) return diverge(id, "operon-snapshot-partial", fixture);
      compare(id, expected, mcpTasks(response), (before, after) => {
        if (!fixture) return undefined;
        const actualById = new Map(after.map((task) => [task.id, task]));
        const fields = ["checkbox", "status", "due", "started", "datetimeStart", "recurrence"];
        const changedFields = fields.filter((field) => before.some((task) =>
          actualById.has(task.id) && !isDeepStrictEqual(task[field], actualById.get(task.id)[field])));
        if (before.length !== after.length || before.some((task) => !actualById.has(task.id))) changedFields.push("membership");
        return { ...fixture, changedFields };
      });
    }, fixture);
  }
  tasks("operon-vault", vaultTasks);
  tasks("operon-fixed", taskNote);
  tasks("operon-midnight", taskNote, midnight);
  return checks;
}
