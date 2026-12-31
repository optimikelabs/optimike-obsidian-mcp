import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import { extractInlineTags } from "../../dist/services/markdownTags.js";
import { configureDeniedFolders } from "../../dist/services/deniedFolders.js";
import { semanticVaultBinding } from "../../dist/services/semanticVaultBinding.js";
import {
  createVaultExclusionMatcher, isVaultPathExcluded, parseVaultExcludePatterns,
} from "../../dist/services/vaultExclusions.js";
import { parse_markdown_blocks } from "./vendor/jsbrains-markdown.mjs";
import { selectSmartEnvBlocks } from "./smart-env-selection.mjs";

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const parserRevision = "9f6d2920f963ed227a69e7660a3d2a70c83068d5";

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." &&
    !relative.startsWith(".." + path.sep));
}

async function resolveForCreation(target) {
  try {
    await lstat(target);
  } catch (error) {
    if (error.code !== "ENOENT" || target === path.dirname(target)) throw error;
    return path.join(await resolveForCreation(path.dirname(target)), path.basename(target));
  }
  return realpath(target);
}

export async function resolveRoots(vaultPath, indexPath) {
  const vault = await realpath(vaultPath);
  if (!(await lstat(vault)).isDirectory()) throw Error("Vault root must be a directory");
  const index = await resolveForCreation(path.resolve(indexPath));
  if (isInside(vault, index) || isInside(index, vault)) {
    throw Error("Vault and index directories must be disjoint");
  }
  for (const start of new Set([path.resolve(indexPath), index])) {
    for (let directory = start; ; directory = path.dirname(directory)) {
      const marker = await lstat(path.join(directory, ".obsidian")).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (marker) throw Error("Index directory must be outside any Obsidian vault");
      if (directory === path.dirname(directory)) break;
    }
  }
  return { vault, index };
}

function inode(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

function stamp(stat) {
  return [inode(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export async function inventory(vault, excludedPaths, excludedByProfile = () => false) {
  const root = await lstat(vault, { bigint: true });
  if (!root.isDirectory()) throw Error("Vault root is unavailable");
  const directories = new Map();
  const files = new Map();
  const unsafePaths = new Map();
  const excludes = new Set(excludedPaths);
  const mcpExclusions = createVaultExclusionMatcher(
    parseVaultExcludePatterns(process.env.OBSIDIAN_VAULT_EXCLUDE_PATTERNS),
  );
  // isVaultPathExcluded then answers for the closed folders too.
  configureDeniedFolders(process.env.OBSIDIAN_DENIED_FOLDERS, vault);
  // Filter only known exclusions. A failed traversal of an included entry aborts.
  async function walk(relative) {
    const directory = path.join(vault, relative);
    const stat = await lstat(directory, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== root.dev ||
        await realpath(directory) !== directory) {
      throw Error("Vault directory changed or is on another volume");
    }
    directories.set(relative, inode(stat));
    for (const name of (await readdir(directory)).sort()) {
      const child = relative ? relative + "/" + name : name;
      if (name.startsWith(".") || excludes.has(child) || excludedByProfile(child, true) ||
          isVaultPathExcluded(child, mcpExclusions)) continue;
      const entry = await lstat(path.join(vault, child), { bigint: true });
      if ((entry.isSymbolicLink() || entry.isDirectory()) && isVaultPathExcluded(child + "/", mcpExclusions)) continue;
      if (entry.isSymbolicLink()) throw Error("Symbolic links require an explicit path exclusion");
      if (entry.isDirectory()) await walk(child);
      else if (/\.md$/iu.test(name) && !excludedByProfile(child)) {
        if (!entry.isFile() || entry.dev !== root.dev) throw Error("Unsafe Markdown source");
        // Match the strict Smart Env v3 reader's note-path constraints.
        const valid = !/[:\\\x00-\x1f]/u.test(child) &&
          child.split("/").every(segment => segment && segment !== "." && segment !== "..");
        (valid ? files : unsafePaths).set(child, stamp(entry));
      }
    }
  }
  await walk("");
  if (directories.get("") !== inode(root)) throw Error("Vault root was replaced during inventory");
  return { binding: semanticVaultBinding(vault, root), files, directories, unsafePaths };
}

export async function readSource(vault, relative, expected) {
  const filename = path.join(vault, relative);
  if (await realpath(filename) !== filename) throw sourceDrift("Markdown source path changed");
  const handle = await open(filename, "r");
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || stamp(before) !== expected) throw sourceDrift("Markdown source changed during scan");
    const bytes = await handle.readFile();
    if (stamp(await handle.stat({ bigint: true })) !== expected) {
      throw sourceDrift("Markdown source changed during read");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function sourceDrift(message) {
  return Object.assign(Error(message), { code: "SOURCE_DRIFT" });
}

export async function verifyIncludedSources(vault, binding, included, signal) {
  async function checkRoot() {
    signal.throwIfAborted();
    const root = await lstat(vault, { bigint: true });
    if (!root.isDirectory() || semanticVaultBinding(vault, root) !== binding || await realpath(vault) !== vault) {
      throw Error("Vault root or volume differs from the build");
    }
    return root.dev;
  }
  const device = await checkRoot();
  async function includedStamp(relative) {
    signal.throwIfAborted();
    const filename = path.join(vault, relative);
    const stat = await lstat(filename, { bigint: true });
    if (!stat.isFile() || stat.dev !== device || await realpath(filename) !== filename) {
      throw sourceDrift("Included Markdown path changed during verification");
    }
    return stamp(stat);
  }
  const verified = new Map();
  const drifted = new Set();
  async function observe(relative, check) {
    try {
      await check();
    } catch (error) {
      if (!["SOURCE_DRIFT", "ENOENT"].includes(error.code)) throw error;
      drifted.add(relative);
    }
  }
  for (const [relative, digest] of included) {
    await observe(relative, async () => {
      const expected = await includedStamp(relative);
      if (sha256(await readSource(vault, relative, expected)) !== digest) {
        throw sourceDrift("Included Markdown changed during build");
      }
      verified.set(relative, expected);
    });
  }
  for (const [relative, expected] of verified) {
    await observe(relative, async () => {
      if (await includedStamp(relative) !== expected) {
        throw sourceDrift("Included Markdown changed during verification");
      }
    });
  }
  await checkRoot();
  return drifted;
}

function sameEntries(left, right) {
  return left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
}

export async function verifySources(vault, excludedPaths, initial, hashes, excludedByProfile) {
  function compare(current) {
    if (current.binding !== initial.binding ||
        !sameEntries(initial.files, current.files) ||
        !sameEntries(initial.unsafePaths, current.unsafePaths) ||
        !sameEntries(initial.directories, current.directories)) {
      throw Error("Vault inventory changed during build");
    }
  }
  compare(await inventory(vault, excludedPaths, excludedByProfile));
  for (const [relative, expected] of initial.files) {
    if (sha256(await readSource(vault, relative, expected)) !== hashes.get(relative)) {
      throw Error("Markdown content changed during build");
    }
  }
  // Catch entries changed after their hash was checked in the second pass.
  compare(await inventory(vault, excludedPaths, excludedByProfile));
}

const breadcrumbs = value => value.split("/").join(" > ").replace(".md", "");
export const noteInput = (relative, text) => breadcrumbs(relative) + ":\n" + text;

// A line split into more windows (for example an embedded image, a minified block or an unformatted multi-page line)
// still refuses its note, which bounds the tokenizer calls, the encoder time and the reader rows one line can cost.
const maxLineWindows = 16;
// Windows of split lines one note may hold. Past them, the note is refused as before splitting existed, so that one
// note of many long lines cannot multiply its rows by up to 16 per line (the reader budget is still checked for the
// whole generation before it is published).
const maxNoteSplitWindows = 64;
const tooMany = Symbol("too many windows");

const isHigh = code => code >= 0xd800 && code <= 0xdbff;
const isLow = code => code >= 0xdc00 && code <= 0xdfff;
// UTF-16 index i, moved down (or up) out of a surrogate pair: always a code point boundary.
const down = (line, i) => i > 0 && i < line.length && isLow(line.charCodeAt(i)) && isHigh(line.charCodeAt(i - 1)) ? i - 1 : i;
const up = (line, i) => down(line, i) === i ? i : i + 1;
// A cut at i would detach a combining mark, a variation selector, a skin tone or a tag from its base, or split a
// zero-width-joiner sequence.
const glued = (line, i) => /^[\p{M}\u200d\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]/u.test(String.fromCodePoint(line.codePointAt(i))) ||
  line.charCodeAt(i - 1) === 0x200d;
const wordStart = (line, i) => /\s/u.test(line[i - 1]) && !/\s/u.test(line[i]);
const sentenceStart = (line, i) => {
  if (!wordStart(line, i)) return false;
  let j = i - 1;
  while (j > 0 && /\s/u.test(line[j])) j--;
  while (j > 0 && /["'”’»)\]]/u.test(line[j])) j--;
  return /[.!?…]/u.test(line[j]);
};

// Fragments of one line, in order, that rebuild it exactly (`fragments.join("") === line`) and that each fit the
// context after the breadcrumb; tooMany when the line needs more than `limit` fragments; null when a single code
// point cannot fit or a fragment would hold only blanks. Each fragment is found by doubling then bisecting on code
// point boundaries: it fits, and it is the longest that fits when the count grows with the length, which a tokenizer
// does not guarantee. Its end then moves back, when the shorter fragment still fits, to the last sentence start,
// else word start (`prefer`), in the second half of the fragment, else to a boundary that splits no grapheme; a
// sentence or word start never detaches a combining mark nor follows a zero-width joiner.
async function splitLine(line, prefix, maxTokens, tokens, limit, prefer) {
  const fits = async (start, end) => await tokens(prefix + line.slice(start, end)) <= maxTokens;
  const fragments = [];
  for (let start = 0; start < line.length;) {
    if (fragments.length === limit) return tooMany;
    let fit = up(line, start + 1);
    if (!await fits(start, fit)) return null;
    let over = line.length + 1;
    for (let size = 64; fit < line.length; size *= 2) {
      const end = Math.max(down(line, Math.min(line.length, start + size)), up(line, fit + 1));
      if (!await fits(start, end)) {
        over = end;
        break;
      }
      fit = end;
    }
    while (over <= line.length) {
      let middle = down(line, Math.floor((fit + over) / 2));
      if (middle <= fit) middle = up(line, fit + 1);
      if (middle >= over) break;
      if (await fits(start, middle)) fit = middle;
      else over = middle;
    }
    let end = fit;
    if (end < line.length) {
      const half = start + Math.ceil((fit - start) / 2);
      let cut = 0;
      for (const boundary of prefer ? [sentenceStart, wordStart] : []) {
        for (let i = fit; !cut && i > half; i--) if (boundary(line, i) && !glued(line, i)) cut = i;
      }
      for (let i = fit; !cut && i > half; i = down(line, i - 1)) if (!glued(line, i)) cut = i;
      if (cut && cut < fit && await fits(start, cut)) end = cut;
    }
    // Blanks alone would weigh in the note row like a window of words, with only the breadcrumb to say.
    if (!line.slice(start, end).trim()) return null;
    fragments.push(line.slice(start, end));
    start = end;
  }
  return fragments;
}

// Consecutive line windows of a note whose whole input exceeds the context.
// Each window input (breadcrumb + lines) fits maxTokens, so nothing is
// truncated. A single line over the context is split into consecutive windows
// of that line alone (splitLine): each names the line as its range and keeps
// its whole text, the text the reader hashes, while its input carries one
// fragment. A line whose sentence cuts need more than 16 windows is split again
// without preferring sentence or word ends. A line that cannot be split is
// reported and refuses the note. When the split lines of a note would need more
// than 64 windows, the note is refused with every line over the context
// reported, as before splitting existed, and the lines after are not split.
// A note with no line over the context gets the same windows as before splitting existed.
// Windows start at line 1, frontmatter included, like a short note's input; ranges are file lines.
export async function lineWindows(relative, raw, maxTokens, tokens) {
  const lines = raw.split("\n");
  const prefix = breadcrumbs(relative) + "\n";
  const windows = [];
  const overContext = [];
  const unsplit = [];
  let room = maxNoteSplitWindows;
  let full = false;
  const fits = async (start, end) => await tokens(prefix + lines.slice(start, end).join("\n")) <= maxTokens;
  for (let start = 0; start < lines.length;) {
    if (!lines[start].trim()) {
      start++;
      continue;
    }
    if (!await fits(start, start + 1)) {
      overContext.push(start + 1);
      const limit = Math.min(maxLineWindows, room);
      let fragments = tooMany;
      for (const prefer of room ? [true, false] : []) {
        if (fragments === tooMany) fragments = await splitLine(lines[start], prefix, maxTokens, tokens, limit, prefer);
      }
      if (!room || (fragments === tooMany && limit < maxLineWindows)) [full, room] = [true, 0];
      else if (!Array.isArray(fragments)) unsplit.push(start + 1);
      else room -= fragments.length;
      for (const fragment of Array.isArray(fragments) ? fragments : []) {
        windows.push({ key: "#{w" + (windows.length + 1) + "}", range: [start + 1, start + 1], text: lines[start],
          input: prefix + fragment });
      }
      start++;
      continue;
    }
    let end = start + 1;
    while (end < lines.length && (lines[end].trim() ? await fits(start, end + 1) : true)) end++;
    while (end > start + 1 && !lines[end - 1].trim()) end--;
    const text = lines.slice(start, end).join("\n");
    windows.push({ key: "#{w" + (windows.length + 1) + "}", range: [start + 1, end], text, input: prefix + text });
    start = end;
  }
  return { windows, overLength: full ? overContext : unsplit };
}
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// `resume(digest)` true: the caller takes this note's parts from the previous generation, so it is not parsed.
export async function readSourceParts(vault, relative, expected, chunking, resume = () => false) {
  const bytes = await readSource(vault, relative, expected);
  const digest = sha256(bytes);
  if (resume(digest)) return { digest, resumed: true };
  let text;
  try {
    text = decoder.decode(bytes);
  } catch (error) {
    if (error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
    return { digest, parts: null, reason: "invalid_utf8" };
  }
  // SmartSource.should_embed compares the file's byte size to min_chars.
  if (bytes.length <= chunking.minNoteChars) {
    return { digest, parts: null, reason: "note_below_min_size" };
  }
  return { digest, parts: sourceParts(relative, text, chunking.excludedHeadings, chunking.minBlockChars,
    chunking.smartEnvSelection && { embedBlocks: chunking.smartEnvSelection.embedBlocks, maxTokens: chunking.blockMaxTokens }) };
}

function tagsFrom(text) {
  const frontmatter = /^---\r?\n([\s\S]*?)^---[^\S\r\n]*(?:\r?\n|$)/mu.exec(text);
  const hasFrontmatter = frontmatter?.index === 0;
  const tags = hasFrontmatter ? parseDocument(frontmatter[1]).get("tags") : undefined;
  const frontmatterTags = Array.isArray(tags?.items) ? tags.items.map(tag => tag?.value) : [tags];
  const body = hasFrontmatter ? text.slice(frontmatter[0].length) : text;
  return [...new Set([
    ...frontmatterTags.filter(tag => typeof tag === "string").map(tag => tag.trim().replace(/^#+/u, "")),
    ...extractInlineTags(body),
  ].filter(Boolean))];
}

export function sourceParts(relative, raw, excludedHeadings, minBlockChars, compatibility) {
  const ranges = Object.entries(parse_markdown_blocks(raw, { smart_env_v3: Boolean(compatibility) }).blocks);
  const lines = raw.split("\n");
  const mask = lines.map(() => false);
  for (const [, [start, end]] of ranges) {
    const heading = /^#{1,6}\s+(.+)$/u.exec(lines[start - 1].trim())?.[1].trim();
    if (excludedHeadings.includes(heading)) {
      mask.fill(true, start - 1, end ?? lines.length);
    }
  }
  const text = mask.some(Boolean) ? lines.filter((line, index) => !mask[index] && line.length).join("\n") : raw;
  const textByKey = new Map(ranges.map(([key, [start, end]]) => [key, lines.slice(start - 1, end).join("\n")]));
  const blockPrefix = key => breadcrumbs((relative + key).split("#").slice(0, -1).join(" > "));
  const compatible = compatibility && (compatibility.embedBlocks
    ? selectSmartEnvBlocks(ranges.map(([key, range]) => [key, range, textByKey.get(key), blockPrefix(key)]),
      minBlockChars, compatibility.maxTokens)
    : new Set());
  const rangeByKey = new Map(ranges);
  const descendants = new Map();
  for (const entry of ranges) {
    const [key] = entry;
    for (let split = key.indexOf("#", 1); split !== -1; split = key.indexOf("#", split + 1)) {
      const parent = key.slice(0, split);
      if (!rangeByKey.has(parent)) continue;
      if (!descendants.has(parent)) descendants.set(parent, []);
      descendants.get(parent).push(entry);
    }
  }
  const selection = new Map();
  // Adapted from jsbrains SmartBlock.should_embed at parserRevision (MIT).
  function shouldEmbed(key) {
    if (selection.has(key)) return selection.get(key);
    const [start, end] = rangeByKey.get(key);
    let embed = textByKey.get(key).length >= minBlockChars;
    if (embed) {
      let first;
      let last;
      for (const [child, [childStart, childEnd]] of descendants.get(key) ?? []) {
        if (childStart === start + 1) first = child;
        if (childEnd === end) last = child;
        if (first && last) break;
      }
      if (first && last && shouldEmbed(first) && shouldEmbed(last)) embed = false;
    }
    selection.set(key, embed);
    return embed;
  }
  const blocks = [];
  for (const [key, range] of ranges) {
    if (/^#+---frontmatter---/u.test(key) || mask.slice(range[0] - 1, range[1]).some(Boolean)) continue;
    const text = textByKey.get(key);
    if (!text.trim() || !(compatible ? compatible.has(key) : shouldEmbed(key))) continue;
    const prefix = blockPrefix(key);
    blocks.push({ key, range, text, input: prefix + "\n" + text });
  }
  return { tags: tagsFrom(text), note: { text: raw, input: noteInput(relative, text) }, blocks };
}
