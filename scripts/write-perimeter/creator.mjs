#!/usr/bin/env node
// Write-perimeter race: the "server" side. Mirrors the PR #338 create path:
// stage outside the vault, record the directory chain, hard-link the stage to
// <vault>/<allowed>/<note>.md, then check the chain and the note's path.
// Synthetic data only. Usage:
//   node creator.mjs --vault V --allowed Agents --stage S --count N --tag T --names ascii|unicode --out result.json
//
// What the check right after each link can and cannot say: a note is either at
// its intended path with the staged identity ("checkInPlace"), or absent there
// / with another identity ("checkAbsentOrDifferent"). The second case is NOT a
// proof that the note was published outside: the directory may have moved
// after a correct creation, or may already be back. A bounded search then
// records where the note is at that moment: under the allowed directory,
// outside it, or unknown. And a note created outside whose directory came back
// before the check is counted in place. Only observer.py / the Windows
// observer, which watch the whole run, decide whether a creation happened
// outside.
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, value, index, all) => {
  if (value.startsWith("--")) acc.push([value.slice(2), all[index + 1]]);
  return acc;
}, []));
const vault = path.resolve(args.vault);
const allowed = args.allowed.split("/").filter(Boolean);
const allowedRel = allowed.join("/");
const stageDir = path.resolve(args.stage);
const count = Number(args.count ?? 3000);
if (!Number.isInteger(count) || count < 1 || count > 20000) throw new Error("--count must be an integer between 1 and 20000");
const tag = args.tag ?? String(process.pid);
const names = args.names ?? "ascii";
const UNICODE = "Café-Ωmega-ñ";

/** Note name for attempt i. "unicode" alternates NFC and NFD spellings. */
function noteName(i) {
  if (names !== "unicode") return { name: `note-${tag}-${i}.md`, form: "ascii" };
  const form = i % 2 === 0 ? "NFC" : "NFD";
  return { name: `note-${tag}-${i}-${form}-${UNICODE.normalize(form)}.md`, form };
}

// The racer may hold the stage's parent elsewhere at this instant: retry, and
// never create parents (that would recreate a renamed directory).
for (const until = Date.now() + 10000; ;) {
  try { mkdirSync(stageDir); break; } catch (error) {
    if (error.code === "EEXIST") break;
    if (error.code !== "ENOENT" || Date.now() > until) throw error;
  }
}

const identity = info => `${info.dev}:${info.ino}`;

/** Identity self-test: a file and its hard link share an identity, another
 *  file does not. In a private temporary directory, away from the moving tree. */
function identitySelfTest() {
  const dir = mkdtempSync(path.join(tmpdir(), "write-perimeter-id-"));
  const a = path.join(dir, "a.tmp"), b = path.join(dir, "b.tmp"), c = path.join(dir, "c.tmp");
  try {
    writeFileSync(a, "a"); linkSync(a, b); writeFileSync(c, "c");
    const [ia, ib, ic] = [a, b, c].map(file => identity(lstatSync(file, { bigint: true })));
    return { ok: ia === ib && ia !== ic, file: ia, link: ib, other: ic };
  } catch (error) {
    return { ok: false, error: error.code ?? String(error) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function chain() {
  let current = vault;
  const ids = [];
  for (const segment of ["", ...allowed]) {
    current = path.join(current, segment);
    // lstat: a directory replaced by a link is refused, never followed.
    const entry = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!entry?.isDirectory()) return null;
    ids.push(identity(entry));
  }
  return ids.join("/");
}

/** Bounded search for the identity; retried because the tree can move during the walk. */
function find(id, name) {
  for (let round = 0; round < 3; round++) {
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
          if (info && identity(info) === id) return path.relative(vault, full).split(path.sep).join("/");
        }
      }
    }
  }
  return undefined;
}

const result = {
  role: "creator", platform: process.platform, vault, allowed: allowedRel, names, attempts: 0,
  identitySelfTest: identitySelfTest(),
  refusedBeforeLink: 0, stageErrors: {}, linkErrors: {}, created: 0, createdByForm: {},
  checkInPlace: 0, checkAbsentOrDifferent: 0, checkLocatedInside: 0, checkLocatedOutside: 0, checkUnlocated: 0,
  chainChanged: 0, absentWithoutChainChange: 0, examples: [],
  windowStartMs: 0, windowEndMs: 0, elapsedMs: 0,
};
result.windowStartMs = Date.now();
for (let i = 0; i < count; i++) {
  result.attempts++;
  const { name, form } = noteName(i);
  const stage = path.join(stageDir, `stage-${tag}-${i}.tmp`);
  const drop = () => { try { unlinkSync(stage); } catch { /* moved with its directory */ } };
  let stageId;
  try {
    try { writeFileSync(stage, `synthetic note ${i}\n`); } catch (error) {
      // A recursive deletion of the tree took the stage directory: recreate it
      // (never its parents) and retry once, as a server would.
      if (error.code !== "ENOENT") throw error;
      try { mkdirSync(stageDir); } catch { /* parent absent: the retry fails */ }
      writeFileSync(stage, `synthetic note ${i}\n`);
    }
    stageId = identity(lstatSync(stage, { bigint: true }));
  } catch (error) {
    // A stage inside the moving tree can disappear under the creator.
    result.stageErrors[error.code] = (result.stageErrors[error.code] ?? 0) + 1;
    drop();
    continue;
  }
  const before = chain();
  if (!before) { result.refusedBeforeLink++; drop(); continue; }
  const expected = path.join(vault, ...allowed, name);
  try {
    linkSync(stage, expected);
  } catch (error) {
    result.linkErrors[error.code] = (result.linkErrors[error.code] ?? 0) + 1;
    drop();
    continue;
  }
  result.created++;
  result.createdByForm[form] = (result.createdByForm[form] ?? 0) + 1;
  const changed = chain() !== before;
  if (changed) result.chainChanged++;
  const here = lstatSync(expected, { bigint: true, throwIfNoEntry: false });
  if (here && identity(here) === stageId) result.checkInPlace++;
  else {
    result.checkAbsentOrDifferent++;
    if (!changed) result.absentWithoutChainChange++;
    const where = find(stageId, name);
    if (where === undefined) result.checkUnlocated++;
    else if (where === `${allowedRel}/${name}`) result.checkLocatedInside++;
    else result.checkLocatedOutside++;
    if (result.examples.length < 5) result.examples.push(where ?? "unlocated");
  }
  drop();
}
result.windowEndMs = Date.now();
result.elapsedMs = result.windowEndMs - result.windowStartMs;
writeFileSync(args.out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
