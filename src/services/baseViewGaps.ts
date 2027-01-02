import type { BaseQueryRow } from "./obsidianRestAPI/types.js";

/**
 * What Obsidian's screen shows for a view and the returned rows do not. Each sentence names only what the .base file
 * itself says, never the content of a note. A property the rows do not carry is not named: with a folder closed to the
 * AI, its name could be one that only closed notes use.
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
  // Obsidian shows no groups when the direction is written otherwise.
  if (!["ASC", "DESC", undefined].includes(groupBy.direction as string | undefined)) return undefined;
  const name = groupBy.property, bare = name.replace(/^(?:note|formula)\./u, "");
  const key = [name, bare, `note.${bare}`].find((candidate) => rows.some(({ props }) => props[candidate] !== undefined));
  const order = String(groupBy.direction ?? "ASC");
  return key ? `Obsidian shows this view in groups, by ${name} (${order}). These rows are not grouped; the group of a row is its "${key}".`
    : `Obsidian shows this view in groups (${order}). These rows are not grouped and do not carry the group; the .base file names its property.`;
}

/** The Bridge returns seven file columns and drops the others. A note column may be absent because every note lacks it. */
export function missingFileColumns(view: View | undefined, rows: Rows): string | undefined {
  const order = Array.isArray(view?.order) ? view.order : [];
  const missing = [...new Set(order)].filter((name): name is string => typeof name === "string" && name.startsWith("file.") &&
    name !== "file.file" && rows.every(({ props }) => props[name] === undefined));
  return rows.length && missing.length ? `Obsidian shows this view with columns that are not returned here: ${missing.join(", ")}.` : undefined;
}

const qualified = (property: string) => property === "file" ? "file.file" : /^(?:file|note|formula)\./u.test(property) ? property : `note.${property}`;

/** Whether the `sort` of a request can use this property: of the file columns, the Bridge reads these seven only. */
export const requestSortTakes = (property: string) => !/^file(?:\.|$)/u.test(property) || /^file\.(?:name|path|folder|ext|size|ctime|mtime)$/u.test(property);

/** The screen sorts on a hidden property; `base:query`, which selects the rows, skips it. A limit then keeps other rows. */
function hiddenSort({ sort, order, limit }: View, ordered: boolean): string | undefined {
  if (!Array.isArray(sort)) return undefined;
  const shown = new Set((Array.isArray(order) ? order : ["file.name"]).filter((name) => typeof name === "string").map(qualified));
  const hidden = sort.filter((item) => record(item) && typeof item.property === "string" && item.property &&
    (item.direction === "ASC" || item.direction === "DESC") && !shown.has(qualified(item.property))).map(({ property }) => property as string);
  const limited = typeof limit === "number" && limit > 0;
  if (!hidden.length || (ordered && !limited)) return undefined;
  return `Obsidian sorts this view by a property that no column shows. That sort is not applied here: ${
    limited ? `the view is limited to ${limit}, and these rows may not be the ones Obsidian shows.` : `the .base file names it${hidden.every(requestSortTakes) ? ", and `sort` takes it" : ""}.`}`;
}

/**
 * `ordered`: the request gave its own sort, which replaces the order of the view but not the rows its limit keeps.
 * `grouped`: the answer carries the groups. `sorted`: the Bridge followed the sort on a hidden property.
 */
export function baseViewGaps(view: View | undefined, rows: Rows, { ordered, grouped, sorted }: { ordered: boolean; grouped: boolean; sorted: boolean }): string[] {
  if (!view || !rows.length) return [];
  return [grouped ? undefined : missingGroups(view, rows), sorted ? undefined : hiddenSort(view, ordered)].filter((gap): gap is string => gap !== undefined);
}

export const VIEW_GAPS_UNKNOWN = "The settings of this view could not be read, so what Obsidian shows and these rows lack is not known.";
