import { isCollection, isMap, isPair, isScalar, Lexer, parseDocument, type Pair } from "yaml";

/** Where each comment and top-level property sits in a YAML header, by the parser's own offsets. */
export type SourceComment = { start: number; end: number; text: string };
export type SourceProperty = { key: string; start: number; keyEnd: number; end: number; blockCollection: boolean };

export function yamlComments(yaml: string): SourceComment[] {
  const comments: SourceComment[] = [];
  let offset = 0;
  let previous = "";
  for (const token of new Lexer().lex(yaml)) {
    // Control tokens announce a structure and take no room in the source.
    if (token === "\x02" || token === "\x18" || token === "\x1f") { previous = token; continue; }
    if (token.startsWith("#") && previous !== "\x1f") comments.push({ start: offset, end: offset + token.length, text: token });
    offset += token.length;
    previous = token;
  }
  return comments;
}

function valueEnd(pair: Pair): number {
  let node: unknown = pair.value ?? pair.key;
  while (isCollection(node) && !node.flow && node.items.length) {
    const last: unknown = node.items.at(-1);
    node = isPair(last) ? last.value ?? last.key : last;
  }
  return (node as { range?: [number, number, number] | null }).range?.[1] ?? 0;
}

/** The whole lines of every top-level property. Undefined when the header is not a plain block mapping
 * whose keys all start a line. */
export function yamlProperties(yaml: string): SourceProperty[] | undefined {
  const document = parseDocument(yaml, { logLevel: "silent" });
  if (document.errors.length) return undefined;
  if (document.contents === null || (isScalar(document.contents) && document.contents.value === null)) return [];
  if (!isMap(document.contents) || document.contents.flow) return undefined;
  const properties: SourceProperty[] = [];
  for (const pair of document.contents.items) {
    const key = pair.key;
    if (!isScalar(key) || !key.range || (key.range[0] > 0 && yaml[key.range[0] - 1] !== "\n")) return undefined;
    const valueStop = Math.max(valueEnd(pair), key.range[1]);
    const newline = yaml[valueStop - 1] === "\n" ? valueStop - 1 : yaml.indexOf("\n", valueStop);
    properties.push({ key: key.source ?? String(key.value), start: key.range[0], keyEnd: key.range[1],
      end: newline < 0 ? yaml.length : newline + 1,
      blockCollection: isCollection(pair.value) && !pair.value.flow });
  }
  return properties.some((property, index) => index > 0 && properties[index - 1].end > property.start) ? undefined : properties;
}

const MAX_CHANGES = 20;
const MAX_TEXT = 200;
const clip = (text: string) => text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;

export type FrontmatterLoss = {
  removedComments: string[];
  reformattedProperties: Array<{ before: string; after: string }>;
  removedBlankLines?: number;
  /** Items left out of the two lists above, which hold at most 20 entries each. */
  omitted?: number;
};

export function clipComments(comments: string[]): Pick<FrontmatterLoss, "removedComments" | "omitted"> {
  const omitted = Math.max(0, comments.length - MAX_CHANGES);
  return { removedComments: comments.slice(0, MAX_CHANGES).map(clip), ...(omitted ? { omitted } : {}) };
}

/** What a header loses when Obsidian writes it again: its comments and the spelling of its properties, in words. */
export function describeFrontmatterLoss(before: string, after: string): FrontmatterLoss {
  const source = before.replace(/\r\n/gu, "\n");
  const rewritten = after.replace(/\r\n/gu, "\n");
  const comments = yamlComments(source);
  const spelling = (yaml: string, property: SourceProperty, removed: SourceComment[]) => {
    let text = "";
    let cursor = property.start;
    for (const comment of removed) {
      if (comment.start < property.start || comment.start >= property.end) continue;
      text += yaml.slice(cursor, comment.start).replace(/[ \t]+$/u, "");
      cursor = comment.end;
    }
    return (text + yaml.slice(cursor, property.end)).replace(/\n(?:[ \t]*\n)+/gu, "\n").replace(/\n$/u, "");
  };
  const old = yamlProperties(source);
  const next = yamlProperties(rewritten);
  const reformatted = old && next
    ? old.flatMap(property => {
      const twin = next.find(item => item.key === property.key);
      const was = spelling(source, property, comments);
      const becomes = twin ? spelling(rewritten, twin, []) : "";
      return was === becomes ? [] : [{ before: clip(was), after: clip(becomes) }];
    })
    : [{ before: clip(source.trimEnd()), after: clip(rewritten.trimEnd()) }];
  const blank = (yaml: string) => yaml.split("\n").slice(0, -1).filter(line => !line.trim()).length;
  const removedBlankLines = Math.max(0, blank(source) - blank(rewritten));
  const { removedComments, omitted = 0 } = clipComments(comments.map(comment => comment.text));
  const left = omitted + Math.max(0, reformatted.length - MAX_CHANGES);
  return { removedComments, reformattedProperties: reformatted.slice(0, MAX_CHANGES),
    ...(removedBlankLines ? { removedBlankLines } : {}), ...(left ? { omitted: left } : {}) };
}
