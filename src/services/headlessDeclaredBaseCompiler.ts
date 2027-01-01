import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import {
  ExpressionRefusal,
  parseExpression,
  type ExpressionGrammar,
  type TargetExpression,
} from "./headlessTargetBaseCompiler.js";
export { DECLARED_BASE_FEATURES } from "./headlessDeclaredBaseFeatures.js";

/**
 * The declared Bases tier reads saved filters in a closed grammar and never
 * evaluates formulas. Its rows are declared, not proven identical to Desktop.
 */
export class DeclaredBaseRefusal extends Error {
  constructor(readonly feature: string, readonly at: string, readonly offset?: number) {
    super(feature);
  }
}
function refuse(feature: string, at: string, offset?: number): never {
  throw new DeclaredBaseRefusal(feature, at, offset);
}


const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const refusalNames: Record<"function" | "method" | "file", Record<string, string>> = {
  function: { today: "date_function", now: "date_function", date: "date_function", duration: "date_function" },
  method: {
    hasLink: "link_or_tag_method", hasTag: "link_or_tag_method", linksTo: "link_or_tag_method",
    map: "list_transform", filter: "list_transform", reduce: "list_transform", unique: "list_transform",
    isType: "type_test", split: "string_transform", replace: "string_transform", matches: "string_transform",
  },
  file: {
    "file.links": "file_links", "file.backlinks": "file_links", "file.embeds": "file_links",
    "file.tags": "file_tags", "file.ctime": "file_dates", "file.mtime": "file_dates",
  },
};
const fallbackNames = { function: "function", method: "method", file: "file_field" } as const;

export const DECLARED_FILE_FIELDS = new Set(["file.name", "file.basename", "file.path", "file.folder", "file.ext"]);

const grammar: ExpressionGrammar = {
  fileFields: new Set(["file", ...DECLARED_FILE_FIELDS]),
  functions: new Map([["link", [1, 2]], ["list", [1]]]),
  methods: new Map([["contains", 1], ["startsWith", 1], ["endsWith", 1], ["inFolder", 1], ["hasProperty", 1]]),
  refusal: (kind, name) => refusalNames[kind][name] ?? fallbackNames[kind],
};

/** Reject what the grammar parses but the declared tier does not read. */
function checkNode(node: TargetExpression, at: string, receiverOfFileMethod = false): void {
  switch (node.kind) {
    case "literal":
      if (node.token.startsWith("/")) refuse("regex", at);
      return;
    case "reference":
      if (node.space === "formula") refuse("formula_reference", at);
      if (node.space === "file" && node.key === "file" && !receiverOfFileMethod) refuse("file_object", at);
      return;
    case "unary":
      return checkNode(node.operand, at);
    case "binary":
      checkNode(node.left, at);
      return checkNode(node.right, at);
    case "index":
      return refuse("index_expression", at);
    case "call": {
      const fileMethod = node.name === ".inFolder" || node.name === ".hasProperty";
      if (fileMethod && (node.receiver?.kind !== "reference" || node.receiver.space !== "file" ||
          node.receiver.key !== "file")) refuse("method", at);
      if (node.receiver) checkNode(node.receiver, at, fileMethod);
      for (const arg of node.args) checkNode(arg, at);
    }
  }
}

export type DeclaredFilter =
  | { kind: "expression"; expression: TargetExpression }
  | { kind: "and" | "or" | "not"; parts: DeclaredFilter[] };

function compileFilter(value: unknown, at: string, budget: { nodes: number }, depth = 0): DeclaredFilter {
  if (++budget.nodes > 1024 || depth > 16) return refuse("filter_complexity", at);
  if (typeof value === "string") {
    try {
      const expression = parseExpression(value, at, grammar);
      checkNode(expression, at);
      return { kind: "expression", expression };
    } catch (error) {
      if (error instanceof ExpressionRefusal) return refuse(error.feature, error.at, error.offset);
      throw error;
    }
  }
  if (!record(value)) return refuse("filter_shape", at);
  const keys = Object.keys(value);
  const operator = keys[0];
  if (keys.length !== 1 || (operator !== "and" && operator !== "or" && operator !== "not")) {
    return refuse("filter_shape", at);
  }
  const parts = value[operator];
  if (!Array.isArray(parts) || (operator !== "not" && !parts.length)) return refuse("filter_shape", at + "." + operator);
  return {
    kind: operator,
    parts: parts.map((part, index) => compileFilter(part, `${at}.${operator}[${index}]`, budget, depth + 1)),
  };
}

/** Whether a filter compares `file.name` with a text that ends in `.md`, which no note name does. */
export function comparesNameWithExtension(filter: DeclaredFilter): boolean {
  if (filter.kind !== "expression") return filter.parts.some(comparesNameWithExtension);
  const visit = (node: TargetExpression): boolean => {
    const parts = node.kind === "binary" ? [node.left, node.right]
      : node.kind === "unary" ? [node.operand]
      : node.kind === "call" ? [...(node.receiver ? [node.receiver] : []), ...node.args] : [];
    return (parts.some(part => part.kind === "reference" && part.key === "file.name") &&
      parts.some(part => part.kind === "literal" && /\.md["']$/iu.test(part.token))) || parts.some(visit);
  };
  return visit(filter.expression);
}

function normalizeColumn(value: string): string {
  if (value === "file") return "file.file";
  return /^(?:file|note|formula)\./u.test(value) ? value : "note." + value;
}

const viewTypes = new Set(["table", "cards", "list"]);
const groupingKeys = new Set(["groupOrder", "groupFilter", "hiddenGroups", "collapsedGroups"]);

export type DeclaredBasePlan = {
  filters: DeclaredFilter[];
  columns: string[];
  omittedFormulas: string[];
  omittedColumns: string[];
  ignored: { viewLimit?: number; viewSort: boolean; grouping: boolean };
};

/**
 * Compile the saved global and active view filters of a Base for the
 * declared tier. Formulas, saved sorts and grouping are never evaluated.
 */
export function compileDeclaredBase(yaml: string, viewName?: string): DeclaredBasePlan {
  let spec: unknown;
  try {
    const doc = parseDocument(yaml, { merge: false, uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) return refuse("base_yaml", "base");
    visit(doc, (_key, node) => {
      if (isAlias(node) || ((isScalar(node) || isMap(node) || isSeq(node)) && (node.tag || node.anchor)) ||
          (isPair(node) && (!isScalar(node.key) || typeof node.key.value !== "string" ||
            ["<<", "__proto__"].includes(node.key.value)))) refuse("base_structure", "base");
    });
    spec = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    if (error instanceof DeclaredBaseRefusal) throw error;
    return refuse("base_yaml", "base");
  }
  if (!record(spec) || !Array.isArray(spec.views) || !spec.views.length) return refuse("base_view", "views");
  const formulas = Object.hasOwn(spec, "formulas") && spec.formulas !== null ? spec.formulas : {};
  if (!record(formulas)) return refuse("base_structure", "formulas");
  const properties = Object.hasOwn(spec, "properties") && spec.properties !== null ? spec.properties : {};
  if (!record(properties)) return refuse("base_structure", "properties");

  // Desktop parses every view, so a malformed view still refuses the Base.
  const names = new Set<string>();
  spec.views.forEach((view, index) => {
    if (!record(view) || typeof view.name !== "string" || !view.name || names.has(view.name) ||
        typeof view.type !== "string") refuse("base_view", `views[${index}]`);
    names.add(view.name);
  });
  const views = spec.views as Record<string, unknown>[];
  const index = viewName === undefined ? 0 : views.findIndex(view => view.name === viewName);
  const view = views[index];
  if (!view) return refuse("view_missing", "request.view");
  const at = `views[${index}]`;
  if (!viewTypes.has(view.type as string)) return refuse("view_type", at + ".type");
  const grouping = Object.hasOwn(view, "groupBy");
  if (grouping && (!record(view.groupBy) || typeof view.groupBy.property !== "string")) {
    return refuse("grouped_row_selection", at + ".groupBy");
  }
  if (Object.keys(view).some(key => groupingKeys.has(key))) return refuse("grouped_row_selection", at + ".groupBy");

  const budget = { nodes: 0 };
  const filters: DeclaredFilter[] = [];
  if (Object.hasOwn(spec, "filters") && spec.filters !== null) filters.push(compileFilter(spec.filters, "filters", budget));
  if (Object.hasOwn(view, "filters") && view.filters !== null) filters.push(compileFilter(view.filters, at + ".filters", budget));

  // Displayed columns: the view's order (or columns), then configured properties.
  const listed: string[] = [];
  for (const key of ["order", "columns"]) {
    const value = view[key];
    if (Array.isArray(value)) for (const column of value) if (typeof column === "string" && column) listed.push(column);
  }
  if (!listed.length) listed.push("file.name");
  listed.push(...Object.keys(properties));
  const columns: string[] = [];
  const omittedColumns: string[] = [];
  const omittedFormulas = new Set(Object.keys(formulas).map(key => "formula." + key));
  const sorts = Array.isArray(view.sort) ? view.sort : [];
  for (const item of sorts) {
    if (record(item) && typeof item.property === "string" && item.property.startsWith("formula.")) {
      omittedFormulas.add(item.property);
    }
  }
  for (const column of new Set(listed.map(normalizeColumn))) {
    if (column.startsWith("formula.")) omittedFormulas.add(column);
    else if (column === "file.file") continue;
    else if (column.startsWith("file.") && !DECLARED_FILE_FIELDS.has(column)) omittedColumns.push(column);
    else columns.push(column);
  }
  const limit = view.limit;
  return {
    filters,
    columns,
    omittedFormulas: [...omittedFormulas].sort(),
    omittedColumns: omittedColumns.sort(),
    ignored: {
      ...(typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 && { viewLimit: limit }),
      viewSort: sorts.length > 0,
      grouping,
    },
  };
}
