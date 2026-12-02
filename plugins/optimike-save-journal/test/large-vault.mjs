import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    await plugin.initialDiskCheck;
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

  const measure = async asOfMs => {
    const samples = [];
    let last;
    let probing = false;
    let timer;
    // CDP probes measure renderer responsiveness even when the off-screen
    // window is hidden. Journal operations are ordered by their own receipts.
    const sampled = new Promise((resolve, reject) => {
      timer = setInterval(async () => {
        if (probing) return;
        probing = true;
        try {
          const current = await evaluate(() => performance.now());
          if (last !== undefined) samples.push(current - last);
          last = current;
          if (samples.length === 45) resolve();
        } catch (failure) { reject(failure); }
        finally { probing = false; }
      }, 16);
    });
    try {
      const completed = asOfMs === null ? null : evaluate(({ asOfMs, id }) => new Promise(resolve => {
        const plugin = app.plugins.plugins[id];
        plugin.receipts.addEventListener("disk-check", event => resolve(event.detail), { once: true });
        plugin.send({ type: "disk-check", asOfMs });
      }), { asOfMs, id });
      const [result] = await Promise.all([completed, sampled]);
      samples.sort((a, b) => a - b);
      return { result, samples: samples.length, p95Ms: samples[Math.floor(samples.length * 0.95)] };
    } finally { clearInterval(timer); }
  };
  const matureClock = async name => (await stat(join(vault, name))).ctimeMs + 60_000;
  mark("measure renderer baseline");
  const baseline = await measure(null);
  const asOfMs = await matureClock(paths.at(-1));
  mark("measure initial disk verification");
  const cold = await measure(asOfMs);
  mark("measure unchanged disk verification");
  const unchanged = await measure(asOfMs);
  assert.equal(cold.result.paths, count);
  assert.equal(unchanged.result.read, 0);
  await writeFile(join(vault, paths[0]), "A changed file\n");
  mark("measure changed disk verification");
  const changed = await measure(await matureClock(paths[0]));
  assert.equal(changed.result.read, 1);
  assert.ok(changed.p95Ms < baseline.p95Ms + 50, "renderer stays responsive during metadata checks");

  mark("match a deletion-first Sync move without scanning the large vault");
  const source = "Large move old.md";
  const destination = "Large move new.md";
  const moveStart = performance.now();
  const moved = await evaluate(async ({ source, destination, id }) => {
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
    const receipt = (type, matches) => new Promise(resolve => {
      plugin.receipts.addEventListener(type, function receive(event) {
        const entry = event.detail.entry;
        if (!entry || !matches(entry)) return;
        plugin.receipts.removeEventListener(type, receive);
        resolve(entry);
      });
    });
    const saved = receipt("durable", entry => entry.origin === "editor-save" && entry.path === source);
    const quiet = plugin.syncQuietCutoff;
    plugin.syncQuietCutoff = () => null;
    try {
      await leaf.view.save();
      await saved;
      const deleted = receipt("durable", entry => entry.event === "delete" && entry.path === source);
      await app.vault.delete(file, true);
      await deleted;
      const created = receipt("durable", entry => entry.event === "create" && entry.path === destination);
      await sync.syncFileDown({ pull: async () => new TextEncoder().encode(text).buffer },
        { path: destination, uid: 1, folder: false, ctime: 0, mtime: Date.now() });
      await created;
      const relocated = receipt("relocation", entry => entry.path === destination && entry.fromPath === source);
      plugin.send({ type: "sync-quiet", cutoffMs: Number.MAX_SAFE_INTEGER });
      return await relocated;
    } finally { plugin.syncQuietCutoff = quiet; }
  }, { source, destination, id });
  const reader = readerModule.openReader(state.directory);
  try {
    assert.equal(moved.contentSource, "matched-relocation");
    assert.ok([...reader.entries({ path: destination })].some(entry => entry.seq === moved.seq && entry.fromPath === source));
    assert.deepEqual([...reader.disappearances({ path: source })], []);
  } finally { reader.close(); }
  console.log(JSON.stringify({ baseline, cold, unchanged, changed, moveMs: Math.round(performance.now() - moveStart) }));
}, { expectedVersion, appAsar, withoutNode: true, offscreen: true, prepareVault });
