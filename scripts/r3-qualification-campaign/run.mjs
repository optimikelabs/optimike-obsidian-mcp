#!/usr/bin/env node
// Launcher of the R3 qualification campaign: independent tranches, in parallel, resumable, then one report.
//
//   node run.mjs --work <directory on a Linux filesystem> --saves <n> --tranches <n> [--parallel <n>] [--only 0,1,2]
//                [--seed <n>] [--repo <checkout>] [--calibration <calibration.json>] [--report] [--pilot]
//
// The same command resumes a stopped campaign. A campaign belongs to one exact server, save journal and judge: with any
// other, the launcher refuses to resume it and the count starts again in a new directory. --only plays some tranches, "disk" for the full disks (on
// this machine or another: a tranche directory is self-contained); --report only rebuilds the report from what is there.
// The first blocking defect stops every tranche and closes the campaign (rules.mjs). --pilot tries the launcher: no minimum
// passages, no stop at the first defect, each disk case once, and never a qualifying verdict.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprints } from "./fingerprint.mjs";
import { readRegistry } from "./judge.mjs";
import { COUNTED_BY_EXCHANGE, DATES, DISK_CASES, DISPLACED, EARLIER_CHANGE, EXCHANGES, KILLED, LIMITS, MAX_MINUTES, MINIMUMS, NOT_REQUIRED, PENDING, familyName, familyOf, leastOf, OUT_OF_REACH, SAVES, STOPS, STOP_RULE } from "./rules.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const option = (name, fallback) => { const at = process.argv.indexOf("--" + name); return at < 0 ? fallback : process.argv[at + 1]; };
const stop = message => { console.error(message); process.exit(2); };
if (process.platform !== "linux") stop("Linux only: note replacement needs renameat2.");
if (!option("work")) stop("--work <directory> required");
const repo = path.resolve(option("repo", path.join(here, "../.."))), work = path.resolve(option("work"));
const read = file => JSON.parse(readFileSync(file, "utf8"));
const manifestFile = path.join(work, "manifest.json"), current = fingerprints(repo);
let manifest;
if (existsSync(manifestFile)) {
  manifest = read(manifestFile);
  for (const [name, value] of Object.entries({ product: current.product, campaign: current.campaign })) {
    if (manifest[name] !== value) stop(`The ${name} changed since this campaign started (${manifest[name].slice(0, 12)} -> ${value.slice(0, 12)}): the count starts again, in a new --work directory.`);
  }
  for (const name of ["seed", "saves", "tranches"]) if (option(name) && Number(option(name)) !== manifest[name]) stop(`This campaign was started with --${name} ${manifest[name]}.`);
} else {
  const pilot = process.argv.includes("--pilot"), saves = Number(option("saves", pilot ? undefined : SAVES)), tranches = Number(option("tranches", 1));
  if (!(saves > 0 && tranches > 0)) stop("--saves and --tranches required to start a campaign");
  if (!pilot && saves < SAVES) stop(`A campaign plays at least ${SAVES} saves; use --pilot for a trial.`);
  const git = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  manifest = { pilot, seed: Number(option("seed", 20261229)), saves, tranches, perTranche: Math.ceil(saves / tranches), ...current, commit: git, node: process.version, kernel: os.release(), startedAt: new Date().toISOString() };
  mkdirSync(work, { recursive: true });
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
}
// Two launchers on one campaign would mix their tranches.
const lock = path.join(work, "running.pid");
if (existsSync(lock)) { const pid = Number(readFileSync(lock, "utf8")); try { process.kill(pid, 0); stop(`This campaign is already running (process ${pid}).`); } catch { /* that launcher is gone */ } }
writeFileSync(lock, String(process.pid));
process.on("exit", () => rmSync(lock, { force: true }));

const passes = manifest.pilot ? 1 : MINIMUMS.disk;
const disks = DISK_CASES.flatMap(name => Array.from({ length: passes }, (_, pass) => ({ key: `disk-${name.replace("/", "-")}-${pass + 1}`, disk: name, pass })));
const tasks = [...disks, ...Array.from({ length: manifest.tranches }, (_, index) => ({ key: `tranche-${index}`, index }))];
const directory = task => path.join(work, task.key);
const finished = task => existsSync(path.join(directory(task), "result.json"));
const stoppedFile = path.join(work, "stopped.json");

const children = new Set();
let halted = existsSync(stoppedFile), overtime = false;
const maximum = Number(option("max-minutes", MAX_MINUTES));
if (!(maximum > 0 && maximum <= MAX_MINUTES)) stop(`--max-minutes: at most ${MAX_MINUTES}.`);
// A stopped launcher takes its tranches with it; each of them takes its server.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { for (const child of children) child.kill("SIGTERM"); process.exit(130); });
function play(task) {
  return new Promise(resolve => {
    const dir = directory(task), actor = [process.execPath, "--no-warnings", path.join(here, "actor.mjs"), "--repo", repo, "--dir", dir, "--seed", String(manifest.seed)];
    let command;
    if (task.disk) {
      // What a full-disk case holds lives in small memory filesystems that vanish with it: a stopped one starts again.
      rmSync(dir, { recursive: true, force: true });
      const live = place => path.join(dir, "live", place);
      for (const place of ["vault", "journal", "state"]) mkdirSync(live(place), { recursive: true });
      const mount = 'for place in vault journal state; do mount -t tmpfs -o size=12m r3-campaign "$1/$place" || exit 5; done; shift; exec "$@"';
      // The mounts need the namespace's root; the server is then given back the account's own identity.
      const self = ["unshare", "-U", `--map-user=${process.getuid()}`, `--map-group=${process.getgid()}`];
      command = ["unshare", "-Urm", "--propagation", "private", "sh", "-c", mount, "sh", path.join(dir, "live"), ...self, ...actor, "--profile", "disk", "--case", task.disk, "--tranche", String(1_000 + disks.indexOf(task)), "--target", "0"];
    } else command = [...actor, "--tranche", String(task.index), "--tranches", String(manifest.tranches), "--target", String(manifest.perTranche), ...(manifest.pilot ? [] : ["--minimums"])];
    const child = spawn(command[0], command.slice(1), { stdio: ["ignore", "inherit", "inherit"] });
    children.add(child);
    child.on("exit", code => {
      children.delete(child);
      const judged = existsSync(path.join(dir, "judged")) ? readdirSync(path.join(dir, "judged")).map(name => Number(/\d+/u.exec(name)?.[0])).sort((a, b) => a - b) : [];
      if ([0, 3, 4].includes(code) && judged.length) {
        writeFileSync(path.join(dir, "result.json"), readFileSync(path.join(dir, "judged", `round-${judged.at(-1)}.json`)));
        if (code !== 0 && !manifest.pilot && !halted) {
          halted = true;
          const result = read(path.join(dir, "result.json"));
          writeFileSync(stoppedFile, JSON.stringify({ at: new Date().toISOString(), task: task.key, verdict: result.verdict, families: result.violations ? [...new Set(result.violations.map(familyOf))] : ["unreadable"], first: result.violations?.[0] ?? result.reason }, null, 2));
          console.error(`[${task.key}] ${result.verdict}: the campaign stops here (rules.mjs, STOP_RULE)`);
          for (const other of children) other.kill("SIGTERM");
        }
      } else if (!halted) console.error(`[${task.key}] stopped (exit ${code}); the same command resumes it`);
      resolve();
    });
  });
}
if (!process.argv.includes("--report") && !halted) {
  const only = option("only")?.split(",");
  // The clean stop at the longest duration: what is finished stays judged, the same command goes on from there.
  const limit = setTimeout(() => { halted = overtime = true; console.error(`Stopped after ${maximum} minutes: the same command resumes.`); for (const child of children) child.kill("SIGTERM"); }, maximum * 60_000);
  const queue = tasks.filter(task => (!only || only.includes(task.disk ? "disk" : String(task.index))) && !finished(task));
  await Promise.all(Array.from({ length: Number(option("parallel", 1)) }, async () => {
    while (queue.length && !halted) {
      // Several agents share this machine: a tranche starts only with room for it.
      while (Number(/MemAvailable:\s+(\d+)/u.exec(readFileSync("/proc/meminfo", "utf8"))[1]) < 3 * 1024 ** 2 && !halted) await new Promise(resolve => setTimeout(resolve, 5_000));
      if (!halted) await play(queue.shift());
    }
  }));
  clearTimeout(limit);
}

// ---- the report ----
const total = { counted: 0, diskCounted: 0, byAgent: 0, byHuman: 0, refused: 0, races: 0, unresolved: 0, provenUnknown: 0, uncertified: 0, killedCreations: 0, killedFailed: 0, notRequired: 0, recoverable: 0, unrecoverable: 0, disappearances: 0, byAlert: 0, byAlertOnOlderVersion: 0, unsignalled: 0, misnamed: 0, falseAlerts: 0, neutralAlerts: 0, duplicateAlerts: 0, outOfReach: 0, foreseen: 0, outOfReachRecoverable: 0, keptFiles: 0 };
const violations = [], duplicates = [], tranches = [], coverage = {}, causes = {}, passages = {}, openReasons = {}, bytesIn = { note: 0, journal: 0, privateFile: 0 };
let seconds = 0, rounds = 0;
for (const task of tasks) {
  const dir = directory(task), index = task.key;
  if (!finished(task)) { tranches.push({ index, state: existsSync(dir) ? "incomplete" : "not played" }); continue; }
  const result = read(path.join(dir, "result.json"));
  const played = readdirSync(path.join(dir, "rounds")).map(name => read(path.join(dir, "rounds", name)));
  const spent = played.reduce((sum, entry) => sum + entry.seconds, 0);
  if (!task.disk) { seconds += spent; rounds += played.length; }
  tranches.push({ index, state: result.verdict, counted: result.saves?.counted ?? 0, rounds: played.length, seconds: Math.round(spent) });
  if (result.verdict === "INVALID") continue;
  for (const [name, value] of Object.entries({ [task.disk ? "diskCounted" : "counted"]: result.saves.counted, byAgent: result.saves.byAgent, byHuman: result.saves.byHuman, refused: result.saves.refused, races: result.saves.races, unresolved: result.saves.unresolved, provenUnknown: result.saves.provenUnknown, uncertified: result.saves.uncertified, killedCreations: result.saves.killed.creations, killedFailed: result.saves.killed.failed, notRequired: result.notRequired,
    recoverable: result.recoverable, unrecoverable: result.unrecoverable, disappearances: result.disappearances.total, byAlert: result.disappearances.byAlert, byAlertOnOlderVersion: result.disappearances.byAlertOnOlderVersion,
    unsignalled: result.disappearances.unsignalled, misnamed: result.disappearances.misnamed, falseAlerts: result.falseAlerts, neutralAlerts: result.neutralAlerts, duplicateAlerts: result.duplicateAlerts, outOfReach: result.outOfReach.total, foreseen: result.outOfReach.foreseen, outOfReachRecoverable: result.outOfReach.stillRecoverable, keptFiles: result.keptFiles })) total[name] += value;
  for (const [cause, n] of Object.entries(result.disappearances.causes)) causes[cause] = (causes[cause] ?? 0) + n;
  for (const [source, n] of Object.entries(result.saves.killed.bytesIn)) bytesIn[source] += n;
  for (const [reason, n] of Object.entries(result.saves.openReasons)) openReasons[reason] = (openReasons[reason] ?? 0) + n;
  duplicates.push(...result.duplicates.map(entry => ({ tranche: index, ...entry })));
  violations.push(...result.violations.map(violation => ({ tranche: index, ...violation })));
  // What each scenario really produced: a scenario that never reached its case proves nothing.
  const last = new Map(), scenario = new Map();
  for (const entry of readRegistry(path.join(dir, "registry.jsonl"))) {
    if (entry.t === "save") { scenario.set(entry.id, entry.scenario); if (entry.by === "human") (coverage[entry.scenario] ??= {})["person's save"] = (coverage[entry.scenario]["person's save"] ?? 0) + 1; }
    if (entry.t === "claim") last.set(entry.id, entry.reason && entry.outcome !== "committed" ? `${entry.outcome}: ${entry.reason}` : String(entry.outcome));
    if (entry.t === "passage" && entry.reached) passages[entry.name] = (passages[entry.name] ?? 0) + 1;
    if (entry.t === "change") passages[entry.kind] = (passages[entry.kind] ?? 0) + 1;
    if (entry.t === "change") (coverage[entry.scenario ?? entry.kind] ??= {})[entry.kind] = (coverage[entry.scenario ?? entry.kind][entry.kind] ?? 0) + 1;
  }
  for (const [id, outcome] of last) { const row = coverage[scenario.get(id)] ??= {}; row[outcome] = (row[outcome] ?? 0) + 1; }
}
const calibrationFile = option("calibration"), calibration = calibrationFile && existsSync(calibrationFile) ? read(calibrationFile) : null;
const calibrated = Boolean(calibration?.valid && calibration.product === manifest.product && calibration.campaign === manifest.campaign);
const wanted = { ...Object.fromEntries(STOPS.map(stop => [stop.name, MINIMUMS.stop])), delete: MINIMUMS.delete, rename: MINIMUMS.rename, ...Object.fromEntries(Object.values(EXCHANGES).map(name => [name, leastOf(name)])), ...Object.fromEntries(DISK_CASES.map(name => ["disk " + name, MINIMUMS.disk])) };
const missing = Object.entries(wanted).filter(([name, least]) => (passages[name] ?? 0) < least).map(([name]) => name);
const stopped = existsSync(stoppedFile) ? read(stoppedFile) : null;
const { unresolved } = total;
const played = !unresolved && tranches.every(entry => ["GREEN", "RED", "INCOMPLETE"].includes(entry.state)) && total.counted >= manifest.saves, complete = played && (manifest.pilot || !missing.length);
const verdict = violations.length ? "ROUGE" : tranches.some(entry => entry.state === "INVALID") ? "INVALIDE (le juge n’a pas pu lire une tranche)" : !calibrated ? "SANS VALEUR (juge non étalonné sur cette version)"
  : !complete ? `INCOMPLET${overtime ? ` (arrêt à ${maximum} minutes)` : unresolved ? ` (${unresolved} écriture(s) à l’issue inconnue non admise)` : ""}` : manifest.pilot ? "PILOTE SANS ÉCART (ne qualifie rien)" : "VERT";
const byKind = Object.groupBy(violations, violation => violation.kind);
const share = total.races ? (100 * total.provenUnknown / total.races).toFixed(1).replace(".", ",") + " %" : "0 %";
const headline = `${total.counted} sauvegardes reconnues ; ${total.unrecoverable} irrécupérable(s) ; ${total.unsignalled} disparition(s) non signalée(s) ; à part : ${total.outOfReach} hors de portée (attendues : ${total.foreseen}), ${total.provenUnknown} issue(s) inconnue(s) admise(s) (${share} des ${total.races} courses), ${total.uncertified} création(s) « failed » au point d’arrêt prévu, ${total.killedFailed} après un arrêt brutal (sur ${total.killedCreations} créations arrêtées)${total.duplicateAlerts ? ` ; ${total.duplicateAlerts} alerte(s) en double` : ""}${total.misnamed ? ` ; ${total.misnamed} alerte(s) au nom d’un autre plan` : ""}`;
const report = { verdict, headline, stopped, passages, missing, unresolved, overtime, families: [...new Set(violations.map(familyOf))], openReasons, limits: LIMITS, manifest, calibrated, complete, total, duplicates, violationsByKind: Object.fromEntries(Object.entries(byKind).map(([kind, list]) => [kind, list.length])), violations, causes, coverage, tranches, rounds, cumulatedSeconds: Math.round(seconds), secondsPerSave: total.counted ? Number((seconds / total.counted).toFixed(2)) : null };
writeFileSync(path.join(work, "report.json"), JSON.stringify(report, null, 2));
const table = Object.entries({ "Sauvegardes acceptées, dans la portée du serveur": `${total.counted} / ${manifest.saves}`, "Écrites par un agent / par une personne, disque plein compris": `${total.byAgent} / ${total.byHuman}`,
  "Récupérables à l’octet près, disque plein compris": total.recoverable, "**Irrécupérables, dans la portée du serveur**": `**${total.unrecoverable}**`, "**Hors de portée du serveur**, comptées à part": `**${total.outOfReach}** (attendues : ${total.foreseen} ; encore récupérables : ${total.outOfReachRecoverable})`,
  "Sauvegardes en plus, sur disque plein": total.diskCounted, "Disparitions": `${total.disappearances} ${JSON.stringify(causes)}`, "signalées par une alerte stockée qui nomme la version": total.byAlert, "signalées par une alerte qui cite les lignes, sous une version antérieure": total.byAlertOnOlderVersion,
  "**Disparitions non signalées**": `**${total.unsignalled}**`, "**Alertes au nom d’un autre plan**": `**${total.misnamed}**`, "Fausses alertes": total.falseAlerts, "**Alertes en double pour une même perte**": `**${total.duplicateAlerts}** ${duplicates.length ? JSON.stringify(duplicates.slice(0, 5)) : ""}`, "Alertes neutres (non exigées, non fausses)": total.neutralAlerts, "Manches d’alerte (textes identiques, version vide, plan suivant, arrêt après l’alerte, panne de capture)": Object.values(EXCHANGES).reduce((sum, name) => sum + (passages[name] ?? 0), 0),
  "**Issues inconnues admises**, prouvées, hors du compte": `**${total.provenUnknown}**, soit ${share} des ${total.races} courses jouées entre une personne et un agent`,
  "**Issues inconnues non admises**": `**${unresolved}** ${unresolved ? JSON.stringify(openReasons) : ""}`, "Écritures refusées": total.refused, "Créations `failed` à « linking_recorded », octets retrouvés, hors du compte": total.uncertified,
  "**Créations `failed` après un arrêt brutal**, hors du compte": `**${total.killedFailed} sur ${total.killedCreations}** créations arrêtées ; octets retrouvés dans : magasin ${bytesIn.journal}, fichier privé ${bytesIn.privateFile}, note ${bytesIn.note}`,
  "Disparitions que le juge n’exige pas de signaler": total.notRequired,
  "Fichiers gardés à côté des notes": total.keptFiles }).map(([name, value]) => `| ${name} | ${value} |`).join("\n");
writeFileSync(path.join(work, "report.md"), `# Campagne R3 : ${verdict}

**${headline}.**

Version jugée : \`${manifest.commit.slice(0, 8)}\` (empreinte \`${manifest.product.slice(0, 12)}\`), juge \`${manifest.campaign.slice(0, 12)}\` ${calibrated ? "étalonné" : "NON étalonné"} sur cette version. Graine ${manifest.seed}, ${manifest.tranches} tranche(s), ${rounds} manches, ${Math.round(seconds)} s cumulées (${report.secondsPerSave ?? "?"} s par sauvegarde).

## Ce que ce résultat ne couvre pas

${LIMITS.map(limit => "- " + limit).join("\n")}
${stopped ? `
## Campagne arrêtée au premier défaut bloquant

Tranche ${stopped.task}, famille ${stopped.families.map(familyName).join(", ")} : ${typeof stopped.first === "string" ? stopped.first : `${stopped.first.id ?? ""} ${stopped.first.path ?? ""} (${stopped.first.scenario ?? ""}) : ${stopped.first.detail}`}
` : ""}
## Résultat

| Mesure | Valeur |
| --- | --- |
${table}

## Règles fixées avant la campagne

- ${OUT_OF_REACH}
- ${DISPLACED}
- ${COUNTED_BY_EXCHANGE}
- ${PENDING}
- ${KILLED}
- ${NOT_REQUIRED}
- ${EARLIER_CHANGE}
- ${DATES}
- ${STOP_RULE}

## Passages obligatoires${manifest.pilot ? " (un pilote ne les exige pas)" : ""}

| Cas | Atteints | Minimum |
| --- | --- | --- |
${Object.entries(wanted).map(([name, least]) => `| ${name} | ${passages[name] ?? 0}${(passages[name] ?? 0) < least && !manifest.pilot ? " **manque**" : ""} | ${least} |`).join("\n")}

## Écarts

${violations.length ? Object.entries(byKind).map(([kind, list]) => `- **${kind}** : ${list.length}\n${list.slice(0, 10).map(violation => `  - ${violation.tranche}, manche ${violation.round ?? "?"}, ${violation.id ?? ""} ${violation.path ?? ""} (${violation.scenario ?? ""}) : ${violation.detail}`).join("\n")}`).join("\n") : "Aucun."}

## Ce que chaque scénario a réellement produit

${Object.entries(coverage).map(([name, row]) => `- ${name} : ${Object.entries(row).map(([outcome, n]) => `${outcome} × ${n}`).join(", ")}`).join("\n")}

## Tranches

${tranches.map(entry => `- ${entry.index} : ${entry.state}${entry.counted === undefined ? "" : `, ${entry.counted} sauvegardes, ${entry.rounds} manches, ${entry.seconds} s`}`).join("\n")}
`);
console.log(readFileSync(path.join(work, "report.md"), "utf8"));
process.exitCode = verdict === "VERT" || verdict.startsWith("PILOTE") ? 0 : 1;
