import { fingerprint } from "./fingerprint.js";
import type { ShadowTarget } from "./target.js";
import { constants } from "node:fs";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from "node:fs/promises";
import { campaignReport } from "./campaign.js";
import os from "node:os";
import path from "node:path";
import { shadowTools, type ShadowRecord } from "./contract.js";

const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const inside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." &&
    !relative.startsWith(".." + path.sep));
};

export function shadowDataPath() {
  const configured = process.env.MCP_SHADOW_STATE_DIR;
  if (configured !== undefined) {
    if (!path.isAbsolute(configured)) throw new Error("Shadow state root must be absolute.");
    return configured;
  }
  const state = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME ||
    path.join(os.homedir(), ".local", "state");
  if (!path.isAbsolute(state)) throw new Error("Shadow state root must be absolute.");
  return path.join(state, "optimike-obsidian-mcp", "shadow-parity");
}

async function resolveFuturePath(candidate: string): Promise<string> {
  try { return await realpath(candidate); }
  catch (error) {
    if (!absent(error)) throw error;
    return path.join(await resolveFuturePath(path.dirname(candidate)), path.basename(candidate));
  }
}

export async function shadowDirectory(forbidden: string[], create: boolean) {
  const location = shadowDataPath();
  const roots = await Promise.all(forbidden.map(root => realpath(root)));
  const check = (physical: string) => {
    if (roots.some(root => inside(root, physical))) {
      throw new Error("Shadow state must be outside the vault and repository.");
    }
  };
  const expected = await resolveFuturePath(location);
  check(expected);
  if (!create) return expected;
  await mkdir(location, { recursive: true, mode: 0o700 });
  const actual = await realpath(location);
  check(actual);
  if (path.relative(expected, actual) !== "") throw new Error("Shadow state location changed.");
  return actual;
}

async function regularFile(file: string) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe shadow state file.");
    return info;
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

export async function shadowPaused(directory: string) {
  return Boolean(await regularFile(path.join(directory, "paused")));
}

export async function setShadowPaused(directory: string, paused: boolean) {
  const file = path.join(directory, "paused");
  if (paused) {
    const handle = await open(file, "wx", 0o600).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    await handle?.close();
  } else if (await regularFile(file)) {
    await unlink(file).catch(error => { if (!absent(error)) throw error; });
  }
}

const active = "shadow.jsonl";
const archive = "shadow.1.jsonl";
const outcomes = new Set(["agreement", "missing", "extra", "value", "order", "refusal", "error"]);
export const maxJournalBytes = 4 * 1024 * 1024;
const collision = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "EEXIST";

async function publishExclusive(directory: string, target: string, value: string | Buffer) {
  const temporary = path.join(directory, ".shadow-" + randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(value); }
    finally { await handle.close(); }
    await link(temporary, target);
    return true;
  } catch (error) {
    if (!collision(error)) throw error;
    return false;
  } finally { await unlink(temporary); }
}

export async function shadowAuthenticator(directory: string) {
  const file = path.join(directory, "fingerprint.key");
  if (!(await regularFile(file))) await publishExclusive(directory, file, randomBytes(32));
  const key = await readFile(file);
  if (key.length !== 32) throw new Error("Invalid shadow fingerprint key.");
  return (kind: "arguments" | "path", value: string) =>
    createHmac("sha256", key).update(kind).update("\0").update(value).digest("hex");
}

async function journalLease(directory: string) {
  const lock = path.join(directory, "journal.lock");
  const lease = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  let recovered = false;
  if (!(await publishExclusive(directory, lock, lease))) {
    // Legacy locks were empty. A new lock is published with its PID already
    // present. Signal zero checks liveness without stopping the process.
    const before = await lstat(lock, { bigint: true }).catch(error => {
      if (!absent(error)) throw error;
    });
    if (!before?.isFile() || before.nlink !== 1n) return;
    const contents = await readFile(lock, "utf8").catch(error => {
      if (!absent(error)) throw error;
    });
    if (contents === undefined) return;
    let pid: unknown;
    try { pid = JSON.parse(contents)?.pid; } catch { /* legacy or malformed */ }
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return; }
    } else if (contents !== "" && Date.now() - Number(before.mtimeMs) < 60_000) return;
    const current = await lstat(lock, { bigint: true }).catch(error => {
      if (!absent(error)) throw error;
    });
    if (current?.ino !== before.ino || current.dev !== before.dev ||
        current.mtimeNs !== before.mtimeNs) return;
    try { await unlink(lock); } catch (error) { if (!absent(error)) throw error; return; }
    if (!(await publishExclusive(directory, lock, lease))) return;
    recovered = true;
  }
  return {
    recovered,
    async release() {
      if (await readFile(lock, "utf8") === lease) await unlink(lock);
    },
  };
}

const recoveriesPath = (directory: string) => path.join(directory, "lock-recoveries");
async function recoveryCount(directory: string) {
  const file = recoveriesPath(directory);
  if (!(await regularFile(file))) return 0;
  const count = Number(await readFile(file, "utf8"));
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

export async function appendShadowRecord(directory: string, record: ShadowRecord, limit = maxJournalBytes) {
  const line = JSON.stringify({
    at: record.at,
    targetFingerprint: record.targetFingerprint,
    catalogFingerprint: record.catalogFingerprint,
    tool: record.tool,
    argumentsHash: record.argumentsHash,
    paths: record.categories.includes("agreement") ? [] : record.paths.slice(0, 4),
    categories: record.categories,
    shapes: record.shapes,
    comparable: record.comparable,
    reason: record.reason,
    sameRevision: record.sameRevision,
    revisionIssue: record.revisionIssue,
    replica: {
      lastRefreshAt: record.replica.lastRefreshAt,
      upstreamSync: record.replica.upstreamSync,
      lagMsUpperBound: record.replica.lagMsUpperBound,
    },
  }) + "\n";
  if (Buffer.byteLength(line) > limit) return;
  const lease = await journalLease(directory);
  if (!lease) return;
  try {
    if (lease.recovered) {
      const count = await recoveryCount(directory);
      const recoveries = await open(recoveriesPath(directory),
        constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      try { await recoveries.writeFile(String(count + 1)); }
      finally { await recoveries.close(); }
    }
    if (await shadowPaused(directory)) return;
    const target = path.join(directory, active);
    const info = await regularFile(target);
    if (info && info.size + Buffer.byteLength(line) > limit) {
      const previous = path.join(directory, archive);
      await regularFile(previous);
      await rename(target, previous);
    }
    const handle = await open(target, constants.O_APPEND | constants.O_CREAT |
      constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { await handle.writeFile(line, "utf8"); }
    finally { await handle.close(); }
  } finally {
    await lease.release();
  }
}

async function retainedReport(directory: string, cohort: string) {
  const tools = new Map<string, { samples: number; comparable: number; agreements: number }>();
  const categories = new Map<string, number>();
  const inconclusive = new Map<string, number>();
  const reasons = new Set(["budget", "worker", "payload", "live-error", "headless-error",
    "cursor", "unavailable", "incomplete", "sync", "hybrid", "scope", "temporal", "unknown-revision", "headless-refusal", "absentOnTarget", "cache-unverified", "snapshot-unverified", "target-mismatch", "target-incident", "target-unavailable"]);
  const lag: number[] = [];
  for (const name of [archive, active]) {
    const file = path.join(directory, name);
    const info = await regularFile(file);
    if (!info || info.size > maxJournalBytes) continue;
    const lines = (await readFile(file, "utf8").catch(error => {
      if (absent(error)) return "";
      throw error;
    })).split("\n");
    for (const line of lines) {
      let record: ShadowRecord;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || (record.targetFingerprint ?? "legacy") !== cohort || !shadowTools.has(record.tool) || !Array.isArray(record.categories) ||
          !record.categories.length || !record.categories.every(category => outcomes.has(category))) continue;
      const counts = tools.get(record.tool) ?? { samples: 0, comparable: 0, agreements: 0 };
      counts.samples++;
      if (record.tool === "obsidian_list_notes" && record.comparable !== false) {
        // Old journals may contain list comparisons made across different inventories.
        inconclusive.set("scope", (inconclusive.get("scope") ?? 0) + 1);
      } else if (record.comparable !== false && (record.sameRevision || !record.categories.includes("error")) && !record.categories.includes("refusal")) {
        counts.comparable++;
        if (record.categories.includes("agreement")) counts.agreements++;
        for (const category of record.categories) {
          if (category !== "agreement") categories.set(category, (categories.get(category) ?? 0) + 1);
        }
      } else {
        const reason = record.reason && reasons.has(record.reason) ? record.reason : "unknown";
        inconclusive.set(reason, (inconclusive.get(reason) ?? 0) + 1);
      }
      const ms = record.replica?.lagMsUpperBound;
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) lag.push(ms);
      tools.set(record.tool, counts);
    }
  }
  lag.sort((a, b) => a - b);
  return {
    diagnosticScope: "retained-journal",
    tools: Object.fromEntries([...shadowTools].map(tool => {
      const counts = tools.get(tool) ?? { samples: 0, comparable: 0, agreements: 0 };
      return [tool, {
        ...counts,
        inconclusive: counts.samples - counts.comparable,
        status: counts.comparable ? "compared" : counts.samples ? "never-comparable" : "unsampled",
        agreementRateAmongComparable: counts.comparable ? counts.agreements / counts.comparable : null,
      }];
    })),
    inconclusive: Object.fromEntries(inconclusive),
    lockRecoveries: await recoveryCount(directory),
    differences: Object.fromEntries([...categories].sort((a, b) => b[1] - a[1])),
    replicaLagMs: {
      samples: lag.length,
      p50: lag[Math.ceil(lag.length * 0.5) - 1] ?? null,
      p95: lag[Math.ceil(lag.length * 0.95) - 1] ?? null,
      max: lag.at(-1) ?? null,
    },
  };
}

export async function shadowReport(directory: string) {
  type Snapshot = Parameters<typeof campaignReport>[0][number];
  const groups = new Map<string, { target?: ShadowTarget; snapshots: Snapshot[]; ids: string[] }>();
  const entries = new Set(await readdir(directory).catch(error => {
    if (absent(error)) return [];
    throw error;
  }));
  // A marker without counts can belong to any cohort: it blocks all of them.
  let orphanMarker = false;
  const saveFailures = new Map<string, number>();
  for (const name of entries) {
    const match = /^(campaign-[a-f0-9-]{36})\.(json|pending|settled)$/u.exec(name);
    if (!match) continue;
    const [, id, kind] = match;
    const file = path.join(directory, name);
    if (kind !== "json") {
      const pending = kind === "pending";
      if (!entries.has(id + ".json")) orphanMarker = true;
      const marker = await regularFile(file);
      if (!marker && pending) continue; // A close raced the directory listing.
      if (!marker || marker.size > 16) throw new Error("Invalid shadow campaign marker.");
      const text = await readFile(file, "utf8").catch(error => {
        if (pending && absent(error)) return "";
        throw error;
      });
      const n = Number(text);
      if (!/^[0-9]+$/u.test(text) || !Number.isSafeInteger(n)) {
        if (pending) continue; // An incomplete marker still blocks publication.
        throw new Error("Invalid shadow campaign save count.");
      }
      saveFailures.set(id, Math.max(n, saveFailures.get(id) ?? 0));
      continue;
    }
    const info = await regularFile(file);
    if (!info || info.size > 16 * 1024) throw new Error("Invalid shadow campaign file.");
    const data = JSON.parse(await readFile(file, "utf8"));
    const tagged = Object.hasOwn(data, "target") || Object.hasOwn(data, "fingerprint");
    if (tagged && (!data.tools || !data.target || data.fingerprint !== fingerprint(data.target))) {
      throw new Error("Invalid shadow target fingerprint.");
    }
    const key = tagged ? data.fingerprint : "legacy";
    const group = groups.get(key) ?? { target: data.target, snapshots: [] as Snapshot[], ids: [] as string[] };
    group.snapshots.push(tagged ? data.tools : data);
    group.ids.push(id);
    groups.set(key, group);
  }
  // Old retained journals can predate admission counters.
  const legacy = await retainedReport(directory, "legacy");
  if (Object.values(legacy.tools).some(row => row.samples) || !groups.size) {
    if (!groups.has("legacy")) groups.set("legacy", { snapshots: [], ids: [] });
  }
  const campaigns = await Promise.all([...groups].map(async ([key, group]) => {
    const publishable = !orphanMarker &&
      group.ids.every(id => entries.has(id + ".settled") && !entries.has(id + ".pending"));
    const failures = group.ids.reduce((sum, id) => sum + (saveFailures.get(id) ?? 0), 0);
    return {
      fingerprint: key, target: group.target ?? null, campaign: campaignReport(group.snapshots, publishable, failures),
      diagnostics: key === "legacy" ? legacy : await retainedReport(directory, key),
    };
  }));
  const single = campaigns.length === 1 ? campaigns[0] : undefined;
  return { campaigns, campaign: single?.campaign ?? null, ...(single?.diagnostics ?? {}),
    target: single?.target ?? null, fingerprint: single?.fingerprint ?? null };
}
