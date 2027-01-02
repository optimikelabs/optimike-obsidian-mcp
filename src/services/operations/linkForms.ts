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
  const words = lines(kept).filter((line) => /[\p{L}\p{N}]/u.test(line)), find = firstLine(lines(now));
  return words.length > 0 && words.every((line) => find(line, 0) !== undefined);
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
  // Without its links, a line is one text: no part of it holds a line end.
  const lines = (text: string) => text.split(/\r?\n/u).map((line) => { const { rest, targets } = split(line); return { words: rest.join("\n"), targets }; });
  let count = 0, from = 0;
  const there = lines(now).filter(({ targets }) => targets.length).map((line) => { const first = count; count += line.targets.length; return { ...line, first }; });
  const find = firstLine(there.map(({ words }) => words));
  return lines(kept).flatMap(({ words, targets }) => {
    const at = targets.length ? find(words, from) : undefined;
    if (at === undefined) return [];
    from = at + 1;
    return targets.map((target, index) => ({ index: there[at].first + index, kept: target, now: there[at].targets[index] }));
  });
}
/**
 * Finds the first line from `from` on that is this one, otherwise the first that begins like it. `from` never goes back. A long list may have
 * every line changed: the lines are sorted, and a tree holds the first one of each range, so none is looked at twice.
 */
function firstLine(lines: readonly string[]): (words: string, from: number) => number | undefined {
  const size = lines.length, order = lines.map((_, at) => at).sort((a, b) => lines[a] < lines[b] ? -1 : lines[a] > lines[b] ? 1 : a - b);
  const tree = [...new Array<number>(size).fill(Infinity), ...order], place = new Array<number>(size);
  order.forEach((at, rank) => { place[at] = rank; });
  for (let node = size - 1; node > 0; node--) tree[node] = Math.min(tree[2 * node], tree[2 * node + 1]);
  const rank = (low: number, before: (line: string) => boolean) => { let high = size; while (low < high) { const middle = (low + high) >> 1; if (before(lines[order[middle]])) low = middle + 1; else high = middle; } return low; };
  const first = (start: number, end: number) => {
    let found = Infinity;
    for (let low = start + size, high = end + size; low < high; low >>= 1, high >>= 1) {
      if (low & 1) found = Math.min(found, tree[low++]);
      if (high & 1) found = Math.min(found, tree[--high]);
    }
    return found;
  };
  let gone = 0;
  return (words, from) => {
    for (; gone < from; gone++) for (let node = place[gone] + size; node > 0; node >>= 1) tree[node] = node >= size ? Infinity : Math.min(tree[2 * node], tree[2 * node + 1]);
    const start = rank(0, (line) => line < words), same = first(start, rank(start, (line) => line === words));
    const found = same < Infinity ? same : first(start, rank(start, (line) => line.startsWith(words)));
    return found < Infinity ? found : undefined;
  };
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
