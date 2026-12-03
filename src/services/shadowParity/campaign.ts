import { revisionIssues, type RevisionIssue, shadowTools, type ShadowRecord } from "./contract.js";

const buckets = () => ({
  unsampled: 0, exact: 0, engine: 0, temporal: 0, unknownRevision: 0, headlessRefused: 0, otherInconclusive: 0,
});
type Buckets = ReturnType<typeof buckets>;
type Bucket = keyof Buckets;
export type Snapshot = Buckets & {
  delivered?: number;
  revisionReasons?: Partial<Record<RevisionIssue, number>>;
  otherReasons?: Record<string, number>;
  setupFailures?: number;
};
type OtherReason = NonNullable<ShadowRecord["reason"]> | "lostOnShutdown" | "paused" | "coordinator-error";
const otherReasonNames = new Set(["budget", "worker", "payload", "live-error", "headless-error", "cursor", "unavailable",
  "incomplete", "sync", "hybrid", "scope", "lostOnShutdown", "paused", "coordinator-error"]);
const keys = Object.keys(buckets()) as Bucket[];

export function sampleBucket(record: ShadowRecord): Exclude<Bucket, "unsampled"> {
  if (record.reason === "headless-refusal") return "headlessRefused";
  if (record.reason === "temporal") return "temporal";
  if (record.reason === "unknown-revision") return "unknownRevision";
  if (record.sameRevision) return "engine";
  if (record.comparable === false || record.categories.includes("error") ||
      record.categories.includes("refusal")) return "otherInconclusive";
  if (record.categories.length === 1 && record.categories[0] === "agreement") return "exact";
  return "unknownRevision";
}

export type CampaignManifest = { version: 1; campaignId: string; startedAt: string };
export type CoordinatorRegistration = {
  version: 1; campaignId: string; coordinatorId: string; startedAt: string;
  // Eligible calls this process served before it could register.
  unmeasuredBeforeRegistration?: number;
};
export type CoordinatorCounts = {
  version: 1;
  campaignId: string;
  coordinatorId: string;
  // Increases on every save, so equal texts mean an unchanged file.
  sequence?: number;
  closed: boolean;
  closedAt?: string;
  saveFailures: number;
  tools: Record<string, Snapshot>;
};

// One coordinator's cumulative counts. Every change is synchronous, so a
// delivered response is counted before any await, pause, shutdown or error.
// A delivery enters as an unfinished sampled observation and later moves to
// its terminal bucket or keeps an inconclusive reason.
export class CampaignCounts {
  private readonly tools = new Map<string, Snapshot>();
  private sequence = 0;
  saveFailures = 0;

  constructor(private registration?: Pick<CoordinatorRegistration, "campaignId" | "coordinatorId">) {}

  register(registration: Pick<CoordinatorRegistration, "campaignId" | "coordinatorId">) {
    this.registration = registration;
  }

  private row(tool: string) {
    let row = this.tools.get(tool);
    if (!row) this.tools.set(tool, row = { ...buckets(), delivered: 0 });
    return row;
  }

  add(tool: string, bucket: Bucket, count = 1) {
    this.row(tool)[bucket] += count;
  }

  deliver(tool: string) {
    const row = this.row(tool);
    row.delivered = (row.delivered ?? 0) + 1;
    row.otherInconclusive++;
  }

  settle(tool: string, bucket: Exclude<Bucket, "unsampled" | "otherInconclusive">) {
    const row = this.row(tool);
    row.otherInconclusive--;
    row[bucket]++;
  }

  detail(tool: string, issue: RevisionIssue | "setup", count = 1) {
    const row = this.row(tool);
    if (issue === "setup") row.setupFailures = (row.setupFailures ?? 0) + count;
    else {
      const reasons = row.revisionReasons ??= {};
      reasons[issue] = (reasons[issue] ?? 0) + count;
    }
  }

  other(tool: string, reason: OtherReason) {
    const reasons = this.row(tool).otherReasons ??= {};
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }

  snapshot(closed = false): CoordinatorCounts {
    if (!this.registration) throw new Error("Unregistered shadow coordinator.");
    return {
      version: 1, ...this.registration, sequence: ++this.sequence, closed, ...(closed && { closedAt: new Date().toISOString() }),
      saveFailures: this.saveFailures, tools: structuredClone(Object.fromEntries(this.tools)),
    };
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
  return { eligible: sampled + row.unsampled, delivered: row.delivered ?? 0, sampled, comparable, exact, headlessRefused, inconclusive,
    temporal, engine, unknownRevision, unknownRevisionReasons: row.revisionReasons ?? {}, setupFailures: row.setupFailures ?? 0,
    otherInconclusiveReasons, headlessRefusedRate: rate(headlessRefused), engineRate: rate(engine),
    indeterminateRate: rate(inconclusive), agreementLowerBound: rate(exact),
    agreementRateAmongComparable: comparable ? exact / comparable : null };
}

const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

// Validate one coordinator's tool counts and add them to the campaign rows.
// Returns the number of deliveries its sampled denominator does not cover.
function accumulate(snapshot: Record<string, Snapshot>, rows: Map<string, Snapshot>, totals: Snapshot) {
  let uncounted = 0;
  for (const [tool, entry] of Object.entries(snapshot)) {
    if (!shadowTools.has(tool) || !entry || typeof entry !== "object") throw new Error("Invalid shadow campaign counts.");
    const row = rows.get(tool)!;
    for (const key of keys) {
      if (!count(entry[key])) throw new Error("Invalid shadow campaign counts.");
      row[key] += entry[key];
      totals[key] += entry[key];
    }
    if (!count(entry.delivered)) throw new Error("Invalid shadow delivery counts.");
    const sampled = keys.reduce((n, key) => n + (key === "unsampled" ? 0 : entry[key]), 0);
    uncounted += Math.abs(entry.delivered! - sampled);
    for (const target of [row, totals]) target.delivered = (target.delivered ?? 0) + entry.delivered!;
    const details = entry.revisionReasons ?? {};
    if (Object.keys(details).some(key => !revisionIssues.includes(key as RevisionIssue)) ||
        Object.values(details).reduce((sum, n) => sum + n, 0) !== entry.unknownRevision) throw new Error("Invalid revision counts.");
    for (const issue of revisionIssues) {
      const n = details[issue] ?? 0;
      if (!count(n)) throw new Error("Invalid revision counts.");
      if (!n) continue;
      for (const target of [row, totals]) {
        const reasons = target.revisionReasons ??= {};
        reasons[issue] = (reasons[issue] ?? 0) + n;
      }
    }
    const failures = entry.setupFailures ?? 0;
    if (!count(failures) || failures > entry.otherInconclusive) throw new Error("Invalid setup counts.");
    let accounted = failures;
    for (const [reason, n] of Object.entries(entry.otherReasons ?? {})) {
      if (!otherReasonNames.has(reason) || !count(n)) throw new Error("Invalid inconclusive counts.");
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
  return uncounted;
}

// Invariant: a campaign is publishable only when its report is read at one
// instant at which every coordinator registered in the campaign had closed
// cleanly, and every eligible call any of them served was recorded and every
// response handed to a transport was counted as delivered and classified.
// A coordinator registers before it samples, so a running or killed
// coordinator leaves the report provisional. A process that served traffic
// before it could register, a response handed over after a coordinator sealed
// its counts, a failed save or an unstable read each block publication.
export function campaignReport(manifest: CampaignManifest,
  coordinators: { registration: CoordinatorRegistration; counts?: CoordinatorCounts; lateDeliveries?: number }[], stable = true) {
  const rows = new Map([...shadowTools].map(tool => [tool, buckets() as Snapshot]));
  const totals: Snapshot = buckets();
  let saveFailures = 0;
  let uncountedDeliveries = 0;
  let unregisteredCalls = 0;
  let lateDeliveries = 0;
  const registered = coordinators
    .map(({ registration, counts, lateDeliveries: late = 0 }) => {
      const unmeasured = registration.unmeasuredBeforeRegistration ?? 0;
      if (!count(unmeasured) || !count(late)) throw new Error("Invalid shadow coordinator registration.");
      unregisteredCalls += unmeasured;
      lateDeliveries += late;
      if (counts) {
        if (!count(counts.saveFailures) || typeof counts.closed !== "boolean") throw new Error("Invalid shadow coordinator counts.");
        saveFailures += counts.saveFailures;
        uncountedDeliveries += accumulate(counts.tools, rows, totals);
      }
      return { id: registration.coordinatorId, startedAt: registration.startedAt,
        closedAt: counts?.closed ? counts.closedAt ?? null : null };
    })
    .sort((a, b) => a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.id < b.id ? -1 : 1);
  const unpublishableReasons = [
    ...(registered.length ? [] : ["no-coordinators"]),
    ...(registered.some(entry => !entry.closedAt) ? ["unclosed-coordinators"] : []),
    ...(saveFailures ? ["save-failures"] : []),
    ...(uncountedDeliveries ? ["uncounted-deliveries"] : []),
    ...(unregisteredCalls ? ["unregistered-calls"] : []),
    ...(lateDeliveries ? ["late-deliveries"] : []),
    ...(stable ? [] : ["unstable-read"]),
  ];
  return {
    id: manifest.campaignId,
    startedAt: manifest.startedAt,
    coordinators: { registered, closedCleanly: registered.filter(entry => entry.closedAt).map(entry => entry.id) },
    publishable: !unpublishableReasons.length,
    unpublishableReasons,
    saveFailures,
    uncountedDeliveries,
    unregisteredCalls,
    lateDeliveries,
    totals: summarize(totals),
    tools: Object.fromEntries([...rows].map(([tool, row]) => [tool, summarize(row)])),
  };
}
