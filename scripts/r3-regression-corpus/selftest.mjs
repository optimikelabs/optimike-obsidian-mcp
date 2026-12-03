#!/usr/bin/env node
// Self-tests of the launcher and comparators: they check the corpus's own machinery, never a head under test.
//
//   node scripts/r3-regression-corpus/selftest.mjs [--work <dir>]
//
// Each test fails on the machinery it guards before its fix: the launcher exiting 0 with a calibration loss missed
// or crashed on; the alerts comparator counting a Sync delay member closed before any note as an alert or a false
// alert, or dropping `serverWrite.unconfirmed`, `managedKeys` and `alerts.alertStableMs`; the reconciler comparator
// passing a witness it has nothing to judge on.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { alertsApplies, judgeAlerts, runAlerts } from "./comparators/alerts.mjs";
import { judgeReconciler } from "./comparators/reconciler.mjs";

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
  const alerting = launch("alerting", one);
  check("launcher exits 0 when the calibration loss is caught (control)", alerting.status === 0, `exit ${alerting.status}\n${alerting.text}`);
}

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

rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `\n${failed} self-test(s) failed.` : "\nAll self-tests passed.");
process.exitCode = failed ? 1 : 0;
