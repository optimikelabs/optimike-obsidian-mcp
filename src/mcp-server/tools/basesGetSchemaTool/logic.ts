/**
 * @fileoverview Logic for the `bases_get_schema` MCP tool.
 */

import { z } from "zod/v3";
import { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import { BaseSchemaResponse } from "../../../services/obsidianRestAPI/types.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import {
  logger,
  RequestContext,
  requestContextService,
} from "../../../utils/index.js";

export const BasesGetSchemaInputSchema = z
  .object({
    base_id: z
      .string()
      .min(1)
      .describe("Identifiant (chemin) de la base, par ex. 'Content/plan.base'."),
  })
  .describe(
    "Récupère le schéma (propriétés, vues, formules) d'une base déclarée dans un fichier .base.",
  );

export type BasesGetSchemaInput = z.infer<typeof BasesGetSchemaInputSchema>;

/**
 * Only the Bases Bridge answers. Without Obsidian, a schema rebuilt from the
 * `.base` YAML differs from Desktop's (labels, value types, formula keys, view
 * defaults), so every Base is refused before the file is read.
 */
export async function processBasesGetSchema(
  params: BasesGetSchemaInput,
  parentContext: RequestContext,
  obsidianService: ObsidianRestApiService | undefined,
): Promise<BaseSchemaResponse> {
  const context = requestContextService.createRequestContext({
    parentContext,
    operation: "BasesGetSchema",
    params,
  });
  if (obsidianService) {
    logger.debug("Fetching Base schema via REST bridge", context);
    return obsidianService.getBaseSchema(params.base_id, context);
  }
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Base schema requires Obsidian.", {
    reasonCode: "base_schema_requires_obsidian",
    retryable: false,
  });
}
