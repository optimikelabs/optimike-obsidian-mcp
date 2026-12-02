import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { desktop } from "./desktop-harness.mjs";
import readerModule from "../reader.cjs";

const [exe, expectedVersion, appAsar, size = "9508"] = process.argv.slice(2);
const id = "optimike-save-journal";
const count = Number(size);
assert.ok(Number.isSafeInteger(count) && count > 0);
const folders = Array.from({ length: 1292 }, (_, index) => "Folder " + index);
const paths = Array.from({ length: count }, (_, index) => folders[index % folders.length] + "/Note " + index + ".md");
const body = "Fixture Markdown\n";
const digest = createHash("sha256").update(body).digest("hex");

async function prepareVault(vault) {
  for (let index = 0; index < folders.length; index += 16) {
    await Promise.all(folders.slice(index, index + 16).map(name => mkdir(join(vault, name))));
  }
  for (let index = 0; index < paths.length; index += 16) {
    await Promise.all(paths.slice(index, index + 16).map(name => writeFile(join(vault, name), body)));
  }
}

await desktop(exe, async ({ evaluate, vault, local, mark }) => {
  mark("seed observed heads for the synthetic vault");
  const state = await evaluate(async id => {
    const plugin = app.plugins.plugins[id];
    for (let attempt = 0; attempt < 300 && !plugin.directory; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { directory: plugin.directory, markdown: app.vault.getMarkdownFiles().length };
  }, id);
  assert.equal(state.markdown, count + 1);
  const db = new DatabaseSync(join(state.directory, "journal.sqlite"));
  const device = new DatabaseSync(join(local, id, "device.sqlite"));
  try {
    const { id: deviceId, actorId } = device.prepare("SELECT id, actorId FROM device").get();
    const add = db.prepare(`INSERT INTO entries
      (seq, deviceId, vaultId, path, savedAt, capturedMs, sha256, size, origin, event, actorId)
      VALUES (?, ?, 'fixture', ?, ?, ?, ?, ?, 'editor-save', 'modify', ?)`);
    const head = db.prepare("INSERT INTO heads VALUES (?, ?)");
    const now = Date.now();
    const savedAt = new Date(now).toISOString();
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO blobs VALUES (?, ?)").run(digest, Buffer.from(body));
    for (const [index, path] of paths.entries()) {
      add.run(index + 1, deviceId, path, savedAt, now, digest, body.length, actorId);
      head.run(path, digest);
    }
    db.exec("COMMIT");
    device.prepare("UPDATE device SET seq = ?").run(count);
  } finally {
    device.close();
    db.close();
  }

  const measure = check => evaluate(async ({ check, id }) => {
    const samples = [];
    let last = performance.now();
    const timer = setInterval(() => {
      const current = performance.now();
      samples.push(current - last);
      last = current;
    }, 16);
    try {
      const result = check ? await new Promise(resolve => {
        const plugin = app.plugins.plugins[id];
        plugin.receipts.addEventListener("disk-check", event => resolve(event.detail), { once: true });
        plugin.send({ type: "disk-check" });
      }) : null;
      await new Promise(resolve => setTimeout(resolve, 750));
      samples.sort((a, b) => a - b);
      return { result, samples: samples.length, p95Ms: samples[Math.floor(samples.length * 0.95)] };
    } finally { clearInterval(timer); }
  }, { check, id });
  mark("measure disk verification and renderer scheduling");
  const baseline = await measure(false);
  const cold = await measure(true);
  const unchanged = await measure(true);
  assert.equal(cold.result.paths, count);
  assert.equal(unchanged.result.read, 0);
  await writeFile(join(vault, paths[0]), "A changed file\n");
  await delay(2_100);
  const changed = await measure(true);
  assert.equal(changed.result.read, 1);
  assert.ok(changed.p95Ms < baseline.p95Ms + 50, "renderer stays responsive during metadata checks");

  mark("match a deletion-first Sync move without scanning the large vault");
  const source = "Large move old.md";
  const destination = "Large move new.md";
  const moveStart = performance.now();
  await evaluate(async ({ source, destination, id }) => {
    const sync = app.internalPlugins.plugins.sync.instance;
    sync.vault ??= app.vault;
    sync.localFiles ??= {};
    const text = "Unique note saved before a large-vault move\n";
    const file = await app.vault.create(source, "");
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(file);
    leaf.view.requestSave = () => { leaf.view.dirty = true; };
    leaf.view.editor.setValue(text);
    const plugin = app.plugins.plugins[id];
    const saved = new Promise(resolve => plugin.receipts.addEventListener("durable", function receive(event) {
      if (event.detail.entry?.origin !== "editor-save" || event.detail.entry.path !== source) return;
      plugin.receipts.removeEventListener("durable", receive);
      resolve();
    }));
    await leaf.view.save();
    await saved;
    await app.vault.delete(file, true);
    await sync.syncFileDown({ pull: async () => new TextEncoder().encode(text).buffer },
      { path: destination, uid: 1, folder: false, ctime: 0, mtime: Date.now() });
  }, { source, destination, id });
  const reader = readerModule.openReader(state.directory);
  try {
    let moved;
    for (let attempt = 0; attempt < 150 && !moved; attempt++) {
      moved = [...reader.entries({ path: destination })].find(e => e.contentSource === "matched-relocation");
      if (!moved) await delay(50);
    }
    assert.equal(moved?.fromPath, source);
    assert.deepEqual([...reader.disappearances({ path: source })], []);
  } finally { reader.close(); }
  console.log(JSON.stringify({ baseline, cold, unchanged, changed, moveMs: Math.round(performance.now() - moveStart) }));
}, { expectedVersion, appAsar, withoutNode: true, offscreen: true, prepareVault });
