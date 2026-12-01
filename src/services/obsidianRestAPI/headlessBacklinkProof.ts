import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readMarkdownFrontmatter } from "../readMarkdownFrontmatter.js";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";

/**
 * Per-target proof that incomplete sources cannot hold a backlink.
 *
 * A link resolves to a note only through the note's file name, so its
 * destination contains that name. The proof compares letters and digits: the
 * ASCII letters and digits of the target name, folded like the resolver does
 * (NFC, lower case), must be absent, in order, from the same reduction of every
 * incomplete source. Punctuation, spacing, Markdown escapes and YAML line
 * folds disappear from both sides. The sources are also reduced after
 * reversing the encodings the parser reverses (YAML escapes, character
 * references, percent encoding), so an encoded destination is still seen.
 *
 * The proof only ever answers "provably absent". A name that this reduction
 * cannot represent faithfully, a source that is too large or whose cached
 * content is not the whole file, and every doubt return "unproven".
 *
 * Aliases are checked as well, although the resolver does not resolve them,
 * so the proof survives an alias-aware resolver. An alias that cannot be
 * reduced is skipped, since no link can resolve through it today.
 */
export const MAX_PROOF_SOURCE_BYTES = 4 * 1024 * 1024;
export const MAX_PROOF_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_PROOF_SOURCES = 128;
const CHUNK = 64 * 1024;
const FRONTMATTER_WINDOW = 64 * 1024;

const hex = (value: string, match: string) => {
  const code = Number.parseInt(value, 16);
  return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
};
const decimal = (value: string, match: string) => {
  const code = Number(value);
  return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
};

// Encodings that hide the letters of a destination. Order follows the parser:
// YAML scalar, then character references, then percent encoding.
const ENCODED = /%[0-9a-f]{2}|&#?[a-z0-9]+;|\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8})/iu;

function decodeEncodings(text: string): string {
  return text
    .replace(/\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|U([0-9a-f]{8}))/gu, (match, a, b, c) => hex(a ?? b ?? c, match))
    .replace(/&#(?:[xX]([0-9a-fA-F]{1,6})|([0-9]{1,7}));/gu, (match, a, b) => a ? hex(a, match) : decimal(b, match))
    // The only named reference that stands for ASCII letters. The others
    // stand for punctuation or non-ASCII characters, which the reduction drops.
    .replace(/&fjlig;/gu, "fj")
    .replace(/&[a-zA-Z][a-zA-Z0-9]*;/gu, "")
    .replace(/(?:%[0-9a-fA-F]{2})+/gu, run => {
      try { return decodeURIComponent(run); } catch { return run; }
    });
}

/** ASCII letters and digits, folded like the resolver (NFC, lower case). */
export function reduceToLettersAndDigits(text: string): string {
  return normalizeVaultPathIdentity(text).toLowerCase().replace(/[^a-z0-9]+/gu, "");
}

/**
 * Reduce a long text piece by piece, so transient strings stay small. Pieces
 * end at a line break, which no encoding, escape or normalization crosses, so
 * the result equals the reduction of the whole text.
 */
function reduceInPieces(text: string, decode: boolean): string {
  const pieces: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + CHUNK, text.length);
    if (end < text.length) {
      const lineBreak = text.indexOf("\n", end);
      end = lineBreak === -1 ? text.length : lineBreak;
    }
    const piece = text.slice(start, end);
    pieces.push(reduceToLettersAndDigits(decode ? decodeEncodings(piece) : piece));
    start = end;
  }
  return pieces.join("");
}

/** Reductions of one source: raw, then decoded when decoding changes anything. */
function reductions(text: string): string[] {
  const raw = reduceInPieces(text, false);
  if (!/[%&\\]/u.test(text)) return [raw];
  const decoded = reduceInPieces(text, true);
  return decoded === raw ? [raw] : [raw, decoded];
}

/** The reduction of a name, unless the reduction would not be faithful. */
function reduceName(name: string): string | undefined {
  if (ENCODED.test(name)) return undefined;
  return reduceToLettersAndDigits(name) || undefined;
}

export type ProofSources = ReadonlyMap<string, readonly string[]>;

/** Reductions kept between snapshots, valid while a source keeps its hash and size. */
export type ProofCache = Map<string, { hash: string; size: number; variants: readonly string[] }>;

/** Reduce the incomplete sources, or return undefined when any of them cannot be proven. */
export function proofSources(db: DatabaseSync, incomplete: Iterable<string>, cache: ProofCache = new Map()): ProofSources | undefined {
  const identity = db.prepare("SELECT hash, size FROM file_cache WHERE path=?");
  const read = db.prepare("SELECT CASE WHEN size <= ? AND length(CAST(content AS BLOB)) = size THEN content END AS content"
    + " FROM file_cache WHERE path=?");
  const sources = new Map<string, readonly string[]>();
  let total = 0;
  for (const source of incomplete) {
    if (sources.size === MAX_PROOF_SOURCES) return undefined;
    const row = identity.get(source);
    if (!row || Number(row.size) > MAX_PROOF_SOURCE_BYTES) return undefined;
    const hash = String(row.hash);
    const size = Number(row.size);
    let kept = cache.get(source);
    if (kept?.hash !== hash || kept.size !== size) {
      const content = read.get(MAX_PROOF_SOURCE_BYTES, source)?.content;
      if (typeof content !== "string") return undefined;
      kept = { hash, size, variants: reductions(content) };
      cache.set(source, kept);
    }
    total += size;
    if (total > MAX_PROOF_TOTAL_BYTES) return undefined;
    sources.set(source, kept.variants);
  }
  for (const source of cache.keys()) if (!sources.has(source)) cache.delete(source);
  return sources;
}

/** Reduced names of a target: its file name, then its aliases. */
export function targetNames(db: DatabaseSync, physicalPath: string): string[] | undefined {
  const stem = reduceName(path.posix.basename(physicalPath).replace(/\.md$/iu, ""));
  if (!stem) return undefined;
  const row = db.prepare("SELECT substr(content, 1, ?) AS head FROM file_cache WHERE path=?").get(FRONTMATTER_WINDOW, physicalPath);
  if (typeof row?.head !== "string") return undefined;
  const { frontmatter, body } = readMarkdownFrontmatter(row.head);
  // A frontmatter block that does not end inside the window hides its aliases.
  if (row.head.length === FRONTMATTER_WINDOW && body === row.head && /^﻿?---\r?\n/u.test(row.head)) return undefined;
  const names = [stem];
  for (const key of ["aliases", "alias"]) {
    const value = frontmatter[key];
    const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
    for (const item of items) {
      const alias = typeof item === "string" || typeof item === "number" ? reduceName(String(item)) : undefined;
      if (alias) names.push(alias);
    }
  }
  return names;
}

/** True only when no incomplete source other than the target itself can name it. */
export function cannotBeLinked(sources: ProofSources, self: string, names: readonly string[]): boolean {
  for (const [source, variants] of sources) {
    if (source === self) continue;
    for (const variant of variants) for (const name of names) if (variant.includes(name)) return false;
  }
  return true;
}
