#!/usr/bin/env node
// Write-perimeter race: the "sync client" side. It imitates a client changing a
// folder; it is not Obsidian Sync. Modes:
//   rename  move FROM to TO and back, as fast as possible (folder move)
//   delete  remove FROM recursively, then recreate it empty (delete + recreate)
//   link    move FROM to TO, put a directory link at FROM pointing to TO, remove
//           the link, move TO back (directory replaced by a link)
// It runs until the stop file appears, restores FROM, and records a time series
// of its counters so the verdict can count what happened during the creation
// window only.
//   node racer.mjs --mode rename --from V/Agents --to V/Out/Agents --stop F --ready F --out result.json
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, value, index, all) => {
  if (value.startsWith("--")) acc.push([value.slice(2), all[index + 1]]);
  return acc;
}, []));
const mode = args.mode ?? "rename";
if (!["rename", "delete", "link"].includes(mode)) throw new Error(`unknown mode ${mode}`);
const from = path.resolve(args.from);
const to = path.resolve(args.to);
mkdirSync(path.dirname(to), { recursive: true });
const result = {
  role: "racer", platform: process.platform, mode, from, to, attempts: 0, ok: 0, errors: {}, restoreError: null,
  // [epochMs, attempts, ok] each time the millisecond changes.
  series: [],
};
const count = key => { result.errors[key] = (result.errors[key] ?? 0) + 1; };
const deadline = Date.now() + Number(args["max-ms"] ?? 120000);
const linkTarget = process.platform === "win32" ? to : path.relative(path.dirname(from), to);
const linkType = process.platform === "win32" ? "junction" : "dir";

/** Retries a step that brings the tree back to its initial shape. */
// Windows answers EPERM/EBUSY while another handle is open; give up after 10 s.
function insist(step, label) {
  for (const until = Date.now() + 10000; ;) {
    try { step(); return true; } catch (error) {
      count(`${label}:${error.code}`);
      if (Date.now() > until || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) return false;
    }
  }
}

function once() {
  if (mode === "rename") {
    renameSync(from, to);
    insist(() => renameSync(to, from), "back");
    return;
  }
  if (mode === "delete") {
    rmSync(from, { recursive: true });
    insist(() => mkdirSync(from), "recreate");
    return;
  }
  renameSync(from, to);
  try {
    symlinkSync(linkTarget, from, linkType);
    insist(() => unlinkSync(from), "unlink");
  } finally {
    insist(() => renameSync(to, from), "back");
  }
}

if (args.ready) writeFileSync(args.ready, "ready");
let i = 0;
let last = 0;
while (Date.now() < deadline) {
  // Check the stop file only every 64 attempts to keep the loop tight.
  if (i++ % 64 === 0 && existsSync(args.stop)) break;
  result.attempts++;
  try { once(); result.ok++; } catch (error) { count(error.code ?? String(error)); }
  const now = Date.now();
  if (now !== last) { result.series.push([now, result.attempts, result.ok]); last = now; }
}
result.series.push([Date.now(), result.attempts, result.ok]);
// Leave the tree as it was: FROM is a real directory again.
try {
  if (mode === "delete" && !existsSync(from)) mkdirSync(from);
  if (mode !== "delete" && existsSync(to) && !existsSync(from)) renameSync(to, from);
} catch (error) { result.restoreError = error.code ?? String(error); }
writeFileSync(args.out, JSON.stringify(result));
const { series, ...short } = result;
console.log(JSON.stringify({ ...short, seriesPoints: series.length }));
