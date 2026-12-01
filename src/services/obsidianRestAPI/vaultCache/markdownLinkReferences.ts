import type { Definition, Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { isPair, isSeq, parseDocument, Scalar, visit } from "yaml";
import { readMarkdownFrontmatter } from "../../readMarkdownFrontmatter.js";
import type { NoteLinkObservation } from "../types.js";

export type MarkdownLinkReference = Pick<
  NoteLinkObservation,
  "kind" | "linkText" | "linkPath" | "subpath" | "original" | "displayText" | "frontmatterKey" | "position"
> & { edit?: Span & { syntax: "wiki" | "markdown" | "definition" | "yaml"; quote?: string } };

const scheme = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu;
const markdownSyntax = gfm();
// Remove the disabled construct from dispatch as well: GFM normally
// registers it on every alphanumeric character.
const inlineConstructs = markdownSyntax.text ?? {};
for (const [character, constructs] of Object.entries(inlineConstructs)) {
  if (!constructs) continue;
  const remaining = (Array.isArray(constructs) ? constructs : [constructs])
    .filter((construct) => construct.name !== "emailAutolink");
  if (remaining.length) inlineConstructs[character] = remaining;
  else delete inlineConstructs[character];
}
const [literalAutolinks, ...otherGfmNodes] = gfmFromMarkdown();
const markdownOptions = {
  extensions: [markdownSyntax, { disable: { null: ["emailAutolink"] } }],
  // The fallback literal-autolink transform scans the AST again and emits
  // links without source positions. This index only uses positioned tokens.
  mdastExtensions: [{ ...literalAutolinks, transforms: [] }, ...otherGfmNodes],
};

type Span = { start: number; end: number };
type LocatedReference = Span & { reference: MarkdownLinkReference };

// Markdown links, autolinks and opaque Markdown constructs may take
// precedence over wikilinks. Plain text with only wikilinks needs no AST.
const needsMarkdownTree = /[`<$\t]| {4}|~~~|\][(:]|https?:\/\/|www\./iu;

function* wikiLinks(
  source: string,
  isBlocked?: (start: number, end: number) => boolean,
): IterableIterator<Span & { embed: boolean; target: Span; alias?: Span }> {
  const opener = /(?<!\\)(!)?\[\[([^\[\]\r\n|]+?)(\]\]|\\?\|)/gu;
  const terminator = /(?<!\\)!?\[\[|\]\]|[\r\n]/gu;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(source)) !== null) {
    const start = match.index;
    if (isBlocked?.(start, start + 1)) continue;
    const targetStart = start + (match[1] ? 3 : 2);
    const target = { start: targetStart, end: targetStart + match[2].length };
    let alias: Span | undefined;
    let end = opener.lastIndex;
    if (match[3].endsWith("|")) {
      terminator.lastIndex = end;
      const close = terminator.exec(source);
      if (!close) return;
      if (close[0] !== "]]") {
        // A new opener abandons the unfinished alias. Resume at that
        // opener, or just after the line break that ended the candidate.
        opener.lastIndex = close[0].endsWith("[[") ? close.index : terminator.lastIndex;
        continue;
      }
      alias = { start: end, end: close.index };
      end = terminator.lastIndex;
    }
    if (isBlocked?.(start, end)) continue;
    opener.lastIndex = end;
    yield { start, end, embed: !!match[1], target, alias };
  }
}

function parseMarkdown(source: string) {
  // Bare emails are external to the vault graph. Keep GFM URL tokenization,
  // which protects dollar signs inside bare URLs.
  return fromMarkdown(source, markdownOptions);
}

function* walk(root: Nodes): IterableIterator<Nodes> {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    yield node;
    if ("children" in node) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
    }
  }
}

function opaqueSpans(root: Nodes, source: string): Span[] {
  const spans: Span[] = [];
  const destinations: Span[] = [];
  for (const node of walk(root)) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    if (node.type === "code" || node.type === "inlineCode") {
      spans.push({ start, end });
    } else if (node.type === "link") {
      // For explicit Markdown links protect the destination. For both kinds
      // of autolinks the URL is the link text itself.
      const destinationStart = source[start] === "[" ? node.children.at(-1)?.position?.end.offset ?? start : start;
      destinations.push({ start: destinationStart, end });
    } else if (node.type === "image" || node.type === "definition") {
      destinations.push({ start, end });
    } else if (node.type === "html") {
      // A block or comment occupies one HTML node. An inline tag occupies
      // only its own markup, leaving its Markdown contents visible.
      spans.push({ start, end });
    }
  }
  const codeOrHtml = spanFilter(spans.sort((a, b) => a.start - b.start));
  if (!source.includes("$")) return spans;
  for (const { start, end } of wikiLinks(source, spanFilter(spans))) {
    destinations.push({ start, end });
  }
  const inDestination = spanFilter(destinations.sort((a, b) => a.start - b.start));
  const formulas: Span[] = [];
  let opener: { start: number; width: number } | undefined;
  let escapedAt = -1;
  for (const match of source.matchAll(/(\\+)|(\$+)|\r\n?|\n/gu)) {
    if (match[1]) {
      escapedAt = match[1].length % 2 ? match.index + match[1].length : -1;
      continue;
    }
    if (!match[2]) {
      if (opener?.width === 1) opener = undefined;
      continue;
    }
    const start = match.index;
    if (start === escapedAt) continue;
    const width = match[2].length;
    if (width > 2 || codeOrHtml(start, start + width) || inDestination(start, start + width)) continue;
    const next = source[start + width] ?? "";
    const previous = source[start - 1] ?? "";
    if (opener?.width === width && (width === 2 || (/\S/u.test(previous) && !/\d/u.test(next)))) {
      formulas.push({ start: opener.start, end: start + width });
      opener = undefined;
    } else if (!opener && (width === 2 || /\S/u.test(next))) {
      opener = { start, width };
    }
  }
  return spans.concat(formulas).sort((a, b) => a.start - b.start);
}

/** Call with increasing start offsets. */
function spanFilter(spans: readonly Span[]) {
  let cursor = 0;
  return (start: number, end: number) => {
    while (cursor < spans.length && spans[cursor].end <= start) cursor++;
    return cursor < spans.length && spans[cursor].start < end;
  };
}

function makeReference(
  kind: MarkdownLinkReference["kind"],
  target: string,
  original: string,
  displayText?: string,
  markdown = false,
): MarkdownLinkReference | undefined {
  const hash = target.indexOf("#");
  let linkPath = (hash === -1 ? target : target.slice(0, hash)).trim();
  let subpath = hash === -1 ? "" : target.slice(hash);
  if (markdown) {
    try {
      linkPath = decodeURIComponent(linkPath);
      subpath = decodeURIComponent(subpath);
    } catch {
      return undefined;
    }
  }
  if (scheme.test(linkPath) || (!linkPath && !subpath && kind !== "frontmatter")) return undefined;
  const label = displayText ?? (!markdown && subpath.length > 1
    ? (linkPath ? linkPath + " > " : "") + subpath.slice(1).replaceAll("#", " > ")
    : undefined);
  return {
    kind, original, linkText: linkPath + subpath, linkPath, subpath,
    ...(label ? { displayText: label } : {}),
  };
}

function displayLabel(node: Nodes): string {
  if ("value" in node) return node.value;
  if ("children" in node) return node.children.map(displayLabel).join("");
  return "alt" in node ? node.alt ?? "" : "";
}

/**
 * Keep every potentially meaningful block, but collapse isolated prose that
 * cannot contribute a link, definition or block boundary. The projection is
 * one forward pass over the source; micromark only sees retained syntax.
 */
function compactReadOnlyBody(body: string) {
  // HTML, math and container fences can span blank blocks.
  if (/[<$]/u.test(body) || /(?:^|\n)[ \t]*(?:>|[-+*] |\d+[.)] )[ \t]*(?:`{3,}|~{3,})/u.test(body)) return;
  const blocks: string[] = [];
  const offsets: { at: number; delta: number }[] = [];
  const plain = /^[\p{L}\p{N}][^\r\n\[\]<>$`\\~\t]*$/u;
  const fenceLine = /(?:^|\n) {0,3}(`{3,}|~{3,})([^\r\n]*)/gu;
  let fence: string | undefined;
  let start = 0;
  let compactLength = 0;
  let copied = 0;
  let previousDrop = false;
  const append = (end: number, separatorEnd: number) => {
    const block = body.slice(start, end);
    const insideFence = !!fence;
    if (block.includes("```") || block.includes("~~~")) {
      for (const match of block.matchAll(fenceLine)) {
        const marker = match[1];
        if (!fence && (marker[0] !== "`" || !match[2].includes("`"))) fence = marker;
        else if (fence && marker[0] === fence[0] && marker.length >= fence.length && !match[2].trim()) fence = undefined;
      }
    }
    const drop = !insideFence && !fence && block.length > 1 && plain.test(block)
      && !/^\d+[.)] /u.test(block);
    if (drop) {
      // Retain a non-empty paragraph before the blank separator.
      if (!previousDrop) {
        const prefix = body.slice(copied, start);
        blocks.push(prefix, "x");
        compactLength += prefix.length + 1;
        offsets.push({ at: compactLength, delta: end - compactLength });
      } else {
        offsets[offsets.length - 1].delta = end - compactLength;
      }
      copied = end;
    }
    previousDrop = drop;
    start = separatorEnd;
  };
  for (const match of body.matchAll(/\r?\n(?:[ \t]*\r?\n)+/gu)) {
    append(match.index, match.index + match[0].length);
  }
  append(body.length, body.length);
  if (!offsets.length) return;
  blocks.push(body.slice(copied));
  return {
    text: blocks.join(""),
    original(offset: number) {
      let low = 0;
      let high = offsets.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (offsets[mid].at <= offset) low = mid + 1;
        else high = mid;
      }
      return offset + (low ? offsets[low - 1].delta : 0);
    },
  };
}

/** Fast lexical path for the common inline grammar. Uncertain blocks,
 * destinations and labels stay on the full parser. */
function simpleReadOnlyLinks(source: string, original: (offset: number) => number) {
  if (/[<$\\&\t]|~~(?!~)|\]\]\(|\][ \t]*:/u.test(source)
    || /(?:^|\n)(?: {4}|[ \t]*(?:>|[-+*] |\d+[.)] )[ \t]*(?:`{3,}|~{3,}))/u.test(source)
    || /(?:^|\n) *>(?: *>)* {5}/u.test(source)) return;
  for (const match of source.matchAll(/(?:https?:\/\/|www\.)\S*/giu)) {
    if (match[0].includes("[") || match[0].includes("]")) return;
  }
  const fenced: Span[] = [];
  let openFence: { start: number; marker: string } | undefined;
  for (const match of source.matchAll(/(?:^|\n) {0,3}(`{3,}|~{3,})([^\r\n]*)/gu)) {
    const start = match.index + Number(match[0].startsWith("\n"));
    const marker = match[1];
    if (!openFence) {
      if (marker[0] === "`" && match[2].includes("`")) return;
      openFence = { start, marker };
    } else if (marker[0] === openFence.marker[0] && marker.length >= openFence.marker.length && !match[2].trim()) {
      fenced.push({ start: openFence.start, end: match.index + match[0].length });
      openFence = undefined;
    }
  }
  if (openFence) fenced.push({ start: openFence.start, end: source.length });
  const inFence = spanFilter(fenced);
  const inline: Span[] = [];
  let pending: number | undefined;
  for (const match of source.matchAll(/`+/gu)) {
    if (inFence(match.index, match.index + match[0].length)) continue;
    if (match[0].length !== 1) return;
    if (pending === undefined) pending = match.index;
    else {
      const body = source.slice(pending + 1, match.index);
      if (body.includes("\n")) return;
      inline.push({ start: pending, end: match.index + 1 });
      pending = undefined;
    }
  }
  const opaque = [...fenced, ...inline].sort((a, b) => a.start - b.start);
  const blocked = opaque.map(span => ({ start: original(span.start), end: original(span.end) }));
  const inOpaque = spanFilter(opaque);
  const located: LocatedReference[] = [];
  const recognized = new Set<number>();
  for (const match of source.matchAll(/(!?)\[([^\[\]\r\n]*)\]\(([^()\s]+)\)/gu)) {
    const start = match.index;
    const end = start + match[0].length;
    if (inOpaque(start, start + 1)) continue;
    if (/[*_`]/u.test(match[2]) || match[3].includes(">")) return;
    recognized.add(start + match[1].length + 1 + match[2].length);
    const reference = makeReference(match[1] ? "embed" : "link", match[3], match[0], match[2], true);
    const mapped = { start: original(start), end: original(end) };
    blocked.push(mapped);
    if (reference) located.push({ ...mapped, reference });
  }
  const opaqueDelimiter = spanFilter(opaque);
  for (const match of source.matchAll(/\]\(/gu)) {
    if (!recognized.has(match.index) && !opaqueDelimiter(match.index, match.index + 1)) return;
  }
  return { blocked, located };
}

function collectMarkdownLinks(body: string, editable: boolean, bodyOffset: number, forceMarkdownTree: boolean) {
  const projection = editable || forceMarkdownTree ? undefined : compactReadOnlyBody(body);
  if (!editable && !forceMarkdownTree) {
    const simple = simpleReadOnlyLinks(projection?.text ?? body, projection?.original ?? (offset => offset));
    if (simple) return simple;
  }
  const root = parseMarkdown(projection?.text ?? body);
  if (projection) {
    for (const node of walk(root)) {
      if (node.position?.start.offset !== undefined) node.position.start.offset = projection.original(node.position.start.offset);
      if (node.position?.end.offset !== undefined) node.position.end.offset = projection.original(node.position.end.offset);
    }
  }
  const blocked = /[`<$\t]| {4}|~~~/u.test(body) ? opaqueSpans(root, body) : [];
  const isOpaque = spanFilter(blocked.slice());
  const located: LocatedReference[] = [];
  const definitions = new Map<string, Definition>();
  const indirectLinks: Array<Extract<Nodes, { type: "linkReference" | "imageReference" }>> = [];
  for (const node of walk(root)) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === "link" || node.type === "image") {
        if (isOpaque(start, start + 1)) continue;
        if (body.startsWith("[[", start) || body.startsWith("![[", start)) {
          const raw = body.slice(start, end);
          const wiki = wikiLinks(raw).next().value;
          if (wiki?.start === 0 && raw[wiki.end] === "(") {
            // Obsidian consumes the wikilink before CommonMark can use it as a label.
            blocked.push({ start: start + wiki.end, end });
            continue;
          }
        }
        const reference = makeReference(node.type === "image" ? "embed" : "link",
          node.url, body.slice(start, end), displayLabel(node), true);
        if (reference && editable) reference.edit = { start: start + bodyOffset, end: end + bodyOffset, syntax: "markdown" };
        if (reference) located.push({ start, end, reference });
        blocked.push({ start, end });
        continue;
      }
      if (node.type === "linkReference" || node.type === "imageReference") {
        if (isOpaque(start, start + 1)) continue;
        indirectLinks.push(node);
        blocked.push({ start, end });
        continue;
      }
      if (node.type === "definition" && !isOpaque(start, start + 1) && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node);
        blocked.push({ start, end });
      }
    }
  }
  for (const node of indirectLinks) {
    const start = node.position!.start.offset!;
    const end = node.position!.end.offset!;
    const definition = definitions.get(node.identifier);
    if (!definition) continue;
    const reference = makeReference(node.type === "imageReference" ? "embed" : "link",
      definition.url, body.slice(start, end), displayLabel(node), true);
    if (reference && editable) reference.edit = { start: definition.position!.start.offset! + bodyOffset,
      end: definition.position!.end.offset! + bodyOffset, syntax: "definition" };
    if (reference) located.push({ start, end, reference });
  }
  return { blocked, located };
}

export function extractMarkdownLinkReferences(
  content: string,
  { forceMarkdownTree = false, readFrontmatter = true, wikiOnly = false, maxReferences = Infinity, editable = false } = {},
): MarkdownLinkReference[] {
  const { body: rawBody, frontmatter } = readFrontmatter
    ? readMarkdownFrontmatter(content)
    : { body: content, frontmatter: {} };
  const body = rawBody.replace(/^\uFEFF/u, "");
  const bodyOffset = content.length - body.length;
  const references: MarkdownLinkReference[] = [];
  for (const [key, value] of Object.entries(frontmatter)) {
    const pending = [{ item: value, property: key }];
    const seen = new WeakSet<object>();
    while (pending.length) {
      const { item, property } = pending.pop()!;
      if (typeof item === "string") {
        // Desktop indexes the whole property value when it is enclosed by [[ and ]].
        if (item.length < 4 || !item.startsWith("[[") || !item.endsWith("]]")) continue;
        const label = item.slice(2, -2);
        const pipe = label.indexOf("|");
        const reference = makeReference("frontmatter", pipe < 0 ? label : label.slice(0, pipe),
          item, pipe < 0 ? undefined : label.slice(pipe + 1));
        if (reference) references.push({ ...reference, frontmatterKey: property });
      } else if (item && typeof item === "object" && !seen.has(item)) {
        seen.add(item);
        const entries = Object.entries(item);
        for (let i = entries.length - 1; i >= 0; i--) {
          const [key, child] = entries[i];
          pending.push({ item: child, property: property + "." + key });
        }
      }
    }
  }

  if (editable && references.length && bodyOffset) {
    const yamlStart = content.indexOf("\n") + 1;
    const yamlEnd = content.lastIndexOf("\n---", bodyOffset - 4) + 1;
    const yaml = content.slice(yamlStart, yamlEnd);
    const candidates = new Map<string, NonNullable<MarkdownLinkReference["edit"]>[]>();
    const sequenceIndexes = new WeakMap<object, number>();
    visit(parseDocument(yaml), {
      Seq(_key, sequence) {
        sequence.items.forEach((item, index) => {
          if (item && typeof item === "object") sequenceIndexes.set(item, index);
        });
      },
      Scalar(key, node, ancestors) {
        if (key === "key" || typeof node.value !== "string" || !node.range) return;
        const path: string[] = [];
        for (const [index, parent] of ancestors.entries()) {
          if (isPair(parent)) {
            if (!(parent.key instanceof Scalar)) return;
            const property = parent.key.value;
            if (typeof property !== "string" && typeof property !== "number") return;
            path.push(String(property));
          } else if (isSeq(parent)) {
            const item = ancestors[index + 1] ?? node;
            const position = sequenceIndexes.get(item);
            if (position === undefined) return;
            path.push(String(position));
          }
        }
        const quoted = node.type === Scalar.QUOTE_SINGLE || node.type === Scalar.QUOTE_DOUBLE;
        const start = node.range[0] + Number(quoted);
        const raw = yaml.slice(start, node.range[1] - Number(quoted));
        const decoded = [...wikiLinks(node.value)];
        const literal = [...wikiLinks(raw)];
        if (decoded.length !== literal.length) return;
        for (const [index, match] of literal.entries()) {
          const rawLink = raw.slice(match.start, match.end);
          const parsedLink = node.value.slice(decoded[index].start, decoded[index].end);
          if ((node.type === Scalar.QUOTE_SINGLE ? rawLink.replace(/''/gu, "'") : rawLink) !== parsedLink) continue;
          const id = JSON.stringify([path.join("."), parsedLink]);
          const entries = candidates.get(id) ?? [];
          const offset = yamlStart + start + match.start;
          entries.push({ start: offset, end: offset + match.end - match.start,
            syntax: "yaml", quote: node.type === Scalar.QUOTE_SINGLE ? "'" : node.type === Scalar.QUOTE_DOUBLE ? '"' : undefined });
          candidates.set(id, entries);
        }
      },
    });
    for (const reference of references) {
      const id = JSON.stringify([reference.frontmatterKey, reference.original]);
      reference.edit = candidates.get(id)?.shift();
    }
  }

  if (!body.includes("[")) return references;
  // MetadataCache includes links inside %% comments, so parse the original body.
  const { blocked, located } = !wikiOnly && (forceMarkdownTree || needsMarkdownTree.test(body))
    ? collectMarkdownLinks(body, editable, bodyOffset, forceMarkdownTree)
    : { blocked: [], located: [] };

  const isBlocked = spanFilter(blocked.sort((a, b) => a.start - b.start));
  for (const { start, end, embed, target, alias } of wikiLinks(body, isBlocked)) {
    const reference = makeReference(embed ? "embed" : "link",
      body.slice(target.start, target.end), body.slice(start, end), alias && body.slice(alias.start, alias.end));
    if (reference) {
      if (editable) reference.edit = { start: start + bodyOffset, end: end + bodyOffset, syntax: "wiki" };
      located.push({ start, end, reference });
      if (wikiOnly && located.length >= maxReferences) break;
    }
  }

  const lineBreaks = content.matchAll(/\r\n?|\n/gu);
  let nextBreak = lineBreaks.next();
  let line = 0;
  let lineStart = 0;
  const point = (offset: number) => {
    while (!nextBreak.done && nextBreak.value.index + nextBreak.value[0].length <= offset) {
      line++;
      lineStart = nextBreak.value.index + nextBreak.value[0].length;
      nextBreak = lineBreaks.next();
    }
    return { offset, line, col: offset - lineStart };
  };
  for (const { start, end, reference } of located.sort((a, b) => a.start - b.start)) {
    references.push({ ...reference, position: { start: point(start + bodyOffset), end: point(end + bodyOffset) } });
  }
  return references;
}
