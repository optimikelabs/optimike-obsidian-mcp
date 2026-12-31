import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

type Span = { start: number; end: number };

/** Below this size a piece is not cut: many small parses cost more than one. */
const PIECE = 8 * 1024;

/** A checkbox line that the parser left inside a paragraph is the rest of the line above, not a task. */
const TEXT_CHECKBOX = /\n[ \t>]*(?:[-*+]|\d+[.)])[ \t]+\[[^\r\n]\][^\n]*/gu;

/**
 * Whether a checkbox of this piece could be anything but a task. Reading the
 * lines costs far less than parsing them, and plain task lists stop here.
 * A numbered line that does not start at 1 is text when it follows a text line.
 */
function needsParser(piece: string): boolean {
  if (/[`~<]|(?:^|\n)[ >]*(?: {4}|\t)/u.test(piece)) return true;
  if (!/(?:^|\n)[ >]*\d+[.)][ \t]+\[/u.test(piece)) return false;
  // True when a number at the start of the next line opens an item, whatever it is.
  let opens = true;
  for (const line of piece.split("\n")) {
    const item = /^([ >]*)(?:[-*+]|(\d+)[.)])[ \t]+(\[)?/u.exec(line);
    if (!item) {
      opens = /^\s*$/u.test(line);
      continue;
    }
    const [, indent, number, checkbox] = item;
    const isItem = number === undefined || number === "1" || (opens && indent === "");
    if (!isItem && checkbox) return true;
    opens = isItem && indent === "";
  }
  return false;
}

/**
 * Code and HTML, as CommonMark reads them, and checkbox lines that are only
 * paragraph text (`texts`). The parser slows down much faster than the note
 * grows, so a long note is read in pieces: a heading at the start of a line
 * ends every list and quote, and only an open fence or HTML block goes past it.
 */
function markdownSpans(body: string): { spans: Span[]; texts: Span[] } {
  const spans: Span[] = [], texts: Span[] = [];
  let start = 0, size = PIECE;
  while (start < body.length) {
    const heading = body.slice(start + size).search(/\n#{1,6}[ \t]/u);
    const end = heading === -1 ? body.length : start + size + heading + 1;
    const piece = body.slice(start, end);
    if (!needsParser(piece)) {
      start = end;
      size = PIECE;
      continue;
    }
    const root = fromMarkdown(piece), last = root.children.at(-1);
    const isOpen = (last?.type === "code" || last?.type === "html") && last.position!.end.offset! >= piece.trimEnd().length;
    if (isOpen && end < body.length) {
      size = (end - start) * 2;
      continue;
    }
    const pending: Nodes[] = [root];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (node.type === "code" || node.type === "html" || node.type === "inlineCode") {
        spans.push({ start: start + node.position!.start.offset!, end: start + node.position!.end.offset! });
        continue;
      }
      if (node.type === "paragraph") {
        const from = node.position!.start.offset!;
        for (const line of piece.slice(from, node.position!.end.offset!).matchAll(TEXT_CHECKBOX)) {
          texts.push({ start: start + from + line.index + 1, end: start + from + line.index + line[0].length });
        }
      }
      if ("children" in node) for (const child of node.children) pending.push(child);
    }
    start = end;
    size = PIECE;
  }
  return { spans: spans.sort((left, right) => left.start - right.start), texts };
}

/** Markers that hide what follows, whatever Markdown makes of it: Obsidian comments, formulas, HTML comments, `<pre>`. */
const CLOSER: Record<string, string> = { "%%": "%%", $$: "$$", "<!--": "-->", "<pre": "</pre>" };

/**
 * Parts of a note body where a checkbox is only text, in order: code (fenced
 * or indented), HTML, comments, formulas and the rest of a paragraph. Where
 * Obsidian and CommonMark could differ, the part counts as hidden: a refusal costs less than a wrong tick.
 */
export function hiddenSpans(body: string): Span[] {
  const { spans, texts } = markdownSpans(body), marked: Span[] = [];
  const opener = /%%|\$\$|<!--|<pre\b/giu, lower = body.toLowerCase(), closers = new Map<string, number>();
  let next = 0;
  for (let match = opener.exec(body); match; match = opener.exec(body)) {
    while (next < spans.length && spans[next].end <= match.index) next++;
    if (next < spans.length && spans[next].start <= match.index) {
      opener.lastIndex = spans[next].end;
      continue;
    }
    const marker = match[0].toLowerCase(), after = match.index + marker.length;
    let closer = closers.get(marker) ?? 0;
    if (closer !== -1 && closer < after) closers.set(marker, closer = lower.indexOf(CLOSER[marker], after));
    // Alone at the start of a line, a marker opens a block, up to the end of the note if nothing closes it.
    const opensBlock = /^[ \t>]*$/u.test(body.slice(body.lastIndexOf("\n", match.index - 1) + 1, match.index));
    if (!opensBlock && (closer === -1 || /\n[ \t>]*\r?\n/u.test(body.slice(after, closer)))) continue;
    const end = closer === -1 ? body.length : closer + CLOSER[marker].length;
    marked.push({ start: match.index, end });
    opener.lastIndex = end;
  }
  const merged: Span[] = [];
  for (const span of [...spans, ...texts, ...marked].sort((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}
