import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { desktop } from "./desktop-harness.mjs";
import readerModule from "../reader.cjs";

const { openReader } = readerModule;
const exe = process.argv[2];
if (!exe || process.platform !== "win32") throw new Error("Pass an Obsidian Desktop executable on Windows");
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
    window.fixtureReceipts = [];
    app.plugins.plugins[id]?.receipts.addEventListener("durable", event => window.fixtureReceipts.push(event.detail));
  }, { note, id });
}

async function type({ evaluate, send }, text, replace = false) {
  await evaluate(replace => {
    const editor = window.fixtureView.editor;
    editor.focus();
    const last = editor.lastLine();
    const end = { line: last, ch: editor.getLine(last).length };
    if (replace) editor.setSelection({ line: 0, ch: 0 }, end);
    else editor.setCursor(end);
  }, replace);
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

async function save(evaluate) {
  return evaluate(() => window.fixtureView.save());
}

async function receipt(evaluate, sha256, event = "modify") {
  return evaluate(async ({ id, sha256, event }) => {
    const matches = data => data.entry.sha256 === sha256 && data.entry.event === event;
    const existing = window.fixtureReceipts.find(matches);
    if (existing) return existing;
    const plugin = app.plugins.plugins[id];
    return new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (!plugin.indicator.textContent.endsWith("capture gap")) return;
        cleanup();
        reject(new Error(plugin.indicator.title));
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
      if (plugin.indicator.textContent.endsWith("capture gap")) return reject(new Error(plugin.indicator.title));
      observer.observe(plugin.indicator, { childList: true });
      plugin.receipts.addEventListener("durable", listener);
    });
  }, { id, sha256, event });
}

async function overwriteDuringReconcile(evaluate, contents) {
  await evaluate(({ note, contents }) => {
    const adapter = app.vault.adapter;
    const reconcile = adapter.reconcileInternalFile;
    adapter.reconcileInternalFile = function (path, ...args) {
      if (path === note) {
        // Simulates a direct Sync write before the vault notification, without
        // going through any journal hook.
        adapter.reconcileInternalFile = reconcile;
        window.require("node:fs").writeFileSync(adapter.getFullPath(path), contents, "utf8");
      }
      return reconcile.call(this, path, ...args);
    };
  }, { note, contents });
}

const baseline = [];
let burstBaseline;
const sampleCount = 40;
await desktop(exe, async session => {
  await startEditor(session.evaluate);
  for (let i = 0; i < sampleCount; i++) {
    baseline.push((await type(session, " édit-" + i + " 📒")).latency);
    await save(session.evaluate);
  }
  burstBaseline = await typingBurst(session);
}, { install: false });

await desktop(exe, async session => {
  const { evaluate, identity, vault } = session;
  const state = await ready(evaluate);
  assert.match(state.status, /: active$/, state.detail);
  const reader = openReader(state.directory);
  try {
    await startEditor(evaluate);
    const input = [];
    const capture = [];
    for (let i = 0; i < sampleCount; i++) {
      const { document, latency } = await type(session, " édit-" + i + " 📒");
      input.push(latency);
      await save(evaluate);
      const entry = await receipt(evaluate, hash(document));
      assert.equal(entry.entry.origin, "editor-save");
      assert.deepEqual(reader.restore(entry.entry.sha256), await readFile(join(vault, note)));
      capture.push(entry.durableAt - Date.parse(entry.entry.savedAt));
    }

    const burstPlugin = await typingBurst(session);
    const burst = await evaluate(() => window.fixtureView.editor.getValue());
    await save(evaluate);
    await receipt(evaluate, hash(burst));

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
    await evaluate(async () => app.vault.delete(app.vault.getFileByPath("Renommée.md")));
    assert.equal((await receipt(evaluate, hash(direct), "delete")).entry.previousSha256, hash(direct));
    assert.deepEqual(reader.restore(hash(direct)), direct);

    const locked = new DatabaseSync(join(state.directory, "journal.sqlite"));
    const after = "Sync overwrite, café\n";
    let editor;
    try {
      locked.exec("BEGIN IMMEDIATE");
      await overwriteDuringReconcile(evaluate, after);
      editor = (await type(session, "Avant Sync, version humaine é 💬", true)).document;
      await save(evaluate);
      assert.deepEqual(await readFile(join(vault, note)), Buffer.from(after));
      assert.equal(reader.restore(hash(editor)), null, "Sync won before the durable receipt");
    } finally {
      if (locked.isTransaction) locked.exec("ROLLBACK");
      locked.close();
    }
    const race = await receipt(evaluate, hash(editor));
    assert.equal(race.entry.origin, "editor-save");
    assert.deepEqual(reader.restore(hash(editor)), Buffer.from(editor));
    assert.equal((await receipt(evaluate, hash(after))).entry.origin, "external");

    // Disarm only the write interception. The same Vault observer stays installed.
    await evaluate(id => app.plugins.plugins[id].nativeCapture.uninstall(), id);
    const control = "Sync overwrite for event-only control\n";
    await overwriteDuringReconcile(evaluate, control);
    const missed = (await type(session, "Trop tôt pour la relecture", true)).document;
    await save(evaluate);
    assert.equal((await receipt(evaluate, hash(control))).entry.origin, "external");
    assert.deepEqual(await readFile(join(vault, note)), Buffer.from(control));
    assert.equal(reader.restore(hash(missed)), null, "Vault event alone could not recover the overwritten save");

    console.log(JSON.stringify({
      desktop: identity.version,
      editorSaves: sampleCount,
      captureP95Ms: p95(capture),
      inputBetweenSavesBaselineP95Ms: Number(p95(baseline).toFixed(2)),
      inputBetweenSavesPluginP95Ms: Number(p95(input).toFixed(2)),
      typingBurstBaselineP95Ms: Number(burstBaseline.toFixed(2)),
      typingBurstPluginP95Ms: Number(burstPlugin.toFixed(2)),
      syncBeforeDurability: "editor bytes recovered; replacement recorded as external",
      eventsOnly: "overwritten editor bytes unavailable",
    }));
  } finally {
    reader.close();
  }
});

await desktop(exe, async ({ evaluate }) => {
  const state = await ready(evaluate);
  assert.match(state.status, /capture gap/);
  assert.match(state.detail, /known sync folder/);
  assert.equal(state.directory, undefined);
  console.log("Known sync folder: refused with a visible capture gap");
}, { syncedLocation: true });

await desktop(exe, async ({ evaluate }) => {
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
}, { settings: { maxBytes: 128 * 1024 } });
