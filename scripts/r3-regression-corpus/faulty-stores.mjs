#!/usr/bin/env node
// Faulty-store bench: plays the launcher (run.mjs) against stores that break one conservation promise each, and
// against the real store they wrap (the healthy control), on the same probe witnesses.
//
//   node scripts/r3-regression-corpus/faulty-stores.mjs --purge <checkout> [--runner <dir>] [--work <dir>] [--json <file>] [--check]
//
// --purge names a checkout holding the real save journal; the twelve faults (faulty/wrap.cjs) wrap it. The four P6
// stores of the second Neon review are stand-alone and need no checkout. --runner names the launcher directory to
// judge with (default: this one), so the same bench replays an earlier judge. With --check the exit code is 0 only
// when every faulty store makes the run exit 1 with its witness in échec (and, for the counter-review faults, with its
// own cause among the problems), and every healthy control exits 0.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CAL, corpusWitness, CR_PENDING, CR_WITNESS, DUP, P6_READER, P6_STORES, P6_WITNESS, saturationWitness } from "./faulty/probes.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const name = process.argv[i].replace(/^--/, "");
  if (name === "check") args.check = true;
  else if (["purge", "runner", "work", "json"].includes(name) && process.argv[i + 1]) args[name] = process.argv[++i];
  else { console.error(`option invalide : ${process.argv[i]}`); process.exit(2); }
}
if (!args.purge) { console.error("--purge <checkout> requis"); process.exit(2); }
const realDir = path.resolve(args.purge, "plugins", "optimike-save-journal");
if (!existsSync(path.join(realDir, "store.cjs"))) { console.error(`aucun magasin dans ${realDir}`); process.exit(2); }
const runnerDir = path.resolve(args.runner ?? here);
const workRoot = path.resolve(args.work ?? os.tmpdir());
mkdirSync(workRoot, { recursive: true });
const scratch = mkdtempSync(path.join(workRoot, "r3-faulty-"));
const wrapFile = path.join(here, "faulty", "wrap.cjs");
const lit = p => JSON.stringify(p);

function checkout(name, files) {
  const dir = path.join(scratch, "checkout-" + name, "plugins", "optimike-save-journal");
  mkdirSync(path.join(dir, "test"), { recursive: true });
  for (const [file, body] of Object.entries(files)) writeFileSync(path.join(dir, file), body);
  return path.join(scratch, "checkout-" + name);
}
const realOracle = path.join(realDir, "test", "monotonic-oracle.cjs");
function faultyCheckout(fault) {
  const files = {
    "store.cjs": `module.exports = require(${lit(wrapFile)}).wrapStore(require(${lit(path.join(realDir, "store.cjs"))}), ${lit(fault)}, ${lit(path.join(realDir, "reader.cjs"))});\n`,
    "reader.cjs": `module.exports = require(${lit(wrapFile)}).wrapReader(require(${lit(path.join(realDir, "reader.cjs"))}));\n`,
  };
  if (existsSync(realOracle)) files[path.join("test", "monotonic-oracle.cjs")] = `module.exports = require(${lit(realOracle)});\n`;
  return checkout(fault, files);
}

let n = 0;
function play(storeCheckout, witness) {
  const dir = path.join(scratch, "runner-" + ++n);
  cpSync(runnerDir, dir, { recursive: true, filter: src => !src.startsWith(path.join(runnerDir, "corpus")) });
  mkdirSync(path.join(dir, "corpus"), { recursive: true });
  writeFileSync(path.join(dir, "corpus", "probe.json"), JSON.stringify([CAL, witness], null, 2));
  writeFileSync(path.join(dir, "calibrations.json"), JSON.stringify([CAL.id]));
  const json = path.join(dir, "out.json");
  const out = spawnSync(process.execPath, [path.join(dir, "run.mjs"), "--purge", storeCheckout, "--work", scratch, "--json", json], { encoding: "utf8" });
  let data = null;
  try { data = JSON.parse(readFileSync(json, "utf8")); } catch {}
  const row = data?.rows?.find(r => r.id === witness.id)?.results?.purge ?? null;
  return { exit: out.status, verdict: data?.verdict ?? null, status: row?.status ?? null, problems: row?.problems ?? [],
    notes: row?.notes ?? [], release: row?.release ?? null, stderr: data ? "" : (out.stdout + out.stderr).slice(-2000) };
}

const sat = saturationWitness(runnerDir);
const syncPair = corpusWitness(runnerDir, CR_PENDING.syncPair);
const reappearance = corpusWitness(runnerDir, CR_PENDING.reappearance);
const { intermediate, twoEpisodes, deletion, backAfterPrune } = CR_WITNESS;
// Counter-review T1: each fault, the witness it passed, and the cause the judge must now give.
const counterReview = [
  ["prune-sync-pair-30j", "prune d'une version Sync remplacée par Sync à 30 j (témoin en attente de décision)", syncPair, /événement accepté n°1 \(v0[^)]*\) absent du magasin/],
  ["reappear-drop-60j", "entrée d'origine perdue au retour du même contenu à 60 j (témoin en attente de décision)", reappearance, /événement accepté n°1 \(v0[^)]*\) absent du magasin/],
  ["resaturation-silent", "second épisode de saturation sans alerte", twoEpisodes, /refus JOURNAL_CAPACITY \(5000, Big4\.md\) non signalé/],
  ["seqless-receipt", "reçu sans seq pour une version perdue", intermediate, /capture n°2 \(v1[^)]*\) : reçu sans seq/],
  ["prune-heal", "octets effacés au prune puis réécrits par une capture", backAfterPrune, /après purge \([^)]*\) : événement n°1 \(v0[^)]*\) non restaurable/],
  ["delete-dropped", "suppression jamais enregistrée, aucun reçu", deletion, /capture n°2 \(delete Note\.md[^)]*\) ni enregistrée ni refusée/],
  ["origin-swap", "sauvegarde humaine enregistrée comme écriture externe", intermediate, /événement n°1 \(v0[^)]*origine editor-save\) enregistré avec l'origine external/],
];
const cases = [
  { name: "silent-refusal", label: "refus muet (JOURNAL_CAPACITY sans alerte)", faulty: true, store: faultyCheckout("silent-refusal"), witness: sat },
  { name: "lost-blob", label: "blob perdu alors que son entrée existe", faulty: true, store: faultyCheckout("lost-blob"), witness: sat },
  { name: "lost-intermediate", label: "version intermédiaire perdue", faulty: true, store: faultyCheckout("lost-intermediate"), witness: sat },
  { name: "closed-parasite", label: "alerte parasite déjà fermée", faulty: true, store: faultyCheckout("closed-parasite"), witness: sat },
  { name: "dropped-duplicate", label: "une entrée supprimée parmi deux captures distinctes du même contenu", faulty: true, store: faultyCheckout("dropped-duplicate"), witness: DUP },
  ...Object.keys(P6_STORES).map(id => ({ name: id, label: `Neon n° 2, ${id}`, faulty: true,
    store: checkout(id, { "store.cjs": P6_STORES[id], "reader.cjs": P6_READER }), witness: P6_WITNESS[id] })),
  ...counterReview.map(([name, label, witness, cause]) => ({ name, label: `contre-revue T1, ${label}`, faulty: true, store: faultyCheckout(name), witness, cause })),
  { name: "sain-saturation", label: "contrôle sain : vrai magasin, témoin de saturation", faulty: false, store: path.resolve(args.purge), witness: sat },
  { name: "sain-meme-contenu", label: "contrôle sain : vrai magasin, deux sauvegardes du même contenu", faulty: false, store: path.resolve(args.purge), witness: DUP },
  ...[syncPair, reappearance, intermediate, twoEpisodes, deletion, backAfterPrune].map(witness => ({ name: `sain-${witness.id}`,
    label: `contrôle sain : vrai magasin, ${witness.id}`, faulty: false, store: path.resolve(args.purge), witness })),
];

const results = cases.map(c => ({ name: c.name, label: c.label, faulty: c.faulty, witness: c.witness.id, cause: c.cause ? String(c.cause) : null, ...play(c.store, c.witness) }));
console.log(`# Banc des magasins fautifs — juge : ${runnerDir}\n# magasin réel : ${path.resolve(args.purge)}`);
for (const r of results) {
  console.log(`${r.faulty ? "fautif" : "sain  "}\t${r.name}\tsortie ${r.exit}\t${r.verdict}\t${r.witness}: ${r.status}`);
  for (const p of r.problems) console.log(`    problème : ${p}`);
  if (r.release) console.log(`    libération future : ${r.release.status}`);
  if (r.stderr) console.log(`    sortie brute : ${r.stderr}`);
}
const causeOf = Object.fromEntries(cases.map(c => [c.name, c.cause]));
const bad = results.filter(r => (r.faulty ? !(r.exit === 1 && r.status === "échec" && (!causeOf[r.name] || r.problems.some(p => causeOf[r.name].test(p)))) : r.exit !== 0));
if (args.check) {
  console.log(bad.length ? `\nBANC NON TENU : ${bad.map(r => r.name).join(", ")}` : "\nBanc tenu : chaque magasin fautif échoue, le contrôle sain passe.");
  process.exitCode = bad.length ? 1 : 0;
}
if (args.json) writeFileSync(args.json, JSON.stringify({ runner: runnerDir, store: path.resolve(args.purge), results }, null, 2));
rmSync(scratch, { recursive: true, force: true });
