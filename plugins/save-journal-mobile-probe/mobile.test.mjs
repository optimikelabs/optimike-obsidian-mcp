import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { IDBFactory } from "fake-indexeddb";

const bundle = await readFile(new URL("main.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("manifest.json", import.meta.url)));
const meta = JSON.parse(await readFile(new URL("meta.json", import.meta.url)));
const encoder = new TextEncoder();
const digest = text => createHash("sha256").update(text).digest("hex");

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split(".").at(-1);
    this.stat = { size: 0 };
  }
}

function device() {
  return { indexedDB: new IDBFactory(), local: new Map() };
}

function launch(storage, vaultName = "optimike-sync-test") {
  const events = new Map(), commands = new Map(), notices = [], ui = {};
  const vault = {
    getName: () => vaultName,
    on: (name, cb) => events.set(name, cb), readBinary: file => Promise.resolve(file.bytes.slice(0))
  };
  const nav = { onLine: false, clipboard: { writeText: async value => { ui.clipboard = value; } } };
  const app = {
    vault, workspace: { onLayoutReady: cb => cb(), on: (name, cb) => events.set(name, cb) },
    loadLocalStorage: key => storage.local.get(key), saveLocalStorage: (key, val) => storage.local.set(key, val)
  };
  class Plugin {
    constructor(app) { this.app = app; }
    registerEvent() {}
    addCommand(spec) { commands.set(spec.id, spec.callback); }
  }
  class Modal {
    contentEl = { createEl: tag => (ui[tag] = {}) };
    setTitle() {}
    open() {}
  }
  const sdk = { Plugin, TFile, Modal, Platform: { isAndroidApp: true }, Notice: class {
    constructor(message) { notices.push(message); }
  } };
  const sandbox = vm.createContext({
    crypto: webcrypto, TextEncoder, TextDecoder, performance, indexedDB: storage.indexedDB, navigator: nav,
    module: { exports: {} }
  });
  // Obsidian supplies its SDK at module load. Revoke even that loader the instant
  // it resolves, before the class is declared or any plugin code can register.
  sandbox.require = spec => {
    assert.equal(spec, "obsidian");
    delete sandbox.require;
    return sdk;
  };
  vm.runInContext(bundle, sandbox);
  for (const absent of ["require", "process", "Buffer", "window", "fetch"]) {
    assert.equal(vm.runInContext("typeof " + absent, sandbox), "undefined");
  }
  const plugin = new sandbox.module.exports(app);
  plugin.onload();
  function save(file, value, event = "modify") {
    const bytes = typeof value === "string" ? encoder.encode(value) : value;
    file.bytes = bytes.slice().buffer;
    file.stat.size = bytes.byteLength;
    events.get(event)(file);
    return plugin.tail;
  }
  async function exported() {
    await commands.get("export")();
    await ui.button.onclick();
    return JSON.parse(ui.clipboard);
  }
  return { plugin, vault, nav, notices, save, exported, events, toggle: () => commands.get("toggle")() };
}

test("bundle browser, only the injected Obsidian SDK; other vault stays inactive", () => {
  assert.deepEqual(meta.outputs["main.js"].imports.map(i => i.path), ["obsidian"]);
  assert.equal(manifest.isDesktopOnly, false);
  const storage = device();
  const app = launch(storage, "unrelated-fixture");
  assert.equal(app.events.size, 0);
  assert.equal(storage.local.size, 0);
});

test("ten distinct offline/online versions are byte-verified after a fresh VM and database connection", async t => {
  const storage = device();
  const app = launch(storage);
  const file = new TFile("essai.md");
  for (let i = 1; i <= 10; i++) {
    app.nav.onLine = i < 4 || i > 7;
    app.events.get("editor-change")();
    await app.save(file, "P" + String(i).padStart(2, "0"), i === 1 ? "create" : "modify");
  }
  const before = await app.exported();
  for (let i = 0; i < 10; i++) {
    const row = before.rows[i];
    const expected = "P" + String(i + 1).padStart(2, "0");
    assert.equal(row.step, expected);
    assert.equal(row.sha256, digest(expected));
    assert.equal(row.valid, true);
    assert.equal(row.path, file.path);
    assert.equal(row.size, 3);
    assert.equal(row.order, i + 1);
    assert.ok(Number.isFinite(Date.parse(row.observedAt)));
    assert.equal("bytes" in row, false);
  }
  assert.equal(before.rows.length, 10);
  assert.equal(before.sessionEditorChanges, 10);
  assert.equal(before.sessionErrors, 0);
  app.plugin.onunload();
  const fresh = launch(storage);
  const after = await fresh.exported();
  assert.notEqual(after.session, before.session);
  assert.deepEqual(after.rows, before.rows);
  t.diagnostic("fresh VM: 10/10 versions, 30 bytes, SHA-256 verified");
  fresh.plugin.onunload();
});

test("racing overwrite: two events can both read the second version", async t => {
  const app = launch(device());
  const file = new TFile("race.md");
  const gate = Promise.withResolvers();
  app.vault.readBinary = async file => { await gate.promise; return file.bytes.slice(0); };
  app.save(file, "P01");
  app.save(file, "P02");
  gate.resolve();
  const { rows, sessionErrors } = await app.exported();
  assert.deepEqual(rows.map(row => row.sha256), [digest("P02"), digest("P02")]);
  assert.equal(sessionErrors, 0);
  t.diagnostic("2 events -> P02, P02; P01 absent although both commits succeeded");
  app.plugin.onunload();
});

test("quota abort preserves committed copies; size refusal and read failure remain visible", async t => {
  const app = launch(device());
  const file = new TFile("volume.md");
  const mib = new Uint8Array(1024 * 1024);
  for (let i = 0; i < 8; i++) await app.save(file, mib);
  await app.save(file, "P01");
  const full = await app.exported();
  assert.equal(full.lastSessionError, "LimiteSonde");
  assert.equal(full.verified, 8);
  assert.equal(full.storedPayloadBytes, 8 * mib.length);
  assert.equal(full.rows.length, 8);
  await app.save(file, new Uint8Array(mib.length + 1));
  app.vault.readBinary = async () => { throw new DOMException("unavailable", "NotFoundError"); };
  await app.save(file, "P02");
  const report = await app.exported();
  assert.equal(report.sessionErrors, 3);
  assert.equal(report.lastSessionError, "NotFoundError");
  assert.deepEqual(report.rows, full.rows);
  t.diagnostic("8 x 1 MiB verified; ninth append refused atomically; max event->commit " + full.sessionMaxEventToCommitMs + " ms (host simulation)");
  app.plugin.onunload();
});

test("a fresh session sees the committed version while the next event is still awaiting bytes", async t => {
  const storage = device();
  const first = launch(storage);
  const file = new TFile("interruption.md");
  await first.save(file, "P01");
  const waiting = Promise.withResolvers();
  first.vault.readBinary = () => waiting.promise;
  const pending = first.save(file, "P02");
  const next = launch(storage);
  const { rows } = await next.exported();
  assert.deepEqual(rows.map(row => row.step), ["P01"]);
  // Release the fixture only after inspecting the second instance.
  waiting.reject(new Error("InterruptedRead"));
  await pending;
  t.diagnostic("fresh session before commit: P01 visible, P02 absent");
  first.plugin.onunload();
  next.plugin.onunload();
});

function writer(storage = device(), overrides = {}) {
  const app = launch(storage);
  const disk = new Map([["p.md", "old"]]);
  const adapter = {
    stat: async path => disk.has(path) ? { size: encoder.encode(disk.get(path)).length } : null,
    readBinary: async path => encoder.encode(disk.get(path)).buffer,
    read: async path => disk.get(path),
    write: async (path, text) => { disk.set(path, text); },
    writeBinary: async (path, data) => { disk.set(path, new Uint8Array(data)); },
    append: async (path, delta) => { disk.set(path, disk.get(path) + delta); },
    process: async (path, fn) => {
      const result = fn(disk.get(path));
      disk.set(path, result);
      return result;
    },
    ...overrides
  };
  Object.assign(app.vault, { adapter, read: f => adapter.read(f.path),
    modify: (f, data) => adapter.write(f.path, data), process: (f, fn) => adapter.process(f.path, fn) });
  app.toggle();
  assert.ok(app.plugin.hooks);
  return { ...app, disk, adapter, storage };
}

test("write-ahead captures both racing versions; snapshots binary, records append suffix and nested routes", async () => {
  const a = writer(), p = "p.md";
  await Promise.all([a.adapter.write(p, "P01"), a.adapter.write(p, "P02")]);
  assert.equal(a.disk.get(p), "P02");
  const bin = Uint8Array.of(3, 5);
  const pending = a.adapter.writeBinary("binary.md", bin.buffer);
  bin.fill(42);
  await pending;
  assert.deepEqual([...a.disk.get("binary.md")], [3, 5]);
  await a.adapter.append(p, "!");
  const f = new TFile(p);
  await a.vault.modify(f, "P03");
  let calls = 0;
  assert.equal(await a.vault.process(f, previous => { calls++; return previous + "!"; }), "P03!");
  assert.equal(calls, 1);
  const { rows } = await a.exported();
  assert.deepEqual(rows.slice(0, 2).map(r => r.sha256), [digest("P01"), digest("P02")]);
  assert.deepEqual(rows.map(r => r.event), ["adapter.write","adapter.write","adapter.writeBinary","adapter.append",
    "vault.modify","adapter.write","vault.process","adapter.process"]);
  assert.equal(rows[3].kind, "append-candidate");
  assert.equal(rows[3].suffixSha256, digest("!"));
  assert.equal(rows[3].sha256, digest("P02!"));
  assert.ok(rows.every(r => r.valid));
  a.toggle();
  await a.adapter.write(p, "outside");
  assert.equal((await a.exported()).rows.length, rows.length);
});

test("process conflict refuses stale output; a cached original bypasses interception", async () => {
  const a = writer(), p = "p.md";
  await assert.rejects(a.adapter.process(p, previous => {
    a.disk.set(p, "external");
    return previous + "!";
  }), /ConflitProcess/);
  assert.equal(a.disk.get(p), "external");
  a.toggle();
  const cached = a.adapter.write.bind(a.adapter);
  a.toggle();
  await cached(p, "bypass");
  const rows = (await a.exported()).rows;
  assert.deepEqual(rows.map(r => r.sha256), [digest("old!")]);
  assert.equal(a.disk.get(p), "bypass");
});

test("three interruption boundaries inspected from independent DB connections", async t => {
  for (const phase of ["before-commit", "after-commit", "during-write"]) {
    const path = "p.md", storage = device();
    const reached = Promise.withResolvers(), suspend = Promise.withResolvers();
    let writes = 0;
    const a = writer(storage, { write: async () => {
      writes++;
      if (phase === "during-write") a.disk.set(path, "NE"); // native torn-write model
      reached.resolve();
      await suspend.promise;
    } });
    const db = await a.plugin.db;
    const transact = db.transaction.bind(db);
    db.transaction = (...args) => {
      const tx = transact(...args);
      if (args[1] === "readwrite" && phase === "before-commit") tx.abort();
      if (args[1] === "readwrite" && phase === "after-commit") {
        // The database has committed, but the renderer never receives its completion.
        tx.addEventListener("complete", event => { event.stopImmediatePropagation(); reached.resolve(); });
      }
      return tx;
    };
    const pending = a.adapter.write(path, "NEW");
    if (phase === "before-commit") await assert.rejects(pending);
    else await reached.promise;
    const fresh = launch(storage);
    const rows = (await fresh.exported()).rows;
    assert.deepEqual(rows.map(r => r.sha256), phase === "before-commit" ? [] : [digest("NEW")]);
    assert.equal(writes, phase === "during-write" ? 1 : 0);
    assert.equal(a.disk.get(path), phase === "during-write" ? "NE" : "old");
    t.diagnostic(phase + ": intents=" + rows.length + ", original calls=" + writes + ", file=" + a.disk.get(path));
    if (phase === "during-write") { suspend.resolve(); await pending; }
    db.close();
    fresh.plugin.onunload();
  }
});

test("paired latency microbenchmark and five-call burst", async t => {
  for (const kib of [1,100,1024]) {
    const a = writer(), path = "p.md", text = "x".repeat(kib * 1024);
    await a.plugin.db;
    const samples = [];
    for (let i = 0; i < 7; i++) {
      a.toggle();
      let start = performance.now();
      await a.adapter.write(path, text);
      const baseline = performance.now() - start;
      a.toggle();
      start = performance.now();
      await a.adapter.write(path, text);
      samples.push(performance.now() - start - baseline);
    }
    samples.sort((x,y) => x-y);
    assert.equal((await a.exported()).verified, 7);
    t.diagnostic(kib + " KiB: median added " + samples[3].toFixed(3) + " ms; max " + samples[6].toFixed(3));
    a.plugin.onunload();
  }
  const a = writer(), marks = ["P01","P02","P03","P04","P05"];
  const start = performance.now();
  await Promise.all(marks.map(m => a.adapter.write("p.md", m)));
  const elapsed = performance.now() - start;
  assert.deepEqual((await a.exported()).rows.map(r => r.step), marks);
  assert.equal(a.disk.get("p.md"), "P05");
  t.diagnostic("5/5 burst, final P05, total " + elapsed.toFixed(3) + " ms");
});

test("append preimage can change between commit and native append", async () => {
  const a = writer(device(), { append: async (path, suffix) => {
    a.disk.set(path, "external"); // a writer outside the hooks wins the gap
    a.disk.set(path, a.disk.get(path) + suffix);
  } });
  await a.adapter.append("p.md", "!");
  const [row] = (await a.exported()).rows;
  assert.equal(row.sha256, digest("old!"));
  assert.equal(row.suffixSha256, digest("!"));
  assert.equal(a.disk.get("p.md"), "external!");
});
