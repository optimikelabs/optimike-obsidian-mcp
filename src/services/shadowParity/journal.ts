import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from "node:fs/promises";
import { campaignReport, type CampaignManifest, type CoordinatorCounts, type CoordinatorRegistration } from "./campaign.js";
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

function resolveFuturePathSync(candidate: string): string {
  try { return realpathSync(candidate); }
  catch (error) {
    if (!absent(error)) throw error;
    return path.join(resolveFuturePathSync(path.dirname(candidate)), path.basename(candidate));
  }
}

// The same checks as shadowDirectory, for a coordinator that must register
// before it can serve sampled traffic.
function shadowDirectorySync(forbidden: string[]) {
  const location = shadowDataPath();
  const roots = forbidden.map(root => realpathSync(root));
  const check = (physical: string) => {
    if (roots.some(root => inside(root, physical))) {
      throw new Error("Shadow state must be outside the vault and repository.");
    }
  };
  const expected = resolveFuturePathSync(location);
  check(expected);
  mkdirSync(location, { recursive: true, mode: 0o700 });
  const actual = realpathSync(location);
  check(actual);
  if (path.relative(expected, actual) !== "") throw new Error("Shadow state location changed.");
  return actual;
}

const campaignFile = "campaign.json";
const registrationName = /^coordinator-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/u;
const countsName = /^coordinator-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.counts\.json$/u;
const lateName = /^coordinator-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.late-[0-9a-f-]{36}\.json$/u;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const isTime = (value: unknown) => typeof value === "string" && value.length <= 32 && Number.isFinite(Date.parse(value));
const coordinatorCountsFile = (coordinatorId: string) => "coordinator-" + coordinatorId + ".counts.json";

function syncDirectory(directory: string) {
  // Directory entries are flushed where the platform allows it (not on Windows).
  try {
    const handle = openSync(directory, "r");
    try { fsyncSync(handle); } finally { closeSync(handle); }
  } catch { /* advisory */ }
}

// Write, flush and link a complete file. Linking fails if the name exists, so
// a reader never observes a partial manifest and a creator never overwrites one.
function publishDurableSync(directory: string, name: string, text: string) {
  const temporary = path.join(directory, ".shadow-" + randomUUID());
  const handle = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeSync(handle, text);
      fsyncSync(handle);
    } finally { closeSync(handle); }
    linkSync(temporary, path.join(directory, name));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    // The link is the commit point. A leftover temporary name is ignored.
    try { unlinkSync(temporary); } catch { /* advisory */ }
    syncDirectory(directory);
  }
}

function parseSmallFile(text: string) {
  if (text.length > 4096) throw new Error("Invalid shadow campaign file.");
  return JSON.parse(text) as Record<string, unknown>;
}

function campaignManifest(data: Record<string, unknown>): CampaignManifest {
  if (data.version !== 1 || typeof data.campaignId !== "string" || !uuid.test(data.campaignId) || !isTime(data.startedAt)) {
    throw new Error("Invalid shadow campaign manifest.");
  }
  return { version: 1, campaignId: data.campaignId, startedAt: data.startedAt as string };
}

function readCampaignManifestSync(directory: string) {
  const file = path.join(directory, campaignFile);
  try {
    if (!lstatSync(file).isFile()) throw new Error("Unsafe shadow campaign manifest.");
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
  return campaignManifest(parseSmallFile(readFileSync(file, "utf8")));
}

// Join the campaign of this state directory, or start one, and durably record
// this coordinator before it samples anything. Any failure leaves the
// coordinator unregistered: it must not sample. A coordinator that served
// eligible traffic before it could register says so in its registration, so
// the campaign it joins can never become publishable.
export function registerShadowCoordinator(coordinatorId: string, forbidden: string[], unmeasuredBeforeRegistration = 0) {
  const directory = shadowDirectorySync(forbidden);
  let manifest = readCampaignManifestSync(directory);
  if (!manifest) {
    const created: CampaignManifest = { version: 1, campaignId: randomUUID(), startedAt: new Date().toISOString() };
    manifest = publishDurableSync(directory, campaignFile, JSON.stringify(created)) ? created : readCampaignManifestSync(directory);
    if (!manifest) throw new Error("Shadow campaign manifest unavailable.");
  }
  const registration: CoordinatorRegistration = {
    version: 1, campaignId: manifest.campaignId, coordinatorId, startedAt: new Date().toISOString(),
    ...(unmeasuredBeforeRegistration > 0 && { unmeasuredBeforeRegistration }),
  };
  if (!publishDurableSync(directory, "coordinator-" + coordinatorId + ".json", JSON.stringify(registration))) {
    throw new Error("Shadow coordinator already registered.");
  }
  return { directory, campaignId: manifest.campaignId };
}

// Record, synchronously and without replacing any file, that a response was
// handed to a transport after this coordinator sealed its final counts. Each
// mark makes the campaign unpublishable.
export function recordLateDelivery(directory: string,
  registration: Pick<CoordinatorRegistration, "campaignId" | "coordinatorId">, tool: string) {
  const mark = { version: 1, ...registration, tool, at: new Date().toISOString() };
  const name = "coordinator-" + registration.coordinatorId + ".late-" + randomUUID() + ".json";
  if (!publishDurableSync(directory, name, JSON.stringify(mark))) throw new Error("Shadow late delivery mark collision.");
}

// Replace this coordinator's cumulative counts with a flushed, complete file.
export async function saveCoordinatorCounts(directory: string, counts: CoordinatorCounts) {
  const temporary = path.join(directory, ".shadow-" + randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(counts));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, path.join(directory, coordinatorCountsFile(counts.coordinatorId)));
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  syncDirectory(directory);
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

export async function shadowReport(directory: string) {
  const tools = new Map<string, { samples: number; comparable: number; agreements: number }>();
  const categories = new Map<string, number>();
  const inconclusive = new Map<string, number>();
  const reasons = new Set(["budget", "worker", "payload", "live-error", "headless-error",
    "cursor", "unavailable", "incomplete", "sync", "hybrid", "scope", "temporal", "unknown-revision", "headless-refusal"]);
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
      if (!record || !shadowTools.has(record.tool) || !Array.isArray(record.categories) ||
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
  const state = await readCampaignSnapshot(directory);
  return {
    // Directories without a manifest predate campaign registration. Their
    // eligible traffic is unknown.
    campaign: state.manifest ? campaignReport(state.manifest, [...state.registrations].map(([id, registration]) =>
      ({ registration, counts: state.counts.get(id), lateDeliveries: state.late.get(id) ?? 0 })), state.stable) : null,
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

type CampaignState = {
  manifest?: CampaignManifest;
  registrations: Map<string, CoordinatorRegistration>;
  counts: Map<string, CoordinatorCounts>;
  late: Map<string, number>;
  // Every campaign file name and its exact text, in name order.
  fingerprint: string;
};

// One pass over the campaign files: the directory listing, then each file.
async function readCampaignState(directory: string): Promise<CampaignState> {
  const entries = (await readdir(directory).catch(error => {
    if (absent(error)) return [] as string[];
    throw error;
  })).sort();
  const texts: string[] = [];
  const readState = async (name: string) => {
    const file = path.join(directory, name);
    // A manifest or registration is linked from its temporary name before that
    // name is removed, so a reader can see two links. It must still be a small
    // regular file.
    const info = await lstat(file);
    if (!info.isFile() || info.size > 16 * 1024) throw new Error("Invalid shadow campaign file.");
    const text = await readFile(file, "utf8");
    texts.push(name, text);
    return JSON.parse(text) as Record<string, unknown>;
  };
  const registrations = new Map<string, CoordinatorRegistration>();
  const counts = new Map<string, CoordinatorCounts>();
  const late = new Map<string, number>();
  let manifest: CampaignManifest | undefined;
  for (const name of entries) {
    if (name === campaignFile) manifest = campaignManifest(await readState(name));
    const registered = registrationName.exec(name)?.[1];
    if (registered) {
      const data = await readState(name);
      const unmeasured = data.unmeasuredBeforeRegistration;
      if (data.version !== 1 || data.coordinatorId !== registered || typeof data.campaignId !== "string" || !isTime(data.startedAt) ||
          (unmeasured !== undefined && !(Number.isSafeInteger(unmeasured) && (unmeasured as number) > 0))) {
        throw new Error("Invalid shadow coordinator registration.");
      }
      registrations.set(registered, data as CoordinatorRegistration);
    }
    const counted = countsName.exec(name)?.[1];
    if (counted) {
      const data = await readState(name);
      if (data.version !== 1 || data.coordinatorId !== counted || !data.tools || typeof data.tools !== "object" ||
          (data.closedAt !== undefined && !isTime(data.closedAt))) throw new Error("Invalid shadow coordinator counts.");
      counts.set(counted, data as CoordinatorCounts);
    }
    const marked = lateName.exec(name)?.[1];
    if (marked) {
      const data = await readState(name);
      if (data.version !== 1 || data.coordinatorId !== marked || typeof data.campaignId !== "string") {
        throw new Error("Invalid shadow late delivery mark.");
      }
      late.set(marked, (late.get(marked) ?? 0) + 1);
    }
  }
  // Every coordinator file must belong to this directory's campaign.
  for (const entry of [...registrations.values(), ...counts.values()]) {
    if (!manifest || entry.campaignId !== manifest.campaignId) throw new Error("Shadow coordinator from another campaign.");
  }
  for (const id of counts.keys()) if (!registrations.has(id)) throw new Error("Unregistered shadow coordinator counts.");
  for (const id of late.keys()) if (!registrations.has(id)) throw new Error("Unregistered shadow late delivery mark.");
  return { manifest, registrations, counts, late, fingerprint: JSON.stringify(texts) };
}

// Coordinators register, save and close while a report is read. The listing
// and the file reads of one pass do not happen at one instant, so a single
// pass can combine a coordinator that closed during the read with a listing
// taken before another coordinator registered. Campaign files only grow: names
// are added, never removed, and every counts file carries a sequence that
// increases on each save. Two consecutive passes with the same names and texts
// therefore prove that nothing changed between the end of the first pass and
// the start of the second, so the first pass is the campaign at one instant.
// A campaign that keeps changing is reported, never as publishable.
const campaignSnapshotAttempts = 8;
async function readCampaignSnapshot(directory: string) {
  let previous = await readCampaignState(directory);
  for (let attempt = 1; attempt < campaignSnapshotAttempts; attempt++) {
    const current = await readCampaignState(directory);
    if (current.fingerprint === previous.fingerprint) return { ...previous, stable: true };
    previous = current;
  }
  return { ...previous, stable: false };
}
