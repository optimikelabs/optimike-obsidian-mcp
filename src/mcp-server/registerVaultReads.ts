import type { McpServer } from "@modelcontextprotocol/server";
import { config } from "../config/index.js";
import type { ObsidianRestApiService } from "../services/obsidianRestAPI/index.js";
import type { VaultCacheService } from "../services/obsidianRestAPI/vaultCache/index.js";
import { HeadlessBaseSelectionService } from "../services/headlessBaseSelectionService.js";
import { LocalBasesService } from "../services/localBasesService.js";
import { registerBasesQueryTool } from "./tools/basesQueryTool/index.js";
import { registerObsidianGlobalSearchTool } from "./tools/obsidianGlobalSearchTool/index.js";
import { registerObsidianListNotesTool } from "./tools/obsidianListNotesTool/index.js";
import { registerObsidianNoteLinksTool } from "./tools/obsidianNoteLinksTool/index.js";
import { registerObsidianReadNoteTool } from "./tools/obsidianReadNoteTool/index.js";
import { registerObsidianGetFrontmatterTool } from "./tools/obsidianGetFrontmatterTool/registration.js";
import { registerOperonTools } from "./tools/operonTools/index.js";
import { readRoutes } from "./readRoutes.js";

export async function registerVaultReads(server: McpServer, rest?: ObsidianRestApiService, cache?: VaultCacheService) {
  const routes = readRoutes(config, Boolean(rest), Boolean(cache), Boolean(config.obsidianVaultPath));
  const local = cache && new LocalBasesService(cache);
  await registerObsidianListNotesTool(server, rest, cache);
  await registerObsidianReadNoteTool(server, rest, cache);
  if (routes.obsidian_global_search !== "absent") await registerObsidianGlobalSearchTool(server, rest, cache);
  if (routes.obsidian_get_frontmatter === "rest") registerObsidianGetFrontmatterTool(server, rest);
  if (routes.obsidian_note_links === "rest") await registerObsidianNoteLinksTool(server, rest);
  if (routes.obsidian_note_links === "filesystem-links") {
    cache!.enableHeadlessLinkIndex();
    await registerObsidianNoteLinksTool(server, undefined, cache);
  }
  if (routes.bases_query !== "absent") {
    const strict = routes.bases_query === "strict-selection"
      ? new HeadlessBaseSelectionService(config.obsidianVaultPath!, config.obsidianHeadlessBasesTarget) : undefined;
    await registerBasesQueryTool(server, routes.bases_query === "rest" ? rest : undefined,
      routes.bases_query === "rest" ? undefined : local, strict);
  }
  await registerOperonTools(server, cache);
  return local;
}
