#!/usr/bin/env node
// R3 regression corpus launcher. Passes every witness to the comparators found in the given checkouts and
// reports, witness by witness: réussite (pass), échec (fail) or non couvert (not covered).
//
//   node scripts/r3-regression-corpus/run.mjs --journal <checkout> --reconciler <checkout> [--alerts <checkout>]
//        [--purge <checkout>] [--work <dir>] [--json <file>] [--only <id, class or "calibration">] [--label <name>]
//
// A checkout is any directory with this repository's layout (a worktree of a branch or pull request).
// The journal needs no build; the reconciler's TypeScript is transpiled into --work (default: the OS temp dir).
// Exit code: 2 for an invalid corpus or invalid options, 1 when the verdict is "non conforme" (a grounded witness fails, errs or is not
// covered, a pending witness fails conservation, a calibration is missing or missed, a comparator is absent or caught no calibration, or the run is partial),
// 0 when "conforme".
// "Conforme" covers the grounded executable witnesses only: it is never a qualification (see the list printed).
// The purge view checks two contracts apart (comparators/purge.mjs): (a) conservation today, with no purge, makes the
// verdict for every witness, pending decision included; (b) a future release is reported apart as "non qualifiée",
// never counted as passed, with no effect on (a).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { journalApplies, judgeJournal, loadJournal, runJournal } from "./comparators/journal.mjs";
import { judgeReconciler, loadReconciler, reconcilerApplies, runReconciler } from "./comparators/reconciler.mjs";
import { alertsApplies, judgeAlerts, loadAlerts, runAlerts } from "./comparators/alerts.mjs";
import { judgePurge, loadPurge, purgeApplies, RELEASE_NOT_QUALIFIED, runPurge } from "./comparators/purge.mjs";
import { validateCorpus } from "./comparators/schema.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// Options are strict: an unknown option, an option given twice, a value option without its value or a stray argument
// makes the run invalid (exit 2), so a misspelt or empty comparator option can never be ignored silently.
const VALUE_OPTIONS = ["journal", "reconciler", "alerts", "purge", "work", "json", "only", "label"];
const FLAG_OPTIONS = ["validate-only", "verbose", "dump"];
const args = {};
const usageErrors = [];
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  const name = arg.startsWith("--") ? arg.slice(2) : null;
  if (name === null) usageErrors.push(`argument inattendu : ${arg}`);
  else if (name in args) usageErrors.push(`option donnée deux fois : --${name}`);
  else if (FLAG_OPTIONS.includes(name)) args[name] = true;
  else if (!VALUE_OPTIONS.includes(name)) usageErrors.push(`option inconnue : --${name}`);
  else if (i + 1 >= process.argv.length || process.argv[i + 1].startsWith("--") || !process.argv[i + 1]) usageErrors.push(`--${name} attend une valeur`);
  else args[name] = process.argv[++i];
}
if (usageErrors.length) {
  console.error(["Invalid options:", ...usageErrors,
    `Options: ${VALUE_OPTIONS.map(o => `--${o} <value>`).join(" ")} ${FLAG_OPTIONS.map(o => "--" + o).join(" ")}`].join("\n"));
  process.exit(2);
}

const decisions = JSON.parse(readFileSync(path.join(here, "decisions.json"), "utf8"));
const corpusDir = path.join(here, "corpus");
const witnesses = readdirSync(corpusDir).filter(f => f.endsWith(".json")).sort()
  .flatMap(f => JSON.parse(readFileSync(path.join(corpusDir, f), "utf8")).map(w => ({ ...w, file: f })));
// The fixed list of calibration losses: one missing from the corpus (file removed, witness gone, made documentary or
// pending) makes every run non conforme. A calibration witness absent from the list makes the corpus invalid.
let calibrations = null;
try { calibrations = JSON.parse(readFileSync(path.join(here, "calibrations.json"), "utf8")); } catch {}
const byId = new Map(witnesses.map(w => [w.id, w]));
const missingCalibrations = !Array.isArray(calibrations) ? ["calibrations.json absent ou illisible"]
  : calibrations.filter(id => { const w = byId.get(id); return !w || !w.calibration || w.documentary || w.pendingDecision; });
const errors = validateCorpus(witnesses, decisions)
  .concat(Array.isArray(calibrations) ? witnesses.filter(w => w.calibration && !calibrations.includes(w.id)).map(w => `${w.file}#${w.id}: calibration missing from calibrations.json`) : []);
if (errors.length) {
  console.error("Invalid corpus:\n" + errors.join("\n"));
  process.exit(2);
}
if (args["validate-only"]) {
  if (missingCalibrations.length) {
    console.error(`Étalon(s) absent(s) ou non jouable(s) : ${missingCalibrations.join(", ")}`);
    process.exit(1);
  }
  console.log(`${witnesses.length} witnesses valid.`);
  process.exit(0);
}

const workRoot = path.resolve(args.work ? args.work : os.tmpdir());
mkdirSync(workRoot, { recursive: true });
const scratch = mkdtempSync(path.join(workRoot, "r3-corpus-"));
const selected = witnesses.filter(w => !args.only || w.id === args.only || w.class === args.only || (args.only === "calibration" && w.calibration));

const comparators = [];
async function add(name, checkout, load, applies, run, judge) {
  if (!checkout) return;
  const mod = await load(path.resolve(checkout), scratch);
  comparators.push({ name, checkout: path.resolve(checkout), mod, applies, run, judge });
}
await add("journal", args.journal, async c => loadJournal(c), journalApplies,
  async (m, w) => { const { result, finish } = runJournal(m, w, scratch); return { result, finish }; }, judgeJournal);
await add("reconciler", args.reconciler, loadReconciler, reconcilerApplies, async (m, w) => ({ result: runReconciler(m, w) }), judgeReconciler);
await add("alerts", args.alerts, loadAlerts, alertsApplies, async (m, w) => ({ result: await runAlerts(m, w, scratch) }), judgeAlerts);
await add("purge", args.purge, loadPurge, purgeApplies,
  async (m, w) => { const { result, finish } = await runPurge(m, w, scratch); return { result, finish }; }, judgePurge);

// No string filter reclassifies a failure any more (the v3.3 releaseWait lives on only as a historical witness in
// comparators/purge-v33.mjs): the purge judge returns the conservation verdict, with the release report attached.

const rows = [];
for (const witness of selected) {
  const row = { id: witness.id, class: witness.class, calibration: Boolean(witness.calibration), documentary: witness.documentary ?? null,
    observationLimit: witness.observationLimit ?? null, pendingDecision: witness.pendingDecision ?? null,
    pendingRelease: witness.pendingRelease ?? null, results: {} };
  for (const c of comparators) {
    const inView = (witness.views ?? []).includes(c.name);
    if (!inView) { row.results[c.name] = { status: "—", why: "hors du périmètre visé par le témoin" }; continue; }
    if (!c.mod) { row.results[c.name] = { status: "non couvert", why: "comparateur absent de cette tête" }; continue; }
    if (witness.documentary || witness.observationLimit) {
      row.results[c.name] = { status: "non couvert", why: witness.observationLimit ? `limite (${witness.observationLimit.category}) : ${witness.documentary}` : `format : ${witness.documentary}` };
      continue;
    }
    if (!c.applies(witness)) { row.results[c.name] = { status: "non couvert", why: "le témoin ne contient pas les événements que ce comparateur lit" }; continue; }
    let finish;
    try {
      const out = await c.run(c.mod, witness);
      finish = out.finish;
      const verdict = c.judge(witness, out.result);
      row.results[c.name] = verdict;
      if (args.dump) console.error(`[${witness.id} / ${c.name}] ` + JSON.stringify(out.result, (k, v) => (typeof v === "function" ? undefined : v)));
    } catch (error) {
      // A refusal the witness does not await (the comparator lets only an awaitsRelease event's refusal through)
      // is an error: the store stopped before the run could judge it.
      row.results[c.name] = { status: "erreur", problems: [String(error?.stack ?? error).split("\n").slice(0, 3).join(" | ")] };
    } finally {
      try { finish?.(); } catch {}
    }
  }
  rows.push(row);
}

const label = args.label ?? "";
const names = comparators.map(c => c.name);
console.log(`# R3 corpus${label ? " — " + label : ""}: ${selected.length} witnesses`);
for (const c of comparators) console.log(`${c.name}: ${c.mod ? c.checkout : "absent"}`);
console.log(["id", "class", ...names].join("\t"));
for (const row of rows) {
  const mark = (row.calibration ? "[étalon] " : "") + (row.pendingDecision ? "[décision attendue] " : "")
    + (row.pendingRelease ? "[libération future non qualifiée] " : "");
  console.log([mark + row.id, row.class, ...names.map(n => row.results[n].status)].join("\t"));
  for (const n of names) {
    const r = row.results[n];
    for (const p of r.problems ?? []) console.log(`    ${n}: ${p}`);
    if (r.release) console.log(`    ${n} (libération future, ${r.release.status}, hors verdict) : purgeable attendu ${JSON.stringify(r.release.expected.purgeable)} ; juge historique v3.3 : ${r.release.historical.status}`);
    if (args.verbose) for (const p of r.notes ?? []) console.log(`    ${n} (note): ${p}`);
  }
}
// Separate counters: only grounded executable witnesses can make a head conforme. Pending witnesses are reported apart
// and documentary ones are never run; neither is ever counted as passed. A pending decision never covers a conservation
// failure (an accepted version lost, a refusal not signalled): it counts against the verdict like a grounded failure.
const blank = () => ({ "réussite": 0, "échec": 0, "erreur": 0, "non couvert": 0 });
const summary = Object.fromEntries(comparators.map(c => [c.name, { present: Boolean(c.mod), grounded: blank(), pending: blank(), pendingConservation: [], documentary: 0, observationLimits: 0 }]));
for (const row of rows) for (const n of names) {
  const status = row.results[n].status;
  if (status === "—") continue;
  if (row.documentary || row.observationLimit) {
    summary[n].documentary++;
    if (row.observationLimit) summary[n].observationLimits++;
    continue;
  }
  summary[n][row.pendingDecision ? "pending" : "grounded"][status]++;
  // A purge run that errs never verified conservation: pending or not, it is no pass.
  if (row.pendingDecision && (row.results[n].conservation?.length || (n === "purge" && status === "erreur"))) summary[n].pendingConservation.push(row.id);
}
// A calibration loss missed, or one the comparator crashed on, means the comparator cannot be trusted on this head.
const calibrationMisses = rows.filter(r => r.calibration).flatMap(r => names
  .filter(n => ["échec", "erreur", "non couvert"].includes(r.results[n].status)).map(n => `${r.id} (${n}: ${r.results[n].status})`));
// Every comparator given must catch at least one calibration loss in its view: a comparator that played none proves
// nothing, even when its grounded witnesses all pass (a silent comparator passes every "no alert" witness).
const calibrationsCaught = Object.fromEntries(names.map(n => [n, rows.filter(r => r.calibration && r.results[n].status === "réussite").length]));
const reasons = [];
if (!comparators.length) reasons.push("aucun comparateur donné");
if (args.only) reasons.push(`sélection partielle (--only ${args.only})`);
if (missingCalibrations.length) reasons.push(`étalon(s) absent(s) ou non jouable(s) : ${missingCalibrations.join(", ")}`);
if (calibrationMisses.length) reasons.push(`étalon(s) manqué(s) : ${calibrationMisses.join(", ")}`);
// The release contract is named in every report, never folded into the verdict and never counted as passed.
const releaseWitnesses = rows.flatMap(r => names.filter(n => r.results[n].release).map(n => ({ id: r.id, view: n,
  status: r.results[n].release.status, historical: r.results[n].release.historical.status })));
for (const n of names) {
  const s = summary[n];
  if (!s.present) reasons.push(`${n} : comparateur absent de cette tête`);
  else if (!Object.values(s.grounded).some(Boolean)) reasons.push(`${n} : aucun témoin fondé exécutable, rien n'est vérifié`);
  if (s.present && !calibrationsCaught[n]) reasons.push(`${n} : aucun étalon de sa vue joué et attrapé`);
  for (const status of ["échec", "erreur", "non couvert"]) if (s.grounded[status]) reasons.push(`${n} : ${s.grounded[status]} témoin(s) fondé(s) ${status === "non couvert" ? "non couvert(s)" : "en " + status}`);
  if (s.pendingConservation.length) reasons.push(`${n} : conservation violée ou invérifiable dans ${s.pendingConservation.length} témoin(s) en attente de décision : ${s.pendingConservation.join(", ")}`);
}
const verdict = reasons.length ? "non conforme" : "conforme";
const QUALIFICATION = ["essais multi-appareils", "mobile", "3 000 sauvegardes de laboratoire", "300 sauvegardes réelles, dont 30 sur téléphone"]
  .map(criterion => ({ criterion, status: "non couvert par le corpus" }));
console.log("\n## Verdict");
for (const n of names) {
  const s = summary[n];
  const line = b => `réussite ${b["réussite"]}, échec ${b["échec"]}, erreur ${b["erreur"]}, non couvert ${b["non couvert"]}`;
  console.log(`${n} — fondés : ${line(s.grounded)}`);
  console.log(`${n} — en attente de décision, hors verdict sauf conservation, jamais comptés comme réussis : ${line(s.pending)}${s.pendingConservation.length ? ` ; conservation violée : ${s.pendingConservation.length}` : ""}`);
  console.log(`${n} — documentaires, non joués, jamais comptés comme réussis : ${s.documentary}${s.observationLimits ? ` (dont ${s.observationLimits} limite(s) d'observation)` : ""}`);
}
console.log(`Calibration losses missed: ${calibrationMisses.length ? calibrationMisses.join(", ") : "none"}`);
const contract = names.includes("purge") ? "contrat de conservation sans purge ; " : "";
console.log(`Verdict du corpus : ${verdict === "conforme" ? `CONFORME (${contract}témoins exécutables fondés seulement)`
  : `NON CONFORME${contract ? " (contrat de conservation sans purge)" : ""}`}`);
for (const reason of reasons) console.log(`  - ${reason}`);
if (names.includes("purge") || releaseWitnesses.length) console.log(`Libération future : ${RELEASE_NOT_QUALIFIED.toUpperCase()}, rapportée à part, hors verdict, jamais comptée comme réussie${releaseWitnesses.length
  ? ` — ${releaseWitnesses.length} témoin(s) : ${releaseWitnesses.map(w => `${w.id} (${w.view})`).join(", ")}` : ""}`);
console.log("Un corpus vert ne vaut pas qualification. Critères de qualification que le corpus ne couvre pas :");
for (const q of QUALIFICATION) console.log(`  - ${q.criterion} : ${q.status}`);
if (verdict !== "conforme") process.exitCode = 1;
if (args.json) {
  writeFileSync(args.json, JSON.stringify({ label, comparators: comparators.map(c => ({ name: c.name, checkout: c.checkout, present: Boolean(c.mod), calibrationsCaught: calibrationsCaught[c.name] })),
    verdict, contracts: { conservation: verdict, release: { status: RELEASE_NOT_QUALIFIED, counted: false, witnesses: releaseWitnesses } },
    reasons, summary, qualification: QUALIFICATION, rows }, (k, v) => (typeof v === "function" ? undefined : v), 2));
}
rmSync(scratch, { recursive: true, force: true });
