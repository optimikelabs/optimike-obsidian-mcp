// Empirically tests whether worker_threads (maxOldGenerationSizeMb: 256) survives ONNX q8 load,
// whether worker.terminate() releases native ONNX RSS back to OS, and whether a 2nd cycle leaks/grows RSS!
import { Worker } from "node:worker_threads";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { readProcMem } from "./onnx-encoder.mjs";

const W = path.resolve(process.env.HOME, "neonsem-2026-12-07");
const childPath = path.join(W, "bench/probe-worker-rss-child.mjs");

async function runWorkerCycle(label) {
  const before = readProcMem();
  const w = new Worker(childPath, { resourceLimits: { maxOldGenerationSizeMb: 256 } });
  const msg = await new Promise((resolve, reject) => {
    w.once("message", resolve);
    w.once("error", reject);
  });
  const whileAlive = readProcMem();
  await w.terminate();
  await delay(1000);
  const afterTerminate1s = readProcMem();
  return { label, before, workerReported: msg.mem, whileAlive, afterTerminate1s };
}

const cycle1 = await runWorkerCycle("worker_thread_cycle_1");
const cycle2 = await runWorkerCycle("worker_thread_cycle_2");

// Compare with short-lived child_process (OS process exit reclaims 100% of native RSS)
const parentBeforeChild = readProcMem();
const childOut = await new Promise((resolve, reject) => {
  execFile(process.execPath, [childPath], {
    env: { ...process.env, HF_HOME: path.join(W, "hf-cache"), NODE_PATH: path.join(W, "node_modules") },
  }, (err, stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve(JSON.parse(stdout.trim())));
});
const parentAfterChild = readProcMem();

console.log(JSON.stringify({
  workerThreadTests: [cycle1, cycle2],
  childProcessTest: { parentBeforeChild, childPeakMem: childOut.mem, parentAfterChild },
}, null, 2));
