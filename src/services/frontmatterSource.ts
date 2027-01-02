import { isCollection, isMap, isPair, isScalar, Lexer, parse, parseDocument, type Pair } from "yaml";

/** Where each comment and top-level property sits in a YAML header, by the parser's own offsets. */
export type SourceComment = { start: number; end: number; text: string };
/** `name` is the key as Obsidian reads it: `007` and `7` give the same one. */
export type SourceProperty = { key: string; name: string; start: number; keyEnd: number; end: number; blockCollection: boolean };

/** The parts of a YAML text that start with one character, never those inside a value. */
function yamlTokens(yaml: string, first: "#" | "!"): SourceComment[] {
  const found: SourceComment[] = [];
  let offset = 0;
  let previous = "";
  for (const token of new Lexer().lex(yaml)) {
    // Control tokens announce a structure and take no room in the source.
    if (token === "\x02" || token === "\x18" || token === "\x1f") { previous = token; continue; }
    if (token.startsWith(first) && previous !== "\x1f") found.push({ start: offset, end: offset + token.length, text: token });
    offset += token.length;
    previous = token;
  }
  return found;
}

export const yamlComments = (yaml: string) => yamlTokens(yaml, "#");
/** Explicit tags such as `!!str`. `Urgent !vite` holds none: it is plain text. */
export const yamlTags = (yaml: string) => yamlTokens(yaml, "!");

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
    properties.push({ key: key.source ?? String(key.value), name: String(key.value ?? ""), start: key.range[0], keyEnd: key.range[1],
      end: newline < 0 ? yaml.length : newline + 1,
      blockCollection: isCollection(pair.value) && !pair.value.flow });
  }
  return properties.some((property, index) => index > 0 && properties[index - 1].end > property.start) ? undefined : properties;
}

/** True when a value or a key would no longer hold the same text: `007` read as 7, `1.50` as 1.5, a very long number
 * rounded. Quotes, spacing, list style and order are not text; `~` and an empty value both mean nothing, `True` is `true`. */
export function changesValueText(before: string, after: string): boolean {
  const text = (yaml: string): unknown => parse(yaml, { schema: "failsafe", logLevel: "silent" });
  const plain = (value: unknown) => {
    const word = String(value ?? "");
    return /^(?:~|null|Null|NULL)?$/u.test(word) ? "" : /^(?:true|True|TRUE|false|False|FALSE)$/u.test(word) ? word.toLowerCase() : word;
  };
  const same = (left: unknown, right: unknown): boolean => {
    if (typeof (left ?? "") !== "object" || typeof (right ?? "") !== "object") return plain(left) === plain(right);
    const entries = Object.entries(left as object);
    return Array.isArray(left) === Array.isArray(right) && entries.length === Object.keys(right as object).length &&
      entries.every(([key, value]) => Object.hasOwn(right as object, key) && same(value, (right as Record<string, unknown>)[key]));
  };
  try { return !same(text(before) ?? {}, text(after) ?? {}); } catch { return true; }
}

const MAX_CHANGES = 20;
const MAX_TEXT = 200;
const clip = (text: string) => text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;

export type FrontmatterLoss = {
  removedComments: string[];
  reformattedProperties: Array<{ before: string; after: string }>;
  removedBlankLines?: number;
  /** Properties that come up before others: Obsidian puts keys that are whole numbers first. */
  movedProperties?: string[];
  /** Items left out of the lists above, which hold at most 20 entries each. */
  omitted?: number;
};

export function clipComments(comments: string[]): Pick<FrontmatterLoss, "removedComments" | "omitted"> {
  const omitted = Math.max(0, comments.length - MAX_CHANGES);
  return { removedComments: comments.slice(0, MAX_CHANGES).map(clip), ...(omitted ? { omitted } : {}) };
}

/** What a header loses when Obsidian writes it again: its comments, the spelling and the order of its properties, in
 * words. Never empty when the text changes. */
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
  const whole = { before: clip(source.trimEnd()), after: clip(rewritten.trimEnd()) };
  const twins = new Map(next?.map((property, index) => [property.name, { property, index }]));
  const reformatted = old && next
    ? old.flatMap(property => {
      const twin = twins.get(property.name)?.property;
      const was = spelling(source, property, comments);
      const becomes = twin ? spelling(rewritten, twin, []) : "";
      return was === becomes ? [] : [{ before: clip(was), after: clip(becomes) }];
    })
    : [whole];
  const moved: string[] = [];
  if (old && next) {
    let last = -1;
    for (const { key, name } of old) {
      const index = twins.get(name)?.index ?? last;
      if (index < last) moved.push(clip(key));
      else last = index;
    }
    // Text that belongs to no property and is no comment, such as a final "...", goes too.
    let rest = "";
    let cursor = 0;
    for (const { start, end } of [...old, ...comments].sort((left, right) => left.start - right.start)) {
      rest += source.slice(cursor, Math.max(cursor, start));
      cursor = Math.max(cursor, end);
    }
    rest += source.slice(cursor);
    reformatted.push(...rest.split("\n").map(line => line.trim()).filter(Boolean).map(line => ({ before: clip(line), after: "" })));
  }
  const blank = (yaml: string) => yaml.split("\n").slice(0, -1).filter(line => !line.trim()).length;
  const removedBlankLines = Math.max(0, blank(source) - blank(rewritten));
  const { removedComments, omitted = 0 } = clipComments(comments.map(comment => comment.text));
  if (source !== rewritten && !comments.length && !reformatted.length && !removedBlankLines && !moved.length) reformatted.push(whole);
  const left = omitted + Math.max(0, reformatted.length - MAX_CHANGES) + Math.max(0, moved.length - MAX_CHANGES);
  return { removedComments, reformattedProperties: reformatted.slice(0, MAX_CHANGES),
    ...(removedBlankLines ? { removedBlankLines } : {}), ...(moved.length ? { movedProperties: moved.slice(0, MAX_CHANGES) } : {}), ...(left ? { omitted: left } : {}) };
}
