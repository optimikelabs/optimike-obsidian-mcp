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
// Pages above maxBytes that only a capture refusal may use, so the refusal itself is durable.
// Not a capacity margin: when it is exhausted, the saturation marker below still records the refusal.
const REFUSAL_RESERVE_PAGES = 8;
// The journal file names its format. There is no in-place upgrade: a journal or device file left
// by an earlier build (another name below) is never opened for writing, upgraded, moved or removed.
// It stays byte for byte where it is, reader.cjs reads it (--file), and a lasting notice names it.
// A new journal in this format starts beside it.
const FORMAT = 4;
const DB_NAME = "journal-format-" + FORMAT + ".sqlite";
const DEVICE_NAME = "device-format-1.sqlite";
const EARLIER_JOURNAL = /^journal(?:-format-\d+)?\.sqlite$/;
const EARLIER_DEVICE = /^device(?:-format-\d+)?\.sqlite$/;
// Synthetic identity of a notice about an earlier file: seq 0, triggerSeq EARLIER_ALERT - id.
const EARLIER_ALERT = -1_000_000_000_000;
// Synthetic identity of the alerts a full journal could only count in its saturation marker.
const UNRECORDED_ALERT = -999_999_999_999;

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
    // Saturation marker: columns of the one retention_clock row, always updated in place.
    const marker = db.prepare(`SELECT refusedMs, refusedPages, fullMs, unrecorded, unrecordedNotified, unrecordedNotifiedAt,
      unrecordedHandled, unrecordedResolvedMs, unrecordedResolution, unrecordedRefusal, unrecordedIntegrity
      FROM retention_clock WHERE slot = 1`);
    const markRefused = db.prepare("UPDATE retention_clock SET refusedMs = ?, refusedPages = ? WHERE slot = 1");
    const markFull = db.prepare("UPDATE retention_clock SET fullMs = ? WHERE slot = 1");
    const clearFull = db.prepare("UPDATE retention_clock SET fullMs = NULL WHERE slot = 1 AND fullMs IS NOT NULL");
    const clearMarks = db.prepare(`UPDATE retention_clock SET refusedMs = NULL, refusedPages = NULL, fullMs = NULL
      WHERE slot = 1 AND (refusedMs IS NOT NULL OR fullMs IS NOT NULL)`);
    // Each report keeps n, the count it was given, so a later handling covers it and no more.
    const countUnrecorded = db.prepare(`UPDATE retention_clock SET unrecorded = unrecorded + 1,
      unrecordedRefusal = CASE WHEN ?1 = 'refusal' THEN json_set(?2, '$.n', unrecorded + 1) ELSE unrecordedRefusal END,
      unrecordedIntegrity = CASE WHEN ?1 = 'integrity' THEN json_set(?2, '$.n', unrecorded + 1) ELSE unrecordedIntegrity END
      WHERE slot = 1`);
    const acknowledgeUnrecorded = db.prepare(`UPDATE retention_clock SET unrecordedNotified = unrecorded,
      unrecordedNotifiedAt = ? WHERE slot = 1 AND unrecordedNotified < unrecorded`);
    const resolveUnrecorded = db.prepare(`UPDATE retention_clock SET unrecordedHandled = unrecorded,
      unrecordedResolvedMs = ?1, unrecordedResolution = ?2 WHERE slot = 1 AND unrecordedHandled < unrecorded`);
    // The limit (or the disk) stopped the journal from recording a check, a verdict or a clock
    // sample: its guarantees are not assured until a later write fits. Recorded in place in the
    // saturation marker (fullMs), so a restart keeps it; kept in memory too, in case even that fails.
    let storageFull = false;
    const noteFull = error => {
      if (error?.errcode !== 13 && error?.code !== "JOURNAL_CAPACITY") return;
      storageFull = true;
      try { markFull.run(now()); } catch { /* the in-memory flag still saturates this session */ }
    };
    // The clock sample is the only write when the journal opens, prunes, lists closed alerts or
    // closes. A full disk refuses it: the journal stays open to read and reports itself saturated.
    function sampleClock() {
      try {
        transaction(db, clock.observe);
      } catch (error) {
        if (error.errcode !== 13) throw error;
        noteFull(error);
      }
    }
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
    //                          the sense. It never authorizes a release on its own;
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
        if (origin === "editor-save" || isAttributedMove(entry) || contentSource === "matched-relocation") {
          s.movePins.run(name, fromPath);
          const deletion = contentSource === "matched-relocation" && priorAtPath.get(fromPath, seq);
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
        origin, event, actorId, captureId, contentSource, localWrite, unattestedEditor, editorBaseSha256, knowingProof)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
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
    function restore(hash) {
      if (!hash) return null;
      const bytes = storedBlob.get(hash)?.bytes;
      try {
        return verifiedBytes(bytes, hash);
      } catch (error) {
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
    function recordRepair(hash, repairedSeq, repairedAt) {
      const entry = citingEntry.get(hash);
      const { changes } = record.run(entry.seq, INTEGRITY_TRIGGER, JSON.stringify({ kind: "verification-impossible",
        reasonCode: "blob-integrity", reason: "Stored bytes failed their SHA-256 check; they were repaired from an" +
          " identical new capture", ...entry, repairedSeq, repairedAt,
        checkedAt: new Date(now()).toISOString(), triggerSeq: INTEGRITY_TRIGGER }));
      if (!changes) noteRepair.run(repairedSeq, repairedAt, entry.seq, INTEGRITY_TRIGGER);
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
    const readPrepared = planId => hasPrepared.get() ? db.prepare(`SELECT planId, vaultId, path, sha256, size,
      preparedMs, afterSeq, publishedSeq, integrity FROM prepared_versions WHERE planId = ?`).get(planId) : undefined;
    const firstAfter = db.prepare("SELECT seq, event, sha256 FROM entries WHERE path = ? AND seq > ? ORDER BY seq LIMIT 1");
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
    function preparedReceipt({ planId, vaultId: id, path: name, sha256: hash, size, preparedMs }) {
      return { planId, vaultId: id, path: name, sha256: hash, size, preparedAt: new Date(preparedMs).toISOString() };
    }
    function preparePublication({ planId, vaultId: planVault = vaultId, path: requested, bytes, sha256: expected, observedMs = now() }) {
      if (typeof planId !== "string" || !planId) throw new Error("A prepared version names its plan");
      const inputPath = notePath(requested);
      if (!isNote(inputPath) || bytes == null) throw new Error("Capture does not contain Markdown bytes");
      const digest = sha256(bytes);
      const wanted = expected ?? digest;
      const mismatch = () => Object.assign(new Error("The bytes given do not match the plan's digest; nothing was kept"),
        { code: "PREPARED_BYTES_MISMATCH" });
      let result;
      try {
        result = transaction(db, () => {
          clock.observe();
          db.exec(`CREATE TABLE IF NOT EXISTS prepared_versions (planId TEXT PRIMARY KEY, vaultId TEXT NOT NULL,
            path TEXT NOT NULL, sha256 TEXT NOT NULL REFERENCES blobs(sha256), size INTEGER NOT NULL,
            preparedMs INTEGER NOT NULL, afterSeq INTEGER NOT NULL, publishedSeq INTEGER REFERENCES entries(seq),
            integrity TEXT)`);
          const name = journalPath(inputPath, true);
          const row = readPrepared(planId);
          if (planVault !== vaultId || (row && (row.path !== name || row.sha256 !== wanted))) {
            throw conflictError("Plan " + planId + " already names another request; nothing was written");
          }
          const intact = digest === wanted;
          if (!row) {
            if (!intact) throw mismatch();
            writeBlob.run(wanted, bytes);
            db.prepare(`INSERT INTO prepared_versions (planId, vaultId, path, sha256, size, preparedMs, afterSeq)
              VALUES (?, ?, ?, ?, ?, ?, (SELECT coalesce(MAX(seq), 0) FROM entries))`)
              .run(planId, vaultId, name, wanted, bytes.byteLength, observedMs);
          }
          const refused = checkPrepared(readPrepared(planId), intact ? bytes : null);
          return { refused: refused ?? (intact ? null : mismatch()) };
        });
      } catch (error) {
        if (error.errcode === 13) throw capacityError("Journal is full; the prepared version was not kept", error);
        throw error;
      }
      if (result.refused) throw result.refused;
      // The receipt is given only once the copy is read back with the plan's digest.
      verifiedBytes(storedBlob.get(wanted)?.bytes, wanted);
      return preparedReceipt(readPrepared(planId));
    }
    function preparedStatus(planId) {
      const row = readPrepared(planId);
      if (!row) return null;
      const stored = storedBlob.get(row.sha256)?.bytes;
      const copy = stored != null && sha256(stored) === row.sha256 ? "intact" : "failed";
      let state = "published";
      if (row.publishedSeq === null) {
        const first = firstAfter.get(row.path, row.afterSeq);
        state = !first ? "prepared" : (first.event === "create" || first.event === "modify") && first.sha256 === row.sha256 &&
          !db.prepare("SELECT 1 FROM prepared_versions WHERE publishedSeq = ?").get(first.seq) ? "observed" : "diverged";
      }
      return { ...preparedReceipt(row), state, copy, ...(row.publishedSeq !== null ? { publishedSeq: row.publishedSeq } : {}),
        ...(row.integrity ? { integrity: JSON.parse(row.integrity) } : {}) };
    }
    function publicationOf(seq) {
      const row = hasPrepared.get() && db.prepare("SELECT planId FROM prepared_versions WHERE publishedSeq = ?").get(seq);
      return row ? preparedStatus(row.planId) : null;
    }
    // bytes: the file as the server reads it now in the vault (null when absent, undefined unread).
    function confirmPublication({ planId, bytes }) {
      const row = readPrepared(planId);
      if (!row) throw Object.assign(new Error("No prepared version for plan " + planId + ": no effect may start"), { code: "PREPARED_UNKNOWN" });
      const matching = bytes != null && sha256(bytes) === row.sha256 ? bytes : null;
      // A publication the journal has not observed yet is recorded like any reconciliation.
      if (row.publishedSeq === null && matching && !firstAfter.get(row.path, row.afterSeq)) reconcile(row.path, matching);
      const result = transaction(db, () => {
        clock.observe();
        const current = readPrepared(planId);
        const refused = checkPrepared(current, matching);
        if (refused) return { refused };
        if (current.publishedSeq === null && preparedStatus(planId).state === "observed") {
          db.prepare("UPDATE prepared_versions SET publishedSeq = ? WHERE planId = ? AND publishedSeq IS NULL")
            .run(firstAfter.get(current.path, current.afterSeq).seq, planId);
        }
        return {};
      });
      if (result.refused) throw result.refused;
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
    function* preservationVerdicts(reportError) {
      // Verdicts depend only on immutable bytes: they are stored in batches, never across a yield.
      let batch = [];
      const store = () => {
        const settled = batch;
        batch = [];
        try {
          transaction(db, () => {
            for (const [proof, pair] of settled) settleProof.run(proof, pair.seq, pair.replacedBySeq);
            clearFull.run();
          });
          storageFull = false;
          return true;
        } catch (error) {
          noteFull(error);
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
    function* checkSteps(reportError = () => {}) {
      for (const trigger of checks.all()) {
        if (failedChecks.has(trigger.seq)) continue;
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
            yield* judge(disappearanceSteps(entries, heads, restore, {
              beforeHeads, managed, orderOnly: trigger.orderOnly, contentOnly: trigger.contentOnly,
              watch: entry => touched.has(entry.path) || touched.has(entry.fromPath),
            }), findings);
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
              const copy = !finding.kind && finding.sha256 && laterCopy.get(finding.path, trigger.seq, finding.sha256);
              const recovered = copy ? { recoveredAt: copy.savedAt, recoveredSeq: copy.seq } : {};
              record.run(finding.seq, trigger.seq, JSON.stringify({ ...finding, checkedAt, triggerSeq: trigger.seq, ...recovered }));
            }
            if (!failure) finishCheck.run(trigger.seq);
          });
          if (failure) {
            failedChecks.add(trigger.seq);
            reportError({ path: trigger.path, message: failure.message, persisted: findings.length > 0 });
          }
        } catch (error) {
          // Keep the queued trigger when the evidence itself could not be saved.
          noteFull(error);
          reportError({ path: trigger.path, message: error.message });
        }
      }
      yield* preservationVerdicts(reportError);
      return [...unannounced.all().map(row => withDeletion(JSON.parse(row.report))),
        ...refusals.all().filter(row => !row.notifiedAt).map(refusalFinding),
        ...unrecordedAlerts().filter(alert => !alert.notifiedAt),
        ...earlierNotices.open().filter(notice => !notice.notifiedAt)];
    }

    function checkDisappearances(reportError) {
      const steps = checkSteps(reportError);
      for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
    }

    function openDisappearances() {
      return [...opened.all().map(row => withDeletion({ ...JSON.parse(row.report), notifiedAt: row.notifiedAt })),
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
        for (const item of items) {
          const seq = item.seq ?? item;
          const triggerSeq = item.triggerSeq ?? null;
          if (triggerSeq === UNRECORDED_ALERT) acknowledgeUnrecorded.run(notifiedAt);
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
        // Neither resolution replaces the saved version: it keeps its own retention.
        for (const { seq, triggerSeq } of findings) {
          if (triggerSeq === UNRECORDED_ALERT) resolveUnrecorded.run(at, reason);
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
        const at = now();
        db.prepare(`UPDATE entries SET replacedMs = ?1, replacedRetentionMs = ?2,
            replacedBySeq = ?3, retentionProof = 'deletion-confirmed'
          WHERE seq IN (SELECT seq FROM retention_active WHERE detached = ?3) OR (seq = ?3 AND event = 'delete')`)
          .run(at, ageMs, deletionSeq);
        const { changes } = db.prepare("DELETE FROM retention_active WHERE detached = ?").run(deletionSeq);
        db.prepare(`UPDATE disappearances SET resolvedMs = ?, resolvedRetentionMs = ?, resolution = 'deletion-confirmed'
          WHERE triggerSeq = ? AND resolvedMs IS NULL`).run(at, ageMs, deletionSeq);
        return changes;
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

    // A refused capture is an open alert with no saved bytes, kept until it is handled.
    // Its synthetic identity (seq 0, negative triggerSeq) never matches a journal entry.
    // Its table is created by the first refusal, inside the reserve.
    // A person handling it closes the refusal (resolvedMs); the row stays as history.
    const hasRefusals = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'capture_refusals'");
    const refusals = { all: () => hasRefusals.get()
      ? db.prepare("SELECT id, path, origin, event, lastMs, count, notifiedAt FROM capture_refusals WHERE resolvedMs IS NULL ORDER BY id").all() : [] };
    const closedRefusals = () => hasRefusals.get()
      ? db.prepare(`SELECT id, path, origin, event, lastMs, count, notifiedAt, resolvedMs, resolution FROM capture_refusals
        WHERE resolvedMs IS NOT NULL ORDER BY resolvedMs DESC, id`).all() : [];
    const acknowledgeRefusal = { run: (at, id) => hasRefusals.get() &&
      db.prepare("UPDATE capture_refusals SET notifiedAt = ? WHERE id = ? AND notifiedAt IS NULL").run(at, id) };
    function refusalTable() {
      db.exec(`CREATE TABLE IF NOT EXISTS capture_refusals (id INTEGER PRIMARY KEY, path TEXT NOT NULL,
        origin TEXT NOT NULL, event TEXT NOT NULL, lastMs INTEGER NOT NULL, count INTEGER NOT NULL, notifiedAt TEXT,
        resolvedMs INTEGER, resolution TEXT)`);
    }
    function refusalFinding({ id, path, origin, event, lastMs, count, notifiedAt }) {
      return { kind: "verification-impossible", reasonCode: "journal-capacity",
        reason: "Save journal is full: " + count + (count === 1 ? " version was" : " versions were") +
          " not copied, and other notes may also have uncopied versions." +
          " Increase maxBytes in settings.json or free disk space, then reload the plugin.",
        seq: 0, triggerSeq: -id, path, origin, event, savedAt: new Date(lastMs).toISOString(), sha256: null, notifiedAt };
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
      try {
        record.run(seq, INTEGRITY_TRIGGER, report);
        return;
      } catch (error) {
        if (error.errcode !== 13) throw error;
      }
      if (inReserve(() => record.run(seq, INTEGRITY_TRIGGER, report))) return;
      const { path: name, sha256: digest, savedAt, origin, event } = JSON.parse(report);
      countUnrecorded.run("integrity", JSON.stringify({ path: name.slice(0, 512), sha256: digest, savedAt, origin, event }));
    }
    // A refusal is recorded in the reserve. When the reserve is exhausted (for instance by refusals
    // already handled, which stay as history), the marker counts it in place: a restart still finds
    // the journal saturated, with an open alert. Returns whether the refusal has its own row.
    function recordRefusal(input) {
      const name = journalPath(input.path);
      const origin = input.origin === "local" ? "external" : input.origin;
      try {
        if (inReserve(() => transaction(db, () => {
          refusalTable();
          markRefused.run(input.observedMs, maxPages);
          // A refusal after a handled one opens a new alert; the handled one stays as history.
          if (!db.prepare(`UPDATE capture_refusals SET origin = ?, event = ?, lastMs = ?, count = count + 1,
            notifiedAt = NULL WHERE path = ? AND resolvedMs IS NULL`).run(origin, input.event, input.observedMs, name).changes) {
            db.prepare("INSERT INTO capture_refusals (path, origin, event, lastMs, count) VALUES (?, ?, ?, ?, 1)")
              .run(name, origin, input.event, input.observedMs);
          }
        }))) return true;
      } catch { /* counted in the marker below */ }
      try {
        transaction(db, () => {
          markRefused.run(input.observedMs, maxPages);
          countUnrecorded.run("refusal", JSON.stringify({ path: name.slice(0, 512), origin, event: input.event,
            savedAt: new Date(input.observedMs).toISOString() }));
        });
      } catch { /* the refusal still reaches the interface through the thrown error; this session stays saturated */ }
      return false;
    }

    // At the size limit a capture is refused: nothing is freed to make room. The refusal becomes
    // a persistent alert and every retained version stays.
    let refusedSinceCapture = false;
    function append(input) {
      try {
        return accepted(appendOnce(input));
      } catch (error) {
        if (error.code !== "JOURNAL_CAPACITY") throw error;
        refusedSinceCapture = true;
        error.persisted = recordRefusal(input);
        throw error;
      }
    }
    function accepted(entry) {
      if (entry) refusedSinceCapture = storageFull = false;
      return entry;
    }

    // Saturated while a refusal or a counted alert is unhandled, since a refused capture until a
    // capture fits or maxBytes grows, while the limit stopped a check or verdict from being recorded,
    // or while the file uses more pages than maxBytes allows. Each of these is read from the file, so
    // a restart finds a full journal saturated again; the reserve size plays no part. The plugin
    // refuses agent writes while it is saturated; captures of human saves never wait on it.
    function capacityStatus() {
      const count = refusals.all().length;
      const m = marker.get();
      const pages = db.prepare("PRAGMA page_count").get().page_count;
      const overLimit = pages - db.prepare("PRAGMA freelist_count").get().freelist_count > maxPages;
      const refused = refusedSinceCapture || (m.refusedMs !== null && maxPages <= m.refusedPages);
      const unrecorded = m.unrecorded - m.unrecordedHandled;
      const full = storageFull || m.fullMs !== null;
      return { saturated: count > 0 || unrecorded > 0 || refused || full || overLimit, refusals: count, unrecorded,
        refused, overLimit, storageFull: full, usedBytes: pages * pageSize, maxBytes };
    }

    function appendOnce(input) {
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
        const result = transaction(db, () => {
          const { ageMs } = clock.observe();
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
          // Pages a recorded refusal took from the reserve do not block later captures.
          if (db.prepare("PRAGMA page_count").get().page_count > maxPages + REFUSAL_RESERVE_PAGES) {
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
          clearMarks.run();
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
          const watchSave = (scan || orderOnly || contentOnly) && [name, fromPath].some(target =>
            target && localHistory.get(seq, target, target));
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
        return result;
      } catch (error) {
        if (error.errcode === 13) throw capacityError("Journal is full; retained versions were preserved", error);
        throw error;
      }
    }

    return { append, prune, releaseVersions, capacityStatus, unconfirmedDeletions, confirmDeletion, retentionStatus: () => clock.state().uncertain, takeClockWarning: () => transaction(db, clock.takeWarning), checkDisappearances, checkSteps, openDisappearances, closedDisappearances, markNotified,
      resolveDisappearance, resolveDisappearances, restoreDisappearance, watchedPaths, reconcile, reconciliationHead, reconcileRelocation,
      liveRelocation, pendingRelocation, lateRelocation, canSettleDeletion, reconcilePendingRelocation,
      preparePublication, confirmPublication, preparedStatus, publicationOf,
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
        try { sampleClock(); }
        finally { try { db.close(); } finally { device.close(); } }
      } };
  } catch (error) {
    db?.close();
    device.close();
    throw error;
  }
}

module.exports = { DB_NAME, DEVICE_NAME, FORMAT, openJournal };
