import path from "node:path";
import allowedValueOperations from "./baseValueOperations.json" with { type: "json" };
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";

type RecordValue = Record<string, unknown>;
type Row = {
  path: string;
  mtime: () => number;
  note: (key: string) => unknown;
  resolveLink: (linkPath: string) => string;
};
type Expression = (row: Row) => unknown;
type SortableRow = { row: { file: { path: string; name: string } }; sortKeys: unknown[] };
type Token = { text: string; kind: "string" | "number" | "name" | "operator" };
class BaseDate extends Date {
  constructor(timestamp: number, readonly dayOnly = false) {
    super(timestamp);
  }
}

class LinkValue {
  constructor(readonly path: string, readonly fragment: string, readonly raw: string, readonly label?: string) {}

  toString(): string {
    return "[[" + this.raw + (this.label === undefined ? "" : "|" + this.label) + "]]";
  }
}

class FormulaError {
  constructor(readonly error: string) {}
}

const isRecord = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (object: RecordValue, key: string): unknown => Object.hasOwn(object, key) ? object[key] : null;
const isFormulaError = (value: unknown): value is FormulaError => value instanceof FormulaError;
const isLinkValue = (value: unknown): value is LinkValue => value instanceof LinkValue;
const identifier = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const lex = /\s+|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\d+(?:\.\d+)?|[\p{L}_][\p{L}\p{N}_]*|==|!=|>=|&&|\|\||[!>()\[\],.-]/uy;
const files = new Set(["path", "folder", "name", "basename", "ext", "mtime"]);
const rootKeys = new Set(["filters", "formulas", "properties", "views"]);
const viewKeys = new Set(["type", "name", "filters", "order", "sort", "columnSize"]);
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function comparePaths(left: string, right: string): number {
  return collator.compare(left, right) || (left < right ? -1 : Number(left > right));
}

function compareBaseRowNames(left: { name: string; path: string }, right: { name: string; path: string }): number {
  return collator.compare(left.name, right.name) || comparePaths(left.path, right.path);
}

export function requiresObsidianBaseQuery(feature: string): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "This Base view requires the Obsidian engine.", {
    reasonCode: "base_query_requires_obsidian", feature, retryable: false,
  });
}

const certifiedOperations = new Set(allowedValueOperations);
const operatorFeatures: Record<string, string> = {
  "==": "equals", "!=": "not_equals", ">": "greater", ">=": "greater_or_equal",
  "&&": "logical_and", "||": "logical_or", "!": "logical_not", "-": "negative",
};

function requireValueOperation(operation: string, ...operands: unknown[]): void {
  const signature = [operation, ...operands.map(value => isFormulaError(value) ? "error" : typed(value))].join(":");
  if (!certifiedOperations.has(signature)) requiresObsidianBaseQuery(operatorFeatures[operation] ?? operation);
}

function tokenize(source: string): Token[] {
  if (source.length > 4096) return requiresObsidianBaseQuery("expression_complexity");
  const tokens: Token[] = [];
  lex.lastIndex = 0;
  while (lex.lastIndex < source.length) {
    const match = lex.exec(source);
    if (!match) return requiresObsidianBaseQuery("expression_syntax");
    const text = match[0];
    if (!text.trim()) continue;
    tokens.push({ text, kind: text.startsWith('"') || text.startsWith("'") ? "string"
      : /^\d/u.test(text) ? "number" : identifier.test(text) ? "name" : "operator" });
    if (tokens.length > 128) return requiresObsidianBaseQuery("expression_complexity");
  }
  return tokens;
}

function literalString(text: string): string {
  try {
    if (text.startsWith('"')) return JSON.parse(text) as string;
    return JSON.parse('"' + text.slice(1, -1).replace(/\\.|"/gu, match => match === '"' ? '\\"' : match === "\\'" ? "'" : match) + '"') as string;
  } catch {
    return requiresObsidianBaseQuery("string_literal");
  }
}

function fileValue(row: Row, key: string): unknown {
  const ext = path.posix.extname(row.path);
  switch (key) {
    case "path": return row.path;
    case "folder": return path.posix.dirname(row.path) === "." ? "/" : path.posix.dirname(row.path);
    case "name": return ext.toLowerCase() === ".md" ? path.posix.basename(row.path, ext) : path.posix.basename(row.path);
    case "basename": return path.posix.basename(row.path, ext);
    case "ext": return ext.slice(1).toLowerCase();
    case "mtime": return new Date(row.mtime());
    default: return requiresObsidianBaseQuery("file." + key);
  }
}

function linkValue(row: Row, raw: string, label?: string): LinkValue {
  const definition = /^\[\[([\s\S]*?)\]\]$/u.exec(raw)?.[1] ?? raw;
  const alias = definition.indexOf("|");
  const link = alias < 0 ? definition : definition.slice(0, alias);
  const [target = "", ...tail] = link.split("#");
  return new LinkValue(row.resolveLink(target), tail.join("#"), link, label ?? (alias < 0 ? undefined : definition.slice(alias + 1)));
}

function noteValue(row: Row, key: string): unknown {
  return typedNoteValue(row, row.note(key));
}

function typedNoteValue(row: Row, value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    if (depth >= 16) return requiresObsidianBaseQuery("property_complexity");
    return value.map(item => typedNoteValue(row, item, depth + 1));
  }
  if (typeof value !== "string") return value ?? null;
  const wiki = /^\[\[([\s\S]*?)\]\]$/u.exec(value);
  return wiki ? linkValue(row, value) : dateValue(value) ?? value;
}

function truth(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isFormulaError(value)) return false;
  if (isRecord(value) && !(value instanceof Date) && !isLinkValue(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function dateOrder(a: Date, b: Date): number {
  const dayOnly = (value: Date) => value instanceof BaseDate && value.dayOnly;
  if (!dayOnly(a) && !dayOnly(b)) return +a - +b;
  const day = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
  return day(a) - day(b);
}

function equal(left: unknown, right: unknown, row?: Row): boolean {
  if (isLinkValue(left) && isLinkValue(right)) return left.path === right.path;
  if (isLinkValue(left) && typeof right === "string") {
    if (row && /^\[\[[\s\S]*\]\]$/u.test(right)) return left.path === linkValue(row, right).path;
    return left.raw === right;
  }
  if (typeof left === "string" && isLinkValue(right)) return equal(right, left, row);
  if (left instanceof Date || right instanceof Date) {
    const a = dateValue(left);
    const b = dateValue(right);
    return a !== null && b !== null && dateOrder(a, b) === 0;
  }
  if (isRecord(left) && isRecord(right) || Array.isArray(left) && Array.isArray(right)) {
    return requiresObsidianBaseQuery("structured_comparison");
  }
  if (scalar(left) && scalar(right) && typeof left !== typeof right) return Number(left) === Number(right);
  return left === right;
}

function valueText(value: unknown, depth = 0): string {
  if (depth >= 16) return requiresObsidianBaseQuery("property_complexity");
  if (isLinkValue(value)) return value.toString();
  if (value instanceof Date) return requiresObsidianBaseQuery("date_text_conversion");
  if (Array.isArray(value)) return value.map(item => valueText(item, depth + 1)).join(", ");
  if (isRecord(value)) return JSON.stringify(Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [key, valueText(item, depth + 1)])));
  return String(value);
}

function relation(operator: string, left: unknown, right: unknown, row: Row): unknown {
  requireValueOperation(operator, left, right);
  if (isFormulaError(left)) return left;
  if (isFormulaError(right)) return right;
  if (operator === "==" || operator === "!=") return equal(left, right, row) === (operator === "==");
  if (left == null || right == null) return null;
  if (left instanceof Date || right instanceof Date) {
    const a = dateValue(left);
    const b = dateValue(right);
    if (!a || !b) return false;
    return operator === ">" ? +a > +b : +a >= +b;
  }
  if (typeof left === "number" || typeof right === "number") {
    const a = typeof left === "number" ? left : Number(scalar(left) ? left : valueText(left));
    const b = typeof right === "number" ? right : Number(scalar(right) ? right : valueText(right));
    return operator === ">" ? a > b : a >= b;
  }
  const a = valueText(left);
  const b = valueText(right);
  return operator === ">" ? a > b : a >= b;
}

function typed(value: unknown): string {
  if (value === null) return "null";
  if (value instanceof Date) return "date";
  if (isLinkValue(value)) return "link";
  if (Array.isArray(value)) return "list";
  return typeof value;
}

function numberValue(value: unknown): number | null | FormulaError {
  if (value == null || isFormulaError(value)) return value as null | FormulaError;
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string") {
    if (/^[-+]?0[bo]/iu.test(value.trim())) return requiresObsidianBaseQuery("number");
    const number = /^[-+]?0x/iu.test(value.trim()) ? Number.parseFloat(value) : Number(value);
    if (value.trim() && Number.isFinite(number)) return number;
    if (Number.isFinite(Number.parseFloat(value))) return requiresObsidianBaseQuery("number");
  }
  if (Array.isArray(value) || isRecord(value) && !isLinkValue(value) && !(value instanceof Date)) {
    return new FormulaError('Unable to convert "' + (Array.isArray(value) ? "List" : "Object") + '" to a number.');
  }
  return new FormulaError('Unable to parse "' + valueText(value) + '" as a number.');
}

function dateValue(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u.test(value)) return null;
  const date = new Date(value.length === 10 ? value + "T00:00:00" : value);
  return Number.isFinite(+date) ? new BaseDate(+date, value.length === 10) : null;
}

function typeLabel(value: unknown): string {
  const type = typed(value);
  return type[0]!.toUpperCase() + type.slice(1);
}

function applyMethod(name: string, value: unknown, argument: unknown, row: Row): unknown {
  requireValueOperation(name, value, argument);
  if (isFormulaError(value)) return value;
  if (isFormulaError(argument)) return argument;
  if (name === "isType") return typed(value) === argument || isLinkValue(value) && argument === "string";
  if (value == null) return null;
  if (name === "contains" && Array.isArray(value)) return value.some(item => equal(item, argument, row));
  const text = isLinkValue(value) ? value.toString() : value;
  if (typeof text !== "string") return new FormulaError('Cannot find function "' + name + '" on type ' + typeLabel(value));
  if (typeof argument !== "string") {
    return new FormulaError('Type error in "' + name + '", parameter "' + (name === "contains" ? "value" : "query") +
      '". Expected String, given ' + typeLabel(argument) + '.');
  }
  return name === "startsWith" ? text.startsWith(argument) : text.toLowerCase().includes(argument.toLowerCase());
}

function logical(operator: "and" | "or", expressions: Expression[], row: Row): unknown {
  for (const expression of expressions) {
    const value = expression(row);
    requireValueOperation(operator === "and" ? "&&" : "||", value);
    if (isFormulaError(value)) return value;
    if (truth(value) === (operator === "or")) return operator === "or";
  }
  return operator === "and";
}

function precedence(op?: string): number {
  switch (op) {
    case "||": return 1;
    case "&&": return 2;
    case "==":
    case "!=": return 3;
    case ">":
    case ">=": return 4;
    default: return 0;
  }
}

class Parser {
  private offset = 0;

  constructor(private readonly tokens: Token[], private readonly formula: (key: string) => Expression) {}

  parse(): Expression {
    const result = this.binary();
    if (this.peek()) return requiresObsidianBaseQuery("expression_syntax");
    return result;
  }

  private peek(): Token | undefined {
    return this.tokens[this.offset];
  }

  private take(): Token {
    return this.tokens[this.offset++] ?? requiresObsidianBaseQuery("expression_syntax");
  }

  private match(wanted: string): boolean {
    if (this.peek()?.text !== wanted) return false;
    this.offset++;
    return true;
  }

  private expect(wanted: string): void {
    if (!this.match(wanted)) requiresObsidianBaseQuery("expression_syntax");
  }

  private named(): string {
    const token = this.take();
    return token.kind === "name" ? token.text : requiresObsidianBaseQuery("property_reference");
  }

  private binary(minimum = 1): Expression {
    let left = this.unary();
    while (precedence(this.peek()?.text) >= minimum) {
      const operator = this.take().text;
      const right = this.binary(precedence(operator) + 1);
      const previous = left;
      if (operator === "&&" || operator === "||") {
        const operands = [previous, right];
        left = row => logical(operator === "&&" ? "and" : "or", operands, row);
      } else left = row => relation(operator, previous(row), right(row), row);
    }
    return left;
  }

  private unary(): Expression {
    if (this.match("!")) {
      const inner = this.unary();
      return row => {
        const value = inner(row);
        requireValueOperation("!", value);
        return value == null || isFormulaError(value) ? value : !truth(value);
      };
    }
    if (this.match("-")) {
      const inner = this.unary();
      return row => {
        const value = inner(row);
        requireValueOperation("-", value);
        if (typeof value === "number") return -value;
        return value == null || isFormulaError(value) ? value : new FormulaError("Unable to negate " + valueText(value));
      };
    }
    let expression = this.atom();
    while (this.match(".")) {
      const method = this.named();
      if (!["isType", "startsWith", "contains"].includes(method)) return requiresObsidianBaseQuery(method);
      const [argument] = this.arguments(method, 1);
      const receiver = expression;
      expression = row => applyMethod(method, receiver(row), argument!(row), row);
    }
    return expression;
  }

  private arguments(name: string, minimum: number, maximum = minimum): Expression[] {
    if (!this.match("(")) return requiresObsidianBaseQuery(name);
    const args: Expression[] = [];
    if (!this.match(")")) {
      do args.push(this.binary()); while (this.match(","));
      this.expect(")");
    }
    return args.length >= minimum && args.length <= maximum ? args : requiresObsidianBaseQuery(name);
  }

  private atom(): Expression {
    if (this.match("(")) {
      const value = this.binary();
      this.expect(")");
      return value;
    }
    const token = this.take();
    const word = token.text;
    if (token.kind === "string") {
      const value = literalString(word);
      return () => value;
    }
    if (token.kind === "number") return () => Number(word);
    if (token.kind !== "name") return requiresObsidianBaseQuery("expression_syntax");
    if (word === "true" || word === "false") return () => word === "true";
    if (word === "null") return () => null;
    if (word === "this") return requiresObsidianBaseQuery("this");
    if (["file", "note", "formula"].includes(word) && [".", "["].includes(this.peek()?.text ?? "")) {
      const key = this.match(".") ? this.named() : this.bracketKey();
      if (word === "formula") return this.formula(key);
      if (word === "note") return row => noteValue(row, key);
      if (key === "inFolder") {
        const [folder] = this.arguments("file.inFolder", 1);
        return row => {
          const value = folder!(row);
          requireValueOperation("file.inFolder", value);
          if (isFormulaError(value) || value == null) return value;
          if (typeof value !== "string") return requiresObsidianBaseQuery("file.inFolder");
          const name = normalizeVaultPathIdentity(value.replace(/^\/+|\/+$/gu, ""));
          return name === "" || row.path.startsWith(name + "/");
        };
      }
      if (!files.has(key)) return requiresObsidianBaseQuery("file." + key);
      return row => fileValue(row, key);
    }
    if (this.peek()?.text !== "(") return row => noteValue(row, word);
    if (!["if", "number", "date", "link"].includes(word)) return requiresObsidianBaseQuery(word);
    if (word === "if") {
      const args = this.arguments(word, 2, 3);
      return row => {
        const condition = args[0]!(row);
        requireValueOperation("if", condition);
        if (isFormulaError(condition)) return condition;
        return truth(condition) ? args[1]!(row) : args[2]?.(row) ?? null;
      };
    }
    const args = this.arguments(word, 1, word === "link" ? 2 : 1);
    const argument = args[0]!;
    if (word === "number" || word === "date") return row => {
      const value = argument(row);
      requireValueOperation(word, value);
      return word === "number" ? numberValue(value) : dateValue(value);
    };
    return row => {
      const value = argument(row);
      const display = args[1]?.(row);
      if (args.length === 1) requireValueOperation("link", value);
      else requireValueOperation("link", value, display);
      if (args.length === 2 && typeof display !== "string") return null;
      if (isFormulaError(value)) return value;
      if (isLinkValue(value)) return linkValue(row, value.raw, display as string | undefined);
      return typeof value === "string" ? linkValue(row, value, display as string | undefined) : null;
    };
  }

  private bracketKey(): string {
    this.expect("[");
    const token = this.take();
    if (token.kind !== "string") return requiresObsidianBaseQuery("property_reference");
    this.expect("]");
    return literalString(token.text);
  }
}

function compileFilter(value: unknown, expression: (source: string) => Expression, budget: { nodes: number }, depth = 0): Expression {
  if (++budget.nodes > 128 || depth > 12) return requiresObsidianBaseQuery("filter_complexity");
  if (typeof value === "string") return expression(value);
  if (isRecord(value)) {
    const [operator, ...remaining] = Object.keys(value);
    if (!remaining.length && operator && ["and", "or", "not"].includes(operator)) {
      const parts = value[operator];
      if (Array.isArray(parts) && parts.length > 0 && (operator !== "not" || parts.length === 1)) {
        const compiled = parts.map(part => compileFilter(part, expression, budget, depth + 1));
        if (operator === "not") return row => {
          const value = compiled[0]!(row);
          requireValueOperation("!", value);
          return isFormulaError(value) ? value : !truth(value);
        };
        return row => logical(operator === "and" ? "and" : "or", compiled, row);
      }
    }
  }
  return requiresObsidianBaseQuery("filter_shape");
}

function parseBase(yaml: string): RecordValue {
  if (Buffer.byteLength(yaml) > 64 * 1024) return requiresObsidianBaseQuery("base_complexity");
  const doc = parseDocument(yaml, { merge: false, uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) return requiresObsidianBaseQuery("base_yaml");
  visit(doc, (_key, node) => {
    if (isAlias(node) || ((isMap(node) || isSeq(node) || isScalar(node)) && (node.anchor || node.tag))) {
      requiresObsidianBaseQuery("base_structure");
    }
    if (isPair(node) && (!isScalar(node.key) || typeof node.key.value !== "string" || node.key.value === "<<")) {
      requiresObsidianBaseQuery("base_structure");
    }
  });
  const parsed: unknown = doc.toJS({ maxAliasCount: 0 });
  if (!isRecord(parsed)) return requiresObsidianBaseQuery("base_structure");
  const unsupported = Object.keys(parsed).find(key => !rootKeys.has(key));
  if (unsupported) return requiresObsidianBaseQuery("base_structure");
  return parsed;
}

function compareSort(a: unknown, b: unknown): number {
  if (a instanceof Date && b instanceof Date) return +a - +b;
  if (isFormulaError(a) || isFormulaError(b)) return Number(isFormulaError(a)) - Number(isFormulaError(b));
  if (equal(a, b)) return 0;
  if (typeof a === "boolean" || typeof b === "boolean") return Number(Boolean(a)) - Number(Boolean(b));
  if (a == null || b == null) return Number(a != null) - Number(b != null);
  if (typeof a === "number" && typeof b === "number") return a - b;
  return collator.compare(String(a), String(b));
}

export function compileHeadlessBaseView(yaml: string, viewName: string) {
  const base = parseBase(yaml);
  if (!Array.isArray(base.views)) return requiresObsidianBaseQuery("base_view");
  const matches = base.views.filter(view => isRecord(view) && view.name === viewName) as RecordValue[];
  if (matches.length !== 1) return requiresObsidianBaseQuery("base_view");
  const view = matches[0]!;
  if (view.type !== "table") return requiresObsidianBaseQuery("view_type");
  const unsupported = Object.keys(view).find(key => !viewKeys.has(key));
  if (unsupported) return requiresObsidianBaseQuery(["groupBy", "limit", "summaries"].includes(unsupported) ? unsupported : "view_structure");
  const formulas = Object.hasOwn(base, "formulas") ? base.formulas : {};
  if (!isRecord(formulas) || Object.keys(formulas).length > 64) return requiresObsidianBaseQuery("formulas");
  const compiled = new Map<string, Expression>();
  const visiting = new Set<string>();
  const formulaCache = new WeakMap<Row, Map<string, unknown>>();
  const expression = (source: string) => new Parser(tokenize(source), formula).parse();
  function formula(key: string): Expression {
    const existing = compiled.get(key);
    if (existing) return existing;
    const source = own(formulas as RecordValue, key);
    if (visiting.has(key)) return requiresObsidianBaseQuery("formula_cycle");
    if (typeof source !== "string") return requiresObsidianBaseQuery("formula_reference");
    visiting.add(key);
    const evaluate = expression(source);
    visiting.delete(key);
    const memo: Expression = row => {
      const values = formulaCache.get(row) ?? new Map<string, unknown>();
      formulaCache.set(row, values);
      if (!values.has(key)) values.set(key, evaluate(row));
      return values.get(key);
    };
    compiled.set(key, memo);
    return memo;
  }

  function property(key: string): Expression {
    if (key.startsWith("formula.")) return formula(key.slice("formula.".length));
    if (!key.startsWith("file.")) return row => noteValue(row, key.replace(/^note\./u, ""));
    const field = key.slice("file.".length);
    if (!files.has(field)) return requiresObsidianBaseQuery(key);
    return row => fileValue(row, field);
  }

  const formulaKeys = Object.keys(formulas);
  for (const key of formulaKeys) formula(key);
  const budget = { nodes: 0 };
  const predicates = [base, view].filter(config => Object.hasOwn(config, "filters"))
    .map(config => compileFilter(config.filters, expression, budget));
  const rawSort = own(view, "sort");
  if (rawSort !== null && (!Array.isArray(rawSort) || rawSort.length > 16)) return requiresObsidianBaseQuery("sort");
  const sort = (rawSort ?? []) as unknown[];
  const ordering = sort.map(item => {
    if (!isRecord(item) || typeof item.property !== "string" || !["ASC", "DESC"].includes(String(item.direction))) {
      return requiresObsidianBaseQuery("sort");
    }
    return { value: property(item.property), direction: item.direction === "ASC" ? 1 : -1 };
  });
  const order = own(view, "order");
  if (order !== null && (!Array.isArray(order) || order.some(key => typeof key !== "string"))) {
    return requiresObsidianBaseQuery("order");
  }
  const columns = (order ?? []) as string[];
  const projections = columns.map(key => [key, property(key)] as const);
  const sortTypes = new Map<number, string>();
  function serialize(value: unknown): unknown {
    if (value instanceof Date) return { date: value.toISOString() };
    if (isLinkValue(value)) return value.toString();
    if (Array.isArray(value)) return value.map(serialize);
    if (isRecord(value) && !isFormulaError(value)) return JSON.parse(valueText(value)) as unknown;
    return value;
  }
  return {
    matches: (row: Row) => predicates.every(predicate => truth(predicate(row))),
    values: (row: Row) => Object.fromEntries(projections.map(([key, get]) => [key, serialize(get(row))])),
    computed: (row: Row) => Object.fromEntries(formulaKeys.map(key => [key, serialize(formula(key)(row))])),
    sortKeys: (row: Row) => ordering.map(({ value }, index) => {
      const key = value(row);
      if (key == null || isFormulaError(key)) return key;
      const type = typed(key);
      if (!["number", "string", "boolean", "date"].includes(type)) return requiresObsidianBaseQuery("sort_value_type");
      const earlier = sortTypes.get(index);
      if (earlier !== undefined && earlier !== type) return requiresObsidianBaseQuery("sort_mixed_types");
      sortTypes.set(index, type);
      return key;
    }),
    compare: (left: SortableRow, right: SortableRow) => {
      for (const [index, { direction }] of ordering.entries()) {
        const a = left.sortKeys[index];
        const b = right.sortKeys[index];
        if (sortTypes.get(index) !== "boolean" && (a == null) !== (b == null)) return Number(a == null) - Number(b == null);
        const diff = compareSort(a, b);
        if (diff) return direction * diff;
      }
      if (ordering.length === 0) return compareBaseRowNames(left.row.file, right.row.file);
      return comparePaths(left.row.file.path, right.row.file.path);
    },
  };
}
