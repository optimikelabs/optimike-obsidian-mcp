import { DatabaseSync, StatementSync } from "node:sqlite";
import { constants, createRequire, enableCompileCache } from "node:module";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";
import { writeHeapSnapshot } from "node:v8";
const target = path.join(process.env.OBSIDIAN_VAULT, ".obsidian", "nested", "blocked.sqlite");
const native = createRequire(import.meta.url)("node:sqlite");
assert.throws(() => new DatabaseSync(target));
assert.throws(() => new native.DatabaseSync(target));
assert.throws(() => new DatabaseSync(path.relative(process.cwd(), target)));
assert.throws(() => new DatabaseSync(pathToFileURL(target).href));
assert.throws(() => new DatabaseSync(pathToFileURL(target)));
assert.throws(() => new DatabaseSync(Buffer.from(target)));
assert.throws(() => new DatabaseSync("file::memory:"));
assert.throws(() => new DatabaseSync(":memory:", { allowExtension: true }));
assert.throws(() => new DatabaseSync(":memory:", { open: false }));
Object.defineProperty(Object.prototype, "limits", {
  configurable: true,
  get() { throw new Error("inherited SQLite limits touched"); },
});
try {
  new DatabaseSync(":memory:").close();
} finally {
  delete Object.prototype.limits;
}
assert.equal(process.getBuiltinModule("node:sqlite").DatabaseSync, DatabaseSync);
assert.equal((await import("node:sqlite")).default.DatabaseSync, DatabaseSync);
assert.throws(() => writeFileSync(target, ""), { code: "ERR_ACCESS_DENIED" });
assert.throws(() => writeFileSync(path.join("linked", "blocked"), ""), { code: "ERR_ACCESS_DENIED" });
assert.throws(() => process.report.writeReport(path.resolve("report.json")));
assert.throws(() => writeHeapSnapshot(path.resolve("heap.heapsnapshot")));
const cache = enableCompileCache(path.resolve("compile-cache"));
assert.ok(cache.status === constants.compileCacheStatus.DISABLED ||
          cache.status === constants.compileCacheStatus.FAILED);
assert.equal(process.permission.has("fs.write", target), false);
assert.equal(process.permission.has("child"), false);
assert.equal(process.permission.has("worker"), false);
assert.equal(process.permission.has("addons"), false);
const db = new DatabaseSync(":memory:");
const denied = { message: "SQLite operation is unavailable in the mirror." };
assert.throws(() => native.backup(db, target), denied);
for (const method of ["createTagStore", "open", "createSession", "location", "futureMethod", Symbol.dispose]) {
  assert.throws(() => db[method](), denied, String(method));
}
const sqlPath = "'" + target.replaceAll("'", "''") + "'";
assert.throws(() => db.exec("ATTACH DATABASE " + sqlPath + " AS denied"));
assert.throws(() => db.prepare("VACUUM INTO " + sqlPath));
assert.throws(() => db.exec("PRAGMA temp_store = FILE"));
for (const sql of [
  "PRAGMA 'temp_store'",
  'PRAGMA "writable_schema"',
  "PRAGMA main . journal_mode",
  "PRAGMA cache_spill",
  "ATTACH /* comment */ ':memory:' AS denied",
  "ATTACH\r':memory:' AS denied",
  "DETACH denied",
]) {
  assert.throws(() => db.exec(sql), denied, sql);
  assert.throws(() => db.prepare(sql), denied, sql);
}
db.exec("CREATE TABLE memory_only (id)");
db.exec("pRaGmA busy_timeout = 50");
assert.equal(db.prepare("PRAGMA table_info(memory_only)").get().name, "id");
assert.equal(db.prepare("SELECT 'ATTACH', 'PRAGMA temp_store'").get()["'ATTACH'"], "ATTACH");
for (const [owner, key] of [
  [String.prototype, "replace"], [String.prototype, "toUpperCase"],
  [RegExp.prototype, "test"], [RegExp.prototype, "exec"],
  [RegExp.prototype, Symbol.replace], [Reflect, "apply"], [Set.prototype, "has"],
  [StatementSync.prototype, "get"],
]) {
  const original = Object.getOwnPropertyDescriptor(owner, key);
  let failure;
  let allowed;
  Object.defineProperty(owner, key, { ...original, value: () => {
    throw new Error("mutable intrinsic touched");
  } });
  try {
    try { db.exec("ATTACH ':memory:' AS denied"); }
    catch (error) { failure = error; }
    allowed = db.prepare("PRAGMA busy_timeout").get().timeout;
  } finally {
    Object.defineProperty(owner, key, original);
  }
  assert.equal(failure?.message, denied.message, String(key));
  assert.equal(allowed, 50, String(key));
}
const stmt = db.prepare("SELECT id FROM memory_only");
for (const method of ["columns", "setAllowBareNamedParameters", "futureMethod"]) {
  assert.throws(() => stmt[method](), denied, method);
}
assert.throws(() => stmt.iterate().futureMethod(), denied);
db.close();
