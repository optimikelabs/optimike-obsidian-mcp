#!/usr/bin/env node
// Write-perimeter race: the "server" side. Mirrors the PR #338 create path:
// stage outside the vault, record the directory chain, hard-link the stage to
// <vault>/<allowed>/<note>.md, then check the chain and where the note landed.
// Synthetic data only. Usage:
//   node creator.mjs --vault V --allowed Agents --stage S --count N --out result.json [--start-file F]
import { linkSync, lstatSync, mkdirSync, unlinkSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, value, index, all) => {
  if (value.startsWith("--")) acc.push([value.slice(2), all[index + 1]]);
  return acc;
}, []));
const vault = path.resolve(args.vault);
const allowed = args.allowed.split("/").filter(Boolean);
const stageDir = path.resolve(args.stage);
const count = Number(args.count ?? 3000);
const tag = args.tag ?? String(process.pid);
// The racer may hold the stage's parent elsewhere at this instant: retry, and
// never create parents (that would recreate a renamed directory).
for (const until = Date.now() + 10000; ;) {
  try { mkdirSync(stageDir); break; } catch (error) {
    if (error.code === "EEXIST") break;
    if (error.code !== "ENOENT" || Date.now() > until) throw error;
  }
}

function chain() {
  let current = vault;
  const ids = [];
  for (const segment of ["", ...allowed]) {
    current = path.join(current, segment);
    const entry = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!entry?.isDirectory()) return null;
    ids.push(`${entry.dev}:${entry.ino}`);
  }
  return ids.join("/");
}

/** Bounded search for the inode, so a displaced note can be reported. */
function find(ino, name) {
  const pending = [vault];
  let budget = 2000;
  while (pending.length && budget-- > 0) {
    const directory = pending.pop();
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.name === name) {
        const info = lstatSync(full, { bigint: true, throwIfNoEntry: false });
        if (info && info.ino === ino) return path.relative(vault, full).split(path.sep).join("/");
      }
    }
  }
  return undefined;
}

if (args["start-file"]) writeFileSync(args["start-file"], "go");
const result = {
  role: "creator", platform: process.platform, vault, allowed: allowed.join("/"), attempts: 0,
  refusedBeforeLink: 0, stageErrors: {}, linkErrors: {}, created: 0, inPlace: 0, displaced: 0, chainChanged: 0,
  displacedUndetected: 0, displacedExamples: [], elapsedMs: 0,
};
const started = Date.now();
for (let i = 0; i < count; i++) {
  result.attempts++;
  const name = `note-${tag}-${i}.md`;
  const stage = path.join(stageDir, `stage-${tag}-${i}.tmp`);
  const drop = () => { try { unlinkSync(stage); } catch { /* moved with its directory */ } };
  let stageIno;
  try {
    writeFileSync(stage, `synthetic note ${i}\n`);
    stageIno = lstatSync(stage, { bigint: true }).ino;
  } catch (error) {
    // A stage inside the renamed tree can move away under the creator.
    result.stageErrors[error.code] = (result.stageErrors[error.code] ?? 0) + 1;
    drop();
    continue;
  }
  const before = chain();
  if (!before) { result.refusedBeforeLink++; drop(); continue; }
  try {
    linkSync(stage, path.join(vault, ...allowed, name));
  } catch (error) {
    result.linkErrors[error.code] = (result.linkErrors[error.code] ?? 0) + 1;
    drop();
    continue;
  }
  result.created++;
  const after = chain();
  const changed = after !== before;
  if (changed) result.chainChanged++;
  const expected = path.join(vault, ...allowed, name);
  const here = lstatSync(expected, { bigint: true, throwIfNoEntry: false });
  if (here && here.ino === stageIno) result.inPlace++;
  else {
    result.displaced++;
    if (!changed) result.displacedUndetected++;
    if (result.displacedExamples.length < 3) result.displacedExamples.push(find(stageIno, name) ?? "unlocated");
  }
  drop();
}
result.elapsedMs = Date.now() - started;
writeFileSync(args.out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
