import { createHash } from "node:crypto";
import path from "node:path";
import { readdir, realpath } from "node:fs/promises";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { BaseQueryFilterError, compileBaseQueryFilter } from "./baseQueryFilter.js";
import { noteColumnValue } from "./baseViewColumns.js";
import { otherFilesShown } from "./baseViewColumns.js";
import { baseViewGaps } from "./baseViewGaps.js";
import { compileBaseExclusions, readBaseExclusionSettings } from "./headlessBaseExclusions.js";
import { compileHeadlessBaseSelection, requiresDesktop } from "./headlessBaseSelectionCompiler.js";
import { establishNativeTieOrder, nativeFileSort, type OrderedRow } from "./headlessBaseOrder.js";
import { queryDeclaredBase } from "./headlessDeclaredBaseService.js";
import { requireTargetBaseExecution } from "./headlessTargetBaseCompiler.js";
import { HeadlessVaultReader } from "./headlessVaultReader.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import type { BaseQueryRequest, BaseQueryResponse } from "./obsidianRestAPI/types.js";
import { readMarkdownFrontmatter, proveBaseNoteProperties, resolveBaseNoteProperty } from "./readMarkdownFrontmatter.js";
import { deniedFolders } from "./deniedFolders.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "./vaultExclusions.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  PATH_NORMALIZATION_COLLISION,
} from "./vaultPathIdentity.js";

const MAX_ENTRIES = 20_000;
const MAX_PROPERTY_NOTES = 500;
const MAX_PROPERTY_BYTES = 16 * 1024 * 1024;
const fileProperties = new Set(["file.path", "file.name", "file.ext", "file.folder"]);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function changed(feature: string): never {
  throw new McpError(BaseErrorCode.CONFLICT, "The vault changed during selection. This is transient; retry the query.",
    { reasonCode: "base_row_selection_requires_desktop", feature, retryable: true });
}

function collision(): never {
  throw new McpError(BaseErrorCode.CONFLICT, "The selected vault path identity is ambiguous.",
    { reasonCode: PATH_NORMALIZATION_COLLISION });
}

function clampInt(value: number, fallback: number, max: number): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.min(max, Math.max(1, Math.trunc(num))) : fallback;
}

function propertyKey(reference: string): string | undefined {
  if (fileProperties.has(reference)) return undefined;
  return resolveBaseNoteProperty(reference) ?? requiresDesktop("property_reference");
}

function requestFilterReferences(filter: unknown, references: Set<string>, depth = 0): void {
  if (filter === undefined && depth === 0) return;
  if (depth > 32 || !filter || typeof filter !== "object" || Array.isArray(filter)) {
    return requiresDesktop("request_filter_syntax");
  }
  for (const [key, value] of Object.entries(filter)) {
    if (key === "and" || key === "or") {
      if (!Array.isArray(value)) return requiresDesktop("request_filter_syntax");
      for (const operand of value) requestFilterReferences(operand, references, depth + 1);
    } else if (key === "not") {
      requestFilterReferences(value, references, depth + 1);
    } else {
      references.add(key);
    }
  }
}

type InventoryEntry = {
  diskPath: string;
  identity: string;
  colliding: boolean;
  excluded: boolean;
  colonFileParent?: string;
};
type ViewRow = OrderedRow & { read: (ref: string) => unknown };

export class HeadlessBaseSelectionService {
  private readonly exclusions = createVaultExclusionMatcher(config.obsidianVaultExcludePatterns);

  /**
   * @param obsidianRefusal Report an unsupported selection with the public
   * `base_query_requires_obsidian` refusal used by `bases_query` without the
   * opt-in settings. Collisions, locale and transient refusals are unchanged.
   */
  constructor(private readonly vault: string, readonly targetCompiler = false,
    private readonly obsidianRefusal = false, readonly options: { declaredTier?: boolean } = {}) {}

  /** The declared tier answers what strict selection refuses. Never with the target compiler. */
  get declaredTier(): boolean {
    return Boolean(this.options.declaredTier) && !this.targetCompiler;
  }

  private async inventory(root: string) {
    const paths = new Map<string, InventoryEntry>();
    let visited = 0;
    const walk = async (directory: string, prefix: string, ancestorCollision: boolean, ancestorExcluded: boolean) => {
      if (await realpath(directory) !== directory) return requiresDesktop("directory_identity");
      const entries = await readdir(directory, { withFileTypes: true });
      visited += entries.length;
      if (visited > MAX_ENTRIES || prefix.split("/").length > 64) return requiresDesktop("inventory_limit");
      const collisions = findSiblingPathCollisions(entries.map(entry => entry.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const diskPath = prefix + entry.name;
        // Unlike an excluded note, a closed one is not even a reason to refuse: that would tell its name.
        if (deniedFolders().denies(diskPath)) continue;
        const identity = normalizeVaultPathIdentity(diskPath);
        const policySuffix = entry.isDirectory() ? "/" : "";
        const excluded = ancestorExcluded || isVaultPathExcluded(diskPath + policySuffix, this.exclusions) ||
            isVaultPathExcluded(identity + policySuffix, this.exclusions);
        const colon = entry.name.includes(":");
        // A colon in a regular file's basename makes that file unsafe to open,
        // but the already-verified parent directory still bounds its scope.
        if (/[\\\x00-\x1f\ufffd]/u.test(entry.name) || entry.name.endsWith(".") || colon && !entry.isFile()) {
          return requiresDesktop("entry_identity");
        }
        const colliding = ancestorCollision || collisions.has(entry.name);
        if (entry.isDirectory()) {
          await walk(path.join(directory, entry.name), diskPath + "/", colliding, excluded);
        } else if (entry.isFile()) {
          paths.set(diskPath, { diskPath, identity, colliding, excluded,
            ...(colon && { colonFileParent: prefix }) });
        } else {
          return requiresDesktop("entry_type");
        }
      }
    };
    await walk(root, "", false, false);
    return paths;
  }

  async queryBase(baseId: string, request: BaseQueryRequest): Promise<BaseQueryResponse> {
    try {
      return await this.selectWithTiers(baseId, request);
    } catch (error) {
      if (this.obsidianRefusal && error instanceof McpError && error.code === BaseErrorCode.FORBIDDEN &&
          error.details?.reasonCode === "base_row_selection_requires_desktop") {
        const { declaredBaseFeature, declaredBaseConstruction, declaredBaseOffset } = error.details;
        throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Base selection requires Obsidian.",
          { reasonCode: "base_query_requires_obsidian", feature: error.details.feature,
            ...(declaredBaseFeature !== undefined && { declaredBaseFeature, declaredBaseConstruction }),
            ...(declaredBaseOffset !== undefined && { declaredBaseOffset }) });
      }
      throw error;
    }
  }

  /** Strict selection first; its refusal falls back to the declared tier when enabled. */
  private async selectWithTiers(baseId: string, request: BaseQueryRequest): Promise<BaseQueryResponse> {
    try {
      return await this.selectFromDisk(baseId, request);
    } catch (error) {
      const refusal = error instanceof McpError && error.code === BaseErrorCode.FORBIDDEN &&
        (error.details?.reasonCode === "base_row_selection_requires_desktop" ||
          error.details?.reasonCode === "base_order_locale_unavailable");
      if (!this.declaredTier || !refusal) throw error;
      return queryDeclaredBase(this.vault, baseId, request, this.exclusions);
    }
  }

  private async selectFromDisk(baseId: string, request: BaseQueryRequest): Promise<BaseQueryResponse> {
    try {
      return await this.queryDisk(baseId, request);
    } catch (error) {
      if (error instanceof McpError && error.details?.reasonCode === "headless_entry_changed") {
        return changed("entry_changed");
      }
      if (error instanceof McpError || error instanceof BaseQueryFilterError) throw error;
      return requiresDesktop("filesystem_unavailable");
    }
  }

  private async queryDisk(baseId: string, request: BaseQueryRequest): Promise<BaseQueryResponse> {
    if (!baseId.endsWith(".base") || /[%:\\\x00-\x1f]/u.test(baseId) ||
        baseId !== normalizeVaultPathIdentity(baseId) ||
        baseId.split("/").some(part => !part || part.startsWith("."))) {
      return requiresDesktop("base_identity");
    }
    const root = await realpath(this.vault);
    const settings = await readBaseExclusionSettings(root);
    const isIgnored = compileBaseExclusions(settings);
    const entries = await this.inventory(root);
    const definitions = [...entries.values()].filter(entry => entry.identity === baseId);
    if (definitions.length > 1 || definitions[0]?.colliding) return collision();
    const definition = definitions[0];
    if (!definition || definition.excluded || definition.colonFileParent !== undefined) return requiresDesktop("base_identity");
    const reader = new HeadlessVaultReader(root);
    const before = await reader.readBase(definition.diskPath);
    if (this.targetCompiler) return requireTargetBaseExecution(before.content, request);
    const selection = compileHeadlessBaseSelection(before.content, request.view, Boolean(request.evaluate));
    const { viewLimit } = selection;
    for (const entry of entries.values()) {
      if (entry.colonFileParent !== undefined && !selection.isOutsideRequiredFolders(entry.colonFileParent)) {
        return requiresDesktop("entry_identity");
      }
    }

    // Reuse the Bridge's property-table predicates over the same proven values.
    // Native function expressions and formula references need Desktop.
    const filter = compileBaseQueryFilter(request.filter, true);
    const sort = request.sort ?? [];
    const references = new Set([...selection.properties, ...sort.map(item => item.prop)]);
    const filterRefs = new Set<string>();
    requestFilterReferences(request.filter, filterRefs);
    for (const reference of filterRefs) references.add(reference);
    const keys = new Map([...references].map(ref => [ref, propertyKey(ref)]));
    if (filter.usesFormula || sort.some(item => fileProperties.has(item.prop))) {
      return requiresDesktop("request_sort_or_formula");
    }

    // The live Bridge calls base:query, whose row universe is getMarkdownFiles().
    const matched = [...entries.values()].filter(entry =>
      entry.colonFileParent === undefined && path.posix.extname(entry.identity).toLowerCase() === ".md" &&
      selection.matches(entry.diskPath) && !isIgnored(entry.identity));
    if (matched.some(entry => entry.colliding)) return collision();
    const viewKeys = selection.viewSort.map(item => {
      if (nativeFileSort.has(item.property)) return undefined;
      if (!item.property.startsWith("note.")) return requiresDesktop("view_sort");
      return propertyKey(item.property);
    });
    const readsViewProperties = viewKeys.some(key => key !== undefined);
    const foldedKeys = new Set([...selection.filterKeys, ...viewKeys, ...keys.values()]
      .flatMap(key => key === undefined ? [] : [key.toLowerCase()]));
    const needsFrontmatter = foldedKeys.size > 0;
    const fileOnlyFilter = [...filterRefs].every(ref => fileProperties.has(ref));
    const observed = new Map<string, string>();
    let propertyBytes = 0;
    const rows: OrderedRow[] = [];
    const viewRows: ViewRow[] = [];
    const nativeValues: unknown[][] = [];
    const fileColumns = selection.viewColumns.filter(column => fileProperties.has(column));
    const addRequestRow = ({ file, viewValues, read }: ViewRow) => {
      if (!filter.matches({ read })) return;
      const sortValues = sort.map(item => read(item.prop));
      if (!sortValues.every((value): value is number => typeof value === "number" && Number.isFinite(value))) {
        return requiresDesktop("request_sort_type");
      }
      rows.push({
        file,
        props: Object.fromEntries([...selection.properties, ...fileColumns].map(key => [key, read(key)])),
        sortValues,
        viewValues,
      });
    };
    let unseenViewRows = false;
    for (const entry of matched) {
      const extension = path.posix.extname(entry.identity);
      const file = { path: entry.identity, name: path.posix.basename(entry.identity, extension) };
      const lastSlash = entry.identity.lastIndexOf("/");
      const fileValues = new Map<string, unknown>([
        ["file.path", file.path], ["file.name", file.name],
        ["file.ext", extension.slice(1).toLowerCase()], ["file.folder", entry.identity.slice(0, Math.max(0, lastSlash))],
      ]);
      // Only an unlimited view can skip candidates using a file-only request filter.
      const passesFileFilter = viewLimit !== undefined || !fileOnlyFilter ||
        filter.matches({ read: ref => fileValues.get(ref) });
      if (!passesFileFilter && (!readsViewProperties || entry.excluded)) {
        unseenViewRows ||= readsViewProperties;
        continue;
      }
      if (entry.excluded) return requiresDesktop("excluded_entries");
      let frontmatter: Record<string, unknown> = {};
      if (needsFrontmatter) {
        if (observed.size >= MAX_PROPERTY_NOTES) return requiresDesktop("property_scan_limit");
        const note = await reader.readNote(entry.diskPath);
        if (note.path !== "/" + entry.diskPath) return requiresDesktop("note_identity");
        propertyBytes += note.size;
        if (propertyBytes > MAX_PROPERTY_BYTES) return requiresDesktop("property_scan_limit");
        observed.set(entry.diskPath, sha256(note.content));
        const parsed = readMarkdownFrontmatter(note.content);
        proveBaseNoteProperties(note.content, parsed, () => requiresDesktop("note_frontmatter"), foldedKeys);
        frontmatter = parsed.frontmatter;
      }
      const readNativeProperty = (key: string) => {
        if (Object.hasOwn(frontmatter, key)) return frontmatter[key];
        const lower = key.toLowerCase();
        const match = Object.keys(frontmatter).find(name => name.toLowerCase() === lower);
        return match === undefined ? undefined : frontmatter[match];
      };
      if (!selection.matchesProperties(entry.identity, {
        read: readNativeProperty, has: key => Object.hasOwn(frontmatter, key),
      })) continue;
      const viewValues = selection.viewSort.map(({ property }, i) => {
        const key = viewKeys[i];
        return key === undefined ? fileValues.get(property) : readNativeProperty(key);
      });
      if (readsViewProperties) nativeValues.push(viewValues);
      if (!passesFileFilter) continue;
      const read = (ref: string) => {
        const key = keys.get(ref);
        return key === undefined ? fileValues.get(ref) :
          Object.hasOwn(frontmatter, key) ? frontmatter[key] : undefined;
      };
      const row = { file, props: {}, viewValues, read, sortValues: [] };
      if (viewLimit === undefined) addRequestRow(row);
      else viewRows.push(row);
    }

    // The Bridge filters and sorts the request only after the native view has
    // selected its rows. Prove that order before dropping any candidate.
    const capped = viewLimit !== undefined && viewRows.length > viewLimit;
    if (capped) {
      establishNativeTieOrder(viewRows, () => 0, selection.viewSort, nativeValues, unseenViewRows);
      viewRows.length = viewLimit;
    }
    for (const row of viewRows) addRequestRow(row);

    // Request sorts in the Bridge are stable. A capped view already supplies
    // the native tie order, otherwise prove it wherever the request needs it.
    const compare = (left: OrderedRow, right: OrderedRow) => {
      for (const [index, item] of sort.entries()) {
        const difference = left.sortValues[index]! - right.sortValues[index]!;
        if (difference) return item.dir === "desc" ? -difference : difference;
      }
      return 0;
    };
    rows.sort(compare);
    if (!capped) establishNativeTieOrder(rows, compare, selection.viewSort, nativeValues, unseenViewRows);

    const page = clampInt(request.page ?? 1, 1, 1_000_000);
    const limit = clampInt(request.limit ?? selection.storedLimit ?? 20, 20, 500);
    const pageRows = rows.slice((page - 1) * limit, page * limit);
    // The columns of the view never decide which rows are returned: they are read for this page only, and one that
    // cannot be read as Obsidian reads it is left out, and said.
    const warnings: string[] = [];
    const noteColumns = selection.viewColumns.flatMap(column => {
      const key = column.startsWith("file.") ? undefined : resolveBaseNoteProperty(column);
      return key === undefined ? [] : [[column, key] as const];
    });
    const unread = selection.viewColumns.filter(column => !fileProperties.has(column) && !noteColumns.some(([name]) => name === column));
    if (unread.length) warnings.push(`Without Obsidian, these columns of the view are not returned: ${unread.join(", ")}.`);
    const diskPaths = new Map(matched.map(entry => [entry.identity, entry.diskPath]));
    const columnKeys = new Set(noteColumns.map(([, key]) => key.toLowerCase()));
    let unreadable = 0;
    for (const row of pageRows) {
      if (!noteColumns.length) break;
      const diskPath = diskPaths.get(row.file.path)!;
      const note = await reader.readNote(diskPath);
      if (!observed.has(diskPath)) {
        propertyBytes += note.size;
        observed.set(diskPath, sha256(note.content));
      }
      try {
        if (propertyBytes > MAX_PROPERTY_BYTES) requiresDesktop("property_scan_limit");
        const parsed = readMarkdownFrontmatter(note.content);
        proveBaseNoteProperties(note.content, parsed, () => requiresDesktop("note_frontmatter"), columnKeys);
        for (const [column] of noteColumns) row.props[column] = noteColumnValue(parsed.frontmatter, column);
      } catch { unreadable++; }
    }
    if (unreadable) warnings.push(`Without Obsidian, the columns of the view could not be read in ${unreadable} note(s) of this page.`);
    // A closed folder is not in `entries` at all: nothing of it is counted.
    const others = [...entries.values()].filter(entry => entry.colonFileParent === undefined && !entry.excluded &&
      path.posix.extname(entry.identity).toLowerCase() !== ".md" && selection.matches(entry.diskPath) && !isIgnored(entry.identity) &&
      selection.matchesProperties(entry.identity, { read: () => undefined, has: () => false }));
    warnings.push(...otherFilesShown(others.length, viewLimit, false));
    warnings.push(...baseViewGaps(selection.view, pageRows, { ordered: sort.length > 0, grouped: false, sorted: false }));

    const after = await reader.readBase(definition.diskPath);
    for (const [diskPath, digest] of observed) {
      const current = await reader.readNote(diskPath);
      if (current.path !== "/" + diskPath || createHash("sha256").update(current.content).digest("hex") !== digest) {
        return changed("note_changed");
      }
    }
    if (before.path !== "/" + definition.diskPath || before.path !== after.path ||
        before.content !== after.content || (await realpath(this.vault)) !== root) {
      return changed("base_changed");
    }
    const confirmation = await this.inventory(root);
    if (entries.size !== confirmation.size ||
        [...entries.values()].some(entry => {
          const current = confirmation.get(entry.diskPath);
          return current?.colliding !== entry.colliding || current.excluded !== entry.excluded ||
            current.colonFileParent !== entry.colonFileParent;
        })) {
      return changed("inventory_changed");
    }
    if (settings !== await readBaseExclusionSettings(root)) return changed("obsidian_config_changed");

    // The same receipt as the direct reads. Without one, upstreamSync stays "unknown".
    const sync = await readConfiguredHeadlessSync();
    return {
      source: "filesystem-selection",
      freshness: "local-disk",
      ...sync,
      upstreamSync: sync?.upstreamSync ?? "unknown",
      warnings,
      baseSnapshot: { contractVersion: 1, path: baseId, sha256: sha256(before.content),
        bindingFingerprint: sha256("filesystem-selection\0" + root) },
      evaluate: Boolean(request.evaluate),
      total: rows.length, page,
      rows: pageRows.map(({ file, props }) => ({ file, props })),
    };
  }
}
