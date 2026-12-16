import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { BaseQueryRequest } from "./obsidianRestAPI/types.js";

export type TargetExpression =
  | { kind: "literal"; token: string }
  | { kind: "reference"; space: "note" | "file" | "formula"; key: string }
  | { kind: "unary"; operator: string; operand: TargetExpression }
  | { kind: "binary"; operator: string; left: TargetExpression; right: TargetExpression }
  | { kind: "index"; receiver: TargetExpression }
  | { kind: "call"; name: string; args: TargetExpression[]; receiver?: TargetExpression };

export type TargetProgram = {
  readonly selectionSurface: "bridge-base-query";
  filters: TargetExpression[];
  formulas: ReadonlyMap<string, TargetExpression>;
};

type Dependency = { active?: false; conditional?: true; kind: "note" | "file" | "formula" | "function"; key: string; at: string };
class Unsupported extends Error {
  constructor(readonly feature: string, readonly at: string, readonly offset?: number) {
    super(feature);
  }
}
function refuse(feature: string, at: string, offset?: number): never {
  throw new Unsupported(feature, at, offset);
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const identifier = /^[\p{L}_][\p{L}\p{M}\p{N}_]*$/u;
const fileFields = new Set(["file", "file.name", "file.path", "file.folder", "file.ctime", "file.mtime"]);
const clockFields = new Set(["file.ctime", "file.mtime"]);
const functions = new Map([["if",[3]],["link",[1,2]],["number",[1]],["date",[1]]]);
const methods = new Map([["contains",1],["toString",0],["inFolder",1],["replace",2],["split",1],["isType",1],["startsWith",1],["endsWith",1]]);
const precedence = new Map([["||",1],["&&",2],["==",3],["!=",3],[">=",4],[">",4],["<=",4],["<",4]]);
const tokenPattern = /\s+|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\^(?:\\.|[^/\\\r\n])*\/|[\p{L}_][\p{L}\p{M}\p{N}_]*|(?:0|[1-9][0-9]*)(?:\.[0-9]+)?|\|\||&&|==|!=|>=|<=|[.(),[\]!<>\-]/uy;

/**
 * The names an expression may use. Other callers (the declared Bases tier)
 * pass a narrower or different table. `refusal` names the refused feature.
 */
export type ExpressionGrammar = {
  fileFields: ReadonlySet<string>;
  functions: ReadonlyMap<string, number[]>;
  methods: ReadonlyMap<string, number>;
  refusal?: (kind: "function" | "method" | "file", name: string) => string;
};
const targetGrammar: ExpressionGrammar = { fileFields, functions, methods };

/** Parse one expression with a given grammar. Throws {@link ExpressionRefusal}. */
export function parseExpression(value: unknown, at: string, grammar: ExpressionGrammar): TargetExpression {
  return scan(value, at, [], grammar);
}
export { Unsupported as ExpressionRefusal };

function scan(value: unknown, at: string, deps: Dependency[], grammar: ExpressionGrammar = targetGrammar) {
  const { fileFields, functions, methods } = grammar;
  if (typeof value !== "string" || value.length > 4096) return refuse("expression_size_or_type", at);
  const tokens: { text: string; offset: number }[] = [];
  for (let offset = 0; offset < value.length;) {
    tokenPattern.lastIndex = offset;
    const match = tokenPattern.exec(value);
    if (!match) return refuse("expression_token", at, offset);
    if (match[0].trim()) tokens.push({ text: match[0], offset });
    offset = tokenPattern.lastIndex;
  }
  let cursor = 0;
  const peek = () => tokens[cursor]?.text;
  const fail = (feature: string) => refuse(feature, at, tokens[cursor]?.offset ?? value.length);
  const take = (text: string) => peek() === text && Boolean(++cursor);
  const expect = (text: string) => { if (!take(text)) fail("expression_syntax"); };
  const referenceNode = (space: "note" | "file" | "formula", key: string): TargetExpression => {
    deps.push({ kind: space, key, at });
    return { kind: "reference", space, key };
  };
  const call = (name: string, arities: number[] | undefined, depth: number, receiver?: TargetExpression): TargetExpression => {
    if (!arities) {
      const method = name.startsWith(".");
      return fail(grammar.refusal?.(method ? "method" : "function", method ? name.slice(1) : name) ?? "expression_function");
    }
    const args: TargetExpression[] = [];
    if (peek() !== ")") {
      do {
        const firstDependency = deps.length;
        const conditional = name === "if" && args.length > 0;
        args.push(expression(0, depth + 1));
        if (conditional) {
          for (let i = firstDependency; i < deps.length; i++) deps[i]!.conditional = true;
        }
      } while (take(","));
    }
    expect(")");
    if (!arities.includes(args.length)) return fail("expression_arity");
    const first = args[0];
    if (name === "date" && first?.kind === "literal" && !/^["']\d{4}-\d{2}-\d{2}["']$/u.test(first.token)) {
      return fail("expression_date_literal");
    }
    deps.push({ kind: "function", key: name, at });
    return { kind: "call", name, args, receiver };
  };
  function primary(depth: number): TargetExpression {
    if (take("(")) {
      const result = expression(0, depth + 1);
      expect(")");
      return result;
    }
    const first = peek() ?? "";
    if (!first) return fail("expression_syntax");
    cursor++;
    if (/^(?:["'/]|[0-9]|null$|true$|false$)/u.test(first)) return { kind:"literal", token:first };
    if (!identifier.test(first)) return fail("expression_syntax");
    if (take("(")) return call(first, functions.get(first), depth);
    if (first === "note" || first === "formula") {
      expect(".");
      const key = peek() ?? "";
      if (!identifier.test(key)) return fail("expression_reference");
      cursor++;
      return referenceNode(first,key);
    }
    if (first === "file") {
      let key = first;
      if (peek() === "." && tokens[cursor+2]?.text !== "(") {
        cursor++;
        key += "." + peek();
        cursor++;
      }
      if (!fileFields.has(key)) return fail(grammar.refusal?.("file", key) ?? "expression_file_reference");
      return referenceNode("file",key);
    }
    if (first === "this") return fail("expression_context");
    return referenceNode("note",first);
  }
  function atom(depth: number): TargetExpression {
    if (depth > 48) return fail("expression_depth");
    const operator = peek();
    if (take("!") || take("-")) return { kind:"unary", operator:operator!, operand:atom(depth+1) };
    let node = primary(depth);
    let postfixes = 0;
    while (peek() === "." || peek() === "[") {
      if (++postfixes > 48) return fail("expression_depth");
      if (take("[")) {
        expect("0");
        expect("]");
        node = { kind:"index", receiver:node };
      } else {
        expect(".");
        const method = peek() ?? "";
        cursor++;
        expect("(");
        const arity = methods.get(method);
        node = call("." + method, arity === undefined ? undefined : [arity], depth, node);
      }
    }
    return node;
  }
  function expression(minimum: number, depth: number): TargetExpression {
    let node = atom(depth);
    let operator = peek() ?? "";
    let next = precedence.get(operator) ?? 0;
    let operations = 0;
    while (next > minimum) {
      if (++operations > 48) return fail("expression_depth");
      cursor++;
      node = { kind:"binary", operator, left:node, right:expression(next, depth+1) };
      operator = peek() ?? "";
      next = precedence.get(operator) ?? 0;
    }
    return node;
  }
  const ast = expression(0, 0);
  if (cursor !== tokens.length) fail("expression_syntax");
  return ast;
}

function filter(value: unknown, at: string, deps: Dependency[], depth = 0): TargetExpression {
  if (depth > 16) return refuse("filter_depth", at);
  if (typeof value === "string") return scan(value, at, deps);
  if (!record(value) || Object.keys(value).length !== 1) return refuse("filter_group", at);
  const [op, operands] = Object.entries(value)[0]!;
  if (!["and","or"].includes(op) || !Array.isArray(operands) || !operands.length) return refuse("filter_group", at);
  return { kind:"call", name:op, args:operands.map((operand,index) =>
    filter(operand, at + "." + op + "[" + index + "]", deps, depth+1)) };
}

function reference(value: unknown, at: string, deps: Dependency[]) {
  if (typeof value !== "string") return refuse("property_reference", at);
  if (value === "this") return refuse("expression_context", at);
  const [prefix, key, extra] = value.split(".");
  if (fileFields.has(value)) deps.push({ kind:"file", key:value, at });
  else if (!extra && key && identifier.test(key) && (prefix === "formula" || prefix === "note")) {
    deps.push({ kind:prefix, key, at });
  } else if (identifier.test(value)) deps.push({ kind:"note", key:value, at });
  else return refuse("property_reference", at);
}

function fields(value: Record<string, unknown>, allowed: string[], at: string) {
  const unknown = Object.keys(value).findIndex(key => !allowed.includes(key));
  if (unknown >= 0) refuse("unsupported_option", at + ".keys[" + unknown + "]");
}
function normalizedColumn(value: string) {
  if (value === "file") return "file.file";
  return /^(?:file|note|formula)\./u.test(value) ? value : "note." + value;
}

function sort(value: unknown, at: string, deps: Dependency[], visible?: Set<string>) {
  if (!record(value)) return refuse("sort_shape", at);
  fields(value, ["property","direction"], at);
  if (!["ASC","DESC"].includes(String(value.direction))) return refuse("sort_direction", at + ".direction");
  reference(value.property, at + ".property", deps);
  if (visible && !visible.has(normalizedColumn(value.property as string))) deps.at(-1)!.active = false;
}

function compile(yaml: string, request: BaseQueryRequest) {
  if (request.evaluate !== true) return refuse("evaluate_required", "request.evaluate");
  if (request.filter !== undefined) return refuse("request_filter", "request.filter");
  if (request.sort?.length) return refuse("request_sort", "request.sort");
  const doc = parseDocument(yaml, { merge:false, uniqueKeys:true });
  if (doc.errors.length || doc.warnings.length) return refuse("base_yaml", "base");
  visit(doc, (_key, node) => {
    if (isAlias(node) || ((isScalar(node) || isMap(node) || isSeq(node)) && (node.tag || node.anchor)) ||
        (isPair(node) && (!isScalar(node.key) || typeof node.key.value !== "string" ||
          ["<<","__proto__"].includes(node.key.value)))) refuse("base_yaml_structure", "base");
  });
  const spec: unknown = doc.toJS({ maxAliasCount:0 });
  if (!record(spec)) return refuse("base_shape", "base");
  fields(spec, ["filters","views","properties","formulas"], "base");
  if (!Array.isArray(spec.views) || !spec.views.length) return refuse("views_shape", "views");
  const names = new Set<string>();
  const views = spec.views.map((view, index) => {
    if (!record(view) || typeof view.name !== "string" || !view.name || names.has(view.name)) {
      return refuse("view_identity", "views[" + index + "]");
    }
    names.add(view.name);
    return view;
  });
  const index = request.view === undefined ? 0 : views.findIndex(view => view.name === request.view);
  const view = views[index];
  if (!view) return refuse("view_missing", "request.view");
  const at = "views[" + index + "]";
  fields(view, ["type","name","filters","order","sort","limit","columnSize","groupBy","columns"], at);
  if (view.type !== "table") return refuse("view_type", at + ".type");
  if ("limit" in view && (typeof view.limit !== "number" || !Number.isSafeInteger(view.limit) || view.limit < 0)) {
    return refuse("view_limit", at + ".limit");
  }
  if ("columnSize" in view && (!record(view.columnSize) ||
      Object.values(view.columnSize).some(size => typeof size !== "number" || !Number.isFinite(size)))) {
    return refuse("column_size", at + ".columnSize");
  }
  const dependencies: Dependency[] = [];
  if (record(view.columnSize)) Object.keys(view.columnSize).forEach((key,i) => {
    reference(key, at + ".columnSize[" + i + "]", dependencies);
    dependencies.at(-1)!.active = false;
  });
  for (const key of ["order","columns"] as const) {
    if (!(key in view)) continue;
    const columns = view[key];
    if (!Array.isArray(columns)) return refuse("view_columns", at + "." + key);
    columns.forEach((value,i) => reference(value, at + "." + key + "[" + i + "]", dependencies));
  }
  if ("sort" in view) {
    if (!Array.isArray(view.sort)) return refuse("sort_shape", at + ".sort");
    // The Bridge base:query handler ignores stored sort keys absent from order.
    // The older BasesView API is outside this compiler’s row contract.
    const visible = new Set(((view.order as string[] | undefined) ?? ["file.name"]).map(normalizedColumn));
    view.sort.forEach((value,i) => sort(value, at + ".sort[" + i + "]", dependencies, visible));
  }
  if ("groupBy" in view) sort(view.groupBy, at + ".groupBy", dependencies);
  const filters: TargetExpression[] = [];
  if ("filters" in spec) filters.push(filter(spec.filters, "filters", dependencies));
  if ("filters" in view) filters.push(filter(view.filters, at + ".filters", dependencies));
  const properties = "properties" in spec ? spec.properties : {};
  if (!record(properties)) return refuse("properties_shape", "properties");
  Object.entries(properties).forEach(([key,value],i) => {
    const location = "properties[" + i + "]";
    reference(key, location, dependencies);
    if (!record(value)) return refuse("property_options", location);
    fields(value, ["displayName","kind"], location);
    if (Object.values(value).some(option => typeof option !== "string")) return refuse("property_options", location);
  });
  const formulas = "formulas" in spec ? spec.formulas : {};
  if (!record(formulas)) return refuse("formulas_shape", "formulas");
  const graph = new Map<string, Dependency[]>();
  const expressions = new Map<string, TargetExpression>();
  Object.entries(formulas).forEach(([key,value],i) => {
    const location = "formulas[" + i + "]";
    if (!identifier.test(key)) return refuse("formula_identifier", location);
    const refs: Dependency[] = [];
    expressions.set(key,scan(value, location, refs));
    graph.set(key, refs);
    dependencies.push(...refs);
  });
  const visiting = new Set<string>();
  const done = new Set<string>();
  const follow = ({key,at}: Dependency, depth: number) => {
    const next = graph.get(key);
    if (!next) return refuse("formula_missing", at);
    if (visiting.has(key)) return refuse("formula_cycle", at);
    if (done.has(key)) return;
    if (depth > 48) return refuse("formula_depth", at);
    visiting.add(key);
    for (const ref of next) if (ref.kind === "formula") follow(ref, depth + 1);
    visiting.delete(key);
    done.add(key);
  };
  for (const dep of dependencies) if (dep.kind === "formula") follow(dep, 0);
  return { viewIndex:index, dependencies, program:{selectionSurface:"bridge-base-query" as const,filters,formulas:expressions} };
}

type Compilation = { program?: TargetProgram; viewIndex?: number; dependencies?: Dependency[]; refusal?: { feature: string; at: string; offset?: number } };

export function compileTargetBase(yaml: string, request: BaseQueryRequest): Compilation {
  try {
    const plan = compile(yaml, request);
    const clocks = plan.dependencies.filter(dep => dep.active !== false && !dep.conditional && dep.kind === "file" && clockFields.has(dep.key));
    return clocks.length ? {
      viewIndex:plan.viewIndex, dependencies:plan.dependencies,
      refusal:{ feature:"file_date_provenance", at:clocks[0]!.at },
    } : plan;
  } catch (error) {
    if (!(error instanceof Unsupported)) throw error;
    return { refusal:{ feature:error.feature, at:error.at, offset:error.offset } };
  }
}

export function requireTargetBaseExecution(yaml: string, request: BaseQueryRequest): never {
  const { refusal } = compileTargetBase(yaml, request);
  throw new McpError(BaseErrorCode.FORBIDDEN, "Targeted headless Bases cannot execute this query.", {
    reasonCode:"base_row_selection_requires_desktop",
    feature:refusal?.feature ?? "target_execution_unavailable",
    targetBaseFeature:refusal?.feature ?? "target_execution_unavailable",
    ...(refusal && { construction:refusal.at, targetBaseConstruction:refusal.at, targetBaseOffset:refusal.offset }),
  });
}
