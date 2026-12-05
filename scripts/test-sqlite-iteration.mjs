import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Node 22.13 to 22.15 finalize a SQLite statement that is only the receiver of a running iteration
// when the garbage collector runs; the worker then dies ("statement has been finalized", SIGSEGV).
// Every iteration in src keeps its statement referenced: a named statement, or rowsOf
// (src/services/sqliteRows.ts). An iteration called on a call's result is refused here.
test("no SQLite statement in src is iterated as a temporary", async () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const found = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(/\)\s*\.iterate\s*\(/g)) {
      found.push(`${path.relative(root, file)}:${text.slice(0, match.index).split("\n").length}`);
    }
  }
  assert.deepEqual(found, []);
});
