#!/usr/bin/env node
// Calibrates the judge before any measurement: every deliberately wrong system must be caught for its own reason, and the
// real system must stay green on the same rounds. One miss, and the judge is not valid (exit 1).
//
//   node calibrate.mjs --work <directory on a Linux filesystem> [--repo <checkout>] [--seed <n>] [--parallel <n>] [--json <file>]
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DAMAGE, LIVE, PENDING_DAMAGE, PENDING_LIVE, STOP_FAULTS, UNREADABLE, addDisplacedAlert, damage } from "./faults.mjs";
import { fingerprints } from "./fingerprint.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const option = (name, fallback) => { const at = process.argv.indexOf("--" + name); return at < 0 ? fallback : process.argv[at + 1]; };
const repo = path.resolve(option("repo", path.join(here, "../.."))), work = path.resolve(option("work")), seed = option("seed", "11");
const parallel = Number(option("parallel", 3));
if (process.platform !== "linux") { console.error("Linux only: note replacement needs renameat2."); process.exit(2); }
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const node = args => new Promise(resolve => {
  const child = spawn(process.execPath, ["--no-warnings", ...args], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-3000); });
  child.on("exit", code => resolve({ code, stderr }));
});
const rows = [];
async function live(fault, profile = "calibration", folder = fault ?? "healthy") {
  const dir = path.join(work, folder);
  const run = await node([path.join(here, "actor.mjs"), "--repo", repo, "--dir", dir, "--seed", seed, "--profile", profile, ...(fault ? ["--fault", fault] : [])]);
  const file = path.join(dir, "judged/round-1.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { verdict: "NOT RUN", reason: run.stderr };
}
const show = result => result.verdict + " " + JSON.stringify(result.violationsByKind ?? result.reason?.slice(-300) ?? {});
function row(family, name, wanted, result) {
  const caught = wanted === "INVALID" || wanted === "INCOMPLETE" ? result.verdict === wanted : result.verdict === "RED" && result.violations.some(({ kind, cause }) => wanted === (wanted.includes(":") ? kind + ":" + cause : kind));
  rows.push({ family, name, wanted, caught, verdict: result.verdict, violationsByKind: result.violationsByKind ?? null, reason: result.reason ?? null });
  console.log(`${caught ? "pris    " : "NON PRIS"}  ${family.padEnd(8)} ${name.padEnd(28)} attendu ${String(wanted).padEnd(16)} -> ${show(result)}`);
}
const results = new Map();
async function each(names, play) {
  const queue = [...names];
  await Promise.all(Array.from({ length: parallel }, async () => { while (queue.length) { const name = queue.shift(); results.set(name, await play(name)); } }));
}
// A stop point counts as reached only on the product's own proof: with the point switched off, or with an answer that is
// only slow, it must come out as not reached. Two untouched points, one that kills the server and one its worker, must.
const STOPPED = "replace after_publication", controls = [STOPPED, "replace after_exchange"];
async function stopOf(key) {
  const [name, fault] = key.split("|"), dir = path.join(work, "stop-" + key.replace(/\W+/gu, "-"));
  const run = await node([path.join(here, "actor.mjs"), "--repo", repo, "--dir", dir, "--seed", seed, "--profile", "stop", "--stop", name, ...(fault ? ["--fault", fault] : [])]);
  const passage = existsSync(path.join(dir, "registry.jsonl")) ? readFileSync(path.join(dir, "registry.jsonl"), "utf8").split("\n").filter(line => line.includes('"t":"passage"')).map(line => JSON.parse(line)).at(-1) : undefined;
  return passage ?? { missing: run.stderr.slice(-300) };
}
const stopKeys = [...controls, ...STOP_FAULTS.map(fault => STOPPED + "|" + fault)];
await each([undefined, ...Object.keys(LIVE)], live);
await each(stopKeys, stopOf);
await each(["pending", ...Object.keys(PENDING_LIVE)], name => name === "pending" ? live(undefined, "pending", "pending") : live(name, "pending"));
let healthy = results.get(undefined);
// The product under test may not signal a person's displaced version yet. The judge must say so, and the calibration goes
// on from the same tranche with the alert a correct product would store. It says nothing good about the product.
const productSignalsDisplaced = !healthy.violations?.some(violation => violation.cause === "displaced");
if (!productSignalsDisplaced && healthy.violations.length === 1) {
  console.log("à noter   le produit jugé ne nomme pas la version humaine déplacée : la campagne sera ROUGE sur cette version. Le contrôle continue avec cette alerte ajoutée.");
  addDisplacedAlert(path.join(work, "healthy"));
  await node([path.join(here, "judge.mjs"), path.join(work, "healthy"), "--json", path.join(work, "healthy/control.json")]);
  healthy = JSON.parse(readFileSync(path.join(work, "healthy/control.json"), "utf8"));
}
// A green control proves something only if the round reached every obligation.
const reached = healthy.verdict === "GREEN" && healthy.recovery.journal > 0 && healthy.disappearances.byAlert > 0 && healthy.disappearances.causes.displaced > 0 && healthy.outOfReach.total > 0 && healthy.saves.byHuman > 0;
console.log(`${reached ? "vert    " : "INVALIDE"}  contrôle vrai système : ${show(healthy)} ${JSON.stringify(healthy.saves ?? {})} ${JSON.stringify(healthy.disappearances ?? {})}`);
for (const [name, wanted] of Object.entries(LIVE)) row("serveur", name, wanted, results.get(name));
async function damaged(name, from = "healthy") {
  const dir = path.join(work, name);
  try {
    cpSync(path.join(work, from), dir, { recursive: true });
    damage(dir, name);
    await node([path.join(here, "judge.mjs"), dir, "--json", path.join(dir, "damaged.json")]);
    return JSON.parse(readFileSync(path.join(dir, "damaged.json"), "utf8"));
  } catch (error) { return { verdict: "NOT RUN", reason: error.message }; }
}
if (reached) {
  await each([...Object.keys(DAMAGE), ...UNREADABLE], name => damaged(name));
  for (const [name, wanted] of Object.entries(DAMAGE)) row("magasin", name, wanted, results.get(name));
  for (const name of UNREADABLE) row("illisible", name, "INVALID", results.get(name));
}
// The unknown outcome the rules admit: green when everything proves it, a violation when a proof is missing, and never
// admitted without the person's save.
const pending = results.get("pending"), pendingProven = pending.verdict === "GREEN" && pending.saves.provenUnknown === 1;
console.log(`${pendingProven ? "vert    " : "INVALIDE"}  contrôle issue inconnue admise : ${show(pending)} ${JSON.stringify(pending.saves ?? {})}`);
if (pendingProven) await each(Object.keys(PENDING_DAMAGE), name => damaged(name, "pending"));
for (const [name, wanted] of [...Object.entries(pendingProven ? PENDING_DAMAGE : {}), ...Object.entries(PENDING_LIVE)]) row("inconnue", name, wanted, results.get(name));
const stopsReached = controls.every(name => results.get(name).reached === true);
for (const name of controls) console.log(`${results.get(name).reached ? "vert    " : "INVALIDE"}  arrêt    ${name} : ${JSON.stringify(results.get(name))}`);
for (const fault of STOP_FAULTS) {
  const passage = results.get(STOPPED + "|" + fault), caught = passage.reached === false;
  rows.push({ family: "arrêt", name: fault, wanted: "not reached", caught, passage });
  console.log(`${caught ? "pris    " : "NON PRIS"}  arrêt    ${fault.padEnd(28)} attendu non atteint      -> ${JSON.stringify(passage)}`);
}
const caught = rows.filter(entry => entry.caught).length, planned = Object.keys(LIVE).length + Object.keys(DAMAGE).length + UNREADABLE.length + STOP_FAULTS.length + Object.keys(PENDING_DAMAGE).length + Object.keys(PENDING_LIVE).length;
const valid = reached && stopsReached && pendingProven && caught === planned;
console.log(`\nÉtalonnage : ${caught}/${planned} défauts pris, contrôles ${reached && stopsReached && pendingProven ? "verts" : "invalides"} -> juge ${valid ? "VALIDE" : "NON VALIDE"}`);
const json = option("json", path.join(work, "calibration.json"));
writeFileSync(json, JSON.stringify({ valid, caught, planned, productSignalsDisplaced, seed, ...fingerprints(repo), healthy, rows }, null, 2));
process.exitCode = valid ? 0 : 1;
