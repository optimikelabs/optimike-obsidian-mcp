// Synthetic stand-in for Obsidian's `base:query` CLI handler, for Bridge tests.
//
// Like the native handler it reads the Base through `vault.cachedRead`, keeps
// the rows matching the global and view filters, applies the view limit and
// returns rows keyed by column display name, with null for empty cells.
// Filters support a small set of path/folder expressions and `{ and: [...] }`.
// Formula results come from a per-expression table instead of a real parser.
export const PARSE_ERRORS = new Set(['if(file.name == "x", 1', '"unterminated + file.name']);

function evaluateExpression(expression, row, table) {
  if (expression === '"PARSED"') return "PARSED";
  const probe = /^if\(false, (.*), "PARSED"\)$/s.exec(expression);
  // Like Obsidian's parser, an empty argument (`if(false, , ...)`) does not parse.
  if (probe) return PARSE_ERRORS.has(probe[1]) || probe[1].trim() === "" ? null : "PARSED";
  if (expression === '"oobb-canary:" + file.name') return `oobb-canary:${row.name}`;
  if (expression === "oobbCanaryMissingFunction()") {
    return "unknownFunctionValue" in table
      ? table.unknownFunctionValue
      : "Error: Unknown function oobbCanaryMissingFunction.";
  }
  if (PARSE_ERRORS.has(expression)) return null;
  const compute = table[expression];
  return compute ? compute(row) : null;
}

function matches(filter, row) {
  if (filter === undefined || filter === null) return true;
  if (typeof filter === "string") {
    const list = /^\[(.*)\]\.contains\(file\.path\)$/s.exec(filter);
    if (list) return JSON.parse(`[${list[1]}]`).includes(row.path);
    const suffix = /^file\.path\.endsWith\("([^"]*)"\)$/.exec(filter);
    if (suffix) return row.path.endsWith(suffix[1]);
    const folder = /^file\.inFolder\("(.*)"\)$/.exec(filter);
    if (!folder) throw new Error(`fixture does not support filter ${filter}`);
    return row.path.startsWith(`${folder[1]}/`);
  }
  if (Array.isArray(filter.and)) return filter.and.every((part) => matches(part, row));
  throw new Error("fixture does not support this filter shape");
}

/** A value as Obsidian holds it: text on demand, and an empty one for a property the note lacks. */
class Value {
  constructor(data) { this.data = data; }
  toString() { return this.data === null ? "null" : String(this.data); }
  isTruthy() { return Boolean(this.data); }
}
const NULL = new Value(null);
/** Obsidian's list: `length()` and `get(index)`, as in its public class. */
class ListValue extends Value {
  length() { return this.data.length; }
  get(index) { return new Value(this.data[index]); }
  toString() { return this.data.join(", "); }
}
const asValue = (data) => data === undefined || data === null ? NULL : Array.isArray(data) ? new ListValue(data) : new Value(data);

/** The public class whose `data` and `groupedData` Obsidian's own views show. */
export class BasesQueryResult {
  constructor(app, config, allProperties, entries) {
    Object.assign(this, { app, config, allProperties });
    this.applySort(entries);
    this.applyLimit(entries);
    this.data = entries;
  }
  /** Like Obsidian, a sort on a property missing from `allProperties` is skipped; without any left, by name. */
  applySort(entries) {
    const sort = this.config.sort.filter(({ property }) => this.allProperties.includes(property));
    if (sort.length === 0) entries.sort((a, b) => a.file.path.split("/").pop().localeCompare(b.file.path.split("/").pop()));
    entries.sort((a, b) => {
      for (const { property, direction } of sort) {
        const [x, y] = [a.getValue(property), b.getValue(property)];
        if (x === y) continue;
        if (x === NULL) return 1;
        if (y === NULL) return -1;
        const order = typeof x.data === "number" ? x.data - y.data : x.toString().localeCompare(y.toString());
        if (order) return direction === "ASC" ? order : -order;
      }
      return 0;
    });
  }
  applyLimit(entries) { if (this.config.limit > 0) entries.splice(this.config.limit); }
  get groupedData() {
    const { groupBy } = this.config, groups = [];
    for (const entry of this.data) {
      const key = entry.getValue(groupBy.property);
      let group = groups.find((item) => item.key.data === key.data);
      if (!group) groups.push(group = { key, entries: [], hasKey: () => key !== NULL });
      group.entries.push(entry);
    }
    const way = groupBy.direction === "DESC" ? -1 : 1;
    return groups.sort((a, b) => a.hasKey() && b.hasKey() ? a.key.toString().localeCompare(b.key.toString()) * way : a.hasKey() ? -1 : 1);
  }
}

class BasesEntry {}
BasesEntry.FILE_PROPERTIES = ["file.name", "file.path", "file.size", "file.links"];

const propertyId = (name) => /^(?:file|note|formula)\./u.test(name) ? name : `note.${name}`;
const withId = (item) => ({ ...item, property: propertyId(item.property) });

/** Returns the handler; `calls` records every invocation. `values` of a row: what the engine holds, by property. */
export function fakeBaseQueryHandler(vault, { rows, table = {}, handlerError, rejectBase, calls = [] }) {
  return async ({ path, view, format }) => {
    calls.push({ path, view, format });
    if (handlerError) throw handlerError;
    const file = vault.getFileByPath(path);
    if (!file) throw `Base file not found: ${path}`;
    const base = JSON.parse(await vault.cachedRead(file));
    // Obsidian's Base parser throws a plain Error on a schema error.
    const rejection = rejectBase?.(base);
    if (rejection) throw rejection;
    const config = base.views.find((candidate) => candidate.name === view);
    // Like the native handler, it looks at the notes only; the screen looks at every file.
    const notes = vault.getMarkdownFiles && new Set(vault.getMarkdownFiles().map((note) => note.path));
    const entries = rows.filter((row) => !notes || notes.has(row.path)).filter((row) => matches(base.filters, row) && matches(config.filters, row)).map((row) => Object.assign(new BasesEntry(), {
      file: { path: row.path },
      getPropertyKeys: () => Object.keys(row.values ?? {}).filter((name) => name.startsWith("note.")).map((name) => name.slice("note.".length)),
      getValue: (id) => id.startsWith("formula.") ? asValue(evaluateExpression(base.formulas[id.slice("formula.".length)], row, table)) : asValue(row.values?.[id]),
    }));
    const order = config.order.map(propertyId);
    const result = new BasesQueryResult({}, { ...config, sort: (config.sort ?? []).map(withId), getSort() { return this.sort; }, groupBy: config.groupBy && withId(config.groupBy) }, order, entries);
    return JSON.stringify(
      result.data.map((entry) => {
        const out = { path: entry.file.path };
        for (const id of order) out[base.properties?.[id]?.displayName ?? id] = entry.getValue(id).data || null;
        return out;
      }),
    );
  };
}
