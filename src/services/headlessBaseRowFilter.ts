import path from "node:path";
import type { Dirent } from "node:fs";
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { indexVaultPathIdentities, normalizeVaultPathIdentity, refuseVaultPathCollision } from "./vaultPathIdentity.js";

type Predicate = (notePath: string) => boolean;

export function requiresDesktop(feature: string): never {
  throw new McpError(BaseErrorCode.FORBIDDEN, "This Base selection requires the Obsidian Desktop engine.",
    { reasonCode: "base_row_selection_requires_desktop", feature });
}

const quote = String.raw`"[^"\\\u0000-\u001f]*"`;
const inFolder = new RegExp(String.raw`^file\.inFolder\((${quote})\)$`, "u");
const compare = new RegExp(String.raw`^file\.(path|basename|ext)\s*(==|!=)\s*(${quote})$`, "u");
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const everyRow: Predicate = () => true;
const rootKeys = new Set(["filters", "formulas", "properties", "summaries", "views"]);
const viewKeys = new Set(["type", "name", "filters", "order", "sort", "columnSize", "groupBy", "summaries", "limit"]);
const nonBreakingSpace = "\u00a0";
const checkLiteral = (value: string) => {
  if (value.includes(nonBreakingSpace)) requiresDesktop("non_breaking_space_path");
  if (value !== normalizeVaultPathIdentity(value)) requiresDesktop("non_nfc_path_literal");
};

/** Bases can display a no-break space as an ordinary space. Protect row
 * admission without changing the vault's on-disk whitespace identities. */
export function assertBaseRowDisplaySpelling(name: string, entries: readonly Dirent[]): void {
  if (name.includes(nonBreakingSpace)) requiresDesktop("non_breaking_space_path");
  if (name.includes(" ") && entries.some(entry => entry.name.includes(nonBreakingSpace) &&
      normalizeVaultPathIdentity(entry.name).replaceAll(nonBreakingSpace, " ") === normalizeVaultPathIdentity(name))) {
    requiresDesktop("non_breaking_space_path");
  }
}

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
        const actual = field === "path" ? note : field === "basename" ? path.posix.basename(note, extension) : extension.slice(1);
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

export function compileHeadlessBaseSelection(yaml: string, viewName: string): Predicate {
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
  if (Object.keys(parsed).some(key => !rootKeys.has(key)) || parsed.views.some(view =>
    !record(view) || Object.keys(view).some(key => !viewKeys.has(key)))) return requiresDesktop("base_structure");
  const matching = parsed.views.filter(view => view.name === viewName);
  if (matching.length !== 1) return requiresDesktop("base_view");
  const view = matching[0] as Record<string, unknown>;
  if (view.type !== "table") return requiresDesktop("view_type");
  if (Object.hasOwn(view, "limit")) return requiresDesktop("view_limit");
  const budget = { nodes: 0 };
  const rootFilter = Object.hasOwn(parsed, "filters") ? compile(parsed.filters, budget) : everyRow;
  const viewFilter = Object.hasOwn(view, "filters") ? compile(view.filters, budget) : everyRow;
  const matches = (note: string) => rootFilter(note) && viewFilter(note);
  return diskPath => {
    // Exclude hidden notes and ancestors before evaluating even a negated filter.
    if (diskPath.split("/").some(component => component.startsWith("."))) return false;
    const note = normalizeVaultPathIdentity(diskPath);
    const selected = matches(note);
    if (note.includes(nonBreakingSpace) && (selected || matches(note.replaceAll(nonBreakingSpace, " ")))) {
      return requiresDesktop("non_breaking_space_path");
    }
    return selected;
  };
}

/** Evaluate the view against the supplied corpus without picking an ambiguous row. */
export function selectHeadlessBaseRows(yaml: string, viewName: string, candidatePaths: readonly string[]): string[] {
  const selected = compileHeadlessBaseSelection(yaml, viewName);
  const index = indexVaultPathIdentities(candidatePaths);
  const matches = [...index.paths.keys()].filter(selected);
  for (const path of matches) {
    if (index.collisionFor(path)) refuseVaultPathCollision();
  }
  return matches;
}
