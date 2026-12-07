// The re-entry guard of the capture hooks (capture.cjs, replace()). After a repair a hook keeps the
// methods it was moved off (below). The same call coming back into the hook through a wrapper another
// plugin put over it goes on to the method that was under that wrapper, not back up through it.
// Each test here fails when one condition of that guard is dropped; the agent gate and the capture hooks
// are installed and repaired in main.js order (gate, then hooks), as in the HIGH-1 test of journal.test.cjs.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { installAgentGate, installNativeCapture, AGENT_WRITES_SUSPENDED } = require("../capture.cjs");

const REASON = "the save journal is full: a capture or a check could not be recorded";

// A vault on a real temporary folder, a capture stub that keeps what the hooks submit, and helpers.
// `under` installs what another plugin put on the adapter before the journal.
function harness(t, notes = { "Note.md": "Original.\n" }, under) {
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
  const vault = { adapter, configDir: ".obsidian", modify: (target, data) => adapter.write(target.path, data) };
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
    degraded: () => degraded, tick: () => [gate.repair(), hooks.repair()] };
}

for (const asynchronous of [false, true]) {
  const kind = asynchronous ? "asynchronous" : "synchronous";

  // Condition "same first argument" (mutant mA drops it). A wrapper that writes a backup of the note before
  // passing the save on makes a call for another note inside the save in progress. That call is a new one:
  // it passes the wrapper, gets its own capture and preimage, and leaves the single reroute to the save.
  test(`re-entry guard, first argument: a nested write to another note is a new call with its own capture (${kind} wrapper)`, async t => {
    const h = harness(t, { "Note.md": "Original.\n", "Backup/Note.md": "Backup 0.\n" });
    const calls = h.wrap("backup-wrapper", function (below, name, text) {
      if (name.startsWith("Backup/")) return below.call(this, name, text);
      return Promise.resolve(below.call(this, "Backup/" + name, text)).then(() => below.call(this, name, text));
    }, asynchronous);
    assert.deepEqual(h.tick(), [true, true], "the gate, then the hooks, go back on top of the wrapper");
    await h.humanSave("Human 1.\n");
    assert.deepEqual(calls.map(call => call.args[0]), ["Note.md", "Backup/Note.md"], "the backup passed the wrapper");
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

  // Condition "same receiver" (mutant mB drops it). A wrapper that mirrors each note into another folder
  // writes the same note name through a second receiver, before passing the save on. That call is a new
  // one: it passes the wrapper and leaves the single reroute to the save, which keeps its editor capture.
  test(`re-entry guard, receiver: the same note through another receiver is a new call (${kind} wrapper)`, async t => {
    const h = harness(t);
    const mirror = Object.create(h.adapter, { getFullPath: { value: name => path.join(h.dir, "mirror", name) } });
    const calls = h.wrap("mirror-wrapper", function (below, name, text) {
      if (this !== h.adapter) return below.call(this, name, text);
      return Promise.resolve(below.call(mirror, name, text)).then(() => below.call(this, name, text));
    }, asynchronous);
    assert.deepEqual(h.tick(), [true, true]);
    await h.humanSave("Human 1.\n");
    assert.deepEqual(calls.map(call => call.self === mirror ? "mirror" : call.self === h.adapter ? "adapter" : "other"),
      ["adapter", "mirror"], "the mirror write passed the wrapper");
    assert.deepEqual(h.disk, [["mirror/Note.md", "Human 1.\n"], ["vault/Note.md", "Human 1.\n"]]);
    assert.deepEqual(await h.journal(), [
      ["preimage", "Note.md", "modify", "Original.\n"],
      ["capture", "Note.md", "editor-save", "Human 1.\n", "Original.\n"],
    ], "the mirror is outside the vault; the save keeps its editor capture");
    assert.equal(h.degraded(), 0);
    await h.agentRefused();
    assert.deepEqual(h.failures, []);
  });

  // Condition "once" (mutant mE drops it). A wrapper that stamps the note writes it a second time after
  // the save. The reroute was used by the save: the second write is a new call, passes the wrapper, and
  // carries its own provenance (a plugin write, external), not the person's save.
  test(`re-entry guard, once: a second write of the same note is a new call with its own provenance (${kind} wrapper)`, async t => {
    const h = harness(t);
    const calls = h.wrap("stamp-wrapper", function (below, name, text) {
      return Promise.resolve(below.call(this, name, text)).then(() =>
        text.endsWith("[stamped]\n") ? undefined : below.call(this, name, text + "[stamped]\n"));
    }, asynchronous);
    assert.deepEqual(h.tick(), [true, true]);
    await h.humanSave("Human 1.\n");
    assert.deepEqual(calls.map(call => call.args[1]), ["Human 1.\n", "Human 1.\n[stamped]\n"], "the stamp passed the wrapper");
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

// Condition "depth bounded by the list" (mutant mF drops it). A plugin installed before the journal retries
// a busy write once through adapter.write. That retry comes back into the hook from under every method of
// the list: it is a new call through the whole chain, never an index past the end of the list.
test("re-entry guard, depth: a call coming back from under the whole list is a new call", async t => {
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

// Condition "an agent gate layer on top is a move" (mutant mC: anything foreign on top is one). The gate does
// not cover MarkdownView.save. A plugin wrapper there keeps calling the hook: it is not a move. The hooks
// stay healthy and repair nothing, and a plugin that puts its wrapper back on top when displaced never stacks.
test("re-entry guard, gate recognition: a wrapper on a method the gate does not cover is not a move", async t => {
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

// Condition "a repair adds to the list only the method it moves the hook off" (mutant mD: it always adds).
// While the journal has no directory, main.js repairs the gate and not the hooks: the new gate layer sits
// above the hooks, and a plugin can keep that reference and put it back after the hooks were repaired. That
// layer is the hooks' own original: they go back on top of it without listing it twice, and the wrapper
// under it still runs once per save.
test("re-entry guard, list: a repair over the hooks' own original adds nothing to the list", async t => {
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

// Limit (a), kept as it is. A third-party layer starts, in its own run, a write to the same note before it
// passes the save on. The hook takes that write for the save coming back: it skips the layer that started it.
// The lowest hook (fsPromises.writeFile) still captures it with its preimage, and when an agent makes it, the
// gate layer under the wrapper refuses it. The provenance of either write is not pinned here: the nested
// write uses the scope of the save in progress.
test("limit (a): a nested write to the same note skips the layer that starts it, is still captured, and an agent is still refused", async t => {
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
  assert.ok(calls.every(call => call.args[1] === "Human 1.\n"), "the nested write skipped the layer that started it");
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

// MEDIUM-1, hard bound. A wrapper over the hooks that changes the note ("X/" + name, not idempotent) or the
// receiver (a new Proxy at each call) before calling what it wrapped comes back into the hook as a new call
// each time. Unbounded, that call goes back up through the wrapper forever: a stack overflow when the wrapper
// is synchronous, an endless chain of microtasks when it is asynchronous. With the bound the save ends: it
// reaches the disk once, is captured with its preimage, and agents are still refused. The bound lets one
// nested new call go back up through the wrappers (the backup write above needs it); the next one runs the
// hook over the method under the wrapper it came from. Such a wrapper therefore runs twice for one save.
const CHANGES = [
  ["changes the note", function (below, name, text) { return below.call(this, "X/" + name, text); }, "X/X/Note.md", null],
  ["calls with a new receiver", function (below, name, text) { return below.call(new Proxy(this, {}), name, text); },
    "Note.md", "Original.\n"],
];
for (const [change, body, written, original] of CHANGES) {
  for (const asynchronous of [false, true]) {
    test(`hard bound: a wrapper that ${change} ends; the save reaches the disk once, captured (${asynchronous ? "asynchronous" : "synchronous"} wrapper)`, async t => {
      const h = harness(t);
      const calls = h.wrap("changing-wrapper", body, asynchronous);
      assert.deepEqual(h.tick(), [true, true]);
      let previous = original;
      for (let save = 1; save <= 2; save++) {
        calls.length = 0;
        h.disk.length = 0;
        const text = "Human " + save + ".\n";
        await h.humanSave(text);
        assert.equal(calls.length, 2, "the wrapper runs once from the top and once for the nested new call");
        assert.deepEqual(h.disk, [["vault/" + written, text]], "the save reaches the disk once");
        assert.deepEqual(await h.journal(), [
          ["preimage", written, previous === null ? "delete" : "modify", previous],
          ["capture", written, "external", text, previous === null ? "unlinked" : previous],
        ], "the write is captured with its preimage");
        assert.equal(h.degraded(), save, "the editor save never reached a write of its own note: the journal says so");
        await h.agentRefused();
        assert.deepEqual(h.tick(), [false, false], "nothing stacks");
        previous = text;
      }
      // Uninstalled, the hooks only pass through, but they stay under the wrapper that captured them: the
      // wrapper is on top again, and the bound still ends the call.
      h.hooks.uninstall();
      h.gate.uninstall();
      calls.length = 0;
      h.disk.length = 0;
      await h.as("app.js", 'return adapter.write("Note.md", text);', undefined, "After.\n", h.adapter);
      assert.equal(h.disk.length, 1, "one write, no loop");
      assert.equal(calls.length, 3, "the wrapper on top, then twice under the bound");
      assert.deepEqual(h.failures, []);
    });
  }
}

// MEDIUM-1, hard bound over stacked wrappers. The tests above put one wrapper over the hooks. Here each wrapper is
// put over the hooks and the hooks are repaired over it (main.js order), so a call crosses several wrappers. Two
// parts of the bound only show with two of them: a call cut under a wrapper goes one step further down the list
// (its depth), and the same call sent back under a wrapper keeps the count of new calls of its chain (its fresh
// count). Without the depth, two wrappers that change the note loop again; without the fresh count, a wrapper that
// changes the note under one that passes the call on loops again; without one or the other, two "double" wrappers
// loop again. A "double" wrapper calls what it wrapped twice and also comes back as a new call each time:
// unbounded, each turn writes the note and adds a capture, with no stack overflow. The counts here are what the
// bound costs today, not what the wrappers mean: two writes for one "double", four for two of them.
const STACKED = {
  pass: function (below, name, text) { return below.call(this, name, text); },
  change: function (below, name, text) { return below.call(this, "X/" + name, text); },
  double: function (below, name, text) {
    return Promise.resolve(below.call(this, name, text)).then(() => below.call(this, name, text));
  },
};
const STACKS = [
  // Wrappers from the lowest; their calls in one save; the note written; writes per save; then, once the hooks
  // are uninstalled under the wrappers, the calls and the writes of one write.
  ["a wrapper that calls what it wrapped twice", ["double"], [2], "Note.md", 3, [5], 6],
  ["a wrapper that changes the note under one that passes the call on", ["change", "pass"], [2, 2], "X/X/Note.md", 1, [2, 3], 1],
  ["two wrappers that change the note", ["change", "change"], [1, 2], "X/X/X/Note.md", 1, [1, 3], 1],
  ["two wrappers that call what they wrapped twice", ["double", "double"], [5, 3], "Note.md", 9, [10, 7], 18],
];
for (const [label, kinds, wrapperCalls, written, writes, callsUninstalled, writesUninstalled] of STACKS) {
  for (const asynchronous of [false, true]) {
    test(`hard bound, ${label}: the save ends after ${writes === 1 ? "one write" : writes + " writes"}, each captured (${asynchronous ? "asynchronous" : "synchronous"} wrappers)`, async t => {
      const h = harness(t);
      const calls = kinds.map((kind, index) => {
        const wrapper = h.wrap(`${kind}-wrapper-${index + 1}`, STACKED[kind], asynchronous);
        assert.deepEqual(h.tick(), [true, true], "the gate, then the hooks, go back on top of each wrapper");
        return wrapper;
      });
      const changes = written !== "Note.md";
      let previous = changes ? null : "Original.\n";
      for (let save = 1; save <= 2; save++) {
        calls.forEach(wrapper => { wrapper.length = 0; });
        h.disk.length = 0;
        const text = "Human " + save + ".\n";
        await h.humanSave(text);
        assert.deepEqual(calls.map(wrapper => wrapper.length), wrapperCalls, "calls of each wrapper, from the lowest");
        assert.deepEqual(h.disk, Array(writes).fill(["vault/" + written, text]));
        const expected = [
          ["preimage", written, previous === null ? "delete" : "modify", previous],
          ["capture", written, changes ? "external" : "editor-save", text, previous === null ? "unlinked" : previous],
        ];
        // A further write of the same text by a wrapper is a plugin write, captured with the save as its preimage.
        for (let more = 1; more < writes; more++) {
          expected.push(["preimage", written, "modify", text], ["capture", written, "external", text, text]);
        }
        assert.deepEqual(await h.journal(), expected, "every write is captured with its preimage");
        assert.equal(h.degraded(), changes ? save : 0, "only a save that never reaches its own note says so");
        await h.agentRefused();
        assert.deepEqual(h.tick(), [false, false], "nothing stacks");
        previous = text;
      }
      // Uninstalled, the hooks only pass through but stay under every wrapper that captured them: the call ends.
      h.hooks.uninstall();
      h.gate.uninstall();
      calls.forEach(wrapper => { wrapper.length = 0; });
      h.disk.length = 0;
      await h.as("app.js", 'return adapter.write("Note.md", text);', undefined, "After.\n", h.adapter);
      assert.deepEqual(calls.map(wrapper => wrapper.length), callsUninstalled);
      assert.equal(h.disk.length, writesUninstalled);
      assert.deepEqual(h.failures, []);
    });
  }
}
