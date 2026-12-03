import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";
import { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import { requestContextService, ErrorHandler } from "../../../utils/index.js";
import { configuredHeadlessVaultReader } from "../../../services/headlessVaultReader.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import { normalizeVaultPathIdentity } from "../../../services/vaultPathIdentity.js";
import { localRestVaultLookupPath } from "../../../utils/obsidian/obsidianApiUtils.js";
import { parseHeadlessFrontmatter } from "../../../services/obsidianRestAPI/readFrontmatter.js";
import {
  frontmatterKeyResponse, processObsidianManageFrontmatter,
} from "../obsidianManageFrontmatterTool/logic.js";

// Refusals of a note the reader found, which Desktop's index holds as well.
const NOTE_REFUSALS = new Set([
  "headless_note_hard_link", "headless_note_too_large",
  "headless_note_unsupported_encoding", "headless_entry_changed",
]);

const Input = z.object({
  filePath: z.string().min(1).describe("Vault-relative path of the note."),
  key: z.string().min(1).describe("Raw frontmatter key to read."),
}).strict();

export function registerObsidianGetFrontmatterTool(
  server: McpServer,
  obsidianService?: ObsidianRestApiService,
): void {
  server.registerTool("obsidian_get_frontmatter", {
    description: "Read one frontmatter key through Local REST or a direct Markdown read when enabled. Use obsidian_frontmatter_patch_plan/apply/status for edits and obsidian_read_note for the complete note.",
    inputSchema: mcpSchema(Input),
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, async (params) => {
    const context = requestContextService.createRequestContext({
      operation: "ReadObsidianFrontmatter", toolName: "obsidian_get_frontmatter",
    });
    return ErrorHandler.tryCatch(async () => {
      const parsed = Input.parse(params);
      if (!obsidianService) {
        const reader = configuredHeadlessVaultReader();
        if (!reader) throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Filesystem reader unavailable.");
        const requiresObsidian = () => new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
          "This frontmatter requires Obsidian Desktop's metadata cache.", {
            reasonCode: "frontmatter_requires_obsidian",
          });
        const notFound = () => new McpError(BaseErrorCode.NOT_FOUND, "The requested vault entry is unavailable.");
        // The exact path Local REST looks up in Desktop's file index, prepared
        // by the same code as the live request (trim, slashes, dot segments).
        const lookup = localRestVaultLookupPath(parsed.filePath);
        if (lookup === undefined) throw notFound();
        // Local REST answers the vault root with a listing.
        if (lookup === "") throw requiresObsidian();
        // Desktop serves an indexed path that this reader does not: another
        // extension, an MCP exclusion, a name the reader refuses, a link or
        // a folder. Its answer for an absent path is NOT_FOUND. When the index
        // cannot be read with certainty, refuse rather than guess.
        const desktopAnswer = async () =>
          await reader.desktopIndexEntry(lookup) === "absent" ? notFound() : requiresObsidian();
        let note;
        try {
          note = await reader.readNote(lookup);
        } catch (error) {
          // A note found but refused for its own content keeps that reason.
          if (!(error instanceof McpError) || NOTE_REFUSALS.has(String(error.details?.reasonCode))) throw error;
          throw await desktopAnswer();
        }
        // Local REST looks the path up exactly in Desktop's file index, whose
        // keys fold NBSP and use NFC. The note reader also accepts another
        // case, another normalization or backslashes: Desktop does not.
        if (normalizeVaultPathIdentity(note.path.slice(1)) !== lookup) throw await desktopAnswer();
        const frontmatter = parseHeadlessFrontmatter(note.content);
        // Desktop can use or report a difference with its metadata cache.
        if (!frontmatter) throw requiresObsidian();
        const response = frontmatterKeyResponse(frontmatter, parsed.key);
        return { content: [{ type: "text", text: JSON.stringify(response) }], isError: false };
      }
      const response = await processObsidianManageFrontmatter(
        { ...parsed, operation: "get" }, context, obsidianService, undefined,
      );
      return { content: [{ type: "text", text: JSON.stringify(response) }], isError: false };
    }, { operation: "read frontmatter key", context });
  });
}
