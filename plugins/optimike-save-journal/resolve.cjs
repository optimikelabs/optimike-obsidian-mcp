"use strict";
// Operator command: a person on the host of the journal closes one loss alert, or one notice of refused captures, with a
// reason, after typing its alertId again. It is the only writing command beside reader.cjs, and it adds no power: it goes
// through the store's operator handle (store.cjs openOperatorJournal), writes nothing in the vault, no SQLite schema, no MCP tool.
//   node resolve.cjs ignore|restored|confirm-deletion <journal-dir> <alertId> --reason "<reason>" [--vault <vault>]
// <journal-dir> is the folder reader.cjs reads (the one holding the journal file, <root>/<vaultId>). The vault is
// the one the journal belongs to (--vault, or OBSIDIAN_VAULT_PATH as the server reads it). Both are resolved once, to
// their physical paths, before the question; nothing is resolved again after it. A folder of another vault is
// refused, and the operator handle opens only an existing journal of this schema: this command creates no file in
// the journal folder but its registry, and migrates nothing.
// Every check before the question reads only; a refusal or a cancellation changes no byte of the journal and writes
// no registry line. After the question, one transaction checks again everything that was shown (the journal's
// identity, the alert, for a deletion its other open alerts and kept versions) and closes the alert; its receipt is
// what that transaction changed. Each closure then adds one JSON line to operator-resolutions.jsonl, beside the
// journal; once the journal has committed, any failure exits with code 3 and prints the line to keep.
// The confirmation is typed in a terminal: an input that is not one (a pipe, a file, no input) is refused, and no
// option or environment variable changes that.
// Threat model: the typed confirmation is a deliberate act, not an authentication. Whoever has a shell as the
// journal's owner can simulate a terminal, or write the database; this command gives a person a checked and traced way.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { DB_NAME, openOperatorJournal, OPERATOR_RESOLUTIONS, EARLIER_ALERT } = require("./store.cjs");
const { sha256, validateLocation, vaultIdFor } = require("./paths.cjs");

const REGISTRY_NAME = "operator-resolutions.jsonl";
const LOCK_NAME = "operator-resolutions.lock";
const MAX_REASON = 1000;
const MAX_ANSWER = 4096;
const USAGE = "Usage: node resolve.cjs ignore|restored|confirm-deletion <journal-dir> <alertId> --reason \"<reason>\" [--vault <vault-path>]";
const EXIT = { done: 0, refused: 1, cancelled: 2, unrecorded: 3 };

class Refusal extends Error {}
const refuse = message => { throw new Refusal(message); };
const isRefusal = error => error instanceof Refusal || error?.code === "OPERATOR_REFUSED";

// What the terminal is given of a value the command did not write itself (a note path, a reason, an error): control
// characters (C0, C1, so ANSI/CSI sequences), invisible format characters and Unicode direction controls become
// \uXXXX. The registry keeps every value exactly (JSON.stringify).
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu;
const escapeUnsafe = text => text.replace(UNSAFE, character => "\\u" + character.codePointAt(0).toString(16).padStart(4, "0"));
const shown = value => escapeUnsafe(String(value));
// A message of this command: its own line breaks stay, anything else unsafe is escaped.
const shownLines = text => String(text).split("\n").map(shown).join("\n");
// A JSON line for the terminal: the same JSON text with unsafe characters as \u escapes, so it parses to the same record.
const shownJson = text => escapeUnsafe(text);

function parseArguments(argv) {
  const positional = [];
  const options = Object.create(null);
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (!value.startsWith("--")) { positional.push(value); continue; }
    if (value === "--file") refuse("Only the current journal (" + DB_NAME + ") is written; an earlier journal stays unchanged and is read with reader.cjs --file.");
    const name = value.slice(2);
    if (name !== "reason" && name !== "vault") {
      refuse("Unknown option " + shown(value) + ". There is no --yes or --force: the alertId is always typed again.\n" + USAGE);
    }
    if (Object.hasOwn(options, name)) refuse("--" + name + " is given twice.\n" + USAGE);
    if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) refuse("--" + name + " needs a value.\n" + USAGE);
    options[name] = argv[++index];
  }
  if (positional.length !== 3) refuse(USAGE);
  const [action, directory, alertId] = positional;
  // Own keys only: "constructor", "toString" or "__proto__" are not actions.
  if (!Object.hasOwn(OPERATOR_RESOLUTIONS, action)) refuse("Unknown action " + shown(JSON.stringify(action)) + ".\n" + USAGE);
  const reason = (options.reason ?? "").trim();
  if (!reason) refuse("A reason is required (--reason \"...\"); it is kept in " + REGISTRY_NAME + ".");
  if (reason.length > MAX_REASON || /[\u0000-\u001f\u007f]/.test(reason)) {
    refuse("The reason is one line of at most " + MAX_REASON + " characters.");
  }
  return { action, directory, alertId, reason, vault: options.vault };
}

// An alert recorded in the journal's disappearances (loss:<seq>:<triggerSeq>): seq positive, triggerSeq positive, or 0
// for the first integrity occurrence of a blob (blob-integrity). Written exactly as obsidian_save_journal_alerts
// writes it: decimal, no sign, no leading zero. Two journal notices are closed too, because they alone keep a server's
// journal refusing every agent write until a person handles them: a refused capture (loss:0:-<id>) and the alerts a full
// journal could only count (loss:0:-999999999999). The notice of an earlier journal file suspends nothing: refused.
function parseAlertId(alertId) {
  if (/^publication:/.test(alertId)) {
    refuse("A publication to verify closes when a server confirms or abandons its plan (obsidian_note_create_status); this command does not close it.");
  }
  const notice = /^loss:0:(-[1-9]\d{0,15})$/.exec(alertId);
  if (notice) {
    const triggerSeq = Number(notice[1]);
    if (triggerSeq > EARLIER_ALERT) return { seq: 0, triggerSeq };
    refuse("Alert " + shown(alertId) + " is the notice of an earlier journal file, which suspends nothing; this command does not close it.");
  }
  const match = /^loss:([1-9]\d{0,15}):(0|[1-9]\d{0,15})$/.exec(alertId);
  const [seq, triggerSeq] = match ? [Number(match[1]), Number(match[2])] : [NaN, NaN];
  if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(triggerSeq)) {
    refuse("Malformed alertId " + shown(JSON.stringify(alertId)) + ": expected loss:<seq>:<triggerSeq> exactly as obsidian_save_journal_alerts " +
      "gives it (decimal integers, no sign, no leading zero).");
  }
  return { seq, triggerSeq };
}

// The registry, before any change: a regular file with one name whose content ends with a complete JSON line. Nothing
// is ever appended to a fragment: a damaged registry is repaired by hand first.
function registryDamage(bytes) {
  if (!bytes.length) return null;
  if (bytes[bytes.length - 1] !== 0x0a) return "it does not end with a line break (an interrupted write?)";
  const lines = bytes.toString("utf8").split("\n");
  const last = lines[lines.length - 2].replace(/\r$/, "");
  try {
    const record = JSON.parse(last);
    if (record === null || typeof record !== "object" || Array.isArray(record)) return "its last line is not a JSON record";
  } catch { return "its last line is not a JSON record"; }
  return null;
}
const damaged = (registry, damage) => refuse(REGISTRY_NAME + " (" + shown(registry) + ") is damaged: " + damage + ". Repair it by hand " +
  "(keep every complete line, end the last one with a line break) before closing an alert.");
function checkRegistry(registry) {
  const kept = fs.lstatSync(registry, { throwIfNoEntry: false });
  if (!kept) return;
  if (!kept.isFile() || kept.nlink !== 1) refuse(REGISTRY_NAME + " is not a regular file with one name; nothing was changed.");
  const damage = registryDamage(fs.readFileSync(registry));
  if (damage) damaged(registry, damage);
}

// The journal folder, as reader.cjs reads it, checked like the store checks its own (no symlink, not in the vault),
// and the vault it belongs to: its folder name is the vault's id, so another vault's path is refused. Both are fixed
// here to their physical paths; the vault is never resolved again.
function locate(directory, vault) {
  if (!vault) refuse("The vault path is required (--vault, or OBSIDIAN_VAULT_PATH as the server uses it): it names the journal's vault.");
  let physicalVault, vaultId;
  try {
    physicalVault = fs.realpathSync.native(vault);
    if (!fs.statSync(physicalVault).isDirectory()) throw new Error("not a folder");
    vaultId = vaultIdFor(physicalVault);
  } catch (error) { refuse("The vault cannot be read: " + shown(error.message)); }
  let folder;
  try { folder = validateLocation(path.resolve(directory), physicalVault, []); }
  catch (error) { refuse("Journal folder refused: " + shown(error.message)); }
  const stat = fs.lstatSync(path.join(folder, DB_NAME), { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    let hint = "";
    try {
      const ids = fs.readdirSync(folder).filter(name => /^[\da-f]{64}$/.test(name));
      if (ids.length) hint = " This looks like the journals' root: the journal folder is " + shown(path.join(folder, ids[0])) + (ids.length > 1 ? " (or another vault id)" : "") + ".";
    } catch { /* no hint */ }
    refuse("No save journal (" + DB_NAME + ") in " + shown(folder) + ": give the folder reader.cjs reads." + hint);
  }
  if (path.basename(folder) !== vaultId) {
    refuse("This journal folder belongs to another vault (the vault given has the id " + vaultId + "). Give the vault path the server uses.");
  }
  try { fs.accessSync(folder, fs.constants.W_OK); }
  catch { refuse("The journal folder is not writable by this user: run the command as the system user that owns the journal."); }
  const registry = path.join(folder, REGISTRY_NAME);
  checkRegistry(registry);
  return { folder, vaultId, registry };
}

// The answer: one line ended by a line break (\n or \r\n). The end of input before it, or an over-long line, is no
// answer: the command is cancelled.
function readAnswer(input) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0, finished = false;
    const finish = value => {
      if (finished) return;
      finished = true;
      input.off("data", onData); input.off("end", onEnd); input.off("close", onEnd); input.off("error", onEnd);
      input.pause?.();
      resolve(value);
    };
    function onData(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const at = buffer.indexOf(0x0a);
      if (at >= 0) {
        chunks.push(buffer.subarray(0, at));
        return finish(Buffer.concat(chunks).toString("utf8").replace(/\r$/, ""));
      }
      chunks.push(buffer);
      if ((size += buffer.length) > MAX_ANSWER) finish(null);
    }
    function onEnd() { finish(null); }
    input.on("data", onData); input.on("end", onEnd); input.on("close", onEnd); input.on("error", onEnd);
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

function folderInPlace(folder) {
  try { return fs.lstatSync(folder).isDirectory() && fs.realpathSync.native(folder) === folder; } catch { return false; }
}
function fileId(stat) {
  return stat && stat.isFile() ? { dev: String(stat.dev), ino: String(stat.ino), nlink: Number(stat.nlink) } : null;
}
function sameFilePair(fdInfo, pathInfo) {
  if (!fdInfo || !pathInfo || fdInfo.nlink !== 1 || pathInfo.nlink !== 1) return false;
  // On Windows Node 22.13.x (libuv < 1.50), fstatSync and lstatSync can report different st_dev formats while
  // sharing the exact 64-bit NTFS file index (ino); on POSIX both dev and ino must match.
  return fdInfo.ino === pathInfo.ino && (process.platform === "win32" || fdInfo.dev === pathInfo.dev);
}
function sameRegistryFile(folder, registry, fd, opened) {
  if (!folderInPlace(folder)) refuse("The journal folder " + shown(folder) + " was moved, removed or replaced.");
  const fdInfo = fileId(fs.fstatSync(fd, { bigint: true }));
  const pathInfo = fileId(fs.lstatSync(registry, { bigint: true, throwIfNoEntry: false }));
  if (!sameFilePair(fdInfo, pathInfo) ||
      fdInfo.dev !== opened.fd.dev || fdInfo.ino !== opened.fd.ino ||
      pathInfo.dev !== opened.path.dev || pathInfo.ino !== opened.path.ino) {
    refuse(REGISTRY_NAME + " at " + shown(registry) + " was moved, unlinked or replaced.");
  }
  return fs.fstatSync(fd);
}
function readAllFd(fd, size) {
  const bytes = Buffer.alloc(size);
  for (let read = 0; read < bytes.length;) {
    const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
    if (count === 0) break;
    read += count;
  }
  return bytes;
}
function verifyRegistryFd(folder, registry, fd, opened) {
  const stat = sameRegistryFile(folder, registry, fd, opened);
  const damage = registryDamage(readAllFd(fd, stat.size));
  if (damage) damaged(registry, damage);
  return stat.size;
}
function verifyAppendedLine(folder, registry, fd, opened, beforeSize, expectedLine) {
  const stat = sameRegistryFile(folder, registry, fd, opened);
  const expectedSize = beforeSize + expectedLine.length;
  if (stat.size !== expectedSize) {
    throw new Error(REGISTRY_NAME + " size after fsync is " + stat.size + " bytes, expected " + expectedSize + " bytes.");
  }
  const actual = Buffer.alloc(expectedLine.length);
  for (let read = 0; read < actual.length;) {
    const count = fs.readSync(fd, actual, read, actual.length - read, beforeSize + read);
    if (count === 0) break;
    read += count;
  }
  if (!actual.equals(expectedLine)) {
    throw new Error(REGISTRY_NAME + " bytes after fsync do not match the appended receipt line.");
  }
}

// Per-journal serialization lock across operator commands, held from before registry validation until after fsync and
// post-write path verification. A 0-byte SQLite lock file uses the OS lock (fcntl / LockFileEx) and releases on crash.
function acquireOperatorLock(folder) {
  if (!folderInPlace(folder)) refuse("The journal folder " + shown(folder) + " was moved, removed or replaced; nothing was changed.");
  const lockPath = path.join(folder, LOCK_NAME);
  const lockFd = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  let opened;
  try {
    const fdInfo = fileId(fs.fstatSync(lockFd, { bigint: true }));
    const pathInfo = fileId(fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false }));
    if (!sameFilePair(fdInfo, pathInfo)) refuse(LOCK_NAME + " is not a regular file with one name; nothing was changed.");
    if (process.platform !== "win32") fs.fchmodSync(lockFd, 0o600);
    opened = pathInfo;
  } finally {
    fs.closeSync(lockFd);
  }
  const lockDb = new DatabaseSync(lockPath);
  let locked = false;
  try {
    lockDb.exec("PRAGMA busy_timeout = 5000;");
    lockDb.exec("BEGIN IMMEDIATE");
    locked = true;
    if (!folderInPlace(folder)) refuse("The journal folder " + shown(folder) + " was moved, removed or replaced; nothing was changed.");
    const now = fileId(fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false }));
    if (!now || now.nlink !== 1 || now.dev !== opened.dev || now.ino !== opened.ino) {
      refuse(LOCK_NAME + " was moved, unlinked or replaced while waiting for the lock; nothing was changed.");
    }
    return {
      release() {
        if (locked) { locked = false; try { lockDb.exec("ROLLBACK"); } catch { /* releasing */ } }
        try { lockDb.close(); } catch { /* releasing */ }
      },
    };
  } catch (error) {
    if (locked) { try { lockDb.exec("ROLLBACK"); } catch { /* releasing */ } }
    try { lockDb.close(); } catch { /* releasing */ }
    throw error;
  }
}

// Opened under the operator lock, after the confirmation and the journal's check, before the transaction: a registry
// that cannot be opened, was swapped, or is damaged now stops before any change.
function openRegistry(folder, registry) {
  const fd = fs.openSync(registry, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const fdInfo = fileId(fs.fstatSync(fd, { bigint: true }));
    const pathInfo = fileId(fs.lstatSync(registry, { bigint: true, throwIfNoEntry: false }));
    if (!sameFilePair(fdInfo, pathInfo)) refuse(REGISTRY_NAME + " is not a regular file with one name; nothing was changed.");
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    const opened = { fd: fdInfo, path: pathInfo };
    verifyRegistryFd(folder, registry, fd, opened);
    return { fd, opened };
  } catch (error) { fs.closeSync(fd); throw error; }
}

function appendLine(io, fd, line) {
  for (let written = 0; written < line.length;) {
    const count = io.writeSync(fd, line, written, line.length - written);
    if (!(count > 0)) throw new Error("the registry accepted no byte (write returned " + count + ")");
    written += count;
  }
  io.fsyncSync(fd);
}

function show(say, file, request, seen, operator) {
  const { journal, alert } = seen;
  say("Save journal  " + shown(file) + " (journal " + shown(journal.journalId) + ", generation " + journal.generation + ")");
  say("Alert         " + alert.alertId + " (open)");
  say("Path          " + shown(alert.path ?? "unknown"));
  say("Kind          " + shown(alert.reasonCode ?? "loss") + (alert.confirmable
    ? " (unconfirmed deletion, " + alert.deletionPins + " kept version" + (alert.deletionPins > 1 ? "s" : "") + ")" : ""));
  if (alert.reason) say("Detail        " + shown(alert.reason));
  say("Saved at      " + shown(alert.savedAt ?? "unknown") + (alert.event ? " (" + shown(alert.event) + ")" : ""));
  say("SHA-256       " + shown(alert.sha256 ?? "none"));
  if (alert.identicalContentAt.length) say("Same bytes at " + alert.identicalContentAt.map(shown).join(", ") + " (not proven to be this note)");
  if (alert.planId) say("Plan          " + shown(alert.planId));
  say("Action        " + request.action + " -> resolution " + OPERATOR_RESOLUTIONS[request.action]);
  if (request.action === "confirm-deletion") {
    if (alert.alsoCloses.length) say("Also closes   " + alert.alsoCloses.join(", ") + " (same deletion)");
    say("Confirming the deletion starts the retention of the deleted note's last versions; the journal releases nothing today.");
  }
  say("Reason        " + shown(request.reason));
  say("Operator      " + shown(operator ?? "unknown"));
  say("Kept bytes    " + (alert.keptSha256
    ? "readable: node reader.cjs get \"" + shown(path.dirname(file)) + "\" " + alert.keptSha256
    : "none this command can point to (" + (alert.reasonCode === "preimage-unknown" ? "the lost version's bytes are unknown"
      : alert.notice ? (alert.reasonCode === "blob-integrity" ? "a stored copy failed its SHA-256 check" : "this version was refused, not copied then")
      : "absent, or failing their SHA-256 check") + ")"));
  if (alert.notice) {
    say("Not checked   whether a version this notice stands for was copied since, or still exists: check the notes before closing it.");
  }
  say("Nothing is written in the vault.");
}

// Options for tests only (never from the command line): hooks.beforeTransaction / hooks.beforeCommit /
// hooks.afterCommit run at those points, io replaces the registry's write and fsync.
async function runResolve(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env,
  hooks = {}, io = {} } = {}) {
  const say = text => stdout.write(text + "\n");
  const registryIo = { writeSync: io.writeSync ?? fs.writeSync, fsyncSync: io.fsyncSync ?? fs.fsyncSync };
  let journal = null, lock = null, fd = null, registry = null, receipt = null, line = null;
  try {
    const request = parseArguments(argv);
    if (stdin.isTTY !== true) {
      refuse("The confirmation is typed by a person in a terminal, and this input is not one (a pipe, a file or no input). An agent asks " +
        "that person to run this command in their own terminal (ssh -t, docker exec -it). Nothing was changed.");
    }
    const identity = parseAlertId(request.alertId);
    const located = locate(request.directory, request.vault ?? env.OBSIDIAN_VAULT_PATH);
    ({ registry } = located);
    // Strict read-only inspection (SQLite mode=ro) before the question, then closed: nothing is held or recovered
    // while the person types.
    journal = openOperatorJournal({ directory: located.folder, vaultId: located.vaultId, readOnly: true });
    const seen = journal.inspect(identity.seq, identity.triggerSeq);
    journal.close();
    journal = null;
    const { alert } = seen;
    if (!alert) refuse("No open loss alert " + request.alertId + " in this journal.");
    if (!alert.open) {
      refuse("Alert " + request.alertId + " is already closed (" + shown(alert.resolution) + ", " + alert.resolvedAt + "); a resolution is never changed.");
    }
    if (alert.vaultId !== located.vaultId || alert.entryVaultId !== located.vaultId) {
      refuse("Alert " + request.alertId + " was recorded for another vault (" + shown(alert.vaultId) + ") than the one given (" + located.vaultId +
        "); this journal folder is not this vault's journal. Nothing was changed.");
    }
    if (request.action === "confirm-deletion" && !alert.confirmable) {
      refuse("Alert " + request.alertId + " is not a deletion the journal can confirm (no unconfirmed deletion at its trigger); use ignore or restored.");
    }
    if (alert.notice && request.action !== "ignore") {
      refuse("Alert " + request.alertId + " keeps no version to restore and is no deletion; use ignore.");
    }
    const operator = operatorName();
    const file = path.join(located.folder, DB_NAME);
    show(say, file, request, seen, operator);
    stdout.write("Type the alertId again, then Enter, to close it (anything else cancels): ");
    const typed = await readAnswer(stdin);
    if (typed !== request.alertId) {
      stderr.write("\nCancelled: the alertId was not typed again exactly, on a line of its own. Nothing was changed.\n");
      return EXIT.cancelled;
    }

    // Everything the line needs is read before the transaction, so that nothing after the commit can fail to build it.
    const fixed = { storeSha256: fileHash(require.resolve("./store.cjs")), resolveSha256: fileHash(__filename), ...versions() };
    // The journal is opened, and found to be the one shown, before its lock is acquired beside it.
    journal = openOperatorJournal({ directory: located.folder, vaultId: located.vaultId });
    journal.verify(seen.journal);
    hooks.beforeTransaction?.();
    lock = acquireOperatorLock(located.folder);
    // Defer creating operator-resolutions.jsonl until inside BEGIN IMMEDIATE after eligibility checks pass,
    // and re-verify it again right before COMMIT.
    let reg = null;
    const ensureRegistry = () => {
      if (!reg) {
        reg = openRegistry(located.folder, registry);
        fd = reg.fd;
        hooks.beforeCommit?.();
      }
      verifyRegistryFd(located.folder, registry, fd, reg.opened);
    };
    receipt = journal.resolveOperatorAlert({
      action: request.action,
      journal: seen.journal,
      alert,
      beforeCommit: ensureRegistry,
    });
    // Committed: the alert IS closed. From here on, any failure exits with code 3 and gives the line to keep.
    line = JSON.stringify({ at: receipt.resolvedAt, action: request.action, alertId: request.alertId, seq: identity.seq,
      triggerSeq: identity.triggerSeq, path: alert.path, sha256: alert.sha256, reasonCode: alert.reasonCode, resolution: receipt.resolution,
      ...(request.action === "confirm-deletion" ? { alsoClosed: receipt.alsoClosed, releasedPins: receipt.releasedPins } : {}),
      reason: request.reason, operator, journal: DB_NAME, journalId: receipt.journalId, vaultId: receipt.vaultId, ...fixed }) + "\n";
    hooks.afterCommit?.();
    const lineBytes = Buffer.from(line);
    const beforeSize = verifyRegistryFd(located.folder, registry, fd, reg.opened);
    appendLine(registryIo, fd, lineBytes);
    hooks.afterFsync?.();
    verifyAppendedLine(located.folder, registry, fd, reg.opened, beforeSize, lineBytes);
    say("\nClosed " + request.alertId + " as " + receipt.resolution + " at " + receipt.resolvedAt + ". Registry: " + shown(registry));
    say(shownJson(line.trimEnd()));
    return EXIT.done;
  } catch (error) {
    if (receipt) {
      const kept = line ?? JSON.stringify({ at: receipt.resolvedAt, alertId: receipt.alertId, resolution: receipt.resolution }) + "\n";
      stderr.write("The alert IS closed in the journal (" + receipt.resolution + ", " + receipt.resolvedAt + "), but its registry line could not be " +
        "written in " + shown(registry) + ": " + shownLines(error?.message ?? error) + "\nPart of it may already be at the end of the registry: " +
        "repair the registry so that it ends with this exact line, once.\nKeep this line by hand:\n" + shownJson(kept.trimEnd()) + "\n");
      return EXIT.unrecorded;
    }
    stderr.write((isRefusal(error) ? "Refused: " : "Error: ") + shownLines(error?.message ?? error) + "\n");
    return EXIT.refused;
  } finally {
    // Closing writes nothing; a failure to close changes neither the exit code nor what was printed.
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* the outcome above stands */ } }
    if (lock) { try { lock.release(); } catch { /* the outcome above stands */ } }
    if (journal) { try { journal.close(); } catch { /* the outcome above stands */ } }
  }
}

module.exports = { runResolve, REGISTRY_NAME, LOCK_NAME, EXIT };

if (require.main === module) {
  runResolve(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
