import path from "node:path/posix";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import { textSha256 } from "./undoStore.js";

/**
 * Compares two versions of a note that may differ only by how links to one note are spelled: the difference Obsidian
 * makes when it repairs links after a rename. Aliases, anchors and every other byte must be equal.
 */
const LINK = /(\[\[)([^[\]|#\n]*)((?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\])|(\]\()(<[^>\n]*>|[^()\s#]*)((?:#[^()\s]*)?(?:\s"[^"\n]*")?\))/gu;

function split(text: string): { rest: string[]; targets: string[] } {
  const rest: string[] = [], targets: string[] = [];
  let at = 0;
  for (const match of text.matchAll(LINK)) {
    rest.push(text.slice(at, match.index) + (match[1] ?? match[4]));
    targets.push(match[2] ?? match[5]);
    rest.push(match[3] ?? match[6]);
    at = match.index + match[0].length;
  }
  rest.push(text.slice(at));
  return { rest, targets };
}

/** SHA-256 of the text with every link target left out: a rename leaves it unchanged, an edit does not. */
export const maskedLinksSha256 = (text: string): string => textSha256(split(text).rest.join("\0"));

/** How many links to files of the vault the text holds, whether they lead somewhere or not. */
export const countLinks = (text: string): number => split(text).targets.filter((target) => target && !/^<?[a-z][a-z0-9+.-]*:/iu.test(target)).length;

/** Both texts are the same note, written in since: every line of words it had is still there, links apart. One line may come from a model. */
export function stillSays(kept: string, now: string): boolean {
  const lines = (text: string) => split(text).rest.join("\0").split(/\r?\n/u).map((line) => line.trim());
  const words = lines(kept).filter((line) => /[\p{L}\p{N}]/u.test(line)), there = lines(now);
  return words.length > 0 && words.every((line) => there.some((other) => other.startsWith(line)));
}

/** The header. One that is never closed is ordinary text, for Obsidian too. */
const headerOf = (text: string) => { try { return frontmatterEnvelope(text); } catch { return undefined; } };
/** The links of the header, as they are written. */
export const headerLinks = (text: string): string[] => { const header = headerOf(text); return header ? split(text.slice(0, header.end)).targets : []; };
/** The link targets of the text, as they are written. */
export const linkTargets = (text: string): string[] => split(text).targets;

/**
 * The same text with some link targets written otherwise, every other byte kept. `paths` gives the new path of each target,
 * without the extension. `undefined` when a header could no longer be read: a quote in the new name, inside quotes.
 */
export function respellLinks(text: string, paths: ReadonlyMap<string, string>): string | undefined {
  const header = headerOf(text);
  if (header && split(text.slice(0, header.end)).targets.some((target) => /['"]/u.test(paths.get(target) ?? ""))) return undefined;
  const { rest, targets } = split(text);
  return rest.reduce((all, part, index) => {
    if (index % 2 === 0 && index / 2 < targets.length) {
      const target = targets[index / 2], path = paths.get(target), markdown = part.endsWith("](");
      if (path === undefined) return all + part + target;
      const named = markdown || /\.md\\?$/iu.test(target) ? `${path}.md` : path;
      return all + part + (!markdown ? named + (target.endsWith("\\") ? "\\" : "") : target.startsWith("<") ? `<${named}>` : encodeURI(named).replace(/[()#?]/gu, (sign) => `%${sign.charCodeAt(0).toString(16)}`));
    }
    return all + part;
  }, "");
}

/** `index`: which link of the text it is. */
type LinkPair = { index: number; kept: string; now: string };
/** The links spelled differently in the two texts, or `undefined` when anything else differs. */
export function linkSpellingPairs(kept: string, now: string): LinkPair[] | undefined {
  const a = split(kept), b = split(now);
  if (a.rest.length !== b.rest.length || a.rest.some((part, index) => part !== b.rest[index])) return undefined;
  return a.targets.flatMap((target, index) => target === b.targets[index] ? [] : [{ index, kept: target, now: b.targets[index] }]);
}

/** Every link of the lines both texts have, for a note someone wrote in since: a line counts while it is there, maybe longer. `index`: in `now`. */
export function lineLinkPairs(kept: string, now: string): LinkPair[] {
  const lines = (text: string) => text.split(/\r?\n/u).map(split), there = lines(now);
  let from = 0;
  return lines(kept).flatMap(({ rest, targets }) => {
    const same = (whole: boolean) => there.findIndex((line, at) => at >= from && rest.every((part, index) => part === line.rest[index] || (!whole && index === rest.length - 1 && line.rest[index]?.startsWith(part))) && (!whole || line.rest.length === rest.length));
    const at = targets.length ? [same(true), same(false)].find((found) => found >= 0) : undefined;
    if (at === undefined) return [];
    from = at + 1;
    const first = there.slice(0, at).reduce((count, line) => count + line.targets.length, 0);
    return targets.map((target, index) => ({ index: first + index, kept: target, now: there[at].targets[index] }));
  });
}

/** The same text, with these links written otherwise. */
export function withLinks(text: string, links: readonly Pick<LinkPair, "index" | "now">[]): string {
  const { rest, targets } = split(text);
  for (const { index, now } of links) targets[index] = now;
  return rest.map((part, index) => index % 2 === 0 ? part + (targets[index / 2] ?? "") : part).join("");
}

/** The link path as Obsidian resolves it: no brackets, no URL encoding, no table escape, accents composed. */
export function linkPath(target: string): string {
  const inner = target.replace(/^<|>$/gu, "").replace(/\\$/u, "").trim().normalize("NFC");
  try { return decodeURIComponent(inner).normalize("NFC"); } catch { return inner; }
}

/** True when the target spells the full or relative path of the note: no other note can be meant. */
export function spellsPath(target: string, note: string, source: string): boolean {
  const plain = (value: string) => value.normalize("NFC").toLowerCase().replace(/\.md$/u, "");
  const wanted = plain(note), written = plain(linkPath(target));
  if (!written) return false;
  // A bare name is only a full path for a note at the root, where another folder may hold the same name.
  if (!written.includes("/")) return false;
  return written.replace(/^\/+/u, "") === wanted || path.join(path.dirname(plain(source)), written) === wanted;
}

const bare = (note: string) => `/${note.normalize("NFC").toLowerCase().replace(/\.md$/u, "")}`;
/** True when the path of the note ends like the link: alone to do so, it is the note the link leads to. */
export const endsLike = (target: string, note: string) => bare(note).endsWith(bare(linkPath(target).replace(/^\/+/u, "")));
/** True when a link that leads nowhere would lead to a note at this path. */
export const asksFor = (target: string, note: string, source: string) => endsLike(target, note) || spellsPath(target, note, source);
