import path from "node:path";
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";

type NoteProperties = { read: (key: string) => unknown; has: (key: string) => boolean };
type Predicate = (notePath: string, properties?: NoteProperties) => boolean | undefined;
export type StoredSort = { property: string; direction: "ASC" | "DESC" };

export function requiresDesktop(feature: string): never {
  throw new McpError(BaseErrorCode.FORBIDDEN, "This Base selection requires the Obsidian Desktop engine.",
    { reasonCode: "base_row_selection_requires_desktop", feature });
}

// The native formula parser rejects line separators inside its quoted strings.
const quote = String.raw`"[^"\\\u0000-\u001f\u2028\u2029]*"`;
const fileMethod = new RegExp(String.raw`^file\.(inFolder|path\.startsWith|hasProperty)\((${quote})\)$`, "u");
const compare = new RegExp(String.raw`^file\.(path|ext) *(==|!=) *(${quote})$`, "u");
const literal = String.raw`(?:null|true|false|-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,6})?|${quote})`;
const propertyComparison = new RegExp(String.raw`^(note\.)?([a-zA-Z][a-zA-Z0-9_]*) *(==|!=|<=|>=|<|>) *(${literal})$`, "u");
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const everyRow: Predicate = () => true;
const rootKeys = new Set(["filters", "properties", "views", "formulas"]);
const viewKeys = new Set(["type", "name", "filters", "order", "sort", "limit", "columnSize"]);
const displayKeys = new Set(["columns", "indentProperties", "rowHeight", "image", "imageAspectRatio",
  "imageFit", "cardSize", "bullets", "default", "options", "markers", "separator", "summaries"]);
const propertyDisplayKeys = new Set(["displayName", "name", "label", "kind", "key", "type", "valueType"]);
const reservedIdentifiers = new Set(["note", "file", "formula", "this", "true", "false", "null", "and", "or", "not"]);
// The parser treats these lowercase tokens as literals after note. as well.
const literalIdentifiers = new Set(["true", "false", "null"]);
// Obsidian 1.15.1 skips ASCII space, tab, LF and CR between formula tokens.
const filterToken = new RegExp(String.raw`(${quote})|([ \t\r\n]+)|(&&)|[^"\p{Z}\p{Cc}\p{Cf}]`, "guy");
const trimFilterExpression = (value: string) => value.replace(/^ +| +$/gu, "");

function lexFilter(value: string): string[] {
  let end = 0;
  let expression = "";
  const operands: string[] = [];
  for (const token of value.matchAll(filterToken)) {
    if (token[3]) {
      operands.push(trimFilterExpression(expression));
      expression = "";
    } else {
      expression += token[2] ? " " : token[0];
    }
    end = token.index + token[0].length;
  }
  // An unmatched character is outside the supported lexical subset. Quoted
  // tokens keep their original spelling for the individual predicate semantics.
  if (end !== value.length) return unsupportedExpression(value);
  operands.push(trimFilterExpression(expression));
  return operands;
}

const checkLiteral = (value: string) => {
  if (value !== value.normalize("NFC")) requiresDesktop("non_nfc_path_literal");
};

function unsupportedExpression(expression: string): never {
  if (/\bfile\.name\b/u.test(expression)) requiresDesktop("file_name_semantics");
  if (/\bformula\./u.test(expression)) requiresDesktop("formula_reference");
  if (/\b(?:date|today|now|duration) *\(/u.test(expression)) requiresDesktop("date_expression");
  if (/\b(?:hasLink|linksTo|link) *\(|\bfile\.(?:links|backlinks)\b/u.test(expression)) requiresDesktop("link_context");
  if (/\bhasTag *\(|\btags\b/u.test(expression)) requiresDesktop("tags");
  if (/\bthis\./u.test(expression)) requiresDesktop("contextual_reference");
  if (/\b(?:contains|list) *\(/u.test(expression)) requiresDesktop("list_expression");
  if (/\bnote\./u.test(expression)) requiresDesktop("note_property_expression");
  requiresDesktop("filter_expression");
}

function combine(operator: "and" | "or" | "not", predicates: Predicate[]): Predicate {
  return (note, properties) => {
    let unresolved = false;
    for (const predicate of predicates) {
      const result = predicate(note, properties);
      if (result === undefined) unresolved = true;
      else if (operator === "and" ? !result : result) return operator === "or";
    }
    return unresolved ? undefined : operator !== "or";
  };
}

function proveConjunction(predicates: Predicate[]): Predicate {
  return (note, properties) => {
    let unresolved = false;
    let matches = true;
    // A false operand cannot mask an unproven operand.
    for (const predicate of predicates) {
      const result = predicate(note, properties);
      if (result === undefined) unresolved = true;
      else if (!result) matches = false;
    }
    return unresolved ? undefined : matches;
  };
}

function filterGroup(value: unknown) {
  if (!record(value)) return requiresDesktop("filter_shape");
  const [operator, ...otherKeys] = Object.keys(value);
  if (otherKeys.length || (operator !== "and" && operator !== "or" && operator !== "not")) {
    return requiresDesktop("filter_shape");
  }
  const parts = value[operator];
  if (!Array.isArray(parts)) return requiresDesktop("filter_shape");
  return { operator, parts } as const;
}

function checkFilterBudget(budget: { nodes: number }, depth: number) {
  if (++budget.nodes > 128 || depth > 12) return requiresDesktop("filter_complexity");
}

/** These views are parsed by Desktop even when their filters never run. */
function validateInactiveFilter(value: unknown, budget: { nodes: number }, depth = 0): void {
  checkFilterBudget(budget, depth);
  if (typeof value === "string" && value.length <= 1024) return;
  for (const part of filterGroup(value).parts) validateInactiveFilter(part, budget, depth + 1);
}

function comparableString(value: string) {
  // Desktop interprets these frontmatter strings as dates, Markdown or links.
  return /^[a-zA-Z0-9 _-]*$/u.test(value) && !/^\d{4}-\d{2}-\d{2}/u.test(value);
}

function validateComparisonValue(value: unknown): void {
  if (value == null || typeof value === "boolean" || typeof value === "number") return;
  if (typeof value === "string" && comparableString(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) validateComparisonValue(item);
    return;
  }
  return requiresDesktop("note_comparison_type");
}

function looseEquals(actual: unknown, expected: string | number | boolean | null): boolean {
  if (Array.isArray(actual)) return actual.length === 1 && looseEquals(actual[0], expected);
  if (actual == null || expected === null) return actual == null && expected === null;
  if (typeof actual === typeof expected) return actual === expected;
  return Number(actual) === Number(expected);
}

function validFolderArgument(value: string): boolean {
  return value !== "" && value.split("/").every(part => part && !part.startsWith(".") && !/[:\\]/u.test(part));
}

function compileExpression(operands: readonly string[], budget: { nodes: number }, keys: Set<string>,
  depth: number, requiredFolders?: Set<string>, insideNegation = false): Predicate {
  checkFilterBudget(budget, depth);
  const expression = operands.join("&&");
  if (expression.startsWith("!")) {
    const operand = trimFilterExpression(operands[0]!.slice(1));
    const last = operands.length - 1;
    const wrapped = operand.startsWith("(") && operands[last]!.endsWith(")");
    // An unwrapped comparison does not have the same precedence as !(a == b).
    if (!wrapped && !operand.startsWith("!") && (last !== 0 || !fileMethod.test(operand))) {
      return unsupportedExpression(expression);
    }
    const inner = [operand, ...operands.slice(1)];
    if (wrapped) {
      inner[0] = trimFilterExpression(inner[0]!.slice(1));
      inner[last] = trimFilterExpression(inner[last]!.slice(0, -1));
    }
    return combine("not", [compileExpression(inner, budget, keys, depth + 1, undefined, true)]);
  }
  if (operands.length > 1) {
    // The supported inline form is a flat chain of complete note comparisons.
    if (!operands.every(operand => propertyComparison.test(operand))) return unsupportedExpression(expression);
    return proveConjunction(operands.map(operand =>
      compileExpression([operand], budget, keys, depth + 1, undefined, insideNegation)));
  }
  const method = fileMethod.exec(expression);
  if (method) {
    const argument = JSON.parse(method[2]!) as string;
    if (method[1] === "inFolder") {
      // Desktop normalizes inFolder arguments before testing the canonical path.
      // Leave slash aliases and other ambiguous folder syntax to Desktop.
      if (!validFolderArgument(argument)) return requiresDesktop("folder_argument");
      const prefix = normalizeVaultPathIdentity(argument) + "/";
      requiredFolders?.add(prefix.toLowerCase());
      return note => note.startsWith(prefix);
    }
    checkLiteral(argument);
    if (method[1] === "hasProperty") {
      keys.add(argument);
      return (_note, properties) => properties?.has(argument);
    }
    const directory = argument.slice(0, Math.max(0, argument.lastIndexOf("/")));
    if (validFolderArgument(directory)) requiredFolders?.add(normalizeVaultPathIdentity(directory + "/").toLowerCase());
    return note => note.startsWith(argument);
  }
  const comparison = compare.exec(expression);
  if (comparison) {
    const [, field, operator, raw] = comparison;
    const expected = JSON.parse(raw!) as string;
    checkLiteral(expected);
    return note => {
      const extension = path.posix.extname(note);
      const actual = field === "path" ? note : extension.slice(1).toLowerCase();
      return operator === "==" ? actual === expected : actual !== expected;
    };
  }
  const property = propertyComparison.exec(expression);
  if (property) {
    const [, prefix, key, operator, raw] = property;
    const lower = key!.toLowerCase();
    if (literalIdentifiers.has(key!) || (!prefix && reservedIdentifiers.has(lower)) ||
        lower === "tags" || lower === "position" || Object.hasOwn(Object.prototype, key!)) {
      return unsupportedExpression(expression);
    }
    const expected = JSON.parse(raw!) as string | number | boolean | null;
    if (operator !== "==" && operator !== "!=") {
      if (typeof expected !== "number") return requiresDesktop("note_comparison_literal");
      keys.add(key!);
      return (_note, properties) => {
        if (!properties) return undefined;
        const actual = properties.read(key!);
        // Missing values are unordered. Desktop can invert an ordered
        // comparison under !, so only prove absence in positive predicates.
        if (actual === undefined && !insideNegation) return false;
        if (typeof actual !== "number" || !Number.isFinite(actual)) {
          return requiresDesktop("note_comparison_type");
        }
        switch (operator) {
          case "<": return actual < expected;
          case "<=": return actual <= expected;
          case ">": return actual > expected;
          default: return actual >= expected;
        }
      };
    }
    if (typeof expected === "string" && !comparableString(expected)) return requiresDesktop("note_comparison_literal");
    keys.add(key!);
    return (_note, properties) => {
      if (!properties) return undefined;
      const actual = properties.read(key!);
      validateComparisonValue(actual);
      return looseEquals(actual, expected) === (operator === "==");
    };
  }
  return unsupportedExpression(expression);
}

function compile(value: unknown, budget: { nodes: number }, keys: Set<string>,
  depth = 0, requiredFolders?: Set<string>, insideNegation = false): Predicate {
  if (typeof value === "string" && value.length <= 1024) {
    return compileExpression(lexFilter(value), budget, keys, depth, requiredFolders, insideNegation);
  }
  checkFilterBudget(budget, depth);
  const { operator, parts } = filterGroup(value);
  if (!parts.length || operator === "not" && parts.length !== 1) return requiresDesktop("filter_shape");
  // Check all branches before evaluating any row.
  const predicates = parts.map(part => compile(part, budget, keys, depth + 1,
    operator === "and" ? requiredFolders : undefined, insideNegation || operator === "not"));
  return operator === "and" ? proveConjunction(predicates) : combine(operator, predicates);
}

function validStoredOrder(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && item.length > 0);
}

function normalizeColumn(value: string): string {
  if (value === "file") return "file.file";
  return /^(?:file|note|formula)\./u.test(value) ? value : "note." + value;
}

function readViewSort(view: Record<string, unknown>): StoredSort[] {
  if (!Object.hasOwn(view, "sort")) return [];
  if (!Array.isArray(view.sort)) return requiresDesktop("view_sort");
  const order = new Set(((view.order as string[] | undefined) ?? ["file.name"]).map(normalizeColumn));
  const result: StoredSort[] = [];
  for (const item of view.sort) {
    if (!record(item) || Object.keys(item).some(key => key !== "property" && key !== "direction") ||
        typeof item.property !== "string" || !item.property ||
        (item.direction !== "ASC" && item.direction !== "DESC")) return requiresDesktop("view_sort");
    const property = normalizeColumn(item.property);
    if (order.has(property)) result.push({ property, direction: item.direction });
  }
  return result;
}

function validateViews(views: unknown[]) {
  const names = new Set<string>();
  const budget = { nodes: 0 };
  return views.map(view => {
    if (!record(view) || typeof view.name !== "string" || !view.name || names.has(view.name) ||
        typeof view.type !== "string" || !view.type ||
        Object.hasOwn(view, "order") && !validStoredOrder(view.order)) return requiresDesktop("base_view");
    names.add(view.name);
    if (Object.hasOwn(view, "filters")) validateInactiveFilter(view.filters, budget);
    if (Array.isArray(view.sort) && view.sort.some(item => item == null)) return requiresDesktop("base_view");
    if (Object.hasOwn(view, "groupBy") && (!record(view.groupBy) ||
        !Object.hasOwn(view.groupBy, "property") || !Object.hasOwn(view.groupBy, "direction"))) {
      return requiresDesktop("base_view");
    }
    if (Object.hasOwn(view, "summaries") && (!record(view.summaries) ||
        Object.values(view.summaries).some(summary => typeof summary !== "string"))) {
      return requiresDesktop("base_view");
    }
    return view;
  });
}

export function compileHeadlessBaseSelection(yaml: string, viewName?: string, evaluate = false) {
  let parsed: unknown;
  try {
    const doc = parseDocument(yaml, { merge: false, uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) return requiresDesktop("base_yaml");
    visit(doc, (_key, node) => {
      if (isAlias(node) || ((isMap(node) || isSeq(node) || isScalar(node)) && (node.anchor || node.tag))) {
        requiresDesktop("base_structure");
      }
      if (isPair(node) && (!isScalar(node.key) || typeof node.key.value !== "string" ||
          node.key.value === "<<" || node.key.value === "__proto__")) {
        requiresDesktop("base_structure");
      }
    });
    parsed = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    if (error instanceof McpError) throw error;
    return requiresDesktop("base_yaml");
  }
  if (!record(parsed) || !Array.isArray(parsed.views)) return requiresDesktop("base_view");
  const formulas = Object.hasOwn(parsed, "formulas") ? parsed.formulas : {};
  if (!record(formulas) || Object.values(formulas).some(value => typeof value !== "string") ||
      evaluate && Object.keys(formulas).length > 0) return requiresDesktop("formulas");
  if (Object.keys(parsed).some(key => !rootKeys.has(key))) return requiresDesktop("base_structure");

  // All views must parse. Only the queried view must be supported for selection.
  const views = validateViews(parsed.views);
  const view = viewName ? views.find(candidate => candidate.name === viewName) : views[0];
  if (!view) return requiresDesktop("base_view");
  const displayGrouping = !evaluate && Object.hasOwn(view, "groupBy") && !Array.isArray(view.groupOrder);
  if (Object.keys(view).some(key => key === "groupBy" && displayGrouping ? false :
      !viewKeys.has(key) && (evaluate || !displayKeys.has(key)))) {
    return requiresDesktop("base_structure");
  }
  const displayView = !evaluate && (view.type === "cards" || view.type === "list");
  if (view.type !== "table" && !displayView ||
      evaluate && (view.order as string[] | undefined)?.some(item => item.startsWith("formula."))) {
    return requiresDesktop("base_view");
  }
  const limit = view.limit;
  if (Object.hasOwn(view, "limit") && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)) {
    return requiresDesktop("view_limit");
  }
  // Desktop treats a stored zero as unlimited.
  const viewLimit = typeof limit === "number" && limit > 0 ? limit : undefined;
  const viewSort = readViewSort(view);
  if (viewSort.some(item => item.property.startsWith("formula."))) return requiresDesktop("view_sort");
  if (Object.hasOwn(view, "columnSize") && (!record(view.columnSize) ||
      Object.values(view.columnSize).some(size => typeof size !== "number" || !Number.isFinite(size)))) {
    return requiresDesktop("base_structure");
  }

  const properties = Object.hasOwn(parsed, "properties") ? parsed.properties : {};
  if (!record(properties) || Object.entries(properties).some(([key, value]) =>
    (evaluate && key.startsWith("formula.")) || !record(value) ||
    Object.entries(value).some(([option, setting]) =>
      !(evaluate ? ["displayName", "name", "label"].includes(option) : propertyDisplayKeys.has(option)) ||
      typeof setting !== "string"))) {
    return requiresDesktop("base_properties");
  }
  const projection = Object.keys(properties).filter(key => !key.startsWith("formula."));
  // The CLI uses display names as JSON keys, so a column named "path" can replace the row identity.
  if (((view.order as string[] | undefined) ?? ["file.name"]).some(column => {
    const qualified = normalizeColumn(column);
    const setting = properties[qualified];
    const label = record(setting) && typeof setting.displayName === "string" && setting.displayName;
    return (label || qualified.slice(qualified.indexOf(".") + 1)) === "path" && qualified !== "file.path";
  })) return requiresDesktop("view_column_identity");

  const budget = { nodes: 0 };
  const filterKeys = new Set<string>();
  // Only required, positive folder bounds can prove a directory is out of scope.
  const requiredFolders = new Set<string>();
  const rootFilter = Object.hasOwn(parsed, "filters") ? compile(parsed.filters, budget, filterKeys, 0, requiredFolders) : everyRow;
  const viewFilter = Object.hasOwn(view, "filters") ? compile(view.filters, budget, filterKeys, 0, requiredFolders) : everyRow;
  const matches = combine("and", [rootFilter, viewFilter]);
  return {
    properties: projection,
    filterKeys,
    viewSort,
    viewLimit,
    storedLimit: typeof limit === "number" ? limit : undefined,
    isOutsideRequiredFolders: (parent: string) => {
      const prefix = normalizeVaultPathIdentity(parent).toLowerCase();
      for (const folder of requiredFolders) {
        if (!prefix.startsWith(folder) && !folder.startsWith(prefix)) return true;
      }
      return false;
    },
    matches: (diskPath: string) => {
      if (diskPath.split("/").some(component => component.startsWith("."))) return false;
      return matches(normalizeVaultPathIdentity(diskPath)) !== false;
    },
    matchesProperties: (notePath: string, properties: NoteProperties) => matches(notePath, properties) === true,
  };
}
