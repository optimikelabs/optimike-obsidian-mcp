#!/usr/bin/env node
// Write-perimeter race: the "sync client" side. Renames a directory back and
// forth as fast as possible until the stop file appears, then restores it.
// It imitates a client applying a folder move; it is not Obsidian Sync.
//   node racer.mjs --from V/Agents --to V/Out/Agents --stop F --out result.json
import { existsSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, value, index, all) => {
  if (value.startsWith("--")) acc.push([value.slice(2), all[index + 1]]);
  return acc;
}, []));
const from = path.resolve(args.from);
const to = path.resolve(args.to);
mkdirSync(path.dirname(to), { recursive: true });
const result = { role: "racer", platform: process.platform, from, to, attempts: 0, renamed: 0, errors: {}, restoreError: null };
const deadline = Date.now() + Number(args["max-ms"] ?? 120000);
if (args.ready) writeFileSync(args.ready, "ready");
let i = 0;
while (!existsSync(args.stop) && Date.now() < deadline) {
  result.attempts++;
  try {
    renameSync(from, to);
    // Always bring the directory back, or the race stops after one move.
    for (let retry = 0; ; retry++) {
      try { renameSync(to, from); break; } catch (error) {
        result.errors[`back:${error.code}`] = (result.errors[`back:${error.code}`] ?? 0) + 1;
        if (retry > 100000 || (error.code !== "EPERM" && error.code !== "EBUSY" && error.code !== "EACCES")) break;
      }
    }
    result.renamed++;
  } catch (error) {
    result.errors[error.code] = (result.errors[error.code] ?? 0) + 1;
  }
  // Check the stop file only every 64 renames to keep the loop tight.
  if (++i % 64 !== 0) continue;
}
if (!existsSync(from) && existsSync(to)) {
  try { renameSync(to, from); } catch (error) { result.restoreError = error.code; }
}
writeFileSync(args.out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
