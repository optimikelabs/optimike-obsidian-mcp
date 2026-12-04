import { isDeepStrictEqual } from "node:util";
import { isMap, Lexer, parseDocument } from "yaml";
import type { NoteJson } from "./types.js";

export interface FrontmatterReadSignal {
  metadataCacheStale?: { keys: string[] };
}

const OPENING_FENCE = /^\uFEFF?---\r?\n/u;
const CLOSING_FENCE = /^---[ \t]*\r?$/mu;

export function parseContentFrontmatter(content: string, filesystem = false): NoteJson["frontmatter"] | undefined {
  const opening = OPENING_FENCE.exec(content);
  if (!opening) return {};

  const afterOpening = content.slice(opening[0].length);
  const closing = CLOSING_FENCE.exec(afterOpening);
  if (!closing) return undefined;

  return parseYamlFrontmatter(afterOpening.slice(0, closing.index), filesystem);
}

function parseYamlFrontmatter(yaml: string, filesystem = false): NoteJson["frontmatter"] | undefined {
  try {
    const document = parseDocument(yaml, {
      schema: "core",
      version: "1.2",
      logLevel: "error",
      resolveKnownTags: false,
    });
    if (document.errors.length || document.warnings.length) return undefined;
    if (document.contents === null) return {};
    if (!isMap(document.contents)) return undefined;

    // Compare in the same JSON representation as REST. This also rejects cycles.
    const frontmatter = JSON.parse(JSON.stringify(document.toJS({ maxAliasCount: 100 })));
    // Local REST strips Obsidian's reserved position property from its response.
    if (filesystem) delete frontmatter[""];
    else delete frontmatter.position;
    return frontmatter;
  } catch {
    return undefined;
  }
}

/**
 * Largest YAML block, in UTF-16 code units, that the direct reader parses.
 * Larger blocks are left to Obsidian, whose metadata worker parses them faster.
 */
export const MAX_HEADLESS_FRONTMATTER_LENGTH = 8 * 1024;

/**
 * Structural limits checked with the YAML lexer, in linear time, before the
 * direct reader parses a block (twice). The length limit alone admits blocks
 * whose parse takes tens of milliseconds: the duplicate-key check is quadratic
 * in the keys of one map, and every token, comment and error has a cost.
 * Ordinary frontmatter (a few dozen keys, short lists) stays far below them.
 */
export const HEADLESS_FRONTMATTER_LIMITS = {
  /** Map keys: ":" and "?" indicators, plus the entries of flow maps. */
  keys: 128,
  /** Collection entries of any kind, keys included. */
  entries: 512,
  /** Nested flow collections. */
  flowDepth: 16,
  /** Aliases, each of which can copy a whole collection. */
  aliases: 16,
  /** Anchors and tags. */
  properties: 32,
  /** Lexer tokens (scalars, spaces, line breaks, comments) and escapes in double-quoted scalars. */
  tokens: 1024,
} as const;

// Escapes YAML 1.2 defines in double-quoted scalars; any other one is an error.
const INVALID_ESCAPE = /\\[^0abt\tnvfre "/\\N_LPxuU\r\n]/u;

function withinHeadlessFrontmatterLimits(yaml: string): boolean {
  const limits = HEADLESS_FRONTMATTER_LIMITS;
  let keys = 0, entries = 0, aliases = 0, properties = 0, tokens = 0;
  const flows: string[] = [];
  let scalarText = false;
  for (const token of new Lexer().lex(yaml)) {
    if (++tokens > limits.tokens) return false;
    // The token after a scalar marker is the scalar's text, never an indicator.
    if (scalarText) {
      scalarText = false;
      continue;
    }
    switch (token) {
      case "\u001f":
        scalarText = true;
        continue;
      case ":":
      case "?":
        keys++;
        entries++;
        break;
      case ",":
        entries++;
        if (flows.at(-1) === "{") keys++;
        break;
      case "-":
        entries++;
        break;
      case "{":
      case "[":
        flows.push(token);
        entries++;
        if (flows.length > limits.flowDepth) return false;
        break;
      case "}":
      case "]":
        // An unmatched closer is an error: refuse before the parser reports each one.
        if (flows.pop() !== (token === "}" ? "{" : "[")) return false;
        break;
      default:
        if (token.startsWith("*")) aliases++;
        else if (token.startsWith("&") || token.startsWith("!")) properties++;
        else if (token.startsWith('"')) {
          if (INVALID_ESCAPE.test(token.replaceAll("\\\\", ""))) return false;
          tokens += token.split("\\").length - 1;
        }
    }
    if (keys > limits.keys || entries > limits.entries || aliases > limits.aliases ||
        properties > limits.properties || tokens > limits.tokens) return false;
  }
  return true;
}

export function parseHeadlessFrontmatter(content: string): NoteJson["frontmatter"] | undefined {
  // Vault.read (and the metadata worker's UTF-8 decoder) removes one BOM.
  const restContent = content.replace(/^\uFEFF/u, "");

  // Desktop's Markdown tokenizer normalizes line endings, accepts a closing
  // line starting with "---", and leaves the preceding line break out of the
  // YAML. The reconciler reads the unmodified text with stricter fences.
  // If those two interpretations differ, Desktop can return a cache signal.
  const opening = /^\uFEFF?---(?:\r\n?|\n)/u.exec(restContent);
  const body = opening ? restContent.slice(opening[0].length) : "";
  const closing = /(?:^|\r\n?|\n)---/u.exec(body);
  // Measure both readings before parsing either of them.
  const strictOpening = OPENING_FENCE.exec(restContent);
  const strictClosing = strictOpening ? CLOSING_FENCE.exec(restContent.slice(strictOpening[0].length)) : null;
  if (Math.max(closing?.index ?? 0, strictClosing?.index ?? 0) > MAX_HEADLESS_FRONTMATTER_LENGTH) return undefined;
  // Bound the cost of the parse, not only the size of the block.
  const cachedYaml = closing ? body.slice(0, closing.index).replace(/\r\n?/gu, "\n") : "";
  const strictYaml = strictOpening && strictClosing
    ? restContent.slice(strictOpening[0].length, strictOpening[0].length + strictClosing.index) : "";
  if (!withinHeadlessFrontmatterLimits(cachedYaml) || !withinHeadlessFrontmatterLimits(strictYaml)) return undefined;

  const frontmatter = parseContentFrontmatter(restContent);
  if (!frontmatter) return undefined;
  const cached = closing ? parseYamlFrontmatter(cachedYaml) : {};
  return isDeepStrictEqual(frontmatter, cached) ? frontmatter : undefined;
}

/** Reconcile the two sources in a single Local REST note response, for reads only. */
export function resolveReadFrontmatter(
  note: NoteJson,
): Pick<NoteJson, "frontmatter"> & FrontmatterReadSignal {
  const cached = note.frontmatter;
  const unchanged = { frontmatter: cached };
  if (typeof note.content !== "string" || !cached ||
      typeof cached !== "object" || Array.isArray(cached)) return unchanged;

  const frontmatter = parseContentFrontmatter(note.content);
  if (!frontmatter) return unchanged;

  const keys = [...new Set([...Object.keys(cached), ...Object.keys(frontmatter)])]
    .filter((key) => Object.hasOwn(cached, key) !== Object.hasOwn(frontmatter, key) ||
      !isDeepStrictEqual(cached[key], frontmatter[key]));
  if (keys.length === 0) return unchanged;

  return { frontmatter, metadataCacheStale: { keys: keys.sort() } };
}
