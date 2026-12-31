import { Worker } from "node:worker_threads";
import type { ExactMatches, ExactSearchWork } from "./headlessExactSearch.js";

/**
 * Runs the regex of one search in a thread of its own. A regex that never ends
 * then costs that search its time budget, instead of blocking the whole server.
 */
export class RegexMatcher {
  private worker: Worker | undefined;
  // The worker answers in the order of the questions.
  private readonly waiting: { resolve: (matches: ExactMatches) => void; reject: (error: Error) => void }[] = [];

  constructor(private readonly work: Omit<ExactSearchWork, "texts">) {}

  match(content: string): Promise<ExactMatches> {
    const worker = this.worker ??= this.start();
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      worker.postMessage({ ...this.work, texts: [content] } satisfies ExactSearchWork);
    });
  }

  close(): void {
    void this.worker?.terminate();
  }

  private start(): Worker {
    const worker = new Worker(new URL("./headlessExactSearchWorker.js", import.meta.url));
    const fail = () => {
      if (this.worker === worker) this.worker = undefined;
      for (const { reject } of this.waiting.splice(0)) reject(new Error("The regex worker stopped."));
    };
    worker.on("message", ([matches]: [ExactMatches]) => this.waiting.shift()?.resolve(matches));
    worker.once("error", fail);
    worker.once("exit", fail);
    return worker;
  }
}
