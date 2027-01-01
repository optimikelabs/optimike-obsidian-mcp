/** How one Markdown checkbox line is read and ticked. Shared by the server and the Atomic Write Bridge: no dependency. */

/** Prefix up to the bracket, status character, closing bracket and spaces, text. Obsidian needs the spaces. */
const TASK_ITEM = /^([\s>]*(?:[-*+]|[0-9]+[.)])[ \t]+\[)(.)(\][ \t]+)(.*)$/u;

export type TaskItem = { status: string; text: string };

export function parseTaskItem(line: string): TaskItem | undefined {
  const match = TASK_ITEM.exec(line);
  return match ? { status: match[2], text: match[4].trim() } : undefined;
}

/** The bracket character changes; every other byte of the line stays. */
export function withTaskStatus(line: string, status: string): string {
  return line.replace(TASK_ITEM, (_, before: string, _status: string, after: string, text: string) =>
    before + status + after + text);
}

/** Any `{{key:: value}}` field: Operon owns the line, whatever the name given to its id. */
const OPERON_FIELD = /\{\{[^{}:]+::/u;

export function isOperonTaskLine(line: string): boolean {
  return OPERON_FIELD.test(line);
}

const DATE = String.raw`\uFE0F?\s*\d{4}-\d{2}-\d{2}`;
/**
 * Fields only the Tasks plugin acts on. Ticking such a line without it would lose the next occurrence, the action on
 * completion or a done date. The date fields in brackets are not listed: Dataview reads them too, and nothing is lost.
 */
const TASKS_PLUGIN_MARK = new RegExp(
  String.raw`🔁|🏁|⛔|🆔|🔺|⏫|🔼|🔽|⏬|(?:🛫|➕|⏳|⌛|📅|📆|🗓|✅|❌)${DATE}` +
    String.raw`|[[(]\s*(?:repeat|onCompletion|dependsOn|id|priority)\s*::`, "u");

export function hasTasksPluginMark(line: string): boolean {
  return TASKS_PLUGIN_MARK.test(line);
}

const TRAILING_FIELDS = new RegExp(String.raw`(?:^|\s)(?:\^[A-Za-z0-9-]+$|[[(][^\][()]*::|${TASKS_PLUGIN_MARK.source})`, "u");

/** The words of a task without its fields, dates, block id and trailing tags. */
export function bareTaskText(text: string): string {
  const cut = text.search(TRAILING_FIELDS);
  return (cut === -1 ? text : text.slice(0, cut)).replace(/(?:\s+#[^\s#]+)+\s*$/u, "").trim();
}

export const isTickedStatus = (status: string) => status === "x" || status === "X";

export type TaskToggleRefusal =
  | "task_already_in_state"
  | "task_never_done"
  | "tasks_plugin_required"
  | "tasks_plugin_unusable"
  | "task_requires_obsidian";

/** `lines` replaces the task line: none when the plugin deletes it, two when it adds the next occurrence. */
export type TaskToggleResult = { engine: "obsidian" | "tasks-plugin"; lines: string[] } | { refusal: TaskToggleRefusal };

/** What Obsidian's own checkbox gives, reached by one or two clicks. */
export function toggleWithoutPlugin(line: string, done: boolean): TaskToggleResult {
  const status = parseTaskItem(line)?.status;
  if (status === undefined || (done ? isTickedStatus(status) : !isTickedStatus(status))) return { refusal: "task_already_in_state" };
  return { engine: "obsidian", lines: [withTaskStatus(line, done ? "x" : " ")] };
}
