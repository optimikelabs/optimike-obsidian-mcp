import { z } from "zod/v3";
import { readHeadlessNoteLinks, type HeadlessNoteLinksResponse } from "../../../services/obsidianRestAPI/headlessNoteLinks.js";
import type { VaultCacheService } from "../../../services/obsidianRestAPI/vaultCache/index.js";
import type {
  NoteLinksResponse,
  ObsidianRestApiService,
} from "../../../services/obsidianRestAPI/index.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import type { RequestContext } from "../../../utils/index.js";

export const OBSIDIAN_NOTE_LINKS_DEFAULT_LIMIT = 200;
export const OBSIDIAN_NOTE_LINKS_MAX_LIMIT = 1000;

export const ObsidianNoteLinksInputSchema = z.object({
  filePath: z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => value.toLowerCase().endsWith(".md"), {
      message: "filePath must identify a Markdown note.",
    })
    .describe("Vault-relative Markdown note path."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(OBSIDIAN_NOTE_LINKS_MAX_LIMIT)
    .optional()
    .default(OBSIDIAN_NOTE_LINKS_DEFAULT_LIMIT)
    .describe(
      "Maximum returned independently for outgoing references, unresolved aggregates, and backlinks. Defaults to 200; maximum 1000.",
    ),
});

export type ObsidianNoteLinksInput = z.infer<
  typeof ObsidianNoteLinksInputSchema
>;

export async function processObsidianNoteLinks(
  input: ObsidianNoteLinksInput,
  context: RequestContext,
  obsidianService: ObsidianRestApiService | undefined,
  vaultCache?: VaultCacheService,
): Promise<NoteLinksResponse | HeadlessNoteLinksResponse> {
  if (!obsidianService) {
    const databasePath = vaultCache?.isReady() ? vaultCache.getStats().dbPath : undefined;
    if (typeof databasePath === "string") {
      const parsed = ObsidianNoteLinksInputSchema.parse(input);
      return readHeadlessNoteLinks({
        databasePath,
        vaultRoot: vaultCache?.getFilesystemVaultRoot(),
        path: parsed.filePath,
        limit: parsed.limit,
      });
    }
    throw new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      vaultCache ? "The filesystem cache is not ready." : "obsidian_note_links requires a live Obsidian Desktop metadata cache.",
      vaultCache ? { reasonCode: "link_snapshot_cache_not_ready", retryable: true } : context,
    );
  }
  const parsed = ObsidianNoteLinksInputSchema.parse(input);
  return obsidianService.readNoteLinks(
    {
      contractVersion: 1,
      path: parsed.filePath,
      limit: parsed.limit,
    },
    context,
  );
}
