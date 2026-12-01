import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Observe actual starts, and simulate faults only in the worker subprocess.
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const original = childProcess.spawn;
const launch = fileURLToPath(new URL("./shadow-worker-fault.mjs", import.meta.url));
childProcess.spawn = function (command, args, options) {
  if (!args?.at(-1)?.endsWith("workerBootstrap.js")) return original(command, args, options);
  mkdirSync(process.env.SHADOW_TEST_TRACE, { recursive: true });
  writeFileSync(path.join(process.env.SHADOW_TEST_TRACE, "worker"), "started");
  if (process.env.SHADOW_TEST_FAULT) {
    args = [...args.slice(0, -1), launch];
    options = { ...options, env: { ...options.env, SHADOW_TEST_FAULT: process.env.SHADOW_TEST_FAULT } };
  }
  return original(command, args, options);
};
// The fixture tests protocol and deadlines even when the shared test host is
// saturated. The benchmark keeps the production scheduling priority.
require("node:os").setPriority = () => {};
syncBuiltinESMExports();
