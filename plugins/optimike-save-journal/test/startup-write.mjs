import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { desktop } from "./desktop-harness.mjs";
import { count, pluginId, prepareVault, title, totalBytes } from "./startup-fixture.mjs";

const [exe, expectedVersion, appAsar, previous, candidate, repetitions = "2"] = process.argv.slice(2);
if (!candidate || !/^[1-3]$/.test(repetitions)) throw new Error("Pass the Desktop fixture and both plugin directories");
const require = createRequire(import.meta.url);
const { openReader } = require(join(resolve(candidate), "reader.cjs"));
const { vaultIdFor } = require(join(resolve(candidate), "paths.cjs"));
const typed = "Synthetic text saved while the startup check is running.\n";
const digest = createHash("sha256").update(typed).digest("hex");

async function activate(evaluate) {
  return evaluate(async id => {
    if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
    await app.plugins.loadManifests();
    await app.plugins.loadPlugin(id);
    const plugin = app.plugins.plugins[id];
    let begin;
    let ready;
    const began = new Promise(resolve => { begin = resolve; });
    window.startupReady = new Promise(resolve => { ready = resolve; });
    const receive = plugin.onWorkerMessage;
    plugin.onWorkerMessage = function (message) {
      receive.call(this, message);
      if (message.type === "startup-progress") begin();
      if (message.type === "ready") {
        begin();
        ready(message.directory);
      }
    };
    if (plugin.directory) {
      begin();
      ready(plugin.directory);
    }
    await began;
  }, pluginId);
}

async function nativeWrite({ evaluate, vault, mark }, enabled) {
  await evaluate(async () => {
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(app.vault.getFileByPath("Example.md"), { active: true });
    const view = window.fixtureStartupView = leaf.view;
    view.requestSave = () => { view.dirty = true; };
  });
  if (enabled) {
    mark("first startup progress");
    await activate(evaluate);
  }
  mark("native editor save");
  const result = await evaluate(async ({ id, typed }) => {
    const plugin = app.plugins.plugins[id];
    const view = window.fixtureStartupView;
    view.editor.setValue(typed);
    const readyAtRequest = !!plugin?.directory;
    const start = performance.now();
    await view.save();
    return { diskMs: performance.now() - start, readyAtRequest, readyAfterSave: !!plugin?.directory };
  }, { id: pluginId, typed });
  assert.equal(await readFile(join(vault, "Example.md"), "utf8"), typed);
  assert.equal(result.readyAtRequest, false);
  return { ...result, diskMs: Math.round(result.diskMs * 10) / 10 };
}

function options(pluginSource) {
  return { expectedVersion, appAsar, withoutNode: true, offscreen: true, autoEnable: false,
    pluginSource: resolve(pluginSource), prepareVault: (vault, state) => prepareVault(vault, state, previous, { watchedExample: true }) };
}

async function measure(label, source) {
  await desktop(exe, async session => {
    const result = await nativeWrite(session, label !== "control");
    console.log(JSON.stringify({ kind: "measure", label, count, corpusBytes: totalBytes, ...result }));
    if (label !== "control") await session.evaluate(() => window.startupReady);
  }, { ...options(source), install: label !== "control" });
}

async function interrupted(mode) {
  const fixture = options(candidate);
  let workerFile;
  let original;
  await desktop(exe, async session => {
    const result = await nativeWrite(session, true);
    assert.equal(result.readyAfterSave, false, "save finished while the startup worker was stalled");
    session.mark(mode + " before the worker can acknowledge a copy");
    await session.stop(mode);
    assert.equal(await readFile(join(session.vault, "Example.md"), "utf8"), typed);
    // Keep the vault and journal from that process. Remove only the injected
    // stall before the harness relaunches the same isolated Obsidian profile.
    await writeFile(workerFile, original);
    console.log(JSON.stringify({ kind: "interrupted", mode, ...result }));
  }, {
    ...fixture,
    prepareVault: async (vault, state) => {
      await fixture.prepareVault(vault, state);
      workerFile = join(state.pluginDir, "worker.cjs");
      original = await readFile(workerFile, "utf8");
      const stalled = JSON.stringify(join(vault, title(16)));
      await writeFile(workerFile, [
        'if (!require("node:worker_threads").isMainThread) {',
        '  const fs = require("node:fs/promises");',
        '  const resolve = fs.realpath;',
        '  fs.realpath = (name, ...args) => name === ' + stalled + ' ? new Promise(() => {}) : resolve(name, ...args);',
        '}',
        original,
      ].join("\n"));
    },
    reopen: async ({ evaluate, stop, vault, local, mark }) => {
      mark("startup recovery on the same vault");
      await activate(evaluate);
      const directory = await evaluate(() => window.startupReady);
      assert.equal(directory, join(local, pluginId, vaultIdFor(vault)));
      await stop("quit");
      const reader = openReader(directory);
      try {
        assert.deepEqual(reader.restore(digest), Buffer.from(typed));
        console.log(JSON.stringify({ kind: "recovered", mode, sameBytes: true }));
      } finally { reader.close(); }
    },
  });
}

for (const mode of ["crash", "quit"]) await interrupted(mode);
for (let run = 0; run < Number(repetitions); run++) {
  const arms = [["control", candidate], ["previous", previous], ["candidate", candidate]];
  if (run % 2) arms.reverse();
  for (const [label, source] of arms) await measure(label, source);
}
