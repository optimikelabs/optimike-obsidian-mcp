import { createHash } from "node:crypto";
import path from "node:path";
import { readdir, realpath } from "node:fs/promises";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { BaseQueryFilterError, compileBaseQueryFilter } from "./baseQueryFilter.js";
import { compileHeadlessBaseSelection, requiresDesktop } from "./headlessBaseSelectionCompiler.js";
import { HeadlessVaultReader } from "./headlessVaultReader.js";
import type { BaseQueryRequest, BaseQueryResponse, BaseQueryRow } from "./obsidianRestAPI/types.js";
import { readMarkdownFrontmatter } from "./readMarkdownFrontmatter.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "./vaultExclusions.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  PATH_NORMALIZATION_COLLISION,
} from "./vaultPathIdentity.js";

const MAX_ENTRIES = 20_000;
const MAX_PROPERTY_NOTES = 500;
const MAX_PROPERTY_BYTES = 16 * 1024 * 1024;
const fileProperties = new Set(["file.path", "file.name", "file.ext", "file.folder"]);
const noteKey = /^(?:note\.)?([a-zA-Z][a-zA-Z0-9_-]*)$/u;
const safePropertyLine = /^[a-zA-Z][a-zA-Z0-9_-]*: (?:null|true|false|-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,6})?|"[a-zA-Z0-9 _-]*")$/u;

function collision(): never {
  throw new McpError(BaseErrorCode.CONFLICT, "The selected vault path identity is ambiguous.",
    { reasonCode: PATH_NORMALIZATION_COLLISION });
}

function propertyKey(reference: string): string | undefined {
  if (fileProperties.has(reference)) return undefined;
  const key = noteKey.exec(reference)?.[1];
  if (!key || key === "position" || Object.hasOwn(Object.prototype, key)) {
    return requiresDesktop("property_reference");
  }
  return key;
}

function readProvenNoteProperties(content: string): Record<string, unknown> {
  const { frontmatter, body } = readMarkdownFrontmatter(content);
  if (!/^\uFEFF?---(?:\s|$)/u.test(content)) return {};
  // The typed parser intentionally returns an empty object on invalid YAML.
  // Distinguish that case from an absent key before matching or sorting.
  if (body === content || content.startsWith("\uFEFF")) return requiresDesktop("note_frontmatter");
  const lines = content.slice(0, content.length - body.length).trimEnd().split(/\r?\n/u).slice(1, -1);
  if (lines.some(line => !safePropertyLine.test(line)) || Object.keys(frontmatter).length !== lines.length) {
    return requiresDesktop("note_frontmatter");
  }
  return frontmatter;
}

function requestFilterReferences(filter: unknown, references: Set<string>, depth = 0): void {
  if (filter === undefined && depth === 0) return;
  if (depth > 32 || !filter || typeof filter !== "object" || Array.isArray(filter)) {
    return requiresDesktop("request_filter_syntax");
  }
  for (const [key, value] of Object.entries(filter)) {
    if (key === "and" || key === "or") {
      if (!Array.isArray(value)) return requiresDesktop("request_filter_syntax");
      for (const operand of value) requestFilterReferences(operand, references, depth + 1);
    } else if (key === "not") {
      requestFilterReferences(value, references, depth + 1);
    } else {
      references.add(key);
    }
  }
}

type InventoryEntry = { diskPath: string; identity: string; colliding: boolean };

export class HeadlessBaseSelectionService {
  private readonly exclusions = createVaultExclusionMatcher(config.obsidianVaultExcludePatterns);

  constructor(private readonly vault: string) {}

  private async inventory(root: string) {
    const paths = new Map<string, InventoryEntry>();
    let visited = 0;
    const walk = async (directory: string, prefix: string, ancestorCollision: boolean) => {
      if (await realpath(directory) !== directory) return requiresDesktop("directory_identity");
      const entries = await readdir(directory, { withFileTypes: true });
      visited += entries.length;
      if (visited > MAX_ENTRIES || prefix.split("/").length > 64) return requiresDesktop("inventory_limit");
      const collisions = findSiblingPathCollisions(entries.map(entry => entry.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const diskPath = prefix + entry.name;
        const identity = normalizeVaultPathIdentity(diskPath);
        const policySuffix = entry.isDirectory() ? "/" : "";
        if (isVaultPathExcluded(diskPath + policySuffix, this.exclusions) ||
            isVaultPathExcluded(identity + policySuffix, this.exclusions)) {
          return requiresDesktop("excluded_entries");
        }
        if (/[:\\\x00-\x1f\ufffd]/u.test(entry.name) || entry.name.endsWith(".")) {
          return requiresDesktop("entry_identity");
        }
        const colliding = ancestorCollision || collisions.has(entry.name);
        if (entry.isDirectory()) {
          await walk(path.join(directory, entry.name), diskPath + "/", colliding);
        } else if (entry.isFile()) {
          paths.set(diskPath, { diskPath, identity, colliding });
        } else {
          return requiresDesktop("entry_type");
        }
      }
    };
    await walk(root, "", false);
    return paths;
  }

  async queryBase(baseId: string, request: BaseQueryRequest): Promise<BaseQueryResponse> {
    try {
      return await this.queryDisk(baseId, request);
    } catch (error) {
      if (error instanceof McpError || error instanceof BaseQueryFilterError) throw error;
      return requiresDesktop("filesystem_unavailable");
    }
  }

  private async queryDisk(baseId: string, request: BaseQueryRequest): Promise<BaseQueryResponse> {
    if (!baseId.endsWith(".base") || /[%:\\\x00-\x1f]/u.test(baseId) ||
        baseId !== normalizeVaultPathIdentity(baseId) ||
        baseId.split("/").some(part => !part || part.startsWith("."))) {
      return requiresDesktop("base_identity");
    }
    const root = await realpath(this.vault);
    const entries = await this.inventory(root);
    const definitions = [...entries.values()].filter(entry => entry.identity === baseId);
    if (definitions.length > 1 || definitions[0]?.colliding) return collision();
    const definition = definitions[0];
    if (!definition) return requiresDesktop("base_identity");
    const reader = new HeadlessVaultReader(root);
    const before = await reader.readBase(definition.diskPath);
    const selection = compileHeadlessBaseSelection(before.content, request.view);

    // Reuse the Bridge's property-table predicates over the same proven values.
    // Native function expressions and formula references need Desktop.
    const filter = compileBaseQueryFilter(request.filter, true);
    const sort = request.sort ?? [];
    const references = new Set([...selection.properties, ...sort.map(item => item.prop)]);
    requestFilterReferences(request.filter, references);
    const keys = new Map([...references].map(ref => [ref, propertyKey(ref)]));
    if (filter.usesFormula || sort.some(item => fileProperties.has(item.prop))) {
      return requiresDesktop("request_sort_or_formula");
    }

    const matched = [...entries.values()].filter(entry => selection.matches(entry.diskPath));
    if (matched.some(entry => entry.colliding)) return collision();
    const needsFrontmatter = [...keys.values()].some(key => key !== undefined);
    if (needsFrontmatter && matched.length > MAX_PROPERTY_NOTES) return requiresDesktop("property_scan_limit");
    const observed = new Map<string, string>();
    let propertyBytes = 0;
    const rows: Array<BaseQueryRow & { sortValues: number[] }> = [];
    for (const entry of matched) {
      const extension = path.posix.extname(entry.identity);
      const file = { path: entry.identity, name: path.posix.basename(entry.identity, extension) };
      const lastSlash = entry.identity.lastIndexOf("/");
      const fileValues = new Map<string, unknown>([
        ["file.path", file.path], ["file.name", file.name],
        ["file.ext", extension.slice(1).toLowerCase()], ["file.folder", entry.identity.slice(0, Math.max(0, lastSlash))],
      ]);
      let frontmatter: Record<string, unknown> = {};
      if (needsFrontmatter) {
        if (extension.toLowerCase() !== ".md") return requiresDesktop("note_property_on_attachment");
        const note = await reader.readNote(entry.diskPath);
        if (note.path !== "/" + entry.diskPath) return requiresDesktop("note_identity");
        propertyBytes += note.size;
        if (propertyBytes > MAX_PROPERTY_BYTES) return requiresDesktop("property_scan_limit");
        observed.set(entry.diskPath, createHash("sha256").update(note.content).digest("hex"));
        frontmatter = readProvenNoteProperties(note.content);
      }
      const read = (ref: string) => {
        const key = keys.get(ref);
        return key === undefined ? fileValues.get(ref) :
          Object.hasOwn(frontmatter, key) ? frontmatter[key] : undefined;
      };
      if (!filter.matches({ read })) continue;
      const sortValues = sort.map(item => read(item.prop));
      if (!sortValues.every((value): value is number => typeof value === "number" && Number.isFinite(value))) {
        return requiresDesktop("request_sort_type");
      }
      rows.push({
        file,
        props: Object.fromEntries(selection.properties.map(key => [key, read(key)])),
        sortValues,
      });
    }

    // Desktop's native order can vary between otherwise equivalent snapshots.
    // A numeric request sort may override it only when every pair is ordered.
    const compare = (left: typeof rows[number], right: typeof rows[number]) => {
      for (const [index, item] of sort.entries()) {
        const difference = left.sortValues[index]! - right.sortValues[index]!;
        if (difference) return item.dir === "desc" ? -difference : difference;
      }
      return 0;
    };
    rows.sort(compare);
    if (rows.some((row, index) => index > 0 && compare(row, rows[index - 1]!) === 0)) {
      return requiresDesktop("native_row_order");
    }

    const after = await reader.readBase(definition.diskPath);
    for (const [diskPath, digest] of observed) {
      const current = await reader.readNote(diskPath);
      if (current.path !== "/" + diskPath || createHash("sha256").update(current.content).digest("hex") !== digest) {
        return requiresDesktop("note_changed");
      }
    }
    if (before.path !== "/" + definition.diskPath || before.path !== after.path ||
        before.content !== after.content || (await realpath(this.vault)) !== root) {
      return requiresDesktop("base_changed");
    }
    const confirmation = await this.inventory(root);
    if (entries.size !== confirmation.size ||
        [...entries.values()].some(entry => confirmation.get(entry.diskPath)?.colliding !== entry.colliding)) {
      return requiresDesktop("inventory_changed");
    }

    const page = Math.min(1_000_000, Math.max(1, Math.trunc(request.page ?? 1)));
    const limit = Math.min(500, Math.max(1, Math.trunc(request.limit ?? 50)));
    const start = (page - 1) * limit;
    return {
      source: "filesystem-selection",
      freshness: "local-disk",
      upstreamSync: "unknown",
      evaluate: Boolean(request.evaluate),
      total: rows.length, page,
      rows: rows.slice(start, start + limit).map(({ file, props }) => ({ file, props })),
    };
  }
}
