
import { randomUUID } from "node:crypto";
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { parseToolInput } from "../../utils/internal/toolInputValidation.js";
import { requestContextService } from "../../utils/index.js";
import type { VaultCacheService } from "../obsidianRestAPI/vaultCache/index.js";
import { VaultFileService } from "../vaultFileService.js";
import { DEFAULT_VAULT_EXCLUDE_PATTERNS } from "../vaultExclusions.js";
import {
  OPERON_CONTRACT_VERSION, OPERON_PUBLIC_INPUT_MESSAGES, OPERON_SNAPSHOT_SCHEMA_VERSION,
  OperonCapabilitiesSchema, OperonQuerySchema, OperonRelationshipsSchema,
  FilesystemOperonFilterQuerySchema, filterOperonTasks, matchesOperonTaskPath, queryOperonSnapshot, resolveOperonPriorityStableId, stripOperonTaskProperties,
  type OperonSnapshotEnvelope, type OperonTask, type OperonRelationships, type OperonQuery,
} from "./contract.js";
import {
  digest, filesystemDateSources, filesystemTaskForRead, object, parseOperonMarkdown, projectFilesystemConfiguration,
  projectFilesystemTask, splitOperonList, supportsFilesystemField, type FilesystemConfiguration,
} from "./filesystemFormat.js";
import { compareSavedFilterIdentity, compileSavedFilter, localDate, savedFilterHeadlessProven } from "./filesystemFilters.js";
import type { ScheduleValueField } from "./filesystemScheduleValues.js";
import { OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED, OPERON_REFUSAL_MESSAGES, type OperonRefusalCode } from "./refusalCodes.js";

const baseLimitations = [
  "Reads reflect the synchronized copy and the shared cache, not Obsidian Desktop.",
  "Filesystem revisions bind to this authority. Active timers, native ranking and inferred runtime relationships require Desktop.",
];
const matchesPath = (path: string, scope: string) => path === scope || path.startsWith(scope + "/");

const configurationDifferences = [
  { field: "language", status: "disk", reason: "The settings retain the configured language while the Bridge may default to auto." },
  { field: "workflow.language", status: "disk", reason: "The workflow uses the stored language rather than the Bridge default." },
  { field: "keys.sync", status: "disk", reason: "Sync directions are persisted in mappings and omitted by the Developer API catalog." },
  { field: "keys", status: "disk", reason: "Stored mappings are retained alongside the seven fixed catalog fields. Desktop may validate mappings differently." },
  { field: "creation.fileTaskParentInlineTargetMode", status: "disk", reason: "The Bridge does not project the stored parent target mode." },
  { field: "creation.fileTaskParentFileTargetMode", status: "disk", reason: "The Bridge does not project the stored parent target mode." },
  { field: "creation.availableFileTaskTemplates.folder", status: "unknown", reason: "Desktop resolves eligible folder templates. The array includes the pipeline-derived built-in templates." },
  { field: "creation.availableFileTaskTemplates.name", status: "derived", reason: "Built-in template labels use the stored language when supported and may differ from the Desktop locale." },
  { field: "indexing.fullReindexOnStartup", status: "disk", reason: "The Bridge defaults this setting rather than reading its persisted value." },
  { field: "indexing.indexEventDebounceMs", status: "disk", reason: "The Bridge defaults the debounce rather than reading its persisted value." },
  { field: "docs.folder", status: "disk", reason: "The Bridge does not project the stored documentation folder." },
  { field: "docs.autoUpdateEnabled", status: "disk", reason: "The Bridge does not project the stored documentation update setting." },
  { field: "views.filters", status: "disk", reason: "Filters are reconstructed from synchronized settings. Operon 4.6 publishes policies.filters while Bridge 0.9.9 reads a top-level filters property." },
] as const;

function validTimeZone(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try { return new Intl.DateTimeFormat("en", { timeZone: value.trim() }).resolvedOptions().timeZone; }
  catch { return undefined; }
}

function resolveTimeZone(pluginZone?: unknown) {
  const zone = validTimeZone(config.operonTimeZone) ?? validTimeZone(pluginZone);
  // ICU may report Etc/Unknown when TZ is empty or invalid. It rejects that
  // identifier when passed back to a formatter as an explicit time zone.
  const serverZone = zone ? undefined :
    validTimeZone(process.env.TZ) ?? validTimeZone(new Intl.DateTimeFormat().resolvedOptions().timeZone);
  return {
    timeZone: zone ?? serverZone ?? "UTC",
    timeZoneSource: zone ? "configured" as const : "server" as const,
    ...(zone ? {} : {
      timeZoneWarning: serverZone
        ? "Operon is using the server's time zone."
        : "The server's time zone is unavailable. Operon is using UTC.",
    }),
  };
}

type ParsedFile = {
  hash: string;
  mtime: number;
  ctime: number;
  invalidFrontmatter: boolean;
  invalidFrontmatterId: string | null;
  unknownTaskInventory: boolean;
  unknownTaskEntries: { source: "file" | "inline"; id: string | null }[];
  unsupportedLinkTaskIds: (string | null)[];
  usesBirthtime: boolean;
  sourceDigest: string;
  tasks: { task: OperonTask; unsupportedScheduleFields: ReadonlySet<ScheduleValueField> }[];
};

function unavailable(
  reasonCode: OperonRefusalCode,
  message: string,
  details?: { retryable?: boolean; affectedNoteCount?: number },
): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, message, { reasonCode, ...details });
}

const readers = new WeakMap<VaultCacheService, FilesystemOperonService>();
export function configuredFilesystemOperonReads(): boolean {
  return config.operonHeadlessReads &&
    config.obsidianRuntimeMode.startsWith("headless-") &&
    config.obsidianCacheSource !== "rest";
}

export function filesystemOperonService(cache?: VaultCacheService): FilesystemOperonService {
  if (!cache) return new FilesystemOperonService();
  let reader = readers.get(cache);
  if (!reader) {
    reader = new FilesystemOperonService(cache);
    readers.set(cache, reader);
  }
  return reader;
}

export class FilesystemOperonService {
  private files = new Map<string, ParsedFile>();
  private configurationSignature: string | null = null;
  private sequence = 0;
  private readonly sessionId = randomUUID();
  private pending: ReturnType<FilesystemOperonService["read"]> | undefined;
  private clock = resolveTimeZone();
  private readonly errorProvenance = new WeakMap<object, ReturnType<FilesystemOperonService["provenance"]>>();

  constructor(private readonly cache?: VaultCacheService) {}

  provenance(error?: unknown): {
    source: "filesystem";
    freshness: unknown;
    cacheStatus: unknown;
    lastRefreshAt: unknown;
    lastRefreshCompletedAt: unknown;
    partial: boolean;
    timeZone: string;
    timeZoneSource: "configured" | "server";
    timeZoneWarning?: string;
  } {
    if (error && typeof error === "object") {
      const captured = this.errorProvenance.get(error);
      if (captured) return captured;
    }
    const stats = this.cache?.getStats();
    return {
      source: "filesystem" as const,
      freshness: stats?.freshness ?? "unknown",
      cacheStatus: stats?.status ?? "empty",
      lastRefreshAt: stats?.lastRefreshAt ?? null,
      lastRefreshCompletedAt: stats?.lastRefreshCompletedAt ?? null,
      partial: !this.cache?.isReady(),
      ...this.clock,
    };
  }

  private unavailableWithProvenance(
    reasonCode: OperonRefusalCode,
    message: string,
    provenance: ReturnType<FilesystemOperonService["provenance"]>,
    details?: { retryable?: boolean; affectedNoteCount?: number },
  ): never {
    const error = new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, message, { reasonCode, ...details });
    this.errorProvenance.set(error, provenance);
    throw error;
  }

  private async pluginData(name: string): Promise<Record<string, unknown> | null> {
    if (!config.obsidianVaultPath) return null;
    try {
      const file = await new VaultFileService().read(
        ".obsidian/plugins/operon/" + name,
        requestContextService.createRequestContext({ operation: "readFilesystemOperonConfiguration" }),
      );
      const parsed: unknown = JSON.parse(file.content.replace(/^\uFEFF/u, ""));
      if (parsed !== object(parsed)) throw new Error("invalid object");
      return object(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return unavailable("operon_filesystem_configuration_invalid", "The Operon plugin data could not be read as a JSON object inside this vault.");
    }
  }

  private async readSettings() {
    const data = await this.pluginData("data.json");
    let configuration: FilesystemConfiguration;
    let legacyWithoutPipelines = false;
    try {
      if (data && "taxonomy" in data && data.schemaVersion !== 2 && data.schemaVersion !== 3) {
        throw new Error("Unsupported package version");
      }
      if (data) {
        const packaged = data.schemaVersion === 2 || data.schemaVersion === 3;
        const pipelineList = packaged ? object(object(data.taxonomy).pipelines).pipelines : data.pipelines;
        legacyWithoutPipelines = data.schemaVersion !== 3 && pipelineList === undefined;
        if (!legacyWithoutPipelines && !Array.isArray(pipelineList)) throw new Error("Invalid Operon pipelines");
      }
      configuration = projectFilesystemConfiguration(data ?? {});
    } catch {
      return unavailable("operon_filesystem_configuration_invalid", "The Operon settings package uses an unsupported format.");
    }
    const settings = object(data?.settings ?? data);
    return { data, configuration, clock: resolveTimeZone(settings.timeZone ?? settings.timezone), legacyWithoutPipelines };
  }

  async configurationReadiness(): Promise<Record<string, unknown>> {
    const { data, legacyWithoutPipelines } = await this.readSettings();
    return { configured: Boolean(data) && !legacyWithoutPipelines,
      filesystemCache: this.cache?.getStats().refreshSource === "filesystem",
      ...(legacyWithoutPipelines && { degraded: true }) };
  }

  private async read(forceRefresh: boolean) {
    if (!this.cache) return unavailable("operon_filesystem_cache_unavailable", "Headless Operon reads require the shared vault cache.");
    if (forceRefresh) await this.cache.refreshCache(true);
    const refreshSource = this.cache.getStats().refreshSource;
    if (refreshSource !== "filesystem" && this.cache.isReady()) {
      return unavailable("operon_filesystem_cache_source_unverified", "Refresh the shared cache from the local filesystem before reading Operon.");
    }
    const [{ data, configuration, clock, legacyWithoutPipelines }, manifest] = await Promise.all([this.readSettings(), this.pluginData("manifest.json")]);
    const pinData = object(object(data?.state).pinnedTasks);
    const pinItems = pinData.itemsById ?? (await this.pluginData("state/pinned-tasks.json"))?.itemsById;
    this.clock = clock;
    const { timeZone } = clock;
    const version = typeof manifest?.version === "string" ? manifest.version : "unknown";
    const settingsSignature = "filesystem-sha256:" + digest(JSON.stringify([configuration, version, clock, legacyWithoutPipelines]));
    const previous = this.configurationSignature === settingsSignature ? this.files : new Map<string, ParsedFile>();
    const next = new Map<string, ParsedFile>();
    const paths = [...configuration.indexing.excludedFolders, configuration.creation.fileTaskTemplateFolder]
      .map(p => p.trim().replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, ""));
    const outsideInventory = (path: string) =>
      path.split("/").some(segment => segment.startsWith(".")) || paths.some(excluded => excluded && matchesPath(path, excluded));
    const now = Date.now();
    const tasks: OperonTask[] = [];
    const sourceDigests = new Map<OperonTask, string>();
    const unsupportedSchedules = new Map<OperonTask, ReadonlySet<ScheduleValueField>>();
    const invalidFrontmatter: string[] = [];
    const unknownTaskSyntaxPaths: string[] = [];
    const incompleteInventoryTasks: { path: string; source: "file" | "inline"; id: string | null }[] = [];
    let usesBirthtime = false;
    let unknownTaskInventory = false;
    const unsupportedLinkTasks: { path: string; id: string | null }[] = [];
    let missingEntry = false;
    const start = this.provenance();
    const entries = this.cache.getEntriesByPrefix();
    for (const entry of entries) {
      const path = entry.path.replace(/^\//u, "");
      if (outsideInventory(path)) continue;
      let parsed = previous.get(path);
      if (parsed?.hash !== entry.hash || parsed.mtime !== entry.mtime || parsed.ctime !== entry.ctime) {
        const content = await this.cache.getEntry(entry.path);
        if (!content || content.hash !== entry.hash || content.mtime !== entry.mtime || content.ctime !== entry.ctime) {
          missingEntry = true;
          continue;
        }
        const markdown = parseOperonMarkdown(content.content, path, configuration);
        let birthtime: number | undefined;
        if (markdown.tasks.some(task => task.line === null && !task.fields.datetimeCreated) && config.obsidianVaultPath) {
          birthtime = await new VaultFileService().readBirthtime(path,
            requestContextService.createRequestContext({ operation: "readOperonFileBirthtime" }),
          ).catch(() => undefined);
        }
        parsed = {
          hash: entry.hash, mtime: entry.mtime, ctime: entry.ctime,
          invalidFrontmatter: markdown.invalidFrontmatter,
          invalidFrontmatterId: markdown.invalidFrontmatterId,
          unknownTaskInventory: markdown.unknownTaskInventory,
          unknownTaskEntries: markdown.unknownTaskEntries,
          unsupportedLinkTaskIds: markdown.unsupportedLinkTaskIds,
          usesBirthtime: birthtime !== undefined,
          sourceDigest: markdown.tasks.length ? digest(content.content) : "",
          tasks: markdown.tasks.map(raw => {
            const task = projectFilesystemTask(raw, path, { mtime: entry.mtime, birthtime }, configuration, timeZone);
            return { task: { ...task, operonVersion: version }, unsupportedScheduleFields: raw.unsupportedScheduleFields };
          }),
        };
      }
      next.set(path, parsed);
      usesBirthtime ||= parsed.usesBirthtime;
      unknownTaskInventory ||= parsed.unknownTaskInventory;
      for (const id of parsed.unsupportedLinkTaskIds) unsupportedLinkTasks.push({ path, id });
      if (parsed.invalidFrontmatter) {
        invalidFrontmatter.push(path);
        incompleteInventoryTasks.push({ path, source: "file", id: parsed.invalidFrontmatterId });
      }
      if (parsed.unknownTaskInventory) unknownTaskSyntaxPaths.push(path);
      for (const item of parsed.unknownTaskEntries) incompleteInventoryTasks.push({ path, ...item });
      for (const { task, unsupportedScheduleFields } of parsed.tasks) {
        tasks.push(task);
        if (unsupportedScheduleFields.size) unsupportedSchedules.set(task, unsupportedScheduleFields);
        sourceDigests.set(task, parsed.sourceDigest);
      }
    }
    const changed = previous !== this.files || next.size !== previous.size ||
      [...next].some(([path, parsed]) => previous.get(path) !== parsed);
    this.files = next;
    this.configurationSignature = settingsSignature;
    if (changed) this.sequence++;
    const endStats = this.cache.getStats();
    const provenance = this.provenance();
    if (endStats.refreshSource === "rest") {
      return unavailable("operon_filesystem_cache_source_unverified", "Refresh the shared cache from the local filesystem before reading Operon.");
    }
    const currentEntries = this.cache.getEntriesByPrefix();
    const cacheChangedDuringRead = missingEntry || entries.length !== currentEntries.length ||
      entries.some((entry, index) => entry !== currentEntries[index]) ||
      start.lastRefreshAt !== provenance.lastRefreshAt;
    const cacheBuilding = provenance.cacheStatus === "empty" || provenance.cacheStatus === "building";
    const cacheError = !cacheBuilding && (provenance.cacheStatus === "error" || start.cacheStatus === "error");
    const transientCachePartial = cacheBuilding || cacheChangedDuringRead || (!cacheError && start.partial);
    const failedFileCount = typeof endStats.lastRefreshFailedFiles === "number" &&
      Number.isInteger(endStats.lastRefreshFailedFiles) && endStats.lastRefreshFailedFiles > 0
      ? endStats.lastRefreshFailedFiles : 0;
    // A custom exclusion pattern cannot be compared with a query scope: the
    // notes it hides may hold tasks in any scope, including any operonId.
    const customExclusions = config.obsidianVaultExcludePatterns.some(pattern =>
      !DEFAULT_VAULT_EXCLUDE_PATTERNS.includes(pattern));
    // Notes the cache failed to read. Only their paths are known, so a query
    // is refused when its scope can include them. Without a complete path
    // list, every query is refused.
    const reportedFailedPaths = cacheError
      ? (this.cache.getLastRefreshFailedPaths?.() ?? []).map(path => path.replace(/^\/+/u, ""))
      : [];
    const unreadablePaths = reportedFailedPaths.filter(path => !outsideInventory(path));
    const unreadableUnscoped = cacheError && (failedFileCount === 0 || reportedFailedPaths.length < failedFileCount);
    const unreadableInventory = unreadableUnscoped || unreadablePaths.length > 0;
    const permanentInventoryIncomplete = customExclusions || invalidFrontmatter.length > 0 || unknownTaskInventory;
    const inventoryIncomplete = unreadableInventory || permanentInventoryIncomplete;
    const baseFreshness = provenance.freshness;
    if (transientCachePartial || inventoryIncomplete) {
      provenance.partial = true;
      provenance.freshness = "uncertain";
    }
    const limitations = [...baseLimitations];
    if (!forceRefresh) {
      provenance.freshness = "uncertain";
      limitations.push("A cached snapshot can miss local changes since snapshotAt. Use forceRefresh to rescan.");
    }
    if (cacheError) {
      limitations.push(failedFileCount > 0
        ? `The shared vault cache failed to read ${failedFileCount} note(s). Reads whose scope can include them are refused. Retry with forceRefresh, or run operon_validate to inspect affected paths.`
        : "The shared vault cache refresh failed. Reads are refused. Retry with forceRefresh, or run operon_validate and check file permissions.");
    }
    if (config.obsidianVaultExcludePatterns.length) limitations.push("Shared-cache exclusions may omit notes within Operon's configured scope.");
    if (customExclusions) limitations.push("Custom vault exclusions can hide tasks in any scope. Operon task reads are refused while they are configured.");
    if (tasks.some(task => task.source === "file" && !task.dates.created)) limitations.push("A file task without a stored creation date or filesystem birthtime has dates.created=null.");
    if (unsupportedSchedules.size) limitations.push("Some stored appointment or estimate values could not be decoded. Queries using these values are refused.");
    if (unknownTaskInventory) limitations.push("A task uses stored syntax or values outside the filesystem decoder. The inventory is partial.");
    if (invalidFrontmatter.length) limitations.push("Invalid frontmatter prevents a complete task inventory.");
    if (usesBirthtime) limitations.push("A file-task creation time derived from the filesystem (birthtime, else inode change time) may reflect when synchronization created the local copy.");
    if (!data) limitations.push("Operon data.json is absent. Only canonical fields can be decoded. File checkbox state, workflow and saved-filter definitions require the plugin settings.");
    if (legacyWithoutPipelines) limitations.push("Legacy Operon data has no pipeline list. Workflow status resolution is unavailable.");
    const timestamp = typeof provenance.lastRefreshAt === "number" ? provenance.lastRefreshAt : now;
    const snapshot: OperonSnapshotEnvelope = {
      source: "filesystem", stale: provenance.partial || !forceRefresh,
      snapshotAt: new Date(timestamp).toISOString(), snapshotAgeMs: Math.max(0, now - timestamp),
      operonVersion: version, bridgeVersion: "unavailable", contractVersion: OPERON_CONTRACT_VERSION,
      snapshotSchemaVersion: OPERON_SNAPSHOT_SCHEMA_VERSION, settingsSignature, generation: this.sequence,
      capabilities: OperonCapabilitiesSchema.parse({
        status: true, configuration: Boolean(data), list: true, get: true, query: true, validate: true,
        relationships: true, filterQuery: configuration.views.filters.length > 0,
        create: false, update: false, transition: false, convert: false,
      }),
      tasks, limitations,
    };
    return {
      snapshot, configuration, provenance, baseFreshness,
      transientCachePartial, cacheError, failedFileCount, customExclusions, permanentInventoryIncomplete, inventoryIncomplete,
      unreadablePaths, unreadableUnscoped,
      invalidFrontmatter, unknownTaskSyntaxPaths, incompleteInventoryTasks,
      sourceDigests, unsupportedSchedules, legacyWithoutPipelines, unsupportedLinkTasks,
      pinned: pinItems && pinItems === object(pinItems) ? new Set(Object.entries(object(pinItems)).filter(([, item]) => object(item).pinned === true).map(([id]) => id)) : null,
    };
  }

  private async view(forceRefresh = false) {
    if (forceRefresh && this.pending) await this.pending.catch(() => undefined);
    if (this.pending) return this.pending;
    const pending = this.read(forceRefresh);
    this.pending = pending;
    try { return await pending; }
    finally { if (this.pending === pending) this.pending = undefined; }
  }

  /**
   * Refuses a read whose scope can include tasks missing from the local
   * inventory. inScope receives a path and, when known, the task source and ID.
   */
  private refuseIncompleteScope(
    view: Awaited<ReturnType<FilesystemOperonService["read"]>>,
    inScope: (path: string, source: "file" | "inline" | null, id: string | null) => boolean,
  ) {
    const refuse = (reasonCode: OperonRefusalCode, retryable: boolean, affectedNoteCount: number) =>
      this.unavailableWithProvenance(reasonCode, OPERON_REFUSAL_MESSAGES[reasonCode], view.provenance,
        { retryable, ...(affectedNoteCount > 0 ? { affectedNoteCount } : {}) });
    if (view.customExclusions) return refuse("operon_filesystem_inventory_incomplete", false, 0);
    const matchingIncomplete = view.incompleteInventoryTasks.filter(item => inScope(item.path, item.source, item.id));
    if (matchingIncomplete.length > 0) {
      return refuse("operon_filesystem_inventory_incomplete", false, new Set(matchingIncomplete.map(item => item.path)).size);
    }
    if (view.unreadableUnscoped) return refuse("operon_filesystem_note_unreadable", true, view.failedFileCount);
    const unreadable = view.unreadablePaths.filter(path => inScope(path, null, null));
    if (unreadable.length > 0) return refuse("operon_filesystem_note_unreadable", true, unreadable.length);
  }

  private refuseUnsupportedLinks(dependsOnLinkTasks: boolean) {
    if (dependsOnLinkTasks) {
      const reason = "operon_filesystem_task_link_unsupported";
      unavailable(reason, OPERON_REFUSAL_MESSAGES[reason]);
    }
  }

  private checkQueryFields(query: OperonQuery, view: Awaited<ReturnType<FilesystemOperonService["read"]>>) {
    const { configuration, snapshot, legacyWithoutPipelines, unsupportedSchedules } = view;
    const keys = [...Object.keys(query.fieldEquals ?? {}), ...Object.keys(query.fieldIncludes ?? {})];
    const requested = new Set([...keys, ...Object.keys(query.propertyEquals ?? {})]);
    for (const sort of query.sort ?? []) requested.add(sort.field);
    for (const range of query.dates ?? []) {
      requested.add(range.field === "created" ? "datetimeCreated" : range.field === "modified" ? "datetimeModified" : range.field);
    }
    const candidates = filterOperonTasks(snapshot.tasks, {
      sources: query.sources, operonIds: query.operonIds,
      pathIncludes: query.pathIncludes, pathExcludes: query.pathExcludes,
    });
    const search = Boolean(query.search?.trim());
    this.checkFileDates(candidates, requested, search);
    const needsWorkflow = query.statuses?.length || query.statusIds?.length || query.pipelines?.length || query.pipelineIds?.length ||
      query.checkboxes?.length || query.tiers?.length || query.priorities?.length ||
      query.sort?.some(sort => ["status", "pipeline", "priority", "tier"].includes(sort.field));
    if (needsWorkflow && (!snapshot.capabilities.configuration || legacyWithoutPipelines)) {
      return unavailable("operon_filesystem_filter_unsupported", "The fields in this query require Operon workflow settings.");
    }
    if (keys.some(key => !supportsFilesystemField(key, configuration)) ||
        Object.keys(query.propertyEquals ?? {}).some(key => !snapshot.tasks.some(task => Object.hasOwn(task.properties ?? {}, key)))) {
      return unavailable("operon_filesystem_filter_unsupported", "This query contains a field unavailable in the filesystem projection.");
    }
    if (candidates.some(task => [...(unsupportedSchedules.get(task) ?? [])].some(field => search || requested.has(field)))) {
      return unavailable(OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED, OPERON_REFUSAL_MESSAGES[OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED]);
    }
  }

  private checkFileDates(tasks: OperonTask[], fields: ReadonlySet<string>, search = false) {
    if (tasks.some(task => [...(filesystemDateSources.get(task.fields) ?? [])].some(field => search || fields.has(field)))) {
      return unavailable("operon_filesystem_filter_unsupported", "This query depends on task-file dates that can differ on the synchronized copy. Use the Desktop Bridge.");
    }
  }

  private checkDuplicates(tasks: OperonTask[]) {
    const ids = new Set<string>();
    for (const task of tasks) {
      if (ids.has(task.operonId)) {
        throw new McpError(BaseErrorCode.CONFLICT, "Multiple sources declare this Operon ID. Use the Desktop Bridge to resolve the inventory.", { reasonCode: "operon_filesystem_duplicate_id" });
      }
      ids.add(task.operonId);
    }
  }

  async query(input: unknown, signal?: AbortSignal) {
    const schema = OperonQuerySchema.strict().extend({
      dates: OperonQuerySchema.shape.dates.unwrap().element.strict().array().optional(),
      sort: OperonQuerySchema.shape.sort.unwrap().element.strict().array().optional(),
    });
    const query = parseToolInput(schema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    return this.queryPage(query, signal);
  }

  private async queryPage(query: OperonQuery, signal?: AbortSignal, single = false) {
    const view = await this.view(query.forceRefresh);
    signal?.throwIfAborted();
    if (view.transientCachePartial) {
      return this.unavailableWithProvenance(
        "operon_filesystem_cache_partial",
        OPERON_REFUSAL_MESSAGES.operon_filesystem_cache_partial,
        view.provenance,
        { retryable: true },
      );
    }
    this.refuseIncompleteScope(view, (path, source, id) =>
      (source === null || !query.sources?.length || query.sources.includes(source)) &&
      matchesOperonTaskPath(path, query) &&
      (id === null || !query.operonIds?.length || query.operonIds.includes(id)));
    this.refuseUnsupportedLinks((!query.sources?.length || query.sources.includes("inline")) &&
      view.unsupportedLinkTasks.some(({ path, id }) => matchesOperonTaskPath(path, query) &&
        (id === null || !query.operonIds?.length || query.operonIds.includes(id))));
    this.checkQueryFields(query, view);
    if (!single) this.checkDuplicates(view.snapshot.tasks);
    const projectedSnapshot = { ...view.snapshot, tasks: view.snapshot.tasks.map(filesystemTaskForRead) };
    const page = queryOperonSnapshot(projectedSnapshot, query);
    return {
      ...page,
      ...view.provenance,
      partial: false,
      stale: !query.forceRefresh,
      freshness: query.forceRefresh ? view.baseFreshness : "uncertain",
    };
  }

  async getTask(options: { operonId: string; includeProperties?: boolean; forceRefresh?: boolean }, signal?: AbortSignal) {
    const query = OperonQuerySchema.parse({
      operonIds: [options.operonId], includeProperties: options.includeProperties, forceRefresh: options.forceRefresh, limit: 2,
    });
    let page = await this.queryPage(query, signal, true);
    if (page.total === 0 && !options.forceRefresh) {
      page = await this.queryPage({ ...query, forceRefresh: true }, signal, true);
    }
    const { tasks, total, count: _count, cursor: _cursor, nextCursor: _next, hasMore: _more, snapshotSchemaVersion: _schema, ...metadata } = page;
    if (total > 1) throw new McpError(BaseErrorCode.CONFLICT, "Multiple sources declare this Operon ID.", { reasonCode: "operon_filesystem_duplicate_id" });
    if (total === 0) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The requested Operon task does not exist in the shared cache.");
    }
    return { ...metadata, task: tasks[0] };
  }

  async status(forceRefresh = false) {
    const { snapshot, provenance, legacyWithoutPipelines, unsupportedLinkTasks } = await this.view(forceRefresh);
    this.refuseUnsupportedLinks(unsupportedLinkTasks.length > 0);
    const { tasks, source: _source, stale, limitations, ...metadata } = snapshot;
    return { ok: !provenance.partial && snapshot.capabilities.configuration && !legacyWithoutPipelines, ...provenance, stale, snapshot: { ...metadata, taskCount: tasks.length }, limitations };
  }

  async configuration(forceRefresh = false) {
    const { snapshot, configuration, provenance, legacyWithoutPipelines } = await this.view(forceRefresh);
    if (!snapshot.capabilities.configuration) return unavailable("operon_filesystem_configuration_missing", "Operon data.json is absent from this vault copy.");
    const { contractVersion, stale, operonVersion, bridgeVersion, settingsSignature, limitations } = snapshot;
    return { ok: true, ...provenance, contractVersion, stale, operonVersion, bridgeVersion, settingsSignature, configuration, limitations,
      configurationDifferences: legacyWithoutPipelines ? [...configurationDifferences,
        { field: "workflow.pipelines", status: "unknown", reason: "Legacy Operon settings do not contain pipelines." },
      ] : configurationDifferences };
  }

  async querySavedFilter(input: unknown) {
    const query = parseToolInput(FilesystemOperonFilterQuerySchema, input, OPERON_PUBLIC_INPUT_MESSAGES);
    const view = await this.view(query.forceRefresh);
    const { snapshot, provenance, configuration, pinned, unsupportedSchedules, unsupportedLinkTasks } = view;
    const filter = configuration.views.filters.find(item => item.id === query.filterSetId);
    if (!snapshot.capabilities.configuration) return unavailable("operon_filesystem_configuration_missing", "Operon data.json is absent from this vault copy.");
    if (view.transientCachePartial) {
      return this.unavailableWithProvenance(
        "operon_filesystem_cache_partial",
        OPERON_REFUSAL_MESSAGES.operon_filesystem_cache_partial,
        provenance,
        { retryable: true },
      );
    }
    if (snapshot.operonVersion !== "4.6.0") {
      return unavailable("operon_filesystem_filter_unsupported", "The filesystem saved-filter evaluator is qualified for Operon 4.6.0. Use the Desktop Bridge for this version.");
    }
    if (!filter) throw new McpError(BaseErrorCode.NOT_FOUND, "No saved Operon filter has this ID in the synchronized settings.");
    const scope = query.scopePath?.replace(/\\/gu, "/").replace(/\/+$/u, "");
    this.refuseIncompleteScope(view, path => !scope || matchesPath(path, scope));
    this.refuseUnsupportedLinks(unsupportedLinkTasks.some(task => !scope || matchesPath(task.path, scope)));
    const now = new Date();
    let compiled: ReturnType<typeof compileSavedFilter>;
    // A scoped native query can use a different ancestor universe.
    // Qualify tree predicates only against a complete, unscoped inventory.
    this.checkDuplicates(snapshot.tasks);
    // As in operon_query_tasks, conditions are evaluated on the projected
    // tasks. A condition on an internal stored key is refused.
    try { compiled = compileSavedFilter(filter.definition, pinned, configuration, now,
      validTimeZone(config.operonTimeZone), query.scopePath ? undefined : snapshot.tasks.map(filesystemTaskForRead)); }
    catch { return unavailable("operon_filesystem_filter_unsupported", "This saved filter uses semantics unavailable in headless mode. Query it through the Desktop Bridge."); }
    // Serve only the logic, conditions and sorts whose local result matched native Operon captures.
    if (!savedFilterHeadlessProven(filter.definition)) {
      unavailable("operon_filesystem_desktop_required", OPERON_REFUSAL_MESSAGES.operon_filesystem_desktop_required, { retryable: false });
    }
    const candidates = scope ? snapshot.tasks.filter(task => matchesPath(task.path, scope)) : snapshot.tasks;
    this.checkFileDates(candidates, compiled.dateTimeFields);
    if (compiled.dateTimeFields.size && candidates.some(task =>
      [...(unsupportedSchedules.get(task) ?? [])].some(field => compiled.dateTimeFields.has(field)))) {
      return unavailable(OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED, OPERON_REFUSAL_MESSAGES[OPERON_FILESYSTEM_STORED_SCHEDULE_UNSUPPORTED]);
    }
    const tasks = candidates.map(filesystemTaskForRead).filter(compiled.predicate)
      .sort((a, b) => compiled.compare(a, b) || compareSavedFilterIdentity(a, b));
    const binding = digest(JSON.stringify([this.sessionId, snapshot.generation, snapshot.settingsSignature,
      query.filterSetId, query.scopePath, query.includeProperties, query.limit, localDate(now, provenance.timeZone), [...(pinned ?? [])].sort(),
    ])).slice(0, 24);
    const match = query.cursor && /^filesystem:([0-9a-f]{24}):(\d+)$/u.exec(query.cursor);
    if (query.cursor && (!match || match[1] !== binding || !Number.isSafeInteger(Number(match[2])))) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Use a saved-filter cursor from the same filesystem query and cache generation.");
    }
    const offset = match ? Number(match[2]) : 0;
    const page = tasks.slice(offset, offset + query.limit);
    const next = offset + page.length;
    const { tasks: _full, source: _source, ...metadata } = snapshot;
    return {
      ok: true, ...metadata, ...provenance,
      partial: false, stale: !query.forceRefresh,
      freshness: query.forceRefresh ? view.baseFreshness : "uncertain",
      total: tasks.length, count: page.length, cursor: String(offset),
      hasMore: next < tasks.length, ...(next < tasks.length ? { nextCursor: "filesystem:" + binding + ":" + next } : {}),
      tasks: query.includeProperties ? page : page.map(stripOperonTaskProperties),
    };
  }

  async validate(forceRefresh = false) {
    const {
      snapshot, invalidFrontmatter, unknownTaskSyntaxPaths, cacheError, customExclusions,
      provenance, legacyWithoutPipelines, unsupportedLinkTasks,
    } = await this.view(forceRefresh);
    this.refuseUnsupportedLinks(unsupportedLinkTasks.length > 0);
    const ids = new Set<string>();
    const violations: { severity: "P0" | "P1" | "P2"; code: string; operonId?: string; path?: string; target?: string }[] = [];
    for (const task of snapshot.tasks) {
      if (ids.has(task.operonId)) violations.push({ severity: "P0", code: "duplicate_operon_id", operonId: task.operonId, path: task.path });
      ids.add(task.operonId);
      if (snapshot.capabilities.configuration && !legacyWithoutPipelines && task.status && !task.pipeline) {
        violations.push({ severity: "P1", code: "unknown_workflow_status", operonId: task.operonId });
      }
    }
    if (!provenance.partial) for (const task of snapshot.tasks) {
      const targets = [
        ...(task.parentTask ? [["missing_parent_task", task.parentTask]] : []),
        ...task.blockedBy.map(id => ["missing_blocker_task", id]),
        ...task.blocking.map(id => ["missing_blocked_task", id]),
      ];
      for (const [code, target] of targets) if (!ids.has(target)) violations.push({ severity: "P2", code, operonId: task.operonId, target });
    }
    for (const path of invalidFrontmatter) violations.push({ severity: "P2", code: "invalid_frontmatter", path });
    for (const path of unknownTaskSyntaxPaths) violations.push({ severity: "P2", code: "unsupported_task_syntax", path });
    const failedPaths = this.cache?.getLastRefreshFailedPaths?.() ?? [];
    for (const path of failedPaths) violations.push({ severity: "P2", code: "unreadable_note", path });
    if (cacheError && failedPaths.length === 0) violations.push({ severity: "P2", code: "cache_refresh_error" });
    if (customExclusions) violations.push({ severity: "P2", code: "custom_vault_exclusions" });
    const summary = { P0: 0, P1: 0, P2: 0 };
    for (const violation of violations) summary[violation.severity]++;
    const { contractVersion, stale, snapshotAt, snapshotAgeMs, operonVersion, bridgeVersion, capabilities, limitations, generation, settingsSignature } = snapshot;
    return { ok: summary.P0 === 0 && !provenance.partial, ...provenance,
      contractVersion, stale, snapshotAt, snapshotAgeMs, operonVersion, bridgeVersion, capabilities,
      limitations, generation, settingsSignature, taskCount: snapshot.tasks.length, summary, violations };
  }

  private relationshipEnvelope(view: Awaited<ReturnType<FilesystemOperonService["read"]>>, result: object) {
    const { stale, contractVersion, capabilities, limitations, operonVersion, bridgeVersion, generation, settingsSignature } = view.snapshot;
    return {
      ok: true, operation: "relationships", ...view.provenance, stale, contractVersion, capabilities, limitations, operonVersion, bridgeVersion,
      result: {
        ok: true, kind: "relationship-result",
        contractVersion: 1, requestId: randomUUID(), freshness: {
          source: "source-file", coherence: view.provenance.partial ? "settling" : "unverified",
          observedAt: view.snapshot.snapshotAt, settled: !stale,
        },
        warnings: [], provenance: [], truncations: [],
        contextRevision: this.contextRevision(generation, settingsSignature),
        ...result,
      },
    };
  }

  private contextRevision(generation: number | null, settingsSignature: string | null) {
    return {
      index: { sessionId: this.sessionId, ramGeneration: generation, durable: { status: "unavailable" } },
      settingsFingerprint: settingsSignature, pinnedGeneration: null, activeTrackerGeneration: null,
      repeatSeriesRevision: null, projectSerialGeneration: null, projectSerialSignature: null,
    };
  }

  private context(view: Awaited<ReturnType<FilesystemOperonService["read"]>>, graph: TaskGraph, task: OperonTask) {
    const optional = (values: Record<string, string | null>) => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
    const { datetimeStart, datetimeEnd, created, modified, ...dates } = task.dates;
    const priorities = view.configuration.priorities.items;
    const priorityId = resolveOperonPriorityStableId(task.priority, priorities);
    const priority = priorityId ? priorities.find(item => item.id === priorityId) : undefined;
    return {
      identity: { operonId: task.operonId, validity: graph.duplicates.has(task.operonId) ? "duplicate" : "canonical", mutationAllowed: false },
      description: task.description, representation: task.source,
      locator: { representation: task.source, filePath: task.path, ...(task.line === null ? {} : { lineNumber: task.line - 1 }) },
      checkbox: task.checkbox,
      ...(task.pipelineId && task.statusId ? { workflow: {
        pipeline: { id: task.pipelineId, label: task.pipeline },
        status: { id: task.statusId, label: task.statusLabel },
      } } : {}),
      ...(priority ? { priority: { id: priority.id, label: priority.label } } : {}),
      dates: optional(dates), datetimes: optional({ start: datetimeStart, end: datetimeEnd, created, modified }),
      relationships: {
        ...(task.parentTask ? { parentOperonId: task.parentTask } : {}),
        childOperonIds: (graph.children.get(task.operonId) ?? []).slice(0, 100),
        blockingOperonIds: graph.targets(task.operonId, "blocking").slice(0, 100),
        blockedByOperonIds: graph.targets(task.operonId, "blocked-by").slice(0, 100),
        relatedOperonIds: graph.targets(task.operonId, "related").slice(0, 100),
      },
      recurrence: { repeating: task.recurrence?.repeating ?? false,
        ...optional({ seriesId: task.recurrence?.seriesId ?? null, occurrenceDate: task.recurrence?.occurrenceDate ?? null }) },
      tracker: { active: null, sessionCount: splitOperonList(task.fields.trackers).length },
      pinned: view.pinned?.has(task.operonId) ?? null,
      sourceRevision: { algorithm: "sha256", contentDigest: view.sourceDigests.get(task) },
      contextRevision: this.contextRevision(view.snapshot.generation, view.snapshot.settingsSignature),
    };
  }

  async relationships(input: unknown) {
    const q = parseToolInput(OperonRelationshipsSchema.strict(), input, OPERON_PUBLIC_INPUT_MESSAGES);
    const view = await this.view();
    this.refuseUnsupportedLinks(view.unsupportedLinkTasks.length > 0);
    if (view.transientCachePartial) {
      return this.unavailableWithProvenance(
        "operon_filesystem_cache_partial",
        OPERON_REFUSAL_MESSAGES.operon_filesystem_cache_partial,
        view.provenance,
        { retryable: true },
      );
    }
    // The graph can cross any note: every gap in the vault inventory applies.
    this.refuseIncompleteScope(view, () => true);
    if (view.inventoryIncomplete) {
      return this.unavailableWithProvenance(
        "operon_filesystem_inventory_incomplete",
        OPERON_REFUSAL_MESSAGES.operon_filesystem_inventory_incomplete,
        view.provenance,
        { retryable: false },
      );
    }
    this.checkDuplicates(view.snapshot.tasks);
    const graph = new TaskGraph(view.snapshot.tasks);
    if (graph.duplicates.has(q.operonId)) throw new McpError(BaseErrorCode.CONFLICT, "Multiple sources declare this Operon ID.", { reasonCode: "operon_filesystem_duplicate_id" });
    if (!graph.tasks.has(q.operonId)) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "The requested Operon task does not exist in the shared cache.");
    }
    const edges = graph.walk(q);
    const limited = edges.slice(0, q.limit);
    const ids = [...new Set([q.operonId, ...limited.flatMap(edge => [edge.sourceOperonId, edge.targetOperonId])])].slice(0, q.limit);
    return this.relationshipEnvelope(view, {
      relationships: { explicit: limited.filter(edge => edge.provenanceClass === "explicit"),
        derived: limited.filter(edge => edge.provenanceClass === "derived"), inferred: [] },
      tasks: [...ids].flatMap(id => {
        const task = graph.tasks.get(id);
        return task && !graph.duplicates.has(id) ? [this.context(view, graph, task)] : [];
      }),
      truncations: edges.length > limited.length ? [{ path: "relationships", actualCount: edges.length, returnedCount: limited.length, limit: q.limit }] : [],
    });
  }

}

type EdgeKind = NonNullable<OperonRelationships["kinds"]>[number];
type Edge = {
  kind: EdgeKind; sourceOperonId: string; targetOperonId: string;
  provenanceClass: "explicit" | "derived"; reason: string;
};

class TaskGraph {
  readonly tasks = new Map<string, OperonTask>();
  readonly duplicates = new Set<string>();
  readonly children = new Map<string, string[]>();
  private readonly edges = new Map<string, Edge[]>();

  constructor(tasks: OperonTask[]) {
    for (const task of tasks) {
      if (this.tasks.has(task.operonId)) this.duplicates.add(task.operonId);
      this.tasks.set(task.operonId, task);
    }
    for (const task of tasks) {
      const id = task.operonId;
      if (this.duplicates.has(id)) continue;
      if (task.parentTask) {
        const siblings = this.children.get(task.parentTask) ?? [];
        siblings.push(id);
        this.children.set(task.parentTask, siblings);
        this.add("parent", id, task.parentTask, "parentTask");
      }
      for (const target of task.blocking) this.add("blocking", id, target, "blocking");
      for (const target of task.blockedBy) this.add("blocked-by", id, target, "blockedBy");
      for (const target of splitOperonList(task.fields.related)) this.add("related", id, target, "related");
    }
    const inverses = { parent: "child", blocking: "blocked-by", "blocked-by": "blocking" } as const;
    for (const edges of [...this.edges.values()].map(edges => [...edges])) for (const edge of edges) {
      const inverse = inverses[edge.kind as keyof typeof inverses];
      if (inverse) this.add(inverse, edge.targetOperonId, edge.sourceOperonId, edge.reason, "derived");
    }
  }

  private add(kind: EdgeKind, sourceOperonId: string, targetOperonId: string, reason: string, provenanceClass: Edge["provenanceClass"] = "explicit") {
    const edges = this.edges.get(sourceOperonId) ?? [];
    if (edges.some(edge => edge.kind === kind && edge.targetOperonId === targetOperonId)) return;
    edges.push({ kind, sourceOperonId, targetOperonId, provenanceClass, reason });
    this.edges.set(sourceOperonId, edges);
  }

  targets(id: string, kind: EdgeKind) {
    return (this.edges.get(id) ?? []).filter(edge => edge.kind === kind).map(edge => edge.targetOperonId);
  }

  walk(query: OperonRelationships) {
    const kinds = new Set(query.kinds);
    const edges: Edge[] = [];
    const seen = new Set([query.operonId]);
    let layer = [query.operonId];
    for (let depth = 0; depth < query.depth && layer.length; depth++) {
      const next = [];
      for (const id of layer) for (const edge of this.edges.get(id) ?? []) {
        if (!kinds.size || kinds.has(edge.kind)) edges.push(edge);
        if (seen.has(edge.targetOperonId) || this.duplicates.has(edge.targetOperonId)) continue;
        seen.add(edge.targetOperonId);
        next.push(edge.targetOperonId);
      }
      layer = next;
    }
    const root = query.operonId;
    const addDerived = (kind: EdgeKind, targetOperonId: string, reason: string) => {
      if (!kinds.size || kinds.has(kind)) edges.push({ kind, sourceOperonId: root, targetOperonId, provenanceClass: "derived", reason });
    };
    const parents = new Set([root]);
    let parent = this.tasks.get(root)?.parentTask;
    for (let depth = 0; depth < query.depth && parent && !parents.has(parent); depth++) {
      parents.add(parent);
      addDerived("ancestor", parent, "parentTask");
      parent = this.tasks.get(parent)?.parentTask;
    }
    let descendants = [root];
    const members = new Set(descendants);
    for (let depth = 0; depth < query.depth && descendants.length; depth++) {
      descendants = descendants.flatMap(id => this.children.get(id) ?? []).filter(id => {
        if (members.has(id)) return false;
        members.add(id);
        addDerived("project-member", id, "parentTask");
        return true;
      });
    }
    return edges;
  }
}
