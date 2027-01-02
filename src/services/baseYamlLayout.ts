import { isCollection, isMap, isNode, isScalar, isSeq, parseDocument, type Node, type Pair, type YAMLMap, type YAMLSeq } from "yaml";

type Edit = { start: number; end: number; text: string };

/** This pair of texts needs a whole new serialization. */
class Unsupported extends Error {}

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text: string, at: number) => {
  const end = text.indexOf("\n", at);
  return end === -1 ? text.length : end;
};
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const isBlock = (node: unknown): node is YAMLMap | YAMLSeq => isCollection(node) && !node.flow && node.items.length > 0;
const keyOf = (pair: Pair) => (isScalar(pair.key) ? String(pair.key.value) : undefined);

function startOf(node: unknown): number {
  if (!isNode(node) || !node.range) throw new Unsupported();
  return node.range[0];
}

/** Where the written value ends, without the comment or the empty lines that follow. */
function endOf(text: string, node: unknown): number {
  if (!isNode(node) || !node.range) throw new Unsupported();
  if (isBlock(node)) {
    const last = node.items.at(-1);
    return endOf(text, isMap(node) ? (last as Pair).value : last);
  }
  if (node.range[0] === node.range[1]) throw new Unsupported(); // A key without a value.
  return node.range[0] + text.slice(node.range[0], node.range[1]).trimEnd().length;
}

/** A piece of the new text, at the column it takes in the old one. */
function moved(text: string, start: number, end: number, column: number): string {
  const from = start - lineStart(text, start);
  return text.slice(start, end).split("\n")
    .map((line, index) => (index === 0 || line === "" ? line : " ".repeat(column) + line.slice(from))).join("\n");
}

function removeLines(text: string, start: number, end: number, edits: Edit[]): void {
  edits.push({ start: lineStart(text, start), end: Math.min(lineEnd(text, end) + 1, text.length), text: "" });
}

function mapEdits(before: string, after: string, left: YAMLMap, right: YAMLMap, edits: Edit[]): void {
  const old = left.items as Pair[], next = right.items as Pair[];
  const oldKeys = old.map(keyOf), nextKeys = next.map(keyOf);
  const kept = oldKeys.filter((key) => nextKeys.includes(key));
  if (!same(kept, nextKeys.slice(0, kept.length)) || kept.length === 0) throw new Unsupported();
  const column = startOf(old[0]!.key) - lineStart(before, startOf(old[0]!.key));
  for (const [index, pair] of old.entries()) {
    const target = next[nextKeys.indexOf(oldKeys[index])];
    const start = startOf(pair.key);
    if (!target) {
      if (before.slice(lineStart(before, start), start).trim() !== "") throw new Unsupported();
      removeLines(before, start, endOf(before, pair.value), edits);
    } else if (!same(pair.value, target.value)) {
      if (isBlock(pair.value) && isBlock(target.value) && nodeEdits(before, after, pair.value, target.value, edits)) continue;
      // A list or a group written again: the comment of its old last line would now describe another value.
      const last = endOf(before, pair.value), end = isBlock(pair.value) ? lineEnd(before, last) : last, value = after.slice(startOf(target.value), endOf(after, target.value));
      edits.push(isScalar(pair.value) && isScalar(target.value) && !value.includes("\n")
        ? { start: startOf(pair.value), end, text: value }
        : { start, end, text: moved(after, startOf(target.key), endOf(after, target.value), column) });
    }
  }
  const added = next.slice(kept.length);
  if (added.length === 0) return;
  const at = lineEnd(before, endOf(before, old.at(-1)!.value));
  for (const pair of added) {
    edits.push({ start: at, end: at, text: "\n" + " ".repeat(column) + moved(after, startOf(pair.key), endOf(after, pair.value), column) });
  }
}

/** Items changed in place, removed, or added at the end; views are known by their name. */
function seqEdits(before: string, after: string, left: YAMLSeq, right: YAMLSeq, edits: Edit[]): boolean {
  const old = left.items as Node[], next = right.items as Node[];
  const nameOf = (item: Node) => (isMap(item) ? item.get("name") : undefined);
  const views = [...old, ...next].every((item) => typeof nameOf(item) === "string");
  const sameLength = old.length === next.length;
  const targetOf = (item: Node, index: number) => {
    if (!views) return sameLength ? index : next.findIndex((target) => same(item, target));
    const named = next.findIndex((target) => nameOf(target) === nameOf(item));
    if (named !== -1 || !sameLength) return named;
    const there = next[index] as YAMLMap; // Renamed in place, or deleted while another view was added.
    const renamed = !old.some((view) => nameOf(view) === nameOf(there)) && there.get("type") === (item as YAMLMap).get("type");
    return renamed ? index : -1;
  };
  const targets = old.map(targetOf);
  const kept = targets.filter((target) => target !== -1);
  if (kept.length === 0 || kept.some((target, index) => target !== index)) {
    if (views) throw new Unsupported();
    return false;
  }
  const dash = (text: string, item: Node) => {
    const start = lineStart(text, startOf(item)), indent = /^( *)- +$/u.exec(text.slice(start, startOf(item)));
    if (!indent) throw new Unsupported();
    return start + indent[1]!.length;
  };
  for (const [index, item] of old.entries()) {
    const target = next[targets[index]!];
    if (!target) removeLines(before, dash(before, item), endOf(before, item), edits);
    else if (!same(item, target) && !(isBlock(item) && isBlock(target) && nodeEdits(before, after, item, target, edits))) return false;
  }
  if (next.length === kept.length) return true;
  const at = lineEnd(before, endOf(before, old.at(-1)!)), column = dash(before, old[0]!) - lineStart(before, startOf(old[0]!));
  for (const item of next.slice(kept.length)) {
    edits.push({ start: at, end: at, text: "\n" + " ".repeat(column) + moved(after, dash(after, item), endOf(after, item), column) });
  }
  return true;
}

function nodeEdits(before: string, after: string, left: YAMLMap | YAMLSeq, right: YAMLMap | YAMLSeq, edits: Edit[]): boolean {
  if (isMap(left) && isMap(right)) { mapEdits(before, after, left, right, edits); return true; }
  const local: Edit[] = [];
  if (!isSeq(left) || !isSeq(right) || !seqEdits(before, after, left, right, local)) return false;
  edits.push(...local);
  return true;
}

/**
 * `after` says what the file must mean; this gives it back in the layout of
 * `before`, where only the lines of the changed settings differ. Undefined when
 * the change is not local. The caller checks the meaning of the result.
 */
export function inLayoutOf(before: string, after: string): string | undefined {
  const left = parseDocument(before).contents, right = parseDocument(after).contents;
  if (!isBlock(left) || !isBlock(right)) return undefined;
  const edits: Edit[] = [];
  try {
    if (!nodeEdits(before, after, left, right, edits)) return undefined;
  } catch (error) {
    if (error instanceof Unsupported) return undefined;
    throw error;
  }
  let text = before;
  for (const [, edit] of [...edits.entries()].sort(([i, a], [j, b]) => b.start - a.start || j - i)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return text;
}
