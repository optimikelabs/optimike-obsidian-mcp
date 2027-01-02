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

/**
 * Both texts are the same note, written in since: one line of words at least is still there, links apart. A note that had
 * no such line is taken for the same.
 */
export function stillSays(kept: string, now: string): boolean {
  const lines = (text: string) => split(text).rest.join("\0").split(/\r?\n/u).map((line) => line.trim());
  const words = lines(kept).filter((line) => /[\p{L}\p{N}]/u.test(line)), there = new Set(lines(now));
  return words.length === 0 || words.some((line) => there.has(line) || [...there].some((other) => other.startsWith(line)));
}

/** The link targets of the text, as they are written. */
export const linkTargets = (text: string): string[] => split(text).targets;

/**
 * The same text with some link targets written otherwise, every other byte kept. `paths` gives the new path of each target,
 * without the extension. `undefined` when a header could no longer be read: a quote in the new name, inside quotes.
 */
export function respellLinks(text: string, paths: ReadonlyMap<string, string>): string | undefined {
  const header = frontmatterEnvelope(text);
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

export type LinkPair = { kept: string; now: string };
/** The links spelled differently in the two texts, or `undefined` when anything else differs. */
export function linkSpellingPairs(kept: string, now: string): LinkPair[] | undefined {
  const a = split(kept), b = split(now);
  if (a.rest.length !== b.rest.length || a.rest.some((part, index) => part !== b.rest[index])) return undefined;
  return a.targets.flatMap((target, index) => target === b.targets[index] ? [] : [{ kept: target, now: b.targets[index] }]);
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

const headerTargets = (text: string) => { const header = frontmatterEnvelope(text); return header ? split(text.slice(0, header.end)).targets : []; };
/** The links of the header that are a name alone, without a folder. */
export const headerNames = (text: string) => [...new Set(headerTargets(text).map(linkPath))].filter((name) => name && !name.includes("/"));

/**
 * True when a whole path in the header became a name alone that stays a name once `moves` are done: the note it leads to
 * keeps its name, no other note comes back with it, and the path is not the one Obsidian writes from `source`.
 */
export function headerNameStays(kept: string, now: string, source: string, moves: readonly { from: string; to: string }[]): boolean {
  const current = headerTargets(now).map(linkPath);
  return headerTargets(kept).some((target, index) => {
    const name = current[index], back = name && !name.includes("/") ? moves.filter((move) => endsLike(name, move.to)) : [];
    if (back.length !== 1 || !linkPath(target).includes("/")) return false;
    const [{ from, to }] = back, fromSource = path.join(path.dirname(source), linkPath(target));
    // At the root, a name alone is a whole path: Obsidian may write the whole path again.
    return from.includes("/") && endsLike(name, from) && endsLike(target, to) && bare(path.normalize(fromSource)) !== bare(path.normalize(to));
  });
}

/**
 * True when Obsidian had to write the header of the note at `source` again while a linked note was away: a link there is
 * spelled otherwise since, or spells the very path the note had left. The two texts differ only by their links.
 */
export function headerLinkFollowed(kept: string, now: string, source: string, moves: readonly { from: string; to: string }[]): boolean {
  const current = headerTargets(now);
  // A note that moved along may keep its relative links: only a full path is certain there.
  const from = moves.some(({ to }) => to === source) ? "" : source;
  return headerTargets(kept).some((target, index) => target !== current[index] || moves.some((move) => spellsPath(target, move.to, from) && !endsLike(target, move.from)));
}
