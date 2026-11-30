import { findSiblingPathCollisions, indexVaultPathIdentities, normalizeVaultPathIdentity, refuseVaultPathCollision, PATH_NORMALIZATION_COLLISION, type VaultPathCollision } from "./vaultPathIdentity.js";
import path from "node:path";
import { lstat, readdir, readFile } from "node:fs/promises";
import { load } from "js-yaml";
import { config } from "./../config/index.js";
import { compileHeadlessBaseView, requiresObsidianBaseQuery, type BaseViewRow } from "./headlessBaseView.js";
import { MarkdownLinkResolver } from "./obsidianRestAPI/vaultCache/markdownLinkResolver.js";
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
import { isLocalBaseProperty } from "./localBaseFilter.js";
import { extractInlineTags } from "./markdownTags.js";
import { readMarkdownFrontmatter } from "./readMarkdownFrontmatter.js";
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
  yaml: string;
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

function readProperty(row: LocalBaseRow, prop: string): unknown {
  if (prop === "file.path") return row.file.path;
  if (prop === "file.name") return row.file.name;
  return row.props[prop];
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

  constructor(private readonly vaultCacheService: VaultCacheService,
    private readonly clock: () => Date = () => new Date()) {}

  private async scanVault() {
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
        if (isVaultPathExcluded(relativePathForPolicy, this.vaultExclusionMatcher, entry.isDirectory()) ||
          isVaultPathExcluded(normalizeVaultPathIdentity(relativePathForPolicy), this.vaultExclusionMatcher, entry.isDirectory())) {
          continue;
        }
        visiblePaths.push(relativePathForPolicy);
        if (entry.isDirectory()) {
          await walk(absolutePath);
          continue;
        }
        if (!entry.isFile()) continue;
        diskPaths.push(relativePathForPolicy);
      }
      collidingPaths.push(...findSiblingPathCollisions(visiblePaths));
    };

    if (config.obsidianVaultPath) await walk(config.obsidianVaultPath);
    return indexVaultPathIdentities(diskPaths, collidingPaths);
  }

  private async listParsedBases(inventory?: Awaited<ReturnType<LocalBasesService["scanVault"]>>): Promise<ParsedBase[]> {
    await ensureCacheReady(this.vaultCacheService);
    const vault = inventory ?? await this.scanVault();
    const definitions: ParsedBase[] = [];
    for (const [canonical, diskPath] of vault.paths) {
      if (!canonical.endsWith(".base")) continue;
      const collision = vault.collisionFor(canonical);
      const yaml = !collision && diskPath ? await readFile(path.join(config.obsidianVaultPath!, diskPath), "utf8") : "";
      let parsed: unknown;
      try {
        parsed = load(yaml);
      } catch {
        // A malformed definition must not prevent querying other Bases.
        parsed = {};
      }
      definitions.push({ id: canonical, path: canonical, name: path.posix.basename(canonical, ".base"),
        ...(collision ? { normalizationCollision: collision } : {}), config: isRecord(parsed) ? parsed : {}, yaml });
    }
    return definitions.sort((a, b) => a.path.localeCompare(b.path));
  }

  private async getParsedBase(
    baseId: string,
    context: RequestContext,
    inventory?: Awaited<ReturnType<LocalBasesService["scanVault"]>>,
  ): Promise<ParsedBase> {
    const normalized = normalizeBaseId(baseId);
    const bases = await this.listParsedBases(inventory);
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
        "Named table queries evaluate a supported subset of Bases expressions and ordering.",
      ],
    };
  }

  private async queryNamedView(
    baseId: string,
    request: BaseQueryRequest & { view: string; host_note?: string },
    context: RequestContext,
  ): Promise<BaseQueryResponse> {
    if (request.filter !== undefined) return requiresObsidianBaseQuery("request_filter");
    if (request.sort?.length) return requiresObsidianBaseQuery("request_sort");
    if (request.evaluate === false) return requiresObsidianBaseQuery("evaluate_false");

    const inventory = await this.scanVault();
    const base = await this.getParsedBase(baseId, context, inventory);
    const view = compileHeadlessBaseView(base.yaml, request.view, {
      host: request.host_note !== undefined, clock: this.clock(),
    });
    const resolver = MarkdownLinkResolver.fromPaths([...inventory.paths.keys()].map(relative => "/" + relative));
    const rows: Array<{ row: BaseQueryResponse["rows"][number]; sortKeys: unknown[] }> = [];
    const markdown = (relative: string) => relative.toLowerCase().endsWith(".md");
    let host: BaseViewRow | undefined;

    function makeRow(relative: string, mtime?: number, content?: ReturnType<typeof readMarkdownFrontmatter>,
      outgoing?: ReadonlySet<string>): BaseViewRow {
      const filePath = "/" + relative;
      const collision = inventory.collisionFor(relative);
      const keys = new Map<string, string | null>();
      for (const key of Object.keys(content?.frontmatter ?? {})) {
        const folded = key.toLowerCase();
        keys.set(folded, keys.has(folded) ? null : key);
      }
      let tags: string[] | undefined;
      let steps = 4096;
      const row: BaseViewRow = {
        path: relative,
        host,
        mtime: () => {
          if (collision) return refuseVaultPathCollision();
          return mtime ?? requiresObsidianBaseQuery("file.mtime");
        },
        resolveLink: link => {
          const target = resolver.resolve(filePath, link);
          if (target?.ambiguous) return requiresObsidianBaseQuery("ambiguous_link_target");
          if (target && inventory.collisionFor(target.path.slice(1))) return refuseVaultPathCollision();
          return target?.path ?? link;
        },
        file: link => {
          const matched = normalizeVaultPathIdentity(link.replace(/^\//u, ""));
          if (!inventory.paths.has(matched)) return null;
          if (inventory.collisionFor(matched)) return refuseVaultPathCollision();
          if (matched === relative) return row;
          return host?.path === matched ? host : makeRow(matched);
        },
        note: key => {
          if (collision) return refuseVaultPathCollision();
          if (!markdown(relative)) return null;
          if (!content) return requiresObsidianBaseQuery("file.properties");
          const found = keys.get(key.toLowerCase());
          if (found === null) return requiresObsidianBaseQuery("ambiguous_property");
          return found === undefined ? null : content.frontmatter[found];
        },
        hasProperty: key => {
          if (collision) return refuseVaultPathCollision();
          if (!markdown(relative)) return false;
          if (!content) return requiresObsidianBaseQuery("file.hasProperty");
          return Object.hasOwn(content.frontmatter, key);
        },
        tags: () => {
          if (collision) return refuseVaultPathCollision();
          if (!markdown(relative)) return [];
          if (!content) return requiresObsidianBaseQuery("file.hasTag");
          if (tags) return tags;
          const raw = content.frontmatter.tags;
          const propertyTags = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,\s]+/u) : [];
          tags = [...propertyTags.filter((tag): tag is string => typeof tag === "string"), ...extractInlineTags(content.body)]
            .map(tag => tag.replace(/^#/u, "").toLowerCase());
          return tags;
        },
        outgoing: () => {
          if (collision) return refuseVaultPathCollision();
          if (!markdown(relative)) return new Set<string>();
          return outgoing ?? requiresObsidianBaseQuery("file.hasLink");
        },
        spendFilterStep: () => {
          if (--steps < 0) requiresObsidianBaseQuery("filter");
        },
      };
      return row;
    }

    const linksFor = (diskPath: string) => view.usesLinks
      ? this.vaultCacheService.readFilesystemOutgoingTargets("/" + diskPath, context) : undefined;
    if (request.host_note !== undefined) {
      const relative = normalizeVaultPathIdentity(request.host_note.replace(/^\//u, ""));
      if (inventory.collisionFor(relative)) return refuseVaultPathCollision();
      const physical = inventory.paths.get(relative);
      if (!markdown(relative) || !physical) return requiresObsidianBaseQuery("this");
      const cached = await this.vaultCacheService.getEntry("/" + relative);
      if (!cached) return requiresObsidianBaseQuery("this");
      host = makeRow(relative, cached.mtime, readMarkdownFrontmatter(cached.content), await linksFor(physical));
    }
    for (const [relative, diskPath] of inventory.paths) {
      if (inventory.collisionFor(relative) || !diskPath) {
        if (view.matches(makeRow(relative))) refuseVaultPathCollision();
        continue;
      }
      const filePath = "/" + relative;
      const name = path.posix.basename(relative, markdown(relative) ? path.posix.extname(relative) : "");
      let mtime: number;
      let parsed: ReturnType<typeof readMarkdownFrontmatter> | undefined;
      if (markdown(relative)) {
        const cached = await this.vaultCacheService.getEntry(filePath);
        if (!cached) return requiresObsidianBaseQuery("file_inventory");
        parsed = readMarkdownFrontmatter(cached.content);
        mtime = cached.mtime;
      } else {
        const stat = await lstat(path.join(config.obsidianVaultPath!, diskPath));
        if (!stat.isFile()) return requiresObsidianBaseQuery("file_inventory");
        mtime = Math.round(stat.mtimeMs);
      }
      const frontmatter = parsed?.frontmatter ?? {};
      const input = makeRow(relative, mtime, parsed, parsed ? await linksFor(diskPath) : undefined);
      if (!view.matches(input)) continue;
      rows.push({
        sortKeys: view.sortKeys(input),
        row: {
          file: { path: filePath, name },
          props: { ...frontmatter, "file.path": filePath, "file.name": name, "file.mtime": mtime },
          computed: view.computed(input),
          values: view.values(input),
        },
      });
    }
    rows.sort(view.compare);

    const limit = Math.min(Math.max(request.limit ?? 50, 1), 500);
    const page = Math.max(request.page ?? 1, 1);
    const start = (page - 1) * limit;
    return {
      source: "local-fallback",
      mode: "base-view",
      evaluate: true,
      total: rows.length,
      page,
      rows: rows.slice(start, start + limit).map(({ row }) => row),
      limitations: ["Views use the files visible under the headless vault exclusion policy."],
    };
  }

  async queryBase(
    baseId: string,
    request: BaseQueryRequest & { property_only?: boolean; host_note?: string },
    context: RequestContext,
  ): Promise<BaseQueryResponse & {
    pathNormalizationCollisions?: VaultPathCollision[];
    pathNormalizationCollisionCount?: number;
  }> {
    const filter = compileBaseQueryFilter(request.filter, false);
    if (request.property_only !== true) {
      if (request.view) return this.queryNamedView(baseId, { ...request, view: request.view }, context);
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Name a supported Obsidian table view or request property_only: true.",
        { ...context, reasonCode: "base_query_requires_obsidian", feature: "named_view", retryable: false },
      );
    }
    if (request.host_note !== undefined) return requiresObsidianBaseQuery("this");
    await this.getParsedBase(baseId, context);
    const sort = request.sort ?? [];
    if (sort.some(({ prop }) => !isLocalBaseProperty(prop) || prop.startsWith("formula."))) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "Unsupported local Base query sort.",
        { ...context, reasonCode: "base_query_unsupported_local_input" },
      );
    }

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
      const { frontmatter } = readMarkdownFrontmatter(cacheEntry.content);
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

    const filtered = rows.filter((row) =>
      filter.matches({ read: (key) => readProperty(row, key) }),
    );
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
      mode: "property-scan",
      evaluate: false,
      total: filtered.length,
      page,
      rows: paged,
      ...(collisions.size ? {
        pathNormalizationCollisions: [...collisions.values()].slice(0, 25),
        pathNormalizationCollisionCount: collisions.size,
      } : {}),
      limitations: [
        "Rows and total describe cached Markdown notes matched by the request's property filter.",
        "Non-Markdown files are not listed.",
        "Local fallback supports property tables, logical groups, simple comparisons, and truthy property filters.",
        "Base filters, view rules (filters, grouping, order and limits), formulas and calculated properties are ignored.",
      ],
    };
  }
}
