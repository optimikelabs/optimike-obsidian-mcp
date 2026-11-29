import { findSiblingPathCollisions, indexVaultPathIdentities, normalizeVaultPathIdentity, PATH_NORMALIZATION_COLLISION, type VaultPathCollision } from "./vaultPathIdentity.js";
import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { load } from "js-yaml";
import { config } from "./../config/index.js";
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
  normalizationCollision?: VaultPathCollision;
  path: string;
  name: string;
  config: Record<string, unknown>;
};

type LocalBaseRow = {
  file: {
    normalizationCollision?: VaultPathCollision;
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
  return normalizeVaultPathIdentity(baseId.replace(/\\/gu, "/").replace(/^\/+/u, ""));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractFrontmatter(content: string): Record<string, unknown> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u);
  if (!match) return {};
  try {
    const parsed = load(match[1]);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readProperty(row: LocalBaseRow, prop: string): unknown {
  if (prop === "file.path") return row.file.path;
  if (prop === "file.name") return row.file.name;
  if (prop.startsWith("file.")) return row.props[prop];
  return row.props[prop];
}

function scalarMatches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(actual)) {
    return actual.map(String).includes(String(expected));
  }
  return actual === expected;
}

function matchesFilter(
  row: LocalBaseRow,
  filter: Record<string, unknown>,
): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    const actual = readProperty(row, key);
    if (Array.isArray(expected)) {
      if (!expected.some((item) => scalarMatches(actual, item))) {
        return false;
      }
      continue;
    }
    if (isRecord(expected)) {
      for (const [operator, value] of Object.entries(expected)) {
        if (operator === "eq" && !scalarMatches(actual, value)) return false;
        if (operator === "ne" && scalarMatches(actual, value)) return false;
        if (
          operator === "contains" &&
          !String(actual ?? "").includes(String(value))
        ) {
          return false;
        }
        if (
          operator === "in" &&
          (!Array.isArray(value) ||
            !value.some((item) => scalarMatches(actual, item)))
        ) {
          return false;
        }
        if (operator === "gt" && !(Number(actual) > Number(value)))
          return false;
        if (operator === "gte" && !(Number(actual) >= Number(value)))
          return false;
        if (operator === "lt" && !(Number(actual) < Number(value)))
          return false;
        if (operator === "lte" && !(Number(actual) <= Number(value)))
          return false;
      }
      continue;
    }
    if (!scalarMatches(actual, expected)) {
      return false;
    }
  }
  return true;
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
    const diskPaths: string[] = [];
    const collidingPaths: string[] = [];
    const walk = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      const visiblePaths: string[] = [];
      for (const entry of entries) {
        const absolutePath = path.join(directory, entry.name);
        const relativePathForPolicy = normalizeVaultRelativePath(
          path.relative(config.obsidianVaultPath!, absolutePath),
        );
        if (
          isVaultPathExcluded(relativePathForPolicy, this.vaultExclusionMatcher) ||
          isVaultPathExcluded(normalizeVaultPathIdentity(relativePathForPolicy), this.vaultExclusionMatcher)
        ) {
          continue;
        }
        visiblePaths.push(relativePathForPolicy);
        if (entry.isDirectory()) {
          await walk(absolutePath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".base")) continue;
        diskPaths.push(relativePathForPolicy);
      }
      collidingPaths.push(...findSiblingPathCollisions(visiblePaths));
    };

    if (!config.obsidianVaultPath) {
      return [];
    }
    await walk(config.obsidianVaultPath);

    const inventory = indexVaultPathIdentities(diskPaths, collidingPaths);
    const definitions: ParsedBase[] = [];
    for (const [canonical, diskPath] of inventory.paths) {
      const collision = inventory.collisionFor(canonical);
      const parsed = !collision && diskPath ? load(await readFile(path.join(config.obsidianVaultPath, diskPath), "utf8")) : {};
      definitions.push({ id: canonical, path: canonical, name: path.posix.basename(canonical, ".base"),
        ...(collision ? { normalizationCollision: collision } : {}), config: isRecord(parsed) ? parsed : {} });
    }
    return definitions.sort((a, b) => a.path.localeCompare(b.path));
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
    if (base.normalizationCollision) {
      throw new McpError(BaseErrorCode.CONFLICT, "Multiple disk entries share this NFC Base path.",
        { ...context, reasonCode: PATH_NORMALIZATION_COLLISION });
    }
    return base;
  }

  async listBases(): Promise<BasesListResponse & { source: "local-fallback" }> {
    const bases: BaseSummary[] = (await this.listParsedBases()).map((base) => ({
      id: base.id,
      name: base.name,
      path: base.path,
      ...(base.normalizationCollision ? { normalizationCollision: base.normalizationCollision } : {}),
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
      ...(base.normalizationCollision ? { normalizationCollision: base.normalizationCollision } : {}),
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
      pathNormalizationCollisions?: VaultPathCollision[];
      pathNormalizationCollisionCount?: number;
      limitations: string[];
    }
  > {
    await this.getParsedBase(baseId, context);
    await ensureCacheReady(this.vaultCacheService);
    const rows: LocalBaseRow[] = [];
    const collisions = new Map<string, VaultPathCollision>();

    for (const entry of this.vaultCacheService.getEntriesByPrefix()) {
      if (!entry.path.endsWith(".md")) continue;
      if (entry.normalizationCollision) {
        const collision = entry.normalizationCollision;
        collisions.set(collision.path, collision);
        if (!request.filter) rows.push({
          file: { path: entry.path, name: path.posix.basename(entry.path, ".md"),
            normalizationCollision: entry.normalizationCollision },
          props: {},
        });
        continue;
      }
      const cacheEntry = await this.vaultCacheService.getEntry(entry.path);
      if (!cacheEntry) continue;
      const frontmatter = extractFrontmatter(cacheEntry.content);
      rows.push({
        file: {
          path: entry.path,
          name: path.basename(entry.path, ".md"),
        },
        props: {
          ...frontmatter,
          "file.path": entry.path,
          "file.name": path.basename(entry.path, ".md"),
          "file.ctime": entry.ctime,
          "file.mtime": entry.mtime,
          "file.size": entry.size,
        },
      });
    }

    const filtered = request.filter
      ? rows.filter((row) => matchesFilter(row, request.filter!))
      : rows;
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
      ...(collisions.size ? {
        pathNormalizationCollisions: [...collisions.values()].slice(0, 25),
        pathNormalizationCollisionCount: collisions.size,
      } : {}),
      limitations: [
        "Local fallback supports direct equality plus simple eq/ne/in/contains/gt/gte/lt/lte filters.",
        "Base-level filters, view filters, formulas, and calculated properties are not evaluated.",
      ],
    };
  }
}
