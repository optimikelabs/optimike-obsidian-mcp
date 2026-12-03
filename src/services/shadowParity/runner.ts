import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { constants, setPriority } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../../config/index.js";
import { captureBoundedUpstreamSync } from "../upstreamSyncEvidence.js";
import { appendShadowRecord, recordLateDelivery, registerShadowCoordinator, saveCoordinatorCounts, shadowAuthenticator, shadowDirectory, shadowPaused } from "./journal.js";
import { CampaignCounts, sampleBucket } from "./campaign.js";
import { maxPayloadBytes, unknownReplica, type ShadowJob, type ShadowRecord } from "./contract.js";

type Settings = {
  sample: number;
  queue: number;
  budgetMs: number;
  coldBudgetMs: number;
  closeBudgetMs?: number;
  intervalMs: number;
  // Minimum gap between two registration attempts of an unregistered coordinator.
  registrationRetryMs?: number;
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
// in the constructor. A coordinator that cannot register measures nothing,
// counts the eligible calls it serves and retries its registration before
// each of them, on a timer and at close. Its first successful registration
// carries that count, which makes the campaign it joins unpublishable.
// Every delivered response is counted in memory when it is handed to the
// transport, before any await, so a pause, a shutdown or an error can end its
// replay but not remove it from the denominator. Close seals the counts: the
// final snapshot is taken synchronously and marked closed, and a response
// handed over after that is recorded as a separate late-delivery mark.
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
  private readonly campaign: CampaignCounts;
  private directory?: string;
  private campaignId?: string;
  private sealed = false;
  private lastRegistration = 0;
  private registrationTimer?: NodeJS.Timeout;
  private readonly reservations = new Map<string, number>();
  private countsChanged = false;
  private unmeasured = 0;
  private readonly queue: ShadowJob[] = [];
  readonly coordinatorId = randomUUID();
  resources?: WorkerReply["resources"];

  constructor(private readonly settings: Settings) {
    this.campaign = new CampaignCounts();
    if (!this.register()) {
      process.stderr.write(JSON.stringify({ diagnostic: "shadow-campaign-unavailable", coordinator: this.coordinatorId }) + "\n");
    }
  }

  // Synchronous, so a registration happens before the call that triggered it
  // is served. The registration carries the calls served before it.
  private register() {
    this.lastRegistration = Date.now();
    try {
      const root = realpathSync(config.obsidianVaultPath!);
      const requested = process.env.MCP_SHADOW_REPLICA;
      const replica = requested === undefined ? root : optionalReadPathSync(requested);
      const registration = registerShadowCoordinator(this.coordinatorId,
        [config.projectRoot, root, ...(replica ? [replica] : [])], this.unmeasured);
      this.directory = registration.directory;
      this.campaignId = registration.campaignId;
      this.campaign.register({ campaignId: registration.campaignId, coordinatorId: this.coordinatorId });
      clearInterval(this.registrationTimer);
      this.registrationTimer = undefined;
      if (this.unmeasured) {
        process.stderr.write(JSON.stringify({ diagnostic: "shadow-late-registration", coordinator: this.coordinatorId,
          unmeasured: this.unmeasured }) + "\n");
      }
      return true;
    } catch { return false; }
  }

  private unregisteredCall() {
    this.unmeasured++;
    this.registrationTimer ??= setInterval(() => {
      if (this.stopped || this.directory) {
        clearInterval(this.registrationTimer);
        this.registrationTimer = undefined;
      } else this.register();
    }, Math.max(this.settings.registrationRetryMs ?? 1000, 10)).unref();
  }

  reserve(tool: string) {
    if (this.stopped) return false;
    if (!this.directory && (Date.now() - this.lastRegistration < (this.settings.registrationRetryMs ?? 1000) || !this.register())) {
      this.unregisteredCall();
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
    // Reservations still open when the counts were sealed are already unsampled.
    if (this.sealed) return;
    this.takeReservation(tool);
    this.release();
    this.miss(tool);
  }

  private release() { this.outstanding--; }

  // A response handed to the transport. It is counted before anything else.
  delivered(job: ShadowJob) {
    if (this.sealed) return this.lateDelivery(job.tool);
    this.takeReservation(job.tool);
    this.campaign.deliver(job.tool);
    this.countsChanged = true;
    if (this.stopped) {
      // Close has started: the final counts include it, without a replay.
      this.release();
      return this.lose(job);
    }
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
      const authenticate = await shadowAuthenticator(directory);
      const args = boundedJson(job.args);
      const argumentsHash = args === undefined ? null : authenticate("arguments", args);
      const base = { at: new Date().toISOString(), tool: job.tool, argumentsHash };
      let measurement = inconclusive(replica ? "payload" : "unavailable");
      if (job.tool === "obsidian_list_notes") {
        // The public live inventory includes non-Markdown files and may keep
        // directories the headless reader omits, even with an extension filter.
        measurement = inconclusive("scope", "refusal");
      } else if (replica && args !== undefined && boundedJson(job.live) !== undefined) {
        try {
          if (!this.stopped) measurement = await this.measure(job, root, replica);
        } catch { measurement = inconclusive("worker"); }
      }
      if (this.stopped) return this.recordShutdownLoss(job, directory);
      const paths = measurement.paths.slice(0, 4).map(value => authenticate("path", value));
      if (await paused()) return;
      if (this.stopped) return this.recordShutdownLoss(job, directory);
      const record = { ...measurement, ...base, paths };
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
    // Only the final, closed snapshot follows the seal.
    if (this.sealed) return false;
    try {
      const directory = known ?? (await this.locate()).directory;
      await saveCoordinatorCounts(directory, this.campaign.snapshot());
      return true;
    } catch {
      this.saveFailure(stage);
      return false;
    }
  }

  private saveFailure(stage: "admission" | "outcome" | "counts" | "journal" | "close" | "late-delivery") {
    this.campaign.saveFailures++;
    process.stderr.write(JSON.stringify({ diagnostic: "shadow-save-failure", stage, coordinator: this.coordinatorId }) + "\n");
  }

  private async recordShutdownLoss(job: ShadowJob, directory: string) {
    this.pendingOutcome = false;
    this.lose(job);
    await this.checkpoint("outcome", directory);
  }

  private lose(job: Pick<ShadowJob, "tool">) {
    this.shutdownLosses++;
    this.campaign.other(job.tool, "lostOnShutdown");
    this.countsChanged = true;
  }

  // The final counts are sealed and may already be on disk as closed. The mark
  // is written synchronously, before the transport can complete the response.
  private lateDelivery(tool: string) {
    try { recordLateDelivery(this.directory!, { campaignId: this.campaignId!, coordinatorId: this.coordinatorId }, tool); }
    catch { this.saveFailure("late-delivery"); }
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

  private async startWorker(replica: string) {
    if (!(await stat(replica)).isDirectory()) throw new Error("Unavailable shadow replica.");
    const project = await realpath(config.projectRoot);
    if (inside(replica, project)) throw new Error("Shadow replica overlaps the application.");
    const hybrid = process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH === "true";
    const [pointer, model] = hybrid ? await Promise.all([
      optionalReadPath(process.env.SMART_ENV_GENERATION_POINTER),
      optionalReadPath(process.env.MCP_SHADOW_MODEL_ROOT),
    ]) : [];
    const offlineModel = Boolean(model && pointer && inside(replica, model) && inside(replica, pointer));
    const readRoots = [path.join(project, "dist"), path.join(project, "node_modules"),
      path.join(project, "package.json"), replica];
    if (this.stopped) throw new Error("Shadow parity stopped.");
    const child = spawn(process.execPath, [
      "--permission", "--allow-worker", "--max-old-space-size=384",
      ...(offlineModel ? ["--allow-addons"] : []),
      ...readRoots.map(value => "--allow-fs-read=" + value),
      fileURLToPath(new URL("./workerBootstrap.js", import.meta.url)),
    ], {
      cwd: config.projectRoot,
      env: {
        SystemRoot: process.env.SystemRoot,
        TZ: process.env.TZ,
        OBSIDIAN_RUNTIME_MODE: "headless-readonly",
        OBSIDIAN_VAULT: replica,
        OBSIDIAN_VAULT_EXCLUDE_PATTERNS: process.env.OBSIDIAN_VAULT_EXCLUDE_PATTERNS,
        OBSIDIAN_CACHE_SOURCE: "filesystem",
        OBSIDIAN_CACHE_CONCURRENCY: "1",
        OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:",
        OBSIDIAN_HEADLESS_DIRECT_READS: "true",
        OBSIDIAN_HEADLESS_READ_PROVENANCE: "true",
        OBSIDIAN_HEADLESS_SEARCH: "true",
        OBSIDIAN_HEADLESS_OPERON_READS: "true",
        OBSIDIAN_HEADLESS_HYBRID_SEARCH: hybrid ? "true" : undefined,
        OBSIDIAN_HEADLESS_BASES_SELECTION: "true",
        ENABLE_QUERY_EMBEDDING: offlineModel ? "true" : "false",
        SMART_ENV_GENERATION_POINTER: offlineModel ? pointer : undefined,
        SMART_ENV_QUERY_FINGERPRINT: offlineModel ? process.env.SMART_ENV_QUERY_FINGERPRINT : undefined,
        MCP_SHADOW_MODEL_ROOT: offlineModel ? model : undefined,
        OPERON_TIMEZONE: config.operonTimeZone,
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
        this.idle = setTimeout(() => { void this.stopWorker(); }, workerIdleMs).unref();
        finish(reply);
      };
      const deadline = setTimeout(() => {
        failed = "budget";
        child.kill("SIGKILL");
      }, warm ? this.settings.budgetMs : this.settings.coldBudgetMs);
      child.on("message", receive);
      child.once("close", closed);
      try { child.send({ id, job }, error => { if (error) child.kill("SIGKILL"); }); }
      catch { child.kill("SIGKILL"); }
    });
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
    clearInterval(this.registrationTimer);
    // A process that served traffic unregistered makes itself visible if the
    // state directory has recovered.
    if (!this.directory && this.unmeasured) this.register();
    const flush = async () => {
      await this.stopWorker();
      await this.waitForIdle();
      if (!this.directory) {
        const report = { diagnostic: "shadow-campaign-unavailable", coordinator: this.coordinatorId, unmeasured: this.unmeasured };
        process.stderr.write(JSON.stringify(report) + "\n");
        return report;
      }
      // The clean-close marker: final cumulative counts, flagged closed.
      try {
        const { directory } = await this.locate();
        await this.waitForIdle();
        // Seal synchronously after the last drain. A reservation still open is
        // eligible but was never handed over; a later hand-over is a late mark.
        for (const [tool, count] of this.reservations) this.campaign.add(tool, "unsampled", count);
        this.reservations.clear();
        this.sealed = true;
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
  return new ShadowRunner({
    sample,
    queue: setting("MCP_SHADOW_QUEUE_SIZE", 4, 1, 16),
    budgetMs: setting("MCP_SHADOW_BUDGET_MS", 5000, 100, 30000),
    coldBudgetMs: setting("MCP_SHADOW_COLD_BUDGET_MS", 30000, 100, 120000),
    intervalMs: setting("MCP_SHADOW_MIN_INTERVAL_MS", 15000, 0, 3600000),
  });
}
