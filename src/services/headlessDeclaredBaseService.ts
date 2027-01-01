import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { BaseQueryFilterError, compileBaseQueryFilter } from "./baseQueryFilter.js";
import { compileBaseExclusions, readBaseExclusionSettings } from "./headlessBaseExclusions.js";
import {
  comparesNameWithExtension,
  compileDeclaredBase,
  DECLARED_FILE_FIELDS,
  DeclaredBaseRefusal,
  type DeclaredBasePlan,
} from "./headlessDeclaredBaseCompiler.js";
import {
  all,
  any,
  declaredValue,
  evaluateDeclaredFilter,
  not,
  projectedValue,
  UNKNOWN,
  type DeclaredRow,
} from "./headlessDeclaredBaseEvaluator.js";
import {
  declaredPropertyIndex,
  mapBounded,
  type IndexedProperties,
  type PropertyIndexStats,
} from "./headlessDeclaredPropertyIndex.js";
import type { BaseQueryRequest, BaseQueryResponse } from "./obsidianRestAPI/types.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { deniedFolders } from "./deniedFolders.js";
import { isVaultPathExcluded, type createVaultExclusionMatcher } from "./vaultExclusions.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  PATH_NORMALIZATION_COLLISION,
} from "./vaultPathIdentity.js";

const MAX_ENTRIES = 250_000;
const MAX_DEPTH = 64;
const READ_CONCURRENCY = 48;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const REQUEST_REFERENCE = /^(?:(?:file|note|formula)\.)?[\p{L}\p{N}_-]+$/u;
const REQUEST_COMPARISON = /^([^=<>!\s]+)\s*(==|!=|>=|<=|=|>|<)\s*(.+)$/u;
const REQUEST_LITERAL = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\p{L}\p{N}_-]+|-?\d+\.\d+)$/u;
const REQUEST_LOGICAL = [[" or ", "or"], ["||", "or"], [" and ", "and"], ["&&", "and"]] as const;

/** The public refusal for a Base outside the declared grammar. Positions only, no expression or view name. */
export function declaredRefusal(error: DeclaredBaseRefusal): McpError {
  return new McpError(BaseErrorCode.FORBIDDEN, "This Base selection is outside the declared headless grammar.", {
    reasonCode: "base_row_selection_requires_desktop",
    feature: error.feature,
    declaredBaseFeature: error.feature,
    declaredBaseConstruction: error.at,
    ...(error.offset !== undefined && { declaredBaseOffset: error.offset }),
  });
}

function changed(): never {
  throw new McpError(BaseErrorCode.CONFLICT, "The vault changed during selection. This is transient; retry the query.",
    { reasonCode: "base_row_selection_requires_desktop", feature: "base_changed", retryable: true });
}

function collision(): never {
  throw new McpError(BaseErrorCode.CONFLICT, "The selected vault path identity is ambiguous.", {
    reasonCode: PATH_NORMALIZATION_COLLISION,
  });
}

function fromSelectorRefusal(error: unknown): never {
  // The exclusion readers report the strict selector's refusal; keep its feature.
  if (error instanceof McpError && error.details?.reasonCode === "base_row_selection_requires_desktop" &&
      typeof error.details.feature === "string") {
    const feature = error.details.feature === "obsidian_config_directory" ? "obsidian_config_directory" : "obsidian_excluded_files";
    throw new DeclaredBaseRefusal(feature, "base");
  }
  throw error;
}

type Candidate = { diskPath: string; identity: string; colliding: boolean };
type Inventory = { notes: Candidate[]; bases: Candidate[]; excludedNotes: number; skippedEntries: number };
type Selected = { identity: string; files: Map<string, string>; colliding: boolean; note?: IndexedProperties };
type RequestPredicate = (item: Selected) => boolean | typeof UNKNOWN;

async function inventory(root: string, exclusions: ReturnType<typeof createVaultExclusionMatcher>, baseId: string): Promise<Inventory> {
  const result: Inventory = { notes: [], bases: [], excludedNotes: 0, skippedEntries: 0 };
  let visited = 0;
  const walk = async (directory: string, prefix: string, depth: number, ancestorCollision: boolean): Promise<void> => {
    if (depth > MAX_DEPTH) {
      result.skippedEntries++;
      return;
    }
    const entries = await readdir(directory, { withFileTypes: true });
    visited += entries.length;
    if (visited > MAX_ENTRIES) throw new DeclaredBaseRefusal("inventory_limit", "base");
    const collisions = findSiblingPathCollisions(entries.map(entry => entry.name));
    for (const entry of entries) {
      // Obsidian does not index hidden entries either.
      if (entry.name.startsWith(".")) continue;
      const diskPath = prefix + entry.name;
      // Not even counted: the owner closed it to the reader of this answer.
      if (deniedFolders().denies(diskPath)) continue;
      if (/[\\\x00-\x1f�]/u.test(entry.name)) {
        result.skippedEntries++;
        continue;
      }
      const identity = normalizeVaultPathIdentity(diskPath);
      const colliding = ancestorCollision || collisions.has(entry.name);
      const directoryEntry = entry.isDirectory();
      const suffix = directoryEntry ? "/" : "";
      const excluded = isVaultPathExcluded(diskPath + suffix, exclusions) ||
        isVaultPathExcluded(identity + suffix, exclusions);
      if (directoryEntry) {
        // Excluded folders are never read; their notes are not counted one by one.
        if (excluded) {
          result.excludedNotes++;
          continue;
        }
        await walk(path.join(directory, entry.name), diskPath + "/", depth + 1, colliding);
      } else if (entry.isFile()) {
        const markdown = path.posix.extname(identity).toLowerCase() === ".md";
        if (identity === baseId) {
          if (!excluded) result.bases.push({ diskPath, identity, colliding });
        } else if (markdown) {
          if (excluded) result.excludedNotes++;
          else result.notes.push({ diskPath, identity, colliding });
        }
      } else {
        // Symbolic links and junctions may leave the vault. They are not followed.
        result.skippedEntries++;
      }
    }
  };
  await walk(root, "", 0, false);
  return result;
}

function fileValues(identity: string): Map<string, string> {
  const extension = path.posix.extname(identity);
  // Every row is a note: Obsidian shows its file.name without the extension.
  const name = path.posix.basename(identity, extension);
  const slash = identity.lastIndexOf("/");
  return new Map([
    ["file.path", identity],
    ["file.name", name],
    ["file.basename", name],
    ["file.folder", slash < 0 ? "" : identity.slice(0, slash)],
    ["file.ext", extension.slice(1).toLowerCase()],
  ]);
}

function lookup(note: IndexedProperties, key: string): unknown {
  if (Object.hasOwn(note.properties, key)) return note.properties[key];
  const exact = note.folded.get(key.normalize("NFC").toLowerCase());
  return exact === undefined ? undefined : note.properties[exact];
}

function noteKey(reference: string): string {
  return reference.startsWith("note.") ? reference.slice(5) : reference;
}

function row(identity: string, files: Map<string, string>, note: IndexedProperties | undefined): DeclaredRow {
  return {
    path: identity,
    file: field => files.get(field) ?? "",
    property: key => note === undefined || note.malformed ? UNKNOWN : declaredValue(lookup(note, key)),
    hasProperty: key => note === undefined || note.malformed ? UNKNOWN : Object.hasOwn(note.properties, key),
  };
}

function sortRank(value: unknown): number {
  if (value == null) return 4;
  if (typeof value === "boolean") return 0;
  if (typeof value === "number" && Number.isFinite(value)) return 1;
  if (typeof value === "string") return 2;
  return 3;
}

function compareRequest(left: unknown, right: unknown): number {
  const leftRank = sortRank(left), rightRank = sortRank(right);
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (leftRank === 4) return 0;
  if (leftRank === 0) return Number(left) - Number(right);
  if (leftRank === 1) return (left as number) - (right as number);
  const a = String(left), b = String(right);
  return a === b ? 0 : a < b ? -1 : 1;
}

function warningsFor(plan: DeclaredBasePlan, counts: { atypical: number; malformed: number; excluded: number;
  skipped: number; unreadable: number }, sorted: boolean): string[] {
  const warnings = [
    "Declared selection: the saved filters were read in the declared grammar. The rows are not proven identical to Obsidian Desktop.",
    sorted
      ? "Order: the request sort, then the vault path. The saved view sort is not applied."
      : "Order: deterministic by vault path. The saved view sort is not applied.",
  ];
  if (plan.filters.some(comparesNameWithExtension)) {
    warnings.push("A saved filter compares file.name with a text ending in .md. As in Obsidian, file.name has no extension: compare it without .md, or use file.path.");
  }
  if (plan.omittedFormulas.length) warnings.push(`Formulas are not evaluated: ${plan.omittedFormulas.length} formula columns are omitted.`);
  if (plan.omittedColumns.length) warnings.push(`${plan.omittedColumns.length} file columns are not read and are omitted.`);
  if (plan.ignored.viewLimit !== undefined) warnings.push("The saved view limit is ignored; the request's limit and page apply.");
  if (plan.ignored.grouping) warnings.push("Grouping is not applied; rows are listed without groups.");
  if (counts.atypical) warnings.push(`${counts.atypical} notes have a property value that the declared filters cannot compare; they are not listed.`);
  if (counts.malformed) warnings.push(`${counts.malformed} candidate notes have frontmatter that does not parse.`);
  if (counts.excluded) warnings.push(`${counts.excluded} notes or folders excluded by the server path policy were not read.`);
  if (counts.skipped) warnings.push(`${counts.skipped} links, junctions or unusual entries were not followed.`);
  if (counts.unreadable) warnings.push(`${counts.unreadable} notes could not be read and are not listed.`);
  return warnings;
}

function splitOutsideQuotes(statement: string, token: string): string[] {
  const parts: string[] = [];
  let quote: string | undefined;
  let start = 0;
  for (let index = 0; index < statement.length; index++) {
    const char = statement[index];
    if (quote && char === "\\") {
      index++;
      continue;
    }
    if (quote === char) quote = undefined;
    else if (!quote && (char === "'" || char === '"')) quote = char;
    if (!quote && statement.startsWith(token, index)) {
      parts.push(statement.slice(start, index).trim());
      index += token.length - 1;
      start = index + 1;
    }
  }
  parts.push(statement.slice(start).trim());
  return parts;
}

function validateRequestReference(reference: string, at: "request.filter" | "request.sort"): void {
  if (!reference.trim() || reference !== reference.trim()) {
    throw new DeclaredBaseRefusal("request_filter", at);
  }
  if (reference.startsWith("formula.")) throw new DeclaredBaseRefusal("request_formula", at);
  if (reference === "file") throw new DeclaredBaseRefusal("file_object", at);
  if (reference === "file.ctime" || reference === "file.mtime") throw new DeclaredBaseRefusal("file_dates", at);
  if (reference === "file.links" || reference === "file.backlinks") throw new DeclaredBaseRefusal("file_links", at);
  if (reference === "file.tags") throw new DeclaredBaseRefusal("file_tags", at);
  if (reference.startsWith("file.") && !DECLARED_FILE_FIELDS.has(reference)) {
    throw new DeclaredBaseRefusal("file_field", at);
  }
}

function readColumnValue(item: Selected, reference: string): unknown {
  return reference.startsWith("file.")
    ? item.files.get(reference)
    : item.note ? lookup(item.note, noteKey(reference)) : undefined;
}

function readRequestValue(item: Selected, reference: string): unknown {
  // Match strict headless selection and Bridge base:query: missing note
  // properties stay undefined.
  if (reference.startsWith("file.")) return item.files.get(reference);
  const raw = item.note ? lookup(item.note, noteKey(reference)) : undefined;
  return raw === undefined ? undefined : projectedValue(raw);
}

function compileDeclaredRequestFilter(filter: unknown): {
  evaluate: RequestPredicate;
  readsNoteProperties: boolean;
} {
  // Preserve BaseQueryFilterError for invalid filter shapes and operators.
  compileBaseQueryFilter(filter, true);
  if (filter === undefined) return { evaluate: () => true, readsNoteProperties: false };
  let readsNoteProperties = false;

  const leaf = (key: string, compiled: ReturnType<typeof compileBaseQueryFilter>): RequestPredicate => {
    validateRequestReference(key, "request.filter");
    if (key.startsWith("file.")) {
      return item => compiled.matches({ read: ref => readRequestValue(item, ref) });
    }
    readsNoteProperties = true;
    const property = noteKey(key);
    return item => {
      if (item.note === undefined || item.note.malformed) return UNKNOWN;
      const raw = lookup(item.note, property);
      if (raw !== undefined && declaredValue(raw) === UNKNOWN) return UNKNOWN;
      return compiled.matches({ read: ref => readRequestValue(item, ref) });
    };
  };

  const statement = (raw: string): RequestPredicate => {
    const value = raw.trim();
    for (const [token, operator] of REQUEST_LOGICAL) {
      const parts = splitOutsideQuotes(value, token);
      if (parts.length > 1) {
        const children = parts.map(statement);
        return operator === "and"
          ? item => all(children.map(child => child(item)))
          : item => any(children.map(child => child(item)));
      }
    }
    if (value.startsWith("not ") || value.startsWith("!")) {
      const child = statement(value.slice(value.startsWith("!") ? 1 : 4));
      return item => not(child(item));
    }
    const comparison = REQUEST_COMPARISON.exec(value);
    if (comparison) {
      const [, key, , rawOperand] = comparison;
      if (REQUEST_REFERENCE.test(key!) && REQUEST_LITERAL.test(rawOperand!.trim())) {
        return leaf(key!, compileBaseQueryFilter({ and: [value] }, true));
      }
    }
    if (REQUEST_REFERENCE.test(value)) {
      return leaf(value, compileBaseQueryFilter({ and: [value] }, true));
    }
    if (/\]\.contains\(\s*formula\./u.test(value)) {
      throw new DeclaredBaseRefusal("request_formula", "request.filter");
    }
    throw new DeclaredBaseRefusal("request_filter", "request.filter");
  };

  const compile = (node: unknown, depth: number): RequestPredicate => {
    if (depth > 0 && typeof node === "string") return statement(node);
    const record = node as Record<string, unknown>;
    const entries = Object.entries(record);
    if (entries.length === 0) return () => true;
    if (entries.length === 1) {
      const [key, value] = entries[0]!;
      if (key === "not") {
        const child = compile(value, depth + 1);
        return item => not(child(item));
      }
      if (key === "and" || key === "or") {
        const children = (value as unknown[]).map(part => compile(part, depth + 1));
        return key === "and"
          ? item => all(children.map(child => child(item)))
          : item => any(children.map(child => child(item)));
      }
    }
    const children = entries.map(([key, expected]) =>
      leaf(key, compileBaseQueryFilter({ [key]: expected }, true)),
    );
    return item => all(children.map(child => child(item)));
  };

  return { evaluate: compile(filter, 0), readsNoteProperties };
}

/**
 * Serve rows of a Base from disk in the declared tier: global and active view
 * filters in the closed grammar, raw YAML values, no formulas, path order.
 */
export async function queryDeclaredBase(
  vault: string,
  baseId: string,
  request: BaseQueryRequest,
  exclusions: ReturnType<typeof createVaultExclusionMatcher>,
): Promise<BaseQueryResponse> {
  try {
    return await query(vault, baseId, request, exclusions);
  } catch (error) {
    if (error instanceof DeclaredBaseRefusal) throw declaredRefusal(error);
    if (error instanceof McpError || error instanceof BaseQueryFilterError) throw error;
    throw declaredRefusal(new DeclaredBaseRefusal("filesystem_unavailable", "base"));
  }
}

async function query(
  vault: string,
  baseId: string,
  request: BaseQueryRequest,
  exclusions: ReturnType<typeof createVaultExclusionMatcher>,
): Promise<BaseQueryResponse> {
  if (!baseId.endsWith(".base") || /[%:\\\x00-\x1f]/u.test(baseId) || baseId !== normalizeVaultPathIdentity(baseId) ||
      baseId.split("/").some(part => !part || part.startsWith("."))) {
    throw new DeclaredBaseRefusal("base_identity", "base");
  }
  const root = await realpath(vault);
  const settings = await readBaseExclusionSettings(root).catch(fromSelectorRefusal);
  let isIgnored: (file: string) => boolean;
  try {
    isIgnored = compileBaseExclusions(settings);
  } catch (error) {
    return fromSelectorRefusal(error);
  }
  const found = await inventory(root, exclusions, baseId);
  if (found.bases.length > 1 || found.bases[0]?.colliding) return collision();
  if (found.bases.length === 0) throw new DeclaredBaseRefusal("base_identity", "base");
  const baseFile = path.join(root, found.bases[0]!.diskPath);
  const before = await readFile(baseFile, "utf8");
  const plan = compileDeclaredBase(before, request.view);

  const requestFilter = compileDeclaredRequestFilter(request.filter);
  const sort = request.sort ?? [];
  for (const item of sort) validateRequestReference(item.prop, "request.sort");
  const index = declaredPropertyIndex(root);
  const indexStats: PropertyIndexStats = { reused: 0, refreshed: 0 };
  const counts = { atypical: 0, malformed: 0, excluded: found.excludedNotes, skipped: found.skippedEntries, unreadable: 0 };
  const noteColumns = plan.columns.some(column => !column.startsWith("file.")) ||
    requestFilter.readsNoteProperties || sort.some(item => !DECLARED_FILE_FIELDS.has(item.prop));

  const candidates = found.notes.filter(candidate => !isIgnored(candidate.identity));
  const selected = (await mapBounded(candidates, READ_CONCURRENCY, async ({ diskPath, identity, colliding }): Promise<Selected | undefined> => {
    const files = fileValues(identity);
    // Decide on file values first. A result reached without the note's
    // properties does not change once they are read.
    const fileOnly = row(identity, files, undefined);
    const early = plan.filters.map(filter => evaluateDeclaredFilter(filter, fileOnly));
    if (early.includes(false)) return undefined;
    let note: IndexedProperties | undefined;
    if (early.includes(UNKNOWN) || noteColumns) {
      const read = await index.read(path.join(root, diskPath), indexStats);
      if ("skipped" in read) {
        counts.unreadable++;
        return undefined;
      }
      note = read;
    }
    if (early.includes(UNKNOWN)) {
      const full = row(identity, files, note);
      const result = plan.filters.map(filter => evaluateDeclaredFilter(filter, full));
      if (result.includes(false)) return undefined;
      if (result.includes(UNKNOWN)) {
        counts.atypical++;
        if (note?.malformed) counts.malformed++;
        return undefined;
      }
    }
    return { identity, files, colliding, note };
  })).filter((item): item is Selected => item !== undefined);

  if (selected.some(item => item.colliding)) return collision();

  const filtered: Selected[] = [];
  for (const item of selected) {
    const verdict = requestFilter.evaluate(item);
    if (verdict === true) {
      filtered.push(item);
    } else if (verdict === UNKNOWN) {
      counts.atypical++;
      if (item.note?.malformed) counts.malformed++;
    }
  }
  filtered.sort((left, right) => {
    for (const item of sort) {
      const difference = compareRequest(readRequestValue(left, item.prop), readRequestValue(right, item.prop));
      if (difference) return item.dir === "desc" ? -difference : difference;
    }
    return left.identity === right.identity ? 0 : left.identity < right.identity ? -1 : 1;
  });

  // A changed Base during the read is transient, as for the strict selector.
  if (await readFile(baseFile, "utf8").catch(() => undefined) !== before) return changed();
  if (settings !== await readBaseExclusionSettings(root).catch(fromSelectorRefusal)) return changed();

  const page = Math.min(1_000_000, Math.max(1, Math.trunc(Number(request.page ?? 1)) || 1));
  const limit = Math.min(500, Math.max(1, Math.trunc(Number(request.limit ?? 50)) || 50));
  const start = (page - 1) * limit;
  const sync = await readConfiguredHeadlessSync();
  return {
    source: "filesystem-declared",
    freshness: "local-disk",
    ...sync,
    upstreamSync: sync?.upstreamSync ?? "unknown",
    selectionTier: "declared",
    declared: {
      desktopIdentical: false,
      order: sort.length ? "request-sort-then-path" : "path",
      omittedFormulas: plan.omittedFormulas,
      omittedColumns: plan.omittedColumns,
      ...(plan.ignored.viewLimit !== undefined && { viewLimitIgnored: plan.ignored.viewLimit }),
      ...(plan.ignored.grouping && { groupingIgnored: true }),
      ...(counts.atypical && { atypicalNotes: counts.atypical }),
      ...(counts.malformed && { malformedFrontmatter: counts.malformed }),
      ...(counts.excluded && { excludedByServerPolicy: counts.excluded }),
      ...(counts.skipped && { skippedEntries: counts.skipped }),
      ...(counts.unreadable && { unreadableNotes: counts.unreadable }),
      propertyIndex: indexStats,
    },
    warnings: warningsFor(plan, counts, sort.length > 0),
    baseSnapshot: { contractVersion: 1, path: baseId, sha256: sha256(before),
      bindingFingerprint: sha256("filesystem-declared\0" + root) },
    evaluate: false,
    total: filtered.length,
    page,
    rows: filtered.slice(start, start + limit).map(item => ({
      file: { path: item.identity, name: item.files.get("file.basename")! },
      props: Object.fromEntries(plan.columns.map(column => [column, projectedValue(readColumnValue(item, column))])),
    })),
  };
}
