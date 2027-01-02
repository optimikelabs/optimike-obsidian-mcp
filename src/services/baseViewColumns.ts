/** What a column shows: like Obsidian, a property whose name differs only by case when none has this exact name. */
export function noteColumnValue(frontmatter: Readonly<Record<string, unknown>>, column: string): unknown {
  const name = column.replace(/^note\./u, "");
  const key = Object.hasOwn(frontmatter, name) ? name : Object.keys(frontmatter).find((other) => other.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : frontmatter[key];
}

/**
 * A query returns notes; the screen also shows the Canvas, images and other files that pass the filters of the view.
 * `placed`: these files were counted in the view limit, as on screen. Without Obsidian, which ones a limit keeps is not known: no number then.
 */
export function otherFilesShown(count: number, viewLimit: unknown, placed: boolean): string[] {
  if (count === 0) return [];
  const limited = typeof viewLimit === "number" && viewLimit > 0;
  const said = `Obsidian ${limited && !placed ? "can also show files" : `also shows ${count} file(s)`} that are not notes in this view (Canvas, images, Bases or others). They are not returned or counted here.`;
  if (!limited) return [said];
  return [placed ? `${said} They take places in the view limit of ${viewLimit}.`
    : `${said} They can take places in the view limit of ${viewLimit}, so these rows may not be the ones on screen.`];
}

/** Obsidian reads a name without a prefix as a note property. */
const qualified = (name: string) => /^(?:file|note|formula)\./u.test(name) ? name : "note." + name;

/**
 * The note and file columns a view shows that the query does not already return, under the names the Base gives them.
 * Formula columns are left out: every formula is already returned under its own name, by the rules of `evaluate`.
 */
export function addedViewColumns(order: unknown, returned: readonly string[], formulas: readonly string[]): string[] {
  if (!Array.isArray(order)) return [];
  const names = new Set([...returned, ...formulas, "file"]), columns = new Set([...returned.map(qualified), "file.file"]);
  return order.filter((name): name is string => {
    if (typeof name !== "string" || !name || name.startsWith("formula.") || names.has(name) || columns.has(qualified(name))) return false;
    columns.add(qualified(name));
    return true;
  });
}
