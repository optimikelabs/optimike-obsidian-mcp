import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import { normalizeDateKey, withoutManagedFields } from "./filesystemDatePolicy.js";

/**
 * The note without the date lines a plugin rewrites by itself. A property block that held nothing else counts as
 * absent, since such a plugin also adds the block. Properties that cannot be read are compared as they are.
 */
export function withoutDates(content: string, dateKeys: readonly string[]): string {
  if (dateKeys.length === 0) return content;
  try {
    const kept = withoutManagedFields(content, new Set(dateKeys.map(normalizeDateKey)));
    const envelope = frontmatterEnvelope(kept);
    if (!envelope || envelope.yaml.trim() !== "") return kept;
    return (kept.startsWith("\uFEFF") ? "\uFEFF" : "") + kept.slice(envelope.end).replace(/^---(?:\r?\n|$)/u, "");
  } catch {
    return content;
  }
}

/** Lines of each date property (its own line and its continuation lines), by normalized key. */
function dateBlocks(yaml: string, managed: ReadonlySet<string>): { key: string | undefined; text: string }[] {
  const blocks: { key: string | undefined; text: string }[] = [];
  let current: string | undefined;
  for (const line of yaml.split(/(?<=\n)/u)) {
    const key = /^([^\s:#-][^:]*?)\s*:/u.exec(line)?.[1];
    if (key !== undefined) current = managed.has(normalizeDateKey(key)) ? normalizeDateKey(key) : undefined;
    else if (/^[^\s-]/u.test(line)) current = undefined;
    const last = blocks.at(-1);
    if (last && last.key === current && key === undefined) last.text += line;
    else blocks.push({ key: current, text: line });
  }
  return blocks;
}

/** The kept text with the date lines the note has now. Unreadable or absent properties: the kept text as it is. */
export function withCurrentDates(kept: string, now: string, dateKeys: readonly string[]): string {
  if (dateKeys.length === 0) return kept;
  try {
    const target = frontmatterEnvelope(kept), source = frontmatterEnvelope(now);
    if (!target || !source) return kept;
    const managed = new Set(dateKeys.map(normalizeDateKey));
    const eol = /\r\n/u.test(kept.slice(0, target.start)) ? "\r\n" : "\n";
    const current = new Map<string, string>();
    for (const { key, text } of dateBlocks(source.yaml, managed))
      if (key !== undefined) current.set(key, text.replace(/\r?\n/gu, eol));
    let yaml = "";
    for (const { key, text } of dateBlocks(target.yaml, managed)) {
      yaml += key !== undefined && current.has(key) ? current.get(key)! : text;
      if (key !== undefined) current.delete(key);
    }
    for (const text of current.values()) yaml += text;
    return kept.slice(0, target.start) + yaml + kept.slice(target.end);
  } catch {
    return kept;
  }
}
