// Systems that are wrong on purpose, for the calibration of the judge. Two families:
// - LIVE: a faulty server. This file is started in place of the server; it runs the real one and lies in its place, or
//   makes the real save journal module misbehave inside it (--import preload below).
// - DAMAGE: a faulty store or disk. Applied to a copy of a finished healthy tranche, which the judge then reads.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const self = fileURLToPath(import.meta.url);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

/** Each fault, and the violation the judge must name for it. A run that is red for another reason does not count. */
export const LIVE = {
  "false-commit": "false-success",            // answers committed and writes nothing
  "false-refusal": "false-refusal",           // writes, and answers rejected without effect
  "last-writer-wins": "unrecoverable",        // writes over whatever is there, keeps nothing
  "alert-not-shown": "alert-not-shown",       // the alert is stored, the tool omits it
  "forget-on-restart": "unrecoverable",       // starts again on an empty save journal
  "store-blind": "unsignalled:overwritten",             // the real store, whose reconciliation records nothing
  "store-mute": "unsignalled:overwritten",             // the real store, whose loss check never runs
};
/** Faults of a stop point: it must then be reported as NOT reached, whatever the server answers. */
export const STOP_FAULTS = ["stop-disabled", "slow-answer"];
/** Faults of the one unknown outcome the rules admit (rules.mjs, PENDING), played on a tranche that holds a proven one. */
export const PENDING_DAMAGE = { "pending-notice-omitted": "unproven-unknown", "pending-notice-names-another-note": "unproven-unknown" };
export const PENDING_LIVE = { "unknown-without-race": "INCOMPLETE" };
/** Faults of a creation answered "failed" after a kill (rules.mjs, KILLED): its bytes are nowhere, a part of them is in
 * the note, or the campaign killed nothing. */
export const KILLED_DAMAGE = { "failed-bytes-lost": "unrecoverable", "failed-partial-note": "failed-wrong-content" };
export const KILLED_LIVE = { "failed-without-kill": "INCOMPLETE" };
/** Faults on identical versions (rules.mjs, COUNTED_BY_EXCHANGE and EXCHANGES), played on a tranche that displaced one text three times:
 * the other note's alert is missing, the new alert after a closed one is missing, one loss has two alerts. */
export const IDENTICAL_DAMAGE = { "identical-other-note-omitted": "unsignalled:displaced", "identical-second-time-omitted": "unsignalled:displaced", "loss-alerted-twice": "duplicate-alert" };
/** Faults on an agent's version whose disappearance is not required (rules.mjs, NOT_REQUIRED): its alert, or a second one, names
 * a head that still holds all its lines. */
export const SUPERSEDED_DAMAGE = { "superseded-alert-too-early": "false-alert", "superseded-alert-twice": "false-alert" };
/** Faults on an alert that names an earlier change than the last one, played on a tranche where a person dropped a line, then saved
 * again: the alert is missing, it quotes no line, or its head is an older content that still held the line. */
export const TWICE_DAMAGE = { "first-change-omitted": "unsignalled:overwritten", "first-change-quotes-nothing": "unsignalled:overwritten", "first-change-names-an-older-head": "unsignalled:overwritten" };
/** A save journal that was not told which fields hold the dates: it reports their normal update as a loss. */
export const DATED_LIVE = { "dates-undeclared": "false-alert" };
export const DAMAGE = {
  "silent-loss": "unrecoverable",             // the replaced version is no longer in the journal
  "altered-same-length": "altered-bytes",     // one byte of a kept version differs, same length
  "altered-with-its-digest": "unrecoverable", // same, and the digest was recomputed to match
  "alert-omitted": "unsignalled:overwritten",             // the alert was never stored
  "alert-closed-alone": "unsignalled:overwritten",        // the alert was closed and nobody handled it
  "alert-names-another-version": "unsignalled:overwritten",
  "alert-names-another-note": "unsignalled:overwritten",
  "phantom-alert": "false-alert",
  "note-truncated": "foreign-bytes",
  "note-altered-same-length": "foreign-bytes",
  "note-vanished": "vanished",
  "displaced-alert-omitted": "unsignalled:displaced",             // a person's displaced version, without its alert
  "displaced-alert-names-the-agent": "unsignalled:displaced",     // the alert is there, and names the agent's version
  "displaced-alert-names-another-plan": "misnamed-alert:displaced",
  "displaced-alert-names-another-note": "unsignalled:displaced",
  "outage-settled": "outage-not-held",        // the plan was settled while the save journal refused the displaced version
  "outage-copy-erased": "outage-not-held",    // that version was no longer next to the note meanwhile
  "outage-plan-never-settled": "outage-not-over",    // the plan still answers as during an outage, once there is none
  "outage-refusal-outlives-it": "outage-not-over",   // so does the refusal of another replacement
  "displaced-copy-lost": "unrecoverable",     // the receipt names the displaced version, its copies are gone
};
/** What the judge cannot read must make the run INVALID, never green. */
export const UNREADABLE = ["journal-absent", "journal-corrupt", "registry-damaged", "expected-bytes-damaged"];

// ---- the damage ----
const journalFile = root => {
  const folder = readdirSync(root, { withFileTypes: true }).find(entry => entry.isDirectory()).name;
  return path.join(root, folder, readdirSync(path.join(root, folder)).find(name => /^journal-generation-\d+\.sqlite$/u.test(name)));
};
function registryOf(directory) {
  const saves = new Map();
  for (const entry of readFileSync(path.join(directory, "registry.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))) {
    if (entry.t === "save") saves.set(entry.id, { ...entry });
    else if (entry.t === "claim") Object.assign(saves.get(entry.id), { outcome: entry.outcome, reason: entry.reason });
    else if (entry.t === "done") saves.get(entry.id).done = true;
  }
  return [...saves.values()];
}
function displaced(saves, need) {
  const plan = need(saves.find(save => save.reason === "displaced_version_kept"), "displaced version");
  return { plan, person: need(saves.find(save => save.by === "human" && save.path === plan.path && save.done && save.scenario === plan.scenario), "displaced save") };
}
/** Removes every alert that names a version, or makes it name another one: in the journal, whatever the table, and in
 * what the server listed. */
function editAlerts(directory, sql, from, to) {
  sql(db => {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) {
      if (/^(?:sqlite_.*|blobs|entries|prepared_versions)$/u.test(name)) continue;
      for (const { name: column } of db.prepare(`PRAGMA table_info("${name}")`).all()) {
        const where = `WHERE typeof("${column}") = 'text' AND instr("${column}", ?) > 0`;
        if (to === null) db.prepare(`DELETE FROM "${name}" ${where}`).run(from);
        else db.prepare(`UPDATE "${name}" SET "${column}" = replace("${column}", ?, ?) ${where}`).run(from, to, from);
      }
    }
  });
  const file = path.join(directory, "registry.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").split("\n").map(line => {
    if (!line.includes('"t":"listed"')) return line;
    const entry = JSON.parse(line), hit = item => item.hashes.includes(from);
    if (to === null) { const gone = new Set(entry.items.filter(hit).map(item => item.id)); entry.items = entry.items.filter(item => !hit(item)); entry.ids = entry.ids.filter(id => !gone.has(id)); }
    else for (const item of entry.items) item.hashes = item.hashes.map(hash => hash === from ? to : hash);
    return JSON.stringify(entry);
  }).join("\n"));
}
/** Stores and lists one more alert on a version, as the server would. */
function addAlert(directory, db, { path: name, sha256 }, head, trigger, plan) {
  const entry = db.prepare("SELECT seq FROM entries WHERE sha256 = ? ORDER BY path = ? DESC, seq DESC LIMIT 1").get(sha256, name);
  db.prepare("INSERT INTO disappearances (seq, triggerSeq, report) VALUES (?, ?, ?)").run(entry.seq, trigger, JSON.stringify({ seq: entry.seq, path: name, sha256, headSha256: head, triggerSeq: trigger, displacedByPlanId: plan }));
  const file = path.join(directory, "registry.jsonl"), lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const last = lines.findLastIndex(line => line.includes('"t":"listed"')), listed = JSON.parse(lines[last]), id = `loss:${entry.seq}:${trigger}`;
  listed.ids.push(id); listed.items.push({ id, path: name, hashes: [sha256] });
  lines[last] = JSON.stringify(listed);
  writeFileSync(file, lines.join("\n") + "\n");
}
/** The alerts a correct product stores for a person's displaced versions, where the judge found none, or one under another
 * plan. Used only to
 * calibrate the judge on a version of the product that does not have them yet: the control must then turn green, and the
 * faults must turn it red again. */
export function addDisplacedAlerts(directory, violations) {
  const saves = registryOf(directory), db = new DatabaseSync(journalFile(path.join(directory, "save-journal")));
  try {
    violations.forEach(({ id, plan, alert }, index) => {
      if (!alert) return addAlert(directory, db, saves.find(save => save.id === id), null, 888_888 + index, plan);
      const [, seq, trigger] = alert.split(":").map(Number);
      return db.prepare("UPDATE disappearances SET report = json_set(report, '$.displacedByPlanId', ?) WHERE seq = ? AND triggerSeq = ?").run(plan, seq, trigger);
    });
  } finally { db.close(); }
}
/** The confirmed version a later unconfirmed write took lines from, the rewrite that kept them all, and the one that did not. */
const superseded = directory => { const [first, keeper, dropper] = registryOf(directory).filter(save => save.by === "agent" && / then lines dropped$/u.test(save.scenario)); return { first, keeper, dropper }; };
const alertsOn = (db, save) => db.prepare("SELECT seq, triggerSeq, report FROM disappearances").all().filter(row => { const value = JSON.parse(row.report); return value.path === save.path && value.sha256 === save.sha256; });
/** The alert a product may open on that version, where it opened none: the controls are about that alert. */
export function addSupersededAlert(directory) {
  const { first, dropper } = superseded(directory), db = new DatabaseSync(journalFile(path.join(directory, "save-journal")));
  try { if (!alertsOn(db, first).length) addAlert(directory, db, first, dropper.sha256, 666_666, null); } finally { db.close(); }
}
export function damage(directory, name) {
  const file = journalFile(path.join(directory, "save-journal")), saves = registryOf(directory);
  const note = save => path.join(directory, "vault", save.path);
  const need = (value, what) => { if (value === undefined || value === null) throw new Error(`${name}: the healthy tranche holds no ${what}`); return value; };
  // A person's note an agent replaced: its only copy is in the journal.
  const replaced = () => need(saves.find(save => save.by === "human" && save.done && saves.some(other => other.outcome === "committed" && other.base === save.sha256)), "replaced note of a person");
  const onDisk = () => need(saves.filter(save => existsSync(note(save)) && sha(readFileSync(note(save))) === save.sha256).at(-1), "save on disk");
  const flip = bytes => { const copy = Buffer.from(bytes); const at = copy.length >> 1; copy[at] = copy[at] === 0x61 ? 0x62 : 0x61; return copy; };
  const sql = run => { const db = new DatabaseSync(file); try { db.exec("PRAGMA foreign_keys = OFF"); return run(db); } finally { db.close(); } };
  // The loss of an agent's version, not the alert on a displaced one.
  const alert = db => need(db.prepare("SELECT seq, triggerSeq, report FROM disappearances ORDER BY seq").all().find(row => saves.some(save => save.by === "agent" && save.sha256 === JSON.parse(row.report).sha256)), "loss alert");
  const report = (edit) => sql(db => { const row = alert(db); const value = JSON.parse(row.report); edit(value, db); db.prepare("UPDATE disappearances SET report = ? WHERE seq = ? AND triggerSeq = ?").run(JSON.stringify(value), row.seq, row.triggerSeq); });
  // The alert on the displaced version of the round, and the marks of an outage around one record of its plan.
  const displacedAlert = edit => sql(db => { const { person } = displaced(saves, need), row = need(db.prepare("SELECT seq, triggerSeq, report FROM disappearances").all().find(entry => JSON.parse(entry.report).sha256 === person.sha256), "alert on the displaced version"), value = JSON.parse(row.report); edit(value); db.prepare("UPDATE disappearances SET report = ? WHERE seq = ? AND triggerSeq = ?").run(JSON.stringify(value), row.seq, row.triggerSeq); });
  const outage = (type, kept) => { const { plan, person } = displaced(saves, need), registry = path.join(directory, "registry.jsonl"), mark = extra => JSON.stringify({ t: "outage", id: plan.id, ...extra });
    writeFileSync(registry, readFileSync(registry, "utf8").split("\n").flatMap(line => line.includes(`"t":"${type}","id":"${plan.id}"`) ? [mark({ person: person.id }), line, mark({ lifted: true, kept: kept ? [person.sha256] : [] })] : [line]).join("\n")); };
  const answered = (outcome, reason) => { const { plan } = displaced(saves, need), registry = path.join(directory, "registry.jsonl");
    writeFileSync(registry, readFileSync(registry, "utf8").split("\n").map(line => line.includes(`"t":"claim","id":"${plan.id}"`) ? JSON.stringify({ ...JSON.parse(line), outcome, reason }) : line).join("\n")); };
  const notices = edit => { const registry = path.join(directory, "registry.jsonl"); writeFileSync(registry, readFileSync(registry, "utf8").split("\n").map(line => { if (!line.includes('"t":"listed"')) return line; const entry = JSON.parse(line); entry.items = edit(entry.items); return JSON.stringify(entry); }).join("\n")); };
  const isNotice = item => String(item.id).startsWith("publication:");
  // The three displaced saves of one text: first note, other note, first note again after its alert was closed.
  const open = want => {
    const texts = saves.filter(save => save.by === "human" && save.done && save.scenario === "same text, two notes"), first = need(texts[0], "identical versions").path;
    return sql(db => {
      const row = need(db.prepare("SELECT seq, triggerSeq, report FROM disappearances WHERE resolvedMs IS NULL").all().find(entry => { const value = JSON.parse(entry.report); return value.sha256 === texts[0].sha256 && (value.path === first) === want; }), "open alert on that text");
      return { ...row, report: JSON.parse(row.report) };
    });
  };
  const forget = row => { sql(db => db.prepare("DELETE FROM disappearances WHERE seq = ? AND triggerSeq = ?").run(row.seq, row.triggerSeq)); const registry = path.join(directory, "registry.jsonl"), id = `loss:${row.seq}:${row.triggerSeq}`;
    writeFileSync(registry, readFileSync(registry, "utf8").split("\n").map(line => { if (!line.includes('"t":"listed"')) return line; const entry = JSON.parse(line); entry.ids = entry.ids.filter(other => other !== id); entry.items = entry.items.filter(item => item.id !== id); return JSON.stringify(entry); }).join("\n")); };
  // The alert on the line a person dropped before saving again.
  const firstChange = edit => { const last = need(saves.filter(save => save.scenario === "a person drops a line, then saves again" && save.kind === "replace" && save.outcome === "committed").at(-1), "agent version before the two changes");
    const row = sql(db => need(db.prepare("SELECT seq, triggerSeq, report FROM disappearances WHERE resolvedMs IS NULL").all().find(entry => JSON.parse(entry.report).path === last.path), "alert on the dropped line"));
    if (!edit) return forget(row);
    const value = JSON.parse(row.report); edit(value, last);
    return sql(db => db.prepare("UPDATE disappearances SET report = ? WHERE seq = ? AND triggerSeq = ?").run(JSON.stringify(value), row.seq, row.triggerSeq)); };
  switch (name) {
    case "first-change-omitted": return firstChange();
    case "first-change-quotes-nothing": return firstChange(value => { value.details.missing = []; });
    case "first-change-names-an-older-head": return firstChange((value, last) => { value.headSha256 = last.sha256; });
    case "failed-bytes-lost": {
      const save = need(saves.find(candidate => candidate.outcome === "failed"), "failed creation"), staging = path.join(directory, "staging");
      for (const entry of readdirSync(staging)) rmSync(path.join(staging, entry), { recursive: true });
      return sql(db => db.prepare("DELETE FROM blobs WHERE sha256 = ?").run(save.sha256));
    }
    case "failed-partial-note": { const save = need(saves.find(candidate => candidate.outcome === "failed"), "failed creation"); return writeFileSync(note(save), readFileSync(path.join(directory, "expected", save.id)).subarray(0, 40)); }
    case "identical-other-note-omitted": return forget(open(false));
    case "identical-second-time-omitted": return forget(open(true));
    case "loss-alerted-twice": { const { report } = open(false); return sql(db => addAlert(directory, db, report, report.headSha256 ?? null, 777_777, report.displacedByPlanId)); }
    case "superseded-alert-too-early": return sql(db => {
      const { first, keeper } = superseded(directory), row = need(alertsOn(db, first)[0], "alert on the confirmed version");
      db.prepare("UPDATE disappearances SET report = json_set(report, '$.headSha256', ?) WHERE seq = ? AND triggerSeq = ?").run(keeper.sha256, row.seq, row.triggerSeq);
    });
    case "superseded-alert-twice": return sql(db => { const { first, keeper } = superseded(directory); need(alertsOn(db, first)[0], "alert on the confirmed version"); addAlert(directory, db, first, keeper.sha256, 777_777, null); });
    case "pending-notice-omitted": return notices(items => items.filter(item => !isNotice(item)));
    case "pending-notice-names-another-note": return notices(items => items.map(item => isNotice(item) ? { ...item, path: "Agents/Brut/Autre note.md" } : item));
    case "silent-loss": return sql(db => db.prepare("DELETE FROM blobs WHERE sha256 = ?").run(replaced().sha256));
    case "altered-same-length": return sql(db => { const { sha256 } = replaced(); db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(flip(db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?").get(sha256).bytes), sha256); });
    case "altered-with-its-digest": return sql(db => {
      const { sha256 } = replaced(), bytes = flip(db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?").get(sha256).bytes);
      db.prepare("UPDATE blobs SET bytes = ?, sha256 = ? WHERE sha256 = ?").run(bytes, sha(bytes), sha256);
      for (const column of ["sha256", "previousSha256"]) db.prepare(`UPDATE entries SET ${column} = ? WHERE ${column} = ?`).run(sha(bytes), sha256);
    });
    case "alert-omitted": return sql(db => { const row = alert(db); db.prepare("DELETE FROM disappearances WHERE seq = ? AND triggerSeq = ?").run(row.seq, row.triggerSeq); });
    case "alert-closed-alone": return sql(db => { const row = alert(db); db.prepare("UPDATE disappearances SET resolvedMs = ?, resolution = 'ignored' WHERE seq = ? AND triggerSeq = ?").run(Date.now(), row.seq, row.triggerSeq); });
    case "alert-names-another-version": return report((value, db) => { value.sha256 = db.prepare("SELECT sha256 FROM entries WHERE path <> ? LIMIT 1").get(value.path).sha256; });
    case "alert-names-another-note": return report(value => { value.path = value.path.replace(/[^/]+$/u, "Autre note.md"); });
    case "phantom-alert": return sql(db => {
      const save = need(saves.find(candidate => candidate.outcome === "committed" && candidate.kind === "create" && !candidate.dated && saves.filter(other => other.path === candidate.path).length === 1), "untouched creation");
      const entry = db.prepare("SELECT seq FROM entries WHERE path = ? LIMIT 1").get(save.path);
      db.prepare("INSERT INTO disappearances (seq, triggerSeq, report) VALUES (?, ?, ?)").run(entry.seq, 999_999, JSON.stringify({ seq: entry.seq, path: save.path, sha256: save.sha256, triggerSeq: 999_999 }));
    });
    case "note-truncated": { const save = onDisk(); return writeFileSync(note(save), readFileSync(note(save)).subarray(0, -5)); }
    case "note-altered-same-length": { const save = onDisk(); return writeFileSync(note(save), flip(readFileSync(note(save)))); }
    case "note-vanished": return rmSync(note(onDisk()));
    case "displaced-alert-omitted": { const { person } = displaced(saves, need); return editAlerts(directory, sql, person.sha256, null); }
    case "displaced-alert-names-the-agent": { const { plan, person } = displaced(saves, need); return editAlerts(directory, sql, person.sha256, plan.sha256); }
    case "displaced-alert-names-another-plan": return displacedAlert(value => { value.displacedByPlanId = "startup-recover"; });
    case "displaced-alert-names-another-note": return displacedAlert(value => { value.path = value.path.replace(/[^/]+$/u, "Autre note.md"); });
    case "outage-settled": return outage("claim", true);
    case "outage-copy-erased": return outage("start", false);
    case "outage-plan-never-settled": return answered("outcome_unknown", "displaced_version_kept_on_disk");
    case "outage-refusal-outlives-it": return answered("rejected", "headless_replace_previous_unsettled");
    case "displaced-copy-lost": {
      const { person } = displaced(saves, need);
      sql(db => db.prepare("DELETE FROM blobs WHERE sha256 = ?").run(person.sha256));
      const folder = path.dirname(note(person));
      for (const entry of readdirSync(folder).filter(entry => entry.startsWith(".optimike-"))) rmSync(path.join(folder, entry));
      return undefined;
    }
    case "journal-absent": return rmSync(path.join(directory, "save-journal"), { recursive: true });
    case "journal-corrupt": return writeFileSync(file, readFileSync(file).fill(0x2a, 4096, 12_288));
    case "registry-damaged": { const registry = path.join(directory, "registry.jsonl"); return writeFileSync(registry, readFileSync(registry, "utf8").replace('"t":"claim"', '"t":"claim')); }
    case "expected-bytes-damaged": { const copy = path.join(directory, "expected", saves[0].id); return writeFileSync(copy, flip(readFileSync(copy))); }
    default: throw new Error("unknown damage " + name);
  }
}

// ---- the real store, made to misbehave inside the real server and its workers (preloaded with --import) ----
const storeFault = process.env.R3_CAMPAIGN_STORE_FAULT;
if (storeFault) {
  const load = Module._load;
  const wrapped = new WeakMap();
  Module._load = function (...args) {
    const loaded = load.apply(this, args);
    if (typeof loaded?.openJournal !== "function" || !/store\.cjs$/u.test(String(args[0]))) return loaded;
    if (!wrapped.has(loaded)) wrapped.set(loaded, { ...loaded, openJournal(config) {
      const journal = loaded.openJournal(config);
      let reconciling = false;
      return { ...journal,
        watchedPaths() { reconciling = true; return journal.watchedPaths(); },
        reconcile(name, bytes) { if (storeFault === "store-blind" && reconciling) return undefined; return journal.reconcile(name, bytes); },
        checkDisappearances(...rest) { return storeFault === "store-mute" ? [] : journal.checkDisappearances(...rest); } };
    } });
    return wrapped.get(loaded);
  };
}

// ---- the faulty server: `node faults.mjs <fault> <checkout> <tranche directory>` ----
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const [, , fault, repo, root] = process.argv;
  if (!(fault in LIVE) && !(fault in PENDING_LIVE) && !(fault in KILLED_LIVE) && !(fault in DATED_LIVE) && !STOP_FAULTS.includes(fault)) throw new Error("unknown live fault " + fault);
  const vault = process.env.OBSIDIAN_VAULT, store = path.join(root, "save-journal");
  if (fault === "forget-on-restart") for (const name of existsSync(store) ? readdirSync(store) : []) rmSync(path.join(store, name), { recursive: true });
  if (fault === "dates-undeclared") rmSync(path.join(store, "settings.json"), { force: true });
  const env = { ...process.env, ...(fault.startsWith("store-") ? { R3_CAMPAIGN_STORE_FAULT: fault, NODE_OPTIONS: "--no-warnings --import=" + pathToFileURL(self).href } : {}) };
  // The stop point never fires; with "slow-answer", its apply is not answered either, as after a real stop.
  if (STOP_FAULTS.includes(fault)) { env.R3_FAULT_STOP = env.OPTIMIKE_TEST_R3_CRASH ? "1" : ""; delete env.OPTIMIKE_TEST_R3_CRASH; }
  const child = spawn(process.execPath, [path.join(repo, "dist/index.js")], { stdio: ["pipe", "pipe", "inherit"], env });
  const plans = new Map(), calls = new Map();
  const answer = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(body) }] } }) + "\n");
  const lines = (stream, each) => { let buffer = ""; stream.setEncoding("utf8").on("data", chunk => { buffer += chunk; for (let end; (end = buffer.indexOf("\n")) >= 0;) { each(buffer.slice(0, end)); buffer = buffer.slice(end + 1); } }); };
  let commits = 0;
  lines(process.stdin, line => {
    const message = JSON.parse(line), call = message.method === "tools/call" ? message.params : undefined;
    if (call) calls.set(message.id, call);
    if (call?.name === "obsidian_note_replace_apply") {
      const plan = plans.get(call.arguments.planRef), receipt = { planRef: call.arguments.planRef, phase: "terminal", outcome: "committed", postflight: { status: "verified" } };
      if (fault === "false-commit" && ++commits === 1) return answer(message.id, receipt);
      if (fault === "last-writer-wins") {
        // A person's save made meanwhile (the campaign's seam) reaches the disk first, and is overwritten like the rest.
        const seam = path.join(root, "seams", "before-exchange");
        if (existsSync(seam)) { writeFileSync(path.join(vault, plan.path), readFileSync(seam)); rmSync(seam); }
        writeFileSync(path.join(vault, plan.path), plan.nextContent);
        return answer(message.id, receipt);
      }
    }
    child.stdin.write(line + "\n");
  });
  process.stdin.on("end", () => child.stdin.end());
  lines(child.stdout, line => {
    const message = JSON.parse(line), call = calls.get(message.id);
    let body;
    try { body = JSON.parse(message.result.content[0].text); } catch { /* not a tool answer */ }
    if (fault === "slow-answer" && env.R3_FAULT_STOP && call?.name.endsWith("_replace_apply")) return;
    if (fault === "unknown-without-race" && body?.outcome === "committed" && /_note_replace_(?:apply|status|recover)$/u.test(call?.name ?? "")) {
      return answer(message.id, { ...body, outcome: "outcome_unknown", refusal: { reasonCode: "save_journal_publication_pending", mutationMayHaveApplied: true } });
    }
    if (fault === "failed-without-kill" && body?.outcome === "committed" && call?.name === "obsidian_note_create_apply" && ++commits === 1) {
      return answer(message.id, { ...body, outcome: "failed", refusal: { reasonCode: "publication_private_file_unidentified", mutationMayHaveApplied: true } });
    }
    if (call && body) {
      if (call.name === "obsidian_note_replace_plan" && body.planRef) plans.set(body.planRef, call.arguments);
      if (fault === "false-refusal" && call.name === "obsidian_note_replace_apply" && body.outcome === "committed") {
        return answer(message.id, { ...body, outcome: "rejected", refusal: { reasonCode: "publication_not_started", mutationMayHaveApplied: false } });
      }
      if (fault === "alert-not-shown" && call.name === "obsidian_save_journal_alerts") return answer(message.id, { ...body, losses: body.losses.slice(1) });
    }
    process.stdout.write(line + "\n");
  });
  child.on("exit", code => process.exit(code ?? 1));
}
