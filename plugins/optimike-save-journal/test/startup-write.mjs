import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { desktop } from "./desktop-harness.mjs";
import { count, pluginId, prepareVault, title, totalBytes } from "./startup-fixture.mjs";

const [exe, expectedVersion, appAsar, previous, candidate, repetitions = "2", recoveryRuns = "1", recoveryNotes = "9000"] = process.argv.slice(2);
if (!candidate || !/^[0-3]$/.test(repetitions) || !/^(?:[1-9]|10)$/.test(recoveryRuns) ||
    !["32", "9000"].includes(recoveryNotes)) {
  throw new Error("Pass the Desktop fixture, both plugin directories, and optional benchmark and recovery repetitions");
}
const require = createRequire(import.meta.url);
const { openReader } = require(join(resolve(candidate), "reader.cjs"));
const { vaultIdFor } = require(join(resolve(candidate), "paths.cjs"));
const typed = "Synthetic text saved while the startup check is running.\n";
const digest = createHash("sha256").update(typed).digest("hex");
const outside = "External edit before startup\n";

async function activate(evaluate, held = false) {
  return evaluate(async ({ id, held }) => {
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
      if (message.type === "fixture-startup-held") return begin();
      receive.call(this, message);
      if (message.type === "startup-progress" && !held) begin();
      if (message.type === "ready") {
        begin();
        ready(message.directory);
      }
    };
    if (plugin.directory) {
      begin();
      ready(plugin.directory);
    }
    if (held) plugin.send({ type: "fixture-observe-startup" });
    await began;
  }, { id: pluginId, held });
}

async function nativeWrite({ evaluate, vault, mark }, enabled, { held = false, stallPreimage = false } = {}) {
  await evaluate(async () => {
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(app.vault.getFileByPath("Example.md"), { active: true });
    const view = window.fixtureStartupView = leaf.view;
    view.requestSave = () => { view.dirty = true; };
  });
  if (enabled) {
    mark("first startup progress");
    await activate(evaluate, held);
  }
  mark("native editor save");
  const result = await evaluate(async ({ id, typed, stallPreimage }) => {
    const plugin = app.plugins.plugins[id];
    const view = window.fixtureStartupView;
    view.editor.setValue(typed);
    const readyAtRequest = !!plugin?.directory;
    const original = plugin?.stageSnapshot;
    if (stallPreimage) {
      plugin.stageSnapshot = function () {
        plugin.stageSnapshot = original;
        return { result: new Promise(() => {}), release() {} };
      };
    }
    const clock = window.require("node:perf_hooks").performance;
    const start = clock.now();
    try { await view.save(); }
    finally { if (stallPreimage) plugin.stageSnapshot = original; }
    return { diskMs: clock.now() - start, readyAtRequest, readyAfterSave: !!plugin?.directory };
  }, { id: pluginId, typed, stallPreimage });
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

function stalledStartup() {
  const fixture = options(candidate);
  return {
    ...fixture,
    manualClock: true,
    async prepareVault(vault, state, { external = false } = {}) {
      await prepareVault(vault, state, previous, { watchedExample: true, notes: Number(recoveryNotes) });
      if (external) await writeFile(join(vault, "Example.md"), outside);
      const worker = join(state.pluginDir, "worker.cjs");
      const original = await readFile(worker, "utf8");
      const stalled = JSON.stringify(join(vault, title(16)));
      await writeFile(worker, [
        'if (!require("node:worker_threads").isMainThread) {',
        '  const fs = require("node:fs/promises");',
        '  const port = require("node:worker_threads").parentPort;',
        '  const resolve = fs.realpath;',
        '  const gate = Promise.withResolvers();',
        '  const reached = Promise.withResolvers();',
        '  const on = port.on;',
        '  port.on = function (type, listener) {',
        '    if (type !== "message") return on.call(this, type, listener);',
        '    return on.call(this, type, message => {',
        '      if (message.type === "fixture-resume-startup") gate.resolve();',
        '      else if (message.type === "fixture-observe-startup") {',
        '        reached.promise.then(() => port.postMessage({ type: "fixture-startup-held" }));',
        '      } else listener(message);',
        '    });',
        '  };',
        '  fs.realpath = async (name, ...args) => {',
        '    if (name === ' + stalled + ') { reached.resolve(); await gate.promise; }',
        '    return resolve(name, ...args);',
        '  };',
        '}',
        original,
      ].join("\n"));
      return { worker, original, witness: join(state.pluginDir, "slow-reply-observed") };
    },
  };
}

async function unknownPreimage() {
  const fixture = stalledStartup();
  await desktop(exe, async session => {
    const { evaluate, mark, stop } = session;
    const result = await nativeWrite(session, true, { held: true, stallPreimage: true });
    assert.equal(result.readyAfterSave, false);
    mark("persist and show the note-specific unknown preimage alert");
    await evaluate(id => app.plugins.plugins[id].send({ type: "fixture-resume-startup" }), pluginId);
    const directory = await evaluate(() => window.startupReady);
    const shown = await evaluate(id => journalFixture.until(() => {
      const group = app.plugins.plugins[id].lossNotices.get("Example.md");
      const finding = group && [...group.findings.values()].find(f => f.reasonCode === "preimage-unknown");
      return finding && group.notice.noticeEl.isConnected && group.notice.noticeEl.textContent;
    }), pluginId);
    assert.match(shown, /Example\.md/);
    assert.match(shown, /Sync/);
    await stop("quit");
    const reader = openReader(directory);
    try {
      assert.deepEqual(reader.restore(digest), Buffer.from(typed));
      assert.equal(reader.restore(createHash("sha256").update(outside).digest("hex")), null);
      const [alert] = [...reader.disappearances({ path: "Example.md" })];
      assert.equal(alert.reasonCode, "preimage-unknown");
      assert.equal(alert.sha256, null);
      assert.ok(!alert.resolvedAt);
    } finally { reader.close(); }
    console.log(JSON.stringify({ kind: "unknown-preimage", diskMs: result.diskMs, noticeVisible: true, persisted: true }));
  }, { ...fixture, prepareVault: (vault, state) => fixture.prepareVault(vault, state, { external: true }) });
}

async function interrupted(mode, iteration) {
  const fixture = stalledStartup();
  let seeded;
  await desktop(exe, async session => {
    const result = await nativeWrite(session, true, { held: true });
    assert.equal(result.readyAfterSave, false, "save finished while the startup worker was stalled");
    session.mark(mode + " before the worker can acknowledge a copy");
    await session.stop(mode);
    assert.equal(await readFile(join(session.vault, "Example.md"), "utf8"), typed);
    // Expire the original fence's one-second budget before delivering its
    // request. The renderer still responds normally to the real request.
    const { worker, original, witness } = seeded;
    await writeFile(worker, [
      'if (!require("node:worker_threads").isMainThread) {',
      '  const port = require("node:worker_threads").parentPort;',
      '  const post = port.postMessage;',
      '  port.postMessage = function (msg, ...args) {',
      '    if (msg.type === "disk-check-fence" && msg.path === "Example.md") {',
      '      require("node:test").mock.timers.tick(1001);',
      '      require("node:fs").writeFileSync(' + JSON.stringify(witness) + ', "delayed");',
      '    }',
      '    return post.call(this, msg, ...args);',
      '  };',
      '}',
      original,
    ].join("\n"));
    console.log(JSON.stringify({ kind: "interrupted", mode, iteration, ...result }));
  }, {
    ...fixture,
    prepareVault: async (vault, state) => { seeded = await fixture.prepareVault(vault, state); },
    reopen: async ({ evaluate, stop, vault, local, mark }) => {
      mark("startup recovery on the same vault with a delayed renderer reply");
      await activate(evaluate);
      const directory = await evaluate(() => window.startupReady);
      assert.equal(directory, join(local, pluginId, vaultIdFor(vault)));
      assert.equal(await readFile(seeded.witness, "utf8"), "delayed");
      await stop("quit");
      const reader = openReader(directory);
      try {
        assert.deepEqual(reader.restore(digest), Buffer.from(typed));
        console.log(JSON.stringify({ kind: "recovered", mode, iteration, sameBytes: true }));
      } finally { reader.close(); }
    },
  });
}

const selectedCase = process.env.SAVE_JOURNAL_STARTUP_CASE;
if (!selectedCase) await unknownPreimage();
const modes = selectedCase === "crash" ? ["crash"] : ["crash", "quit"];
for (let iteration = 1; iteration <= Number(recoveryRuns); iteration++) {
  for (const mode of modes) await interrupted(mode, iteration);
}
for (let run = 0; run < Number(repetitions); run++) {
  const arms = [["control", candidate], ["previous", previous], ["candidate", candidate]];
  if (run % 2) arms.reverse();
  for (const [label, source] of arms) await measure(label, source);
}
