import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";
import { ObsidianRestApiService } from "../../../services/obsidianRestAPI/index.js";
import { requestContextService, ErrorHandler } from "../../../utils/index.js";
import { configuredHeadlessVaultReader } from "../../../services/headlessVaultReader.js";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import { normalizeVaultPathIdentity } from "../../../services/vaultPathIdentity.js";
import { parseHeadlessFrontmatter } from "../../../services/obsidianRestAPI/readFrontmatter.js";
import {
  frontmatterKeyResponse, processObsidianManageFrontmatter,
} from "../obsidianManageFrontmatterTool/logic.js";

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
        let note;
        try {
          note = await reader.readNote(parsed.filePath);
        } catch (error) {
          // A file Desktop indexes but this reader does not serve: another
          // extension, an MCP exclusion or a symbolic link.
          if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND &&
              await reader.hasDesktopVaultFile(parsed.filePath)) throw requiresObsidian();
          throw error;
        }
        // Local REST looks the path up exactly in Desktop's file index, whose
        // keys fold NBSP and use NFC. The note reader also accepts another
        // case, another normalization or backslashes: Desktop does not.
        if (normalizeVaultPathIdentity(note.path.slice(1)) !== parsed.filePath.replace(/^\/+|\/+$/gu, "")) {
          throw new McpError(BaseErrorCode.NOT_FOUND, "The requested vault entry is unavailable.");
        }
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
