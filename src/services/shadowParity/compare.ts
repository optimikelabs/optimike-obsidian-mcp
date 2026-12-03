import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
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

// The comparison starts from the whole response served to the client. Only the
// fields below are left out, each for the stated reason. Everything else is
// compared, nested objects and arrays included, so a field added to a tool
// later is compared by default. "a.b" names a nested field and "a[].b" that
// field in every element of the array "a".
const observedAt = "Time at which this request was observed. Two independent reads never share it.";
const backend = "Names or describes the serving backend (Obsidian Desktop or the filesystem reader), so it differs by construction.";
const filesystemNotice = "Freshness notice that only the filesystem reader emits. Desktop answers never carry it.";
const operonAuthority = "Describes the read authority or the copy's mtime, as in the Operon headless parity check.";
const operon = {
  source: backend,
  capabilities: "Capability set of the serving backend, so it differs by construction.",
  limitations: "Limitations of the serving backend, so they differ by construction.",
  settingsSignature: "Each backend signs its own view of the settings in its own format.",
  generation: "Snapshot counter of the serving index. Each backend numbers its own snapshots.",
  snapshotSchemaVersion: "Format version of the serving task snapshot. The Desktop saved-filter query has no snapshot envelope and a legacy Bridge snapshot reports version 1.",
  operonVersion: operonAuthority,
  bridgeVersion: operonAuthority,
  snapshotAt: observedAt,
  snapshotAgeMs: observedAt,
  lastRefreshAt: observedAt,
  lastRefreshCompletedAt: observedAt,
  freshness: filesystemNotice,
  cacheStatus: filesystemNotice,
  partial: "Completeness flag of the filesystem cache. Partial answers are refused before comparison.",
  timeZone: "Time-zone notice of the filesystem reader. The task dates it governs are compared.",
  timeZoneSource: "Time-zone notice of the filesystem reader. The task dates it governs are compared.",
  timeZoneWarning: "Time-zone notice of the filesystem reader. The task dates it governs are compared.",
  "tasks[].revision": operonAuthority,
  "tasks[].sourceKind": operonAuthority,
  "tasks[].sourceMtime": operonAuthority,
  "tasks[].operonVersion": operonAuthority,
  "tasks[].bridgeVersion": operonAuthority,
};
export const shadowComparisonExclusions: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  obsidian_read_note: {
    headlessRead: filesystemNotice,
    provenance: "Read source and observation time that only the filesystem reader emits. Partial reads are refused before comparison.",
  },
  obsidian_get_frontmatter: {
    message: "Confirmation prose that only the Desktop path emits. It restates the requested key.",
  },
  obsidian_note_links: {
    backend,
    provenance: backend,
    "outgoing[].provenance": backend,
    "cache.freshness.observedAt": observedAt,
    "cache.freshness.reason": "Explains the freshness limit of the serving backend, so it differs by construction.",
    indexFreshness: "Lag of the filesystem link index, emitted only by the filesystem reader. Lagging or degraded answers are refused before comparison.",
    indexCoverage: "Completeness of the filesystem link index, emitted only by the filesystem reader. Incomplete answers are refused before comparison.",
  },
  obsidian_global_search: {
    message: "Prose that names the search strategy. Its counts repeat compared fields.",
    headlessRead: filesystemNotice,
    provenance: "Read source that only the filesystem search emits. Partial answers are refused before comparison.",
    scanStartedAt: observedAt,
    mode: "Ranking flag that only the filesystem search emits. The result order is compared.",
    hybridSearch: "Semantic ranker provenance that only the filesystem search emits. The replay is inconclusive unless it is ready.",
    "results[].diskPath": "On-disk spelling that only the filesystem search emits when it differs from the display path. Revision checks use it.",
    "results[].score": "Relevance score of the filesystem ranker, on a scale Desktop does not share. The result order is compared.",
  },
  bases_query: {
    source: backend,
    freshness: filesystemNotice,
    upstreamSync: filesystemNotice,
    "baseSnapshot.bindingFingerprint": "Binds the snapshot to the serving engine and mount, so it differs by construction. The path, hash and contract version are compared.",
  },
  operon_list_tasks: operon,
  operon_query_tasks: operon,
  operon_query_saved_filter: operon,
};

function remove(node: unknown, [head, ...rest]: string[]) {
  if (!node || typeof node !== "object" || Array.isArray(node) || head === undefined) return;
  const each = head.endsWith("[]");
  const key = each ? head.slice(0, -2) : head;
  const record = node as Data;
  if (!Object.hasOwn(record, key)) return;
  if (!rest.length) delete record[key];
  else for (const child of each ? array(record[key]) : [record[key]]) remove(child, rest);
}

// The served response without its excluded fields. Two earlier rules remain:
// a note path is compared as its vault-relative NFC spelling, and note tags
// as a set.
function served(tool: string, data: Data): Data {
  const copy = structuredClone(data);
  for (const field of Object.keys(shadowComparisonExclusions[tool] ?? {})) remove(copy, field.split("."));
  const content = copy.content;
  if (tool === "obsidian_read_note" && content && typeof content === "object" && !Array.isArray(content)) {
    const note = content as Data;
    if (Object.hasOwn(note, "path")) note.path = relativePath(note.path) ?? note.path;
    if (Array.isArray(note.tags)) note.tags = note.tags.map(String).sort();
  }
  if (tool === "obsidian_note_links" && Object.hasOwn(copy, "path")) copy.path = relativePath(copy.path) ?? copy.path;
  return copy;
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
  const envelope = object(result);
  const text = object(array(envelope.content)[0]).text;
  if (typeof text !== "string") return { data: {}, error: true };
  try {
    const data = object(JSON.parse(text));
    return { data, error: envelope.isError === true || data.ok === false || data.success === false };
  } catch { return { data: {}, error: true }; }
}

export function compareShadow(
  tool: string, live: Data, disk: Data, args: Data,
): { categories: ShadowCategory[]; paths: string[]; comparable?: false } {
  const a = served(tool, live);
  const b = served(tool, disk);
  const list = rowLists[tool];
  const rowsOf = (data: Data) => {
    if (!list || !Array.isArray(data[list.field])) return [];
    const rows = (data[list.field] as unknown[]).map(list.row);
    data[list.field] = "compared by row";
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
  if (fingerprint(a) !== fingerprint(b)) mark("value", relativePath(args.filePath ?? args.base_id));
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
  if (job.replicaRoot !== undefined) return replicaRevision(job, live, disk, root, job.replicaRoot);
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

async function regularDigest(root: string, file: string): Promise<{ digest: string; mtimeMs: number } | null | "unsafe"> {
  let current = root;
  const parts = file.replace(/^\//u, "").split("/");
  try {
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      if (!(await lstat(current)).isDirectory()) return "unsafe";
    }
    const target = path.join(current, parts.at(-1)!);
    const stats = await lstat(target);
    if (!stats.isFile() || stats.nlink > 1) return "unsafe";
    return { digest: createHash("sha256").update(await readFile(target)).digest("hex"), mtimeMs: stats.mtimeMs };
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw failure;
  }
}

// A separate copy: a difference is a different revision only on proof, when a
// referenced file differs between the live vault and the target's copy at
// measurement time. Identical files make it the target's (engine) difference.
async function replicaRevision(job: ShadowJob, live: Data, disk: Data, root: string, replica: string):
Promise<Pick<ShadowRecord, "sameRevision" | "comparable" | "reason" | "revisionIssue">> {
  const unknown = (revisionIssue: RevisionIssue) => ({ comparable: false, reason: "unknown-revision", revisionIssue } as const);
  const temporal = { comparable: false, reason: "temporal" } as const;
  if (typeof job.deliveredAt !== "number" || !Number.isFinite(job.deliveredAt) ||
      typeof job.targetCalledAt !== "number" || !Number.isFinite(job.targetCalledAt)) return unknown("delivery-time");
  const liveFiles = new Set(referencedFiles(job.tool, job.args, live));
  const files = new Set([...liveFiles, ...referencedFiles(job.tool, job.args, disk)]);
  if (!files.size) return unknown("missing-path");
  let differs = false;
  for (const file of files) {
    if (typeof file !== "string" || !file) return unknown("missing-path");
    if (!relativePath(file)) return unknown("unsafe-path");
    let a, b;
    try { [a, b] = await Promise.all([regularDigest(root, file), regularDigest(replica, file)]); }
    catch { return unknown("stat-error"); }
    if (a === "unsafe" || b === "unsafe") return unknown("unsafe-path");
    if (liveFiles.has(file) && (a === null || a.mtimeMs > job.deliveredAt)) return temporal;
    if (b && b.mtimeMs > job.targetCalledAt) return temporal;
    if ((a === null) !== (b === null) || (a && b && a.digest !== b.digest)) differs = true;
  }
  return differs ? unknown("replica-revision") : { sameRevision: true };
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
  "operon_snapshot_missing", "operon_read_requires_bridge",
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
