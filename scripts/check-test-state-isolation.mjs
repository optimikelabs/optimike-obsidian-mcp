#!/usr/bin/env node
// Keeps tests and trials out of the user's real state directory, where every profile (vault or port) leaves one
// durable journal per family.
//
//   node scripts/check-test-state-isolation.mjs                 each script that starts the runtime isolates its state
//   node scripts/check-test-state-isolation.mjs --after-tests   on a fresh machine (CI), the suites left no state behind
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const STARTS_RUNTIME = /dist["'\/,\s]+(?:index|stdio-proxy)\.js|\bcreateGoverned\w*Runtime\(/u;
const ISOLATES_STATE = /^import .*test-support\/isolated-state\.mjs["'];?|LOCALAPPDATA/mu;
/** Scripts that name the entry points without running a trial of them. */
const NOT_A_TRIAL = new Set([
  "check-test-state-isolation.mjs",
  "lab.mjs", // runs in its own containers, HOME is /state
  "make-executable.mjs", // build step
  "replay-mcp.mjs", // runs in the judge image with a private HOME
  "run-http.mjs", // starts the user's own server
  "score-tool-routing-evals.mjs", // reads the catalog
  "test-doc-contract.mjs", // reads the documentation
  "test-package-contents.mjs", // reads the package
]);

function scripts(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : scripts(file);
    return entry.name.endsWith(".mjs") ? [file] : [];
  });
}

if (process.argv.includes("--after-tests")) {
  // The same places as src/config/index.ts, and the fallback of a child started without either variable.
  const states = [process.env.LOCALAPPDATA, process.env.XDG_STATE_HOME, path.join(os.homedir(), ".local", "state")]
    .filter(Boolean).map((base) => path.join(base, "optimike-obsidian-mcp"));
  const left = states.filter(existsSync).flatMap((directory) =>
    readdirSync(directory).map((name) => path.join(directory, name)));
  if (left.length > 0) {
    console.error(`The tests wrote ${left.length} file(s) in the default state directory:\n${left.slice(0, 20).join("\n")}`);
    process.exit(1);
  }
  console.log("PASS: the tests left nothing in the default state directory");
} else {
  const exposed = scripts(root)
    .filter((file) => !NOT_A_TRIAL.has(path.basename(file)))
    .filter((file) => {
      const source = readFileSync(file, "utf8");
      return STARTS_RUNTIME.test(source) && !ISOLATES_STATE.test(source);
    })
    .map((file) => path.relative(root, file).replaceAll("\\", "/"));
  if (exposed.length > 0) {
    console.error(`These scripts start the runtime in the user's real state directory. Import test-support/isolated-state.mjs first, ` +
      `and spread isolatedStateEnv() into any child environment built without process.env:\n${exposed.join("\n")}`);
    process.exit(1);
  }
  console.log("PASS: every script that starts the runtime isolates its state");
}
