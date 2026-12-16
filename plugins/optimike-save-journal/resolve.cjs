"use strict";
// Operator command: a person on the host of the journal closes one loss alert, with a reason, after typing its
// alertId again. It is the only writing command beside reader.cjs, and it adds no power: it calls the store's own
// functions (resolveDisappearances, confirmDeletion) and writes nothing in the vault, no SQLite schema, no MCP tool.
//   node resolve.cjs ignore|restored|confirm-deletion <journal-dir> <alertId> --reason "<reason>" [--vault <vault>]
// <journal-dir> is the folder reader.cjs reads (the one holding the journal file, <root>/<vaultId>). The vault is
// the one the journal belongs to (--vault, or OBSIDIAN_VAULT_PATH as the server reads it): the store needs it to
// open for writing, and a folder of another vault is refused, so no journal is ever created by this command.
// Every check is made read-only before the question; a refusal or a cancellation changes no byte of the journal and
// writes no registry line. Each closure adds one JSON line to operator-resolutions.jsonl, beside the journal.
// Threat model: the typed confirmation is a deliberate act, not an authentication. Whoever has a shell as the
// journal's owner can already write the database; this command gives that person a checked and traced way.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");
const { DatabaseSync } = require("node:sqlite");
const { DB_NAME, openJournal } = require("./store.cjs");
const { openAlertReader } = require("./reader.cjs");
const { sha256, validateLocation, vaultIdFor } = require("./paths.cjs");

const REGISTRY_NAME = "operator-resolutions.jsonl";
const RESOLUTIONS = { ignore: "ignored", restored: "restored", "confirm-deletion": "deletion-confirmed" };
const MAX_REASON = 1000;
const USAGE = "Usage: node resolve.cjs ignore|restored|confirm-deletion <journal-dir> <alertId> --reason \"<reason>\" [--vault <vault-path>]";
const EXIT = { done: 0, refused: 1, cancelled: 2, unrecorded: 3 };

class Refusal extends Error {}
const refuse = message => { throw new Refusal(message); };

function parseArguments(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (!value.startsWith("--")) { positional.push(value); continue; }
    if (value === "--file") refuse("Only the current journal (" + DB_NAME + ") is written; an earlier journal stays unchanged and is read with reader.cjs --file.");
    const name = value.slice(2);
    if (name !== "reason" && name !== "vault") {
      refuse("Unknown option " + value + ". There is no --yes or --force: the alertId is always typed again.\n" + USAGE);
    }
    if (name in options) refuse("--" + name + " is given twice.\n" + USAGE);
    if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) refuse("--" + name + " needs a value.\n" + USAGE);
    options[name] = argv[++index];
  }
  if (positional.length !== 3) refuse(USAGE);
  const [action, directory, alertId] = positional;
  if (!(action in RESOLUTIONS)) refuse("Unknown action " + JSON.stringify(action) + ".\n" + USAGE);
  const reason = (options.reason ?? "").trim();
  if (!reason) refuse("A reason is required (--reason \"...\"); it is kept in " + REGISTRY_NAME + ".");
  if (reason.length > MAX_REASON || /[\u0000-\u001f\u007f]/.test(reason)) {
    refuse("The reason is one line of at most " + MAX_REASON + " characters.");
  }
  return { action, directory, alertId, reason, vault: options.vault };
}

// Only a loss recorded in the journal's disappearances (loss:<seq>:<triggerSeq>, both positive) is closed here.
function parseAlertId(alertId) {
  if (/^publication:/.test(alertId)) {
    refuse("A publication to verify closes when a server confirms or abandons its plan (obsidian_note_create_status); this command does not close it.");
  }
  const match = /^loss:(-?\d{1,16}):(-?\d{1,16})$/.exec(alertId);
  if (!match) refuse("Malformed alertId " + JSON.stringify(alertId) + ": expected loss:<seq>:<triggerSeq> as obsidian_save_journal_alerts gives it.");
  const [seq, triggerSeq] = [Number(match[1]), Number(match[2])];
  if (seq === 0) {
    refuse("Alert " + alertId + " is a journal notice (refused capture, uncounted alerts or earlier journal file), not a loss; this command does not close it.");
  }
  if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(triggerSeq) || seq < 0 || triggerSeq <= 0) {
    refuse("Malformed alertId " + JSON.stringify(alertId) + ": seq and triggerSeq are positive integers.");
  }
  return { seq, triggerSeq };
}

// The journal folder, as reader.cjs reads it, checked like the store checks its own (no symlink, not in the vault),
// and the vault it belongs to: its folder name is the vault's id, so another vault's path is refused.
function locate(directory, vault) {
  if (!vault) refuse("The vault path is required (--vault, or OBSIDIAN_VAULT_PATH as the server uses it): the store opens for writing only with it.");
  let folder;
  try { folder = validateLocation(path.resolve(directory), vault, []); }
  catch (error) { refuse("Journal folder refused: " + error.message); }
  const file = path.join(folder, DB_NAME);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    let hint = "";
    try {
      const ids = fs.readdirSync(folder).filter(name => /^[\da-f]{64}$/.test(name));
      if (ids.length) hint = " This looks like the journals' root: the journal folder is " + path.join(folder, ids[0]) + (ids.length > 1 ? " (or another vault id)" : "") + ".";
    } catch { /* no hint */ }
    refuse("No save journal (" + DB_NAME + ") in " + folder + ": give the folder reader.cjs reads." + hint);
  }
  let id;
  try { id = vaultIdFor(vault); } catch (error) { refuse("The vault cannot be read: " + error.message); }
  if (path.basename(folder) !== id) {
    refuse("This journal folder belongs to another vault (the vault given has the id " + id + "). Give the vault path the server uses.");
  }
  try { fs.accessSync(folder, fs.constants.W_OK); }
  catch { refuse("The journal folder is not writable by this user: run the command as the system user that owns the journal."); }
  const registry = path.join(folder, REGISTRY_NAME);
  const kept = fs.lstatSync(registry, { throwIfNoEntry: false });
  if (kept && (!kept.isFile() || kept.nlink !== 1)) refuse(REGISTRY_NAME + " is not a regular file with one name; nothing was changed.");
  return { folder, file, registry };
}

// The alert as obsidian_save_journal_alerts shows it (the same reader), and, for a deletion, whether the store offers
// to confirm it: an alert whose trigger still holds detached versions (store.cjs withDeletion). Read-only.
function findAlert(folder, file, { seq, triggerSeq }) {
  const reader = openAlertReader(folder);
  let lists;
  try { lists = reader.read(() => ({ open: reader.losses("open"), closed: reader.losses("closed") })); }
  finally { reader.close(); }
  const same = alert => alert.seq === seq && alert.triggerSeq === triggerSeq;
  const closed = lists.closed.find(same);
  if (closed) {
    refuse("Alert loss:" + seq + ":" + triggerSeq + " is already closed (" + closed.resolution + ", " + closed.resolvedAt + "); a resolution is never changed.");
  }
  const alert = lists.open.find(same);
  if (!alert) refuse("No open loss alert loss:" + seq + ":" + triggerSeq + " in this journal.");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
    const confirmable = Boolean(db.prepare("SELECT 1 FROM retention_active WHERE detached = ? LIMIT 1").get(triggerSeq));
    const sameDeletion = lists.open.filter(other => other.seq > 0 && other.triggerSeq === triggerSeq && !same(other))
      .map(other => "loss:" + other.seq + ":" + other.triggerSeq);
    return { alert, confirmable, sameDeletion };
  } finally { db.close(); }
}

function readLine(input) {
  return new Promise(resolve => {
    const lines = readline.createInterface({ input, terminal: false, crlfDelay: Infinity });
    let answered = false;
    lines.once("line", line => { answered = true; lines.close(); resolve(line); });
    lines.once("close", () => { if (!answered) resolve(null); });
  });
}

const fileHash = file => sha256(fs.readFileSync(file));
function versions() {
  const read = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
  const pkg = read(path.join(__dirname, "..", "..", "package.json"));
  return { packageVersion: pkg?.name === "optimike-obsidian-mcp" ? pkg.version : null,
    pluginVersion: read(path.join(__dirname, "manifest.json"))?.version ?? null };
}
function operatorName() { try { return os.userInfo().username; } catch { return null; } }

// Opened only after the confirmation, before the mutation: a registry that cannot be opened stops before any change.
function openRegistry(registry) {
  const fd = fs.openSync(registry, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) refuse(REGISTRY_NAME + " is not a regular file with one name; nothing was changed.");
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    return fd;
  } catch (error) { fs.closeSync(fd); throw error; }
}

async function runResolve(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const say = text => stdout.write(text + "\n");
  try {
    const request = parseArguments(argv);
    const identity = parseAlertId(request.alertId);
    const vault = request.vault ?? env.OBSIDIAN_VAULT_PATH;
    const { folder, file, registry } = locate(request.directory, vault);
    const { alert, confirmable, sameDeletion } = findAlert(folder, file, identity);
    const resolution = RESOLUTIONS[request.action];
    if (request.action === "confirm-deletion" && !confirmable) {
      refuse("Alert " + request.alertId + " is not a deletion the journal can confirm (no unconfirmed deletion at its trigger); use ignore or restored.");
    }
    const operator = operatorName();
    say("Save journal  " + file);
    say("Alert         " + request.alertId + " (open)");
    say("Path          " + alert.path);
    say("Kind          " + (alert.reasonCode ?? "loss") + (confirmable ? " (unconfirmed deletion)" : ""));
    say("Saved at      " + (alert.savedAt ?? "unknown") + (alert.event ? " (" + alert.event + ")" : ""));
    say("SHA-256       " + (alert.sha256 ?? "none"));
    if (alert.identicalContentAt?.length) say("Same bytes at " + alert.identicalContentAt.join(", ") + " (not proven to be this note)");
    if (alert.planId) say("Plan          " + alert.planId);
    say("Action        " + request.action + " -> resolution " + resolution);
    if (request.action === "confirm-deletion") {
      if (sameDeletion.length) say("Also closes   " + sameDeletion.join(", ") + " (same deletion)");
      say("Confirming the deletion starts the retention of the deleted note's last versions; the journal releases nothing today.");
    }
    say("Reason        " + request.reason);
    say("Operator      " + (operator ?? "unknown"));
    say("Nothing is written in the vault. Kept bytes stay readable: node reader.cjs get \"" + folder + "\" " + (alert.sha256 ?? "<sha256>") + ".");
    stdout.write("Type the alertId again to close it (anything else cancels): ");
    const typed = await readLine(stdin);
    if (typed !== request.alertId) {
      stderr.write("\nCancelled: the alertId was not typed again exactly. Nothing was changed.\n");
      return EXIT.cancelled;
    }

    const started = Date.now();
    const storeSha256 = fileHash(require.resolve("./store.cjs"));
    const resolveSha256 = fileHash(__filename);
    // Opened as the server opens it (store.cjs openJournal, no sync folders): same folder, same settings.json.
    const journal = openJournal({ root: path.dirname(folder), vault, syncRoots: [] });
    let record;
    try {
      const same = other => other.seq === identity.seq && other.triggerSeq === identity.triggerSeq;
      const current = journal.openDisappearances().find(same);
      if (!current) refuse("Alert " + request.alertId + " is no longer open in the journal; nothing was changed.");
      if (request.action === "confirm-deletion" && current.confirmableDeletion !== identity.triggerSeq) {
        refuse("The journal no longer offers to confirm this deletion; nothing was changed.");
      }
      const fd = openRegistry(registry);
      try {
        if (request.action === "confirm-deletion") journal.confirmDeletion(identity.triggerSeq);
        else journal.resolveDisappearances([identity], resolution);
        const closedNow = journal.closedDisappearances().filter(other => other.seq > 0 && other.resolution === resolution &&
          Date.parse(other.resolvedAt) >= started - 1000);
        const closed = closedNow.find(same);
        if (!closed) {
          refuse("The journal does not show " + request.alertId + " closed as " + resolution + " by this command (another person may have " +
            "closed it meanwhile); no registry line was written. Read it with obsidian_save_journal_alerts.");
        }
        record = { at: closed.resolvedAt, action: request.action, alertId: request.alertId, seq: identity.seq, triggerSeq: identity.triggerSeq,
          path: alert.path, sha256: alert.sha256 ?? null, resolution,
          ...(request.action === "confirm-deletion" ? { alsoClosed: closedNow.filter(other => other.triggerSeq === identity.triggerSeq && !same(other))
            .map(other => "loss:" + other.seq + ":" + other.triggerSeq) } : {}),
          reason: request.reason, operator, journal: DB_NAME, storeSha256, resolveSha256, ...versions() };
        const line = Buffer.from(JSON.stringify(record) + "\n");
        try {
          for (let written = 0; written < line.length;) written += fs.writeSync(fd, line, written);
          fs.fsyncSync(fd);
        } catch (error) {
          stderr.write("The alert IS closed in the journal (" + resolution + ", " + closed.resolvedAt + "), but its registry line could not be " +
            "written in " + registry + ": " + error.message + "\nKeep this line by hand:\n" + line.toString());
          return EXIT.unrecorded;
        }
      } finally { fs.closeSync(fd); }
    } finally { journal.close(); }
    say("\nClosed " + request.alertId + " as " + resolution + " at " + record.at + ". Registry: " + registry);
    say(JSON.stringify(record));
    return EXIT.done;
  } catch (error) {
    stderr.write((error instanceof Refusal ? "Refused: " : "Error: ") + error.message + "\n");
    return EXIT.refused;
  }
}

module.exports = { runResolve, REGISTRY_NAME, EXIT };

if (require.main === module) {
  runResolve(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
