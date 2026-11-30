import { McpServer } from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import type { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import {
  ErrorHandler,
  logger,
  RequestContext,
  requestContextService,
} from "../../../utils/index.js";
// Import necessary types, schema, and logic function from the logic file
import type {
  ObsidianReadNoteInput,
  ObsidianReadNoteResponse,
} from "./logic.js";
import {
  ObsidianReadNoteInputSchema,
  processObsidianReadNote,
} from "./logic.js";
import { mcpSchema } from "../../mcpSchema.js";

/**
 * Registers the 'obsidian_read_note' tool with the MCP server.
 *
 * This tool retrieves the content and optionally metadata of a specified file
 * within the user's Obsidian vault. It supports specifying the output format
 * ('markdown' or 'json') and includes a case-insensitive fallback mechanism
 * if the exact file path is not found initially.
 *
 * The response is a JSON string containing the file content in the requested format
 * and optionally formatted file statistics (timestamps, token count).
 *
 * @param {McpServer} server - The MCP server instance to register the tool with.
 * @param {ObsidianRestApiService} obsidianService - An instance of the Obsidian REST API service
 *   used to interact with the user's Obsidian vault.
 * @returns {Promise<void>} A promise that resolves when the tool registration is complete or rejects on error.
 * @throws {McpError} Throws an McpError if registration fails critically.
 */
export const registerObsidianReadNoteTool = async (
  server: McpServer,
  obsidianService: ObsidianRestApiService | undefined,
  vaultCacheService: VaultCacheService | undefined,
): Promise<void> => {
  const toolName = "obsidian_read_note";
  const toolDescription =
    "Retrieves the content and metadata of a specified file within the Obsidian vault. Tries the exact path first, then attempts a case-insensitive fallback. Returns the content (markdown string or full NoteJson object based on 'format') and a top-level sha256 of the returned Markdown encoded as UTF-8. Pass that hash as expectedBeforeSha256 when planning a full replacement based on this read. Use 'includeStat: true' with 'format: markdown' to include formatted file stats; stats are always included with 'format: json'.";

  // Create a context specifically for the registration process.
  const registrationContext: RequestContext =
    requestContextService.createRequestContext({
      operation: "RegisterObsidianReadNoteTool",
      toolName: toolName,
      module: "ObsidianReadNoteRegistration", // Identify the module
    });

  logger.debug(`Attempting to register tool: ${toolName}`, registrationContext);

  // Wrap the registration logic in a tryCatch block for robust error handling during server setup.
  await ErrorHandler.tryCatch(
    async () => {
      // Use the high-level SDK method `server.tool` for registration.
      // It handles schema generation from the shape, basic validation, and routing.
      server.registerTool(
        toolName,
        {
          description: toolDescription,
          inputSchema: mcpSchema(ObsidianReadNoteInputSchema.shape),
          annotations: READ_ONLY_TOOL_ANNOTATIONS,
        },
        async (params: ObsidianReadNoteInput) => {
          // Type matches the inferred input schema
          // Create a specific context for this handler invocation.
          const handlerContext: RequestContext =
            requestContextService.createRequestContext({
              parentContext: registrationContext, // Link to registration context
              operation: "HandleObsidianReadNoteRequest",
              toolName: toolName,
              params: {
                // Log key parameters for debugging
                filePath: params.filePath,
                format: params.format,
                includeStat: params.includeStat,
              },
            });
          logger.debug(`Handling '${toolName}' request`, handlerContext);

          // Wrap the core logic execution in a tryCatch block.
          return await ErrorHandler.tryCatch(
            async () => {
              // Delegate the actual file reading logic to the dedicated processing function.
              // Pass the (already shape-validated) parameters, context, and the Obsidian service.
              // The process function handles the refined validation internally if needed, but here shape = refined.
              const response: ObsidianReadNoteResponse =
                await processObsidianReadNote(
                  params, // Pass params directly as shape matches refined schema
                  handlerContext,
                  obsidianService,
                  vaultCacheService,
                );
              logger.debug(
                `'${toolName}' processed successfully`,
                handlerContext,
              );

              const markdown = typeof response.content === "string"
                ? response.content
                : response.content.content;
              const sha256 = createHash("sha256").update(markdown, "utf8").digest("hex");
              return {
                content: [
                  {
                    type: "text", // Standard content type for structured JSON data
                    text: JSON.stringify({ ...response, sha256 }, null, 2),
                  },
                ],
                isError: false, // Indicate successful execution
              };
            },
            {
              // Configuration for the inner error handler (processing logic).
              operation: `processing ${toolName} handler`,
              context: handlerContext,
              input: params, // Log the full input parameters if an error occurs.
              // Custom error mapping for consistent error reporting.
              errorMapper: (error: unknown) => {
                const reasonCode = error instanceof McpError ? error.details?.reasonCode : undefined;
                const includesPublicReadReason = typeof reasonCode === "string" &&
                  (reasonCode === "path_normalization_collision" || reasonCode.startsWith("headless_"));
                return new McpError(
                  error instanceof McpError
                    ? error.code
                    : BaseErrorCode.INTERNAL_ERROR,
                  `Error processing ${toolName} tool: ${error instanceof Error ? error.message : "Unknown error"}`,
                  {
                    ...handlerContext,
                    ...(includesPublicReadReason && { reasonCode }),
                  },
                );
              },
            },
          ); // End of inner ErrorHandler.tryCatch
        },
      ); // End of server.tool call

      logger.debug(
        `Tool registered successfully: ${toolName}`,
        registrationContext,
      );
    },
    {
      // Configuration for the outer error handler (registration process).
      operation: `registering tool ${toolName}`,
      context: registrationContext,
      errorCode: BaseErrorCode.INTERNAL_ERROR, // Default error code for registration failure.
      // Custom error mapping for registration failures.
      errorMapper: (error: unknown) =>
        new McpError(
          error instanceof McpError ? error.code : BaseErrorCode.INTERNAL_ERROR,
          `Failed to register tool '${toolName}': ${error instanceof Error ? error.message : "Unknown error"}`,
          { ...registrationContext }, // Include context
        ),
      critical: true, // Treat registration failure as critical.
    },
  ); // End of outer ErrorHandler.tryCatch
};
