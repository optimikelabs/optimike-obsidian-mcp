const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { contentBytes, incompleteYaml, managedDatesKept, managedFields } = require("./content.cjs");
const { notePath, noteKey, caseInsensitiveVault, isNote, safeFile, sha256, validateLocation, vaultIdFor, settingsFor } = require("./paths.cjs");

const { disappearanceSteps, isAttributedMove, verifiedBytes } = require("./disappearance.cjs");

const DAY_MS = 86_400_000;
const MAX_CLOSED_GAP_MS = 7 * DAY_MS;
const MAX_ACTIVE_DRIFT_MS = 5 * 60_000;

const RELOCATION_WINDOW_MS = 120_000;
const LIVE_DELETION_WAIT_MS = 120_000;
// The journal file names its format. There is no in-place upgrade: a journal or device file left
// by an earlier build (another name below) is never opened for writing, upgraded, moved or removed.
// It stays byte for byte where it is, reader.cjs reads it (--file), and a lasting notice names it.
// A new journal in this format starts beside it.
const FORMAT = 3;
const DB_NAME = "journal-format-" + FORMAT + ".sqlite";
const DEVICE_NAME = "device-format-1.sqlite";
const EARLIER_JOURNAL = /^journal(?:-format-\d+)?\.sqlite$/;
const EARLIER_DEVICE = /^device(?:-format-\d+)?\.sqlite$/;
// Synthetic identity of a notice about an earlier file: seq 0, triggerSeq EARLIER_ALERT - id.
const EARLIER_ALERT = -1_000_000_000_000;

function openDurable(filename) {
  const db = new DatabaseSync(filename);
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

function transaction(db, run) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite can already have rolled back on disk-full or I/O errors.
    try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
    throw error;
  }
}

// Wall time expires ordinary history. This separate clock ages replaced saves and resolved
// alerts, and never credits a gap for which the journal lacks a credible sample.
function retentionClock(db, now, monotonicNow) {
  const read = db.prepare("SELECT highWallMs AS lastWallMs, ageMs, uncertain FROM retention_clock");
  const save = db.prepare(`INSERT INTO retention_clock VALUES (1, ?, ?, 0, ?)
    ON CONFLICT(slot) DO UPDATE SET highWallMs = excluded.highWallMs,
      ageMs = excluded.ageMs, uncertain = excluded.uncertain`);
  let priorMono;
  function observe() {
    const wall = now();
    const mono = monotonicNow();
    const previous = read.get() ?? { lastWallMs: wall, ageMs: wall, uncertain: null };
    const delta = wall - previous.lastWallMs;
    const elapsed = priorMono === undefined ? null : Math.max(0, Math.floor(mono - priorMono));
    priorMono = mono;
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
  function takeWarning() {
    return !!db.prepare("UPDATE retention_clock SET uncertain = 'backward-reported' WHERE uncertain = 'clock-backward'")
      .run().changes;
  }
  return { observe, takeWarning, state: () => read.get() };
}

function capacityError(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: "JOURNAL_CAPACITY" });
}

function openJournal({ root, vault, syncRoots, settings, now = Date.now, monotonicNow = () => performance.now() }) {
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

    db = openDurable(safeFile(directory, DB_NAME));
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA foreign_keys = ON;");
    // A new file gets the whole schema at once. A file at this name in another format is left as is.
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version !== FORMAT) {
      if (version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        throw new Error("Journal file is not in format " + FORMAT + "; it was left unchanged");
      }
      transaction(db, () => {
        db.exec(`
          CREATE TABLE retention_clock (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), highWallMs INTEGER NOT NULL,
            ageMs INTEGER NOT NULL, prunedBefore INTEGER NOT NULL, uncertain TEXT
          );
          CREATE TABLE retention_active (
            path TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES entries(seq) ON DELETE CASCADE,
            PRIMARY KEY (path, seq)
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
            unattestedEditor INTEGER NOT NULL DEFAULT 0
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
        db.exec("PRAGMA user_version = " + FORMAT);
      });
    }
    const pageSize = db.prepare("PRAGMA page_size").get().page_size;
    const maxPages = Math.floor(maxBytes / pageSize);
    const limit = db.prepare("PRAGMA max_page_count = " + maxPages).get().max_page_count;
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
    const active = db.prepare("SELECT seq FROM retention_active WHERE path = ? LIMIT 1");
    const pin = db.prepare("INSERT INTO retention_active(path, seq) VALUES (?, ?)");
    const movePins = db.prepare("UPDATE retention_active SET path = ? WHERE path = ?");
    const markReplaced = db.prepare(`UPDATE entries SET replacedMs = ?, replacedRetentionMs = ?
      WHERE seq IN (SELECT seq FROM retention_active WHERE path = ?)`);
    const markDeletion = db.prepare("UPDATE entries SET replacedMs = ?, replacedRetentionMs = ? WHERE seq = ?");
    const unpin = db.prepare("DELETE FROM retention_active WHERE path = ?");
    function replaceSave(name, at, ageMs) {
      markReplaced.run(at, ageMs, name);
      unpin.run(name);
    }
    function trackSave(entry, ageMs) {
      const { seq, path: name, fromPath, origin, event, sha256, capturedMs, contentSource } = entry;
      if (fromPath && (origin === "editor-save" || isAttributedMove(entry) || contentSource === "matched-relocation")) {
        const source = active.get(fromPath);
        if (source && fromPath !== name) movePins.run(name, fromPath);
        if (source || (sha256 && (origin === "editor-save" || contentSource === "matched-relocation"))) pin.run(name, seq);
      } else if (origin === "editor-save" && (sha256 || event === "delete")) {
        replaceSave(name, capturedMs, ageMs);
        if (event === "delete") markDeletion.run(capturedMs, ageMs, seq);
        else pin.run(name, seq);
      }
    }
    transaction(db, clock.observe);
    // Earlier journal and device files found beside this one. Each stays a notice until a person
    // handles it; handling it closes the notice (kept as history) and never touches the file.
    const earlierNotices = (() => {
      const found = [];
      for (const [folder, pattern, current] of [[root, EARLIER_DEVICE, DEVICE_NAME], [directory, EARLIER_JOURNAL, DB_NAME]]) {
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
    const writeBlob = db.prepare("INSERT OR IGNORE INTO blobs VALUES (?, coalesce(?, X''))");
    const repairBlob = db.prepare("UPDATE blobs SET bytes = coalesce(?, X'') WHERE sha256 = ?");
    const addEntry = db.prepare(`INSERT INTO entries
      (seq, deviceId, vaultId, path, fromPath, savedAt, capturedMs, sha256, size, previousSha256,
        origin, event, actorId, captureId, contentSource, localWrite, unattestedEditor)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const captured = db.prepare(`SELECT deviceId, actorId, vaultId, seq, path, savedAt, sha256, size,
      previousSha256, origin, event, fromPath, contentSource, localWrite FROM entries WHERE captureId = ?`);
    const latestAtPath = db.prepare(`SELECT seq, event, sha256, actorId, origin, localWrite, previousSha256, capturedMs, captureId, contentSource
      FROM entries WHERE path = ? ORDER BY seq DESC LIMIT 1`);
    const sameHeads = db.prepare("SELECT path FROM heads WHERE sha256 = ? AND path <> ? LIMIT 2");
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
    const pendingWithHash = db.prepare(`SELECT e.seq, e.path, e.sha256, e.size, e.capturedMs, d.readyMs
      FROM entries e JOIN live_deletions d ON d.seq = e.seq WHERE e.sha256 = ? LIMIT 2`);
    const nextDeletion = db.prepare("SELECT MIN(readyMs) AS readyMs FROM live_deletions");
    const latestMoveAway = db.prepare(`SELECT seq FROM entries WHERE fromPath = ?
      AND contentSource = 'matched-relocation' ORDER BY seq DESC LIMIT 1`);
    const checks = db.prepare(`SELECT e.seq, e.path, e.fromPath, e.capturedMs, e.sha256, e.origin, e.localWrite,
      p.preimageSeq, c.orderOnly, c.contentOnly
      FROM disappearance_checks c JOIN entries e ON e.seq = c.seq
      LEFT JOIN overwritten_preimages p ON p.seq = c.seq LEFT JOIN live_deletions d ON d.seq = c.seq
      WHERE d.seq IS NULL ORDER BY c.seq`);
    const finishCheck = db.prepare("DELETE FROM disappearance_checks WHERE seq = ?");
    const localHistory = db.prepare(`SELECT seq, deviceId, actorId, vaultId, path, fromPath, savedAt, event,
      CASE WHEN contentSource = 'matched-relocation' THEN 'editor-save' ELSE origin END AS origin,
      sha256, previousSha256, localWrite FROM entries
      WHERE (origin = 'editor-save' OR localWrite = 1 OR contentSource = 'matched-relocation')
        AND unattestedEditor = 0 AND seq < ? AND (path = ? OR fromPath = ?)`);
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
    const recentOpenLoss = `resolvedMs IS NULL AND (json_extract(report, '$.kind') IS NULL OR
      json_extract(report, '$.kind') <> 'verification-impossible')
      AND coalesce(notifiedAt, json_extract(report, '$.checkedAt')) BETWEEN ? AND ?`;
    const recentAlertedDeletions = db.prepare(`SELECT e.seq, e.path, e.sha256, e.size FROM entries e
      WHERE e.sha256 = ? AND e.event = 'delete' AND e.origin = 'external' AND e.localWrite = 0
      AND e.sha256 = e.previousSha256 AND e.path <> ?
      AND NOT EXISTS (SELECT 1 FROM entries later WHERE later.path = e.path AND later.seq > e.seq)
      AND EXISTS (SELECT 1 FROM disappearances d WHERE d.triggerSeq = e.seq AND ${recentOpenLoss})
      LIMIT 2`);
    const resolveRelocated = db.prepare(`UPDATE disappearances SET resolvedMs = ?, resolvedRetentionMs = ?, resolution = ?
      WHERE triggerSeq = ? AND ${recentOpenLoss}`);
    const lostBlob = db.prepare(`SELECT e.sha256 FROM disappearances d JOIN entries e ON e.seq = d.seq
      WHERE d.seq = ? AND (? IS NULL OR d.triggerSeq = ?)
        AND json_extract(d.report, '$.reasonCode') IS NOT 'preimage-unknown' LIMIT 1`);
    // Nothing saved is ever removed automatically: no entry, blob, alert or refusal. Rows are only
    // added; later facts change their metadata (replacement, proof, resolution). A full journal
    // refuses new captures and keeps every version. The one place that could release saved data
    // is releaseVersions, and it refuses while no release rule is qualified.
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
      transaction(db, clock.observe);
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
    // a sequence no write uses). Recording it never replaces the refusal.
    const INTEGRITY_TRIGGER = 0;
    const citingEntry = db.prepare(`SELECT deviceId, actorId, vaultId, seq, path, savedAt, event, origin, sha256
      FROM entries WHERE sha256 = ? ORDER BY seq LIMIT 1`);
    function restore(hash) {
      if (!hash) return null;
      const bytes = storedBlob.get(hash)?.bytes;
      try {
        return verifiedBytes(bytes, hash);
      } catch (error) {
        try {
          const entry = citingEntry.get(hash);
          if (entry) {
            record.run(entry.seq, INTEGRITY_TRIGGER, JSON.stringify({ kind: "verification-impossible",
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
    function recordRepair(hash, repairedSeq, repairedAt) {
      const entry = citingEntry.get(hash);
      const { changes } = record.run(entry.seq, INTEGRITY_TRIGGER, JSON.stringify({ kind: "verification-impossible",
        reasonCode: "blob-integrity", reason: "Stored bytes failed their SHA-256 check; they were repaired from an" +
          " identical new capture", ...entry, repairedSeq, repairedAt,
        checkedAt: new Date(now()).toISOString(), triggerSeq: INTEGRITY_TRIGGER }));
      if (!changes) noteRepair.run(repairedSeq, repairedAt, entry.seq, INTEGRITY_TRIGGER);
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

    function* checkSteps(reportError = () => {}) {
      for (const trigger of checks.all()) {
        yield;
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
              for (const finding of disappearanceSteps(candidates(), heads, restore, {
                beforeHeads, externalHistory: true, managed,
              })) {
                if (finding) findings.push(finding);
                yield;
              }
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
            const histories = new Map();
            const names = new Set(touched);
            for (const name of names) {
              for (const entry of localHistory.iterate(trigger.seq, name, name)) {
                histories.set(entry.seq, entry);
                names.add(entry.path);
                if (isAttributedMove(entry, trigger.contentOnly)) names.add(entry.fromPath);
              }
            }
            entries = [...histories.values()].sort((a, b) => a.seq - b.seq);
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
            for (const finding of disappearanceSteps(entries, heads, restore, {
              beforeHeads, managed, orderOnly: trigger.orderOnly, contentOnly: trigger.contentOnly,
              watch: entry => touched.has(entry.path) || touched.has(entry.fromPath),
            })) {
              if (finding) findings.push(finding);
              yield;
            }
          }
        } catch (error) {
          failure = error;
          const confirmed = new Set(findings.map(f => f.seq));
          const affected = entries.findLast(entry => entry.origin === "editor-save" &&
            !confirmed.has(entry.seq));
          if (affected) {
            const { deviceId, actorId, vaultId, seq, path, savedAt, event, sha256, fromPath } = affected;
            findings.push({ kind: "verification-impossible", reason: error.message,
              deviceId, actorId, vaultId, seq, path, savedAt, event, sha256, fromPath });
          } else if (findings.length) {
            findings[0].comparisonWarning = error.message;
          }
        }
        try {
          const checkedAt = new Date(now()).toISOString();
          transaction(db, () => {
            clock.observe();
            for (const finding of findings) {
              record.run(finding.seq, trigger.seq, JSON.stringify({ ...finding, checkedAt, triggerSeq: trigger.seq }));
            }
            finishCheck.run(trigger.seq);
          });
          if (failure) reportError({ path: trigger.path, message: failure.message, persisted: findings.length > 0 });
        } catch (error) {
          // Keep the queued trigger when the evidence itself could not be saved.
          reportError({ path: trigger.path, message: error.message });
        }
      }
      return [...unannounced.all().map(row => JSON.parse(row.report)),
        ...earlierNotices.open().filter(notice => !notice.notifiedAt)];
    }

    function checkDisappearances(reportError) {
      const steps = checkSteps(reportError);
      for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
    }

    function openDisappearances() {
      return [...opened.all().map(row => ({ ...JSON.parse(row.report), notifiedAt: row.notifiedAt })),
        ...earlierNotices.open()];
    }

    function closedDisappearances() {
      transaction(db, clock.observe);
      return [...closed.all().map(row => ({
        ...JSON.parse(row.report), notifiedAt: row.notifiedAt,
        resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution,
      })), ...earlierNotices.closed()];
    }

    function markNotified(items) {
      const notifiedAt = new Date(now()).toISOString();
      transaction(db, () => {
        clock.observe();
        for (const item of items) {
          const seq = item.seq ?? item;
          const triggerSeq = item.triggerSeq ?? null;
          if (triggerSeq !== null && triggerSeq <= EARLIER_ALERT) earlierNotices.acknowledge(notifiedAt, triggerSeq);
          else acknowledge.run(notifiedAt, seq, triggerSeq, triggerSeq);
        }
      });
    }

    const unresolvedFinding = db.prepare(`SELECT report, triggerSeq FROM disappearances
      WHERE seq = ? AND triggerSeq = ? AND resolvedMs IS NULL`);
    const activePath = db.prepare(`SELECT a.path FROM retention_active a WHERE a.seq = ?
      AND NOT EXISTS (SELECT 1 FROM retention_active other JOIN entries e ON other.seq = e.seq
        WHERE other.path = a.path AND other.seq <> a.seq AND e.event <> 'rename')`);
    function releaseIgnoredSave(seq, triggerSeq, at, ageMs) {
      const row = unresolvedFinding.get(seq, triggerSeq);
      const owner = row && activePath.get(seq);
      if (!owner) return;
      const finding = JSON.parse(row.report);
      if (finding.kind === "verification-impossible" || journalPath(finding.path) !== owner.path) return;
      // The note must still be absent at its tracked path. A newer save,
      // restoration or recognized move can make an old deletion alert stale.
      if (head.get(owner.path)) return;
      replaceSave(owner.path, at, ageMs);
    }

    function resolveDisappearance(seq, triggerSeq, reason) {
      resolveDisappearances([{ seq, triggerSeq }], reason);
    }

    function resolveDisappearances(findings, reason) {
      if (reason !== "ignored" && reason !== "restored") throw new Error("Unknown alert resolution");
      transaction(db, () => {
        const { ageMs } = clock.observe();
        const at = now();
        for (const { seq, triggerSeq } of findings) {
          if (triggerSeq <= EARLIER_ALERT) {
            earlierNotices.resolve(at, reason, triggerSeq);
            continue;
          }
          if (reason === "ignored") releaseIgnoredSave(seq, triggerSeq, at, ageMs);
          resolve.run(at, ageMs, reason, seq, triggerSeq);
        }
      });
    }

    function restoreDisappearance(seq, triggerSeq = null) {
      return restore(lostBlob.get(seq, triggerSeq, triggerSeq)?.sha256);
    }

    function watchedPaths() {
      const paths = new Set();
      for (const row of watched.iterate()) {
        if (isAttributedMove(row) && !paths.has(row.fromPath)) continue;
        if (isNote(row.path)) paths.add(row.path);
        if (isNote(row.fromPath)) paths.add(row.fromPath);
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

    function reconcileRelocation(source, destination, bytes) {
      if (!bytes || head.get(journalPath(destination)) || head.get(journalPath(source))?.sha256 !== sha256(bytes)) return false;
      append({ path: destination, fromPath: source, origin: "external", event: "rename",
        matchedRelocation: true, bytes, observedMs: now() });
      return true;
    }

    function reconcile(name, bytes) {
      const expected = head.get(journalPath(name))?.sha256 ?? null;
      if (expected === (bytes === null ? null : sha256(bytes))) return;
      append({ path: name, origin: "external", event: bytes === null ? "delete" : expected ? "modify" : "create",
        bytes, observedMs: now() });
    }

    function liveRelocation({ path: source, event, origin, observedMs, bytes, gapOnly, snapshotFailed }) {
      if (event !== "delete" || origin !== "external" || gapOnly || snapshotFailed) return null;
      const expected = reconciliationHead(source, true);
      if (!expected || expected.size === undefined || (bytes != null && sha256(bytes) !== expected.sha256)) return null;
      if (pendingWithHash.get(expected.sha256)) return null;
      return relocationDestination(journalPath(source), expected, observedMs - RELOCATION_WINDOW_MS, observedMs);
    }

    function relocationDestination(source, expected, earliest, latest) {
      const candidates = sameHeads.all(expected.sha256, source);
      if (candidates.length !== 1) return null;
      const destination = candidates[0].path;
      const created = latestAtPath.get(destination);
      if (created?.event !== "create" || created.origin !== "external" || created.localWrite ||
          created.previousSha256 !== null || created.capturedMs < earliest || created.capturedMs > latest) return null;
      return { destination, ...expected };
    }

    function lateRelocation(entry) {
      if (entry?.event !== "create" || entry.origin !== "external" || entry.localWrite ||
          entry.previousSha256 || pendingWithHash.get(entry.sha256) ||
          latestAtPath.get(entry.path)?.seq !== entry.seq) return null;
      const observedMs = Date.parse(entry.savedAt);
      const since = new Date(observedMs - RELOCATION_WINDOW_MS).toISOString();
      const candidates = recentAlertedDeletions.all(entry.sha256, entry.path, since, entry.savedAt);
      if (candidates.length !== 1) return null;
      const [deletion] = candidates;
      if ((latestMoveAway.get(deletion.path)?.seq ?? 0) > deletion.seq) return null;
      const candidate = relocationDestination(deletion.path, deletion, observedMs, observedMs);
      return candidate && { ...candidate, deletion, lateArrival: { since, arrival: entry.savedAt } };
    }

    function canSettleDeletion(deletion) {
      return !head.get(deletion.path) && latestAtPath.get(deletion.path)?.seq === deletion.seq &&
        pendingWithHash.all(deletion.sha256).length === 1;
    }

    function pendingRelocation(deletion) {
      if (!canSettleDeletion(deletion)) return null;
      return relocationDestination(deletion.path, { sha256: deletion.sha256, size: deletion.size },
        deletion.capturedMs, deletion.readyMs);
    }

    function reconcilePendingRelocation(deletion, destination, bytes) {
      if (!bytes || !canSettleDeletion(deletion) || head.get(journalPath(destination)) ||
          sameHeads.get(deletion.sha256, deletion.path) || sha256(bytes) !== deletion.sha256) return false;
      append({ path: destination, fromPath: deletion.path, origin: "external", event: "rename", bytes,
        observedMs: now(), matchedRelocation: true, matchedDeletion: deletion });
      return true;
    }

    function append(input) {
      const { event: inputEvent, observedMs, bytes, skipIfSame, captureId = null, snapshotFailed, gapOnly,
        matchedRelocation, matchedDeletion, lateArrival, waitForRelocation } = input;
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
      try {
        return transaction(db, () => {
          const { ageMs } = clock.observe();
          // A worker can die after COMMIT but before sending its receipt.
          const prior = captureId && captured.get(captureId);
          if (prior) {
            const { fromPath, contentSource, localWrite, ...entry } = prior;
            if (localWrite) entry.actorId = "unknown";
            return { ...entry, ...(localWrite ? { localWrite: true } : {}), ...(fromPath !== null ? { fromPath } : {}),
              ...(contentSource !== null ? { contentSource } : {}) };
          }
          const source = inputSource === null ? null : journalPath(inputSource, true);
          const name = journalPath(inputPath, true);
          const sameFile = inputEvent === "rename" && source === name;
          const event = sameFile ? "modify" : inputEvent;
          const fromPath = sameFile ? null : source;
          const checkPreimage = input.preimageUnknown === true && (event === "modify" || event === "create");
          const previous = head.get(fromPath ?? name)?.sha256 ?? matchedDeletion?.sha256 ?? null;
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
          if (gapOnly && ((!previousSha256 && !firstPreimage) || previousSha256 === digest)) return null;
          if (skipIfSame && digest && previousSha256 === digest) {
            const latest = latestAtPath.get(name);
            if (latest?.sha256 === digest && (event !== "create" || latest.event === "create")) return null;
          }
          if (db.prepare("PRAGMA page_count").get().page_count > maxPages) {
            throw capacityError("Journal capacity is below the retained data size");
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
            const { changes } = writeBlob.run(digest, bytes);
            if (!changes && sha256(storedBlob.get(digest)?.bytes ?? Buffer.alloc(0)) !== digest) {
              repairBlob.run(bytes, digest);
              repaired = true;
            }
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
          addEntry.run(seq, deviceId, vaultId, name, fromPath, savedAt, observedMs,
            hash, size, previousSha256, origin, event, localWrite ? localActor : actorId, captureId,
            contentSource, Number(localWrite), Number(origin === "editor-save" && Boolean(input.unattestedEditor)));
          if (repaired) recordRepair(digest, seq, savedAt);
          if (unknownPreimage) {
            record.run(seq, seq, JSON.stringify({
              kind: "verification-impossible", reasonCode: "preimage-unknown",
              deviceId, vaultId, actorId: localWrite ? localActor : actorId, seq, triggerSeq: seq, path: name, event,
              savedAt, checkedAt: new Date(now()).toISOString(), sha256: null,
            }));
          }
          trackSave({ seq, path: name, fromPath, origin, event, sha256: hash, capturedMs: observedMs,
            contentSource, localWrite, previousSha256 }, ageMs);
          if (event === "delete") clearHead.run(name);
          else {
            if (fromPath !== null) clearHead.run(fromPath);
            setHead.run(name, hash);
          }
          const scan = (origin === "external" && !localWrite) ||
            (origin === "editor-save" && latest?.origin === "editor-save" && latest.actorId !== actorId);
          if (matchedDeletion) finishCheck.run(matchedDeletion.seq);
          if (lateArrival) resolveRelocated.run(now(), ageMs, "identical content found in " + name,
            matchedDeletion.seq, lateArrival.since, lateArrival.arrival);
          // A stable pre-read can be deduplicated against an external version
          // the watcher already captured. Use that live entry for the same check.
          const ownPreimage = input.preimageCaptureId && captured.get(input.preimageCaptureId);
          const preimage = (ownPreimage?.path === name ? ownPreimage : undefined) ??
            ((input.preimageCaptureId || verified || observedChange) && latest?.sha256 === previousSha256 ? latest : null);
          const displaysPreimage = origin === "editor-save" && preimage?.sha256 === input.editorBaseSha256;
          const overwritesPreimage = !displaysPreimage && preimage?.contentSource !== "observed-before-first-write" &&
            preimage?.event !== "delete" && preimage?.sha256 && hash && preimage.sha256 !== hash &&
            possibleExternalHistory.get(name, preimage.seq);
          const editorBase = input.editorBaseSha256;
          const uncertainEditor = origin === "editor-save" && event === "modify" && previousSha256 &&
            (input.unattestedEditor || (editorBase && editorBase !== previousSha256));
          let contentOnly = !scan && (localWrite && !input.intentionalLocal && (event === "modify" || event === "delete") || uncertainEditor);
          if (contentOnly && uncertainEditor && editorBase && !input.unattestedEditor) {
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
          const watchSave = (scan || orderOnly || contentOnly) && [name, fromPath].some(target =>
            target && localHistory.get(seq, target, target));
          if (!matchedRelocation && (overwritesPreimage || watchSave)) {
            queueCheck.run(seq, Number(Boolean(orderOnly && watchSave)), Number(Boolean(contentOnly && watchSave)));
            if (overwritesPreimage) queuePreimage.run(seq, preimage.seq);
            if (waitForRelocation && event === "delete" && !gapOnly && !snapshotFailed &&
                previousSha256 && hash === previousSha256) holdDeletion.run(seq, observedMs + LIVE_DELETION_WAIT_MS);
          }
          return { deviceId, actorId, vaultId, seq, path: name, savedAt, sha256: hash, size,
            previousSha256, origin, event, ...(localWrite ? { localWrite: true } : {}), ...(fromPath !== null ? { fromPath } : {}),
            ...(contentSource !== null ? { contentSource } : {}) };
        });
      } catch (error) {
        if (error.errcode === 13) throw capacityError("Journal is full; retained versions were preserved", error);
        throw error;
      }
    }

    return { append, prune, releaseVersions, retentionStatus: () => clock.state().uncertain, takeClockWarning: () => transaction(db, clock.takeWarning), checkDisappearances, checkSteps, openDisappearances, closedDisappearances, markNotified,
      resolveDisappearance, resolveDisappearances, restoreDisappearance, watchedPaths, reconcile, reconciliationHead, reconcileRelocation,
      liveRelocation, pendingRelocation, lateRelocation, canSettleDeletion, reconcilePendingRelocation,
      unreadablePaths: () => unreadable.all().map(row => row.path),
      rememberUnreadable: name => rememberUnreadable.run(name).changes > 0,
      forgetUnreadable: name => forgetUnreadable.run(name),
      pendingDeletions: (until = Number.MAX_SAFE_INTEGER) => pendingDeletions.all(until),
      knownHeadPaths: () => new Set(db.prepare("SELECT path FROM heads").all().map(row => row.path)),
      deletionForHash: hash => {
        const matches = pendingWithHash.all(hash);
        return matches.length === 1 ? matches[0] : null;
      },
      nextDeletion: () => nextDeletion.get().readyMs,
      releaseDeletion: seq => releaseDeletion.run(seq),
      directory, close() {
        try { transaction(db, clock.observe); }
        finally { try { db.close(); } finally { device.close(); } }
      } };
  } catch (error) {
    db?.close();
    device.close();
    throw error;
  }
}

module.exports = { DB_NAME, DEVICE_NAME, FORMAT, openJournal };
