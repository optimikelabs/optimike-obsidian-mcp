import {
  hasTasksPluginMark, parseTaskItem, toggleWithoutPlugin, type TaskToggleResult,
} from "../../../src/services/taskLine.js";

export const TASK_TOGGLE_CONTRACT_VERSION = 1;
const TASKS_PLUGIN_ID = "obsidian-tasks-plugin";
/** The plugin's own test for a task; any other line is not one of its tasks. */
const TASKS_PLUGIN_LINE = /^[\s\t>]*(?:[-*+]|[0-9]+[.)]) +\[(.)\] *(.*)/u;
const DELETE_ON_COMPLETION = /(?:🏁\uFE0F?\s*|\bonCompletion\s*::\s*)delete/iu;
const MAX_LINE_BYTES = 256 * 1024;

type Status = { type: string; next: string };

const DEFAULT_STATUSES: ReadonlyArray<readonly [string, Status]> = [
  [" ", { type: "TODO", next: "x" }],
  ["x", { type: "DONE", next: " " }],
  ["/", { type: "IN_PROGRESS", next: "x" }],
  ["-", { type: "CANCELLED", next: " " }],
];

/** Statuses saved before the plugin gave them a type have none: it reads them as TODO. */
function statusesOf(settings: any): Map<string, Status> {
  const saved = settings?.statusSettings;
  const listed = [saved?.coreStatuses, saved?.customStatuses].flatMap((list) => Array.isArray(list) ? list : []);
  const statuses = new Map<string, Status>();
  for (const item of listed) {
    if (typeof item?.symbol !== "string" || statuses.has(item.symbol)) continue;
    statuses.set(item.symbol, {
      type: typeof item.type === "string" ? item.type : "TODO",
      next: typeof item.nextStatusSymbol === "string" ? item.nextStatusSymbol : "x",
    });
  }
  return statuses.size > 0 ? statuses : new Map(DEFAULT_STATUSES);
}

export function parseTaskToggleRequest(input: unknown): { path: string; line: string; done: boolean; bindingFingerprint: string } {
  const body = input as Record<string, unknown> | null;
  if (!body || typeof body !== "object" ||
      Object.keys(body).sort().join("\0") !== ["bindingFingerprint", "contractVersion", "done", "line", "path"].join("\0") ||
      body.contractVersion !== TASK_TOGGLE_CONTRACT_VERSION || typeof body.done !== "boolean" ||
      typeof body.path !== "string" || !/\.md$/iu.test(body.path) || typeof body.bindingFingerprint !== "string" ||
      typeof body.line !== "string" || /[\r\n]/u.test(body.line) || Buffer.byteLength(body.line, "utf8") > MAX_LINE_BYTES ||
      !parseTaskItem(body.line)) throw new Error("invalid_request");
  return { path: body.path, line: body.line, done: body.done, bindingFingerprint: body.bindingFingerprint };
}

/**
 * The lines a click on the checkbox gives in this vault. Computes only: nothing is written here.
 * With the Tasks plugin, its public API toggles the line, with the recurrence, dates, format and order the person set.
 * A status that needs several clicks to be done gets them, as from a person.
 */
export async function toggleTaskLine(app: any, request: { path: string; line: string; done: boolean }): Promise<TaskToggleResult> {
  const { path, line, done } = request;
  const plugin = app.plugins?.plugins?.[TASKS_PLUGIN_ID];
  if (!plugin && !app.plugins?.enabledPlugins?.has?.(TASKS_PLUGIN_ID)) {
    return hasTasksPluginMark(line) ? { refusal: "tasks_plugin_required" } : toggleWithoutPlugin(line, done);
  }
  const api = plugin?.apiV1;
  if (typeof api?.executeToggleTaskDoneCommand !== "function" || typeof plugin.loadData !== "function") {
    return { refusal: "tasks_plugin_unusable" };
  }
  const settings = await plugin.loadData();
  const filter = typeof settings?.globalFilter === "string" ? settings.globalFilter : "";
  const task = TASKS_PLUGIN_LINE.exec(line);
  // Outside the global filter, the plugin leaves the click to Obsidian.
  if (!task || !task[2].includes(filter)) return toggleWithoutPlugin(line, done);

  const statuses = statusesOf(settings);
  // The plugin reads a symbol without a status as a TODO that goes to x. A capital X is ticked for a person.
  const statusOf = (symbol: string): Status => statuses.get(symbol) ?? { type: symbol === "X" ? "DONE" : "TODO", next: "x" };
  let symbol = task[1];
  if ((statusOf(symbol).type === "DONE") === done) return { refusal: "task_already_in_state" };
  let current = line;
  const seen = new Set<string>();
  while (!seen.has(symbol)) {
    seen.add(symbol);
    symbol = statusOf(symbol).next;
    const output: unknown = api.executeToggleTaskDoneCommand(current, path);
    if (typeof output !== "string" || output.includes("\r")) return { refusal: "tasks_plugin_unusable" };
    const lines = output === "" ? [] : output.split("\n");
    const reached = statusOf(symbol).type === "DONE";
    const statusLines = lines.map((item) => TASKS_PLUGIN_LINE.exec(item)?.[1]);
    const expected = reached && DELETE_ON_COMPLETION.test(current)
      ? lines.length <= 2
      : statusLines.includes(symbol) && lines.length <= (reached ? 2 : 1);
    // The result must be tasks, with the status the settings announce: anything else means a plugin this code does not know.
    if (!expected || statusLines.includes(undefined)) return { refusal: "tasks_plugin_unusable" };
    if (reached === done) return { engine: "tasks-plugin", lines };
    // Between two clicks, a second line would have to be dropped or guessed.
    if (lines.length !== 1) return { refusal: "tasks_plugin_unusable" };
    current = lines[0]!;
  }
  return { refusal: "task_never_done" };
}
