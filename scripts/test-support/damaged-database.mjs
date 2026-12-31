import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Real damage, seen by servers that hold the file: every page but the first becomes noise. */
export const damage = (file) => {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS unrelated(x); DROP TABLE unrelated");
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  db.close();
  const bytes = randomBytes(readFileSync(file).length - 4096), handle = openSync(file, "r+");
  writeSync(handle, bytes, 0, bytes.length, 4096);
  closeSync(handle);
};
