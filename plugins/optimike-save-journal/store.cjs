const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { notePath, isNote, safeFile, sha256, validateLocation, vaultIdFor, settingsFor } = require("./paths.cjs");

const { findDisappearances, verifiedBytes } = require("./disappearance.cjs");

const DAY_MS = 86_400_000;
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

function openJournal({ root, vault, syncRoots, settings, now = Date.now }) {
  root = validateLocation(root, vault, syncRoots);
  const vaultId = vaultIdFor(vault);
  let directory = validateLocation(path.join(root, vaultId), vault, syncRoots);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  directory = validateLocation(directory, vault, syncRoots);
  const { retentionDays, maxBytes, actorId: configuredActor } = settings ?? settingsFor(root);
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
    const limit = db.prepare("PRAGMA max_page_count = " + maxPages).get().max_page_count;
    db.exec(`
      CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS heads (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (
        seq INTEGER PRIMARY KEY, deviceId TEXT NOT NULL, vaultId TEXT NOT NULL,
        path TEXT NOT NULL, fromPath TEXT, savedAt TEXT NOT NULL, capturedMs INTEGER NOT NULL,
        sha256 TEXT REFERENCES blobs(sha256), size INTEGER, previousSha256 TEXT,
        origin TEXT NOT NULL CHECK (origin IN ('editor-save','external')),
        event TEXT NOT NULL CHECK (event IN ('modify','create','rename','delete'))
      );
      CREATE INDEX IF NOT EXISTS entries_path_time ON entries(path, capturedMs);
      CREATE INDEX IF NOT EXISTS entries_path_seq ON entries(path, seq);
      CREATE INDEX IF NOT EXISTS entries_from_seq ON entries(fromPath, seq) WHERE fromPath IS NOT NULL;
      CREATE TABLE IF NOT EXISTS disappearance_checks (
        seq INTEGER PRIMARY KEY REFERENCES entries(seq) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS disappearances (
        seq INTEGER PRIMARY KEY REFERENCES entries(seq) ON DELETE CASCADE,
        report TEXT NOT NULL, notifiedAt TEXT
      );
      CREATE INDEX IF NOT EXISTS entries_time ON entries(capturedMs);
      CREATE INDEX IF NOT EXISTS entries_blob ON entries(sha256);
      CREATE INDEX IF NOT EXISTS entries_previous_blob ON entries(previousSha256);
    `);
    transaction(db, () => {
      const columns = db.prepare("PRAGMA table_info(entries)").all().map(column => column.name);
      if (!columns.includes("actorId")) {
        db.exec("ALTER TABLE entries ADD COLUMN actorId TEXT NOT NULL DEFAULT 'unknown'");
      }
      if (!columns.includes("captureId")) db.exec("ALTER TABLE entries ADD COLUMN captureId TEXT");
      if (!columns.includes("contentSource")) db.exec("ALTER TABLE entries ADD COLUMN contentSource TEXT");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS entries_capture ON entries(captureId) WHERE captureId IS NOT NULL");
    });
    const head = db.prepare("SELECT sha256 FROM heads WHERE path = ?");
    const setHead = db.prepare("INSERT INTO heads VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256");
    const clearHead = db.prepare("DELETE FROM heads WHERE path = ?");
    const storedBlob = db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?");
    const writeBlob = db.prepare("INSERT OR IGNORE INTO blobs VALUES (?, ?)");
    const repairBlob = db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?");
    const addEntry = db.prepare(`INSERT INTO entries
      (seq, deviceId, vaultId, path, fromPath, savedAt, capturedMs, sha256, size, previousSha256, origin, event, actorId, captureId, contentSource)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const captured = db.prepare(`SELECT deviceId, actorId, vaultId, seq, path, savedAt, sha256, size,
      previousSha256, origin, event, fromPath, contentSource FROM entries WHERE captureId = ?`);
    const latestAtPath = db.prepare("SELECT event, sha256 FROM entries WHERE path = ? ORDER BY seq DESC LIMIT 1");
    const queueCheck = db.prepare("INSERT INTO disappearance_checks VALUES (?)");
    const checks = db.prepare(`SELECT e.seq, e.path, e.fromPath FROM disappearance_checks c
      JOIN entries e ON e.seq = c.seq ORDER BY c.seq`);
    const finishCheck = db.prepare("DELETE FROM disappearance_checks WHERE seq = ?");
    const localHistory = db.prepare(`SELECT e.seq, e.deviceId, e.actorId, e.vaultId, e.path, e.fromPath,
      e.savedAt, e.event, e.origin, e.sha256, e.previousSha256,
      EXISTS (SELECT 1 FROM disappearances d WHERE d.seq = e.seq) AS signaled
      FROM entries e WHERE e.origin = 'editor-save' AND e.capturedMs > ?
      AND e.seq < ? AND (e.path = ? OR e.fromPath = ?)`);
    const headAt = db.prepare(`SELECT path, event, sha256 FROM entries
      WHERE seq <= ? AND (path = ? OR fromPath = ?) ORDER BY seq DESC LIMIT 1`);
    const record = db.prepare("INSERT OR IGNORE INTO disappearances (seq, report) VALUES (?, ?)");
    const unannounced = db.prepare("SELECT report FROM disappearances WHERE notifiedAt IS NULL ORDER BY seq");
    const acknowledge = db.prepare("UPDATE disappearances SET notifiedAt = ? WHERE seq = ? AND notifiedAt IS NULL");
    const lostBlob = db.prepare(`SELECT e.sha256 FROM disappearances d JOIN entries e ON e.seq = d.seq
      WHERE d.seq = ?`);
    const expire = db.prepare("DELETE FROM entries WHERE capturedMs <= ?");
    const collect = db.prepare(`DELETE FROM blobs WHERE
      NOT EXISTS (SELECT 1 FROM entries WHERE entries.sha256 = blobs.sha256)
      AND NOT EXISTS (SELECT 1 FROM entries WHERE entries.previousSha256 = blobs.sha256)`);

    function prune() {
      const purged = transaction(db, () => {
        const { changes } = expire.run(now() - retentionDays * DAY_MS);
        if (changes) collect.run();
        return changes;
      });
      if (purged || limit > maxPages) {
        db.exec("PRAGMA incremental_vacuum");
        db.prepare("PRAGMA max_page_count = " + maxPages).get();
      }
    }

    function restore(hash) {
      return hash ? verifiedBytes(storedBlob.get(hash)?.bytes, hash) : null;
    }

    function checkDisappearances() {
      const checkedAt = new Date(now()).toISOString();
      const cutoff = now() - retentionDays * DAY_MS;
      for (const trigger of checks.all()) {
        const touched = new Set([trigger.path]);
        if (trigger.fromPath) touched.add(trigger.fromPath);
        const histories = new Map();
        function loadHistory(name) {
          for (const entry of localHistory.iterate(cutoff, trigger.seq, name, name)) histories.set(entry.seq, entry);
        }
        for (const name of touched) loadHistory(name);
        // If a former name reappears, check the exact renamed destination too.
        const related = new Set([...histories.values()].map(entry => entry.path));
        for (const name of related) if (!touched.has(name)) loadHistory(name);
        const entries = [...histories.values()].sort((a, b) => a.seq - b.seq);
        const heads = new Map();
        for (const entry of entries) {
          for (const name of [entry.path, entry.fromPath]) {
            if (!name || heads.has(name)) continue;
            const prior = headAt.get(trigger.seq, name, name);
            heads.set(name, prior?.path === name && prior.event !== "delete" ? prior.sha256 : null);
          }
        }
        const findings = findDisappearances(entries, heads, restore, {
          watch: entry => !entry.signaled && (touched.has(entry.path) || touched.has(entry.fromPath)),
        });
        transaction(db, () => {
          for (const finding of findings) {
            record.run(finding.seq, JSON.stringify({ ...finding, checkedAt, triggerSeq: trigger.seq }));
          }
          finishCheck.run(trigger.seq);
        });
      }
      return unannounced.all().map(row => JSON.parse(row.report));
    }

    function markNotified(sequences) {
      const notifiedAt = new Date(now()).toISOString();
      transaction(db, () => {
        for (const seq of sequences) acknowledge.run(notifiedAt, seq);
      });
    }

    function restoreDisappearance(seq) {
      return restore(lostBlob.get(seq)?.sha256);
    }

    function append(input) {
      const { event, origin, observedMs, bytes, skipIfSame, captureId = null, snapshotFailed } = input;
      const name = notePath(input.path);
      const fromPath = event === "rename" ? notePath(input.fromPath) : null;
      if ((!isNote(name) && !isNote(fromPath)) ||
          (bytes == null && event !== "delete" && !(event === "rename" && isNote(fromPath)))) {
        throw new Error("Capture does not contain Markdown bytes");
      }
      const digest = bytes == null ? null : sha256(bytes);
      try {
        return transaction(db, () => {
          // A worker can die after COMMIT but before sending its receipt.
          const prior = captureId && captured.get(captureId);
          if (prior) {
            const { fromPath, contentSource, ...entry } = prior;
            return { ...entry, ...(fromPath !== null ? { fromPath } : {}),
              ...(contentSource !== null ? { contentSource } : {}) };
          }
          const previousSha256 = head.get(fromPath ?? name)?.sha256 ?? null;
          if (skipIfSame && digest && previousSha256 === digest) {
            const latest = latestAtPath.get(name);
            if (latest?.sha256 === digest && (event !== "create" || latest.event === "create")) return null;
          }
          if (db.prepare("PRAGMA page_count").get().page_count > maxPages) {
            throw new Error("Journal capacity is below the retained data size");
          }
          let hash = digest;
          let size = bytes?.byteLength ?? null;
          let contentSource = event === "delete" ? "captured" : null;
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
              if (event === "rename") throw new Error("Renamed Markdown bytes and a verified prior version were unavailable");
              contentSource = previousBytes ? "unavailable-checksum"
                : previousSha256 ? "unavailable-unretained"
                  : snapshotFailed ? "unavailable-snapshot" : "unavailable-not-observed";
            }
          }
          const { seq, id: deviceId } = nextSequence.get();
          const savedAt = new Date(observedMs).toISOString();
          const actorId = origin === "editor-save" ? localActor : "unknown";
          addEntry.run(seq, deviceId, vaultId, name, fromPath, savedAt, observedMs,
            hash, size, previousSha256, origin, event, actorId, captureId, contentSource);
          if (event === "delete") clearHead.run(name);
          else {
            if (fromPath !== null) clearHead.run(fromPath);
            setHead.run(name, hash);
          }
          if (origin === "external") queueCheck.run(seq);
          return { deviceId, actorId, vaultId, seq, path: name, savedAt, sha256: hash, size,
            previousSha256, origin, event, ...(fromPath !== null ? { fromPath } : {}),
            ...(contentSource !== null ? { contentSource } : {}) };
        });
      } catch (error) {
        if (error.errcode === 13) throw new Error("Journal is full; retained versions were preserved", { cause: error });
        throw error;
      }
    }

    prune();
    return { append, prune, checkDisappearances, markNotified, restoreDisappearance, directory, close() { try { db.close(); } finally { device.close(); } } };
  } catch (error) {
    db?.close();
    device.close();
    throw error;
  }
}

module.exports = { DB_NAME, openJournal };
