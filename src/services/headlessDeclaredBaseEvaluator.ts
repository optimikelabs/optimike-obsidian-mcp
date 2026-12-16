import type { TargetExpression } from "./headlessTargetBaseCompiler.js";
import type { DeclaredFilter } from "./headlessDeclaredBaseCompiler.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";

/**
 * A value the declared tier cannot compare with a typical meaning. The note
 * does not match the predicate and is counted, never silently dropped.
 * Every operator returns UNKNOWN when an input is UNKNOWN, so a result decided
 * without some inputs stays the same whatever those inputs are.
 */
export const UNKNOWN: unique symbol = Symbol("declared-unknown");
type Unknown = typeof UNKNOWN;
export type DeclaredLink = { link: string };
export type DeclaredValue = null | boolean | number | string | DeclaredLink | DeclaredValue[];
type Result = DeclaredValue | Unknown;

const wikilink = /^\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]$/u;

/** Link target by note name: no alias, heading or `.md`, NFC. */
export function linkTarget(value: string): string {
  const target = value.split("|")[0]!.split("#")[0]!.trim();
  return (target.toLowerCase().endsWith(".md") ? target.slice(0, -3) : target).normalize("NFC");
}

function asLink(value: string): DeclaredLink | undefined {
  const match = wikilink.exec(value);
  return match ? { link: linkTarget(match[1]!) } : undefined;
}

function isLink(value: unknown): value is DeclaredLink {
  return value !== null && typeof value === "object" && !Array.isArray(value) && "link" in value;
}

/** An unquoted `- [[X]]` reaches YAML as the nested list `[["X"]]`. */
function nestedLink(value: unknown): string | undefined {
  if (Array.isArray(value) && value.length === 1 && Array.isArray(value[0]) && value[0].length === 1 &&
      typeof value[0][0] === "string") return value[0][0];
  return undefined;
}

/** Map a raw YAML property value to a declared value. Maps and odd numbers are atypical. */
export function declaredValue(raw: unknown, depth = 0): Result {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : UNKNOWN;
  if (typeof raw === "string") return asLink(raw) ?? raw;
  const nested = nestedLink(raw);
  if (nested !== undefined) return { link: linkTarget(nested) };
  if (Array.isArray(raw) && depth < 8) {
    const items: DeclaredValue[] = [];
    for (const item of raw) {
      const value = declaredValue(item, depth + 1);
      if (value === UNKNOWN) return UNKNOWN;
      items.push(value);
    }
    return items;
  }
  return UNKNOWN;
}

/** A display form of a raw value for a row column, JSON-safe. */
export function projectedValue(raw: unknown): unknown {
  if (raw === undefined) return null;
  const nested = nestedLink(raw);
  if (nested !== undefined) return "[[" + nested + "]]";
  if (Array.isArray(raw)) return raw.map(projectedValue);
  return raw;
}

function fold(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

function linksEqual(left: DeclaredLink, right: DeclaredLink): boolean {
  const a = fold(left.link), b = fold(right.link);
  return a === b || a.endsWith("/" + b) || b.endsWith("/" + a);
}

const numericText = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;
function numeric(value: DeclaredValue): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && numericText.test(value)) return Number(value);
  return undefined;
}

function equal(left: Result, right: Result): boolean | Unknown {
  if (left === UNKNOWN || right === UNKNOWN) return UNKNOWN;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return all(left.map((item, i) => equal(item, right[i]!)));
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    const list = (Array.isArray(left) ? left : right) as DeclaredValue[];
    return list.length === 1 ? equal(list[0]!, Array.isArray(left) ? right : left) : false;
  }
  if (left === null || right === null) return left === right;
  if (isLink(left) || isLink(right)) {
    const a = isLink(left) ? left : typeof left === "string" ? asLink(left) : undefined;
    const b = isLink(right) ? right : typeof right === "string" ? asLink(right) : undefined;
    return a !== undefined && b !== undefined && linksEqual(a, b);
  }
  if (typeof left === typeof right) return left === right;
  if (typeof left === "boolean" || typeof right === "boolean") return false;
  const a = numeric(left), b = numeric(right);
  return a !== undefined && b !== undefined && a === b;
}

function order(left: Result, right: Result): number | null | Unknown {
  if (left === UNKNOWN || right === UNKNOWN) return UNKNOWN;
  // A missing value is outside every range.
  if (left === null || right === null) return null;
  if (typeof left === "string" && typeof right === "string" &&
      (numeric(left) === undefined || numeric(right) === undefined)) {
    return left === right ? 0 : left < right ? -1 : 1;
  }
  if (Array.isArray(left) || Array.isArray(right) || isLink(left) || isLink(right) ||
      typeof left === "boolean" || typeof right === "boolean") return UNKNOWN;
  const a = numeric(left), b = numeric(right);
  if (a === undefined || b === undefined) return UNKNOWN;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function truthy(value: Result): boolean | Unknown {
  if (value === UNKNOWN) return UNKNOWN;
  if (value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isLink(value)) return true;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "number") return value !== 0;
  return value;
}

export function not(value: boolean | Unknown): boolean | Unknown {
  return value === UNKNOWN ? UNKNOWN : !value;
}
export function all(values: Iterable<boolean | Unknown>): boolean | Unknown {
  let unknown = false;
  for (const value of values) {
    if (value === false) return false;
    if (value === UNKNOWN) unknown = true;
  }
  return unknown ? UNKNOWN : true;
}
export function any(values: Iterable<boolean | Unknown>): boolean | Unknown {
  let unknown = false;
  for (const value of values) {
    if (value === true) return true;
    if (value === UNKNOWN) unknown = true;
  }
  return unknown ? UNKNOWN : false;
}

function literal(token: string): Result {
  if (token.startsWith("'")) return token.includes("\\") ? UNKNOWN : token.slice(1, -1);
  try {
    const value: unknown = JSON.parse(token);
    if (value === null || typeof value === "boolean" || typeof value === "string") return value;
    return typeof value === "number" && Number.isFinite(value) ? value : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

export type DeclaredRow = {
  /** Vault-relative path, NFC. */
  path: string;
  file: (field: string) => string;
  /** UNKNOWN while the note has not been read, or when its frontmatter is malformed. */
  property: (key: string) => Result;
  hasProperty: (key: string) => boolean | Unknown;
};

function contains(receiver: Result, search: Result): boolean | Unknown {
  if (receiver === UNKNOWN || search === UNKNOWN) return UNKNOWN;
  if (receiver === null) return false;
  if (Array.isArray(receiver)) return any(receiver.map(item => equal(item, search)));
  if (isLink(receiver)) return isLink(search) ? linksEqual(receiver, search) : UNKNOWN;
  if (typeof receiver === "string" && typeof search === "string") {
    // Text membership ignores case, as the Desktop operator does.
    return search !== "" && fold(receiver).includes(fold(search));
  }
  if (typeof receiver === "string" && isLink(search)) {
    // Text such as "[[A]], [[B]]" is not a list. Whatever text form Desktop
    // gives the link, it contains the note name: without it, no match.
    const name = search.link.slice(search.link.lastIndexOf("/") + 1);
    return name !== "" && fold(receiver).includes(fold(name)) ? UNKNOWN : false;
  }
  return UNKNOWN;
}

function affix(name: string, receiver: Result, search: Result): boolean | Unknown {
  if (receiver === UNKNOWN || search === UNKNOWN) return UNKNOWN;
  if (receiver === null) return false;
  if (typeof receiver !== "string" || typeof search !== "string" || !search) return UNKNOWN;
  return name === ".startsWith" ? receiver.startsWith(search) : receiver.endsWith(search);
}

function evaluate(node: TargetExpression, row: DeclaredRow): Result {
  switch (node.kind) {
    case "literal": return literal(node.token);
    case "reference":
      return node.space === "file" ? row.file(node.key) : row.property(node.key);
    case "unary": {
      const value = evaluate(node.operand, row);
      if (node.operator === "!") return not(truthy(value));
      if (value === UNKNOWN) return UNKNOWN;
      return typeof value === "number" ? -value : UNKNOWN;
    }
    case "binary": {
      if (node.operator === "&&") return all([truthy(evaluate(node.left, row)), truthy(evaluate(node.right, row))]);
      if (node.operator === "||") return any([truthy(evaluate(node.left, row)), truthy(evaluate(node.right, row))]);
      const left = evaluate(node.left, row), right = evaluate(node.right, row);
      if (node.operator === "==") return equal(left, right);
      if (node.operator === "!=") return not(equal(left, right));
      const cmp = order(left, right);
      if (cmp === UNKNOWN) return UNKNOWN;
      if (cmp === null) return false;
      if (node.operator === ">") return cmp > 0;
      if (node.operator === ">=") return cmp >= 0;
      if (node.operator === "<") return cmp < 0;
      if (node.operator === "<=") return cmp <= 0;
      return UNKNOWN;
    }
    case "index": return UNKNOWN;
    case "call": {
      const args = node.args.map(arg => evaluate(arg, row));
      const first = args[0] ?? null;
      switch (node.name) {
        case "link": {
          if (first === UNKNOWN) return UNKNOWN;
          if (isLink(first)) return first;
          if (typeof first !== "string" || !first) return UNKNOWN;
          return asLink(first) ?? { link: linkTarget(first) };
        }
        case "list":
          if (first === UNKNOWN) return UNKNOWN;
          return first === null ? [] : Array.isArray(first) ? first : [first];
        case ".inFolder": {
          if (typeof first !== "string") return UNKNOWN;
          const folder = normalizeVaultPathIdentity(first).replace(/\/+$/u, "");
          return folder === "" || row.path.startsWith(folder + "/");
        }
        case ".hasProperty":
          return typeof first === "string" ? row.hasProperty(first) : UNKNOWN;
      }
      const receiver = node.receiver ? evaluate(node.receiver, row) : UNKNOWN;
      if (node.name === ".contains") return contains(receiver, first);
      if (node.name === ".startsWith" || node.name === ".endsWith") return affix(node.name, receiver, first);
      return UNKNOWN;
    }
  }
}

/** Evaluate a filter group. `and` is all, `or` is any, `not` is none. */
export function evaluateDeclaredFilter(filter: DeclaredFilter, row: DeclaredRow): boolean | Unknown {
  switch (filter.kind) {
    case "expression": return truthy(evaluate(filter.expression, row));
    case "and": return all(filter.parts.map(part => evaluateDeclaredFilter(part, row)));
    case "or": return any(filter.parts.map(part => evaluateDeclaredFilter(part, row)));
    case "not": return not(any(filter.parts.map(part => evaluateDeclaredFilter(part, row))));
  }
}
