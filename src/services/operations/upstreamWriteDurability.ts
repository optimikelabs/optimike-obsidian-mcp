import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { readCompletedSyncPass } from "../upstreamSyncEvidence.js";
import type { UpstreamDurabilitySummary } from "./contract.js";
import type { Effect } from "./upstreamWriteEffect.js";
import type { ObservationRequest, ObservationReply, ObservationWrite } from "./upstreamWriteObservationWorker.js";
import type { DurabilityImage, ObsidianNoteReplaceJournal } from "./obsidianNoteReplaceJournal.js";

type Pull = NonNullable<Awaited<ReturnType<typeof readCompletedSyncPass>>>;
type Observation = { sha256?: string; content?: string };
const RECENT_WINDOW_SECONDS = 24 * 60 * 60;

export class UpstreamWriteDurability {
  private scanning?: Promise<void>;
  private writer?: Worker;
  private closed = false;

  constructor(
    private readonly journal: ObsidianNoteReplaceJournal,
    private readonly binding: string,
    private readonly readPass: () => Promise<Pull | undefined>,
    private readonly observe: (path: string) => Promise<Observation>,
    private readonly now = Date.now,
  ) {}

  close() {
    this.closed = true;
    if (this.writer) void this.writer.terminate();
  }

  summary(): UpstreamDurabilitySummary {
    return {
      ...this.journal.recentUpstreamObservations(this.binding,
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
    const rows: ObservationWrite[] = [];
    for (const image of this.journal.upstreamDurabilityQueue(this.binding, pass)) {
      await yieldEventLoop();
      if (this.closed) return;
      try {
        const current = await this.observe(image.path);
        if (this.closed) return;
        const result = await this.evaluateLineage(image, current);
        const status = result === "present" ? "present_after_sync_pass"
          : result === "degraded" ? "degraded_after_sync_pass"
          : result === "reverted" ? "evicted_upstream" : "unknown";
        const reason = result === "cancelled" ? "reverted_by_server"
          : current.content === undefined ? "path_missing"
          : result === "modified" ? "modified_by_other"
          : result === "ambiguous" ? "effect_inconclusive" : undefined;
        rows.push({ id: image.operationId, status, reason });
      } catch (error) {
        const reason = error instanceof RangeError ? error.message
          : (error as { details?: { reasonCode?: string } })?.details?.reasonCode;
        if (reason && ["size_budget", "diff_budget", "frontmatter_budget", "invalid_frontmatter", "lineage_budget"].includes(reason)) {
          rows.push({ id: image.operationId, status: "unknown", reason });
        }
        // An inaccessible or racing read is retried without discarding the evidence.
      }
    }
    if (this.closed || !rows.length) return;
    const after = await this.readPass();
    if (this.closed || after?.startedAt !== pass.startedAt || after?.completedAt !== pass.completedAt) return;
    await this.request({ kind: "persist", pull: pass.completedAt, observedAt: new Date(this.now()).toISOString(), rows });
  }

  private request(batch: ObservationRequest): Promise<ObservationReply & { ok: true }> {
    if (!this.writer) {
      const worker = new Worker(new URL("./upstreamWriteObservationWorker.js", import.meta.url),
        { workerData: { databasePath: this.journal.databasePath },
          execArgv: process.execArgv.filter(arg => !arg.startsWith("--input-type")) });
      // Worker errors are followed by exit, which clears the cached worker.
      worker.on("error", () => {});
      worker.once("exit", () => { if (this.writer === worker) this.writer = undefined; });
      this.writer = worker;
    }
    const worker = this.writer;
    worker.ref();
    return new Promise((resolve, reject) => {
      function finish(reply: ObservationReply) {
        worker.off("message", done);
        worker.off("exit", exited);
        worker.unref();
        if (reply.ok) resolve(reply);
        else reject(reply.reason ? new RangeError(reply.reason) : new Error("The upstream observation worker failed."));
      }
      const done = (reply: ObservationReply) => finish(reply);
      const exited = () => finish({ ok: this.closed });
      worker.once("message", done);
      worker.once("exit", exited);
      worker.postMessage(batch);
    });
  }

  private async evaluate(image: DurabilityImage, sha256: string | undefined, content: string): Promise<Effect> {
    if (sha256 === image.afterHash && image.before !== null) return "present";
    if (sha256 === image.beforeHash) return "reverted";
    return (await this.request({ kind: "evaluate", image, sha256, content })).effect ?? "ambiguous";
  }

  private async connects(earlier: DurabilityImage, later: DurabilityImage): Promise<boolean> {
    return later.before !== null && await this.evaluate(earlier, later.beforeHash, later.before) === "present";
  }

  private async evaluateLineage(image: DurabilityImage, current: Observation): Promise<Effect | "cancelled"> {
    const original = current.content === undefined ? "ambiguous" : await this.evaluate(image, current.sha256, current.content);
    if (original === "present") return original;
    const later = this.journal.relatedFilesystemImages(this.binding, image, false);
    if (later.some(next => next.reverts === image.operationId)) return "cancelled";
    if (current.content === undefined) return "ambiguous";
    if (later.length > 8) throw new RangeError("lineage_budget");
    let latest = image;
    let sawReversion = original === "reverted";
    for (const successor of later) {
      await yieldEventLoop();
      if (this.closed) return "ambiguous";
      if (successor.reverts === latest.operationId) return "cancelled";
      if (!await this.connects(latest, successor)) continue;
      latest = successor;
      const result = await this.evaluate(latest, current.sha256, current.content);
      if (result === "present" || result === "degraded") return result;
      sawReversion ||= result === "reverted";
    }
    if (original === "degraded") return original;
    if (sawReversion) return "reverted";
    // The changed context of an insertion may itself have belonged to an
    // earlier server write. Walk exact or demonstrably surviving predecessors.
    let earliest = image;
    const earlier = this.journal.relatedFilesystemImages(this.binding, image, true);
    if (earlier.length > 8) throw new RangeError("lineage_budget");
    for (const predecessor of earlier) {
      await yieldEventLoop();
      if (this.closed) return "ambiguous";
      if (!await this.connects(predecessor, earliest)) continue;
      earliest = predecessor;
      if (await this.evaluate(earliest, current.sha256, current.content) === "reverted") return "reverted";
    }
    return original;
  }
}
