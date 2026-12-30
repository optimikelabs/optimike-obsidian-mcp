const { DatabaseSync } = require("node:sqlite");
const { readdirSync, lstatSync } = require("node:fs");
const { join, basename, dirname } = require("node:path");
const { DB_NAME, DEVICE_NAME, preparePortably, SAME_CONTENT_QUERY, sameContentNames } = require("./store.cjs");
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

// The alert lists of the store, read without writing (the MCP server's obsidian_save_journal_alerts):
// - publicationNotices(which) gives what the store's publicationNotices(which) gives (publicationsToVerify):
//   the same plans, states, reasons, synthetic identities and order. Open: plans neither confirmed nor
//   handled by a person, past their wait unless diverged or abandoned; an abandoned plan stays shown once
//   observed, diverged or shown (it then has a publication_notices row). Closed: the notices a person
//   handled (resolution and date), kept as history.
// - losses(which): what the store's openDisappearances() / closedDisappearances() give, in their order: the loss
//   alerts (disappearances), the refused captures (capture_refusals), the alert a full journal could only count in
//   its saturation marker, and the notices of earlier journal and device files. An earlier file that a full journal
//   could not record is found in the folder when the list is read (the store finds it when it opens), so its
//   savedAt is the reader's clock.
// The wait is read from the journal's own clock, as a journal connection that has not sampled it yet
// reads it (store.cjs, retentionClock.peek): its age, plus the wall time since its last sample when that
// gap is credible. No rule of its own: the parity is a test (test/alert-reader.test.cjs).
// Read-only: no notice is marked shown or handled, no plan is settled or confirmed, nothing is repaired.
// The constants below are the store's (store.cjs keeps them private).
const PUBLICATION_WAIT_MS = 15 * 60_000;
const PUBLICATION_ALERT = -2_000_000_000_000;
const EARLIER_ALERT = -1_000_000_000_000;
const UNRECORDED_ALERT = -999_999_999_999;
const EARLIER_JOURNAL = /^journal(?:-format-\d+)?\.sqlite$/;
const EARLIER_DEVICE = /^device(?:-format-\d+)?\.sqlite$/;
const MAX_CLOSED_GAP_MS = 7 * 86_400_000;
function openAlertReader(directory, { file = DB_NAME, now = Date.now } = {}) {
  if (basename(file) !== file || !/\.sqlite$/.test(file)) throw new Error("Expected a journal file name in the journal folder");
  const db = preparePortably(new DatabaseSync(join(directory, file), { readOnly: true }));
  db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
  const { sha256 } = require("./paths.cjs");
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
  const columns = table => new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(row => row.name));
  const blob = db.prepare("SELECT bytes FROM blobs WHERE sha256 = ?");

  function journalAge() {
    if (!hasTable("retention_clock")) return null;
    const previous = db.prepare("SELECT highWallMs AS lastWallMs, ageMs FROM retention_clock").get();
    if (!previous) return null;
    const delta = now() - previous.lastWallMs;
    return delta >= 0 && delta <= MAX_CLOSED_GAP_MS ? previous.ageMs + delta : previous.ageMs;
  }
  const waitLeft = (plan, age) => plan.ageMs != null && age != null ? plan.ageMs + PUBLICATION_WAIT_MS - age
    : plan.untilMs - now();

  function publicationNotices(which) {
    if (!hasTable("prepared_versions")) return [];
    const plans = columns("prepared_versions");
    const optional = name => plans.has(name) ? "p." + name : "NULL";
    const table = hasTable("publication_notices");
    const handled = table ? "n.notifiedAt, n.resolvedMs, n.resolution" : "NULL AS notifiedAt, NULL AS resolvedMs, NULL AS resolution";
    const fields = `p.rowid AS id, p.planId, p.path, p.sha256, p.size, p.preparedMs, p.afterSeq, p.publishedSeq,
      ${optional("abandonedMs")} AS abandonedMs, ${optional("preparedAgeMs")} AS preparedAgeMs,
      ${optional("baseSha256")} AS baseSha256, ${handled}`;
    const rows = which === "closed"
      ? (table ? db.prepare(`SELECT ${fields} FROM publication_notices n JOIN prepared_versions p ON p.planId = n.planId
        WHERE n.resolvedMs IS NOT NULL ORDER BY n.resolvedMs DESC, p.rowid`).all() : [])
      : db.prepare(`SELECT ${fields} FROM prepared_versions p ${table ? "LEFT JOIN publication_notices n ON n.planId = p.planId" : ""}
        WHERE p.publishedSeq IS NULL AND ${table ? `n.resolvedMs IS NULL AND (${optional("abandonedMs")} IS NULL OR n.planId IS NOT NULL)`
          : `${optional("abandonedMs")} IS NULL`}
        ORDER BY p.rowid`).all();
    const captured = columns("entries").has("capturedMs") ? "capturedMs" : "NULL AS capturedMs";
    const firstAfter = db.prepare(`SELECT seq, event, sha256, ${captured} FROM entries WHERE path = ? AND seq > ? ORDER BY seq LIMIT 1`);
    const linked = db.prepare("SELECT 1 FROM prepared_versions WHERE publishedSeq = ?");
    const notices = [];
    let age;
    for (const row of rows) {
      let state = "published";
      if (row.publishedSeq === null) {
        const first = firstAfter.get(row.path, row.afterSeq);
        state = !first ? "prepared" : (first.event === "create" || first.event === "modify") && first.sha256 === row.sha256 &&
          !linked.get(first.seq) ? "observed" : "diverged";
      }
      let copy = "failed";
      try { const stored = blob.get(row.sha256)?.bytes; if (stored != null && sha256(stored) === row.sha256) copy = "intact"; } catch { /* failed */ }
      const abandonedAt = row.abandonedMs !== null ? new Date(row.abandonedMs).toISOString() : undefined;
      // An abandoned plan waits for nothing: its notice stays open from the abandonment on.
      if (which !== "closed" && state !== "diverged" && !abandonedAt) {
        const first = state === "observed" ? firstAfter.get(row.path, row.afterSeq) : null;
        age ??= journalAge();
        if (waitLeft({ ageMs: row.preparedAgeMs, untilMs: Math.min(row.preparedMs, first?.capturedMs ?? Infinity) +
          PUBLICATION_WAIT_MS }, age) > 0) continue;
      }
      const settledBy = abandonedAt ? "no server confirmed it, and a server then abandoned it" : "no server confirmed or abandoned it";
      const what = state === "diverged" ? "another version reached " + row.path + " before any server confirmed it" +
        (abandonedAt ? "; a server then abandoned it" : "")
        : state === "observed" ? "its bytes reached " + row.path + ", but " + settledBy
          : "no version of it was observed, and " + settledBy;
      notices.push({ kind: "verification-impossible", reasonCode: "publication-unverified", author: "agent",
        planId: row.planId, state, copy, ...(abandonedAt ? { abandonedAt } : {}),
        reason: "Publication to verify (plan " + row.planId + "): " + what + ". Its exact bytes are kept in this journal (SHA-256 " +
          row.sha256 + ", " + row.size + " bytes): node reader.cjs get \"" + directory + "\" " + row.sha256 +
          ". Ask the server for obsidian_note_create_status on this plan; it never writes again.",
        seq: 0, triggerSeq: PUBLICATION_ALERT - row.id, path: row.path, origin: "external",
        event: row.baseSha256 === null ? "create" : "modify", savedAt: new Date(row.preparedMs).toISOString(), sha256: row.sha256,
        size: row.size, notifiedAt: row.notifiedAt ?? null,
        ...(which === "closed" ? { resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution } : {}) });
    }
    return notices;
  }

  const handledAs = (which, row) => which === "closed" ? { resolvedAt: new Date(row.resolvedMs).toISOString(), resolution: row.resolution } : {};
  function disappearanceRows(which) {
    if (!hasTable("disappearances")) return [];
    const resolvable = columns("disappearances").has("resolution");
    if (which === "closed" && !resolvable) return [];
    const rows = which === "closed"
      ? db.prepare(`SELECT seq, triggerSeq, report, notifiedAt, resolvedMs, resolution FROM disappearances
        WHERE resolvedMs IS NOT NULL ORDER BY resolvedMs DESC, seq, triggerSeq`).all()
      : db.prepare(`SELECT seq, triggerSeq, report, notifiedAt FROM disappearances
        ${resolvable ? "WHERE resolvedMs IS NULL" : ""} ORDER BY seq, triggerSeq`).all();
    // N6: on an open loss, the same bytes found now under other names, marked unproven (as store.cjs shows them).
    // The heads are asked once per content, whatever the number of alerts that share it.
    const same = which === "open" && hasTable("heads") ? db.prepare(SAME_CONTENT_QUERY) : null;
    const names = sameContentNames(digest => same.all(digest));
    const withSameContent = report => {
      const paths = same ? names(report) : [];
      return paths.length ? { ...report, identicalContentAt: paths, identicalContentProven: false } : report;
    };
    return rows.map(row => ({ ...withSameContent(JSON.parse(row.report)), seq: row.seq, triggerSeq: row.triggerSeq, notifiedAt: row.notifiedAt,
      ...handledAs(which, row) }));
  }
  // Refused captures (store.cjs refusalFinding), open until a person handles them, then kept as history.
  function refusals(which) {
    if (!hasTable("capture_refusals")) return [];
    const cause = columns("capture_refusals").has("cause") ? "cause" : "NULL AS cause";
    return db.prepare(`SELECT id, path, origin, event, lastMs, count, notifiedAt, resolvedMs, resolution, ${cause} FROM capture_refusals
      WHERE resolvedMs IS ${which === "closed" ? "NOT NULL ORDER BY resolvedMs DESC, id" : "NULL ORDER BY id"}`).all().map(row => {
      const { id, path, origin, event, lastMs, count, notifiedAt } = row;
      const versions = count + (count === 1 ? " version was" : " versions were");
      const reason = row.cause === "error"
        ? "Save journal storage refused " + count + (count === 1 ? " version" : " versions") +
          " for an error neither the size limit nor the disk explains; the journal has room." +
          " Agent writes stay suspended: open the review and run the controlled recovery, which never writes in the vault." +
          " If the error lasts, check the disk and the journal storage folder."
        : row.cause === "disk"
          ? "Save journal could not copy: the disk is full. " + versions + " not copied, and other notes may also have uncopied versions." +
            " Free disk space, then reload the plugin."
          : "Save journal is full: " + versions + " not copied, and other notes may also have uncopied versions." +
            " Increase maxBytes in settings.json or free disk space, then reload the plugin.";
      return { kind: "verification-impossible", reasonCode: "journal-capacity", ...(row.cause ? { refusalCause: row.cause } : {}),
        reason, seq: 0, triggerSeq: -id, path, origin, event, savedAt: new Date(lastMs).toISOString(), sha256: null, notifiedAt,
        ...handledAs(which, row) };
    });
  }
  // Watched notes the last runs could not read, and none has read since: not verified, neither lost nor kept.
  const unreadNotes = () => !hasTable("retention_unreadable") ? []
    : db.prepare("SELECT path FROM retention_unreadable ORDER BY path").all().map(row => row.path);
  // Alerts the journal could only count in its saturation marker (store.cjs unrecordedAlerts): one alert.
  function unrecorded(which) {
    if (!hasTable("retention_clock") || !columns("retention_clock").has("unrecorded")) return [];
    const m = db.prepare(`SELECT unrecorded, unrecordedNotified, unrecordedNotifiedAt, unrecordedHandled, unrecordedResolvedMs,
      unrecordedResolution, unrecordedRefusal, unrecordedIntegrity FROM retention_clock WHERE slot = 1`).get();
    const closed = which === "closed";
    const count = !m ? 0 : closed ? m.unrecordedHandled : m.unrecorded - m.unrecordedHandled;
    if (count <= 0 || (closed && m.unrecordedResolvedMs === null)) return [];
    const after = closed ? 0 : m.unrecordedHandled, upTo = closed ? m.unrecordedHandled : m.unrecorded;
    const pick = text => { const report = text && JSON.parse(text); return report && report.n > after && report.n <= upTo ? report : null; };
    const refusal = pick(m.unrecordedRefusal), integrity = pick(m.unrecordedIntegrity);
    const last = integrity ?? refusal ?? { path: DB_NAME, savedAt: null };
    return [{ kind: "verification-impossible", reasonCode: integrity ? "blob-integrity" : "journal-capacity",
      reason: "Save journal is full: " + count + (count === 1 ? " alert" : " alerts") +
        " could not be recorded in full and " + (count === 1 ? "is" : "are") + " counted here." +
        (integrity ? " Stored bytes failed their SHA-256 check (" + integrity.sha256 + ", " + integrity.path + ")." : "") +
        (refusal ? " A version of " + refusal.path + " was not copied, and other notes may also have uncopied versions." : "") +
        " Increase maxBytes in settings.json or free disk space, then reload the plugin.",
      seq: 0, triggerSeq: UNRECORDED_ALERT, path: last.path, origin: last.origin ?? "external",
      event: last.event ?? "modify", savedAt: last.savedAt, sha256: integrity?.sha256 ?? null, unrecorded: count,
      notifiedAt: closed || m.unrecordedNotified >= m.unrecorded ? m.unrecordedNotifiedAt : null,
      ...(closed ? { resolvedAt: new Date(m.unrecordedResolvedMs).toISOString(), resolution: m.unrecordedResolution } : {}) }];
  }
  // Earlier journal and device files (store.cjs earlierNotices): the recorded ones, and while open, those
  // found beside the journal that a full journal could not record.
  function earlier(which) {
    const rows = hasTable("earlier_journals") ? db.prepare(`SELECT id, file, size, foundMs, notifiedAt, resolvedMs, resolution
      FROM earlier_journals WHERE resolvedMs IS ${which === "closed" ? "NOT " : ""}NULL ORDER BY id`).all() : [];
    if (which !== "closed") {
      const known = new Set(hasTable("earlier_journals") ? db.prepare("SELECT file FROM earlier_journals").all().map(row => row.file) : []);
      const found = [];
      for (const [folder, pattern, current] of [[dirname(directory), EARLIER_DEVICE, DEVICE_NAME], [directory, EARLIER_JOURNAL, file]]) {
        for (const name of readdirSync(folder)) {
          const at = join(folder, name), stat = name !== current && pattern.test(name) && lstatSync(at);
          if (stat && stat.isFile() && !known.has(at)) found.push({ file: at, size: stat.size });
        }
      }
      rows.push(...found.map((row, index) => ({ ...row, id: 1_000_000 + index, foundMs: now(), notifiedAt: null })));
    }
    return rows.map(row => {
      const name = basename(row.file);
      return { kind: "verification-impossible", reasonCode: "earlier-journal",
        reason: EARLIER_DEVICE.test(name)
          ? "An earlier device file is kept unchanged at " + row.file + " (" + row.size + " bytes). It holds no saved version."
          : "An earlier save journal is kept unchanged at " + row.file + " (" + row.size + " bytes). It records no new" +
            " version; new saves go to " + DB_NAME + ". Its saved versions stay readable: node reader.cjs list \"" +
            dirname(row.file) + "\" --file " + name,
        seq: 0, triggerSeq: EARLIER_ALERT - row.id, path: name, origin: "external", event: "modify",
        savedAt: new Date(row.foundMs).toISOString(), sha256: null, notifiedAt: row.notifiedAt ?? null, ...handledAs(which, row) };
    });
  }
  function losses(which) {
    return [...disappearanceRows(which), ...refusals(which), ...unrecorded(which), ...earlier(which)];
  }

  // The kept bytes of one notice (its plan's copy) or one loss (the lost version, as restoreDisappearance
  // finds it), checked against their SHA-256: { sha256, bytes } (bytes null when absent or failing the check),
  // or null when the journal has no such alert or no version to give back.
  const verified = hash => { try { return verifiedBytes(blob.get(hash)?.bytes, hash); } catch { return null; } };
  function restoreAlert({ seq, triggerSeq }) {
    let hash;
    if (seq === 0 && triggerSeq <= PUBLICATION_ALERT) {
      hash = hasTable("prepared_versions") ? db.prepare("SELECT sha256 FROM prepared_versions WHERE rowid = ?")
        .get(PUBLICATION_ALERT - triggerSeq)?.sha256 : undefined;
    } else if (hasTable("disappearances")) {
      hash = db.prepare(`SELECT e.sha256 FROM disappearances d JOIN entries e ON e.seq = d.seq
        WHERE d.seq = ? AND d.triggerSeq = ? AND json_extract(d.report, '$.reasonCode') IS NOT 'preimage-unknown' LIMIT 1`)
        .get(seq, triggerSeq)?.sha256;
    }
    return hash ? { sha256: hash, bytes: verified(hash) } : null;
  }

  // One consistent view for a whole answer: a read transaction, rolled back.
  function read(run) {
    db.exec("BEGIN");
    try { return run(); }
    finally { db.exec("ROLLBACK"); }
  }

  return { read, publicationNotices, losses, unreadNotes, restoreAlert, close: () => db.close() };
}

module.exports = { openReader, openAlertReader };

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
