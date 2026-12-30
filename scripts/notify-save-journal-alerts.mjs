#!/usr/bin/env node
// Tells the owner of a vault that the save journal (Obsidian Desktop extension optimike-save-journal)
// has open alerts, through a program the operator chooses. Run it from the system's task scheduler:
// it is not part of the MCP server and needs neither the server nor Obsidian to be running.
//
//   node scripts/notify-save-journal-alerts.mjs --journal <dir> --state <file> [options] -- <program> [argument...]
//
// The journal is read with reader.cjs (openAlertReader) only: nothing is marked shown, handled or
// confirmed, and nothing is written in the journal folder or the vault. The message never names a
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
const USAGE = `Usage: node notify-save-journal-alerts.mjs --journal <dir> --state <file> [options] -- <program> [argument...]

  --journal <dir>         the folder that holds journal-generation-<n>.sqlite (absolute path, only read)
  --state <file>          what was already announced (absolute path, outside the vault and the journal)
  --remind-hours <n>      repeat while something stays open, 1 to 720 (default 24)
  --timeout-seconds <n>   stop the program after this time, 1 to 600 (default 60)
  --lang en|fr            language of the message (default en)
  --mail-to <address>     put To, Subject and MIME headers before the text, for a sendmail-like program
  --dry-run               print what would be sent; start and write nothing
  --test-message          send a message marked as a test; read no journal, change no state

The program (absolute path) is started without a shell and gets the message on its standard input.
It must exit 0 only when it accepted the message: this command trusts that code, and cannot tell
that a program which exits 0 without reading the message did not send it. What it prints is dropped;
the step that failed and its exit code are reported.

Exit codes: 0 checked, and nothing was due or the message was accepted; 1 unexpected error;
2 wrong usage; 3 the journal or the state could not be checked, and the owner was told now or earlier;
4 the message was not delivered for certain, or could not be recorded: tried again next time;
5 both 3 and 4; 6 another run is in progress, nothing was done.`;

// The journal schemas (PRAGMA user_version) whose alerts this command knows, and their base tables.
// The reader answers "no alert" for a table it does not find, so another schema is refused here.
const KNOWN_SCHEMAS = new Set([4, 5]);
const BASE_TABLES = ["entries", "blobs", "heads", "disappearances", "retention_clock", "retention_unreadable"];
// A daily task never runs at the same second: a reminder may come this much early rather than a day late.
const REMINDER_SLACK_MS = 10 * 60_000;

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
    text: Object.hasOwn(MESSAGES, values.lang) ? MESSAGES[values.lang] : undefined };
  if (!options.text) throw new UsageError("--lang is en or fr.");
  if (options.mailTo !== undefined && !/^[^\s<>,;:"]+@[^\s<>,;:"]+$/.test(options.mailTo)) throw new UsageError("--mail-to is one bare address.");
  if (!command.length && !options.dryRun) throw new UsageError("Give the program that sends the message after --.");
  if (command.length && !path.isAbsolute(command[0])) throw new UsageError("Give the absolute path of the program: a scheduled task has its own PATH.");
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command[0] ?? "")) {
    throw new UsageError("A .cmd or .bat file needs a shell, which this command never starts: give an executable.");
  }
  if (options.test) return options;
  for (const name of ["journal", "state"]) {
    if (!values[name] || !path.isAbsolute(values[name])) throw new UsageError(`--${name} is required, as an absolute path.`);
  }
  return { ...options, journal: path.resolve(values.journal), state: path.resolve(values.state) };
}

function realWithMissing(name) {
  try { return fs.realpathSync.native(name); } catch {
    const parent = path.dirname(name);
    return parent === name ? name : path.join(realWithMissing(parent), path.basename(name));
  }
}
/** Refuses a state file in the journal's storage or in a vault: the journal's own folder is named after its vault's path. */
function checkStateLocation(state, journal, { inside, vaultIdFor }) {
  const folder = realWithMissing(path.dirname(state));
  const kept = realWithMissing(journal);
  const vaultId = path.basename(kept);
  if (inside(/^[\da-f]{64}$/.test(vaultId) ? path.dirname(kept) : kept, folder)) {
    throw new UsageError("Keep the state file out of the journal's storage folder.");
  }
  for (let at = folder; ; at = path.dirname(at)) {
    let vault = fs.existsSync(path.join(at, ".obsidian"));
    try { vault ||= vaultIdFor(at) === vaultId; } catch { /* a folder that does not exist yet */ }
    if (vault) throw new UsageError("Keep the state file out of the vault.");
    if (at === path.dirname(at)) return;
  }
}

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The journal's place, opaque: what the whole state belongs to, even when no journal can be read there. */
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

const freshState = place => ({ version: 1, journal: place, announced: [], announcedAt: null, problem: null });
/** What was announced for the journal at this place: a state left by another journal says nothing about this one. */
function readState(file, place) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return freshState(place);
    throw new Problem("state-unavailable");
  }
  try {
    const { version, journal, announced, announcedAt, problem } = JSON.parse(text);
    const key = value => typeof value === "string" && /^[\da-f]{64}$/.test(value);
    if (version !== 1 || !key(journal) || !Array.isArray(announced) || !announced.every(key) ||
      !(announcedAt === null ? !announced.length : Date.parse(announcedAt)) ||
      !(problem === null || (Object.hasOwn(PROBLEMS, problem.code) && Date.parse(problem.announcedAt)))) throw new Error();
    return journal === place ? { version, journal, announced, announcedAt, problem } : freshState(place);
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
    if (options.dryRun) { show(options.text.test); return EXIT.ok; }
    const failure = await send(options.text.test);
    report(failure ? { result: "test-not-delivered", program: failure } : { result: "test-sent" });
    return failure ? EXIT.undelivered : EXIT.ok;
  }

  let modules = null;
  try {
    const plugin = fileURLToPath(new URL("../plugins/optimike-save-journal/", import.meta.url));
    const require = createRequire(import.meta.url);
    modules = { store: require(path.join(plugin, "store.cjs")), reader: require(path.join(plugin, "reader.cjs")) };
    modules.paths = require(path.join(plugin, "paths.cjs"));
  } catch { modules = null; }
  if (modules) checkStateLocation(options.state, options.journal, modules.paths);

  const at = Date.now();
  // Also due when the clock went back: a second message is better than none.
  const due = since => !(Date.parse(since) <= at && at - Date.parse(since) < options.remindMs - REMINDER_SLACK_MS);
  const place = placeOf(options.journal);
  let lock = null, state = freshState(place), keys = [], problem = null;
  try {
    try {
      // Without the reader the location was not checked, so nothing is written there.
      if (!modules) throw new Problem("reader-unavailable");
      if (!options.dryRun) lock = lockState(options.state);
      if (lock === "busy") { report({ result: "busy" }); return EXIT.busy; }
      state = readState(options.state, place);
      keys = openAlerts(options.journal, place, modules);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      problem = error.code;
    }

    const stamp = new Date(at).toISOString();
    const known = new Set(state.announced);
    const fresh = keys.filter(key => !known.has(key)).length;
    const message = problem ? options.text.unverifiable : options.text.alerts(keys.length);
    const wanted = problem ? state.problem?.code !== problem || due(state.problem.announcedAt)
      : keys.length > 0 && (fresh > 0 || due(state.announcedAt));
    const summary = problem ? { problem } : { open: keys.length, new: fresh };
    if (problem) console.error(`Check impossible: ${PROBLEMS[problem]}.`);
    const checked = problem ? EXIT.unverifiable : EXIT.ok;
    if (options.dryRun) {
      report({ result: wanted ? "would-send" : "nothing-due", ...summary });
      if (wanted) show(message);
      return checked;
    }

    const failure = wanted ? await send(message) : null;
    if (failure) {
      report({ result: "not-delivered", ...summary, program: failure });
      return problem ? EXIT.unverifiableUndelivered : EXIT.undelivered;
    }
    // Only now is it announced. While the check is impossible, what was announced before is kept.
    const next = problem ? { ...state, problem: wanted ? { code: problem, announcedAt: stamp } : state.problem }
      : { ...freshState(place), announced: keys, announcedAt: !keys.length ? null : wanted ? stamp : state.announcedAt };
    if (lock && problem !== "state-unavailable" && JSON.stringify(next) !== JSON.stringify(state)) {
      try {
        if (problem === "state-corrupt") fs.renameSync(options.state, `${options.state}.corrupt`);
        writeState(options.state, next);
      } catch {
        console.error("The state file could not be written: the same message may be sent again.");
        report({ result: wanted ? "sent-not-recorded" : "not-recorded", ...summary });
        return problem ? EXIT.unverifiableUndelivered : EXIT.undelivered;
      }
    }
    report({ result: wanted ? "sent" : "nothing-due", ...summary });
    return checked;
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
