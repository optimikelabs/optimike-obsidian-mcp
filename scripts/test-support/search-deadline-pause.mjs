// Preloaded with --import into search-deadline-pause-probe.mjs and so into its lexical search workers. Each worker
// holds its first job until SEARCH_PAUSE_HOLD_MS after SEARCH_PAUSE_START (process.hrtime, in ns), then lets it scan,
// and appends each step to SEARCH_PAUSE_LOG. Clocks and timers stay native.
import { appendFileSync } from "node:fs";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

if (!isMainThread && workerData?.indexBudgetBytes) {
  const name = workerData.indexBudgetBytes === 256 * 1024 * 1024 ? "primary" : "overflow";
  const elapsed = () => Number(process.hrtime.bigint() - BigInt(process.env.SEARCH_PAUSE_START)) / 1e6;
  const log = event => appendFileSync(process.env.SEARCH_PAUSE_LOG, JSON.stringify({ name, event, at: elapsed() }) + "\n");
  parentPort.once("message", job => {
    log("received");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Number(process.env.SEARCH_PAUSE_HOLD_MS) - elapsed()));
    log("scan stop=" + Atomics.load(job.stop, 0));
  });
}
