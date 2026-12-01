import assert from "node:assert/strict";
import { readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { desktop } from "./desktop-harness.mjs";
import readerModule from "../reader.cjs";

const { openReader } = readerModule;
const [exe, expectedVersion, appAsar] = process.argv.slice(2);
if (!exe || !/^\d+\.\d+\.\d+$/.test(expectedVersion ?? "") || process.platform !== "win32") {
  throw new Error("Pass the Obsidian Desktop executable and expected app version on Windows");
}
const options = { expectedVersion, appAsar, withoutNode: true };
const lifecycleOnly = process.env.SAVE_JOURNAL_LIFECYCLE_ONLY === "1";
const id = "optimike-save-journal";
const note = "Example.md";
const hash = text => createHash("sha256").update(text).digest("hex");
const p95 = values => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

async function ready(evaluate) {
  return evaluate(async id => {
    const plugin = app.plugins.plugins[id];
    await new Promise(resolve => {
      if (!plugin.indicator.textContent.endsWith("starting")) return resolve();
      const observer = new MutationObserver(() => {
        if (plugin.indicator.textContent.endsWith("starting")) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(plugin.indicator, { childList: true });
    });
    return { directory: plugin.directory, status: plugin.indicator.textContent, detail: plugin.indicator.title };
  }, id);
}

async function startEditor(evaluate) {
  await evaluate(async ({ note, id }) => {
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(app.vault.getFileByPath(note), { active: true });
    const view = leaf.view;
    if (!view.editor) throw new Error("Markdown editor unavailable");
    window.fixtureView = view;
    // This fixture times explicit saves. Obsidian's debounced callback binds
    // save() when the view is created, before the benchmark toggles the plugin.
    // Keep an old callback from writing a measured sample before its test save.
    view.requestSave = () => { view.dirty = true; };
    window.fixtureReceipts = [];
    app.plugins.plugins[id]?.receipts.addEventListener("durable", event => window.fixtureReceipts.push(event.detail));
  }, { note, id });
}

async function type({ evaluate, send }, text) {
  await evaluate(() => {
    const editor = window.fixtureView.editor;
    editor.focus();
    const last = editor.lastLine();
    const end = { line: last, ch: editor.getLine(last).length };
    editor.setCursor(end);
  });
  const started = performance.now();
  await send("Input.insertText", { text });
  const latency = performance.now() - started;
  const document = await evaluate(() => window.fixtureView.editor.getValue());
  assert.ok(document.endsWith(text), "CDP typed into the Markdown editor: " + JSON.stringify(document));
  return { latency, document };
}

async function typingBurst(session) {
  // Consecutive inserts without forcing a save between keys.
  const durations = [];
  await session.evaluate(() => window.fixtureView.editor.focus());
  for (let i = 0; i < 60; i++) {
    const start = performance.now();
    await session.send("Input.insertText", { text: "a" });
    if (i >= 10) durations.push(performance.now() - start);
  }
  return p95(durations);
}

async function receipt(evaluate, sha256, event = "modify", origin, benchmark = false) {
  return evaluate(async ({ id, sha256, event, origin, benchmark }) => {
    const matches = data => data.entry.sha256 === sha256 && data.entry.event === event &&
      (origin === undefined || data.entry.origin === origin);
    const existing = window.fixtureReceipts.find(matches);
    if (existing) return existing;
    const plugin = app.plugins.plugins[id];
    function observedFailure() {
      if (!plugin.indicator.textContent.endsWith("capture gap")) return;
      // A following benchmark save may race an older event snapshot. The
      // exact native receipt is still required, even if the snapshot failed.
      if (benchmark && plugin.lastGap.includes("Markdown changed during snapshot: Example.md")) return;
      return new Error(plugin.indicator.title);
    }
    return new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        const error = observedFailure();
        if (!error) return;
        cleanup();
        reject(error);
      });
      function cleanup() {
        observer.disconnect();
        plugin.receipts.removeEventListener("durable", listener);
      }
      function listener(message) {
        if (!matches(message.detail)) return;
        cleanup();
        resolve(message.detail);
      }
      const error = observedFailure();
      if (error) return reject(error);
      observer.observe(plugin.indicator, { childList: true });
      plugin.receipts.addEventListener("durable", listener);
    });
  }, { id, sha256, event, origin, benchmark });
}

async function save(evaluate, document, overwrite) {
  // On 1.14.5 save() can return while its queued saveAgain is still pending.
  // Wait for this payload's adapter write, with the same barrier in both arms.
  return evaluate(async ({ note, document, overwrite }) => {
    const view = window.fixtureView;
    const adapter = app.vault.adapter;
    const write = adapter.write;
    const ownWrite = Object.getOwnPropertyDescriptor(adapter, "write");
    let completed;
    const written = new Promise(resolve => { completed = resolve; });
    adapter.write = async function (path, data, ...args) {
      if (path !== note || data !== document) return write.call(this, path, data, ...args);
      const reconcile = this.reconcileInternalFile;
      const ownReconcile = Object.getOwnPropertyDescriptor(this, "reconcileInternalFile");
      let overwritten = false;
      const intercept = (name, ...args) => {
        if (name === note && !overwritten) {
          window.require("node:fs").writeFileSync(adapter.getFullPath(name), overwrite, "utf8");
          overwritten = true;
        }
        return reconcile.call(this, name, ...args);
      };
      if (overwrite !== undefined) this.reconcileInternalFile = intercept;
      try {
        const result = await write.call(this, path, data, ...args);
        completed({ overwritten });
        return result;
      } catch (error) {
        completed({ error });
        throw error;
      } finally {
        if (this.reconcileInternalFile === intercept) {
          if (ownReconcile) Object.defineProperty(this, "reconcileInternalFile", ownReconcile);
          else delete this.reconcileInternalFile;
        }
      }
    };
    try {
      if (overwrite !== undefined) view.editor.setValue(document);
      await view.save();
      if (overwrite === undefined && await adapter.read(note) === document) return document;
      const { error, overwritten } = await written;
      if (error) throw error;
      if (overwrite !== undefined && !overwritten) throw new Error("Targeted adapter reconciliation did not run");
      return document;
    } finally {
      if (ownWrite) Object.defineProperty(adapter, "write", ownWrite);
      else delete adapter.write;
    }
  }, { note, document, overwrite });
}

async function setEnabled(evaluate, enabled) {
  await evaluate(async ({ id, enabled }) => {
    const plugin = app.plugins.plugins[id];
    if (enabled && !plugin) {
      await app.plugins.enablePlugin(id);
      app.plugins.plugins[id].receipts.addEventListener("durable", event => window.fixtureReceipts.push(event.detail));
    } else if (!enabled && plugin) {
      await app.plugins.disablePlugin(id);
      await plugin.stopped;
    }
  }, { id, enabled });
}

const rounds = [];
const capture = [];
const sampleCount = 40;
await desktop(exe, async session => {
  const { evaluate, identity, vault, mark } = session;
  assert.equal(resolve(identity.workerPath), resolve(process.env.SystemRoot, "System32"));
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  await startEditor(evaluate);
  const reader = openReader(state.directory);
  try {
    mark("file manager lifecycle");
    const local = Buffer.from("Local lifecycle, café\r\n");
    await evaluate(async bytes => {
      const { vault, fileManager } = app;
      vault.setConfig("trashOption", "local");
      await vault.createFolder("Destination");
      const file = await vault.createBinary("Local.md", new Uint8Array(bytes).buffer);
      await fileManager.renameFile(file, "Renamed.md");
      await fileManager.renameFile(file, "Destination/Renamed.md");
      await fileManager.trashFile(file);
    }, [...local]);
    assert.deepEqual(await readFile(join(vault, ".trash", "Renamed.md")), local);
    await receipt(evaluate, hash(local), "delete");
    const lifecycle = [...reader.entries()].filter(entry => entry.sha256 === hash(local) && entry.event !== "create");
    assert.deepEqual(lifecycle.map(entry => [entry.event, entry.fromPath, entry.path, entry.origin, entry.actorId]), [
      ["rename", "Local.md", "Renamed.md", "editor-save", "fixture-author"],
      ["rename", "Renamed.md", "Destination/Renamed.md", "editor-save", "fixture-author"],
      ["delete", undefined, "Destination/Renamed.md", "editor-save", "fixture-author"],
    ]);
    assert.deepEqual(reader.restore(hash(local)), local);

    mark("external filesystem lifecycle");
    const external = "External lifecycle, café\n";
    await evaluate(async value => { await app.vault.create("Outside.md", value); }, external);
    await receipt(evaluate, hash(external), "create");
    for (const [source, destination] of [
      ["Outside.md", "Outside-renamed.md"],
      ["Outside-renamed.md", "Destination/Outside-renamed.md"],
      ["Destination/Outside-renamed.md", null],
    ]) {
      if (destination) {
        await rename(join(vault, source), join(vault, destination));
        // A filesystem rename is observed by the watcher as a create and delete.
        await evaluate(async name => {
          const plugin = app.plugins.plugins["optimike-save-journal"];
          const matches = item => item.entry.path === name && item.entry.event === "create";
          if (window.fixtureReceipts.some(matches)) return;
          await new Promise(resolve => plugin.receipts.addEventListener("durable", function listener(event) {
            if (!matches(event.detail)) return;
            plugin.receipts.removeEventListener("durable", listener);
            resolve();
          }));
        }, destination);
      } else {
        await unlink(join(vault, source));
      }
      await evaluate(async name => {
        if (!app.vault.getFileByPath(name)) return;
        await new Promise(resolve => {
          const ref = app.vault.on("delete", file => {
            if (file.path !== name) return;
            app.vault.offref(ref);
            resolve();
          });
        });
      }, source);
    }
    await evaluate(async () => {
      const plugin = app.plugins.plugins["optimike-save-journal"];
      await plugin.serial;
      if (!plugin.pending.size) return;
      await new Promise(resolve => plugin.receipts.addEventListener("durable", function listener() {
        if (plugin.pending.size) return;
        plugin.receipts.removeEventListener("durable", listener);
        resolve();
      }));
    });
    for (const name of ["Outside.md", "Outside-renamed.md", "Destination/Outside-renamed.md"]) {
      const entries = [...reader.entries({ path: name })];
      assert.deepEqual(entries.map(entry => [entry.event, entry.origin, entry.actorId]), [
        ["create", "external", "unknown"], ["delete", "external", "unknown"],
      ]);
      assert.equal(entries[1].previousSha256, hash(external));
    }

    console.log("File-manager and external lifecycle: origins, authors and bytes verified");
    if (lifecycleOnly) return;
    let n = 0;
    for (let pair = 0; pair < 5; pair++) {
      const row = {};
      for (const enabled of pair % 2 === 0 ? [false, true] : [true, false]) {
        const phase = "benchmark " + (pair + 1) + (enabled ? " enabled" : " disabled");
        mark(phase + " toggle");
        await setEnabled(evaluate, enabled);
        mark(phase + " ready");
        if (enabled) {
          const state = await ready(evaluate);
          assert.match(state.status, /: active$/, state.detail);
        }
        mark(phase + " warmup");
        // Use the same note size and warm-up in each half of a pair.
        await evaluate(() => window.fixtureView.editor.setValue(("x".repeat(99) + "\n").repeat(200)));
        const warmup = await type(session, " warmup");
        await save(evaluate, warmup.document);
        if (enabled) await receipt(evaluate, hash(warmup.document), "modify", undefined, true);

        mark(phase + " samples");
        const input = [];
        const saves = [];
        const documents = [];
        for (let i = 0; i < sampleCount / 5; i++) {
          const { document, latency } = await type(session, " édit-" + String(++n).padStart(2, "0") + " 📒");
          input.push(latency);
          const started = performance.now();
          await save(evaluate, document);
          saves.push(performance.now() - started);
          documents.push(document);
        }
        const burstP95 = await typingBurst(session);
        const burst = await evaluate(() => window.fixtureView.editor.getValue());
        await save(evaluate, burst);
        if (enabled) {
          mark(phase + " burst receipt");
          await receipt(evaluate, hash(burst), "modify", undefined, true);
          for (const [index, document] of documents.entries()) {
            mark(phase + " receipt " + (index + 1));
            const entry = await receipt(evaluate, hash(document), "modify", "editor-save", true);
            assert.equal(entry.entry.origin, "editor-save");
            assert.equal(entry.entry.actorId, "fixture-author");
            assert.deepEqual(reader.restore(entry.entry.sha256), Buffer.from(document));
            capture.push(entry.durableAt - Date.parse(entry.entry.savedAt));
          }
          assert.deepEqual(await readFile(join(vault, note)), Buffer.from(burst));
        }
        row[enabled ? "on" : "off"] = [p95(input), p95(saves), burstP95].map(x => +x.toFixed(2));
      }
      rounds.push(row);
    }
    await setEnabled(evaluate, true);
    assert.match((await ready(evaluate)).status, /: active$/);
    mark("binary lifecycle");
    const direct = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0xff]);
    await evaluate(async bytes => {
      await app.vault.createBinary("Création.md", new Uint8Array(bytes).buffer);
    }, [...direct]);
    const created = await receipt(evaluate, hash(direct), "create");
    assert.equal(created.entry.origin, "external");
    await evaluate(async () => app.vault.rename(app.vault.getFileByPath("Création.md"), "Renommée.md"));
    const renamed = await receipt(evaluate, hash(direct), "rename");
    assert.equal(renamed.entry.fromPath, "Création.md");
    assert.equal(renamed.entry.path, "Renommée.md");
    assert.equal(renamed.entry.origin, "external");
    assert.equal(renamed.entry.actorId, "unknown");
    const creates = [...reader.entries({ path: "Création.md" })].filter(entry => entry.event === "create");
    assert.equal(creates.length, 1, "the native write and the Vault event describe the same creation");
    await evaluate(async () => app.vault.delete(app.vault.getFileByPath("Renommée.md")));
    const removed = (await receipt(evaluate, hash(direct), "delete")).entry;
    assert.equal(removed.previousSha256, hash(direct));
    assert.equal(removed.origin, "external");
    assert.equal(removed.actorId, "unknown");
    assert.deepEqual(reader.restore(hash(direct)), direct);

    mark("editor overwrite");
    const locked = new DatabaseSync(join(state.directory, "journal.sqlite"));
    const after = "Sync overwrite, café\n";
    let editor;
    try {
      locked.exec("BEGIN IMMEDIATE");
      editor = await save(evaluate, "Avant Sync, version humaine é 💬", after);
      assert.deepEqual(await readFile(join(vault, note)), Buffer.from(after));
      assert.equal(reader.restore(hash(editor)), null, "Sync won before the durable receipt");
    } finally {
      if (locked.isTransaction) locked.exec("ROLLBACK");
      locked.close();
    }
    const race = await receipt(evaluate, hash(editor), "modify", "editor-save");
    assert.equal(race.entry.origin, "editor-save");
    assert.deepEqual(reader.restore(hash(editor)), Buffer.from(editor));
    assert.equal((await receipt(evaluate, hash(after))).entry.origin, "external");

    mark("worker termination and restart");
    const restarts = await evaluate(async id => {
      const plugin = app.plugins.plugins[id];
      function indicatorWhen(predicate) {
        return new Promise(resolve => {
          if (predicate()) return resolve();
          const observer = new MutationObserver(() => {
            if (!predicate()) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(plugin.indicator, { childList: true });
        });
      }
      const notices = [];
      for (let i = 0; i < 2; i++) {
        const previousNotice = plugin.notice;
        const stopped = indicatorWhen(() => !plugin.directory && plugin.gapActive);
        plugin.worker.terminate();
        await stopped;
        notices.push(plugin.notice !== previousNotice && !!plugin.notice);
        plugin.notice.hide();
        await indicatorWhen(() => !!plugin.directory);
      }
      return { notices, gaps: plugin.gaps, detail: plugin.indicator.title };
    }, id);
    assert.deepEqual(restarts.notices, [true, true]);
    assert.ok(restarts.gaps >= 2);
    assert.match(restarts.detail, /Worker outage: .+ to /);
    const resumed = "First save after worker restart";
    await evaluate(async value => {
      window.fixtureView.editor.setValue(value);
      await window.fixtureView.save();
    }, resumed);
    assert.equal((await receipt(evaluate, hash(resumed), "modify", "editor-save")).entry.origin, "editor-save");
    assert.deepEqual(reader.restore(hash(resumed)), Buffer.from(resumed));

    mark("fallback after a different adapter write");
    const fallback = await evaluate(async ({ id, note }) => {
      const plugin = app.plugins.plugins[id];
      const nativeCapture = plugin.nativeCapture;
      const vault = app.vault;
      const adapter = vault.adapter;
      const write = adapter.write;
      const modify = vault.modify;
      const ownModify = Object.getOwnPropertyDescriptor(vault, "modify");
      const data = "Saved through a different adapter write path\n";
      let finish;
      let fail;
      const saved = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      adapter.write = async function (name, value, ...args) {
        if (name !== note || value !== data) return write.call(this, name, value, ...args);
        await window.require("node:fs/promises").writeFile(adapter.getFullPath(name), value, "utf8");
      };
      vault.modify = function (file, value, ...args) {
        const result = modify.call(this, file, value, ...args);
        if (file.path === note && value === data) result.then(finish, fail);
        return result;
      };
      try {
        window.fixtureView.editor.setValue(data);
        await window.fixtureView.save();
        await saved;
        return {
          status: plugin.indicator.textContent,
          notices: [...document.querySelectorAll(".notice")].map(notice => notice.textContent),
        };
      } finally {
        if (ownModify) Object.defineProperty(vault, "modify", ownModify);
        else delete vault.modify;
        adapter.write = write;
        nativeCapture.uninstall();
      }
    }, { id, note });
    assert.match(fallback.status, /: events only$/);
    assert.ok(fallback.notices.some(text => /after-the-fact events.*Fast overwrites can escape/.test(text)),
      "Desktop displays the fallback warning");

    mark("event-only overwrite");
    const control = "Sync overwrite for event-only control\n";
    const missed = await save(evaluate, "Trop tôt pour la relecture", control);
    assert.equal((await receipt(evaluate, hash(control))).entry.origin, "external");
    assert.deepEqual(await readFile(join(vault, note)), Buffer.from(control));
    assert.equal(reader.restore(hash(missed)), null, "Vault event alone could not recover the overwritten save");

    console.log(JSON.stringify({
      desktop: identity.version,
      editorSaves: sampleCount,
      captureP95Ms: p95(capture),
      pairedP95Ms: rounds,
      metrics: ["input between saves", "save", "typing burst"],
      syncBeforeDurability: "editor bytes recovered; replacement recorded as external",
      eventsOnly: "overwritten editor bytes unavailable",
      workerRestarts: restarts.notices.length,
    }));
  } finally {
    reader.close();
  }
}, { ...options, settings: { actorId: "fixture-author" } });

if (!lifecycleOnly) await desktop(exe, async ({ evaluate }) => {
  const state = await ready(evaluate);
  assert.match(state.status, /capture gap/);
  assert.match(state.detail, /known sync folder/);
  assert.equal(state.directory, undefined);
  console.log("Known sync folder: refused with a visible capture gap");
}, { ...options, syncedLocation: true });

if (!lifecycleOnly) await desktop(exe, async ({ evaluate }) => {
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  const gap = await evaluate(async id => {
    const plugin = app.plugins.plugins[id];
    const visible = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (!plugin.indicator.textContent.endsWith("capture gap")) return;
        observer.disconnect();
        resolve({ detail: plugin.indicator.title, notice: !!plugin.notice });
      });
      observer.observe(plugin.indicator, { childList: true });
    });
    await app.vault.createBinary("Too big.md", new Uint8Array(250_000).buffer);
    return visible;
  }, id);
  assert.match(gap.detail, /Journal is full/);
  assert.ok(gap.notice);
  const reader = openReader(state.directory);
  try {
    assert.equal([...reader.entries({ path: "Too big.md" })].length, 0);
  } finally { reader.close(); }
  console.log("Capacity refusal: visible notice and no false durable receipt");
}, { ...options, settings: { maxBytes: 128 * 1024 } });
