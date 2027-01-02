/**
 * @fileoverview Logic for the `bases_query` MCP tool.
 */

import { createHash } from "node:crypto";
import { z } from "zod/v3";
import {
  BASE_QUERY_FILTER_DESCRIPTION,
  BASE_QUERY_FILTER_VERSION,
  compileBaseQueryFilter,
} from "../../../services/baseQueryFilter.js";
import { baseViewGaps, missingFileColumns, queriedView, requestSortTakes, VIEW_GAPS_UNKNOWN } from "../../../services/baseViewGaps.js";
import type { HeadlessBaseSelectionService } from "../../../services/headlessBaseSelectionService.js";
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
      .describe("Property identifier (e.g. 'priority' or 'file.mtime')."),
    dir: z.enum(["asc", "desc"]).default("asc"),
  })
  .describe("Additional sort criterion.");

export const BasesQueryInputSchema = z
  .object({
    base_id: z
      .string()
      .min(1)
      .describe("Identifier (path) of the .base file to query."),
    view: z
      .string()
      .min(1)
      .optional()
      .describe("View to use for order/formulas. Optional."),
    filter: z
      .record(z.unknown())
      .optional()
      .describe(BASE_QUERY_FILTER_DESCRIPTION),
    sort: z
      .array(SortSchema)
      .optional()
      .describe("Additional sort criteria (on top of the view)."),
    limit: z
      .number()
      .min(1)
      .max(500)
      .default(50)
      .describe("Maximum number of rows per page (<= 500)."),
    page: z
      .number()
      .min(1)
      .default(1)
      .describe("Page number (1-indexed)."),
    evaluate: z
      .boolean()
      .default(true)
      .describe("When true, forces the use of evaluated values if available."),
  })
  .describe(
    "Run a query on a Base. Supports additional filters, sorting, pagination and evaluate mode (engine).",
  );

// Keep the object shape in tools/list while letting the handler diagnose an
// invalid filter through the public MCP validation error path.
export const BasesQueryDispatchSchema = BasesQueryInputSchema.extend({
  filter: z.unknown().optional(),
});
export type BasesQueryInput = z.infer<typeof BasesQueryDispatchSchema>;

/** The Bridge does not say what it leaves out of a view: read from the same version of the Base. Never fails the query. */
async function bridgeViewGaps(obsidianService: ObsidianRestApiService, params: BasesQueryInput,
  { rows, baseSnapshot, groups, viewSort }: BaseQueryResponse, context: RequestContext): Promise<string[]> {
  try {
    const { yaml, json } = await obsidianService.getBaseConfig(params.base_id, context);
    if (baseSnapshot && baseSnapshot.sha256 !== createHash("sha256").update(yaml, "utf8").digest("hex")) return [VIEW_GAPS_UNKNOWN];
    const view = queriedView(json, params.view), columns = missingFileColumns(view, rows);
    return [...baseViewGaps(view, rows, { ordered: !!params.sort?.some(({ prop }) => requestSortTakes(prop)), grouped: groups !== undefined, sorted: viewSort === "applied" }), ...(columns ? [columns] : [])];
  } catch {
    return [VIEW_GAPS_UNKNOWN];
  }
}

export async function processBasesQuery(
  params: BasesQueryInput,
  parentContext: RequestContext,
  obsidianService: ObsidianRestApiService | undefined,
  headlessBaseSelection?: HeadlessBaseSelectionService,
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
      sort: params.sort ? params.sort.length : undefined,
    },
  });

  // Diagnose invalid client input before any Base or view refusal.
  const filter = compileBaseQueryFilter(params.filter, true);
  if (obsidianService) {
    logger.debug("Querying base via REST bridge", context);
    const { filterVersion, viewSort, ...result } = await obsidianService.queryBase(params.base_id, payload, context);
    if (filter.usesPropertyTable && filterVersion !== BASE_QUERY_FILTER_VERSION) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Base query filter protocol unavailable.", {
        reasonCode: "base_query_filter_bridge_upgrade_required",
      });
    }
    const gaps = result.rows.length ? await bridgeViewGaps(obsidianService, params, { ...result, viewSort }, context) : [];
    return gaps.length ? { ...result, warnings: [...(result.warnings ?? []), ...gaps] } : result;
  }
  // Without Obsidian, only the disk selector answers. The shared cache never
  // serves Base rows, so a page is the selector's exact page or a refusal.
  if (headlessBaseSelection) {
    logger.debug("Querying base via filesystem selection", context);
    return headlessBaseSelection.queryBase(params.base_id, payload);
  }
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Base selection requires Obsidian.", {
    reasonCode: "base_query_requires_obsidian",
  });
}
