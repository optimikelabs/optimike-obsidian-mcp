import type { ShadowTarget } from "./target.js";
import { fingerprint } from "./fingerprint.js";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { revisionIssues, type RevisionIssue, shadowTools, type ShadowRecord } from "./contract.js";

const buckets = () => ({
  unsampled: 0, exact: 0, engine: 0, temporal: 0, unknownRevision: 0, headlessRefused: 0, otherInconclusive: 0,
});
type Buckets = ReturnType<typeof buckets>;
type Bucket = keyof Buckets;
type Snapshot = Buckets & { revisionReasons?: Partial<Record<RevisionIssue, number>>; otherReasons?: Record<string, number>; setupFailures?: number };
const otherReasonNames = new Set(["budget", "worker", "payload", "live-error", "headless-error", "cursor", "unavailable", "incomplete", "sync", "hybrid", "scope", "lostOnShutdown", "absentOnTarget", "cache-unverified", "snapshot-unverified", "target-mismatch", "target-incident", "target-unavailable"]);
const keys = Object.keys(buckets()) as Bucket[];

export function sampleBucket(record: ShadowRecord): Bucket {
  if (record.reason === "headless-refusal") return "headlessRefused";
  if (record.reason === "temporal") return "temporal";
  if (record.reason === "unknown-revision") return "unknownRevision";
  if (record.sameRevision) return "engine";
  if (record.comparable === false || record.categories.includes("error") ||
      record.categories.includes("refusal")) return "otherInconclusive";
  if (record.categories.length === 1 && record.categories[0] === "agreement") return "exact";
  return "unknownRevision";
}

// Each coordinator owns one small cumulative file. Atomic replacement lets
// concurrent servers and restarts share a campaign without a read/modify/write race.
export class CampaignCounts {
  constructor(private readonly target?: ShadowTarget) {}

  private readonly name = "campaign-" + randomUUID();
  private readonly tools = new Map<string, Snapshot>();
  private pendingFile?: string;
  saveFailures = 0;

  async begin(directory: string) {
    const file = path.join(directory, this.name + ".pending");
    if (this.pendingFile === file) return;
    if (this.pendingFile) throw new Error("Shadow campaign location changed.");
    // Establish the publication guard before creating a reportable snapshot.
    const handle = await open(file, "wx", 0o600);
    this.pendingFile = file;
    try { await handle.writeFile(String(this.saveFailures)); }
    finally { await handle.close(); }
  }

  async failedSave() {
    this.saveFailures++;
    // Updating the existing marker can still work when the directory disallows
    // new files and renames. Its presence blocks publication even if this fails.
    if (this.pendingFile) await this.writeSaveFailures(this.pendingFile).catch(() => undefined);
  }

  private async writeSaveFailures(file: string) {
    const handle = await open(file, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe shadow campaign marker.");
      // Counts only increase, so no truncation is needed.
      await handle.writeFile(String(this.saveFailures));
    } finally { await handle.close(); }
  }

  async finish() {
    const file = this.pendingFile;
    if (!file) return;
    if (this.saveFailures) await this.writeSaveFailures(file);
    await rename(file, path.join(path.dirname(file), this.name + ".settled"));
    this.pendingFile = undefined;
  }

  add(tool: string, bucket: Bucket, count = 1) {
    const row = this.tools.get(tool) ?? buckets();
    row[bucket] += count;
    this.tools.set(tool, row);
  }

  detail(tool: string, issue: RevisionIssue | "setup", count = 1) {
    const row = this.tools.get(tool)!;
    if (issue === "setup") row.setupFailures = (row.setupFailures ?? 0) + count;
    else {
      const reasons = row.revisionReasons ??= {};
      reasons[issue] = (reasons[issue] ?? 0) + count;
    }
  }

  other(tool: string, reason: NonNullable<ShadowRecord["reason"]> | "lostOnShutdown") {
    const row = this.tools.get(tool)!;
    const reasons = row.otherReasons ??= {};
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }

  async save(directory: string) {
    const temporary = path.join(directory, ".shadow-" + randomUUID());
    const tools = Object.fromEntries(this.tools);
    const snapshot = this.target ? { target: this.target, fingerprint: fingerprint(this.target), tools } : tools;
    await writeFile(temporary, JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
    try { await rename(temporary, path.join(directory, this.name + ".json")); }
    catch (error) { await unlink(temporary); throw error; }
  }
}

function summarize(row: Snapshot) {
  const { exact, engine, temporal, unknownRevision, headlessRefused } = row;
  const comparable = exact + engine;
  const inconclusive = temporal + unknownRevision + row.otherInconclusive;
  // Admission includes every terminal bucket and every unfinished sample.
  const sampled = keys.reduce((n, key) => n + (key === "unsampled" ? 0 : row[key]), 0);
  const rate = (n: number) => sampled ? n / sampled : null;
  const otherInconclusiveReasons = { ...row.otherReasons };
  if (row.setupFailures) otherInconclusiveReasons.setup = row.setupFailures;
  const unfinished = row.otherInconclusive - Object.values(otherInconclusiveReasons).reduce((a, b) => a + b, 0);
  if (unfinished) otherInconclusiveReasons.unfinished = unfinished;
  return { eligible: sampled + row.unsampled, sampled, comparable, exact, headlessRefused, inconclusive,
    temporal, engine, unknownRevision, unknownRevisionReasons: row.revisionReasons ?? {}, setupFailures: row.setupFailures ?? 0,
    absentOnTarget: otherInconclusiveReasons.absentOnTarget ?? 0,
    stateUnreproduced: (otherInconclusiveReasons["cache-unverified"] ?? 0) + (otherInconclusiveReasons["snapshot-unverified"] ?? 0),
    otherInconclusiveReasons, headlessRefusedRate: rate(headlessRefused), engineRate: rate(engine),
    indeterminateRate: rate(inconclusive), agreementLowerBound: rate(exact),
    agreementRateAmongComparable: comparable ? exact / comparable : null };
}

export function campaignReport(snapshots: Record<string, Snapshot>[], publishable = true, saveFailures = 0) {
  if (!snapshots.length && publishable) return null; // Legacy journals did not observe admission.
  const totals: Snapshot = buckets();
  const tools = Object.fromEntries([...shadowTools].map(tool => {
    const row: Snapshot = buckets();
    for (const snapshot of snapshots) {
      if (!Object.hasOwn(snapshot, tool)) continue;
      for (const key of keys) {
        const value = snapshot[tool][key];
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid shadow campaign counts.");
        row[key] += value;
        totals[key] += value;
      }
      const entry = snapshot[tool];
      const details = entry.revisionReasons ?? { legacy: entry.unknownRevision };
      if (Object.keys(details).some(key => !revisionIssues.includes(key as RevisionIssue)) ||
          Object.values(details).reduce((sum, n) => sum + n, 0) !== entry.unknownRevision) throw new Error("Invalid revision counts.");
      for (const issue of revisionIssues) {
        const n = details[issue] ?? 0;
        if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid revision counts.");
        if (!n) continue;
        for (const target of [row, totals]) {
          const reasons = target.revisionReasons ??= {};
          reasons[issue] = (reasons[issue] ?? 0) + n;
        }
      }
      const failures = entry.setupFailures ?? 0;
      if (!Number.isSafeInteger(failures) || failures < 0 || failures > entry.otherInconclusive) throw new Error("Invalid setup counts.");
      let accounted = failures;
      for (const [reason, n] of Object.entries(entry.otherReasons ?? {})) {
        if (!otherReasonNames.has(reason) || !Number.isSafeInteger(n) || n < 0) throw new Error("Invalid inconclusive counts.");
        accounted += n;
        for (const target of [row, totals]) {
          const reasons = target.otherReasons ??= {};
          reasons[reason] = (reasons[reason] ?? 0) + n;
        }
      }
      if (accounted > entry.otherInconclusive) throw new Error("Invalid inconclusive totals.");
      row.setupFailures = (row.setupFailures ?? 0) + failures;
      totals.setupFailures = (totals.setupFailures ?? 0) + failures;
    }
    return [tool, summarize(row)];
  }));
  return { publishable, saveFailures, totals: summarize(totals), tools };
}
