import { diffArrays, diffWordsWithSpace } from "diff";
import { JSON_SCHEMA, load } from "js-yaml";
import { isDeepStrictEqual } from "node:util";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import type { DurabilityImage } from "./obsidianNoteReplaceJournal.js";

export type Effect = "present" | "reverted" | "degraded" | "ambiguous";
const LINE_BUDGET = { timeout: 10, maxEditLength: 1024 };
const WORD_BUDGET = { timeout: 8, maxEditLength: 512 };

function markdown(content: string, managed: Set<string>) {
  const envelope = frontmatterEnvelope(content);
  if ((envelope?.yaml.length ?? 0) > 8192) throw new RangeError("frontmatter_budget");
  const parsed = load(envelope?.yaml ?? "", { schema: JSON_SCHEMA }) ?? {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid frontmatter.");
  const properties = new Map(Object.entries(parsed)
    .filter(([key]) => !managed.has(key.normalize("NFC").trim().toLowerCase())));
  const body = envelope ? content.slice(envelope.end + 3).replace(/^\r?\n/u, "") : content.replace(/^\uFEFF/u, "");
  return { body: body.replace(/\r\n/gu, "\n"), properties };
}

function combine(effects: Effect[]): Effect {
  if (effects.includes("degraded") || (effects.includes("present") && effects.some(effect => effect !== "present"))) return "degraded";
  if (effects.includes("ambiguous") || !effects.length) return "ambiguous";
  return effects.includes("reverted") ? "reverted" : "present";
}

function count(text: string, fragment: string): number {
  if (!fragment) return 0;
  let hits = 0;
  const word = /[\p{L}\p{N}_]/u;
  for (let at = text.indexOf(fragment); at !== -1; at = text.indexOf(fragment, at + fragment.length)) {
    if ((!word.test(fragment[0]!) || !word.test(text[at - 1] ?? "")) &&
        (!word.test(fragment.at(-1)!) || !word.test(text[at + fragment.length] ?? ""))) hits++;
  }
  return hits;
}

function localWords(before: string, written: string, observed: string): Effect {
  if (before.length + written.length + observed.length > 64 * 1024) throw new RangeError("diff_budget");
  const edits = diffWordsWithSpace(before, written, WORD_BUDGET);
  if (!edits || edits.length > 96) throw new RangeError("diff_budget");
  const effects: Effect[] = [];
  for (let i = 0; i < edits.length; i++) {
    if (!edits[i]!.added && !edits[i]!.removed) continue;
    const left = edits[i - 1]?.value.trim().slice(-32).trim() ?? "";
    let old = "", added = "";
    for (; i < edits.length && (edits[i]!.added || edits[i]!.removed); i++) {
      if (edits[i]!.removed) old += edits[i]!.value;
      else added += edits[i]!.value;
    }
    const right = edits[i]?.value.trim().slice(0, 32).trim() ?? "";
    old = old.trim();
    added = added.trim();
    if (!old && !added) { effects.push("ambiguous"); continue; }

    const returned = count(observed, old) > count(written, old);
    if (!added) {
      effects.push(returned ? "reverted" : "present");
      continue;
    }
    const hits = count(observed, added);
    const expected = count(written, added);
    // For short or common tokens, require their unchanged neighbours within
    // the line hunk. A count anywhere else in the file is never evidence.
    const short = added.length <= 4 || expected <= count(before, added);
    const words = (value: string) => value.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
    const window = (value: string) => words(value).join(" ");
    const target = window(observed);
    const withLeft = [window(left), window(added)].filter(Boolean).join(" ");
    const withRight = [window(added), window(right)].filter(Boolean).join(" ");
    const anchored = !short || (!!left && !!right ? target.includes(window(left + " " + added + " " + right))
      : !!left ? target.includes(withLeft) : !!right && target.includes(withRight));
    if (hits > 0 && anchored && (expected > count(before, added) || short)) {
      effects.push(returned || hits > expected ? "degraded" : "present");
    } else if (returned) {
      effects.push("reverted");
    } else {
      effects.push("ambiguous");
    }
  }
  return combine(effects);
}

type Anchor = { oldAt: number; currentAt: number };

function findAnchor(source: string[], currentPositions: Map<string, number>, start: number, step: number): Anchor | undefined {
  for (let i = start, n = 0; i >= 0 && i < source.length && n < 8; i += step, n++) {
    if (!source[i]!.trim()) continue;
    const at = currentPositions.get(source[i]!);
    if (at !== undefined && at !== -1) return { oldAt: i, currentAt: at };
  }
  return undefined;
}

function paragraphEffect(before: string, written: string, observed: string): Effect | undefined {
  if (before === written) return;
  if (written === observed) return "present";
  if (before === observed) return "reverted";
  const source = before.split("\n");
  const target = written.split("\n");
  const current = observed.split("\n");
  const positions = new Map<string, number>();
  for (let i = 0; i < current.length; i++) positions.set(current[i]!, positions.has(current[i]!) ? -1 : i);
  const parts = diffArrays(source, target, LINE_BUDGET);
  if (!parts || parts.length > 96) throw new RangeError("diff_budget");
  let oldAt = 0;
  const effects: Effect[] = [];
  for (let i = 0; i < parts.length;) {
    if (!parts[i]!.added && !parts[i]!.removed) {
      oldAt += parts[i++]!.value.length;
      continue;
    }
    const oldLines: string[] = [], newLines: string[] = [];
    for (; i < parts.length && (parts[i]!.added || parts[i]!.removed); i++) {
      (parts[i]!.removed ? oldLines : newLines).push(...parts[i]!.value);
    }
    const start = oldAt;
    oldAt += oldLines.length;
    const left = findAnchor(source, positions, start - 1, -1);
    const right = findAnchor(source, positions, oldAt, 1);
    if (left && right && left.currentAt >= right.currentAt) {
      effects.push("ambiguous");
      continue;
    }
    if (!left && !right && (start > 0 || oldAt < source.length) &&
        (source.slice(0, start).some(line => line.trim()) || source.slice(oldAt).some(line => line.trim()))) {
      effects.push("ambiguous");
      continue;
    }
    const buffer = Math.max(8, oldLines.length + newLines.length + 4);
    const a = left ? left.currentAt + 1 : right && start > 0 ? Math.max(0, right.currentAt - buffer) : 0;
    const b = right ? right.currentAt : left && oldAt < source.length ? left.currentAt + buffer : current.length;
    const observedPart = current.slice(a, b).join("\n").trim();
    const old = oldLines.join("\n").trim();
    const added = newLines.join("\n").trim();
    if (!old && !added) { effects.push("ambiguous"); continue; }
    // Full lines distinguish a checkbox change from another checkbox, even
    // when the single modified token is identical in both task lines.
    const blockCount = (chunk: string) => chunk ? count("\n" + observedPart + "\n", "\n" + chunk + "\n") : 0;
    const exactNew = blockCount(added) || (observedPart === added ? 1 : 0);
    const exactOld = blockCount(old) || (observedPart === old ? 1 : 0);
    if (exactNew && added) {
      // A repeated adjacent line shares a delimiter with the first hit.
      const duplicate = !added.includes("\n") && current.slice(a, b).filter(line => line.trim() === added).length > 1;
      effects.push(exactOld && old || exactNew > 1 || duplicate ? "degraded" : "present");
    } else if (exactOld && old) {
      // Changed lines can be copied elsewhere; only the anchored slot counts.
      effects.push("reverted");
    } else if (!old) {
      effects.push(left || right ? "reverted" : "ambiguous");
    } else {
      effects.push(localWords(old, added, observedPart));
    }
  }
  return combine(effects);
}

function creationEffect(written: string, observed: string): Effect {
  const heading = /^\s*#{1,6}(?:\s|$)/u;
  const contentLines = (value: string) => value.split("\n").map(line => line.trim())
    .filter(line => line && !heading.test(line) && !/^(?:[-*_]{3,}|[-*+]\s*(?:\[ \])?|<!--.*-->)$/u.test(line));
  const expected = [...new Set(contentLines(written))];
  if (!expected.length) return "ambiguous";
  const actual = new Set(contentLines(observed));
  const survivors = expected.filter(line => actual.has(line)).length;
  if (!survivors && observed.trim()) return "reverted";
  if (survivors === expected.length) return "present";
  if (written.split("\n").some(line => heading.test(line))) return survivors ? "degraded" : "ambiguous";
  return survivors >= Math.ceil(expected.length / 2) ? "present" : survivors ? "degraded" : "ambiguous";
}

export function evaluateEffect(image: DurabilityImage, hash: string | undefined, content: string): Effect {
  if (hash === image.afterHash && image.before !== null) return "present";
  if (hash === image.beforeHash) return "reverted";
  const managed = new Set((JSON.parse(image.managedKeys) as string[]).map(key => key.normalize("NFC").trim().toLowerCase()));
  const before = markdown(image.before ?? "", managed);
  const written = markdown(image.written, managed);
  const current = markdown(content, managed);
  if (image.before === null) return creationEffect(written.body, current.body);
  const effects: Effect[] = [];
  for (const key of new Set([...before.properties.keys(), ...written.properties.keys()])) {
    const old = before.properties.get(key);
    const added = written.properties.get(key);
    if (isDeepStrictEqual(old, added)) continue;
    const observed = current.properties.get(key);
    effects.push(isDeepStrictEqual(observed, added) ? "present"
      : isDeepStrictEqual(observed, old) ? "reverted" : "ambiguous");
  }
  const body = paragraphEffect(before.body, written.body, current.body);
  if (body) effects.push(body);
  return combine(effects);
}
