const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");
const { contentBytes, incompleteYaml, managedDatesKept, managedFields } = require("./content.cjs");
const { notePath, noteKey, caseInsensitiveVault, isNote, safeFile, sha256, validateLocation, vaultIdFor, settingsFor } = require("./paths.cjs");

const { disappearanceSteps, isAttributedMove, verifiedBytes } = require("./disappearance.cjs");

const DAY_MS = 86_400_000;
const MAX_CLOSED_GAP_MS = 7 * DAY_MS;
const MAX_ACTIVE_DRIFT_MS = 5 * 60_000;

const LIVE_DELETION_WAIT_MS = 120_000;
// How long after its preparation a plan neither confirmed nor abandoned holds back the checks it
// could change. Past it the checks run without the plan: the wait only delays an alert.
const PUBLICATION_WAIT_MS = 15 * 60_000;
// Pages above maxBytes that only a capture refusal may use, so the refusal itself is durable.
// Not a capacity margin: when it is exhausted, the saturation marker below still records the refusal.
const REFUSAL_RESERVE_PAGES = 8;
// The journal file names its format. There is no in-place upgrade: a journal or device file left
// by an earlier build (another name below) is never opened for writing, upgraded, moved or removed.
// It stays byte for byte where it is, reader.cjs reads it (--file), and a lasting notice names it.
// A new journal in this format starts beside it.
const FORMAT = 4;
// Generation contract (prototype R3 of 06/12). Each published generation of this extension starts its
// own journal on its first activation (journal-generation-<n>.sqlite, created in schema SCHEMA: no in-place
// migration); earlier journals stay byte for byte where they are and readable (reader.cjs --file).
// Generations of one vault share one authority file beside their journals (generation-authority.sqlite).
// Every write transaction of a journal attaches it, so BEGIN IMMEDIATE takes the authority's write lock
// too: the retirement of generation N, recorded by N+1 under that lock, and N's admission (the receipt,
// decided in preparePublication's transaction) are serialized. The journal N itself is never written by N+1.
// N+1 admits nothing until N is retired, N's admitted plans are settled (published or abandoned) and the
// active refusal causes N left are lifted (in N, or by a person from N+1). Every admission (a replay too)
// is recorded in the authority, so a storage that cannot record it gives no receipt.
const GENERATION = 1;
const AUTHORITY_NAME = "generation-authority.sqlite";
const journalName = generation => "journal-generation-" + generation + ".sqlite";
const DB_NAME = journalName(GENERATION);
const AUTHORITY_TABLES = `CREATE TABLE IF NOT EXISTS authority.generations (generation INTEGER PRIMARY KEY, journal TEXT NOT NULL,
  installedMs INTEGER NOT NULL, retiredMs INTEGER, retiredBy INTEGER, activatedMs INTEGER);
  CREATE TABLE IF NOT EXISTS authority.admissions (planId TEXT NOT NULL, generation INTEGER NOT NULL, firstMs INTEGER NOT NULL,
  lastMs INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (planId, generation));
  CREATE TABLE IF NOT EXISTS authority.inherited_lifts (generation INTEGER NOT NULL, causeId INTEGER NOT NULL,
  liftedMs INTEGER NOT NULL, liftedBy INTEGER NOT NULL, resolution TEXT NOT NULL, PRIMARY KEY (generation, causeId));
  CREATE TABLE IF NOT EXISTS authority.admission_processes (generation INTEGER NOT NULL, planId TEXT NOT NULL, host TEXT NOT NULL,
  pid INTEGER NOT NULL, firstMs INTEGER NOT NULL, PRIMARY KEY (generation, planId, host, pid));
  CREATE TABLE IF NOT EXISTS authority.handovers (generation INTEGER NOT NULL, planId TEXT NOT NULL, path TEXT NOT NULL,
  sha256 TEXT NOT NULL, size INTEGER, journal TEXT NOT NULL, handedMs INTEGER NOT NULL, handedBy INTEGER NOT NULL,
  stoppedProcesses TEXT NOT NULL, vaultBytes TEXT NOT NULL, notifiedAt TEXT, resolvedMs INTEGER, resolution TEXT,
  UNIQUE (generation, planId));
  CREATE TABLE IF NOT EXISTS authority.journal_identities (generation INTEGER PRIMARY KEY, journal TEXT NOT NULL, id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS authority.maintenance_constats (generation INTEGER PRIMARY KEY, journalId TEXT NOT NULL, plans TEXT NOT NULL,
  lockFile TEXT NOT NULL, lockDev TEXT NOT NULL, lockIno TEXT NOT NULL, authorityDev TEXT NOT NULL, authorityIno TEXT NOT NULL,
  constatMs INTEGER NOT NULL);`;
// The real identity of a file (device and inode, as decimal strings), not its path: a file replaced at the same path
// (a directory renamed and recreated, a copy renamed over it) has another one.
function fileIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && stat.isFile() ? { dev: String(stat.dev), ino: String(stat.ino) } : null;
}
// The vault effect lock given to a maintenance step ({file, dev, ino}, as underVaultEffectLock passes it): null when it
// is the file now at its path and it is held now (another connection cannot take it), else what is wrong. This journal
// cannot tell who holds it; the caller takes it around the step (underVaultEffectLock), so the checks run under it.
function heldLockProblem(lock) {
  if (!lock || typeof lock.file !== "string" || typeof lock.dev !== "string" || typeof lock.ino !== "string") return "missing";
  const now = fileIdentity(lock.file);
  if (!now || now.dev !== lock.dev || now.ino !== lock.ino) return "replaced";
  const probe = new DatabaseSync(lock.file);
  try {
    try { probe.exec("BEGIN IMMEDIATE"); } catch (error) { return (error.errcode ?? 0) % 256 === 5 ? null : "unreadable"; }
    probe.exec("ROLLBACK");
    return "not-held";
  } finally { probe.close(); }
}
function generationError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}
// Boundary of 05/12 (CR1). The file keeps its name and its bytes, but its schema version
// (PRAGMA user_version) becomes SCHEMA: a build that knows only format 4 (refused_error, no
// refusal_causes) refuses to open it ("not in format 4; it was left unchanged") and so cannot
// misread an active cause as no saturation, give a receipt, or lift a cause by size. A build of that
// kind that had opened the file before the migration keeps its connection: two triggers stop the
// two things it would get wrong. A new plan needs WRITER_FUNCTION, which only a connection of this
// schema defines (the insert fails, so no receipt); and the size an earlier build kept in
// refused_error is never cleared by a write (RAISE(IGNORE)): this build records a person's lift of
// it in refusal_causes instead. There is no downgrade: the journal stays as it is, and an earlier
// build refuses it until this build (or a later one) is installed again.
const SCHEMA = 5;
const WRITER_FUNCTION = "optimike_save_journal_schema_" + SCHEMA;
// The plan table is created with the first plan, as before (a journal near its limit keeps the same room
// for captures: the migration adds no page); its trigger is created with it, in the same transaction.
// Until then a placeholder view holds the name (no page): an earlier connection's CREATE TABLE IF NOT
// EXISTS is then a no-op and its index or insert fails, so it cannot create a plan table without the
// trigger. Every reader looks for a table of that name (type 'table'): the view is never read as plans.
const PLAN_PLACEHOLDER = "CREATE VIEW IF NOT EXISTS prepared_versions AS SELECT NULL AS planId WHERE 0";
const PREPARED_TABLE = `CREATE TABLE IF NOT EXISTS prepared_versions (planId TEXT PRIMARY KEY, vaultId TEXT NOT NULL,
  path TEXT NOT NULL, sha256 TEXT NOT NULL REFERENCES blobs(sha256), size INTEGER NOT NULL,
  preparedMs INTEGER NOT NULL, afterSeq INTEGER NOT NULL, publishedSeq INTEGER REFERENCES entries(seq),
  integrity TEXT, baseSha256 TEXT, abandonedMs INTEGER, preparedAgeMs INTEGER);
  CREATE INDEX IF NOT EXISTS prepared_published ON prepared_versions(publishedSeq);
  CREATE INDEX IF NOT EXISTS prepared_bytes ON prepared_versions(path, sha256);
  CREATE INDEX IF NOT EXISTS prepared_path_seq ON prepared_versions(path, afterSeq);
  CREATE TRIGGER IF NOT EXISTS schema5_new_plan BEFORE INSERT ON prepared_versions BEGIN SELECT ${WRITER_FUNCTION}(); END`;
const DEVICE_NAME = "device-format-1.sqlite";
// A relocation matched by content (matched-relocation), which journals written before N6 may hold. Nothing writes
// one any more, and no relocation is recorded from file identity either: a move leaves its source's alert open.
const RELOCATED = new Set(["matched-relocation"]);
// N6: the first names, in order, of the notes that hold a content now: one more than an alert shows, so that the lost
// note's own path can be left out of them.
const SAME_CONTENT_SHOWN = 5;
const SAME_CONTENT_QUERY = `SELECT path FROM heads WHERE sha256 = ? ORDER BY path LIMIT ${SAME_CONTENT_SHOWN + 1}`;
// The names to show on an alert (its report), from `query(sha256)`, asked once per content.
function sameContentNames(query) {
  const asked = new Map();
  return report => {
    if (report.kind || !report.sha256 || !report.path) return [];
    let names = asked.get(report.sha256);
    if (!names) asked.set(report.sha256, names = query(report.sha256).map(row => row.path));
    return names.filter(name => name !== report.path).slice(0, SAME_CONTENT_SHOWN);
  };
}
const EARLIER_JOURNAL = /^journal(?:-format-\d+)?\.sqlite$/;
const EARLIER_DEVICE = /^device(?:-format-\d+)?\.sqlite$/;
// Synthetic identity of a notice about an earlier file: seq 0, triggerSeq EARLIER_ALERT - id.
const EARLIER_ALERT = -1_000_000_000_000;
// Synthetic identity of the alerts a full journal could only count in its saturation marker.
const UNRECORDED_ALERT = -999_999_999_999;
// Synthetic identity of a publication to verify: seq 0, triggerSeq PUBLICATION_ALERT - the plan's rowid.
const PUBLICATION_ALERT = -2_000_000_000_000;
// Synthetic identity of a plan of an earlier generation handed to a person (lot IV, 06/12): seq 0,
// triggerSeq HANDOVER_ALERT - the handover's rowid in the generation authority. Below PUBLICATION_ALERT.
const HANDOVER_ALERT = -3_000_000_000_000;

// The README supports Node 22.13 and later, and the plugin runs on the Node of the Obsidian
// installer. Two node:sqlite defects of that range are measured (Docker images, minimal repros):
// - before 22.20, a numbered parameter (?1, ?2…) fails with "column index out of range": numbered
//   parameters become anonymous ones and the arguments are reordered to match. A statement cannot
//   mix both kinds;
// - from 22.13 to 22.15, a statement the garbage collector reclaims while its iterator still runs
//   is finalized ("statement has been finalized", or a crash): the iterator returned here is a
//   generator that closes over the statement, which keeps it alive until the iteration ends.
// Every statement of the journal and of its reader is prepared here.
function preparePortable(prepare, sql) {
  const order = [];
  const text = sql.replace(/\?(\d+)/g, (_, n) => {
    order.push(Number(n));
    return "?";
  });
  if (order.length && /\?(?!\d)/.test(sql.replace(/\?\d+/g, ""))) {
    throw new Error("A statement mixes numbered and anonymous parameters");
  }
  const statement = prepare(text);
  const bind = order.length ? values => order.map(n => values[n - 1]) : values => values;
  return {
    run: (...values) => statement.run(...bind(values)),
    get: (...values) => statement.get(...bind(values)),
    all: (...values) => statement.all(...bind(values)),
    *iterate(...values) {
      yield* statement.iterate(...bind(values));
    },
  };
}

function preparePortably(db) {
  // The prototype's prepare is read at each call, not once at opening: a prepare replaced on the
  // prototype later, as the tests do to inject a full journal, still applies.
  const prepare = sql => Object.getPrototypeOf(db).prepare.call(db, sql);
  db.prepare = sql => preparePortable(prepare, sql);
  return db;
}

function openDurable(filename) {
  const db = preparePortably(new DatabaseSync(filename));
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON;");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") {
      throw new Error("Expected SQLite rollback journal mode");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Removes the empty file an opening created itself, never another one. There is no "unlink if it is still this
// file": whatever is under the name is first moved to a private name, then removed only if it is that very file
// (same real identity) and still empty. Anything else goes back under its name without replacing what may have
// arrived there meanwhile; if it cannot, it stays, unchanged, under the private name, which is returned.
function removeCreatedFile(file, identity) {
  if (!identity) return null;
  const aside = file + ".refused-" + randomUUID();
  try { fs.renameSync(file, aside); } catch { return null; }
  if (isCreatedFile(aside, identity)) {
    try { fs.unlinkSync(aside); } catch { /* an empty file left under a private name */ }
    return null;
  }
  try { fs.linkSync(aside, file); } catch { return aside; }
  try { fs.unlinkSync(aside); } catch { /* the second name of the same file */ }
  return null;
}
// Whether the file under the private name is still the empty file the opening created. Its identity is read as the
// opening read it, by fstat on a descriptor: on Windows, Node 22.13 gives the same file another device number by lstat
// on its path, so an identity read one way never matches the other. A symbolic link is never followed; any doubt is "no".
function isCreatedFile(aside, identity) {
  try {
    if (!fs.lstatSync(aside).isFile()) return false;
    const fd = fs.openSync(aside, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      return stat.isFile() && stat.size === 0n && stat.dev === identity.dev && stat.ino === identity.ino;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

const activeTransactions = new WeakSet();
function transaction(db, run) {
  db.exec("BEGIN IMMEDIATE");
  activeTransactions.add(db);
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite can already have rolled back on disk-full or I/O errors.
    try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
    throw error;
  } finally {
    activeTransactions.delete(db);
  }
}

// A person confirms a deletion, inside the caller's transaction (confirmDeletion, and the operator's
// resolveOperatorAlert): its last versions, and the deletion itself, start their 30 verified days at `at`, its pins
// are released, and its open alerts close as confirmed. An alert a person already handled keeps its resolution and
// its date. Returns the pins released and the alerts closed, as the statements themselves report them.
function applyDeletionConfirmation(db, deletionSeq, at, ageMs) {
  db.prepare(`UPDATE entries SET replacedMs = ?1, replacedRetentionMs = ?2,
      replacedBySeq = ?3, retentionProof = 'deletion-confirmed'
    WHERE seq IN (SELECT seq FROM retention_active WHERE detached = ?3) OR (seq = ?3 AND event = 'delete')`)
    .run(at, ageMs, deletionSeq);
  const { changes } = db.prepare("DELETE FROM retention_active WHERE detached = ?").run(deletionSeq);
  const closed = db.prepare(`UPDATE disappearances SET resolvedMs = ?, resolvedRetentionMs = ?, resolution = 'deletion-confirmed'
    WHERE triggerSeq = ? AND resolvedMs IS NULL RETURNING seq, triggerSeq`).all(at, ageMs, deletionSeq)
    .map(row => ({ seq: row.seq, triggerSeq: row.triggerSeq })).sort((a, b) => a.seq - b.seq);
  return { released: changes, closed };
}

// Wall time expires ordinary history. This separate clock ages replaced saves and resolved
// alerts, and never credits a gap for which the journal lacks a credible sample.
function retentionClock(db, now, monotonicNow) {
  const read = db.prepare("SELECT highWallMs AS lastWallMs, ageMs, uncertain FROM retention_clock");
  const save = db.prepare(`INSERT INTO retention_clock (slot, highWallMs, ageMs, prunedBefore, uncertain) VALUES (1, ?, ?, 0, ?)
    ON CONFLICT(slot) DO UPDATE SET highWallMs = excluded.highWallMs,
      ageMs = excluded.ageMs, uncertain = excluded.uncertain`);
  let priorMono;
  // Monotonic sample of each wall time this session may have stored. A rolled-back
  // transaction (a capture refused at the size limit) leaves the older row in place,
  // so the next observation measures from that row's own sample.
  let samples = new Map();
  function observe() {
    const wall = now();
    const mono = monotonicNow();
    const previous = read.get() ?? { lastWallMs: wall, ageMs: wall, uncertain: null };
    const delta = wall - previous.lastWallMs;
    const anchor = samples.get(previous.lastWallMs) ?? priorMono;
    const elapsed = anchor === undefined ? null : Math.max(0, Math.floor(mono - anchor));
    priorMono = mono;
    samples = new Map([[previous.lastWallMs, anchor], [wall, mono]]);
    let { ageMs, uncertain } = previous;
    if (delta < -MAX_ACTIVE_DRIFT_MS) {
      uncertain ??= "clock-backward";
    } else if (delta >= 0 && delta <= (elapsed === null ? MAX_CLOSED_GAP_MS : elapsed + MAX_ACTIVE_DRIFT_MS)) {
      ageMs += elapsed === null ? delta : Math.min(delta, elapsed);
      if (delta && uncertain === "backward-reported") uncertain = null;
    }
    if (wall !== previous.lastWallMs || ageMs !== previous.ageMs || uncertain !== previous.uncertain || elapsed === null) {
      save.run(wall, ageMs, uncertain);
    }
    return { ageMs, uncertain };
  }
  // X9 and X5 (lot IV, 06/12): the age a listing reads, without any write transaction. It starts from the
  // sample the writer last wrote and adds the wall time since that sample when the gap is credible, the rule
  // the MCP reader in another process applies to the same row (reader.cjs, journalAge): both list the same
  // notices, whatever the order. A forward wall jump since the last written sample can only show a
  // publication to verify early (an uncertainty), never count a loss; the writer's own samples keep the
  // monotonic check (observe).
  function written() {
    const previous = read.get();
    if (!previous) return null;
    const delta = now() - previous.lastWallMs;
    return delta >= 0 && delta <= MAX_CLOSED_GAP_MS ? previous.ageMs + delta : previous.ageMs;
  }
  // The age observe() would record now, without recording it: no write, no sample kept. A wall clock
  // behind the last sample credits nothing (as observe), so a wait read from it can only last longer.
  function peek() {
    const previous = read.get();
    if (!previous) return null;
    const delta = now() - previous.lastWallMs;
    const anchor = samples.get(previous.lastWallMs) ?? priorMono;
    const elapsed = anchor === undefined ? null : Math.max(0, Math.floor(monotonicNow() - anchor));
    if (delta >= 0 && delta <= (elapsed === null ? MAX_CLOSED_GAP_MS : elapsed + MAX_ACTIVE_DRIFT_MS)) {
      return previous.ageMs + (elapsed === null ? delta : Math.min(delta, elapsed));
    }
    return previous.ageMs;
  }
  function takeWarning() {
    return !!db.prepare("UPDATE retention_clock SET uncertain = 'backward-reported' WHERE uncertain = 'clock-backward'")
      .run().changes;
  }
  return { observe, peek, written, takeWarning, state: () => read.get() };
}

function capacityError(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: "JOURNAL_CAPACITY" });
}
// X6 (lot IV, 06/12): the exact replay of a plan a server already confirmed. What the journal knows of it
// (its publication), and no receipt: a server that receives it must not write again.
function publishedError(row) {
  return Object.assign(new Error("Plan " + row.planId + " is already published (confirmed); this replay is history, " +
    "not an admission: no new publication is admitted for it"), { code: "PLAN_PUBLISHED",
    history: { planId: row.planId, path: row.path, sha256: row.sha256, publishedSeq: row.publishedSeq,
      preparedAt: new Date(row.preparedMs).toISOString() } });
}
// A new publication refused because the journal is saturated. Not a storage refusal: it sets no cause.
// The exact replay of a plan a server abandoned: what the journal knows of it (its abandonment), and
// no receipt. A server that receives it must not write.
function abandonedError(row) {
  return Object.assign(new Error("Plan " + row.planId + " was abandoned; its kept copy stays, and no new publication is admitted for it"),
    { code: "PLAN_ABANDONED", planId: row.planId, abandonedAt: new Date(row.abandonedMs).toISOString() });
}
function saturatedError() {
  return Object.assign(new Error("Journal is saturated; no new publication is prepared, nothing was written"),
    { code: "JOURNAL_SATURATED" });
}

// What a person sees when a generation cannot open on a full storage: the switch is named, nothing was written.
function openJournal(options) {
  const generation = options.generation ?? GENERATION;
  try {
    refuseUnqualifiedTransition(options, generation);
    return openGeneration({ ...options, generation });
  } catch (error) {
    if (error.errcode === 13 || error.code === "ENOSPC" || error.code === "JOURNAL_CAPACITY") {
      throw generationError("GENERATION_NOT_WRITABLE", "Save journal generation " + generation + " is installed but cannot " +
        "become writable: the storage is full (" + error.message + "). No generation admits agent writes until there is room; " +
        "earlier journals were left unchanged.", { errcode: 13, generation, cause: error });
    }
    throw error;
  }
}
// First activation, cold (R3 increment of 06/12). The first exploited scope has one installed generation,
// entered while every writer is stopped, by a single installer. Before any installation or retirement, the
// committed state of the authority is read: a generation other than this one makes the transition refused
// (GENERATION_TRANSITION_UNQUALIFIED), with no generation installed or retired and every kept journal left as
// it is; the reader (reader.cjs --file) still reads them. The authority is opened read/write on purpose: after
// a crash, SQLite rolls back its hot journal on that first read, which can restore physical bytes of the
// authority; that recovery installs or retires nothing. An authority created empty by an interrupted first
// install (ATTACH creates the file) is a bootstrap; one with tables but no generation registry is not adopted
// (GENERATION_AUTHORITY_INCOMPLETE). This is not a protocol for concurrent installers nor a migration.
function refuseUnqualifiedTransition({ root, vault, syncRoots }, generation) {
  const top = validateLocation(root, vault, syncRoots);
  const directory = validateLocation(path.join(top, vaultIdFor(vault)), vault, syncRoots);
  const file = safeFile(directory, AUTHORITY_NAME);
  if (!fs.existsSync(file)) return;
  const authority = openDurable(file);
  try {
    const tables = authority.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    const installed = tables.some(table => table.name === "generations");
    if (!installed && tables.length) {
      throw generationError("GENERATION_AUTHORITY_INCOMPLETE", "The save journal authority has tables but no generation registry; " +
        "nothing was installed or retired.");
    }
    const other = installed && authority.prepare("SELECT generation FROM generations WHERE generation <> ? LIMIT 1").get(generation);
    if (other) {
      throw generationError("GENERATION_TRANSITION_UNQUALIFIED", "Save journal generation " + other.generation + " is installed; a " +
        "transition to generation " + generation + " is not qualified. No generation was installed or retired, and the kept journals " +
        "were left unchanged. Keep the installed generation, or read the kept journals with reader.cjs --file.",
      { generation, installed: other.generation });
    }
  } finally { authority.close(); }
}
function openGeneration({ root, vault, syncRoots, settings, generation: journalGeneration, now = Date.now, monotonicNow = () => performance.now() }) {
  if (!Number.isSafeInteger(journalGeneration) || journalGeneration < 1) throw new Error("A journal generation is a positive integer");
  root = validateLocation(root, vault, syncRoots);
  const vaultId = vaultIdFor(vault);
  const foldNames = caseInsensitiveVault(vault);
  let directory = validateLocation(path.join(root, vaultId), vault, syncRoots);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  directory = validateLocation(directory, vault, syncRoots);
  const { retentionDays, maxBytes, actorId: configuredActor, managedDateFields } = settings ?? settingsFor(root);
  const managed = managedFields(managedDateFields);
  const device = openDurable(safeFile(root, DEVICE_NAME));
  let db;
  let created = false, createdFile, createdIdentity = null;
  try {
    device.exec(`
      CREATE TABLE IF NOT EXISTS device (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        id TEXT NOT NULL, seq INTEGER NOT NULL, actorId TEXT NOT NULL
      );`);
    transaction(device, () => {
      device.prepare("INSERT OR IGNORE INTO device (slot, id, seq, actorId) VALUES (1, ?, 0, ?)").run(randomUUID(), randomUUID());
    });
    const localActor = configuredActor ?? device.prepare("SELECT actorId FROM device WHERE slot = 1").get().actorId;
    const nextSequence = device.prepare("UPDATE device SET seq = seq + 1 WHERE slot = 1 RETURNING id, seq");

    const ownName = journalName(journalGeneration);
    const ownFile = safeFile(directory, ownName);
    // Opening creates the file when it is absent: whether it existed decides, under the authority's lock below,
    // whether this is a first installation or a journal the authority inscribed and that is missing.
    // Created here exclusively, so "created" means this opening made the file, and its real identity is known.
    createdFile = ownFile;
    try {
      const fd = fs.openSync(ownFile, "wx");
      created = true;
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        createdIdentity = { dev: stat.dev, ino: stat.ino };
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (created || error.code !== "EEXIST") throw error;
    }
    db = openDurable(ownFile);
    db.function(WRITER_FUNCTION, () => 1);
    db.prepare("ATTACH DATABASE ? AS authority").run(safeFile(directory, AUTHORITY_NAME));
    db.exec("PRAGMA authority.synchronous = EXTRA;");
    if (db.prepare("PRAGMA authority.journal_mode").get().journal_mode !== "delete") throw new Error("Expected SQLite rollback journal mode");
    // Install this generation. A newer one retires every older one still serving, in this transaction,
    // under the write lock every admission takes; an older one opened late is retired at once.
    transaction(db, () => {
      db.exec(AUTHORITY_TABLES);
      // The preflight (refuseUnqualifiedTransition) read the authority before this lock: decided again here, under the
      // authority's write lock, before any installation or retirement. Another generation installed meanwhile (a
      // concurrent first start) makes the transition refused; nothing is installed or retired.
      const other = db.prepare("SELECT generation FROM authority.generations WHERE generation <> ? LIMIT 1").get(journalGeneration);
      if (other) {
        throw generationError("GENERATION_TRANSITION_UNQUALIFIED", "Save journal generation " + other.generation + " is installed; a " +
          "transition to generation " + journalGeneration + " is not qualified. No generation was installed or retired, and the kept " +
          "journals were left unchanged.", { generation: journalGeneration, installed: other.generation });
      }
      // A journal the authority inscribed is never created again under its name: a new empty file there would admit
      // under the original's name while its plans live elsewhere.
      if (created && db.prepare("SELECT 1 FROM authority.generations WHERE generation = ?").get(journalGeneration)) {
        throw generationError("GENERATION_JOURNAL_MISSING", "The journal of save journal generation " + journalGeneration + " (" + ownName +
          ") is inscribed in the authority but missing; no journal was created in its place and nothing was admitted. Put the inscribed " +
          "journal back, or read a kept copy with reader.cjs --file.", { generation: journalGeneration });
      }
      const at = now();
      db.prepare("INSERT OR IGNORE INTO authority.generations (generation, journal, installedMs) VALUES (?, ?, ?)")
        .run(journalGeneration, ownName, at);
      db.prepare("UPDATE authority.generations SET retiredMs = ?, retiredBy = ? WHERE generation < ? AND retiredMs IS NULL")
        .run(at, journalGeneration, journalGeneration);
      db.prepare(`UPDATE authority.generations SET retiredMs = ?, retiredBy = (SELECT max(generation) FROM authority.generations)
        WHERE generation = ? AND retiredMs IS NULL AND EXISTS (SELECT 1 FROM authority.generations WHERE generation > ?)`)
        .run(at, journalGeneration, journalGeneration);
      if (!db.prepare("SELECT 1 FROM authority.generations WHERE generation <> ?").get(journalGeneration)) {
        db.prepare("UPDATE authority.generations SET activatedMs = coalesce(activatedMs, ?) WHERE generation = ?").run(at, journalGeneration);
      }
    });
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA foreign_keys = ON;");
    // A new file gets the whole schema at once. A file at this name in another format is left as is.
    // Format 4 (an earlier build's) is migrated in place below, by addition only (see SCHEMA).
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version !== FORMAT && version !== SCHEMA) {
      if (version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        throw new Error("Journal file is not in format " + FORMAT + " (schema " + FORMAT + " or " + SCHEMA +
          "); it was left unchanged");
      }
      // retention_clock has one row. Besides the retention clock it holds the saturation marker
      // (refused..., fullMs, unrecorded...), updated in place so that a full journal can still
      // record that it is full (see capacityStatus). entries.editorBaseSha256 is the displayed base
      // an attested editor reported, knowingProof 'person-restore' a File Recovery restore a person
      // chose; replacedBySeq and retentionProof are the retention facts described below.
      transaction(db, () => {
        db.exec(`
          CREATE TABLE retention_clock (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), highWallMs INTEGER NOT NULL,
            ageMs INTEGER NOT NULL, prunedBefore INTEGER NOT NULL, uncertain TEXT,
            refusedMs INTEGER, refusedPages INTEGER, fullMs INTEGER,
            unrecorded INTEGER NOT NULL DEFAULT 0, unrecordedNotified INTEGER NOT NULL DEFAULT 0,
            unrecordedNotifiedAt TEXT, unrecordedHandled INTEGER NOT NULL DEFAULT 0,
            unrecordedResolvedMs INTEGER, unrecordedResolution TEXT,
            unrecordedRefusal TEXT, unrecordedIntegrity TEXT
          );
          CREATE TABLE retention_active (
            path TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES entries(seq) ON DELETE CASCADE,
            detached INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (path, seq)
          );
          CREATE INDEX retention_active_seq ON retention_active(seq);
          CREATE TABLE retention_unreadable (path TEXT PRIMARY KEY);
          CREATE TABLE blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);
          CREATE TABLE heads (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
          CREATE TABLE entries (
            seq INTEGER PRIMARY KEY, deviceId TEXT NOT NULL, vaultId TEXT NOT NULL,
            path TEXT NOT NULL, fromPath TEXT, savedAt TEXT NOT NULL, capturedMs INTEGER NOT NULL,
            sha256 TEXT REFERENCES blobs(sha256), size INTEGER, previousSha256 TEXT,
            origin TEXT NOT NULL CHECK (origin IN ('editor-save','external')),
            event TEXT NOT NULL CHECK (event IN ('modify','create','rename','delete')),
            actorId TEXT NOT NULL DEFAULT 'unknown', captureId TEXT, contentSource TEXT,
            replacedMs INTEGER, replacedRetentionMs INTEGER, localWrite INTEGER NOT NULL DEFAULT 0,
            unattestedEditor INTEGER NOT NULL DEFAULT 0, editorBaseSha256 TEXT, knowingProof TEXT,
            replacedBySeq INTEGER, retentionProof TEXT
          );
          CREATE INDEX entries_path_seq ON entries(path, seq);
          CREATE INDEX entries_from_seq ON entries(fromPath, seq) WHERE fromPath IS NOT NULL;
          CREATE TABLE disappearance_checks (
            seq INTEGER PRIMARY KEY REFERENCES entries(seq) ON DELETE CASCADE,
            orderOnly INTEGER NOT NULL DEFAULT 0,
            contentOnly INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE overwritten_preimages (
            seq INTEGER PRIMARY KEY REFERENCES disappearance_checks(seq) ON DELETE CASCADE,
            preimageSeq INTEGER NOT NULL REFERENCES entries(seq)
          );
          CREATE TABLE live_deletions (
            seq INTEGER PRIMARY KEY REFERENCES disappearance_checks(seq) ON DELETE CASCADE,
            readyMs INTEGER NOT NULL
          );
          CREATE INDEX live_deletions_ready ON live_deletions(readyMs);
          CREATE TABLE disappearances (
            seq INTEGER NOT NULL REFERENCES entries(seq) ON DELETE CASCADE,
            triggerSeq INTEGER NOT NULL, report TEXT NOT NULL, notifiedAt TEXT,
            resolvedMs INTEGER, resolution TEXT, resolvedRetentionMs INTEGER, PRIMARY KEY (seq, triggerSeq)
          );
          CREATE INDEX entries_time ON entries(capturedMs);
          CREATE INDEX entries_blob ON entries(sha256);
          CREATE INDEX entries_previous_blob ON entries(previousSha256);
          CREATE INDEX heads_blob ON heads(sha256);
          CREATE INDEX entries_replacement_age ON entries(replacedRetentionMs) WHERE replacedMs IS NOT NULL;
          CREATE UNIQUE INDEX entries_capture ON entries(captureId) WHERE captureId IS NOT NULL;
          CREATE INDEX disappearances_trigger ON disappearances(triggerSeq);
        `);
        if (foldNames) db.exec("CREATE TABLE note_names (key TEXT PRIMARY KEY, path TEXT NOT NULL) WITHOUT ROWID");
        db.exec(`${PLAN_PLACEHOLDER};
          CREATE TABLE refused_error (slot INTEGER PRIMARY KEY CHECK (slot = 1), bytes INTEGER, generation INTEGER NOT NULL DEFAULT 0);
          CREATE TRIGGER schema5_earlier_size BEFORE UPDATE OF bytes ON refused_error
            WHEN NEW.bytes IS NULL AND OLD.bytes IS NOT NULL BEGIN SELECT RAISE(IGNORE); END;
          PRAGMA user_version = ${SCHEMA};`);
      });
    }
    // Persistent identity of this journal, inscribed in the authority with it at its first opening. A file put at its
    // name that is not that journal (another journal, a recreated one) is refused: nothing is admitted through it.
    const journalId = transaction(db, () => {
      db.exec("CREATE TABLE IF NOT EXISTS journal_identity (slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL)");
      const mine = db.prepare("SELECT id FROM journal_identity WHERE slot = 1").get()?.id ?? null;
      const inscribed = db.prepare("SELECT journal, id FROM authority.journal_identities WHERE generation = ?").get(journalGeneration);
      if (mine === null && !inscribed) {
        const id = randomUUID();
        db.prepare("INSERT INTO journal_identity (slot, id) VALUES (1, ?)").run(id);
        db.prepare("INSERT INTO authority.journal_identities (generation, journal, id) VALUES (?, ?, ?)").run(journalGeneration, ownName, id);
        return id;
      }
      if (!inscribed || mine !== inscribed.id || inscribed.journal !== ownName) {
        throw generationError("GENERATION_JOURNAL_REPLACED", "The file " + ownName + " is not the journal the authority inscribed for " +
          "generation " + journalGeneration + "; nothing was admitted. Put the inscribed journal back, or read this file with reader.cjs --file.",
        { generation: journalGeneration });
      }
      return mine;
    });
    const pageSize = db.prepare("PRAGMA page_size").get().page_size;
    // One budget for every generation's journal of this vault's folder (lot IV, 06/12): maxBytes covers the
    // journals of the other generations kept beside this one, so a new generation never gets the room the
    // earlier ones already take. Their size is read from the disk (they are never written here); it is read
    // again before each capture, admission and status, so a generation still capturing elsewhere counts too.
    // Journals in an earlier laboratory format (journal.sqlite, journal-format-<n>.sqlite: never released,
    // outside the generation contract) are not counted: they stay as they are, beside a new journal.
    const OTHER_JOURNAL = name => name !== ownName && /^journal-generation-\d+\.sqlite$/.test(name);
    function otherJournalsBytes() {
      let total = 0;
      for (const name of fs.readdirSync(directory)) {
        if (!OTHER_JOURNAL(name)) continue;
        try { const stat = fs.lstatSync(path.join(directory, name)); if (stat.isFile()) total += stat.size; } catch { /* gone meanwhile */ }
      }
      return total;
    }
    let otherBytes = otherJournalsBytes();
    const budgetPages = () => Math.max(0, Math.floor(maxBytes / pageSize) - Math.ceil(otherBytes / pageSize));
    let maxPages = budgetPages();
    const limit = db.prepare("PRAGMA max_page_count = " + maxPages).get().max_page_count;
    function refreshBudget() {
      otherBytes = otherJournalsBytes();
      const pages = budgetPages();
      if (pages === maxPages) return;
      maxPages = pages;
      db.prepare("PRAGMA max_page_count = " + maxPages).get();
    }
    // A case-insensitive vault keeps one spelling per note name, from the journal's creation.
    const namesKept = foldNames && db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'note_names'").get();
    const findName = namesKept && db.prepare("SELECT path FROM note_names WHERE key = ?");
    const rememberName = namesKept && db.prepare("INSERT OR IGNORE INTO note_names VALUES (?, ?)");
    function journalPath(input, register = false) {
      const original = notePath(input);
      if (!findName) return original;
      const key = noteKey(original);
      const known = findName.get(key);
      if (known) return known.path;
      if (register) rememberName.run(key, original);
      return original;
    }
    const clock = retentionClock(db, now, monotonicNow);
    // Saturation marker: columns of the one retention_clock row, always updated in place.
    const marker = db.prepare(`SELECT refusedMs, refusedPages, fullMs, unrecorded, unrecordedNotified, unrecordedNotifiedAt,
      unrecordedHandled, unrecordedResolvedMs, unrecordedResolution, unrecordedRefusal, unrecordedIntegrity
      FROM retention_clock WHERE slot = 1`);
    // Saturation is read from facts that end only with their cause, never from a mark that an
    // unrelated success clears. Three facts stay distinct:
    // - a refused capture: refusedMs, and refusedPages = the pages that capture needs. It stays a
    //   cause while the journal (pages in use against maxBytes) or the disk has no room for that
    //   many pages, whatever is captured, handled or restarted meanwhile;
    // - a stopped check: fullMs, set when the limit or the disk stopped a disappearance check from
    //   being recorded. It stays a cause while checks are queued, until a check pass records every
    //   check it tries; a capture does not clear it;
    // - an alert the journal could not record in full (unrecorded), open until a person handles it.
    // Refusals and alerts in their tables stay open until handled, as before.
    const markRefused = db.prepare(`UPDATE retention_clock SET refusedMs = ?1,
      refusedPages = MAX(?2, CASE WHEN refusedPages IS NULL THEN 0 ELSE refusedPages END) WHERE slot = 1`);
    const clearRefused = db.prepare("UPDATE retention_clock SET refusedMs = NULL, refusedPages = NULL WHERE slot = 1 AND refusedMs IS NOT NULL");
    const markFull = db.prepare("UPDATE retention_clock SET fullMs = ? WHERE slot = 1");
    const clearFull = db.prepare("UPDATE retention_clock SET fullMs = NULL WHERE slot = 1 AND fullMs IS NOT NULL");
    // A queued check that the last pass did not leave waiting for a plan.
    const anyCheck = db.prepare(`SELECT 1 AS queued FROM disappearance_checks
      WHERE seq NOT IN (SELECT value FROM json_each(?)) LIMIT 1`);
    const pagesInUse = () => db.prepare("PRAGMA page_count").get().page_count - db.prepare("PRAGMA freelist_count").get().freelist_count;
    // A generation whose budget the earlier journals already take cannot become writable: the full journal
    // stays identifiable as such, and no new room is made for it (the reserve is not raised).
    if (otherBytes > 0 && pagesInUse() >= maxPages) {
      throw capacityError("The journals already kept in this folder take the whole maxBytes budget (" + maxBytes +
        " bytes, " + otherBytes + " taken by earlier journals); a new generation gets no room they already take");
    }
    // Pages a capture of this size needs: its blob (overflow pages) and the rows and index pages it
    // can split. An over-estimate only keeps the journal saturated a little longer.
    const pagesFor = size => Math.ceil(((size ?? 0) + 256) / (pageSize - 4)) + REFUSAL_RESERVE_PAGES;
    // Free disk space for the journal file, or null when the system cannot tell.
    function diskRoom() {
      try {
        const { bavail, bsize } = fs.statfsSync(directory);
        return Number(bavail) * Number(bsize);
      } catch { return null; }
    }
    // Why `pages` more pages cannot be written now: 'limit' (maxBytes), 'disk', or null (room).
    // The disk needs about twice the pages: the file grows and its rollback journal copies pages.
    function shortOf(pages) {
      if (pagesInUse() + pages > maxPages) return "limit";
      const room = diskRoom();
      return room !== null && room < 2 * pages * pageSize ? "disk" : null;
    }
    // At most this many UTF-8 bytes per counted report, so the one row keeps fitting its page.
    const COUNTED_REPORT_BYTES = 1024;
    function countedReport(report) {
      let text = JSON.stringify(report);
      for (let keep = report.path.length; Buffer.byteLength(text) > COUNTED_REPORT_BYTES && keep > 0;) {
        keep = Math.floor(keep / 2);
        text = JSON.stringify({ ...report, path: report.path.slice(0, keep) });
      }
      return Buffer.byteLength(text) > COUNTED_REPORT_BYTES ? "{}" : text;
    }
    // Each report keeps n, the count it was given, so a later handling covers it and no more.
    const countUnrecorded = db.prepare(`UPDATE retention_clock SET unrecorded = unrecorded + 1,
      unrecordedRefusal = CASE WHEN ?1 = 'refusal' THEN json_set(?2, '$.n', unrecorded + 1) ELSE unrecordedRefusal END,
      unrecordedIntegrity = CASE WHEN ?1 = 'integrity' THEN json_set(?2, '$.n', unrecorded + 1) ELSE unrecordedIntegrity END
      WHERE slot = 1`);
    const acknowledgeUnrecorded = db.prepare(`UPDATE retention_clock SET unrecordedNotified = unrecorded,
      unrecordedNotifiedAt = ? WHERE slot = 1 AND unrecordedNotified < unrecorded`);
    const resolveUnrecorded = db.prepare(`UPDATE retention_clock SET unrecordedHandled = unrecorded,
      unrecordedResolvedMs = ?1, unrecordedResolution = ?2 WHERE slot = 1 AND unrecordedHandled < unrecorded`);
    // The limit (or the disk) stopped the journal from recording a disappearance check: recorded in
    // place (fullMs), so a restart keeps it, and in memory too, in case even that fails. Only a check
    // pass that records every check it tries ends it (checkSteps). Kept with the cause seen then.
    let checksStopped = null;
    // The pages a refused capture needs, kept in memory too, in case the marker cannot be written;
    // and an error the limit and the disk do not explain (see append).
    let refusedPages = null;
    // That error outlives a restart: its size is kept in a one-row table, created when the journal
    // opens and later updated in place, so recording it needs no new page. A journal whose storage
    // refuses even that keeps it in memory only, as before.
    try {
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS refused_error (slot INTEGER PRIMARY KEY CHECK (slot = 1),
          bytes INTEGER, generation INTEGER NOT NULL DEFAULT 0);
          INSERT OR IGNORE INTO refused_error (slot, bytes) VALUES (1, NULL)`);
        if (!db.prepare("PRAGMA table_info(refused_error)").all().some(column => column.name === "generation")) {
          db.exec("ALTER TABLE refused_error ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
        }
      });
    } catch (error) {
      if (error.errcode !== 13) throw error;
    }
    const errorVersioned = db.prepare("PRAGMA table_info(refused_error)").all().some(column => column.name === "generation");
    const errorRow = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'refused_error'").get() && {
      read: db.prepare(`SELECT bytes, ${errorVersioned ? "generation" : "NULL AS generation"} FROM refused_error WHERE slot = 1`),
      keep: db.prepare(`UPDATE refused_error SET bytes = MAX(?, coalesce(bytes, 0))
        ${errorVersioned ? ", generation = generation + 1" : ""} WHERE slot = 1`),
      // If a full legacy journal cannot add the generation, its cause remains visible; no blind
      // clear is available until the migration can complete on a later open.
      forget: errorVersioned && db.prepare(`UPDATE refused_error SET bytes = NULL WHERE slot = 1
        AND bytes IS NOT NULL AND bytes <= ? AND generation = ?`),
    };
    // Règles du 05/12. A capture or a preparation the storage refused for an error neither the limit
    // nor the disk explains keeps the identity of what was refused: for a capture its path, the SHA-256
    // and size of the refused bytes and its time; for a preparation its plan, path, SHA-256 and size.
    // Three things stay apart in refusal_causes:
    // - the active cause: a row with liftedMs NULL. It saturates the journal for every connection;
    // - the proof that ended it (liftedBy, proof, proofSeq): only
    //     'exact-version'  the refused version itself (same path, same SHA-256) recorded later, by a
    //                      capture or by the controlled recovery (recoverRefusals);
    //     'plan-bytes'     the exact bytes of the refused plan (same plan, same SHA-256), kept by the
    //                      controlled recovery, with no receipt: the plan ends not admitted;
    //     'unattested'     a person's explicit decision (resolveRefusalCause) on a cause the recovery
    //                      could not attest (the note changed, or the server no longer has the bytes);
    //   never a capture or a preparation of another path, digest or plan, whatever its size, nor a
    //   deletion, a rename, a deduplication or a replay;
    // - the incident's history: every row stays, lifted or not, with its count and the recovery's
    //   attestation. Nothing purges it.
    // Handling a refusal alert never lifts a cause, and lifting a cause never closes an alert.
    // The table is created when the journal opens; a storage that refuses even that, or the row,
    // keeps the cause in this connection's memory only (pendingCauses), as before: it saturates
    // this connection, not the others, and does not outlive a restart.
    const CAUSES_TABLE = `CREATE TABLE IF NOT EXISTS refusal_causes (id INTEGER PRIMARY KEY, kind TEXT NOT NULL,
      path TEXT, sha256 TEXT, size INTEGER NOT NULL DEFAULT 0, planId TEXT, refusedMs INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 1, attestation TEXT, attestedMs INTEGER, currentSha256 TEXT,
      liftedMs INTEGER, liftedBy TEXT, proof TEXT, proofSeq INTEGER, resolution TEXT, attestedCount INTEGER)`;
    try {
      transaction(db, () => db.exec(CAUSES_TABLE));
    } catch (error) {
      if (error.errcode !== 13) throw error;
    }
    // Columns added on 05/12, by addition: why the recovery could not attest a cause (reason), and the
    // refused_error generation a person's lift of an earlier build's size covers (generation).
    try {
      transaction(db, () => {
        db.exec(CAUSES_TABLE);
        const have = new Set(db.prepare("PRAGMA table_info(refusal_causes)").all().map(column => column.name));
        if (!have.has("reason")) db.exec("ALTER TABLE refusal_causes ADD COLUMN reason TEXT");
        if (!have.has("generation")) db.exec("ALTER TABLE refusal_causes ADD COLUMN generation INTEGER");
        // X8 (lot IV, 06/12): the refusal count the recovery examined, so an attestation's generation is read
        // on the refusal counter, never on the wall clock.
        if (!have.has("attestedCount")) db.exec("ALTER TABLE refusal_causes ADD COLUMN attestedCount INTEGER");
      });
    } catch (error) {
      if (error.errcode !== 13) throw error;
    }
    const causeColumns = () => new Set(db.prepare("PRAGMA table_info(refusal_causes)").all().map(column => column.name));
    // The boundary (see SCHEMA): the triggers of the tables present, then the schema version, at once.
    // A plan table created later gets its trigger with it (PREPARED_TABLE). A storage that refuses the
    // migration leaves the file in format 4 for this session; the next open retries.
    const present = name => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(name));
    const isTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
    const boundaryInstalled = () => (isTable("prepared_versions") ? present("schema5_new_plan") : present("prepared_versions")) &&
      (!isTable("refused_error") || present("schema5_earlier_size"));
    if (version === FORMAT || !boundaryInstalled() || db.prepare("PRAGMA user_version").get().user_version !== SCHEMA) {
      try {
        transaction(db, () => {
          if (isTable("prepared_versions")) {
            db.exec(`CREATE TRIGGER IF NOT EXISTS schema5_new_plan BEFORE INSERT ON prepared_versions
              BEGIN SELECT ${WRITER_FUNCTION}(); END`);
          } else db.exec(PLAN_PLACEHOLDER);
          if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'refused_error'").get()) {
            db.exec(`CREATE TRIGGER IF NOT EXISTS schema5_earlier_size BEFORE UPDATE OF bytes ON refused_error
              WHEN NEW.bytes IS NULL AND OLD.bytes IS NOT NULL BEGIN SELECT RAISE(IGNORE); END`);
          }
          db.exec("PRAGMA user_version = " + SCHEMA);
        });
      } catch (error) {
        if (error.errcode !== 13) throw error;
      }
    }
    const hasCauses = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'refusal_causes'").get());
    // Causes of this connection not persisted yet.
    let pendingCauses = [];
    // Plans whose confirmation or abandonment the storage refused for an error neither the limit nor
    // the disk explains, not yet persisted (refused_settlements). Such a cause has no size: it lasts
    // until that same plan is settled (confirmation or abandonment recorded), never by a capture.
    const refusedSettlements = new Set();
    function keepCause(cause) {
      db.exec(CAUSES_TABLE);
      const same = db.prepare(`SELECT id FROM refusal_causes WHERE liftedMs IS NULL AND kind = ? AND path IS ?
        AND sha256 IS ? AND planId IS ?`).get(cause.kind, cause.path, cause.sha256, cause.planId);
      if (same) {
        // CR2: an attestation belongs to the refusal the recovery examined. A new refusal of the same
        // identity is a new generation: the recovery must try it before a person may decide on it.
        db.prepare(`UPDATE refusal_causes SET count = count + 1, refusedMs = MAX(refusedMs, ?), size = MAX(size, ?),
          attestation = NULL, attestedMs = NULL, currentSha256 = NULL
          ${causeColumns().has("reason") ? ", reason = NULL" : ""} WHERE id = ?`)
          .run(cause.refusedMs, cause.size, same.id);
      } else {
        db.prepare("INSERT INTO refusal_causes (kind, path, sha256, size, planId, refusedMs) VALUES (?, ?, ?, ?, ?, ?)")
          .run(cause.kind, cause.path, cause.sha256, cause.size, cause.planId, cause.refusedMs);
      }
    }
    // A refusal is marked with its pages, and with the identity of what was refused while that cause lasts.
    function markCause(ms, need) {
      markRefused.run(ms, need);
      for (const cause of pendingCauses) keepCause(cause);
      if (refusedSettlements.size) {
        db.exec("CREATE TABLE IF NOT EXISTS refused_settlements (planId TEXT PRIMARY KEY)");
        const keepPlan = db.prepare("INSERT OR IGNORE INTO refused_settlements (planId) VALUES (?)");
        for (const planId of refusedSettlements) keepPlan.run(planId);
      }
    }
    function persistCause(ms, need) {
      transaction(db, () => markCause(ms, need));
      pendingCauses = [];
      refusedSettlements.clear();
    }
    // An 'error' cause is active: a row not lifted, one kept in memory, or the size an earlier build
    // persisted in refused_error (no identity: the recovery cannot attest it, see resolveRefusalCause).
    // A person's lift of that size is recorded in refusal_causes (kind 'legacy', with the generation
    // it covers), never by clearing refused_error: an earlier build that keeps a new size raises the
    // generation, which makes the cause active again.
    function legacyError() {
      const row = errorRow ? errorRow.read.get() : null;
      if (row?.bytes == null) return null;
      if (hasCauses() && causeColumns().has("generation") && db.prepare(`SELECT 1 FROM refusal_causes WHERE kind = 'legacy'
        AND liftedMs IS NOT NULL AND generation IS ? AND size >= ? LIMIT 1`).get(row.generation, row.bytes)) return null;
      return row.bytes;
    }
    function activeError() {
      if (pendingCauses.length) return true;
      if (hasCauses() && db.prepare("SELECT 1 FROM refusal_causes WHERE liftedMs IS NULL LIMIT 1").get()) return true;
      return legacyError() !== null;
    }
    const noteCheckStopped = error => {
      if (error?.errcode !== 13 && error?.code !== "JOURNAL_CAPACITY") return false;
      checksStopped = shortOf(1) ?? "error";
      try { markFull.run(now()); } catch { /* the in-memory fact still saturates this session */ }
      return true;
    };
    // A clock sample the storage refused: the retention clock is not current. Only a later
    // committed clock sample ends it (every write samples the clock). Never written: it cannot be.
    let clockStopped = null;
    // The clock sample is the only write when the journal opens, prunes, lists closed alerts or
    // closes. A full disk refuses it: the journal stays open to read and reports itself saturated.
    function sampleClock() {
      try {
        transaction(db, () => {
          clock.observe();
          settleRefusal();
        });
        clockStopped = null;
      } catch (error) {
        if (error.errcode !== 13) throw error;
        clockStopped = shortOf(1) ?? "error";
      }
    }
    // CR4 (parity with the MCP reader, invariant 6), corrected by X9 and X5 (lot IV, 06/12): the age the
    // store uses to list publications to verify comes from the sample the writer already wrote (captures,
    // settlements and the extension's clock samples write it), read without any write transaction, with
    // the reader's rule (clock.written). Both list the same notices whatever the order, and a listing never
    // waits on another connection's write lock.
    // Retention facts, kept apart from how losses are judged (alerts). Nothing is released today;
    // these facts are what a future, separately qualified release rule would read:
    // - The last version of a note is pinned in retention_active (detached = 0), whatever wrote it.
    // - Note identity is the path until a deletion. No capture attests that a person made a
    //   deletion, even one made in Obsidian, so every deletion is unconfirmed: its pins become
    //   detached from the path (detached = that deletion's seq). A later note at the same path
    //   starts a new identity and cannot release them. Only confirmDeletion releases them. A
    //   recognized move carries the pins to the new path; a move matched to a deletion carries
    //   the pins that deletion detached. An alert resolution never releases anything.
    // - A newer version at the same path replaces the versions pinned there: each records the
    //   write that replaced it (replacedBySeq), once. A replaced version could age toward the
    //   ordinary 30 verified days only with a stored proof attached to it (retentionProof):
    //     'editor-base'        the replacing save stored an attested editor base (editorBaseSha256)
    //                          equal to this version's sha256;
    //     'person-restore'     the replacing write is a File Recovery restore a person chose, over
    //                          exactly this version (its previousSha256);
    //     'preserved'          the version that replaced it holds each of its lines whole and in
    //                          order (linesKept), and the judge found no loss (preservationSteps).
    //                          It shows lines kept, not meaning kept: an added line can reverse
    //                          the sense. It never authorizes a release on its own. It is not
    //                          computed while no release rule is qualified (see checkSteps);
    //     'deletion-confirmed' a person confirmed the deletion that detached it.
    //   Nothing else is a proof: not the origin of either write (editor, plugin, link update,
    //   rename, Sync), an attestation alone, an identical content elsewhere, a check that found no
    //   alert, an ignored alert or an unconfirmed deletion. Without a proof, or with 'none' (judged,
    //   not preserved), the version stays with no time limit.
    // - Whatever its proof, a version stays while an alert cites it or its replacing write, while a
    //   check of its replacing write is pending, or while its note is unverified.
    // The one function that could release saved data, releaseVersions, refuses (see prune below).
    // Live writes record these facts (trackSave), and the judge's verdict depends only on bytes.
    // A deletion is never a version a later note at its path replaces: it stays an unconfirmed
    // deletion until a person confirms it.
    function retentionStatements(table) {
      return {
        pin: db.prepare(`INSERT INTO ${table}(path, seq) VALUES (?, ?)`),
        movePins: db.prepare(`UPDATE ${table} SET path = ? WHERE path = ? AND detached = 0`),
        markReplaced: db.prepare(`UPDATE entries SET replacedMs = COALESCE(replacedMs, ?1),
            replacedRetentionMs = COALESCE(replacedRetentionMs, ?2), replacedBySeq = ?4,
            retentionProof = CASE WHEN sha256 = ?5 THEN 'editor-base' WHEN sha256 = ?6 THEN 'person-restore' END
          WHERE replacedBySeq IS NULL AND seq < ?4 AND event <> 'delete'
            AND (seq IN (SELECT seq FROM ${table} WHERE path = ?3 AND detached = 0)
              OR (path = ?3 AND NOT EXISTS (SELECT 1 FROM ${table} a WHERE a.seq = entries.seq)))`),
        markDeletion: db.prepare(`UPDATE entries SET replacedMs = COALESCE(replacedMs, ?1),
            replacedRetentionMs = COALESCE(replacedRetentionMs, ?2), replacedBySeq = ?4
          WHERE seq = ?3 AND replacedBySeq IS NULL`),
        unpin: db.prepare(`DELETE FROM ${table} WHERE path = ? AND detached = 0`),
        detachSave: db.prepare(`UPDATE ${table} SET detached = ? WHERE path = ? AND detached = 0`),
        reattachSave: db.prepare(`UPDATE ${table} SET path = ?, detached = 0 WHERE path = ? AND detached = ?`),
      };
    }
    const live = retentionStatements("retention_active");
    const priorAtPath = db.prepare("SELECT seq, event FROM entries WHERE path = ? AND seq < ? ORDER BY seq DESC LIMIT 1");
    function trackSave(entry, ageMs, s = live) {
      const { seq, path: name, fromPath, origin, event, sha256, capturedMs, contentSource } = entry;
      if (fromPath) {
        if (origin === "editor-save" || isAttributedMove(entry) || RELOCATED.has(contentSource)) {
          s.movePins.run(name, fromPath);
          const deletion = RELOCATED.has(contentSource) && priorAtPath.get(fromPath, seq);
          if (deletion?.event === "delete") {
            s.reattachSave.run(name, fromPath, deletion.seq);
            s.markDeletion.run(capturedMs, ageMs, deletion.seq, seq);
          }
        } else {
          s.detachSave.run(seq, fromPath);
        }
        if (sha256) s.pin.run(name, seq);
      } else if (event === "delete") {
        s.detachSave.run(seq, name);
      } else if (sha256) {
        s.markReplaced.run(capturedMs, ageMs, name, seq, entry.editorBaseSha256 ?? null,
          entry.knowingProof === "person-restore" ? entry.previousSha256 ?? null : null);
        s.unpin.run(name);
        s.pin.run(name, seq);
      }
    }
    sampleClock();
    // Earlier journal and device files found beside this one. Each stays a notice until a person
    // handles it; handling it closes the notice (kept as history) and never touches the file.
    const earlierNotices = (() => {
      const found = [];
      for (const [folder, pattern, current] of [[root, EARLIER_DEVICE, DEVICE_NAME], [directory, EARLIER_JOURNAL, ownName]]) {
        for (const name of fs.readdirSync(folder)) {
          if (name === current || !pattern.test(name)) continue;
          const stat = fs.lstatSync(path.join(folder, name));
          if (stat.isFile()) found.push({ file: path.join(folder, name), size: stat.size });
        }
      }
      // Its table exists only in a journal that found such a file, so an ordinary journal keeps its size.
      const hasTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'earlier_journals'").get());
      if (found.length) {
        try {
          transaction(db, () => {
            db.exec(`CREATE TABLE IF NOT EXISTS earlier_journals (id INTEGER PRIMARY KEY, file TEXT NOT NULL UNIQUE,
              size INTEGER NOT NULL, foundMs INTEGER NOT NULL, notifiedAt TEXT, resolvedMs INTEGER, resolution TEXT)`);
            const remember = db.prepare("INSERT OR IGNORE INTO earlier_journals (file, size, foundMs) VALUES (?, ?, ?)");
            for (const { file, size } of found) remember.run(file, size, now());
          });
        } catch { /* a full journal still names them below, from the folder */ }
      }
      const rows = where => hasTable() ? db.prepare(`SELECT id, file, size, foundMs, notifiedAt, resolvedMs, resolution
        FROM earlier_journals WHERE ${where} ORDER BY id`).all() : [];
      const notice = row => {
        const name = path.basename(row.file);
        const isDevice = EARLIER_DEVICE.test(name);
        return { kind: "verification-impossible", reasonCode: "earlier-journal",
          reason: isDevice
            ? "An earlier device file is kept unchanged at " + row.file + " (" + row.size + " bytes). It holds no saved version."
            : "An earlier save journal is kept unchanged at " + row.file + " (" + row.size + " bytes). It records no new" +
              " version; new saves go to " + DB_NAME + ". Its saved versions stay readable: node reader.cjs list \"" +
              path.dirname(row.file) + "\" --file " + name,
          seq: 0, triggerSeq: EARLIER_ALERT - row.id, path: name, origin: "external", event: "modify",
          savedAt: new Date(row.foundMs).toISOString(), sha256: null, notifiedAt: row.notifiedAt ?? null };
      };
      const known = new Set(rows("1").map(row => row.file));
      const unrecorded = found.filter(({ file }) => !known.has(file))
        .map((row, index) => notice({ ...row, id: 1_000_000 + index, foundMs: now(), notifiedAt: null }));
      return {
        open: () => [...rows("resolvedMs IS NULL").map(notice), ...unrecorded],
        closed: () => rows("resolvedMs IS NOT NULL").map(row => ({ ...notice(row),
          resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution })),
        acknowledge: (at, triggerSeq) => hasTable() && db.prepare("UPDATE earlier_journals SET notifiedAt = ? WHERE id = ? AND notifiedAt IS NULL")
          .run(at, EARLIER_ALERT - triggerSeq),
        resolve: (at, reason, triggerSeq) => hasTable() && db.prepare(`UPDATE earlier_journals SET resolvedMs = ?, resolution = ?
          WHERE id = ? AND resolvedMs IS NULL`).run(at, reason, EARLIER_ALERT - triggerSeq),
      };
    })();
    const unreadable = db.prepare("SELECT path FROM retention_unreadable");
    const rememberUnreadable = db.prepare("INSERT OR IGNORE INTO retention_unreadable VALUES (?)");
    const forgetUnreadable = db.prepare("DELETE FROM retention_unreadable WHERE path = ?");
    const head = db.prepare("SELECT sha256 FROM heads WHERE path = ?");
    const setHead = db.prepare("INSERT INTO heads VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256");
    const clearHead = db.prepare("DELETE FROM heads WHERE path = ?");
    const storedBlob = db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?");
    // Some supported Node SQLite builds bind a zero-length byte view as
    // NULL. A missing capture never reaches these statements (no digest).
    const insertBlob = db.prepare("INSERT OR IGNORE INTO blobs VALUES (?, coalesce(?, X''))");
    const updateBlob = db.prepare("UPDATE blobs SET bytes = coalesce(?, X'') WHERE sha256 = ?");
    // Bytes this connection wrote in blobs since the start of the current capture's transaction (an
    // entry that reuses stored bytes, a deletion or a rename without bytes writes none). Only these
    // show that the storage takes that much (accepted).
    let blobBytesWritten = 0;
    const writeBlob = { run: (hash, bytes) => {
      const result = insertBlob.run(hash, bytes);
      if (result.changes) blobBytesWritten += bytes?.byteLength ?? 0;
      return result;
    } };
    const repairBlob = { run: (bytes, hash) => {
      const result = updateBlob.run(bytes, hash);
      if (result.changes) blobBytesWritten += bytes?.byteLength ?? 0;
      return result;
    } };
    const addEntry = db.prepare(`INSERT INTO entries
      (seq, deviceId, vaultId, path, fromPath, savedAt, capturedMs, sha256, size, previousSha256,
        origin, event, actorId, captureId, contentSource, localWrite, unattestedEditor, editorBaseSha256, knowingProof)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const captured = db.prepare(`SELECT deviceId, actorId, vaultId, seq, path, savedAt, sha256, size,
      previousSha256, origin, event, fromPath, contentSource, localWrite FROM entries WHERE captureId = ?`);
    const latestAtPath = db.prepare(`SELECT seq, event, sha256, actorId, origin, localWrite, previousSha256, capturedMs, captureId, contentSource
      FROM entries WHERE path = ? ORDER BY seq DESC LIMIT 1`);
    // N6: equal content proves nothing about where a note went. It is shown on an open loss, never used to close,
    // hold back or turn a deletion into a move (owner decision of 11/12).
    const sameHeads = db.prepare(SAME_CONTENT_QUERY);
    const queueCheck = db.prepare("INSERT INTO disappearance_checks (seq, orderOnly, contentOnly) VALUES (?, ?, ?)");
    const queuePreimage = db.prepare("INSERT INTO overwritten_preimages VALUES (?, ?)");
    const readPreimage = db.prepare("SELECT sha256 FROM entries WHERE seq = ?");
    const lineageEntry = db.prepare(`SELECT deviceId, actorId, vaultId, seq, path, fromPath, savedAt, event, origin,
      sha256, previousSha256, localWrite, contentSource FROM entries
      WHERE path = ? AND seq <= ? ORDER BY seq DESC LIMIT 1`);
    const lineageMoveAway = db.prepare("SELECT seq FROM entries WHERE fromPath = ? AND seq <= ? ORDER BY seq DESC LIMIT 1");
    const possibleExternalHistory = db.prepare(`SELECT 1 FROM entries WHERE path = ? AND seq <= ?
      AND (event = 'rename' OR (origin = 'external' AND localWrite = 0 AND event <> 'delete'
        AND contentSource IS NOT 'observed-before-first-write')) LIMIT 1`);
    const holdDeletion = db.prepare("INSERT INTO live_deletions VALUES (?, ?)");
    const releaseDeletion = db.prepare("DELETE FROM live_deletions WHERE seq = ?");
    const pendingDeletions = db.prepare(`SELECT e.seq, e.path, e.sha256, e.size, e.capturedMs, d.readyMs
      FROM live_deletions d JOIN entries e ON e.seq = d.seq WHERE d.readyMs <= ? ORDER BY d.readyMs, e.seq`);
    const nextDeletion = db.prepare("SELECT MIN(readyMs) AS readyMs FROM live_deletions");
    const latestMoveAway = db.prepare(`SELECT seq FROM entries WHERE fromPath = ?
      AND contentSource = 'matched-relocation' ORDER BY seq DESC LIMIT 1`);
    const checks = db.prepare(`SELECT e.seq, e.path, e.fromPath, e.capturedMs, e.sha256, e.origin, e.localWrite,
      p.preimageSeq, c.orderOnly, c.contentOnly
      FROM disappearance_checks c JOIN entries e ON e.seq = c.seq
      LEFT JOIN overwritten_preimages p ON p.seq = c.seq LEFT JOIN live_deletions d ON d.seq = c.seq
      WHERE d.seq IS NULL ORDER BY c.seq`);
    const finishCheck = db.prepare("DELETE FROM disappearance_checks WHERE seq = ?");
    // A version a server published under a sealed plan (admission exacte below) is watched like a
    // save once the server confirmed it (publishedSeq). Only the plan marks it, never the origin of
    // the write, and the alert names the agent (publication). Identical bytes alone are never a
    // publication: a check they could change waits for the plan to be settled (unsettledPlans).
    const publicationMatch = "(p.publishedSeq = e.seq)";
    const publicationPlan = `(SELECT p.planId FROM prepared_versions p WHERE ${publicationMatch}
      ORDER BY p.planId LIMIT 1)`;
    // The plans an unsettled observation at this path, up to this entry, may belong to: the first
    // entry after the preparation holds the plan's bytes, is linked to no plan, and the plan is
    // neither confirmed nor abandoned. untilMs ends its wait: PUBLICATION_WAIT_MS after the
    // preparation, never later than that after the journal observed the bytes (preparedMs comes
    // from the server's clock). Past untilMs a check runs without the plan, and is held for it
    // (held_checks): a confirmation that comes later still has it judged with the plan.
    // ageMs: the journal's clock when the plan was prepared. A plan that has it waits
    // PUBLICATION_WAIT_MS of that clock instead (waitLeft): neither the server's clock nor a wall
    // clock that steps back moves it, and the bytes are observed after the preparation.
    let unsettledAt;
    const unsettledPlans = (name, seq) => {
      refreshPreparedShape();
      return hasPrepared.get() ? (unsettledAt ??= db.prepare(`SELECT p.planId,
      MIN(p.preparedMs, e.capturedMs) + ${PUBLICATION_WAIT_MS} AS untilMs, ${agedOf("p.")} AS ageMs FROM prepared_versions p
      JOIN entries e ON e.seq = (SELECT MIN(f.seq) FROM entries f WHERE f.path = p.path AND f.seq > p.afterSeq)
      WHERE p.path = ?1 AND p.publishedSeq IS NULL AND ${abandonedOf("p.")} IS NULL
        AND e.seq <= ?2 AND e.sha256 = p.sha256 AND e.event IN ('create', 'modify')
        AND NOT EXISTS (SELECT 1 FROM prepared_versions q WHERE q.publishedSeq = e.seq)
      ORDER BY untilMs DESC, p.planId`)).all(name, seq) : [];
    };
    // Time left in a plan's wait, in milliseconds (zero or less: the wait is over).
    const waitLeft = (plan, age) => plan.ageMs != null && age != null ? plan.ageMs + PUBLICATION_WAIT_MS - age
      : plan.untilMs - now();
    // A settlement sets publishedSeq or abandonedMs once, from NULL, and no plan is ever deleted: this
    // count grows with every settlement, whichever connection makes it. A verdict is recorded only if
    // it is unchanged since the verdict started (checkSteps), so no verdict outlives the state of the
    // plans it read.
    let settledAt;
    // A check depends only on plans prepared before its immutable trigger sequence, on the
    // paths it actually reads. New plans (on this path or elsewhere) cannot change that past.
    // This finite set can settle only once per plan, so retries cannot grow with future traffic.
    const settlements = (name, seq) => {
      refreshPreparedShape();
      return hasPrepared.get() ? (settledAt ??= db.prepare(`SELECT count(publishedSeq) +
        count(${abandonedOf("")}) AS n FROM prepared_versions WHERE path = ? AND afterSeq < ?`)).get(name, seq).n : 0;
    };
    const hasHeld = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'held_checks'");
    // Inside a transaction: remember a check that ran without these unsettled plans, past their wait.
    function holdCheck(trigger, planIds) {
      db.exec(`CREATE TABLE IF NOT EXISTS held_checks (seq INTEGER NOT NULL REFERENCES entries(seq) ON DELETE CASCADE,
        planId TEXT NOT NULL, orderOnly INTEGER NOT NULL, contentOnly INTEGER NOT NULL, PRIMARY KEY (planId, seq))`);
      const hold = db.prepare("INSERT OR IGNORE INTO held_checks VALUES (?, ?, ?, ?)");
      for (const planId of planIds) hold.run(trigger.seq, planId, trigger.orderOnly, trigger.contentOnly);
    }
    // prepared_versions exists only once a plan was prepared: until then, no entry is a publication.
    // A relocation matched by content, which journals written before N6 may hold, is read as an editor's rename.
    const historyOf = published => db.prepare(`SELECT seq, deviceId, actorId, vaultId, path, fromPath, savedAt, event,
      CASE WHEN contentSource = 'matched-relocation' THEN 'editor-save' ELSE origin END AS origin,
      sha256, previousSha256, localWrite, ${published ? publicationPlan : "NULL"} AS publication FROM entries e
      WHERE (origin = 'editor-save' OR localWrite = 1 OR contentSource = 'matched-relocation'
          ${published ? `OR ${publicationPlan} IS NOT NULL` : ""})
        AND unattestedEditor = 0 AND seq < ? AND (path = ? OR fromPath = ?)`);
    const unpublishedHistory = historyOf(false);
    let publishedHistory;
    let publishedPaths;
    let governedWrite;
    const localHistory = () => hasPrepared.get() ? (publishedHistory ??= historyOf(true)) : unpublishedHistory;
    const watched = db.prepare(`SELECT path, fromPath, event, sha256, previousSha256, localWrite FROM entries
      WHERE (origin = 'editor-save' OR contentSource = 'matched-relocation' OR
        (localWrite = 1 AND event = 'rename' AND sha256 = previousSha256)) ORDER BY seq`);
    const headAt = db.prepare(`SELECT path, event, sha256 FROM entries
      WHERE seq <= ? AND (path = ? OR fromPath = ?) ORDER BY seq DESC LIMIT 1`);
    const record = db.prepare("INSERT OR IGNORE INTO disappearances (seq, triggerSeq, report) VALUES (?, ?, ?)");
    const unannounced = db.prepare("SELECT report FROM disappearances WHERE notifiedAt IS NULL AND resolvedMs IS NULL ORDER BY seq, triggerSeq");
    const opened = db.prepare("SELECT report, notifiedAt FROM disappearances WHERE resolvedMs IS NULL ORDER BY seq, triggerSeq");
    // A closed alert stays visible as history: no expiry rule is qualified, so none disappears.
    const closed = db.prepare(`SELECT report, notifiedAt, resolvedMs, resolution FROM disappearances
      WHERE resolvedMs IS NOT NULL ORDER BY resolvedMs DESC, seq, triggerSeq`);
    const acknowledge = db.prepare(`UPDATE disappearances SET notifiedAt = ?
      WHERE seq = ? AND (? IS NULL OR triggerSeq = ?) AND notifiedAt IS NULL`);
    const resolve = db.prepare(`UPDATE disappearances SET resolvedMs = ?, resolvedRetentionMs = ?, resolution = ?
      WHERE seq = ? AND triggerSeq = ? AND resolvedMs IS NULL`);
    const lostBlob = db.prepare(`SELECT e.sha256 FROM disappearances d JOIN entries e ON e.seq = d.seq
      WHERE d.seq = ? AND (? IS NULL OR d.triggerSeq = ?)
        AND json_extract(d.report, '$.reasonCode') IS NOT 'preimage-unknown' LIMIT 1`);
    // A loss is recovered when its note holds the lost version's exact bytes again. Recovery
    // is evidence, not an acknowledgment: it neither opens nor closes the alert.
    const markRecovered = db.prepare(`UPDATE disappearances
      SET report = json_set(report, '$.recoveredAt', ?1, '$.recoveredSeq', ?2)
      WHERE seq IN (SELECT seq FROM entries WHERE sha256 = ?4) AND triggerSeq < ?2
        AND json_extract(report, '$.kind') IS NULL AND json_extract(report, '$.recoveredSeq') IS NULL
        AND json_extract(report, '$.path') = ?3`);
    const laterCopy = db.prepare(`SELECT seq, savedAt FROM entries
      WHERE path = ? AND seq > ? AND sha256 = ? AND event <> 'delete' ORDER BY seq LIMIT 1`);
    // An alert whose trigger is an unconfirmed deletion offers to confirm it.
    const deletionPins = db.prepare("SELECT 1 FROM retention_active WHERE detached = ? LIMIT 1");
    const withDeletion = report => report.triggerSeq > 0 && deletionPins.get(report.triggerSeq)
      ? { ...report, confirmableDeletion: report.triggerSeq } : report;
    // Nothing saved is ever removed automatically: no entry, blob, alert or capture refusal. Rows
    // are only added; later facts change their metadata (replacement, proof, resolution). A full
    // journal refuses new captures and keeps every version. The one place that could release saved
    // data is releaseVersions, and it refuses while no release rule is qualified. A future rule
    // must name each version by (seq, sha256) and never release on an age, a path, a shared digest
    // or a judge's verdict alone. A 'preserved' proof (each line kept whole and in order) never
    // authorizes a release on its own either: it does not show that the meaning was kept, and an
    // insufficient proof of preservation must never release saved data.
    const RELEASE_REFUSED = "Release rule not qualified (règle de libération non qualifiée): " +
      "saved versions, blobs and alerts are kept";
    function releaseVersions() {
      throw Object.assign(new Error(RELEASE_REFUSED), { code: "RELEASE_NOT_QUALIFIED" });
    }

    function prune() {
      let releaseRefused;
      try {
        releaseVersions();
      } catch (error) {
        if (error.code !== "RELEASE_NOT_QUALIFIED") throw error;
        releaseRefused = error.message;
      }
      if (releaseRefused === undefined) throw new Error("The save journal must not release saved data");
      // The verified retention clock keeps its samples current for a future release rule.
      sampleClock();
      // Returns free pages only (rows this journal itself dropped from its queues and pins).
      if (limit > maxPages) {
        db.exec("PRAGMA incremental_vacuum");
        db.prepare("PRAGMA max_page_count = " + maxPages).get();
      }
      return { purged: 0, releaseRefused };
    }

    // Stored bytes are returned only when their SHA-256 matches the digest that names them. A
    // version that fails the check is never handed back: the error stays, and a lasting alert
    // names the first saved version that cites those bytes, like any other alert (triggerSeq 0,
    // a sequence no write uses). Recording it never replaces the refusal. A full journal keeps it in
    // the refusal reserve, or else counts it in the saturation marker (keepIntegrityAlert).
    const INTEGRITY_TRIGGER = 0;
    const citingEntry = db.prepare(`SELECT deviceId, actorId, vaultId, seq, path, savedAt, event, origin, sha256
      FROM entries WHERE sha256 = ? ORDER BY seq LIMIT 1`);
    // Integrity of stored bytes is checked on its own, not as a side effect of a judge or of a
    // retention verdict. Each digest is checked at least once per session: by any read (restore),
    // by any capture that holds bytes with that digest (storeVerified), and otherwise by the check
    // pass, which reads each stored blob not yet verified in this session (checkSteps). A success
    // writes nothing, so it can never end a saturation or close an alert.
    const verifiedThisSession = new Set();
    const storedDigests = db.prepare("SELECT sha256 FROM blobs ORDER BY rowid");
    function restore(hash) {
      if (!hash) return null;
      const bytes = storedBlob.get(hash)?.bytes;
      try {
        const verified = verifiedBytes(bytes, hash);
        if (verified) verifiedThisSession.add(hash);
        return verified;
      } catch (error) {
        verifiedThisSession.delete(hash);
        try {
          const entry = citingEntry.get(hash);
          if (entry) {
            keepIntegrityAlert(entry.seq, JSON.stringify({ kind: "verification-impossible",
              reasonCode: "blob-integrity", reason: error.message, ...entry,
              checkedAt: new Date(now()).toISOString(), triggerSeq: INTEGRITY_TRIGGER }));
          }
        } catch { /* the refusal below still reaches the caller */ }
        throw error;
      }
    }

    function lineageRow(path, seq, hash) {
      const row = hash && lineageEntry.get(path, seq);
      return row && row.sha256 === hash && row.event !== "delete" &&
        (lineageMoveAway.get(path, seq)?.seq ?? 0) <= row.seq ? row : null;
    }
    // Runs inside the capture that repaired the bytes, so the repair and its alert commit together.
    const noteRepair = db.prepare(`UPDATE disappearances SET report = json_set(report, '$.repairedSeq', ?, '$.repairedAt', ?)
      WHERE seq = ? AND triggerSeq = ?`);
    // Integrity has occurrences, not one lifetime identity per blob. Keep every resolved row.
    // The first occurrence retains the legacy trigger 0. Later occurrences reserve a sequence
    // from the existing durable allocator, shared with captures, so no event can collide with it.
    // Reserving an identity does not append a file event or change a head.
    const latestIntegrity = db.prepare(`SELECT triggerSeq, report, resolvedMs FROM disappearances
      WHERE seq = ? AND json_extract(report, '$.reasonCode') = 'blob-integrity'
      ORDER BY triggerSeq DESC LIMIT 1`);
    function recordIntegrity(seq, text) {
      const prior = latestIntegrity.get(seq);
      if (prior && prior.resolvedMs === null) return { triggerSeq: prior.triggerSeq, added: false };
      const triggerSeq = prior ? nextSequence.get().seq : INTEGRITY_TRIGGER;
      const report = { ...JSON.parse(text), triggerSeq };
      if (prior) {
        report.integrityOccurrence = (JSON.parse(prior.report).integrityOccurrence ?? 1) + 1;
        report.previousIntegrityTriggerSeq = prior.triggerSeq;
      }
      record.run(seq, triggerSeq, JSON.stringify(report));
      return { triggerSeq, added: true };
    }
    function recordRepair(hash, repairedSeq, repairedAt) {
      const entry = citingEntry.get(hash);
      const { triggerSeq, added } = recordIntegrity(entry.seq, JSON.stringify({ kind: "verification-impossible",
        reasonCode: "blob-integrity", reason: "Stored bytes failed their SHA-256 check; they were repaired from an" +
          " identical new capture", ...entry, repairedSeq, repairedAt,
        checkedAt: new Date(now()).toISOString(), triggerSeq: INTEGRITY_TRIGGER }));
      if (!added) noteRepair.run(repairedSeq, repairedAt, entry.seq, triggerSeq);
    }
    // Inside a capture's transaction, for bytes just hashed to digest: whatever the capture then
    // does (a new entry, a deduplicated capture, a replayed receipt), the bytes stored under digest
    // are these. Bytes that differ are replaced by these, and the caller records the repair
    // (recordRepair) in the same transaction. If that cannot be written (journal full), the capture
    // is refused: never a receipt, nor a deduplicated null, for bytes the journal cannot give back.
    function storeVerified(digest, bytes) {
      let repaired = false;
      if (!writeBlob.run(digest, bytes).changes) {
        const stored = storedBlob.get(digest)?.bytes;
        if (!stored || !Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength).equals(bytes)) {
          repairBlob.run(bytes, digest);
          repaired = true;
        }
      }
      // A repair counts as verified only once committed: the next check pass reads it again.
      if (!repaired) verifiedThisSession.add(digest);
      else verifiedThisSession.delete(digest);
      return repaired;
    }

    // Inside a transaction: the copy stored under hash is read back. Bytes that fail their SHA-256
    // are made whole again only from bytes that hash to that digest; otherwise the copy failed.
    function keepCopy(hash, bytes) {
      const stored = storedBlob.get(hash);
      if (stored && sha256(stored.bytes ?? Buffer.alloc(0)) === hash) return "intact";
      if (bytes == null || sha256(bytes) !== hash) return "failed";
      if (stored) repairBlob.run(bytes, hash);
      else writeBlob.run(hash, bytes);
      return "repaired";
    }
    // The refusal for a copy that cannot be made whole; restore records its lasting alert when a
    // saved version cites those bytes.
    function integrityError(hash) {
      try { restore(hash); } catch (error) { return error; }
      return new Error("Journal blob failed its SHA-256 check");
    }
    function conflictError(message) {
      return Object.assign(new Error(message), { code: "CAPTURE_CONFLICT" });
    }
    // A capture identity names one request: its vault, path, event, origin and bytes (none when the
    // capture carried no bytes and the journal kept its last version instead).
    function sameRequest(prior, { inputPath, inputSource, inputEvent, origin, localWrite, digest }) {
      const source = inputSource === null ? null : journalPath(inputSource);
      const name = journalPath(inputPath);
      const sameFile = inputEvent === "rename" && source === name;
      const given = prior.contentSource === "last-journaled" || prior.contentSource?.startsWith("unavailable-")
        ? null : prior.sha256;
      return prior.vaultId === vaultId && prior.path === name && prior.fromPath === (sameFile ? null : source) &&
        prior.event === (sameFile ? "modify" : inputEvent) && prior.origin === origin &&
        Boolean(prior.localWrite) === localWrite && given === digest;
    }

    // Admission exacte. Before its first effect in the vault, a server keeps the exact bytes of its
    // sealed plan here (preparePublication). That keeps a copy and nothing else: no file event and
    // no head, so a plan never published leaves no history a reconciliation could turn into a
    // create → delete. The row binds the plan to its vault, path and digest, and lives with the
    // version it protects for as long as the journal, after the plan's own journal has forgotten it.
    // A publication is linked only to the event the journal observed (confirmPublication): the first
    // entry at that path after the preparation, holding the same bytes. What a row says:
    //   no row                     nothing was kept: no effect may start;
    //   publishedSeq NULL          kept, publication not observed (not attempted, interrupted, or
    //                              not journaled yet): the same plan is reconciled, never republished;
    //   publishedSeq               the observed creation of these bytes is the note's known origin.
    // Later observations at that path are ordinary entries. integrity traces failed and repaired
    // rereads of the copy.
    const hasPrepared = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prepared_versions'");
    const abandonedOf = alias => abandonable ? alias + "abandonedMs" : "NULL";
    // A table kept before plans could be abandoned gains the column (no row changes). A storage that
    // refuses it does not keep the journal closed: until the column exists no plan reads as
    // abandoned, and abandonPublication adds it or is refused as capacity (JOURNAL_CAPACITY).
    const addAbandoned = () => db.exec("ALTER TABLE prepared_versions ADD COLUMN abandonedMs INTEGER");
    let abandonable = !hasPrepared.get() ||
      Boolean(db.prepare("SELECT 1 FROM pragma_table_info('prepared_versions') WHERE name = 'abandonedMs'").get());
    if (!abandonable) {
      try {
        transaction(db, addAbandoned);
        abandonable = true;
      } catch (error) {
        if (error.errcode !== 13) throw error;
      }
    }
    // The journal's clock at the preparation (preparedAgeMs), added the same way. A plan without it
    // (prepared earlier, or the storage refused the column) keeps its wall-clock wait.
    const addAged = () => db.exec("ALTER TABLE prepared_versions ADD COLUMN preparedAgeMs INTEGER");
    let aged = !hasPrepared.get() ||
      Boolean(db.prepare("SELECT 1 FROM pragma_table_info('prepared_versions') WHERE name = 'preparedAgeMs'").get());
    if (!aged) {
      try {
        transaction(db, addAged);
        aged = true;
      } catch (error) {
        if (error.errcode !== 13) throw error;
      }
    }
    function agedOf(alias) {
      return aged ? alias + "preparedAgeMs" : "NULL";
    }
    // Another writer may create or migrate the optional plans table after this connection
    // opened. Cache its shape only for one SQLite schema version, not for the session.
    let preparedSchemaVersion;
    function refreshPreparedShape() {
      const version = db.prepare("PRAGMA schema_version").get().schema_version;
      if (version === preparedSchemaVersion) return;
      const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('prepared_versions')").all().map(row => row.name));
      abandonable = cols.has("abandonedMs");
      aged = cols.has("preparedAgeMs");
      unsettledAt = settledAt = publishedPaths = undefined;
      preparedSchemaVersion = version;
    }
    const readPrepared = planId => {
      refreshPreparedShape();
      return hasPrepared.get() ? db.prepare(`SELECT planId, vaultId, path, sha256, size,
        preparedMs, afterSeq, publishedSeq, integrity, baseSha256, ${abandonedOf("")} AS abandonedMs,
        ${agedOf("")} AS preparedAgeMs FROM prepared_versions WHERE planId = ?`).get(planId) : undefined;
    };
    const firstAfter = db.prepare("SELECT seq, event, sha256, capturedMs FROM entries WHERE path = ? AND seq > ? ORDER BY seq LIMIT 1");
    const markCopy = (planId, outcome) => db.prepare(`UPDATE prepared_versions SET integrity = json_set(coalesce(integrity, '{}'),
      '$.' || ?2 || 'Ms', ?3, '$.' || ?2 || 's', coalesce(json_extract(integrity, '$.' || ?2 || 's'), 0) + 1)
      WHERE planId = ?1`).run(planId, outcome, now());
    // Inside a transaction: reread a prepared copy, repair it from matching bytes (traced), or refuse.
    function checkPrepared(row, bytes) {
      const copy = keepCopy(row.sha256, bytes);
      if (copy === "intact") return null;
      markCopy(row.planId, copy === "failed" ? "failure" : "repair");
      if (copy === "failed") return integrityError(row.sha256);
      if (citingEntry.get(row.sha256)) recordRepair(row.sha256, row.publishedSeq, new Date(now()).toISOString());
      return null;
    }
    // What the generations before this one left: plans admitted and not settled, and active refusal causes
    // not lifted by a person from a later generation. Read from their journals, read-only (never written).
    function predecessors() {
      const lifted = new Set(db.prepare("SELECT generation || ':' || causeId AS k FROM authority.inherited_lifts").all().map(row => row.k));
      const handed = new Set(db.prepare("SELECT generation || ':' || planId AS k FROM authority.handovers").all().map(row => row.k));
      const out = { unsettled: [], causes: [] };
      for (const row of db.prepare("SELECT generation, journal FROM authority.generations WHERE generation < ? ORDER BY generation")
        .all(journalGeneration)) {
        const file = path.join(directory, row.journal);
        if (!fs.existsSync(file)) continue;
        const other = new DatabaseSync(file, { readOnly: true });
        try {
          other.exec("PRAGMA busy_timeout = 5000");
          const table = name => other.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
          if (table("prepared_versions")) {
            const abandonable = other.prepare("SELECT 1 FROM pragma_table_info('prepared_versions') WHERE name = 'abandonedMs'").get();
            for (const plan of other.prepare(`SELECT planId, path, sha256 FROM prepared_versions WHERE publishedSeq IS NULL
              ${abandonable ? "AND abandonedMs IS NULL" : ""}`).all()) {
              if (handed.has(row.generation + ":" + plan.planId)) continue;
              out.unsettled.push({ generation: row.generation, journal: row.journal, ...plan });
            }
          }
          if (table("refusal_causes")) {
            for (const cause of other.prepare("SELECT id, kind, path, planId, sha256, refusedMs, count, liftedMs FROM refusal_causes ORDER BY id").all()) {
              const active = cause.liftedMs === null && !lifted.has(row.generation + ":" + cause.id);
              out.causes.push({ generation: row.generation, ...cause, active });
            }
          }
        } finally { other.close(); }
      }
      return out;
    }
    function ownGeneration() {
      return db.prepare("SELECT generation, journal, installedMs, retiredMs, retiredBy, activatedMs FROM authority.generations WHERE generation = ?")
        .get(journalGeneration);
    }
    // Inside the admission's write transaction (authority locked): a retired generation admits nothing;
    // a generation not active yet becomes active only once its predecessors left nothing to settle.
    function admitGeneration() {
      const me = ownGeneration();
      if (!me) throw generationError("GENERATION_NOT_INSTALLED", "Generation " + journalGeneration + " is not installed; nothing was written");
      if (me.retiredMs !== null && me.retiredBy === MAINTENANCE) {
        throw generationError("GENERATION_MAINTENANCE", "The agent admissions of generation " + journalGeneration + " of the save journal are " +
          "closed for maintenance since " + new Date(me.retiredMs).toISOString() + "; nothing was written", { generation: journalGeneration });
      }
      if (me.retiredMs !== null) {
        throw generationError("GENERATION_RETIRED", "Generation " + journalGeneration + " of the save journal was retired by generation " +
          me.retiredBy + " on " + new Date(me.retiredMs).toISOString() + "; it admits no publication, nothing was written",
          { generation: journalGeneration, retiredBy: me.retiredBy });
      }
      if (me.activatedMs !== null) return;
      const left = predecessors();
      if (left.unsettled.length) {
        throw generationError("GENERATION_WAITING", "Generation " + journalGeneration + " waits until the plans an earlier generation " +
          "admitted are settled; nothing was written", { waitingFor: left.unsettled.map(({ generation, planId }) => ({ generation, planId })) });
      }
      const active = left.causes.filter(cause => cause.active);
      if (active.length) {
        throw generationError("GENERATION_SUSPENDED", "Generation " + journalGeneration + " waits until a person lifts the refusal causes " +
          "an earlier generation left active; nothing was written", { causes: active.map(({ generation, id }) => ({ generation, id })) });
      }
      db.prepare("UPDATE authority.generations SET activatedMs = ? WHERE generation = ? AND activatedMs IS NULL").run(now(), journalGeneration);
    }
    function generationStatus() {
      const me = ownGeneration();
      const status = { generation: journalGeneration, journal: me?.journal ?? null, installedAt: me ? new Date(me.installedMs).toISOString() : null };
      if (!me) return { ...status, writable: false, notice: "Save journal generation " + journalGeneration + " is not installed." };
      if (me.retiredMs !== null && me.retiredBy === MAINTENANCE) {
        return { ...status, writable: false, maintenance: true, closedAt: new Date(me.retiredMs).toISOString(),
          notice: "Save journal generation " + journalGeneration + ": agent writes admitted by the save journal (the MCP server's) are closed " +
            "for maintenance. Agent writes inside Obsidian (Local REST API) are not closed by this notice. Human saves are captured while " +
            "the journal has room." };
      }
      if (me.retiredMs !== null) {
        return { ...status, writable: false, retiredBy: me.retiredBy, retiredAt: new Date(me.retiredMs).toISOString(),
          notice: "This save journal generation (" + journalGeneration + ") was replaced by generation " + me.retiredBy +
            ": it admits no agent write. Its journal stays readable." };
      }
      if (me.activatedMs !== null) return { ...status, writable: true, activatedAt: new Date(me.activatedMs).toISOString(), notice: null };
      const left = predecessors();
      const waitingFor = left.unsettled.map(({ generation, planId }) => ({ generation, planId }));
      const causes = left.causes.filter(cause => cause.active).map(({ generation, id, kind, path: name }) => ({ generation, id, kind, path: name }));
      return { ...status, writable: false, waitingFor, causes,
        notice: "Save journal generation " + journalGeneration + " is installed and not active yet: " +
          (waitingFor.length ? waitingFor.length + " plan(s) of an earlier generation are not settled; " : "") +
          (causes.length ? causes.length + " refusal cause(s) of an earlier generation are active (a person can lift them here); " : "") +
          "it admits agent writes once nothing is left to settle." };
    }
    function inheritedCauses() {
      return predecessors().causes;
    }
    // A person's decision, from this generation, on a cause an earlier generation left: recorded in the
    // authority (the earlier journal is not written). The cause and its history stay in that journal.
    // X4 for published generations (lot IV, 06/12): when the person's display is given (expected: count,
    // refusedMs), it must still be what the earlier journal holds, read in this write transaction; a refusal
    // that generation recorded after the display makes the decision stale, and nothing is lifted.
    function liftInheritedCause(generation, id, resolution, expected = null) {
      if (typeof resolution !== "string" || !resolution) throw new Error("A person's decision names its resolution");
      return transaction(db, () => {
        const cause = predecessors().causes.find(item => item.generation === generation && item.id === id);
        if (!cause) throw new Error("No cause " + id + " of generation " + generation);
        if (!cause.active) return { generation, id, lifted: false, already: true };
        if (expected && ((expected.count !== undefined && expected.count !== cause.count) ||
          (expected.refusedMs !== undefined && expected.refusedMs !== cause.refusedMs))) {
          throw Object.assign(new Error("Cause " + id + " of generation " + generation + " changed since it was displayed (a new refusal): " +
            "nothing was lifted; review it again"), { code: "CAUSE_STALE" });
        }
        db.prepare("INSERT INTO authority.inherited_lifts (generation, causeId, liftedMs, liftedBy, resolution) VALUES (?, ?, ?, ?, ?)")
          .run(generation, id, now(), journalGeneration, resolution);
        return { generation, id, lifted: true, resolution };
      });
    }
    // Is this process still running on this machine? kill(pid, 0) sends nothing: ESRCH says no process
    // has this id (an exited one included); EPERM says one exists that this user may not signal.
    function processRunning(pid) {
      try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
    }
    // Lot IV (06/12): a person takes back a plan an earlier generation admitted and never settled, so a
    // newer generation can switch. Allowed only once that generation is retired (it admits nothing more)
    // and every process that received the plan's receipt is found stopped on this machine. The earlier
    // journal is not written: the handover is recorded in the authority, and the plan becomes a
    // publication to verify (never a loss, never a silent abandonment), until a person handles it.
    function handOverPlan(generation, planId) {
      return transaction(db, () => {
        const me = ownGeneration();
        if (!me || me.retiredMs !== null) {
          throw generationError("HANDOVER_REFUSED", "Generation " + journalGeneration + " is not serving; it hands over nothing");
        }
        const earlier = db.prepare("SELECT generation, journal, retiredMs FROM authority.generations WHERE generation = ?").get(generation);
        if (!earlier || generation >= journalGeneration) throw generationError("HANDOVER_REFUSED", "No earlier generation " + generation);
        if (earlier.retiredMs === null) {
          throw generationError("GENERATION_NOT_RETIRED", "Generation " + generation + " is not retired: it may still admit plans; nothing was handed over");
        }
        const done = db.prepare("SELECT rowid AS id FROM authority.handovers WHERE generation = ? AND planId = ?").get(generation, planId);
        if (done) return { generation, planId, handedOver: false, already: true };
        const plan = predecessors().unsettled.find(item => item.generation === generation && item.planId === planId);
        if (!plan) throw generationError("HANDOVER_REFUSED", "Plan " + planId + " of generation " + generation + " is not an admitted plan left unsettled");
        const holders = db.prepare("SELECT host, pid FROM authority.admission_processes WHERE generation = ? AND planId = ? ORDER BY pid")
          .all(generation, planId).map(row => ({ host: row.host, pid: row.pid }));
        if (!holders.length) {
          throw generationError("GENERATION_PROCESS_UNKNOWN", "No process is recorded for plan " + planId + " of generation " + generation +
            ": its stop cannot be found; nothing was handed over");
        }
        const host = os.hostname();
        const elsewhere = holders.filter(item => item.host !== host);
        if (elsewhere.length) {
          throw generationError("GENERATION_PROCESS_UNKNOWN", "Plan " + planId + " was received by a process on another machine (" +
            elsewhere.map(item => item.host).join(", ") + "): its stop cannot be found from here; nothing was handed over");
        }
        const running = holders.filter(item => processRunning(item.pid));
        if (running.length) {
          throw generationError("GENERATION_PROCESS_RUNNING", "Generation " + generation + " is retired, but process " +
            running.map(item => item.pid).join(", ") + " that received plan " + planId + " is still running: stop it first; nothing was handed over",
            { running });
        }
        let vaultBytes;
        try { vaultBytes = sha256(fs.readFileSync(path.join(vault, ...plan.path.split("/")))) === plan.sha256 ? "present" : "other"; }
        catch (error) { vaultBytes = error.code === "ENOENT" ? "absent" : "unreadable"; }
        const size = (() => {
          const other = new DatabaseSync(path.join(directory, plan.journal), { readOnly: true });
          try { return other.prepare("SELECT size FROM prepared_versions WHERE planId = ?").get(planId)?.size ?? null; } finally { other.close(); }
        })();
        db.prepare(`INSERT INTO authority.handovers (generation, planId, path, sha256, size, journal, handedMs, handedBy, stoppedProcesses, vaultBytes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(generation, planId, plan.path, plan.sha256, size, plan.journal, now(), journalGeneration,
          JSON.stringify(holders), vaultBytes);
        return { generation, planId, handedOver: true, stoppedProcesses: holders, vaultBytes };
      });
    }
    // Cold maintenance (R3 increment, 06/12). Before a maintenance, the agent admissions of this generation are
    // closed in the authority, durably: they stay closed across restarts until reopenAdmissions. The closure is
    // written as a retirement by "generation 0" (no generation has that number), which every build since lot IV
    // already honours (GENERATION_RETIRED): a build rolled back to, or an old writer restarted, gets no receipt
    // while it holds. Only admissions are closed; captures of human saves go on. The constat lists this
    // generation's admitted plans left unsettled, with their kept copy and the vault bytes observed now: an
    // observation at that time, since human saves, Sync and the Local REST API do not take the vault lock. A plan
    // left unsettled keeps its uncertainty and its exact bytes; the constat settles nothing. The caller runs it
    // under the vault effect lock, after every process of the deployment (workers waiting for the lock included)
    // is found stopped: this journal cannot see those processes.
    const MAINTENANCE = 0;
    // An observation of the vault, never an authorization. Only an ordinary file is read (a FIFO or a device at a
    // plan's path cannot stall the constat), and only after the closure is committed.
    function vaultBytesOf(name, digest) {
      try {
        const file = path.join(vault, ...name.split("/"));
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) return "unreadable";
        return sha256(fs.readFileSync(file)) === digest ? "present" : "other";
      } catch (error) { return error.code === "ENOENT" ? "absent" : "unreadable"; }
    }
    function unsettledOwn() {
      if (!hasPrepared.get()) return [];
      return db.prepare(`SELECT planId, path, sha256, size, preparedMs FROM prepared_versions
        WHERE publishedSeq IS NULL AND abandonedMs IS NULL ORDER BY preparedMs, planId`).all().map(row => {
        const blob = db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?").get(row.sha256);
        return { planId: row.planId, path: row.path, sha256: row.sha256, size: row.size, preparedAt: new Date(row.preparedMs).toISOString(),
          copy: blob && sha256(blob.bytes) === row.sha256 ? "intact" : "missing" };
      });
    }
    const authorityFile = safeFile(directory, AUTHORITY_NAME);
    // closeAdmissions() closes, durably, first (its own transaction: nothing read after it can undo it).
    // closeAdmissions({ lock }) also records the stop constat, run by the caller under the vault effect lock once every
    // process of the deployment is found stopped (underVaultEffectLock passes { file, dev, ino }): the lock's and the
    // authority's real identity, this journal's identity and the plans left unsettled with their digests. Reopening
    // compares them all. A lock that is not the file at its path, or not held now, records no constat.
    function closeAdmissions({ lock } = {}) {
      const closed = transaction(db, () => {
        const me = ownGeneration();
        if (!me) throw generationError("GENERATION_NOT_INSTALLED", "Generation " + journalGeneration + " is not installed; nothing was closed");
        if (me.retiredMs !== null && me.retiredBy !== MAINTENANCE) {
          throw generationError("GENERATION_RETIRED", "Generation " + journalGeneration + " is retired; it admits nothing to close");
        }
        const at = me.retiredMs ?? now();
        if (me.retiredMs === null) {
          db.prepare("UPDATE authority.generations SET retiredMs = ?, retiredBy = ? WHERE generation = ? AND retiredMs IS NULL")
            .run(at, MAINTENANCE, journalGeneration);
        }
        return { at, already: me.retiredMs !== null };
      });
      let constat = null;
      if (lock !== undefined) {
        const problem = heldLockProblem(lock);
        if (problem) {
          throw generationError("MAINTENANCE_CONSTAT_REFUSED", "Admissions of generation " + journalGeneration + " are closed, but no stop " +
            "constat was recorded: the vault effect lock is " + problem + ".", { lock: problem });
        }
        constat = transaction(db, () => {
          const authority = fileIdentity(authorityFile);
          if (!authority) throw generationError("MAINTENANCE_CONSTAT_REFUSED", "The authority file is not an ordinary file; no constat was recorded.");
          const plans = JSON.stringify(unsettledOwn().map(plan => [plan.planId, plan.sha256]));
          const at = now();
          db.prepare(`INSERT INTO authority.maintenance_constats (generation, journalId, plans, lockFile, lockDev, lockIno, authorityDev,
            authorityIno, constatMs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (generation) DO UPDATE SET journalId = excluded.journalId,
            plans = excluded.plans, lockFile = excluded.lockFile, lockDev = excluded.lockDev, lockIno = excluded.lockIno,
            authorityDev = excluded.authorityDev, authorityIno = excluded.authorityIno, constatMs = excluded.constatMs`)
            .run(journalGeneration, journalId, plans, lock.file, lock.dev, lock.ino, authority.dev, authority.ino, at);
          return { at: new Date(at).toISOString(), lock: { dev: lock.dev, ino: lock.ino } };
        });
      }
      const unsettled = unsettledOwn().map(plan => ({ ...plan, vaultBytes: vaultBytesOf(plan.path, plan.sha256) }));
      return { generation: journalGeneration, closedAt: new Date(closed.at).toISOString(), already: closed.already, unsettled,
        ...(constat ? { constat } : {}) };
    }
    // The checks a new start makes before any agent write, run while the caller holds the vault effect lock (given as
    // { lock }): the stop constat exists; the lock is the one of the constat, at its path and held; the authority is the
    // file of the constat; this file is the journal the authority inscribed and the constat named (identity); this
    // build's schema (compatibility); every plan of the constat is here with its digest, and every kept copy of a plan
    // left unsettled is restorable (recovery). Only then are admissions reopened. What this journal cannot check: that
    // the processes of the deployment are stopped; the constat records that its caller found them stopped.
    function reopenAdmissions({ lock } = {}) {
      const lockProblem = heldLockProblem(lock);
      return transaction(db, () => {
        const me = ownGeneration();
        if (!me || me.retiredMs === null || me.retiredBy !== MAINTENANCE) {
          throw generationError("MAINTENANCE_NOT_CLOSED", "The admissions of generation " + journalGeneration + " are not closed for maintenance; nothing was reopened");
        }
        const failed = [];
        const constat = db.prepare("SELECT * FROM authority.maintenance_constats WHERE generation = ?").get(journalGeneration);
        if (!constat) failed.push("constat");
        if (lockProblem || (constat && (lock.file !== constat.lockFile || lock.dev !== constat.lockDev || lock.ino !== constat.lockIno))) {
          failed.push("lock");
        }
        const authority = fileIdentity(authorityFile);
        if (constat && (!authority || authority.dev !== constat.authorityDev || authority.ino !== constat.authorityIno)) failed.push("authority");
        if (me.journal !== ownName || (constat && constat.journalId !== journalId)) failed.push("identity");
        if (db.prepare("PRAGMA user_version").get().user_version !== SCHEMA) failed.push("compatibility");
        const unsettled = unsettledOwn();
        const expected = constat ? JSON.parse(constat.plans) : [];
        if (unsettled.some(plan => plan.copy !== "intact") ||
          expected.some(([planId, digest]) => !hasPrepared.get() || readPrepared(planId)?.sha256 !== digest)) failed.push("recovery");
        if (failed.length) {
          throw generationError("MAINTENANCE_CHECKS_FAILED", "Generation " + journalGeneration + " stays closed: check(s) " + failed.join(", ") +
            " failed; nothing was reopened", { failed });
        }
        db.prepare("UPDATE authority.generations SET retiredMs = NULL, retiredBy = NULL WHERE generation = ? AND retiredBy = ?")
          .run(journalGeneration, MAINTENANCE);
        db.prepare("DELETE FROM authority.maintenance_constats WHERE generation = ?").run(journalGeneration);
        return { generation: journalGeneration, reopened: true, unsettled: unsettled.length };
      });
    }
    // The plans handed to a person, as publications to verify (the same alert surface as the plans of
    // this journal): open until a person handles them, then kept as history.
    function handoverNotices(which) {
      const rows = db.prepare(`SELECT rowid AS id, * FROM authority.handovers WHERE handedBy <= ? AND resolvedMs IS ${which === "closed" ? "NOT " : ""}NULL
        ORDER BY ${which === "closed" ? "resolvedMs DESC, rowid" : "rowid"}`).all(journalGeneration);
      return rows.map(row => {
        const present = row.vaultBytes === "present" ? "its exact bytes were found at " + row.path + " when it was handed over"
          : row.vaultBytes === "absent" ? "no file was found at " + row.path + " when it was handed over"
            : "another version was found at " + row.path + " when it was handed over";
        return { kind: "verification-impossible", reasonCode: "publication-unverified", author: "agent", planId: row.planId,
          state: "handed-over", generation: row.generation, handedBy: row.handedBy, vaultBytes: row.vaultBytes,
          reason: "Publication to verify (plan " + row.planId + " of generation " + row.generation + "): it was admitted and never settled; " +
            "generation " + row.generation + " was retired and the process that received it (" +
            JSON.parse(row.stoppedProcesses).map(item => item.pid).join(", ") + ") was found stopped, so it was handed to a person; " + present +
            ". Nothing is counted lost. Its exact bytes are kept in the earlier journal (SHA-256 " + row.sha256 + "): node reader.cjs get \"" +
            directory + "\" " + row.sha256 + " --file " + row.journal + ". Ask the server for obsidian_note_create_status on this plan.",
          seq: 0, triggerSeq: HANDOVER_ALERT - row.id, path: row.path, origin: "external", event: "create",
          savedAt: new Date(row.handedMs).toISOString(), sha256: row.sha256, size: row.size, notifiedAt: row.notifiedAt ?? null,
          ...(which === "closed" ? { resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution } : {}) };
      });
    }
    function handleHandoverNotice(triggerSeq, at, resolution) {
      const id = HANDOVER_ALERT - triggerSeq;
      if (resolution === undefined) {
        db.prepare("UPDATE authority.handovers SET notifiedAt = ? WHERE rowid = ? AND notifiedAt IS NULL").run(new Date(at).toISOString(), id);
      } else {
        db.prepare("UPDATE authority.handovers SET resolvedMs = ?, resolution = ? WHERE rowid = ? AND resolvedMs IS NULL").run(at, resolution, id);
      }
    }
    function preparedReceipt({ planId, vaultId: id, path: name, sha256: hash, size, preparedMs }) {
      return { planId, vaultId: id, path: name, sha256: hash, size, preparedAt: new Date(preparedMs).toISOString() };
    }
    // baseSha256: the digest of the version the plan read and will replace (null: the plan read no
    // file). Only the publications that version already held are excused when the plan rewrites them.
    function preparePublication({ planId, vaultId: planVault = vaultId, path: requested, bytes, sha256: expected,
      baseSha256 = null, observedMs = now() }) {
      if (typeof planId !== "string" || !planId) throw new Error("A prepared version names its plan");
      if (baseSha256 !== null && !/^[0-9a-f]{64}$/.test(baseSha256)) throw new Error("A plan's base is the SHA-256 of the version it read");
      const inputPath = notePath(requested);
      if (!isNote(inputPath) || bytes == null) throw new Error("Capture does not contain Markdown bytes");
      const digest = sha256(bytes);
      const wanted = expected ?? digest;
      const mismatch = () => Object.assign(new Error("The bytes given do not match the plan's digest; nothing was kept"),
        { code: "PREPARED_BYTES_MISMATCH" });
      let result;
      let observedErrorGeneration = null;
      refreshBudget();
      try {
        result = transaction(db, () => {
          admitGeneration();
          db.prepare(`INSERT INTO authority.admissions (planId, generation, firstMs, lastMs) VALUES (?1, ?2, ?3, ?3)
            ON CONFLICT (planId, generation) DO UPDATE SET lastMs = excluded.lastMs, count = count + 1`).run(planId, journalGeneration, now());
          // The process that receives this receipt: the only one that may then write the plan's bytes.
          db.prepare(`INSERT OR IGNORE INTO authority.admission_processes (generation, planId, host, pid, firstMs)
            VALUES (?, ?, ?, ?, ?)`).run(journalGeneration, planId, os.hostname(), process.pid, now());
          observedErrorGeneration = errorRow ? errorRow.read.get()?.generation ?? null : null;
          const observedCause = lastCause();
          blobBytesWritten = 0;
          const { ageMs } = clock.observe();
          settleRefusal();
          if (!hasPrepared.get()) db.exec("DROP VIEW IF EXISTS prepared_versions");
          db.exec(PREPARED_TABLE);
          const name = journalPath(inputPath, true);
          const row = readPrepared(planId);
          if (planVault !== vaultId || (row && (row.path !== name || row.sha256 !== wanted || row.baseSha256 !== baseSha256))) {
            throw conflictError("Plan " + planId + " already names another request; nothing was written");
          }
          // Règle 2 du 05/12: a saturated journal admits no new plan. Decided here, in the write
          // transaction and under its lock, from the facts persisted (any connection's) and those this
          // connection keeps in memory; a server's earlier read of capacityStatus may be stale. A replay
          // of a plan already kept (same identity, checked above) stays accepted, with its copy checked.
          if (!row && capacityStatus().saturated) throw saturatedError();
          // CR5: the exact replay of an abandoned plan is history, never an admission (saturated or not).
          if (row && row.abandonedMs !== null && row.abandonedMs !== undefined) throw abandonedError(row);
          // X6 (lot IV, 06/12): the exact replay of a plan already confirmed is history, never an admission.
          if (row && row.publishedSeq !== null) throw publishedError(row);
          const intact = digest === wanted;
          if (!row) {
            if (!intact) throw mismatch();
            writeBlob.run(wanted, bytes);
            db.prepare(`INSERT INTO prepared_versions (planId, vaultId, path, sha256, size, preparedMs, afterSeq, baseSha256)
              VALUES (?, ?, ?, ?, ?, ?, (SELECT coalesce(MAX(seq), 0) FROM entries), ?)`)
              .run(planId, vaultId, name, wanted, bytes.byteLength, observedMs, baseSha256);
            if (aged) db.prepare("UPDATE prepared_versions SET preparedAgeMs = ? WHERE planId = ?").run(ageMs, planId);
          }
          const refused = checkPrepared(readPrepared(planId), intact ? bytes : null);
          return { refused: refused ?? (intact ? null : mismatch()), kept: !row, written: blobBytesWritten, observedCause };
        });
      } catch (error) {
        if (error.errcode === 13) {
          // A replay of a plan already kept needs no new pages: its copy is there, only this reread
          // could not be recorded. Nothing was refused, so no cause is set.
          // A plan that names another request is a conflict, whether or not the storage has room.
          const kept = readPrepared(planId);
          if (planVault !== vaultId || (kept && (kept.path !== journalPath(inputPath) || kept.sha256 !== wanted ||
            kept.baseSha256 !== baseSha256))) {
            throw conflictError("Plan " + planId + " already names another request; nothing was written");
          }
          if (kept && kept.abandonedMs != null) throw abandonedError(kept);
          if (kept && kept.publishedSeq != null) throw publishedError(kept);
          // The receipt is there: not a refusal of the plan, only a replay that cannot be checked now (receiptKept).
          if (kept) throw Object.assign(capacityError("Journal is full; the prepared version is kept, but this replay could not be checked", error),
            { receiptKept: true });
          // Refused like a capture: the cause lasts until there is room for these pages (or, for an
          // error neither the limit nor the disk explains, until the controlled recovery keeps this
          // plan's exact bytes, or a person decides; see refusal_causes), so the journal does not report
          // agent writes as accepted right after refusing one. No refusal alert: nothing a person saved
          // was lost, and no effect starts without a receipt.
          const need = pagesFor(bytes.byteLength);
          const cause = shortOf(need);
          refusedPages = Math.max(refusedPages ?? 0, need);
          if (!cause) pendingCauses.push({ kind: "preparation", planId, path: journalPath(inputPath), sha256: wanted,
            size: bytes.byteLength, refusedMs: observedMs });
          try { persistCause(observedMs, need); } catch { /* kept in memory above */ }
          throw Object.assign(capacityError("Journal is full; the prepared version was not kept", error), { shortOf: cause });
        }
        throw error;
      }
      if (result.refused) throw result.refused;
      // The receipt is given only once the copy is read back with the plan's digest.
      verifiedBytes(storedBlob.get(wanted)?.bytes, wanted);
      // Bytes newly written count like a recorded capture that wrote them (a replay records nothing;
      // bytes already stored write nothing).
      if (result.kept) accepted({ size: bytes.byteLength }, observedErrorGeneration, result.written, result.observedCause);
      return preparedReceipt(readPrepared(planId));
    }
    function preparedStatus(planId) {
      const row = readPrepared(planId);
      if (!row) return null;
      const stored = storedBlob.get(row.sha256)?.bytes;
      const copy = stored != null && sha256(stored) === row.sha256 ? "intact" : "failed";
      let state = "published";
      let waitFromMs = row.preparedMs;
      if (row.publishedSeq === null) {
        const first = firstAfter.get(row.path, row.afterSeq);
        state = !first ? "prepared" : (first.event === "create" || first.event === "modify") && first.sha256 === row.sha256 &&
          !db.prepare("SELECT 1 FROM prepared_versions WHERE publishedSeq = ?").get(first.seq) ? "observed" : "diverged";
        if (state === "observed") waitFromMs = Math.min(waitFromMs, first.capturedMs);
      }
      // Settled: confirmed (published) or abandoned. Otherwise the checks it could change wait until waitUntil.
      const settled = row.publishedSeq !== null || row.abandonedMs !== null;
      return { ...preparedReceipt(row), state, copy, ...(row.publishedSeq !== null ? { publishedSeq: row.publishedSeq } : {}),
        ...(row.abandonedMs !== null ? { abandonedAt: new Date(row.abandonedMs).toISOString() } : {}),
        ...(settled ? {} : { waitUntil: new Date(now() + Math.max(0, waitLeft({ ageMs: row.preparedAgeMs,
          untilMs: waitFromMs + PUBLICATION_WAIT_MS }, clock.peek()))).toISOString() }),
        ...(row.integrity ? { integrity: JSON.parse(row.integrity) } : {}) };
    }
    function publicationOf(seq) {
      const row = hasPrepared.get() && db.prepare("SELECT planId FROM prepared_versions WHERE publishedSeq = ?").get(seq);
      return row ? preparedStatus(row.planId) : null;
    }
    // Publication to verify. A plan neither confirmed nor abandoned is a publication no server attested.
    // Once the journal observed other bytes first at its path (diverged), it can never be confirmed;
    // past its wait, its server has not settled it. Its copy is then the only record of what the agent
    // published: the plan is a notice until a person handles it, whatever later bytes hold (identical
    // bytes excuse nothing). It is derived from the plan's row, so it lasts as long as the journal,
    // after the operations journal forgot the plan. Handling it closes the notice only (kept as
    // history): the plan stays unsettled, its copy stays, nothing is written in the vault. A server's
    // confirmation ends an unhandled notice. Its abandonment ends one only for a plan of which nothing
    // was observed and whose notice no person was shown: once its bytes or another version reached the
    // path (observed, diverged), or once the notice was shown, the notice stays open until a person
    // handles it, never closed automatically.
    // It is read on its own (publicationsToVerify), not in the loss alerts: those keep their contract
    // that a plan never observed, or past its wait, adds no alert of its own. The extension shows it in
    // its alert review, in a section apart from the losses, with a notice when it is new and at each
    // startup while it stays open; an agent's status and node reader.cjs publications read it too.
    // It is handled with the alert functions (markNotified,
    // resolveDisappearances, restoreDisappearance), by its synthetic identity.
    const hasPublicationNotices = () => Boolean(db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'publication_notices'").get());
    function publicationNotices(which) {
      refreshPreparedShape();
      if (!hasPrepared.get()) return [];
      const table = hasPublicationNotices();
      const handled = table ? "n.notifiedAt, n.resolvedMs, n.resolution" : "NULL AS notifiedAt, NULL AS resolvedMs, NULL AS resolution";
      const rows = which === "closed"
        ? (table ? db.prepare(`SELECT p.rowid AS id, p.planId, ${handled} FROM publication_notices n
          JOIN prepared_versions p ON p.planId = n.planId WHERE n.resolvedMs IS NOT NULL ORDER BY n.resolvedMs DESC, p.rowid`).all() : [])
        : db.prepare(`SELECT p.rowid AS id, p.planId, ${handled} FROM prepared_versions p
          ${table ? "LEFT JOIN publication_notices n ON n.planId = p.planId" : ""}
          WHERE p.publishedSeq IS NULL AND ${table ? `n.resolvedMs IS NULL AND (${abandonedOf("p.")} IS NULL OR n.planId IS NOT NULL)`
            : `${abandonedOf("p.")} IS NULL`}
          ORDER BY p.rowid`).all();
      const notices = [];
      let age;
      for (const handling of rows) {
        const row = readPrepared(handling.planId);
        const status = preparedStatus(handling.planId);
        // An abandoned plan waits for nothing: its notice stays open from the abandonment on.
        if (which !== "closed" && status.state !== "diverged" && !status.abandonedAt) {
          const first = status.state === "observed" ? firstAfter.get(row.path, row.afterSeq) : null;
          age ??= clock.written();
          if (waitLeft({ ageMs: row.preparedAgeMs, untilMs: Math.min(row.preparedMs, first?.capturedMs ?? Infinity) +
            PUBLICATION_WAIT_MS }, age) > 0) continue;
        }
        const settledBy = status.abandonedAt ? "no server confirmed it, and a server then abandoned it" : "no server confirmed or abandoned it";
        const what = status.state === "diverged" ? "another version reached " + row.path + " before any server confirmed it" +
          (status.abandonedAt ? "; a server then abandoned it" : "")
          : status.state === "observed" ? "its bytes reached " + row.path + ", but " + settledBy
            : "no version of it was observed, and " + settledBy;
        notices.push({ kind: "verification-impossible", reasonCode: "publication-unverified", author: "agent",
          planId: row.planId, state: status.state, copy: status.copy,
          ...(status.abandonedAt ? { abandonedAt: status.abandonedAt } : {}),
          reason: "Publication to verify (plan " + row.planId + "): " + what + ". Its exact bytes are kept in this journal (SHA-256 " +
            row.sha256 + ", " + row.size + " bytes): node reader.cjs get \"" + directory + "\" " + row.sha256 +
            ". Ask the server for obsidian_note_create_status on this plan; it never writes again.",
          seq: 0, triggerSeq: PUBLICATION_ALERT - handling.id, path: row.path, origin: "external",
          event: row.baseSha256 === null ? "create" : "modify", savedAt: status.preparedAt, sha256: row.sha256, size: row.size,
          notifiedAt: handling.notifiedAt ?? null,
          ...(which === "closed" ? { resolvedAt: new Date(handling.resolvedMs).toISOString(), resolution: handling.resolution } : {}) });
      }
      return notices;
    }
    // Inside a transaction: record that a person was shown (notifiedAt) or handled (resolution) a publication to verify.
    function handlePublicationNotice(triggerSeq, at, resolution) {
      const plan = hasPrepared.get() && db.prepare("SELECT planId FROM prepared_versions WHERE rowid = ?").get(PUBLICATION_ALERT - triggerSeq);
      if (!plan) return;
      db.exec(`CREATE TABLE IF NOT EXISTS publication_notices (planId TEXT PRIMARY KEY REFERENCES prepared_versions(planId),
        notifiedAt TEXT, resolvedMs INTEGER, resolution TEXT)`);
      db.prepare("INSERT OR IGNORE INTO publication_notices (planId) VALUES (?)").run(plan.planId);
      if (resolution === undefined) {
        db.prepare("UPDATE publication_notices SET notifiedAt = ? WHERE planId = ? AND notifiedAt IS NULL")
          .run(new Date(at).toISOString(), plan.planId);
      } else {
        db.prepare("UPDATE publication_notices SET resolvedMs = ?, resolution = ? WHERE planId = ? AND resolvedMs IS NULL")
          .run(at, resolution, plan.planId);
      }
    }
    const unknownPlan = planId => Object.assign(new Error("No prepared version for plan " + planId + ": no effect may start"),
      { code: "PREPARED_UNKNOWN" });
    // A server confirms only a plan it applied: the confirmation is its word that it wrote these
    // bytes, and the journal then excuses and watches them. A server that does not know (it stopped
    // between its write and this call) abandons the plan instead. bytes: the file as the server
    // reads it now in the vault (null when absent, undefined unread).
    function confirmPublication({ planId, bytes }) {
      const row = readPrepared(planId);
      if (!row) throw unknownPlan(planId);
      if (row.abandonedMs !== null) throw conflictError("Plan " + planId + " was abandoned; it cannot be confirmed");
      const matching = bytes != null && sha256(bytes) === row.sha256 ? bytes : null;
      // A publication the journal has not observed yet is recorded like any reconciliation.
      if (row.publishedSeq === null && matching && !firstAfter.get(row.path, row.afterSeq)) reconcile(row.path, matching);
      let result;
      try {
        result = transaction(db, () => {
          clock.observe();
          settleRefusal();
          const current = readPrepared(planId);
          const refused = checkPrepared(current, matching);
          if (refused) return { refused };
          if (current.publishedSeq === null && preparedStatus(planId).state === "observed") {
            db.prepare("UPDATE prepared_versions SET publishedSeq = ? WHERE planId = ? AND publishedSeq IS NULL")
              .run(firstAfter.get(current.path, current.afterSeq).seq, planId);
          }
          // Confirmed whenever it comes: the checks that ran without the plan past its wait are queued
          // again, in this transaction, and judged with it by the next pass (even after a restart).
          if (readPrepared(planId).publishedSeq !== null && hasHeld.get()) {
            db.prepare(`INSERT OR IGNORE INTO disappearance_checks (seq, orderOnly, contentOnly)
              SELECT seq, orderOnly, contentOnly FROM held_checks WHERE planId = ?`).run(planId);
            db.prepare("DELETE FROM held_checks WHERE planId = ?").run(planId);
          }
          return {};
        });
      } catch (error) {
        if (error.errcode === 13) {
          // The link could not be recorded: refused like a capture of one page, so the journal does
          // not report agent writes as accepted right after. An error neither the limit nor the disk
          // explains lasts until this plan is settled (its confirmation or abandonment recorded), never
          // by a capture. The server confirms again; nothing is lost: whenever it succeeds, the checks
          // the plan held are judged with it.
          const cause = shortOf(1);
          refusedPages = Math.max(refusedPages ?? 0, 1);
          if (!cause) refusedSettlements.add(planId);
          try { persistCause(now(), 1); } catch { /* kept in memory above */ }
          throw Object.assign(capacityError("Journal is full; the publication could not be linked", error), { shortOf: cause });
        }
        throw error;
      }
      if (result.refused) throw result.refused;
      return preparedStatus(planId);
    }
    // The server did not apply this plan, or cannot tell whether it did. Nothing is released: the
    // copy stays. The checks the plan held back run without it, so identical bytes excuse nothing.
    // A confirmed plan cannot be abandoned. A plan whose bytes or another version reached its path
    // (observed, diverged), or whose notice a person was shown, keeps its notice open after the
    // abandonment, until a person handles it (publicationNotices).
    function abandonPublication({ planId }) {
      const row = readPrepared(planId);
      if (!row) throw unknownPlan(planId);
      if (row.publishedSeq !== null) throw conflictError("Plan " + planId + " is confirmed; it cannot be abandoned");
      try {
        transaction(db, () => {
          clock.observe();
          settleRefusal();
          if (!abandonable) addAbandoned();
          const seen = preparedStatus(planId).state !== "prepared";
          if (db.prepare("UPDATE prepared_versions SET abandonedMs = ? WHERE planId = ? AND abandonedMs IS NULL AND publishedSeq IS NULL")
            .run(now(), planId).changes && seen) {
            db.exec(`CREATE TABLE IF NOT EXISTS publication_notices (planId TEXT PRIMARY KEY REFERENCES prepared_versions(planId),
              notifiedAt TEXT, resolvedMs INTEGER, resolution TEXT)`);
            db.prepare("INSERT OR IGNORE INTO publication_notices (planId) VALUES (?)").run(planId);
          }
          // The checks it held already ran without it: that verdict stands.
          if (hasHeld.get()) db.prepare("DELETE FROM held_checks WHERE planId = ?").run(planId);
        });
        if (!abandonable) {
          abandonable = true;
          unsettledAt = publishedPaths = settledAt = undefined;
        }
      } catch (error) {
        if (error.errcode === 13) {
          // Refused like a confirmation: the plan keeps holding its checks back until it expires, and an
          // error neither the limit nor the disk explains lasts until this plan is settled.
          const cause = shortOf(1);
          refusedPages = Math.max(refusedPages ?? 0, 1);
          if (!cause) refusedSettlements.add(planId);
          try { persistCause(now(), 1); } catch { /* kept in memory above */ }
          throw Object.assign(capacityError("Journal is full; the plan could not be abandoned", error), { shortOf: cause });
        }
        throw error;
      }
      return preparedStatus(planId);
    }

    function* externalHistory(path, seq, hash) {
      // Follow the exact preceding bytes on this path and through moves. A
      // recreated path or a gap in retained history cannot establish lineage.
      // The earliest version left of a lineage whose older versions expired (or were
      // never recorded) is judged whole: no older version is left to own its lines,
      // so a missing history never reads as a complete verdict without loss.
      const currentPath = path;
      let row = lineageRow(path, seq, hash);
      while (row) {
        const previousPath = row.fromPath ?? path;
        const earlier = lineageRow(previousPath, row.seq - 1, row.previousSha256);
        if (row.origin === "external" && !row.localWrite && row.event !== "rename" &&
            row.contentSource !== "observed-before-first-write") {
          yield { ...row, path: currentPath, ...(row.previousSha256 && !earlier ? { previousSha256: null } : {}) };
        } else {
          yield null;
        }
        row = earlier;
        path = previousPath;
      }
    }

    // A check ends only on the judge's explicit complete verdict. One whose judgment failed or
    // ended without that verdict stays queued: its paths stay blocked from pruning. It is tried
    // again at the next start, not again in this session.
    const failedChecks = new Set();
    function* judge(steps, findings) {
      for (;;) {
        const step = steps.next();
        if (step.done) {
          if (step.value?.complete !== true) throw new Error("The loss judge ended without a complete verdict");
          return;
        }
        if (step.value) findings.push(step.value);
        yield;
      }
    }
    // Retention, not loss interpretation: does the version that replaced this one keep every line
    // of it? The judge reads the replaced version whole, as the latest save of its note, against
    // its replacement. The verdict raises no alert; it depends only on the two versions' bytes.
    const PAIR = "\0replaced";
    function preservationSteps(saved, replacement) {
      return disappearanceSteps([{ seq: 0, path: PAIR, event: "modify", origin: "editor-save", localWrite: 0,
        deviceId: "", actorId: "", sha256: saved, previousSha256: null }],
      new Map([[PAIR, replacement]]), restore, { beforeHeads: new Map([[PAIR, saved]]), managed });
    }
    // 'preserved' claims every line kept, so it requires each line of the replaced version, byte
    // for byte and in the same order, as a whole line of its replacement: the replacement only
    // added lines. The judge alone accepts words spread over other lines, ignores YAML comments and
    // unused link definitions, and sees no order without a previous save. This is not a proof
    // that the meaning was kept: an added line can change it.
    function linesKept(saved, replacement) {
      const lines = bytes => {
        const list = [];
        for (let start = 0; start <= bytes.length;) {
          const end = bytes.indexOf(10, start);
          list.push(bytes.subarray(start, end < 0 ? bytes.length : end));
          if (end < 0) break;
          start = end + 1;
        }
        return list;
      };
      const kept = lines(replacement);
      let next = 0;
      for (const line of lines(saved)) {
        while (next < kept.length && !kept[next].equals(line)) next++;
        if (next === kept.length) return false;
        next++;
      }
      return true;
    }
    const unjudged = db.prepare(`SELECT e.seq, e.path, e.sha256, e.replacedBySeq, r.sha256 AS replacement FROM entries e
      LEFT JOIN entries r ON r.seq = e.replacedBySeq
      WHERE e.replacedBySeq IS NOT NULL AND e.retentionProof IS NULL ORDER BY e.seq`);
    const settleProof = db.prepare(`UPDATE entries SET retentionProof = ?
      WHERE seq = ? AND replacedBySeq = ? AND retentionProof IS NULL`);
    // Kept for a future, separately qualified release rule; not called today (see checkSteps).
    function* preservationVerdicts(reportError) {
      // Verdicts depend only on immutable bytes: they are stored in batches, never across a yield.
      let batch = [];
      const store = () => {
        const settled = batch;
        batch = [];
        try {
          // A stored verdict says nothing about a stopped check or a refused capture: it clears neither.
          transaction(db, () => {
            for (const [proof, pair] of settled) settleProof.run(proof, pair.seq, pair.replacedBySeq);
          });
          return true;
        } catch (error) {
          reportError({ path: settled[0][1].path, message: error.message });
          return false;
        }
      };
      for (const pair of unjudged.all()) {
        yield;
        let proof = "none";
        try {
          const findings = [];
          const saved = pair.sha256 && pair.replacement && restore(pair.sha256);
          const replacement = saved && restore(pair.replacement);
          if (replacement && linesKept(saved, replacement)) {
            yield* judge(preservationSteps(pair.sha256, pair.replacement), findings);
            if (!findings.length) proof = "preserved";
          }
        } catch { /* an unfinished comparison proves nothing */ }
        batch.push([proof, pair]);
        if (batch.length >= 256 && !store()) return;
      }
      if (batch.length) store();
    }
    // The checks the last pass left waiting for a plan to be settled: neither failed nor stopped,
    // they stay queued (their paths stay blocked from pruning) and run once the plan is settled.
    let waitingChecks = [];
    function* checkSteps(reportError = () => {}) {
      let stopped = false;
      let recorded = 0;
      const waiting = [];
      let held;
      // A plan still in its wait holds the check back; one past it is only remembered (held).
      // The journal's clock is sampled once in a pass that meets an unsettled plan, so its waits
      // advance even when nothing else was written in this session (peek alone credits a wall clock
      // that stepped back nothing). A refusal changes nothing: the wait is read from the last sample.
      let sampled = false;
      const ageNow = () => {
        if (!sampled) {
          sampled = true;
          try { clock.observe(); } catch { /* the last sample stands */ }
        }
        return clock.peek();
      };
      const waitOn = (trigger, names, track) => {
        let age;
        let wait;
        let longest = 0;
        for (const name of names) {
          track(name);
          for (const plan of unsettledPlans(name, trigger.seq)) {
            age ??= ageNow();
            const left = waitLeft(plan, age);
            if (left > 0) {
              if (!wait || left > longest) [wait, longest] = [plan, left];
            } else held.add(plan.planId);
          }
        }
        if (wait) waiting.push({ seq: trigger.seq, path: trigger.path, planId: wait.planId,
          waitUntil: new Date(now() + longest).toISOString() });
        return Boolean(wait);
      };
      const pending = checks.all();
      for (let next = 0; next < pending.length; next++) {
        const trigger = pending[next];
        if (failedChecks.has(trigger.seq)) continue;
        yield;
        held = new Set();
        const readSet = new Map();
        // Record each dependency before its first plan read, including paths reached by a move.
        const track = name => { if (!readSet.has(name)) readSet.set(name, settlements(name, trigger.seq)); };
        let stale = false;
        const findings = [];
        let entries = [];
        let failure;
        try {
          if (trigger.preimageSeq !== null) {
            const preimage = readPreimage.get(trigger.preimageSeq);
            const beforeHeads = new Map([[trigger.path, preimage.sha256]]);
            const heads = new Map([[trigger.path, trigger.sha256]]);
            let candidate;
            function* candidates() {
              for (const entry of externalHistory(trigger.path, trigger.preimageSeq, preimage.sha256)) {
                candidate = entry;
                yield entry;
              }
            }
            try {
              yield* judge(disappearanceSteps(candidates(), heads, restore, {
                beforeHeads, externalHistory: true, managed,
              }), findings);
            } catch (error) {
              failure = error;
              if (candidate) {
                const { deviceId, actorId, vaultId, seq, path, savedAt, event, sha256 } = candidate;
                findings.push({ kind: "verification-impossible", reason: error.message,
                  deviceId, actorId, vaultId, seq, path, savedAt, event, sha256 });
              }
            }
          }
          // A paired preimage can be checked even for an intentional local
          // edit. Do not treat that edit as an external overwrite of older saves.
          if (trigger.orderOnly || trigger.contentOnly || trigger.preimageSeq === null || (trigger.origin === "external" && !trigger.localWrite)) {
            const touched = new Set([trigger.path]);
            if (trigger.fromPath) touched.add(trigger.fromPath);
            // Bytes of an unsettled plan, up to this trigger, on a path this check judges: whether they
            // are the agent's publication changes the verdict, so the check waits (no alert, no excuse).
            if (waitOn(trigger, touched, track)) continue;
            const histories = new Map();
            const names = new Set(touched);
            for (const name of names) {
              track(name);
              for (const entry of localHistory().iterate(trigger.seq, name, name)) {
                histories.set(entry.seq, entry);
                names.add(entry.path);
                if (isAttributedMove(entry, trigger.contentOnly)) names.add(entry.fromPath);
              }
            }
            if (names.size > touched.size && waitOn(trigger, [...names].filter(name => !touched.has(name)), track)) continue;
            entries = [...histories.values()].sort((a, b) => a.seq - b.seq);
            // A governed write (its plan and its observed application at the registry) is a deliberate
            // change of the agent's own earlier publications that its plan read: those up to the last
            // entry, journaled before the preparation, that holds the plan's base. Without a base, none.
            const governed = hasPrepared.get() && (governedWrite ??= db.prepare(`SELECT
              (SELECT MAX(b.seq) FROM entries b WHERE b.path = p.path AND b.sha256 = p.baseSha256
                AND b.event <> 'delete' AND b.seq <= p.afterSeq) AS baseSeq
              FROM entries e JOIN prepared_versions p ON ${publicationMatch} WHERE e.seq = ?
              ORDER BY p.publishedSeq IS NULL, p.preparedMs DESC, p.planId LIMIT 1`)).get(trigger.seq);
            if (governed?.baseSeq != null) {
              for (const entry of entries) if (entry.publication && entry.seq <= governed.baseSeq) entry.publication = null;
            }
            const heads = new Map();
            const beforeHeads = new Map();
            function hashAt(name, seq) {
              const row = headAt.get(seq, name, name);
              return row?.path === name && row.event !== "delete" ? row.sha256 : null;
            }
            for (const name of names) {
              heads.set(name, hashAt(name, trigger.seq));
              beforeHeads.set(name, hashAt(name, trigger.seq - 1));
            }
            for (const entry of entries) {
              if (!entry.fromPath || heads.has(entry.fromPath)) continue;
              heads.set(entry.fromPath, hashAt(entry.fromPath, trigger.seq));
              beforeHeads.set(entry.fromPath, hashAt(entry.fromPath, trigger.seq - 1));
            }
            yield* judge(disappearanceSteps(entries, heads, restore, {
              beforeHeads, managed, orderOnly: trigger.orderOnly, contentOnly: trigger.contentOnly,
              watch: entry => touched.has(entry.path) || touched.has(entry.fromPath),
            }), findings);
          }
        } catch (error) {
          failure = error;
          const confirmed = new Set(findings.map(f => f.seq));
          const affected = entries.findLast(entry => (entry.origin === "editor-save" || entry.publication) &&
            !confirmed.has(entry.seq));
          if (affected) {
            const { deviceId, actorId, vaultId, seq, path, savedAt, event, sha256, fromPath, publication } = affected;
            findings.push({ kind: "verification-impossible", reason: error.message,
              deviceId, actorId, vaultId, seq, path, savedAt, event, sha256, fromPath,
              ...(publication ? { author: "agent", planId: publication } : {}) });
          } else if (findings.length) {
            findings[0].comparisonWarning = error.message;
          }
        }
        try {
          const checkedAt = new Date(now()).toISOString();
          transaction(db, () => {
            // Validate only the finite dependencies read by this check, under the write lock.
            // Future plans and unrelated notes cannot invalidate a verdict about this trigger.
            if ([...readSet].some(([name, count]) => settlements(name, trigger.seq) !== count)) {
              stale = true;
              return;
            }
            clock.observe();
            settleRefusal();
            for (const finding of findings) {
              const copy = !finding.kind && finding.sha256 && laterCopy.get(finding.path, trigger.seq, finding.sha256);
              const recovered = copy ? { recoveredAt: copy.savedAt, recoveredSeq: copy.seq } : {};
              record.run(finding.seq, trigger.seq, JSON.stringify({ ...finding, checkedAt, triggerSeq: trigger.seq, ...recovered }));
            }
            if (!failure) {
              if (held.size) holdCheck(trigger, held);
              finishCheck.run(trigger.seq);
            }
          });
          if (stale) {
            pending.push(trigger);
            continue;
          }
          recorded++;
          if (failure) {
            failedChecks.add(trigger.seq);
            reportError({ path: trigger.path, message: failure.message, persisted: findings.length > 0 });
          }
        } catch (error) {
          // Keep the queued trigger when the evidence itself could not be saved.
          if (noteCheckStopped(error)) stopped = true;
          reportError({ path: trigger.path, message: error.message });
        }
      }
      waitingChecks = waiting;
      // Every check this pass tried was recorded: no check stays stopped by the storage. This is the
      // only end of a stopped check (a capture or a handled alert records no check). A check waiting
      // for a plan is no cause of saturation, so it does not keep the marker either; but a pass that
      // tried nothing while checks wait proved nothing about the storage (the stopped check may be
      // one of them), so the marker stays until a check is recorded. It blocks nothing meanwhile:
      // capacityStatus counts only checks that do not wait.
      if (!stopped && (recorded > 0 || !waiting.length)) {
        try {
          clearFull.run();
          checksStopped = null;
        } catch (error) {
          if (error.errcode !== 13) throw error;
        }
      }
      // preservationVerdicts is not run while no release rule is qualified: a 'preserved' or 'none'
      // proof serves only a future release, and storing its batch cleared the saturation marker
      // (clearFull) right after a check above had been stopped by the limit. retentionProof stays
      // unknown (NULL) until a separately qualified release needs it.
      // Stored bytes are checked here on their own (see verifiedThisSession): each blob not yet
      // verified in this session is read, one per step. A failure opens a lasting blob-integrity
      // alert (restore); a success writes nothing.
      for (const { sha256: digest } of storedDigests.all()) {
        if (verifiedThisSession.has(digest)) continue;
        yield;
        try { restore(digest); } catch { /* restore recorded the lasting alert */ }
      }
      const sameContent = sameContentNote();
      return [...unannounced.all().map(row => withDeletion(sameContent(JSON.parse(row.report)))),
        ...refusals.all().filter(row => !row.notifiedAt).map(refusalFinding),
        ...unrecordedAlerts().filter(alert => !alert.notifiedAt),
        ...earlierNotices.open().filter(notice => !notice.notifiedAt)];
    }

    function checkDisappearances(reportError) {
      const steps = checkSteps(reportError);
      for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
    }

    // N6: the same bytes as a lost version, found now under other names, are shown on its open alert and marked
    // unproven (identicalContentProven: false). They neither close the alert nor turn it into a move. One listing
    // asks the heads once per content, whatever the number of alerts that share it.
    function sameContentNote() {
      const names = sameContentNames(digest => sameHeads.all(digest));
      return report => {
        const paths = names(report);
        return paths.length ? { ...report, identicalContentAt: paths, identicalContentProven: false } : report;
      };
    }

    function openDisappearances() {
      const sameContent = sameContentNote();
      return [...opened.all().map(row => withDeletion(sameContent({ ...JSON.parse(row.report), notifiedAt: row.notifiedAt }))),
        ...refusals.all().map(refusalFinding), ...unrecordedAlerts(), ...earlierNotices.open()];
    }

    function closedDisappearances() {
      sampleClock();
      return [...closed.all().map(row => ({
        ...JSON.parse(row.report), notifiedAt: row.notifiedAt,
        resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution,
      })), ...closedRefusals().map(row => ({ ...refusalFinding(row),
        resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution })),
        ...unrecordedAlerts(true), ...earlierNotices.closed()];
    }

    function markNotified(items) {
      const notifiedAt = new Date(now()).toISOString();
      const refused = [];
      transaction(db, () => {
        clock.observe();
        settleRefusal();
        for (const item of items) {
          const seq = item.seq ?? item;
          const triggerSeq = item.triggerSeq ?? null;
          if (triggerSeq === UNRECORDED_ALERT) acknowledgeUnrecorded.run(notifiedAt);
          else if (triggerSeq !== null && triggerSeq <= HANDOVER_ALERT) handleHandoverNotice(triggerSeq, Date.parse(notifiedAt));
          else if (triggerSeq !== null && triggerSeq <= PUBLICATION_ALERT) handlePublicationNotice(triggerSeq, Date.parse(notifiedAt));
          else if (triggerSeq !== null && triggerSeq <= EARLIER_ALERT) earlierNotices.acknowledge(notifiedAt, triggerSeq);
          else if (triggerSeq !== null && triggerSeq < 0) refused.push(-triggerSeq);
          else acknowledge.run(notifiedAt, seq, triggerSeq, triggerSeq);
        }
      });
      // Refusals live in the reserve. Without room there, they stay unannounced and are shown again.
      if (refused.length) inReserve(() => transaction(db, () => {
        for (const id of refused) acknowledgeRefusal.run(notifiedAt, id);
      }));
    }

    function resolveDisappearance(seq, triggerSeq, reason) {
      resolveDisappearances([{ seq, triggerSeq }], reason);
    }

    function resolveDisappearances(findings, reason) {
      if (reason !== "ignored" && reason !== "restored") throw new Error("Unknown alert resolution");
      const handled = [];
      const at = now();
      transaction(db, () => {
        const { ageMs } = clock.observe();
        settleRefusal();
        // Neither resolution replaces the saved version: it keeps its own retention.
        for (const { seq, triggerSeq } of findings) {
          if (triggerSeq === UNRECORDED_ALERT) resolveUnrecorded.run(at, reason);
          else if (triggerSeq <= HANDOVER_ALERT) handleHandoverNotice(triggerSeq, at, reason);
          else if (triggerSeq <= PUBLICATION_ALERT) handlePublicationNotice(triggerSeq, at, reason);
          else if (triggerSeq <= EARLIER_ALERT) earlierNotices.resolve(at, reason, triggerSeq);
          else if (triggerSeq < 0) handled.push(-triggerSeq);
          else resolve.run(at, ageMs, reason, seq, triggerSeq);
        }
      });
      // Refusals live in the reserve. A handled refusal stays as a closed alert.
      if (handled.length && hasRefusals.get() && !inReserve(() => transaction(db, () => {
        refusalTable();
        const close = db.prepare("UPDATE capture_refusals SET resolvedMs = ?, resolution = ? WHERE id = ? AND resolvedMs IS NULL");
        for (const id of handled) close.run(at, reason, id);
      }))) throw capacityError("Save journal is full: the refusal stays open until there is room to record its handling");
    }

    // The last versions each unconfirmed deletion (or unrecognized move) left, by deletion.
    function unconfirmedDeletions() {
      return db.prepare(`SELECT a.detached AS seq, MIN(a.path) AS path, d.savedAt AS deletedAt, COUNT(*) AS versions
        FROM retention_active a LEFT JOIN entries d ON d.seq = a.detached
        WHERE a.detached > 0 GROUP BY a.detached ORDER BY a.detached`).all().map(row => ({ ...row }));
    }

    // A person confirms a deletion: its last versions, and the deletion itself, start their
    // 30 verified days now. Open alerts about that deletion close as confirmed. An alert a person
    // already handled keeps its resolution and its date. Closed alerts stay as history.
    function confirmDeletion(deletionSeq) {
      if (!Number.isSafeInteger(deletionSeq) || deletionSeq <= 0) throw new Error("Unknown deletion");
      return transaction(db, () => {
        const { ageMs } = clock.observe();
        settleRefusal();
        return applyDeletionConfirmation(db, deletionSeq, now(), ageMs).released;
      });
    }

    function restoreDisappearance(seq, triggerSeq = null) {
      // A plan handed over gives back the copy kept in its earlier journal (read-only).
      if (triggerSeq !== null && triggerSeq <= HANDOVER_ALERT) {
        const row = db.prepare("SELECT journal, sha256 FROM authority.handovers WHERE rowid = ?").get(HANDOVER_ALERT - triggerSeq);
        if (!row) return null;
        const reader = require("./reader.cjs").openReader(directory, { file: row.journal });
        try { return reader.restore(row.sha256); } finally { reader.close(); }
      }
      // A publication to verify gives back its plan's kept copy.
      if (triggerSeq !== null && triggerSeq <= PUBLICATION_ALERT) {
        return restore(hasPrepared.get() ? db.prepare("SELECT sha256 FROM prepared_versions WHERE rowid = ?")
          .get(PUBLICATION_ALERT - triggerSeq)?.sha256 : null);
      }
      return restore(lostBlob.get(seq, triggerSeq, triggerSeq)?.sha256);
    }

    function watchedPaths() {
      refreshPreparedShape();
      const paths = new Set();
      for (const row of watched.iterate()) {
        if (isAttributedMove(row) && !paths.has(row.fromPath)) continue;
        if (isNote(row.path)) paths.add(row.path);
        if (isNote(row.fromPath)) paths.add(row.fromPath);
      }
      // Confirmed publications, and the paths of plans not settled yet, even past their wait: a
      // late confirmation judges the changes made there since.
      if (hasPrepared.get()) {
        for (const row of (publishedPaths ??= db.prepare(`SELECT e.path FROM prepared_versions p
          JOIN entries e ON ${publicationMatch} UNION SELECT path FROM prepared_versions
          WHERE publishedSeq IS NULL AND ${abandonedOf("")} IS NULL`)).iterate()) {
          if (isNote(row.path)) paths.add(row.path);
        }
      }
      return paths;
    }

    // The size of a head comes only from bytes that pass their SHA-256 check (verified). A head
    // whose bytes fail it has no size, so no relocation relies on it; restore records the alert.
    function reconciliationHead(name, verified = false) {
      const digest = head.get(journalPath(name))?.sha256;
      if (!digest) return null;
      if (!verified) return { sha256: digest };
      let size;
      try { size = restore(digest)?.byteLength; } catch { /* a lasting blob-integrity alert was recorded */ }
      return { sha256: digest, size };
    }

    function reconcile(name, bytes) {
      const expected = head.get(journalPath(name))?.sha256 ?? null;
      if (expected === (bytes === null ? null : sha256(bytes))) return;
      append({ path: name, origin: "external", event: bytes === null ? "delete" : expected ? "modify" : "create",
        bytes, observedMs: now() });
    }

    // The plans prepared for a note, so that a recovery finds the interrupted one among them by its staging name.
    function preparedPlanIds(name) {
      return hasPrepared.get() ? db.prepare("SELECT planId FROM prepared_versions WHERE path = ?").all(journalPath(name)).map(row => row.planId) : [];
    }

    // A server's exchange (plan planId) put `published` in the note and took out `bytes`, a version saved after its last
    // check. No capture saw that version in the note, so no check would ever name it: the note's history gets both, in
    // their order, and the second entry opens the loss of the first in its own transaction (displacementLoss). A plan
    // exchanges once: repeated for the same plan and version, it adds nothing, even once a person closed the alert. It
    // throws unless the alert is recorded; a capture the journal refuses keeps its own alert (recordRefusal), which
    // names the note.
    function recordDisplacement({ planId, path: requested, bytes, published }) {
      const name = journalPath(requested);
      const hash = sha256(bytes);
      if (hash === sha256(published)) throw new Error("The published bytes displaced no other version");
      if (db.prepare(`SELECT 1 FROM disappearances WHERE json_extract(report, '$.displacedByPlanId') = ?
        AND json_extract(report, '$.sha256') = ? LIMIT 1`).get(planId, hash)) return;
      reconcile(name, bytes);
      const displaced = latestAtPath.get(name);
      if (displaced?.sha256 !== hash) throw new Error("The displaced version is not the last one journaled for its note");
      append({ path: name, origin: "external", event: "modify", bytes: published, observedMs: now(),
        displaces: { planId, seq: displaced.seq, bytes } });
    }
    function displacementLoss({ planId, seq, bytes }, triggerSeq, headSha256) {
      const entry = db.prepare(`SELECT deviceId, actorId, vaultId, seq, path, savedAt, event, sha256 FROM entries WHERE seq = ?`).get(seq);
      const text = Buffer.from(bytes).toString("utf8", 0, 160).trimEnd();
      record.run(seq, triggerSeq, JSON.stringify({ ...entry, fromPath: null, headSha256, fromHeadSha256: null,
        reasonCode: "displaced-by-agent-write", displacedByPlanId: planId,
        reason: "This version was saved while an agent's replacement of the note (plan " + planId + ") was being published, and that " +
          "replacement took it out of the note. Its exact bytes are kept in this journal.",
        details: { missing: [], revived: [], sourcePresent: false, savedExcerpt: text + (bytes.length > 160 ? "…" : "") },
        checkedAt: new Date(now()).toISOString(), triggerSeq }));
    }

    // A refused capture is an open alert with no saved bytes, kept until it is handled.
    // Its synthetic identity (seq 0, negative triggerSeq) never matches a journal entry.
    // Its table is created by the first refusal, inside the reserve.
    // A person handling it closes the refusal (resolvedMs); the row stays as history.
    const hasRefusals = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'capture_refusals'");
    const refusalCauseColumn = () => db.prepare("PRAGMA table_info(capture_refusals)").all().some(column => column.name === "cause")
      ? "cause" : "NULL AS cause";
    const refusals = { all: () => hasRefusals.get()
      ? db.prepare(`SELECT id, path, origin, event, lastMs, count, notifiedAt, ${refusalCauseColumn()} FROM capture_refusals
        WHERE resolvedMs IS NULL ORDER BY id`).all() : [] };
    const closedRefusals = () => hasRefusals.get()
      ? db.prepare(`SELECT id, path, origin, event, lastMs, count, notifiedAt, resolvedMs, resolution, ${refusalCauseColumn()} FROM capture_refusals
        WHERE resolvedMs IS NOT NULL ORDER BY resolvedMs DESC, id`).all() : [];
    const acknowledgeRefusal = { run: (at, id) => hasRefusals.get() &&
      db.prepare("UPDATE capture_refusals SET notifiedAt = ? WHERE id = ? AND notifiedAt IS NULL").run(at, id) };
    function refusalTable() {
      db.exec(`CREATE TABLE IF NOT EXISTS capture_refusals (id INTEGER PRIMARY KEY, path TEXT NOT NULL,
        origin TEXT NOT NULL, event TEXT NOT NULL, lastMs INTEGER NOT NULL, count INTEGER NOT NULL, notifiedAt TEXT,
        resolvedMs INTEGER, resolution TEXT, cause TEXT)`);
      if (!db.prepare("PRAGMA table_info(capture_refusals)").all().some(column => column.name === "cause")) {
        db.exec("ALTER TABLE capture_refusals ADD COLUMN cause TEXT");
      }
    }
    // The real reason of a refused capture (05/12): 'limit' (maxBytes), 'disk' (no room on the disk), or
    // 'error' (the storage refused for an error neither explains: the journal is not full, agent writes
    // are suspended until the controlled recovery or a person's decision). A row from before has none.
    function refusalFinding({ id, path, origin, event, lastMs, count, notifiedAt, cause = null }) {
      const versions = count + (count === 1 ? " version was" : " versions were");
      const reason = cause === "error"
        ? "Save journal storage refused " + count + (count === 1 ? " version" : " versions") +
          " for an error neither the size limit nor the disk explains; the journal has room." +
          " Agent writes stay suspended: open the review and run the controlled recovery, which never writes in the vault." +
          " If the error lasts, check the disk and the journal storage folder."
        : cause === "disk"
          ? "Save journal could not copy: the disk is full. " + versions + " not copied, and other notes may also have uncopied versions." +
            " Free disk space, then reload the plugin."
          : "Save journal is full: " + versions + " not copied, and other notes may also have uncopied versions." +
            " Increase maxBytes in settings.json or free disk space, then reload the plugin.";
      return { kind: "verification-impossible", reasonCode: "journal-capacity", ...(cause ? { refusalCause: cause } : {}),
        reason, seq: 0, triggerSeq: -id, path, origin, event, savedAt: new Date(lastMs).toISOString(), sha256: null, notifiedAt };
    }
    // An alert the journal could not record in its own table, even in the reserve, is counted in the
    // saturation marker. It shows as one open alert until a person handles it, then stays as history
    // (the last handling). The marker keeps the last refusal and the last integrity failure it counted.
    function unrecordedAlerts(closedOnly = false) {
      const m = marker.get();
      const count = closedOnly ? m.unrecordedHandled : m.unrecorded - m.unrecordedHandled;
      if (count <= 0 || (closedOnly && m.unrecordedResolvedMs === null)) return [];
      const after = closedOnly ? 0 : m.unrecordedHandled;
      const upTo = closedOnly ? m.unrecordedHandled : m.unrecorded;
      const pick = text => {
        const report = text && JSON.parse(text);
        return report && report.n > after && report.n <= upTo ? report : null;
      };
      const refusal = pick(m.unrecordedRefusal);
      const integrity = pick(m.unrecordedIntegrity);
      const last = integrity ?? refusal ?? { path: DB_NAME, savedAt: null };
      const alert = { kind: "verification-impossible", reasonCode: integrity ? "blob-integrity" : "journal-capacity",
        reason: "Save journal is full: " + count + (count === 1 ? " alert" : " alerts") +
          " could not be recorded in full and " + (count === 1 ? "is" : "are") + " counted here." +
          (integrity ? " Stored bytes failed their SHA-256 check (" + integrity.sha256 + ", " + integrity.path + ")." : "") +
          (refusal ? " A version of " + refusal.path + " was not copied, and other notes may also have uncopied versions." : "") +
          " Increase maxBytes in settings.json or free disk space, then reload the plugin.",
        seq: 0, triggerSeq: UNRECORDED_ALERT, path: last.path, origin: last.origin ?? "external",
        event: last.event ?? "modify", savedAt: last.savedAt, sha256: integrity?.sha256 ?? null, unrecorded: count,
        notifiedAt: closedOnly || m.unrecordedNotified >= m.unrecorded ? m.unrecordedNotifiedAt : null };
      return [closedOnly ? { ...alert, resolvedAt: new Date(m.unrecordedResolvedMs).toISOString(),
        resolution: m.unrecordedResolution } : alert];
    }
    // Runs a refusal write with the reserve available; false when the reserve is exhausted.
    function inReserve(run) {
      try {
        db.prepare("PRAGMA max_page_count = " + (maxPages + REFUSAL_RESERVE_PAGES)).get();
        run();
        return true;
      } catch (error) {
        if (error.errcode !== 13) throw error;
        return false;
      } finally {
        db.prepare("PRAGMA max_page_count = " + maxPages).get();
      }
    }
    // An integrity alert is recorded in its table, else in the reserve, else counted in the marker.
    function keepIntegrityAlert(seq, report) {
      const keep = () => activeTransactions.has(db) ? recordIntegrity(seq, report)
        : transaction(db, () => recordIntegrity(seq, report));
      try {
        keep();
        return;
      } catch (error) {
        if (error.errcode !== 13) throw error;
      }
      if (inReserve(keep)) return;
      const { path: name, sha256: digest, savedAt, origin, event } = JSON.parse(report);
      countUnrecorded.run("integrity", countedReport({ path: name, sha256: digest, savedAt, origin, event }));
    }
    // A refusal is recorded in the reserve. When the reserve is exhausted (for instance by refusals
    // already handled, which stay as history), the marker counts it in place: a restart still finds
    // the journal saturated, with an open alert. Returns whether the refusal has its own row.
    function recordRefusal(input, need, cause = null) {
      const name = journalPath(input.path);
      const origin = input.origin === "local" ? "external" : input.origin;
      try {
        if (inReserve(() => transaction(db, () => {
          refusalTable();
          markCause(input.observedMs, need);
          // A refusal after a handled one opens a new alert; the handled one stays as history.
          if (!db.prepare(`UPDATE capture_refusals SET origin = ?, event = ?, lastMs = ?, count = count + 1,
            notifiedAt = NULL, cause = ? WHERE path = ? AND resolvedMs IS NULL`).run(origin, input.event, input.observedMs, cause, name).changes) {
            db.prepare("INSERT INTO capture_refusals (path, origin, event, lastMs, count, cause) VALUES (?, ?, ?, ?, 1, ?)")
              .run(name, origin, input.event, input.observedMs, cause);
          }
        }))) {
          pendingCauses = [];
          refusedSettlements.clear();
          return true;
        }
      } catch { /* counted in the marker below */ }
      // Both updates rewrite the one marker row in place (the report is bounded in bytes). Should
      // the count still fail, the refused capture is recorded alone.
      try {
        transaction(db, () => {
          markCause(input.observedMs, need);
          countUnrecorded.run("refusal", countedReport({ path: name, origin, event: input.event,
            savedAt: new Date(input.observedMs).toISOString() }));
        });
        pendingCauses = [];
        refusedSettlements.clear();
      } catch {
        try { persistCause(input.observedMs, need); } catch { /* kept in memory below */ }
      }
      return false;
    }

    // At the size limit a capture is refused: nothing is freed to make room. The refusal becomes
    // a persistent alert and every retained version stays. An error the limit and the disk do not
    // explain keeps the identity of the refused version (refusal_causes) until its proof.
    function append(input) {
      try {
        return appendOnce(input);
      } catch (error) {
        if (error.code !== "JOURNAL_CAPACITY" || error.recorded) throw error;
        const need = Math.max(pagesFor(input.bytes?.byteLength), error.shortOf === "limit"
          ? maxPages - pagesInUse() + 1 : 0);
        refusedPages = Math.max(refusedPages ?? 0, need);
        const refusedBy = error.shortOf ?? shortOf(need) ?? "error";
        if (refusedBy === "error") {
          pendingCauses.push({ kind: "capture", planId: null, path: journalPath(input.path),
            sha256: input.bytes == null ? null : sha256(input.bytes), size: input.bytes?.byteLength ?? 0, refusedMs: input.observedMs });
        }
        error.refusedBy = refusedBy;
        error.persisted = recordRefusal(input, need, refusedBy);
        throw error;
      }
    }
    function lastCause() {
      return hasCauses() ? db.prepare("SELECT coalesce(MAX(id), 0) AS id FROM refusal_causes").get().id : 0;
    }
    // Inside a capture's transaction: the exact refused version (same path, same SHA-256), recorded
    // now as a version of that path, is the proof of its cause. Not a deletion, nor a rename.
    function proveVersion(name, hash, seq) {
      if (hasCauses()) {
        db.prepare(`UPDATE refusal_causes SET liftedMs = ?, liftedBy = 'proof', proof = 'exact-version', proofSeq = ?
          WHERE liftedMs IS NULL AND kind = 'capture' AND path = ? AND sha256 = ?`).run(now(), seq, name, hash);
      }
    }
    function provedInMemory(entry) {
      if (!entry?.sha256 || (entry.event !== "create" && entry.event !== "modify")) return;
      pendingCauses = pendingCauses.filter(cause => !(cause.kind === "capture" && cause.path === entry.path && cause.sha256 === entry.sha256));
    }
    function causeOf(row) {
      return { id: row.id, kind: row.kind, path: row.path, sha256: row.sha256, size: row.size, planId: row.planId,
        refusedAt: new Date(row.refusedMs).toISOString(), count: row.count, attestation: row.attestation ?? null,
        ...(row.attestedMs != null ? { attestedAt: new Date(row.attestedMs).toISOString(), currentSha256: row.currentSha256 } : {}),
        ...(row.reason != null ? { attestationReason: row.reason } : {}),
        ...(row.id != null && waitingBytes.has(row.id) && row.liftedMs == null ? { waiting: "plan-bytes", waitingReason: waitingBytes.get(row.id) } : {}),
        ...(row.liftedMs != null ? { liftedAt: new Date(row.liftedMs).toISOString(), liftedBy: row.liftedBy, proof: row.proof,
          ...(row.proofSeq != null ? { proofSeq: row.proofSeq } : {}), ...(row.resolution != null ? { resolution: row.resolution } : {}) } : {}),
        persisted: row.persisted ?? true };
    }
    // The 'error' causes: active ones, or with history the lifted ones too (most recent first after the
    // active ones). A cause kept in memory has no id (persisted false). A size an earlier build kept
    // in refused_error has no identity: it shows as kind 'legacy', id 0, never attestable.
    function refusalCauses({ history = false } = {}) {
      const rows = hasCauses() ? db.prepare(`SELECT * FROM refusal_causes ${history ? "" : "WHERE liftedMs IS NULL"}
        ORDER BY liftedMs IS NOT NULL, coalesce(liftedMs, 0) DESC, id`).all() : [];
      const legacy = legacyError();
      return [...pendingCauses.map(cause => causeOf({ ...cause, id: null, count: 1, persisted: false })),
        ...(legacy !== null ? [causeOf({ id: 0, kind: "legacy", path: null, sha256: null, size: legacy, planId: null,
          refusedMs: 0, count: 1, attestation: "unattested" })] : []),
        ...rows.map(causeOf)];
    }
    // Reads a refused path in the vault, never writes it. Returns { bytes } (null bytes: no file there),
    // or { reason } when the path cannot give the refused note back: a name that is not a note (renamed
    // out of Markdown), a folder, or a file the system will not let us read (EACCES, EPERM, EBUSY…).
    function readVaultNote(name) {
      const base = path.resolve(vault);
      const file = path.resolve(base, ...notePath(name).split("/"));
      if (!file.startsWith(base + path.sep)) throw new Error("Invalid vault-relative path");
      return fs.readFileSync(file);
    }
    function readRefused(readNote, name) {
      if (!name) return { bytes: null, reason: "no-path" };
      if (!isNote(name)) return { bytes: null, reason: "not-markdown" };
      try {
        const bytes = readNote(name);
        return { bytes: bytes ?? null, reason: bytes == null ? "absent" : null };
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return { bytes: null, reason: "absent" };
        if (error.code === "EISDIR") return { bytes: null, reason: "folder" };
        if (typeof error.code === "string" && /^E[A-Z]+$/.test(error.code)) return { bytes: null, reason: "unreadable:" + error.code };
        throw error;
      }
    }
    function markUnattested(cause, currentSha256, at, reason = null) {
      if (cause.id === null) {
        Object.assign(cause.pending, { attestation: "unattested", attestedMs: at, currentSha256, reason });
        return true;
      }
      const columns = causeColumns();
      const withReason = columns.has("reason");
      const withCount = columns.has("attestedCount");
      // Only the generation the recovery examined: a refusal recorded since (a count that changed) keeps
      // the cause waiting for the next pass.
      return transaction(db, () => db.prepare(`UPDATE refusal_causes SET attestation = 'unattested', attestedMs = ?, currentSha256 = ?
        ${withReason ? ", reason = ?" : ""}${withCount ? ", attestedCount = count" : ""} WHERE id = ? AND liftedMs IS NULL AND count = ?`)
        .run(...[at, currentSha256, ...(withReason ? [reason] : []), cause.id, cause.count]).changes > 0);
    }
    // Controlled recovery of the 'error' causes. It reads, never writes, the vault, and admits no agent
    // write: for a capture it rereads the refused path; bytes with the refused digest are recorded
    // (the proof, exact-version), any other current version is recorded to protect the path again and
    // the refused version stays unattested. For a preparation it checks the plan's bytes a server gives
    // (planBytes(planId), null when it has them no more) against the refused digest and keeps them with
    // no receipt (the proof, plan-bytes); otherwise the cause stays unattested. Settlement causes end
    // with their plan's settlement, limit and disk causes with room: the recovery leaves them.
    // readNote(path) may replace the read of the vault (an extension reads through its own adapter).
    // CR3: each cause is treated on its own. A path that cannot give the refused note back (absent, a
    // folder, renamed out of Markdown, unreadable) makes that cause unattested with its reason, so a
    // person can decide on it; the other causes are still treated. A write of the journal that fails
    // (a persistence failure, not its capacity) leaves that cause as it was (never attested, never
    // lifted) and, once every cause was tried, the pass throws RECOVERY_INCOMPLETE with its report.
    // Causes left waiting for their plan's bytes by this connection's last pass (X10): shown, never lifted.
    const waitingBytes = new Map();
    function recoverRefusals({ readNote = readVaultNote, planBytes = () => null, observedMs } = {}) {
      if (pendingCauses.length) {
        // Durable first, so the recovery and its outcome are history; kept in memory if refused.
        try { transaction(db, () => { for (const cause of pendingCauses) keepCause(cause); }); pendingCauses = []; }
        catch (error) { if (error.errcode !== 13) throw error; }
      }
      const at = observedMs ?? now();
      const causes = [...pendingCauses.map(pending => ({ ...pending, id: null, count: 1, pending })),
        ...(hasCauses() ? db.prepare("SELECT * FROM refusal_causes WHERE liftedMs IS NULL ORDER BY id").all() : [])];
      const report = [];
      const stillActive = cause => cause.id === null ? pendingCauses.includes(cause.pending)
        : Boolean(db.prepare("SELECT 1 FROM refusal_causes WHERE id = ? AND liftedMs IS NULL").get(cause.id));
      const outcome = (cause, result, extra = {}) => report.push({ id: cause.id, kind: cause.kind, path: cause.path,
        planId: cause.planId, sha256: cause.sha256, outcome: result, ...extra });
      const failures = [];
      const failed = (cause, error) => {
        failures.push(error);
        outcome(cause, "failed", { reason: error.message });
      };
      for (const cause of causes) {
        if (cause.kind === "capture") {
          let read;
          try { read = readRefused(readNote, cause.path); } catch (error) { failed(cause, error); continue; }
          const { bytes, reason } = read;
          const current = bytes == null ? null : sha256(bytes);
          const event = cause.path && head.get(cause.path) ? "modify" : "create";
          try {
            if (cause.sha256 && current === cause.sha256) {
              append({ path: cause.path, event, origin: "external", observedMs: at, bytes });
              if (!stillActive(cause)) { outcome(cause, "attested"); continue; }
            } else if (bytes != null) {
              append({ path: cause.path, event, origin: "external", observedMs: at, bytes, skipIfSame: true });
            }
          } catch (error) {
            if (error.code === "JOURNAL_CAPACITY") { outcome(cause, "refused", { reason: error.message }); continue; }
            failed(cause, error);
            continue;
          }
          let marked;
          try { marked = markUnattested(cause, current, at, reason ?? (current === null ? "absent" : "changed")); }
          catch (error) { failed(cause, error); continue; }
          // Refused again meanwhile (another connection): the next pass examines that refusal.
          if (!marked) { outcome(cause, "superseded"); continue; }
          outcome(cause, "unattested", { currentSha256: current, ...(reason ? { attestationReason: reason } : {}) });
        } else if (cause.kind === "preparation") {
          // X10 (lot IV, 06/12): a caller's planBytes that cannot give the bytes now (the extension asks no
          // server) leaves this cause waiting for its bytes, and the pass goes on with the next causes.
          let bytes;
          try { bytes = planBytes(cause.planId, { path: cause.path, sha256: cause.sha256, size: cause.size }); }
          catch (error) {
            if (cause.id !== null) waitingBytes.set(cause.id, error.message);
            outcome(cause, "waiting-bytes", { reason: error.message });
            continue;
          }
          if (cause.id !== null) waitingBytes.delete(cause.id);
          if (bytes != null && sha256(bytes) === cause.sha256) {
            try {
              transaction(db, () => {
                clock.observe();
                settleRefusal();
                if (keepCopy(cause.sha256, bytes) === "failed") throw integrityError(cause.sha256);
              });
              // Read the kept copy back before lifting the refusal, in the same transaction as the lift and
              // only if the cause is still the one examined: a lift that became durable implies a verified copy,
              // even when the return of the COMMIT is lost. A copy that is no longer there (removed between the two
              // transactions) or no longer stored as bytes attests nothing: the cause and its refusal stay.
              transaction(db, () => {
                clock.observe();
                const kept = storedBlob.get(cause.sha256)?.bytes;
                if (!(kept instanceof Uint8Array) || verifiedBytes(kept, cause.sha256) == null) {
                  throw new Error("The kept copy of the refused plan is no longer stored as bytes");
                }
                if (cause.id !== null) {
                  const lifting = db.prepare("UPDATE refusal_causes SET liftedMs = ?, liftedBy = 'proof', proof = 'plan-bytes' WHERE id = ? AND liftedMs IS NULL AND kind = 'preparation' AND planId = ? AND sha256 = ? AND count = ? AND refusedMs = ? AND path IS ? AND size IS ?")
                    .run(at, cause.id, cause.planId, cause.sha256, cause.count, cause.refusedMs, cause.path ?? null, cause.size ?? null);
                  if (lifting.changes !== 1) throw new Error("Refusal changed while verifying the copy");
                }
              });
            } catch (error) {
              if (error.errcode === 13) { outcome(cause, "refused", { reason: error.message }); continue; }
              failed(cause, error);
              continue;
            }
            if (cause.id === null) pendingCauses = pendingCauses.filter(pending => pending !== cause.pending);
            outcome(cause, "attested");
            continue;
          }
          try { markUnattested(cause, null, at, "plan-bytes-unavailable"); } catch (error) { failed(cause, error); continue; }
          outcome(cause, "unattested");
        } else {
          outcome(cause, "unattested");
        }
      }
      const legacy = legacyError();
      if (legacy !== null) report.push({ id: 0, kind: "legacy", path: null, planId: null, sha256: null, size: legacy, outcome: "unattested" });
      if (failures.length) {
        throw Object.assign(new Error("Controlled recovery incomplete: " + failures.length +
          (failures.length === 1 ? " cause" : " causes") + " could not be recorded (" + failures[0].message +
          "); they stay suspended, the others were treated"), { code: "RECOVERY_INCOMPLETE", report, cause: failures[0] });
      }
      return report;
    }
    // A person's explicit decision ends a cause the controlled recovery could not attest (attestation
    // 'unattested'), or one an earlier build kept without identity (id 0). Its history says so (liftedBy
    // 'person', proof 'unattested', the resolution and its time). Never automatic; never for a cause the
    // recovery has not tried, nor for a limit, disk or settlement cause.
    // CR2: checked when it is settled, in the write transaction: the attestation must belong to the
    // current refusal (attested at or after it), and when the person's display is given (expected:
    // count, refusedAt, attestedAt, or size for id 0), it must still be what the journal holds.
    function resolveRefusalCause(id, resolution, expected = null) {
      if (typeof resolution !== "string" || !resolution) throw new Error("A person's decision names its resolution");
      const at = now();
      const stale = () => Object.assign(new Error("Cause " + id + " changed since it was displayed (a new refusal or a new " +
        "recovery): nothing was lifted; review it again"), { code: "CAUSE_STALE" });
      return transaction(db, () => {
        clock.observe();
        settleRefusal();
        if (id === 0) {
          const legacy = legacyError();
          if (legacy === null) throw new Error("No cause without identity is active");
          if (expected?.size != null && expected.size !== legacy) throw stale();
          const generation = errorRow?.read.get()?.generation ?? null;
          const withGeneration = causeColumns().has("generation");
          const { lastInsertRowid } = db.prepare(`INSERT INTO refusal_causes (kind, size, refusedMs, attestation, attestedMs,
            liftedMs, liftedBy, proof, resolution${withGeneration ? ", generation" : ""})
            VALUES ('legacy', ?, ?, 'unattested', ?, ?, 'person', 'unattested', ?${withGeneration ? ", ?" : ""})`)
            .run(...[legacy, at, at, at, resolution, ...(withGeneration ? [generation] : [])]);
          // Without the generation column (a storage that refused the addition), the size is cleared as before.
          if (!withGeneration) db.prepare("UPDATE refused_error SET bytes = NULL WHERE slot = 1").run();
          return causeOf(db.prepare("SELECT * FROM refusal_causes WHERE id = ?").get(Number(lastInsertRowid)));
        }
        const row = hasCauses() && db.prepare("SELECT * FROM refusal_causes WHERE id = ?").get(id);
        if (!row || row.liftedMs !== null) throw new Error("No active cause " + id);
        // X8: the attestation belongs to the current refusal when it was made at this refusal count (a new
        // refusal increments count and clears the attestation, keepCause); the wall clock is not read.
        if (row.attestation !== "unattested" || row.attestedMs === null ||
          (row.attestedCount != null ? row.attestedCount !== row.count : false)) {
          throw new Error("Cause " + id + " has not been found unattested: run the controlled recovery first");
        }
        if (expected) {
          const iso = ms => ms == null ? undefined : new Date(ms).toISOString();
          if ((expected.count !== undefined && expected.count !== row.count) ||
            (expected.refusedAt !== undefined && expected.refusedAt !== iso(row.refusedMs)) ||
            (expected.attestedAt !== undefined && expected.attestedAt !== iso(row.attestedMs))) throw stale();
        }
        db.prepare(`UPDATE refusal_causes SET liftedMs = ?, liftedBy = 'person', proof = 'unattested', resolution = ?
          WHERE id = ? AND liftedMs IS NULL`).run(at, resolution, id);
        return causeOf(db.prepare("SELECT * FROM refusal_causes WHERE id = ?").get(id));
      });
    }
    // A refused capture ends when the journal and the disk have room for the pages it needed, as
    // read at the start of any write (capture, check, alert handling, clock sample) before it
    // writes anything; a smaller capture that fits, a handled alert or a restart does not end it.
    // Once ended, a journal that fills again is saturated by its own refusals, not by that one.
    function settleRefusal() {
      const stored = marker.get().refusedPages;
      if (stored !== null && !shortOf(stored)) clearRefused.run();
      if (refusedPages !== null && !shortOf(refusedPages)) refusedPages = null;
    }
    // written: the bytes this capture wrote in blobs, not the entry's recorded size (a deletion or a
    // rename keeps the previous version's size; bytes already stored are not written again).
    // Règles du 05/12 (rule 1, strict form): what a capture or a preparation writes ends no 'error'
    // cause by its size. Only a proof tied to what was refused ends one (refusal_causes), or a person's
    // decision on a cause the recovery found unattested (resolveRefusalCause), including a size an
    // earlier build kept without identity in refused_error.
    function accepted(entry) {
      return entry;
    }
    // The refused capture, while its cause lasts: 'limit' or 'disk' (no room for the pages it
    // needs), 'error' (a storage error neither explains, until its proof; see refusal_causes), else null.
    function refusalCause(stored) {
      const need = Math.max(refusedPages ?? 0, stored ?? 0);
      return (need && shortOf(need)) || (activeError() || settlementRefused() ? "error" : null);
    }
    // A confirmation or abandonment the storage refused for an unexplained error: its cause lasts while
    // that plan is neither confirmed nor abandoned, read live (another connection may settle it).
    function settlementRefused() {
      const unsettled = planId => {
        const row = readPrepared(planId);
        return Boolean(row) && row.publishedSeq === null && row.abandonedMs === null;
      };
      for (const planId of refusedSettlements) if (unsettled(planId)) return true;
      if (!hasPrepared.get() || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'refused_settlements'").get()) return false;
      return Boolean(db.prepare(`SELECT 1 FROM refused_settlements r JOIN prepared_versions p ON p.planId = r.planId
        WHERE p.publishedSeq IS NULL AND ${abandonedOf("p.")} IS NULL LIMIT 1`).get());
    }

    // Saturated while a refusal or a counted alert is unhandled (handling ends the alert, not its
    // cause), while a refused capture still has no room, while a stopped check stays queued, while
    // the clock cannot be sampled, or while the file uses more pages than maxBytes allows. Each is
    // read from the file or from what the storage refuses now, so a restart finds the same causes;
    // no capture, verdict or handling of another fact ends one. The plugin refuses agent writes
    // while it is saturated; captures of human saves never wait on it.
    function capacityStatus() {
      refreshBudget();
      refreshPreparedShape();
      const count = refusals.all().length;
      const m = marker.get();
      const pages = db.prepare("PRAGMA page_count").get().page_count;
      const overLimit = pagesInUse() > maxPages;
      const refusedBy = refusalCause(m.refusedPages);
      const refused = refusedBy !== null;
      const unrecorded = m.unrecorded - m.unrecordedHandled;
      const checksQueued = Boolean(anyCheck.get(JSON.stringify(waitingChecks.map(check => check.seq))));
      const checksBlocked = checksQueued && (checksStopped !== null || m.fullMs !== null);
      const checksBy = checksBlocked ? checksStopped ?? shortOf(1) ?? "error" : null;
      const full = checksBlocked || clockStopped !== null;
      // Checks waiting for a plan to be settled are shown, never counted as saturation; so are the
      // plans not settled yet and the checks they hold for a late confirmation (they grow with the
      // captures at those paths until each plan is confirmed or abandoned).
      const heldChecks = hasHeld.get() ? db.prepare("SELECT count(*) AS n FROM held_checks").get().n : 0;
      const unsettledPlanCount = hasPrepared.get() ? db.prepare(`SELECT count(*) AS n FROM prepared_versions
        WHERE publishedSeq IS NULL AND ${abandonedOf("")} IS NULL`).get().n : 0;
      return { heldChecks, unsettledPlans: unsettledPlanCount, saturated: count > 0 || unrecorded > 0 || refused || full || overLimit, refusals: count, unrecorded,
        refused, overLimit, storageFull: full, usedBytes: pages * pageSize, maxBytes, waitingChecks: waitingChecks.length,
        causes: { refusedCapture: refusedBy, stoppedChecks: checksBy, clockSample: clockStopped,
          openRefusals: count, unrecordedAlerts: unrecorded, overLimit } };
    }

    function appendOnce(input) {
      refreshBudget();
      const { event: inputEvent, observedMs, bytes, skipIfSame, captureId = null, snapshotFailed, gapOnly,
        matchedRelocation, waitForRelocation } = input;
      const localWrite = input.origin === "local";
      // Keep the installed reader and the external judge's enum compatible.
      const origin = localWrite ? "external" : input.origin;
      const inputPath = notePath(input.path);
      const inputSource = inputEvent === "rename" ? notePath(input.fromPath) : null;
      if ((!isNote(inputPath) && !isNote(inputSource)) ||
          (bytes == null && inputEvent !== "delete" && !(inputEvent === "rename" && isNote(inputSource)))) {
        throw new Error("Capture does not contain Markdown bytes");
      }
      const digest = bytes == null ? null : sha256(bytes);
      let observedErrorGeneration = null;
      let observedCause = 0;
      try {
        const result = transaction(db, () => {
          observedErrorGeneration = errorRow ? errorRow.read.get()?.generation ?? null : null;
          observedCause = lastCause();
          blobBytesWritten = 0;
          const { ageMs } = clock.observe();
          settleRefusal();
          // A worker can die after COMMIT but before sending its receipt. The receipt goes back only
          // to the request that made it (same vault, path, event, origin and bytes), and only once
          // the copy it names is read back whole: repaired from these bytes if they match, else refused.
          const prior = captureId && captured.get(captureId);
          if (prior) {
            if (!sameRequest(prior, { inputPath, inputSource, inputEvent, origin, localWrite: input.origin === "local", digest })) {
              throw conflictError("Capture " + captureId + " already names another request; nothing was written");
            }
            const copy = prior.sha256 ? keepCopy(prior.sha256, bytes) : "intact";
            if (copy === "failed") return { refused: integrityError(prior.sha256) };
            if (copy === "repaired") recordRepair(prior.sha256, prior.seq, new Date(now()).toISOString());
            const { fromPath, contentSource, localWrite, ...entry } = prior;
            if (localWrite) entry.actorId = "unknown";
            return { replayed: { ...entry, ...(localWrite ? { localWrite: true } : {}), ...(fromPath !== null ? { fromPath } : {}),
              ...(contentSource !== null ? { contentSource } : {}) } };
          }
          const source = inputSource === null ? null : journalPath(inputSource, true);
          const name = journalPath(inputPath, true);
          const sameFile = inputEvent === "rename" && source === name;
          const event = sameFile ? "modify" : inputEvent;
          const fromPath = sameFile ? null : source;
          const checkPreimage = input.preimageUnknown === true && (event === "modify" || event === "create");
          const previous = head.get(fromPath ?? name)?.sha256 ?? null;
          const proof = input.preimageEvidence;
          const observedChange = skipIfSame && origin === "external" && !localWrite &&
            (event === "modify" || event === "create");
          const latest = (checkPreimage || input.preimageCaptureId || observedChange || origin === "editor-save") &&
            latestAtPath.get(name);
          // Late bytes are proof only. A complete read of a note with no
          // history establishes that this is a first write, not a lost version.
          const verified = checkPreimage && proof && (proof.bytes != null
            ? (previous === null && !latest) || sha256(proof.bytes) === previous
            : (previous === null && proof.version === null) ||
              (previous && proof.verifiedSha256 === previous) ||
              (proof.captureId && proof.captureId === latest?.captureId && latest.sha256 === previous));
          const unknownPreimage = checkPreimage && latest && latest.contentSource !== "observed-before-first-write" && !verified;
          const previousSha256 = unknownPreimage ? null : previous;
          if (event === "delete" && origin === "external" && !localWrite && !digest && !previousSha256 &&
              (latestMoveAway.get(name)?.seq ?? 0) > (latestAtPath.get(name)?.seq ?? 0)) return null;
          const firstPreimage = gapOnly && input.retainFirstPreimage && !previousSha256 && !latestAtPath.get(name);
          // A deduplicated capture holds the very bytes kept under its digest: they are checked,
          // and repaired from it with a lasting alert, before it returns without a new entry.
          const deduplicated = () => {
            if (digest && previousSha256 === digest && storeVerified(digest, bytes)) {
              recordRepair(digest, null, new Date(observedMs).toISOString());
            }
            return null;
          };
          if (gapOnly && ((!previousSha256 && !firstPreimage) || previousSha256 === digest)) return deduplicated();
          if (skipIfSame && digest && previousSha256 === digest) {
            const latest = latestAtPath.get(name);
            if (latest?.sha256 === digest && (event !== "create" || latest.event === "create")) return deduplicated();
          }
          // Pages a recorded refusal took from the reserve do not block later captures.
          if (db.prepare("PRAGMA page_count").get().page_count > maxPages + REFUSAL_RESERVE_PAGES) {
            throw Object.assign(capacityError("Journal capacity is below the retained data size"), { shortOf: "limit" });
          }
          let hash = digest;
          let size = bytes?.byteLength ?? null;
          let contentSource = matchedRelocation ? "matched-relocation" : event === "delete" ? "captured"
            : firstPreimage ? "observed-before-first-write" : null;
          // Bytes already stored under this digest are checked, whatever the event. Bytes that fail
          // their SHA-256 are replaced by these, which were just hashed to that digest, and a lasting
          // alert says so. If the repair cannot be written (journal full), the capture is refused:
          // never a receipt for bytes the journal cannot give back.
          let repaired = false;
          if (digest) {
            repaired = storeVerified(digest, bytes);
          } else {
            const previousBytes = previousSha256 && storedBlob.get(previousSha256)?.bytes;
            if (previousBytes && sha256(previousBytes) === previousSha256) {
              hash = previousSha256;
              size = previousBytes.byteLength;
              contentSource = "last-journaled";
            } else {
              if (inputEvent === "rename") throw new Error("Renamed Markdown bytes and a verified prior version were unavailable");
              contentSource = previousBytes ? "unavailable-checksum"
                : previousSha256 ? "unavailable-unretained"
                  : snapshotFailed ? "unavailable-snapshot" : "unavailable-not-observed";
            }
          }
          const { seq, id: deviceId } = nextSequence.get();
          const savedAt = new Date(observedMs).toISOString();
          const actorId = origin === "editor-save" ? localActor : "unknown";
          const unattested = origin === "editor-save" && Boolean(input.unattestedEditor);
          const editorBase = origin === "editor-save" && !unattested && typeof input.editorBaseSha256 === "string"
            ? input.editorBaseSha256 : null;
          // A restore a person chose in File Recovery. It covers only the exact version it replaced
          // (previousSha256, unknown when the preimage is), as the retention rules read it.
          const knowingProof = localWrite && input.intentionalLocal && input.personAction === "restore"
            ? "person-restore" : null;
          addEntry.run(seq, deviceId, vaultId, name, fromPath, savedAt, observedMs,
            hash, size, previousSha256, origin, event, localWrite ? localActor : actorId, captureId,
            contentSource, Number(localWrite), Number(unattested), editorBase, knowingProof);
          if (repaired) recordRepair(digest, seq, savedAt);
          if (input.displaces) displacementLoss(input.displaces, seq, hash);
          if (unknownPreimage) {
            record.run(seq, seq, JSON.stringify({
              kind: "verification-impossible", reasonCode: "preimage-unknown",
              deviceId, vaultId, actorId: localWrite ? localActor : actorId, seq, triggerSeq: seq, path: name, event,
              savedAt, checkedAt: new Date(now()).toISOString(), sha256: null,
            }));
          }
          trackSave({ seq, path: name, fromPath, origin, event, sha256: hash, capturedMs: observedMs,
            contentSource, localWrite, previousSha256, editorBaseSha256: editorBase, knowingProof }, ageMs);
          if (event !== "delete" && hash) markRecovered.run(savedAt, seq, name, hash);
          if (hash && (event === "create" || event === "modify") && inputEvent !== "rename") proveVersion(name, hash, seq);
          if (event === "delete") clearHead.run(name);
          else {
            if (fromPath !== null) clearHead.run(fromPath);
            setHead.run(name, hash);
          }
          const scan = (origin === "external" && !localWrite) ||
            (origin === "editor-save" && latest?.origin === "editor-save" && latest.actorId !== actorId);
          // A stable pre-read can be deduplicated against an external version
          // the watcher already captured. Use that live entry for the same check.
          const ownPreimage = input.preimageCaptureId && captured.get(input.preimageCaptureId);
          const preimage = (ownPreimage?.path === name ? ownPreimage : undefined) ??
            ((input.preimageCaptureId || verified || observedChange) && latest?.sha256 === previousSha256 ? latest : null);
          const displaysPreimage = origin === "editor-save" && preimage?.sha256 === input.editorBaseSha256;
          const overwritesPreimage = !displaysPreimage && preimage?.contentSource !== "observed-before-first-write" &&
            preimage?.event !== "delete" && preimage?.sha256 && hash && preimage.sha256 !== hash &&
            possibleExternalHistory.get(name, preimage.seq);
          const uncertainEditor = origin === "editor-save" && (event === "modify" || event === "create") && previousSha256 &&
            (input.unattestedEditor || (editorBase && editorBase !== previousSha256));
          let contentOnly = !scan && (localWrite && !input.intentionalLocal && (event === "modify" || event === "delete") || uncertainEditor);
          if (uncertainEditor && editorBase && !input.unattestedEditor) {
            // Formatting edits, and managed dates the displayed version holds at the
            // same or a later value, do not make a displayed editor stale. An editor
            // that would step a managed date back stays stale (owner decision 8a).
            const displayed = storedBlob.get(editorBase)?.bytes;
            const prior = storedBlob.get(previousSha256)?.bytes;
            if (displayed && prior && Math.max(displayed.length, prior.length) <= 16 * 1024 * 1024) {
              const projected = contentBytes(Buffer.from(displayed), managed);
              if (!incompleteYaml(projected) && projected.equals(contentBytes(Buffer.from(prior), managed)) &&
                  managedDatesKept(Buffer.from(prior), Buffer.from(displayed), managed)) {
                contentOnly = false;
              }
            }
          }
          const orderOnly = !scan && event === "modify" && hash && previousSha256 && hash !== previousSha256 &&
            ((localWrite && !input.intentionalLocal) || uncertainEditor);
          // Bytes of a plan not settled yet may be the agent's publication: their check is queued so
          // that it can wait for the plan, or, past the wait, be held for a late confirmation.
          const watchSave = (scan || orderOnly || contentOnly) && [name, fromPath].some(target =>
            target && (localHistory().get(seq, target, target) || unsettledPlans(target, seq).length));
          const queued = !matchedRelocation && (overwritesPreimage || watchSave);
          if (queued) {
            queueCheck.run(seq, Number(Boolean(orderOnly && watchSave)), Number(Boolean(contentOnly && watchSave)));
            if (overwritesPreimage) queuePreimage.run(seq, preimage.seq);
            if (waitForRelocation && event === "delete" && !gapOnly && !snapshotFailed &&
                previousSha256 && hash === previousSha256) holdDeletion.run(seq, observedMs + LIVE_DELETION_WAIT_MS);
          }
          return { deviceId, actorId, vaultId, seq, path: name, savedAt, sha256: hash, size,
            previousSha256, origin, event, ...(localWrite ? { localWrite: true } : {}), ...(fromPath !== null ? { fromPath } : {}),
            ...(contentSource !== null ? { contentSource } : {}) };
        });
        if (result?.refused) throw result.refused;
        // An old receipt records nothing now, so it cannot end a refusal that lasts until a capture
        // at least as large is recorded.
        if (result?.replayed) return result.replayed;
        // Read right after the commit: only this capture's transaction wrote since it was reset.
        if (inputEvent !== "rename") provedInMemory(result);
        return accepted(result, observedErrorGeneration, blobBytesWritten, observedCause);
      } catch (error) {
        if (error.errcode === 13) {
          // A replay of a capture already recorded needs no new pages: its version is there, only
          // this reread could not be recorded. It refuses nothing, so it opens no refusal alert.
          const prior = captureId && captured.get(captureId);
          if (prior) {
            if (!sameRequest(prior, { inputPath, inputSource, inputEvent, origin, localWrite, digest })) {
              throw conflictError("Capture " + captureId + " already names another request; nothing was written");
            }
            throw Object.assign(capacityError("Journal is full; this capture is recorded, but this replay could not be checked", error),
              { recorded: true });
          }
          throw Object.assign(capacityError("Journal is full; retained versions were preserved", error),
            { shortOf: shortOf(pagesFor(bytes?.byteLength)) });
        }
        throw error;
      }
    }

    return { append, prune, releaseVersions, capacityStatus, unconfirmedDeletions, confirmDeletion, retentionStatus: () => clock.state().uncertain, takeClockWarning: () => transaction(db, clock.takeWarning), checkDisappearances, checkSteps, openDisappearances, closedDisappearances, markNotified,
      resolveDisappearance, resolveDisappearances, restoreDisappearance, watchedPaths, reconcile, preparedPlanIds, recordDisplacement, reconciliationHead,
      preparePublication, confirmPublication, abandonPublication, preparedStatus, publicationOf,
      generation: journalGeneration, generationStatus, inheritedCauses, liftInheritedCause,
      refusalCauses, recoverRefusals, resolveRefusalCause,
      publicationsToVerify: ({ closed = false } = {}) => [...publicationNotices(closed ? "closed" : "open"), ...handoverNotices(closed ? "closed" : "open")],
      handOverPlan, closeAdmissions, reopenAdmissions,
      waitingChecks: () => waitingChecks.map(check => ({ ...check })),
      unreadablePaths: () => unreadable.all().map(row => row.path),
      rememberUnreadable: name => rememberUnreadable.run(name).changes > 0,
      forgetUnreadable: name => forgetUnreadable.run(name),
      // A server's run over its watched notes: one transaction for all of them, and none when nothing changed.
      // A path no longer watched (its plan was abandoned) is no longer one of them: no later run would clear it.
      recordUnreadable({ watched: names, unread, settled }) {
        const known = new Set(unreadable.all().map(row => row.path));
        const added = unread.filter(name => !known.has(name)), read = new Set(settled);
        const removed = [...known].filter(name => read.has(name) || !names.has(name));
        if (added.length || removed.length) transaction(db, () => {
          for (const name of added) rememberUnreadable.run(name);
          for (const name of removed) forgetUnreadable.run(name);
        });
      },
      pendingDeletions: (until = Number.MAX_SAFE_INTEGER) => pendingDeletions.all(until),
      knownHeadPaths: () => new Set(db.prepare("SELECT path FROM heads").all().map(row => row.path)),
      nextDeletion: () => nextDeletion.get().readyMs,
      releaseDeletion: seq => releaseDeletion.run(seq),
      journalId, directory, close() {
        try { sampleClock(); }
        finally { try { db.close(); } finally { device.close(); } }
      } };
  } catch (error) {
    db?.close();
    device.close();
    // A refused first opening leaves no new journal file: only the empty file this opening created is removed.
    if (created && (error.code === "GENERATION_TRANSITION_UNQUALIFIED" || error.code === "GENERATION_JOURNAL_MISSING")) {
      const leftAside = removeCreatedFile(createdFile, createdIdentity);
      if (leftAside) {
        error.message += " A file that arrived under the journal's name during this opening could not be put back; it was left, " +
          "unchanged, at " + leftAside + ".";
        error.leftAside = leftAside;
      }
    }
    throw error;
  }
}

// The operator's handle (resolve.cjs): one person closes one alert of the journal of this generation, on the host.
// Strict where openJournal provisions: it opens only files that exist (SQLite mode=rw, the journal and its authority),
// of a journal already in schema SCHEMA, and creates no file or folder, migrates nothing, records no earlier file,
// opens no device file and writes no clock sample on opening, reading or closing. Its only write is
// resolveOperatorAlert's transaction, which checks again, under BEGIN IMMEDIATE (the journal's and the authority's write
// lock), everything the person was shown before it changes anything. `directory` is the physical journal folder the
// caller resolved once (its realpath) and `vaultId` the id of the vault it read once: nothing is resolved here again.
const OPERATOR_TABLES = ["entries", "blobs", "heads", "disappearances", "retention_active", "retention_clock", "journal_identity"];
const OPERATOR_RESOLUTIONS = Object.freeze({ ignore: "ignored", restored: "restored", "confirm-deletion": "deletion-confirmed" });
const ALERT_FIELDS = ["path", "sha256", "kind", "reasonCode", "vaultId", "entryVaultId", "savedAt", "event", "planId", "reason", "keptSha256", "confirmable",
  "refusals"];
const sameList = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => value === right[index]);
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0");
function assertRollbackSqliteHeader(file, refuse) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const header = Buffer.alloc(20);
    const read = fs.readSync(fd, header, 0, 20, 0);
    if (read < 20 || !header.subarray(0, 16).equals(SQLITE_MAGIC)) {
      refuse("File " + file + " is not a valid SQLite database; nothing was changed.");
    }
    if (header[18] !== 1 || header[19] !== 1) {
      refuse("File " + file + " uses SQLite format version " + header[18] + "/" + header[19] +
        " (expected legacy rollback journal 1/1, not WAL); nothing was changed.");
    }
  } catch (error) {
    if (error.code === "OPERATOR_REFUSED") throw error;
    refuse("Cannot read SQLite header of " + file + " (" + error.message + "); nothing was changed.");
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closing */ } }
  }
}
let sqliteUriSupport = null;
function supportsSqliteUri() {
  if (sqliteUriSupport !== null) return sqliteUriSupport;
  try {
    // readOnly: true ensures Node < 22.16 (without SQLITE_OPEN_URI) never creates a literal file on disk.
    const probe = new DatabaseSync("file::memory:?mode=memory", { readOnly: true });
    probe.close();
    sqliteUriSupport = true;
  } catch {
    sqliteUriSupport = false;
  }
  return sqliteUriSupport;
}
function openOperatorJournal({ directory, vaultId, readOnly = false, now = Date.now, monotonicNow = () => performance.now() }) {
  const refuse = message => { throw generationError("OPERATOR_REFUSED", message); };
  if (typeof directory !== "string" || !path.isAbsolute(directory) || typeof vaultId !== "string" || !/^[\da-f]{64}$/.test(vaultId)) {
    throw new Error("openOperatorJournal needs the physical journal folder and the vault id");
  }
  if (path.basename(directory) !== vaultId) refuse("The journal folder " + directory + " is not the folder of vault " + vaultId + "; nothing was changed.");
  // The folder is still the physical folder read before (not moved, removed, or replaced by a link or a junction).
  const folderInPlace = () => {
    try { return fs.lstatSync(directory).isDirectory() && fs.realpathSync.native(directory) === directory; } catch { return false; }
  };
  const gone = () => refuse("The journal folder " + directory + " is no longer the folder that was read (moved, removed or replaced); " +
    "nothing was created or changed.");
  if (!folderInPlace()) gone();
  let file, authorityFile;
  try { file = safeFile(directory, DB_NAME); authorityFile = safeFile(directory, AUTHORITY_NAME); }
  catch (error) { refuse(error.message + "; nothing was changed."); }
  const opened = fileIdentity(file);
  if (!opened) refuse("No journal file " + DB_NAME + " in " + directory + "; nothing was created.");
  const openedAuthority = fileIdentity(authorityFile);
  if (!openedAuthority) refuse("No generation authority " + AUTHORITY_NAME + " in " + directory + "; nothing was created.");
  // Check both SQLite headers before opening so a WAL database is refused without SQLite creating -shm/-wal files.
  assertRollbackSqliteHeader(file, refuse);
  assertRollbackSqliteHeader(authorityFile, refuse);
  // Inspection uses { readOnly: true } (SQLITE_OPEN_READONLY for main + ATTACH on all Node 22+ versions: no create,
  // no rollback recovery). Write mode uses file:...?mode=rw URI when the runtime supports SQLITE_OPEN_URI (Node 22.16+),
  // and falls back on Node 22.13.x to plain paths guarded by pre/post fileIdentity checks.
  const useUri = !readOnly && supportsSqliteUri();
  const rwTarget = name => {
    if (!useUri) return name;
    const url = pathToFileURL(name);
    url.searchParams.set("mode", "rw");
    return url.href;
  };
  const needsRecovery = error => /readonly/i.test(String(error?.message ?? ""));
  const cleanupUnexpectedCreate = (target, expected) => {
    const present = fileIdentity(target);
    if (present && (present.dev !== expected.dev || present.ino !== expected.ino)) {
      try {
        if (fs.lstatSync(target).size === 0) fs.unlinkSync(target);
      } catch { /* best-effort cleanup */ }
    }
  };
  let db;
  try {
    db = preparePortably(readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(rwTarget(file)));
  } catch (error) {
    refuse("The journal cannot be opened without creating a file (" + error.message + "); nothing was created.");
  }
  try {
    if (!useUri && !readOnly) {
      const nowMain = fileIdentity(file);
      if (!nowMain || nowMain.dev !== opened.dev || nowMain.ino !== opened.ino) {
        db.close();
        cleanupUnexpectedCreate(file, opened);
        refuse("The journal file " + file + " was moved or replaced during opening; nothing was changed.");
      }
    }
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!readOnly) db.exec("PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON;");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") refuse("Expected SQLite rollback journal mode; nothing was changed.");
    db.prepare("ATTACH DATABASE ? AS authority").run(readOnly ? authorityFile : rwTarget(authorityFile));
    if (!useUri && !readOnly) {
      const nowAuth = fileIdentity(authorityFile);
      if (!nowAuth || nowAuth.dev !== openedAuthority.dev || nowAuth.ino !== openedAuthority.ino) {
        db.close();
        cleanupUnexpectedCreate(authorityFile, openedAuthority);
        refuse("The generation authority " + authorityFile + " was moved or replaced during opening; nothing was changed.");
      }
    }
    if (db.prepare("PRAGMA authority.journal_mode").get().journal_mode !== "delete") refuse("Expected SQLite rollback journal mode for the authority; nothing was changed.");
    if (!readOnly) db.exec("PRAGMA authority.synchronous = EXTRA; PRAGMA foreign_keys = ON;");
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    if (error.code === "OPERATOR_REFUSED") throw error;
    if (readOnly && needsRecovery(error)) {
      refuse("The journal or its authority needs SQLite recovery before it can be inspected (hot rollback journal present); let the server recover it first. Nothing was changed.");
    }
    refuse("The journal or its authority cannot be opened without creating a file (" + error.message + "); nothing was created.");
  }
  const isTable = (schema, name) => Boolean(db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(name));
  // The journal's persistent identity, read again in each transaction: the same file (device and inode) under the same
  // folder, in schema SCHEMA, carrying the id the authority inscribed for this generation under this name.
  function identity() {
    if (!folderInPlace()) gone();
    const present = fileIdentity(file);
    if (!present || present.dev !== opened.dev || present.ino !== opened.ino) refuse("The journal file " + file + " was replaced; nothing was changed.");
    const version = db.prepare("PRAGMA main.user_version").get().user_version;
    if (version !== SCHEMA) {
      refuse("The journal is in schema " + version + ", not " + SCHEMA + ". Only the server's own opening migrates a journal; this command " +
        "does not. Nothing was changed.");
    }
    const missing = OPERATOR_TABLES.find(name => !isTable("main", name));
    if (missing) refuse("The journal has no " + missing + " table; it is not a complete journal of this schema. Nothing was changed.");
    if (!isTable("authority", "journal_identities")) refuse("The generation authority has no journal identities; nothing was changed.");
    const mine = db.prepare("SELECT id FROM main.journal_identity WHERE slot = 1").get()?.id ?? null;
    const inscribed = db.prepare("SELECT journal, id FROM authority.journal_identities WHERE generation = ?").get(GENERATION);
    if (!mine || !inscribed || inscribed.id !== mine || inscribed.journal !== DB_NAME) {
      refuse("The file " + DB_NAME + " is not the journal the authority inscribed for generation " + GENERATION + "; nothing was changed.");
    }
    return { journalId: mine, generation: GENERATION, journal: DB_NAME, vaultId, dev: present.dev, ino: present.ino };
  }
  const alertRow = db.prepare(`SELECT d.report, d.resolvedMs, d.resolution, e.vaultId AS entryVaultId, e.sha256 AS entrySha256
    FROM disappearances d JOIN entries e ON e.seq = d.seq WHERE d.seq = ? AND d.triggerSeq = ?`);
  const openAtTrigger = db.prepare("SELECT seq, triggerSeq FROM disappearances WHERE triggerSeq = ? AND resolvedMs IS NULL ORDER BY seq");
  const pinsAt = db.prepare("SELECT seq FROM retention_active WHERE detached = ? ORDER BY seq");
  const storedBlob = db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?");
  const sameHeads = db.prepare(SAME_CONTENT_QUERY);
  const alertId = (seq, triggerSeq) => "loss:" + seq + ":" + triggerSeq;
  // The two journal notices that keep a server's journal saturated until a person handles them (capacityStatus: openRefusals,
  // unrecordedAlerts), as the store lists them: a refused capture (loss:0:-<id>), and the alerts a full journal could only
  // count (loss:0:UNRECORDED_ALERT). `refusals` is how many refusals the notice stands for: one more, recorded while the
  // person types, makes it another notice than the one shown. They keep no version, so there are no bytes to point to.
  function describeNotice(triggerSeq) {
    const notice = (fields, resolvedMs, resolution) => ({ seq: 0, triggerSeq, alertId: alertId(0, triggerSeq), sha256: null,
      kind: "verification-impossible", vaultId, entryVaultId: vaultId, planId: null, identicalContentAt: [], open: resolvedMs === null,
      resolution: resolution ?? null, resolvedAt: resolvedMs === null ? null : new Date(resolvedMs).toISOString(), deletionPins: 0,
      deletionPinSeqs: [], confirmable: false, alsoCloses: [], keptSha256: null, notice: true, ...fields });
    if (triggerSeq === UNRECORDED_ALERT) {
      const m = db.prepare(`SELECT unrecorded, unrecordedHandled, unrecordedResolvedMs, unrecordedResolution, unrecordedRefusal,
        unrecordedIntegrity FROM retention_clock WHERE slot = 1`).get();
      const waiting = m ? m.unrecorded - m.unrecordedHandled : 0;
      if (!m || (waiting <= 0 && m.unrecordedResolvedMs === null)) return null;
      const last = text => { const report = text && JSON.parse(text); return report && report.n > m.unrecordedHandled ? report : null; };
      const integrity = last(m.unrecordedIntegrity), refusal = last(m.unrecordedRefusal), shown = integrity ?? refusal;
      return notice({ path: shown?.path ?? null, savedAt: shown?.savedAt ?? null, event: shown?.event ?? null, refusals: m.unrecorded,
        reasonCode: integrity ? "blob-integrity" : "journal-capacity",
        reason: waiting + (waiting === 1 ? " alert" : " alerts") + " a full journal could only count, not record in full." +
          (integrity ? " Stored bytes failed their SHA-256 check (" + integrity.sha256 + ", " + integrity.path + ")." : "") +
          (refusal ? " A version of " + refusal.path + " was not copied; other notes may also have uncopied versions." : "") },
      waiting > 0 ? null : m.unrecordedResolvedMs, m.unrecordedResolution);
    }
    if (!isTable("main", "capture_refusals")) return null;
    const row = db.prepare("SELECT * FROM capture_refusals WHERE id = ?").get(-triggerSeq);
    if (!row) return null;
    const cause = { limit: "the journal reached maxBytes", disk: "the disk was full",
      error: "a storage error neither the size limit nor the disk explains" }[row.cause] ?? "the journal was full";
    return notice({ path: row.path, savedAt: new Date(row.lastMs).toISOString(), event: row.event, refusals: row.count,
      reasonCode: "journal-capacity", reason: row.count + (row.count === 1 ? " version" : " versions") + " of this note not copied (" + cause +
        "); other notes may also have uncopied versions. Agent writes stay suspended until this alert is closed; closing it does not " +
        "end a cause that lasts (no room, or an unexplained storage error)." }, row.resolvedMs, row.resolution);
  }
  // One alert of the disappearances table (every family it holds: a loss, preimage-unknown, each blob-integrity
  // occurrence, the first one at triggerSeq 0 included), as the person is shown it. Read only: kept bytes are checked
  // against their SHA-256 without recording anything (restore in openJournal records an integrity alert; not here).
  function describe(seq, triggerSeq) {
    if (seq === 0) return describeNotice(triggerSeq);
    const row = alertRow.get(seq, triggerSeq);
    if (!row) return null;
    const report = JSON.parse(row.report);
    const deletionPinSeqs = triggerSeq > 0 ? pinsAt.all(triggerSeq).map(pin => pin.seq) : [];
    const confirmable = deletionPinSeqs.length;
    // The bytes restoreDisappearance would give back: the cited version's, never for preimage-unknown (its version is
    // the new save, not the lost one), and only when they are stored and pass their check.
    let keptSha256 = null;
    if (report.reasonCode !== "preimage-unknown" && row.entrySha256) {
      try { if (verifiedBytes(storedBlob.get(row.entrySha256)?.bytes, row.entrySha256)) keptSha256 = row.entrySha256; } catch { /* not given back */ }
    }
    return { seq, triggerSeq, alertId: alertId(seq, triggerSeq), path: report.path ?? null, sha256: report.sha256 ?? null,
      kind: report.kind ?? null, reasonCode: report.reasonCode ?? null, vaultId: report.vaultId ?? null, entryVaultId: row.entryVaultId,
      savedAt: report.savedAt ?? null, event: report.event ?? null, planId: report.planId ?? null, reason: report.reason ?? null,
      identicalContentAt: sameContentNames(digest => sameHeads.all(digest))(report),
      open: row.resolvedMs === null, resolution: row.resolution ?? null,
      resolvedAt: row.resolvedMs === null ? null : new Date(row.resolvedMs).toISOString(),
      deletionPins: confirmable, deletionPinSeqs, confirmable: confirmable > 0,
      alsoCloses: confirmable ? openAtTrigger.all(triggerSeq).filter(other => other.seq !== seq).map(other => alertId(other.seq, other.triggerSeq)) : [],
      keptSha256 };
  }
  // What the person is shown before the confirmation: one consistent read, rolled back.
  function inspect(seq, triggerSeq) {
    try {
      db.exec("BEGIN");
      try { return { journal: identity(), alert: describe(seq, triggerSeq) }; }
      finally { try { db.exec("ROLLBACK"); } catch { /* nothing to roll back */ } }
    } catch (error) {
      if (error.code === "OPERATOR_REFUSED") throw error;
      if (readOnly && needsRecovery(error)) {
        refuse("The journal or its authority needs SQLite recovery before it can be inspected (hot rollback journal present); let the server recover it first. Nothing was changed.");
      }
      throw error;
    }
  }
  // The journal is still the one read before the confirmation (its identity, file and vault).
  function sameJournal(seen) {
    const current = identity();
    for (const key of ["journalId", "generation", "journal", "vaultId", "dev", "ino"]) {
      if (current[key] !== seen[key]) refuse("The journal is not the one read before the confirmation (" + key + " differs); nothing was changed.");
    }
    return current;
  }
  // Read only, before anything is opened for writing beside the journal (its registry).
  function verify(seen) {
    db.exec("BEGIN");
    try { sameJournal(seen); } finally { db.exec("ROLLBACK"); }
  }
  // One transaction: the identity of the journal and the alert as shown are checked again, the eligibility is decided,
  // the resolution is applied, and the receipt is what this transaction changed. A refusal rolls back and changes nothing.
  function resolveOperatorAlert({ action, journal: seen, alert: shown, beforeCommit }) {
    if (readOnly) refuse("The operator handle was opened read-only; nothing was changed.");
    if (!Object.hasOwn(OPERATOR_RESOLUTIONS, action)) throw new Error("Unknown operator action");
    const resolution = OPERATOR_RESOLUTIONS[action];
    const clock = retentionClock(db, now, monotonicNow);
    const id = alertId(shown.seq, shown.triggerSeq);
    return transaction(db, () => {
      const current = sameJournal(seen);
      const alert = describe(shown.seq, shown.triggerSeq);
      if (!alert) refuse("Alert " + id + " is not in this journal; nothing was changed.");
      if (!alert.open) refuse("Alert " + id + " was closed meanwhile (" + alert.resolution + ", " + alert.resolvedAt + "); nothing was changed.");
      for (const key of ALERT_FIELDS) {
        if (alert[key] !== shown[key]) refuse("Alert " + id + " is not the alert that was shown (" + key + " differs); nothing was changed.");
      }
      if (!sameList(alert.identicalContentAt, shown.identicalContentAt)) {
        refuse("Alert " + id + " is not the alert that was shown (identicalContentAt differs); nothing was changed.");
      }
      if (!sameList(alert.deletionPinSeqs, shown.deletionPinSeqs)) {
        refuse("The kept versions protected by " + id + " changed since it was shown; nothing was changed.");
      }
      if (alert.vaultId !== seen.vaultId || alert.entryVaultId !== seen.vaultId) {
        refuse("Alert " + id + " belongs to another vault than the one given; nothing was changed.");
      }
      if (action === "confirm-deletion") {
        if (!alert.confirmable) refuse("The journal does not offer to confirm the deletion of " + id + "; nothing was changed.");
        if (!sameList(alert.alsoCloses, shown.alsoCloses)) {
          refuse("The deletion of " + id + " changed since it was shown (its open alerts or kept versions); nothing was changed.");
        }
      }
      if (alert.notice && action !== "ignore") refuse("Alert " + id + " keeps no version to restore and is no deletion: use ignore. Nothing was changed.");
      beforeCommit?.();
      const { ageMs } = clock.observe();
      const at = now();
      let closed, releasedPins = null;
      if (action === "confirm-deletion") {
        ({ closed, released: releasedPins } = applyDeletionConfirmation(db, alert.triggerSeq, at, ageMs));
      } else if (alert.triggerSeq === UNRECORDED_ALERT) {
        const { changes } = db.prepare(`UPDATE retention_clock SET unrecordedHandled = unrecorded, unrecordedResolvedMs = ?,
          unrecordedResolution = ? WHERE slot = 1 AND unrecordedHandled < unrecorded`).run(at, resolution);
        closed = changes ? [{ seq: 0, triggerSeq: UNRECORDED_ALERT }] : [];
      } else if (alert.notice) {
        closed = db.prepare("UPDATE capture_refusals SET resolvedMs = ?, resolution = ? WHERE id = ? AND resolvedMs IS NULL RETURNING id")
          .all(at, resolution, -alert.triggerSeq).map(row => ({ seq: 0, triggerSeq: -row.id }));
      } else {
        closed = db.prepare(`UPDATE disappearances SET resolvedMs = ?, resolvedRetentionMs = ?, resolution = ?
          WHERE seq = ? AND triggerSeq = ? AND resolvedMs IS NULL RETURNING seq, triggerSeq`)
          .all(at, ageMs, resolution, alert.seq, alert.triggerSeq).map(row => ({ seq: row.seq, triggerSeq: row.triggerSeq }));
      }
      const ids = closed.map(row => alertId(row.seq, row.triggerSeq));
      const alsoClosed = ids.filter(other => other !== id);
      if (!ids.includes(id) || alsoClosed.join() !== (action === "confirm-deletion" ? shown.alsoCloses.join() : "")) {
        refuse("The journal did not close exactly what was shown; nothing was changed.");
      }
      // Final pre-commit check right before COMMIT so any external registry swap during SQL mutations rolls back cleanly.
      beforeCommit?.();
      return { alertId: id, resolution, resolvedMs: at, resolvedAt: new Date(at).toISOString(), alsoClosed, releasedPins,
        journalId: current.journalId, vaultId: current.vaultId };
    });
  }
  return { directory, file, inspect, verify, resolveOperatorAlert, close: () => db.close() };
}

module.exports = { DB_NAME, DEVICE_NAME, FORMAT, GENERATION, AUTHORITY_NAME, journalName, openJournal, openOperatorJournal, OPERATOR_RESOLUTIONS,
  preparePortable, preparePortably, SAME_CONTENT_QUERY, sameContentNames, EARLIER_ALERT };
