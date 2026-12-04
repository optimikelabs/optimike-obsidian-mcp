#!/usr/bin/env node
// Sync-effect probe: the exact folder deletion call of obsidian-headless 0.0.14
// (adapter.rmdir -> fs.promises.rm(path, { maxRetries: 5, recursive: true })),
// run against a directory that a mechanism protects. With a content file, it
// also reports whether the recursive call deleted the content before failing
// on the directory itself.
//   node probe-rm.mjs <directory> <out.json> [content-file]
import { rm } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
const [directory, out, content] = process.argv.slice(2);
let result = "ok";
try { await rm(directory, { maxRetries: 5, recursive: true }); } catch (error) { result = error.code ?? String(error); }
const report = { probe: "client-rmdir", result, directoryStillExists: existsSync(directory) };
if (content) report.contentStillExists = existsSync(content);
writeFileSync(out, JSON.stringify(report));
console.log(JSON.stringify(report));
