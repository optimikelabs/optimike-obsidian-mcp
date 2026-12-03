import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import type { RevisionIssue, ShadowCategory, ShadowJob, ShadowRecord } from "./contract.js";

export type Data = Record<string, unknown>;
export const object = (value: unknown): Data =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonical(item)]));
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(canonical(value)) ?? "").digest("hex");
}

function relativePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512 || /[:\\\x00-\x1f]/u.test(value) ||
      value.startsWith("//")) return undefined;
  const relative = value.replace(/^\//u, "").normalize("NFC");
  return relative && relative.split("/").every(part => part && part !== "." && part !== "..")
    ? relative : undefined;
}

// Compare the complete JSON by default. Note tags are collected as a set
// by extractTags. Sorting strings preserves membership, types and multiplicity.
function served(tool: string, data: Data): Data {
  const copy = structuredClone(data);
  if (tool === "obsidian_read_note") {
    const note = object(copy.content);
    if (Array.isArray(note.tags) && note.tags.every(tag => typeof tag === "string")) {
      note.tags.sort();
    }
  }
  return copy;
}

function freshFilesystemRead(data: Data): boolean {
  const read = object(data.headlessRead);
  return read.source === "filesystem-direct" && read.freshness === "local-disk";
}

// Independent fresh reads stamp their own observations of the same state.
function compareObservationTime(a: Data, b: Data, key: "scanStartedAt" | "observedAt") {
  const valid = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  if (valid(a[key]) && valid(b[key])) {
    delete a[key];
    delete b[key];
  }
}

type Row = { id: string; path?: string; digest: string };

function row(id: unknown, data: unknown, file?: unknown): Row {
  return { id: String(id ?? ""), digest: fingerprint(data), path: relativePath(file) };
}

export function taskIdentity(entry: unknown) {
  const task = object(entry);
  const locator = object(task.locator);
  return String(task.operonId ?? object(task.identity).operonId ?? "") + "\0" +
    (relativePath(task.path ?? locator.filePath) ?? "") + "\0" +
    String(task.line ?? locator.lineNumber ?? "");
}

const fileRow = (fileOf: (entry: Data) => unknown) => (entry: unknown) => {
  const file = relativePath(fileOf(object(entry)));
  return row(file ?? fingerprint(entry), entry, file);
};
const taskRow = (entry: unknown) => row(taskIdentity(entry), entry, object(entry).path);
// Ordered row lists are matched by identity so that a difference can name
// missing, extra, changed or reordered rows. Rows are compared in full.
const rowLists: Record<string, { field: string; row: (entry: unknown) => Row }> = {
  obsidian_global_search: { field: "results", row: fileRow(item => item.path) },
  bases_query: { field: "rows", row: fileRow(item => object(item.file).path ?? item.path) },
  operon_list_tasks: { field: "tasks", row: taskRow },
  operon_query_tasks: { field: "tasks", row: taskRow },
  operon_query_saved_filter: { field: "tasks", row: taskRow },
};

export function parseToolResult(result: unknown) {
  const { content, structuredContent, ...envelope } = object(result);
  const [first, ...rest] = array(content);
  const { text, ...block } = object(first);
  // The primary JSON is compared as data. A consistent structured copy has
  // the same value, and its presence remains visible in the envelope.
  const wire = { ...envelope, content: [block, ...rest],
    ...(structuredContent !== undefined && { structuredContent: true }) };
  try {
    const parsed: unknown = typeof text === "string" ? JSON.parse(text) : null;
    const data = object(parsed);
    return {
      data, wire,
      error: envelope.isError === true || parsed !== data || data.ok === false || data.success === false,
      consistent: structuredContent === undefined || fingerprint(structuredContent) === fingerprint(data),
    };
  } catch { return { data: {}, wire, error: true, consistent: false }; }
}

export function compareToolResults(
  tool: string, live: ReturnType<typeof parseToolResult>, disk: ReturnType<typeof parseToolResult>, args: Data,
) {
  const envelopeDiff = !live.consistent || !disk.consistent || fingerprint(live.wire) !== fingerprint(disk.wire);
  return compareShadow(tool, live.data, disk.data, args, envelopeDiff);
}

export function compareShadow(
  tool: string, live: Data, disk: Data, args: Data, envelopeDiff = false,
): { categories: ShadowCategory[]; paths: string[]; comparable?: false } {
  const a = served(tool, live);
  const b = served(tool, disk);
  if (tool === "obsidian_global_search" && [a, b].every(freshFilesystemRead)) {
    compareObservationTime(a, b, "scanStartedAt");
  }
  if (tool === "obsidian_read_note" && [a, b].every(data =>
    freshFilesystemRead(data) && object(data.provenance).source === "filesystem")) {
    compareObservationTime(object(a.provenance), object(b.provenance), "observedAt");
  }
  const list = rowLists[tool];
  const compareRows = list && Array.isArray(a[list.field]) && Array.isArray(b[list.field]);
  const rowsOf = (data: Data) => {
    if (!compareRows || !Array.isArray(data[list.field])) return [];
    const rows = (data[list.field] as unknown[]).map(list.row);
    delete data[list.field];
    return rows;
  };
  const left = rowsOf(a);
  const right = rowsOf(b);
  const categories = new Set<ShadowCategory>();
  const paths = new Set<string>();
  const mark = (category: ShadowCategory, path?: string) => {
    categories.add(category);
    if (path && paths.size < 4) paths.add(path);
  };
  if (envelopeDiff || fingerprint(a) !== fingerprint(b)) mark("value", relativePath(args.filePath ?? args.base_id));
  const byIdentity = (entries: Row[]) => {
    const counts = new Map<string, number>();
    return new Map(entries.map(entry => {
      const ordinal = (counts.get(entry.id) ?? 0) + 1;
      counts.set(entry.id, ordinal);
      return [entry.id + "\0" + ordinal, entry] as const;
    }));
  };
  const l = byIdentity(left);
  const r = byIdentity(right);
  for (const [id, item] of l) {
    const other = r.get(id);
    if (!other) mark("missing", item.path);
    else if (item.digest !== other.digest) mark("value", item.path);
  }
  for (const [id, item] of r) if (!l.has(id)) mark("extra", item.path);
  if (list && !categories.has("missing") && !categories.has("extra")) {
    const order = (rows: Row[]) => rows.map(item => item.id);
    if (fingerprint(order(left)) !== fingerprint(order(right))) {
      mark("order", left.find((item, i) => order([item])[0] !== order([right[i]])[0])?.path);
    }
  }
  return {
    categories: categories.size ? [...categories] : ["agreement"],
    paths: [...paths],
  };
}

// Use the full union of referenced files; the four redacted journal examples
// are deliberately truncated and cannot establish scope.
function referencedFiles(tool: string, args: Data, data: Data): unknown[] {
  switch (tool) {
    case "obsidian_read_note": return [object(data.content).path ?? args.filePath];
    case "obsidian_get_frontmatter": return [args.filePath];
    case "obsidian_note_links": return [data.path,
      ...array(data.backlinks).map(link => object(link).sourcePath),
      ...array(data.outgoing).flatMap(link => {
        const resolution = object(object(link).resolution);
        return ["resolved", "attachment"].includes(String(resolution.status)) ? [resolution.targetPath] : [];
      })];
    // Search can return a normalized display path and a separate on-disk
    // spelling. Off-page paths in alsoFoundInFiles have no verified spelling
    // and are not checked: a change confined to them counts as engine.
    case "obsidian_global_search": return array(data.results).map(row => {
      const result = object(row);
      const display = relativePath(result.path);
      const disk = relativePath(result.diskPath);
      return display && disk && normalizeVaultPathIdentity(display) === normalizeVaultPathIdentity(disk)
        ? result.diskPath : result.path;
    });
    case "bases_query": return [args.base_id, ...array(data.rows).map(row => object(object(row).file).path ?? object(row).path)];
    case "operon_find_tasks": return array(object(data.result).rows).map(row => object(object(object(row).task).locator).filePath);
    default: return array(data.tasks).map(task => object(task).path ?? object(object(task).locator).filePath);
  }
}

export async function attributeDifference(job: ShadowJob, live: Data, disk: Data, root: string):
Promise<Pick<ShadowRecord, "sameRevision" | "comparable" | "reason" | "revisionIssue">> {
  const unknown = (revisionIssue: RevisionIssue) => ({ comparable: false, reason: "unknown-revision", revisionIssue } as const);
  if (!job.sameVault) return unknown("replica");
  if (typeof job.deliveredAt !== "number" || !Number.isFinite(job.deliveredAt)) return unknown("delivery-time");
  const liveFiles = new Set(referencedFiles(job.tool, job.args, live));
  const files = new Set([...liveFiles, ...referencedFiles(job.tool, job.args, disk)]);
  const temporal = { comparable: false, reason: "temporal" } as const;
  let issue: RevisionIssue | undefined;
  const directories = new Set<string>();
  for (const file of files) {
    if (typeof file !== "string" || !file) { issue ??= "missing-path"; continue; }
    if (!relativePath(file)) { issue ??= "unsafe-path"; continue; }
    let current = root;
    const parts = file.replace(/^\//u, "").split("/");
    try {
      for (const part of parts.slice(0, -1)) {
        current = path.join(current, part);
        if (directories.has(current)) continue;
        const info = await lstat(current);
        if (!info.isDirectory()) { issue ??= "unsafe-path"; break; }
        directories.add(current);
      }
      if (current !== root && !directories.has(current)) continue;
      const info = await lstat(path.join(current, parts.at(-1)!));
      if (!info.isFile() || info.nlink !== 1) { issue ??= "unsafe-path"; continue; }
      if (liveFiles.has(file) && info.mtimeMs > job.deliveredAt) return temporal;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (liveFiles.has(file)) return temporal;
        continue; // Only the replay claims this nonexistent file.
      }
      issue ??= "stat-error";
    }
  }
  if (!files.size || issue) return unknown(issue ?? "missing-path");
  return { sameRevision: true };
}

export async function attributeEngineError(job: ShadowJob, live: Data, error: Data, root: string) {
  const categories: ShadowCategory[] = [object(error.error).code === "NOT_FOUND" ? "missing" : "error"];
  const revision = await attributeDifference(job, live, live, root);
  return { categories, ...revision };
}

export function shadowArgumentPaths(args: Data) {
  return [relativePath(args.filePath ?? args.base_id ?? args.dirPath ?? args.scopePath)]
    .filter((file): file is string => file !== undefined);
}

// A capability, scope or safety refusal must come from the tool. A timeout,
// unavailable cache or failed index build is an inconclusive replay.
const headlessRefusals = new Set([
  "base_row_selection_requires_desktop", "base_order_locale_unavailable",
  "base_query_requires_obsidian", "base_query_unsupported_local_input",
  "link_index_version_newer", "link_snapshot_capacity", "path_normalization_collision",
  "operon_filesystem_filter_unsupported", "operon_filesystem_configuration_missing",
  "operon_filesystem_stored_schedule_unsupported", "operon_filesystem_task_link_unsupported",
  "headless_note_hard_link", "headless_note_too_large", "headless_note_unsupported_encoding",
  "headless_note_case_ambiguous", "headless_note_path_spelling",
  "headless_search_unsupported_query", "headless_search_no_indexable_terms", "headless_search_budget",
  "headless_search_scope_ambiguous", "headless_search_scope_unreadable_note",
]);

export function isExplicitRefusal(data: Data) {
  const reason = object(object(data.error).details).reasonCode;
  return typeof reason === "string" && headlessRefusals.has(reason);
}

// A valid empty page must have the same public fields as a populated page.
// Never let an unrecognized, partial or malformed result normalize to [].
export function responseShape(tool: string, data: Data): string | undefined {
  if (data.partial === true || data.stale === true || object(data.provenance).partial === true ||
      object(data.cache).available === false) return;
  const rows = (items: unknown, count: unknown) => Array.isArray(items) && typeof count === "number" &&
    Number.isSafeInteger(count) && count >= items.length &&
    items.every(item => item === object(item));
  switch (tool) {
    case "obsidian_read_note":
      if (typeof data.content === "string") return "markdown";
      if (typeof object(data.content).content === "string") return "note-json";
      return;
    case "obsidian_get_frontmatter":
      if (data.success === true && Object.hasOwn(data, "value")) return "property";
      return;
    case "obsidian_note_links": {
      const coverage = object(data.indexCoverage);
      if (coverage.sourceComplete === false || coverage.backlinksComplete === false ||
          ["lagging", "degraded"].includes(String(object(data.indexFreshness).status))) return;
      if (data.ok === true && typeof data.path === "string" &&
          [data.outgoing, data.backlinks, data.unresolved].every(Array.isArray)) return "link-neighborhood";
      return;
    }
    case "obsidian_global_search":
      if (rows(data.results, data.totalFilesFound) && typeof data.totalMatchesFound === "number")
        return Object.hasOwn(data, "hybridSearch") ? "hybrid-search" : "lexical-search";
      return;
    case "bases_query":
      if (rows(data.rows, data.total)) return "base-rows";
      return;
    default:
      if (data.stale === false && (data.source === "operon-live" || data.source === "filesystem") &&
          !(data.source === "filesystem" && object(data.capabilities).configuration === false) &&
          rows(data.tasks, data.total)) return "operon-page";
  }
}
