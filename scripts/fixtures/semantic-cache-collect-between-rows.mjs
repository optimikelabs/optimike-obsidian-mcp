import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(":memory:");
const statementPrototype = Object.getPrototypeOf(db.prepare("SELECT 1"));
db.close();

// With Node 22.13–22.15 a native iterator can outlive its SQLite statement.
// Step the real cursor once, then collect before SQLite supplies the next row.
const iterate = statementPrototype.iterate;
statementPrototype.iterate = function (...parameters) {
  const rows = Reflect.apply(iterate, this, parameters);
  const next = rows.next;
  let advances = 0;
  rows.next = function () {
    if (++advances === 2) globalThis.gc();
    return Reflect.apply(next, this, []);
  };
  return rows;
};
