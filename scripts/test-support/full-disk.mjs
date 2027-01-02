// Preloaded in a server (`NODE_OPTIONS=--import`): while the file FULL_DISK_FLAG holds a text, every SQLite write to a
// database whose path ends with this text fails as SQLite does on a full disk.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const wanted = () => { try { return readFileSync(process.env.FULL_DISK_FLAG, "utf8"); } catch { return ""; } };
const { prepare } = DatabaseSync.prototype;
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql);
  if (!/^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(sql)) return statement;
  const run = statement.run.bind(statement), file = prepare.call(this, "PRAGMA database_list").get()?.file ?? "";
  statement.run = (...values) => {
    const end = wanted();
    if (end && file.endsWith(end)) throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
    return run(...values);
  };
  return statement;
};
