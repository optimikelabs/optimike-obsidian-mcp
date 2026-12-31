import { createHash } from "node:crypto";
import { load } from "js-yaml";
import { BaseErrorCode, McpError } from "../types-global/errors.js";

export type FrontmatterJsonValue =
  | null
  | boolean
  | number
  | string
  | FrontmatterJsonValue[]
  | { [key: string]: FrontmatterJsonValue };

export type FrontmatterPatchOperation =
  | { op: "set"; key: string; value: FrontmatterJsonValue }
  | { op: "delete"; key: string };

export type FrontmatterAuthorizedRange = {
  key: string;
  operation: "set" | "delete";
  start: number;
  end: number;
  beforeSha256: string;
  afterSha256: string;
};

export type FrontmatterPatchProof = {
  contractVersion: 1;
  compilerVersion: 1;
  sourcePreservation: "byte-identical-outside-authorized-frontmatter-ranges";
  lineEnding: "lf" | "crlf";
  patchDigest: string;
  changedKeys: string[];
  authorizedRanges: FrontmatterAuthorizedRange[];
  bodySha256: string;
  beforeFrontmatterSha256: string;
  afterFrontmatterSha256: string;
  untouchedSourceSha256: string;
};

export type CompiledFrontmatterPatch = {
  operations: FrontmatterPatchOperation[];
  nextContent: string;
  proof: FrontmatterPatchProof;
};

type SourceLine = {
  start: number;
  end: number;
  endWithEol: number;
  text: string;
};

type SourceEntry = {
  key: string;
  normalizedKey: string;
  start: number;
  end: number;
  blockScalarIsUnsupported: boolean;
  multilineQuotedScalarIsUnsupported: boolean;
  leadingCommentIsAmbiguous: boolean;
  trailingCommentIsAmbiguous: boolean;
};

type FrontmatterSource = {
  eol: "\n" | "\r\n";
  contentStart: number;
  contentEnd: number;
  closingEnd: number;
  body: string;
  lines: SourceLine[];
  entries: Map<string, SourceEntry>;
  appendOffset: number;
  trailingCommentIsAmbiguous: boolean;
};

type Edit = {
  key: string;
  operation: "set" | "delete";
  start: number;
  end: number;
  replacement: string;
};

const BARE_KEY = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const TOP_LEVEL_ENTRY = /^([\p{L}\p{N}_][\p{L}\p{N}_.-]*):(.*)$/u;
const MAX_OPERATIONS = 64;
const MAX_VALUE_DEPTH = 24;
const MAX_RENDERED_VALUE_BYTES = 256 * 1024;
const ADDITIONS_RANGE_MARKER = "[frontmatter-additions]";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new McpError(BaseErrorCode.VALIDATION_ERROR, message, details);
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function canonicalizeDigestValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeDigestValue(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => compareCodeUnits(left, right))
        .map(([key, item]) => [key, canonicalizeDigestValue(item)]),
    );
  }
  return value;
}

export function frontmatterCanonicalDigest(value: unknown): string {
  return sha256(JSON.stringify(canonicalizeDigestValue(value)));
}

function splitLines(content: string, start: number, end: number): SourceLine[] {
  const lines: SourceLine[] = [];
  let cursor = start;
  while (cursor < end) {
    const newline = content.indexOf("\n", cursor);
    const hasEol = newline >= 0 && newline < end;
    const rawEnd = hasEol ? newline : end;
    const raw = content.slice(cursor, rawEnd);
    lines.push({
      start: cursor,
      end: rawEnd,
      endWithEol: hasEol ? newline + 1 : end,
      text: raw.endsWith("\r") ? raw.slice(0, -1) : raw,
    });
    cursor = hasEol ? newline + 1 : end;
  }
  return lines;
}

function isCommentLine(line: SourceLine): boolean {
  return line.text.trimStart().startsWith("#");
}

function isTopLevelSeparator(line: SourceLine): boolean {
  return line.text.trim() === "" || isCommentLine(line);
}

function quotedScalarMayStart(
  text: string,
  quoteIndex: number,
  flowDepth: number,
): boolean {
  let previousIndex = quoteIndex - 1;
  while (previousIndex >= 0 && /[ \t]/u.test(text[previousIndex])) {
    previousIndex -= 1;
  }
  if (previousIndex < 0) return false;
  const previous = text[previousIndex];
  if (previous === ":") {
    return flowDepth > 0 || previousIndex + 1 < quoteIndex;
  }
  if (previous === "-") {
    return flowDepth > 0 || text.slice(0, previousIndex).trim() === "";
  }
  return flowDepth > 0 && /[\[,{]/u.test(previous);
}

function stripQuotedAndComment(
  text: string,
  initialQuote?: "'" | '"',
  initialFlowDepth = 0,
): { code: string; quote?: "'" | '"'; flowDepth: number } {
  let result = "";
  let quote = initialQuote;
  let flowDepth = initialFlowDepth;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote === '"') {
      if (character === "\\") {
        result += " ";
        if (index + 1 < text.length) {
          result += " ";
          index += 1;
        }
        continue;
      }
      if (character === '"') quote = undefined;
      result += " ";
      continue;
    }
    if (quote === "'") {
      if (character === "'" && text[index + 1] === "'") {
        result += "  ";
        index += 1;
        continue;
      }
      if (character === "'") quote = undefined;
      result += " ";
      continue;
    }
    if (character === '"' || character === "'") {
      if (quotedScalarMayStart(text, index, flowDepth)) {
        quote = character;
        result += " ";
      } else {
        result += character;
      }
      continue;
    }
    if (character === "#") break;
    if (character === "[" || character === "{") flowDepth += 1;
    if (character === "]" || character === "}") {
      flowDepth = Math.max(0, flowDepth - 1);
    }
    result += character;
  }
  return { code: result, quote, flowDepth };
}

function blockScalarHeaderIndent(code: string): number | undefined {
  if (
    !/(?:^|:\s*|-\s*)[|>](?:[+-][1-9]?|[1-9][+-]?)?\s*$/u.test(code)
  ) {
    return undefined;
  }
  return code.match(/^[ \t]*/u)?.[0].length ?? 0;
}

function scanYamlFeatures(lines: SourceLine[]): {
  blockScalarHeaderLines: Set<number>;
  multilineQuotedScalarLines: Set<number>;
} {
  const blockScalarHeaderLines = new Set<number>();
  const multilineQuotedScalarLines = new Set<number>();
  let blockScalarIndent: number | undefined;
  let quote: "'" | '"' | undefined;
  let flowDepth = 0;
  for (const [index, line] of lines.entries()) {
    const indentation = line.text.match(/^[ \t]*/u)?.[0].length ?? 0;
    if (blockScalarIndent !== undefined) {
      if (line.text.trim() === "" || indentation > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = undefined;
    }
    const initialQuote = quote;
    const scanned = stripQuotedAndComment(line.text, initialQuote, flowDepth);
    const code = scanned.code;
    quote = scanned.quote;
    flowDepth = scanned.flowDepth;
    if (initialQuote !== undefined || quote !== undefined) {
      multilineQuotedScalarLines.add(index);
    }
    if (/^\s*<<\s*:/u.test(code)) {
      fail("YAML merge keys are outside the P1 source-preserving subset.", {
        reason: "yaml_merge_key_unsupported",
        line: index + 2,
      });
    }
    if (/(^|[\s[{:,-])&[\p{L}\p{N}_-]+/u.test(code)) {
      fail("YAML anchors are outside the P1 source-preserving subset.", {
        reason: "yaml_anchor_unsupported",
        line: index + 2,
      });
    }
    if (/(^|[\s[{:,-])\*[\p{L}\p{N}_-]+/u.test(code)) {
      fail("YAML aliases are outside the P1 source-preserving subset.", {
        reason: "yaml_alias_unsupported",
        line: index + 2,
      });
    }
    if (/(^|[\s[{:,-])![^\s,[\]{}]+/u.test(code)) {
      fail("Explicit YAML tags are outside the P1 source-preserving subset.", {
        reason: "yaml_tag_unsupported",
        line: index + 2,
      });
    }
    if (code.trim() === "...") {
      fail("Multi-document YAML is outside the P1 source-preserving subset.", {
        reason: "yaml_multi_document_unsupported",
        line: index + 2,
      });
    }
    blockScalarIndent = blockScalarHeaderIndent(code);
    if (blockScalarIndent !== undefined) {
      blockScalarHeaderLines.add(index);
    }
  }
  return { blockScalarHeaderLines, multilineQuotedScalarLines };
}

function parseFrontmatterSource(content: string): FrontmatterSource {
  const opening = content.match(/^\uFEFF?---(\r?\n)/u);
  if (!opening) {
    fail(
      "Governed frontmatter patching requires an existing standard frontmatter block.",
      { reason: "frontmatter_missing" },
    );
  }
  const openingEol = opening[1] as "\n" | "\r\n";
  const contentStart = opening[0].length;

  let closingStart = -1;
  let closingEnd = -1;
  let cursor = contentStart;
  while (cursor <= content.length) {
    const newline = content.indexOf("\n", cursor);
    const rawEnd = newline >= 0 ? newline : content.length;
    const raw = content.slice(cursor, rawEnd);
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text === "---") {
      closingStart = cursor;
      closingEnd = newline >= 0 ? newline + 1 : rawEnd;
      break;
    }
    if (newline < 0) break;
    cursor = newline + 1;
  }
  if (closingStart < 0) {
    fail("Frontmatter opening delimiter has no closing delimiter.", {
      reason: "frontmatter_unclosed",
    });
  }

  const source = content.slice(contentStart, closingStart);
  // Obsidian may serialize the YAML as LF while preserving a CRLF delimiter.
  const eol = source.includes("\n") && !source.includes("\r\n") ? "\n" : openingEol;
  const lines = splitLines(content, contentStart, closingStart);
  const { blockScalarHeaderLines, multilineQuotedScalarLines } =
    scanYamlFeatures(lines);

  let parsed: unknown;
  try {
    parsed = load(source);
  } catch {
    fail("Frontmatter YAML is not safe to patch structurally.", {
      reason: "frontmatter_yaml_invalid",
    });
  }
  if (
    parsed !== undefined &&
    parsed !== null &&
    (typeof parsed !== "object" || Array.isArray(parsed))
  ) {
    fail("Frontmatter must be a YAML mapping.", {
      reason: "frontmatter_not_mapping",
    });
  }

  const starts: Array<{
    key: string;
    normalizedKey: string;
    lineIndex: number;
  }> = [];
  const seen = new Set<string>();
  let activeEntry = false;

  for (const [lineIndex, line] of lines.entries()) {
    if (isTopLevelSeparator(line)) continue;
    if (/^[ \t]/u.test(line.text)) {
      if (!activeEntry) {
        fail("Indented YAML appeared before any supported top-level key.", {
          reason: "unsupported_yaml_layout",
          line: lineIndex + 2,
        });
      }
      continue;
    }
    const match = line.text.match(TOP_LEVEL_ENTRY);
    if (!match) {
      fail(
        "P1 only patches conservative top-level bare-key YAML. Unsupported top-level syntax was found.",
        { reason: "unsupported_top_level_yaml", line: lineIndex + 2 },
      );
    }
    const key = match[1];
    const normalizedKey = normalizeKey(key);
    if (seen.has(normalizedKey)) {
      fail("Duplicate or case-colliding frontmatter keys are not patchable.", {
        reason: "duplicate_frontmatter_key",
        key,
      });
    }
    seen.add(normalizedKey);
    starts.push({
      key,
      normalizedKey,
      lineIndex,
    });
    activeEntry = true;
  }

  const entries = new Map<string, SourceEntry>();
  for (const [index, start] of starts.entries()) {
    const startLine = lines[start.lineIndex];
    let firstPrecedingSeparatorLineIndex = start.lineIndex - 1;
    while (
      firstPrecedingSeparatorLineIndex >= 0 &&
      isTopLevelSeparator(lines[firstPrecedingSeparatorLineIndex])
    ) {
      firstPrecedingSeparatorLineIndex -= 1;
    }
    const leadingCommentIsAmbiguous = lines
      .slice(firstPrecedingSeparatorLineIndex + 1, start.lineIndex)
      .some(isCommentLine);
    const nextStartLineIndex = starts[index + 1]?.lineIndex ?? lines.length;
    let blockScalarIsUnsupported = false;
    let multilineQuotedScalarIsUnsupported = false;
    for (
      let lineIndex = start.lineIndex;
      lineIndex < nextStartLineIndex;
      lineIndex += 1
    ) {
      if (blockScalarHeaderLines.has(lineIndex)) {
        blockScalarIsUnsupported = true;
      }
      if (multilineQuotedScalarLines.has(lineIndex)) {
        multilineQuotedScalarIsUnsupported = true;
      }
    }
    let lastOwnedLineIndex = nextStartLineIndex - 1;
    while (
      lastOwnedLineIndex > start.lineIndex &&
      isTopLevelSeparator(lines[lastOwnedLineIndex])
    ) {
      lastOwnedLineIndex -= 1;
    }
    const end = lines[lastOwnedLineIndex]?.endWithEol ?? startLine.endWithEol;
    const trailingCommentIsAmbiguous = lines
      .slice(lastOwnedLineIndex + 1, nextStartLineIndex)
      .some(isCommentLine);
    entries.set(start.normalizedKey, {
      key: start.key,
      normalizedKey: start.normalizedKey,
      start: startLine.start,
      end,
      blockScalarIsUnsupported,
      multilineQuotedScalarIsUnsupported,
      leadingCommentIsAmbiguous,
      trailingCommentIsAmbiguous,
    });
  }

  let appendOffset = closingStart;
  let trailing = lines.length - 1;
  let trailingCommentIsAmbiguous = false;
  while (trailing >= 0 && isTopLevelSeparator(lines[trailing])) {
    if (isCommentLine(lines[trailing])) {
      trailingCommentIsAmbiguous = true;
    }
    appendOffset = lines[trailing].start;
    trailing -= 1;
  }

  return {
    eol,
    contentStart,
    contentEnd: closingStart,
    closingEnd,
    body: content.slice(closingEnd),
    lines,
    entries,
    appendOffset,
    trailingCommentIsAmbiguous,
  };
}

function canonicalizeValue(
  value: FrontmatterJsonValue,
  depth = 0,
): FrontmatterJsonValue {
  if (depth > MAX_VALUE_DEPTH) {
    fail("Frontmatter value exceeds the supported nesting depth.", {
      reason: "frontmatter_value_too_deep",
    });
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    fail("Frontmatter numbers must be finite.", {
      reason: "frontmatter_number_non_finite",
    });
  }
  // Half of a surrogate pair is not UTF-8 text: it would be written as a replacement character.
  if (typeof value === "string" && /\p{Surrogate}/u.test(value)) {
    fail("Frontmatter values must be well-formed Unicode: one holds half of a surrogate pair.", {
      reason: "frontmatter_value_not_well_formed",
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) canonicalizeValue(key, depth);
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compareCodeUnits(left, right))
        .map(([key, item]) => [key, canonicalizeValue(item, depth + 1)]),
    );
  }
  return value;
}

function renderJsonValue(value: FrontmatterJsonValue): string {
  const rendered = JSON.stringify(canonicalizeValue(value));
  if (
    rendered === undefined ||
    rendered.includes("\n") ||
    rendered.includes("\r")
  ) {
    fail(
      "Frontmatter values must be JSON-compatible and render on one YAML line.",
      {
        reason: "unsupported_frontmatter_value",
      },
    );
  }
  if (Buffer.byteLength(rendered, "utf8") > MAX_RENDERED_VALUE_BYTES) {
    fail("Frontmatter value exceeds the P1 compiler size limit.", {
      reason: "frontmatter_value_too_large",
    });
  }
  return rendered;
}

export function canonicalizeFrontmatterPatchOperations(
  operations: FrontmatterPatchOperation[],
): FrontmatterPatchOperation[] {
  if (operations.length === 0) {
    fail("At least one frontmatter patch operation is required.", {
      reason: "empty_patch",
    });
  }
  if (operations.length > MAX_OPERATIONS) {
    fail(`A P1 patch supports at most ${MAX_OPERATIONS} operations.`, {
      reason: "too_many_patch_operations",
      maxOperations: MAX_OPERATIONS,
    });
  }
  const seen = new Set<string>();
  const canonical = operations.map((operation) => {
    if (!BARE_KEY.test(operation.key)) {
      fail(
        "P1 only supports top-level bare frontmatter keys made of letters, digits, underscore, dot, or hyphen.",
        { reason: "unsupported_frontmatter_key", key: operation.key },
      );
    }
    const normalized = normalizeKey(operation.key);
    if (seen.has(normalized)) {
      fail("A P1 patch may target each frontmatter key at most once.", {
        reason: "duplicate_patch_target",
        key: operation.key,
      });
    }
    seen.add(normalized);
    return operation.op === "set"
      ? {
          op: "set" as const,
          key: operation.key,
          value: canonicalizeValue(operation.value),
        }
      : { op: "delete" as const, key: operation.key };
  });
  return canonical.sort((left, right) => {
    const normalized = compareCodeUnits(
      normalizeKey(left.key),
      normalizeKey(right.key),
    );
    return normalized || compareCodeUnits(left.key, right.key);
  });
}

function applyEdits(
  content: string,
  edits: Edit[],
): { nextContent: string; untouchedSource: string } {
  const ascending = [...edits].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  let cursor = 0;
  let nextContent = "";
  let untouchedSource = "";
  for (const edit of ascending) {
    if (edit.start < cursor) {
      fail("Compiled frontmatter edits overlap unexpectedly.", {
        reason: "overlapping_patch_ranges",
      });
    }
    const untouched = content.slice(cursor, edit.start);
    untouchedSource += untouched;
    nextContent += untouched;
    nextContent += edit.replacement;
    cursor = edit.end;
  }
  const tail = content.slice(cursor);
  untouchedSource += tail;
  nextContent += tail;
  return { nextContent, untouchedSource };
}

export function compileFrontmatterPatch(
  content: string,
  operations: FrontmatterPatchOperation[],
  nativeEntries?: Record<string, string>,
): CompiledFrontmatterPatch {
  const canonicalOperations =
    canonicalizeFrontmatterPatchOperations(operations);
  const source = parseFrontmatterSource(content);
  const edits: Edit[] = [];
  const additions: string[] = [];

  for (const operation of canonicalOperations) {
    const normalized = normalizeKey(operation.key);
    const entry = source.entries.get(normalized);
    if (entry?.blockScalarIsUnsupported) {
      fail(
        "P1 cannot prove a complete source range for a targeted YAML block scalar.",
        { reason: "target_block_scalar_unsupported", key: operation.key },
      );
    }
    if (entry?.multilineQuotedScalarIsUnsupported) {
      fail(
        "P1 cannot prove a complete source range for a targeted multiline quoted YAML scalar.",
        {
          reason: "target_multiline_quoted_scalar_unsupported",
          key: operation.key,
        },
      );
    }
    if (operation.op === "delete") {
      if (!entry) {
        fail("Cannot delete a frontmatter key that does not exist.", {
          reason: "frontmatter_key_missing",
          key: operation.key,
        });
      }
      if (entry.leadingCommentIsAmbiguous || entry.trailingCommentIsAmbiguous) {
        fail(
          "Cannot delete a key adjacent to comments with ambiguous ownership.",
          { reason: "ambiguous_delete_comment", key: operation.key },
        );
      }
      edits.push({
        key: entry.key,
        operation: "delete",
        start: entry.start,
        end: entry.end,
        replacement: "",
      });
      continue;
    }

    const jsonValue = renderJsonValue(operation.value);
    const nativeEntry = nativeEntries?.[normalized];
    const rendered = source.eol === "\r\n" ? nativeEntry?.replace(/\r?\n/gu, "\r\n") : nativeEntry;
    if (nativeEntries && (typeof rendered !== "string" || !rendered.endsWith(source.eol) || rendered.includes("\r") && source.eol === "\n")) {
      fail("The native frontmatter representation is unavailable.", { reason: "frontmatter_native_render_invalid" });
    }
    if (rendered && Buffer.byteLength(rendered, "utf8") > MAX_RENDERED_VALUE_BYTES) {
      fail("Frontmatter value exceeds the P1 compiler size limit.", { reason: "frontmatter_value_too_large" });
    }
    const replacement = rendered ?? `${entry?.key ?? operation.key}: ${jsonValue}${source.eol}`;
    if (entry) {
      edits.push({
        key: entry.key,
        operation: "set",
        start: entry.start,
        end: entry.end,
        replacement,
      });
    } else {
      additions.push(replacement);
    }
  }

  if (additions.length > 0) {
    if (source.trailingCommentIsAmbiguous) {
      fail(
        "Cannot insert a new key while trailing frontmatter comments have ambiguous ownership.",
        { reason: "ambiguous_trailing_comment" },
      );
    }
    edits.push({
      key: ADDITIONS_RANGE_MARKER,
      operation: "set",
      start: source.appendOffset,
      end: source.appendOffset,
      replacement: additions.join(""),
    });
  }

  const { nextContent, untouchedSource } = applyEdits(content, edits);
  const after = parseFrontmatterSource(nextContent);
  if (after.body !== source.body) {
    fail("Frontmatter projection changed Markdown body bytes.", {
      reason: "body_drift",
    });
  }

  const authorizedRanges = edits
    .sort((left, right) => left.start - right.start || left.end - right.end)
    .map((edit) => ({
      key: edit.key,
      operation: edit.operation,
      start: edit.start,
      end: edit.end,
      beforeSha256: sha256(content.slice(edit.start, edit.end)),
      afterSha256: sha256(edit.replacement),
    }));

  return {
    operations: canonicalOperations,
    nextContent,
    proof: {
      contractVersion: 1,
      compilerVersion: 1,
      sourcePreservation:
        "byte-identical-outside-authorized-frontmatter-ranges",
      lineEnding: source.eol === "\r\n" ? "crlf" : "lf",
      patchDigest: frontmatterCanonicalDigest({
        operations: canonicalOperations,
      }),
      changedKeys: canonicalOperations.map((operation) => operation.key),
      authorizedRanges,
      bodySha256: sha256(source.body),
      beforeFrontmatterSha256: sha256(
        content.slice(source.contentStart, source.contentEnd),
      ),
      afterFrontmatterSha256: sha256(
        nextContent.slice(after.contentStart, after.contentEnd),
      ),
      untouchedSourceSha256: sha256(untouchedSource),
    },
  };
}

export function nativeFrontmatterPatchKeys(content: string, operations: FrontmatterPatchOperation[]): Array<{ normalized: string; key: string; value: FrontmatterJsonValue }> {
  const source = parseFrontmatterSource(content);
  return canonicalizeFrontmatterPatchOperations(operations).flatMap(operation => {
    if (operation.op !== "set") return [];
    renderJsonValue(operation.value);
    const normalized = normalizeKey(operation.key);
    return [{ normalized, key: source.entries.get(normalized)?.key ?? operation.key, value: operation.value }];
  });
}
