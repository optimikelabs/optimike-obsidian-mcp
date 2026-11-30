import { diffWordsWithSpace } from "diff";
import { JSON_SCHEMA, load } from "js-yaml";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import type { readCompletedSyncPass } from "../upstreamSyncEvidence.js";
import type { OperationDurability, UpstreamDurabilitySummary } from "./contract.js";
import type { DurabilityImage, ObsidianNoteReplaceJournal } from "./obsidianNoteReplaceJournal.js";

type Pull = NonNullable<Awaited<ReturnType<typeof readCompletedSyncPass>>>;
type Observation = { sha256?: string; content?: string };
type Effect = "present" | "reverted" | "degraded" | "ambiguous";
const RECENT_WINDOW_SECONDS = 24 * 60 * 60;
const DIFF_OPTIONS = { timeout: 8, maxEditLength: 128 };
const word = /[\p{L}\p{N}_]/u;

function markdown(content: string, managed: Set<string>) {
  const envelope = frontmatterEnvelope(content);
  if ((envelope?.yaml.length ?? 0) > 4096) throw new Error("Frontmatter exceeds the observation budget.");
  const parsed = load(envelope?.yaml ?? "", { schema: JSON_SCHEMA }) ?? {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid frontmatter.");
  const properties = new Map(Object.entries(parsed)
    .filter(([key]) => !managed.has(key.normalize("NFC").trim().toLowerCase())));
  const body = envelope ? content.slice(envelope.end + 3).replace(/^\r?\n/u, "") : content.replace(/^\uFEFF/u, "");
  return { body: body.replace(/\r\n/gu, "\n"), properties };
}

function occurrences(body: string, fragment: string) {
  let count = 0;
  if (!fragment) return count;
  for (let at = body.indexOf(fragment); at !== -1; at = body.indexOf(fragment, at + fragment.length)) {
    const left = body[at - 1] ?? "";
    const right = body[at + fragment.length] ?? "";
    if ((!word.test(fragment[0]!) || !word.test(left)) &&
        (!word.test(fragment.at(-1)!) || !word.test(right))) count++;
  }
  return count;
}

function bodyEffect(before: string, written: string, current: string, creation: boolean): Effect | undefined {
  if (before === written) return;
  if (written === current) return "present";
  if (creation) {
    // A created note has no before image. Surviving distinct lines are
    // positive evidence. Edits to the rest of the note leave that evidence intact.
    const lines = [...new Set(written.split("\n").map(line => line.trim()).filter(Boolean))];
    const currentLines = new Set(current.split("\n").map(line => line.trim()));
    const survivors = lines.filter(line => currentLines.has(line)).length;
    return survivors > 0 && survivors >= Math.ceil(lines.length / 2) ? "present" : "ambiguous";
  }
  if (before === current) return "reverted";
  const edits = diffWordsWithSpace(before, written, DIFF_OPTIONS);
  if (!edits || edits.length > 64) throw new Error("The diff exceeds the observation budget.");
  const effects: Effect[] = [];
  for (let i = 0; i < edits.length; i++) {
    if (!edits[i]!.added && !edits[i]!.removed) continue;
    const left = edits[i - 1]?.value.trim().slice(-48).trim();
    let old = "", added = "";
    for (; i < edits.length && (edits[i]!.added || edits[i]!.removed); i++) {
      if (edits[i]!.removed) old += edits[i]!.value;
      else added += edits[i]!.value;
    }
    const right = edits[i]?.value.trim().slice(0, 48).trim();
    old = old.trim();
    added = added.trim();
    if (!old && !added) { effects.push("ambiguous"); continue; }
    const oldReturned = !!old && occurrences(current, old) > occurrences(written, old);
    const newCount = occurrences(current, added);
    const expectedCount = occurrences(written, added);
    const newPresent = !!added && expectedCount > occurrences(before, added) && newCount >= expectedCount;
    const restoredContext = !!((left && current.includes(left)) || (right && current.includes(right)));
    if (newPresent) {
      effects.push(oldReturned || newCount > expectedCount ? "degraded" : "present");
    } else if (oldReturned || (!old && expectedCount > 0 && newCount <= occurrences(before, added) && restoredContext)) {
      effects.push("reverted");
    } else {
      effects.push(added ? "ambiguous" : "present");
    }
  }
  return combine(effects);
}

function combine(effects: Effect[]): Effect {
  if (effects.includes("degraded") || (effects.includes("reverted") && effects.includes("present"))) return "degraded";
  if (effects.includes("ambiguous") || !effects.length) return "ambiguous";
  return effects.includes("reverted") ? "reverted" : "present";
}

function evaluate(image: DurabilityImage, hash: string | undefined, content: string): Effect {
  if (hash === image.afterHash) return "present";
  if (hash === image.beforeHash) return "reverted";
  const managed = new Set((JSON.parse(image.managedKeys) as string[]).map(key => key.normalize("NFC").trim().toLowerCase()));
  const before = markdown(image.before ?? "", managed);
  const written = markdown(image.written, managed);
  const current = markdown(content, managed);
  const effects: Effect[] = [];
  for (const key of new Set([...before.properties.keys(), ...written.properties.keys()])) {
    const old = before.properties.get(key);
    const added = written.properties.get(key);
    if (isDeepStrictEqual(old, added)) continue;
    const observed = current.properties.get(key);
    effects.push(isDeepStrictEqual(observed, added) ? "present"
      : image.before !== null && isDeepStrictEqual(observed, old) ? "reverted" : "ambiguous");
  }
  const body = bodyEffect(before.body, written.body, current.body, image.before === null);
  if (body) effects.push(body);
  return combine(effects);
}

export class UpstreamWriteDurability {
  private scanning?: Promise<void>;
  private closed = false;

  constructor(
    private readonly journal: ObsidianNoteReplaceJournal,
    private readonly binding: string,
    private readonly readPass: () => Promise<Pull | undefined>,
    private readonly observe: (path: string) => Promise<Observation>,
    private readonly now = Date.now,
  ) {}

  close() { this.closed = true; }

  summary(): UpstreamDurabilitySummary {
    return {
      recentEvictions: this.journal.countRecentUpstreamEvictions(this.binding,
        new Date(this.now() - RECENT_WINDOW_SECONDS * 1000).toISOString()),
      windowSeconds: RECENT_WINDOW_SECONDS,
    };
  }

  scan(): Promise<void> {
    return this.scanning ??= this.runScan().finally(() => { this.scanning = undefined; });
  }

  private async runScan() {
    const pass = await this.readPass();
    if (!pass || this.closed) return;
    for (const image of this.journal.upstreamDurabilityQueue(this.binding, pass)) {
      await yieldEventLoop();
      if (this.closed) return;
      let result: Effect | undefined;
      try {
        const current = await this.observe(image.path);
        if (this.closed) return;
        result = current.content === undefined ? "ambiguous" : await this.evaluateLineage(image, current);
      } catch {
        // An inaccessible or racing read must not erase the last observation.
      }
      const after = await this.readPass();
      if (this.closed || after?.startedAt !== pass.startedAt || after?.completedAt !== pass.completedAt) return;
      const status: OperationDurability = result === "present" ? "present_after_sync_pass"
        : result === "degraded" ? "degraded_after_sync_pass"
        : result === "reverted" ? "evicted_upstream" : "unknown";
      this.journal.recordUpstreamDurability(image.operationId, pass.completedAt, status, result !== undefined);
    }
  }

  private async evaluateLineage(image: DurabilityImage, current: Observation): Promise<Effect> {
    let result = evaluate(image, current.sha256, current.content!);
    if (result === "present" || result === "degraded") return result;
    const later = this.journal.laterFilesystemImages(this.binding, image);
    if (later.length > 8) throw new Error("The lineage exceeds the observation budget.");
    for (const successor of later) {
      await yieldEventLoop();
      if (this.closed) return "ambiguous";
      if (successor.before === null || evaluate(image, successor.beforeHash, successor.before) !== "present") continue;
      // A later sealed write observed this effect before changing it.
      image = successor;
      result = evaluate(image, current.sha256, current.content!);
      if (result === "present" || result === "degraded") return result;
      // The later write proves the original effect survived until that write.
      result = "ambiguous";
    }
    return result;
  }
}
