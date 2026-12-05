import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Node 22.13 to 22.15 finalize a SQLite statement whose iteration is still running once the
// optimized code no longer keeps it: a temporary receiver, and also a local variable that is not
// used after the loop starts; the worker then dies ("statement has been finalized", SIGSEGV).
// Every iteration in src goes through rowsOf (src/services/sqliteRows.ts), which holds its
// statement until the last row. Any other iterate call in src is refused here.
test("every SQLite iteration in src goes through rowsOf", async () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const helper = path.join("services", "sqliteRows.ts");
  const found = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const name = path.relative(root, file);
    if (name === helper) continue;
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(/\.\s*iterate\s*\(|\[\s*["'`]iterate["'`]\s*\]/g)) {
      found.push(`${name}:${text.slice(0, match.index).split("\n").length}`);
    }
  }
  assert.deepEqual(found, []);
});
