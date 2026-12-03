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

function omit(data: Data, keys: string[]) {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !keys.includes(key)));
}

type Row = { id: string; path?: string; digest: string };
type Projection = { rows?: Row[]; value?: unknown; ordered?: boolean };

function row(id: unknown, data: unknown, file?: unknown): Row {
  return { id: String(id ?? ""), digest: fingerprint(data), path: relativePath(file) };
}

function fileRows(rows: unknown[], fileOf: (row: Data) => unknown): Row[] {
  return rows.map(entry => {
    const data = object(entry);
    const path = relativePath(fileOf(data));
    return row(path ?? fingerprint(entry), entry, path);
  });
}

export function taskIdentity(entry: unknown) {
  const task = object(entry);
  const locator = object(task.locator);
  return String(task.operonId ?? object(task.identity).operonId ?? "") + "\0" +
    (relativePath(task.path ?? locator.filePath) ?? "") + "\0" +
    String(task.line ?? locator.lineNumber ?? "");
}

function projection(tool: string, data: Data): Projection {
  switch (tool) {
    case "obsidian_read_note": {
      const details = object(data.content);
      const provenance = object(data.statProvenance);
      return { value: {
        content: typeof data.content === "string" ? data.content : {
          content: details.content, frontmatter: details.frontmatter,
          tags: array(details.tags).map(String).sort(),
          path: relativePath(details.path) ?? details.path,
          stat: details.stat,
        },
        sha256: data.sha256,
        stats: data.stats,
        // A filesystem fallback may return a local-only or unavailable creation date.
        // Match the public claim as well as the value, even if the timestamps coincide.
        creationProvenance: [provenance.ctime, provenance.createdTime],
      }};
    }
    case "obsidian_get_frontmatter":
      return { value: { success: data.success, value: data.value } };
    case "obsidian_note_links":
      return { value: {
        ...omit(data, ["backend", "cache", "provenance", "indexCoverage", "indexFreshness", "outgoing", "unresolved", "backlinks"]),
        path: relativePath(data.path),
        outgoing: array(data.outgoing).map(link => omit(object(link), ["provenance", "confidence"])),
        unresolved: array(data.unresolved).map(link => omit(object(link), ["confidence"])),
        backlinks: array(data.backlinks).map(link => omit(object(link), ["confidence"])),
      }};
    case "obsidian_global_search":
      return {
        value: [data.totalFilesFound, data.totalMatchesFound, data.currentPage, data.pageSize, data.totalPages, data.hasMore],
        rows: fileRows(array(data.results), item => item.path),
        ordered: true,
      };
    case "bases_query":
      return {
        value: [data.total, data.page, data.evaluate],
        rows: fileRows(array(data.rows), item => object(item.file).path ?? item.path),
        ordered: true,
      };
    case "operon_find_tasks": {
      const result = object(data.result);
      return {
        value: object(result.page).actualCount,
        rows: array(result.rows).map(entry => {
          const task = object(object(entry).task);
          return row(taskIdentity(task), {
            ...object(entry),
            task: {
              ...omit(task, ["contextRevision", "sourceRevision", "identity"]),
              identity: omit(object(task.identity), ["mutationAllowed"]),
            },
          }, object(task.locator).filePath);
        }),
        ordered: true,
      };
    }
    default:
      return {
        value: data.total,
        rows: array(data.tasks).map(task => row(taskIdentity(task),
          omit(object(task), ["sourceKind", "sourceMtime", "revision", "operonVersion", "bridgeVersion"]),
          object(task).path)),
        ordered: true,
      };
  }
}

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
  const a = projection(tool, live);
  const b = projection(tool, disk);
  const categories = new Set<ShadowCategory>();
  const paths = new Set<string>();
  const mark = (category: ShadowCategory, path?: string) => {
    categories.add(category);
    if (path && paths.size < 4) paths.add(path);
  };
  if (fingerprint(a.value) !== fingerprint(b.value)) mark("value", relativePath(args.filePath ?? args.base_id));
  const left = a.rows ?? [];
  const right = b.rows ?? [];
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
  if (a.ordered && !categories.has("missing") && !categories.has("extra")) {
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
    case "obsidian_global_search": return array(data.results).map(row => {
      const result = object(row);
      const display = relativePath(result.path);
      const disk = relativePath(result.diskPath);
      // Search can return a normalized display path and a separate on-disk spelling.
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
