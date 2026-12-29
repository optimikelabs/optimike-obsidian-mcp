// Gives a test control of the lexical search workers of a server process.
// Main thread: the idle expiry of each lexical and semantic worker runs on a
// virtual clock that only /advance moves; /virtual?names= sets which named
// timers do (a search's wait for the primary worker or its deadline, for
// example), and /timer waits until a named timer was armed or cleared a given
// number of times. Each lexical worker's start, jobs, stop flag, stop request
// and exit is recorded, as is each semantic worker's start and stop request. Worker threads: the first read of a note under LEXICAL_GATE_DIR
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
  let virtual = new Set(["expireIdleSearchWorker", "expireIdleSemanticWorker", "warmHeadlessSearch"]);
  // Named timers armed and cleared before they ran, virtual or not.
  const counts = new Map();
  const countWaiters = [];
  const count = (name, key) => {
    const entry = counts.get(name) ?? { armed: 0, cleared: 0 };
    entry[key]++;
    counts.set(name, entry);
    for (const waiter of countWaiters.splice(0)) if (!waiter()) countWaiters.push(waiter);
  };
  const pending = new Map();
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = function (callback, ms, ...args) {
    const name = callback?.name;
    if (!name) return nativeSetTimeout(callback, ms, ...args);
    count(name, "armed");
    if (!virtual.has(name)) {
      const handle = nativeSetTimeout(function () {
        pending.delete(handle);
        return callback.apply(this, arguments);
      }, ms, ...args);
      pending.set(handle, name);
      return handle;
    }
    const timer = { due: now + ms, run: () => callback(...args), unref: () => timer, ref: () => timer };
    timers.add(timer);
    pending.set(timer, name);
    return timer;
  };
  globalThis.clearTimeout = function (timer) {
    const name = pending.get(timer);
    if (pending.delete(timer)) count(name, "cleared");
    if (!timers.delete(timer)) nativeClearTimeout(timer);
  };

  const workers = [];
  const semantic = [];
  const stops = new Map();
  const exitWaiters = new Map();
  const NativeWorker = workerThreads.Worker;
  workerThreads.Worker = class extends NativeWorker {
    constructor(url, options) {
      super(url, options);
      const lexical = String(url).endsWith("/headlessVaultSearchWorker.js");
      if (!lexical && !String(url).endsWith("/headlessHybridSearchWorker.js")) return;
      const record = { thread: this.threadId, stopRequested: false, exited: false, ...(lexical && { jobs: 0 }) };
      (lexical ? workers : semantic).push(record);
      this.once("exit", () => {
        record.exited = true;
        for (const resolve of exitWaiters.get(record.thread) ?? []) resolve();
      });
      const terminate = this.terminate.bind(this);
      this.terminate = () => {
        record.stopRequested = true;
        return terminate();
      };
      if (!lexical) return;
      const post = this.postMessage.bind(this);
      this.postMessage = (job, ...args) => {
        if (job?.stop instanceof Int32Array) {
          record.jobs++;
          stops.set(record.thread, job.stop);
        }
        return post(job, ...args);
      };
    }
  };
  syncBuiltinESMExports();
  // The stop flag of each worker's last job: 0 running, 1 cancelled, 2 deadline.
  const state = () => ({
    workers: workers.map(record => ({ ...record, stop: stops.has(record.thread) ? Atomics.load(stops.get(record.thread), 0) : undefined })),
    semantic,
  });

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
        pending.delete(timer);
        timer.run();
      }
      return json(response, state());
    }
    if (url.pathname === "/workers") return json(response, state());
    if (url.pathname === "/virtual") {
      virtual = new Set(url.searchParams.get("names").split(",").filter(Boolean));
      return json(response, {});
    }
    if (url.pathname === "/timer") {
      // Answers once the named timer was armed and cleared at least as many times as asked.
      const name = url.searchParams.get("name");
      const ready = () => {
        const entry = counts.get(name) ?? { armed: 0, cleared: 0 };
        if (entry.armed < Number(url.searchParams.get("armed") ?? 0) ||
            entry.cleared < Number(url.searchParams.get("cleared") ?? 0)) return false;
        json(response, entry);
        return true;
      };
      if (!ready()) countWaiters.push(ready);
      return;
    }
    if (url.pathname === "/exit") {
      const record = workers.find(worker => worker.thread === thread);
      if (record?.exited) return json(response, state());
      exitWaiters.set(thread, [...exitWaiters.get(thread) ?? [], () => json(response, state())]);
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
