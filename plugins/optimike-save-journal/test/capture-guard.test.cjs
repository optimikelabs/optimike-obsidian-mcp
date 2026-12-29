// Layers of the capture hooks (capture.cjs, replace()). A repair puts a new layer over what is there, and
// each layer calls only the method it was put over: a wrapper another plugin put over an older layer goes
// down through it, never back up. An older layer lets through, once, the call a newer layer accounts for;
// any other call that reaches it (a wrapper's own write) gets its own capture and preimage.
// The agent gate and the capture hooks are installed and repaired in main.js order (gate, then hooks), as
// in the HIGH-1 test of journal.test.cjs.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { test } = require("node:test");
const { installAgentGate, installNativeCapture, AGENT_WRITES_SUSPENDED } = require("../capture.cjs");

const REASON = "the save journal is full: a capture or a check could not be recorded";

// A vault on a real temporary folder, a capture stub that keeps what the hooks submit, and helpers.
// `under` installs what another plugin put on the adapter before the journal.
function harness(t, notes = { "Note.md": "Original.\n" }, under) {
  // Each write reads its preimage within a 100 ms budget, measured with performance.now() and a timer.
  // The test owns both and never advances them: a slow disk read cannot turn a linked capture into an
  // unlinked one. The budget is not the subject here; journal.test.cjs drives it on purpose.
  t.mock.method(performance, "now", () => 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-guard-"));
  t.after(() => {
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-guard-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const root = path.join(dir, "vault");
  for (const [name, text] of Object.entries(notes)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  // Writes that reached the disk, by path from the temporary folder. A queued fault fails the next write.
  const disk = [];
  const faults = [];
  const fsPromises = {
    async writeFile(filename, text, options) {
      const fault = faults.shift();
      if (fault) throw fault;
      await fsp.mkdir(path.dirname(filename), { recursive: true });
      await fsp.writeFile(filename, text, options);
      disk.push([path.relative(dir, filename).split(path.sep).join("/"), text]);
    },
  };
  const file = { path: "Note.md" };
  const adapter = {
    files: Object.fromEntries(Object.keys(notes).map(name => [name, { type: "file" }])),
    fsPromises,
    getBasePath: () => root,
    getFullPath: name => path.join(root, name),
    write(name, text) { return this.fsPromises.writeFile(this.getFullPath(name), text); },
  };
  const vault = { adapter, configDir: ".obsidian", modify: (target, data) => adapter.write(target.path, data),
    create: (name, data) => adapter.write(name, data) };
  class View {
    constructor() { this.app = { vault }; this.file = file; this.data = ""; }
    setViewData(data) { this.data = data; }
    getViewData() { return this.data; }
    save() { return vault.modify(this.file, this.getViewData()); }
  }
  under?.(adapter);

  const refused = [];
  const gate = installAgentGate(vault, undefined, { suspended: () => REASON, onRefused: refusal => refused.push(refusal) });
  const submitted = [];
  const failures = [];
  let degraded = 0;
  let repairs = 0;
  let ids = 0;
  const hooks = installNativeCapture(vault, View.prototype, {
    // The real read of the hooks, on the real file: a preimage is what the disk held before the write.
    snapshot: read => ({ result: read(() => {}).then(value => ({ value }), error => ({ error })), release() {} }),
    submit(entry, bytes) {
      const id = "capture-" + ++ids;
      submitted.push({ id, entry, bytes });
      return id;
    },
    failed: message => failures.push(message),
    degraded: () => { degraded++; },
    repairHooks: () => { repairs++; return false; },
  }, { runAsyncLinkUpdate: callback => callback([]) });
  t.after(() => { hooks.uninstall(); gate.uninstall(); });

  // What the hooks submitted since the last call: each preimage, and each capture with the preimage it
  // links to ("unlinked" when the note did not exist).
  async function journal() {
    const preimages = new Map();
    const result = [];
    for (const { id, entry, bytes } of submitted.splice(0)) {
      if (entry.gapOnly) {
        const { value, error } = await bytes.result;
        assert.equal(error, undefined);
        preimages.set(id, value === null ? null : value.toString());
        result.push(["preimage", entry.path, entry.event, preimages.get(id)]);
      } else {
        result.push(["capture", entry.path, entry.origin, Buffer.from(bytes).toString(),
          entry.preimageCaptureId === undefined ? "unlinked" : preimages.get(entry.preimageCaptureId)]);
      }
    }
    return result;
  }
  const as = (caller, source, ...values) =>
    new Function("view", "text", "adapter", source + "\n//# sourceURL=" + caller)(...values);
  const view = new View();
  async function humanSave(text) {
    as("app.js", "return view.setViewData(text);", view, text);
    await as("app.js", "return view.save();", view);
  }
  async function agentRefused() {
    const written = disk.length;
    await assert.rejects(as("plugin:obsidian-local-rest-api", 'return adapter.write("Note.md", text);',
      undefined, "Agent.\n", adapter), error => error.code === AGENT_WRITES_SUSPENDED);
    assert.equal(disk.length, written, "the agent write did not reach the disk");
  }
  // A wrapper another plugin puts over adapter.write; body(below, ...args) is what it does. It keeps every
  // call it gets and stops a loop itself after 20 calls (a cap on calls, never a delay), so a regression
  // fails instead of hanging.
  function wrap(name, body, asynchronous = false) {
    const below = adapter.write;
    const calls = [];
    const enter = (self, args) => {
      calls.push({ self, args });
      if (calls.length > 20) throw new Error(name + " re-entered: the hooks loop through the wrapper");
    };
    adapter.write = asynchronous
      ? async function (...args) { enter(this, args); await null; return body.call(this, below, ...args); }
      : function (...args) { enter(this, args); return body.call(this, below, ...args); };
    return calls;
  }
  return { dir, adapter, vault, View, disk, faults, refused, failures, gate, hooks, journal, as, humanSave, agentRefused, wrap,
    degraded: () => degraded, repairs: () => repairs, tick: () => [gate.repair(), hooks.repair()] };
}

for (const asynchronous of [false, true]) {
  const kind = asynchronous ? "asynchronous" : "synchronous";

  // Condition "same first argument". A wrapper that writes a backup of the note before passing the save on
  // makes a call for another note inside the save in progress: a new call, with its own capture and
  // preimage, which does not use up the save's single passage.
  test(`capture layers, first argument: a nested write to another note is a new call with its own capture (${kind} wrapper)`, async t => {
    const h = harness(t, { "Note.md": "Original.\n", "Backup/Note.md": "Backup 0.\n" });
    const calls = h.wrap("backup-wrapper", function (below, name, text) {
      if (name.startsWith("Backup/")) return below.call(this, name, text);
      return Promise.resolve(below.call(this, "Backup/" + name, text)).then(() => below.call(this, name, text));
    }, asynchronous);
    assert.deepEqual(h.tick(), [true, true], "the gate, then the hooks, go back on top of the wrapper");
    await h.humanSave("Human 1.\n");
    assert.deepEqual(calls.map(call => call.args[0]), ["Note.md"], "the backup goes down, not back through the wrapper");
    assert.deepEqual(h.disk, [["vault/Backup/Note.md", "Human 1.\n"], ["vault/Note.md", "Human 1.\n"]]);
    assert.deepEqual(await h.journal(), [
      ["preimage", "Backup/Note.md", "modify", "Backup 0.\n"],
      ["capture", "Backup/Note.md", "external", "Human 1.\n", "Backup 0.\n"],
      ["preimage", "Note.md", "modify", "Original.\n"],
      ["capture", "Note.md", "editor-save", "Human 1.\n", "Original.\n"],
    ]);
    assert.equal(h.degraded(), 0);
    await h.agentRefused();
    assert.deepEqual(h.failures, []);
  });

  // Condition "same receiver". A wrapper that mirrors each note into another folder writes the same note
  // name through a second receiver, before passing the save on: a new call, which does not use up the
  // save's single passage. The save keeps its editor capture.
  test(`capture layers, receiver: the same note through another receiver is a new call (${kind} wrapper)`, async t => {
    const h = harness(t);
    const mirror = Object.create(h.adapter, { getFullPath: { value: name => path.join(h.dir, "mirror", name) } });
    const calls = h.wrap("mirror-wrapper", function (below, name, text) {
      if (this !== h.adapter) return below.call(this, name, text);
      return Promise.resolve(below.call(mirror, name, text)).then(() => below.call(this, name, text));
    }, asynchronous);
    assert.deepEqual(h.tick(), [true, true]);
    await h.humanSave("Human 1.\n");
    assert.deepEqual(calls.map(call => call.self === mirror ? "mirror" : call.self === h.adapter ? "adapter" : "other"),
      ["adapter"], "the mirror write goes down, not back through the wrapper");
    assert.deepEqual(h.disk, [["mirror/Note.md", "Human 1.\n"], ["vault/Note.md", "Human 1.\n"]]);
    assert.deepEqual(await h.journal(), [
      ["preimage", "Note.md", "modify", "Original.\n"],
      ["capture", "Note.md", "editor-save", "Human 1.\n", "Original.\n"],
    ], "the mirror is outside the vault; the save keeps its editor capture");
    assert.equal(h.degraded(), 0);
    await h.agentRefused();
    assert.deepEqual(h.failures, []);
  });

  // Condition "once". A wrapper that stamps the note writes it a second time after the save. The save used
  // its single passage: the second write is a new call and carries its own provenance (a plugin write,
  // external), not the person's save.
  test(`capture layers, once: a second write of the same note is a new call with its own provenance (${kind} wrapper)`, async t => {
    const h = harness(t);
    const calls = h.wrap("stamp-wrapper", function (below, name, text) {
      return Promise.resolve(below.call(this, name, text)).then(() =>
        text.endsWith("[stamped]\n") ? undefined : below.call(this, name, text + "[stamped]\n"));
    }, asynchronous);
    assert.deepEqual(h.tick(), [true, true]);
    await h.humanSave("Human 1.\n");
    assert.deepEqual(calls.map(call => call.args[1]), ["Human 1.\n"], "the stamp goes down, not back through the wrapper");
    assert.deepEqual(h.disk, [["vault/Note.md", "Human 1.\n"], ["vault/Note.md", "Human 1.\n[stamped]\n"]]);
    assert.deepEqual(await h.journal(), [
      ["preimage", "Note.md", "modify", "Original.\n"],
      ["capture", "Note.md", "editor-save", "Human 1.\n", "Original.\n"],
      ["preimage", "Note.md", "modify", "Human 1.\n"],
      ["capture", "Note.md", "external", "Human 1.\n[stamped]\n", "Human 1.\n"],
    ]);
    assert.equal(h.degraded(), 0);
    await h.agentRefused();
    assert.deepEqual(h.failures, []);
  });
}

// A plugin installed before the journal retries a busy write once through adapter.write. That retry comes
// back from under every layer: it is a new call through the whole chain.
test("capture layers, retry: a call coming back from under every layer is a new call", async t => {
  let retries = 0;
  const h = harness(t, undefined, adapter => {
    const base = adapter.write;
    let retrying = false;
    adapter.write = async function retryOnce(name, text) {
      try {
        return await base.call(this, name, text);
      } catch (error) {
        if (error.code !== "EBUSY" || retrying) throw error;
        retrying = true;
        retries++;
        try { return await this.write(name, text); } finally { retrying = false; }
      }
    };
  });
  const calls = h.wrap("pass-wrapper", function (below, ...args) { return below.apply(this, args); });
  assert.deepEqual(h.tick(), [true, true]);
  h.faults.push(Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }));
  await h.as("plugin:templater-obsidian", 'return adapter.write("Note.md", text);', undefined, "Plugin.\n", h.adapter);
  assert.equal(retries, 1);
  assert.equal(calls.length, 2, "the retry is a new call: it passes the wrapper again");
  assert.deepEqual(h.disk, [["vault/Note.md", "Plugin.\n"]]);
  assert.deepEqual(await h.journal(), [
    ["preimage", "Note.md", "modify", "Original.\n"],
    ["preimage", "Note.md", "modify", "Original.\n"],
    ["capture", "Note.md", "external", "Plugin.\n", "Original.\n"],
  ], "the busy attempt left its preimage; the retry is captured with its own");
  await h.agentRefused();
  assert.deepEqual(h.failures, []);
});

// Only a method from below, or a gate layer, on top is a move; a foreign wrapper is not. The gate does not
// cover MarkdownView.save. A plugin wrapper there keeps calling the hook: it is not a move. The hooks
// stay healthy and repair nothing, and a plugin that puts its wrapper back on top when displaced never stacks.
test("capture layers, gate recognition: a wrapper on a method the gate does not cover is not a move", async t => {
  const h = harness(t);
  const prototype = h.View.prototype;
  let calls = 0;
  let mine;
  const keepOnTop = () => {
    if (prototype.save === mine) return;
    const below = prototype.save;
    mine = function formatOnSave(...args) {
      if (++calls > 20) throw new Error("format-on-save re-entered: the hooks loop through the wrapper");
      return below.apply(this, args);
    };
    prototype.save = mine;
  };
  let previous = "Original.\n";
  for (let cycle = 1; cycle <= 5; cycle++) {
    keepOnTop();
    assert.equal(h.hooks.healthy(), true, "a wrapper that calls the hook is not a move");
    assert.deepEqual(h.tick(), [false, false], "nothing to repair");
    keepOnTop();
    calls = 0;
    const text = "Human " + cycle + ".\n";
    await h.humanSave(text);
    assert.equal(calls, 1, "the wrapper runs once per save");
    assert.deepEqual(await h.journal(), [
      ["preimage", "Note.md", "modify", previous],
      ["capture", "Note.md", "editor-save", text, previous],
    ]);
    previous = text;
  }
  await h.agentRefused();
  assert.deepEqual(h.failures, []);
});

// A repair over the method the top layer already calls puts that layer back, without a new one. While the journal has no directory, main.js repairs the gate and not the hooks: the new gate layer sits
// above the hooks, and a plugin can keep that reference and put it back after the hooks were repaired. That
// layer is the hooks' own original: they go back on top of it, and the wrapper under it still runs once
// per save.
test("capture layers, no stacking: a repair over the hooks' own original adds no layer", async t => {
  const h = harness(t);
  const calls = h.wrap("pass-wrapper", function (below, ...args) { return below.apply(this, args); });
  assert.equal(h.gate.repair(), true);
  const exposed = h.adapter.write;
  assert.equal(h.hooks.repair(), true);
  let previous = "Original.\n";
  for (let cycle = 1; cycle <= 3; cycle++) {
    h.adapter.write = exposed;
    assert.equal(h.hooks.healthy(), false, "the hooks are bypassed and say so");
    assert.deepEqual(h.tick(), [false, true], "the gate layer is already there: only the hooks go back on top");
    assert.equal(h.hooks.healthy(), true);
    calls.length = 0;
    h.disk.length = 0;
    const text = "Human " + cycle + ".\n";
    await h.humanSave(text);
    assert.equal(calls.length, 1, "the wrapper runs once per save");
    assert.deepEqual(h.disk, [["vault/Note.md", text]]);
    assert.deepEqual(await h.journal(), [
      ["preimage", "Note.md", "modify", previous],
      ["capture", "Note.md", "editor-save", text, previous],
    ]);
    previous = text;
    await h.agentRefused();
  }
  assert.deepEqual(h.failures, []);
});

// A third-party layer starts, in its own run, a write to the same note before it passes the save on. That
// write is a new call through the whole chain: it is captured with its preimage, and when an agent makes it,
// the gate refuses it. The provenance of either write is not pinned here.
test("a nested write to the same note is a new call, captured, and an agent is still refused", async t => {
  const h = harness(t);
  let listener;
  const calls = h.wrap("event-wrapper", async function (below, name, text) {
    const notify = listener;
    listener = undefined;
    if (notify) await notify(name);
    return below.call(this, name, text);
  });
  assert.deepEqual(h.tick(), [true, true]);

  // Another plugin reacts to the save by writing the note first.
  listener = () => h.as("plugin:metadata-menu", 'return adapter.write("Note.md", text);', undefined, "Listener.\n", h.adapter);
  await h.humanSave("Human 1.\n");
  assert.deepEqual(calls.map(call => call.args[1]), ["Human 1.\n", "Listener.\n"], "each write passed the wrapper once");
  assert.deepEqual(h.disk, [["vault/Note.md", "Listener.\n"], ["vault/Note.md", "Human 1.\n"]]);
  assert.deepEqual((await h.journal()).map(([kind, name, , ...rest]) => [kind, name, ...rest]), [
    ["preimage", "Note.md", "Original.\n"],
    ["capture", "Note.md", "Listener.\n", "Original.\n"],
    ["preimage", "Note.md", "Listener.\n"],
    ["capture", "Note.md", "Human 1.\n", "Listener.\n"],
  ], "both writes are captured by the lowest hook, each with its preimage");

  // An agent reacts the same way: the gate layer under the wrapper refuses it.
  const agentErrors = [];
  listener = () => h.as("plugin:obsidian-local-rest-api", 'return adapter.write("Note.md", text);', undefined, "Agent.\n", h.adapter)
    .then(() => assert.fail("the agent write passed the gate"), error => { agentErrors.push(error); });
  await h.humanSave("Human 2.\n");
  assert.deepEqual(agentErrors.map(error => error.code), [AGENT_WRITES_SUSPENDED]);
  assert.deepEqual(h.refused.map(refusal => [refusal.agent, refusal.method, refusal.path]),
    [["obsidian-local-rest-api", "write", "Note.md"]]);
  assert.deepEqual(h.disk.slice(2), [["vault/Note.md", "Human 2.\n"]], "the agent write did not reach the disk");
  assert.deepEqual((await h.journal()).map(([kind, name, , ...rest]) => [kind, name, ...rest]), [
    ["preimage", "Note.md", "Human 1.\n"],
    ["capture", "Note.md", "Human 2.\n", "Human 1.\n"],
  ]);
  assert.deepEqual(h.failures, []);
});

// Point 21. A method put back from below both layers (delete vault.modify, or the native method assigned
// again) left the capture hooks and the gate bypassed while healthy() still said true, until the next
// periodic check. It is now seen at once, and a repair of the hooks alone cannot leave the gate out.
test("a native method put back under the gate is reported, and repairing the hooks first still restores the gate", async t => {
  let write;
  const h = harness(t, undefined, adapter => { write = adapter.write; });
  h.adapter.write = write;
  assert.equal(h.hooks.healthy(), false, "the bypassed hooks say so");
  assert.equal(h.hooks.repair(), true);
  assert.equal(h.hooks.healthy(), true);
  assert.equal(h.gate.repair(), true, "the gate sees that the hooks no longer call it");
  assert.deepEqual(h.tick(), [false, true], "the hooks go back over the gate");
  assert.deepEqual(h.tick(), [false, false], "nothing left to repair, nothing stacks");
  await h.humanSave("Human 1.\n");
  assert.deepEqual(h.disk, [["vault/Note.md", "Human 1.\n"]]);
  assert.deepEqual(await h.journal(), [
    ["preimage", "Note.md", "modify", "Original.\n"],
    ["capture", "Note.md", "editor-save", "Human 1.\n", "Original.\n"],
  ]);
  await h.agentRefused();
});

// Electron 43 and 45: once V8 has compiled AsyncLocalStorage.getStore() or run(), a call made in the renderer
// during a person's click never returns, and Obsidian freezes. Node does not reproduce it, so the rule is
// pinned instead: from installation to a repaired human save, the hooks never touch an AsyncLocalStorage.
test("the capture hooks never use an AsyncLocalStorage, which freezes Obsidian on a person's click", async t => {
  const { AsyncLocalStorage } = require("node:async_hooks");
  const used = [];
  for (const method of ["run", "getStore", "enterWith", "exit"]) {
    const original = AsyncLocalStorage.prototype[method];
    t.mock.method(AsyncLocalStorage.prototype, method, function (...args) {
      if (/capture\.cjs/.test(new Error().stack)) used.push(method);
      return original.apply(this, args);
    });
  }
  const h = harness(t);
  await h.humanSave("Human 1.\n");
  h.wrap("pass-through", function (below, ...args) { return below.apply(this, args); });
  assert.deepEqual(h.tick(), [true, true]);
  await h.humanSave("Human 2.\n");
  await h.agentRefused();
  assert.deepEqual(h.disk.map(([, text]) => text), ["Human 1.\n", "Human 2.\n"]);
  assert.deepEqual([...new Set(used)], []);
});

test("disabling the plugin gives Sync its own pull back, and never removes a wrapper put over it", async t => {
  const sync = { syncFileDown: async server => server.pull("uid") };
  const adapter = { files: {}, fsPromises: { async writeFile() {} }, async write() {}, getBasePath: () => os.tmpdir(), getFullPath: name => name };
  class View { save() {} getViewData() { return ""; } }
  const install = () => installNativeCapture({ adapter, configDir: ".obsidian", async modify() {} }, View.prototype, {
    snapshot: () => ({ result: Promise.resolve({ value: null }), release() {} }),
    submit: () => "capture", failed() {}, degraded() {}, repairHooks: () => false,
  }, undefined, undefined, { sync });
  class Server { async pull(uid) { return new Uint8Array([uid.length]); } }
  const native = Server.prototype.pull;

  // Obsidian defines pull on the class; another build could set it on the object.
  const inherited = new Server();
  const direct = new Server();
  direct.pull = native;
  for (let cycle = 0; cycle < 3; cycle++) {
    const hooks = install();
    for (const server of [inherited, direct]) {
      assert.deepEqual(await sync.syncFileDown(server), new Uint8Array([3]));
      assert.notEqual(server.pull, native, "pull is watched while the plugin is on");
    }
    hooks.uninstall();
    assert.equal(inherited.pull, native);
    assert.equal(Object.hasOwn(inherited, "pull"), false);
    assert.equal(direct.pull, native);
  }

  const wrapped = new Server();
  const hooks = install();
  await sync.syncFileDown(wrapped);
  const watched = wrapped.pull;
  const other = wrapped.pull = function (...args) { return watched.apply(this, args); };
  hooks.uninstall();
  assert.equal(wrapped.pull, other, "another plugin's wrapper stays");
  assert.deepEqual(await wrapped.pull("uid"), new Uint8Array([3]));
});

// Between the bypass and the repair, the lowest hook still keeps the bytes and asks for the repair.
test("a write that goes around the adapter hooks is captured with its preimage and asks for a repair", async t => {
  let write;
  const h = harness(t, undefined, adapter => { write = adapter.write; });
  h.adapter.write = write;
  await h.as("plugin:metadata-menu", 'return adapter.write("Note.md", text);', undefined, "Bypassed.\n", h.adapter);
  assert.equal(h.repairs(), 1);
  assert.deepEqual(await h.journal(), [
    ["preimage", "Note.md", "modify", "Original.\n"],
    ["capture", "Note.md", "external", "Bypassed.\n", "Original.\n"],
  ]);
});

// Obsidian writes a new note from createNewFile() up to 1.15 and from createFileAtPath() since 1.16. Taken for
// an external write, a note a person creates and renames raises a false alert at the next plugin write.
for (const caller of ["createNewFile", "createFileAtPath"]) {
  test(`a note Obsidian creates from ${caller}() is a local write`, async t => {
    const h = harness(t);
    const create = `return (function ${caller}() { return view.create("New.md", text); })();`;
    await h.as("app.js", create, h.vault, "New.\n");
    assert.deepEqual((await h.journal()).at(-1), ["capture", "New.md", "local", "New.\n", "unlinked"]);
  });
}
