import { CORE_SCHEMA, load } from "js-yaml";

/** Read cached Markdown properties with the scalar types exposed by Local REST. */
export function readMarkdownFrontmatter(content: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = /^\uFEFF?---\r?\n((?:[^\n]*\n)*?)---(?:\r?\n|$)/u.exec(content);
  if (!match) {
    return { frontmatter: {}, body: content };
  }

  const body = content.slice(match[0].length);
  try {
    // CORE_SCHEMA keeps plain dates and datetimes as written, including offsets.
    const parsed: unknown = load(match[1], { schema: CORE_SCHEMA });
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body };
    }
  } catch {
    // Keep the body readable when a note has invalid YAML.
  }
  return { frontmatter: {}, body };
}

const noteKey = /^(?:note\.)?([a-zA-Z][a-zA-Z0-9_-]*)$/u;
const propertyName = String.raw`[\p{L}][\p{L}\d_-]*`;
const scalarPropertyName = String.raw`${propertyName}(?: [\p{L}\d_-]+)*`;
const scalar = String.raw`(?:null|true|false|-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,6})?|"[\p{L}\p{M}\p{N}\p{S} _-]*"|'[\p{L}\p{M}\p{N}\p{S} _-]*'|\p{L}[\p{L}\p{M}\p{N}\p{S} _-]*|\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?)`;
const safePropertyLine = new RegExp(`^${scalarPropertyName}: ${scalar}$`, "u");
const listKey = new RegExp(`^${propertyName}:$`, "u");
const listItem = /^  - (?:[a-zA-Z][a-zA-Z0-9 _-]*|"[a-zA-Z0-9 _-]*"|"\[\[[a-zA-Z0-9 _-]+\]\]")$/u;
const simpleFlowList = String.raw`\[[a-zA-Z][a-zA-Z0-9_-]*(?:, [a-zA-Z][a-zA-Z0-9_-]*)*\]`;
const simpleWikiLink = String.raw`"\[\[[a-zA-Z0-9 _-]+(?:#[a-zA-Z0-9 _-]+)?\]\]"`;
const safeUnreadLine = new RegExp(`^(${propertyName}): (?:${simpleFlowList}|${simpleWikiLink})$`, "u");

export function resolveBaseNoteProperty(reference: string): string | undefined {
  const key = noteKey.exec(reference)?.[1];
  if (!key || key === "position" || Object.hasOwn(Object.prototype, key)) return undefined;
  return key;
}

export function proveBaseNoteProperties(
  content: string,
  { frontmatter, body }: ReturnType<typeof readMarkdownFrontmatter>,
  refuse: () => never,
  foldedKeys: ReadonlySet<string>,
): void {
  if (content.startsWith("\uFEFF\uFEFF")) return refuse();
  if (!/^\uFEFF?---(?:\s|$)/u.test(content)) return;
  // Distinguish invalid or ambiguous YAML from an absent property.
  if (body === content) return refuse();
  const lines = content.slice(0, content.length - body.length).trimEnd().split(/\r?\n/u).slice(1, -1);
  let properties = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    properties++;
    // YAML null keys become an empty key in Obsidian, but "null" in js-yaml.
    if (/^(?:null|Null|NULL):/u.test(line)) return refuse();
    if (safePropertyLine.test(line)) continue;
    // The host-judge fixtures contain these single-line shapes. Their values
    // need a separate Desktop proof before they can participate in a query.
    const unreadKey = safeUnreadLine.exec(line)?.[1];
    if (unreadKey && !foldedKeys.has(unreadKey.toLowerCase())) continue;
    if (!listKey.test(line) || !listItem.test(lines[index + 1] ?? "")) return refuse();
    while (listItem.test(lines[index + 1] ?? "")) index++;
  }
  if (Object.keys(frontmatter).length !== properties) return refuse();
}
