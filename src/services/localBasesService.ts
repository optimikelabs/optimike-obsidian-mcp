import path from "node:path";
import { readdir, readFile, realpath } from "node:fs/promises";
import { load } from "js-yaml";
import { config } from "./../config/index.js";
import { compileHeadlessBaseSelection, type StoredSort } from "./headlessBaseSelectionCompiler.js";
import { compileBaseExclusions, readBaseExclusionSettings } from "./headlessBaseExclusions.js";
import { establishNativeTieOrder, type OrderedRow } from "./headlessBaseOrder.js";
import { compileTargetBase, type TargetExpression } from "./headlessTargetBaseCompiler.js";
import { evaluateTargetRow } from "./headlessTargetBaseEvaluator.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  PATH_NORMALIZATION_COLLISION,
} from "./vaultPathIdentity.js";
import { proveBaseNoteProperties, readMarkdownFrontmatter, resolveBaseNoteProperty } from "./readMarkdownFrontmatter.js";
import { compileBaseQueryFilter } from "./baseQueryFilter.js";
import type { VaultCacheService } from "./obsidianRestAPI/vaultCache/index.js";
import type {
  BaseQueryRequest,
  BaseQueryResponse,
  BaseSchemaProperty,
  BaseSchemaResponse,
  BaseSummary,
  BasesListResponse,
} from "./obsidianRestAPI/types.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { RequestContext } from "../utils/index.js";
import {
  createVaultExclusionMatcher,
  isVaultPathExcluded,
  normalizeVaultRelativePath,
} from "./vaultExclusions.js";

type ParsedBase = {
  id: string;
  path: string;
  name: string;
  yaml: string;
  config: Record<string, unknown>;
};

type LocalBaseRow = {
  file: {
    path: string;
    name: string;
  };
  props: Record<string, unknown>;
};

async function ensureCacheReady(
  vaultCacheService: VaultCacheService,
): Promise<void> {
  if (!vaultCacheService.isReady()) {
    await vaultCacheService.buildVaultCache();
    await vaultCacheService.waitUntilReady();
  }
  if (!(await vaultCacheService.waitUntilReady()) || !vaultCacheService.isReady()) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Shared vault cache reconciliation is incomplete.");
  }
}

function normalizeBaseId(baseId: string): string {
  return baseId.replace(/\\/gu, "/").replace(/^\/+/u, "");
}

function assertUnambiguousPath(file: string, collisions: ReadonlySet<string>): void {
  if (!collisions.size) return;
  for (let prefix = file; prefix !== "."; prefix = path.posix.dirname(prefix)) {
    if (collisions.has(prefix)) {
      throw new McpError(BaseErrorCode.CONFLICT, "The selected vault path identity is ambiguous.", {
        reasonCode: PATH_NORMALIZATION_COLLISION,
      });
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiresObsidian(): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Base selection requires Obsidian.", {
    reasonCode: "base_query_requires_obsidian",
  });
}

function filterValueType(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string" ||
      typeof value === "number" && Number.isFinite(value)) return typeof value;
  return requiresObsidian();
}

function collectNoteComparisonKeys(expression: TargetExpression, keys: Set<string>): boolean {
  if (expression.kind !== "binary") return false;
  if (expression.operator === "&&") {
    return collectNoteComparisonKeys(expression.left, keys) && collectNoteComparisonKeys(expression.right, keys);
  }
  if (!["==", "!=", "<", "<=", ">", ">="].includes(expression.operator) ||
      expression.left.kind !== "reference" || expression.left.space !== "note" || expression.right.kind !== "literal") {
    return false;
  }
  keys.add(expression.left.key.toLowerCase());
  return true;
}

type CacheSelection = ((file: string, properties: Record<string, unknown>) => boolean) & {
  matchesFile?: (file: string) => boolean;
  propertyKeys?: ReadonlySet<string>;
  viewSort?: StoredSort[];
};

function cachedSelection(base: ParsedBase, request: BaseQueryRequest): CacheSelection {
  const propertyScan = isRecord(request.filter) && Object.keys(request.filter).length > 0;
  const evaluate = request.evaluate !== false;
  // Evaluated listings need native row selection and projection. An explicit
  // property scan can use cached Markdown if the stored criteria also qualify.
  if (evaluate && !propertyScan) return requiresObsidian();
  try {
    const selection = compileHeadlessBaseSelection(base.yaml, request.view, evaluate);
    if (selection.viewLimit !== undefined ||
        selection.viewSort.some(({ property, direction }, i) => {
          const sort = request.sort?.[i];
          return property !== sort?.prop || direction.toLowerCase() !== sort.dir;
        })) return requiresObsidian();
    const matches: CacheSelection = (file, properties) => {
      if (!selection.filterKeys.size) return true;
      try {
        return selection.matchesProperties(file, {
          has: key => Object.hasOwn(properties, key),
          read: key => {
            const names = Object.keys(properties).filter(name => name.toLowerCase() === key.toLowerCase());
            if (names.length > 1) return requiresObsidian();
            return names.length ? properties[names[0]!] : undefined;
          },
        });
      } catch (error) {
        if (error instanceof McpError && error.details?.reasonCode === "base_row_selection_requires_desktop") return requiresObsidian();
        throw error;
      }
    };
    matches.matchesFile = selection.matches;
    matches.propertyKeys = new Set([...selection.filterKeys, ...selection.properties
      .filter(property => !property.startsWith("file."))
      .map(property => property.replace(/^note\./u, ""))]);
    matches.viewSort = selection.viewSort;
    return matches;
  } catch (error) {
    if (!(error instanceof McpError) || error.details?.reasonCode !== "base_row_selection_requires_desktop") throw error;
  }

  // The target compiler also understands compound note comparisons. Admit
  // only property scans on plain table views, with no native ordering or formulas.
  if (!propertyScan) return requiresObsidian();
  const { program, viewIndex } = compileTargetBase(base.yaml, { view: request.view, evaluate: true });
  const view = Array.isArray(base.config.views) && base.config.views[viewIndex ?? -1];
  const storedKeys = new Set<string>();
  if (!program || program.formulas.size || !program.filters.length ||
      !program.filters.every(expression => collectNoteComparisonKeys(expression, storedKeys)) ||
      !isRecord(view) || Object.keys(view).some(key => !["name", "type", "filters"].includes(key))) {
    return requiresObsidian();
  }
  const matches: CacheSelection = (file, properties) => {
    const result = evaluateTargetRow(program, { file, properties }, requiresObsidian);
    if (result.status === "refused") return requiresObsidian();
    return result.status === "matched";
  };
  matches.propertyKeys = storedKeys;
  return matches;
}

export class LocalBasesService {
  private readonly vaultExclusionMatcher = createVaultExclusionMatcher(
    config.obsidianVaultExcludePatterns,
  );

  constructor(private readonly vaultCacheService: VaultCacheService) {}

  private async listParsedBases(collidingPaths?: Set<string>): Promise<ParsedBase[]> {
    await ensureCacheReady(this.vaultCacheService);
    const parsedBases: ParsedBase[] = [];
    const walk = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      if (collidingPaths) {
        for (const name of findSiblingPathCollisions(entries.map(entry => entry.name))) {
          const relative = path.relative(config.obsidianVaultPath!, path.join(directory, name));
          collidingPaths.add(normalizeVaultPathIdentity(normalizeBaseId(relative)));
        }
      }
      for (const entry of entries) {
        const absolutePath = path.join(directory, entry.name);
        const relativePathForPolicy = normalizeVaultRelativePath(
          path.relative(config.obsidianVaultPath!, absolutePath),
        );
        if (
          isVaultPathExcluded(relativePathForPolicy, this.vaultExclusionMatcher)
        ) {
          continue;
        }
        if (entry.isDirectory()) {
          await walk(absolutePath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".base")) continue;
        const relativePath = path
          .relative(config.obsidianVaultPath!, absolutePath)
          .replace(/\\/gu, "/");
        const content = await readFile(absolutePath, "utf8");
        const parsed = load(content);
        parsedBases.push({
          id: relativePath,
          path: relativePath,
          name: path.basename(relativePath, ".base"),
          yaml: content,
          config: isRecord(parsed) ? parsed : {},
        });
      }
    };

    if (!config.obsidianVaultPath) {
      return [];
    }
    await walk(config.obsidianVaultPath);

    return parsedBases.sort((a, b) => a.path.localeCompare(b.path));
  }

  private async getParsedBase(
    baseId: string,
    context: RequestContext,
    collidingPaths?: Set<string>,
  ): Promise<ParsedBase> {
    const normalized = normalizeBaseId(baseId);
    const bases = await this.listParsedBases(collidingPaths);
    const base = bases.find(
      (candidate) =>
        candidate.id === normalized ||
        candidate.path === normalized ||
        candidate.id.toLowerCase() === normalized.toLowerCase(),
    );
    if (!base) {
      throw new McpError(
        BaseErrorCode.NOT_FOUND,
        `Base not found in local fallback cache: ${baseId}`,
        context,
      );
    }
    return base;
  }

  async listBases(): Promise<BasesListResponse & { source: "local-fallback" }> {
    const bases: BaseSummary[] = (await this.listParsedBases()).map((base) => ({
      id: base.id,
      name: base.name,
      path: base.path,
    }));
    return {
      source: "local-fallback",
      bases,
    };
  }

  async getBaseSchema(
    baseId: string,
    context: RequestContext,
  ): Promise<
    BaseSchemaResponse & { source: "local-fallback"; limitations: string[] }
  > {
    const base = await this.getParsedBase(baseId, context);
    const propertiesConfig = isRecord(base.config.properties)
      ? base.config.properties
      : {};
    const formulasConfig = isRecord(base.config.formulas)
      ? base.config.formulas
      : {};
    const views = Array.isArray(base.config.views) ? base.config.views : [];
    const properties: BaseSchemaProperty[] = Object.entries(
      propertiesConfig,
    ).map(([key, value]) => ({
      key,
      kind: key.startsWith("formula.")
        ? "formula"
        : key.startsWith("file.")
          ? "file"
          : "note",
      displayName: isRecord(value) ? String(value.displayName ?? key) : key,
    }));
    for (const key of Object.keys(formulasConfig)) {
      properties.push({
        key: `formula.${key}`,
        kind: "formula",
        displayName: key,
      });
    }

    return {
      source: "local-fallback",
      id: base.id,
      path: base.path,
      name: base.name,
      properties,
      formulas: formulasConfig,
      filters: isRecord(base.config.filters) ? base.config.filters : undefined,
      views: views.filter(isRecord).map((view) => ({
        name: String(view.name ?? "Untitled"),
        type: String(view.type ?? "unknown"),
        limit: typeof view.limit === "number" ? view.limit : undefined,
        order: Array.isArray(view.order) ? view.order.map(String) : undefined,
        filters: isRecord(view.filters) ? view.filters : undefined,
      })),
      limitations: [
        "Local fallback parses .base YAML and cached Markdown frontmatter only.",
        "Obsidian formulas, plugin-specific filters, calculated properties, and UI view semantics are not evaluated.",
      ],
    };
  }

  async queryBase(
    baseId: string,
    request: BaseQueryRequest,
    context: RequestContext,
  ): Promise<
    Omit<BaseQueryResponse, "source" | "rows"> & {
      source: "local-fallback";
      rows: LocalBaseRow[];
      limitations: string[];
    }
  > {
    const filter = compileBaseQueryFilter(request.filter, false);
    if (filter.usesLiveCalls) return requiresObsidian();
    const filterKeys = new Map([...filter.references].map(ref => [ref, resolveBaseNoteProperty(ref) ?? requiresObsidian()]));
    const filterProperties = new Set(filterKeys.values());
    // A literal in the property table uses strict equality for proven scalars.
    // Groups and operators retain the existing column type checks.
    const propertyTable: Record<string, unknown> = isRecord(request.filter) ? request.filter : {};
    const literalEqualityKeys = new Set([...filterKeys].filter(([ref]) => {
      const expected = propertyTable[ref];
      return expected === null || typeof expected === "string" ||
        typeof expected === "boolean" || typeof expected === "number";
    }).map(([, key]) => key));
    const sort = (request.sort ?? []).map(({ prop, dir }) => ({
      key: resolveBaseNoteProperty(prop) ?? requiresObsidian(), dir,
    }));
    const requestKeys = new Set([...filterProperties, ...sort.map(({ key }) => key)]);
    const unknownKeys = new Set(requestKeys);
    const filterTypes = new Map<string, string>();
    const collidingPaths = new Set<string>();
    const base = await this.getParsedBase(baseId, context, collidingPaths);
    assertUnambiguousPath(normalizeVaultPathIdentity(base.path), collidingPaths);
    const selected = cachedSelection(base, request);
    const viewSort = selected.viewSort ?? [];
    const viewSortKeys = sort.slice(0, viewSort.length).map(({ key }) => key);
    const foldedKeys = new Set([...requestKeys, ...(selected.propertyKeys ?? [])].map(key => key.toLowerCase()));
    const root = await realpath(config.obsidianVaultPath!).catch(requiresObsidian);
    const settings = await readBaseExclusionSettings(root).catch(requiresObsidian);
    let isIgnored: ReturnType<typeof compileBaseExclusions>;
    try {
      isIgnored = compileBaseExclusions(settings);
    } catch {
      return requiresObsidian();
    }
    await ensureCacheReady(this.vaultCacheService);
    const filtered: OrderedRow[] = [];
    const nativeValues: number[][] = [];
    const entries = this.vaultCacheService.getEntriesByPrefix();
    for (const file of findSiblingPathCollisions(entries.map(entry => normalizeBaseId(entry.path)))) {
      collidingPaths.add(normalizeVaultPathIdentity(file));
    }
    const candidates = [];
    for (const entry of entries) {
      if (!entry.path.toLowerCase().endsWith(".md")) continue;
      const identity = normalizeVaultPathIdentity(normalizeBaseId(entry.path));
      if (isIgnored(identity)) continue;
      const inScope = selected.matchesFile?.(identity) !== false;
      if (inScope) assertUnambiguousPath(identity, collidingPaths);
      candidates.push({ entry, identity, inScope });
    }

    for (const { entry, identity, inScope } of candidates) {
      const cacheEntry = await this.vaultCacheService.getEntry(entry.path);
      if (!cacheEntry) return requiresObsidian();
      const parsed = readMarkdownFrontmatter(cacheEntry.content);
      const { frontmatter } = parsed;
      for (const key of unknownKeys) {
        if (Object.hasOwn(frontmatter, key)) unknownKeys.delete(key);
      }
      if (!inScope) continue;
      if (foldedKeys.size) proveBaseNoteProperties(cacheEntry.content, parsed, requiresObsidian, foldedKeys);
      const matchesRequest = () => filter.matches({ read: ref => frontmatter[filterKeys.get(ref)!] });
      try {
        if (!selected(identity, frontmatter)) continue;
      } catch (error) {
        if (!(error instanceof McpError) || error.details?.reasonCode !== "base_query_requires_obsidian" ||
            !filterProperties.size) throw error;
        // A proven request filter can discard a row even if a stored
        // comparison on that row would need the Desktop engine.
        for (const key of filterProperties) filterValueType(frontmatter[key]);
        if (!matchesRequest()) continue;
        throw error;
      }
      // Check every filter column even when a logical group could short-circuit.
      // An absent value is meaningful only once the column is known.
      for (const key of filterProperties) {
        const type = filterValueType(frontmatter[key]);
        if (type === undefined || literalEqualityKeys.has(key)) continue;
        if (filterTypes.has(key) && filterTypes.get(key) !== type) return requiresObsidian();
        filterTypes.set(key, type);
      }
      const viewValues = viewSortKeys.map(key => frontmatter[key]);
      if (!viewValues.every((value): value is number => typeof value === "number" && Number.isFinite(value))) {
        return requiresObsidian();
      }
      if (viewSort.length) nativeValues.push(viewValues);
      if (!matchesRequest()) continue;
      const sortValues = sort.map(({ key }) => frontmatter[key]);
      if (!sortValues.every((value): value is number => typeof value === "number" && Number.isFinite(value))) {
        return requiresObsidian();
      }

      const canonicalPath = "/" + identity;
      const name = path.posix.basename(identity, path.posix.extname(identity));
      filtered.push({
        file: {
          path: canonicalPath,
          name,
        },
        props: {
          ...frontmatter,
          "file.path": canonicalPath,
          "file.name": name,
          "file.ctime": entry.ctime,
          "file.mtime": entry.mtime,
          "file.size": entry.size,
        },
        sortValues,
        viewValues,
      });
    }
    if (unknownKeys.size) return requiresObsidian();
    if (settings !== await readBaseExclusionSettings(root).catch(requiresObsidian)) return requiresObsidian();

    const compare = (a: OrderedRow, b: OrderedRow) => {
      for (const [index, item] of sort.entries()) {
        const comparison = a.sortValues[index]! - b.sortValues[index]!;
        if (comparison) return item.dir === "desc" ? -comparison : comparison;
      }
      return 0;
    };
    filtered.sort(compare);
    try {
      establishNativeTieOrder(filtered, compare, viewSort, nativeValues, false);
    } catch (error) {
      if (error instanceof McpError) return requiresObsidian();
      throw error;
    }

    const limit = Math.min(Math.max(Math.trunc(request.limit ?? 50), 1), 500);
    const page = Math.min(Math.max(Math.trunc(request.page ?? 1), 1), 1_000_000);
    const start = (page - 1) * limit;
    const paged = filtered.slice(start, start + limit).map(({ file, props }) => ({ file, props }));

    return {
      source: "local-fallback",
      evaluate: false,
      total: filtered.length,
      page,
      rows: paged,
      limitations: [
        "Local fallback supports property tables, logical groups, simple comparisons, and truthy property filters.",
        "Stored row filters are checked. Formula values and calculated columns are unavailable.",
      ],
    };
  }
}
