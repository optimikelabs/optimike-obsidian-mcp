import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { desktop } from "./desktop-harness.mjs";

const [exe, expectedVersion, appAsar, base, candidate, repetitions = "1"] = process.argv.slice(2);
if (!candidate || !/^[1-3]$/.test(repetitions)) throw new Error("Pass the Desktop fixture, baseline and candidate plugin directories and 1 to 3 repetitions");
const require = createRequire(import.meta.url);
const { openJournal, DB_NAME } = require(join(resolve(base), "store.cjs"));
const { vaultIdFor } = require(join(resolve(base), "paths.cjs"));
const pluginId = "optimike-save-journal";
const count = 9_000;
const recent = 2_250;
const totalBytes = 94 * 1024 * 1024;
const day = 86_400_000;
const folders = Array.from({ length: 300 }, (_, i) => "Folder " + i);
const title = i => folders[i % folders.length] + "/Note " + i + ".md";
const rest = totalBytes - 100 * 256 * 1024 - 900 * 24 * 1024;

function markdown(i) {
  const size = i < 100 ? 256 * 1024 : i < 1_000 ? 24 * 1024
    : Math.floor(rest / 8_000) + Number(i - 1_000 < rest % 8_000);
  const bytes = Buffer.alloc(size, "A synthetic project note with a paragraph of ordinary Markdown text.\n\n");
  bytes.write("# Fixture note " + i + "\n\n");
  return bytes;
}

async function prepareVault(vault, { local }) {
  // Seed the same durable editor receipts and exact note bytes in both arms
  // using the base schema. This models an existing vault at plugin activation.
  for (const folder of folders) await mkdir(join(vault, folder));
  for (let i = 0; i < count; i += 16) {
    await Promise.all(Array.from({ length: Math.min(16, count - i) }, (_, offset) => {
      const index = i + offset;
      return writeFile(join(vault, title(index)), markdown(index));
    }));
  }
  const now = Date.now();
  const root = join(local, pluginId);
  const journal = openJournal({ root, vault, syncRoots: [], now: () => now });
  const directory = journal.directory;
  journal.close();
  const db = new DatabaseSync(join(directory, DB_NAME));
  const device = new DatabaseSync(join(root, "device.sqlite"));
  try {
    const { id, actorId } = device.prepare("SELECT id, actorId FROM device").get();
    const vaultId = vaultIdFor(vault);
    const add = db.prepare(`INSERT INTO entries
      (seq, deviceId, vaultId, path, savedAt, capturedMs, sha256, size, origin, event, actorId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'editor-save', 'modify', ?)`);
    const head = db.prepare("INSERT INTO heads VALUES (?, ?)");
    const blob = db.prepare("INSERT INTO blobs VALUES (?, ?)");
    db.exec("BEGIN IMMEDIATE");
    let storedBytes = 0;
    for (let i = 0; i < count; i++) {
      const bytes = markdown(i);
      storedBytes += bytes.length;
      const digest = createHash("sha256").update(bytes).digest("hex");
      const captured = now - (i < recent ? 10 : 60) * day;
      blob.run(digest, bytes);
      head.run(title(i), digest);
      add.run(i + 1, id, vaultId, title(i), new Date(captured).toISOString(), captured, digest, bytes.length, actorId);
    }
    assert.equal(storedBytes, totalBytes);
    db.exec("COMMIT");
    device.prepare("UPDATE device SET seq = ?").run(count);
  } finally { db.close(); device.close(); }
}

function cpuSample() {
  const times = cpus().map(cpu => cpu.times);
  return { idle: times.reduce((sum, t) => sum + t.idle, 0),
    all: times.reduce((sum, t) => sum + Object.values(t).reduce((a, b) => a + b, 0), 0) };
}

async function measure(label, repo) {
  await desktop(exe, async ({ evaluate, mark }) => {
    mark("activate the plugin and wait for startup reconciliation");
    const before = cpuSample();
    const state = await evaluate(async id => {
      if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
      await app.plugins.loadManifests();
      if (app.plugins.plugins[id]) throw new Error("Fixture activated before timing");
      const start = performance.now();
      await app.plugins.loadPlugin(id);
      const plugin = app.plugins.plugins[id];
      await plugin.initialDiskCheck;
      if (!plugin.directory) throw new Error(plugin.indicator.title);
      return { elapsedMs: performance.now() - start, directory: plugin.directory };
    }, pluginId);
    const after = cpuSample();
    const db = new DatabaseSync(join(state.directory, DB_NAME), { readOnly: true });
    try {
      const { count: saves } = db.prepare("SELECT COUNT(*) AS count FROM entries WHERE origin = 'editor-save'").get();
      assert.equal(saves, label === "base" ? recent : count);
      const journalBytes = (await stat(join(state.directory, DB_NAME))).size;
      console.log(JSON.stringify({ label, fixture: count, corpusBytes: totalBytes, recent, saves,
        readyMs: Math.round(state.elapsedMs), journalBytes,
        cpuPercent: Math.round(100 * (1 - (after.idle - before.idle) / (after.all - before.all))) }));
    } finally { db.close(); }
  }, { expectedVersion, appAsar, withoutNode: true, offscreen: true, autoEnable: false, prepareVault,
    pluginSource: resolve(repo) });
}

for (let run = 0; run < Number(repetitions); run++) {
  const arms = [["base", base], ["candidate", candidate]];
  if (run % 2) arms.reverse();
  for (const [label, repo] of arms) await measure(label, repo);
}
