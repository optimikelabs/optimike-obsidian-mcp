/**
 * Exact tokens of a note, for the ledger invariant and the frontmatter checks.
 *
 * Body: every non-blank line outside the leading frontmatter, exactly (Unicode NFC), including lines
 * that look like a delimiter (`---`) or a managed date (`updated: …`): only the real frontmatter
 * delimiters and the real managed keys are excluded. Frontmatter: parsed as YAML; each scalar is keyed
 * by its full path (`workflow.qa[]=urgent`, `statut=clos`), so a value under another key or list is
 * another token, and a list written inline or as a block gives the same tokens.
 */
import { isMap, isScalar, isSeq, parseDocument, Scalar, type Node } from "yaml";

export type NoteToken = {
  /** Identity used for counting. */
  key: string;
  /** The source line, for findings. */
  raw: string;
  zone: "body" | "frontmatter";
  /** Frontmatter only: the key path, whether the value is a list item, the value and its YAML source. */
  path?: string[];
  item?: boolean;
  value?: string;
  src?: string;
  /** `key`: the key exists (its value is a list, a map or a block); `block`: one line of a multi-line block value. */
  shape?: "key" | "block";
};

export type Frontmatter = { lines: string[]; start: number; end: number };

/** The leading frontmatter block (between the first line `---` and the next `---`), if any. */
export function frontmatterOf(text: string): Frontmatter | undefined {
  const lines = text.split("\n");
  if (lines[0]?.replace(/^﻿/u, "").replace(/\r$/u, "") !== "---") return undefined;
  const end = lines.findIndex((l, i) => i > 0 && l.replace(/\r$/u, "") === "---");
  return end > 0 ? { lines, start: 1, end } : undefined;
}

const nfc = (s: string) => s.normalize("NFC");

/** The counting key of a frontmatter value at `path`. */
export function tokenKey(item: boolean, path: readonly string[], value: string): string {
  return `${item ? "seq" : "map"}\u0001${path.join("\u0002")}=${value}`;
}

export function noteTokens(text: string, managedKeys: readonly string[] = []): NoteToken[] {
  const lines = text.split("\n").map(l => l.replace(/\r$/u, ""));
  if (lines[0]) lines[0] = lines[0].replace(/^﻿/u, "");
  const fm = frontmatterOf(text);
  const out: NoteToken[] = [];
  lines.forEach((line, index) => {
    if (fm && index <= fm.end) return;
    if (!line.trim()) return;
    out.push({ key: `body\u0001${nfc(line)}`, raw: line, zone: "body" });
  });
  if (fm) out.push(...frontmatterTokens(lines.slice(fm.start, fm.end), managedKeys));
  return out;
}

function frontmatterTokens(lines: string[], managedKeys: readonly string[]): NoteToken[] {
  const managed = new Set(managedKeys.map(k => k.trim()));
  const source = lines.join("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) { starts.push(offset); offset += line.length + 1; }
  const lineIndex = (pos: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  const lineAt = (pos: number | undefined) => (pos === undefined ? "" : lines[lineIndex(pos)] ?? "");
  const doc = parseDocument(source, { uniqueKeys: false });
  if (doc.errors.length) {
    // Not parseable: count its lines exactly, under the frontmatter.
    return lines.filter(l => l.trim() && !managed.has(l.split(":")[0].trim()))
      .map(l => ({ key: `fmline\u0001${nfc(l)}`, raw: l, zone: "frontmatter" as const }));
  }
  const out: NoteToken[] = [];
  const scalar = (n: unknown) => (n === null || n === undefined ? "" : nfc(String(n)));
  const srcOf = (node: Node | null) => (node?.range ? source.slice(node.range[0], node.range[1]) : "");
  const walk = (node: Node | null | undefined, path: string[]) => {
    if (!node) return;
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
        if (!path.length && managed.has(key)) continue;
        const value = pair.value as Node | null;
        const keyLine = lineAt((pair.key as Node | null)?.range?.[0]);
        const here = [...path, key];
        const block = isScalar(value) && (value.type === Scalar.BLOCK_LITERAL || value.type === Scalar.BLOCK_FOLDED) && value.range;
        if (block || isMap(value) || isSeq(value)) {
          // The key itself, then its content: a list or map value by path, a block value line by line.
          out.push({ key: `key\u0001${here.join("\u0002")}`, raw: keyLine, zone: "frontmatter", path: here, shape: "key" });
        }
        if (block) {
          const first = lineIndex(value.range![0]);
          const last = lineIndex(Math.max(value.range![0], value.range![1] - 1));
          for (let i = first + 1; i <= last; i++) {
            if (!lines[i]?.trim()) continue;
            out.push({ key: `blk\u0001${here.join("\u0002")}=${nfc(lines[i].trim())}`, raw: lines[i], zone: "frontmatter", path: here, shape: "block" });
          }
          continue;
        }
        if (value === null || isScalar(value)) {
          const v = value === null ? "" : scalar(value.value);
          out.push({ key: tokenKey(false, [...path, key], v), raw: keyLine, zone: "frontmatter", path: [...path, key], value: v,
            src: value === null ? "" : srcOf(value) });
        } else walk(value, [...path, key]);
      }
      return;
    }
    if (isSeq(node)) {
      for (const item of node.items as Array<Node | null>) {
        if (item === null || isScalar(item)) {
          const v = item === null ? "" : scalar(item.value);
          out.push({ key: tokenKey(true, path, v), raw: lineAt(item?.range?.[0] ?? node.range?.[0]), zone: "frontmatter",
            path, item: true, value: v, src: srcOf(item) });
        } else walk(item, [...path, "[]"]);
      }
      return;
    }
    if (isScalar(node)) out.push({ key: `root\u0001${scalar(node.value)}`, raw: lineAt(node.range?.[0]), zone: "frontmatter", value: scalar(node.value) });
  };
  walk(doc.contents as Node | null, []);
  return out;
}

export type TokenIndex = { counts: Map<string, number>; info: Map<string, NoteToken> };

/** Token counts of a note, with the first token of each key (its source line and YAML path). */
export function tokenIndex(text: string, managedKeys: readonly string[] = []): TokenIndex {
  const counts = new Map<string, number>();
  const info = new Map<string, NoteToken>();
  for (const t of noteTokens(text, managedKeys)) {
    counts.set(t.key, (counts.get(t.key) ?? 0) + 1);
    if (!info.has(t.key)) info.set(t.key, t);
  }
  return { counts, info };
}

/** Whether the leading frontmatter of `text` is not valid YAML (duplicated key, syntax error). */
export function invalidFrontmatter(text: string): boolean {
  const fm = frontmatterOf(text.replace(/^﻿/u, ""));
  if (!fm) return false;
  try {
    return parseDocument(fm.lines.slice(fm.start, fm.end).map(l => l.replace(/\r$/u, "")).join("\n"), { uniqueKeys: true }).errors.length > 0;
  } catch {
    return true;
  }
}

/**
 * The line of the key at `path` inside the frontmatter lines [start, end): its index and indentation, or
 * undefined. Keys are matched by indentation: each step looks inside the previous key's block.
 */
export function findKeyLine(lines: readonly string[], start: number, end: number, path: readonly string[]):
  { index: number; indent: number } | undefined {
  let from = start;
  let to = end;
  let minIndent = 0;
  let found: { index: number; indent: number } | undefined;
  for (const key of path) {
    if (key === "[]") return undefined;
    const pattern = new RegExp(`^(\\s*)${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*:(?:\\s|$)`, "u");
    found = undefined;
    const keyIndent = firstIndent(lines, from, to, minIndent);
    for (let i = from; i < to; i++) {
      const m = pattern.exec(lines[i]);
      if (m && m[1].length === keyIndent) {
        found = { index: i, indent: m[1].length };
        break;
      }
    }
    if (!found) return undefined;
    from = found.index + 1;
    to = blockEnd(lines, found.index, to);
    minIndent = found.indent + 1;
  }
  return found;
}

/** Indentation of the keys of a block: that of its first non-blank line at `minIndent` or deeper. */
function firstIndent(lines: readonly string[], from: number, to: number, minIndent: number): number {
  for (let i = from; i < to; i++) if (lines[i].trim() && indentOf(lines[i]) >= minIndent) return indentOf(lines[i]);
  return minIndent;
}

export function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

const isItem = (line: string) => /^\s*-(\s|$)/u.test(line);

/** End (exclusive) of the block that belongs to the key at `index`. */
export function blockEnd(lines: readonly string[], index: number, end: number): number {
  const indent = indentOf(lines[index]);
  let i = index + 1;
  while (i < end && (!lines[i].trim() || indentOf(lines[i]) > indent || (indentOf(lines[i]) === indent && isItem(lines[i])))) i++;
  return i;
}

export type FrontmatterLoss = {
  /** The source line, for findings and conflict blocks. */
  line: string;
  count: number;
  path: string[];
  item: boolean;
  value: string;
  /** The value as written in YAML. */
  src: string;
  /** Values the key had in the bytes the server's write started from (a scalar is replaced only over one of them). */
  baseValues: string[];
  shape?: "key" | "block";
};

/**
 * Put a frontmatter value the server wrote back at its YAML path, without removing anything present: a list
 * item is added to the list (inline or block), a missing key is created under its parents, and a scalar is
 * replaced only when the note still holds the value the server's write replaced. Returns undefined when
 * that cannot be done safely or the result would lose a value or not be valid YAML: a person must choose.
 */
export function restoreFrontmatter(text: string, loss: FrontmatterLoss, managedKeys: readonly string[] = []): string | undefined {
  // A key whose content came back with it is restored; a line of a block value has no safe place.
  if (loss.shape === "key") return findKeyLine(text.split("\n"), 1, frontmatterOf(text)?.end ?? 1, loss.path) ? text : undefined;
  if (loss.shape === "block") return undefined;
  if (!loss.path.length || loss.path.includes("[]") || loss.src.includes("\n") || (!loss.item && loss.count > 1)) return undefined;
  let lines = text.split("\n");
  if (!frontmatterOf(text)) lines = ["---", "---", ...lines];
  let end = frontmatterOf(lines.join("\n"))!.end;
  const before = tokenIndex(lines.join("\n"), managedKeys);
  const target = tokenKey(loss.item, loss.path, loss.value);
  const colonOf = (line: string) => line.search(/:(?:\s|$)/u);
  const restOf = (line: string) => {
    const c = colonOf(line);
    return c < 0 ? undefined : line.slice(c + 1).replace(/\s+#.*$/u, "").trim();
  };
  type At = { index: number; indent: number } | undefined;
  const insertAt = (parent: At) => {
    if (!parent) return end;
    let at = blockEnd(lines, parent.index, end);
    while (at - 1 > parent.index && !lines[at - 1].trim()) at--;
    return at;
  };
  const childIndent = (parent: At) => {
    if (!parent) return 0;
    for (let i = parent.index + 1; i < blockEnd(lines, parent.index, end); i++) {
      if (lines[i].trim() && indentOf(lines[i]) > parent.indent) return indentOf(lines[i]);
    }
    return parent.indent + 2;
  };
  const isMapBlock = (parent: At) => {
    if (!parent) return true;
    if (restOf(lines[parent.index]) !== "") return false;
    for (let i = parent.index + 1; i < blockEnd(lines, parent.index, end); i++) if (lines[i].trim() && isItem(lines[i])) return false;
    return true;
  };
  const insert = (at: number, added: string[]) => { lines.splice(at, 0, ...added); end += added.length; };
  // The parents of the value, created when missing.
  const ensure = (keys: readonly string[]): At | null => {
    let parent: At;
    let k = 0;
    for (; k < keys.length; k++) {
      const found = findKeyLine(lines, 1, end, keys.slice(0, k + 1));
      if (!found) break;
      parent = found;
    }
    if (!isMapBlock(parent)) return null;
    for (; k < keys.length; k++) {
      const at = insertAt(parent);
      const indent = childIndent(parent);
      insert(at, [`${" ".repeat(indent)}${keys[k]}:`]);
      parent = { index: at, indent };
    }
    return parent;
  };
  let replaced: string | undefined;
  if (loss.item) {
    for (let n = 0; n < loss.count; n++) {
      const found = findKeyLine(lines, 1, end, loss.path);
      if (!found) {
        const parent = ensure(loss.path.slice(0, -1));
        if (parent === null) return undefined;
        const indent = childIndent(parent);
        insert(insertAt(parent), [`${" ".repeat(indent)}${loss.path.at(-1)}:`, `${" ".repeat(indent + 2)}- ${loss.src}`]);
        continue;
      }
      const line = lines[found.index];
      const rest = restOf(line);
      if (rest === undefined) return undefined;
      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1).trim();
        lines[found.index] = `${line.slice(0, colonOf(line) + 1)} ${inner ? `[${inner}, ${loss.src}]` : `[${loss.src}]`}`;
      } else if (rest === "") {
        const blockLines = lines.slice(found.index + 1, blockEnd(lines, found.index, end));
        const first = blockLines.find(l => isItem(l));
        insert(insertAt(found), [`${" ".repeat(first ? indentOf(first) : found.indent + 2)}- ${loss.src}`]);
      } else return undefined;
    }
  } else {
    const found = findKeyLine(lines, 1, end, loss.path);
    if (found) {
      const held = [...before.info.values()].filter(t => t.zone === "frontmatter" && !t.item && t.path?.join("\u0002") === loss.path.join("\u0002"));
      if (held.length !== 1 || !loss.baseValues.includes(held[0].value!)) return undefined;
      const line = lines[found.index];
      lines[found.index] = `${line.slice(0, colonOf(line) + 1)} ${loss.src}`.trimEnd();
      replaced = held[0].key;
    } else {
      const parent = ensure(loss.path.slice(0, -1));
      if (parent === null) return undefined;
      insert(insertAt(parent), [`${" ".repeat(childIndent(parent))}${loss.path.at(-1)}: ${loss.src}`.trimEnd()]);
    }
  }
  const out = lines.join("\n");
  if (invalidFrontmatter(out)) return undefined;
  // Nothing present may be lost, and the value must now be there.
  const after = tokenIndex(out, managedKeys).counts;
  for (const [key, n] of before.counts) if (key !== replaced && (after.get(key) ?? 0) < n) return undefined;
  if ((after.get(target) ?? 0) < (before.counts.get(target) ?? 0) + (loss.item ? loss.count : 1) - (replaced === target ? 1 : 0)) return undefined;
  return out;
}
