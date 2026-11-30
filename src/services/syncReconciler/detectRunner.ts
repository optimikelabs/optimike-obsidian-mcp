import { Worker } from "node:worker_threads";
import { detectOverwrites, prepareRepair, type DetectionInput, type Finding, type RepairProposal } from "./detect.js";

export type SerializedInput = Omit<DetectionInput, "serverDevices"> & { serverDevices: string[] };

export type DetectionResult = {
  findings: Finding[];
  head: { uid: number; sha256: string | null } | null;
  publishedOperations: string[];
  repair: RepairProposal | null;
};

export type WorkerReply = { id: number; ok: true; result: DetectionResult } | { id: number; ok: false; error: string };

export interface DetectionRunner {
  run(input: DetectionInput): Promise<DetectionResult>;
  close(): void;
}

/** Runs detection in the calling thread (tests and tools). */
export const inlineRunner: DetectionRunner = {
  async run(input) {
    const detection = detectOverwrites(input);
    const repair = prepareRepair(input, detection);
    return {
      findings: detection.findings,
      head: detection.head ? { uid: detection.head.uid, sha256: detection.head.sha256 } : null,
      publishedOperations: [...detection.publishedOperations],
      repair: repair ?? null,
    };
  },
  close() {},
};

/**
 * One worker thread, one job at a time, with a deadline and a heap limit. A job
 * that exceeds them is abandoned and the worker replaced: a check never blocks
 * the MCP event loop for its duration.
 */
export class WorkerDetectionRunner implements DetectionRunner {
  private worker?: Worker;
  private next = 1;

  constructor(private readonly options: { timeoutMs?: number; maxHeapMb?: number } = {}) {}

  private spawn(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./detectWorker.js", import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: this.options.maxHeapMb ?? 256 },
    });
    worker.unref();
    worker.on("exit", () => { if (this.worker === worker) this.worker = undefined; });
    worker.on("error", () => { if (this.worker === worker) this.worker = undefined; });
    this.worker = worker;
    return worker;
  }

  run(input: DetectionInput): Promise<DetectionResult> {
    const worker = this.spawn();
    const id = this.next++;
    const serialized: SerializedInput = { ...input, serverDevices: [...input.serverDevices] };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        void worker.terminate();
        reject(new Error("Sync reconciliation exceeded its time budget."));
      }, this.options.timeoutMs ?? 20_000);
      const onMessage = (reply: WorkerReply) => {
        if (reply.id !== id) return;
        cleanup();
        if (reply.ok) resolve(reply.result);
        else reject(new Error(reply.error));
      };
      const onExit = () => { cleanup(); reject(new Error("Sync reconciliation worker stopped.")); };
      const cleanup = () => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("exit", onExit);
      };
      worker.on("message", onMessage);
      worker.on("exit", onExit);
      worker.postMessage({ id, input: serialized });
    });
  }

  close(): void {
    void this.worker?.terminate();
    this.worker = undefined;
  }
}
