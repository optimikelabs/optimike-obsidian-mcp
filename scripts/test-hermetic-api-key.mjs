import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hermeticApiKey } from "./test-support/hermetic-api-key.mjs";

// Six scripts borrow OBSIDIAN_API_KEY for one import and rely on the returned function to put the variable back
// exactly: removed when it was absent, empty when it was empty, its own value when it was real. A restoration that
// leaves the borrowed key (or drops an empty one) changes what every later step of those scripts, and every child they
// start, sees. Each case checks the variable in this process and in a child started after the restoration.
const NAME = "OBSIDIAN_API_KEY";
const original = Object.hasOwn(process.env, NAME) ? process.env[NAME] : undefined;
const BORROWED = "hermetic-borrowed-key";

function childView() {
  const run = spawnSync(process.execPath, ["-e",
    `process.stdout.write(JSON.stringify({ has: Object.hasOwn(process.env, ${JSON.stringify(NAME)}), value: process.env[${JSON.stringify(NAME)}] ?? null }))`,
  ], { env: process.env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

let cases = 0;
try {
  for (const [label, start, during] of [
    ["absent", undefined, BORROWED],
    ["empty", "", BORROWED],
    ["real", "witness-real-key", "witness-real-key"],
  ]) {
    if (start === undefined) delete process.env[NAME]; else process.env[NAME] = start;
    const restore = hermeticApiKey(BORROWED);
    assert.equal(process.env[NAME], during, `${label}: value while borrowed`);
    restore();
    assert.equal(Object.hasOwn(process.env, NAME), start !== undefined, `${label}: presence after restoration`);
    assert.equal(process.env[NAME], start, `${label}: value after restoration`);
    assert.deepEqual(childView(), { has: start !== undefined, value: start ?? null }, `${label}: child started after restoration`);
    cases += 1;
  }
} finally {
  if (original === undefined) delete process.env[NAME]; else process.env[NAME] = original;
}
console.log(`hermetic API key restoration: ${cases} cases passed`);
