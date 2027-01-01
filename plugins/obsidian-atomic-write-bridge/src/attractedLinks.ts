import path from "node:path/posix";

const nameOf = (value: string) => value.slice(value.lastIndexOf("/") + 1);

/** The path a link asks for, as Obsidian compares it: lower case, `.md` added, `./` and `../` followed. */
function askedPath(linkPath: string, citing: string): string {
  const written = linkPath.toLowerCase(), asked = written.endsWith(".md") ? written : `${written}.md`;
  return (/^\.\.?\//u.test(asked) ? path.join(path.dirname(citing.toLowerCase()), asked) : asked).replace(/^(?:\.\.\/)*\/?/u, "");
}

/**
 * After a rename, Obsidian writes a link again when the list of notes it could lead to has changed, even if it leads to
 * another note than the one that moved (`getLinkpathDest` in 1.16: same name, path ending like the link). A link that
 * spells the whole path of its note has only that one in its list, so nothing else touches it.
 */
export function choiceChanges(linkPath: string, citing: string, target: string, moved: readonly string[]): boolean {
  const asked = askedPath(linkPath, citing);
  return target.toLowerCase() !== asked &&
    moved.map((item) => item.toLowerCase()).some((item) => nameOf(item) === nameOf(asked) && item.endsWith(asked));
}
