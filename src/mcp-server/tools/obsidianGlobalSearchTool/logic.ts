import path from "node:path/posix";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod/v3";
import {
  NoteJson,
  ObsidianRestApiService,
  SimpleSearchResult,
} from "../../../services/obsidianRestAPI/index.js";
import { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import type { DirectVaultFreshness } from "../../../services/headlessVaultReader.js";
import { projectSearchResponse } from "./projection.js";
import { scanOpenVaultFolder } from "../../../services/vaultFolderScan.js";
import { headlessSearchEnabled, headlessSearchError, searchHeadless } from "../../../services/headlessVaultSearch.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
// Import formatTimestamp utility
import { config } from "../../../config/index.js";
import {
  dateParser,
  formatTimestamp,
  logger,
  RequestContext,
  sanitizeInputForLogging,
} from "../../../utils/index.js";

// ====================================================================================
// Schema Definitions (Updated for Pagination, Match Limit, and Path Filter)
// ====================================================================================
const ObsidianGlobalSearchInputSchema = z
  .object({
    query: z
      .string()
      .min(1)
      .describe("The search query (text or regex pattern)."),
    searchInPath: z
      .string()
      .optional()
      .describe(
        "Optional vault-relative path to recursively search within (e.g., 'Notes/Projects'). If omitted, searches the entire vault.",
      ),
    contextLength: z
      .number()
      .int()
      .positive()
      .optional()
      .default(100)
      .describe("Characters of context around matches."),
    modified_since: z
      .string()
      .optional()
      .describe(
        "Filter files modified *since* this date/time (e.g., '2 weeks ago', '2024-01-15').",
      ),
    modified_until: z
      .string()
      .optional()
      .describe(
        "Filter files modified *until* this date/time (e.g., 'today', '2024-03-20 17:00').",
      ),
    useRegex: z
      .boolean()
      .optional()
      .default(false)
      .describe("Treat 'query' as regex. Defaults to false."),
    caseSensitive: z
      .boolean()
      .optional()
      .default(false)
      .describe("Perform case-sensitive search. Defaults to false."),
    pageSize: z
      .number()
      .int()
      .positive()
      .optional()
      .default(50)
      .describe("Maximum number of result files per page. Defaults to 50."),
    page: z
      .number()
      .int()
      .positive()
      .optional()
      .default(1)
      .describe("Page number of results to return. Defaults to 1."),
    maxMatchesPerFile: z
      .number()
      .int()
      .positive()
      .optional()
      .default(5)
      .describe("Maximum number of matches to show per file. Defaults to 5."),
    responseMode: z
      .enum(["detailed", "compact"])
      .optional()
      .default("compact")
      .describe(
        "Response shape. 'detailed' returns match snippets; 'compact' returns file-level hits with counts and metadata only.",
      ),
  })
  .describe(
    "Performs search across vault content using text or regex. Supports filtering by modification date, directory path, pagination, and limiting matches per file.",
  );

export const ObsidianGlobalSearchInputSchemaShape =
  ObsidianGlobalSearchInputSchema.shape;
export const HeadlessGlobalSearchInputSchemaShape = {
  ...ObsidianGlobalSearchInputSchemaShape,
  mode: z.enum(["exact", "ranked"]).optional().describe(
    "exact (default): literal text or JavaScript regex with line anchors. ranked: BM25F over text, filenames, aliases and headings, with case and accent folding. Ranked mode requires direct filesystem search in headless-readonly and cannot combine with useRegex or caseSensitive.",
  ),
  freshRead: z.boolean().optional().describe("Read all selected notes from disk. Requires direct filesystem search in headless-readonly."),
};

export type ObsidianGlobalSearchInput = z.infer<typeof ObsidianGlobalSearchInputSchema> & {
  mode?: "exact" | "ranked";
  freshRead?: boolean;
};

// ====================================================================================
// Response Structure Definition (Updated)
// ====================================================================================

export interface MatchContext {
  context: string;
  matchText?: string; // Made optional
  position?: number; // Made optional (Position relative to the start of the context snippet)
}

// Updated GlobalSearchResult to use formatted time strings and include numeric mtime for sorting
export interface GlobalSearchResult {
  diskPath?: string;
  score?: number;
  path: string;
  filename: string;
  matches: MatchContext[];
  matchCount: number;
  returnedMatchCount: number;
  modifiedTime: string; // Formatted string
  createdTime: string; // Formatted string
  numericMtime: number; // Numeric mtime for robust sorting
}

export interface CompactGlobalSearchResult {
  diskPath?: string;
  score?: number;
  path: string;
  filename: string;
  matchCount: number;
  modifiedTime: string;
  createdTime: string;
}

export interface HeadlessSearchMetadata {
  headlessRead: DirectVaultFreshness;
  scanStartedAt: number;
  mode?: "ranked";
  hybridSearch?: import("../../../services/headlessHybridSearch.js").HybridSearchProvenance;
}

export interface PartialSearchCoverage {
  partial: true;
  reason: "time_budget" | "candidate_limit" | "result_limit" | "file_scan_incomplete";
  source: "live" | "shared-cache";
  phase: "candidate_discovery" | "file_scan";
  candidatesScanned: number;
  candidatesDiscovered: number;
  candidatesKnown: number | null;
}

export interface ObsidianGlobalSearchResponse extends Partial<HeadlessSearchMetadata> {
  success: boolean;
  message: string;
  source?: PartialSearchCoverage["source"];
  results: Array<GlobalSearchResult | CompactGlobalSearchResult>;
  totalFilesFound: number; // Total files matching query *before* pagination
  totalMatchesFound: number; // Total matches across all found files *before* pagination
  currentPage: number;
  pageSize: number;
  totalPages: number;
  alsoFoundInFiles?: string[]; // At most 20 vault-relative paths, detailed mode only
  alsoFoundInFilesTotal?: number;
  hasMore: boolean;
  nextPage?: number;
  responseMode?: "detailed" | "compact";
  coverage?: PartialSearchCoverage;
}

// ====================================================================================
// Helper Function (findMatchesInContent - for Cache Fallback)
// ====================================================================================
function searchPattern(
  { query, useRegex, caseSensitive }: Pick<ObsidianGlobalSearchInput, "query" | "useRegex" | "caseSensitive">,
  multiline = false,
) {
  return {
    pattern: useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    flags: `g${useRegex && multiline ? "m" : ""}${caseSensitive ? "" : "i"}`,
  };
}

const NOTE_ANCHORS_HINT = " No match, but ^ and $ mark the start and end of the whole note in this search, not of each line. " +
  "To match lines, write (?:^|\\n) instead of ^ and (?=\\r?\\n|$) instead of $.";

/** True if the regex has an anchor that its author may expect to match at each line. */
function anchorsToNote(query: string): boolean {
  if (/\(\?[a-z]*m/.test(query)) return false;
  // Leaves out the line forms the hint gives, then escaped characters and character classes.
  return /[\^$]/.test(query.replace(/\^\|\\n|\\n\|\$|\\.|\[(?:\\.|[^\]\\])*\]/gs, ""));
}

// Removed lineNumber calculation and return
function findMatchesInContent(
  content: string,
  query: string,
  useRegex: boolean,
  caseSensitive: boolean,
  contextLength: number,
  context: RequestContext,
  { multiline = false, checkBudget }: { multiline?: boolean; checkBudget?: () => void } = {},
): MatchContext[] {
  const matches: MatchContext[] = [];
  let regex: RegExp;
  const operation = "findMatchesInContent";
  const opContext = { ...context, operation };
  try {
    const { pattern, flags } = searchPattern({ query, useRegex, caseSensitive }, multiline);
    regex = new RegExp(pattern, flags);
  } catch (e) {
    const errorMsg = `[${operation}] Invalid regex pattern.`;
    logger.error(errorMsg, opContext);
    throw new McpError(
      BaseErrorCode.VALIDATION_ERROR,
      "Invalid regex pattern.",
      opContext,
    );
  }
  let match;
  // Removed line number calculation logic
  while ((match = regex.exec(content)) !== null) {
    if (matches.length % 256 === 0) checkBudget?.();
    const matchIndex = match.index;
    const matchText = match[0];
    const startIndex = Math.max(0, matchIndex - contextLength);
    const endIndex = Math.min(
      content.length,
      matchIndex + matchText.length + contextLength,
    );
    const contextSnippet = content.substring(startIndex, endIndex);
    // Find position *within* the snippet for consistency with API fallback
    const positionInSnippet = matchIndex - startIndex;

    matches.push({
      // lineNumber removed
      context: contextSnippet,
      matchText: matchText, // Included for cache search
      position: positionInSnippet >= 0 ? positionInSnippet : 0, // Included for cache search
    });
    if (matchText.length === 0) regex.lastIndex++;
  }
  return matches;
}

// ====================================================================================
// Core Logic Function (API-First with Cache Fallback)
// ====================================================================================
const API_SEARCH_TIMEOUT_MS = config.obsidianApiSearchTimeoutMs;
const GLOBAL_SEARCH_BUDGET_MS = 40_000;
// Share of the budget kept for the cache fallback while live search has examined nothing.
const CACHE_FALLBACK_SHARE = 1 / 4;
// Share of the budget the vault folder scan may take before the search goes through Obsidian.
const FOLDER_SCAN_SHARE = 1 / 4;
const LIVE_READ_CONCURRENCY = 8;
const MAX_LIVE_SEARCH_CANDIDATES = 1_000;
const MAX_CACHE_MATCHING_FILES = 1_000;

const budgetExpired = new Error("Global search time budget expired");
const liveWindowExpired = new Error("Live search examined no note within its time window");

function withSearchSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export const processObsidianGlobalSearch = async (
  params: ObsidianGlobalSearchInput,
  context: RequestContext,
  obsidianService: ObsidianRestApiService | undefined,
  vaultCacheService: VaultCacheService | undefined,
  signal?: AbortSignal,
  budgetMs = GLOBAL_SEARCH_BUDGET_MS,
): Promise<ObsidianGlobalSearchResponse> => {
  const startedAt = performance.now();
  const operation = "processObsidianGlobalSearch";
  const opContext = { ...context, operation };
  const local = headlessSearchEnabled();
  if (!local) {
    if (params.mode === "ranked") throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "ranked_unavailable");
    if (params.freshRead) throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "fresh_read_unavailable");
    logger.info("Processing obsidian_global_search request (API-first).", {
      ...opContext,
      params: sanitizeInputForLogging(params),
    });

    // Validate before touching either backend: invalid regex must not become an empty success.
    findMatchesInContent("", params.query, params.useRegex, params.caseSensitive, params.contextLength, opContext);
  }
  let sinceDate: Date | null = null;
  let untilDate: Date | null = null;
  let strategyMessage = "";
  let allFilteredResults: GlobalSearchResult[] = []; // Store all results matching filters before pagination
  let totalMatchesCount = 0; // Total matches across all files before limiting per file

  // Normalize searchInPath: remove leading/trailing slashes and ensure it ends with a slash if not empty
  const searchPathPrefix = params.searchInPath
    ? params.searchInPath.replace(/^\/+|\/+$/g, "") +
      (params.searchInPath === "/" ? "" : "/")
    : ""; // Empty string means search entire vault

  // 1. Parse Date Filters
  const usesRestFirst = !local && obsidianService !== undefined;
  const dateFilterTooLong = (params.modified_since?.length ?? 0) > 200 ||
    (params.modified_until?.length ?? 0) > 200;
  if (!usesRestFirst && dateFilterTooLong) {
    throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "invalid_input");
  }
  const dateParseContext = { ...opContext, subOperation: "parseDates" };
  try {
    if (params.modified_since)
      sinceDate = await dateParser.parseToDate(
        params.modified_since,
        dateParseContext,
      );
    if (params.modified_until)
      untilDate = await dateParser.parseToDate(
        params.modified_until,
        dateParseContext,
      );
  } catch {
    if (!usesRestFirst) throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "invalid_input");
    const errMsg = "Invalid date format provided";
    logger.error(errMsg, dateParseContext);
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, errMsg, dateParseContext);
  }

  // REST search historically accepts unparseable dates as absent filters.
  function validateCacheOrHeadlessDates(): void {
    if (dateFilterTooLong ||
        (params.modified_since !== undefined && !sinceDate) ||
        (params.modified_until !== undefined && !untilDate) ||
        (sinceDate && untilDate && sinceDate > untilDate)) {
      throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "invalid_input");
    }
  }

  if (local) {
    validateCacheOrHeadlessDates();
    return searchHeadless(params, { sinceDate, untilDate }, signal);
  }

  const budget = new AbortController();
  const searchSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
  const timer = setTimeout(() => budget.abort(budgetExpired), Math.max(0, budgetMs - (performance.now() - startedAt)));
  function checkBudget(): void {
    if (performance.now() - startedAt >= budgetMs) budget.abort(budgetExpired);
    searchSignal.throwIfAborted();
  }
  // Regex and case-sensitive searches list the notes: Obsidian's simple search cannot run them.
  const listsNotes = params.useRegex || params.caseSensitive;
  const livePathPrefix = listsNotes && searchPathPrefix ? path.join(searchPathPrefix) : searchPathPrefix;
  // Every note path of a live search passes here before the note is read.
  const accepts = (notePath: string) => notePath.startsWith(livePathPrefix);
  const progress: Omit<PartialSearchCoverage, "partial" | "reason"> = {
    source: obsidianService ? "live" : "shared-cache",
    phase: "candidate_discovery",
    candidatesScanned: 0,
    candidatesDiscovered: 0,
    candidatesKnown: null,
  };

  let reachedLimit: "candidate_limit" | "result_limit" | undefined;
  let skippedCandidate = false;
  // A note within the date filter was read. candidatesScanned also counts the others.
  let examinedNote = false;

  function respond(reason?: PartialSearchCoverage["reason"]) {
    allFilteredResults.sort((a, b) => {
      return b.numericMtime - a.numericMtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    });
    const coverage = reason && { ...progress, reason, partial: true as const };
    const response = projectSearchResponse(params, allFilteredResults, totalMatchesCount, strategyMessage, undefined, coverage || undefined);
    // Only live search reads the anchors this way: the cache matches them at each line.
    if (progress.source === "live" && params.useRegex && !totalMatchesCount && anchorsToNote(params.query)) {
      response.message += NOTE_ANCHORS_HINT;
    }
    logger.info(`Global search processing completed. ${response.message}`, opContext);
    return { ...response, source: progress.source };
  }

  try {
    checkBudget();
    await scan();
    if (skippedCandidate && !examinedNote) {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Global search could not read any of the candidate notes.",
        { ...opContext, reasonCode: "global_search_unreadable" },
      );
    }
    return respond(reachedLimit ?? (skippedCandidate ? "file_scan_incomplete" : undefined));
  } catch (error) {
    if (signal?.aborted) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Global search cancelled.", { reasonCode: "cancelled" });
    }
    if (budget.signal.aborted) {
      if (examinedNote) return respond("time_budget");
      throw new McpError(
        BaseErrorCode.TIMEOUT,
        "Global search reached its time budget before it could examine a note.",
        { ...opContext, reasonCode: "global_search_timeout" },
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }

  async function scan() {
    if (obsidianService) {
      if (await scanFolder(obsidianService)) return;
      const liveWindow = new AbortController();
      const liveSignal = AbortSignal.any([searchSignal, liveWindow.signal]);
      const liveWindowMs = vaultCacheService ? budgetMs * (1 - CACHE_FALLBACK_SHARE) : Infinity;
      const closeLiveWindow = () => { if (!examinedNote) liveWindow.abort(liveWindowExpired); };
      const windowTimer = vaultCacheService &&
        setTimeout(closeLiveWindow, Math.max(0, liveWindowMs - (performance.now() - startedAt)));
      const checkLive = () => {
        checkBudget();
        // A blocked event loop can deliver a late read before the timer fires.
        if (performance.now() - startedAt >= liveWindowMs) closeLiveWindow();
        liveSignal.throwIfAborted();
      };
      try {
        await scanLive(obsidianService, liveSignal, checkLive);
        return;
      } catch (error) {
        checkBudget();
        strategyMessage += "API search failed or timed out. ";
        logger.warning("API search failed or timed out.", {
          ...opContext,
          failureCategory: error instanceof McpError ? error.code : "unknown",
        });
      } finally {
        clearTimeout(windowTimer);
      }
    }
    await scanCache();
  }

  /** Searches the files of the open vault directly; false leaves the search to Obsidian. */
  async function scanFolder(service: ObsidianRestApiService): Promise<boolean> {
    if (!config.obsidianVaultPath) return false;
    let found: Awaited<ReturnType<typeof scanOpenVaultFolder>>;
    try {
      found = await scanOpenVaultFolder(service, config.obsidianVaultPath, {
        accepts,
        entersDirectory: (directory) => directory.startsWith(livePathPrefix) || livePathPrefix.startsWith(directory),
        ...searchPattern(params),
        ...(!params.useRegex && { literal: params.query }),
        ...(!listsNotes && { words: params.query.toLowerCase().split(" ").filter(Boolean) }),
        snippets: params.maxMatchesPerFile,
        contextLength: params.contextLength,
        maxCandidates: MAX_LIVE_SEARCH_CANDIDATES,
      }, AbortSignal.any([searchSignal, AbortSignal.timeout(budgetMs * FOLDER_SCAN_SHARE)]));
    } catch {
      checkBudget();
      logger.debug("The vault folder cannot answer this search. Searching through Obsidian.", opContext);
      return false;
    }
    checkBudget();
    for (const { path: notePath, matches, matchCount, mtime, ctime } of found.notes) {
      if (matchesDateFilter(mtime)) addResult(notePath, matches, matchCount, mtime, ctime, opContext);
    }
    strategyMessage = `Searched the open vault folder, ${found.candidates} potential files. ` +
      `Processed ${allFilteredResults.length} files matching all filters. `;
    return true;
  }

  async function scanLive(service: ObsidianRestApiService, liveSignal: AbortSignal, checkLive: () => void) {
    const apiContext = { ...opContext, subOperation: "discoverLiveCandidates" };
    strategyMessage = `Attempting live API search with retries (timeout: ${API_SEARCH_TIMEOUT_MS / 1000}s per attempt). `;

    async function discoverCandidates(): Promise<SimpleSearchResult[]> {
      const attempt = new AbortController();
      const attemptSignal = AbortSignal.any([liveSignal, attempt.signal]);
      const timeout = setTimeout(() => attempt.abort(new Error("API search timed out")), API_SEARCH_TIMEOUT_MS);
      progress.candidatesDiscovered = 0;
      try {
        if (!listsNotes) {
          const candidates = await withSearchSignal(
            service.searchSimple(params.query, params.contextLength, apiContext, attemptSignal),
            attemptSignal,
          );
          return candidates.filter(({ filename }) => accepts(filename));
        }

        // Simple search cannot implement JavaScript regex/case semantics.
        const candidates: SimpleSearchResult[] = [];
        async function visit(directory: string): Promise<void> {
          attemptSignal.throwIfAborted();
          const names = await withSearchSignal(service.listFiles(directory, apiContext, attemptSignal), attemptSignal);
          for (const name of names) {
            checkBudget();
            attemptSignal.throwIfAborted();
            if (candidates.length > MAX_LIVE_SEARCH_CANDIDATES) return;
            const filename = path.join(directory === "/" ? "" : directory, name);
            if (name.endsWith("/")) await visit(filename);
            else if (name.toLowerCase().endsWith(".md") && accepts(filename)) {
              candidates.push({ filename, matches: [], score: 0 });
              progress.candidatesDiscovered++;
            }
          }
        }
        await visit(searchPathPrefix || "/");
        return candidates;
      } finally {
        clearTimeout(timeout);
      }
    }

    let candidates: SimpleSearchResult[];
    try {
      candidates = await discoverCandidates();
    } catch (error) {
      checkLive();
      logger.warning("API search attempt failed. Retrying.", apiContext);
      await delay(500, undefined, { signal: liveSignal });
      checkLive();
      candidates = await discoverCandidates();
    }
    checkLive();

    progress.phase = "file_scan";
    progress.candidatesDiscovered = candidates.length;
    // Enumeration stops as soon as it proves there is a candidate beyond the cap.
    progress.candidatesKnown = listsNotes && candidates.length > MAX_LIVE_SEARCH_CANDIDATES
      ? null : candidates.length;
    strategyMessage += `API search successful, returned ${candidates.length} potential files. `;
    const fetchContext = { ...opContext, subOperation: "fetchStatsForApiResults" };

    const selected = candidates.slice(0, MAX_LIVE_SEARCH_CANDIDATES);
    if (candidates.length > selected.length) reachedLimit = "candidate_limit";
    const agents = service.openReadConnections?.(LIVE_READ_CONCURRENCY);
    let next = 0;
    async function readCandidates(): Promise<void> {
      while (next < selected.length) {
        const { filename } = selected[next++]!;
        checkLive();
        let content: string;
        let mtime: number;
        let ctime: number;
        try {
          const note = await withSearchSignal(
            service.getFileContent(filename, "json", fetchContext, { signal: liveSignal, agents }),
            liveSignal,
          ) as NoteJson;
          checkLive();
          content = note.content;
          ({ mtime, ctime } = note.stat);
        } catch (error) {
          checkLive();
          skippedCandidate = true;
          progress.candidatesScanned++;
          logger.warning("Failed to fetch file stats. Skipping file.", {
            ...fetchContext,
            failureCategory: error instanceof McpError ? error.code : "unknown",
          });
          continue;
        }

        if (matchesDateFilter(mtime)) {
          collectMatches(filename, content, mtime, ctime, fetchContext);
          examinedNote = true;
        }
        progress.candidatesScanned++;
      }
    }
    try {
      // A lane only stops early when the search does: no lane outlives this scan.
      const lanes = await Promise.allSettled(Array.from({ length: LIVE_READ_CONCURRENCY }, readCandidates));
      for (const lane of lanes) if (lane.status === "rejected") throw lane.reason;
    } finally {
      agents?.close();
    }
    strategyMessage += `Processed ${allFilteredResults.length} files matching all filters. `;
  }

  async function scanCache() {
    progress.source = "shared-cache";
    progress.phase = "candidate_discovery";
    progress.candidatesKnown = null;
    progress.candidatesDiscovered = 0;
    progress.candidatesScanned = 0;
    allFilteredResults = [];
    totalMatchesCount = 0;
    reachedLimit = undefined;
    skippedCandidate = false;
    examinedNote = false;
    checkBudget();
    validateCacheOrHeadlessDates();

    if (vaultCacheService && !vaultCacheService.isReady()) {
      // The refresh belongs to the shared cache. Only this caller's wait is cancelled.
      if (vaultCacheService.getReadinessStatus() !== "building") {
        await withSearchSignal(vaultCacheService.buildVaultCache(), searchSignal);
      }
      if (vaultCacheService.getReadinessStatus() === "building") {
        await vaultCacheService.waitUntilReady(budgetMs, searchSignal);
      }
    }
    checkBudget();

    if (!vaultCacheService?.isReady()) {
      const stats = vaultCacheService?.getStats();
      const reason = vaultCacheService ? `is ${String(stats?.status ?? "not ready")}` : "is disabled";
      logger.error(`API search failed and cache ${reason}. Cannot perform search.`, { ...opContext, cacheStats: stats });
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        `Live API search failed and the cache ${reason}. Run obsidian_runtime_maintenance refresh_all or wait for cache readiness.`,
        { ...opContext, cacheStats: stats },
      );
    }

    strategyMessage += "Falling back to in-memory cache. ";
    const cacheContext = { ...opContext, subOperation: "searchCacheFallback" };
    const entries = vaultCacheService.getEntriesByPrefix(searchPathPrefix);
    progress.phase = "file_scan";
    progress.candidatesKnown = entries.length;
    progress.candidatesDiscovered = entries.length;

    for (const entry of entries) {
      checkBudget();
      if (matchesDateFilter(entry.mtime)) {
        try {
          const cached = await withSearchSignal(vaultCacheService.getEntry(entry.path), searchSignal);
          checkBudget();
          // A concurrent SQLite writer can supply a different content row.
          // Keep the search filters and timestamps tied to the inventory row.
          if (cached && (!config.obsidianHeadlessReadProvenance ||
              (cached.hash === entry.hash && cached.mtime === entry.mtime &&
                cached.ctime === entry.ctime && cached.size === entry.size))) {
            // Cache keys have a leading slash. Public search paths are vault-relative.
            const filePath = entry.path.replace(/^\//u, "");
            collectMatches(filePath, cached.content, entry.mtime, entry.ctime ?? entry.mtime, cacheContext, true);
            examinedNote = true;
          } else {
            skippedCandidate = true;
          }
        } catch (error) {
          checkBudget();
          skippedCandidate = true;
          logger.warning("Cached file matching failed. Skipping file.", {
            ...cacheContext,
            failureCategory: error instanceof McpError ? error.code : "unknown",
          });
        }
      }
      progress.candidatesScanned++;
      if (reachedLimit) break;
    }
    strategyMessage += `Searched ${progress.candidatesScanned} cached files, processed ${allFilteredResults.length} matching all filters. `;
  }

  function matchesDateFilter(mtime: number): boolean {
    return !(sinceDate && mtime < sinceDate.getTime()) &&
      !(untilDate && mtime > untilDate.getTime());
  }

  function collectMatches(
    filePath: string,
    content: string,
    mtime: number,
    ctime: number,
    matchContext: RequestContext,
    multiline = false,
  ): void {
    const matches = findMatchesInContent(content, params.query, params.useRegex,
      params.caseSensitive, params.contextLength, matchContext, { multiline, checkBudget });
    checkBudget();
    addResult(filePath, matches.slice(0, params.maxMatchesPerFile), matches.length, mtime, ctime, matchContext);
  }

  function addResult(
    filePath: string,
    limitedMatches: MatchContext[],
    matchCount: number,
    mtime: number,
    ctime: number,
    matchContext: RequestContext,
  ): void {
    if (!limitedMatches.length) return;
    if (progress.source === "shared-cache" && allFilteredResults.length === MAX_CACHE_MATCHING_FILES) {
      reachedLimit = "result_limit";
      return;
    }
    allFilteredResults.push({
      path: filePath,
      filename: path.basename(filePath),
      matches: limitedMatches,
      matchCount,
      returnedMatchCount: limitedMatches.length,
      modifiedTime: formatTimestamp(mtime, matchContext),
      createdTime: formatTimestamp(ctime, matchContext),
      numericMtime: mtime,
    });
    totalMatchesCount += matchCount;
  }
};
