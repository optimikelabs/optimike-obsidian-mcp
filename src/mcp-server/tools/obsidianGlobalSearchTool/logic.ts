import { normalizeVaultPathIdentity, type VaultPathCollision } from "../../../services/vaultPathIdentity.js";
import path from "node:path/posix";
import { z } from "zod/v3";
import {
  NoteJson,
  ObsidianRestApiService,
  SimpleSearchResult,
} from "../../../services/obsidianRestAPI/index.js";
import { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import { getLexicalIndex, lexicalSnippets, queryTerms, rankLexical } from "../../../services/rankedVaultSearch.js";
import { addLiveDiskPaths } from "../../../utils/obsidian/liveDiskPaths.js";
// Import formatTimestamp utility
import { config } from "../../../config/index.js";
import {
  dateParser,
  formatTimestamp,
  logger,
  RequestContext,
  retryWithDelay,
  sanitizeInputForLogging,
} from "../../../utils/index.js";

// ====================================================================================
// Schema Definitions (Updated for Pagination, Match Limit, and Path Filter)
// ====================================================================================
const MAX_PAGE_SIZE = 500;
export const PAGE_SIZE_LIMIT_MESSAGE = `Use at most ${MAX_PAGE_SIZE} result files per page.`;

export const ObsidianGlobalSearchInputSchema = z
  .object({
    query: z
      .string()
      .min(1)
      .describe("The search query (text or regex pattern)."),
    mode: z.enum(["exact", "ranked"]).default("exact").optional().describe(
      "exact: existing substring or regex search, newest first. ranked: BM25 relevance over cached note text, titles, aliases and headings. Uses case and accent folding; incompatible with useRegex or caseSensitive.",
    ),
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
      .max(MAX_PAGE_SIZE, PAGE_SIZE_LIMIT_MESSAGE)
      .optional()
      .default(50)
      .describe("Maximum number of result files per page (up to 500). Defaults to 50."),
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
export type ObsidianGlobalSearchInput = z.infer<
  typeof ObsidianGlobalSearchInputSchema
>;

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
  path: string;
  diskPath?: string;
  filename: string;
  matches: MatchContext[];
  matchCount: number;
  returnedMatchCount: number;
  modifiedTime: string; // Formatted string
  createdTime: string; // Formatted string
  numericMtime: number; // Numeric mtime for robust sorting
  score?: number;
}

export interface CompactGlobalSearchResult {
  path: string;
  diskPath?: string;
  filename: string;
  matchCount: number;
  modifiedTime: string;
  createdTime: string;
  score?: number;
}

// Added alsoFoundInFiles
function compactSearchResult(result: GlobalSearchResult | CompactGlobalSearchResult): CompactGlobalSearchResult {
  const { path, filename, matchCount, modifiedTime, createdTime, diskPath, score } = result;
  return { path, filename, matchCount, modifiedTime, createdTime, ...(diskPath === undefined ? {} : { diskPath }),
    ...(score === undefined ? {} : { score }) };
}

export interface ObsidianGlobalSearchResponse {
  liveSearchReuse: { reused: true; ageMs: number } | { reused: false };
  success: boolean;
  message: string;
  results: Array<GlobalSearchResult | CompactGlobalSearchResult>;
  pathNormalizationCollisions?: VaultPathCollision[];
  pathNormalizationCollisionCount?: number;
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
  mode?: "ranked";
}

// ====================================================================================
// Content matching for live and cached notes
// ====================================================================================
// Removed lineNumber calculation and return
function findMatchesInContent(
  content: string,
  query: string,
  useRegex: boolean,
  caseSensitive: boolean,
  contextLength: number,
  context: RequestContext,
): MatchContext[] {
  const matches: MatchContext[] = [];
  let regex: RegExp;
  const operation = "findMatchesInContent";
  const opContext = { ...context, operation };
  try {
    const flags = `g${caseSensitive ? "" : "i"}`;
    regex = useRegex
      ? new RegExp(query, `${flags}m`)
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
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
export interface LiveSearchScan {
  results: GlobalSearchResult[];
  totalMatches: number;
  complete: boolean;
  message: string;
}

function compareSearchResults(a: GlobalSearchResult, b: GlobalSearchResult): number {
  return b.numericMtime - a.numericMtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

// Free-form dates depend on the time of each call. Cache only explicit ISO dates.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u;

async function scanLiveSearch(
  params: ObsidianGlobalSearchInput,
  opContext: RequestContext,
  obsidianService: ObsidianRestApiService,
  searchPathPrefix: string,
  sinceDate: Date | null,
  untilDate: Date | null,
): Promise<LiveSearchScan> {
  const allFilteredResults: GlobalSearchResult[] = [];
  let totalMatchesCount = 0;
  let incompleteLiveSearch = false;
  let strategyMessage = `Attempting live API search with retries (timeout: ${API_SEARCH_TIMEOUT_MS / 1000}s per attempt). `;
  const apiSearchContext = {
    ...opContext,
    subOperation: "searchApiSimpleWithRetry",
  };

  const apiResults: SimpleSearchResult[] = await retryWithDelay(
    async () => {
      logger.info("Searching live content candidates.", apiSearchContext);
      let expired = false;
      const searchAttempt = async (): Promise<SimpleSearchResult[]> => {
        // The simple-search endpoint does not implement JavaScript regex/case
        // semantics. Enumerate live Markdown candidates for those modes instead.
        if (params.useRegex || params.caseSensitive) {
          const candidates: SimpleSearchResult[] = [];
          const visit = async (directory: string): Promise<void> => {
            if (expired) return;
            const names = await obsidianService.listFiles(directory, apiSearchContext);
            for (const name of names) {
              // A delayed read may finish after the timeout/cache fallback.
              // Do not let an expired attempt dispatch more directory reads.
              if (expired) return;
              const filename = path.join(directory === "/" ? "" : directory, name);
              if (name.endsWith("/")) await visit(filename);
              else if (name.toLowerCase().endsWith(".md")) candidates.push({ filename, matches: [], score: 0 });
            }
          };
          await visit(searchPathPrefix || "/");
          return candidates;
        }
        return obsidianService.searchSimple(params.query, params.contextLength, apiSearchContext);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          searchAttempt(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("API search timed out")), API_SEARCH_TIMEOUT_MS);
          }),
        ]);
      } finally {
        expired = true;
        if (timer) clearTimeout(timer);
      }
    },
    {
      operationName: "obsidianService.searchSimple",
      context: apiSearchContext,
      maxRetries: 2, // The shared retry helper counts total attempts.
      delayMs: 500,
      shouldRetry: (err: unknown) => {
        // Retry on any error during the API call phase
        logger.warning("API search attempt failed. Retrying...", {
          ...apiSearchContext,
          failureCategory: err instanceof McpError ? err.code : "unknown",
        });
        return true;
      },
    },
  );

  strategyMessage += `API search successful, returned ${apiResults.length} potential files. `;
  logger.info(
    `API searchSimple returned ${apiResults.length} files with potential matches.`,
    apiSearchContext,
  );

  // Process API results (fetch stats for date filtering and inclusion)
  const fetchStatsContext = {
    ...opContext,
    subOperation: "fetchStatsForApiResults",
  };
  let processedCount = 0;
  for (const apiResult of apiResults) {
    const filePathFromApi = apiResult.filename; // API uses 'filename' for the full path

    // Apply path filter
    if (searchPathPrefix && !filePathFromApi.startsWith(searchPathPrefix)) {
      continue; // Skip if file is not in the specified path
    }

    let mtime: number;
    let ctime: number;
    let content: string;

    // Fetch stats regardless of date filtering to include in results
    try {
      const noteJson = (await obsidianService.getFileContent(
        filePathFromApi,
        "json",
        fetchStatsContext,
      )) as NoteJson;
      content = noteJson.content;
      mtime = noteJson.stat.mtime;
      ctime = noteJson.stat.ctime; // Get ctime

      // Apply date filtering if needed
      if (
        (sinceDate && mtime < sinceDate.getTime()) ||
        (untilDate && mtime > untilDate.getTime())
      ) {
        continue; // Skip due to date filter
      }
    } catch (statError) {
      incompleteLiveSearch = true;
      logger.warning("Failed to fetch file stats. Skipping file.", {
        ...fetchStatsContext,
        failureCategory:
          statError instanceof McpError ? statError.code : "unknown",
      });
      continue; // Skip if stats cannot be fetched
    }

    const transformedMatches = findMatchesInContent(content, params.query,
      params.useRegex, params.caseSensitive, params.contextLength, fetchStatsContext);

    // Apply match limit per file
    const limitedMatches = transformedMatches.slice(
      0,
      params.maxMatchesPerFile,
    );

    // Only add if we actually found matches after transformation/filtering
    if (limitedMatches.length > 0) {
      allFilteredResults.push({
        // Add to the unfiltered list first
        path: filePathFromApi,
        filename: path.basename(filePathFromApi),
        matches: limitedMatches, // Use limited matches
        matchCount: transformedMatches.length,
        returnedMatchCount: limitedMatches.length,
        modifiedTime: formatTimestamp(mtime, fetchStatsContext), // Format mtime
        createdTime: formatTimestamp(ctime, fetchStatsContext), // Format ctime
        numericMtime: mtime, // Store numeric mtime
      });
      totalMatchesCount += transformedMatches.length; // Count *all* matches before limiting for total count
      processedCount++;
    }
  }
  strategyMessage += `Processed ${processedCount} files matching all filters. `;
  allFilteredResults.sort(compareSearchResults);
  return {
    results: allFilteredResults,
    totalMatches: totalMatchesCount,
    complete: !incompleteLiveSearch,
    message: strategyMessage,
  };
}

export const processObsidianGlobalSearch = async (
  params: ObsidianGlobalSearchInput,
  context: RequestContext,
  obsidianService: ObsidianRestApiService | undefined,
  vaultCacheService: VaultCacheService | undefined,
): Promise<ObsidianGlobalSearchResponse> => {
  const operation = "processObsidianGlobalSearch";
  const opContext = { ...context, operation };
  const ranked = params.mode === "ranked";
  if (ranked && (params.useRegex || params.caseSensitive)) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Ranked search does not use regex or case-sensitive matching.");
  }
  if (!ranked) {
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
  let collisions: VaultPathCollision[] = [];
  let apiFailedOrTimedOut = false;
  let liveSearchReuse: ObsidianGlobalSearchResponse["liveSearchReuse"] = { reused: false };
  let allFilteredResults: GlobalSearchResult[] = []; // Store all results matching filters before pagination
  let cachedCompactResults: CompactGlobalSearchResult[] | undefined;
  let totalMatchesCount = 0; // Total matches across all files before limiting per file

  // Normalize searchInPath: remove leading/trailing slashes and ensure it ends with a slash if not empty
  const searchPathPrefix = params.searchInPath
    ? params.searchInPath.replace(/^\/+|\/+$/g, "") +
      (params.searchInPath === "/" ? "" : "/")
    : ""; // Empty string means search entire vault

  // 1. Parse Date Filters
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
  } catch (error) {
    const errMsg = `Invalid date format provided`;
    logger.error(errMsg, dateParseContext);
    throw new McpError(
      BaseErrorCode.VALIDATION_ERROR,
      errMsg,
      dateParseContext,
    );
  }

  const terms = ranked ? queryTerms(params.query) : undefined;
  if (terms) {
    const index = await getLexicalIndex(vaultCacheService);
    const rankedPrefix = vaultCacheService?.isFilesystemBacked() ? normalizeVaultPathIdentity(searchPathPrefix) : searchPathPrefix;
    collisions = vaultCacheService?.getPathNormalizationCollisions(searchPathPrefix) ?? [];
    allFilteredResults = rankLexical(index, terms, ({ entry, path }) =>
      (!rankedPrefix || path.startsWith(rankedPrefix)) &&
      (!sinceDate || entry.mtime >= sinceDate.getTime()) &&
      (!untilDate || entry.mtime <= untilDate.getTime()),
    ).map(({ entry, path: notePath, score, matchCount }) => ({
      path: notePath,
      filename: path.basename(entry.path),
      modifiedTime: formatTimestamp(entry.mtime, opContext),
      createdTime: formatTimestamp(entry.ctime ?? entry.mtime, opContext),
      numericMtime: entry.mtime,
      matches: [],
      matchCount,
      returnedMatchCount: 0,
      score,
    }));
    totalMatchesCount = allFilteredResults.reduce((sum, result) => sum + result.matchCount, 0);
    strategyMessage = "Searched cached Markdown with BM25. ";
  } else {
    // 2. Attempt API Search with Retries and Timeout
    const generation = obsidianService
      ? vaultCacheService?.getLiveSearchGeneration?.(obsidianService)
      : undefined;
    const memo = vaultCacheService?.liveSearchMemo;
    memo?.useGeneration(generation);
    const stableDates = [params.modified_since, params.modified_until]
      .every(value => value === undefined || ISO_DATE.test(value));
    const searchKey = generation !== undefined && stableDates ? JSON.stringify([
      params.mode ?? "exact", params.query, searchPathPrefix, params.useRegex, params.caseSensitive,
      params.contextLength, params.maxMatchesPerFile, sinceDate?.getTime(), untilDate?.getTime(),
    ]) : undefined;
    const cacheKey = searchKey && searchKey.length <= 4096 ? searchKey : undefined;
    const compactKey = cacheKey && JSON.stringify([cacheKey, "compact"]);
    const fullSnapshot = cacheKey ? memo?.get(cacheKey) : undefined;
    const compactSnapshot = !fullSnapshot && params.responseMode === "compact" && compactKey
      ? memo?.get(compactKey)
      : undefined;
    const cachedResult = fullSnapshot ?? compactSnapshot;
    liveSearchReuse = cachedResult
      ? { reused: true, ageMs: Math.floor(performance.now() - cachedResult.createdAt) }
      : { reused: false };
    try {
      if (!obsidianService) {
        throw new McpError(
          BaseErrorCode.SERVICE_UNAVAILABLE,
          "Obsidian REST API is unavailable; using shared cache fallback.",
          opContext,
        );
      }
      if (cachedResult) {
        if (fullSnapshot) {
          allFilteredResults = JSON.parse(fullSnapshot.resultsJson) as GlobalSearchResult[];
        } else {
          cachedCompactResults = JSON.parse(cachedResult.resultsJson) as CompactGlobalSearchResult[];
        }
        totalMatchesCount = cachedResult.totalMatches;
        strategyMessage = "Reused the live search for the current vault generation. ";
      } else {
        const scan = () => scanLiveSearch(params, opContext, obsidianService, searchPathPrefix, sinceDate, untilDate);
        const stillCurrent = () => vaultCacheService?.getLiveSearchGeneration(obsidianService) === generation;
        const pending = cacheKey ? memo?.inFlight.get(cacheKey) : undefined;
        let result: LiveSearchScan;
        if (pending) {
          result = await pending;
          if (!result.complete || !stillCurrent()) result = await scan();
        } else if (cacheKey && memo && memo.inFlight.size < 4) {
          const work = scan();
          memo.inFlight.set(cacheKey, work);
          try {
            result = await work;
          } finally {
            if (memo.inFlight.get(cacheKey) === work) memo.inFlight.delete(cacheKey);
          }
        } else {
          result = await scan();
        }
        if (cacheKey && memo && result.complete && stillCurrent() && !memo.get(cacheKey)) {
          const compactFallback = params.responseMode === "compact" ? compactKey : undefined;
          if (!(compactFallback && memo.get(compactFallback))) {
            const saved = memo.save(cacheKey, result.results, result.totalMatches);
            if (!saved && compactFallback) {
              memo.save(compactFallback, result.results.map(compactSearchResult), result.totalMatches);
            }
          }
        }
        allFilteredResults = result.results;
        totalMatchesCount = result.totalMatches;
        strategyMessage = result.message;
      }
    } catch (apiError) {
      apiFailedOrTimedOut = true;
      strategyMessage += "API search failed or timed out. ";
      logger.warning("API search failed or timed out.", {
        ...opContext,
        subOperation: "apiSearchFailedOrTimedOut",
        failureCategory: apiError instanceof McpError ? apiError.code : "unknown",
      });
    }

    // 3. Fallback to Cache if API Failed/Timed Out
    if (apiFailedOrTimedOut) {
      if (vaultCacheService && !vaultCacheService.isReady()) {
        await vaultCacheService.buildVaultCache();
        await vaultCacheService.waitUntilReady();
      }
      if (vaultCacheService && vaultCacheService.isReady()) {
        strategyMessage += "Falling back to in-memory cache. ";
        logger.info(
          "API search failed/timed out. Falling back to in-memory cache.",
          opContext,
        );
        const cacheSearchContext = {
          ...opContext,
          subOperation: "searchCacheFallback",
        };
        const entries = vaultCacheService.getEntriesByPrefix(searchPathPrefix);
        collisions = vaultCacheService.getPathNormalizationCollisions(searchPathPrefix);
        allFilteredResults = []; // Reset results for cache search
        totalMatchesCount = 0;
        let processedCount = 0;

        for (const entry of entries) {
          if (entry.normalizationCollision) continue;
          const mtime = entry.mtime;

          // Apply date filtering
          if (
            (sinceDate && mtime < sinceDate.getTime()) ||
            (untilDate && mtime > untilDate.getTime())
          ) {
            continue;
          }

          try {
            const cacheEntry = await vaultCacheService.getEntry(entry.path);
            if (!cacheEntry) {
              continue;
            }
            const matches = findMatchesInContent(
              cacheEntry.content,
              params.query,
              params.useRegex!,
              params.caseSensitive!,
              params.contextLength!,
              cacheSearchContext,
            );

            // Apply match limit per file
            const limitedMatches = matches.slice(0, params.maxMatchesPerFile);

            if (limitedMatches.length > 0) {
              allFilteredResults.push({
                // Add to unfiltered list
                path: entry.path,
                filename: path.basename(entry.path),
                modifiedTime: formatTimestamp(mtime, cacheSearchContext), // Format mtime
                createdTime: formatTimestamp(
                  entry.ctime ?? mtime,
                  cacheSearchContext,
                ),
                matches: limitedMatches, // Use limited matches
                matchCount: matches.length,
                returnedMatchCount: limitedMatches.length,
                numericMtime: mtime, // Store numeric mtime from cache
              });
              totalMatchesCount += matches.length; // Count *all* matches before limiting
              processedCount++;
            }
          } catch (matchError) {
            logger.warning("Cached file matching failed. Skipping file.", {
              ...cacheSearchContext,
              failureCategory:
                matchError instanceof McpError ? matchError.code : "unknown",
            });
          }
        }
        strategyMessage += `Searched ${entries.length} cached files, processed ${processedCount} matching all filters. `;
      } else {
        // This block now handles both "cache disabled" and "cache not ready"
        const stats = vaultCacheService?.getStats();
        const reason = vaultCacheService
          ? `is ${String(stats?.status ?? "not ready")}`
          : "is disabled";
        strategyMessage += `Cache not available (${reason}), unable to fallback. `;
        logger.error(
          `API search failed and cache ${reason}. Cannot perform search.`,
          { ...opContext, cacheStats: stats },
        );
        // Throw a specific error because the tool cannot function without a data source.
        throw new McpError(
          BaseErrorCode.SERVICE_UNAVAILABLE,
          `Live API search failed and the cache ${reason}. Run obsidian_runtime_maintenance refresh_all or wait for cache readiness.`,
          { ...opContext, cacheStats: stats },
        );
      }
    }
  }

  // 4. Apply Pagination and Sorting
  const orderedResults = cachedCompactResults ?? allFilteredResults;
  const totalFilesFound = orderedResults.length;
  const pageSize = params.pageSize!;
  const currentPage = params.page!;
  const totalPages = Math.ceil(totalFilesFound / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = startIndex + pageSize;

  if (apiFailedOrTimedOut) allFilteredResults.sort(compareSearchResults);

  if (terms && params.responseMode === "detailed") {
    for (const result of allFilteredResults.slice(startIndex, endIndex)) {
      const entry = await vaultCacheService!.getEntry("/" + result.path);
      if (!entry) continue;
      result.matches = lexicalSnippets(entry.content, terms, params.maxMatchesPerFile, params.contextLength);
      result.returnedMatchCount = result.matches.length;
    }
  }
  const paginatedResults = orderedResults.slice(startIndex, endIndex).map(result => ({ ...result }));
  if (!ranked && !apiFailedOrTimedOut) {
    await addLiveDiskPaths(config.obsidianVaultPath, paginatedResults);
  }
  const responseResults = params.responseMode === "compact"
    ? paginatedResults.map(compactSearchResult)
    : paginatedResults;

  // 5. Determine alsoFoundInFiles
  let alsoFoundInFiles: string[] | undefined = undefined;
  if (totalPages > 1 && params.responseMode !== "compact") {
    const paginatedFilePaths = new Set(paginatedResults.map((r) => r.path));
    alsoFoundInFiles = allFilteredResults
      .filter((r) => !paginatedFilePaths.has(r.path)) // Get files not on the current page
      .slice(0, 20)
      .map((r) => r.path); // Stable identity even for same-named notes
  }

  // 6. Construct Final Response
  const sortDescription = ranked ? "relevance (highest first)" : "modification date (newest first)";
  const finalMessage = `${strategyMessage}Found ${totalMatchesCount} matches across ${totalFilesFound} files matching all criteria. Returning page ${currentPage} of ${totalPages} (${paginatedResults.length} files on this page, page size ${pageSize}, max matches per file ${params.maxMatchesPerFile}). Results sorted by ${sortDescription}.`;

  const response: ObsidianGlobalSearchResponse = {
    liveSearchReuse,
    success: true, // Indicate overall tool success, even if fallback was used or results are empty
    message: finalMessage,
    results: responseResults,
    ...(collisions.length ? {
      pathNormalizationCollisions: collisions.slice(0, 25),
      pathNormalizationCollisionCount: collisions.length,
    } : {}),
    totalFilesFound: totalFilesFound,
    totalMatchesFound: totalMatchesCount,
    currentPage: currentPage,
    pageSize: pageSize,
    totalPages: totalPages,
    alsoFoundInFiles,
    ...(alsoFoundInFiles ? { alsoFoundInFilesTotal: totalFilesFound - paginatedResults.length } : {}),
    hasMore: currentPage < totalPages,
    nextPage: currentPage < totalPages ? currentPage + 1 : undefined,
    responseMode: params.responseMode,
    ...(ranked ? { mode: "ranked" } : {}),
  };

  logger.info(`Global search processing completed. ${finalMessage}`, opContext);
  return response;
};
