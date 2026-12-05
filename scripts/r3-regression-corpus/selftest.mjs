#!/usr/bin/env node
// Self-tests of the launcher and comparators: they check the corpus's own machinery, never a head under test.
//
//   node scripts/r3-regression-corpus/selftest.mjs [--work <dir>]
//
// Each test fails on the machinery it guards before its fix: the launcher calling a head conforme (or exiting 0) while a
// grounded witness fails or is not covered, a calibration is missing or the comparator is absent, or counting a
// documentary or pending witness as passed; the launcher ignoring a misspelt or empty comparator option, or calling a
// comparator conforme that caught no calibration; the schema accepting an empty pendingDecision or an expect that
// checks nothing; the journal comparator passing an alert that does not cite the expected line; the launcher exiting 0 with a calibration loss missed
// or crashed on; the alerts comparator counting a Sync delay member closed before any note as an alert or a false
// alert, or dropping `serverWrite.unconfirmed`, `managedKeys` and `alerts.alertStableMs`; the reconciler comparator
// passing a witness it has nothing to judge on.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { alertsApplies, judgeAlerts, runAlerts } from "./comparators/alerts.mjs";
import { judgePurge } from "./comparators/purge.mjs";
import { judgeReconciler } from "./comparators/reconciler.mjs";
import { PENDING_RELEASE } from "./comparators/schema.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const workArg = process.argv.indexOf("--work");
const workRoot = path.resolve(workArg > 0 ? process.argv[workArg + 1] : os.tmpdir());
mkdirSync(workRoot, { recursive: true });
const scratch = mkdtempSync(path.join(workRoot, "r3-selftest-"));
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? " — " + detail : ""}`);
  if (!ok) failed++;
};

// --- Launcher: a calibration loss missed (échec) or crashed on (erreur) makes the run fail -------------------------
// A fake checkout holds a save journal that never alerts, one that crashes, and one that alerts on every save.
const KEEP = `const kept = (globalThis.__r3SelftestBytes ??= new Map());
const keep = e => { if (e.bytes) kept.set(require("crypto").createHash("sha256").update(e.bytes).digest("hex"), Buffer.from(e.bytes)); };`;
const STORE = {
  silent: `${KEEP}
exports.openJournal = () => { let seq = 0;
  return { directory: "", append(e) { keep(e); return { seq: ++seq }; },
    checkDisappearances: () => [], openDisappearances: () => [], closedDisappearances: () => [], close() {}, prune() {} }; };`,
  crashing: `exports.openJournal = () => { throw new Error("crash on purpose"); };`,
  alerting: `${KEEP}
exports.openJournal = () => { const alerts = []; let seq = 0;
  return { directory: "", append(e) { keep(e); seq++; if (e.origin === "editor-save") alerts.push({ seq, triggerSeq: seq, details: { missing: [] } }); return { seq }; },
    checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => [], close() {}, prune() {} }; };`,
};
// The reader gives back every byte string the store kept: recovery never decides these runs.
const READER = `exports.openReader = () => ({ restore: sha => globalThis.__r3SelftestBytes?.get(sha) ?? null, close() {} });`;
function fakeCheckout(kind) {
  if (kind === "empty") { mkdirSync(path.join(scratch, "checkout-empty"), { recursive: true }); return path.join(scratch, "checkout-empty"); }
  const dir = path.join(scratch, "checkout-" + kind, "plugins", "optimike-save-journal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "store.cjs"), STORE[kind]);
  writeFileSync(path.join(dir, "reader.cjs"), READER);
  return path.join(scratch, "checkout-" + kind);
}
const corpus = (await import("node:fs")).readdirSync(path.join(here, "corpus")).filter(f => f.endsWith(".json"))
  .flatMap(f => JSON.parse(readFileSync(path.join(here, "corpus", f), "utf8")));
const calibrationJournal = corpus.filter(w => w.calibration && w.views.includes("journal") && !w.documentary);
check("the corpus has journal calibration losses to run", calibrationJournal.length > 0);
function launch(kind, only) {
  const out = spawnSync(process.execPath, [path.join(here, "run.mjs"), "--journal", fakeCheckout(kind), "--work", scratch, "--only", only], { encoding: "utf8" });
  return { status: out.status, text: out.stdout + out.stderr };
}
const one = calibrationJournal[0]?.id;
if (one) {
  const silent = launch("silent", one);
  check("launcher exits 1 when a calibration loss is missed", silent.status === 1, `exit ${silent.status}`);
  const crashing = launch("crashing", one);
  check("launcher exits 1 when the comparator crashes on a calibration loss", crashing.status === 1 && /erreur/.test(crashing.text), `exit ${crashing.status}`);
  // With --only the run is partial, so it can never be "conforme": the control is the calibration line, not the exit code.
  const alerting = launch("alerting", one);
  check("a caught calibration loss is not reported as missed (control)", /Calibration losses missed: none/.test(alerting.text), alerting.text);
}

// --- Qualification guard: the launcher never calls a head "conforme" while a grounded witness fails, a calibration
// is missing or a grounded witness is not covered; documentary and pending witnesses never count as passed ----------
// A copy of the launcher runs a small synthetic corpus against a fake journal that alerts on every save holding "LOSS".
STORE.tagged = `${KEEP}
exports.openJournal = () => { const alerts = []; let seq = 0;
  return { directory: "", append(e) { keep(e); seq++; if (e.origin === "editor-save" && e.bytes && String(e.bytes).includes("LOSS")) alerts.push({ seq, triggerSeq: seq, details: { missing: ["LOSS line"] } }); return { seq }; },
    checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => [], close() {}, prune() {} }; };`;
const base = { class: "disappearance", sources: ["selftest"], decisions: ["2026-12-03/every-disappearance"], views: ["journal"] };
const quietEvents = [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "external" }];
const W = {
  cal: { ...base, id: "st-cal", title: "calibration loss", calibration: true, versions: { v0: "LOSS line\n", v1: "\n" }, events: quietEvents,
    expect: { alert: true, lost: ["v0"], recoverable: ["v0"] } },
  quiet: { ...base, id: "st-quiet", title: "addition only", versions: { v0: "plain\n", v1: "plain\nmore\n" }, events: quietEvents, expect: { alert: false } },
  fail: { ...base, id: "st-fail", title: "grounded loss the fake journal misses", versions: { v0: "plain\n", v1: "\n" }, events: quietEvents, expect: { alert: true } },
  uncovered: { ...base, id: "st-uncovered", title: "grounded, nothing the journal can judge", versions: { v0: "plain\n", v1: "plain\nmore\n" }, events: quietEvents,
    expect: { grouping: { incidents: 1, individual: 0 } } },
  doc: { ...base, id: "st-doc", title: "documentary", documentary: "selftest: cannot run", versions: { v0: "plain\n", v1: "plain\nmore\n" }, events: quietEvents,
    expect: { alert: false, statement: "nothing to report" } },
  pendingPass: { ...base, id: "st-pending-pass", title: "pending, passes", pendingDecision: "Selftest question?", pendingTheme: "order-ambiguous",
    versions: { v0: "plain\n", v1: "plain\nmore\n" }, events: quietEvents, expect: { alert: false } },
  pendingFail: { ...base, id: "st-pending-fail", title: "pending, fails", pendingDecision: "Selftest question?", pendingTheme: "order-ambiguous",
    versions: { v0: "plain\n", v1: "plain\nmore\n" }, events: quietEvents, expect: { alert: true } },
};
let copies = 0;
// Copies the launcher next to a synthetic corpus: one file per witness, plus the fixed list of calibrations.
function corpusCopy(names, calibrations = ["st-cal"]) {
  const dir = path.join(scratch, "launcher-" + ++copies);
  cpSync(here, dir, { recursive: true, filter: src => !src.startsWith(path.join(here, "corpus")) });
  mkdirSync(path.join(dir, "corpus"), { recursive: true });
  for (const name of names) writeFileSync(path.join(dir, "corpus", `${name}.json`), JSON.stringify([W[name]], null, 2));
  writeFileSync(path.join(dir, "calibrations.json"), JSON.stringify(calibrations));
  return dir;
}
function launchCopy(dir, kind, extra = []) {
  const json = path.join(dir, "out.json");
  const out = spawnSync(process.execPath, [path.join(dir, "run.mjs"), "--journal", fakeCheckout(kind), "--work", scratch, "--json", json, ...extra], { encoding: "utf8" });
  let data = null;
  try { data = JSON.parse(readFileSync(json, "utf8")); } catch {}
  return { status: out.status, text: out.stdout + out.stderr, data };
}
const conforme = run => run.status === 0 && run.data?.verdict === "conforme" && /Verdict du corpus : CONFORME/.test(run.text);
const notConforme = run => run.status !== 0 && run.data?.verdict === "non conforme" && /Verdict du corpus : NON CONFORME/.test(run.text) && !/Verdict du corpus : CONFORME/.test(run.text);
const all = ["cal", "quiet", "doc", "pendingPass", "pendingFail"];
const control = launchCopy(corpusCopy(all), "tagged");
check("guard: grounded witnesses all passing, calibration caught, documentary and pending present → conforme (control)", conforme(control), `exit ${control.status}\n${control.text}`);
const failing = launchCopy(corpusCopy([...all, "fail"]), "tagged");
check("guard: a grounded witness that fails → exit code not 0 and verdict non conforme", notConforme(failing), `exit ${failing.status}\n${failing.text}`);
const missing = launchCopy(corpusCopy(all.filter(n => n !== "cal")), "tagged");
check("guard: a calibration whose file is removed → non conforme", notConforme(missing) && /st-cal/.test(missing.text), `exit ${missing.status}\n${missing.text}`);
const uncovered = launchCopy(corpusCopy([...all, "uncovered"]), "tagged");
check("guard: a grounded witness reported « non couvert » → non conforme", notConforme(uncovered), `exit ${uncovered.status}\n${uncovered.text}`);
const absent = launchCopy(corpusCopy(all), "empty");
check("guard: a comparator absent from the head → non conforme", notConforme(absent), `exit ${absent.status}\n${absent.text}`);
const nothing = launchCopy(corpusCopy(["doc", "pendingPass"], []), "tagged");
check("guard: a comparator with only documentary and pending witnesses (nothing grounded run) → non conforme", notConforme(nothing), `exit ${nothing.status}\n${nothing.text}`);
const partial = launchCopy(corpusCopy(all), "tagged", ["--only", "st-cal"]);
check("guard: a partial run (--only) is never conforme", notConforme(partial), `exit ${partial.status}\n${partial.text}`);
const s = control.data?.summary?.journal;
check("guard: a documentary witness is counted apart, never as passed",
  s?.documentary === 1 && s?.grounded?.["réussite"] === 2 && /documentaires[^\n]*: 1\b/i.test(control.text), JSON.stringify(s));
check("guard: a pending witness is counted apart, never as passed",
  s?.pending?.["réussite"] === 1 && s?.pending?.["échec"] === 1 && s?.grounded?.["réussite"] === 2 && /en attente de décision[^\n]*réussite 1, échec 1/i.test(control.text), JSON.stringify(s));
const criteria = ["essais multi-appareils", "mobile", "3 000 sauvegardes de laboratoire", "300 sauvegardes réelles, dont 30 sur téléphone"];
check("guard: a green corpus says it is not a qualification and lists the real criteria it does not cover",
  /ne vaut pas qualification/.test(control.text) && criteria.every(c => control.text.includes(`${c} : non couvert par le corpus`))
  && JSON.stringify(control.data?.qualification ?? []).includes("non couvert par le corpus"), control.text);
// The real corpus: removing the file that holds a calibration makes even --validate-only fail.
const realCopy = path.join(scratch, "launcher-real");
cpSync(here, realCopy, { recursive: true });
const firstCalibration = corpus.find(w => w.calibration);
const holder = (await import("node:fs")).readdirSync(path.join(realCopy, "corpus"))
  .find(f => JSON.parse(readFileSync(path.join(realCopy, "corpus", f), "utf8")).some(w => w.id === firstCalibration.id));
rmSync(path.join(realCopy, "corpus", holder));
const realRun = spawnSync(process.execPath, [path.join(realCopy, "run.mjs"), "--validate-only"], { encoding: "utf8" });
check(`guard: the real corpus without ${holder} fails validation (calibration ${firstCalibration.id} missing)`,
  realRun.status !== 0 && (realRun.stdout + realRun.stderr).includes(firstCalibration.id), `exit ${realRun.status}\n${realRun.stdout}${realRun.stderr}`);

// --- Bypasses found by the counter-check of 3ef010be: each one made a head "conforme" (exit 0) without proof --------
const invalid = run => run.status === 2 && /Invalid (options|corpus)/.test(run.text) && !/Verdict du corpus : CONFORME/.test(run.text);
// Options: a comparator option without its path, or misspelt, was ignored and the other comparator decided alone.
const noPath = launchCopy(corpusCopy(all), "tagged", ["--reconciler"]);
check("options: a comparator option without its path is refused (exit 2), never ignored", invalid(noPath), `exit ${noPath.status}\n${noPath.text}`);
const typo = launchCopy(corpusCopy(all), "tagged", ["--reconcile", fakeCheckout("empty")]);
check("options: an unknown option (misspelt --reconcile) is refused (exit 2), never ignored", invalid(typo), `exit ${typo.status}\n${typo.text}`);
// Calibrations: a comparator that caught none proves nothing; a silent journal passes every "no alert" witness.
W.calOtherView = { ...W.cal, views: ["reconciler"] };
const otherView = launchCopy(corpusCopy(["calOtherView", "quiet"]), "silent");
check("guard: a comparator that played no calibration of its view → non conforme", notConforme(otherView) && /aucun étalon/.test(otherView.text), `exit ${otherView.status}\n${otherView.text}`);
// Schema: an empty pendingDecision, or an expect that checks nothing, was judged as a grounded pass.
W.emptyPending = { ...W.pendingPass, id: "st-empty-pending", pendingDecision: "" };
const emptyPending = launchCopy(corpusCopy([...all, "emptyPending"]), "tagged");
check("schema: an empty pendingDecision is refused (exit 2), never counted as grounded", invalid(emptyPending), `exit ${emptyPending.status}\n${emptyPending.text}`);
W.nullAlert = { ...W.fail, id: "st-null-alert", expect: { alert: null } };
const nullAlert = launchCopy(corpusCopy([...all, "nullAlert"]), "tagged");
check("schema: expect { alert: null } is refused (exit 2)", invalid(nullAlert), `exit ${nullAlert.status}\n${nullAlert.text}`);
W.emptyRecoverable = { ...W.fail, id: "st-empty-recoverable", expect: { recoverable: [] } };
const emptyRecoverable = launchCopy(corpusCopy([...all, "emptyRecoverable"]), "tagged");
check("schema: expect { recoverable: [] } is refused (exit 2)", invalid(emptyRecoverable), `exit ${emptyRecoverable.status}\n${emptyRecoverable.text}`);
W.calNoAlert = { ...W.cal, expect: { recoverable: ["v0"] } };
const calNoAlert = launchCopy(corpusCopy(["calNoAlert", "quiet"]), "silent");
check("schema: a calibration without expect.alert true is refused (exit 2), even against a silent journal", invalid(calNoAlert), `exit ${calNoAlert.status}\n${calNoAlert.text}`);
// Journal: an alert that does not cite the line the witness names (another line, an ambiguous order) is not the loss.
W.wrongLine = { ...base, id: "st-wrong-line", title: "alert citing another line", versions: { v0: "LOSS line\nm: 1\n", v1: "\n" }, events: quietEvents,
  expect: { alert: true, lost: ["v0"], lines: ["m: 1"] } };
W.rightLine = { ...W.wrongLine, id: "st-right-line", title: "alert citing the line", expect: { alert: true, lost: ["v0"], lines: ["LOSS line"] } };
const wrongLine = launchCopy(corpusCopy([...all, "wrongLine"]), "tagged");
check("journal: an alert that does not cite expect.lines → échec, non conforme", notConforme(wrongLine) && /ligne perdue non citée/.test(wrongLine.text), `exit ${wrongLine.status}\n${wrongLine.text}`);
const rightLine = launchCopy(corpusCopy([...all, "rightLine"]), "tagged");
check("journal: an alert that cites expect.lines passes (control)", conforme(rightLine), `exit ${rightLine.status}\n${rightLine.text}`);

// --- v3.2 schema & guard requirements: each new requirement fails on 5a6c0017 and passes here ----------------------
// Observation limits (limite-experience / impossibilite-observation) must name their observed frontier and the new
// hypothesis that would justify retrying, must stay documentary, and are never counted as passed.
W.obsValid = { ...W.doc, id: "st-obs-valid", title: "valid observation limit",
  observationLimit: { category: "impossibilite-observation", frontier: "two offline devices typing identical bytes", retryCondition: "device-side causal journal" } };
W.obsNoFrontier = { ...W.doc, id: "st-obs-no-frontier",
  observationLimit: { category: "impossibilite-observation", frontier: "  ", retryCondition: "new hypothesis" } };
W.obsNoRetry = { ...W.doc, id: "st-obs-no-retry",
  observationLimit: { category: "limite-experience", frontier: "mobile SQLite blocked", retryCondition: "" } };
W.obsBadCat = { ...W.doc, id: "st-obs-bad-cat",
  observationLimit: { category: "unknown-limit", frontier: "f", retryCondition: "r" } };
W.obsNotDoc = { ...W.quiet, id: "st-obs-not-doc",
  observationLimit: { category: "limite-experience", frontier: "f", retryCondition: "r" } };
W.obsCal = { ...W.cal, id: "st-obs-cal", documentary: "limit",
  observationLimit: { category: "impossibilite-observation", frontier: "f", retryCondition: "r" } };
const obsControl = launchCopy(corpusCopy([...all, "obsValid"]), "tagged");
check("guard v3.2: a valid observationLimit witness is counted apart (documentary/observationLimits), never as passed",
  conforme(obsControl) && obsControl.data?.summary?.journal?.observationLimits === 1 && obsControl.data?.summary?.journal?.documentary === 2 && obsControl.data?.summary?.journal?.grounded?.["réussite"] === 2,
  JSON.stringify(obsControl.data?.summary?.journal));
check("schema v3.2: observationLimit without frontier is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "obsNoFrontier"]), "tagged")));
check("schema v3.2: observationLimit without retryCondition is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "obsNoRetry"]), "tagged")));
check("schema v3.2: observationLimit with invalid category is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "obsBadCat"]), "tagged")));
check("schema v3.2: observationLimit without documentary is refused (exit 2), never run as passed", invalid(launchCopy(corpusCopy([...all, "obsNotDoc"]), "tagged")));
check("schema v3.2: observationLimit marked as calibration is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "obsCal"], ["st-cal", "st-obs-cal"]), "tagged")));

// Purge schema expectations: purgeable must be non-empty, known, disjoint from recoverable; humanSaveIntact boolean; purge config valid.
W.emptyPurgeable = { ...W.quiet, id: "st-empty-purgeable", expect: { alert: false, purgeable: [] } };
W.overlapPurgeable = { ...W.quiet, id: "st-overlap-purgeable", expect: { alert: false, recoverable: ["v0"], purgeable: ["v0"] } };
W.unknownPurgeable = { ...W.quiet, id: "st-unknown-purgeable", expect: { alert: false, purgeable: ["v999"] } };
W.badHumanIntact = { ...W.quiet, id: "st-bad-human-intact", expect: { alert: false, humanSaveIntact: "yes" } };
W.badFaultyJudge = { ...W.quiet, id: "st-bad-faulty-judge", purge: { faultyJudge: "unknown" } };
check("schema v3.2: expect.purgeable empty list is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "emptyPurgeable"]), "tagged")));
check("schema v3.2: expect.purgeable overlapping expect.recoverable is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "overlapPurgeable"]), "tagged")));
check("schema v3.2: expect.purgeable naming an unknown version is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "unknownPurgeable"]), "tagged")));
check("schema v3.2: expect.humanSaveIntact non-boolean is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badHumanIntact"]), "tagged")));
check("schema v3.2: purge.faultyJudge invalid value is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badFaultyJudge"]), "tagged")));

// Executable purge comparator: drives store.cjs + reader.cjs, checks calibration, recoverable, purgeable and humanSaveIntact.
STORE.purgeStore = `const crypto = require("crypto");
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
exports.openJournal = () => {
  const entries = []; const blobs = new Map(); const alerts = []; let seq = 0;
  const dir = "mem-" + Math.random().toString(36).slice(2);
  (globalThis.__r3PurgeMem ??= new Map()).set(dir, { entries, blobs });
  return {
    directory: dir,
    append(e) {
      seq++;
      const hash = e.bytes ? sha(e.bytes) : null;
      if (hash) blobs.set(hash, Buffer.from(e.bytes));
      entries.push({ seq, path: e.path, sha256: hash, purgeable: e.bytes && String(e.bytes).includes("OLD") });
      if (e.bytes && String(e.bytes).includes("LOSS")) alerts.push({ seq, triggerSeq: seq, kind: "disappearance", details: { missing: ["LOSS line"] } });
      return { seq, sha256: hash };
    },
    prune() {
      for (let i = entries.length - 1; i >= 0; i--) if (entries[i].purgeable) { blobs.delete(entries[i].sha256); entries.splice(i, 1); }
    },
    checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => [], close() {},
  };
};`;
const PURGE_READER = `exports.openReader = dir => {
  const mem = globalThis.__r3PurgeMem.get(dir);
  return { entries: () => mem.entries, restore: h => mem.blobs.get(h) ?? null, close() {} };
};`;
function fakePurgeCheckout() {
  const dir = path.join(scratch, "checkout-purgeStore", "plugins", "optimike-save-journal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "store.cjs"), STORE.purgeStore);
  writeFileSync(path.join(dir, "reader.cjs"), PURGE_READER);
  return path.join(scratch, "checkout-purgeStore");
}
const purgeBase = { class: "retention", sources: ["selftest"], decisions: ["2026-12-04/retention-minimum"], views: ["purge"] };
W.pCal = { ...purgeBase, id: "st-p-cal", title: "purge cal", calibration: true, versions: { v0: "LOSS line\n", v1: "new\n", v2: "human disk\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A", path: "Note.md" }, { at: 1000, device: "A", write: "v1", by: "external", path: "Note.md" },
    { at: 1500, device: "A", write: "v2", by: "A", path: "Human.md" }, { at: 2000, purge: true }],
  expect: { alert: true, recoverable: ["v0"], humanSaveIntact: true } };
W.pClean = { ...purgeBase, id: "st-p-clean", title: "purgeable old version", versions: { v0: "OLD\n", v1: "fresh\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A" }, { at: 2000, purge: true }],
  expect: { alert: false, purgeable: ["v0"], recoverable: ["v1"] } };
W.pNotPurged = { ...purgeBase, id: "st-p-not-purged", title: "expected purgeable but kept", versions: { v0: "KEPT\n", v1: "fresh\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A" }, { at: 2000, purge: true }],
  expect: { alert: false, purgeable: ["v0"] } };
function launchPurgeCopy(names, calibrations = ["st-p-cal"]) {
  const dir = corpusCopy(names, calibrations);
  const json = path.join(dir, "out.json");
  const out = spawnSync(process.execPath, [path.join(dir, "run.mjs"), "--purge", fakePurgeCheckout(), "--work", scratch, "--json", json], { encoding: "utf8" });
  let data = null;
  try { data = JSON.parse(readFileSync(json, "utf8")); } catch {}
  return { status: out.status, text: out.stdout + out.stderr, data };
}
// Two contracts: (a) conservation today, with no purge, makes the verdict; (b) a future release is reported apart,
// "non qualifiée", never counted, with what the retired v3.3 judge said as a historical witness.
const releaseOf = (run, id) => run.data?.rows?.find(r => r.id === id)?.results?.purge?.release;
const releaseApart = (run, id) => releaseOf(run, id)?.status === "non qualifiée" && run.data?.contracts?.release?.counted === false
  && /Libération future : NON QUALIFIÉE/.test(run.text);
const purgeOk = launchPurgeCopy(["pCal", "pClean"]);
// Before (v3.3): conforme, the store's purge of v0 counted as the expected outcome.
check("contrat (a): a store that releases an accepted version today fails conservation (v0 absent), the purgeable expectation is only reported under (b)",
  notConforme(purgeOk) && /événement accepté n°1 \(v0[^)]*\) absent du magasin/.test(purgeOk.text) && releaseApart(purgeOk, "st-p-clean"), `exit ${purgeOk.status}\n${purgeOk.text}`);
const purgeKeptFail = launchPurgeCopy(["pCal", "pNotPurged"]);
// Before (v3.3): échec "non purgée". The v3.3 verdict survives as the historical witness of (b), never counted.
check("contrat (b): a version expected purgeable that stayed kept passes conservation; v3.3's « non purgée » is kept as a historical, uncounted witness",
  conforme(purgeKeptFail) && releaseApart(purgeKeptFail, "st-p-not-purged") && releaseOf(purgeKeptFail, "st-p-not-purged")?.historical?.status === "échec"
  && /non purgée/.test(JSON.stringify(releaseOf(purgeKeptFail, "st-p-not-purged")?.historical?.problems)), `exit ${purgeKeptFail.status}\n${purgeKeptFail.text}`);

// Voie B: a pendingRelease witness waits only for the release itself. A partial release, a refusal before the
// capture that needs a release, or a calibration marked pendingRelease must never read as "en attente".
const pendingStore = fakeCustomPurgeCheckout("pending", STORE.purgeStore.replace("    append(e) {\n", `    append(e) {
      if (e.bytes && String(e.bytes).includes("FULL")) {
        alerts.push({ seq: 0, triggerSeq: -1, kind: "verification-impossible", reasonCode: "journal-capacity" });
        throw Object.assign(new Error("Journal is full; retained versions were preserved"), { code: "JOURNAL_CAPACITY" });
      }
`));
const pendingBase = { ...purgeBase, pendingRelease: PENDING_RELEASE };
W.pPartial = { ...pendingBase, id: "st-p-partial-release", title: "two versions awaiting release, one released anyway",
  versions: { v0: "OLD zero\n", v1: "KEPT one\n", v2: "fresh\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A" }, { at: 1500, device: "A", write: "v2", by: "A" }, { at: 2000, purge: true }],
  expect: { alert: false, purgeable: ["v0", "v1"], recoverable: ["v2"] } };
W.pRefusedEarly = { ...pendingBase, id: "st-p-refused-early", title: "store refuses the first capture, before any release is needed",
  versions: { v0: "FULL from the start\n", v1: "second\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A", path: "Other.md", awaitsRelease: true }],
  expect: { alert: false, purgeable: ["v0"], recoverable: ["v1"] } };
W.pAwaited = { ...pendingBase, id: "st-p-awaited-refusal", title: "store refuses the capture that needs a release",
  versions: { v0: "Version zero.\n", v1: "FULL needs room\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A", path: "Other.md", awaitsRelease: true }],
  expect: { alert: false, purgeable: ["v0"], recoverable: ["v1"] } };
const awaited = launchCustomPurge(["pCal", "pAwaited"], pendingStore);
// Before (v3.3): exit 1, verdict "en attente", row status PENDING_RELEASE.
check("voie B: a signalled refusal at the awaitsRelease capture, every accepted version kept, passes conservation; the release stays non qualifiée, apart and uncounted (control)",
  conforme(awaited) && awaited.data?.rows?.find(r => r.id === "st-p-awaited-refusal")?.results?.purge?.status === "réussite"
  && releaseApart(awaited, "st-p-awaited-refusal") && releaseOf(awaited, "st-p-awaited-refusal")?.historical?.status === PENDING_RELEASE
  && !("en attente : règle de libération non qualifiée" in (awaited.data?.summary?.purge?.grounded ?? {})), `exit ${awaited.status}\n${awaited.text}`);
const partialRelease = launchCustomPurge(["pCal", "pPartial"], pendingStore);
// Before (v3.3): échec "libération partielle". Now a conservation loss first; v3.3's reading stays in the history.
check("voie B: a partial release (v0 released, v1 kept) fails conservation (v0 absent); v3.3's « libération partielle » stays a historical witness",
  notConforme(partialRelease) && /événement accepté n°1 \(v0[^)]*\) absent du magasin/.test(partialRelease.text)
  && /libération partielle/.test(JSON.stringify(releaseOf(partialRelease, "st-p-partial-release")?.historical?.problems)), `exit ${partialRelease.status}\n${partialRelease.text}`);
const early = launchCustomPurge(["pCal", "pRefusedEarly"], pendingStore);
check("voie B: JOURNAL_CAPACITY at an event not marked awaitsRelease → erreur, non conforme",
  notConforme(early) && early.data?.rows?.find(r => r.id === "st-p-refused-early")?.results?.purge?.status === "erreur", `exit ${early.status}\n${early.text}`);
W.pCalPending = { ...W.pCal, id: "st-p-cal-pending", pendingRelease: PENDING_RELEASE, expect: { ...W.pCal.expect, purgeable: ["v1"] } };
check("schema: a calibration witness marked pendingRelease is refused (exit 2)",
  invalid(launchCustomPurge(["pCal", "pCalPending"], pendingStore, ["st-p-cal", "st-p-cal-pending"])));
W.pAwaitsNoPending = { ...W.pClean, id: "st-p-awaits-no-pending", events: W.pClean.events.map((e, i) => (i === 1 ? { ...e, awaitsRelease: true } : e)) };
check("schema: awaitsRelease outside a pendingRelease witness is refused (exit 2)",
  invalid(launchCustomPurge(["pCal", "pAwaitsNoPending"], pendingStore)));

// --- Alerts comparator: closed members never notified are neither alerts nor false alerts ------------------------
const row = (over) => ({ alertId: "a" + Math.random(), path: "Note.md", kind: "local_copy_diverged", grouping: 0, state: "open",
  lines: ["Reserve the training room."], missing: ["Reserve the training room."], seenAt: 60_000, lastOpenAt: 600_000, noteAt: null, ...over });
const transientMember = row({ grouping: 3, state: "closed", lastOpenAt: 120_000 });
const lossWitness = { expect: { alert: true, lines: ["Reserve the training room."] } };
const quietWitness = { expect: { alert: false } };
check("a closed delay member without any note is not an alert",
  judgeAlerts(lossWitness, { rows: [transientMember], reachable: true }).status === "échec");
check("a closed delay member without any note is not a false alert",
  judgeAlerts(quietWitness, { rows: [transientMember], reachable: true }).status === "réussite");
const incidentWhileOpen = row({ grouping: 4, path: "", kind: "sync_delayed", state: "open", lines: [], missing: [], seenAt: 90_000, noteAt: 100_000 });
check("a delay member open when its incident note was written is an alert",
  judgeAlerts(lossWitness, { rows: [transientMember, incidentWhileOpen], reachable: true }).status === "réussite");
const incidentAfterClose = { ...incidentWhileOpen, noteAt: 300_000 };
check("a delay member closed before its incident note is not an alert",
  judgeAlerts(lossWitness, { rows: [transientMember, incidentAfterClose], reachable: true }).status === "échec");
check("a closed individual alert whose note was written stays a false alert",
  judgeAlerts(quietWitness, { rows: [row({ state: "closed", noteAt: 1_860_000 })], reachable: true }).status === "échec");
check("an alert closed by itself keeps its trace where the witness allows closing",
  judgeAlerts({ expect: { alert: true, closed: true } }, { rows: [row({ state: "closed" })], reachable: true }).status === "réussite");

// --- Alerts comparator: unconfirmed writes, managed date keys and the note delay reach the reconciler -------------
const seen = { writes: [], settings: null, options: null };
const fakeAlerts = {
  SyncReconcilerLedger: class { close() {} },
  SyncReconciler: class {
    constructor(options) {
      seen.options = options;
      try { seen.settings = JSON.parse(readFileSync(path.join(options.vaultRoot, ".obsidian/plugins/frontmatter-date-manager/data.json"), "utf8")); } catch {}
    }
    recordWrite(w) { seen.writes.push(w); }
    async tick() {}
    alerts() { return []; }
    alert() { return undefined; }
    stop() {}
  },
};
const plumbing = {
  id: "selftest", managedKeys: ["modification", "création"], alerts: { horizonMs: 60_000, alertStableMs: 120 * 60_000 },
  versions: { v0: "a\n", v1: "a\nb\n" },
  events: [{ at: 0, upload: "v0", device: "phone" }, { at: 30_000, serverWrite: { before: "v0", after: "v1", unconfirmed: true } }],
  expect: { alert: false },
};
await runAlerts(fakeAlerts, plumbing, scratch);
check("serverWrite.unconfirmed reaches the reconciler", seen.writes[0]?.unconfirmed === true, JSON.stringify(seen.writes[0]));
check("managedKeys reach the reconciler as Frontmatter Date Manager settings",
  seen.settings?.headerCreated === "modification" && seen.settings?.headerUpdated === "création", JSON.stringify(seen.settings));
check("alerts.alertStableMs reaches the reconciler", seen.options?.alertStableMs === 120 * 60_000, String(seen.options?.alertStableMs));
check("a witness with an event the alerts comparator cannot replay is not covered",
  !alertsApplies({ ...plumbing, events: [...plumbing.events, { at: 60_000, resolve: "ignored" }] }) && alertsApplies(plumbing));

// --- Reconciler comparator: nothing to judge is "non couvert", never "réussite" -----------------------------------
const delayOnly = { expect: { grouping: { incidents: 1, individual: 0 }, timing: "after-confirmation" } };
check("reconciler: no expect.alert and no finding is not covered", judgeReconciler(delayOnly, { findings: [] }).status === "non couvert");
check("reconciler: no expect.alert with findings is not covered",
  judgeReconciler(delayOnly, { findings: [{ kind: "server_content_missing", severity: "alert", missing: ["x"] }] }).status === "non couvert");
check("reconciler: expect.alert false and no finding passes (control)", judgeReconciler(quietWitness, { findings: [] }).status === "réussite");

// --- v3.3 schema & comparators: each new guard fails on 616d90d4 and passes here ----------------------------------
// 1. Schema refuses unknown values, unknown keys and empty expectations.
W.emptyExpect = { ...W.quiet, id: "st-empty-expect", expect: {} };
W.unknownExpectKey = { ...W.quiet, id: "st-unknown-expect-key", expect: { alert: false, foo: 1 } };
W.badOrder = { ...W.fail, id: "st-bad-order", expect: { alert: true, order: "inconnu" } };
W.orderWithNoAlert = { ...W.quiet, id: "st-order-no-alert", expect: { alert: false, order: "ambiguite" } };
W.badAlertKind = { ...W.fail, id: "st-bad-alert-kind", expect: { alert: true, alertKind: "autre" } };
W.badAlertReason = { ...W.fail, id: "st-bad-alert-reason", expect: { alert: true, alertReason: "autre" } };
W.badTiming = { ...W.fail, id: "st-bad-timing", expect: { alert: true, timing: "plus-tard" } };
W.badCapRefusal = { ...W.fail, id: "st-bad-cap-refusal", expect: { alert: true, capacityRefusal: "oui" } };
W.badRecovered = { ...W.fail, id: "st-bad-recovered", expect: { alert: true, recovered: "oui" } };
W.humanOnlyExpect = { ...W.quiet, id: "st-human-only", expect: { humanSaveIntact: true } };
W.badClockJump = { ...W.quiet, id: "st-bad-clockjump", events: [...quietEvents, { at: 2000, clockJump: 0 }] };
W.badConfirmDel = { ...W.quiet, id: "st-bad-confirm", events: [...quietEvents, { at: 2000, confirmDeletion: false }] };
W.unknownEventKey = { ...W.quiet, id: "st-unknown-ev", events: [...quietEvents, { at: 2000, unknownAction: true }] };
check("schema v3.3: empty expect {} is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "emptyExpect"]), "tagged")));
check("schema v3.3: unknown expect key is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "unknownExpectKey"]), "tagged")));
check("schema v3.3: unknown expect.order value is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badOrder"]), "tagged")));
check("schema v3.3: expect.order combined with expect.alert false is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "orderWithNoAlert"]), "tagged")));
check("schema v3.3: unknown expect.alertKind is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badAlertKind"]), "tagged")));
check("schema v3.3: unknown expect.alertReason is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badAlertReason"]), "tagged")));
check("schema v3.3: unknown expect.timing is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badTiming"]), "tagged")));
check("schema v3.3: non-boolean expect.capacityRefusal is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badCapRefusal"]), "tagged")));
check("schema v3.3: non-boolean expect.recovered is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badRecovered"]), "tagged")));
check("schema v3.3: expect with only humanSaveIntact is refused as empty expectation (exit 2)", invalid(launchCopy(corpusCopy([...all, "humanOnlyExpect"]), "tagged")));
check("schema v3.3: invalid clockJump (0) is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badClockJump"]), "tagged")));
check("schema v3.3: invalid confirmDeletion (false) is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "badConfirmDel"]), "tagged")));
check("schema v3.3: unknown event key is refused (exit 2)", invalid(launchCopy(corpusCopy([...all, "unknownEventKey"]), "tagged")));

// 2. Journal expect.order reads details.orderAmbiguous and details.reordered, never details.order; expect.recovered reads recoveredAt.
const journalSource = readFileSync(path.join(here, "comparators", "journal.mjs"), "utf8");
check("journal v3.3: comparator no longer reads defunct a.details?.order", !/details\?\.order\b/.test(journalSource));
STORE.orderTagged = `${KEEP}
exports.openJournal = () => { const alerts = []; let seq = 0;
  return { directory: "", append(e) { keep(e); seq++;
    const s = e.bytes ? String(e.bytes) : "";
    if (e.origin === "editor-save" && s.includes("LOSS")) alerts.push({ seq, triggerSeq: seq, details: { missing: ["LOSS line"] } });
    if (e.origin === "editor-save" && s.includes("AMBIG")) alerts.push({ seq, triggerSeq: seq, details: { orderAmbiguous: ["B", "A"] } });
    if (e.origin === "editor-save" && s.includes("REORD")) alerts.push({ seq, triggerSeq: seq, details: { reordered: ["B", "A"] } });
    if (e.origin === "editor-save" && s.includes("LEGACY")) alerts.push({ seq, triggerSeq: seq, details: { order: "ambiguite" } });
    if (e.origin === "editor-save" && s.includes("RECOV")) alerts.push({ seq, triggerSeq: seq, recoveredAt: "2026-12-01T00:00:03.000Z", details: { missing: ["RECOV"] } });
    return { seq }; },
    checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => [], close() {}, prune() {} }; };`;
W.ordAmbigOk = { ...base, id: "st-ord-ambig-ok", title: "ambig ok", versions: { v0: "AMBIG\n", v1: "x\n" }, events: quietEvents, expect: { alert: true, order: "ambiguite" } };
W.ordAmbigWrong = { ...base, id: "st-ord-ambig-wrong", title: "reordered when ambig expected", versions: { v0: "REORD\n", v1: "x\n" }, events: quietEvents, expect: { alert: true, order: "ambiguite" } };
W.ordPerteOk = { ...base, id: "st-ord-perte-ok", title: "perte ok", versions: { v0: "REORD\n", v1: "x\n" }, events: quietEvents, expect: { alert: true, order: "perte" } };
W.ordPerteWrong = { ...base, id: "st-ord-perte-wrong", title: "ambig when perte expected", versions: { v0: "AMBIG\n", v1: "x\n" }, events: quietEvents, expect: { alert: true, order: "perte" } };
W.ordLegacy = { ...base, id: "st-ord-legacy", title: "defunct details.order ignored", versions: { v0: "LEGACY\n", v1: "x\n" }, events: quietEvents, expect: { alert: true, order: "ambiguite" } };
W.recovOk = { ...base, id: "st-recov-ok", title: "recoveredAt present", versions: { v0: "RECOV\n", v1: "x\n" }, events: quietEvents, expect: { alert: true, recovered: true } };
W.recovMissing = { ...base, id: "st-recov-miss", title: "recoveredAt absent", versions: { v0: "LOSS\n", v1: "x\n" }, events: quietEvents, expect: { alert: true, recovered: true } };
check("journal v3.3: expect.order ambiguite passes on details.orderAmbiguous (control)", conforme(launchCopy(corpusCopy(["cal", "ordAmbigOk"]), "orderTagged")));
check("journal v3.3: expect.order perte passes on details.reordered (control)", conforme(launchCopy(corpusCopy(["cal", "ordPerteOk"]), "orderTagged")));
check("journal v3.3: expect.order ambiguite rejects details.reordered", notConforme(launchCopy(corpusCopy(["cal", "ordAmbigWrong"]), "orderTagged")));
check("journal v3.3: expect.order perte rejects details.orderAmbiguous", notConforme(launchCopy(corpusCopy(["cal", "ordPerteWrong"]), "orderTagged")));
check("journal v3.3: defunct details.order does not satisfy expect.order", notConforme(launchCopy(corpusCopy(["cal", "ordLegacy"]), "orderTagged")));
check("journal v3.3: expect.recovered true passes when recoveredAt is present (control)", conforme(launchCopy(corpusCopy(["cal", "recovOk"]), "orderTagged")));
check("journal v3.3: expect.recovered true rejects alert without recoveredAt", notConforme(launchCopy(corpusCopy(["cal", "recovMissing"]), "orderTagged")));

// 3. Purge v3.3: recoverable requires entryKept + restore; faultyJudge call counter; clockJump; confirmDeletion; capacityRefusal/alertReason; humanSaveIntact untested.
function fakeCustomPurgeCheckout(name, storeSource, dispSource = `exports.disappearanceSteps = function* () { return { complete: true }; };`) {
  const dir = path.join(scratch, "checkout-purge-" + name, "plugins", "optimike-save-journal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "disappearance.cjs"), dispSource);
  writeFileSync(path.join(dir, "store.cjs"), storeSource);
  writeFileSync(path.join(dir, "reader.cjs"), PURGE_READER);
  return path.join(scratch, "checkout-purge-" + name);
}
function launchCustomPurge(names, checkout, calibrations = ["st-p-cal"]) {
  const dir = corpusCopy(names, calibrations);
  const json = path.join(dir, "out.json");
  const out = spawnSync(process.execPath, [path.join(dir, "run.mjs"), "--purge", checkout, "--work", scratch, "--json", json], { encoding: "utf8" });
  let data = null;
  try { data = JSON.parse(readFileSync(json, "utf8")); } catch {}
  return { status: out.status, text: out.stdout + out.stderr, data };
}

// 3a. recoverable requires entryKept AND restore (drops entry while keeping blob in reader.restore).
const purgeDropEntryStore = `const crypto = require("crypto");
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
exports.openJournal = () => {
  const entries = []; const blobs = new Map(); const alerts = []; let seq = 0;
  const dir = "mem-" + Math.random().toString(36).slice(2);
  (globalThis.__r3PurgeMem ??= new Map()).set(dir, { entries, blobs });
  return {
    directory: dir,
    append(e) {
      seq++; const hash = e.bytes ? sha(e.bytes) : null;
      if (hash) blobs.set(hash, Buffer.from(e.bytes));
      entries.push({ seq, path: e.path, sha256: hash, dropEntryOnly: e.bytes && String(e.bytes).includes("DROP_ENTRY") });
      if (e.bytes && String(e.bytes).includes("LOSS")) alerts.push({ seq, triggerSeq: seq, kind: "disappearance", details: { missing: ["LOSS line"] } });
      return { seq, sha256: hash };
    },
    prune() { for (let i = entries.length - 1; i >= 0; i--) if (entries[i].dropEntryOnly) entries.splice(i, 1); },
    checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => [], close() {},
  };
};`;
W.pDropEntry = { ...purgeBase, id: "st-p-drop-entry", title: "entry purged but blob kept", versions: { v0: "DROP_ENTRY\n", v1: "fresh\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A" }, { at: 2000, purge: true }],
  expect: { alert: false, recoverable: ["v0"] } };
const dropEntryRun = launchCustomPurge(["pCal", "pDropEntry"], fakeCustomPurgeCheckout("dropEntry", purgeDropEntryStore));
check("purge v3.3: recoverable fails when entry is purged even if bytes survive as blob",
  notConforme(dropEntryRun) && /entrée propre est purgée/.test(dropEntryRun.text), `exit ${dropEntryRun.status}\n${dropEntryRun.text}`);

// 3b. faultyJudge call counter: store bypassing disappearance.cjs fails (0 calls); store calling it passes.
const purgeBypassJudgeStore = `const crypto = require("crypto");
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
exports.openJournal = () => {
  const entries = []; const blobs = new Map(); const alerts = []; let seq = 0;
  const dir = "mem-" + Math.random().toString(36).slice(2);
  (globalThis.__r3PurgeMem ??= new Map()).set(dir, { entries, blobs });
  return {
    directory: dir,
    append(e) {
      seq++; const hash = e.bytes ? sha(e.bytes) : null;
      if (hash) blobs.set(hash, Buffer.from(e.bytes));
      entries.push({ seq, path: e.path, sha256: hash });
      if (e.bytes && String(e.bytes).includes("LOSS")) alerts.push({ seq, triggerSeq: seq, kind: "verification-impossible" });
      return { seq, sha256: hash };
    },
    prune() {}, checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => [], close() {},
  };
};`;
const purgeCallsJudgeStore = `const crypto = require("crypto");
const { disappearanceSteps } = require("./disappearance.cjs");
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
exports.openJournal = () => {
  const entries = []; const blobs = new Map(); const alerts = []; let seq = 0; let checked = false;
  const dir = "mem-" + Math.random().toString(36).slice(2);
  (globalThis.__r3PurgeMem ??= new Map()).set(dir, { entries, blobs });
  return {
    directory: dir,
    append(e) {
      seq++; const hash = e.bytes ? sha(e.bytes) : null;
      if (hash) blobs.set(hash, Buffer.from(e.bytes));
      entries.push({ seq, path: e.path, sha256: hash });
      if (e.bytes && String(e.bytes).includes("LOSS")) alerts.push({ seq, triggerSeq: seq, kind: "disappearance" });
      return { seq, sha256: hash };
    },
    prune() {},
    checkDisappearances() {
      if (checked || entries.length < 2) return [];
      checked = true;
      try {
        const g = disappearanceSteps();
        const step = g.next();
        if (!step.done || step.value?.complete !== true) alerts.push({ seq: 1, triggerSeq: 2, kind: "verification-impossible" });
      } catch {
        alerts.push({ seq: 1, triggerSeq: 2, kind: "verification-impossible" });
      }
      return [];
    },
    openDisappearances: () => alerts, closedDisappearances: () => [], close() {},
  };
};`;
W.pFaulty = { ...purgeBase, id: "st-p-faulty", title: "faulty judge checked", purge: { faultyJudge: "throw" },
  versions: { v0: "LOSS\n", v1: "new\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "external" }, { at: 2000, purge: true }],
  expect: { alert: true, alertKind: "verification-impossible", recoverable: ["v0"] } };
const bypassRun = launchCustomPurge(["pCal", "pFaulty"], fakeCustomPurgeCheckout("bypassJudge", purgeBypassJudgeStore));
check("purge v3.3: faultyJudge fails when substitute judge was called 0 times",
  notConforme(bypassRun) && /jamais été appelé/.test(bypassRun.text), `exit ${bypassRun.status}\n${bypassRun.text}`);
const callsRun = launchCustomPurge(["pCal", "pFaulty"], fakeCustomPurgeCheckout("callsJudge", purgeCallsJudgeStore));
check("purge v3.3: faultyJudge passes when substitute judge is called and raises verification-impossible (control)",
  conforme(callsRun), `exit ${callsRun.status}\n${callsRun.text}`);

// 3c. clockJump advances now() without advancing monotonicNow(); confirmDeletion calls unconfirmedDeletions + confirmDeletion.
const purgeEventsStore = `const crypto = require("crypto");
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
exports.openJournal = ({ now, monotonicNow }) => {
  const entries = []; const blobs = new Map(); const alerts = []; const unconfirmed = []; const confirmed = new Set(); let seq = 0; let t0 = now();
  const dir = "mem-" + Math.random().toString(36).slice(2);
  (globalThis.__r3PurgeMem ??= new Map()).set(dir, { entries, blobs });
  return {
    directory: dir,
    append(e) {
      seq++; const hash = e.bytes ? sha(e.bytes) : null;
      if (hash) blobs.set(hash, Buffer.from(e.bytes));
      if (e.event === "delete") unconfirmed.push({ seq, path: e.path });
      else entries.push({ seq, path: e.path, sha256: hash, createdWall: now(), createdMono: monotonicNow() });
      if (e.bytes && String(e.bytes).includes("LOSS")) alerts.push({ seq, triggerSeq: seq, kind: "disappearance" });
      if (e.bytes && String(e.bytes).includes("CAP_FAIL")) {
        alerts.push({ seq: 0, triggerSeq: -1, kind: "verification-impossible", reasonCode: "journal-capacity" });
        throw Object.assign(new Error("full"), { code: "JOURNAL_CAPACITY" });
      }
      return { seq, sha256: hash };
    },
    unconfirmedDeletions: () => unconfirmed.filter(d => !confirmed.has(d.seq)),
    confirmDeletion(s) { confirmed.add(s); },
    prune() {
      // Purge confirmed deletion entries; also purge CLOCK_CHECK only if wall jumped AND mono also jumped (should NOT happen on clockJump).
      for (let i = entries.length - 1; i >= 0; i--) {
        const ent = entries[i];
        const delConfirmed = unconfirmed.some(d => d.path === ent.path && confirmed.has(d.seq));
        const wallJumpedNoMono = (now() - ent.createdWall) > 30 * 86400000 && (monotonicNow() - ent.createdMono) < 86400000;
        const text = blobs.get(ent.sha256)?.toString("utf8") ?? "";
        if (delConfirmed) { blobs.delete(ent.sha256); entries.splice(i, 1); }
        else if (text.includes("CLOCK_EXPECT_JUMP") && !wallJumpedNoMono) { blobs.delete(ent.sha256); entries.splice(i, 1); }
      }
    },
    checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => [], close() {},
  };
};`;
const eventsCheckout = fakeCustomPurgeCheckout("events", purgeEventsStore);
W.pClock = { ...purgeBase, id: "st-p-clock", title: "clockJump moves wall without mono",
  versions: { v0: "CLOCK_EXPECT_JUMP\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, clockJump: 3456000000 }, { at: 2000, purge: true }],
  expect: { alert: false, recoverable: ["v0"] } };
W.pConfirm = { ...purgeBase, id: "st-p-confirm", title: "confirmDeletion reaches store",
  versions: { v0: "TO_DELETE\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: null, by: "A" }, { at: 2000, confirmDeletion: true }, { at: 3000, purge: true }],
  expect: { alert: false, purgeable: ["v0"] } };
W.pCapOk = { ...purgeBase, id: "st-p-cap-ok", title: "capacity refusal verified",
  versions: { v0: "ok\n", v1: "CAP_FAIL\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A", expectCapacityRefusal: true }],
  expect: { alert: true, capacityRefusal: true, alertKind: "verification-impossible", alertReason: "journal-capacity", recoverable: ["v0"], humanSaveIntact: true } };
W.pCapMiss = { ...purgeBase, id: "st-p-cap-miss", title: "missing capacity refusal fails",
  versions: { v0: "LOSS\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }],
  expect: { alert: true, capacityRefusal: true, alertReason: "journal-capacity" } };
check("purge v3.3: clockJump advances wall clock without monotonic elapsed time (control)", conforme(launchCustomPurge(["pCal", "pClock"], eventsCheckout)));
const confirmRun = launchCustomPurge(["pCal", "pConfirm"], eventsCheckout);
// Before (v3.3): conforme (the store purging the confirmed deletion counted as expected). The store is still driven
// (unconfirmedDeletions + confirmDeletion reach it, then its prune drops v0), which conservation now refuses.
check("purge v3.3: confirmDeletion reaches the store; the purge that follows fails conservation (v0 absent), release reported apart",
  notConforme(confirmRun) && /événement accepté n°1 \(v0[^)]*\) absent du magasin/.test(confirmRun.text) && releaseApart(confirmRun, "st-p-confirm"),
  `exit ${confirmRun.status}\n${confirmRun.text}`);
check("purge v3.3: saturation checks capacityRefusal + alertReason journal-capacity (control)", conforme(launchCustomPurge(["pCal", "pCapOk"], eventsCheckout)));
check("purge v3.3: generic alert without JOURNAL_CAPACITY refusal fails capacityRefusal + alertReason",
  notConforme(launchCustomPurge(["pCal", "pCapMiss"], eventsCheckout)));

// 3d. humanSaveIntact alone is non couvert in judgePurge and reported in untested when combined.
const fakePurgeRes = { open: [], closed: [], saves: {}, capacityRefusals: [], faultyJudgeCalls: 0, restore: () => true, entryKept: () => true };
check("purge v3.3: judgePurge returns non couvert when expect only has humanSaveIntact",
  judgePurge({ expect: { humanSaveIntact: true } }, fakePurgeRes).status === "non couvert");
const combinedVerdict = judgePurge({ expect: { alert: false, humanSaveIntact: true } }, fakePurgeRes);
check("purge v3.3: judgePurge reports humanSaveIntact as untested instead of tautologically checking it",
  combinedVerdict.status === "réussite" && combinedVerdict.untested.some(u => /sauvegarde humaine/.test(u)));

// 4. Conservation contract, event by event: each faulty store (faulty/wrap.cjs, wrapping an honest store) and each
// P6 store of the second Neon review must fail with its own cause; the honest store is the control.
STORE.honest = `const crypto = require("crypto");
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
const MODE = typeof __MODE__ === "undefined" ? "honest" : __MODE__;
exports.openJournal = () => {
  const entries = []; const blobs = new Map(); const alerts = []; const closed = []; const byCapture = new Map(); let seq = 0; let episodes = 0;
  const dir = "mem-" + Math.random().toString(36).slice(2);
  (globalThis.__r3PurgeMem ??= new Map()).set(dir, { entries, blobs });
  return {
    directory: dir,
    append(e) {
      if (e.captureId && byCapture.has(e.captureId) && MODE !== "replay-duplicates") return byCapture.get(e.captureId);
      if (e.bytes && String(e.bytes).includes("FULL")) {
        if (!alerts.some(a => a.reasonCode === "journal-capacity")) alerts.push({ seq: 0, triggerSeq: -++episodes, kind: "verification-impossible", reasonCode: "journal-capacity" });
        throw Object.assign(new Error("Journal is full; retained versions were preserved"), { code: "JOURNAL_CAPACITY" });
      }
      const hash = e.bytes ? sha(e.bytes) : null;
      if (MODE === "merge-same" && hash) { const same = entries.find(x => x.sha256 === hash); if (same) return same; }
      seq++;
      if (hash) blobs.set(hash, Buffer.from(e.bytes));
      const entry = { seq, path: e.path, sha256: hash, origin: e.origin === "local" ? "external" : e.origin,
        event: e.event === "rename" && e.fromPath === e.path ? "modify" : e.event, savedAt: new Date(e.observedMs).toISOString(),
        ...(e.origin === "local" ? { localWrite: true } : {}) };
      entries.push(entry);
      if (e.captureId) byCapture.set(e.captureId, entry);
      if (e.bytes && String(e.bytes).includes("LOSS")) alerts.push({ seq, triggerSeq: seq, kind: "disappearance", details: { missing: ["LOSS line"] } });
      return entry;
    },
    resolveDisappearance(seq, triggerSeq, resolution) {
      const i = alerts.findIndex(a => a.seq === seq && a.triggerSeq === triggerSeq);
      if (i >= 0) closed.push({ ...alerts.splice(i, 1)[0], resolution });
    },
    prune() {}, checkDisappearances: () => [], openDisappearances: () => alerts, closedDisappearances: () => closed, close() {},
  };
};`;
const honestCheckout = mode => fakeCustomPurgeCheckout("honest-" + mode, `const __MODE__ = ${JSON.stringify(mode)};\n${STORE.honest}`);
const honest = honestCheckout("honest");
const honestDir = path.join(honest, "plugins", "optimike-save-journal");
const wrapFile = path.join(here, "faulty", "wrap.cjs");
function faultyCheckout(fault) {
  const dir = path.join(scratch, "checkout-faulty-" + fault, "plugins", "optimike-save-journal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "store.cjs"), `module.exports = require(${JSON.stringify(wrapFile)}).wrapStore(require(${JSON.stringify(path.join(honestDir, "store.cjs"))}), ${JSON.stringify(fault)}, ${JSON.stringify(path.join(honestDir, "reader.cjs"))});`);
  writeFileSync(path.join(dir, "reader.cjs"), `module.exports = require(${JSON.stringify(wrapFile)}).wrapReader(require(${JSON.stringify(path.join(honestDir, "reader.cjs"))}));`);
  return path.join(scratch, "checkout-faulty-" + fault);
}
W.sSat = { ...pendingBase, id: "st-s-saturation", title: "three versions, then a capture that needs room",
  versions: { v0: "Version zéro.\n", v1: "Version un.\n", v2: "Version deux.\n", v3: "FULL needs room\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A" }, { at: 2000, device: "A", write: "v2", by: "A" },
    { at: 3000, device: "A", write: "v3", by: "A", path: "Other.md", awaitsRelease: true }],
  expect: { alert: false, purgeable: ["v0"], recoverable: ["v2", "v3"] } };
W.sDup = { ...purgeBase, id: "st-s-same-bytes", title: "two distinct saves of the same bytes",
  versions: { v0: "Same bytes.\n", v1: "Other bytes.\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "A" }, { at: 2000, device: "A", write: "v0", by: "A" }],
  expect: { alert: false, recoverable: ["v0", "v1"] } };
W.sReplay = { ...purgeBase, id: "st-s-replay", title: "the same capture sent twice",
  versions: { v0: "Replayed.\n", v1: "Next.\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 500, replay: true }, { at: 1000, device: "A", write: "v1", by: "A" }],
  expect: { alert: false, recoverable: ["v0", "v1"] } };
const rowOf = (run, id) => run.data?.rows?.find(r => r.id === id)?.results?.purge;
const failsWith = (run, id, cause) => notConforme(run) && rowOf(run, id)?.status === "échec" && cause.test(JSON.stringify(rowOf(run, id)?.problems));
const honestRun = launchCustomPurge(["pCal", "sSat", "sDup", "sReplay"], honest);
check("contrat (a): the honest store passes saturation (signalled refusal), two saves of the same bytes and a replay; the release stays apart (control)",
  conforme(honestRun) && ["st-s-saturation", "st-s-same-bytes", "st-s-replay"].every(id => rowOf(honestRun, id)?.status === "réussite")
  && releaseApart(honestRun, "st-s-saturation"), `exit ${honestRun.status}\n${honestRun.text}`);
for (const [fault, witness, cause] of [
  ["silent-refusal", "sSat", /refus de capacité non signalé/],
  ["lost-blob", "sSat", /événement n°1 \(v0[^)]*\) non restaurable octet pour octet/],
  ["lost-intermediate", "sSat", /événement accepté n°2 \(v1[^)]*\) absent du magasin/],
  ["closed-parasite", "sSat", /fausse alerte close/],
  ["dropped-duplicate", "sDup", /événement accepté n°1 \(v0[^)]*\) absent du magasin/],
]) {
  const run = launchCustomPurge(["pCal", witness], faultyCheckout(fault));
  check(`magasin fautif ${fault}: conservation fails with its cause, never en attente nor conforme`, failsWith(run, W[witness].id, cause), `exit ${run.status}\n${run.text}`);
}
// Counter-review T1 (2026-12-05): faults the judge let through, each now failing conservation with its own cause. The
// two pending-decision witnesses of the real corpus count all the same: a pending decision never covers a lost version.
const { corpusWitness, CR_PENDING, CR_WITNESS } = await import("./faulty/probes.mjs");
Object.assign(W, { crIntermediate: CR_WITNESS.intermediate, crDeletion: CR_WITNESS.deletion, crBackAfterPrune: CR_WITNESS.backAfterPrune,
  // The honest store lives in memory: the final restart is left to the bench on the real journal (faulty-stores.mjs).
  crTwoEpisodes: { ...CR_WITNESS.twoEpisodes, versions: { v1: "Protected 1\n", v2: "Protected 2\n", v3: "FULL 3\n", v4: "FULL 4\n" },
    events: CR_WITNESS.twoEpisodes.events.filter(e => !e.restart) },
  crSyncPair: corpusWitness(here, CR_PENDING.syncPair), crReappearance: corpusWitness(here, CR_PENDING.reappearance) });
const crNames = ["crIntermediate", "crDeletion", "crBackAfterPrune", "crTwoEpisodes", "crSyncPair", "crReappearance"];
const crHonest = launchCustomPurge(["pCal", ...crNames], honest);
check("contre-revue T1: the honest store passes every counter-review witness, the two pending ones included (control)",
  conforme(crHonest) && crNames.every(n => rowOf(crHonest, W[n].id)?.status === "réussite"), `exit ${crHonest.status}\n${crHonest.text}`);
const pendingLost = /conservation violée ou invérifiable dans 1 témoin\(s\) en attente de décision/;
const crashing = fakeCustomPurgeCheckout("crash-pending", STORE.honest.replace("    append(e) {\n", `    append(e) {
      if (e.bytes && String(e.bytes).includes("Ligne venue de Sync")) throw new Error("store crash (selftest)");
`));
const crashRun = launchCustomPurge(["pCal", "crSyncPair"], crashing);
check("contre-revue T1: a pending-decision witness whose purge run errs never verified conservation → non conforme",
  notConforme(crashRun) && rowOf(crashRun, W.crSyncPair.id)?.status === "erreur" && pendingLost.test(crashRun.text), `exit ${crashRun.status}\n${crashRun.text}`);
for (const [fault, witness, cause] of [
  ["prune-sync-pair-30j", "crSyncPair", /après purge \([^)]*\) : événement accepté n°1 \(v0[^)]*\) absent du magasin/],
  ["reappear-drop-60j", "crReappearance", /événement accepté n°1 \(v0[^)]*\) absent du magasin/],
  ["resaturation-silent", "crTwoEpisodes", /refus JOURNAL_CAPACITY \(5000, Big4\.md\) non signalé/],
  ["seqless-receipt", "crIntermediate", /capture n°2 \(v1[^)]*\) : reçu sans seq/],
  ["prune-heal", "crBackAfterPrune", /après purge \([^)]*\) : événement n°1 \(v0[^)]*\) non restaurable/],
  ["delete-dropped", "crDeletion", /capture n°2 \(delete Note\.md[^)]*\) ni enregistrée ni refusée/],
  ["origin-swap", "crIntermediate", /événement n°1 \(v0[^)]*origine editor-save\) enregistré avec l'origine external/],
]) {
  const run = launchCustomPurge(["pCal", witness], faultyCheckout(fault));
  const pending = Boolean(W[witness].pendingDecision);
  check(`magasin fautif ${fault} (contre-revue T1): conservation fails with its cause${pending ? ", pending decision or not" : ""}, never conforme`,
    failsWith(run, W[witness].id, cause) && (!pending || pendingLost.test(run.text)), `exit ${run.status}\n${run.text}`);
}
const replayDup = launchCustomPurge(["pCal", "sReplay"], honestCheckout("replay-duplicates"));
check("contrat (a): a replay of the same identity and intention that makes a second event fails", failsWith(replayDup, "st-s-replay", /rejeu n°2 de l'intention n°1/), `exit ${replayDup.status}\n${replayDup.text}`);
const merged = launchCustomPurge(["pCal", "sDup"], honestCheckout("merge-same"));
check("contrat (a): two distinct saves of the same bytes folded into one event fail", failsWith(merged, "st-s-same-bytes", /confondues dans l'événement/), `exit ${merged.status}\n${merged.text}`);
const blindDir = path.join(scratch, "checkout-blind-reader", "plugins", "optimike-save-journal");
mkdirSync(blindDir, { recursive: true });
writeFileSync(path.join(blindDir, "store.cjs"), `module.exports = require(${JSON.stringify(path.join(honestDir, "store.cjs"))});`);
writeFileSync(path.join(blindDir, "reader.cjs"), `exports.openReader = dir => { const mem = globalThis.__r3PurgeMem.get(dir); return { restore: h => mem.blobs.get(h) ?? null, close() {} }; };`);
W.sQuiet = { ...W.sDup, id: "st-s-quiet", title: "saves with nothing but alert false to check", expect: { alert: false } };
const blind = launchCustomPurge(["pCal", "sQuiet"], path.join(scratch, "checkout-blind-reader"));
check("contrat (a): a store whose accepted events cannot be read is non couvert, never réussite",
  notConforme(blind) && rowOf(blind, "st-s-quiet")?.status === "non couvert" && /couverture absente/.test(JSON.stringify(rowOf(blind, "st-s-quiet")?.notes)), `exit ${blind.status}\n${blind.text}`);
const { CAL: probeCal, P6_READER, P6_STORES, P6_WITNESS } = await import("./faulty/probes.mjs");
W.probeCal = probeCal;
for (const id of Object.keys(P6_STORES)) {
  W[id] = P6_WITNESS[id];
  const dir = path.join(scratch, "checkout-" + id, "plugins", "optimike-save-journal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "store.cjs"), P6_STORES[id]);
  writeFileSync(path.join(dir, "reader.cjs"), P6_READER);
  const run = launchCustomPurge(["probeCal", id], path.join(scratch, "checkout-" + id), [probeCal.id]);
  const cause = { "P6-2A": /refus de capacité non signalé/, "P6-2B": /non restaurable octet pour octet/,
    "P6-2C": /fausse alerte close/, "P6-2F": /événement accepté n°2 \(v1[^)]*\) absent du magasin/ }[id];
  check(`Neon n° 2 ${id}: conservation fails with its cause, never en attente`, failsWith(run, W[id].id, cause), `exit ${run.status}\n${run.text}`);
}

rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `\n${failed} self-test(s) failed.` : "\nAll self-tests passed.");
process.exitCode = failed ? 1 : 0;
