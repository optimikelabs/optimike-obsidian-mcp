// Inspect the native connection independently of the SQL filter. This probe
// runs in its own restricted process and only constructs in-memory databases.
import assert from "node:assert/strict";
import sqlite from "node:sqlite";

let connection;
sqlite.DatabaseSync = new Proxy(sqlite.DatabaseSync, {
  construct(NativeDatabase, args) {
    assert.equal(args[0], ":memory:");
    connection = new NativeDatabase(...args);
    return connection;
  },
});
await import("../../dist/services/shadowParity/sqliteGuard.js");

const guarded = new sqlite.DatabaseSync(":memory:", { defensive: false });
try {
  assert.ok(connection);
  for (const sql of [
    "ATTACH ':memory:' AS denied",
    "DETACH denied",
    "VACUUM INTO ':memory:'",
    "PRAGMA user_version",
  ]) {
    assert.throws(() => connection.exec(sql), { code: "ERR_SQLITE_ERROR", errcode: 23 }, sql);
  }
  connection.exec("PrAgMa busy_timeout = 42");
  assert.equal(connection.prepare("PRAGMA busy_timeout").get().timeout, 42);
  assert.throws(() => connection.enableLoadExtension(true));
  if (connection.limits) assert.equal(connection.limits.attach, 0);

  // Isolate defensive mode and temp storage from the authorizer on this
  // disposable connection so their effective settings can be read.
  connection.setAuthorizer(null);
  if (connection.enableDefensive) {
    connection.exec("PRAGMA writable_schema = ON");
    assert.equal(connection.prepare("PRAGMA writable_schema").get().writable_schema, 0);
  }
  assert.equal(connection.prepare("PRAGMA temp_store").get().temp_store, 2);
} finally {
  guarded.close();
}
