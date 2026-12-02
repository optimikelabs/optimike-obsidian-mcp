import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { shadowTools, type ShadowRecord } from "./contract.js";

const buckets = () => ({
  unsampled: 0, exact: 0, engine: 0, temporal: 0, unknownRevision: 0, headlessRefused: 0, otherInconclusive: 0,
});
type Buckets = ReturnType<typeof buckets>;
type Bucket = keyof Buckets;
const keys = Object.keys(buckets()) as Bucket[];

export function sampleBucket(record: ShadowRecord): Bucket {
  if (record.reason === "headless-refusal") return "headlessRefused";
  if (record.reason === "temporal") return "temporal";
  if (record.reason === "unknown-revision") return "unknownRevision";
  if (record.comparable === false || record.categories.includes("error") ||
      record.categories.includes("refusal")) return "otherInconclusive";
  if (record.categories.length === 1 && record.categories[0] === "agreement") return "exact";
  return record.sameRevision ? "engine" : "unknownRevision";
}

// Each coordinator owns one small cumulative file. Atomic replacement lets
// concurrent servers and restarts share a campaign without a read/modify/write race.
export class CampaignCounts {
  private readonly name = "campaign-" + randomUUID() + ".json";
  private readonly tools = new Map<string, Buckets>();

  add(tool: string, bucket: Bucket, count = 1) {
    const row = this.tools.get(tool) ?? buckets();
    row[bucket] += count;
    this.tools.set(tool, row);
  }

  async save(directory: string) {
    const temporary = path.join(directory, ".shadow-" + randomUUID());
    await writeFile(temporary, JSON.stringify(Object.fromEntries(this.tools)), { flag: "wx", mode: 0o600 });
    try { await rename(temporary, path.join(directory, this.name)); }
    catch (error) { await unlink(temporary); throw error; }
  }
}

function summarize(row: Buckets) {
  const { exact, engine, temporal, unknownRevision, headlessRefused } = row;
  const comparable = exact + engine;
  const inconclusive = temporal + unknownRevision + row.otherInconclusive;
  const sampled = comparable + headlessRefused + inconclusive;
  return { eligible: sampled + row.unsampled, sampled, comparable, exact, headlessRefused, inconclusive,
    temporal, engine, unknownRevision, agreementRateAmongComparable: comparable ? exact / comparable : null };
}

export function campaignReport(snapshots: Record<string, Buckets>[]) {
  if (!snapshots.length) return null; // Legacy journals did not observe admission.
  const totals = buckets();
  const tools = Object.fromEntries([...shadowTools].map(tool => {
    const row = buckets();
    for (const snapshot of snapshots) {
      if (!Object.hasOwn(snapshot, tool)) continue;
      for (const key of keys) {
        const value = snapshot[tool][key];
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid shadow campaign counts.");
        row[key] += value;
        totals[key] += value;
      }
    }
    return [tool, summarize(row)];
  }));
  return { totals: summarize(totals), tools };
}
