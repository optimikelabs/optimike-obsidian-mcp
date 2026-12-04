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
const REFUSAL_RESERVE_PAGES = 8;
// Pages above maxBytes the one-time upgrade at open may use, so a full journal still upgrades:
// a quarter of the limit, at least this many pages. Rebuilt pins measured 3 to 13 percent of
// full journals of small notes. Without enough room, the journal opens to read with an alert.
const MIGRATION_MIN_PAGES = 16;
const DB_NAME = "journal.sqlite";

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
  const device = openDurable(safeFile(root, "device.sqlite"));
  let db;
  try {
    device.exec(`
      CREATE TABLE IF NOT EXISTS device (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        id TEXT NOT NULL, seq INTEGER NOT NULL
      );`);
    device.prepare("INSERT OR IGNORE INTO device (slot, id, seq) VALUES (1, ?, 0)").run(randomUUID());
    transaction(device, () => {
      if (!device.prepare("PRAGMA table_info(device)").all().some(column => column.name === "actorId")) {
        device.exec("ALTER TABLE device ADD COLUMN actorId TEXT");
      }
      device.prepare("UPDATE device SET actorId = ? WHERE slot = 1 AND actorId IS NULL").run(randomUUID());
    });
    const localActor = configuredActor ?? device.prepare("SELECT actorId FROM device WHERE slot = 1").get().actorId;
    const nextSequence = device.prepare("UPDATE device SET seq = seq + 1 WHERE slot = 1 RETURNING id, seq");

    db = openDurable(safeFile(directory, DB_NAME));
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA foreign_keys = ON;");
    const pageSize = db.prepare("PRAGMA page_size").get().page_size;
    const maxPages = Math.floor(maxBytes / pageSize);
    db.prepare("PRAGMA max_page_count = " + (maxPages + Math.max(MIGRATION_MIN_PAGES, Math.ceil(maxPages / 4)))).get();
    // A full journal that cannot finish its upgrade keeps its history readable and records nothing.
    let upgradeBlocked = null;
    function blockUpgrade(error) {
      if (error.errcode !== 13) throw error;
      upgradeBlocked ??= error.message;
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS retention_clock (
        slot INTEGER PRIMARY KEY CHECK (slot = 1), highWallMs INTEGER NOT NULL,
        ageMs INTEGER NOT NULL, prunedBefore INTEGER NOT NULL, uncertain TEXT
      );
      CREATE TABLE IF NOT EXISTS retention_active (
        path TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES entries(seq) ON DELETE CASCADE,
        PRIMARY KEY (path, seq)
      );
      CREATE INDEX IF NOT EXISTS retention_active_seq ON retention_active(seq);
      CREATE TABLE IF NOT EXISTS retention_policy (slot INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS retention_unreadable (path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS heads (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (
        seq INTEGER PRIMARY KEY, deviceId TEXT NOT NULL, vaultId TEXT NOT NULL,
        path TEXT NOT NULL, fromPath TEXT, savedAt TEXT NOT NULL, capturedMs INTEGER NOT NULL,
        sha256 TEXT REFERENCES blobs(sha256), size INTEGER, previousSha256 TEXT,
        origin TEXT NOT NULL CHECK (origin IN ('editor-save','external')),
        event TEXT NOT NULL CHECK (event IN ('modify','create','rename','delete'))
      );
      CREATE INDEX IF NOT EXISTS entries_path_seq ON entries(path, seq);
      CREATE INDEX IF NOT EXISTS entries_from_seq ON entries(fromPath, seq) WHERE fromPath IS NOT NULL;
      CREATE TABLE IF NOT EXISTS disappearance_checks (
        seq INTEGER PRIMARY KEY REFERENCES entries(seq) ON DELETE CASCADE,
        orderOnly INTEGER NOT NULL DEFAULT 0,
        contentOnly INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS overwritten_preimages (
        seq INTEGER PRIMARY KEY REFERENCES disappearance_checks(seq) ON DELETE CASCADE,
        preimageSeq INTEGER NOT NULL REFERENCES entries(seq)
      );
      CREATE TABLE IF NOT EXISTS live_deletions (
        seq INTEGER PRIMARY KEY REFERENCES disappearance_checks(seq) ON DELETE CASCADE,
        readyMs INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS live_deletions_ready ON live_deletions(readyMs);
      CREATE TABLE IF NOT EXISTS disappearances (
        seq INTEGER NOT NULL REFERENCES entries(seq) ON DELETE CASCADE,
        triggerSeq INTEGER NOT NULL, report TEXT NOT NULL, notifiedAt TEXT,
        resolvedMs INTEGER, resolution TEXT, PRIMARY KEY (seq, triggerSeq)
      );
      CREATE INDEX IF NOT EXISTS entries_time ON entries(capturedMs);
      CREATE INDEX IF NOT EXISTS entries_blob ON entries(sha256);
      CREATE INDEX IF NOT EXISTS entries_previous_blob ON entries(previousSha256);
      CREATE INDEX IF NOT EXISTS heads_blob ON heads(sha256);
    `);
    try { transaction(db, () => {
      const columns = db.prepare("PRAGMA table_info(entries)").all().map(column => column.name);
      if (!columns.includes("actorId")) {
        db.exec("ALTER TABLE entries ADD COLUMN actorId TEXT NOT NULL DEFAULT 'unknown'");
      }
      if (!columns.includes("captureId")) db.exec("ALTER TABLE entries ADD COLUMN captureId TEXT");
      if (!columns.includes("contentSource")) db.exec("ALTER TABLE entries ADD COLUMN contentSource TEXT");
      if (!columns.includes("replacedMs")) db.exec("ALTER TABLE entries ADD COLUMN replacedMs INTEGER");
      if (!columns.includes("replacedRetentionMs")) db.exec("ALTER TABLE entries ADD COLUMN replacedRetentionMs INTEGER");
      if (!columns.includes("localWrite")) db.exec("ALTER TABLE entries ADD COLUMN localWrite INTEGER NOT NULL DEFAULT 0");
      if (!columns.includes("unattestedEditor")) {
        db.exec("ALTER TABLE entries ADD COLUMN unattestedEditor INTEGER NOT NULL DEFAULT 0");
      }
      // What a write recorded about the version it replaced: the displayed base of an attested
      // editor, and a File Recovery restore a person chose (knowingProof 'person-restore').
      // Absent (NULL, as in every earlier journal) proves nothing.
      if (!columns.includes("editorBaseSha256")) db.exec("ALTER TABLE entries ADD COLUMN editorBaseSha256 TEXT");
      if (!columns.includes("knowingProof")) db.exec("ALTER TABLE entries ADD COLUMN knowingProof TEXT");
      // The write that replaced this version, and the stored proof that lets it age (see below).
      if (!columns.includes("replacedBySeq")) db.exec("ALTER TABLE entries ADD COLUMN replacedBySeq INTEGER");
      if (!columns.includes("retentionProof")) db.exec("ALTER TABLE entries ADD COLUMN retentionProof TEXT");
      if (!db.prepare("PRAGMA table_info(disappearance_checks)").all().some(column => column.name === "orderOnly")) {
        db.exec("ALTER TABLE disappearance_checks ADD COLUMN orderOnly INTEGER NOT NULL DEFAULT 0");
      }
      if (!db.prepare("PRAGMA table_info(disappearance_checks)").all().some(column => column.name === "contentOnly")) {
        db.exec("ALTER TABLE disappearance_checks ADD COLUMN contentOnly INTEGER NOT NULL DEFAULT 0");
      }
      if (!db.prepare("PRAGMA table_info(disappearances)").all().some(column => column.name === "triggerSeq")) {
        db.exec(`
          ALTER TABLE disappearances RENAME TO prior_disappearances;
          CREATE TABLE disappearances (
            seq INTEGER NOT NULL REFERENCES entries(seq) ON DELETE CASCADE,
            triggerSeq INTEGER NOT NULL, report TEXT NOT NULL, notifiedAt TEXT,
            resolvedMs INTEGER, resolution TEXT, PRIMARY KEY (seq, triggerSeq)
          );
          INSERT INTO disappearances (seq, triggerSeq, report, notifiedAt)
          SELECT seq, json_extract(report, '$.triggerSeq'), report, notifiedAt FROM prior_disappearances;
          DROP TABLE prior_disappearances;
        `);
      }
      // A column, not a table: the minimum capacity has no spare schema page.
      if (!db.prepare("PRAGMA table_info(retention_active)").all().some(column => column.name === "detached")) {
        db.exec("ALTER TABLE retention_active ADD COLUMN detached INTEGER NOT NULL DEFAULT 0");
      }
      if (!db.prepare("PRAGMA table_info(disappearances)").all().some(column => column.name === "resolvedRetentionMs")) {
        db.exec("ALTER TABLE disappearances ADD COLUMN resolvedRetentionMs INTEGER");
      }

      db.exec("DROP INDEX IF EXISTS entries_expiration");
      // Path lookups use entries_path_seq (or entries_from_seq). Release the
      // old path/time index before adding the case-key table, so the existing
      // minimum-capacity configuration still has enough schema pages.
      db.exec("DROP INDEX IF EXISTS entries_path_time");
      db.exec("CREATE INDEX IF NOT EXISTS entries_replacement_age ON entries(replacedRetentionMs) WHERE replacedMs IS NOT NULL");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS entries_capture ON entries(captureId) WHERE captureId IS NOT NULL");
      db.exec("CREATE INDEX IF NOT EXISTS disappearances_trigger ON disappearances(triggerSeq)");
      if (foldNames && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'note_names'").get()) {
        db.exec("CREATE TABLE note_names (key TEXT PRIMARY KEY, path TEXT NOT NULL) WITHOUT ROWID");
        const insert = db.prepare("INSERT OR IGNORE INTO note_names VALUES (?, ?)");
        const find = db.prepare("SELECT path FROM note_names WHERE key = ?");
        const known = db.prepare(`SELECT path FROM entries UNION SELECT fromPath FROM entries WHERE fromPath IS NOT NULL
          UNION SELECT path FROM heads UNION SELECT path FROM retention_unreadable UNION SELECT path FROM retention_active`).all();
        const changes = new Set();
        const updatePath = db.prepare("UPDATE entries SET path = ? WHERE path = ?");
        const updateSource = db.prepare("UPDATE entries SET fromPath = ? WHERE fromPath = ?");
        const updatePins = db.prepare("UPDATE OR IGNORE retention_active SET path = ? WHERE path = ?");
        const deletePins = db.prepare("DELETE FROM retention_active WHERE path = ?");
        const updateUnreadable = db.prepare("UPDATE OR IGNORE retention_unreadable SET path = ? WHERE path = ?");
        const deleteUnreadable = db.prepare("DELETE FROM retention_unreadable WHERE path = ?");
        const deleteHead = db.prepare("DELETE FROM heads WHERE path = ?");
        for (const { path } of known) {
          const key = noteKey(path);
          if (insert.run(key, path).changes) continue;
          const canonical = find.get(key).path;
          updatePath.run(canonical, path);
          updateSource.run(canonical, path);
          updatePins.run(canonical, path);
          deletePins.run(path);
          updateUnreadable.run(canonical, path);
          deleteUnreadable.run(path);
          deleteHead.run(path);
          changes.add(canonical);
        }
        if (changes.size) {
          db.exec("UPDATE entries SET event = 'modify', fromPath = NULL WHERE event = 'rename' AND fromPath = path");
          const latest = db.prepare("SELECT path, sha256, event FROM entries WHERE path = ? OR fromPath = ? ORDER BY seq DESC LIMIT 1");
          const set = db.prepare("INSERT INTO heads VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256");
          for (const name of changes) {
            const row = latest.get(name, name);
            if (row?.path === name && row.event !== "delete" && row.sha256) set.run(name, row.sha256);
            else deleteHead.run(name);
          }
        }
      }
    }); } catch (error) { blockUpgrade(error); }
    // Prepared on first use: a blocked upgrade may lack a column or table added since. Such a
    // journal opens to read and never tracks, records or prunes anything.
    const later = sql => {
      let statement;
      const prepared = () => (statement ??= db.prepare(sql));
      return { run: (...args) => prepared().run(...args), all: (...args) => prepared().all(...args),
        get: (...args) => prepared().get(...args), iterate: (...args) => prepared().iterate(...args) };
    };
    const namesKept = foldNames && db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'note_names'").get();
    const findName = namesKept && later("SELECT path FROM note_names WHERE key = ?");
    const rememberName = namesKept && later("INSERT OR IGNORE INTO note_names VALUES (?, ?)");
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
    // Live writes and every rebuild record the same facts with the same statements (trackSave),
    // and the judge's verdict depends only on bytes.
    // A replay names only versions the journal already replaced, plus those an origin pin held.
    function retentionStatements(table, held) {
      const replayOnly = held ? `AND (replacedMs IS NOT NULL OR seq IN (SELECT seq FROM ${held}))` : "";
      return {
        pin: later(`INSERT INTO ${table}(path, seq) VALUES (?, ?)`),
        movePins: later(`UPDATE ${table} SET path = ? WHERE path = ? AND detached = 0`),
        // A replay over a live journal names the replacing write of versions it already replaced.
        markReplaced: later(`UPDATE entries SET replacedMs = COALESCE(replacedMs, ?1),
            replacedRetentionMs = COALESCE(replacedRetentionMs, ?2), replacedBySeq = ?4,
            retentionProof = CASE WHEN sha256 = ?5 THEN 'editor-base' WHEN sha256 = ?6 THEN 'person-restore' END
          WHERE replacedBySeq IS NULL AND seq < ?4 ${replayOnly}
            AND (seq IN (SELECT seq FROM ${table} WHERE path = ?3 AND detached = 0)
              OR (path = ?3 AND NOT EXISTS (SELECT 1 FROM ${table} a WHERE a.seq = entries.seq)))`),
        markDeletion: later(`UPDATE entries SET replacedMs = COALESCE(replacedMs, ?1),
            replacedRetentionMs = COALESCE(replacedRetentionMs, ?2), replacedBySeq = ?4
          WHERE seq = ?3 AND replacedBySeq IS NULL ${replayOnly}`),
        unpin: later(`DELETE FROM ${table} WHERE path = ? AND detached = 0`),
        detachSave: later(`UPDATE ${table} SET detached = ? WHERE path = ? AND detached = 0`),
        reattachSave: later(`UPDATE ${table} SET path = ?, detached = 0 WHERE path = ? AND detached = ?`),
      };
    }
    const live = retentionStatements("retention_active");
    const priorAtPath = later("SELECT seq, event FROM entries WHERE path = ? AND seq < ? ORDER BY seq DESC LIMIT 1");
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
    const history = () => db.prepare(`SELECT seq, path, fromPath, origin, event, sha256, capturedMs, contentSource,
      localWrite, previousSha256, editorBaseSha256, knowingProof FROM entries ORDER BY seq`).all();
    if (!upgradeBlocked) try { transaction(db, () => {
      const initialize = db.prepare("INSERT OR IGNORE INTO retention_policy VALUES (1)").run().changes;
      if (initialize) db.exec("UPDATE retention_clock SET uncertain = NULL");
      // Slot 3: pins follow deletion identity, and no deletion confirms itself (slot 2 still
      // took an Obsidian deletion as confirmed). Earlier journals rebuild them from history,
      // so a deletion recorded before the upgrade detaches its note's pins.
      const identity = db.prepare("INSERT OR IGNORE INTO retention_policy VALUES (3)").run().changes;
      // Slot 6: proofs attached to each replaced version. They replace the pins of slots 4 and 5
      // (detached < 0), which decided by origin. History records the replacing write of every
      // version, so a replay names it; the proofs then follow from stored facts and bytes. A
      // version an earlier journal replaced that the replay cannot name keeps no proof and stays.
      // A version only an origin pin held was never marked replaced: the replay names it too and
      // gives it the pins a rebuild would.
      const proofs = db.prepare("INSERT OR IGNORE INTO retention_policy VALUES (6)").run().changes;
      const { ageMs } = clock.observe();
      if (proofs) {
        db.exec("DROP TABLE IF EXISTS temp.origin_held");
        db.exec("CREATE TEMP TABLE origin_held AS SELECT DISTINCT seq FROM retention_active WHERE detached < 0");
        db.exec("DELETE FROM retention_active WHERE detached < 0");
      }
      if (identity) {
        db.exec("DELETE FROM retention_active");
        for (const entry of history()) trackSave(entry, ageMs);
      } else if (proofs) {
        // Replay into a scratch table: the live pins also hold the deletions a person confirmed.
        db.exec(`CREATE TEMP TABLE replay_pins (path TEXT NOT NULL, seq INTEGER NOT NULL,
          detached INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (path, seq))`);
        const replay = retentionStatements("temp.replay_pins", "temp.origin_held");
        for (const entry of history()) trackSave(entry, ageMs, replay);
        db.exec(`INSERT OR IGNORE INTO retention_active (path, seq, detached)
          SELECT path, seq, detached FROM temp.replay_pins WHERE seq IN (SELECT seq FROM temp.origin_held)`);
        // A deletion whose pins the replay keeps and the journal released was confirmed by a person.
        db.exec(`UPDATE entries SET retentionProof = 'deletion-confirmed', replacedBySeq = CASE
            WHEN event = 'delete' AND EXISTS (SELECT 1 FROM temp.replay_pins r WHERE r.detached = entries.seq) THEN seq
            ELSE (SELECT r.detached FROM temp.replay_pins r WHERE r.seq = entries.seq AND r.detached > 0) END
          WHERE replacedMs IS NOT NULL AND replacedBySeq IS NULL AND (
            (event = 'delete' AND EXISTS (SELECT 1 FROM temp.replay_pins r WHERE r.detached = entries.seq)
              AND NOT EXISTS (SELECT 1 FROM retention_active a WHERE a.detached = entries.seq))
            OR EXISTS (SELECT 1 FROM temp.replay_pins r WHERE r.seq = entries.seq AND r.detached > 0
              AND NOT EXISTS (SELECT 1 FROM retention_active a WHERE a.detached = r.detached)))`);
        db.exec("DROP TABLE temp.replay_pins");
      }
      if (proofs) db.exec("DROP TABLE temp.origin_held");
      // Existing replacement dates were wall timestamps. Give them a fresh
      // verified window because their elapsed age cannot be reconstructed.
      db.prepare(`UPDATE entries SET replacedRetentionMs = ?
        WHERE replacedMs IS NOT NULL AND replacedRetentionMs IS NULL`).run(ageMs);
      db.prepare(`UPDATE disappearances SET resolvedRetentionMs = ?
        WHERE resolvedMs IS NOT NULL AND resolvedRetentionMs IS NULL`).run(ageMs);
    }); } catch (error) { blockUpgrade(error); }
    // The upgrade margin is not for captures. Above the limit, SQLite keeps the current size.
    const limit = db.prepare("PRAGMA max_page_count = " + maxPages).get().max_page_count;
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
    const addEntry = later(`INSERT INTO entries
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
    const headSize = db.prepare("SELECT length(bytes) AS size FROM blobs WHERE sha256 = ?");
    const headAt = db.prepare(`SELECT path, event, sha256 FROM entries
      WHERE seq <= ? AND (path = ? OR fromPath = ?) ORDER BY seq DESC LIMIT 1`);
    const record = db.prepare("INSERT OR IGNORE INTO disappearances (seq, triggerSeq, report) VALUES (?, ?, ?)");
    const unannounced = db.prepare("SELECT report FROM disappearances WHERE notifiedAt IS NULL AND resolvedMs IS NULL ORDER BY seq, triggerSeq");
    const opened = db.prepare("SELECT report, notifiedAt FROM disappearances WHERE resolvedMs IS NULL ORDER BY seq, triggerSeq");
    // Reports a person closed stay as history, and keep citing their versions. Only reports closed
    // by evidence expire: a late move (identical content found elsewhere) or a confirmed deletion.
    const KEPT = "resolution IN ('ignored', 'restored')";
    const closed = db.prepare(`SELECT report, notifiedAt, resolvedMs, resolution FROM disappearances
      WHERE resolvedMs IS NOT NULL AND (COALESCE(resolvedRetentionMs, resolvedMs) > ? OR ${KEPT})
      ORDER BY resolvedMs DESC, seq, triggerSeq`);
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
    // An alert whose trigger is an unconfirmed deletion offers to confirm it. A blocked
    // upgrade may lack the detached column and confirms nothing.
    let deletionPins;
    const withDeletion = report => !upgradeBlocked && report.triggerSeq > 0 &&
      (deletionPins ??= db.prepare("SELECT 1 FROM retention_active WHERE detached = ? LIMIT 1")).get(report.triggerSeq)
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
      // Pins of a blocked upgrade predate deletion identity; such a journal writes nothing.
      if (upgradeBlocked) return { purged: 0, releaseRefused: RELEASE_REFUSED };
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
    const unjudged = later(`SELECT e.seq, e.path, e.sha256, e.replacedBySeq, r.sha256 AS replacement FROM entries e
      LEFT JOIN entries r ON r.seq = e.replacedBySeq
      WHERE e.replacedBySeq IS NOT NULL AND e.retentionProof IS NULL ORDER BY e.seq`);
    const settleProof = later(`UPDATE entries SET retentionProof = ?
      WHERE seq = ? AND replacedBySeq = ? AND retentionProof IS NULL`);
    // The limit stopped the journal from recording a check or a verdict: its guarantees are not
    // assured until a later write fits. Kept in memory, like a refused capture.
    let storageFull = false;
    const noteFull = error => { if (error?.errcode === 13 || error?.code === "JOURNAL_CAPACITY") storageFull = true; };
    function* preservationVerdicts(reportError) {
      // Verdicts depend only on immutable bytes: they are stored in batches, never across a yield.
      let batch = [];
      const store = () => {
        const settled = batch;
        batch = [];
        try {
          transaction(db, () => { for (const [proof, pair] of settled) settleProof.run(proof, pair.seq, pair.replacedBySeq); });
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
      // A blocked upgrade records nothing, not even a proof.
      if (!upgradeBlocked) yield* preservationVerdicts(reportError);
      return [...unannounced.all().map(row => withDeletion(JSON.parse(row.report))),
        ...refusals.all().filter(row => !row.notifiedAt).map(refusalFinding),
        ...upgradeAlerts().filter(alert => !alert.notifiedAt)];
    }

    function checkDisappearances(reportError) {
      const steps = checkSteps(reportError);
      for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
    }

    function openDisappearances() {
      return [...opened.all().map(row => withDeletion({ ...JSON.parse(row.report), notifiedAt: row.notifiedAt })),
        ...refusals.all().map(refusalFinding), ...upgradeAlerts()];
    }

    function closedDisappearances() {
      const { ageMs } = transaction(db, clock.observe);
      return [...closed.all(ageMs - retentionDays * DAY_MS).map(row => ({
        ...JSON.parse(row.report), notifiedAt: row.notifiedAt,
        resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution,
      })), ...closedRefusals().map(row => ({ ...refusalFinding(row),
        resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution }))];
    }

    function markNotified(items) {
      const notifiedAt = new Date(now()).toISOString();
      const refused = [];
      transaction(db, () => {
        clock.observe();
        for (const item of items) {
          const seq = item.seq ?? item;
          const triggerSeq = item.triggerSeq ?? null;
          if (triggerSeq === UPGRADE_ALERT) upgradeAlert.notifiedAt ??= notifiedAt;
          else if (triggerSeq < 0) refused.push(-triggerSeq);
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
          if (triggerSeq === UPGRADE_ALERT) upgradeAlert.resolved = true;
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
      // A blocked upgrade may lack the detached column; its pins predate deletion identity.
      if (upgradeBlocked) return [];
      return db.prepare(`SELECT a.detached AS seq, MIN(a.path) AS path, d.savedAt AS deletedAt, COUNT(*) AS versions
        FROM retention_active a LEFT JOIN entries d ON d.seq = a.detached
        WHERE a.detached > 0 GROUP BY a.detached ORDER BY a.detached`).all().map(row => ({ ...row }));
    }

    // A person confirms a deletion: its last versions, and the deletion itself, start their
    // 30 verified days now. Alerts about that deletion close as confirmed and expire with them.
    function confirmDeletion(deletionSeq) {
      if (!Number.isSafeInteger(deletionSeq) || deletionSeq <= 0) throw new Error("Unknown deletion");
      if (upgradeBlocked) throw capacityError("Save journal is full and could not finish its upgrade");
      return transaction(db, () => {
        const { ageMs } = clock.observe();
        const at = now();
        db.prepare(`UPDATE entries SET replacedMs = ?1, replacedRetentionMs = ?2,
            replacedBySeq = ?3, retentionProof = 'deletion-confirmed'
          WHERE seq IN (SELECT seq FROM retention_active WHERE detached = ?3) OR (seq = ?3 AND event = 'delete')`)
          .run(at, ageMs, deletionSeq);
        const { changes } = db.prepare("DELETE FROM retention_active WHERE detached = ?").run(deletionSeq);
        db.prepare(`UPDATE disappearances SET resolvedMs = ?, resolvedRetentionMs = ?, resolution = 'deletion-confirmed'
          WHERE triggerSeq = ?`).run(at, ageMs, deletionSeq);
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

    function reconciliationHead(name) {
      const digest = head.get(journalPath(name))?.sha256;
      return digest ? { sha256: digest, size: headSize.get(digest)?.size } : null;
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
      const expected = reconciliationHead(source);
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
    // Its table is created by the first refusal, inside the reserve, so a full journal can
    // still be upgraded and opened.
    // A person handling it closes the refusal (resolvedMs); the row stays as history.
    const hasRefusals = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'capture_refusals'");
    const refusalsResolvable = () => hasRefusals.get() &&
      db.prepare("PRAGMA table_info(capture_refusals)").all().some(column => column.name === "resolvedMs");
    const openRefusal = () => refusalsResolvable() ? " AND resolvedMs IS NULL" : "";
    const refusals = { all: () => hasRefusals.get()
      ? db.prepare("SELECT id, path, origin, event, lastMs, count, notifiedAt FROM capture_refusals WHERE 1" + openRefusal() + " ORDER BY id").all() : [] };
    const closedRefusals = () => refusalsResolvable()
      ? db.prepare(`SELECT id, path, origin, event, lastMs, count, notifiedAt, resolvedMs, resolution FROM capture_refusals
        WHERE resolvedMs IS NOT NULL ORDER BY resolvedMs DESC, id`).all() : [];
    const acknowledgeRefusal = { run: (at, id) => hasRefusals.get() &&
      db.prepare("UPDATE capture_refusals SET notifiedAt = ? WHERE id = ? AND notifiedAt IS NULL").run(at, id) };
    function refusalTable() {
      db.exec(`CREATE TABLE IF NOT EXISTS capture_refusals (id INTEGER PRIMARY KEY, path TEXT NOT NULL,
        origin TEXT NOT NULL, event TEXT NOT NULL, lastMs INTEGER NOT NULL, count INTEGER NOT NULL, notifiedAt TEXT,
        resolvedMs INTEGER, resolution TEXT)`);
      if (!refusalsResolvable()) {
        db.exec("ALTER TABLE capture_refusals ADD COLUMN resolvedMs INTEGER");
        db.exec("ALTER TABLE capture_refusals ADD COLUMN resolution TEXT");
      }
    }
    function refusalFinding({ id, path, origin, event, lastMs, count, notifiedAt }) {
      return { kind: "verification-impossible", reasonCode: "journal-capacity",
        reason: "Save journal is full: " + count + (count === 1 ? " version was" : " versions were") +
          " not copied, and other notes may also have uncopied versions." +
          " Increase maxBytes in settings.json or free disk space, then reload the plugin.",
        seq: 0, triggerSeq: -id, path, origin, event, savedAt: new Date(lastMs).toISOString(), sha256: null, notifiedAt };
    }
    // A blocked upgrade is kept in memory: it is found again at every start until it completes.
    // Handling it hides it for this session only.
    const UPGRADE_ALERT = -Number.MAX_SAFE_INTEGER;
    const upgradeAlert = { savedAt: new Date(now()).toISOString(), notifiedAt: null, resolved: false };
    function upgradeAlerts() {
      if (!upgradeBlocked || upgradeAlert.resolved) return [];
      return [{ kind: "verification-impossible", reasonCode: "journal-capacity",
        reason: "Save journal is full and could not finish its upgrade (" + upgradeBlocked + "), so it copies no new" +
          " version. Saved versions stay readable and nothing was removed." +
          " Increase maxBytes in settings.json or free disk space, then reload the plugin.",
        seq: 0, triggerSeq: UPGRADE_ALERT, path: DB_NAME, origin: "external", event: "modify",
        savedAt: upgradeAlert.savedAt, sha256: null, notifiedAt: upgradeAlert.notifiedAt }];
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
    function recordRefusal(input) {
      const name = journalPath(input.path);
      const origin = input.origin === "local" ? "external" : input.origin;
      try {
        if (inReserve(() => transaction(db, () => {
          refusalTable();
          // A refusal after a handled one opens a new alert; the handled one stays as history.
          if (!db.prepare(`UPDATE capture_refusals SET origin = ?, event = ?, lastMs = ?, count = count + 1,
            notifiedAt = NULL WHERE path = ? AND resolvedMs IS NULL`).run(origin, input.event, input.observedMs, name).changes) {
            db.prepare("INSERT INTO capture_refusals (path, origin, event, lastMs, count) VALUES (?, ?, ?, ?, 1)")
              .run(name, origin, input.event, input.observedMs);
          }
        }))) return true;
        // The reserve is exhausted: announce the latest recorded refusal again. That only
        // shrinks its row, so a full journal never goes silent.
        if (hasRefusals.get()) db.prepare(`UPDATE capture_refusals SET notifiedAt = NULL
          WHERE id = (SELECT MAX(id) FROM capture_refusals WHERE 1${openRefusal()})`).run();
      } catch { /* the refusal still reaches the interface through the thrown error */ }
      return false;
    }

    // At the size limit a capture is refused: nothing is freed to make room. The refusal becomes
    // a persistent alert and every retained version stays.
    let refusedSinceCapture = false;
    function append(input) {
      if (upgradeBlocked) throw capacityError("Save journal is full and could not finish its upgrade");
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

    // Saturated while a refusal is unhandled, the upgrade is blocked, the last capture attempt was
    // refused, or the limit stopped a check or verdict from being recorded. The plugin refuses agent
    // writes while it is saturated; captures of human saves never wait on it.
    function capacityStatus() {
      const count = refusals.all().length;
      return { saturated: Boolean(upgradeBlocked) || count > 0 || refusedSinceCapture || storageFull, refusals: count,
        upgradeBlocked: Boolean(upgradeBlocked), storageFull, usedBytes: db.prepare("PRAGMA page_count").get().page_count * pageSize, maxBytes };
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
          // Pages a recorded refusal took from the reserve do not block later captures.
          if (db.prepare("PRAGMA page_count").get().page_count > maxPages + REFUSAL_RESERVE_PAGES) {
            throw capacityError("Journal capacity is below the retained data size");
          }
          let hash = digest;
          let size = bytes?.byteLength ?? null;
          let contentSource = matchedRelocation ? "matched-relocation" : event === "delete" ? "captured"
            : firstPreimage ? "observed-before-first-write" : null;
          if (digest) {
            const { changes } = writeBlob.run(digest, bytes);
            if (!changes && event === "delete" && sha256(storedBlob.get(digest).bytes) !== digest) {
              repairBlob.run(bytes, digest);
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
      } catch (error) {
        if (error.errcode === 13) throw capacityError("Journal is full; retained versions were preserved", error);
        throw error;
      }
    }

    return { append, prune, releaseVersions, capacityStatus, unconfirmedDeletions, confirmDeletion, retentionStatus: () => clock.state().uncertain, takeClockWarning: () => transaction(db, clock.takeWarning), checkDisappearances, checkSteps, openDisappearances, closedDisappearances, markNotified,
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

module.exports = { DB_NAME, openJournal };
