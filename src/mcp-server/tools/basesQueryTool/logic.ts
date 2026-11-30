/**
 * @fileoverview Logic for the `bases_query` MCP tool.
 */

import { z } from "zod/v3";
import {
  BASE_QUERY_FILTER_DESCRIPTION,
  BASE_QUERY_FILTER_VERSION,
  compileBaseQueryFilter,
} from "../../../services/baseQueryFilter.js";
import { LocalBasesService } from "../../../services/localBasesService.js";
import { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import {
  BaseQueryRequest,
  BaseQueryResponse,
} from "../../../services/obsidianRestAPI/types.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import {
  logger,
  RequestContext,
  requestContextService,
} from "../../../utils/index.js";

const SortSchema = z
  .object({
    prop: z
      .string()
      .min(1)
      .describe("Identifiant de propriété (ex. 'priority' ou 'file.mtime')."),
    dir: z.enum(["asc", "desc"]).default("asc"),
  })
  .describe("Critère de tri supplémentaire.");

export const BasesQueryInputSchema = z
  .object({
    base_id: z
      .string()
      .min(1)
      .describe("Identifiant (chemin) du fichier .base à interroger."),
    view: z
      .string()
      .min(1)
      .optional()
      .describe("Nom de la vue de la Base. En headless, indique une vue de type table. Le parcours property_only ignore la vue."),
    host_note: z.string().min(1).optional()
      .describe("Chemin de la note hôte pour résoudre this dans une vue nommée sans REST."),
    filter: z
      .record(z.unknown())
      .optional()
      .describe(BASE_QUERY_FILTER_DESCRIPTION + " En headless, seuls les parcours property_only acceptent un filtre de requête."),
    sort: z
      .array(SortSchema)
      .optional()
      .describe("Critères de tri supplémentaires. Sans REST, utilisables avec property_only: true."),
    limit: z
      .number()
      .min(1)
      .max(500)
      .default(50)
      .describe("Nombre max de lignes par page (<= 500)."),
    page: z
      .number()
      .min(1)
      .default(1)
      .describe("Numéro de page (1-indexé)."),
    evaluate: z
      .boolean()
      .optional()
      .describe("Demande les valeurs évaluées. Sans REST, une vue nommée calcule ses valeurs et property_only renvoie les propriétés brutes."),
    property_only: z
      .boolean()
      .optional()
      .describe("Sans REST, true sélectionne le parcours des propriétés des notes Markdown en cache. Ignore les filtres de la Base, les règles de vue et les formules. Sans effet via REST."),
  })
  .describe(
    "Interroge une vue de Base ou les propriétés Markdown en cache.",
  );

// Keep the object shape in tools/list while letting the handler diagnose an
// invalid filter through the public MCP validation error path.
export const BasesQueryDispatchSchema = BasesQueryInputSchema.extend({
  filter: z.unknown().optional(),
});
export type BasesQueryInput = z.infer<typeof BasesQueryDispatchSchema>;

export async function processBasesQuery(
  params: BasesQueryInput,
  parentContext: RequestContext,
  obsidianService: ObsidianRestApiService | undefined,
  localBasesService?: LocalBasesService,
): Promise<BaseQueryResponse> {
  const payload: BaseQueryRequest = {
    view: params.view,
    filter: params.filter,
    sort: params.sort,
    limit: params.limit,
    page: params.page,
    evaluate: params.evaluate,
  };

  const context = requestContextService.createRequestContext({
    parentContext,
    operation: "BasesQuery",
    params: {
      ...params,
      filter: params.filter ? "<payload>" : undefined,
      host_note: params.host_note ? "<path>" : undefined,
      sort: params.sort ? params.sort.length : undefined,
    },
  });

  if (obsidianService) {
    if (params.host_note !== undefined) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The REST bridge does not accept a host note.", {
        reasonCode: "base_query_host_not_supported",
      });
    }
    const filter = compileBaseQueryFilter(params.filter, true);
    logger.debug("Querying base via REST bridge", context);
    const { filterVersion, ...result } = await obsidianService.queryBase(
      params.base_id,
      { ...payload, evaluate: params.evaluate ?? true },
      context,
    );
    if (filter.usesPropertyTable && filterVersion !== BASE_QUERY_FILTER_VERSION) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Base query filter protocol unavailable.", {
        reasonCode: "base_query_filter_bridge_upgrade_required",
      });
    }
    return result;
  }
  if (localBasesService) {
    logger.debug("Querying base via local fallback", context);
    return localBasesService.queryBase(
      params.base_id,
      { ...payload, property_only: params.property_only, host_note: params.host_note },
      context,
    );
  }
  throw new Error("Base query requires either Obsidian REST or local Bases fallback.");
}
