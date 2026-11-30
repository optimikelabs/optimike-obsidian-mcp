import { diffArrays } from "diff";
import { JSON_SCHEMA, load } from "js-yaml";
import { isDeepStrictEqual as equal } from "node:util";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import type { DurabilityImage } from "./obsidianNoteReplaceJournal.js";

export type Effect = "present" | "reverted" | "degraded" | "modified" | "ambiguous";
type Edit = { start: number; end: number; insert: string[] };
type Budget = { timeout: number; maxEditLength: number };
const LINE_BUDGET = { timeout: 15, maxEditLength: 1024 };
const WORD_BUDGET = { timeout: 10, maxEditLength: 512 };

function markdown(content: string, managed: Set<string>) {
  const envelope = frontmatterEnvelope(content);
  if ((envelope?.yaml.length ?? 0) > 8192) throw new RangeError("frontmatter_budget");
  let parsed: unknown;
  try { parsed = load(envelope?.yaml ?? "", { schema: JSON_SCHEMA }) ?? {}; }
  catch { throw new RangeError("invalid_frontmatter"); }
  if (typeof parsed !== "object" || !parsed || Array.isArray(parsed)) throw new RangeError("invalid_frontmatter");
  const properties = new Map(Object.entries(parsed)
    .filter(([key]) => !managed.has(key.normalize("NFC").trim().toLowerCase())));
  const source = envelope ? content.slice(envelope.end + 3) : content.replace(/^\uFEFF/u, "");
  const body = source.replace(/\r\n/gu, "\n").split("\n").map(line => line.replace(/[ \t]+$/u, "")
    .replace(/^(\s*)[+*](?=[ \t]+\S)/u, "$1-"));
  while (body[0] === "") body.shift();
  while (body.at(-1) === "") body.pop();
  return { body, properties };
}

function combine(effects: Effect[]): Effect {
  if (effects.includes("degraded") || (effects.includes("reverted") && effects.some(effect => effect !== "reverted"))) return "degraded";
  if (effects.includes("modified")) return "modified";
  if (effects.includes("ambiguous") || !effects.length) return "ambiguous";
  return effects.includes("reverted") ? "reverted" : "present";
}

function edits(base: string[], version: string[], budget: Budget): Edit[] {
  let prefix = 0;
  while (prefix < base.length && base[prefix] === version[prefix]) prefix++;
  if (prefix === base.length || prefix === version.length) {
    return prefix === base.length && prefix === version.length ? []
      : [{ start: prefix, end: base.length, insert: version.slice(prefix) }];
  }
  const changes = diffArrays(base, version, budget);
  if (!changes || changes.length > 192) throw new RangeError("diff_budget");
  const result: Edit[] = [];
  let position = 0;
  let pending: Edit | undefined;
  for (const change of changes) {
    if (!change.added && !change.removed) {
      pending = undefined;
      position += change.value.length;
      continue;
    }
    if (!pending) {
      pending = { start: position, end: position, insert: [] };
      result.push(pending);
    }
    if (change.added) pending.insert.push(...change.value);
    else pending.end = position += change.value.length;
  }
  return result;
}

function touches(a: Edit, b: Edit): boolean {
  if (a.start === a.end) return b.start === b.end ? a.start === b.start : b.start < a.start && a.start < b.end;
  if (b.start === b.end) return a.start < b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function apply(base: string[], start: number, end: number, changes: Edit[]): string[] {
  const result: string[] = [];
  for (const edit of changes) {
    result.push(...base.slice(start, edit.start), ...edit.insert);
    start = edit.end;
  }
  return result.concat(base.slice(start, end));
}

function occurrences(haystack: string[], needle: string[]): number {
  if (!needle.length) return 0;
  let count = 0;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    if (needle.every((value, j) => value === haystack[i + j])) count++;
  }
  return count;
}

type Region = { base: string[]; written: string[]; current: string[]; start: number; end: number };
function replay(base: string[], written: string[], current: string[], budget: Budget, classify: (region: Region) => Effect): Effect[] {
  const ours = edits(base, written, budget);
  const theirs = edits(base, current, budget);
  const all = [...ours.map(edit => ({ edit, ours: true })), ...theirs.map(edit => ({ edit, ours: false }))]
    .sort((a, b) => a.edit.start - b.edit.start || a.edit.end - b.edit.end);
  const visited = new Set<Edit>();
  const results: Effect[] = [];
  for (const item of all) {
    if (visited.has(item.edit)) continue;
    const region = [item];
    visited.add(item.edit);
    for (const member of region) {
      for (const other of all) {
        if (other.ours === member.ours || visited.has(other.edit) || !touches(member.edit, other.edit)) continue;
        region.push(other);
        visited.add(other.edit);
      }
    }
    const own = region.filter(entry => entry.ours).map(entry => entry.edit).sort((a, b) => a.start - b.start);
    if (!own.length) continue;
    const peer = region.filter(entry => !entry.ours).map(entry => entry.edit).sort((a, b) => a.start - b.start);
    const start = Math.min(...region.map(entry => entry.edit.start));
    const end = Math.max(...region.map(entry => entry.edit.end));
    results.push(classify({ base: base.slice(start, end), written: apply(base, start, end, own),
      current: apply(base, start, end, peer), start, end }));
  }
  return results;
}

function sameRegion(region: Region): Effect | undefined {
  if (equal(region.current, region.written)) return "present";
  if (equal(region.current, region.base)) return "reverted";
  const copies = occurrences(region.current, region.written);
  if (copies && (copies > 1 || occurrences(region.current, region.base))) return "degraded";
  if (copies) return "present";
  return undefined;
}

function words(value: string): string[] {
  return value.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

// A shared run of words cannot prove provenance, but it identifies overlaps
// where combining two insertions would risk duplicating a peer's rewrite.
function sharedWordPair(left: string[], right: string[]): boolean {
  const pairs = (lines: string[]) => lines.flatMap(line => {
    const tokens = words(line).filter(token => /^\p{L}/u.test(token));
    return tokens.slice(1).map((token, i) => tokens[i] + " " + token);
  });
  const peer = new Set(pairs(right));
  return pairs(left).some(pair => peer.has(pair));
}

function replayLineConflict(region: Region): Effect {
  if (region.base.length !== 1 || region.written.length !== 1 || !region.current.length) return "modified";
  const text = [region.base[0]!, region.written[0]!, region.current.join("\n")];
  if (text.reduce((sum, line) => sum + line.length, 0) > 64 * 1024) throw new RangeError("diff_budget");
  const [before, after, current] = text.map(words) as [string[], string[], string[]];
  if (equal(after, current)) return "present";
  // A word conflict is evidence of a different edit to the same span.
  return combine(replay(before, after, current, WORD_BUDGET, change => {
    const result = sameRegion(change);
    if (result === "reverted" && change.base.length && change.written.length) {
      const line = words(region.current[0]!);
      if (occurrences(line, [...change.base, ...change.written]) ||
          occurrences(line, [...change.written, ...change.base])) return "degraded";
    }
    return result ?? "modified";
  }));
}

function replayBody(before: string[], written: string[], current: string[]): Effect | undefined {
  if (equal(before, written)) return;
  if (equal(written, current)) return "present";
  if (equal(before, current)) return "reverted";
  return combine(replay(before, written, current, LINE_BUDGET, region => {
    const common = sameRegion(region);
    if (!region.base.length) {
      const added = region.written.filter(Boolean);
      const previousCopies = occurrences(before.filter(Boolean), added);
      const currentCopies = occurrences(current.filter(Boolean), added);
      if (common === "present" && currentCopies > Math.max(1, occurrences(written.filter(Boolean), added))) return "degraded";
      if (common === "reverted" && !previousCopies && currentCopies === 1) {
        if (region.start === before.length && equal(current.filter(Boolean).slice(-added.length), added)) return "present";
        // The same novel block at another position is compatible with a move.
        // A list item's slot can also carry meaning, so report it as degraded.
        return added.some(line => /^\s*[-+*]\s/u.test(line)) ? "degraded" : "present";
      }
      if (!common && region.current.filter(Boolean).length && region.current.filter(Boolean)
        .every(line => line === before[region.start - 1] || line === before[region.start])) return "reverted";
      if (!common && added.length && region.current.some(Boolean) && !sharedWordPair(added, region.current)) {
        // Independent insertions at the same gap and a full rewrite have the
        // same shape. Signal conflicting evidence without alleging eviction.
        return "degraded";
      }
    } else if (common === "reverted" && region.written.length && !occurrences(before, region.written)
      && occurrences(current, region.written) === 1) return "modified";
    return common ?? replayLineConflict(region);
  }));
}

function creationBody(written: string[], current: string[]): Effect | undefined {
  const substantive = (lines: string[]) => {
    let callout = false;
    return lines.filter(line => {
      if (!/^\s*>/u.test(line)) callout = false;
      else if (/^\s*>\s*\[![\w-]+\]/u.test(line)) callout = true;
      return !callout && line.trim() &&
        !/^\s*(?:#{1,6}(?:\s|$)|>\s*$|[-*_]{3,}\s*$|[-*+]\s*(?:\[ \])?\s*$|<!--.*-->\s*$)/u.test(line);
    });
  };
  const expected = substantive(written);
  if (!expected.length) return;
  const actual = substantive(current);
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const retained = expected.filter(line => actualSet.has(line)).length;
  if (retained === expected.length) return "present";
  if (retained > expected.length / 2 && written.every(line => !/^\s*(?:#|>)/u.test(line))) return "present";
  // With an absent base, two independent creations may share template text.
  // A substantial common prefix or suffix of a changed line instead leaves
  // the conflict unresolved. Match only lines with a bounded token index.
  const signatures = (line: string) => {
    const tokens = words(line).filter(word => /^[\p{L}\p{N}_]/u.test(word));
    return tokens.length >= 2 ? [tokens.slice(0, 2).join(" "), tokens.slice(-2).join(" ")] : [];
  };
  const peer = new Set(actual.filter(line => !expectedSet.has(line)).flatMap(signatures));
  const similar = expected.some(line => !actualSet.has(line) && signatures(line).some(signature => peer.has(signature)));
  if (similar || retained > 0) return "modified";
  return "reverted";
}

export function evaluateEffect(image: DurabilityImage, hash: string | undefined, content: string): Effect {
  if (hash === image.afterHash && image.before !== null) return "present";
  if (hash === image.beforeHash) return "reverted";
  const managed = new Set((JSON.parse(image.managedKeys) as string[]).map(key => key.normalize("NFC").trim().toLowerCase()));
  const before = markdown(image.before ?? "", managed);
  const written = markdown(image.written, managed);
  const current = markdown(content, managed);
  const effects: Effect[] = [];
  for (const key of new Set([...before.properties.keys(), ...written.properties.keys()])) {
    const old = before.properties.get(key);
    const added = written.properties.get(key);
    if (equal(old, added)) continue;
    const observed = current.properties.get(key);
    effects.push(equal(observed, added) ? "present" : equal(observed, old) ? "reverted" : "modified");
  }
  const body = image.before === null ? creationBody(written.body, current.body) : replayBody(before.body, written.body, current.body);
  // A retained boilerplate body cannot certify a creation whose properties
  // were independently edited. An absent authored key still indicates loss.
  if (body) effects.push(body);
  return combine(effects);
}
