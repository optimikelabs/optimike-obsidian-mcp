import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import { defaultLinkExtraction, extractBoundedLinkSource } from "./vaultCache/boundedLinkReferences.js";
import { extractMarkdownLinkReferences } from "./vaultCache/markdownLinkReferences.js";
import { basenameKey } from "./vaultCache/markdownLinkResolver.js";
import { scanAttachments, type Attachments } from "./headlessLinkAttachments.js";
import { createVaultExclusionMatcher } from "../vaultExclusions.js";
import { DROP_INDEX, INDEX_VERSION, indexVersionRelation, NEWER_INDEX, SCHEMA, VISIBLE_NOTE } from "./headlessLinkIndexSchema.js";

const MAX_NOTE_BYTES = 2 * 1024 * 1024;
export type LinkIndexSetup = { databasePath: string; vaultRoot?: string; excludePatterns?: string[] };
export type LinkIndexWork = { scanFiles: boolean; changedPaths?: string[]; failedSource?: CacheIdentity };
export type LinkIndexWorkResult = { indexedNotes: number; elapsedMs: number };
export type CacheIdentity = { path: string; hash: string };
export type LinkIndexProgress = { parsing: CacheIdentity } | { parsing: null; indexedNotes: number };

export function parseHeadlessLinkSource(content: string) {
  const { maxReferences, largeNoteBytes } = defaultLinkExtraction;
  const parsed = Buffer.byteLength(content) > largeNoteBytes
    ? extractBoundedLinkSource(content, defaultLinkExtraction)
    : { references: extractMarkdownLinkReferences(content, { maxReferences: maxReferences + 1 }), complete: true as const };
  const reason = !parsed.complete ? parsed.limitReason : parsed.references.length > maxReferences ? "cap" : null;
  return { references: parsed.references.slice(0, maxReferences), reason };
}

function transaction(db: DatabaseSync, work: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    work();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function persistAttachments(db: DatabaseSync, attachments: Attachments, publish: (write: () => void) => void) {
  const insert = db.prepare("INSERT INTO headless_link_attachments VALUES (?, ?)");
  publish(() => {
    db.exec("DELETE FROM headless_link_attachments");
    for (const [name, paths] of attachments.found) for (const path of paths) insert.run(name, path);
    db.prepare("INSERT OR REPLACE INTO headless_link_meta VALUES ('attachments_complete', ?)")
      .run(attachments.complete ? "1" : "0");
  });
}

function openDatabase(databasePath: string) {
  const db = new DatabaseSync(databasePath);
  // Like the underlying WAL cache, the index is derived and can be rebuilt.
  db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL");
  return db;
}

type Connection = { db?: DatabaseSync };

/** A coded failure for the coordinator: this server never rewrites a newer index. */
function schemaFailure(stored: unknown) {
  return Object.assign(new Error("Link index schema changed during refresh"),
    { code: indexVersionRelation(stored) === "newer" ? NEWER_INDEX : undefined });
}

function schemaVersion(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='headless_link_meta'").get()) return;
  return db.prepare("SELECT value FROM headless_link_meta WHERE key='version'").get()?.value;
}

export function updateIndex(setup: LinkIndexSetup, work: LinkIndexWork, connection: Connection,
  progress: (message: LinkIndexProgress) => void): LinkIndexWorkResult {
  const began = performance.now();
  const db = connection.db ??= openDatabase(setup.databasePath);
  if (db.prepare("SELECT value FROM shared_cache_metadata WHERE key='last_refresh_source'").get()?.value !== "filesystem") {
    return { indexedNotes: 0, elapsedMs: performance.now() - began };
  }
  if (schemaVersion(db) !== INDEX_VERSION) {
    transaction(db, () => {
      const stored = schemaVersion(db);
      if (stored === INDEX_VERSION) return;
      // Another server on this cache already moved to a newer schema.
      // Dropping it would make both servers rebuild the index in turn.
      if (indexVersionRelation(stored) === "newer") throw schemaFailure(stored);
      db.exec(DROP_INDEX);
      db.exec(SCHEMA);
      db.prepare("INSERT INTO headless_link_meta VALUES ('version', ?)").run(INDEX_VERSION);
    });
  }
  const meta = db.prepare("SELECT value FROM headless_link_meta WHERE key=?");
  const publish = (write: () => void) => transaction(db, () => {
    const stored = meta.get("version")?.value;
    if (stored !== INDEX_VERSION) throw schemaFailure(stored);
    write();
  });
  if (work.scanFiles || !meta.get("attachments_complete")) {
    const matcher = createVaultExclusionMatcher(setup.excludePatterns ?? []);
    const attachments = setup.vaultRoot ? scanAttachments(setup.vaultRoot, matcher) : { found: new Map(), complete: false };
    persistAttachments(db, attachments, publish);
  }

  // Materialize only the path and hash of changed notes. No parsing or disk
  // tree walk runs under SQLite's write lock or on the MCP event loop.
  const changed = db.prepare("SELECT f.path, f.hash FROM file_cache f LEFT JOIN headless_link_sources s ON s.path=f.path"
    + " WHERE f.path>? AND " + VISIBLE_NOTE + " AND (s.hash IS NULL OR s.hash<>f.hash) ORDER BY f.path LIMIT 256");
  const content = db.prepare("SELECT CASE WHEN size <= ? AND length(CAST(content AS BLOB)) <= ? THEN content END AS content"
    + " FROM file_cache WHERE path=? AND hash=?");
  const hasHash = db.prepare("SELECT 1 FROM file_cache WHERE path=? AND hash=?");
  const clear = db.prepare("DELETE FROM headless_link_refs WHERE path=?");
  const record = db.prepare("INSERT OR REPLACE INTO headless_link_sources VALUES (?, ?, ?)");
  const add = db.prepare("INSERT INTO headless_link_refs VALUES (?, ?, ?, ?, ?)");
  let indexedNotes = 0;
  if (work.failedSource) {
    const { path, hash } = work.failedSource;
    publish(() => {
      if (!hasHash.get(path, hash)) return;
      // Another indexer may have succeeded while this worker was restarting.
      if (db.prepare("SELECT 1 FROM headless_link_sources WHERE path=? AND hash=?").get(path, hash)) return;
      clear.run(path);
      record.run(path, hash, "parse_failed");
      indexedNotes++;
    });
    progress({ parsing: null, indexedNotes });
  }
  const indexRow = (row: CacheIdentity) => {
    progress({ parsing: row });
    const entry = content.get(MAX_NOTE_BYTES, MAX_NOTE_BYTES, row.path, row.hash);
    if (!entry) {
      progress({ parsing: null, indexedNotes });
      return;
    }
    const parsed = typeof entry.content === "string" ? parseHeadlessLinkSource(entry.content)
      : { references: [], reason: "note_size_limit" };
    publish(() => {
      if (!hasHash.get(row.path, row.hash)) return;
      clear.run(row.path);
      for (const [ordinal, { edit: _edit, ...display }] of parsed.references.entries()) {
        const linkPath = normalizeVaultPathIdentity(display.linkPath);
        add.run(row.path, ordinal, basenameKey(linkPath), linkPath, JSON.stringify(display));
      }
      record.run(row.path, row.hash, parsed.reason);
      indexedNotes++;
    });
    progress({ parsing: null, indexedNotes });
  };

  if (work.changedPaths && meta.get("built")) {
    const lookup = db.prepare("SELECT f.path, f.hash FROM file_cache f LEFT JOIN headless_link_sources s ON s.path=f.path"
      + " WHERE f.path=? AND " + VISIBLE_NOTE + " AND (s.hash IS NULL OR s.hash<>f.hash)");
    const present = db.prepare("SELECT 1 FROM file_cache WHERE path=?");
    const remove = db.prepare("DELETE FROM headless_link_sources WHERE path=?");
    for (const path of work.changedPaths) {
      const row = lookup.get(path) as unknown as CacheIdentity | undefined;
      if (row) indexRow(row);
      else if (!present.get(path)) publish(() => {
        if (present.get(path)) return;
        clear.run(path);
        remove.run(path);
      });
    }
  } else {
    let cursor = "";
    for (;;) {
      const batch = changed.all(cursor) as unknown as CacheIdentity[];
      if (batch.length === 0) break;
      cursor = batch[batch.length - 1].path;
      for (const row of batch) indexRow(row);
    }
    publish(() => {
      db.exec("DELETE FROM headless_link_refs WHERE path IN (SELECT s.path FROM headless_link_sources s"
        + " WHERE NOT EXISTS (SELECT 1 FROM file_cache f WHERE f.path=s.path))");
      db.exec("DELETE FROM headless_link_sources AS s WHERE NOT EXISTS (SELECT 1 FROM file_cache f WHERE f.path=s.path)");
      db.exec("INSERT OR IGNORE INTO headless_link_meta VALUES ('built', '1')");
    });
  }
  return { indexedNotes, elapsedMs: performance.now() - began };
}

if (parentPort && workerData?.role === "index") {
  const port = parentPort;
  const connection: Connection = {};
  port.on("message", (work: LinkIndexWork) => {
    try { port.postMessage(updateIndex(workerData, work, connection, message => port.postMessage(message))); }
    catch (error) { port.postMessage({ failed: true, code: (error as NodeJS.ErrnoException).code }); }
  });
}
