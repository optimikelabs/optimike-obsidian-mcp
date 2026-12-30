/**
 * @module ObsidianGlobalSearchToolRegistration
 * @description Registers the 'obsidian_global_search' tool with the MCP server.
 * This tool allows searching the Obsidian vault using text/regex queries with optional date filters.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import type { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js"; // Import VaultCacheService type
import { config } from "../../../config/index.js";
import { headlessSearchEnabled } from "../../../services/headlessVaultSearch.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import {
  ErrorHandler,
  logger,
  RequestContext,
  requestContextService,
} from "../../../utils/index.js";
// Import types, schema shape, and the core processing logic from logic.ts
import type {
  ObsidianGlobalSearchInput,
} from "./logic.js"; // Ensure '.js' extension
import {
  HeadlessGlobalSearchInputSchemaShape,
  ObsidianGlobalSearchInputSchemaShape,
  processObsidianGlobalSearch,
} from "./logic.js";
import { noteReadResult } from "../noteReadResult.js";
import { mcpSchema } from "../../mcpSchema.js";
import { activeHttpRequestSignal } from "../../transports/httpRequestState.js";

/**
 * Registers the 'obsidian_global_search' tool with the MCP server instance.
 *
 * @param {McpServer} server - The MCP server instance.
 * @param {ObsidianRestApiService} obsidianService - The instance of the Obsidian REST API service.
 * @param {VaultCacheService} vaultCacheService - The instance of the Vault Cache service.
 * @returns {Promise<void>} A promise that resolves when the tool is registered.
 * @throws {McpError} If registration fails critically.
 */
export async function registerObsidianGlobalSearchTool(
  server: McpServer,
  obsidianService: ObsidianRestApiService | undefined,
  vaultCacheService: VaultCacheService | undefined,
): Promise<void> {
  const toolName = "obsidian_global_search";
  const toolDescription = `Performs search across the Obsidian vault using text or regex, using live Markdown content with a shared-cache fallback. Supports filtering by modification date, optionally restricting search to a specific directory path (recursively), pagination (page, pageSize), and limiting matches shown per file (maxMatchesPerFile). Returns a JSON object containing success status, a message, pagination details (currentPage, pageSize, totalPages), total file/match counts (before pagination), and an array of results. Each result includes the file path, filename, creation timestamp (ctime), modification timestamp (mtime), and an array of match context snippets (limited by maxMatchesPerFile). matchCount reports all content occurrences per file independently of the snippet limit; returnedMatchCount reports detailed snippets. hasMore/nextPage provide pagination. Compact mode omits off-page identities. Detailed mode includes at most 20 off-page vault-relative paths in alsoFoundInFiles, with alsoFoundInFilesTotal. The source field reports live or shared-cache. If the scan reaches a limit or cannot scan all candidates, coverage.partial is true and counts and pages cover only the collected results. The call fails with TIMEOUT if time runs out before any note is examined, or SERVICE_UNAVAILABLE if every candidate is unreadable. For a search that reaches a limit, narrow the query or directory.`;

  const local = headlessSearchEnabled();
  const inputSchema = config.obsidianRuntimeMode !== "live"
    ? HeadlessGlobalSearchInputSchemaShape
    : ObsidianGlobalSearchInputSchemaShape;
  const description = local
    ? "Searches visible local Markdown in headless-readonly. Exact mode supports literal text and JavaScript regex with multiline anchors. Set mode to ranked for BM25F relevance. Obsidian query operators are refused. Supports date and directory filters, pagination, and optional snippets. Reports the filesystem source."
    : toolDescription;

  const registrationContext: RequestContext =
    requestContextService.createRequestContext({
      operation: "RegisterObsidianGlobalSearchTool",
      toolName: toolName,
      module: "ObsidianGlobalSearchRegistration",
    });

  logger.debug(`Attempting to register tool: ${toolName}`, registrationContext);

  await ErrorHandler.tryCatch(
    async () => {
      server.registerTool(
        toolName,
        {
          description,
          inputSchema: mcpSchema(inputSchema),
          annotations: READ_ONLY_TOOL_ANNOTATIONS,
        },
        async (
          params: ObsidianGlobalSearchInput,
          handlerInvocationContext: any,
        ): Promise<any> => {
          const handlerContext: RequestContext =
            requestContextService.createRequestContext({
              operation: "HandleObsidianGlobalSearchRequest",
              toolName: toolName,
              paramsSummary: {
                useRegex: params.useRegex,
                caseSensitive: params.caseSensitive,
                pageSize: params.pageSize,
                page: params.page,
                maxMatchesPerFile: params.maxMatchesPerFile,
                searchInPath: params.searchInPath,
                hasDateFilter: !!(
                  params.modified_since || params.modified_until
                ),
              },
            });
          logger.debug(`Handling '${toolName}' request`, handlerContext);

          return await ErrorHandler.tryCatch(
            async () => {
              return noteReadResult(async () => {
                const mcpSignal: AbortSignal | undefined = handlerInvocationContext?.mcpReq?.signal;
                const httpSignal = activeHttpRequestSignal();
                const signal = mcpSignal && httpSignal ? AbortSignal.any([mcpSignal, httpSignal]) : mcpSignal ?? httpSignal;
                const response = await processObsidianGlobalSearch(
                  params, handlerContext, obsidianService, vaultCacheService, signal,
                );
                logger.debug("'obsidian_global_search' processed successfully", handlerContext);
                return response;
              }, vaultCacheService, { operation: "processing obsidian_global_search handler", toolName, params });
            },
            {
              operation: `executing tool ${toolName}`,
              context: handlerContext,
              errorCode: BaseErrorCode.INTERNAL_ERROR,
            },
          );
        },
      );

      logger.debug(
        `Tool registered successfully: ${toolName}`,
        registrationContext,
      );
    },
    {
      operation: `registering tool ${toolName}`,
      context: registrationContext,
      errorCode: BaseErrorCode.INTERNAL_ERROR,
      errorMapper: (error: unknown) =>
        new McpError(
          error instanceof McpError ? error.code : BaseErrorCode.INTERNAL_ERROR,
          `Failed to register tool '${toolName}': ${error instanceof Error ? error.message : "Unknown error"}`,
          { ...registrationContext },
        ),
      critical: true,
    },
  );
}
