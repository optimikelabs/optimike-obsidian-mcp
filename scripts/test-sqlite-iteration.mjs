import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Node 22.13 to 22.15 finalize a SQLite statement whose iteration is still running once the
// optimized code no longer keeps it: a temporary receiver, and also a local variable that is not
// used after the loop starts; the worker then dies ("statement has been finalized", SIGSEGV).
// Every iteration in src goes through rowsOf (src/services/sqliteRows.ts), which holds its
// statement until the last row.
//
// A call can reach iterate in many shapes (.iterate(, ?.iterate(, iterate?.(, ["iterate"],
// destructuring, .call, .bind, Reflect.apply), so this guard refuses the word itself anywhere in
// src, comments and strings included, outside two audited files:
// - services/sqliteRows.ts, the helper;
// - services/shadowParity/sqliteGuard.ts, the shadow-parity authorizer proxy. It wraps iterate
//   through Reflect.apply and refuses to start without setAuthorizer (Node 24.10 and later), so it
//   never runs on Node 22.13 to 22.15; a caller that goes through rowsOf still holds the statement.
// Rename a comment that says "iterate" (for example "loop over") rather than adding a file here.
const allowed = new Set([
  path.join("services", "sqliteRows.ts"),
  path.join("services", "shadowParity", "sqliteGuard.ts"),
]);

test("every SQLite iteration in src goes through rowsOf", async () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const found = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:[cm]?[jt]s)$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const name = path.relative(root, file);
    if (allowed.has(name)) continue;
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(/\biterate\b/g)) {
      found.push(`${name}:${text.slice(0, match.index).split("\n").length}`);
    }
  }
  assert.deepEqual(found, [], "use rowsOf (src/services/sqliteRows.ts) instead of iterate; " +
    "this guard also refuses the word in comments and strings");
});
