import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { deniedFolderRefusal, deniedFolders, templateCodeRefusal, toolOffRefusal } from "../services/deniedFolders.js";
import { getToolSurfaceEntry } from "./toolSurfaceRegistry.js";

/**
 * OBSIDIAN_DENIED_FOLDERS at the edge of the tools: the first refusal, and the
 * last look at the answer. The services below apply the same decision to what
 * they read and write; this gate makes sure no tool is published without a
 * stated rule, and answers a request aimed at a folder without touching it.
 */
export type DeniedFolderRule =
  /** Path arguments are checked, then the paths of the answer. */
  | "checked"
  /** Paths belong to an external root: its service checks the real location. */
  | "external-root"
  /** Says nothing about notes: still answers while a denied folder cannot be found. */
  | "neutral"
  /** Its answer is computed by Obsidian or Operon over the whole vault and cannot be separated. */
  | "disabled"
  /** The same, unless Obsidian is absent: this server then reads the open notes only, and computes on them alone. */
  | "without-obsidian";

const each = <Rule extends DeniedFolderRule>(rule: Rule, names: string) =>
  Object.fromEntries(names.trim().split(/\s+/u).map(name => [name, rule]));
const lifecycle = (families: string, roles: string) =>
  families.trim().split(/\s+/u).flatMap(family => roles.split(" ").map(role => `${family}_${role}`)).join(" ");

/** Every published tool. One that is missing here is refused while folders are denied, and fails the suite. */
export const DENIED_FOLDER_RULES: Readonly<Record<string, DeniedFolderRule>> = {
  ...each("checked", `
    obsidian_get_frontmatter obsidian_read_note obsidian_note_links obsidian_list_notes obsidian_global_search
    obsidian_update_note obsidian_search_replace obsidian_delete_note obsidian_move_note
    obsidian_manage_frontmatter obsidian_manage_tags obsidian_batch_frontmatter obsidian_manage_canvas
    obsidian_validate_format obsidian_admin_filesystem obsidian_list_pending_operations obsidian_operation_close
    obsidian_runtime_maintenance smart_semantic_search list_all_tasks query_tasks
    bases_list bases_get_schema bases_create bases_upsert_config bases_upsert_rows
    operon_status operon_get_configuration operon_list_tasks operon_query_tasks operon_get_task operon_adopt_task
    operon_create_task operon_update_task operon_set_pinned operon_update_tasks operon_transition_task
    operon_relocate_task operon_set_relationships operon_update_recurrence operon_convert_task`),
  ...each("checked", lifecycle(`
    obsidian_text_patch obsidian_frontmatter_patch obsidian_note_replace obsidian_note_create obsidian_note_delete
    obsidian_note_move bases_formula_patch bases_config_patch bases_create obsidian_canvas_patch
    obsidian_canvas_create asset_import obsidian_undo`, "plan apply status")),
  ...each("checked", lifecycle(`
    obsidian_text_patch obsidian_frontmatter_patch obsidian_note_replace bases_formula_patch bases_config_patch
    obsidian_canvas_patch`, "recover")),
  ...each("external-root", `
    external_list external_stat external_read external_handoff external_references_scan
    external_move_plan external_move_status external_move_apply external_move_rollback`),
  ...each("neutral", "obsidian_runtime_status external_runtime_status external_roots_list bases_functions"),
  bases_query: "without-obsidian",
  // To seal a row, the plan asks the bridge which rows the Base selects.
  ...each("disabled", lifecycle("bases_rows_patch", "plan apply status")),
  ...each("disabled", `
    bases_check obsidian_save_journal_alerts
    operon_query_saved_filter operon_find_tasks operon_resolve_task operon_get_relationships operon_build_context
    operon_get_timer_state operon_get_diagnostics operon_validate operon_list_pending_recoveries
    operon_recover_mutation operon_create_periodic_task operon_update_periodic_scheduling`),
};

/** Obsidian computes a Base on the closed notes before anything could be removed: no tool asks it to. */
const NO_BASE = "Obsidian cannot compute a Base without reading the closed notes. Use obsidian_global_search and obsidian_read_note for the notes, and bases_get_schema for the filters, formulas and views written in the .base file.";
/** What still answers the same need, when something does. */
const INSTEAD_OF: Readonly<Record<string, string>> = {
  bases_query: NO_BASE,
  bases_check: NO_BASE,
  ...Object.fromEntries(["plan", "apply", "status"].map(role =>
    [`bases_rows_patch_${role}`, "Use obsidian_frontmatter_patch_plan on the note itself."])),
  operon_query_saved_filter: "operon_query_tasks accepts the same kind of conditions as arguments.",
  operon_find_tasks: "Use operon_query_tasks with search, dates or statuses.",
  operon_resolve_task: "Use operon_query_tasks with search or pathIncludes to find the operonId.",
  operon_get_relationships: "operon_get_task returns the relations of one task.",
  operon_build_context: "Use operon_get_task, then read the notes it names.",
  operon_get_diagnostics: "operon_status reports the state of the connection.",
  operon_validate: "operon_status reports the state of the connection.",
  operon_create_periodic_task: "operon_create_task can write in a daily note given by its path.",
};

/** The end of the refusal of a tool that is turned off. */
export const insteadOfTool = (name: string): string =>
  Object.hasOwn(INSTEAD_OF, name) ? INSTEAD_OF[name]! : "No other tool does the same thing: ask the vault owner to do it in Obsidian.";

/** Arguments that name a place in the vault. What only excludes a place needs no check. */
export const PATH_ARGUMENTS: ReadonlySet<string> = new Set([
  "path", "filePath", "dirPath", "searchInPath", "sourcePath", "destinationPath", "targetPath", "targetFolder",
  "queryFilePath", "file", "base_id", "baseId", "targetIdentifier", "scopePath", "archiveDir",
  "includePaths", "folders", "pathIncludes", "datePreparationPaths",
]);
/** Values the caller writes into a note: any text is allowed there. */
const WRITTEN_VALUES = new Set(["set", "value", "properties", "fields", "spec", "patch", "json", "content", "yaml"]);
/** The text and properties of an allowed note, or a definition the user wrote: returned as they are. */
const OWN_TEXT = new Set([
  "content", "frontmatter", "props", "computed", "properties", "fields", "metadata", "formulas", "views", "filters",
  "linkText", "linkPath", "original", "displayText", "description", "snippet", "matches",
  // A tag such as #Clients/Health in an open note reads like the folder of the same name.
  "tags", "currentTags", "value", "changed",
]);

function assertArguments(value: unknown, key = ""): void {
  if (typeof value === "string") {
    if (!PATH_ARGUMENTS.has(key)) return;
    deniedFolders().assertAllowed(value);
    // `pathIncludes` holds a piece of a path, such as ".md".
    if (key !== "pathIncludes" && deniedFolders().hides(value)) throw deniedFolderRefusal();
  } else if (Array.isArray(value)) value.forEach(item => assertArguments(item, key));
  else if (value && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) if (!WRITTEN_VALUES.has(name)) assertArguments(item, name);
  }
}

/** Templater can run the code of a new note, then leave what it read in that open note. */
function assertNoTemplateCode(name: string, input: unknown): void {
  if (!getToolSurfaceEntry(name)?.annotationClass.startsWith("read-only") && JSON.stringify(input ?? null).includes("<%"))
    throw templateCodeRefusal();
}

/** Whatever the field is called: Obsidian and the bridges add new ones. */
function answersDenied(value: unknown): boolean {
  if (typeof value === "string") {
    if (!/[\\/]/u.test(value)) return false;
    return path.isAbsolute(value) ? deniedFolders().deniesAbsolute(value.replace(/:\d+$/u, "")) : deniedFolders().namesDenied(value);
  }
  if (Array.isArray(value)) return value.some(answersDenied);
  return !!value && typeof value === "object" &&
    Object.entries(value).some(([name, item]) => !OWN_TEXT.has(name) && (answersDenied(name) || answersDenied(item)));
}

function assertAnswer(name: string, result: any): void {
  // The tool has run: a refusal here must not say that nothing was written.
  const entry = getToolSurfaceEntry(name);
  const wrote = entry?.annotationClass.startsWith("read-only") || entry?.lifecycleRole === "plan" ? undefined : true;
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    let parsed: unknown;
    try { parsed = JSON.parse(item?.text); } catch { continue; }
    if (answersDenied(parsed)) throw deniedFolderRefusal(wrote);
  }
  if (answersDenied(result?.structuredContent)) throw deniedFolderRefusal(wrote);
}

/** Install after the public error boundary and before the vault instructions gate, which reads vault files. */
export function installDeniedFoldersGate(server: McpServer, runtimeMode: string): void {
  if (!deniedFolders().active) return;
  const withObsidian = !runtimeMode.startsWith("headless");
  const register = server.registerTool.bind(server) as (...args: any[]) => any;
  server.registerTool = ((name: string, configuration: any, callback: (...args: any[]) => any) =>
    register(name, configuration, async (...args: any[]) => {
      const rule = DENIED_FOLDER_RULES[name];
      if (!rule || rule === "disabled" || (rule === "without-obsidian" && withObsidian)) throw toolOffRefusal();
      if (rule === "neutral") return callback(...args);
      deniedFolders().assertLocated();
      if (rule === "external-root") return callback(...args);
      const input = args.length > 1 ? args[0] : undefined;
      // The active note is whichever one the user has open: it may be a closed one.
      if (input && "targetType" in input && input.targetType !== "filePath") throw deniedFolderRefusal();
      assertArguments(input);
      assertNoTemplateCode(name, input);
      const result = await callback(...args);
      assertAnswer(name, result);
      return result;
    })) as typeof server.registerTool;
}
