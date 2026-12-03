import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, setPriority } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { config } from "../../config/index.js";
import { appendShadowRecord, shadowAuthenticator, shadowDirectory, shadowPaused } from "./journal.js";
import {
  maxPayloadBytes, shadowStartupOrderError, shadowStartupOrderExitCode,
  shadowTools, unknownReplica, type ShadowJob, type ShadowRecord,
} from "./contract.js";

type Settings = {
  vault: string;
  roots: string[];
  sample: number;
  queue: number;
  budgetMs: number;
  coldBudgetMs?: number;
  intervalMs: number;
  paths?: "hashed" | "clear" | "omit";
  env?: NodeJS.ProcessEnv;
};

type WorkerReply = { id: string; record: ShadowRecord; resources?: { cpuMs: number; maxRssKiB: number } };

export class ShadowRunner {
  private worker?: ChildProcess;
  private busy = false;
  private starts = 0;
  private consecutiveTimeouts = 0;
  private resources?: WorkerReply["resources"];
  private settlement?: Promise<void>;
  private outstanding = 0;
  private draining = false;
  private nextStart = 0;
  private readonly queue: ShadowJob[] = [];

  // Only the synthetic test and benchmark scripts opt into the fallback.
  constructor(private readonly settings: Settings, private readonly syntheticFixture?: true) {
    if (typeof Reflect.get(DatabaseSync.prototype, "setAuthorizer") !== "function" && !syntheticFixture) {
      throw new Error("Node 24.10+ is required for shadow parity (SQLite authorizer unavailable).");
    }
  }

  reserve() {
    if (this.outstanding >= this.settings.queue || Math.random() >= this.settings.sample) return false;
    this.outstanding++;
    return true;
  }

  release() { this.outstanding--; }

  delivered(job: ShadowJob) {
    this.queue.push(job);
    if (!this.draining) {
      this.draining = true;
      setImmediate(() => void this.drain().catch(() => undefined));
    }
  }

  private async drain() {
    while (this.queue.length) {
      const job = this.queue.shift()!;
      try {
        if (Date.now() < this.nextStart || this.busy) continue;
        const directory = await shadowDirectory(this.settings.roots, true);
        if (await shadowPaused(directory)) {
          await this.close();
          continue;
        }
        this.nextStart = Date.now() + this.settings.intervalMs;
        const record = await this.run(job, directory);
        if (record?.reason === "budget" || record?.reason === "worker") {
          this.nextStart = Date.now() + this.backoffMs();
        }
        if (record) await appendShadowRecord(directory, record);
      } catch {
        // An unavailable private journal or worker never changes the MCP result.
      } finally { this.release(); }
    }
    this.draining = false;
  }

  private startWorker() {
    const permission = process.allowedNodeEnvironmentFlags.has("--permission")
      ? "--permission" : "--experimental-permission";
    const readableRoots = [config.projectRoot, this.settings.vault,
      this.settings.env?.OBSIDIAN_SYNC_HEARTBEAT_FILE].filter(Boolean);
    const child = spawn(process.execPath, [
      permission, "--max-old-space-size=384",
      ...readableRoots.map(root => "--allow-fs-read=" + root),
      fileURLToPath(new URL("./workerBootstrap.js", import.meta.url)),
    ], {
      env: {
        // Windows requires SystemRoot for platform services. Pass no credentials.
        SystemRoot: process.env.SystemRoot,
        TZ: process.env.TZ,
        OBSIDIAN_VAULT_EXCLUDE_PATTERNS: this.settings.env?.OBSIDIAN_VAULT_EXCLUDE_PATTERNS,
        OBSIDIAN_SYNC_HEARTBEAT_FILE: this.settings.env?.OBSIDIAN_SYNC_HEARTBEAT_FILE,
        OBSIDIAN_CACHE_CONCURRENCY: this.settings.env?.OBSIDIAN_CACHE_CONCURRENCY,
        OPTIMIKE_VAULT_TIMEZONE: this.settings.env?.OPTIMIKE_VAULT_TIMEZONE,
        OPERON_TIMEZONE: this.settings.env?.OPERON_TIMEZONE,
        MCP_SHADOW_INTERNAL_WORKER: "1",
        MCP_SHADOW_INTERNAL_FIXTURE: this.syntheticFixture ? "1" : undefined,
        OBSIDIAN_RUNTIME_MODE: "headless-readonly",
        OBSIDIAN_VAULT: this.settings.vault,
        OBSIDIAN_CACHE_SOURCE: "filesystem",
        OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:",
        MCP_WRITE_MODE: "readonly",
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    child.on("error", () => undefined);
    this.starts++;
    if (child.pid) {
      try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); }
      catch { /* scheduling priority is advisory across platforms */ }
    }
    child.on("exit", code => {
      if (this.worker === child) this.worker = undefined;
      if (code === shadowStartupOrderExitCode) process.stderr.write(shadowStartupOrderError + "\n");
    });
    child.unref();
    child.channel?.unref();
    return child;
  }

  async run(job: ShadowJob, directory: string): Promise<ShadowRecord | undefined> {
    if (this.busy) return;
    const at = new Date().toISOString();
    const authenticate = await shadowAuthenticator(directory);
    if (this.busy) return;
    const argsJson = boundedJson(job.args);
    const argumentsHash = argsJson !== undefined
      ? authenticate("arguments", argsJson)
      : null;
    const failure = (reason: ShadowRecord["reason"]): ShadowRecord => ({
      at, tool: job.tool, argumentsHash, paths: [], categories: ["error"],
      reason, replica: unknownReplica,
    });
    if (argsJson === undefined || boundedJson(job.live) === undefined) {
      return failure("payload");
    }

    const warmWorker = this.worker?.connected ? this.worker : undefined;
    const worker = warmWorker ?? (this.worker = this.startWorker());
    const budget = warmWorker ? this.settings.budgetMs
      : this.settings.coldBudgetMs ?? this.settings.budgetMs;
    const id = randomUUID();
    this.busy = true;
    let settle!: () => void;
    this.settlement = new Promise<void>(resolve => { settle = resolve; });
    return new Promise(resolve => {
      let cancelled: "budget" | "worker" | "paused" | undefined;
      const finish = (record?: ShadowRecord) => {
        this.busy = false;
        settle();
        clearTimeout(deadline);
        clearTimeout(watchdog);
        clearInterval(pauseCheck);
        worker.off("message", receive);
        worker.off("close", closed);
        resolve(record);
      };
      const closed = () => {
        if (!cancelled) this.consecutiveTimeouts++;
        finish(cancelled === "paused" ? undefined : failure(cancelled ?? "worker"));
      };
      const stop = (reason: typeof cancelled) => {
        if (cancelled && reason !== "paused") return;
        cancelled = reason;
        if (reason === "worker") this.consecutiveTimeouts++;
        worker.kill("SIGKILL");
      };
      const receive = (reply: WorkerReply) => {
        if (reply?.id !== id) return;
        this.resources = reply.resources;
        if (cancelled) { finish(); return; }
        this.consecutiveTimeouts = 0;
        const { record } = reply;
        const paths = record.categories.includes("agreement") || this.settings.paths === "omit"
          ? [] : record.paths.slice(0, 4).map(path =>
            this.settings.paths === "clear" ? path : authenticate("path", path));
        finish({
          at, tool: job.tool, argumentsHash, paths,
          categories: record.categories, comparable: record.comparable,
          reason: record.reason, replica: record.replica,
        });
      };
      const deadline = setTimeout(() => {
        if (cancelled) return;
        cancelled = "budget";
        this.consecutiveTimeouts++;
        // Report the deadline now. The process remains busy until it has
        // unwound the request or finished its shared cache refresh.
        try { if (worker.connected) worker.send({ cancel: id }, () => {}); }
        catch { /* close handler owns worker exit */ }
        resolve(failure("budget"));
      }, budget);
      const watchdog = setTimeout(() => worker.kill("SIGKILL"),
        budget + Math.max(120_000, this.settings.coldBudgetMs ?? 0));
      const pauseCheck = setInterval(() => {
        void shadowPaused(directory).then(paused => { if (paused) stop("paused"); }, () => stop("paused"));
      }, 250);
      worker.on("message", receive);
      worker.once("close", closed);
      try { worker.send({ id, job }, error => { if (error) stop("worker"); }); }
      catch { stop("worker"); }
    });
  }

  private backoffMs() {
    const minimum = Math.max(1000, this.settings.intervalMs);
    return Math.min(Math.max(900_000, minimum), minimum *
      2 ** Math.min(this.consecutiveTimeouts, 10));
  }

  workStatus() {
    return { busy: this.busy, workerStarts: this.starts,
      timeouts: this.consecutiveTimeouts, backoffMs: this.backoffMs(), resources: this.resources };
  }

  async waitForIdle() { await this.settlement; }

  async close() {
    const worker = this.worker;
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
    // A standalone report or probe can await close as its last active work.
    worker.ref();
    worker.channel?.ref();
    await new Promise<void>(resolve => {
      worker.once("close", resolve);
      worker.kill("SIGKILL");
    });
  }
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

let configured: ShadowRunner | undefined;
function setting(name: string, fallback: number, low: number, high: number) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value >= low && value <= high ? value : fallback;
}

export function configuredShadowRunner() {
  if (process.env.MCP_SHADOW_PARITY !== "true" || config.obsidianRuntimeMode !== "live" ||
      !config.obsidianVaultPath) return undefined;
  if (configured) return configured;
  const vault = process.env.MCP_SHADOW_REPLICA || config.obsidianVaultPath;
  return configured = new ShadowRunner({
    vault,
    roots: [config.projectRoot, config.obsidianVaultPath, vault],
    sample: setting("MCP_SHADOW_SAMPLE_RATE", 0.05, 0, 1),
    queue: Math.floor(setting("MCP_SHADOW_QUEUE_SIZE", 4, 1, 32)),
    budgetMs: setting("MCP_SHADOW_BUDGET_MS", 5000, 100, 30000),
    coldBudgetMs: setting("MCP_SHADOW_COLD_BUDGET_MS", 120000, 100, 300000),
    intervalMs: setting("MCP_SHADOW_MIN_INTERVAL_MS", 15000, 1000, 3600000),
    paths: process.env.MCP_SHADOW_PATHS === "clear" ? "clear"
      : process.env.MCP_SHADOW_PATHS === "omit" ? "omit" : "hashed",
    env: {
      OBSIDIAN_VAULT_EXCLUDE_PATTERNS: process.env.OBSIDIAN_VAULT_EXCLUDE_PATTERNS,
      OBSIDIAN_SYNC_HEARTBEAT_FILE: config.upstreamSyncHeartbeatFile,
      OBSIDIAN_CACHE_CONCURRENCY: "1",
      OPTIMIKE_VAULT_TIMEZONE: process.env.OPTIMIKE_VAULT_TIMEZONE,
      OPERON_TIMEZONE: config.operonTimeZone,
    },
  });
}

export function isShadowTool(value: unknown): value is string {
  return typeof value === "string" && shadowTools.has(value);
}
