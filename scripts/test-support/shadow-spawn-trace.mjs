import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

if (process.env.SHADOW_TEST_CAPTURE_WINDOW === "1") {
  // Force the server's clock to disagree with the driver even on hosts that
  // don't reproduce the sub-millisecond Windows skew.
  const now = Date.now;
  Date.now = () => now() - 1000;
  const { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
  const start = StdioServerTransport.prototype.start;
  const send = StdioServerTransport.prototype.send;
  const starts = new Map();
  StdioServerTransport.prototype.start = function () {
    const receive = this.onmessage;
    this.onmessage = (message, extra) => {
      if (message.method === "tools/call") starts.set(message.id, Date.now());
      return receive?.(message, extra);
    };
    return start.call(this);
  };
  StdioServerTransport.prototype.send = function (message, options) {
    if (!("result" in message) || !starts.has(message.id)) return send.call(this, message, options);
    const startedAt = starts.get(message.id);
    starts.delete(message.id);
    return send.call(this, { ...message, shadowTestWindow: { startedAt, endedAt: Date.now() } }, options);
  };
}

// Observe actual starts, and simulate faults only in the worker subprocess.
if (process.env.SHADOW_TEST_NO_AUTHORIZER) delete DatabaseSync.prototype.setAuthorizer;

const fault = process.env.SHADOW_TEST_FAULT;
if (fault === "block" || fault === "crash") {
  // Drive the replay deadline from the wire test. Child scheduling and
  // machine load cannot make a crash look like a timeout.
  const realTimeout = globalThis.setTimeout;
  let expire;
  let expired = false;
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms !== 1200) return realTimeout(callback, ms, ...args);
    const deadline = realTimeout(() => {}, 30_000).unref();
    if (expired) queueMicrotask(() => callback(...args));
    else expire = () => callback(...args);
    return deadline;
  };
  if (fault === "block") process.on("message", message => {
    if (message !== "expire shadow replay") return;
    expired = true;
    expire?.();
  });
}
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const original = childProcess.spawn;
const launch = fileURLToPath(new URL("./shadow-worker-fault.mjs", import.meta.url));
childProcess.spawn = function (command, args, options) {
  if (!args?.at(-1)?.endsWith("workerBootstrap.js")) return original(command, args, options);
  mkdirSync(process.env.SHADOW_TEST_TRACE, { recursive: true });
  writeFileSync(path.join(process.env.SHADOW_TEST_TRACE, "worker"), "started");
  if (process.env.SHADOW_TEST_FAULT) {
    const bootstrap = args.at(-1);
    args = [...args.slice(0, -1), "--allow-fs-read=" + launch, launch];
    options = { ...options, env: { ...options.env, SHADOW_TEST_FAULT: process.env.SHADOW_TEST_FAULT,
      // The capture worker runs the real bootstrap and the client module it loads.
      ...(fault === "capture" && { SHADOW_TEST_BOOTSTRAP: bootstrap,
        SHADOW_TEST_CLIENT: import.meta.resolve("@modelcontextprotocol/client") }) } };
  }
  const child = original(command, args, options);
  if (fault === "block") child.on("message", message => {
    if (message === "blocked") process.send?.("worker blocked");
  });
  if (fault === "capture") child.on("message", message => {
    if (message?.shadowTestCapture) {
      appendFileSync(path.join(process.env.SHADOW_TEST_TRACE, "capture.jsonl"), JSON.stringify(message.shadowTestCapture) + "\n");
    }
  });
  if (fault === "crash") child.once("exit", code => {
    writeFileSync(path.join(process.env.SHADOW_TEST_TRACE, "worker-exit"), String(code));
  });
  return child;
};
// The fixture tests protocol and deadlines even when the shared test host is
// saturated. The benchmark keeps the production scheduling priority.
require("node:os").setPriority = () => {};
syncBuiltinESMExports();
