import { isDeepStrictEqual } from "node:util";
import { isMap, parseDocument } from "yaml";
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
 * The YAML library's duplicate-key check is quadratic in the keys of one map
 * and the block is parsed twice. The densest 8 KiB block (about 2,400 short
 * keys in one flow map) took 40 ms; 16 KiB took 130 ms and 160 KiB 8 s.
 * Larger blocks are left to Obsidian, whose metadata worker parses them faster.
 */
export const MAX_HEADLESS_FRONTMATTER_LENGTH = 8 * 1024;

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

  const frontmatter = parseContentFrontmatter(restContent);
  if (!frontmatter) return undefined;
  const cached = closing ? parseYamlFrontmatter(body.slice(0, closing.index).replace(/\r\n?/gu, "\n")) : {};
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
