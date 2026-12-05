const { DatabaseSync } = require("node:sqlite");
const { join, basename } = require("node:path");
const { DB_NAME, preparePortably } = require("./store.cjs");
const { verifiedBytes } = require("./disappearance.cjs");
const { notePath, noteKey } = require("./paths.cjs");

// Reads the journal of the current format, or with { file } another journal file of the same
// folder, such as one an earlier build left there. Read-only: the file is never changed.
function openReader(directory, { file = DB_NAME } = {}) {
  if (basename(file) !== file || !/\.sqlite$/.test(file)) throw new Error("Expected a journal file name in the journal folder");
  const db = preparePortably(new DatabaseSync(join(directory, file), { readOnly: true }));
  db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");

  // Older databases can be read without migrating them.
  const columns = db.prepare("PRAGMA table_info(entries)").all().map(column => column.name);
  const actor = columns.includes("actorId") ? "actorId" : "'unknown' AS actorId";
  const content = columns.includes("contentSource") ? "contentSource" : "NULL AS contentSource";

  const local = columns.includes("localWrite") ? "localWrite" : "0 AS localWrite";
  const findName = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'note_names'").get() &&
    db.prepare("SELECT path FROM note_names WHERE key = ?");
  const journalPath = input => (findName && findName.get(noteKey(input))?.path) || notePath(input);
  function entries({ path, since, until, deviceId } = {}) {
    const filters = [];
    const args = [];
    for (const [condition, value] of [
      ["(path = ? OR fromPath = ?)", path === undefined ? undefined : journalPath(path)],
      ["capturedMs >= ?", since === undefined ? undefined : Date.parse(since)],
      ["capturedMs < ?", until === undefined ? undefined : Date.parse(until)],
      ["deviceId = ?", deviceId],
    ]) {
      if (value === undefined) continue;
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid date filter");
      filters.push(condition);
      args.push(value);
      if (condition.startsWith("(path")) args.push(value);
    }
    const where = filters.length ? " WHERE " + filters.join(" AND ") : "";
    const select = `SELECT deviceId, ${actor}, vaultId, seq, path, fromPath, savedAt, sha256, size, previousSha256, origin, event, ${content}, ${local}
      FROM entries${where} ORDER BY seq`;
    return (function* () {
      for (const row of db.prepare(select).iterate(...args)) {
        const { fromPath, contentSource, localWrite, ...entry } = row;
        if (localWrite) entry.actorId = "unknown";
        yield { ...entry, ...(localWrite ? { localWrite: true } : {}), ...(fromPath !== null ? { fromPath } : {}),
          ...(contentSource !== null ? { contentSource } : {}) };
      }
    })();
  }

  const hasDisappearances = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'disappearances'").get();
  const alertColumns = db.prepare("PRAGMA table_info(disappearances)").all().map(column => column.name);
  const resolution = alertColumns.includes("resolution") ? ", d.resolvedMs, d.resolution" : "";
  function* disappearances({ deviceId, path } = {}) {
    if (!hasDisappearances) return;
    const statement = db.prepare(`SELECT d.report, d.notifiedAt${resolution} FROM disappearances d
      JOIN entries e ON e.seq = d.seq
      WHERE (? IS NULL OR e.deviceId = ?) AND (? IS NULL OR e.path = ?)
      ORDER BY d.seq`);
    const name = path === undefined ? null : journalPath(path);
    for (const row of statement.iterate(deviceId ?? null, deviceId ?? null, name, name)) {
      yield { ...JSON.parse(row.report), notifiedAt: row.notifiedAt,
        ...(row.resolution ? { resolution: row.resolution, resolvedAt: new Date(row.resolvedMs).toISOString() } : {}) };
    }
  }

  // Plans a server prepared and neither confirmed nor abandoned (publications to verify, or still in
  // their wait): state as the journal observed it, the copy's check, and whether a person was shown or
  // handled the notice. Read-only: the reader decides nothing about the wait.
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
  function* publications() {
    if (!hasTable("prepared_versions")) return;
    const abandoned = db.prepare("SELECT 1 FROM pragma_table_info('prepared_versions') WHERE name = 'abandonedMs'").get()
      ? "p.abandonedMs IS NULL" : "1";
    const notices = hasTable("publication_notices");
    const firstAfter = db.prepare("SELECT seq, event, sha256 FROM entries WHERE path = ? AND seq > ? ORDER BY seq LIMIT 1");
    const linked = db.prepare("SELECT 1 FROM prepared_versions WHERE publishedSeq = ?");
    for (const row of db.prepare(`SELECT p.planId, p.path, p.sha256, p.size, p.preparedMs, p.afterSeq,
        ${notices ? "n.notifiedAt, n.resolvedMs, n.resolution" : "NULL AS notifiedAt, NULL AS resolvedMs, NULL AS resolution"}
        FROM prepared_versions p ${notices ? "LEFT JOIN publication_notices n ON n.planId = p.planId" : ""}
        WHERE p.publishedSeq IS NULL AND ${abandoned} ORDER BY p.rowid`).all()) {
      const first = firstAfter.get(row.path, row.afterSeq);
      const state = !first ? "prepared" : (first.event === "create" || first.event === "modify") && first.sha256 === row.sha256 &&
        !linked.get(first.seq) ? "observed" : "diverged";
      let copy = "intact";
      try { if (!verifiedBytes(get.get(row.sha256)?.bytes, row.sha256)) copy = "failed"; } catch { copy = "failed"; }
      yield { planId: row.planId, path: row.path, sha256: row.sha256, size: row.size,
        preparedAt: new Date(row.preparedMs).toISOString(), state, copy, notifiedAt: row.notifiedAt,
        ...(row.resolvedMs !== null ? { resolution: row.resolution, resolvedAt: new Date(row.resolvedMs).toISOString() } : {}) };
    }
  }

  // The 'error' causes and their history (refusal_causes), as the journal keeps them: the identity of
  // what was refused, the recovery's attestation, and what ended each one. Read-only.
  function* causes() {
    if (!hasTable("refusal_causes")) return;
    for (const row of db.prepare("SELECT * FROM refusal_causes ORDER BY id").all()) {
      yield { id: row.id, kind: row.kind, path: row.path, sha256: row.sha256, size: row.size, planId: row.planId,
        refusedAt: new Date(row.refusedMs).toISOString(), count: row.count, attestation: row.attestation,
        ...(row.attestedMs !== null ? { attestedAt: new Date(row.attestedMs).toISOString(), currentSha256: row.currentSha256 } : {}),
        active: row.liftedMs === null,
        ...(row.liftedMs !== null ? { liftedAt: new Date(row.liftedMs).toISOString(), liftedBy: row.liftedBy, proof: row.proof,
          resolution: row.resolution } : {}) };
    }
  }

  const get = db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?");
  function restore(hash) {
    if (!/^[\da-f]{64}$/.test(hash)) throw new Error("Expected a lowercase SHA-256");
    return verifiedBytes(get.get(hash)?.bytes, hash);
  }

  function* exportDevice(deviceId) {
    if (!deviceId) throw new Error("Device ID required");
    // A read transaction pins all rows and bytes to one view while the writer prunes.
    db.exec("BEGIN");
    try {
      const exported = new Set();
      for (const entry of entries({ deviceId })) {
        yield { type: "entry", entry };
        for (const hash of [entry.sha256, entry.previousSha256]) {
          if (!hash || exported.has(hash)) continue;
          exported.add(hash);
          const bytes = restore(hash);
          if (bytes === null && hash === entry.sha256) throw new Error("Journal entry has no blob");
          if (bytes !== null) yield { type: "blob", sha256: hash, base64: bytes.toString("base64") };
        }
      }
    } finally {
      db.exec("ROLLBACK");
    }
  }

  return { entries, restore, exportDevice, disappearances, publications, causes, close: () => db.close() };
}

module.exports = { openReader };

if (require.main === module) {
  const { once } = require("node:events");
  async function write(data) {
    if (!process.stdout.write(data)) await once(process.stdout, "drain");
  }
  async function run(argv) {
    const at = argv.indexOf("--file");
    const file = at < 0 ? undefined : argv[at + 1];
    const [command, directory, ...args] = at < 0 ? argv : [...argv.slice(0, at), ...argv.slice(at + 2)];
    if (!directory || !["list", "get", "export", "disappearances", "publications", "causes"].includes(command) || (at >= 0 && !file)) {
      throw new Error("Usage: node reader.cjs list|get|export|disappearances|publications|causes <journal-dir> [path/since/until, sha256 or deviceId] [--file <journal file>]");
    }
    const reader = openReader(directory, file === undefined ? {} : { file });
    try {
      if (command === "get") {
        const bytes = reader.restore(args[0]);
        if (bytes === null) throw new Error("Blob is absent");
        await write(bytes);
      } else {
        const records = command === "list"
          ? reader.entries({ path: args[0] || undefined, since: args[1] || undefined, until: args[2] || undefined })
          : command === "disappearances" ? reader.disappearances({ deviceId: args[0] || undefined })
            : command === "publications" ? reader.publications()
              : command === "causes" ? reader.causes() : reader.exportDevice(args[0]);
        for (const record of records) await write(JSON.stringify(record) + "\n");
      }
    } finally {
      reader.close();
    }
  }
  run(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
