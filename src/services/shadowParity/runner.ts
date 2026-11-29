import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { config } from "../../config/index.js";
import { appendShadowRecord, shadowDirectory, shadowPaused } from "./journal.js";
import { maxPayloadBytes, shadowTools, unknownReplica, type ShadowJob, type ShadowRecord } from "./contract.js";

type Settings = {
  vault: string;
  roots: string[];
  sample: number;
  queue: number;
  budgetMs: number;
  coldBudgetMs?: number;
  intervalMs: number;
  env?: NodeJS.ProcessEnv;
};

type WorkerReply = { id: string; record: ShadowRecord };

export class ShadowRunner {
  private worker?: ChildProcess;
  private outstanding = 0;
  private draining = false;
  private nextStart = 0;
  private readonly queue: ShadowJob[] = [];

  constructor(private readonly settings: Settings) {}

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
        if (Date.now() < this.nextStart) continue;
        const directory = await shadowDirectory(this.settings.roots, true);
        if (await shadowPaused(directory)) {
          await this.close();
          continue;
        }
        this.nextStart = Date.now() + this.settings.intervalMs;
        const record = await this.run(job, directory);
        if (record?.reason === "budget" || record?.reason === "worker") {
          this.nextStart = Date.now() + this.settings.intervalMs;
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
      fileURLToPath(new URL("./worker.js", import.meta.url)),
    ], {
      env: {
        // Windows requires SystemRoot for platform services. Pass no credentials.
        SystemRoot: process.env.SystemRoot,
        TZ: process.env.TZ,
        ...this.settings.env,
        MCP_SHADOW_INTERNAL_WORKER: "1",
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
    child.on("exit", () => { if (this.worker === child) this.worker = undefined; });
    child.unref();
    child.channel?.unref();
    return child;
  }

  async run(job: ShadowJob, directory: string): Promise<ShadowRecord | undefined> {
    const at = new Date().toISOString();
    const argsJson = boundedJson(job.args);
    const argumentsHash = argsJson !== undefined
      ? createHash("sha256").update(argsJson).digest("hex")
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
    return new Promise(resolve => {
      let cancelled: "budget" | "worker" | "paused" | undefined;
      const finish = (record?: ShadowRecord) => {
        clearTimeout(deadline);
        clearInterval(pauseCheck);
        worker.off("message", receive);
        worker.off("close", closed);
        resolve(record);
      };
      const closed = () => finish(cancelled === "paused" ? undefined : failure(cancelled ?? "worker"));
      const stop = (reason: typeof cancelled) => {
        if (cancelled) return;
        cancelled = reason;
        worker.kill("SIGKILL");
      };
      const receive = (reply: WorkerReply) => {
        if (reply?.id === id && !cancelled) finish({ ...reply.record, at, argumentsHash });
      };
      const deadline = setTimeout(() => stop("budget"), budget);
      const pauseCheck = setInterval(() => {
        void shadowPaused(directory).then(paused => { if (paused) stop("paused"); }, () => stop("paused"));
      }, 250);
      worker.on("message", receive);
      worker.once("close", closed);
      try { worker.send({ id, job }, error => { if (error) stop("worker"); }); }
      catch { stop("worker"); }
    });
  }

  async close() {
    const worker = this.worker;
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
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
    env: {
      OBSIDIAN_VAULT_EXCLUDE_PATTERNS: process.env.OBSIDIAN_VAULT_EXCLUDE_PATTERNS,
      OBSIDIAN_SYNC_HEARTBEAT_FILE: config.upstreamSyncHeartbeatFile,
      OBSIDIAN_CACHE_CONCURRENCY: "1",
      OPERON_TIMEZONE: config.operonTimeZone,
    },
  });
}

export function isShadowTool(value: unknown): value is string {
  return typeof value === "string" && shadowTools.has(value);
}
