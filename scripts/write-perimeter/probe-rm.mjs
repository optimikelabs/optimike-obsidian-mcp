#!/usr/bin/env node
// Sync-effect probe: the exact folder deletion call of obsidian-headless 0.0.14
// (adapter.rmdir -> fs.promises.rm(path, { maxRetries: 5, recursive: true })),
// run against an EMPTY directory that a mechanism protects.
//   node probe-rm.mjs <directory> <out.json>
import { rm } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
const [directory, out] = process.argv.slice(2);
let result = "ok";
try { await rm(directory, { maxRetries: 5, recursive: true }); } catch (error) { result = error.code ?? String(error); }
const report = { probe: "client-rmdir", result, directoryStillExists: existsSync(directory) };
writeFileSync(out, JSON.stringify(report));
console.log(JSON.stringify(report));
