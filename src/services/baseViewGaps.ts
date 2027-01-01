import type { BaseQueryRow } from "./obsidianRestAPI/types.js";

/**
 * What Obsidian's screen shows for a view and the returned rows do not. Each sentence names only what the .base file
 * itself says, never the content of a note.
 */
type View = Readonly<Record<string, unknown>>;
type Rows = ReadonlyArray<Pick<BaseQueryRow, "props">>;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The view a query answers for: the named one, else the first, as the Bases Bridge chooses it. */
export function queriedView(base: unknown, name?: string): View | undefined {
  const views = record(base) && Array.isArray(base.views) ? base.views.filter(record) : [];
  return name ? views.find((view) => String(view.name ?? "") === name) : views[0];
}

/** A view sorted inside its groups comes back as one list, and the group may be a property no column shows. */
function missingGroups({ groupBy }: View, rows: Rows): string | undefined {
  if (!record(groupBy) || typeof groupBy.property !== "string" || !groupBy.property) return undefined;
  const name = groupBy.property, bare = name.replace(/^(?:note|formula)\./u, "");
  const key = [name, bare, `note.${bare}`].find((candidate) => rows.some(({ props }) => props[candidate] !== undefined));
  return `Obsidian shows this view in groups, by ${name} (${String(groupBy.direction ?? "ASC")}). These rows are not grouped; ${
    key ? `the group of a row is its "${key}".` : "they do not carry the group."}`;
}

/** The Bridge returns seven file columns and drops the others. A note column may be absent because every note lacks it. */
export function missingFileColumns(view: View | undefined, rows: Rows): string | undefined {
  const order = Array.isArray(view?.order) ? view.order : [];
  const missing = [...new Set(order)].filter((name): name is string => typeof name === "string" && name.startsWith("file.") &&
    name !== "file.file" && rows.every(({ props }) => props[name] === undefined));
  return rows.length && missing.length ? `Obsidian shows this view with columns that are not returned here: ${missing.join(", ")}.` : undefined;
}

export function baseViewGaps(view: View | undefined, rows: Rows): string[] {
  if (!view || !rows.length) return [];
  return [missingGroups(view, rows)].filter((gap): gap is string => gap !== undefined);
}

export const VIEW_GAPS_UNKNOWN = "The settings of this view could not be read, so what Obsidian shows and these rows lack is not known.";
