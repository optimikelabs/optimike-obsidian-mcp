import type { config } from "../config/index.js";

type ReadSettings = Pick<typeof config, "obsidianRuntimeMode" | "obsidianHeadlessBasesSelection" |
  "obsidianHeadlessBasesTarget" | "obsidianHeadlessSearch" | "obsidianHeadlessDirectReads" |
  "obsidianHeadlessReadProvenance" | "obsidianHeadlessLinkIndex" | "obsidianCacheSource" | "operonHeadlessReads">;

export function readRoutes(settings: ReadSettings, rest: boolean, cache: boolean, vault: boolean) {
  const readonly = settings.obsidianRuntimeMode === "headless-readonly";
  const guarded = ["headless-guarded", "headless-filesystem"].includes(settings.obsidianRuntimeMode);
  const live = !readonly && !guarded && rest;
  const directSearch = readonly && settings.obsidianHeadlessSearch;
  const strictBase = readonly && vault && (settings.obsidianHeadlessBasesSelection || settings.obsidianHeadlessBasesTarget);
  const operon = settings.obsidianRuntimeMode.startsWith("headless-") && settings.obsidianCacheSource !== "rest" && settings.operonHeadlessReads ? "filesystem" : rest ? "bridge-snapshot" : "snapshot";
  return {
    obsidian_read_note: rest ? "rest-cache" : readonly && settings.obsidianHeadlessDirectReads ? "filesystem" :
      settings.obsidianHeadlessReadProvenance ? "cache-provenance" : "cache",
    obsidian_list_notes: rest ? "rest-cache" : "cache",
    obsidian_global_search: directSearch ? "filesystem-search" : cache ? rest ? "rest-cache" : "cache" : "absent",
    obsidian_get_frontmatter: live ? "rest" : "absent",
    obsidian_note_links: live ? "rest" : !rest && readonly && settings.obsidianHeadlessLinkIndex &&
      settings.obsidianCacheSource !== "rest" && cache ? "filesystem-links" : "absent",
    bases_query: live ? "rest" : readonly && cache && strictBase ? "strict-selection" :
      guarded || (readonly && cache) ? "local-bases" : "absent",
    operon_list_tasks: operon, operon_query_tasks: operon,
    operon_query_saved_filter: operon === "filesystem" ? operon : "bridge", operon_find_tasks: "bridge",
  } as const;
}
