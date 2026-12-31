// Preloaded in the server under test (and in its workers): notes every file or
// directory it opens, writes, moves or removes inside DENIED_WITNESS_VAULT, with the module that asked.
// Code that forgets the decision point is then seen even if its answer says nothing.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const { DENIED_WITNESS_VAULT: vault, DENIED_WITNESS_LOG: log } = process.env;
if (vault && log) {
  const { appendFileSync } = fs;
  let recording = false;
  const note = (operation, target) => {
    if (recording || (typeof target !== "string" && !(target instanceof URL) && !Buffer.isBuffer(target))) return;
    const file = path.resolve(target instanceof URL ? target.pathname.replace(/^\/([A-Za-z]:)/u, "$1") : String(target));
    const relative = path.relative(vault, file);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return;
    const module = /dist[\\/]([^\n]+?):\d+:\d+/u.exec(new Error().stack)?.[1]?.replace(/\\/gu, "/") ?? "?";
    recording = true;
    try { appendFileSync(log, `${JSON.stringify({ operation, path: relative.replace(/\\/gu, "/"), module })}\n`); } finally { recording = false; }
  };
  const watch = (owner, names, prefix = "") => {
    for (const name of names) {
      const original = owner[name];
      owner[name] = Object.assign(function (target, ...rest) { note(prefix + name, target); return original.call(this, target, ...rest); }, original);
    }
  };
  // The second path of a move or a copy counts as much as the first one.
  for (const [owner, suffix, prefix] of [[fs, "", ""], [fs, "Sync", ""], [fs.promises, "", "promises."]]) {
    watch(owner, ["writeFile", "appendFile", "unlink", "rm", "rmdir", "mkdir", "truncate"].map((name) => name + suffix), prefix);
    for (const name of ["rename", "copyFile", "cp", "link", "symlink"].map((item) => item + suffix)) {
      const original = owner[name];
      owner[name] = Object.assign(function (from, to, ...rest) { note(prefix + name, from); note(prefix + name, to); return original.call(this, from, to, ...rest); }, original);
    }
  }
  watch(fs, ["createWriteStream", "open", "openSync", "readFile", "readFileSync", "readdir", "readdirSync", "opendir", "opendirSync", "createReadStream"]);
  watch(fs.promises, ["open", "readFile", "readdir", "opendir"], "promises.");
  syncBuiltinESMExports();
}
