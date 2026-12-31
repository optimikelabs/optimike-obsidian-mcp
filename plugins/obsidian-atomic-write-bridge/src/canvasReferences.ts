import type { NativeSemanticReference } from "../../../src/services/nativeNoteMoveContract.js";

const reference = (targetPath: string, subpath: string): NativeSemanticReference =>
  ({ kind: "canvas", targetPath, unresolvedPath: null, subpath, anchor: "not_requested" });

/**
 * What a Canvas says about notes: its note cards, read in the file, and the links of its text cards, which Obsidian
 * counts per note (`resolved`, cards included). `undefined` when the file is not a readable Canvas.
 */
export function canvasReferences(content: string, resolved: Readonly<Record<string, number>>):
  { cards: NativeSemanticReference[]; links: NativeSemanticReference[] } | undefined {
  let nodes: unknown;
  try { nodes = content.trim() === "" ? [] : (JSON.parse(content) as { nodes?: unknown } | null)?.nodes ?? []; } catch { return undefined; }
  if (!Array.isArray(nodes)) return undefined;
  const cards = nodes.flatMap((node: { type?: unknown; file?: unknown; subpath?: unknown } | null) =>
    node?.type === "file" && typeof node.file === "string" ? [reference(node.file, typeof node.subpath === "string" ? node.subpath : "")] : []);
  const links = Object.entries(resolved).flatMap(([target, count]) =>
    Array.from({ length: Math.max(0, count - cards.filter((card) => card.targetPath === target).length) }, () => reference(target, "")));
  return { cards, links };
}
