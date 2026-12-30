#!/usr/bin/env node
// The one command of the campaign: checkout of a commit, build, calibration of the judge, campaign, verdict in one file.
//
//   node launch.mjs --commit <sha> --root <directory on a Linux filesystem> [--out <directory for the verdict>]
//                   [--tranches 10] [--parallel 4] [--pilot --saves <n>] [--source <clone url or path>] [--arbitrated "<who, when, why>"]
//
// The same command resumes after an interruption, wherever it stopped. Everything lives under --root: one checkout and one
// campaign per commit. --out holds the verdicts, JUDGED-<commit>.json (what compare.mjs reads) and history.jsonl, which
// remembers every launch, pilots included, and the defects of the former versions. --build-only stops after the build.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprints, productFiles } from "./fingerprint.mjs";
import { familyName } from "./rules.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const option = (name, fallback) => { const at = process.argv.indexOf("--" + name); return at < 0 ? fallback : process.argv[at + 1]; };
const stop = message => { console.error(message); process.exit(2); };
if (process.platform !== "linux") stop("Linux only: note replacement needs renameat2.");
const commit = option("commit"), pilot = process.argv.includes("--pilot");
if (!/^[0-9a-f]{40}$/u.test(commit ?? "")) stop("--commit <the full 40-character sha> required");
if (!option("root")) stop("--root <directory> required");
const root = path.resolve(option("root")), out = path.resolve(option("out", root)), short = commit.slice(0, 12);
const repo = path.join(root, "repo-" + short), work = path.join(root, (pilot ? "pilot-" : "campaign-") + short), calibration = path.join(root, "calibration-" + short);
mkdirSync(root, { recursive: true });
mkdirSync(out, { recursive: true });

// A family of defects that comes back on a corrected version is for the owner to decide, not for one more run.
const historyFile = path.join(out, "history.jsonl"), arbitrated = option("arbitrated");
const history = existsSync(historyFile) ? readFileSync(historyFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const since = history.slice(history.findLastIndex(entry => entry.arbitrated) + 1).filter(entry => entry.families?.length);
const back = [...new Set(since.flatMap(entry => entry.families))].filter(family => new Set(since.filter(entry => entry.families.includes(family)).map(entry => entry.commit)).size > 1);
const remember = entry => appendFileSync(historyFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
const buildOnly = process.argv.includes("--build-only");
if (!buildOnly && back.length) {
  if (!arbitrated) stop(`Refusé : la même famille de défaut est revenue sur une version corrigée (${back.map(familyName).join(", ")}). Mike arbitre ; ensuite, relancer avec --arbitrated "<qui, quand, pourquoi>".`);
  remember({ arbitrated });
}

const step = (title, command, args, cwd) => new Promise(resolve => {
  console.log(`== ${title}`);
  const child = spawn(command, args, { cwd, stdio: "inherit" });
  const pass = signal => child.kill(signal);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, pass);
  child.on("exit", (code, signal) => { for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(name, pass); if (signal || code === 130) process.exit(130); resolve(code); });
});
const must = async (...args) => { if (await step(...args)) stop("Failed: " + args[0]); };
const head = () => spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

const built = path.join(repo, ".tmp", "r3-built");
if (!existsSync(built)) {
  if (!existsSync(path.join(repo, ".git"))) await must("clone", "git", ["clone", "--quiet", "--no-checkout", option("source", "https://github.com/optimikelabs/optimike-obsidian-mcp.git"), repo], root);
  await must("checkout " + short, "git", ["-C", repo, "checkout", "--quiet", "--detach", commit], root);
  await must("npm ci", "npm", ["ci", "--no-audit", "--no-fund", "--loglevel=error"], repo);
  await must("build", "npm", ["run", "build", "--silent"], repo);
  mkdirSync(path.dirname(built), { recursive: true });
  writeFileSync(built, commit);
}
if (head() !== commit) stop(`${repo} is not at ${commit}`);

if (buildOnly) { console.log(repo); process.exit(0); }
const mode = pilot ? "pilot" : "campaign";
remember({ event: "launch", mode, commit });

const file = path.join(calibration, "calibration.json"), now = fingerprints(repo);
const known = () => { try { const value = JSON.parse(readFileSync(file, "utf8")); return value.valid && value.product === now.product && value.campaign === now.campaign; } catch { return false; } };
if (!known()) await step("calibration of the judge", process.execPath, ["--no-warnings", path.join(here, "calibrate.mjs"), "--repo", repo, "--work", calibration, "--parallel", option("parallel", "4")], root);
if (!known()) stop("Le juge n’a pas pris tous les défauts semés : aucune mesure n’a de valeur, la campagne ne part pas.");

const code = await step(pilot ? "pilot" : "campaign", process.execPath, ["--no-warnings", path.join(here, "run.mjs"), "--repo", repo, "--work", work, "--calibration", file, "--tranches", option("tranches", pilot ? "4" : "10"),
  "--parallel", option("parallel", "4"), ...(option("saves") ? ["--saves", option("saves")] : []), ...(option("max-minutes") ? ["--max-minutes", option("max-minutes")] : []), ...(pilot ? ["--pilot"] : [])], root);
if (code === 2) stop("The campaign did not run: see the message above.");
const report = JSON.parse(readFileSync(path.join(work, "report.json"), "utf8"));
const verdict = path.join(out, `VERDICT-${pilot ? "pilote-" : ""}${short}.md`);
copyFileSync(path.join(work, "report.md"), verdict);
writeFileSync(path.join(out, `JUDGED-${pilot ? "pilote-" : ""}${short}.json`), JSON.stringify({ commit, verdict: report.verdict, ...now, files: productFiles(repo) }, null, 1));
remember({ event: "end", mode, commit, ...now, verdict: report.verdict, headline: report.headline, families: report.families });
console.log(`\n${report.verdict}\n${report.headline}\n${verdict}`);
process.exitCode = report.verdict === "VERT" || report.verdict.startsWith("PILOTE") ? 0 : 1;
