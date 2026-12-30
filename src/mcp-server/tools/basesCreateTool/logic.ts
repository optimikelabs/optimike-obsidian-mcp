/**
 * @fileoverview Logic for the `bases_create` MCP tool.
 */

import { z } from "zod/v3";
import { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import {
  BaseCreateRequest,
  BaseCreateResponse,
} from "../../../services/obsidianRestAPI/types.js";
import {
  logger,
  RequestContext,
  requestContextService,
} from "../../../utils/index.js";
import { assertWriteAllowed } from "../../../services/writePolicy.js";

export const BasesCreateInputSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .describe("Target path of the new .base file (vault-relative)."),
    spec: z
      .record(z.any())
      .describe(
        "JSON specification following the Bases syntax (filters, properties, formulas, views).",
      ),
    overwrite: z
      .boolean()
      .default(false)
      .describe("Allow overwriting if the file already exists."),
    validateOnly: z
      .boolean()
      .default(false)
      .describe("When true, only validates the spec without writing to disk."),
  })
  .describe(
    "Create a new .base file (or validate the spec) through the obsidian-bases-bridge REST bridge.",
  );

export type BasesCreateInput = z.infer<typeof BasesCreateInputSchema>;

export async function processBasesCreate(
  params: BasesCreateInput,
  parentContext: RequestContext,
  obsidianService: ObsidianRestApiService,
): Promise<BaseCreateResponse> {
  assertWriteAllowed({
    operation: "bases_create",
    action: params.validateOnly ? "validateOnly" : "create",
    target: params.path,
    allowInReadonly: params.validateOnly,
    destructive: params.overwrite,
    guardedReason: params.overwrite
      ? "base overwrite requires MCP_WRITE_MODE=full"
      : undefined,
    context: parentContext,
  });

  const payload: BaseCreateRequest = {
    path: params.path,
    spec: params.spec,
    overwrite: params.overwrite,
    validateOnly: params.validateOnly,
  };

  const context = requestContextService.createRequestContext({
    parentContext,
    operation: "BasesCreate",
    params: {
      path: params.path,
      overwrite: params.overwrite,
      validateOnly: params.validateOnly,
    },
  });

  logger.debug("Creating base via REST bridge", context);
  return obsidianService.createBase(payload, context);
}
