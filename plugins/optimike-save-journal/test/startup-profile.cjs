// Loaded only in the isolated benchmark worker. Timings are inclusive;
// asynchronous calls can overlap in the batched startup check.

const { parentPort } = require("node:worker_threads");
const fs = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const stats = {};
const time = (name, start) => stats[name] = (stats[name] ?? 0) + performance.now() - start;
function sync(object, name, key) {
  const operation = object[name];
  object[name] = function (...args) {
    const start = performance.now();
    try { return operation.apply(this, args); } finally { time(key, start); }
  };
}
function asyncOp(object, name, key) {
  const operation = object[name];
  object[name] = async function (...args) {
    const start = performance.now();
    try { return await operation.apply(this, args); } finally { time(key, start); }
  };
}
asyncOp(fs, "realpath", "realpathMs");
const open = fs.open;
fs.open = async function (...args) {
  const start = performance.now();
  const file = await open.apply(this, args);
  time("openFileMs", start);
  asyncOp(file, "stat", "fstatMs");
  asyncOp(file, "read", "readBytesMs");
  asyncOp(file, "close", "closeFileMs");
  return file;
};
const sqlite = new DatabaseSync(":memory:");
const statement = Object.getPrototypeOf(sqlite.prepare("SELECT 1"));
sqlite.close();
for (const name of ["all","get","run"]) sync(statement, name, "statementsMs");
for (const name of ["exec","prepare"]) sync(DatabaseSync.prototype, name, "statementsMs");
const paths = require("./paths.cjs");
sync(paths, "sha256", "sha256Ms");
const store = require("./store.cjs");
const openJournal = store.openJournal;
store.openJournal = function (...args) {
  const start = performance.now();
  const journal = openJournal.apply(this, args);
  time("openJournalMs", start);
  for (const [name,key] of [["reconcile","reconcileMs"],["prune","pruneMs"],["watchedPaths","watchedPathsMs"]]) sync(journal,name,key);
  return journal;
};
const post = parentPort.postMessage;
parentPort.postMessage = function (message, ...args) {
  if (message.type === "ready" || (message.type === "retention-status" && message.purged !== undefined)) {
    message.startupProfile = Object.fromEntries(Object.entries(stats).map(([k,v])=>[k,Math.round(v)]));
  }
  return post.call(this, message, ...args);
};
