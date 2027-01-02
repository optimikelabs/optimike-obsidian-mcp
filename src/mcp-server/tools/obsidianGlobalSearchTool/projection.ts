import type {
  GlobalSearchResult, HeadlessSearchMetadata, ObsidianGlobalSearchInput, ObsidianGlobalSearchResponse,
  PartialSearchCoverage,
} from "./logic.js";

const partialReasons: Record<PartialSearchCoverage["reason"], string> = {
  time_budget: "time budget reached",
  candidate_limit: "candidate limit reached",
  result_limit: "matching file limit reached",
  memory_limit: "memory limit reached",
  file_scan_incomplete: "one or more candidate files could not be scanned",
};

export function projectSearchResponse(
  params: ObsidianGlobalSearchInput,
  allFilteredResults: GlobalSearchResult[],
  totalMatchesCount: number,
  strategyMessage: string,
  metadata?: Omit<HeadlessSearchMetadata, "headlessRead">,
  coverage?: PartialSearchCoverage,
): ObsidianGlobalSearchResponse {
  const totalFilesFound = allFilteredResults.length;
  const { pageSize, page: currentPage } = params;
  const totalPages = Math.ceil(totalFilesFound / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = startIndex + pageSize;

  const paginatedResults = allFilteredResults.slice(startIndex, endIndex);
  const responseResults =
    params.responseMode === "compact"
      ? paginatedResults.map((result) => ({
          path: result.path,
          ...(result.diskPath !== undefined && { diskPath: result.diskPath }),
          ...(result.score !== undefined && { score: result.score }),
          filename: result.filename,
          matchCount: result.matchCount,
          modifiedTime: result.modifiedTime,
          createdTime: result.createdTime,
        }))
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
  const sortDescription = metadata?.mode === "ranked" ? "relevance (highest first)" : "modification date (newest first)";
  const partialMessage = coverage
    ? `Partial results: ${partialReasons[coverage.reason]}. ` +
      `Scanned ${coverage.candidatesScanned} of ${coverage.candidatesKnown ?? `at least ${coverage.candidatesDiscovered}`} candidates from ${coverage.source}. ` +
      "Counts, ordering and pages cover only collected results. "
    : "";
  const finalMessage = `${partialMessage}${strategyMessage}Found ${totalMatchesCount} matches across ${totalFilesFound} files matching all criteria. Returning page ${currentPage} of ${totalPages} (${paginatedResults.length} files on this page, page size ${pageSize}, max matches per file ${params.maxMatchesPerFile}). Results sorted by ${sortDescription}.`;

  return {
    success: true, // Indicate overall tool success, even if fallback was used or results are empty
    message: finalMessage,
    results: responseResults,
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
    ...metadata,
    ...(coverage && { coverage }),
  };
}
