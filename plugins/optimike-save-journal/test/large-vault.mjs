import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { desktop } from "./desktop-harness.mjs";
import readerModule from "../reader.cjs";
import storeModule from "../store.cjs";

const [exe, expectedVersion, appAsar, size = "9508"] = process.argv.slice(2);
const id = "optimike-save-journal";
const count = Number(size);
assert.ok(Number.isSafeInteger(count) && count > 0);
const folders = Array.from({ length: 1292 }, (_, index) => "Folder " + index);
const paths = Array.from({ length: count }, (_, index) => folders[index % folders.length] + "/Note " + index + ".md");
const body = index => "Fixture Markdown " + index + "\n";

async function prepareVault(vault) {
  for (let index = 0; index < folders.length; index += 16) {
    await Promise.all(folders.slice(index, index + 16).map(name => mkdir(join(vault, name))));
  }
  for (let index = 0; index < paths.length; index += 16) {
    await Promise.all(paths.slice(index, index + 16).map((name, offset) => writeFile(join(vault, name), body(index + offset))));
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
  const db = new DatabaseSync(join(state.directory, storeModule.DB_NAME));
  const device = new DatabaseSync(join(local, id, storeModule.DEVICE_NAME));
  try {
    const { id: deviceId, actorId } = device.prepare("SELECT id, actorId FROM device").get();
    const add = db.prepare(`INSERT INTO entries
      (seq, deviceId, vaultId, path, savedAt, capturedMs, sha256, size, origin, event, actorId)
      VALUES (?, ?, 'fixture', ?, ?, ?, ?, ?, 'editor-save', 'modify', ?)`);
    const head = db.prepare("INSERT INTO heads VALUES (?, ?)");
    const pin = db.prepare("INSERT INTO retention_active(path, seq) VALUES (?, ?)");
    const now = Date.now();
    const savedAt = new Date(now).toISOString();
    db.exec("BEGIN IMMEDIATE");
    const blob = db.prepare("INSERT INTO blobs VALUES (?, ?)");
    for (const [index, path] of paths.entries()) {
      const bytes = Buffer.from(body(index));
      const digest = createHash("sha256").update(bytes).digest("hex");
      blob.run(digest, bytes);
      add.run(index + 1, deviceId, path, savedAt, now, digest, bytes.length, actorId);
      head.run(path, digest);
      pin.run(path, index + 1);
    }
    db.exec("COMMIT");
    device.prepare("UPDATE device SET seq = ?").run(count);
  } finally {
    device.close();
    db.close();
  }

  const journalBytes = (await stat(join(state.directory, storeModule.DB_NAME))).size;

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
          await evaluate(() => document.readyState);
          const current = performance.now();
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
  // Let Obsidian observe the write, but reserve recording it for the disk
  // check. Otherwise its immediate capture can legitimately fence this path.
  await evaluate(name => {
    const vault = app.vault;
    const trigger = vault.trigger;
    window.fixtureDiskWrite = new Promise(resolve => {
      vault.trigger = function (event, file, ...args) {
        if (event === "modify" && file?.path === name) {
          vault.trigger = trigger;
          resolve();
          return;
        }
        return trigger.call(this, event, file, ...args);
      };
    });
  }, paths[0]);
  await writeFile(join(vault, paths[0]), "A changed file\n");
  await evaluate(() => window.fixtureDiskWrite);
  mark("measure changed disk verification");
  const changed = await measure(await matureClock(paths[0]));
  assert.equal(changed.result.read, 1);
  assert.ok(changed.p95Ms < baseline.p95Ms + 50, "renderer stays responsive during metadata checks");

  mark("record a deletion-first Sync move as a loss without scanning the large vault");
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
    journalFixture.type(leaf.view.editor, text);
    const plugin = app.plugins.plugins[id];
    const receipt = (type, matches) => journalFixture.event(plugin.receipts, type, ({ entry }) =>
      entry && matches(entry));
    const saved = receipt("durable", entry => entry.origin === "editor-save" && entry.path === source);
    await leaf.view.save();
    const { entry: { seq } } = await saved;
    const deleted = receipt("durable", entry => entry.event === "delete" && entry.path === source);
    await app.vault.delete(file, true);
    await deleted;
    const created = receipt("durable", entry => entry.event === "create" && entry.path === destination);
    await sync.syncFileDown({ pull: async () => new TextEncoder().encode(text).buffer },
      { path: destination, uid: 1, folder: false, ctime: 0, mtime: Date.now() });
    await created;
    await journalFixture.advance(5_000);
    // Both Vault events are durable. Submit the real quiet cutoff directly
    // so the benchmark does not depend on the worker poll phase, and await
    // the disappearance-notified receipt for the saved sequence instead of polling SQLite.
    const cutoffMs = plugin.syncQuietCutoff();
    if (cutoffMs === null) throw new Error("Sync was not quiet");
    const notified = journalFixture.event(plugin.receipts, "disappearance-notified", detail =>
      detail.sequences.includes(seq));
    plugin.send({ type: "sync-quiet", cutoffMs });
    await notified;
  }, { source, destination, id });
  // N6: equal bytes elsewhere never make a move. The released deletion is a loss, which the worker's check records
  // in the journal; it is read there once after the notification receipt arrives.
  const lossesAt = name => {
    const reader = readerModule.openReader(state.directory);
    try { return [...reader.disappearances({ path: name })]; } finally { reader.close(); }
  };
  const lost = lossesAt(source);
  const moveMs = Math.round(performance.now() - moveStart);
  mark("verify the protected notes after a 45-day clock advance");
  await evaluate(async id => {
    const plugin = app.plugins.plugins[id];
    await journalFixture.advance(45 * 86_400_000);
    const pruned = journalFixture.event(plugin.receipts, "retention-status", detail => detail.purged !== undefined);
    plugin.send({ type: "prune" });
    await pruned;
  }, id);
  const retainedJournalBytes = (await stat(join(state.directory, storeModule.DB_NAME))).size;
  const reader = readerModule.openReader(state.directory);
  try {
    for (const index of [0, count - 1]) {
      const digest = createHash("sha256").update(body(index)).digest("hex");
      assert.deepEqual(reader.restore(digest), Buffer.from(body(index)));
    }
    assert.equal(lost.length, 1, "the deletion is a loss alert, whatever equal bytes Sync brought elsewhere");
    assert.ok([...reader.entries({ path: destination })].every(entry => !entry.fromPath), "no rename is inferred from equal bytes");
    assert.equal([...reader.disappearances({ path: source })].length, 1, "the alert is kept through the 45 days");
  } finally { reader.close(); }
  console.log(JSON.stringify({ count, journalBytes, retainedJournalBytes, baseline, cold, unchanged, changed, moveMs }));
}, { expectedVersion, appAsar, withoutNode: true, offscreen: true, prepareVault, manualClock: true });
