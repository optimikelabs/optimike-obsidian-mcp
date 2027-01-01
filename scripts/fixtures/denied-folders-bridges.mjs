// The services of the real bridges, run on a throwaway vault. A hand-written
// answer forgets fields, and a forgotten field hides a leak: here the plugins
// build their own answers, and only Obsidian's index is imitated.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { parse } from "yaml";

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
/** Loads one TypeScript module of a plugin; what it shares with the server comes from the build. */
function moduleUrl(file) {
  const source = stripTypeScriptTypes(readFileSync(new URL(`../../plugins/${file}`, import.meta.url), "utf8"), { mode: "transform" })
    .replaceAll('"../../../src/', `"${new URL("../../dist/", import.meta.url).href}`)
    .replace(/"\.\/([\w-]+)\.js"/gu, (_, name) => JSON.stringify(moduleUrl(path.posix.join(path.posix.dirname(file), `${name}.ts`))));
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}
const plugin = (file) => import(moduleUrl(file));
const { projectNoteLinks } = await plugin("obsidian-atomic-write-bridge/src/noteLinks.ts");
const { NativeNoteMoveService, nativeMoveRefusal } = await plugin("obsidian-atomic-write-bridge/src/nativeNoteMove.ts");
const { NoteDeleteService } = await plugin("obsidian-atomic-write-bridge/src/noteDelete.ts");
export const { normalizeTask, queryTasks } = await plugin("obsidian-operon-bridge/src/contract.ts");
/** `publicAtomicErrorPayload` of the bridge, whose module needs Obsidian: its table is read in the source. */
export function publicAtomicErrorPayload(code, _message, details) {
  const source = readFileSync(new URL("../../plugins/obsidian-atomic-write-bridge/src/main.ts", import.meta.url), "utf8");
  const [, reasonCode, status] = new RegExp(`\\n  ${code}: \\{\\s+code: "${code}",\\s+reasonCode: "(\\w+)",\\s+status: "(\\w+)"`, "u").exec(source) ?? [code, "request_rejected", "rejected"];
  return { ok: false, contractVersion: 1, status, retryable: false, error: { code, reasonCode, message: code, ...(details ? { details } : {}) } };
}

export function walk(vault, directory = "") {
  return readdirSync(path.join(vault, directory)).flatMap((name) => {
    if (name.startsWith(".")) return [];
    const relative = directory ? `${directory}/${name}` : name;
    return statSync(path.join(vault, relative)).isDirectory() ? walk(vault, relative) : [relative];
  });
}

/** What Obsidian's metadata cache knows. A linked folder holds the same notes twice: links lead to the first. */
export function createIndex(vault) {
  const read = (file) => readFileSync(path.join(vault, file), "utf8");
  const files = () => walk(vault).filter((file) => !file.startsWith("Raccourci/"));
  const notes = () => files().filter((file) => file.endsWith(".md"));
  const parseLinktext = (text) => { const at = text.indexOf("#"); return at < 0 ? { path: text, subpath: "" } : { path: text.slice(0, at), subpath: text.slice(at) }; };
  function resolveLink(link, source) {
    if (!link) return source;
    const wanted = (/\.\w+$/u.test(link) ? link : `${link}.md`).toLowerCase();
    return files().find((file) => file.toLowerCase() === wanted) ?? files().find((file) => file.toLowerCase().endsWith(`/${wanted}`)) ?? null;
  }
  const front = (text) => /^---\n([\s\S]*?)\n---\n/u.exec(text);
  function cacheOf(file) {
    const text = read(file), header = front(text)?.[0].length ?? 0;
    const place = (offset) => { const before = text.slice(0, offset).split("\n"); return { line: before.length - 1, col: before.at(-1).length, offset }; };
    const found = [...text.matchAll(/(!?)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu)].map((match) => ({
      embed: match[1] === "!", header: match.index < header,
      reference: { link: match[2], original: match[0], displayText: match[3] ?? match[2].replace("#", " > "), position: { start: place(match.index), end: place(match.index + match[0].length) } } }));
    const body = found.filter((item) => !item.header);
    const frontmatter = parse(front(text)?.[1] ?? "") ?? {};
    return {
      links: body.filter((item) => !item.embed).map((item) => item.reference), embeds: body.filter((item) => item.embed).map((item) => item.reference),
      frontmatterLinks: Object.entries(frontmatter).flatMap(([key, value]) => [value].flat().filter((item) => /^\[\[.+\]\]$/u.test(item))
        .map((original) => { const [link, displayText] = original.slice(2, -2).split("|"); return { key, link, original, displayText: displayText ?? link }; })),
      frontmatter, headings: [...text.matchAll(/^#+ (.+)$/gmu)].map((match) => match[1]),
      tags: [...new Set([...[frontmatter.tags ?? []].flat(), ...[...text.slice(header).matchAll(/(?:^|\s)#([\p{L}\w/-]+)/gu)].map((match) => match[1])])],
    };
  }
  /** `resolvedLinks` and `unresolvedLinks`, for the whole vault as in Obsidian. */
  function graph() {
    const resolved = {}, unresolved = {};
    for (const file of notes()) {
      resolved[file] = {}; unresolved[file] = {};
      const { links, embeds, frontmatterLinks } = cacheOf(file);
      for (const { link } of [...links, ...embeds, ...frontmatterLinks]) {
        const name = parseLinktext(link).path, target = resolveLink(name, file), table = target ? resolved[file] : unresolved[file];
        table[target ?? name] = (table[target ?? name] ?? 0) + 1;
      }
    }
    return { resolved, unresolved };
  }
  function links(file, limit) {
    const { resolved, unresolved } = graph(), cache = cacheOf(file);
    return projectNoteLinks({ sourcePath: file, cacheAvailable: true, ...cache, resolvedLinks: resolved, unresolvedLinks: unresolved, limit, parseLinktext, resolveLink,
      validateSubpath: (target, subpath) => target.endsWith(".md") && cacheOf(target).headings.includes(subpath.slice(1)) ? { status: "valid", type: "heading" } : { status: "invalid" } });
  }
  /** `getFileMetadataObject` of Local REST 5.3 to 5.6, which adds `version`. */
  function noteJson(file) {
    const { resolved, unresolved } = graph(), { frontmatter, tags } = cacheOf(file), stat = statSync(path.join(vault, file));
    return { tags, frontmatter, stat: { ctime: Math.trunc(stat.birthtimeMs), mtime: Math.trunc(stat.mtimeMs), size: stat.size }, path: file, content: read(file),
      links: Object.keys(resolved[file] ?? {}), backlinks: Object.keys(resolved).filter((source) => resolved[source][file]), unresolvedLinks: Object.keys(unresolved[file] ?? {}), version: sha(read(file)) };
  }
  return { read, cacheOf, resolveLink, links, noteJson };
}

/** `native-note-move` and `note-delete`, with their receipts. `wrote` hears every effect. */
export function createNoteServices(vault, index, binding, wrote) {
  const at = (file) => path.join(vault, file);
  let resolved = 0, elapsed = 0;
  /** The bridge certifies a move once two looks, some time apart, agree: here the time passes with each look. */
  const now = () => Date.now() + elapsed;
  async function note(file) {
    const { outgoing, backlinks, unresolved } = index.links(file, 200);
    return { path: file, sha256: sha(index.read(file)), backlinks, unresolved, references: outgoing.map((link) => ({
      kind: link.kind, targetPath: link.resolution.status === "resolved" ? link.resolution.targetPath : null, unresolvedPath: link.resolution.status === "unresolved" ? link.linkPath : null,
      subpath: link.subpath, anchor: link.subpathValidation.status === "valid" ? `valid:${link.subpathValidation.type}` : link.subpathValidation.status })) };
  }
  const absent = async (file) => !existsSync(at(file));
  const move = new NativeNoteMoveService({ binding: () => binding, enabled: () => true, preference: () => true, clock: () => ({ epoch: "fixture", resolved }), attracted: () => [], absent, note,
    missingFolders: (file) => file.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/")).filter((folder) => !existsSync(at(folder))),
    assertSettled: () => {},
    async rename({ sourcePath, destinationPath, notes }) {
      const barrier = { epoch: "fixture", resolved }, name = (file) => path.posix.basename(file, ".md");
      for (const { path: neighbour } of notes.filter((item) => item.path !== sourcePath)) {
        wrote("move-link", neighbour);
        writeFileSync(at(neighbour), index.read(neighbour).replaceAll(`[[${name(sourcePath)}`, `[[${name(destinationPath)}`), "utf8");
      }
      wrote("move", `${sourcePath} > ${destinationPath}`);
      mkdirSync(path.dirname(at(destinationPath)), { recursive: true });
      renameSync(at(sourcePath), at(destinationPath));
      resolved += 1;
      return { afterSha256: sha(index.read(destinationPath)), barrier };
    } }, now);
  const remove = new NoteDeleteService({ binding: () => binding, enabled: () => true, trashOption: () => "local", absent,
    async observe(file) {
      if (await absent(file)) throw new Error("note_not_found");
      return { sha256: sha(index.read(file)), byteLength: Buffer.byteLength(index.read(file)), backlinks: index.links(file, 200).backlinks.filter((item) => item.sourcePath !== file) };
    },
    trashCopies: async (file, hash) => existsSync(at(".trash")) ? readdirSync(at(".trash")).map((name) => `.trash/${name}`).filter((name) => sha(index.read(name)) === hash) : [],
    async trash({ path: file }) { wrote("delete", file); mkdirSync(at(".trash"), { recursive: true }); renameSync(at(file), at(`.trash/${path.posix.basename(file)}`)); } });
  const answer = async (work, refusal) => { try { return [200, await work()]; } catch (error) { return [400, refusal(error)]; } };
  return {
    "native-note-move": (step, body) => answer(() => step === "preflight" ? move.preflight(body.sourcePath, body.destinationPath)
      : step === "apply" ? move.apply(body) : (elapsed += 100, move.status(body.operationId, body.preconditionDigest)), nativeMoveRefusal),
    "note-delete": (step, body) => answer(() => step === "preflight" ? remove.preflight(body.path, body.acknowledgeBacklinks)
      : step === "apply" ? remove.apply(body) : remove.status(body.operationId, body.preconditionDigest),
    (error) => ({ ok: false, contractVersion: 1, retryable: false, error: { code: "note_delete_rejected", reasonCode: error.message, message: "The note deletion request could not be admitted or observed." } })),
  };
}
