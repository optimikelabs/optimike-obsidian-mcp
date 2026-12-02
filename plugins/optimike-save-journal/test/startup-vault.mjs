import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { desktop } from "./desktop-harness.mjs";

const [exe, expectedVersion, appAsar, base, candidate, repetitions = "1", previous] = process.argv.slice(2);
if (!candidate || !/^[1-3]$/.test(repetitions)) throw new Error("Pass the Desktop fixture, baseline and candidate plugin directories and 1 to 3 repetitions");
const require = createRequire(import.meta.url);
const { openJournal, DB_NAME } = require(join(resolve(base), "store.cjs"));
const { vaultIdFor } = require(join(resolve(base), "paths.cjs"));
const pluginId = "optimike-save-journal";
const profileStartup = process.env.SAVE_JOURNAL_STARTUP_PROFILE === "1";
const count = 9_000;
const recent = 2_250;
const changed = recent - 1;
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

async function prepareVault(vault, { local, pluginDir }) {
  if (profileStartup) {
    await copyFile(new URL("./startup-profile.cjs", import.meta.url), join(pluginDir, "startup-profile.cjs"));
    const worker = join(pluginDir, "worker.cjs");
    const source = await readFile(worker, "utf8");
    await writeFile(worker, 'if (!require("node:worker_threads").isMainThread) require("./startup-profile.cjs");\n' + source);
  }
  // Seed the same durable editor receipts and exact note bytes in both arms
  // using the base schema. This models an existing vault at plugin activation.
  for (const folder of folders) await mkdir(join(vault, folder));
  for (let i = 0; i < count; i += 16) {
    await Promise.all(Array.from({ length: Math.min(16, count - i) }, (_, offset) => {
      const index = i + offset;
      const bytes = markdown(index);
      if (index === changed) bytes.write("# External change");
      return writeFile(join(vault, title(index)), bytes);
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

const p95 = values => Math.round([...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]);

async function typing(evaluate, send) {
  const values = [];
  for (let i = 0; i < 16; i++) {
    const start = performance.now();
    await send("Input.insertText", { text: "a" });
    values.push(performance.now() - start);
  }
  assert.ok(await evaluate(() => window.startupView.editor.getValue().includes("a".repeat(16))));
  return p95(values);
}

async function measure(label, repo) {
  await desktop(exe, async ({ evaluate, send, mark }) => {
    mark("measure typing and a real editor save during startup");
    await evaluate(async () => {
      const leaf = app.workspace.getLeaf(false);
      await leaf.openFile(app.vault.getFileByPath("Example.md"), { active: true });
      window.startupView = leaf.view;
      leaf.view.requestSave = () => { leaf.view.dirty = true; };
      leaf.view.editor.focus();
    });
    const typingIdleP95Ms = await typing(evaluate, send);
    const before = cpuSample();
    await evaluate(async ({ id, changed }) => {
      if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
      await app.plugins.loadManifests();
      if (app.plugins.plugins[id]) throw new Error("Fixture activated before timing");
      const view = window.startupView;
      view.editor.setValue("Startup capture: \n");
      view.editor.setCursor({ line: 0, ch: view.editor.getLine(0).length });
      const start = performance.now();
      await app.plugins.loadPlugin(id);
      const plugin = app.plugins.plugins[id];
      let progress, alarm, pruned;
      const profile = {};
      const progressSeen = new Promise(resolve => { progress = resolve; });
      const alertShown = new Promise(resolve => { alarm = resolve; });
      const startupPruned = new Promise(resolve => { pruned = resolve; });
      let readyMs;
      const receive = plugin.onWorkerMessage;
      plugin.onWorkerMessage = function (message) {
        receive.call(this, message);
        if (message.type === "startup-progress") progress();
        if (message.type === "ready") {
          readyMs = performance.now() - start;
          progress();
        }
        if (message.startupProfile) profile[message.type] = message.startupProfile;
        if (message.type === "retention-status" && message.purged !== undefined) pruned();
        if (message.type === "disappearances" && message.findings.some(f => f.path === changed)) {
          alarm({ at: performance.now() - start, visible: plugin.lossNotices.get(changed)?.notice.noticeEl.isConnected });
        }
      };
      window.startupFixture = {
        plugin, alertShown, startupPruned, profile, readyTime: () => readyMs,
      };
      await progressSeen;
    }, { id: pluginId, changed: title(changed) });
    const typingDuringStartupP95Ms = await typing(evaluate, send);
    mark(label + " editor write waiting for startup reconciliation");
    const save = await evaluate(async () => {
      const fixture = window.startupFixture;
      const { plugin } = fixture;
      const view = window.startupView;
      const wasReadyWhenSaveStarted = !!plugin.directory;
      const digest = window.require("node:crypto").createHash("sha256").update(view.editor.getValue()).digest("hex");
      const start = performance.now();
      fixture.durable = journalFixture.event(plugin.receipts, "durable",
        ({ entry }) => entry.path === "Example.md" && entry.origin === "editor-save" && entry.sha256 === digest)
        .then(() => performance.now() - start);
      await view.save();
      return { wasReadyWhenSaveStarted, savedMs: performance.now() - start };
    });
    mark(label + " exact durable editor receipt and visible startup alert");
    const evidence = await evaluate(async () => {
      const { durable, alertShown } = window.startupFixture;
      const [durableMs, alert] = await Promise.all([durable, alertShown]);
      return { durableMs, alert };
    });
    mark(label + " startup purge and worker close");
    const closed = await evaluate(async ({ id, baseline }) => {
      const { plugin, startupPruned, profile, readyTime } = window.startupFixture;
      if (!baseline) await startupPruned;
      const directory = plugin.directory;
      await app.plugins.disablePlugin(id);
      await plugin.stopped;
      return { elapsedMs: readyTime(), directory, profile, visibleDocument: document.visibilityState === "visible" };
    }, { id: pluginId, baseline: label === "base" });
    const state = { ...save, ...evidence, ...closed };
    assert.ok(!state.wasReadyWhenSaveStarted, "the native save started during reconciliation");
    assert.ok(state.alert.visible, "startup found the unobserved disappearance");
    const after = cpuSample();
    const db = new DatabaseSync(join(state.directory, DB_NAME), { readOnly: true });
    try {
      const { count: saves } = db.prepare(
        "SELECT COUNT(*) AS count FROM entries WHERE origin = 'editor-save' AND path <> 'Example.md'").get();
      assert.equal(saves, label === "base" ? recent : count);
      const journalBytes = (await stat(join(state.directory, DB_NAME))).size;
      console.log(JSON.stringify({ label, fixture: count, corpusBytes: totalBytes, recent, saves,
        readyMs: Math.round(state.elapsedMs), journalBytes, typingIdleP95Ms, typingDuringStartupP95Ms,
        savedMs: Math.round(state.savedMs), durableMs: Math.round(state.durableMs),
        alertMs: Math.round(state.alert.at), profile: state.profile, visibleDocument: state.visibleDocument,
        cpuPercent: Math.round(100 * (1 - (after.idle - before.idle) / (after.all - before.all))) }));
    } finally { db.close(); }
  }, { expectedVersion, appAsar, withoutNode: true, offscreen: true, autoEnable: false, prepareVault,
    pluginSource: resolve(repo) });
}

for (let run = 0; run < Number(repetitions); run++) {
  const arms = [["candidate", candidate], ...(previous ? [["previous", previous]] : []), ["base", base]];
  if (run % 2) arms.reverse();
  for (const [label, repo] of arms) await measure(label, repo);
}
