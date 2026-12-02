import { createHash } from "node:crypto";
import type { ShadowCategory, ShadowJob, ShadowRecord } from "./contract.js";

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
      return { value: typeof data.content === "string" ? data.content : {
        content: details.content, frontmatter: details.frontmatter,
        tags: array(details.tags).map(String).sort(),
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
        value: [data.totalFilesFound, data.totalMatchesFound],
        rows: fileRows(array(data.results), item => item.path),
        ordered: true,
      };
    case "bases_query":
      return {
        value: data.total,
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

// A content digest alone cannot date a change. JSON note reads additionally
// identify the resolved file on both sides and expose the observed disk mtime.
export function attributeDifference(job: ShadowJob, live: Data, disk: Data): Pick<ShadowRecord, "sameRevision" | "comparable" | "reason"> {
  const unknown = { comparable: false, reason: "unknown-revision" } as const;
  if (job.tool !== "obsidian_read_note") return unknown;
  const a = object(live.content);
  const b = object(disk.content);
  // Drop only the API's optional leading slash. Distinct Unicode spellings
  // can identify distinct files on a case-sensitive filesystem.
  if (typeof a.path !== "string" || typeof b.path !== "string" ||
      !relativePath(a.path) || a.path.replace(/^\//u, "") !== b.path.replace(/^\//u, "") ||
      typeof a.content !== "string" || typeof b.content !== "string") return unknown;
  if (a.content === b.content) return { sameRevision: true };
  const oldTime = object(a.stat).mtime;
  const newTime = object(b.stat).mtime;
  const observed = object(disk.provenance).observedAt;
  if (job.sameVault && typeof job.deliveredAt === "number" && typeof oldTime === "number" &&
      typeof newTime === "number" && typeof observed === "number" &&
      oldTime <= job.deliveredAt && job.deliveredAt < newTime && newTime <= observed)
    return { comparable: false, reason: "temporal" };
  return unknown;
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
