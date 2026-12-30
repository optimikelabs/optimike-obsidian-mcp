import assert from "node:assert/strict";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { desktop } from "./desktop-harness.mjs";
import readerModule from "../reader.cjs";
import storeModule from "../store.cjs";
import pathsModule from "../paths.cjs";

const { openReader, openAlertReader } = readerModule;
const { vaultIdFor } = pathsModule;
const [exe, expectedVersion, appAsar] = process.argv.slice(2);
if (!exe || !/^\d+\.\d+\.\d+$/.test(expectedVersion ?? "") || process.platform !== "win32") {
  throw new Error("Pass the Obsidian Desktop executable and expected app version on Windows");
}
const disappearanceOnly = process.env.SAVE_JOURNAL_DISAPPEARANCE_ONLY === "1";
const firstWriteNotes = ["Editor", "Console", "Sync"].map(route => "First write - " + route + ".md");
const beforeFirstWrite = "Existing note\nLine to remove\n";
const options = {
  expectedVersion, appAsar, withoutNode: true,
  ...(disappearanceOnly ? { manualClock: true, initialFiles: {
    "Untracked copy.md": "Same bytes in an untracked copy\n",
    ...Object.fromEntries(firstWriteNotes.map(path => [path, beforeFirstWrite])),
  } } : {}),
};
const lifecycleOnly = process.env.SAVE_JOURNAL_LIFECYCLE_ONLY === "1";
const deletionOnly = process.env.SAVE_JOURNAL_DELETION_ONLY === "1";
const id = "optimike-save-journal";
const note = "Example.md";
const hash = text => createHash("sha256").update(text).digest("hex");
const p95 = values => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
// N6 (proof annotates, a person closes): an open loss as the alert reader lists it (the MCP server reads the same), with
// the equal content found elsewhere marked unproven. The journal folder of the main session, set once it is ready.
let journalDirectory;
function openLoss(seq) {
  const alerts = openAlertReader(journalDirectory);
  try { return alerts.read(() => alerts.losses("open")).find(loss => loss.seq === seq) ?? null; }
  finally { alerts.close(); }
}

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
    window.fixtureRelocations = [];
    const receipts = app.plugins.plugins[id]?.receipts;
    receipts?.addEventListener("durable", event => window.fixtureReceipts.push(event.detail));
    receipts?.addEventListener("relocation", event => window.fixtureRelocations.push(event.detail));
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

async function receipt(evaluate, sha256, event = "modify", origin, benchmark = false, path) {
  return evaluate(async ({ id, sha256, event, origin, benchmark, path }) => {
    const matches = data => data.entry.sha256 === sha256 && data.entry.event === event &&
      (origin === undefined || data.entry.origin === origin) && (path === undefined || data.entry.path === path);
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
  }, { id, sha256, event, origin, benchmark, path });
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
      if (overwrite !== undefined) journalFixture.type(view.editor, document);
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
      const receipts = app.plugins.plugins[id].receipts;
      receipts.addEventListener("durable", event => window.fixtureReceipts.push(event.detail));
      receipts.addEventListener("relocation", event => window.fixtureRelocations.push(event.detail));
    } else if (!enabled && plugin) {
      await app.plugins.disablePlugin(id);
      await plugin.stopped;
    }
  }, { id, enabled });
}

async function deletionPreimages({ evaluate, vault, mark }, reader) {
  mark("delete notes that are already present but have no journal entry");
  await setEnabled(evaluate, false);
  const contents = {
    "Pristine.md": "Pristine note, café\r\n",
    "Folder/Child.md": "Child, déjà là\n",
    "Folder/Nested/Leaf.md": "Nested leaf, 📒\r\n",
    "Folder sibling.md": "Keep this note\n",
    "Permanent/Child.md": "Permanent removal, café\n",
  };
  await evaluate(async contents => {
    const { vault } = app;
    await vault.createFolder("Folder");
    await vault.createFolder("Folder/Nested");
    await vault.createFolder("Permanent");
    for (const [name, text] of Object.entries(contents)) await vault.create(name, text);
  }, contents);
  await setEnabled(evaluate, true);
  assert.match((await ready(evaluate)).status, /: active$/);
  for (const name of Object.keys(contents)) assert.deepEqual([...reader.entries({ path: name })], []);
  await evaluate(async id => {
    const { vault, fileManager } = app;
    vault.setConfig("trashOption", "local");
    const plugin = app.plugins.plugins[id];
    const stage = plugin.stageSnapshot;
    const holdQueue = Promise.withResolvers();
    const allowRead = Promise.withResolvers();
    const priorJob = vault.adapter.queue(() => holdQueue.promise);
    let startedOutsideQueue = false;
    plugin.stageSnapshot = function (read) {
      return stage.call(this, async reserve => {
        startedOutsideQueue = true;
        await allowRead.promise;
        return read(reserve);
      });
    };
    try {
      // Start the trash while an earlier job owns the adapter queue. If the
      // plugin starts the read early, make the native trash win that race.
      const trash = fileManager.trashFile(vault.getFileByPath("Pristine.md"));
      if (!startedOutsideQueue) allowRead.resolve();
      holdQueue.resolve();
      await Promise.all([trash, priorJob]);
    } finally {
      allowRead.resolve();
      holdQueue.resolve();
      delete plugin.stageSnapshot;
    }
    await fileManager.trashFile(vault.getFolderByPath("Folder"));
    await vault.delete(vault.getFolderByPath("Permanent"), true);
  }, id);
  // Disabling drains the real worker and also lets this assertion report a
  // missing receipt on the base, without a timeout waiting for the right hash.
  await setEnabled(evaluate, false);
  for (const [name, text] of Object.entries(contents)) {
    const entries = [...reader.entries({ path: name })];
    if (name === "Folder sibling.md") {
      assert.deepEqual(entries, []);
      assert.deepEqual(await readFile(join(vault, name)), Buffer.from(text));
      continue;
    }
    assert.deepEqual(entries.map(entry => entry.event), ["delete"], name);
    assert.equal(entries[0].sha256, hash(text), name);
    assert.equal(entries[0].contentSource, "captured", name);
    assert.equal(entries[0].previousSha256, null, name);
    assert.deepEqual(reader.restore(entries[0].sha256), Buffer.from(text), name);
    assert.equal(entries[0].origin, name.startsWith("Permanent/") ? "external" : "editor-save", name);
  }
  await setEnabled(evaluate, true);
  assert.match((await ready(evaluate)).status, /: active$/);
}

async function deletionDuringSave({ evaluate, vault, mark }, reader) {
  mark("external deletion queued during an editor write");
  const name = "Concurrent.md";
  const text = "Last local save, café 📒\n";
  await evaluate(async ({ id, name, text }) => {
    const { vault, workspace } = app;
    const file = await vault.create(name, "Previous version\n");
    const leaf = workspace.getLeaf("tab");
    await leaf.openFile(file);
    const view = leaf.view;
    view.requestSave = () => { view.dirty = true; };
    const adapter = vault.adapter;
    const fs = adapter.fsPromises;
    const write = fs.writeFile;
    const plugin = app.plugins.plugins[id];
    const stage = plugin.stageSnapshot;
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let writing = false;
    let earlySnapshot;
    fs.writeFile = async function (path, data, ...args) {
      if (path === adapter.getFullPath(name) && data === text) {
        writing = true;
        started.resolve();
        await resume.promise;
        writing = false;
      }
      return write.call(this, path, data, ...args);
    };
    plugin.stageSnapshot = function (read) {
      const snapshot = stage.call(this, read);
      if (writing) earlySnapshot = snapshot.result;
      return snapshot;
    };
    try {
      journalFixture.type(view.editor, text);
      const save = view.save();
      await started.promise;
      // Sync's deletion path bypasses FileManager. The adapter still queues it
      // behind the unfinished local save.
      const remove = vault.delete(file);
      if (earlySnapshot) await earlySnapshot;
      resume.resolve();
      await Promise.all([save, remove]);
    } finally {
      resume.resolve();
      fs.writeFile = write;
      delete plugin.stageSnapshot;
      leaf.detach();
    }
  }, { id, name, text });
  await setEnabled(evaluate, false);
  const entries = [...reader.entries({ path: name })];
  const save = entries.find(entry => entry.event === "modify" && entry.origin === "editor-save");
  const deleted = entries.find(entry => entry.event === "delete");
  assert.ok(save);
  assert.ok(deleted);
  assert.ok(deleted.seq > save.seq);
  assert.equal(deleted.origin, "external");
  assert.equal(deleted.actorId, "unknown");
  assert.equal(deleted.contentSource, "captured");
  assert.equal(deleted.previousSha256, save.sha256);
  assert.deepEqual(reader.restore(save.sha256), Buffer.from(text));
  assert.deepEqual(reader.restore(deleted.sha256), Buffer.from(text));
  await assert.rejects(readFile(join(vault, name)), { code: "ENOENT" });
  await setEnabled(evaluate, true);
  assert.match((await ready(evaluate)).status, /: active$/);
}

async function disappearanceAlert({ evaluate, vault, mark }, reader) {
  mark("local saves and external overwrite");
  const values = ["Initial\nfirst local addition\n", "Initial\nfirst local addition\nsecond local addition\n"];
  const saves = [];
  for (const text of values) {
    await evaluate(value => journalFixture.type(window.fixtureView.editor, value), text);
    await save(evaluate, text);
    saves.push((await receipt(evaluate, hash(text), "modify", "editor-save")).entry);
  }
  assert.deepEqual([...reader.disappearances()], []);
  async function overwrite(text) {
    await evaluate(id => {
      const plugin = app.plugins.plugins[id];
      window.disappearanceNotified = new Promise(resolve => {
        plugin.receipts.addEventListener("disappearance-notified", event => resolve(event.detail.sequences), { once: true });
      });
    }, id);
    await writeFile(join(vault, note), text);
    return evaluate(() => window.disappearanceNotified);
  }
  const first = await overwrite("Initial\nsecond local addition\nFrom the filesystem\n");
  assert.deepEqual(first, [saves[0].seq]);
  await evaluate(({ id, note }) => {
    window.firstLossNotice = app.plugins.plugins[id].lossNotices.get(note).notice;
  }, { id, note });
  const external = "Initial\nFrom the filesystem\n";
  const second = await overwrite(external);
  assert.deepEqual(second, [saves[1].seq]);
  const sequences = [...first, ...second];
  const evidence = [...reader.disappearances({ path: note })];
  assert.deepEqual(evidence.map(finding => finding.seq), sequences);
  for (const [index, finding] of evidence.entries()) {
    assert.ok(finding.notifiedAt);
    assert.deepEqual(reader.restore(finding.sha256), Buffer.from(values[index]));
  }
  mark("visible alert and recovery offer");
  const shown = await evaluate(({ id, note }) => {
    const plugin = app.plugins.plugins[id];
    const group = plugin.lossNotices.get(note);
    if (!group.notice.noticeEl.isConnected || group.notice !== window.firstLossNotice) {
      throw new Error("Expected one attached notice updated in place");
    }
    const text = group.notice.noticeEl.textContent;
    group.notice.noticeEl.querySelector("button").click();
    const modal = plugin.lossReview.contentEl;
    return { text, previews: [...modal.querySelectorAll("pre")].map(el => el.textContent),
      downloads: [...modal.querySelectorAll("button")].filter(button => /^(Download saved version|Télécharger la version sauvegardée)$/.test(button.textContent) && !button.disabled).length };
  }, { id, note });
  assert.match(shown.text, /Example\.md.*2 (save alerts|alertes de sauvegarde)/);
  assert.ok(shown.text.includes(await evaluate(({ date, id }) =>
    new Date(date).toLocaleString(app.plugins.plugins[id].french() ? "fr" : "en"), { date: saves[1].savedAt, id })));
  assert.match(shown.previews.join(" "), /first local addition.*second local addition/);
  assert.equal(shown.downloads, 2);
  assert.equal(await readFile(join(vault, note), "utf8"), external);
  await evaluate(({ id, note }) => {
    const plugin = app.plugins.plugins[id];
    plugin.lossReview.close();
    const notice = plugin.lossNotices.get(note).notice.noticeEl;
    notice.querySelector("strong").click();
    if (!notice.isConnected) throw new Error("Clicking alert text discarded an open alert");
  }, { id, note });

  mark("local creation, rename, reuse and plugin update");
  const local = await evaluate(async () => {
    const { vault, fileManager } = app;
    const first = await fileManager.createNewMarkdownFile(vault.getRoot());
    const untitled = first.path;
    const pluginId = "save-journal-fixture-writer";
    app.plugins.plugins[pluginId] = {};
    try {
      const edit = new Function("vault", "file", "text",
        "return vault.modify(file, text);\n//# sourceURL=plugin:" + pluginId);
      // The setup write stands for a local draft, with the same attribution
      // as the plugin update. An anonymous Vault call represents an external edit.
      await edit(vault, first, "First draft\n");
      await fileManager.renameFile(first, "A named idea.md");
      const replacement = await fileManager.createNewMarkdownFile(vault.getRoot());
      await edit(vault, first, "Edited by a plugin\n");
      return { untitled, reused: replacement.path, named: first.path };
    } finally { delete app.plugins.plugins[pluginId]; }
  });
  assert.equal(local.reused, local.untitled);
  const draft = (await receipt(evaluate, hash("First draft\n"), "modify", "external")).entry;
  assert.equal(draft.localWrite, true);
  const localWrite = (await receipt(evaluate, hash("Edited by a plugin\n"), "modify", "external")).entry;
  assert.equal(localWrite.localWrite, true);
  assert.deepEqual([...reader.disappearances()].map(finding => [finding.path, finding.seq]),
    sequences.map(seq => [note, seq]));

  mark("startup reconciliation before the next editor save");
  const watched = external + "Offline guard\n";
  await evaluate(text => journalFixture.type(window.fixtureView.editor, text), watched);
  await save(evaluate, watched);
  const third = (await receipt(evaluate, hash(watched), "modify", "editor-save")).entry;
  const mtime = Date.UTC(2025, 0, 10, 12);
  await evaluate(async ({ id, note, mtime }) => {
    const fs = window.require("node:fs/promises");
    const filename = app.vault.adapter.getFullPath(note);
    await fs.utimes(filename, new Date(mtime), new Date(mtime));
    const { ctimeMs } = await fs.stat(filename);
    const plugin = app.plugins.plugins[id];
    const checked = journalFixture.event(plugin.receipts, "disk-check");
    plugin.send({ type: "disk-check", asOfMs: ctimeMs + 2_000 });
    await checked;
  }, { id, note, mtime });
  await setEnabled(evaluate, false);
  const before = await stat(join(vault, note), { bigint: true });
  const outside = external + "Remote update\n";
  await evaluate(async ({ note, outside, mtime }) => {
    const sync = app.internalPlugins.plugins.sync.instance;
    sync.vault ??= app.vault;
    sync.localFiles ??= {};
    await sync.syncFileDown({ pull: async () => new TextEncoder().encode(outside).buffer },
      { path: note, uid: 1, folder: false, ctime: 0, mtime });
  }, { note, outside, mtime });
  const after = await stat(join(vault, note), { bigint: true });
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(after.mtimeMs, BigInt(mtime));
  assert.equal(after.ino, before.ino);
  assert.equal(after.birthtimeNs, before.birthtimeNs);
  assert.notEqual(after.ctimeNs, before.ctimeNs);
  assert.deepEqual(await readFile(join(vault, note)), Buffer.from(outside));
  await setEnabled(evaluate, true);
  const localAfterBoot = outside + "Another local edit\n";
  await evaluate(text => journalFixture.type(window.fixtureView.editor, text), localAfterBoot);
  await save(evaluate, localAfterBoot);
  const next = (await receipt(evaluate, hash(localAfterBoot), "modify", "editor-save")).entry;
  const startupReceipt = [...reader.entries({ path: note })].find(entry => entry.sha256 === hash(outside));
  assert.ok(startupReceipt && third.seq < startupReceipt.seq && startupReceipt.seq < next.seq);
  assert.equal(startupReceipt.origin, "external");
  assert.equal(startupReceipt.localWrite, undefined);

  mark("restored open alerts and explicit dismissal");
  const dismissed = await evaluate(async ({ id, note }) => {
    const plugin = app.plugins.plugins[id];
    function waitFor(test) {
      return new Promise(resolve => {
        if (test()) return resolve();
        const observer = new MutationObserver(() => {
          if (!test()) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
    }
    await waitFor(() => plugin.lossNotices.get(note)?.findings.size === 3);
    const notice = plugin.lossNotices.get(note).notice.noticeEl;
    if (!notice.isConnected) throw new Error("Open notice was not restored");
    app.commands.executeCommandById(id + ":open-disappearances");
    await waitFor(() => plugin.lossReview?.contentEl.querySelectorAll("h3").length === 3);
    const ignore = [...plugin.lossReview.contentEl.querySelectorAll("button")]
      .find(button => /^(Ignore alert|Ignorer l’alerte)$/.test(button.textContent));
    ignore.click();
    await waitFor(() => plugin.lossNotices.get(note)?.findings.size === 2);
    return notice.isConnected;
  }, { id, note });
  assert.equal(dismissed, true, "remaining alerts stay attached");
  const allEvidence = [...reader.disappearances()];
  assert.equal(allEvidence.length, 3, "the local rename and plugin update did not add alerts");
  assert.equal(allEvidence.filter(f => f.resolution === "ignored").length, 1);
  assert.ok(allEvidence.some(f => f.seq === third.seq && f.triggerSeq === startupReceipt.seq));
  mark("a console overwrite retains and reports the external preimage");
  const consoleNote = "Console overwrite.md";
  const consoleKnown = "Last journaled version\n";
  const consoleExternal = consoleKnown + "Unseen external line\n";
  await saveNote(evaluate, consoleNote, consoleKnown);
  await evaluate(async ({ id, path, known, outside }) => {
    const plugin = app.plugins.plugins[id];
    const { vault } = app;
    const submit = plugin.submit;
    plugin.submit = function (entry, bytes, ...rest) {
      // The filesystem event has not reached the journal. Keep the native
      // save and its preimage hooks on their real paths.
      if (entry.path === path && entry.origin === "external" && !entry.gapOnly && bytes?.result) {
        bytes.release();
        return;
      }
      return submit.call(this, entry, bytes, ...rest);
    };
    try {
      const file = vault.getFileByPath(path);
      window.require("node:fs").writeFileSync(vault.adapter.getFullPath(path), outside);
      await vault.modify(file, known);
    } finally { plugin.submit = submit; }
  }, { id, path: consoleNote, known: consoleKnown, outside: consoleExternal });
  const reportedPreimage = await evaluate(({ id, path, digest }) => journalFixture.until(() => {
    const group = app.plugins.plugins[id].lossNotices.get(path);
    const finding = group && [...group.findings.values()].find(item => item.sha256 === digest);
    return finding && { seq: finding.seq, triggerSeq: finding.triggerSeq, missing: Array.from(finding.details.missing) };
  }), { id, path: consoleNote, digest: hash(consoleExternal) });
  assert.ok(reportedPreimage.seq < reportedPreimage.triggerSeq);
  assert.deepEqual(reportedPreimage.missing, ["Unseen external line"]);
  assert.deepEqual(reader.restore(hash(consoleExternal)), Buffer.from(consoleExternal));

  mark("first editor, console and Sync writes establish the journal baseline");
  assert.ok(firstWriteNotes.every(path => [...reader.entries({ path })].length === 0));
  const [editorPath, consolePath, syncPath] = firstWriteNotes;
  const firstText = "Existing note\n";
  await saveNote(evaluate, editorPath, firstText);
  await evaluate(async ({ consolePath, syncPath, text }) => {
    await app.vault.modify(app.vault.getFileByPath(consolePath), text);
    const sync = app.internalPlugins.plugins.sync.instance;
    sync.vault ??= app.vault;
    sync.localFiles ??= {};
    await sync.syncFileDown({ pull: async () => new TextEncoder().encode(text).buffer },
      { path: syncPath, uid: 1, folder: false, ctime: 0, mtime: Date.now() });
  }, { consolePath, syncPath, text: firstText });
  for (const path of [consolePath, syncPath]) {
    await receipt(evaluate, hash(firstText), "modify", "external", false, path);
  }

  mark("a console overwrite reports external bytes already recorded by the observer");
  const observedPath = "Already observed.md";
  const baseline = "Baseline\n";
  const observedText = baseline + "Already observed external line\n";
  await saveNote(evaluate, observedPath, baseline);
  await writeFile(join(vault, observedPath), observedText);
  const { entry: seen } = await receipt(evaluate, hash(observedText), "modify", "external", false, observedPath);
  const noticed = await evaluate(async ({ id, path, seq, baseline }) => {
    const plugin = app.plugins.plugins[id];
    const alert = journalFixture.event(plugin.receipts, "disappearance-notified", detail => detail.sequences.includes(seq));
    await app.vault.modify(app.vault.getFileByPath(path), baseline);
    await alert;
    return true;
  }, { id, path: observedPath, seq: seen.seq, baseline });
  assert.equal(noticed, true);
  assert.deepEqual([...reader.disappearances({ path: observedPath })].map(f => [f.seq, f.details.missing]),
    [[seen.seq, ["Already observed external line"]]]);
  for (const path of firstWriteNotes) {
    const entries = [...reader.entries({ path })];
    assert.deepEqual(entries.map(entry => entry.sha256), [hash(beforeFirstWrite), hash(firstText)]);
    assert.equal(entries[0].contentSource, "observed-before-first-write");
    assert.deepEqual([...reader.disappearances({ path })], []);
  }

  mark("an editor only excuses a removal from the version it displayed");
  for (const mode of ["stale", "reloaded", "plugin"]) {
    const path = "Editor preimage - " + mode + ".md";
    const baseline = "Editor baseline " + mode + "\n";
    const outside = baseline + "External contribution\n";
    await saveNote(evaluate, path, baseline);
    if (mode !== "stale") {
      await evaluate(({ path, outside }) => app.vault.modify(app.vault.getFileByPath(path), outside), { path, outside });
      await receipt(evaluate, hash(outside), "modify", "external", false, path);
    }
    await evaluate(async ({ id, path, baseline, outside, mode }) => {
      const leaf = app.workspace.getLeaf(false);
      const view = leaf.view;
      const plugin = app.plugins.plugins[id];
      const submit = plugin.submit;
      if (mode === "stale") plugin.submit = function (entry, bytes, ...rest) {
        if (entry.path === path && entry.origin === "external" && !entry.gapOnly && bytes?.result) {
          bytes.release();
          return;
        }
        return submit.call(this, entry, bytes, ...rest);
      };
      if (mode === "stale") {
        window.require("node:fs").writeFileSync(app.vault.adapter.getFullPath(path), outside);
        if (view.editor.getValue() !== baseline) throw new Error("The stale fixture already displays the external line");
      } else {
        // A separate view loads the current disk text, independently of the
        // original view's watcher or refresh scheduling.
        const freshLeaf = app.workspace.getLeaf(true);
        await freshLeaf.openFile(app.vault.getFileByPath(path), { active: true });
        window.preimageView = freshLeaf.view;
        if (window.preimageView.editor.getValue() !== outside) throw new Error("The fresh view did not load the external line");
      }
      const saving = mode === "stale" ? view : window.preimageView;
      saving.requestSave = () => { saving.dirty = true; };
      if (mode === "plugin") {
        Function("editor", "text", "editor.setValue(text);\n//# sourceURL=plugin:fixture-editor-edit")(saving.editor, baseline);
      } else journalFixture.type(saving.editor, baseline + (mode === "stale" ? "Typed from the stale view\n" : ""));
      if (mode !== "reloaded") {
        window.preimageAlert = journalFixture.event(plugin.receipts, "disappearance-notified",
          () => plugin.lossNotices.has(path));
      }
      try { await saving.save(); }
      finally { plugin.submit = submit; }
    }, { id, path, baseline, outside, mode });
    const savedText = baseline + (mode === "stale" ? "Typed from the stale view\n" : "");
    // The setup save has the same bytes in two cases. Resolve the final save
    // from its durable sequence instead of accepting the earlier receipt.
    await evaluate(({ id, path, mode }) => {
      const plugin = app.plugins.plugins[id];
      const done = () => window.fixtureReceipts.filter(({ entry }) => entry.path === path && entry.origin === "editor-save").length >= 2;
      if (mode !== "reloaded") return window.preimageAlert;
      if (done()) return true;
      return journalFixture.event(plugin.receipts, "durable", done);
    }, { id, path, mode });
    assert.deepEqual(await readFile(join(vault, path)), Buffer.from(savedText));
    const found = [...reader.disappearances({ path })].filter(f => f.sha256 === hash(outside));
    assert.equal(found.length, mode === "reloaded" ? 0 : 1, mode);
  }
  // The later plugin alert also acknowledges completion of the earlier
  // reload comparison, including the case where it queued work.
  assert.deepEqual([...reader.disappearances({ path: "Editor preimage - reloaded.md" })], []);

  console.log("Disappearance smoke: grouped and persistent alerts, local provenance, startup gap, command and explicit dismissal");
}

async function saveNote(evaluate, path, text) {
  await evaluate(async ({ path, text }) => {
    const file = app.vault.getFileByPath(path) ?? await app.vault.create(path, "");
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(file, { active: true });
    leaf.view.requestSave = () => { leaf.view.dirty = true; };
    journalFixture.type(leaf.view.editor, text);
    await leaf.view.save();
  }, { path, text });
  return (await receipt(evaluate, hash(text), "modify", "editor-save", false, path)).entry;
}

async function remoteVaultWrites(session, reader) {
  const { evaluate, mark, vault } = session;
  const advance = ms => evaluate(ms => window.journalFixture.advance(ms), ms);
  const save = (path, text) => saveNote(evaluate, path, text);

  mark("Sync Vault API writes and remote deletion");
  for (const kind of ["binary", "merge", "delete"]) {
    mark("Sync Vault API " + kind);
    const file = "Sync-" + kind + ".md";
    const kept = await save(file, "Important " + kind + "\n");
    await evaluate(async ({ file, kind, id, seq }) => {
      const journal = app.plugins.plugins[id];
      window.syncAlert = new Promise(resolve => {
        journal.receipts.addEventListener("disappearance-notified", function done({ detail }) {
          if (!detail.sequences.includes(seq)) return;
          journal.receipts.removeEventListener("disappearance-notified", done);
          resolve();
        });
      });
      const note = app.vault.getFileByPath(file);
      if (kind === "binary") {
        await app.vault.modifyBinary(note, new TextEncoder().encode("Other binary\n").buffer, { mtime: Date.now() });
      } else if (kind === "merge") await app.vault.modify(note, "Other merge\n");
      else await app.vault.delete(note);
    }, { file, kind, id, seq: kept.seq });
    if (kind === "delete") {
      await receipt(evaluate, kept.sha256, "delete", "external");
      await advance(5_000);
    }
    await evaluate(() => window.syncAlert);
    const findings = [...reader.disappearances({ path: file })];
    const trigger = [...reader.entries({ path: file })].at(-1);
    assert.deepEqual(findings.map(f => [f.seq, f.triggerSeq]), [[kept.seq, trigger.seq]]);
    assert.equal(trigger.origin, "external");
    assert.equal(trigger.localWrite, undefined);
  }

  mark("attestation stops at a Vault event");
  const kept = await save("Listener.md", "Keep this line\n");
  await evaluate(async ({ id, seq }) => {
    const { vault, fileManager } = app;
    const journal = app.plugins.plugins[id];
    window.listenerAlert = new Promise(resolve => {
      journal.receipts.addEventListener("disappearance-notified", function done({ detail }) {
        if (!detail.sequences.includes(seq)) return;
        journal.receipts.removeEventListener("disappearance-notified", done);
        resolve();
      });
    });
    const target = vault.getFileByPath("Listener.md");
    const remoteApplied = new Promise((resolve, reject) => {
      const ref = vault.on("modify", file => {
        if (file !== target) return;
        vault.offref(ref);
        Promise.resolve().then(() => vault.adapter.write(file.path, "Remote listener content\n"))
          .then(resolve, reject);
      });
    });
    await fileManager.processFrontMatter(target, properties => { properties.revision = 42; });
    await remoteApplied;
  }, { id, seq: kept.seq });
  await evaluate(() => window.listenerAlert);
  const listenerEntries = [...reader.entries({ path: "Listener.md" })];
  assert.ok(listenerEntries.some(e => e.localWrite && e.seq > kept.seq), "frontmatter call was locally attributed");
  assert.equal(listenerEntries.at(-1).localWrite, undefined);

  mark("explicit folder rename for ten tracked Markdown notes");
  await evaluate(async () => { await app.vault.createFolder("Old folder"); });
  const names = Array.from({ length: 10 }, (_, i) => "/N" + i + ".md");
  for (const [i, name] of names.entries()) await save("Old folder" + name, "Original child " + i + "\n");
  await save("Folder-index.md", "Index\n[[Old folder/N0]]\n");
  await evaluate(async () => {
    app.vault.setConfig("alwaysUpdateLinks", true);
    await app.fileManager.renameFile(app.vault.getFolderByPath("Old folder"), "New folder");
  });
  const { updatedLinks, resolvedPath } = await evaluate(async () => {
    const index = app.vault.getFileByPath("Folder-index.md");
    const updatedLinks = await app.vault.read(index);
    const link = updatedLinks.match(/\[\[([^\]]+)\]\]/)?.[1];
    return { updatedLinks, resolvedPath: app.metadataCache.getFirstLinkpathDest(link, index.path)?.path };
  });
  assert.equal(resolvedPath, "New folder/N0.md");
  assert.ok(!updatedLinks.includes("Old folder/"));
  const links = (await receipt(evaluate, hash(updatedLinks), "modify", "external")).entry;
  assert.equal(links.localWrite, true);
  for (const [i, name] of names.entries()) {
    const moved = (await receipt(evaluate, hash("Original child " + i + "\n"), "rename", "editor-save")).entry;
    assert.equal(moved.fromPath, "Old folder" + name);
    assert.equal(moved.path, "New folder" + name);
  }
  assert.ok([...reader.disappearances()].every(f => !f.path.includes(" folder/") && f.path !== "Folder-index.md"));

  mark("an exact file move while the plugin is stopped");
  const original = await save("Before-offline.md", "Intact bytes after a move\n");
  await setEnabled(evaluate, false);
  await evaluate(({ source, destination }) => {
    window.fixtureMove = journalFixture.vaultPaths([destination], [source]);
  }, { source: original.path, destination: "After-offline.md" });
  await rename(join(vault, original.path), join(vault, "After-offline.md"));
  await evaluate(() => window.fixtureMove);
  await setEnabled(evaluate, true);
  await ready(evaluate);
  await advance(0);
  // N6: equal bytes at another path prove no move. The source is recorded as gone, the destination is no rename of it,
  // and nothing closes the source's loss alert on its own.
  const atSource = [...reader.entries({ path: original.path })].at(-1);
  assert.deepEqual([atSource?.event, atSource?.fromPath], ["delete", undefined]);
  assert.ok(![...reader.entries({ path: "After-offline.md" })].some(e => e.event === "rename" || e.fromPath === original.path),
    "no move is recorded from equal bytes");
  assert.ok([...reader.disappearances({ path: original.path })].every(f => !f.resolution), "no alert closed on equal content");
  await reviewSyncAndLocalGestures(session, reader, save);
  console.log("Sync boundary smoke: binary, merge, delete, listener, ten folder children and an offline move kept as a loss");
}

async function reviewSyncAndLocalGestures({ evaluate, send, vault, mark }, reader, saveNote) {
  const findings = path => [...reader.disappearances({ path })];
  const entries = path => [...reader.entries({ path })];
  const localReceipt = async (path, text, losses = []) => {
    const saved = (await receipt(evaluate, hash(text), "modify", "external")).entry;
    assert.equal(saved.path, path);
    assert.equal(saved.localWrite, true, path);
    assert.deepEqual(findings(path).map(({ seq, triggerSeq, details }) => [seq, triggerSeq, details.missing]),
      losses.map(([seq, missing]) => [seq, saved.seq, missing]));
  };
  const waitForAlert = seq => evaluate(async ({ id, seq }) => {
    const plugin = app.plugins.plugins[id];
    if ([...plugin.lossNotices.values()].some(notice =>
      [...notice.findings.values()].some(finding => finding.seq === seq))) return;
    await journalFixture.event(plugin.receipts, "disappearance-notified", detail => detail.sequences.includes(seq));
  }, { id, seq });
  const advance = ms => evaluate(ms => journalFixture.advance(ms), ms);
  async function rejectEarlyDeletion(saved, beforeQuiet, toDeadline) {
    await receipt(evaluate, saved.sha256, "delete", "external");
    await advance(beforeQuiet);
    assert.deepEqual(findings(saved.path), [], "deletion is still held before the deadline");
    await advance(toDeadline);
    await waitForAlert(saved.seq);
  }

  mark("local property rename, side panel, extraction and File Recovery");
  await saveNote("Property rename.md", "---\nreview_status: active\n---\nProperty text\n");
  const renamedProperty = await evaluate(async () => {
    const file = app.vault.getFileByPath("Property rename.md");
    await new Promise(resolve => app.metadataCache.onCleanCache(resolve));
    await app.fileManager.renameProperty("review_status", "review_state");
    return app.vault.read(file);
  });
  assert.match(renamedProperty, /review_state: active/);
  await localReceipt("Property rename.md", renamedProperty);

  const panel = "Side properties.md";
  await saveNote(panel, "---\nreview_state: bold\n---\nSide panel text\n");
  const sidebar = await evaluate(async ({ id, name }) => {
    const core = app.internalPlugins.plugins.properties;
    if (!core.enabled) await core.enable(true);
    const file = app.vault.getFileByPath(name);
    const leaf = app.workspace.getRightLeaf(false);
    await leaf.setViewState({ type: "file-properties", state: { file: name } });
    await leaf.view.onLoadFile(file);
    const written = journalFixture.event(app.plugins.plugins[id].receipts, "durable",
      ({ entry }) => entry.path === name && entry.event === "modify");
    leaf.view.saveFrontmatter({ review_state: "brief" });
    await written;
    return app.vault.read(file);
  }, { id, name: panel });
  assert.match(sidebar, /review_state: brief/);
  await localReceipt(panel, sidebar);

  const block = "Block target.md";
  await saveNote(block, "Unique paragraph targeted by a block link\n");
  await saveNote("Block link.md", "Link source\n");
  const linked = await evaluate(async ({ id, target }) => {
    const source = app.vault.getFileByPath("Block link.md");
    const file = app.vault.getFileByPath(target);
    await new Promise(resolve => app.metadataCache.onCleanCache(resolve));
    const editor = app.workspace.activeLeaf.view.editor;
    const query = "Block target#^Unique paragraph";
    journalFixture.type(editor, "[[" + query);
    const suggest = app.workspace.editorSuggest.suggests.find(item => item.suggestManager);
    const start = { line: 0, ch: 2 };
    const end = { line: 0, ch: query.length + 2 };
    suggest.context = { editor, start, end, file: source, query };
    const results = await suggest.getSuggestions(suggest.context);
    const result = results?.find(item => item.type === "block" && item.file === file);
    if (!result) throw new Error("Block link suggestion unavailable");
    const written = journalFixture.event(app.plugins.plugins[id].receipts, "durable",
      ({ entry }) => entry.path === target && entry.event === "modify");
    suggest.selectSuggestion(result, new KeyboardEvent("keydown", { key: "Enter" }));
    await written;
    return app.vault.read(file);
  }, { id, target: block });
  assert.match(linked, /Unique paragraph targeted by a block link \^[\w-]+/);
  await localReceipt(block, linked);

  const extraction = "Extract.md";
  await saveNote(extraction, "Original\n## Section\nMove this paragraph\n");
  const extracted = await evaluate(async name => {
    const core = app.internalPlugins.plugins["note-composer"];
    if (!core.enabled) await core.enable(true);
    const file = app.vault.getFileByPath(name);
    const dest = await app.vault.create("Extracted section.md", "");
    const before = await app.vault.read(file);
    await core.instance.extractSection(file, dest, before.indexOf("## Section"), before.length, "append");
    return { source: await app.vault.read(file), destination: await app.vault.read(dest) };
  }, extraction);
  assert.doesNotMatch(extracted.source, /Move this paragraph/);
  assert.match(extracted.destination, /Move this paragraph/);
  await localReceipt(extraction, extracted.source);

  const recovery = "File Recovery.md";
  await saveNote(recovery, "Text from this session\nDo not alert on an explicit restore\n");
  const prior = "Earlier version in File Recovery\n";
  const restoreButton = await evaluate(async ({ recovery, prior }) => {
    const core = app.internalPlugins.plugins["file-recovery"];
    if (!core.instance.db) {
      // Core's enable wrapper can return before its asynchronous IndexedDB open.
      const instance = core.instance;
      const onEnable = instance.onEnable;
      let done;
      const opened = new Promise(resolve => { done = resolve; });
      instance.onEnable = function (...args) {
        const result = onEnable.apply(this, args);
        done(result);
        return result;
      };
      try {
        if (core.enabled) await core.disable();
        await core.enable(true);
        await opened;
      } finally { instance.onEnable = onEnable; }
    }
    if (!core.instance.db) throw new Error("File Recovery DB unavailable");
    await core.instance.forceAdd(recovery, prior);
    core.instance.openModal(recovery);
    const version = await journalFixture.until(() =>
      document.querySelector(".modal:has(.file-recovery-text) .file-recovery-list-item-header"));
    version.click();
    const buttons = version.closest(".modal").querySelectorAll(".modal-setting-titlebar-actions button");
    if (buttons.length !== 2) throw new Error("Unexpected File Recovery buttons");
    // A persistent alert notice can cover the button in this small window: the click must reach the button.
    for (const notice of document.querySelectorAll(".notice-container, .notice")) notice.style.pointerEvents = "none";
    const box = buttons[1].getBoundingClientRect();
    const point = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    if (!buttons[1].contains(document.elementFromPoint(point.x, point.y))) throw new Error("Restore button is covered");
    return point;
  }, { recovery, prior });
  // Only a person's click is a restore: element.click() is untrusted, CDP mouse input is trusted.
  for (const type of ["mousePressed", "mouseReleased"]) {
    // A frozen renderer never answers: fail on it by name rather than at the session's time limit.
    let timer;
    const frozen = new Promise((_, reject) => {
      timer = setTimeout(reject, 15_000, new Error("Obsidian froze on a person's click (" + type + ")"));
    });
    try {
      await Promise.race([send("Input.dispatchMouseEvent", { type, ...restoreButton, button: "left", clickCount: 1 }), frozen]);
    } finally { clearTimeout(timer); }
  }
  await evaluate(() => {
    for (const notice of document.querySelectorAll(".notice-container, .notice")) notice.style.pointerEvents = "";
  });
  await localReceipt(recovery, prior);

  const syncDown = async (path, text) => evaluate(async ({ path, text }) => {
    const sync = app.internalPlugins.plugins.sync.instance;
    sync.vault ??= app.vault;
    sync.localFiles ??= {};
    const server = { pull: async () => new TextEncoder().encode(text).buffer };
    await sync.syncFileDown(server, { path, uid: 1, folder: text === undefined, ctime: 0, mtime: Date.now() });
  }, { path, text });
  mark("saved editor order survives an unrelated Sync edit and alerts on reversal");
  const intactPath = "Order intact.md";
  const lostPath = "Order lost.md";
  const oldOrder = "Step A\nStep B\n";
  const savedOrder = "Step B\nStep A\n";
  await saveNote(intactPath, oldOrder);
  await saveNote(intactPath, savedOrder);
  await saveNote(lostPath, oldOrder);
  const savedOrderEntry = await saveNote(lostPath, savedOrder);
  const intact = savedOrder + "Unrelated remote addition\n";
  await syncDown(intactPath, intact);
  await receipt(evaluate, hash(intact), "modify", "external");
  await syncDown(lostPath, oldOrder + "Unrelated remote addition\n");
  await waitForAlert(savedOrderEntry.seq);
  assert.deepEqual(findings(intactPath), []);
  const [lostOrder] = findings(lostPath);
  assert.deepEqual(lostOrder.details.reordered, ["Step B", "Step A"]);
  assert.deepEqual(reader.restore(lostOrder.sha256), Buffer.from(savedOrder));
  const detail = await evaluate(({ id, path }) =>
    app.plugins.plugins[id].lossNotices.get(path)?.notice.noticeEl.textContent, { id, path: lostPath });
  assert.match(detail, /(?:Saved order lost|Ordre sauvegardé perdu).*Step B.*Step A/);

  const ambiguousPath = "Order ambiguous.md";
  await saveNote(ambiguousPath, oldOrder);
  const ambiguousSave = await saveNote(ambiguousPath, savedOrder);
  await syncDown(ambiguousPath, oldOrder + "Step A\nUnrelated remote addition\n");
  await waitForAlert(ambiguousSave.seq);
  const warning = await evaluate(({ id, path }) =>
    app.plugins.plugins[id].lossNotices.get(path)?.notice.noticeEl.textContent, { id, path: ambiguousPath });
  assert.match(warning, /(?:Saved order uncertain|Ordre sauvegardé incertain).*Step B.*Step A/);

  mark("CodeMirror only excuses an annotated human edit on the displayed order");
  const cmSaves = new Map();
  for (const route of ["Mike", "replaceRange", "dispatch"]) {
    const path = "Order editor " + route + ".md";
    await saveNote(path, oldOrder);
    cmSaves.set(route, await saveNote(path, savedOrder));
    const edited = await evaluate(async ({ route, oldOrder, path, id }) => {
      const view = app.workspace.activeLeaf.view;
      if (view.file.path !== path || view.editor.getValue() === oldOrder) throw new Error("Wrong editor fixture base");
      const received = journalFixture.event(app.plugins.plugins[id].receipts, "durable", ({ entry }) =>
        entry.path === path && entry.origin === "editor-save");
      if (route === "Mike") journalFixture.type(view.editor, oldOrder);
      else Function("editor", "text", (route === "replaceRange"
        ? "return editor.replaceRange(text, { line: 0, ch: 0 }, { line: editor.lastLine(), ch: 0 });"
        : "return editor.cm.dispatch({ changes: { from: 0, to: editor.cm.state.doc.length, insert: text } });") +
        "\n//# sourceURL=plugin:fixture-order-edit")(view.editor, oldOrder);
      await view.save();
      return (await received).entry;
    }, { route, oldOrder, path, id });
    const prior = cmSaves.get(route);
    if (route !== "Mike") {
      await waitForAlert(prior.seq);
      assert.deepEqual(findings(path).map(f => [f.seq, f.triggerSeq, f.details.reordered]),
        [[prior.seq, edited.seq, ["Step B", "Step A"]]]);
      assert.deepEqual(reader.restore(prior.sha256), Buffer.from(savedOrder));
    }
  }
  assert.deepEqual(findings(cmSaves.get("Mike").path), []);

  mark("actual syncFileDown moves and an ambiguous destination: equal content never closes a loss");
  const remove = path => evaluate(path => app.vault.delete(app.vault.getFileByPath(path)), path);
  // N6: a move by a sync client arrives as a deletion and a creation. The deletion is released as a loss; its open alert
  // shows the equal bytes at the destination, unproven (identicalContentProven: false), and only a person closes it.
  const keptOpen = async (saved, destination) => {
    await remove(saved.path);
    await rejectEarlyDeletion(saved, 4_500, 500);
    assert.ok(!entries(destination).some(entry => entry.event === "rename"), "no move is recorded from equal bytes");
    const loss = openLoss(saved.seq);
    assert.deepEqual([loss?.identicalContentAt, loss?.identicalContentProven], [[destination], false]);
    assert.deepEqual(findings(saved.path).map(f => [f.seq, f.resolution]), [[saved.seq, undefined]]);
  };
  const phoneText = "Unchanged in a remote rename\n";
  const phone = await saveNote("Phone old.md", phoneText);
  await syncDown("Phone new.md", phoneText);
  await keptOpen(phone, "Phone new.md");
  await syncDown("Phone source");
  await syncDown("Phone destination");
  const children = Array.from({ length: 10 }, (_, i) => ({
    path: `Phone source/Child ${i}.md`, destination: `Phone destination/Child ${i}.md`, text: `Unchanged child ${i}\n`,
  }));
  for (const child of children) child.saved = await saveNote(child.path, child.text);
  for (const child of children) await syncDown(child.destination, child.text);
  for (const child of children) await keptOpen(child.saved, child.destination);
  const busy = state => evaluate(state => { app.internalPlugins.plugins.sync.instance.syncing = state; }, state);
  mark("built-in Sync request loop with gaps between the phone's pushes");
  for (const count of [1, 3, 10, 20]) {
    mark("built-in Sync request loop, " + count + " moves");
    const phoneChildren = Array.from({ length: count }, (_, i) => ({
      path: `Phone source/Deleted first ${count}-${i}.md`,
      destination: `Phone destination/Deleted first ${count}-${i}.md`,
      text: `Moved with the order used by Sync ${count}-${i}\n`,
    }));
    for (const child of phoneChildren) child.seq = (await saveNote(child.path, child.text)).seq;
    const idleGaps = await evaluate(async ({ children, id }) => {
      const core = app.internalPlugins.plugins.sync;
      const sync = core.instance;
      const plugin = app.plugins.plugins[id];
      const overrides = [];
      function replace(target, key, value) {
        const descriptor = Object.getOwnPropertyDescriptor(target, key);
        Object.defineProperty(target, key, { configurable: true, writable: true, value });
        overrides.unshift(() => descriptor ? Object.defineProperty(target, key, descriptor) : delete target[key]);
      }
      const queue = [];
      const errors = [];
      const versions = new Map(children.map(child => [child.destination, child.text]));
      let gaps = 0;
      try {
        // Keep Obsidian's onPushedFile and requestSync. Substitute only the
        // authenticated server step, one queued item at a time.
        replace(core, "enabled", true);
        for (const [key, value] of Object.entries({
          pause: false, initial: false, vaultId: "test-vault", server: null,
          newServerFiles: queue, version: 0,
        })) replace(sync, key, value);
        replace(sync, "_sync", async () => {
          const item = queue.shift();
          if (!item) return false;
          if (item.deleted) {
            const stop = new Error("synthetic deletion");
            try {
              await sync.syncFileDown({ pull: async () => {
                await app.vault.delete(app.vault.getFileByPath(item.path));
                throw stop;
              } }, { ...item, path: "__no_fixture_note__.md" });
            } catch (error) {
              if (error !== stop) errors.push(error.message);
            }
          } else {
            await sync.syncFileDown({
              pull: async () => new TextEncoder().encode(versions.get(item.path)).buffer,
            }, item);
          }
          return true;
        });
        let uid = 0;
        const deliver = async (path, deleted) => {
          const idle = new Promise(resolve => {
            const ref = sync.on("status-change", () => {
              if (sync.syncing || queue.length) return;
              sync.offref(ref);
              resolve();
            });
          });
          const captured = journalFixture.event(plugin.receipts, "durable",
            ({ entry }) => entry.path === path && entry.event === (deleted ? "delete" : "create"));
          sync.onPushedFile({ path, uid: ++uid, deleted, folder: false, ctime: 0, mtime: Date.now() });
          await Promise.all([idle, captured]);
          gaps++;
        };
        for (const child of children) {
          await deliver(child.path, true);
          await journalFixture.advance(500);
        }
        if (children.length === 1) await journalFixture.advance(3_600);
        for (const child of children) {
          await journalFixture.advance(700);
          await deliver(child.destination, false);
        }
        if (errors.length || sync.error) throw new Error(errors.join("; ") || "Sync fixture failed");
        // N6: each deletion is released as a loss once Sync is quiet; no relocation is ever recorded.
        const shown = seq => [...plugin.lossNotices.values()].some(notice =>
          [...notice.findings.values()].some(finding => finding.seq === seq));
        const losses = children.map(child => shown(child.seq) ? undefined
          : journalFixture.event(plugin.receipts, "disappearance-notified", detail => detail.sequences.includes(child.seq)));
        // Sample at the last idle signal, then drive the renderer's real
        // quiet-state request at exact times regardless of worker poll phase.
        if (plugin.syncQuietCutoff() !== null) throw new Error("Sync was quiet immediately after the final push");
        await journalFixture.advance(4_999);
        if (plugin.syncQuietCutoff() !== null) throw new Error("Sync was quiet before five seconds");
        await journalFixture.advance(1);
        const cutoffMs = plugin.syncQuietCutoff();
        if (cutoffMs === null) throw new Error("Sync was not quiet after five seconds");
        // Every push is already captured. Drive the worker with that sampled
        // cutoff rather than racing an unrelated render-side capture fence.
        plugin.send({ type: "sync-quiet", cutoffMs });
        await Promise.all(losses);
        return gaps;
      } finally { for (const restore of overrides) restore(); }
    }, { children: phoneChildren, id });
    assert.ok(idleGaps >= count, "Sync must return to idle between pushes");
    for (const child of phoneChildren) {
      assert.ok(!entries(child.destination).some(entry => entry.event === "rename"), "no move is recorded from equal bytes");
      const loss = openLoss(child.seq);
      assert.deepEqual([loss?.identicalContentAt, loss?.identicalContentProven], [[child.destination], false]);
      assert.deepEqual(findings(child.path).map(f => [f.seq, f.resolution]), [[child.seq, undefined]]);
    }
  }
  const ambiguous = await saveNote("Ambiguous source.md", "Same text in two destinations\n");
  await syncDown("Ambiguous first.md", "Same text in two destinations\n");
  await syncDown("Ambiguous second.md", "Same text in two destinations\n");
  await remove(ambiguous.path);
  await rejectEarlyDeletion(ambiguous, 4_500, 500);
  assert.equal(entries(ambiguous.path).at(-1).event, "delete");

  const untracked = await saveNote("Source with an untracked copy.md", "Same bytes in an untracked copy\n");
  assert.deepEqual(entries("Untracked copy.md"), []);
  await syncDown("Recent identical destination.md", "Same bytes in an untracked copy\n");
  await remove(untracked.path);
  await rejectEarlyDeletion(untracked, 4_500, 500);
  assert.equal(entries(untracked.path).at(-1).event, "delete");

  mark("a late exact creation closes nothing: the notified deletion stays open, its evidence kept");
  const lateText = "Recovered by a late Sync creation\n";
  const late = await saveNote("Delayed source.md", lateText);
  const lateDestination = "Delayed destination.md";
  await remove(late.path);
  await rejectEarlyDeletion(late, 4_500, 500);
  await advance(119_999);
  const originalLanguage = await evaluate(() => {
    const language = localStorage.getItem("language");
    localStorage.setItem("language", "fr");
    return language;
  });
  const stagedCopy = join(vault, "..", "complete-copy.md");
  await writeFile(stagedCopy, lateText);
  await rename(stagedCopy, join(vault, lateDestination));
  await receipt(evaluate, hash(lateText), "create", "external", false, lateDestination);
  // N6: the alert stays open and its review shows the equal content, unproven, in both languages.
  const feedback = await evaluate(async ({ id, path, destination, originalLanguage }) => {
    const plugin = app.plugins.plugins[id];
    async function readReview(language, expected) {
      localStorage.setItem("language", language);
      app.commands.executeCommandById(id + ":open-disappearances");
      const text = await journalFixture.until(() => {
        const modal = plugin.lossReview?.contentEl;
        return modal?.textContent.includes(expected) ? modal.textContent : undefined;
      });
      plugin.lossReview.close();
      return text;
    }
    try {
      return { stillOpen: plugin.lossNotices.has(path),
        closedNotice: [...document.querySelectorAll(".notice")].some(element => /^(Alerte close|Alert closed)/.test(element.textContent)),
        fr: await readReview("fr", "Contenu identique retrouvé à " + destination + " — non prouvé : l’alerte reste ouverte."),
        en: await readReview("en", "Identical content found at " + destination + " — not proven: the alert stays open.") };
    } finally {
      if (originalLanguage === null) localStorage.removeItem("language");
      else localStorage.setItem("language", originalLanguage);
    }
  }, { id, path: late.path, destination: lateDestination, originalLanguage });
  assert.equal(feedback.stillOpen, true, "only a person closes the alert");
  assert.equal(feedback.closedNotice, false, "no notice announces a closure");
  assert.ok(feedback.fr && feedback.en);
  const [lateEvidence] = findings(late.path);
  assert.equal(lateEvidence.resolution, undefined);
  assert.ok(lateEvidence.notifiedAt);
  const lateLoss = openLoss(late.seq);
  assert.deepEqual([lateLoss?.identicalContentAt, lateLoss?.identicalContentProven], [[lateDestination], false]);
  assert.ok(!entries(lateDestination).some(entry => entry.event === "rename"), "no move is recorded from equal bytes");

  mark("deadline while Sync is busy, and a copy completed after its creation");
  const streamedText = "Recovered by a later copy write\n";
  const streamed = await saveNote("Streamed source.md", streamedText);
  const streamedDestination = "Streamed destination.md";
  await busy(true);
  try {
    await remove(streamed.path);
    await rejectEarlyDeletion(streamed, 119_999, 1);
  } finally { await busy(false); }
  await writeFile(join(vault, streamedDestination), "");
  await receipt(evaluate, hash(""), "create", "external", false, streamedDestination);
  await writeFile(join(vault, streamedDestination), streamedText);
  await receipt(evaluate, hash(streamedText), "modify", "external", false, streamedDestination);
  assert.deepEqual(findings(streamed.path).map(f => [f.seq, f.resolution]), [[streamed.seq, undefined]]);
  assert.equal(entries(streamedDestination).at(-1).event, "modify");

  mark("a pending Sync deletion stays a deletion when the same bytes are created while stopped");
  const stoppedText = "Unchanged through a restart during Sync\n";
  const stopped = await saveNote("Before stopping.md", stoppedText);
  const stoppedDestination = "Created while stopped.md";
  await busy(true);
  try {
    await remove(stopped.path);
    await receipt(evaluate, stopped.sha256, "delete", "external");
    await setEnabled(evaluate, false);
    await evaluate(destination => { window.fixtureCreation = journalFixture.vaultPaths([destination]); }, stoppedDestination);
    await writeFile(join(vault, stoppedDestination), stoppedText);
    await evaluate(() => window.fixtureCreation);
  } finally { await busy(false); }
  await setEnabled(evaluate, true);
  await ready(evaluate);
  await advance(0);
  // N6: the creation made while stopped is no rename of the deleted note, and nothing closes its loss on its own.
  assert.ok(!entries(stoppedDestination).some(entry => entry.event === "rename" || entry.fromPath === stopped.path),
    "no move is recorded from equal bytes");
  assert.equal(entries(stopped.path).at(-1).event, "delete");
  assert.ok(findings(stopped.path).every(f => !f.resolution), "no alert closed on equal content");

  mark("actual syncFileDown through an asynchronous community wrapper");
  const fixture = join(vault, ".obsidian", "plugins", "save-journal-test-wrapper");
  await mkdir(fixture);
  await writeFile(join(fixture, "manifest.json"), JSON.stringify({
    id: "save-journal-test-wrapper", name: "Save Journal Test Wrapper", version: "1.0.0",
    minAppVersion: "1.15.1", description: "Synthetic journal test fixture", author: "Test",
  }));
  await writeFile(join(fixture, "main.js"), `
    module.exports = class extends require("obsidian").Plugin {
      onload() {
        const vault = this.app.vault;
        const modifyBinary = vault.modifyBinary;
        const modify = vault.modify;
        const channel = new MessageChannel();
        let next;
        channel.port1.onmessage = () => next();
        this.register(() => { channel.port1.close(); channel.port2.close(); });
        // Zero-delay timers exercise the real renderer callback boundary.
        // Each write is awaited through its promise or its notified receipt.
        vault.modifyBinary = async function (...args) {
          if (args[0]?.path === "Message channel.md") {
            return new Promise((resolve, reject) => {
              next = () => modifyBinary.apply(vault, args).then(resolve, reject);
              channel.port2.postMessage(null);
            });
          }
          if (args[0]?.path === "Interval sync.md") {
            return new Promise((resolve, reject) => {
              const timer = setInterval(() => {
                clearInterval(timer);
                modifyBinary.apply(vault, args).then(resolve, reject);
              }, 0);
            });
          }
          if (args[0]?.path === "Detached sync.md") {
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            const written = new Promise((resolve, reject) => {
              setTimeout(() => gate.then(() => modifyBinary.apply(vault, args)).then(resolve, reject), 0);
            });
            window.fixtureDetachedWrite = () => { release(); return written; };
            return;
          }
          await Promise.resolve();
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              window.fixtureWrapperStack = new Error().stack;
              modifyBinary.apply(vault, args).then(resolve, reject);
            }, 0);
          });
        };
        vault.modify = function (...args) {
          if (args[0]?.path !== "Timer editor.md") return modify.apply(vault, args);
          return new Promise((resolve, reject) => {
            setTimeout(() => modify.apply(vault, args).then(resolve, reject), 0);
          });
        };
        this.register(() => { vault.modifyBinary = modifyBinary; vault.modify = modify; });
        window.fixtureScript = (file, text) => new Function("vault", "file", "text",
          "return vault.modify(file, text)")(vault, file, text);
      }
    };
  `);
  await evaluate(async () => {
    await app.plugins.loadManifests();
    await app.plugins.enablePlugin("save-journal-test-wrapper");
  });
  const hookStatus = await evaluate(id => {
    const plugin = app.plugins.plugins[id];
    const notice = plugin.hookNotice;
    const reported = plugin.checkCaptureHooks();
    const top = app.vault.modify;
    plugin.checkCaptureHooks();
    return !reported && plugin.hookNotice === notice && app.vault.modify === top && plugin.nativeCapture.healthy();
  }, id);
  assert.equal(hookStatus, true, "a wrapper over intact hooks raises no notice and nothing stacks");
  const scriptSave = await saveNote("Script.md", "An unchecked task\n- [ ] Task\n");
  await evaluate(() => window.fixtureScript(app.vault.getFileByPath("Script.md"), "A checked task\n- [x] Task\n"));
  await waitForAlert(scriptSave.seq);
  await localReceipt("Script.md", "A checked task\n- [x] Task\n",
    [[scriptSave.seq, ["An unchecked task", "- [ ] Task"]]]);
  const wrapped = await saveNote("Wrapped sync.md", "Local line removed by Sync\n");
  await syncDown(wrapped.path, "Remote version through a wrapper\n");
  await waitForAlert(wrapped.seq);
  assert.doesNotMatch(await evaluate(() => window.fixtureWrapperStack), /syncFileDown/);
  assert.equal(entries(wrapped.path).at(-1).localWrite, undefined);
  for (const path of ["Timer editor.md", "Detached sync.md", "Message channel.md", "Interval sync.md"]) {
    mark("asynchronous community wrapper, " + path);
    const saved = await saveNote(path, "An editor save passing through a wrapper " + path + "\n");
    await syncDown(path, "Line removed through Sync " + path + "\n");
    if (path === "Detached sync.md") {
      await evaluate(() => window.fixtureDetachedWrite());
    }
    await waitForAlert(saved.seq);
    assert.equal(entries(path).at(-1).localWrite, undefined);
  }

  const overlap = "Same path during Sync.md";
  const overlapSave = await saveNote(overlap, "A kept line\nLocal draft to remove\n");
  await evaluate(async path => {
    const sync = app.internalPlugins.plugins.sync.instance;
    let started;
    let resume;
    const entered = new Promise(resolve => { started = resolve; });
    const paused = new Promise(resolve => { resume = resolve; });
    const fetching = sync.syncFileDown({ pull: async () => {
      started();
      await paused;
      return new TextEncoder().encode("A kept line\nFrom Sync afterwards\n").buffer;
    } }, { path, uid: 1, folder: false, ctime: 0, mtime: Date.now() });
    await entered;
    try { await window.fixtureScript(app.vault.getFileByPath(path), "A kept line\n"); }
    finally { resume(); }
    await fetching.catch(error => {
      if (!/Download cancelled because file was changed locally/.test(error.message)) throw error;
    });
  }, overlap);
  await waitForAlert(overlapSave.seq);
  await localReceipt(overlap, "A kept line\n", [[overlapSave.seq, ["Local draft to remove"]]]);
  await evaluate(() => app.plugins.disablePlugin("save-journal-test-wrapper"));
  console.log("Real syncFileDown: delayed moves up to twenty notes, ambiguous copies, timers and MessageChannel");
}

async function verifyDiskCheck({ evaluate, mark, vault }, reader) {
  const save = (path, text) => saveNote(evaluate, path, text);
  mark("disk check after a missed observer event");
  const saved = await save("Missed event.md", "A recognized save outside the observer\n");
  const diskCheck = (asOfMs, seq) => evaluate(async ({ id, asOfMs, seq }) => {
    const plugin = app.plugins.plugins[id];
    const alert = seq && new Promise(resolve => {
      plugin.receipts.addEventListener("disappearance-notified", function notified(event) {
        if (!event.detail.sequences.includes(seq)) return;
        plugin.receipts.removeEventListener("disappearance-notified", notified);
        resolve();
      });
    });
    const checked = new Promise(resolve => {
      plugin.receipts.addEventListener("disk-check", event => resolve(event.detail), { once: true });
    });
    plugin.send({ type: "disk-check", asOfMs });
    const [result] = await Promise.all([checked, alert]);
    return result;
  }, { id, asOfMs, seq });
  const oldEnough = async name => (await stat(join(vault, name))).ctimeMs + 60_000;
  const baselineTime = await oldEnough(saved.path);
  await diskCheck(baselineTime);
  assert.equal((await diskCheck(baselineTime)).read, 0, "an unchanged pass reads no Markdown bytes");

  const pending = await save("Pending write.md", "Kept line\nIntentional local removal\n");
  const localVersion = "Kept line\n";
  await evaluate(async ({ id, localVersion }) => {
    const plugin = app.plugins.plugins[id];
    const flush = plugin.flush;
    plugin.flush = () => {};
    window.fixtureResumeCapture = () => { plugin.flush = flush; plugin.flush(); };
    const view = app.workspace.activeLeaf.view;
    journalFixture.type(view.editor, localVersion);
    await view.save();
    await plugin.serial;
    if (!plugin.pending.size) throw new Error("The save did not reach the pending queue");
  }, { id, localVersion });
  try {
    await diskCheck(await oldEnough(pending.path));
    assert.equal([...reader.entries({ path: pending.path })].at(-1).seq, pending.seq);
    assert.deepEqual([...reader.disappearances({ path: pending.path })], []);
  } finally { await evaluate(() => window.fixtureResumeCapture()); }
  assert.equal((await receipt(evaluate, hash(localVersion), "modify", "editor-save")).entry.path, pending.path);
  // Finish the deferred metadata check before isolating the external edit.
  await diskCheck(await oldEnough(pending.path));
  await evaluate(name => {
    const vault = app.vault;
    const original = vault.trigger;
    window.fixtureMissedEvent = new Promise(resolve => {
      vault.trigger = function (event, file, ...args) {
        if (event === "modify" && file?.path === name) {
          vault.trigger = original;
          resolve();
          return;
        }
        return original.call(this, event, file, ...args);
      };
    });
  }, saved.path);
  await writeFile(join(vault, saved.path), "Unobserved external version\n");
  await evaluate(() => window.fixtureMissedEvent);
  assert.equal([...reader.entries({ path: saved.path })].at(-1).seq, saved.seq);
  await diskCheck((await stat(join(vault, saved.path))).ctimeMs);
  assert.equal([...reader.entries({ path: saved.path })].at(-1).seq, saved.seq, "a recent edit waits");
  assert.equal((await diskCheck(await oldEnough(saved.path), saved.seq)).read, 1, "read only the changed note");
  assert.ok([...reader.disappearances({ path: saved.path })].some(f => f.seq === saved.seq));
  await evaluate(async id => {
    const plugin = app.plugins.plugins[id];
    const repaired = new Promise(resolve => {
      plugin.receipts.addEventListener("capture-hooks-repaired", resolve, { once: true });
    });
    const checked = new Promise(resolve => {
      plugin.receipts.addEventListener("disk-check", resolve, { once: true });
    });
    app.vault.modify = Object.getPrototypeOf(app.vault).modify;
    if (!plugin.checkCaptureHooks()) throw new Error("Hook check did not repair the missing Vault hook");
    await Promise.all([repaired, checked]);
    if (!plugin.nativeCapture.healthy() || !plugin.hookNotice?.noticeEl.isConnected) {
      throw new Error("Hook repair did not restore the Vault hook and surface the incident");
    }
  }, id);
  mark("retention keeps a protected save through a silent forward clock correction");
  const warning = await evaluate(async id => {
    const plugin = app.plugins.plugins[id];
    const prune = async () => {
      const completed = journalFixture.event(plugin.receipts, "retention-status", detail => detail.purged !== undefined);
      plugin.send({ type: "prune" });
      return completed;
    };
    await journalFixture.advance(45 * 86_400_000);
    const forward = await prune();
    if (forward.reason || plugin.retentionNotice) throw new Error("A forward correction raised a notice");
    return plugin.retentionNotice?.noticeEl.isConnected ?? false;
  }, id);
  assert.equal(warning, false);
  assert.deepEqual(reader.restore(saved.sha256), Buffer.from("A recognized save outside the observer\n"));
}

// Surface of the 05/12 (D2): a publication to verify is shown by the existing alert surfaces of the
// real Desktop app, apart from the losses, received once, downloaded with its exact bytes, handled
// into history, and still shown after an abandonment and a restart. A second connection to the
// journal plays the server (it prepares and abandons plans); the plugin only reads and handles them.
const publicationOnly = process.env.SAVE_JOURNAL_PUBLICATION_ONLY === "1";
const publicationPlans = {
  a: { planId: "plan-desktop-a", path: "Publication A.md", agent: "Octets de l'agent, plan A\n", other: "Autre version A, arrivée la première\n" },
  b: { planId: "plan-desktop-b", path: "Publication B.md", agent: "Octets de l'agent, plan B\n", other: "Autre version B, arrivée la première\n" },
};
const publicationDom = {};

function serverJournal(vault, local) {
  return storeModule.openJournal({ root: join(local, id), vault });
}

// Polls the renderer: returns the first truthy value of read(), or fails with what was on screen.
async function rendererWait(evaluate, read, arg, label) {
  const value = await evaluate(async ({ source, arg }) => {
    const read = new Function("arg", "return (" + source + ")(arg);");
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline) {
      const found = await read(arg);
      if (found) return { found };
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { timeout: [...document.querySelectorAll(".notice, .modal")].map(el => el.textContent) };
  }, { source: read.toString(), arg });
  if (value.timeout) throw new Error(label + ". On screen: " + JSON.stringify(value.timeout));
  return value.found;
}

const noticeText = ({ path }) => [...document.querySelectorAll(".notice")]
  .map(el => el.textContent).find(text => /Publication (to verify|à vérifier)/.test(text) && text.includes(path));
const reviewTexts = () => {
  const modal = app.plugins.plugins["optimike-save-journal"].lossReview?.contentEl;
  return modal?.isConnected ? [...modal.children].map(el => ({ tag: el.tagName.toLowerCase(), text: el.textContent })) : null;
};

async function installReview(evaluate) {
  await evaluate(source => { window.publicationReview = new Function("return (" + source + ");")(); }, reviewTexts.toString());
}

async function prepareDiverged({ evaluate, vault, local }, plan) {
  const journal = serverJournal(vault, local);
  try {
    const bytes = Buffer.from(plan.agent);
    journal.preparePublication({ planId: plan.planId, vaultId: vaultIdFor(vault), path: plan.path, bytes,
      sha256: hash(plan.agent), baseSha256: null, observedMs: Date.now() });
  } finally { journal.close(); }
  // Another version reaches the path before any server confirms the plan: Obsidian observes it.
  await evaluate(id => {
    window.publicationNotified = new Promise(resolve => app.plugins.plugins[id].receipts.addEventListener(
      "disappearance-notified", event => { if (event.detail.sequences.includes(0)) resolve(true); }));
  }, id);
  await writeFile(join(vault, plan.path), plan.other);
  return rendererWait(evaluate, noticeText, { path: plan.path }, "No notice for " + plan.planId);
}

function sectionOf(rows, heading, until) {
  const start = rows.findIndex(row => row.tag === "h2" && heading.test(row.text));
  if (start < 0) return null;
  const end = rows.findIndex((row, index) => index > start && row.tag === "h2" && (!until || until.test(row.text)));
  return rows.slice(start, end < 0 ? undefined : end).map(row => row.text);
}

function assertFive(section, plan, state) {
  const text = section.join("\n");
  assert.ok(text.includes(plan.planId), "the plan: " + text);
  assert.match(text, new RegExp("(State|État) ?: ?" + state), "the state: " + text);
  assert.match(text, /another version reached|une autre version a atteint/, "the reason: " + text);
  assert.ok(text.includes(hash(plan.agent)) && text.includes(String(Buffer.byteLength(plan.agent))), "the kept copy: " + text);
  assert.match(text, new RegExp("node reader\\.cjs get \".+\" " + hash(plan.agent)), "the restore command: " + text);
  assert.match(text, /obsidian_note_create_status/, "the status action: " + text);
}

async function publicationFirstSession(session) {
  const { evaluate, vault, local, mark } = session;
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  await installReview(evaluate);
  const { a, b } = publicationPlans;

  mark("publication A diverges: notice");
  publicationDom.noticeA = await prepareDiverged(session, a);
  assert.equal(await evaluate(() => window.publicationNotified), true, "the notice is marked shown (markNotified)");
  {
    const journal = serverJournal(vault, local);
    try {
      const [open] = journal.publicationsToVerify();
      assert.equal(open.planId, a.planId);
      assert.equal(open.state, "diverged");
      assert.ok(open.notifiedAt, "shown once, recorded");
      assert.deepEqual(journal.openDisappearances(), [], "no loss alert");
    } finally { journal.close(); }
  }
  assert.equal(await evaluate(id => app.plugins.plugins[id].lossNotices.size, id), 0, "no loss notice");

  mark("review from the notice");
  await evaluate(({ path }) => {
    const notice = [...document.querySelectorAll(".notice")].find(el => /Publication (to verify|à vérifier)/.test(el.textContent) && el.textContent.includes(path));
    notice.querySelector("button").click();
  }, { path: a.path });
  const rows = await rendererWait(evaluate, () => {
    const rows = window.publicationReview();
    return rows?.some(row => /Publications (to verify|à vérifier)/.test(row.text)) && rows;
  }, undefined, "The review has no publication section");
  publicationDom.reviewA = rows;
  const section = sectionOf(rows, /Publications (to verify|à vérifier)/);
  assertFive(section, a, "diverged");
  const losses = rows.slice(0, rows.findIndex(row => row.tag === "h2")).map(row => row.text).join("\n");
  assert.ok(!losses.includes(a.path) && !losses.includes(a.planId), "not in the loss list: " + losses);

  mark("download the kept copy");
  const download = await evaluate(async () => {
    const plugin = app.plugins.plugins["optimike-save-journal"];
    const createObjectURL = URL.createObjectURL;
    const click = HTMLAnchorElement.prototype.click;
    let blob;
    let saved;
    URL.createObjectURL = value => { blob = value; return createObjectURL.call(URL, value); };
    // The file save dialog is the operating system's: the test reads the Blob handed to the link.
    HTMLAnchorElement.prototype.click = function () { if (this.download) saved = this.download; else click.call(this); };
    try {
      const button = [...plugin.lossReview.contentEl.querySelectorAll("button")]
        .find(el => /^(Download kept copy|Télécharger la copie gardée)$/.test(el.textContent));
      button.click();
      const deadline = performance.now() + 20_000;
      while (!saved && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      if (!saved) throw new Error("No download");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("");
      return { filename: saved, size: bytes.length, sha256: digest };
    } finally {
      URL.createObjectURL = createObjectURL;
      HTMLAnchorElement.prototype.click = click;
    }
  });
  publicationDom.download = download;
  assert.equal(download.sha256, hash(a.agent), "the downloaded bytes are the agent's exact bytes");
  assert.equal(download.filename, a.path + ".saved.md");

  mark("mark handled: into the closed alerts");
  await evaluate(() => {
    const plugin = app.plugins.plugins["optimike-save-journal"];
    window.firstReview = plugin.lossReview;
    [...plugin.lossReview.contentEl.querySelectorAll("button")]
      .find(el => /^(Mark as handled|Marquer comme traitée)$/.test(el.textContent)).click();
  });
  const handled = await rendererWait(evaluate, () => {
    const plugin = app.plugins.plugins["optimike-save-journal"];
    if (!plugin.lossReview || plugin.lossReview === window.firstReview) return null;
    return window.publicationReview();
  }, undefined, "The review was not refreshed after handling");
  publicationDom.handledA = handled;
  const closedA = sectionOf(handled, /Closed alerts|Alertes closes/);
  assert.ok(closedA?.join("\n").includes(a.planId), "handled, it is in the closed alerts: " + JSON.stringify(handled));
  assert.equal(sectionOf(handled, /Publications (to verify|à vérifier)/), null, "and no longer open");
  {
    const journal = serverJournal(vault, local);
    try {
      const [closed] = journal.publicationsToVerify({ closed: true });
      assert.equal(closed.planId, a.planId);
      assert.equal(closed.resolution, "ignored");
      const kept = journal.preparedStatus(a.planId);
      assert.equal(kept.publishedSeq, undefined, "handling never confirms");
      assert.equal(kept.abandonedAt, undefined, "handling never abandons");
      assert.equal(kept.copy, "intact");
    } finally { journal.close(); }
  }
  assert.equal(await readFile(join(vault, a.path), "utf8"), a.other, "nothing written in the vault");
  await evaluate(() => app.plugins.plugins["optimike-save-journal"].lossReview?.close());

  mark("publication B diverges, shown, then abandoned by its server");
  publicationDom.noticeB = await prepareDiverged(session, b);
  assert.equal(await evaluate(() => window.publicationNotified), true);
  {
    const journal = serverJournal(vault, local);
    try {
      journal.abandonPublication({ planId: b.planId });
      const [open] = journal.publicationsToVerify();
      assert.equal(open?.planId, b.planId, "an abandonment does not close a notice already shown");
      assert.ok(open.abandonedAt);
    } finally { journal.close(); }
  }
}

async function publicationAfterRestart({ evaluate, vault, local, mark }) {
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  await installReview(evaluate);
  const { a, b } = publicationPlans;
  mark("after the restart: review from the command");
  await evaluate(id => app.commands.executeCommandById(id + ":open-disappearances"), id);
  const rows = await rendererWait(evaluate, () => {
    const rows = window.publicationReview();
    return rows?.some(row => /Publications (to verify|à vérifier)/.test(row.text)) && rows;
  }, undefined, "After the restart, the review has no publication section");
  publicationDom.afterRestart = rows;
  const open = sectionOf(rows, /Publications (to verify|à vérifier)/);
  assertFive(open, b, "diverged");
  assert.match(open.join("\n"), /abandoned by a server|abandonnée par un serveur/, "the abandonment is shown");
  assert.ok(!open.join("\n").includes(a.planId), "the handled notice is not open again");
  const closed = sectionOf(rows, /Closed alerts|Alertes closes/);
  assert.ok(closed?.join("\n").includes(a.planId), "the handled notice stays in history: " + JSON.stringify(rows));
  // Administration of the 05/12 (E3, brief A4): an open notice is announced again at every startup while
  // it stays open, as the loss alerts are; a handled one is not. Earlier expectation, word for word:
  // « // Shown once: B was marked shown in the first session, so no second notice appears.
  //   assert.ok(!publicationDom.noticesAfterRestart.some(text => /Publication (to verify|à vérifier)/.test(text)),
  //     "a notice already shown is not announced again"); »
  publicationDom.noticesAfterRestart = await rendererWait(evaluate, () => {
    const texts = [...document.querySelectorAll(".notice")].map(el => el.textContent);
    return texts.some(text => /Publication (to verify|à vérifier)/.test(text)) && texts;
  }, undefined, "After the restart, no reminder for the open notice");
  const reminders = publicationDom.noticesAfterRestart.filter(text => /Publication (to verify|à vérifier)/.test(text));
  assert.equal(reminders.length, 1, "one reminder: " + JSON.stringify(reminders));
  assert.ok(reminders[0].includes(b.path) && reminders[0].includes(b.planId), "the open notice is announced again");
  assert.ok(!reminders[0].includes(a.planId), "the handled notice is not");
  const journal = serverJournal(vault, local);
  try {
    assert.deepEqual(journal.publicationsToVerify().map(notice => notice.planId), [b.planId]);
    assert.deepEqual(journal.publicationsToVerify({ closed: true }).map(notice => notice.planId), [a.planId]);
    assert.deepEqual(journal.openDisappearances(), [], "still no loss alert");
  } finally { journal.close(); }
}

// Administration of the 05/12 (E2): a cause the controlled recovery cannot attest (the version a
// storage refused, then the note changed) is shown by a notice and by its own section of the alert
// review; only it offers the decision, which asks for a confirmation, lifts it with liftedBy person and
// stays in the history after a restart. The refusal alert stays open. No byte of the vault changes
// beyond what the test writes. A second connection to the journal plays the refused writer.
const suspensionOnly = process.env.SAVE_JOURNAL_SUSPENSION_ONLY === "1";
const suspension = { path: "Suspendue.md", refused: "Version refusée par le stockage\n", now: "Version écrite après le refus\n",
  trigger: "Déclencheur.md" };
const suspensionDom = {};
const suspensionHeading = /^(Agent writes suspended|Écritures d’agents suspendues)$/;
const suspensionHistory = /^(Suspension history|Historique des suspensions)$/;

function failNextBegin() {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") {
      DatabaseSync.prototype.exec = exec;
      throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
    }
    return exec.call(this, sql);
  };
  return () => { DatabaseSync.prototype.exec = exec; };
}

async function notesOf(vault) {
  const { readdir } = await import("node:fs/promises");
  const names = (await readdir(vault)).filter(name => name.endsWith(".md")).sort();
  return Object.fromEntries(await Promise.all(names.map(async name => [name, hash(await readFile(join(vault, name)))])));
}

async function suspensionFirstSession(session) {
  const { evaluate, vault, local, mark } = session;
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  await installReview(evaluate);
  const s = suspension;

  mark("suspension: the note is captured, then its refused version is recorded as refused");
  await writeFile(join(vault, s.path), s.now);
  {
    const deadline = performance.now() + 30_000;
    for (;;) {
      const journal = serverJournal(vault, local);
      let head;
      try { head = journal.reconciliationHead(s.path)?.sha256; } finally { journal.close(); }
      if (head === hash(s.now)) break;
      if (performance.now() > deadline) throw new Error("The note was not captured");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  {
    const journal = serverJournal(vault, local);
    try {
      const restore = failNextBegin();
      try {
        assert.throws(() => journal.append({ path: s.path, event: "modify", origin: "external", observedMs: Date.now(),
          bytes: Buffer.from(s.refused) }), { code: "JOURNAL_CAPACITY" });
      } finally { restore(); }
      const [cause] = journal.refusalCauses();
      assert.equal(cause?.sha256, hash(s.refused));
      assert.equal(cause.attestation, null);
    } finally { journal.close(); }
  }
  // A human write elsewhere runs a check pass: the recovery runs by itself.
  await writeFile(join(vault, s.trigger), "Une sauvegarde humaine\n");
  const notes = await notesOf(vault);
  suspensionDom.notesBefore = notes;

  mark("suspension: the notice");
  suspensionDom.notice = await rendererWait(evaluate, () => [...document.querySelectorAll(".notice")].map(el => el.textContent)
    .find(text => /Agent writes suspended|Écritures d’agents suspendues/.test(text) && /not attested|non attestée/.test(text)),
  undefined, "No suspension notice with an unattested cause");
  {
    const journal = serverJournal(vault, local);
    try {
      const [cause] = journal.refusalCauses();
      assert.equal(cause.attestation, "unattested", "the recovery could not attest the refused version");
      assert.equal(cause.currentSha256, hash(s.now));
    } finally { journal.close(); }
  }

  mark("suspension: the review section");
  await evaluate(() => {
    const notice = [...document.querySelectorAll(".notice")].find(el => /Agent writes suspended|Écritures d’agents suspendues/.test(el.textContent));
    notice.querySelector("button").click();
  });
  const rows = await rendererWait(evaluate, () => {
    const rows = window.publicationReview();
    return rows?.some(row => /^(Agent writes suspended|Écritures d’agents suspendues)$/.test(row.text)) && rows;
  }, undefined, "The review has no suspension section");
  suspensionDom.review = rows;
  const section = sectionOf(rows, suspensionHeading);
  const text = section.join("\n");
  assert.ok(text.includes(s.path), "the path: " + text);
  assert.ok(text.includes(hash(s.refused)) && text.includes(String(Buffer.byteLength(s.refused))), "the refused digest and size: " + text);
  assert.match(text, /(Refusals|Refus) ?: 1/, "the count: " + text);
  assert.match(text, /not attested|non attestée/, "the attestation: " + text);
  assert.equal(sectionOf(rows, /Publications (to verify|à vérifier)/), null, "not a publication to verify");
  const lossList = rows.slice(0, rows.findIndex(row => row.tag === "h2")).map(row => row.text).join("\n");
  assert.ok(!lossList.includes(hash(s.refused)), "not listed among the losses");

  mark("suspension: the decision and its confirmation");
  suspensionDom.buttons = await evaluate(() => [...app.plugins.plugins["optimike-save-journal"].lossReview.contentEl.querySelectorAll("button")].map(el => el.textContent));
  assert.equal(suspensionDom.buttons.filter(label => /^(Lift the suspension \(decision\)|Lever la suspension \(décision\))$/.test(label)).length, 1);
  await evaluate(() => {
    const plugin = app.plugins.plugins["optimike-save-journal"];
    window.firstReview = plugin.lossReview;
    [...plugin.lossReview.contentEl.querySelectorAll("button")]
      .find(el => /^(Lift the suspension \(decision\)|Lever la suspension \(décision\))$/.test(el.textContent)).click();
  });
  suspensionDom.confirmation = await rendererWait(evaluate, () => {
    const modal = app.plugins.plugins["optimike-save-journal"].suspensionConfirm?.contentEl;
    return modal?.isConnected && [...modal.children].map(el => el.textContent);
  }, undefined, "No confirmation");
  assert.match(suspensionDom.confirmation.join("\n"), /not attested|n’est pas attestée/);
  assert.match(suspensionDom.confirmation.join("\n"), /without this proof|sans cette preuve/);
  {
    const journal = serverJournal(vault, local);
    try { assert.equal(journal.refusalCauses()[0]?.liftedAt, undefined, "nothing is decided before the confirmation"); }
    finally { journal.close(); }
  }
  await evaluate(() => [...app.plugins.plugins["optimike-save-journal"].suspensionConfirm.contentEl.querySelectorAll("button")]
    .find(el => /^(Confirm the lift|Confirmer la levée)$/.test(el.textContent)).click());
  const lifted = await rendererWait(evaluate, () => {
    const plugin = app.plugins.plugins["optimike-save-journal"];
    if (!plugin.lossReview || plugin.lossReview === window.firstReview) return null;
    const rows = window.publicationReview();
    return rows?.some(row => /^(Suspension history|Historique des suspensions)$/.test(row.text)) && rows;
  }, undefined, "The review was not refreshed after the decision");
  suspensionDom.lifted = lifted;
  const history = sectionOf(lifted, suspensionHistory);
  assert.match(history.join("\n"), /a person’s decision|décision d’une personne/, "lifted by a person: " + history.join("\n"));
  assert.match(history.join("\n"), /accepted-unattested/);
  assert.equal(sectionOf(lifted, suspensionHeading)?.some(row => row.includes(s.path)) ?? false, false, "no longer active");
  {
    const journal = serverJournal(vault, local);
    try {
      const [cause] = journal.refusalCauses({ history: true });
      assert.equal(cause.liftedBy, "person");
      assert.equal(cause.resolution, "accepted-unattested");
      assert.ok(journal.openDisappearances().some(finding => finding.reasonCode === "journal-capacity" && finding.path === s.path),
        "the refusal alert stays open until its own handling");
    } finally { journal.close(); }
  }
  assert.deepEqual(await notesOf(vault), notes, "no byte of the vault changed beyond the test's writes");
  await evaluate(() => app.plugins.plugins["optimike-save-journal"].lossReview?.close());
}

async function suspensionAfterRestart({ evaluate, vault, local, mark }) {
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  await installReview(evaluate);
  mark("suspension after the restart: the history");
  await evaluate(id => app.commands.executeCommandById(id + ":open-disappearances"), id);
  const rows = await rendererWait(evaluate, () => {
    const rows = window.publicationReview();
    return rows?.some(row => /^(Suspension history|Historique des suspensions)$/.test(row.text)) && rows;
  }, undefined, "After the restart, the review has no suspension history");
  suspensionDom.afterRestart = rows;
  const history = sectionOf(rows, suspensionHistory).join("\n");
  assert.ok(history.includes(suspension.path) && history.includes(hash(suspension.refused)), history);
  assert.match(history, /a person’s decision|décision d’une personne/);
  assert.equal(sectionOf(rows, suspensionHeading), null, "no active cause");
  suspensionDom.noticesAfterRestart = await evaluate(() => [...document.querySelectorAll(".notice")].map(el => el.textContent));
  assert.ok(!suspensionDom.noticesAfterRestart.some(text => /Agent writes suspended|Écritures d’agents suspendues/.test(text)),
    "no suspension notice once no cause is active");
  assert.deepEqual(await notesOf(vault), suspensionDom.notesBefore, "no byte of the vault changed");
}

if (suspensionOnly) {
  await desktop(exe, suspensionFirstSession, { ...options, settings: { actorId: "fixture-author" },
    reopen: suspensionAfterRestart });
  console.log(JSON.stringify({ desktop: "suspension administration", dom: suspensionDom }, null, 2));
  process.exit(0);
}

if (publicationOnly) {
  await desktop(exe, publicationFirstSession, { ...options, settings: { actorId: "fixture-author" },
    reopen: publicationAfterRestart });
  console.log(JSON.stringify({ desktop: "publication surface", dom: publicationDom }, null, 2));
  process.exit(0);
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
  journalDirectory = state.directory;
  try {
    if (disappearanceOnly) {
      await disappearanceAlert(session, reader);
      await remoteVaultWrites(session, reader);
      return;
    }
    await deletionPreimages(session, reader);
    await deletionDuringSave(session, reader);
    console.log("Deletion preimages: pristine note, nested folders and queued external deletion restored exactly");
    if (deletionOnly) return;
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
    assert.equal(lifecycle.at(-1).contentSource, "captured");

    mark("external filesystem lifecycle");
    const external = "External lifecycle, café\n";
    const externalHash = hash(external);
    await evaluate(async value => { await app.vault.create("Outside.md", value); }, external);
    const received = (await receipt(evaluate, externalHash, "create", "external")).entry;
    assert.deepEqual([received.path, received.actorId, received.localWrite], ["Outside.md", "unknown", undefined]);
    let previous = received.seq;
    for (const [source, destination] of [
      ["Outside.md", "Outside-renamed.md"],
      ["Outside-renamed.md", "Destination/Outside-renamed.md"],
      ["Destination/Outside-renamed.md", null],
    ]) {
      await evaluate(({ id, source, destination, previous }) => {
        const receipts = app.plugins.plugins[id].receipts;
        let movement;
        let appeared;
        window.fixtureLifecycle = new Promise(resolve => {
          receipts.addEventListener("durable", function record({ detail: { entry } }) {
            if (entry.seq <= previous) return;
            if ((entry.event === "rename" && entry.fromPath === source && entry.path === destination) ||
                (entry.event === "delete" && entry.path === source)) movement = entry;
            if (entry.event === "create" && entry.path === destination) appeared = entry;
            if (!movement || (destination && movement.event !== "rename" && !appeared)) return;
            receipts.removeEventListener("durable", record);
            resolve({ movement, appeared });
          });
        });
      }, { id, source, destination, previous });
      if (destination) await rename(join(vault, source), join(vault, destination));
      else await unlink(join(vault, source));
      const { movement, appeared } = await evaluate(() => window.fixtureLifecycle);
      assert.ok(movement, "Missing external disk action for " + source);
      if (destination && movement.event === "delete") assert.ok(appeared, "Missing external creation for " + destination);
      for (const entry of [movement, appeared].filter(Boolean)) {
        assert.deepEqual([entry.origin, entry.actorId, entry.localWrite, entry.sha256],
          ["external", "unknown", undefined, externalHash]);
      }
      assert.equal(movement.previousSha256, externalHash);
      // N6: an external move is recorded as each path holds it, a deletion at the source (its last journaled bytes)
      // and a creation at the destination; no rename is inferred from equal bytes.
      assert.equal(movement.event, "delete");
      assert.equal(movement.contentSource, "last-journaled");
      previous = Math.max(movement.seq, appeared?.seq ?? 0);
    }
    assert.deepEqual(reader.restore(externalHash), Buffer.from(external));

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
        await evaluate(() => journalFixture.type(window.fixtureView.editor, ("x".repeat(99) + "\n").repeat(200)));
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
    const locked = new DatabaseSync(join(state.directory, storeModule.DB_NAME));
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
        if (i === 0) {
          const start = plugin.startWorker;
          const retry = Promise.withResolvers();
          plugin.startWorker = () => retry.resolve();
          const text = "Saved while the worker is down\n";
          try {
            journalFixture.type(window.fixtureView.editor, text);
            await window.fixtureView.save();
            if (plugin.directory) throw new Error("The worker restarted before the crash test save");
            if (await app.vault.read(app.vault.getFileByPath("Example.md")) !== text) {
              throw new Error("Editor save did not reach disk during the worker outage");
            }
            await retry.promise;
          } finally {
            plugin.startWorker = start;
            if (!plugin.directory) plugin.startWorker();
          }
        }
        plugin.notice.hide();
        await indicatorWhen(() => !!plugin.directory);
      }
      return { notices, gaps: plugin.gaps, detail: plugin.indicator.title };
    }, id);
    assert.deepEqual(restarts.notices, [true, true]);
    const duringOutage = "Saved while the worker is down\n";
    await receipt(evaluate, hash(duringOutage), "modify", "editor-save");
    assert.deepEqual(reader.restore(hash(duringOutage)), Buffer.from(duringOutage));
    assert.ok(restarts.gaps >= 2);
    assert.match(restarts.detail, /Worker outage: .+ to /);
    const resumed = "First save after worker restart";
    await evaluate(async value => {
      journalFixture.type(window.fixtureView.editor, value);
      await window.fixtureView.save();
    }, resumed);
    assert.equal((await receipt(evaluate, hash(resumed), "modify", "editor-save")).entry.origin, "editor-save");
    assert.deepEqual(reader.restore(hash(resumed)), Buffer.from(resumed));

    mark("fallback after a different adapter write");
    const detour = "Saved through a different adapter write path\n";
    const fallback = await evaluate(async ({ id, note, data }) => {
      const plugin = app.plugins.plugins[id];
      const nativeCapture = plugin.nativeCapture;
      const vault = app.vault;
      const adapter = vault.adapter;
      const write = adapter.write;
      const modify = vault.modify;
      const ownModify = Object.getOwnPropertyDescriptor(vault, "modify");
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
        journalFixture.type(window.fixtureView.editor, data);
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
    }, { id, note, data: detour });
    assert.match(fallback.status, /: events only$/);
    assert.ok(fallback.notices.some(text => /after-the-fact events.*Fast overwrites can escape/.test(text)),
      "Desktop displays the fallback warning");
    // Without the hooks, this save is read back from the disk. Wait for its receipt: overwritten during
    // that read, it would be reported as a gap, and the next step would fail for this save, not for its own.
    assert.equal((await receipt(evaluate, hash(detour))).entry.origin, "external");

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
if (disappearanceOnly) {
  // The disk benchmark requires an unchanged vault. Core plugin fixtures in
  // the preceding session can still rewrite other watched notes.
  await desktop(exe, async session => {
    const { evaluate } = session;
    const state = await ready(evaluate);
    assert.match(state.status, /: active$/, state.detail);
    await startEditor(evaluate);
    const reader = openReader(state.directory);
    try { await verifyDiskCheck(session, reader); }
    finally { reader.close(); }
    console.log("Disk checks: freshness, pending captures, missed observer event and hook repair");
  }, { expectedVersion, appAsar, withoutNode: true, manualClock: true,
    settings: { actorId: "fixture-author" } });
  process.exit(0);
}

if (!lifecycleOnly && !deletionOnly) await desktop(exe, async ({ evaluate }) => {
  const state = await ready(evaluate);
  assert.match(state.status, /capture gap/);
  assert.match(state.detail, /known sync folder/);
  assert.equal(state.directory, undefined);
  console.log("Known sync folder: refused with a visible capture gap");
}, { ...options, syncedLocation: true });

if (!lifecycleOnly && !deletionOnly) await desktop(exe, async ({ evaluate }) => {
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  const text = "Editor save over the capacity limit\n" + "x".repeat(250_000);
  const gap = await evaluate(async ({ id, text }) => {
    const plugin = app.plugins.plugins[id];
    plugin.french = () => true;
    const visible = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (!plugin.capacityNotice?.noticeEl.isConnected) return;
        observer.disconnect();
        const notice = plugin.capacityNotice.noticeEl;
        notice.click();
        resolve({ text: notice.textContent, attached: notice.isConnected });
      });
      observer.observe(plugin.indicator, { childList: true });
    });
    const file = app.vault.getFileByPath("Example.md");
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(file, { active: true });
    leaf.view.requestSave = () => { leaf.view.dirty = true; };
    journalFixture.type(leaf.view.editor, text);
    await leaf.view.save();
    return { notice: await visible, savedOnDisk: await app.vault.read(file) === text };
  }, { id, text });
  assert.match(gap.notice.text, /Obsidian a enregistré cette sauvegarde, mais elle n’a pas de copie dans le journal/);
  assert.match(gap.notice.text, /maxBytes.*settings\.json.*libérez de la place.*Rechargez l’extension/);
  assert.equal(gap.notice.attached, true);
  assert.equal(gap.savedOnDisk, true);
  const reader = openReader(state.directory);
  try {
    assert.equal(reader.restore(hash(text)), null);
    assert.ok(![...reader.entries({ path: "Example.md" })].some(entry => entry.origin === "editor-save"));
  } finally { reader.close(); }
  console.log("Capacity refusal: editor save on disk, persistent localized notice, no journal copy");
}, { ...options, settings: { maxBytes: 128 * 1024 } });
