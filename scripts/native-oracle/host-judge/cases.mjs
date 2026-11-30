import { isDeepStrictEqual } from "node:util";

const prefix = "ParityJudgeFixture/";
const fixtureBase = prefix + "Score.base";
const realBase = "banc-acceptation/Choix.base";
const tasksPath = "banc-acceptation/Echeances.md";
const rows = (low, high) => ({
  "Below.md": "---\njudge_score: " + low + "\njudge_case: parity_sample\n---\n",
  "Above.md": "---\njudge_score: " + high + "\njudge_case: parity_sample\n---\n",
});
const scoreBase = "filters: 'note.judge_case == \"parity_sample\" && note.judge_score > 1'\n" +
  "views:\n  - type: table\n    name: Rows\n";
const scoreFilter = { judge_score: { gt: 1 }, judge_case: "parity_sample" };
const scoreFixture = {
  property: "judge_score", type: "number", operator: "gt", operand: 1, valueShape: "YAML integer",
  files: { ...rows(0, 2), "Score.base": scoreBase },
  expectedPaths: ["Above.md"],
};
const sorted = (values) => [...values].sort();
const rel = (path) => path.replace(/^\/+/u, "");
const valid = (data, predicate) => {
  if (!predicate(data)) throw new Error("unexpected-response-shape");
  return data;
};
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function makeSample(files, offset) {
  const notes = sorted(Object.keys(files).filter((path) => /\.md$/iu.test(path)));
  const anchor = "banc-acceptation/Aurore.md";
  if (!Object.hasOwn(files, realBase) || !notes.includes(anchor) || !notes.includes(tasksPath)) {
    throw new Error("missing-test-vault-markers");
  }
  if (Object.keys(files).some((path) => path.startsWith(prefix))) throw new Error("reserved-fixture-path");
  const base = [
    { path: realBase, view: "Retenus" },
    { path: fixtureBase, view: "Rows" },
  ];
  const pool = notes.filter((path) => path !== anchor);
  const rotating = Array.from({ length: Math.min(pool.length, 3) }, (_, i) => pool[(offset + i) % pool.length]);
  const selected = [anchor, ...rotating];
  const requests = [];
  const add = (id, tool, args) => requests.push({ id, tool, args });
  for (const [index, filePath] of selected.entries()) {
    add("read-" + index, "obsidian_read_note", { filePath, format: "json", includeStat: false });
    add("links-" + index, "obsidian_note_links", { filePath, limit: 1000, requireComplete: true });
  }
  for (const [index, { path, view }] of base.entries()) {
    add("view-" + index, "bases_query", { base_id: path, view, limit: 500 });
  }
  add("property-scan", "bases_query", { base_id: fixtureBase, property_only: true, filter: scoreFilter, limit: 500 });
  add("operon-inline", "operon_query_tasks", {
    pathIncludes: [tasksPath], sources: ["inline"], checkboxes: ["open"], forceRefresh: true, limit: 500,
  });
  return {
    selected, requests, bases: base, files: {
      ...files,
      ...Object.fromEntries(Object.entries(rows(0, 2)).map(([path, text]) => [prefix + path, text])),
      [fixtureBase]: scoreBase,
    },
  };
}

function countLinks(result) {
  const resolved = new Map();
  for (const link of result.outgoing) {
    if (link.resolution.status !== "resolved") continue;
    const path = rel(link.resolution.targetPath);
    resolved.set(path, (resolved.get(path) ?? 0) + 1);
  }
  return {
    resolved: Object.fromEntries(resolved),
    unresolved: Object.fromEntries(result.unresolved.map(({ linkText, count }) => [linkText, count])),
    backlinks: Object.fromEntries(result.backlinks.map(({ sourcePath, count }) => [rel(sourcePath), count])),
  };
}

function nativeLinks(notes, path) {
  return {
    resolved: notes[path].resolved,
    unresolved: notes[path].unresolved,
    backlinks: Object.fromEntries(Object.entries(notes).flatMap(([source, note]) =>
      note.resolved[path] === undefined ? [] : [[source, note.resolved[path]]])),
  };
}

function valueShape(value) {
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return { type: "string", valueShape: "ISO date", sample: "2001-02-03" };
    if (/^\d{4}-\d{2}-\d{2}[T ]/u.test(value)) return { type: "string", valueShape: "ISO datetime", sample: "2001-02-03T12:00:00" };
    if (/^!?\[\[/u.test(value)) return { type: "string", valueShape: "wikilink", sample: "[[Target]]" };
    return { type: "string", valueShape: "text", sample: "sample" };
  }
  if (Array.isArray(value)) return { type: "array", valueShape: "list", sample: ["sample"] };
  if (record(value)) return { type: "object", valueShape: "mapping", sample: { nested: "sample" } };
  if (value === null) return { type: "null", valueShape: "null", sample: null };
  if (typeof value === "number") return { type: "number", valueShape: Number.isInteger(value) ? "integer" : "decimal", sample: Number.isInteger(value) ? 1 : 1.5 };
  if (typeof value === "boolean") return { type: "boolean", valueShape: "boolean", sample: true };
  return { type: "absent", valueShape: "missing" };
}

function frontmatterCase(expected, actual) {
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of keys) {
    const native = Object.hasOwn(expected, key) ? expected[key] : undefined;
    const headless = Object.hasOwn(actual, key) ? actual[key] : undefined;
    if (!isDeepStrictEqual(native, headless)) {
      return { property: "sample", operator: "read", native: valueShape(native), headless: valueShape(headless), reproduced: false };
    }
  }
  throw new Error("frontmatter-mismatch-without-different-key");
}

const refusalCodes = new Set([
  "base_query_requires_obsidian", "base_row_selection_requires_desktop", "snapshot-view-not-first-table",
  "view-registration-unavailable", "base-file-not-in-vault", "view-data-unavailable", "view-open-failed",
  "path_normalization_collision", "operon_filesystem_configuration_invalid", "operon_filesystem_unavailable",
  "SERVICE_UNAVAILABLE", "VALIDATION_ERROR", "NOT_FOUND", "CONFLICT", "INTERNAL_ERROR",
]);
const safeReason = (reason) => refusalCodes.has(reason) ? reason : "unclassified";

export function compareSample(sample, native, mcp) {
  const checks = [];
  const check = (id, expected, actual, reduce) => {
    if (isDeepStrictEqual(expected, actual)) checks.push({ id, status: "match" });
    else checks.push({ id, status: "divergence", fixture: reduce(expected, actual) });
  };
  const observed = (id) => {
    if (!mcp[id]) throw new Error("missing-mcp-result");
    if (Object.hasOwn(mcp[id], "data")) return mcp[id].data;
    checks.push({ id, status: "refused", side: "mcp", reason: safeReason(mcp[id].refused) });
  };
  for (const [index, path] of sample.selected.entries()) {
    const readId = "read-" + index;
    const note = native.notes[path];
    if (!note) throw new Error("missing-native-note");
    const read = observed(readId);
    if (read) {
      const { content, frontmatter } = valid(read.content, (v) => record(v) && typeof v.content === "string" && record(v.frontmatter));
      check(readId + "-body", note.contentSha256, sample.sha256(content),
        () => ({ property: "content", type: "string", operator: "read", valueShape: "Markdown text", sample: "# Sample\n", reproduced: false }));
      check(readId + "-frontmatter", note.frontmatter, frontmatter, frontmatterCase);
    }
    const linkId = "links-" + index;
    const links = observed(linkId);
    if (links) {
      const actual = countLinks(links);
      const expected = nativeLinks(native.notes, path);
      for (const key of ["resolved", "unresolved", "backlinks"]) {
        check(linkId + "-" + key, expected[key], actual[key], () => ({
          property: key, type: "map", operator: "count", valueShape: "wiki link",
          files: { "Source.md": "[[Target]]\n", ...(key !== "unresolved" && { "Target.md": "# Target\n" }) },
          reproduced: false,
        }));
      }
    }
  }
  for (const [index, base] of sample.bases.entries()) {
    const id = "view-" + index;
    const response = observed(id);
    const expected = native.bases.find((view) => view.path === base.path && view.view === base.view);
    if (expected?.status !== "observed") {
      checks.push({ id, status: "refused", side: "native", reason: safeReason(expected?.reason) });
    } else if (response) {
      check(id, expected.paths, sorted(response.rows.map((row) => rel(row.file.path))),
        () => ({ ...scoreFixture, reproduced: false }));
    } else if (mcp[id].refused === "base_query_requires_obsidian" &&
        mcp["view-1"]?.refused === "base_query_requires_obsidian" &&
        native.bases.some((entry) => entry.path === fixtureBase && entry.status === "observed")) {
      checks.at(-1).fixture = { ...scoreFixture, request: { base_id: "Score.base", view: "Rows" }, reproduced: true };
    }
  }
  const scan = observed("property-scan");
  if (scan) {
    const base = native.bases.find((entry) => entry.path === fixtureBase);
    if (base?.status !== "observed" || base.paths.length !== 1 || base.paths[0] !== prefix + "Above.md") {
      throw new Error("native-gt-control-failed");
    }
    const expected = base.paths.map((path) => path.slice(prefix.length));
    const actual = sorted(scan.rows.map((row) => rel(row.file.path)).map((path) =>
      path.startsWith(prefix) && Object.hasOwn(scoreFixture.files, path.slice(prefix.length)) ? path.slice(prefix.length) : "(unexpected row)"));
    check("property-scan", expected, actual, () => ({
      ...scoreFixture, request: { base_id: "Score.base", property_only: true, filter: scoreFilter },
      actualPaths: actual, reproduced: actual.every((path) => path !== "(unexpected row)"),
    }));
  }
  const tasks = observed("operon-inline");
  if (tasks?.stale || tasks?.partial) {
    checks.push({ id: "operon-inline", status: "refused", side: "mcp", reason: "operon-snapshot-partial" });
  } else if (tasks) {
    if (tasks.hasMore) throw new Error("operon-sample-truncated");
    const lines = sample.files[tasksPath].split(/\r?\n/u);
    const expected = native.notes[tasksPath].tasks.flatMap(({ task, line }) => {
      const id = /\{\{operonId::\s*([a-z0-9]+)\s*\}\}/iu.exec(lines[line])?.[1];
      return task === " " && id ? [id] : [];
    });
    if (!expected.length) throw new Error("native-operon-control-empty");
    check("operon-inline", sorted(expected), sorted(tasks.tasks.map(({ operonId }) => operonId)),
      (expected, actual) => ({ property: "operonId", type: "string", operator: "checkbox=open", valueShape: "inline task",
        nativeCount: expected.length, mcpCount: actual.length, files: { "Task.md": "- [ ] Sample {{operonId:: sample01}}\n" }, reproduced: false }));
  }
  return checks;
}
