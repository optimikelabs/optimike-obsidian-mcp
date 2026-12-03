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

async function activate(evaluate, held = false, holdsFence = false) {
  return evaluate(async ({ id, held, holdsFence }) => {
    if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
    await app.plugins.loadManifests();
    await app.plugins.loadPlugin(id);
    const plugin = app.plugins.plugins[id];
    let begin;
    let ready;
    let fenceHeld;
    window.startupFenceHeld = new Promise(resolve => { fenceHeld = resolve; });
    const began = new Promise(resolve => { begin = resolve; });
    window.startupReady = new Promise(resolve => { ready = resolve; });
    const receive = plugin.onWorkerMessage;
    plugin.onWorkerMessage = function (message) {
      if (message.type === "fixture-startup-held") return begin();
      if (message.type === "fixture-fence-held") {
        fenceHeld();
        begin();
        return;
      }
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
    if (holdsFence) plugin.send({ type: "fixture-observe-fence" });
    await began;
  }, { id: pluginId, held, holdsFence });
}

async function nativeWrite({ evaluate, vault, mark }, enabled, { held = false, stallPreimage = false, text = typed } = {}) {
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
  const result = await evaluate(async ({ id, text, stallPreimage }) => {
    const plugin = app.plugins.plugins[id];
    const view = window.fixtureStartupView;
    journalFixture.type(view.editor, text);
    const readyAtRequest = !!plugin?.directory;
    const original = plugin?.stageSnapshot;
    const lateRead = stallPreimage && Promise.withResolvers();
    if (lateRead) {
      plugin.stageSnapshot = function (read) {
        plugin.stageSnapshot = original;
        return original.call(this, async reserve => {
          await lateRead.promise;
          return read(reserve);
        });
      };
    }
    const clock = window.require("node:perf_hooks").performance;
    const start = clock.now();
    try { await view.save(); }
    finally {
      if (lateRead) {
        plugin.stageSnapshot = original;
        lateRead.resolve();
      }
    }
    return { diskMs: clock.now() - start, readyAtRequest, readyAfterSave: !!plugin?.directory };
  }, { id: pluginId, text, stallPreimage });
  assert.equal(await readFile(join(vault, "Example.md"), "utf8"), text);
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
      return { worker, original };
    },
  };
}

async function unknownPreimage() {
  const fixture = stalledStartup();
  const originalText = "Initial\n";
  await desktop(exe, async session => {
    const { evaluate, mark, stop } = session;
    // The late read gets the old journaled bytes only because the editor
    // wrote them over the unobserved external edit.
    const result = await nativeWrite(session, true, { held: true, stallPreimage: true, text: originalText });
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
    assert.match(shown, /backups|sauvegardes/i);
    assert.doesNotMatch(shown, /\bSync\b/);
    mark("show and handle only the preimage incidents visible in the review");
    const resultOfReview = await evaluate(async id => {
      const plugin = app.plugins.plugins[id];
      plugin.french = () => true;
      const path = "Example.md";
      const group = () => plugin.lossNotices.get(path);
      const incidents = () => [...group().findings.values()];
      const firstNotice = group().notice;
      const first = incidents()[0].seq;
      const view = window.fixtureStartupView;
      const fs = window.require("node:fs");
      const filename = app.vault.adapter.getFullPath(path);
      const submit = plugin.submit;
      plugin.submit = function (entry, bytes, ...rest) {
        // Model the external write whose filesystem notification has not
        // reached the journal. Keep the native editor write and read hooks.
        if (entry.path === path && entry.origin === "external" && !entry.gapOnly) {
          bytes?.release?.();
          return;
        }
        return submit.call(this, entry, bytes, ...rest);
      };
      async function overwrite(outside, inside, expectedCount) {
        await journalFixture.advance(1_000);
        const old = incidents().at(-1).seq;
        const notified = journalFixture.event(plugin.receipts, "disappearance-notified",
          message => Array.from(message.sequences).some(seq => seq > old));
        const stage = plugin.stageSnapshot;
        const gate = Promise.withResolvers();
        plugin.stageSnapshot = function (read) {
          if (!new Error().stack.includes("prepareWritePreimage")) return stage.call(this, read);
          plugin.stageSnapshot = stage;
          return stage.call(this, async reserve => {
            await gate.promise;
            return read(reserve);
          });
        };
        journalFixture.type(view.editor, inside);
        fs.writeFileSync(filename, outside);
        try { await view.save(); }
        finally { plugin.stageSnapshot = stage; gate.resolve(); }
        await notified;
        if (incidents().length !== expectedCount) throw new Error("Missing incident for " + outside);
        return incidents().at(-1).seq;
      }
      const second = await overwrite("Externe 1 bis\n", "Local 1 bis\n", 2);
      const refreshedNotice = group().notice !== firstNotice;
      const notice = group().notice.noticeEl;
      const header = notice.querySelector("strong").textContent;
      const lastDate = notice.querySelector("p").textContent;
      const dates = [...notice.querySelectorAll("li")].map(li => li.textContent);
      notice.querySelector("button").click();
      const contents = plugin.lossReview.contentEl;
      const buttons = [...contents.querySelectorAll("button")];
      const displayed = [...contents.querySelectorAll("li")].map(li => li.textContent);
      const third = await overwrite("Externe 1 ter\n", "Local 1 ter\n", 3);
      if (!buttons[0]?.isConnected || contents.querySelectorAll("li").length !== 2) {
        throw new Error("The new incident must not silently change the open review");
      }
      buttons[0].click();
      const remaining = await journalFixture.until(() => {
        const open = incidents().map(finding => finding.seq);
        return open.length === 1 && open[0] === third && open;
      });
      return { header, lastDate, dates, displayed, refreshedNotice,
        buttons: buttons.map(button => button.textContent), first, second, third, remaining };
    }, pluginId);
    assert.equal(resultOfReview.header, "Example.md · 2 alertes de sauvegarde");
    assert.equal(resultOfReview.refreshedNotice, true);
    assert.equal(new Set(resultOfReview.dates).size, 2);
    assert.equal(resultOfReview.lastDate, resultOfReview.dates.at(-1));
    assert.deepEqual(resultOfReview.displayed, resultOfReview.dates);
    assert.deepEqual(resultOfReview.buttons, ["Marquer comme traitée"]);
    assert.deepEqual(resultOfReview.remaining, [resultOfReview.third]);
    await stop("quit");
    const reader = openReader(directory);
    try {
      const saves = [...reader.entries({ path: "Example.md" })].filter(entry => entry.origin === "editor-save");
      assert.equal(saves.length, 4);
      assert.deepEqual(reader.restore(saves.at(-1).sha256), Buffer.from("Local 1 ter\n"));
      assert.equal(reader.restore(createHash("sha256").update(outside).digest("hex")), null);
      const alerts = [...reader.disappearances({ path: "Example.md" })];
      assert.deepEqual(alerts.map(alert => alert.seq), [resultOfReview.first, resultOfReview.second, resultOfReview.third]);
      assert.ok(alerts.every(alert => alert.reasonCode === "preimage-unknown" && alert.sha256 === null && alert.notifiedAt));
      assert.deepEqual(alerts.filter(alert => !alert.resolvedAt).map(alert => alert.seq), [resultOfReview.third]);
    } finally { reader.close(); }
    console.log(JSON.stringify({ kind: "unknown-preimage", diskMs: result.diskMs, noticeVisible: true, persisted: true, incidentsNotified: 3, stillOpen: 1 }));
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
    const { worker, original } = seeded;
    // The test releases the real reply only after observing that the worker
    // has intercepted it. Advancing its clock crosses the former deadline.
    await writeFile(worker, [
      'if (!require("node:worker_threads").isMainThread) {',
      '  const port = require("node:worker_threads").parentPort;',
      '  const post = port.postMessage;',
      '  const on = port.on;',
      '  let fence, release, observing = false;',
      '  port.postMessage = function (msg, ...args) {',
      '    if (msg.type === "disk-check-fence" && msg.path === "Example.md") fence = msg.id;',
      '    return post.call(this, msg, ...args);',
      '  };',
      '  port.on = function (type, listener) {',
      '    if (type !== "message") return on.call(this, type, listener);',
      '    return on.call(this, type, msg => {',
      '      if (msg.type === "fixture-release-fence") release();',
      '      else if (msg.type === "fixture-observe-fence") {',
      '        observing = true;',
      '        if (release) port.postMessage({ type: "fixture-fence-held" });',
      '      }',
      '      else if (msg.type === "disk-check-fence" && msg.id === fence) {',
      '        release = () => listener(msg);',
      '        if (observing) port.postMessage({ type: "fixture-fence-held" });',
      '      } else listener(msg);',
      '    });',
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
      await activate(evaluate, false, true);
      await evaluate(() => window.startupFenceHeld);
      await evaluate(() => journalFixture.advance(5_000));
      assert.equal(await evaluate(id => !!app.plugins.plugins[id].directory, pluginId), false);
      await evaluate(id => app.plugins.plugins[id].send({ type: "fixture-release-fence" }), pluginId);
      const directory = await evaluate(() => window.startupReady);
      assert.equal(directory, join(local, pluginId, vaultIdFor(vault)));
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
