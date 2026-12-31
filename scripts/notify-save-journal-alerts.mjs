#!/usr/bin/env node
// Tells the owner of a vault that the save journal (Obsidian Desktop extension optimike-save-journal)
// has open alerts, or that the Sync of a server copy (scripts/obsidian-sync-heartbeat.mjs) is refused,
// failing or stopped, through a program the operator chooses. Run it from the system's task scheduler:
// it is not part of the MCP server and needs neither the server nor Obsidian to be running.
//
//   node scripts/notify-save-journal-alerts.mjs --journal <dir> --state <file> [options] -- <program> [argument...]
//   node scripts/notify-save-journal-alerts.mjs --sync-receipt <file> --state <file> [options] -- <program> [argument...]
//
// The journal is read with reader.cjs (openAlertReader) only: nothing is marked shown, handled or
// confirmed, and nothing is written in the journal folder or the vault. The Sync receipt is only read. The message never names a
// note, a path, a vault, a hash or a machine, and neither does this command's own output: its errors
// are fixed texts, and what the program prints is dropped (its exit code is reported).
// An alert counts as announced only once the program exited 0: any other outcome is tried again at
// the next run, so a message can arrive twice but is not dropped. See OPERATIONS.md for the setup.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const EXIT = { ok: 0, usage: 2, unverifiable: 3, undelivered: 4, unverifiableUndelivered: 5, busy: 6 };
const USAGE = `Usage: node notify-save-journal-alerts.mjs [--journal <dir>] [--sync-receipt <file>] --state <file> [options] -- <program> [argument...]

  --journal <dir>         the folder that holds journal-generation-<n>.sqlite (absolute path, only read)
  --sync-receipt <file>   the receipt obsidian-sync-heartbeat.mjs writes (absolute path, only read)
                          give --journal, --sync-receipt or both
  --state <file>          what was already announced (absolute path, outside the vault and the journal)
  --sync-stale-minutes <n>  tell when the receipt is older than this, 1 to 1440 (default 15)
  --sync-error-minutes <n>  tell a Sync error without a safety refusal once it lasts, 1 to 1440 (default 30)
  --remind-hours <n>      repeat while something stays open, 1 to 720 (default 24)
  --timeout-seconds <n>   stop the program after this time, 1 to 600 (default 60)
  --lang en|fr            language of the message (default en)
  --mail-to <address>     put To, Subject and MIME headers before the text, for a sendmail-like program
  --dry-run               print what would be sent; start and write nothing
  --test-message          send a message marked as a test; read no journal or receipt, change no state

The program (absolute path) is started without a shell and gets the message on its standard input.
It must exit 0 only when it accepted the message: this command trusts that code, and cannot tell
that a program which exits 0 without reading the message did not send it. What it prints is dropped;
the step that failed and its exit code are reported.

Exit codes: 0 checked, and nothing was due or the message was accepted; 1 unexpected error;
2 wrong usage; 3 the journal, the receipt or the state could not be checked, and the owner was told now or earlier;
4 the message was not delivered for certain, or could not be recorded: tried again next time;
5 both 3 and 4; 6 another run is in progress, nothing was done.`;

// The journal schemas (PRAGMA user_version) whose alerts this command knows, and their base tables.
// The reader answers "no alert" for a table it does not find, so another schema is refused here.
const KNOWN_SCHEMAS = new Set([4, 5]);
const BASE_TABLES = ["entries", "blobs", "heads", "disappearances", "retention_clock", "retention_unreadable"];
// A daily task never runs at the same second: a reminder may come this much early rather than a day late.
const REMINDER_SLACK_MS = 10 * 60_000;
// What can be announced about Sync. The refusal codes are the producer's own: any code is a refusal.
const SYNC_BLOCKS = ["refused", "stopped", "failing"];

const PROBLEMS = {
  "reader-unavailable": "the journal reader (plugins/optimike-save-journal) could not be loaded",
  "journal-absent": "there is no save journal in the folder given with --journal",
  "journal-other-generation": "another generation of the journal is installed than the one this version reads",
  "journal-replaced": "the journal is not the one its generation authority registered, or that registration is missing",
  "journal-wal": "the journal or its generation authority is in WAL mode, which the journal never uses; it was not opened",
  "journal-schema-unknown": "the journal has a schema this version does not know",
  "journal-unreadable": "the journal could not be read",
  "state-corrupt": "the state file is damaged; it is set aside as <state>.corrupt once the owner is told",
  "state-unavailable": "the state file or its lock cannot be used, so every run sends a message",
  "sync-receipt-absent": "there is no file at the path given with --sync-receipt",
  "sync-receipt-unreadable": "the Sync receipt could not be read, or is not one this version understands",
};
class Problem extends Error {
  constructor(code) { super(code); this.code = code; }
}
class UsageError extends Error {}

const MESSAGES = {
  en: {
    alerts: count => [`Save journal: ${count} ${count === 1 ? "alert" : "alerts"} to check`,
      `The save journal has ${count} open ${count === 1 ? "alert" : "alerts"} to check.`,
      "Read them on the computer that keeps the journal: in Obsidian with the command \"Review save alerts\", or with the MCP tool obsidian_save_journal_alerts.",
      "This message names no note on purpose. Nothing was marked as seen or handled."],
    unverifiable: ["Save journal: check impossible",
      "The save journal could not be checked. This does not mean that all is well: there may be open alerts.",
      "On the computer that keeps the journal, run the check by hand with --dry-run to see the cause."],
    test: ["TEST - Save journal: test message",
      "This is a test message. It says nothing about the state of the save journal: nothing was checked."],
    sync: {
      refused: () => ["Sync: refused for safety",
        "The synchronization of the server copy was refused for safety. That copy neither receives nor sends changes until the cause is fixed.",
        "On the computer that keeps the copy, the cause is in the \"refusal\" field of the Sync receipt. What to do is in OPERATIONS.md, section \"External Sync heartbeat\".",
        "Do not force the synchronization before you have checked the content of that copy."],
      failing: ({ error }) => [`Sync: failing for more than ${error} minutes`,
        `The synchronization of the server copy has not succeeded for more than ${error} minutes. The receipt gives no safety refusal: check the network, the account and the Sync service.`,
        "On the computer that keeps the copy, run the synchronization by hand to see the cause."],
      stopped: ({ stale }) => ["Sync: no recent sign",
        `The synchronization of the server copy gives no recent sign: its receipt is missing, unreadable or more than ${stale} minutes old.`,
        "The program that runs it may have stopped, and that copy may no longer receive changes. Check its scheduled task on the computer that keeps the copy."],
      resumed: () => ["Sync: working again",
        "The synchronization of the server copy works again: a pass succeeded after the block that was announced."],
      unverifiable: () => ["Sync: check impossible",
        "The synchronization of the server copy could not be followed, because this check cannot use its own state file. An earlier block may still be there.",
        "On the computer that keeps the copy, run the check by hand with --dry-run to see the cause."],
      test: () => ["TEST - Sync: test message",
        "This is a test message. It says nothing about the synchronization: nothing was checked."],
    },
  },
  fr: {
    alerts: count => [`Journal de sauvegarde : ${count} ${count === 1 ? "alerte" : "alertes"} à vérifier`,
      `Le journal de sauvegarde a ${count} ${count === 1 ? "alerte ouverte" : "alertes ouvertes"} à vérifier.`,
      "À lire sur l’ordinateur qui tient le journal : dans Obsidian avec la commande « Consulter les alertes de sauvegarde », ou avec l’outil MCP obsidian_save_journal_alerts.",
      "Ce message ne nomme volontairement aucune note. Rien n’a été marqué comme vu ni traité."],
    unverifiable: ["Journal de sauvegarde : vérification impossible",
      "Le journal de sauvegarde n’a pas pu être vérifié. Cela ne veut pas dire que tout va bien : des alertes sont peut-être ouvertes.",
      "Sur l’ordinateur qui tient le journal, lancez la vérification à la main avec --dry-run pour voir la cause."],
    test: ["TEST - Journal de sauvegarde : message d’essai",
      "Ceci est un message d’essai. Il ne dit rien de l’état du journal de sauvegarde : rien n’a été vérifié."],
    sync: {
      refused: () => ["Synchronisation : refusée par sécurité",
        "La synchronisation de la copie serveur a été refusée par sécurité. Cette copie ne reçoit et n’envoie plus de changements tant que la cause n’est pas corrigée.",
        "Sur l’ordinateur qui tient la copie, la cause est dans le champ « refusal » du reçu Sync. La marche à suivre est dans OPERATIONS.fr.md, section « Reçu Sync externe ».",
        "Ne forcez pas la synchronisation avant d’avoir vérifié le contenu de cette copie."],
      failing: ({ error }) => [`Synchronisation : en échec depuis plus de ${error} minutes`,
        `La synchronisation de la copie serveur n’a pas réussi depuis plus de ${error} minutes. Le reçu ne donne aucun refus de sécurité : vérifiez le réseau, le compte et le service Sync.`,
        "Sur l’ordinateur qui tient la copie, lancez la synchronisation à la main pour voir la cause."],
      stopped: ({ stale }) => ["Synchronisation : aucun signe récent",
        `La synchronisation de la copie serveur ne donne aucun signe récent : son reçu est absent, illisible ou vieux de plus de ${stale} minutes.`,
        "Le programme qui la lance est peut-être arrêté, et cette copie ne reçoit peut-être plus les changements. Vérifiez sa tâche planifiée sur l’ordinateur qui tient la copie."],
      resumed: () => ["Synchronisation : elle a repris",
        "La synchronisation de la copie serveur a repris : une passe a réussi après le blocage annoncé."],
      unverifiable: () => ["Synchronisation : vérification impossible",
        "La synchronisation de la copie serveur n’a pas pu être suivie, car cette vérification ne peut pas utiliser son propre fichier d’état. Un blocage antérieur est peut-être toujours là.",
        "Sur l’ordinateur qui tient la copie, lancez la vérification à la main avec --dry-run pour voir la cause."],
      test: () => ["TEST - Synchronisation : message d’essai",
        "Ceci est un message d’essai. Il ne dit rien de la synchronisation : rien n’a été vérifié."],
    },
  },
};

function render([subject, ...lines], mailTo) {
  const body = lines.join("\n\n") + "\n";
  if (!mailTo) return `${subject}\n\n${body}`;
  const encoded = /^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`;
  return `To: ${mailTo}\nSubject: ${encoded}\nMIME-Version: 1.0\nContent-Type: text/plain; charset=utf-8\n` +
    `Content-Transfer-Encoding: 8bit\n\n${body}`;
}

function parse(argv) {
  const end = argv.indexOf("--");
  let values;
  try {
    ({ values } = parseArgs({ args: end < 0 ? argv : argv.slice(0, end), strict: true, allowPositionals: false, options: {
      journal: { type: "string" }, state: { type: "string" }, lang: { type: "string", default: "en" },
      "remind-hours": { type: "string", default: "24" }, "timeout-seconds": { type: "string", default: "60" },
      "sync-receipt": { type: "string" }, "sync-stale-minutes": { type: "string", default: "15" },
      "sync-error-minutes": { type: "string", default: "30" },
      "mail-to": { type: "string" }, "dry-run": { type: "boolean" }, "test-message": { type: "boolean" },
      help: { type: "boolean" },
    } }));
  } catch (error) {
    // Node's own text repeats the argument, which can be a path.
    throw new UsageError({ ERR_PARSE_ARGS_UNKNOWN_OPTION: "Unknown option.",
      ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL: "Unexpected argument before --: quote a path that holds a space." }[error.code] ??
      "An option has no value, or one it does not take.");
  }
  if (values.help) return { help: true };
  const whole = (name, max) => {
    const value = Number(values[name]);
    if (!/^\d+$/.test(values[name]) || value < 1 || value > max) throw new UsageError(`--${name} is a whole number from 1 to ${max}.`);
    return value;
  };
  const command = end < 0 ? [] : argv.slice(end + 1);
  const options = { command, dryRun: Boolean(values["dry-run"]), test: Boolean(values["test-message"]), mailTo: values["mail-to"],
    remindMs: whole("remind-hours", 720) * 3_600_000, timeoutMs: whole("timeout-seconds", 600) * 1000,
    syncReceipt: values["sync-receipt"], syncMinutes: { stale: whole("sync-stale-minutes", 1440), error: whole("sync-error-minutes", 1440) },
    text: Object.hasOwn(MESSAGES, values.lang) ? MESSAGES[values.lang] : undefined };
  if (!options.text) throw new UsageError("--lang is en or fr.");
  if (options.mailTo !== undefined && !/^[^\s<>,;:"]+@[^\s<>,;:"]+$/.test(options.mailTo)) throw new UsageError("--mail-to is one bare address.");
  if (!command.length && !options.dryRun) throw new UsageError("Give the program that sends the message after --.");
  if (command.length && !path.isAbsolute(command[0])) throw new UsageError("Give the absolute path of the program: a scheduled task has its own PATH.");
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command[0] ?? "")) {
    throw new UsageError("A .cmd or .bat file needs a shell, which this command never starts: give an executable.");
  }
  if (options.test) return options;
  const watchesSync = values["sync-receipt"] !== undefined;
  for (const name of [...(watchesSync && values.journal === undefined ? [] : ["journal"]), ...(watchesSync ? ["sync-receipt"] : []), "state"]) {
    if (!values[name] || !path.isAbsolute(values[name])) throw new UsageError(`--${name} is required, as an absolute path.`);
  }
  return { ...options, journal: values.journal && path.resolve(values.journal), state: path.resolve(values.state),
    syncReceipt: watchesSync ? path.resolve(values["sync-receipt"]) : undefined };
}

function realWithMissing(name) {
  try { return fs.realpathSync.native(name); } catch {
    const parent = path.dirname(name);
    return parent === name ? name : path.join(realWithMissing(parent), path.basename(name));
  }
}
/** Refuses a state file in the journal's storage or in a vault: the journal's own folder is named after its vault's path.
 * Without a journal, only a folder that holds .obsidian is known to be a vault. */
function checkStateLocation(state, journal, { inside, vaultIdFor } = {}) {
  const folder = realWithMissing(path.dirname(state));
  const kept = journal && realWithMissing(journal);
  const vaultId = kept && path.basename(kept);
  if (kept && inside(/^[\da-f]{64}$/.test(vaultId) ? path.dirname(kept) : kept, folder)) {
    throw new UsageError("Keep the state file out of the journal's storage folder.");
  }
  for (let at = folder; ; at = path.dirname(at)) {
    let vault = fs.existsSync(path.join(at, ".obsidian"));
    try { vault ||= Boolean(kept) && vaultIdFor(at) === vaultId; } catch { /* a folder that does not exist yet */ }
    if (vault) throw new UsageError("Keep the state file out of the vault.");
    if (at === path.dirname(at)) return;
  }
}

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** A journal's or a receipt's place, opaque: what was announced belongs to it, even when nothing can be read there. */
function placeOf(directory) {
  const real = realWithMissing(directory);
  return digest(["place", process.platform === "linux" ? real : real.toLowerCase()]);
}
/** Reads the header without SQLite, which creates -shm and -wal files beside a WAL database even to read it. */
function refuseWal(file) {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, "r");
  let size;
  try { size = fs.readSync(fd, header, 0, 20, 0); } finally { fs.closeSync(fd); }
  if (!size) return; // an empty file: its schema is refused below
  if (size < 20 || header.toString("latin1", 0, 16) !== "SQLite format 3\0") throw new Problem("journal-unreadable");
  if (header[18] !== 1 || header[19] !== 1) throw new Problem("journal-wal");
}
/** The journal's own identity (null in an older format), once it is the one the authority registered, as the store requires. */
function registeredIdentity(db, store, attached) {
  const tables = schema => new Set(db.prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type = 'table'`).all().map(row => row.name));
  const journal = tables("main"), authority = attached ? tables("authority") : new Set();
  if (!KNOWN_SCHEMAS.has(db.prepare("PRAGMA main.user_version").get().user_version) || !BASE_TABLES.every(name => journal.has(name))) {
    throw new Problem("journal-schema-unknown");
  }
  if (authority.size && !authority.has("generations")) throw new Problem("journal-replaced");
  if (authority.size && db.prepare("SELECT 1 FROM authority.generations WHERE generation <> ?").get(store.GENERATION)) {
    throw new Problem("journal-other-generation");
  }
  const mine = journal.has("journal_identity") ? db.prepare("SELECT id FROM main.journal_identity WHERE slot = 1").get()?.id ?? null : null;
  const registered = authority.has("journal_identities")
    ? db.prepare("SELECT journal, id FROM authority.journal_identities WHERE generation = ?").get(store.GENERATION) : undefined;
  if (mine !== (registered?.id ?? null) || (registered && registered.journal !== store.DB_NAME)) throw new Problem("journal-replaced");
  return mine;
}

/** One opaque key for each thing to check: open alerts, active causes of refusal and unread notes. */
function openAlerts(directory, place, { store, reader }) {
  const file = path.join(directory, store.DB_NAME), authority = path.join(directory, store.AUTHORITY_NAME);
  let names;
  try {
    names = fs.readdirSync(directory);
    if (!fs.statSync(file).isFile()) throw new Problem("journal-absent");
  } catch (error) {
    throw new Problem(error.code === "ENOENT" || error.code === "ENOTDIR" || error instanceof Problem ? "journal-absent" : "journal-unreadable");
  }
  if (names.some(name => Number(/^journal-generation-(\d+)\.sqlite$/.exec(name)?.[1]) > store.GENERATION)) throw new Problem("journal-other-generation");
  const attached = names.includes(store.AUTHORITY_NAME);
  const files = attached ? [file, authority] : [file];
  const identities = () => files.map(name => { const { dev, ino } = fs.statSync(name, { bigint: true }); return `${dev}:${ino}`; }).join();
  const opened = [];
  // The headers are read again before each use of SQLite, always between transactions: on POSIX, closing a file
  // drops the locks this process holds on it. A journal converted to WAL in the instant between is not caught.
  const open = connect => {
    files.forEach(refuseWal);
    const connection = connect();
    opened.push(connection);
    return connection;
  };
  try {
    const before = identities();
    const db = open(() => new DatabaseSync(file, { readOnly: true }));
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
    if (attached) db.prepare("ATTACH DATABASE ? AS authority").run(authority);
    // Checked before and after the alerts are read, each time in one short view of both files. Never kept open
    // meanwhile: a save of the extension would wait for this command, and the reader below for that save.
    const checked = () => {
      files.forEach(refuseWal);
      db.exec("BEGIN");
      try { return registeredIdentity(db, store, attached) ?? place; } finally { db.exec("ROLLBACK"); }
    };
    const identity = checked();
    const alerts = open(() => reader.openAlertReader(directory));
    const found = alerts.read(() => [
      ...alerts.publicationNotices("open").map(notice => ["publication", notice.planId]),
      ...alerts.losses("open").map(loss => loss.reasonCode === "earlier-journal"
        ? ["earlier-journal", loss.path]
        // Alerts a full journal could only count share one identity: a new one changes the count or the date.
        : ["loss", loss.seq, loss.triggerSeq, loss.path, ...(loss.unrecorded ? [loss.unrecorded, loss.savedAt] : [])]),
      ...alerts.unreadNotes().map(note => ["unread", note]),
    ]);
    for (const cause of open(() => reader.openReader(directory)).causes()) if (cause.active) found.push(["cause", cause.id]);
    if (checked() !== identity || identities() !== before) throw new Problem("journal-replaced");
    return [...new Set(found.map(item => digest([identity, ...item])))];
  } catch (error) {
    throw error instanceof Problem ? error : new Problem("journal-unreadable");
  } finally {
    for (const connection of opened) try { connection.close(); } catch { /* read-only */ }
  }
}

/** What the receipt says now. Without a usable receipt, nothing was ever heard. Only a success of a named vault
 * and client, with dates in order, proves anything: the producer carries an old one along, even from a clock that was ahead. */
function readReceipt(file, at, staleMs) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 65_536) throw new Error();
    const { vaultBinding, clientBinding, heartbeatAt, state, refusal, lastSuccessfulPull } = JSON.parse(fs.readFileSync(file, "utf8"));
    const heard = Date.parse(heartbeatAt), success = Date.parse(lastSuccessfulPull?.completedAt);
    const inOrder = Date.parse(lastSuccessfulPull?.startedAt) <= success && success <= heard && heard <= Date.now();
    const [vault, client] = [vaultBinding, clientBinding].map(binding => typeof binding === "string" ? digest(["binding", binding]) : null);
    // A date from a clock far ahead would never grow old.
    if (!["ok", "running", "error"].includes(state) || !(heard <= at + staleMs)) throw new Error();
    return { heard, state, vault, client, refused: state === "error" && (refusal ?? null) !== null,
      succeeded: vault && client && inOrder ? success : NaN, rejectedSuccess: success && !inOrder ? new Date(success).toISOString() : null };
  } catch (error) {
    return { heard: 0, problem: error.code === "ENOENT" || error.code === "ENOTDIR" ? "sync-receipt-absent" : "sync-receipt-unreadable" };
  }
}
/** What is wrong with Sync, if anything, and what to remember of it. The receipt holds only the last pass, so the
 * time without success is counted from the first check that saw none (since). */
function checkSync(kept, receipt, at, { stale, error }) {
  const staleMs = stale * 60_000, stamp = new Date(at).toISOString();
  // A date from before the clock was set back becomes now.
  const past = value => value && Date.parse(value) > at ? stamp : value;
  const since = past(kept.since);
  const announced = Object.fromEntries(Object.entries(kept.announced).map(([block, date]) => [block, past(date)]));
  const dates = [since, ...Object.values(announced)].filter(Boolean).map(date => Date.parse(date));
  // A success once seen with dates out of order proves nothing later either: a date in the future becomes past.
  const proved = dates.length > 0 && receipt.succeeded > Math.max(...dates) && receipt.succeeded !== Date.parse(kept.rejectedSuccess);
  const healthy = at - receipt.heard <= staleMs &&
    (receipt.state === "ok" ? proved || !Object.keys(announced).length : receipt.state === "running" && proved);
  const next = { ...kept, announced, vault: receipt.vault ?? kept.vault, client: receipt.client ?? kept.client,
    rejectedSuccess: receipt.rejectedSuccess ?? kept.rejectedSuccess, checkedAt: stamp, since: healthy ? null : proved ? stamp : since ?? stamp };
  // When this check itself did not run for a while (a computer asleep), the launcher gets its delays again: both wake
  // up together. Only once until Sync is healthy, or a schedule slower than the delay would never tell anything.
  next.resumedAt = healthy ? null : past(kept.resumedAt) ?? (kept.checkedAt && at - Date.parse(kept.checkedAt) > staleMs ? stamp : null);
  const longerThan = (from, ms) => at - Math.max(from, Date.parse(next.resumedAt ?? 0)) > ms;
  const block = receipt.refused ? "refused" : healthy ? null : longerThan(receipt.heard, staleMs) ? "stopped"
    : longerThan(Date.parse(next.since), error * 60_000) ? "failing" : null;
  return { block, healthy, next };
}

const freshState = place => ({ version: 1, journal: place, announced: [], announcedAt: null, problem: null });
// Stands for a journal in the state of a run that watches only Sync.
const NO_JOURNAL = digest(["no-journal"]);
const freshSync = place => ({ receipt: place, vault: null, client: null, rejectedSuccess: null, checkedAt: null, since: null, resumedAt: null, announced: {} });
/** What was announced for the journal at this place: a state left by another journal says nothing about this one.
 * The Sync part, there only once a receipt was watched, is kept whatever the journal is. */
function readState(file, place) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return freshState(place ?? NO_JOURNAL);
    throw new Problem("state-unavailable");
  }
  try {
    const { version, journal, announced, announcedAt, problem, sync } = JSON.parse(text);
    const key = value => typeof value === "string" && /^[\da-f]{64}$/.test(value);
    if (version !== 1 || !key(journal) || !Array.isArray(announced) || !announced.every(key) ||
      !(announcedAt === null ? !announced.length : Date.parse(announcedAt)) ||
      !(problem === null || (Object.hasOwn(PROBLEMS, problem.code) && Date.parse(problem.announcedAt))) ||
      !(sync === undefined || (key(sync.receipt) && [sync.vault, sync.client].every(id => id === null || key(id)) &&
        [sync.rejectedSuccess, sync.checkedAt, sync.since, sync.resumedAt].every(date => date === null || Date.parse(date)) &&
        Object.entries(sync.announced).every(([block, date]) => SYNC_BLOCKS.includes(block) && Date.parse(date))))) throw new Error();
    return { ...(journal === place || !place ? { version, journal, announced, announcedAt, problem } : freshState(place)), ...(sync && { sync }) };
  } catch { throw new Problem("state-corrupt"); }
}
function writeState(file, state) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(state) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}
/** Held until this process ends, however it ends: SQLite's own file lock, so a crash leaves nothing to clean. */
function lockState(file) {
  let db;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(`${file}.lock`);
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db?.close();
    if (error.errcode % 256 === 5) return "busy";
    throw new Problem("state-unavailable");
  }
}

/** Null when the program accepted the message (it took it whole and exited 0 in time), else the step that failed.
 * The exit code is the program's word: 0 from a program that never read the message counts as accepted. What the
 * program prints can name an address or a path, and a scheduled task may keep it in a log, so it is dropped. */
function deliver([program, ...args], message, timeoutMs) {
  return new Promise(resolve => {
    const failedStart = error => ({ step: "start", code: /^E[A-Z0-9_]+$/.test(error?.code) ? error.code : "unknown" });
    let child;
    try { child = spawn(program, args, { shell: false, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] }); }
    catch (error) { resolve(failedStart(error)); return; }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.unref();
      resolve({ step: "timeout" });
    }, timeoutMs);
    const settle = failure => { clearTimeout(timer); resolve(failure); };
    child.on("error", error => settle(failedStart(error)));
    child.stdin.on("error", () => { /* not finished: the exit below reports it */ });
    child.on("exit", (code, signal) => settle(code === null ? { step: "signal", code: signal }
      : code !== 0 ? { step: "exit", code } : child.stdin.writableFinished ? null : { step: "input" }));
    child.stdin.end(message);
  });
}

const report = body => console.log(JSON.stringify(body));

async function run(options) {
  const send = message => deliver(options.command, render(message, options.mailTo), options.timeoutMs);
  const show = message => console.log("--- would send ---\n" + render(message, options.mailTo));
  if (options.test) {
    const message = options.syncReceipt === undefined ? options.text.test : options.text.sync.test();
    if (options.dryRun) { show(message); return EXIT.ok; }
    const failure = await send(message);
    report(failure ? { result: "test-not-delivered", program: failure } : { result: "test-sent" });
    return failure ? EXIT.undelivered : EXIT.ok;
  }

  let modules = null;
  if (options.journal) {
    try {
      const plugin = fileURLToPath(new URL("../plugins/optimike-save-journal/", import.meta.url));
      const require = createRequire(import.meta.url);
      modules = { store: require(path.join(plugin, "store.cjs")), reader: require(path.join(plugin, "reader.cjs")) };
      modules.paths = require(path.join(plugin, "paths.cjs"));
    } catch { modules = null; }
  }
  if (modules || !options.journal) checkStateLocation(options.state, options.journal, modules?.paths);
  if (options.syncReceipt && ["", ".lock", ".corrupt"].some(suffix => placeOf(options.state + suffix) === placeOf(options.syncReceipt))) {
    throw new UsageError("--state and --sync-receipt are two different files.");
  }

  const at = Date.now(), stamp = new Date(at).toISOString();
  // Also due when the clock went back: a second message is better than none.
  const due = since => !(Date.parse(since) <= at && at - Date.parse(since) < options.remindMs - REMINDER_SLACK_MS);
  const place = options.journal ? placeOf(options.journal) : null;
  let lock = null, state = freshState(place ?? NO_JOURNAL), stateProblem = null, keys = [], problem = null;

  /** Sends what is due, then records it: next(told) is the state once the message was accepted, or was not. */
  const conclude = async ({ problem, wanted, message, summary, next }) => {
    if (problem) console.error(`Check impossible: ${PROBLEMS[problem]}.`);
    const checked = problem ? EXIT.unverifiable : EXIT.ok, undelivered = problem ? EXIT.unverifiableUndelivered : EXIT.undelivered;
    if (options.dryRun) {
      report({ result: wanted ? "would-send" : "nothing-due", ...summary });
      if (wanted) show(message);
      return checked;
    }
    const failure = wanted ? await send(message) : null;
    const following = next(!failure);
    let recorded = true;
    // A damaged state file is kept until a message that tells it is accepted.
    const writable = !stateProblem || (stateProblem === "state-corrupt" && problem === stateProblem && !failure);
    if (lock && writable && JSON.stringify(following) !== JSON.stringify(state)) {
      try {
        if (stateProblem === "state-corrupt") fs.renameSync(options.state, `${options.state}.corrupt`);
        writeState(options.state, following);
        state = following;
        stateProblem = null;
      } catch {
        recorded = false;
        console.error("The state file could not be written: the same message may be sent again.");
      }
    }
    if (failure) report({ result: "not-delivered", ...summary, program: failure });
    else if (!recorded) report({ result: wanted ? "sent-not-recorded" : "not-recorded", ...summary });
    else report({ result: wanted ? "sent" : "nothing-due", ...summary });
    return failure || !recorded ? undelivered : checked;
  };

  try {
    try {
      // Without the reader the location was not checked, so nothing is written there.
      if (options.journal && !modules) throw new Problem("reader-unavailable");
      if (!options.dryRun) lock = lockState(options.state);
      if (lock === "busy") { report({ result: "busy" }); return EXIT.busy; }
      state = readState(options.state, place);
      if (options.journal) keys = openAlerts(options.journal, place, modules);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      problem = error.code;
      if (problem.startsWith("state-")) stateProblem = problem;
    }

    const codes = [];
    if (options.journal) {
      const known = new Set(state.announced);
      const fresh = keys.filter(key => !known.has(key)).length;
      const wanted = problem ? state.problem?.code !== problem || due(state.problem.announcedAt)
        : keys.length > 0 && (fresh > 0 || due(state.announcedAt));
      codes.push(await conclude({ problem, wanted, summary: problem ? { problem } : { open: keys.length, new: fresh },
        message: problem ? options.text.unverifiable : options.text.alerts(keys.length),
        // Only once accepted is it announced. While the check is impossible, what was announced before is kept.
        next: told => !told ? state : problem ? { ...state, problem: wanted ? { code: problem, announcedAt: stamp } : state.problem }
          : { ...freshState(place), announced: keys, announcedAt: !keys.length ? null : wanted ? stamp : state.announcedAt,
            ...(state.sync && { sync: state.sync }) } }));
    }
    if (options.syncReceipt) {
      const receiptPlace = placeOf(options.syncReceipt);
      const receipt = readReceipt(options.syncReceipt, at, options.syncMinutes.stale * 60_000);
      // What was announced for another folder or remote vault says nothing about this one, not even that the block ended.
      // A receipt that names none, such as the error of a client that cannot be read, is no change.
      const changed = ["vault", "client"].some(name => receipt[name] && state.sync?.[name] && receipt[name] !== state.sync[name]);
      const kept = state.sync?.receipt === receiptPlace && !changed ? state.sync : freshSync(receiptPlace);
      const { block, healthy, next } = checkSync(kept, receipt, at, options.syncMinutes);
      const resumed = healthy && Object.keys(kept.announced).length > 0;
      // With a journal, its own message already told that the state cannot be used.
      const unusable = options.journal ? null : stateProblem;
      const kind = block ?? (resumed ? "resumed" : unusable ? "unverifiable" : null);
      const wanted = block ? !kept.announced[block] || due(kept.announced[block]) : kind !== null;
      const announced = resumed ? {} : block && wanted ? { ...next.announced, [block]: stamp } : next.announced;
      codes.push(await conclude({ problem: unusable ?? (block === "stopped" ? receipt.problem : null),
        wanted, message: kind && options.text.sync[kind](options.syncMinutes), summary: { sync: block ?? (healthy ? "ok" : "waiting") },
        // What was seen is recorded even when the message was not accepted: only the announcement waits.
        next: told => ({ ...state, sync: { ...next, announced: told ? announced : next.announced } }) }));
    }
    const any = (...list) => codes.some(code => list.includes(code));
    const unverifiable = any(EXIT.unverifiable, EXIT.unverifiableUndelivered);
    return any(EXIT.undelivered, EXIT.unverifiableUndelivered) ? (unverifiable ? EXIT.unverifiableUndelivered : EXIT.undelivered)
      : unverifiable ? EXIT.unverifiable : EXIT.ok;
  } finally {
    if (lock && lock !== "busy") lock.close();
  }
}

try {
  const options = parse(process.argv.slice(2));
  if (options.help) console.log(USAGE);
  else process.exitCode = await run(options);
} catch (error) {
  if (!(error instanceof UsageError)) {
    // An unforeseen error: its text could hold a path, so only its kind is shown.
    console.error(`Unexpected error (${error?.code ?? error?.name ?? "unknown"}). Nothing is recorded as announced.`);
    process.exitCode = 1;
  } else {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = EXIT.usage;
  }
}
