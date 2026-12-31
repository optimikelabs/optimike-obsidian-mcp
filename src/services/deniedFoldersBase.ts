/**
 * What a Base may compute when folders are closed to the AI. Only the words known
 * to answer about the note of the row itself are accepted; any other word, a new
 * Obsidian function included, is refused. In Obsidian another note is reached only
 * through `file(…)`, `asFile()`, `this`, `image(link)` or `backlinks`, and a file has
 * no computed name as long as `file` is always followed by a property written out.
 */
const words = (text: string) => new Set(text.trim().split(/\s+/u).map(word => word.toLowerCase()));
const FILE_PROPERTIES = words("name basename fullname path folder ext ctime mtime size tags properties");
/** Not here, on purpose: `file`, `asFile`, `linksTo`, and `image`, which turns a guessed title into its path. */
const FUNCTIONS = words(`
  now today date if random list link number duration icon html escapeHTML max min
  toString isTruthy isType isEmpty hasTag inFolder hasProperty hasLink asLink matches
  startsWith endsWith trim title replace reverse lower split contains containsAny containsAll slice repeat
  round ceil floor abs toFixed earliest latest median mean sum stddev join flat unique sort map filter reduce
  keys values format time relative
`);

const BLANK = /[ \t\r\n]+/uy;
const NUMBER = /\d+(?:\.\d+)?/uy;
const WORD = /[\p{L}\p{M}_$\u00a1-\u{10ffff}][\p{L}\p{M}\p{N}_$\u00a1-\u{10ffff}]*/uy;
const STRING = /"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'/uy;
const REGEXP = /\/(?:[^/\\]|\\[^])+\/[a-z]*/uy;
const SIGN = /[()[\],.+\-*/%!=<>&|]/uy;

/** The words and signs of an expression, or nothing when it holds anything else. Texts and patterns become `""`. */
function tokensOf(text: string): string[] | undefined {
  const tokens: string[] = [];
  let index = 0;
  const read = (pattern: RegExp) => {
    pattern.lastIndex = index;
    const found = pattern.exec(text)?.[0];
    if (found) index += found.length;
    return found;
  };
  while (index < text.length) {
    if (read(BLANK)) continue;
    // As in Obsidian, a slash opens a pattern where a value is expected, and divides after a value.
    const afterValue = /^(?:""|[^()[\],.+\-*/%!=<>&|]+|[)\]])$/u.test(tokens.at(-1) ?? "(");
    const token = read(NUMBER) ?? read(WORD)?.toLowerCase() ?? (read(STRING) || (!afterValue && read(REGEXP)) ? '""' : undefined) ??
      (afterValue || text[index] !== "/" ? read(SIGN) : undefined);
    if (token === undefined) return undefined;
    tokens.push(token);
  }
  return tokens;
}

function expressionIsOwn(text: string): boolean {
  const tokens = tokensOf(text);
  return !!tokens && tokens.every((token, index) => {
    // A call names its function: never the result of an index or of a parenthesis.
    if (token === "(") return !/^(?:""|[)\]]|\d.*)$/u.test(tokens[index - 1] ?? "");
    if (!/^[^\d"()[\],.+\-*/%!=<>&|]/u.test(token)) return true;
    if (tokens[index + 1] === "(") return FUNCTIONS.has(token);
    if (tokens[index - 1] === ".") return tokens[index - 2] !== "file" || tokens[index - 3] === "." || FILE_PROPERTIES.has(token);
    return token !== "this" && (token !== "file" || tokens[index + 1] === ".");
  });
}

/** A column, a sort or a group names one property; only those of `file` can lead to other notes. */
export function propertyIsOwn(id: string): boolean {
  const [, name] = /^\s*file\s*\.(.*)$/isu.exec(id) ?? [];
  return name === undefined || name.trim().toLowerCase() === "file" || FILE_PROPERTIES.has(name.trim().toLowerCase());
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function filterIsOwn(filter: unknown): boolean {
  if (filter === undefined || filter === null) return true;
  if (typeof filter === "string") return expressionIsOwn(filter);
  if (Array.isArray(filter)) return filter.every(filterIsOwn);
  return isRecord(filter) && Object.entries(filter).every(([name, part]) => ["and", "or", "not"].includes(name) && filterIsOwn(part));
}

const expressionsAreOwn = (values: unknown) => values === undefined || values === null ||
  (isRecord(values) && Object.values(values).every(value => typeof value !== "string" || expressionIsOwn(value)));

/** Every name and text below a value. */
const textsOf = (value: unknown): string[] => typeof value === "string" ? [value]
  : value && typeof value === "object" ? Object.entries(value).flatMap(([name, item]) => [name, ...textsOf(item)]) : [];

export const viewsOf = (base: unknown): Array<Record<string, unknown>> =>
  isRecord(base) && Array.isArray(base.views) ? base.views.filter(isRecord) : [];

/** A whole Base: nothing in it reads another note than the one of the row. */
export function baseIsOwn(base: unknown): boolean {
  if (base === null || base === undefined) return true;
  if (!isRecord(base)) return false;
  const { filters, formulas, summaries, properties: _shownNames, views: _views, ...unknown } = base;
  return Object.keys(unknown).length === 0 && filterIsOwn(filters) && expressionsAreOwn(formulas) && expressionsAreOwn(summaries) &&
    viewsOf(base).every(({ name: _shownName, filters: own, ...options }) => filterIsOwn(own) && textsOf(options).every(propertyIsOwn));
}

/**
 * The filter and the sort of a request. A formula is refused too: the bridge first counts every row of the
 * Base against a cap, the closed ones included, and answers differently past it, so a Base that selects
 * just enough open notes would spell out closed titles and properties.
 */
export function requestIsOwn(filter: unknown, sort: unknown): boolean {
  const property = (id: string) => propertyIsOwn(id) && !/^\s*formula\s*\./iu.test(id);
  const statement = (text: string) => expressionIsOwn(text) &&
    tokensOf(text)!.every((token, index, all) => token !== "formula" || all[index - 1] === ".");
  const node = (value: unknown): boolean => typeof value === "string" ? statement(value)
    : Array.isArray(value) ? value.every(node)
      : !isRecord(value) || Object.entries(value).every(([name, item]) => ["and", "or", "not"].includes(name) ? node(item) : property(name));
  return node(filter) && (!Array.isArray(sort) || sort.every(item => property(String((item as { prop?: unknown } | null)?.prop ?? ""))));
}
