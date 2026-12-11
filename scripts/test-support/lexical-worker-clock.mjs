// Gives a test control of the lexical search workers of a server process.
// Main thread: the idle expiry of each worker runs on a virtual clock that only
// /advance moves, and each lexical worker's start, stop request and exit is
// recorded. Worker threads: the first read of a note under LEXICAL_GATE_DIR
// waits until the test releases that worker. A loopback HTTP endpoint, written
// to LEXICAL_CLOCK_FILE before the server starts, serves both sides.
import { once } from "node:events";
import fs, { writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import workerThreads, { isMainThread, threadId } from "node:worker_threads";

if (isMainThread && process.env.LEXICAL_CLOCK_FILE) {
  let now = 0;
  const timers = new Set();
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = function (callback, ms, ...args) {
    if (callback?.name !== "expireIdleSearchWorker") return nativeSetTimeout(callback, ms, ...args);
    const timer = { due: now + ms, run: () => callback(...args), unref: () => timer, ref: () => timer };
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = function (timer) {
    if (!timers.delete(timer)) nativeClearTimeout(timer);
  };

  const workers = [];
  const exitWaiters = new Map();
  const NativeWorker = workerThreads.Worker;
  workerThreads.Worker = class extends NativeWorker {
    constructor(url, options) {
      super(url, options);
      if (!String(url).endsWith("/headlessVaultSearchWorker.js")) return;
      const record = { thread: this.threadId, stopRequested: false, exited: false };
      workers.push(record);
      this.once("exit", () => {
        record.exited = true;
        for (const resolve of exitWaiters.get(record.thread) ?? []) resolve();
      });
      const terminate = this.terminate.bind(this);
      this.terminate = () => {
        record.stopRequested = true;
        return terminate();
      };
    }
  };
  syncBuiltinESMExports();

  const gates = new Map();
  const gateWaiters = [];
  const json = (response, body) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const thread = Number(url.searchParams.get("thread"));
    if (url.pathname === "/advance") {
      now += Number(url.searchParams.get("ms"));
      for (const timer of [...timers].sort((a, b) => a.due - b.due)) {
        if (timer.due > now || !timers.delete(timer)) continue;
        timer.run();
      }
      return json(response, { workers });
    }
    if (url.pathname === "/workers") return json(response, { workers });
    if (url.pathname === "/exit") {
      const record = workers.find(worker => worker.thread === thread);
      if (record?.exited) return json(response, { workers });
      exitWaiters.set(thread, [...exitWaiters.get(thread) ?? [], () => json(response, { workers })]);
      return;
    }
    if (url.pathname === "/gate") {
      gates.set(thread, () => json(response, {}));
      for (const waiter of gateWaiters.splice(0)) if (!waiter()) gateWaiters.push(waiter);
      return;
    }
    if (url.pathname === "/gated") {
      // Answers once a worker waits at the gate; thread=0 accepts any worker.
      const waiting = () => {
        const held = [...gates.keys()];
        if (thread ? !gates.has(thread) : held.length < Number(url.searchParams.get("count") ?? 1)) return false;
        json(response, { threads: held });
        return true;
      };
      if (!waiting()) gateWaiters.push(waiting);
      return;
    }
    if (url.pathname === "/release") {
      gates.get(thread)?.();
      gates.delete(thread);
      return json(response, {});
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  process.env.LEXICAL_CLOCK_URL = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(process.env.LEXICAL_CLOCK_FILE, process.env.LEXICAL_CLOCK_URL);
}

if (!isMainThread && process.env.LEXICAL_CLOCK_URL && process.env.LEXICAL_GATE_DIR) {
  const gateDir = path.resolve(process.env.LEXICAL_GATE_DIR);
  const opened = new Set();
  const open = fs.promises.open;
  fs.promises.open = async (entry, ...args) => {
    const file = path.resolve(String(entry));
    const relative = path.relative(gateDir, file);
    if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep) && relative !== ".." && !opened.has(file)) {
      opened.add(file);
      await new Promise((resolve, reject) => {
        get(`${process.env.LEXICAL_CLOCK_URL}/gate?thread=${threadId}`, response => {
          response.resume();
          response.once("end", resolve);
        }).on("error", reject);
      });
    }
    return open(entry, ...args);
  };
  syncBuiltinESMExports();
}
