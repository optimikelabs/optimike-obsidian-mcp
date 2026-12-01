const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { once, EventEmitter } = require("node:events");
const { ChildProcess } = require("node:child_process");
const { test } = require("node:test");
const { openJournal, DB_NAME } = require("../store.cjs");
const { openReader } = require("../reader.cjs");
const { sha256 } = require("../paths.cjs");

const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const hex = data => sha256(Buffer.from(data));

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-unit-"));
  t.after(() => {
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-unit-[A-Za-z0-9]+$/.test(path.relative(parent, real))) {
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(vault);
  return { dir, root, vault, syncRoots: [] };
}

function append(journal, bytes, traits = {}) {
  return journal.append({
    path: "Note.md", event: "modify", origin: "external", observedMs: start,
    bytes: bytes == null ? null : Buffer.from(bytes), ...traits,
  });
}

test("exact binary bytes, rename lineage and read-only export survive restart", t => {
  const config = fixture(t);
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0xff]);
  const journal = openJournal({ ...config, now: () => start });
  const initial = append(journal, bytes, { path: "Cafe\u0301.md", event: "create" });
  const moved = append(journal, bytes, { path: "Topic.md", fromPath: "Café.md", event: "rename" });
  const removed = append(journal, null, { path: "Topic.md", event: "delete", observedMs: start + 1_000 });
  assert.equal(removed.sha256, initial.sha256);
  assert.equal(removed.previousSha256, initial.sha256);
  assert.equal(moved.previousSha256, initial.sha256);
  assert.equal(moved.fromPath, "Café.md");
  assert.equal(initial.path, "Café.md");
  const directory = journal.directory;
  journal.close();

  const dbPath = path.join(directory, DB_NAME);
  const before = fs.readFileSync(dbPath);
  const reader = openReader(directory);
  try {
    assert.deepEqual(reader.restore(initial.sha256), bytes);
    assert.deepEqual([...reader.entries({ path: "Cafe\u0301.md" })], [initial, moved]);
    assert.deepEqual([...reader.entries({ since: new Date(start + 1_000).toISOString() })], [removed]);
    const records = [...reader.exportDevice(initial.deviceId)];
    assert.equal(records.filter(item => item.type === "blob").length, 1);
    assert.deepEqual(Buffer.from(records.find(item => item.type === "blob").base64, "base64"), bytes);
  } finally {
    reader.close();
  }
  assert.deepEqual(fs.readFileSync(dbPath), before);
  assert.deepEqual(fs.readdirSync(directory), [DB_NAME]);

  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare("SELECT count(*) AS total FROM blobs").get().total, 1);
  db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("bit changed"), initial.sha256);
  db.close();
  const corrupted = openReader(directory);
  try {
    assert.throws(() => corrupted.restore(initial.sha256), /failed its SHA-256/);
  } finally {
    corrupted.close();
  }
});

test("data remains available when referenced by a recent save; expiry never reuses a sequence", t => {
  const config = fixture(t);
  let now = start;
  const settings = { retentionDays: 2, maxBytes: 512 * 1024 };
  const make = () => openJournal({ ...config, now: () => now, settings });
  let journal = make();
  const a = append(journal, "First", { observedMs: now });
  const otherVault = path.join(config.dir, "other-vault");
  fs.mkdirSync(otherVault);
  const other = openJournal({ ...config, vault: otherVault, now: () => now, settings });
  const b = append(other, "Other", { observedMs: now });
  other.close();
  assert.equal(a.deviceId, b.deviceId);
  assert.ok(b.seq > a.seq);
  assert.notEqual(a.vaultId, b.vaultId);

  now += DAY;
  const c = append(journal, "Second", { observedMs: now });
  assert.ok(c.seq > b.seq);
  assert.equal(c.previousSha256, a.sha256);
  assert.equal(append(journal, "Second", { observedMs: now, skipIfSame: true }), null);
  const repeat = append(journal, "Second", { observedMs: now });
  assert.ok(repeat.seq > c.seq, "a distinct save of identical data still gets a receipt");
  journal.close();

  now = start + 2 * DAY;
  journal = make();
  const reader = openReader(journal.directory);
  try {
    assert.deepEqual([...reader.entries()].map(entry => entry.seq), [c.seq, repeat.seq]);
    assert.deepEqual(reader.restore(a.sha256), Buffer.from("First"));
    now = start + 3 * DAY;
    journal.prune();
    assert.deepEqual([...reader.entries()], []);
    assert.equal(reader.restore(a.sha256), null);
    assert.equal(reader.restore(c.sha256), null);
    const later = append(journal, "Third", { observedMs: now });
    assert.ok(later.seq > repeat.seq);
  } finally {
    reader.close();
    journal.close();
  }
});

test("capacity refusal preserves retained saves and exposes an unavailable deletion", t => {
  const config = fixture(t);
  const journal = openJournal({
    ...config, now: () => start, settings: { retentionDays: 30, maxBytes: 128 * 1024 },
  });
  const reader = openReader(journal.directory);
  try {
    const kept = append(journal, "kept");
    assert.throws(() => append(journal, Buffer.alloc(250_000, 23)), /Journal is full/);
    const missing = append(journal, null, { path: "Unseen.md", event: "delete" });
    assert.equal(missing.sha256, null);
    assert.equal(missing.size, null);
    assert.deepEqual([...reader.entries()], [kept, missing]);
    assert.deepEqual(reader.restore(kept.sha256), Buffer.from("kept"));
    assert.equal(reader.restore(hex(Buffer.alloc(250_000, 23))), null);
    assert.ok(fs.statSync(path.join(journal.directory, DB_NAME)).size <= 128 * 1024);
  } finally {
    reader.close();
    journal.close();
  }
});

test("vault and sync targets are rejected before creating any paths, including a linked alias", t => {
  const config = fixture(t);
  const sync = path.join(config.dir, "sync");
  const alias = path.join(config.dir, "alias");
  fs.mkdirSync(sync);
  fs.symlinkSync(config.vault, alias, process.platform === "win32" ? "junction" : "dir");
  for (const root of [path.join(config.vault, "child"), path.join(sync, "child"), path.join(alias, "child")]) {
    assert.throws(() => openJournal({ ...config, root, syncRoots: [sync] }), /vault|sync|junction/);
    assert.equal(fs.existsSync(root), false);
  }
  const journal = openJournal({ ...config, now: () => start });
  const filename = path.join(journal.directory, DB_NAME);
  journal.close();
  const privateFile = path.join(config.vault, "sentinel");
  fs.writeFileSync(privateFile, "untouched");
  fs.linkSync(privateFile, filename + "-journal");
  assert.throws(() => openJournal(config), /linked/);
  assert.equal(fs.readFileSync(privateFile, "utf8"), "untouched");
});

test("both real SQLite write transactions use durable rollback mode", t => {
  const config = fixture(t);
  const exec = DatabaseSync.prototype.exec;
  const settings = new Map();
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = exec.call(this, sql);
    if (sql === "BEGIN IMMEDIATE") {
      const file = this.prepare("PRAGMA database_list").get().file;
      settings.set(path.basename(file), [
        this.prepare("PRAGMA synchronous").get().synchronous,
        this.prepare("PRAGMA journal_mode").get().journal_mode,
        this.prepare("PRAGMA fullfsync").get().fullfsync,
      ]);
    }
    return result;
  });
  const journal = openJournal({ ...config, now: () => start });
  try {
    append(journal, "durable");
  } finally { journal.close(); }
  for (const file of ["device.sqlite", DB_NAME]) {
    assert.deepEqual(settings.get(file), [3, "delete", 1], file + " commits must sync to disk");
  }
});

test("actor attribution survives restart and old entries remain readable", t => {
  const config = fixture(t);
  const defaults = { ...config, now: () => start };
  const editor = { origin: "editor-save" };
  let journal = openJournal(defaults);
  const directory = journal.directory;
  const first = append(journal, "First", editor);
  journal.close();
  assert.ok(first.actorId);
  assert.notEqual(first.actorId, first.deviceId);

  journal = openJournal(defaults);
  assert.equal(append(journal, "Second", editor).actorId, first.actorId);
  journal.close();
  fs.writeFileSync(path.join(config.root, "settings.json"), JSON.stringify({ actorId: "another-author" }));
  journal = openJournal(defaults);
  assert.equal(append(journal, "Configured", editor).actorId, "another-author");
  assert.equal(append(journal, "Unattributed").actorId, "unknown");
  assert.equal(append(journal, "Another configured note", editor).deviceId, first.deviceId);
  journal.close();

  const db = new DatabaseSync(path.join(directory, DB_NAME));
  db.exec("ALTER TABLE entries DROP COLUMN actorId");
  db.close();
  const oldReader = openReader(directory);
  try {
    assert.ok([...oldReader.entries()].every(entry => entry.actorId === "unknown"));
    assert.deepEqual(oldReader.restore(first.sha256), Buffer.from("First"));
  } finally { oldReader.close(); }
  journal = openJournal(defaults);
  try {
    assert.equal(append(journal, "After migration", editor).actorId, "another-author");
  } finally { journal.close(); }
});

test("plugin persists real bytes outside the vault without launching any executable", async t => {
  const config = fixture(t);
  const sentinel = path.join(config.vault, "Note.md");
  fs.writeFileSync(sentinel, "Sentinel");
  const tree = () => fs.readdirSync(config.vault, { recursive: true }).sort()
    .map(name => [name, fs.statSync(path.join(config.vault, name)).isFile()
      ? fs.readFileSync(path.join(config.vault, name)) : null]);
  const before = tree();
  t.mock.method(ChildProcess.prototype, "spawn", () => {
    assert.fail("Journal must never launch a process, including Obsidian or Node");
  });

  // Exercise the plugin and real thread/SQLite behind the Electron API boundary.
  class FileSystemAdapter {
    getBasePath() { return config.vault; }
    getFullPath() { return path.resolve(__dirname, ".."); }
  }
  class Plugin {
    app = { vault: { adapter: new FileSystemAdapter(), on() {} } };
    manifest = {};
    addStatusBarItem() {
      return { setText() {}, setAttribute() {} };
    }
    registerEvent() {}
    registerInterval(timer) { clearInterval(timer); }
  }
  class Notice { hide() {} }
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const electron = { remote: { require, getCurrentWebContents: () => owner } };
  const pluginRequire = name => name === "obsidian"
    ? { Plugin, Notice, FileSystemAdapter, MarkdownView: class {}, TFile: class {} }
    : require(name);
  const window = {
    require(name) {
      if (name === "electron") return electron;
      if (name.endsWith("paths.cjs")) return { ...require(name), localRoot: () => config.root };
      return require(name);
    },
    setInterval, setTimeout, clearTimeout,
  };
  const pluginModule = {};
  const code = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
  new Function("require", "module", "window", code)(pluginRequire, pluginModule, window);
  const plugin = new pluginModule.exports();
  // The host unrefs its thread. Keep this standalone fixture alive while
  // awaiting the receipt and fail explicitly if no worker acknowledges it.
  const timeout = new AbortController();
  const watchdog = setTimeout(() => timeout.abort(new Error("No durable test receipt")), 3_000);
  plugin.onload();
  try {
    assert.ok(plugin.modeNotice, "missing native functions visibly degrade to events");
    const receipt = once(plugin.receipts, "durable", { signal: timeout.signal });
    plugin.submit({
      path: "Note.md", event: "modify", origin: "editor-save", observedMs: Date.now(),
    }, Buffer.from([0xef, 0x0d, 0xff]));
    const [{ detail }] = await receipt;
    const reader = openReader(plugin.directory);
    try { assert.deepEqual(reader.restore(detail.entry.sha256), Buffer.from([0xef, 0x0d, 0xff])); }
    finally { reader.close(); }
  } finally {
    try {
      plugin.onunload();
      await plugin.stopped;
    } finally { clearTimeout(watchdog); }
  }
  assert.deepEqual(tree(), before, "a full plugin lifecycle must leave vault files byte-identical");

  const retry = new pluginModule.exports();
  retry.indicator = retry.addStatusBarItem();
  retry.pending = new Map();
  retry.gaps = 0;
  retry.restartAttempts = 0;
  retry.launch = () => { throw new Error("Cannot start worker"); };
  const delays = [];
  let scheduled;
  window.setTimeout = (callback, delay) => {
    delays.push(delay);
    scheduled = callback;
  };
  retry.startWorker();
  const notice = retry.notice;
  for (let attempt = 0; attempt < 5; attempt++) {
    const run = scheduled;
    scheduled = undefined;
    run();
  }
  assert.deepEqual(delays, [500, 1000, 2000, 4000, 8000]);
  assert.equal(scheduled, undefined);
  assert.equal(retry.notice, notice, "failed retries update one failure episode");
  assert.match(retry.lastGap, /Restart limit reached/);
});
