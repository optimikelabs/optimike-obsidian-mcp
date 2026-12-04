"use strict";
// Monotonic store oracle, independent of the loss judge.
//
// The journal never removes a saved version, a blob or an alert on its own: it only adds rows and
// changes their metadata (replacement, proof, resolution). This oracle checks exactly that, from the
// outside. After every public call on a journal (and after every step of a returned generator) it
// rereads the database through a separate read-only SQLite connection and compares it with what it
// has already seen in that file:
// - an entry (seq), a blob (sha256), an alert (seq, triggerSeq) or a refused capture (id) seen once
//   and absent now is a loss;
// - an entry whose recorded bytes, time, origin or preimage changed is a loss;
// - a blob whose stored length changed is a loss, unless its new bytes match its digest again
//   (the store repairing a corrupted blob).
// It also reads the file before each open, so an upgrade that drops rows is caught.
//
// It never reads a verdict, a proof or a report: a silent judge cannot hide a loss from it.
// In the test process a loss fails the call that caused it. In a worker thread the loss is
// recorded and printed; every process sets a failing exit code when it saw one.
//
// Load it first in a test file (require("./monotonic-oracle.cjs")), or with --require.
// SAVE_JOURNAL_ORACLE_STORE may name another store.cjs to watch (a copy of the plugin).
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const workerThreads = require("node:worker_threads");

const ORACLE_FILE = __filename;
const STORE_FILE = path.resolve(process.env.SAVE_JOURNAL_ORACLE_STORE || path.join(__dirname, "..", "store.cjs"));
const sameFile = (a, b) => process.platform === "win32" || process.platform === "darwin"
  ? a.toLowerCase() === b.toLowerCase() : a === b;

const state = globalThis.__saveJournalOracle ??= { reads: 0, violations: [], files: new Map(), wrapped: new WeakSet() };

class OracleViolation extends Error {
  constructor(found) {
    super("Monotonic oracle: the journal lost " + found.map(v => `${v.kind} ${v.id} (after ${v.after})`).join(", "));
    this.name = "OracleViolation";
    this.code = "SAVE_JOURNAL_ORACLE_LOSS";
    this.found = found;
  }
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

function snapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    const result = { entries: new Map(), blobs: new Map(), alerts: new Set(), refusals: new Set() };
    if (hasTable(db, "entries")) {
      const columns = new Set(db.prepare("PRAGMA table_info(entries)").all().map(c => c.name));
      const pick = ["sha256", "savedAt", "capturedMs", "origin", "previousSha256", "size", "deviceId"].filter(c => columns.has(c));
      for (const row of db.prepare(`SELECT seq, ${pick.join(", ")} FROM entries`).iterate()) {
        result.entries.set(row.seq, JSON.stringify(pick.map(c => row[c])));
      }
    }
    if (hasTable(db, "blobs")) {
      for (const row of db.prepare("SELECT sha256, length(bytes) AS size FROM blobs").iterate()) result.blobs.set(row.sha256, row.size);
    }
    if (hasTable(db, "disappearances")) {
      const columns = new Set(db.prepare("PRAGMA table_info(disappearances)").all().map(c => c.name));
      const key = columns.has("triggerSeq") ? "seq || ':' || triggerSeq" : "seq || ':' || coalesce(json_extract(report, '$.triggerSeq'), '')";
      for (const row of db.prepare(`SELECT ${key} AS k FROM disappearances`).iterate()) result.alerts.add(row.k);
    }
    if (hasTable(db, "capture_refusals")) {
      for (const row of db.prepare("SELECT id FROM capture_refusals").iterate()) result.refusals.add(row.id);
    }
    return result;
  } finally {
    db.close();
  }
}

function blobRepaired(file, digest) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?").get(digest);
    return Boolean(row) && createHash("sha256").update(row.bytes).digest("hex") === digest;
  } finally {
    db.close();
  }
}

function currentTest() {
  return globalThis.__saveJournalOracleTest ?? null;
}

// Compares the file with what was already seen in it; returns the losses and absorbs the new rows.
function check(file, after, { baselineOnly = false } = {}) {
  let now;
  try {
    if (!fs.existsSync(file)) {
      if (!state.files.has(file)) return [];
      now = null;
    } else {
      now = snapshot(file);
    }
  } catch (error) {
    if (baselineOnly) return [];
    return [{ kind: "unreadable", id: String(error.message).slice(0, 60), after, file, test: currentTest() }];
  }
  state.reads++;
  const seen = state.files.get(file);
  const found = [];
  if (seen && !baselineOnly) {
    if (now === null) {
      found.push({ kind: "journal-file", id: path.basename(file), after, file, test: currentTest() });
    } else {
      for (const [seq, fields] of seen.entries) {
        if (!now.entries.has(seq)) found.push({ kind: "entry", id: String(seq), after, file, test: currentTest() });
        else if (now.entries.get(seq) !== fields) found.push({ kind: "entry-changed", id: String(seq), after, file, test: currentTest() });
      }
      for (const [digest, size] of seen.blobs) {
        if (!now.blobs.has(digest)) found.push({ kind: "blob", id: digest.slice(0, 16), after, file, test: currentTest() });
        else if (now.blobs.get(digest) !== size && !blobRepaired(file, digest)) {
          found.push({ kind: "blob-changed", id: digest.slice(0, 16), after, file, test: currentTest() });
        }
      }
      for (const key of seen.alerts) if (!now.alerts.has(key)) found.push({ kind: "alert", id: key, after, file, test: currentTest() });
      for (const id of seen.refusals) if (!now.refusals.has(id)) found.push({ kind: "capture-refusal", id: String(id), after, file, test: currentTest() });
    }
  }
  if (now) {
    // Rows a test fabricated between two opens become the new baseline at the next open.
    if (!seen || baselineOnly) state.files.set(file, now);
    else {
      for (const [seq, fields] of now.entries) if (!seen.entries.has(seq)) seen.entries.set(seq, fields);
      for (const [digest, size] of now.blobs) seen.blobs.set(digest, size);
      for (const key of now.alerts) seen.alerts.add(key);
      for (const id of now.refusals) seen.refusals.add(id);
    }
  }
  return found;
}

function report(found) {
  if (!found.length) return;
  state.violations.push(...found);
  if (!workerThreads.isMainThread) {
    process.stderr.write("[oracle de monotonie] perte dans un worker : " + JSON.stringify(found) + "\n");
    return;
  }
  throw new OracleViolation(found);
}

function wrapIterator(iterator, file, label) {
  const step = method => (...args) => {
    const result = iterator[method](...args);
    report(check(file(), label + "." + method));
    return result;
  };
  return {
    next: step("next"),
    return: typeof iterator.return === "function" ? step("return") : undefined,
    throw: typeof iterator.throw === "function" ? step("throw") : undefined,
    [Symbol.iterator]() { return this; },
  };
}

function vaultDirectory(storeFile, options) {
  try {
    const { vaultIdFor } = require(path.join(path.dirname(storeFile), "paths.cjs"));
    const root = fs.realpathSync.native(options.root);
    return path.join(root, vaultIdFor(options.vault));
  } catch {
    return null;
  }
}

function wrapStore(exports, storeFile) {
  if (!exports || typeof exports.openJournal !== "function" || state.wrapped.has(exports)) return;
  state.wrapped.add(exports);
  const original = exports.openJournal;
  const dbName = exports.DB_NAME ?? "journal.sqlite";
  exports.openJournal = function openJournalWatched(options, ...rest) {
    const before = options && vaultDirectory(storeFile, options);
    if (before) check(path.join(before, dbName), "before-open", { baselineOnly: true });
    const journal = original.call(this, options, ...rest);
    const file = () => path.join(journal.directory ?? before, dbName);
    report(check(file(), "open"));
    return new Proxy(journal, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== "function") return value;
        return function watchedCall(...args) {
          const result = value.apply(target, args);
          const label = String(prop);
          if (result && typeof result.then === "function") {
            return result.then(v => { report(check(file(), label)); return v; });
          }
          report(check(file(), label));
          if (result && typeof result.next === "function" && typeof result[Symbol.iterator] === "function" &&
              !Array.isArray(result) && !(result instanceof Map) && !(result instanceof Set)) {
            return wrapIterator(result, file, label);
          }
          return result;
        };
      },
    });
  };
}

if (!state.installed) {
  state.installed = true;
  // Wrap every load of the watched store, including fresh loads after a cache reset.
  const load = Module._load;
  Module._load = function oracleLoad(request, parent, isMain) {
    const exports = load.apply(this, arguments);
    if (typeof request === "string" && request.endsWith("store.cjs")) {
      try {
        const file = Module._resolveFilename(request, parent, isMain);
        if (sameFile(path.resolve(file), STORE_FILE)) wrapStore(exports, file);
      } catch { /* not the watched store */ }
    }
    return exports;
  };
  try { if (fs.existsSync(STORE_FILE)) wrapStore(require(STORE_FILE), STORE_FILE); } catch { /* loaded later */ }

  // Worker threads load the oracle too: a journal opened in a worker is watched the same way.
  const BaseWorker = workerThreads.Worker;
  class OracleWorker extends BaseWorker {
    constructor(filename, options = {}) {
      // Only the oracle is added: the parent's own flags stay inherited when none are given.
      const execArgv = [...(options.execArgv ?? [])];
      if (!execArgv.includes(ORACLE_FILE)) execArgv.push("--require", ORACLE_FILE);
      super(filename, { ...options, execArgv, env: options.env ?? { ...process.env, SAVE_JOURNAL_ORACLE_STORE: STORE_FILE } });
    }
  }
  workerThreads.Worker = OracleWorker;

  // Names the running test in the record (node:test runs a file's tests one after another).
  try {
    const nodeTest = require("node:test");
    const wrap = original => function (name, ...rest) {
      const fn = rest.at(-1);
      if (typeof fn === "function") {
        const named = function (...args) {
          globalThis.__saveJournalOracleTest = typeof name === "string" ? name : null;
          return fn.apply(this, args);
        };
        // node:test reads the arity to tell a callback test from a promise test.
        Object.defineProperty(named, "length", { value: fn.length });
        rest[rest.length - 1] = named;
      }
      return original.call(this, name, ...rest);
    };
    for (const key of ["test", "it"]) if (typeof nodeTest[key] === "function") nodeTest[key] = Object.assign(wrap(nodeTest[key]), nodeTest[key]);
  } catch { /* not under node:test */ }

  process.on("exit", () => {
    const out = process.env.SAVE_JOURNAL_ORACLE_OUT;
    if (out) {
      try {
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, `${process.pid}-${workerThreads.threadId}.json`),
          JSON.stringify({ reads: state.reads, violations: state.violations }, null, 1));
      } catch { /* the exit code still reports a loss */ }
    }
    if (workerThreads.isMainThread && (state.reads || state.violations.length)) {
      process.stderr.write(`[oracle de monotonie] relectures ${state.reads}, pertes ${state.violations.length}\n`);
    }
    if (state.violations.length) process.exitCode = 1;
  });
}

// A test that alters a journal file on purpose (to fake corruption) declares it right after.
function rebaseline() {
  for (const file of state.files.keys()) check(file, "rebaseline", { baselineOnly: true });
}

module.exports = { OracleViolation, rebaseline, oracleState: () => ({ reads: state.reads, violations: [...state.violations] }) };
