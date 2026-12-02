// SQLite concurrency of the reconciler's databases, in real processes.
// - race(kind, n): n processes open the same database at once during the migration of the reconciler's columns (the
//   governed journal's `owner`, the ledger's `publication_rank` and `unconfirmed`). Each child reads the columns, then
//   waits at a barrier until every child has read them, so all of them see the column as missing before any adds it.
//   Every opening must succeed (CI failures of 8023b353, "duplicate column name: owner", and of 9d4e7d26 on Windows,
//   "database is locked").
// - mixed(): a publishing process (journal intents) and a checking process (pending import into the ledger) open
//   fresh databases and work on them at the same time; neither may fail with "database is locked".
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const tables = { journal: "sync_reconciler_publications", ledger: "sync_reconciler_writes" };
const [mode, kind, dir, slot, count] = process.argv.slice(2);
const pause = new Int32Array(new SharedArrayBuffer(4));
const report = result => console.log(JSON.stringify(result));
const failure = error => ({ ok: false, message: String(error?.message ?? error) });

if (mode === "child") {
  await import("./isolated-state.mjs");
  const prepare = DatabaseSync.prototype.prepare;
  let waited = false;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (waited || sql !== `PRAGMA table_info(${tables[kind]})`) return statement;
    return {
      all: (...args) => {
        const rows = statement.all(...args);
        waited = true;
        writeFileSync(path.join(dir, `read-${slot}`), "");
        const until = Date.now() + 15_000;
        while (readdirSync(dir).filter(name => name.startsWith("read-")).length < Number(count) && Date.now() < until) Atomics.wait(pause, 0, 0, 5);
        return rows;
      },
    };
  };
  try {
    if (kind === "journal") {
      const { ObsidianNoteReplaceJournal } = await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
      new ObsidianNoteReplaceJournal(path.join(dir, "test.sqlite")).close();
    } else {
      const { SyncReconcilerLedger } = await import("../../dist/services/syncReconciler/ledger.js");
      new SyncReconcilerLedger(path.join(dir, "test.sqlite")).close();
    }
    report({ ok: true });
  } catch (error) { report(failure(error)); }
}

if (mode === "mixed-child") {
  await import("./isolated-state.mjs");
  try {
    const { ObsidianNoteReplaceJournal } = await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
    const journal = new ObsidianNoteReplaceJournal(path.join(dir, "governed.sqlite"));
    if (kind === "publish") {
      for (let i = 0; i < 40; i++) {
        const write = { operationId: `op-${i}`, path: `n-${i}.md`, beforeSha256: "a", afterSha256: "b", beforeText: "", afterText: `L${i}\n`,
          committedAtMs: i };
        journal.recordPublicationIntent(write);
        journal.markPublicationPublished(write.operationId);
      }
    } else {
      const { SyncReconcilerLedger } = await import("../../dist/services/syncReconciler/ledger.js");
      const ledger = new SyncReconcilerLedger(path.join(dir, "reconciler.sqlite"));
      const until = Date.now() + 20_000;
      let imported = 0;
      while (imported < 40 && Date.now() < until) {
        for (const write of journal.pendingPublications()) {
          ledger.transaction(() => { ledger.recordWrite(write); ledger.watch(write.path, 10, 1); });
          journal.clearPendingPublication(write.operationId);
          imported++;
        }
        Atomics.wait(pause, 0, 0, 2);
      }
      ledger.close();
      if (imported < 40) throw new Error(`imported ${imported}/40`);
    }
    journal.close();
    report({ ok: true });
  } catch (error) { report(failure(error)); }
}

function child(args) {
  return new Promise(resolve => {
    const process_ = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    process_.stdout.on("data", chunk => { out += chunk; });
    process_.on("close", status => {
      try { resolve(JSON.parse(out.trim().split("\n").at(-1))); } catch { resolve({ ok: false, message: `exit ${status}: ${out}` }); }
    });
  });
}

/** Run `n` openings of a database of `kind` (tables of an older release, new columns missing) in parallel. */
export async function race(kind, n = 4) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "optimike-column-race-"));
  try {
    const db = new DatabaseSync(path.join(dir, "test.sqlite"));
    db.exec(kind === "journal"
      ? `CREATE TABLE sync_reconciler_publications (rank INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL UNIQUE,
          path TEXT NOT NULL, before_sha256 TEXT NOT NULL, after_sha256 TEXT NOT NULL, before_text TEXT, after_text TEXT,
          committed_at_ms INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('intent', 'published'))) STRICT`
      : `CREATE TABLE sync_reconciler_writes (operation_id TEXT PRIMARY KEY, path TEXT NOT NULL, before_sha256 TEXT NOT NULL,
          after_sha256 TEXT NOT NULL, before_text TEXT, after_text TEXT, committed_at_ms INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'awaiting_upload', checked_at_ms INTEGER, proposal_id TEXT) STRICT`);
    db.close();
    return await Promise.all(Array.from({ length: n }, (_, i) => child(["child", kind, dir, String(i), String(n)])));
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

/** A publishing process and a checking process on fresh shared databases, at the same time. */
export async function mixed() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "optimike-sqlite-mixed-"));
  try {
    return await Promise.all([child(["mixed-child", "publish", dir]), child(["mixed-child", "check", dir])]);
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}
