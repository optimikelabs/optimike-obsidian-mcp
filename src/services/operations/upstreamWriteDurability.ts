import { diffWordsWithSpace } from "diff";
import { JSON_SCHEMA, load } from "js-yaml";
import { isDeepStrictEqual } from "node:util";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import type { readCompletedSyncPass } from "../upstreamSyncEvidence.js";
import type { OperationDurability, UpstreamDurabilitySummary } from "./contract.js";
import type { ObsidianNoteReplaceJournal, ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

type Pull = NonNullable<Awaited<ReturnType<typeof readCompletedSyncPass>>>;
type Observation = { sha256?: string; content?: string };
const RECENT_WINDOW_SECONDS = 24 * 60 * 60;
const DIFF_OPTIONS = { timeout: 35, maxEditLength: 512 };

function markdownBody(content: string): string {
  const envelope = frontmatterEnvelope(content);
  if (envelope) return content.slice(envelope.end + 3).replace(/^\r?\n/u, "");
  return content.replace(/^\uFEFF/u, "");
}

function hasExpectedProperties(keys: readonly string[], written: string, current: string): boolean {
  const parse = (content: string) =>
    (load(frontmatterEnvelope(content)?.yaml ?? "", { schema: JSON_SCHEMA }) ?? {}) as Record<string, unknown>;
  const expected = parse(written);
  const actual = parse(current);
  return keys.every(key => Object.hasOwn(expected, key) === Object.hasOwn(actual, key) &&
    isDeepStrictEqual(expected[key], actual[key]));
}

function containsWrittenChanges(before: string, written: string, current: string): boolean | undefined {
  if (written === current) return true;
  if (before === current) return false;
  if (before === written || before.length + written.length + current.length > 1024 * 1024) return undefined;
  const edits = diffWordsWithSpace(before, written, DIFF_OPTIONS);
  const observation = diffWordsWithSpace(written, current, DIFF_OPTIONS);
  if (!edits || !observation) return undefined;
  const required: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const [index, part] of edits.entries()) {
    const end = offset + part.value.length;
    if (part.added) required.push({ start: offset, end });
    if (part.removed) {
      // A pure deletion survives when the adjacent characters still join.
      if (!edits[index + 1]?.added) {
        if (offset === 0 || offset === written.length) return undefined;
        required.push({ start: offset - 1, end: offset + 1 });
      }
    } else {
      offset = end;
    }
  }
  offset = 0;
  for (const part of observation) {
    if (part.added) continue;
    const end = offset + part.value.length;
    if (!part.removed) {
      // Use the diff alignment, so a duplicate fragment elsewhere in the
      // note does not by itself establish survival at the changed location.
      for (let i = required.length - 1; i >= 0; i--) {
        const range = required[i]!;
        if (range.start >= offset && range.end <= end) required.splice(i, 1);
      }
    }
    offset = end;
  }
  return required.length === 0;
}

export class UpstreamWriteDurability {
  private scanning?: Promise<void>;
  private closed = false;

  constructor(
    private readonly journal: ObsidianNoteReplaceJournal,
    private readonly binding: string,
    private readonly readPass: () => Promise<Pull | undefined>,
    private readonly observe: (plan: ObsidianNoteReplacePlan) => Promise<Observation>,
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
    for (const operationId of this.journal.upstreamDurabilityQueue(this.binding, pass)) {
      if (this.closed) return;
      const plan = this.journal.get(operationId);
      if (plan) await this.check(plan, pass);
    }
  }

  async status(plan: ObsidianNoteReplacePlan): Promise<OperationDurability> {
    if (!plan.upstreamDurability || plan.bindingFingerprint !== this.binding) return "unknown";
    if (plan.upstreamDurability.status === "evicted_upstream") return "evicted_upstream";
    return this.check(plan, await this.readPass()).catch(() => "unknown");
  }

  private async check(plan: ObsidianNoteReplacePlan, pass: Pull | undefined): Promise<OperationDurability> {
    const prior = plan.upstreamDurability;
    if (this.closed || !prior || prior.status === "evicted_upstream" || !pass ||
        pass.startedAt <= plan.updatedAt || pass.completedAt <= (prior.pullCompletedAt ?? "")) {
      return prior?.status ?? "unknown";
    }
    let survived: boolean | undefined;
    try {
      const observed = await this.observe(plan);
      if (this.closed) return "unknown";
      survived = this.survives(plan, observed);
    } catch {
      // A busy path, malformed content, or a racing read is insufficient evidence.
      survived = undefined;
    }
    const after = await this.readPass();
    if (this.closed || after?.startedAt !== pass.startedAt || after?.completedAt !== pass.completedAt) return prior.status;
    const status = survived === undefined ? "unknown" : survived ? "confirmed_upstream" : "evicted_upstream";
    return this.journal.recordUpstreamDurability(plan, {
      status,
      pullCompletedAt: pass.completedAt,
      ...(status === "evicted_upstream" ? { evictedAt: new Date(this.now()).toISOString() } : {}),
    });
  }

  private survives(plan: ObsidianNoteReplacePlan, current: Observation): boolean | undefined {
    const filesystem = plan.filesystem!;
    if (current.sha256 === filesystem.stagedSha256) return true;
    // A later locally verified effect explains the current image only if
    // its before proof chains back to the image whose survival we check.
    const reachable = new Set<string | undefined>([filesystem.stagedSha256]);
    for (const later of this.journal.laterFilesystemImages(plan)) {
      if (reachable.has(later.beforeSha256)) reachable.add(later.removed ? undefined : later.afterSha256);
    }
    if (reachable.has(current.sha256)) return true;
    if (!current.sha256 || current.content === undefined) return false;
    if (current.sha256 === plan.beforeSha256) return false;
    const before = filesystem.beforeContent ?? "";
    const written = filesystem.stagedContent!;
    if (plan.projection?.kind === "obsidian.text.patch") {
      const proof = (plan.projection as { frontmatterProof?: { changedKeys: string[] } }).frontmatterProof;
      if (proof && !hasExpectedProperties(proof.changedKeys, written, current.content)) return false;
      return containsWrittenChanges(markdownBody(before), markdownBody(written), markdownBody(current.content));
    }
    if (plan.projection?.kind === "obsidian.frontmatter.patch") {
      const keys = plan.projection.proof.changedKeys as string[];
      return hasExpectedProperties(keys, written, current.content);
    }
    return containsWrittenChanges(before, written, current.content);
  }
}
