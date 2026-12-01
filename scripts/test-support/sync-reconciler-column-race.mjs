// Several processes open the same fresh database at once, during the migration of the reconciler's columns (the
// governed journal's `owner`, the ledger's `publication_rank` and `unconfirmed`). Each child reads the columns, then
// waits at a barrier until every child has read them, so all of them see the column as missing before any adds it.
// Every opening must succeed (CI failure of 8023b353: "duplicate column name: owner").
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const CHILDREN = 4;
const tables = { journal: "sync_reconciler_publications", ledger: "sync_reconciler_writes" };
const [mode, kind, dir, slot] = process.argv.slice(2);

if (mode === "child") {
  await import("./isolated-state.mjs");
  const pause = new Int32Array(new SharedArrayBuffer(4));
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
        const until = Date.now() + 10_000;
        while (readdirSync(dir).filter(name => name.startsWith("read-")).length < CHILDREN && Date.now() < until) Atomics.wait(pause, 0, 0, 5);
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
    console.log(JSON.stringify({ ok: true }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, message: String(error?.message ?? error) }));
  }
}

/** Run CHILDREN openings of a fresh database of `kind` in parallel; resolves to their results. */
export async function race(kind) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "optimike-column-race-"));
  try {
    // The tables exist (an older release), the new columns do not: the race is on the migration only.
    const db = new DatabaseSync(path.join(dir, "test.sqlite"));
    db.exec(kind === "journal"
      ? `CREATE TABLE sync_reconciler_publications (rank INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL UNIQUE,
          path TEXT NOT NULL, before_sha256 TEXT NOT NULL, after_sha256 TEXT NOT NULL, before_text TEXT, after_text TEXT,
          committed_at_ms INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('intent', 'published'))) STRICT`
      : `CREATE TABLE sync_reconciler_writes (operation_id TEXT PRIMARY KEY, path TEXT NOT NULL, before_sha256 TEXT NOT NULL,
          after_sha256 TEXT NOT NULL, before_text TEXT, after_text TEXT, committed_at_ms INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'awaiting_upload', checked_at_ms INTEGER, proposal_id TEXT) STRICT`);
    db.close();
    const self = fileURLToPath(import.meta.url);
    return await Promise.all(Array.from({ length: CHILDREN }, (_, i) => new Promise(resolve => {
      const child = spawn(process.execPath, [self, "child", kind, dir, String(i)], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.on("close", status => {
        try { resolve(JSON.parse(out.trim().split("\n").at(-1))); } catch { resolve({ ok: false, message: `exit ${status}: ${out}` }); }
      });
    })));
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}
