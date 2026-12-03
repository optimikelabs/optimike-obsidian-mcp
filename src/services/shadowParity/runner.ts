import { qualifiedTarget, requireSameIdentity, type ReadIdentity } from "./qualification.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { constants, setPriority, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, packageVersion } from "../../config/index.js";
import { captureBoundedUpstreamSync } from "../upstreamSyncEvidence.js";
import { appendShadowRecord, registerShadowCoordinator, saveCoordinatorCounts, shadowAuthenticator, shadowDirectory, shadowPaused } from "./journal.js";
import { fingerprint, referenceReadEnvironment, shadowTarget } from "./target.js";
import { CampaignCounts, sampleBucket } from "./campaign.js";
import { maxPayloadBytes, unknownReplica, type ShadowJob, type ShadowRecord } from "./contract.js";

import { attributeDifference, attributeEngineError, compareShadow, isExplicitRefusal, object, parseToolResult, responseShape, shadowArgumentPaths } from "./compare.js";
import { codeDigest, localeIdentity, runtimeIdentity, servingDifference, timezoneIdentity, vaultIdentity, type ServingIdentity } from "./servingIdentity.js";
import { isTimeout, ShadowTargetClient, type ObservedTarget } from "./targetClient.js";

// A configuration that would change target responses. Its message is a stable,
// non-secret reason shown to the operator; sampling stays off.
export class ShadowStartupRefusal extends Error {}

type Expected = Omit<ServingIdentity, "bootId" | "vault">;
type Remote = { client: ShadowTargetClient; observed: ObservedTarget; expected: Expected };

type Settings = {
  sample: number;
  queue: number;
  budgetMs: number;
  coldBudgetMs: number;
  closeBudgetMs?: number;
  qualifiedIdentity?: ReadIdentity & { instrument?: string };
  endAt?: number;
  intervalMs: number;
  remote?: Remote;
  // An identity probe starts one worker and never joins a campaign.
  probe?: boolean;
};
type WorkerReply = {
  id: string;
  measurement: Omit<ShadowRecord, "argumentsHash" | "at" | "tool">;
  resources: { cpuMs: number; maxRssKiB: number };
};

const workerIdleMs = 5 * 60_000;

function inconclusive(
  reason: ShadowRecord["reason"], category: "error" | "refusal" = "error",
): WorkerReply["measurement"] {
  return { categories: [category], comparable: false, paths: [], reason, replica: unknownReplica };
}

// A single in-flight process. Reserve before retaining a public response and
// leave all recursive work (serialization included) to a later event-loop turn.
//
// The coordinator joins the campaign of its state directory before it can
// sample: the campaign manifest and its own registration are flushed to disk
// in the constructor. A coordinator that cannot register measures nothing.
// Every delivered response is counted in memory at delivery, before any
// await, so a pause, a shutdown or an error can end its replay but not
// remove it from the denominator.
export class ShadowRunner {
  private worker?: ChildProcess;
  private mount?: string;
  private outstanding = 0;
  private draining?: Promise<void>;
  private closing?: ReturnType<ShadowRunner["flushAndClose"]>;
  private scheduled = false;
  private stopped = false;
  private pendingOutcome = false;
  private shutdownLosses = 0;
  private nextStart = 0;
  private idle?: NodeJS.Timeout;
  private readonly environment = referenceReadEnvironment();
  private readonly target = shadowTarget(process.env, this.environment);
  private readonly targetFingerprint = fingerprint(this.target);
  private readonly campaign: CampaignCounts;
  private readonly campaignFingerprint: string;
  private starts = 0;
  private priorCacheHistory?: boolean;
  private readonly remote?: Remote;
  private bootId?: string;
  private servingProblem?: string;
  targetRestarts = 0;
  private readonly directory?: string;
  private readonly reservations = new Map<string, number>();
  private countsChanged = false;
  private unmeasured = 0;
  private readonly queue: ShadowJob[] = [];
  readonly coordinatorId = randomUUID();
  resources?: WorkerReply["resources"];

  constructor(private readonly settings: Settings) {
    this.remote = settings.remote;
    this.bootId = settings.remote?.observed.serving.bootId;
    // Target measurements and local replays never share counters: only the
    // former measure the serving target. The cohort carries the stable part
    // of the target's serving identity, so a redeployment starts a new cohort.
    const { bootId: _boot, vault: _vault, ...serving } = settings.remote?.observed.serving ?? {} as Partial<ServingIdentity>;
    const measured = { ...this.target, measuredBy: settings.remote ? "target" : "local-replay",
      ...(settings.remote && { serving }) };
    const target = settings.qualifiedIdentity ? { ...measured, qualification: settings.qualifiedIdentity } : measured;
    this.campaignFingerprint = fingerprint(target);
    let registration: ReturnType<typeof registerShadowCoordinator> | undefined;
    if (settings.probe) {
      this.campaign = new CampaignCounts();
      return;
    }
    try {
      const root = realpathSync(config.obsidianVaultPath!);
      const requested = process.env.MCP_SHADOW_REPLICA;
      const replica = requested === undefined ? root : optionalReadPathSync(requested);
      registration = registerShadowCoordinator(this.coordinatorId, [config.projectRoot, root, ...(replica ? [replica] : [])],
        this.campaignFingerprint);
    } catch {
      process.stderr.write(JSON.stringify({ diagnostic: "shadow-campaign-unavailable", coordinator: this.coordinatorId }) + "\n");
    }
    this.directory = registration?.directory;
    this.campaign = new CampaignCounts(registration && { campaignId: registration.campaignId, coordinatorId: this.coordinatorId }, target);
  }

  reserve(tool: string) {
    if (this.stopped || Date.now() >= (this.settings.endAt ?? Infinity)) return false;
    if (!this.directory) {
      this.unmeasured++;
      return false;
    }
    const capacity = this.settings.intervalMs > 0 ? 1 : this.settings.queue;
    if (Date.now() < this.nextStart || this.outstanding >= capacity ||
        Math.random() >= this.settings.sample) {
      this.miss(tool);
      return false;
    }
    this.reservations.set(tool, (this.reservations.get(tool) ?? 0) + 1);
    this.outstanding++;
    return true;
  }

  private miss(tool: string) {
    this.campaign.add(tool, "unsampled");
    this.countsChanged = true;
    this.schedule();
  }

  private takeReservation(tool: string) {
    const n = this.reservations.get(tool) ?? 0;
    if (n <= 1) this.reservations.delete(tool);
    else this.reservations.set(tool, n - 1);
  }

  cancel(tool: string) {
    if (this.stopped) return;
    this.takeReservation(tool);
    this.release();
    this.miss(tool);
  }

  private release() { this.outstanding--; }

  delivered(job: ShadowJob) {
    // Reservations still open at close were already counted as eligible.
    if (this.stopped) return;
    this.takeReservation(job.tool);
    this.campaign.deliver(job.tool);
    this.countsChanged = true;
    this.queue.push({ ...job, deliveredAt: Date.now() });
    this.schedule();
  }

  private schedule() {
    if (this.scheduled || this.draining) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.draining = this.drain().finally(() => {
        this.draining = undefined;
        if (this.queue.length || this.countsChanged) this.schedule();
      });
    }).unref();
  }

  private async drain() {
    while (this.queue.length || this.countsChanged) {
      const job = this.queue.shift();
      try {
        if (job) await this.record(job);
        else await this.checkpoint("counts");
      } catch {
        // The live response is already sent. No private diagnostic text escapes.
      } finally { if (job) this.release(); }
    }
  }

  // The vault, the replica and the registered state directory, checked again
  // for every observation.
  private async locate() {
    if (!this.directory) throw new Error("Unregistered shadow coordinator.");
    const root = await realpath(config.obsidianVaultPath!);
    const requested = process.env.MCP_SHADOW_REPLICA;
    const replica = requested === undefined ? root : await optionalReadPath(requested);
    const directory = await shadowDirectory([config.projectRoot, root, ...(replica ? [replica] : [])], false);
    if (path.relative(this.directory, directory) !== "") throw new Error("Shadow state location changed.");
    return { root, replica, directory };
  }

  private async record(job: ShadowJob) {
    // The delivery is already counted as a sampled, unfinished observation.
    // Each exit below gives it a terminal bucket or an inconclusive reason.
    let concluded = false;
    const conclude = (update: () => void) => {
      concluded = true;
      this.pendingOutcome = false;
      update();
      this.countsChanged = true;
    };
    this.pendingOutcome = true;
    try {
      let place: Awaited<ReturnType<ShadowRunner["locate"]>>;
      try { place = await this.locate(); }
      catch {
        conclude(() => this.campaign.detail(job.tool, "setup"));
        process.stderr.write(JSON.stringify({ diagnostic: "shadow-setup-failure", coordinator: this.coordinatorId }) + "\n");
        return;
      }
      const { root, replica, directory } = place;
      this.nextStart = Date.now() + this.settings.intervalMs;
      // Persist the admission before replay. A crash or an interrupted replay
      // leaves a sampled, inconclusive observation, even without a JSONL row.
      await this.checkpoint("admission", directory);
      const paused = async () => {
        if (!(await shadowPaused(directory))) return false;
        await this.stopWorker();
        conclude(() => this.campaign.other(job.tool, "paused"));
        await this.checkpoint("outcome", directory);
        return true;
      };
      if (await paused()) return;
      if (this.stopped) return this.recordShutdownLoss(job, directory);
      if (this.priorCacheHistory === undefined) {
        // Only the first coordinator in this cohort can reproduce its initial
        // empty cache. This also covers a process restart and concurrent writers.
        const marker = path.join(directory, "cache-start-" + this.campaignFingerprint);
        try {
          await writeFile(marker, "", { flag: "wx", mode: 0o600 });
          this.priorCacheHistory = false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          this.priorCacheHistory = true;
        }
      }
      const authenticate = await shadowAuthenticator(directory);
      const args = boundedJson(job.args);
      const argumentsHash = args === undefined ? null : authenticate("arguments", args);
      const base = { at: new Date().toISOString(), tool: job.tool, argumentsHash };
      let measurement = inconclusive(replica ? "payload" : "unavailable");
      if (job.tool === "obsidian_list_notes" && !this.remote) {
        // The public live inventory includes non-Markdown files and may keep
        // directories the headless reader omits, even with an extension filter.
        // A target still answers first, so its errors are measured.
        measurement = inconclusive("scope", "refusal");
      } else if (replica && args !== undefined && boundedJson(job.live) !== undefined) {
        try {
          if (!this.stopped) {
            measurement = this.remote ? await this.measureTarget(job, root, replica, this.remote)
              : await this.measure(job, root, replica);
          }
        } catch { measurement = inconclusive(this.remote ? "target-unavailable" : "worker"); }
      }
      if (this.stopped) return this.recordShutdownLoss(job, directory);
      const paths = measurement.paths.slice(0, 4).map(value => authenticate("path", value));
      if (await paused()) return;
      if (this.stopped) return this.recordShutdownLoss(job, directory);
      const record = { ...measurement, targetFingerprint: this.campaignFingerprint, ...base, paths };
      const bucket = sampleBucket(record);
      conclude(() => {
        if (bucket !== "otherInconclusive") {
          this.campaign.settle(job.tool, bucket);
          if (bucket === "unknownRevision") this.campaign.detail(job.tool, record.revisionIssue ?? "legacy");
        } else if (record.reason) {
          this.campaign.other(job.tool, record.reason);
        }
      });
      if (!(await this.checkpoint("outcome", directory))) return;
      try { await appendShadowRecord(directory, record); }
      catch { this.saveFailure("journal"); }
    } catch {
      if (!concluded) {
        conclude(() => this.campaign.other(job.tool, "coordinator-error"));
        process.stderr.write(JSON.stringify({ diagnostic: "shadow-coordinator-error", coordinator: this.coordinatorId }) + "\n");
      }
    } finally { this.pendingOutcome = false; }
  }

  // Replace the cumulative counts file. A failure is counted and makes the
  // campaign unpublishable; the next save carries the failure count.
  private async checkpoint(stage: "admission" | "outcome" | "counts", known?: string) {
    this.countsChanged = false;
    try {
      const directory = known ?? (await this.locate()).directory;
      await saveCoordinatorCounts(directory, this.campaign.snapshot());
      return true;
    } catch {
      this.saveFailure(stage);
      return false;
    }
  }

  private saveFailure(stage: "admission" | "outcome" | "counts" | "journal" | "close") {
    this.campaign.saveFailures++;
    process.stderr.write(JSON.stringify({ diagnostic: "shadow-save-failure", stage, coordinator: this.coordinatorId }) + "\n");
  }

  private async recordShutdownLoss(job: ShadowJob, directory: string) {
    this.shutdownLosses++;
    this.pendingOutcome = false;
    this.campaign.other(job.tool, "lostOnShutdown");
    this.countsChanged = true;
    await this.checkpoint("outcome", directory);
  }

  private async measure(job: ShadowJob, root: string, replica: string): Promise<WorkerReply["measurement"]> {
    const separate = path.relative(root, replica) !== "";
    const heartbeat = config.upstreamSyncHeartbeatFile;
    const before = await captureBoundedUpstreamSync(replica, heartbeat, true);
    const refused = inconclusive("sync", "refusal");
    if (before?.running || (separate && before?.().upstreamSync !== "current")) return refused;
    if (this.stopped) return inconclusive("worker");

    const reply = await this.replay({ ...job, sameVault: !separate }, replica);
    if (typeof reply === "string") return inconclusive(reply);
    this.resources = reply.resources;
    const after = await captureBoundedUpstreamSync(replica, heartbeat, true);
    const sync = after?.();
    const evidence = {
      lastRefreshAt: reply.measurement.replica.lastRefreshAt,
      upstreamSync: sync?.upstreamSync ?? "unknown",
      lagMsUpperBound: sync?.lagSecondsUpperBound == null ? null : sync.lagSecondsUpperBound * 1000,
    };
    if (after?.running || before?.receiptFingerprint !== after?.receiptFingerprint ||
        (separate && sync?.upstreamSync !== "current")) return { ...refused, replica: evidence };
    return { ...reply.measurement, replica: evidence };
  }

  // The serving target answers the same request. Its identity is verified
  // after every call: a restart, redeployment or outage between two checks
  // turns that sample into a named incident, and the next one resumes.
  private async measureTarget(job: ShadowJob, root: string, replica: string, remote: Remote): Promise<WorkerReply["measurement"]> {
    const paths = shadowArgumentPaths(job.args);
    const inc = (reason: ShadowRecord["reason"], category: "error" | "refusal" = "error"): WorkerReply["measurement"] =>
      ({ comparable: false, categories: [category], reason, paths, replica: unknownReplica });
    if (!remote.observed.tools.has(job.tool)) return inc("absentOnTarget", "refusal");
    const targetCalledAt = Date.now();
    let response: unknown;
    let failure: "budget" | "target-unavailable" | undefined;
    try { response = await remote.client.call(job.tool, job.args, this.settings.budgetMs); }
    catch (error) { failure = isTimeout(error) ? "budget" : "target-unavailable"; }
    const verdict = await this.verifyServing(remote);
    if (verdict === "changed") return inc("target-mismatch");
    if (verdict !== "same") return inc("target-incident");
    if (failure) return inc(failure);
    const live = parseToolResult(job.live);
    if (live.error) return inc("live-error");
    const disk = parseToolResult(response);
    const separate = path.relative(root, replica) !== "";
    const evidence = { ...job, sameVault: !separate, targetCalledAt, ...(separate && { replicaRoot: replica }) };
    const measured = (extra: object) => ({ paths, replica: unknownReplica, ...extra }) as WorkerReply["measurement"];
    if (disk.error) {
      if (isExplicitRefusal(disk.data)) return inc("headless-refusal", "refusal");
      return measured(await attributeEngineError(evidence, live.data, disk.data, root));
    }
    if (job.tool === "obsidian_list_notes") return inc("scope", "refusal");
    const liveShape = responseShape(job.tool, live.data);
    const diskShape = responseShape(job.tool, disk.data);
    if (!liveShape || !diskShape) return inc("incomplete", "refusal");
    if (job.tool === "obsidian_global_search" && Object.hasOwn(disk.data, "hybridSearch") &&
        object(disk.data.hybridSearch).semanticStatus !== "ready") return inc("hybrid", "refusal");
    const result = compareShadow(job.tool, live.data, disk.data, job.args);
    const revision = result.categories.includes("agreement") ? {} : await attributeDifference(evidence, live.data, disk.data, root);
    return measured({ ...result, ...revision, shapes: [liveShape, diskShape], catalogFingerprint: remote.observed.read.catalogFingerprint });
  }

  private async verifyServing(remote: Remote): Promise<"same" | "restarted" | "changed" | "unreachable"> {
    let observed: ObservedTarget;
    // Verifying a freshly restarted target can take longer than a warm read.
    try { observed = await remote.client.identity(Math.max(this.settings.budgetMs, this.settings.coldBudgetMs)); }
    catch { return "unreachable"; }
    const problem = servingDifference(remote.expected, observed.serving) ??
      (observed.read.configurationFingerprint !== remote.observed.read.configurationFingerprint ||
       observed.read.catalogFingerprint !== remote.observed.read.catalogFingerprint
        ? "the target read configuration or catalog changed" : undefined);
    if (problem !== this.servingProblem) {
      this.servingProblem = problem;
      process.stderr.write(JSON.stringify(problem ? { diagnostic: "shadow-target-changed", reason: problem }
        : { diagnostic: "shadow-target-verified" }) + "\n");
    }
    if (problem) return "changed";
    if (observed.serving.bootId !== this.bootId) {
      this.bootId = observed.serving.bootId;
      this.targetRestarts++;
      return "restarted";
    }
    return "same";
  }

  private async startWorker(replica: string, probe = false) {
    if (!(await stat(replica)).isDirectory()) throw new Error("Unavailable shadow replica.");
    const project = await realpath(config.projectRoot);
    if (inside(replica, project)) throw new Error("Shadow replica overlaps the application.");
    const readRoots = [path.join(project, "dist"), path.join(project, "node_modules"),
      path.join(project, "package.json"), replica];
    if (this.stopped) throw new Error("Shadow parity stopped.");
    const child = spawn(process.execPath, [
      "--permission", "--allow-worker", "--max-old-space-size=384",
      ...readRoots.map(value => "--allow-fs-read=" + value),
      fileURLToPath(new URL("./workerBootstrap.js", import.meta.url)),
      ...(probe ? ["identity"] : []),
    ], {
      cwd: config.projectRoot,
      env: {
        SystemRoot: process.env.SystemRoot,
        ...this.environment,
        // The diagnostic replay runs in the live time zone unless the target
        // profile declares one. Nothing forces UTC any more.
        TZ: this.environment.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        OBSIDIAN_VAULT: replica,
        OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:",
        MCP_SHADOW_TARGET_INITIAL_CACHE: this.target.initialState.cache,
        MCP_SHADOW_TARGET_INITIAL_SNAPSHOT: this.target.initialState.snapshot,
        MCP_SHADOW_INTERNAL_WORKER: "1",
        MCP_WRITE_MODE: "readonly",
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    child.on("error", () => undefined);
    child.on("close", () => { if (this.worker === child) this.worker = undefined; });
    if (child.pid) {
      try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); }
      catch { /* advisory across platforms */ }
    }
    child.unref();
    child.channel?.unref();
    this.starts++;
    this.mount = replica;
    return this.worker = child;
  }

  private async replay(job: ShadowJob, replica: string): Promise<WorkerReply | "budget" | "worker"> {
    clearTimeout(this.idle);
    if (this.mount !== replica) await this.stopWorker();
    const warm = this.worker?.connected ? this.worker : undefined;
    const child = warm ?? await this.startWorker(replica);
    const id = randomUUID();
    return new Promise(resolve => {
      let failed: "budget" | "worker" = "worker";
      const finish = (result: WorkerReply | "budget" | "worker") => {
        clearTimeout(deadline);
        child.off("message", receive);
        child.off("close", closed);
        resolve(result);
      };
      const closed = () => finish(failed);
      const receive = (reply: WorkerReply) => {
        if (reply?.id !== id || failed === "budget") return;
        // Keep a reproducible cache and its periodic refresh alive across idle
        // gaps, just as on the target server. Other workers can be reclaimed.
        if (this.target.initialState.cache !== "empty" || this.starts > 1 || this.priorCacheHistory) {
          this.idle = setTimeout(() => { void this.stopWorker(); }, workerIdleMs).unref();
        }
        finish(reply);
      };
      const deadline = setTimeout(() => {
        failed = "budget";
        child.kill("SIGKILL");
      }, warm ? this.settings.budgetMs : this.settings.coldBudgetMs);
      child.on("message", receive);
      child.once("close", closed);
      try { child.send({ id, job: { ...job, qualifiedIdentity: this.settings.qualifiedIdentity, cacheHistoryLost: this.starts > 1 || this.priorCacheHistory, targetFingerprint: this.targetFingerprint } }, error => { if (error) child.kill("SIGKILL"); }); }
      catch { child.kill("SIGKILL"); }
    });
  }

  async probeIdentity(): Promise<ReadIdentity> {
    const directory = await mkdtemp(path.join(tmpdir(), "shadow-identity-"));
    try {
      const child = await this.startWorker(await realpath(directory), true);
      child.ref();
      child.channel?.ref();
      return await new Promise<ReadIdentity>((resolve, reject) => {
        const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
        child.once("close", () => { clearTimeout(deadline); reject(new Error("Shadow identity probe failed.")); });
        const id = randomUUID();
        child.once("message", (reply: ReadIdentity & { id: string }) => {
          if (reply.id === id) { clearTimeout(deadline); resolve(reply); }
          else child.kill("SIGKILL");
        });
        child.send({ id }, error => { if (error) child.kill("SIGKILL"); });
      });
    } finally {
      await this.stopWorker();
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async stopWorker() {
    clearTimeout(this.idle);
    const child = this.worker;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.ref();
    child.channel?.ref();
    await new Promise<void>(resolve => {
      child.once("close", resolve);
      child.kill("SIGKILL");
    });
  }

  async waitForIdle() {
    if (this.scheduled) await new Promise<void>(resolve => setImmediate(resolve));
    await this.draining;
  }

  close() {
    return this.closing ??= this.flushAndClose();
  }

  private async flushAndClose() {
    this.stopped = true;
    for (const [tool, count] of this.reservations) {
      this.campaign.add(tool, "unsampled", count);
      this.countsChanged = true;
    }
    this.reservations.clear();
    const flush = async () => {
      await this.stopWorker();
      await this.remote?.client.close();
      await this.waitForIdle();
      if (!this.directory) {
        const report = { diagnostic: "shadow-campaign-unavailable", coordinator: this.coordinatorId, unmeasured: this.unmeasured };
        process.stderr.write(JSON.stringify(report) + "\n");
        return report;
      }
      // The clean-close marker: final cumulative counts, flagged closed.
      try {
        const { directory } = await this.locate();
        this.countsChanged = false;
        await saveCoordinatorCounts(directory, this.campaign.snapshot(true));
        if (!this.campaign.saveFailures) return;
      } catch { this.saveFailure("close"); }
      const report = { diagnostic: "shadow-campaign-unpublishable", coordinator: this.coordinatorId,
        saveFailures: this.campaign.saveFailures };
      process.stderr.write(JSON.stringify(report) + "\n");
      return report;
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([flush(), new Promise<{ diagnostic: string; lostOnShutdown: number }>(resolve => {
        timer = setTimeout(() => {
          const report = { diagnostic: "shadow-shutdown-timeout",
            lostOnShutdown: this.shutdownLosses + this.queue.length + Number(this.pendingOutcome) };
          process.stderr.write(JSON.stringify(report) + "\n");
          resolve(report);
        }, this.settings.closeBudgetMs ?? 1500);
      })]);
    } finally { clearTimeout(timer); }
  }
}

function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

async function optionalReadPath(value: string | undefined) {
  if (!value || !path.isAbsolute(value)) return;
  try { return await realpath(value); } catch { return; }
}

function optionalReadPathSync(value: string | undefined) {
  if (!value || !path.isAbsolute(value)) return;
  try { return realpathSync(value); } catch { return; }
}

function boundedJson(value: unknown): string | undefined {
  let remaining = maxPayloadBytes;
  function fits(item: unknown, depth: number): boolean {
    remaining -= typeof item === "string" ? item.length + 2 : 4;
    if (remaining < 0 || depth > 32) return false;
    if (!item || typeof item !== "object") return true;
    for (const key in item) {
      if (Object.hasOwn(item, key) &&
          (!fits(key, depth + 1) || !fits((item as Record<string, unknown>)[key], depth + 1))) return false;
    }
    return true;
  }
  if (!fits(value, 0)) return undefined;
  const json = JSON.stringify(value);
  return json !== undefined && Buffer.byteLength(json) <= maxPayloadBytes ? json : undefined;
}

function setting(name: string, fallback: number, low: number, high: number) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isInteger(value) && value >= low && value <= high ? value : fallback;
}

export async function makeShadowRunner(sample: number) {
  const { DatabaseSync } = await import("node:sqlite");
  if (typeof Reflect.get(DatabaseSync.prototype, "setAuthorizer") !== "function") return;
  const identity = await qualifiedTarget(process.env.MCP_SHADOW_QUALIFICATION);
  const end = process.env.MCP_SHADOW_END_AT;
  const endAt = end === undefined ? undefined : Date.parse(end);
  if (endAt !== undefined && !(endAt > Date.now())) throw new Error("Shadow campaign deadline expired or invalid.");
  const settings = {
    sample, qualifiedIdentity: identity, endAt,
    queue: setting("MCP_SHADOW_QUEUE_SIZE", 4, 1, 16),
    budgetMs: setting("MCP_SHADOW_BUDGET_MS", 5000, 100, 30000),
    coldBudgetMs: setting("MCP_SHADOW_COLD_BUDGET_MS", 30000, 100, 120000),
    intervalMs: setting("MCP_SHADOW_MIN_INTERVAL_MS", 15000, 0, 3600000),
  };
  if (endAt !== undefined && !process.env.MCP_SHADOW_TARGET_URL) throw new Error("A timed campaign requires the serving target URL.");
  const url = process.env.MCP_SHADOW_TARGET_URL;
  if (url) return new ShadowRunner({ ...settings, remote: await connectTarget(url, process.env.MCP_SHADOW_TARGET_TOKEN, identity) });
  // Without a target URL only the local diagnostic replay runs. Its counters
  // carry measuredBy "local-replay" and never describe the serving target.
  requireSameIdentity(identity, await new ShadowRunner({ ...settings, probe: true }).probeIdentity());
  return new ShadowRunner(settings);
}

export async function liveServingExpectation(): Promise<Expected> {
  return {
    protocol: 2,
    build: { version: packageVersion, commit: process.env.MCP_BUILD_COMMIT?.trim() || null, codeDigest: await codeDigest() },
    runtime: runtimeIdentity(),
    timezone: timezoneIdentity(),
    locale: localeIdentity(),
  };
}

// The vault check compares the file set the target reads with the live vault,
// or with the declared copy. Concurrent creations can race one walk; retry.
export async function connectTarget(url: string, token: string | undefined, qualified: ReadIdentity, attempts = 3): Promise<Remote> {
  const client = new ShadowTargetClient(url, token);
  try {
    const expected = await liveServingExpectation();
    const root = await realpath(config.obsidianVaultPath!);
    const requested = process.env.MCP_SHADOW_REPLICA;
    const copy = requested === undefined ? root : await optionalReadPath(requested);
    if (!copy) throw new ShadowStartupRefusal("the declared vault copy (MCP_SHADOW_REPLICA) is not readable");
    for (let attempt = 1; ; attempt++) {
      let observed: ObservedTarget;
      try { observed = await client.identity(); }
      catch { throw new ShadowStartupRefusal("the target is unreachable or refused the token"); }
      const problem = servingDifference({ ...expected, vault: await vaultIdentity(copy) }, observed.serving);
      if (problem?.includes("vault or copy") && attempt < attempts) continue;
      if (problem) throw new ShadowStartupRefusal(problem);
      try { requireSameIdentity(qualified, observed.read); }
      catch (error) { throw new ShadowStartupRefusal("the target does not match the qualified profile: " + (error as Error).message); }
      return { client, observed, expected };
    }
  } catch (error) {
    await client.close();
    throw error;
  }
}
