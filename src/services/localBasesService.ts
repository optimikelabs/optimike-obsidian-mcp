import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { load } from "js-yaml";
import { config } from "./../config/index.js";
import { compileHeadlessBaseSelection } from "./headlessBaseSelectionCompiler.js";
import { compileTargetBase, type TargetExpression } from "./headlessTargetBaseCompiler.js";
import { evaluateTargetRow } from "./headlessTargetBaseEvaluator.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";
import { readMarkdownFrontmatter } from "./readMarkdownFrontmatter.js";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiresObsidian(): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Base selection requires Obsidian.", {
    reasonCode: "base_query_requires_obsidian",
  });
}

function isNoteComparison(expression: TargetExpression): boolean {
  if (expression.kind !== "binary") return false;
  if (expression.operator === "&&") return isNoteComparison(expression.left) && isNoteComparison(expression.right);
  return ["==", "!=", "<", "<=", ">", ">="].includes(expression.operator) &&
    expression.left.kind === "reference" && expression.left.space === "note" && expression.right.kind === "literal";
}

type CacheSelection = (file: string, properties: Record<string, unknown>) => boolean;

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
    return (file, properties) => {
      if (!selection.matches(file)) return false;
      if (!selection.filterKeys.size) return true;
      try {
        return selection.matchesProperties(normalizeVaultPathIdentity(file), {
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
  } catch (error) {
    if (!(error instanceof McpError) || error.details?.reasonCode !== "base_row_selection_requires_desktop") throw error;
  }

  // The target compiler also understands compound note comparisons. Admit
  // only property scans on plain table views, with no native ordering or formulas.
  if (!propertyScan) return requiresObsidian();
  const { program, viewIndex } = compileTargetBase(base.yaml, { view: request.view, evaluate: true });
  const view = Array.isArray(base.config.views) && base.config.views[viewIndex ?? -1];
  if (!program || program.formulas.size || !program.filters.length || !program.filters.every(isNoteComparison) ||
      !isRecord(view) || Object.keys(view).some(key => !["name", "type", "filters"].includes(key))) {
    return requiresObsidian();
  }
  return (file, properties) => {
    const result = evaluateTargetRow(program, { file, properties }, requiresObsidian);
    if (result.status === "refused") return requiresObsidian();
    return result.status === "matched";
  };
}

function readProperty(row: LocalBaseRow, prop: string): unknown {
  if (prop === "file.path") return row.file.path;
  if (prop === "file.name") return row.file.name;
  return Object.hasOwn(row.props, prop) ? row.props[prop] : undefined;
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

export class LocalBasesService {
  private readonly vaultExclusionMatcher = createVaultExclusionMatcher(
    config.obsidianVaultExcludePatterns,
  );

  constructor(private readonly vaultCacheService: VaultCacheService) {}

  private async listParsedBases(): Promise<ParsedBase[]> {
    await ensureCacheReady(this.vaultCacheService);
    const parsedBases: ParsedBase[] = [];
    const walk = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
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
  ): Promise<ParsedBase> {
    const normalized = normalizeBaseId(baseId);
    const bases = await this.listParsedBases();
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
    const base = await this.getParsedBase(baseId, context);
    const selected = cachedSelection(base, request);
    await ensureCacheReady(this.vaultCacheService);
    const filtered: LocalBaseRow[] = [];

    for (const entry of this.vaultCacheService.getEntriesByPrefix()) {
      if (!entry.path.toLowerCase().endsWith(".md")) continue;
      const cacheEntry = await this.vaultCacheService.getEntry(entry.path);
      if (!cacheEntry) return requiresObsidian();
      const { frontmatter } = readMarkdownFrontmatter(cacheEntry.content);
      const name = path.basename(entry.path, path.extname(entry.path));
      const row = {
        file: {
          path: entry.path,
          name,
        },
        props: {
          ...frontmatter,
          "file.path": entry.path,
          "file.name": name,
          "file.ctime": entry.ctime,
          "file.mtime": entry.mtime,
          "file.size": entry.size,
        },
      };
      if (filter.matches({ read: key => readProperty(row, key) }) && selected(normalizeBaseId(entry.path), frontmatter)) {
        filtered.push(row);
      }
    }

    const sort = request.sort ?? [];
    const sorted = [...filtered].sort((a, b) => {
      for (const item of sort) {
        const direction = item.dir === "desc" ? -1 : 1;
        const comparison = compareValues(
          readProperty(a, item.prop),
          readProperty(b, item.prop),
        );
        if (comparison !== 0) return comparison * direction;
      }
      return a.file.path.localeCompare(b.file.path);
    });

    const limit = Math.min(Math.max(request.limit ?? 50, 1), 500);
    const page = Math.max(request.page ?? 1, 1);
    const start = (page - 1) * limit;
    const paged = sorted.slice(start, start + limit);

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
