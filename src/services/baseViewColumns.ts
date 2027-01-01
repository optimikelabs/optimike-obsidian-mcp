/** What a column shows: like Obsidian, a property whose name differs only by case when none has this exact name. */
export function noteColumnValue(frontmatter: Readonly<Record<string, unknown>>, column: string): unknown {
  const name = column.replace(/^note\./u, "");
  const key = Object.hasOwn(frontmatter, name) ? name : Object.keys(frontmatter).find((other) => other.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : frontmatter[key];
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
