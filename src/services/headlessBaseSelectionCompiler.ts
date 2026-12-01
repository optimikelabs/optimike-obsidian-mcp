import path from "node:path";
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";

type Predicate = (notePath: string) => boolean;

export function requiresDesktop(feature: string): never {
  throw new McpError(BaseErrorCode.FORBIDDEN, "This Base selection requires the Obsidian Desktop engine.",
    { reasonCode: "base_row_selection_requires_desktop", feature });
}

const quote = String.raw`"[^"\\\u0000-\u001f]*"`;
const inFolder = new RegExp(String.raw`^file\.inFolder\((${quote})\)$`, "u");
const compare = new RegExp(String.raw`^file\.(path|ext)\s*(==|!=)\s*(${quote})$`, "u");
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const everyRow: Predicate = () => true;
const rootKeys = new Set(["filters", "properties", "views", "formulas"]);
const viewKeys = new Set(["type", "name", "filters", "order", "sort", "limit", "columnSize"]);
const checkLiteral = (value: string) => {
  if (value !== value.normalize("NFC")) requiresDesktop("non_nfc_path_literal");
};

function unsupportedExpression(expression: string): never {
  if (/\bfile\.name\b/u.test(expression)) requiresDesktop("file_name_semantics");
  if (/\bformula\./u.test(expression)) requiresDesktop("formula_reference");
  if (/\b(?:date|today|now|duration)\s*\(/u.test(expression)) requiresDesktop("date_expression");
  if (/\b(?:hasLink|linksTo|link)\s*\(|\bfile\.(?:links|backlinks)\b/u.test(expression)) requiresDesktop("link_context");
  if (/\bhasTag\s*\(|\btags\b/u.test(expression)) requiresDesktop("tags");
  if (/\bthis\./u.test(expression)) requiresDesktop("contextual_reference");
  if (/\b(?:contains|list)\s*\(/u.test(expression)) requiresDesktop("list_expression");
  if (/\bnote\./u.test(expression)) requiresDesktop("note_property_expression");
  requiresDesktop("filter_expression");
}

function compile(value: unknown, budget: { nodes: number }, depth = 0): Predicate {
  if (++budget.nodes > 128 || depth > 12) return requiresDesktop("filter_complexity");
  if (typeof value === "string" && value.length <= 1024) {
    const expression = value.trim();
    const folder = inFolder.exec(expression);
    if (folder) {
      const directory = JSON.parse(folder[1]!) as string;
      if (!directory || directory.split("/").some(part => !part || part.startsWith(".") || /[:\\]/u.test(part))) {
        return requiresDesktop("folder_argument");
      }
      checkLiteral(directory);
      return note => note.startsWith(directory + "/");
    }
    const comparison = compare.exec(expression);
    if (comparison) {
      const [, field, operator, literal] = comparison;
      const expected = JSON.parse(literal!) as string;
      checkLiteral(expected);
      return note => {
        const extension = path.posix.extname(note);
        const actual = field === "path" ? note : extension.slice(1).toLowerCase();
        return operator === "==" ? actual === expected : actual !== expected;
      };
    }
    return unsupportedExpression(expression);
  }
  if (!record(value)) return requiresDesktop("filter_shape");
  const keys = Object.keys(value);
  const operator = keys[0];
  if (keys.length !== 1 || (operator !== "and" && operator !== "or" && operator !== "not")) {
    return requiresDesktop("filter_shape");
  }
  const parts = value[operator];
  if (!Array.isArray(parts) || !parts.length || operator === "not" && parts.length !== 1) {
    return requiresDesktop("filter_shape");
  }
  // Compile every branch before evaluating any selected row.
  const predicates = parts.map(part => compile(part, budget, depth + 1));
  if (operator === "not") return note => !predicates[0]!(note);
  if (operator === "and") return note => predicates.every(predicate => predicate(note));
  return note => predicates.some(predicate => predicate(note));
}

export function compileHeadlessBaseSelection(yaml: string, viewName?: string) {
  let parsed: unknown;
  try {
    const doc = parseDocument(yaml, { merge: false, uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) return requiresDesktop("base_yaml");
    visit(doc, (_key, node) => {
      if (isAlias(node) || ((isMap(node) || isSeq(node) || isScalar(node)) && (node.anchor || node.tag))) {
        requiresDesktop("base_structure");
      }
      if (isPair(node) && (!isScalar(node.key) || typeof node.key.value !== "string" || node.key.value === "<<")) {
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
  if (!record(formulas) || Object.values(formulas).some(value => typeof value !== "string")) {
    return requiresDesktop("formulas");
  }
  if (Object.keys(parsed).some(key => !rootKeys.has(key)) || parsed.views.some(view =>
    !record(view) || Object.keys(view).some(key => !viewKeys.has(key)))) return requiresDesktop("base_structure");
  // Match Desktop's default and exact view name. Duplicate names are ambiguous.
  const views = parsed.views as Record<string, unknown>[];
  if (views.length === 0 || views.some(view => typeof view.name !== "string" ||
      !view.name || view.type !== "table" ||
      (Object.hasOwn(view, "order") && (!Array.isArray(view.order) ||
        view.order.some(item => typeof item !== "string" || !item || item.startsWith("formula.")))))) {
    return requiresDesktop("base_view");
  }
  const properties = Object.hasOwn(parsed, "properties") ? parsed.properties : {};
  if (!record(properties) || Object.entries(properties).some(([key, value]) =>
    key.startsWith("formula.") || !record(value) ||
    Object.entries(value).some(([option, setting]) =>
      !["displayName", "name", "label"].includes(option) || typeof setting !== "string"))) {
    return requiresDesktop("base_properties");
  }
  const budget = { nodes: 0 };
  const rootFilter = Object.hasOwn(parsed, "filters") ? compile(parsed.filters, budget) : everyRow;
  const viewFilters = new Map<string, Predicate>();
  for (const view of views) {
    const name = view.name as string;
    if (viewFilters.has(name)) return requiresDesktop("base_view");
    if (Object.hasOwn(view, "limit")) return requiresDesktop("view_limit");
    if (Object.hasOwn(view, "sort") && (!Array.isArray(view.sort) || view.sort.some(item =>
      !record(item) || Object.keys(item).some(key => key !== "property" && key !== "direction") ||
      typeof item.property !== "string" || item.property.startsWith("formula.") ||
      (item.direction !== "ASC" && item.direction !== "DESC")))) return requiresDesktop("view_sort");
    if (Object.hasOwn(view, "columnSize") && (!record(view.columnSize) ||
      Object.values(view.columnSize).some(size => typeof size !== "number" || !Number.isFinite(size)))) {
      return requiresDesktop("base_structure");
    }
    viewFilters.set(name, Object.hasOwn(view, "filters") ? compile(view.filters, budget) : everyRow);
  }
  const viewFilter = viewFilters.get(viewName ?? views[0]!.name as string);
  if (!viewFilter) return requiresDesktop("base_view");
  const matches = (note: string) => rootFilter(note) && viewFilter(note);
  return {
    hasFormulas: Object.keys(formulas).length > 0,
    hasViewSort: Object.hasOwn(views.find(view => view.name === (viewName ?? views[0]!.name))!, "sort"),
    properties: Object.keys(properties),
    matches: (diskPath: string) => {
      // Exclude hidden entries and ancestors even for negated filters.
      if (diskPath.split("/").some(component => component.startsWith("."))) return false;
      return matches(normalizeVaultPathIdentity(diskPath));
    },
  };
}
