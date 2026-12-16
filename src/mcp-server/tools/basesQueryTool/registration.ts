import { McpServer } from "@modelcontextprotocol/server";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { BaseQueryFilterError } from "../../../services/baseQueryFilter.js";
import type { HeadlessBaseSelectionService } from "../../../services/headlessBaseSelectionService.js";
import { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import {
  ErrorHandler,
  logger,
  RequestContext,
  requestContextService,
} from "../../../utils/index.js";
import { publicMcpToolErrorPayload } from "../../../utils/internal/errorHandler.js";
import {
  BasesQueryDispatchSchema,
  BasesQueryInput,
  BasesQueryInputSchema,
  processBasesQuery,
} from "./logic.js";
import { mcpSchemaValidatedBy } from "../../mcpSchema.js";

const TOOL_NAME = "bases_query";
const TOOL_DESCRIPTION =
  "Exécute une requête sur une base (.base) avec filtres additionnels, tri et pagination.";

export async function registerBasesQueryTool(
  server: McpServer,
  obsidianService: ObsidianRestApiService | undefined,
  headlessBaseSelection?: HeadlessBaseSelectionService,
): Promise<void> {
  const registrationContext: RequestContext =
    requestContextService.createRequestContext({
      operation: "RegisterBasesQueryTool",
      toolName: TOOL_NAME,
    });

  await ErrorHandler.tryCatch(
    async () => {
      server.registerTool(
        TOOL_NAME,
        {
          description: headlessBaseSelection?.targetCompiler
            ? "Check a targeted Base configuration on disk. Returns an explicit refusal; this experimental path does not serve rows."
            : headlessBaseSelection
            ? "Read Markdown rows from a supported Base on disk using the live Bases Bridge row scope. Returns warnings and a local Base snapshot. Unsupported selection or ordering requires Desktop. Retry a transient vault change." +
              (headlessBaseSelection.declaredTier
                ? " Otherwise, saved filters in a closed grammar return labeled declared rows, ordered by path, without formulas."
                : "")
            : TOOL_DESCRIPTION,
          inputSchema: mcpSchemaValidatedBy(BasesQueryInputSchema, BasesQueryDispatchSchema),
          annotations: READ_ONLY_TOOL_ANNOTATIONS,
        },
        async (params: BasesQueryInput) => {
          const handlerContext = requestContextService.createRequestContext({
            parentContext: registrationContext,
            operation: "HandleBasesQuery",
            toolName: TOOL_NAME,
            params: { hasInput: true },
          });

          try {
            const result = await processBasesQuery(
              params,
              handlerContext,
              obsidianService,
              headlessBaseSelection,
            );

            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result, null, 2),
                },
              ],
              isError: false,
            };
          } catch (error) {
            const failure = error instanceof BaseQueryFilterError
              ? new McpError(BaseErrorCode.VALIDATION_ERROR, error.message, {
                  reasonCode: "base_query_invalid_filter",
                  filterNode: error.node,
                })
              : error;
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    publicMcpToolErrorPayload(failure, {
                      operation: "HandleBasesQuery",
                      toolName: TOOL_NAME,
                      params: { hasFilter: params.filter !== undefined },
                    }),
                    null,
                    2,
                  ),
                },
              ],
              isError: true,
            };
          }
        },
      );

      logger.debug(
        `Tool ${TOOL_NAME} enregistré avec succès`,
        registrationContext,
      );
    },
    {
      operation: "registerBasesQueryTool",
      context: registrationContext,
      errorCode: BaseErrorCode.INTERNAL_ERROR,
      errorMapper: (error: unknown) =>
        new McpError(
          error instanceof McpError ? error.code : BaseErrorCode.INTERNAL_ERROR,
          `Impossible d'enregistrer ${TOOL_NAME}.`,
          registrationContext,
        ),
      critical: true,
    },
  );
}
