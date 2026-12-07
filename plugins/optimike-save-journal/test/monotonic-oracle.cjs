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
// - a blob is checked by content, not by length: the SHA-256 of its stored bytes must equal its
//   digest (the entry's sha256 names it) and must not differ from the bytes seen before, unless
//   the new bytes match the digest again (the store repairing a corrupted blob);
// - an entry whose sha256 names no stored blob is a loss;
// - a prepared version (planId) seen once and absent now, whose plan, vault, path or bytes changed,
//   whose publication link changed once set, or that names no stored blob, is a loss.
// It also checks the file before each open, against what it saw before the journal was closed:
// rows changed or dropped on disk between two opens are a loss, not a new baseline. An upgrade
// that drops rows is caught the same way.
// A test that alters a journal on purpose declares it with rebaseline() right after.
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

// A worker cannot call rebaseline() for its own thread: a test that corrupts blobs on purpose
// before a worker opens the journal names their digests here. Only their bytes are excused; a
// declared blob that disappears is still a loss.
const DECLARED = new Set((process.env.SAVE_JOURNAL_ORACLE_DECLARED_BLOBS ?? "").split(",").filter(Boolean));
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

// Node 22.13 to 22.15 finalize a statement the garbage collector reclaims while its iterator still
// runs. The generator closes over the statement, which keeps it alive until the iteration ends.
function rowsOf(statement) {
  return (function* () { yield* statement.iterate(); })();
}

function snapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    const result = { entries: new Map(), cited: new Map(), blobs: new Map(), alerts: new Set(), refusals: new Set(),
      prepared: new Map(), published: new Map() };
    if (hasTable(db, "entries")) {
      const columns = new Set(db.prepare("PRAGMA table_info(entries)").all().map(c => c.name));
      const pick = ["sha256", "savedAt", "capturedMs", "origin", "previousSha256", "size", "deviceId"].filter(c => columns.has(c));
      for (const row of rowsOf(db.prepare(`SELECT seq, ${pick.join(", ")} FROM entries`))) {
        result.entries.set(row.seq, JSON.stringify(pick.map(c => row[c])));
        if (row.sha256) result.cited.set(row.seq, row.sha256);
      }
    }
    if (hasTable(db, "blobs")) {
      // The content digest of the stored bytes, not their length: an alteration that keeps the
      // length (one byte changed, two blobs of the same size swapped) changes it.
      for (const row of rowsOf(db.prepare("SELECT sha256, bytes FROM blobs"))) {
        result.blobs.set(row.sha256, createHash("sha256").update(row.bytes ?? Buffer.alloc(0)).digest("hex"));
      }
    }
    if (hasTable(db, "disappearances")) {
      const columns = new Set(db.prepare("PRAGMA table_info(disappearances)").all().map(c => c.name));
      const key = columns.has("triggerSeq") ? "seq || ':' || triggerSeq" : "seq || ':' || coalesce(json_extract(report, '$.triggerSeq'), '')";
      for (const row of rowsOf(db.prepare(`SELECT ${key} AS k FROM disappearances`))) result.alerts.add(row.k);
    }
    if (hasTable(db, "capture_refusals")) {
      for (const row of rowsOf(db.prepare("SELECT id FROM capture_refusals"))) result.refusals.add(row.id);
    }
    if (hasTable(db, "prepared_versions")) {
      for (const row of rowsOf(db.prepare("SELECT planId, vaultId, path, sha256, size, preparedMs, afterSeq, publishedSeq FROM prepared_versions"))) {
        result.prepared.set(row.planId, JSON.stringify([row.vaultId, row.path, row.sha256, row.size, row.preparedMs, row.afterSeq]));
        if (row.publishedSeq !== null) result.published.set(row.planId, row.publishedSeq);
        result.cited.set("plan:" + row.planId, row.sha256);
      }
    }
    return result;
  } finally {
    db.close();
  }
}

function currentTest() {
  return globalThis.__saveJournalOracleTest ?? null;
}

// Compares the file with what was already seen in it; returns the losses and absorbs the new rows.
// Before an open, the file is compared too: what changed on disk while the journal was closed is
// a loss like any other. Only a file never seen, or a declared alteration (rebaseline), is a baseline.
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
    // A file the journal itself cannot open is the journal's to refuse; the open check reads it after.
    if (baselineOnly || after === "before-open") return [];
    return [{ kind: "unreadable", id: String(error.message).slice(0, 60), after, file, test: currentTest() }];
  }
  state.reads++;
  const seen = state.files.get(file);
  const found = [];
  const lose = (kind, id) => found.push({ kind, id, after, file, test: currentTest() });
  if (seen && !baselineOnly) {
    if (now === null) {
      lose("journal-file", path.basename(file));
    } else {
      for (const [seq, fields] of seen.entries) {
        if (!now.entries.has(seq)) lose("entry", String(seq));
        else if (now.entries.get(seq) !== fields) lose("entry-changed", String(seq));
      }
      for (const [digest, content] of seen.blobs) {
        const current = now.blobs.get(digest);
        if (current === undefined) lose("blob", digest.slice(0, 16));
        // Changed bytes are a loss, unless they match their digest again (the store repairing them).
        else if (current !== content && current !== digest && !DECLARED.has(digest)) lose("blob-changed", digest.slice(0, 16));
      }
      for (const key of seen.alerts) if (!now.alerts.has(key)) lose("alert", key);
      for (const id of seen.refusals) if (!now.refusals.has(id)) lose("capture-refusal", String(id));
      for (const [planId, fields] of seen.prepared) {
        if (!now.prepared.has(planId)) lose("prepared-version", planId);
        else if (now.prepared.get(planId) !== fields) lose("prepared-changed", planId);
      }
      for (const [planId, seq] of seen.published) if (now.published.get(planId) !== seq) lose("publication-changed", planId);
    }
  }
  if (now && !baselineOnly) {
    // New bytes must be the bytes their digest names. A corruption a test declared stays declared.
    for (const [digest, content] of now.blobs) {
      if (content !== digest && !seen?.blobs.has(digest) && !DECLARED.has(digest)) lose("blob-corrupt", digest.slice(0, 16));
    }
    // A new entry must name stored bytes; a prepared version always must.
    for (const [seq, digest] of now.cited) {
      const prepared = typeof seq === "string";
      if ((prepared || !seen?.entries.has(seq)) && !now.blobs.has(digest)) lose(prepared ? "prepared-without-blob" : "entry-without-blob", String(seq));
    }
  }
  if (now) {
    if (!seen || baselineOnly) state.files.set(file, now);
    else {
      for (const [seq, fields] of now.entries) if (!seen.entries.has(seq)) seen.entries.set(seq, fields);
      for (const [seq, digest] of now.cited) if (!seen.cited.has(seq)) seen.cited.set(seq, digest);
      // A change was reported once above; the current bytes are what later checks compare with.
      for (const [digest, content] of now.blobs) seen.blobs.set(digest, content);
      for (const key of now.alerts) seen.alerts.add(key);
      for (const id of now.refusals) seen.refusals.add(id);
      for (const [planId, fields] of now.prepared) if (!seen.prepared.has(planId)) seen.prepared.set(planId, fields);
      for (const [planId, seq] of now.published) if (!seen.published.has(planId)) seen.published.set(planId, seq);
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
    // Compared with what was seen before the close: an alteration on disk is a loss, not a baseline.
    if (before) report(check(path.join(before, dbName), "before-open"));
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

  // A loss the oracle saw fails the file, even when the test that saw it swallowed it or ends as
  // TODO: under node --test, a TODO failure hides the exit code set at exit (measured). A hook on
  // the file's root checks it once every test and suite has run.
  try {
    const nodeTest = require("node:test");
    const failOnLoss = () => {
      if (state.violations.length) throw new OracleViolation(state.violations);
    };
    const addRootCheck = () => {
      if (state.afterAdded || typeof nodeTest.after !== "function") return;
      state.afterAdded = true;
      nodeTest.after(failOnLoss);
    };
    // Under node --test each test file runs in its own process: the hook is added now, before the
    // file declares anything, so no form of declaration (describe first, the module called
    // directly or reached another way, test.todo...) escapes it. Elsewhere (a plain run of the file,
    // --test-isolation=none) it is added when the file declares its first test or it.
    if (workerThreads.isMainThread && process.env.NODE_TEST_CONTEXT &&
        /\.test\.[cm]?js$/.test(require.main?.filename ?? "")) addRootCheck();
    // A root after hook the file declares runs after the oracle's: it checks again once it ran.
    // Replacing the property covers every way of reaching the module, which is one object.
    const after = nodeTest.after;
    if (typeof after === "function") {
      nodeTest.after = function (fn, ...rest) {
        if (typeof fn !== "function") return after.call(this, fn, ...rest);
        // node:test passes a callback as the second argument to a hook that declares one.
        const checked = fn.length >= 2
          ? function (context, done) {
            fn.call(this, context, error => {
              if (error) return done(error);
              try { failOnLoss(); } catch (loss) { return done(loss); }
              done();
            });
          }
          : async function (context) {
            await fn.call(this, context);
            failOnLoss();
          };
        return after.call(this, checked, ...rest);
      };
    }
    // Names the running test in the record (node:test runs a file's tests one after another).
    const wrap = original => function (name, ...rest) {
      addRootCheck();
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

// A test that alters a journal file on purpose (to fake corruption) declares it right after: the
// current file becomes the baseline, and a corrupted blob it declared is not reported again.
function rebaseline() {
  for (const file of state.files.keys()) check(file, "rebaseline", { baselineOnly: true });
}

module.exports = { OracleViolation, rebaseline, oracleState: () => ({ reads: state.reads, violations: [...state.violations] }) };
