import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, watch } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { filesystemLockDirectory, vaultIdentity } from "../dist/services/operations/headlessWriteAuthority.js";

// With --server-copy, a bidirectional pass must never start when obsidian-headless
// 0.0.14 would delete a file on the server or send old versions over newer ones.
// Every case has its own vault and ob state, so cases run side by side.
const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "sync-server-copy-")));
const vaultId = "d".repeat(32);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
// Every synthetic title holds this mark: no receipt or output may ever show it.
const MARK = "Titre privé";
const title = (name, extension = ".md") => MARK + " " + name + extension;
const many = (count, prefix, extension) => Array.from({ length: count }, (_, index) => title(prefix + index, extension));

const cli = path.join(scratch, "fake-ob.mjs");
await writeFile(cli, [
  'import { createHash } from "node:crypto";',
  'import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";',
  'import path from "node:path";',
  'const [command, , vault] = process.argv.slice(2);',
  'const { OB_CALLS, OB_CONFIG, OB_OUTPUT, OB_SERVER, OB_STATE } = process.env;',
  // Loaded only here: Node 22 warns about it on the error output, in the middle of what a case writes there.
  'async function openState() {',
  '  const { DatabaseSync } = await import("node:sqlite");',
  '  const db = new DatabaseSync(OB_STATE);',
  '  db.exec(`PRAGMA journal_mode = WAL;',
  '    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);',
  '    CREATE TABLE IF NOT EXISTS local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);',
  '    CREATE TABLE IF NOT EXISTS server_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);',
  '    CREATE TABLE IF NOT EXISTS pending_files (uid INTEGER PRIMARY KEY, path TEXT, data TEXT NOT NULL)`);',
  '  return db;',
  '}',
  'const row = (db, table, file) => JSON.parse(db.prepare(`SELECT data FROM ${table} WHERE path = ?`).get(file)?.data ?? "null");',
  'const put = (db, table, record) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(record.path, JSON.stringify(record));',
  'const hashOf = bytes => createHash("sha256").update(bytes).digest("hex");',
  // A pass on a server that holds these records: without a state everything is announced, then each file is written
  // and recorded. "cut" stops in the middle of the last one. A recorded file that is not on disk is deleted there.
  'async function pass({ records, cut }) {',
  '  const db = await openState();',
  '  const known = db.prepare("SELECT path FROM server_files").all().map(row => row.path);',
  '  for (const file of known) if (!existsSync(path.join(vault, file))) console.log("Deleting remote file", file);',
  '  if (!known.length) for (const { content, ...record } of records)',
  '    db.prepare("INSERT OR REPLACE INTO pending_files VALUES (?, ?, ?)").run(record.uid, record.path, JSON.stringify({ ...record, initial: true }));',
  '  for (const { content, ...record } of known.length ? [] : records) {',
  '    const target = path.join(vault, record.path), last = cut && record.path === records.at(-1).path;',
  '    mkdirSync(path.dirname(target), { recursive: true });',
  '    writeFileSync(target, last ? content.slice(0, 4) : content);',
  '    if (last) break;',
  '    db.prepare("INSERT INTO server_files VALUES (?, ?)").run(record.path, JSON.stringify(record));',
  '    db.prepare("DELETE FROM pending_files WHERE path = ?").run(record.path);',
  '  }',
  '  if (!known.length) db.exec(`INSERT OR REPLACE INTO meta VALUES (\'version\', \'${Math.max(...records.map(({ uid }) => uid))}\'), (\'initial\', \'false\')`);',
  '  db.close();',
  '}',
  // The rules of ob for one record that the server announced. It is received in the end, whatever happens.
  'function treat(db, { content, ...record }) {',
  '  const file = record.path, target = path.join(vault, file), before = row(db, "server_files", file);',
  '  const here = existsSync(target) && { folder: statSync(target).isDirectory() };',
  '  if (here && !here.folder) here.hash = hashOf(readFileSync(target));',
  '  const apply = () => {',
  '    if (record.deleted) return rmSync(target, { recursive: true, force: true });',
  '    if (record.folder) return mkdirSync(target);',
  '    writeFileSync(target, content);',
  '    const { mtimeMs, size } = statSync(target);',
  '    put(db, "local_files", { path: file, folder: false, mtime: Math.round(mtimeMs), size, hash: record.hash, synchash: record.hash });',
  '  };',
  '  let said = "Accepted";',
  '  if (!here) apply();',
  '  else if (here.folder ? record.folder : !record.folder && here.hash === record.hash) ;',
  '  else if (before && (here.folder ? before.folder : here.hash === before.hash)) apply();',
  '  else if (!here.folder && !record.folder && !record.deleted && file.endsWith(".md") && record.hash !== row(db, "local_files", file)?.synchash) {',
  '    writeFileSync(target.replace(/[.]md$/u, " (Conflicted copy).md"), readFileSync(target));',
  '    apply();',
  '    said = "Conflicted copy stored";',
  '  } else said = "Rejected server change";',
  '  put(db, "server_files", record);',
  '  console.log(said, file);',
  '}',
  // What the server announces during the pass, in its order.
  'async function receive(records) {',
  '  const db = await openState();',
  '  for (const record of records) treat(db, record);',
  '  db.exec("INSERT OR REPLACE INTO meta VALUES (\'initial\', \'false\')");',
  '  db.close();',
  '}',
  // A pass on a server that keeps every version (OB_SERVER), with the bookkeeping of ob: each announcement moves the
  // cursor at once, and the end of one erases all those of its path. The next one arrives while one is treated, or all
  // are there from the start ("together"). With "latest", the server skips the versions it has replaced. "cut" stops
  // after that many steps, or just before the end, and keeps the state open, as ob does, unless it "exits".
  'async function serve({ cut, together, latest, exits }) {',
  '  const db = await openState();',
  '  const read = key => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value;',
  '  const set = (key, value) => db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, String(value));',
  '  const log = JSON.parse(readFileSync(OB_SERVER, "utf8"));',
  '  const initial = read("initial") !== "false", from = Number(read("version") ?? 0);',
  '  appendFileSync(OB_SERVER + ".asked", (initial ? "initial " : "") + from + "\\n");',
  '  let coming = log.filter(({ uid }) => uid > from);',
  '  if (initial || latest) coming = coming.filter(one => !coming.some(other => other.path === one.path && other.uid > one.uid));',
  '  if (initial) coming = coming.filter(({ deleted }) => !deleted);',
  '  const queue = db.prepare("SELECT data FROM pending_files ORDER BY uid").all().map(({ data }) => JSON.parse(data));',
  '  const arrive = () => {',
  '    const { content, ...record } = coming.shift();',
  '    if (initial) record.initial = true;',
  '    queue.push(record);',
  '    db.prepare("INSERT OR REPLACE INTO pending_files VALUES (?, ?, ?)").run(record.uid, record.path, JSON.stringify(record));',
  '    set("version", record.uid);',
  '    if (!initial) console.log(`Push: ${record.path} (${record.deleted ? "deleted" : "updated"})`);',
  '    if (!coming.length) ready();',
  '  };',
  // Once everything is announced, and before all of it is treated.
  '  const ready = () => {',
  '    set("initial", false);',
  '    set("version", Math.max(from, ...log.map(({ uid }) => uid)));',
  '  };',
  '  if (!coming.length) ready();',
  '  let steps = 0;',
  '  const stop = async () => {',
  '    if (exits === 0) console.log("\\nReceived signal to shut down...");',
  '    if (exits !== undefined) return process.exit(exits);',
  '    writeFileSync(OB_SERVER + ".pid", String(process.pid));',
  '    renameSync(OB_SERVER + ".pid", OB_SERVER + ".cut");',
  '    setInterval(() => {}, 1000);',
  '    await new Promise(() => {});',
  '  };',
  '  const step = async () => { if (++steps === cut) await stop(); };',
  '  while (together && coming.length) arrive();',
  '  while (queue.length || coming.length) {',
  '    if (!queue.length) arrive();',
  '    const record = queue[0], target = path.join(vault, record.path);',
  '    const same = !record.folder && existsSync(target) && statSync(target).isFile() && hashOf(readFileSync(target)) === record.hash;',
  '    if (!same && queue.slice(1).some(later => later.path === record.path)) console.log("Skipped", record.path);',
  '    else {',
  '      if (coming.length) arrive();',
  '      treat(db, { ...record, content: log.find(({ uid }) => uid === record.uid).content });',
  '    }',
  '    queue.shift();',
  '    db.prepare("DELETE FROM pending_files WHERE path = ?").run(record.path);',
  '    await step();',
  '  }',
  '  const push = async record => {',
  '    log.push({ ctime: 1, folder: false, deleted: false, ...record, uid: Math.max(0, ...log.map(({ uid }) => uid)) + 1 });',
  '    writeFileSync(OB_SERVER, JSON.stringify(log));',
  '    const { content, ...sent } = log.at(-1);',
  '    put(db, "server_files", sent);',
  '    set("version", sent.uid);',
  '    await step();',
  '  };',
  '  for (const { data } of db.prepare("SELECT data FROM server_files").all()) {',
  '    const { path: file, deleted } = JSON.parse(data);',
  '    if (deleted || existsSync(path.join(vault, file))) continue;',
  '    console.log("Deleting remote file", file);',
  '    await push({ path: file, deleted: true, hash: "" });',
  '  }',
  '  for (const file of readdirSync(vault)) {',
  '    const content = readFileSync(path.join(vault, file), "utf8"), hash = hashOf(content), known = row(db, "server_files", file);',
  '    if (known && !known.deleted && known.hash === hash) continue;',
  '    console.log("Uploading file", file);',
  '    const { mtimeMs, size } = statSync(path.join(vault, file));',
  '    put(db, "local_files", { path: file, folder: false, mtime: Math.round(mtimeMs), size, hash, synchash: hash });',
  '    await push({ path: file, hash, size, mtime: Math.round(mtimeMs), content });',
  '    console.log("Upload complete", file);',
  '  }',
  '  if (cut === "end") await stop();',
  '  db.close();',
  '  console.log("Fully synced");',
  '}',
  'if (command === "sync-status") console.log(JSON.stringify({ vaultPath: vault, ...JSON.parse(OB_CONFIG) }));',
  'else {',
  '  appendFileSync(OB_CALLS, "sync\\n");',
  // Each chunk leaves only once the previous one was handed over. "hang" then waits to be killed, and "pause" makes sure
  // that the launcher reads the two chunks around it apart.
  '  const chunks = JSON.parse(OB_OUTPUT);',
  '  for (const chunk of chunks) if (chunk === "hang") setInterval(() => {}, 1000);',
  '    else if (chunk === "pause") await new Promise(resolve => setTimeout(resolve, 200));',
  '    else if (chunk.records) await pass(chunk);',
  '    else if (chunk.announced) await receive(chunk.announced);',
  '    else if (chunk.serve) await serve(chunk.serve);',
  '    else if (chunk.error) await new Promise(resolve => process.stderr.write(chunk.error, resolve));',
  '    else await new Promise(resolve => process.stdout.write(chunk, resolve));',
  '}',
].join("\n"), "utf8");

async function fixture(name, configuration = {}) {
  const base = path.join(scratch, name);
  const vault = path.join(base, "vault");
  const xdg = path.join(base, "xdg");
  const state = path.join(process.platform === "linux"
    ? path.join(xdg, "obsidian-headless") : path.join(base, ".obsidian-headless"), "sync", vaultId);
  const receiptPath = path.join(base, "receipt.json");
  const calls = path.join(base, "calls.log");
  const server = path.join(base, "server.json");
  const config = { vaultId, syncMode: "bidirectional", conflictStrategy: "conflict", configDir: ".obsidian",
    fileTypes: ["image", "audio", "pdf", "video"], configs: [], excludedFolders: [], ...configuration };
  await mkdir(vault, { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(path.join(state, "config.json"), "{}", "utf8");
  let output = ["Starting sync:\n", "Fully synced\n"];
  const open = () => {
    const db = new DatabaseSync(path.join(state, "state.db"));
    // The cursor that a complete pass leaves, unless the state has its own.
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT OR IGNORE INTO meta SELECT column1, column2 FROM (VALUES ('version', '1000'), ('initial', 'false'),
        ('server_copy_cursor', '1000')) WHERE NOT EXISTS (SELECT 1 FROM meta);
      CREATE TABLE IF NOT EXISTS local_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS server_files (path TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_files (uid INTEGER PRIMARY KEY, path TEXT, data TEXT NOT NULL)`);
    return db;
  };
  const put = (table, records) => {
    const db = open();
    for (const record of records) {
      if (table === "pending_files") {
        db.prepare("INSERT INTO pending_files VALUES (?, ?, ?)").run(record.uid, record.path, JSON.stringify(record));
      } else db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(record.path, JSON.stringify(record));
    }
    db.close();
  };
  let uid = 1;
  // The server record of a content. Its size is the encrypted one (28 bytes more), as the server announces it.
  const remote = (file, content, fields) => ({ path: file, size: Buffer.byteLength(content) + 28, hash: sha(content),
    ctime: 1, mtime: 1_700_000_000_000, folder: false, deleted: false, uid: uid++, ...fields });
  const folder = file => remote(file, "", { folder: true, hash: "", size: 0 });
  const write = async (file, content) => {
    const target = path.join(vault, ...file.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    return target;
  };
  // Files in the state a finished pass leaves: on disk, in local_files and in server_files.
  const synced = async files => {
    const locals = [];
    for (const file of files) {
      const { mtimeMs, size } = await stat(await write(file, "# " + file + "\n"));
      locals.push({ path: file, folder: false, mtime: Math.round(mtimeMs), ctime: 1, size, hash: sha("# " + file + "\n") });
    }
    put("local_files", locals);
    put("server_files", files.map(file => remote(file, "# " + file + "\n")));
  };
  const passes = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const receipt = async () => JSON.parse(await readFile(receiptPath, "utf8"));
  const command = (extra, environment) => [process.execPath, ["scripts/obsidian-sync-heartbeat.mjs", "--vault", vault,
    "--heartbeat", receiptPath, "--ob-cli", cli, "--timeout-seconds", "30", ...extra], { env: { ...process.env,
    HOME: base, USERPROFILE: base, XDG_CONFIG_HOME: xdg, OB_CALLS: calls, OB_CONFIG: JSON.stringify(config), OB_SERVER: server,
    OB_OUTPUT: JSON.stringify(output), OB_STATE: path.join(state, "state.db"), ...environment } }];
  const run = async (extra, environment) => {
    const result = await promisify(execFile)(...command(extra, environment)).catch(error => error);
    const shown = result.stdout + result.stderr + await readFile(receiptPath, "utf8").catch(() => "");
    assert.ok(!shown.includes("Titre"), name + ": no title in the receipt or the output");
    return { code: result.code ?? 0, stderr: result.stderr };
  };
  const allowed = async (label, extra = ["--server-copy"], environment) => {
    const before = await passes();
    const { code, stderr } = await run(extra, environment);
    assert.equal(code, 0, name + ", " + label + ": " + stderr.trim());
    assert.equal(await passes(), before + 1, label + ": one ob sync");
    const { state: outcome, refusal, version } = await receipt();
    assert.deepEqual({ outcome, refusal, version }, { outcome: "ok", refusal: undefined, version: 3 }, label);
  };
  const refused = async (reason, label, extra = [], environment, started = 0) => {
    const before = await passes();
    const { code, stderr } = await run(["--server-copy", ...extra], environment);
    assert.equal(code, 1, name + ", " + label + ": refused");
    assert.equal(await passes(), before + started, label + ": ob sync started " + started + " time(s)");
    const { state: outcome, refusal, version } = await receipt();
    assert.deepEqual({ outcome, refusal, version }, { outcome: "error", refusal: reason, version: 3 }, label);
    return stderr;
  };
  // What the server holds, each version after the one before.
  const history = async () => JSON.parse(await readFile(server, "utf8").catch(() => "[]"));
  const publish = async (...records) => {
    const log = await history();
    for (const [file, content, fields] of records) {
      log.push({ ...remote(file, content ?? "", content === null ? { deleted: true, hash: "" } : fields), content, uid: (log.at(-1)?.uid ?? 0) + 1 });
    }
    await writeFile(server, JSON.stringify(log));
    return log.at(-1).uid;
  };
  // The cursors that ob gave to the server, pass after pass.
  const asked = async () => (await readFile(server + ".asked", "utf8")).trim().split("\n");
  const meta = (key, value) => {
    const db = open();
    try {
      if (value === null) db.prepare("DELETE FROM meta WHERE key = ?").run(key);
      else if (value !== undefined) db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, String(value));
      return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value;
    } finally {
      db.close();
    }
  };
  // Kill the launcher outright once ob has reached the cut. Returns how to end ob, which goes on without it, except on
  // Windows, where Node ends it as well.
  const killed = async (label, cut, extra = []) => {
    output = [{ serve: cut }];
    await rm(server + ".cut", { force: true });
    const launcher = spawn(...command(["--server-copy", ...extra]));
    let said = "";
    launcher.stderr.on("data", chunk => { said += chunk; });
    const ended = once(launcher, "close");
    while (!existsSync(server + ".cut")) {
      assert.equal(launcher.exitCode, null, name + ", " + label + ": ended before the cut: " + said);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    launcher.kill("SIGKILL");
    launcher.stdout.destroy();
    launcher.stderr.destroy();
    await ended;
    assert.equal((await receipt()).state, "running", label);
    const pid = Number(await readFile(server + ".cut", "utf8"));
    return () => { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } };
  };
  return { base, vault, state, history, publish, asked, meta, killed, receiptPath, config, open, put, remote, folder, write, synced, receipt, run, allowed, refused,
    at: file => path.join(vault, ...file.split("/")), say: chunks => { output = chunks; } };
}

// Move what the documented repair sets aside: the visible content of the vault, or state.db with its companions.
const content = entry => !entry.startsWith("."), database = entry => entry.startsWith("state.db");
const move = async (from, to, wanted) => {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from)) if (wanted(entry)) await rename(path.join(from, entry), path.join(to, entry));
};

const cases = {
  async "one missing note of forty"() {
    const f = await fixture("missing-note");
    const notes = many(40, "N");
    await f.synced(notes);
    await f.allowed("complete copy");
    await rm(f.at(notes[7]));
    assert.match(await f.refused("server_copy_missing_files", "one missing note"), /\(1 missing\)/u);
    await f.refused("server_copy_missing_files", "no option accepts a missing file",
      ["--accept-changes", "1", "--accept-vault-root", "--max-changes", "1000"]);
    await f.allowed("without the option, an ordinary deletion still syncs", []);
    f.config.syncMode = "pull-only";
    await f.allowed("pull-only sends nothing: the ordinary guard applies");
    f.config.syncMode = "bidirectional";
    await f.write(notes[7], "# " + notes[7] + "\n");
    await f.allowed("way out: the missing note is put back");
  },

  async "everything ob would delete counts as missing"() {
    const records = f => ({
      attachment: f.remote(title("image", ".PNG"), "x"),
      "empty folder": f.folder("Dossier " + MARK),
      "selected settings file": f.remote(".obsidian/app.json", "{}"),
      "selected theme": f.remote(".obsidian/themes/T/theme.css", "x"),
      "note replaced by a folder": f.remote(title("dossier"), "x"),
      "folder replaced by a note": f.folder(title("casse")),
      "name with another case": f.remote(title("CASSE"), "x"),
      ...(process.platform === "win32" ? {} : { "note replaced by a named pipe": f.remote(title("tube"), "x") }),
    });
    await Promise.all(Object.keys(records(await fixture("deleted-names"))).map(async (label, index) => {
      const f = await fixture("deleted-" + index, { configs: ["app", "appearance-data"] });
      await f.synced([title("présente")]);
      await mkdir(f.at(title("dossier")));
      await f.write(title("casse"), "x");
      if (process.platform !== "win32") await promisify(execFile)("mkfifo", [f.at(title("tube"))]);
      f.put("server_files", [records(f)[label]]);
      await f.refused("server_copy_missing_files", label);
    }));
  },

  async "an announced file or folder of the other type"() {
    const every = ["--max-changes", "1000", "--max-new-files", "1000"];
    const place = title("lieu"), archive = title("lieu", ".zip");
    const announce = (f, file, records) => f.put("pending_files", records.map(fields => f.remote(file, "ailleurs", fields)));
    const note = {}, folder = { folder: true, hash: "", size: 0 }, deleted = { deleted: true };
    // The server never had this path before: only the announcement tells.
    for (const [index, [label, file, isFolder, records]] of [["folder here, note announced", place, true, [note]],
      ["note here, folder announced", place, false, [folder]], ["the last announcement counts", place, true, [folder, deleted, note]],
      ["folder here, attachment announced that is not synced here", archive, true, [note]]].entries()) {
      const f = await fixture("type-" + index);
      if (isFolder) await mkdir(f.at(file)); else await f.write(file, "ici");
      announce(f, file, records);
      for (const extra of [[], every, ["--accept-changes", "1"]]) await f.refused("server_copy_missing_files", label, extra);
    }
    const f = await fixture("type-usual");
    await f.synced([title("supprimée")]);
    announce(f, title("neuve"), [note]);
    announce(f, title("supprimée"), [deleted]);
    for (const name of ["Dossier", "Ancien"]) await mkdir(f.at(name + " " + MARK));
    announce(f, "Dossier " + MARK, [folder]);
    announce(f, "Ancien " + MARK, [note, deleted]);
    await f.allowed("new note, folder already here, note deleted elsewhere", ["--server-copy", "--max-changes", "0", "--max-new-files", "0"]);
  },

  async "a fresh copy starts from nothing"() {
    const fresh = ["--fresh-copy", "--max-changes", "1000", "--max-new-files", "1000"];
    const settings = { configs: ["app"], excludedFolders: ["Exclu"] };
    for (const [index, [label, prepare]] of [...Object.entries({
      "complete copy left with its state": f => f.synced([title("note")]),
      "state.db": f => writeFile(path.join(f.state, "state.db"), ""),
      "state.db-wal": f => writeFile(path.join(f.state, "state.db-wal"), ""),
      "state.db-shm": f => writeFile(path.join(f.state, "state.db-shm"), ""),
      "a note": f => f.write(title("note"), "x"),
      "an empty folder": f => mkdir(f.at("Dossier " + MARK)),
      "a synced settings file": f => f.write(".obsidian/app.json", "{}"),
      "pull-only": f => { f.config.syncMode = "pull-only"; },
    })].entries()) {
      const f = await fixture("fresh-" + index, settings);
      await prepare(f);
      await f.refused("server_copy_not_fresh", label, fresh);
    }
    const f = await fixture("fresh-empty", settings);
    for (const file of [".test-vault", ".obsidian/workspace.json", "Exclu/" + title("note")]) await f.write(file, "local");
    await f.allowed("only what ob ignores is left", ["--server-copy", "--fresh-copy"]);
    await f.allowed("an ordinary pass on an unchanged copy needs no option");
  },

  async "what ob leaves alone is not missing"() {
    const f = await fixture("left-alone", { fileTypes: ["image"], configs: ["app"], excludedFolders: ["Exclu"] });
    await f.synced([title("présente"), title("photo", ".png")]);
    await f.write(".obsidian/app.json", "{}");
    // Written decomposed and with a no-break space; ob lists both under their composed name.
    await f.write(title("de\u0301compose\u0301e\u00A0ici"), "accents");
    f.put("server_files", [
      f.remote(".obsidian/app.json", "{}"), f.remote(title("décomposée ici"), "accents"),
      f.remote(title("son", ".mp3"), "x"), f.remote(title("archive", ".zip"), "x"), f.remote(title("sans", ""), "x"),
      f.folder("Exclu"), f.remote("Exclu/" + title("note"), "x"),
      f.remote(".obsidian/workspace.json", "{}"), f.remote(".obsidian/hotkeys.json", "{}"), f.remote(".trash/" + title("jetée"), "x"),
      f.remote(title("effacée"), "x", { deleted: true }),
      f.remote(title("revient"), "x"),
    ]);
    // ob downloads an announced file, or accepts its deletion, before it looks for missing ones.
    f.put("pending_files", [f.remote(title("revient"), "y")]);
    await f.allowed("filtered, deleted and announced files", ["--server-copy", "--max-changes", "0"]);
  },

  async "five changes pass, six do not"() {
    const f = await fixture("changes");
    const notes = many(12, "N");
    await f.synced(notes);
    await f.allowed("complete copy");
    // Only the date differs: ob compares the content, and sends nothing.
    for (const note of notes) await utimes(f.at(note), new Date(), new Date());
    await f.allowed("dates alone never count", ["--server-copy", "--max-changes", "0"]);
    // Earlier versions put back with recent dates.
    for (const note of notes.slice(0, 5)) await f.write(note, "# ancienne\n");
    await f.allowed("five earlier versions");
    await f.write(notes[5], "# ancienne\n");
    assert.match(await f.refused("server_copy_too_many_changes", "six earlier versions"),
      /\(6 changed, limit 5; 0 new, limit 50; total for --accept-changes: 6\)/u);
    await f.refused("server_copy_too_many_changes", "the refusal stays");
    await f.refused("server_copy_too_many_changes", "another number is not accepted", ["--accept-changes", "7"]);
    await f.allowed("way out: this exact number, once", ["--server-copy", "--accept-changes", "6"]);
    await f.refused("server_copy_too_many_changes", "the acceptance does not last");
    await f.allowed("a higher limit", ["--server-copy", "--max-changes", "6"]);
    // The content on the server again, but no longer the one ob last sent from here.
    f.put("server_files", notes.slice(0, 5).map(note => f.remote(note, "# ancienne\n")));
    await f.allowed("one real change left", ["--server-copy", "--max-changes", "1"]);
  },

  async "new files have their own limit"() {
    const f = await fixture("new-files");
    const notes = many(6, "N");
    await f.synced(notes);
    const created = many(51, "créée");
    for (const note of created.slice(0, 50)) await f.write(note, "# créée\n");
    await f.allowed("fifty new files", ["--server-copy", "--max-changes", "0"]);
    for (const note of notes.slice(0, 5)) await f.write(note, "# ancienne\n");
    await f.allowed("five changes and fifty new files");
    await f.write(created[50], "# créée\n");
    assert.match(await f.refused("server_copy_too_many_changes", "fifty-one new files"),
      /\(5 changed, limit 5; 51 new, limit 50; total for --accept-changes: 56\)/u);
    await f.refused("server_copy_too_many_changes", "the number of new files alone is not the total", ["--accept-changes", "51"]);
    await f.allowed("way out: the exact total, once", ["--server-copy", "--accept-changes", "56"]);
    await f.allowed("a higher limit", ["--server-copy", "--max-new-files", "51"]);
    await f.write(notes[5], "# ancienne\n");
    await f.refused("server_copy_too_many_changes", "new files leave no room for changes", ["--max-new-files", "1000"]);

    // Deleted elsewhere, and back here: the server knew this path.
    const back = await fixture("back");
    await back.synced([title("note")]);
    for (const [table, name] of [["server_files", "connue"], ["pending_files", "annoncée"]]) {
      const target = await back.write(title(name), "revenue");
      back.put(table, [back.remote(title(name), "", { deleted: true, hash: "" })]);
      assert.match(await back.refused("server_copy_too_many_changes", table, ["--max-changes", "0"]), /\(1 changed, limit 0; 0 new/u);
      await rm(target);
    }

    // Without state.db nothing tells what the server knows.
    const bare = await fixture("bare");
    await bare.write(title("note"), "x");
    await bare.refused("server_copy_too_many_changes", "one file without a state", ["--max-changes", "0", "--max-new-files", "50"]);
  },

  async "a failed merge stops the pass, and holds until the repair"() {
    const f = await fixture("merge");
    const note = title("note"), here = "écrit ici", there = "écrit ailleurs";
    await f.synced([note]);
    f.say([{ error: "Rejected Merge failed. " + MARK + "\n" }, "Fully synced\n"]);
    await f.allowed("a title that quotes the message");
    await f.write(note, here);
    f.say([{ error: "Merge fai" }, { error: "led. Error: Disconnected " + note + "\n" }, "hang"]);
    await f.refused("server_copy_conflict_stopped", "ob is killed", [], {}, 1);
    // ob now holds the version of the server as received: only this copy looks changed.
    f.put("server_files", [f.remote(note, there)]);
    f.say(["Fully synced\n"]);
    const holds = async label => { for (const time of ["", ", again"]) await f.refused("server_copy_conflict_stopped", label + time); };
    await holds("next passes");
    await f.refused("server_copy_conflict_stopped", "no option accepts it", ["--accept-changes", "1", "--accept-vault-root"]);

    const { vaultId: id } = f.config;
    f.config.vaultId = "unreadable";
    await f.refused(undefined, "a pass refused for another reason");
    f.config.vaultId = id;
    await holds("after another error");
    const { refusal, ...receipt } = await f.receipt();
    await writeFile(f.receiptPath, JSON.stringify({ ...receipt, state: "running" }));
    await holds("after a launcher killed while running");
    await f.allowed("a pass without the option", []);
    await holds("after a pass without the option");
    f.config.syncMode = "pull-only";
    await f.refused("server_copy_conflict_stopped", "pull-only would write over the version of this copy");
    f.config.syncMode = "bidirectional";

    const records = [{ ...f.remote(note, there), content: there }];
    const repair = ["--fresh-copy"];
    await f.refused("server_copy_not_fresh", "nothing aside", repair);
    await move(f.state, path.join(f.base, "state-1"), database);
    await holds("state aside, content left");
    f.config.syncMode = "pull-only";
    await holds("state aside, pull-only");
    f.config.syncMode = "bidirectional";
    await move(f.vault, path.join(f.base, "copy-1"), content);
    await holds("both aside, but no fresh copy asked");
    f.say([{ records, cut: true }, "\nReceived signal to shut down...\n"]);
    await f.refused(undefined, "the download is cut", repair, {}, 1);
    f.say([{ records }, "Fully synced\n"]);
    await holds("after a cut repair");
    await f.refused("server_copy_not_fresh", "a cut repair starts again", repair);
    await move(f.vault, path.join(f.base, "copy-2"), content);
    await move(f.state, path.join(f.base, "state-2"), database);
    await f.allowed("way out: the repair", ["--server-copy", ...repair]);
    await f.allowed("the next pass is an ordinary one");
    assert.equal(await readFile(f.at(note), "utf8"), there);
    assert.equal(await readFile(path.join(f.base, "copy-1", note), "utf8"), here, "both versions are kept");
  },

  async "a change from elsewhere that ob rejects stops the pass"() {
    const there = "écrit ailleurs", here = "écrit ici";
    const announce = (f, file, fields) => ({ ...f.remote(file, there, fields), content: there });
    const deleted = { deleted: true, hash: "" };
    for (const [index, [label, file, fields]] of [["folder here, note announced", title("lieu")],
      ["canvas changed on both sides", title("tableau", ".canvas")], ["note deleted elsewhere, changed here", title("note"), deleted],
      ["note put back elsewhere to the last synced version", title("retour"), { hash: sha("# " + title("retour") + "\n") }]].entries()) {
      const f = await fixture("rejected-" + index);
      if (index) {
        await f.synced([file]);
        const { mtimeMs, size } = await stat(f.at(file)), hash = sha("# " + file + "\n");
        f.put("local_files", [{ path: file, folder: false, mtime: Math.round(mtimeMs), size, hash, synchash: hash }]);
        await f.write(file, here);
      } else await mkdir(f.at(file));
      f.say([{ announced: [announce(f, file, fields)] }, "hang"]);
      await f.refused("server_copy_conflict_stopped", label, [], {}, 1);
      f.say(["Fully synced\n"]);
      for (const extra of [[], ["--max-changes", "1000"]]) await f.refused("server_copy_conflict_stopped", label + ", next pass", extra);
      if (index !== 1) continue;
      await move(f.vault, path.join(f.base, "copy"), content);
      await move(f.state, path.join(f.base, "state"), database);
      f.say([{ announced: [announce(f, file)] }, "Fully synced\n"]);
      await f.allowed("way out: the repair", ["--server-copy", "--fresh-copy"]);
      assert.equal(await readFile(f.at(file), "utf8"), there);
      assert.equal(await readFile(path.join(f.base, "copy", file), "utf8"), here, "both versions are kept");
      await f.allowed("the next pass is an ordinary one");
    }

    const f = await fixture("rejected-none");
    const [changed, gone, same, both] = ["changée", "supprimée", "pareille", "deux côtés"].map(name => title(name));
    const usual = [announce(f, title("neuve")), announce(f, title("neuf", ".canvas")), f.folder("Dossier " + MARK)];
    f.say([{ announced: usual }, "Fully synced\n"]);
    await f.allowed("a fresh copy", ["--server-copy", "--fresh-copy"]);
    await f.synced([changed, gone, same, both]);
    await f.write(same, there);
    await f.write(both, here);
    f.say([{ announced: [announce(f, changed), announce(f, gone, deleted), announce(f, same), announce(f, both), ...usual,
      announce(f, title("autre", ".canvas"))] }, "Rejected by nobody\n", "Uploading file Rejected server change\n", "Fully synced\n"]);
    await f.allowed("an ordinary pass, with a note conflict that keeps both versions");
    assert.equal(await readFile(f.at(changed), "utf8"), there);
    assert.ok(!existsSync(f.at(gone)));
    assert.equal(await readFile(f.at(both.replace(".md", " (Conflicted copy).md")), "utf8"), here);
  },

  async "only conflict keeps both versions"() {
    const f = await fixture("strategy", { conflictStrategy: "merge" });
    await f.synced([title("note")]);
    await f.refused("server_copy_conflict_strategy", "merge");
    f.config.conflictStrategy = undefined;
    await f.refused("server_copy_conflict_strategy", "unknown strategy");
    f.config.conflictStrategy = "conflict";
    await f.allowed("way out: ob sync-config --conflict-strategy conflict");
  },

  async "first start"() {
    const f = await fixture("first-start");
    await f.allowed("empty folder, no state.db");
    for (const note of many(6, "N")) await f.write(note, "# ancienne\n");
    await f.refused("server_copy_too_many_changes", "a filled folder without the state of a pass");
    await rm(path.join(f.state, "config.json"));
    await f.refused("sync_state_unknown", "ob state not found, folder filled");
  },

  async "interrupted pass"() {
    const f = await fixture("interrupted");
    const initial = { initial: true };
    await f.synced(many(3, "N"));
    // Killed between the file and its server_files row, for eight files, and before the others.
    const written = many(8, "écrite");
    for (const file of written) await f.write(file, "complete");
    f.put("pending_files", [...written.map(file => f.remote(file, "complete")),
      ...many(20, "attendue").map(file => f.remote(file, "x")), f.folder("Dossier " + MARK)]);
    await f.allowed("a cut pass resumes", ["--server-copy", "--max-changes", "0"]);

    // Killed in the middle of a file. ob would send the cut file over the complete one.
    const cut = title("coupée");
    await f.write(cut, "comp");
    f.put("pending_files", [f.remote(cut, "complete", initial)]);
    await f.refused("server_copy_diverged_file", "cut note, announced as in a first start");
    await f.refused("server_copy_diverged_file", "never accepted", ["--accept-changes", "1"]);
    await rename(f.at(cut), path.join(f.base, "aside.md"));
    await f.allowed("way out: with that file kept elsewhere, ob downloads it again");
    const image = title("coupée", ".png");
    await f.synced([image]);
    await f.write(image, "comp");
    f.put("pending_files", [f.remote(image, "complete")]);
    await f.refused("server_copy_diverged_file", "cut attachment, later pass");
    await rename(f.at(image), path.join(f.base, "aside.png"));
    // The server went back to the version this copy had last synced: ob then sends the piece instead of keeping both.
    const back = title("retour");
    await f.write(back, "comp");
    f.put("server_files", [f.remote(back, "entre-temps")]);
    f.put("pending_files", [f.remote(back, "complete")]);
    f.put("local_files", [{ path: back, folder: false, mtime: 0, size: 14, hash: "", synchash: sha("complete") }]);
    await f.refused("server_copy_diverged_file", "cut note, back to the last synced version");
    await rename(f.at(back), path.join(f.base, "aside-back.md"));
    // A note changed on both sides is a normal conflict: ob keeps both versions.
    const both = title("deux côtés");
    await f.synced([both]);
    await f.write(both, "ici");
    f.put("pending_files", [f.remote(both, "ailleurs")]);
    await f.allowed("a real conflict passes and counts as one change", ["--server-copy", "--max-changes", "1"]);
    await f.refused("server_copy_too_many_changes", "a real conflict counts", ["--max-changes", "0"]);
  },

  // ob erases every announcement of a path once it has treated one of them, and its cursor is already past them all.
  async "an announcement that a cut pass lost comes back"() {
    for (const [index, [label, cut]] of [["it arrives while the one before is treated", {}], ["both wait from the start", { together: true }],
      ["the server only sends the last version", { latest: true }], ["ob fails, and its launcher goes on", { exits: 1 }]].entries()) {
      const f = await fixture("lost-" + index);
      const note = title("note");
      const start = await f.publish([note, "départ"], [title("autre"), "autre"]);
      f.say([{ serve: {} }]);
      await f.allowed("fresh copy", ["--server-copy", "--fresh-copy"]);
      const last = await f.publish([note, "A"], [note, "B"]);
      if (cut.exits) {
        f.say([{ serve: { cut: 1, exits: 1 } }]);
        await f.refused(undefined, label, [], {}, 1);
      } else {
        const end = await f.killed(label, { cut: 1, together: cut.together });
        if (process.platform !== "win32") await f.refused("server_copy_ob_running", "ob goes on without its launcher");
        end();
      }
      f.say([{ serve: { latest: cut.latest } }]);
      if (!index) await rm(f.receiptPath);
      await f.allowed(label);
      assert.equal(await readFile(f.at(note), "utf8"), "B", label);
      assert.deepEqual(await f.asked(), ["initial 0", "" + start, "" + start], label);
      assert.deepEqual((await readdir(f.vault)).sort(), [note, title("autre")].sort(), "no conflict copy");
      assert.equal((await f.history()).at(-1).uid, last, "nothing is sent");
      await f.write(note, "ici, après B");
      await f.allowed("a change made after the newer version leaves");
      assert.equal((await f.history()).at(-1).content, "ici, après B");
      assert.equal(f.meta("server_copy_cursor"), "" + (last + 1));
    }
  },

  // Whatever the cuts, the end is that of a pass that was never cut: same files, and nothing sent twice.
  async "passes cut again and again"() {
    const [both, changed, gone, before, after, again, mine] = ["deux côtés", "changée", "partie", "ancien nom", "nouveau nom", "revenue", "ici"].map(name => title(name));
    const copy = both.replace(".md", " (Conflicted copy).md");
    for (const [index, cuts] of [[], [1, 1, 2, 3, 5, "end", "end"], [2, 4, "refused", 7, 9, "end"], [10, 11, 3, "end", 1]].entries()) {
      const f = await fixture("cuts-" + index);
      const start = await f.publish(...[both, changed, gone, before, again].map(file => [file, "départ"]));
      f.say([{ serve: {} }]);
      await f.allowed("fresh copy", ["--server-copy", "--fresh-copy"]);
      await f.write(both, "ici");
      await f.write(mine, "créée ici");
      const last = await f.publish([both, "A"], [changed, "1"], [again, null], [both, "B"], [gone, null], [before, null], [after, "départ"],
        [again, "de retour"], [changed, "2"]);
      for (const cut of cuts) {
        if (cut === "refused") {
          f.config.conflictStrategy = "merge";
          await f.refused("server_copy_conflict_strategy", "refused between two cuts");
          f.config.conflictStrategy = "conflict";
        } else (await f.killed("cut " + cut, { cut, together: cut === 2 || cut === 3 }))();
      }
      f.say([{ serve: {} }]);
      await f.allowed("the pass that ends");
      assert.deepEqual((await f.asked()).slice(1), Array(cuts.filter(cut => cut !== "refused").length + 1).fill("" + start), "always from the last complete pass");
      const held = Object.fromEntries(await Promise.all((await readdir(f.vault)).map(async file => [file, await readFile(f.at(file), "utf8")])));
      assert.deepEqual(held, { [both]: "B", [copy]: "ici", [changed]: "2", [after]: "départ", [again]: "de retour", [mine]: "créée ici" });
      assert.deepEqual((await f.history()).filter(({ uid }) => uid > last).map(({ path: file, content }) => [file, content]).sort(),
        [[copy, "ici"], [mine, "créée ici"]].sort(), "sent once, and nothing deleted");
      await f.allowed("the next pass is an ordinary one", ["--server-copy", "--max-changes", "0", "--max-new-files", "0"]);
      assert.equal((await f.asked()).at(-1), "" + (last + 2));
    }
  },

  async "a first download that is cut starts again"() {
    for (const [index, cut] of [1, "end"].entries()) {
      const f = await fixture("first-cut-" + index);
      await f.publish([title("a"), "a"], [title("b"), "b"]);
      (await f.killed("first download", { cut }, ["--fresh-copy"]))();
      f.say([{ serve: {} }]);
      for (const extra of [[], ["--accept-changes", "1"], ["--accept-vault-root"]]) await f.refused("server_copy_incomplete", "cut at " + cut, extra);
      await move(f.vault, path.join(f.base, "copy"), content);
      await move(f.state, path.join(f.base, "state"), database);
      await f.allowed("way out: the repair", ["--server-copy", "--fresh-copy"]);
      await f.allowed("the next pass is an ordinary one");
      assert.deepEqual(await f.asked(), ["initial 0", "initial 0", "2"]);
    }
  },

  async "a fresh copy that never connected"() {
    const f = await fixture("offline");
    await f.publish([title("a"), "a"]);
    f.meta("schema_version", 1);
    for (const key of ["version", "initial", "server_copy_cursor"]) f.meta(key, null);
    f.say([{ serve: {} }]);
    await f.allowed("nothing was announced: the first download starts");
    assert.deepEqual(await f.asked(), ["initial 0"]);
  },

  async "the cursor belongs to its state"() {
    const f = await fixture("cursor");
    const note = title("note");
    const start = await f.publish([note, "départ"]);
    f.say([{ serve: {} }]);
    await f.allowed("fresh copy", ["--server-copy", "--fresh-copy"]);
    const asks = async (expected, label, extra, environment) => {
      f.say([{ serve: {} }]);
      await f.allowed(label, extra, environment);
      assert.equal((await f.asked()).at(-1), "" + expected, label);
    };
    const backup = path.join(f.base, "backup");
    await cp(f.state, backup, { recursive: true });

    // Only a complete pass with the option moves it, and nothing else reads it.
    const last = await f.publish([note, "A"], [note, "B"]);
    (await f.killed("cut", { cut: 1 }))();
    await asks(last, "without the option, the state is left alone", []);
    f.config.syncMode = "pull-only";
    await asks(last, "pull-only as well");
    f.config.syncMode = "bidirectional";
    assert.equal(f.meta("server_copy_cursor"), "" + start);
    await writeFile(f.receiptPath, "{");
    await asks(start, "back to the last complete pass, even with an unreadable receipt");
    assert.equal(await readFile(f.at(note), "utf8"), "B");

    // An earlier state put back with its files: it never goes forward.
    await f.write(note, "départ");
    await rm(f.state, { recursive: true });
    await cp(backup, f.state, { recursive: true });
    await asks(start, "a state restored from before");
    f.meta("version", start);
    await asks(start, "a state behind its own cursor");
    assert.equal(f.meta("server_copy_cursor"), "" + last);

    // Another vault has its own state, and its own cursor.
    const other = path.join(path.dirname(f.state), "e".repeat(32));
    await cp(backup, other, { recursive: true });
    f.config.vaultId = "e".repeat(32);
    await asks(start, "the state of another vault", undefined, { OB_STATE: path.join(other, "state.db") });
    f.config.vaultId = vaultId;
    await asks(last, "the first state did not move");

  },

  // The ordinary passes before the option was added may have lost an announcement under a receipt that says "ok".
  async "a state from passes without the option starts again"() {
    for (const [index, [label, cut]] of [["never cut", undefined], ["cut, then a complete pass", 1], ["stopped by a signal, with exit code 0", 0]].entries()) {
      const f = await fixture("plain-" + index);
      const note = title("note");
      await f.publish([note, "départ"]);
      f.say([{ serve: {} }]);
      await f.allowed("first pass", []);
      if (cut !== undefined) {
        await f.publish([note, "A"], [note, "B"]);
        f.say([{ serve: { cut: 1, exits: cut } }]);
        if (cut) assert.equal((await f.run([])).code, 1); else await f.allowed(label, []);
        f.say([{ serve: {} }]);
        if (cut) await f.allowed("the next ordinary pass", []);
        assert.equal(await readFile(f.at(note), "utf8"), "A", "B is lost, and the receipt says ok");
      }
      for (const extra of [[], ["--accept-changes", "1"]]) await f.refused("server_copy_incomplete", label, extra);
      await move(f.vault, path.join(f.base, "copy"), content);
      await move(f.state, path.join(f.base, "state"), database);
      await f.allowed("way out: the repair", ["--server-copy", "--fresh-copy"]);
      await f.allowed("the next pass is an ordinary one");
      assert.equal(await readFile(f.at(note), "utf8"), cut === undefined ? "départ" : "B");
    }
  },

  // The echo of an upload drops the version from elsewhere that arrived meanwhile. ob only names both.
  async "a change from elsewhere that an upload drops stops the pass"() {
    const [note, other] = [title("note"), title("note") + ".md"];
    const upload = ["Uploading file " + note + "\n", "Upload complete " + note + "\n"];
    const push = (file, kind = "updated") => "Push: " + file + " (" + kind + ")\n";
    const f = await fixture("upload-usual");
    await f.synced([title("présente")]);
    f.say([push(other), "Uploading file " + push(note), "Upload complete " + push(note), "Uploading", " file " + note + "\n", push(other),
      "Push: " + note + "\n", "Upload complete " + note + "\n", push(note), "Accepted Uploading file " + note + "\n", "Uploading file " + note, "pause", " suite.md\n", "Fully synced\n"]);
    await f.allowed("no line for the echo, another file meanwhile, the same file once sent, then a name that starts with its own");
    for (const [index, [label, lines]] of [["during the upload", [upload[0], push(note)]], ["deleted elsewhere", [upload[0] + push(note, "deleted")]],
      ["cut across two reads", [upload[0], push(note).slice(0, 12), "pause", push(note).slice(12)]],
      ["while ob reads the file, or without a conflict copy", [push(note), upload[0]]]].entries()) {
      const g = await fixture("upload-" + index);
      await g.synced([title("présente")]);
      await g.publish([note, "départ"]);
      g.say([...lines, ...Array(15).fill("pause"), { serve: {} }, "hang"]);
      await g.refused("server_copy_conflict_stopped", label, [], {}, 1);
      assert.ok(!existsSync(path.join(g.base, "server.json.asked")), "ob is killed at once");
      g.say(["Fully synced\n"]);
      await g.refused("server_copy_conflict_stopped", label + ", next pass");
    }
  },

  // The documented repair: content and state.db aside, then one pass that downloads everything.
  async "repairing the copy"() {
    const f = await fixture("repair");
    const notes = [...many(3, "N"), "Dossier/" + title("note")];
    const records = notes.map(file => ({ ...f.remote(file, "# serveur " + file), content: "# serveur " + file }));
    const hidden = [".test-vault", ".obsidian/app.json"];
    await f.synced(notes);
    for (const file of hidden) await f.write(file, "local");
    await f.allowed("complete copy");
    await rm(f.at(notes[0]));
    await f.write(title("ici"), "seulement ici");
    f.say([{ records }, "Fully synced\n", "Disconnected from server\n"]);
    await f.refused("server_copy_missing_files", "damaged copy");
    const at = name => path.join(f.base, name);
    const repair = ["--fresh-copy"];
    await move(f.state, at("state-1"), database);
    await f.refused("server_copy_not_fresh", "state aside, content left", repair);
    await move(f.vault, at("copy-1"), content);
    await move(at("state-1"), f.state, database);
    await f.refused("server_copy_not_fresh", "content aside, state left", repair);
    await move(f.state, at("state-1"), database);

    f.say([{ records, cut: true }, "\nReceived signal to shut down...\n"]);
    await f.refused(undefined, "the download is cut", repair, {}, 1);
    f.say([{ records }, "Fully synced\n", "Disconnected from server\n"]);
    await f.refused("server_copy_incomplete", "the cut file never leaves", ["--max-changes", "1000"]);
    await f.refused("server_copy_not_fresh", "a cut repair starts again", repair);
    await move(f.vault, at("copy-2"), content);
    await move(f.state, at("state-2"), database);
    await f.allowed("the same steps again", ["--server-copy", ...repair]);
    for (const { path: file, content: text } of records) assert.equal(await readFile(f.at(file), "utf8"), text);
    for (const file of hidden) assert.equal(await readFile(f.at(file), "utf8"), "local", "hidden files stay");
    assert.equal(await readFile(path.join(f.base, "copy-1", title("ici")), "utf8"), "seulement ici");
    await f.allowed("the next pass is an ordinary one", ["--server-copy", "--max-changes", "0", "--max-new-files", "0"]);
  },

  async "state left in the write-ahead log"() {
    const f = await fixture("wal");
    await f.synced([title("note")]);
    const db = f.open();
    const gone = f.remote(title("partie"), "x");
    db.prepare("INSERT INTO server_files VALUES (?, ?)").run(gone.path, JSON.stringify(gone));
    await f.refused("server_copy_ob_running", "the state is still open elsewhere");
    // The files as a killed ob leaves them.
    await cp(f.state, path.join(f.base, "killed"), { recursive: true });
    db.close();
    await rm(f.state, { recursive: true });
    await rename(path.join(f.base, "killed"), f.state);
    assert.ok(existsSync(path.join(f.state, "state.db-wal")));
    await f.refused("server_copy_missing_files", "a row not yet in the main database file");
  },

  async "fuse"() {
    const f = await fixture("fuse");
    await f.synced([title("note")]);
    f.say(["Uploading file " + title("Deleting remote file") + "\n", "Fully synced\n"]);
    await f.allowed("a title that quotes the message");
    for (const [label, chunks] of [["file", ["Connecting...\nDeleting remote file " + title("note") + "\n", "hang"]],
      ["folder, cut across two reads", ["Connecting...\nDeleting rem", "ote folder Dossier " + MARK + "\n", "hang"]]]) {
      f.say(chunks);
      await f.refused("server_copy_deletion_stopped", label, [], {}, 1);
    }
    f.say(["Fully synced\n"]);
    await f.allowed("way out: the next pass checks the copy again");
  },

  async "a pass counts only once ob says it is complete"() {
    const f = await fixture("complete");
    await f.synced([title("note")]);
    for (const [label, chunks] of [["ob stopped by a signal exits with 0", ["Starting sync:\n", "\nReceived signal to shut down...\n"]],
      ["a title that quotes the message", ["Uploading file Fully synced\n", "Fully synced " + MARK + "\n"]],
      ["a cut line", ["Fully synced"]],
      ["a title on several lines, then a signal", ["Uploading file a\nFully synced\n", "b.md\n", "\nReceived signal to shut down...\n"]],
      ["the line after a signal", ["\nReceived signal to shut down...\n", "Fully synced\n"]]]) {
      f.say(chunks);
      await f.refused(undefined, label, [], {}, 1);
    }
    f.config.syncMode = "pull-only";
    await f.refused(undefined, "pull-only as well", [], {}, 1);
    f.say(["Fully syn", "ced\n", "Disconnected from server\n"]);
    await f.allowed("the whole line, read in two parts, then what ob writes when it stops");
    await f.allowed("without the option, the exit code decides", []);
  },

  async "a write already admitted"() {
    const f = await fixture("admitted");
    const notes = many(6, "N");
    await f.synced(notes);
    await f.allowed("complete copy");
    // The lock of the server's write worker, held here as during a replacement.
    const directory = filesystemLockDirectory(f.vault, vaultIdentity(f.vault));
    const holder = new DatabaseSync(path.join(directory, "vault.sqlite"));
    try {
      holder.exec("BEGIN IMMEDIATE");
      const met = path.join(f.base, "met.log");
      const pass = f.refused("server_copy_too_many_changes", "the write that ends meanwhile is counted", ["--max-changes", "0"],
        { OPTIMIKE_TEST_HEADLESS_LOCK_CONTENDED: met });
      // The worker creates this file when it meets the held lock.
      const watcher = watch(f.base);
      await Promise.race([pass, (async () => {
        for (;;) if (existsSync(met)) return; else await once(watcher, "change");
      })()]);
      watcher.close();
      await f.write(notes[0], "écriture en cours");
      holder.exec("ROLLBACK");
      await pass;
      holder.exec("BEGIN IMMEDIATE");
      await writeFile(path.join(directory, "owner.json"), JSON.stringify({ until: 0 }));
      await f.refused("server_copy_write_in_progress", "a write that does not end");
    } finally {
      holder.close();
    }
    await rm(path.join(directory, "owner.json"));
    await f.allowed("way out: the write ended");
  },

  async "two names that ob reads as one"() {
    for (const [label, first, second] of [["folders", "A " + MARK + "/a.md", "A\u00A0" + MARK + "/b.md"],
      ["notes", title("\u00E9t\u00E9"), title("e\u0301te\u0301")]]) {
      const f = await fixture("collision-" + label);
      await f.write(first, "a");
      const other = await f.write(second, "b");
      const key = file => file.replace("\u00A0", " ").normalize("NFC");
      f.put("server_files", [...new Set([key(first), key(second)])].map(file => f.remote(file, file === key(first) ? "a" : "b")));
      await f.refused("server_copy_name_collision", label, ["--max-changes", "1000"]);
      await rename(label === "folders" ? path.dirname(other) : other, path.join(f.base, "aside"));
      if (label === "folders") await f.write("A " + MARK + "/b.md", "b");
      await f.allowed("way out: one name left");
    }
  },

  async "the server is idle while the copy is read"() {
    const f = await fixture("idle");
    await f.synced([title("note")]);
    const probe = path.join(f.base, "probe.mjs");
    const seen = path.join(f.base, "seen.log");
    await writeFile(probe, [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'const readdir = fs.promises.readdir;',
      'fs.promises.readdir = async function (directory, ...rest) {',
      '  if (directory === process.env.OB_PROBE_VAULT)',
      '    fs.appendFileSync(process.env.OB_PROBE_SEEN, JSON.parse(fs.readFileSync(process.env.OB_PROBE_RECEIPT, "utf8")).state + "\\n");',
      '  return readdir.call(this, directory, ...rest);',
      '};',
      'syncBuiltinESMExports();',
    ].join("\n"), "utf8");
    await f.allowed("first pass");
    await f.allowed("observed pass", ["--server-copy"], { NODE_OPTIONS: "--import=" + pathToFileURL(probe).href,
      OB_PROBE_VAULT: f.vault, OB_PROBE_SEEN: seen, OB_PROBE_RECEIPT: f.receiptPath });
    assert.equal(await readFile(seen, "utf8"), "running\n", "the receipt already refuses server writes");
  },

  async "links"() {
    const f = await fixture("links");
    await f.synced(["Dossier/" + title("note")]);
    const outside = path.join(f.base, "outside");
    await mkdir(outside);
    const type = process.platform === "win32" ? "junction" : "dir";
    // ob writes what it downloads through any of them, even one it does not list.
    for (const [label, target] of Object.entries({ inside: f.at("Dossier"), outside, broken: path.join(f.base, "nowhere") })) {
      await symlink(target, f.at("Dossier/Lien"), type);
      await f.refused("server_copy_link", label, ["--max-changes", "1000"]);
      await rm(f.at("Dossier/Lien"));
    }
    await symlink(outside, f.at(".ignoré"), type);
    await f.allowed("way out: only a link under a hidden name is left, which ob never syncs", ["--server-copy", "--max-changes", "0"]);
  },

  async "links below an excluded folder"() {
    const type = process.platform === "win32" ? "junction" : "dir";
    // On a disk that ignores case, a note announced as "exclu/Lien/a.md" is written through "Exclu/Lien". In the settings,
    // ob stops its listing at a broken link, then deletes on the server the settings that it has not listed.
    for (const [index, [link, configuration]] of [
      ["Exclu/Lien", { excludedFolders: ["Exclu"] }],
      [".obsidian/themes/Lien", { excludedFolders: [".obsidian/themes"], configs: ["community-plugin-data"] }],
    ].entries()) {
      const f = await fixture("excluded-link-" + index, configuration);
      await mkdir(path.dirname(f.at(link)), { recursive: true });
      await symlink(path.join(f.base, "nowhere"), f.at(link), type);
      await f.refused("server_copy_link", link + ", fresh copy", ["--fresh-copy"]);
      await f.synced([title("note")]);
      await f.refused("server_copy_link", link, ["--max-changes", "1000"]);
      await rm(f.at(link));
      await f.allowed("way out: " + link, ["--server-copy", "--max-changes", "0"]);
    }
  },

  async "links in the settings"() {
    const type = process.platform === "win32" ? "junction" : "dir";
    const settings = [".obsidian/app.json", ".obsidian/plugins/un/data.json"];
    for (const [label, link] of Object.entries({ outside: ".obsidian/plugins/deux", broken: ".obsidian/casse", "settings folder": ".obsidian" })) {
      const f = await fixture("settings-" + label.split(" ")[0], { configs: ["app", "community-plugin-data"] });
      const outside = path.join(f.base, "outside");
      await mkdir(outside);
      if (label === "settings folder") {
        await mkdir(path.join(outside, "plugins", "un"), { recursive: true });
        for (const file of settings) await writeFile(path.join(outside, file.slice(".obsidian/".length)), "{}");
      } else for (const file of settings) await f.write(file, "{}");
      f.put("server_files", settings.map(file => f.remote(file, "{}")));
      await symlink(outside, f.at(link), type);
      if (label === "broken") await rename(outside, outside + "-moved");
      await f.refused("server_copy_link", label, ["--max-changes", "1000"]);
      await rm(f.at(link));
      if (label === "settings folder") await cp(outside, f.at(link), { recursive: true });
      await f.allowed("way out: " + label, ["--server-copy", "--max-changes", "0"]);
    }
  },

  async "the lock folder while another process creates it"() {
    // The server and the first pass start together: the folder appears between two reads of its path.
    const race = path.join(scratch, "race.mjs");
    await writeFile(race, [
      'import fs from "node:fs";',
      'const real = fs.realpathSync.native, root = process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT;',
      'fs.realpathSync.native = (target, ...rest) => {',
      '  try { return real(target, ...rest); } catch (error) {',
      '    if (error.code === "ENOENT" && target.startsWith(root)) fs.mkdirSync(target, { recursive: true });',
      '    throw error;',
      '  }',
      '};',
    ].join("\n"));
    const f = await fixture("lock-race");
    await f.synced([title("note")]);
    const lockRoot = path.join(f.base, "lock-root");
    await f.allowed("the folder appears meanwhile", ["--server-copy"],
      { OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: lockRoot, NODE_OPTIONS: "--import=" + pathToFileURL(race).href });
    assert.ok(existsSync(path.join(lockRoot, "locks")), "the other process created it");

    // A link that leads nowhere is still refused, and the log says why without any path.
    await rm(lockRoot, { recursive: true });
    await symlink(path.join(f.base, "nowhere"), lockRoot, "junction");
    const said = await f.refused("sync_state_unknown", "a link that leads nowhere", [], { OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: lockRoot });
    assert.match(said, /Sync pass refused: sync_state_unknown \(headless_state_path_unresolved_link\)/u);
    assert.ok(!said.includes(path.basename(scratch)), "no path in the log");

    // The lock worker answers for its own failures: its code reaches the log too.
    const lock = filesystemLockDirectory(f.vault, vaultIdentity(f.vault));
    await mkdir(lock, { recursive: true });
    await writeFile(path.join(lock, "vault.sqlite"), "not a database ".repeat(100));
    assert.match(await f.refused("sync_state_unknown", "a damaged lock file"),
      /\(headless_vault_lock_worker_stopped ERR_SQLITE_ERROR 26\)/u);
  },

  async "another folder at the same path"() {
    const f = await fixture("replaced");
    await f.synced([title("note")]);
    await f.allowed("complete copy");
    await rename(f.vault, f.vault + "-before");
    await cp(f.vault + "-before", f.vault, { recursive: true });
    await f.refused("vault_root_changed", "a complete copy in a new folder");
    await f.allowed("way out: the folder is accepted once", ["--server-copy", "--accept-vault-root"]);
    await f.allowed("the new folder is the reference");
  },

  async "a folder that cannot be read"() {
    if (process.platform === "win32" || process.getuid() === 0) return console.log("SKIP unreadable folder: chmod has no effect here");
    const f = await fixture("unreadable");
    await f.synced(["Dossier/" + title("note")]);
    await chmod(f.at("Dossier"), 0o000);
    try {
      await f.refused("vault_unreadable", "unreadable folder");
    } finally {
      await chmod(f.at("Dossier"), 0o755);
    }
    await f.allowed("way out: the folder can be read again");
  },

  async "options that do nothing alone"() {
    const f = await fixture("options");
    for (const extra of [["--max-changes", "9"], ["--max-new-files", "9"], ["--accept-changes", "9"], ["--fresh-copy"]]) {
      const { code, stderr } = await f.run(extra);
      assert.equal(code, 1);
      assert.match(stderr, /need --server-copy/u);
    }
    assert.equal((await f.run(["--server-copy", "--max-changes", "-1"])).code, 1);
    assert.equal((await f.run(["--server-copy", "--max-changes", "many"])).code, 1);
  },
};

try {
  const only = process.argv.slice(2);
  const queue = Object.entries(cases).filter(([label]) => !only.length || only.some(word => label.includes(word)));
  assert.ok(queue.length, "No matching case");
  const failures = [];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next; (next = queue.shift());) {
      const [label, check] = next;
      try {
        await check();
        console.log("ok   " + label);
      } catch (error) {
        failures.push(label);
        console.log("FAIL " + label + "\n" + error.message);
      }
    }
  }));
  if (failures.length) process.exitCode = 1;
  else console.log("PASS: a server copy never starts a pass that would delete files or send earlier versions.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
