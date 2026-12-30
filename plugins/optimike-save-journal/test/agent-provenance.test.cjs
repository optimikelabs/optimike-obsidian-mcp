// What an agent plugin does inside Obsidian is never a person's gesture (owner decision
// 2026-12-04-0505/choice-H-deletion-in-obsidian: a deletion by an extension does not count as confirmation).
// 1. FileManager.renameFile and trashFile carry a person's provenance only when no agent plugin called them.
//    The bridge's governed deletion (obsidian_note_delete_apply) calls app.fileManager.trashFile: the note
//    that disappears that way opens an alert, as it does through vault.trash.
// 2. While agent writes are suspended, the gate also refuses agent writes to the journal's own plugin files and
//    to the list of enabled plugins; the Local REST API still writes its own settings.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const vm = require("node:vm");
const { test } = require("node:test");
const { installAgentGate, installNativeCapture, observeVault, AGENT_WRITES_SUSPENDED } = require("../capture.cjs");
const { openJournal } = require("../store.cjs");

class File {
  constructor(name) { this.path = name; }
}

// Runs `source` with a stack frame that names `caller`, as Obsidian names a plugin's code.
function from(caller, params, source) {
  return vm.runInNewContext("(async (" + params + ") => { " + source + " })", {}, { filename: caller });
}
const AGENT = "plugin:obsidian-atomic-write-bridge";
const PERSON = "app://obsidian.md/app.js";

// A vault on a temporary folder with one saved note, the capture hooks and the journal observer.
// FileManager.trashFile and renameFile go through the vault, as Obsidian's do.
function harness(t) {
  // Before a move or a deletion, the hooks read the previous version within a 100 ms budget, then let the
  // operation go on and report the gap. On a loaded machine that read can take longer. The budget is not the
  // subject here (journal.test.cjs drives it on purpose): the test owns its clock and never advances it.
  t.mock.method(performance, "now", () => 0);
  t.mock.timers.reset(); // one test builds several harnesses
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-provenance-"));
  const cleanup = [];
  t.after(() => {
    for (const step of cleanup.reverse()) step();
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-provenance-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const root = path.join(dir, "vault");
  fs.mkdirSync(root, { recursive: true });
  const content = "Three hours of work.\n";
  fs.writeFileSync(path.join(root, "Precious.md"), content);
  let now = Date.UTC(2026, 11, 11, 2, 0, 0);
  const journal = openJournal({ root: path.join(dir, "journal"), vault: root, syncRoots: [], now: () => now, monotonicNow: () => 0 });
  cleanup.push(() => journal.close());
  journal.append({ path: "Precious.md", event: "create", origin: "editor-save", bytes: Buffer.from(content), observedMs: now });
  now += 10_000;

  const listeners = new Map();
  const file = new File("Precious.md");
  const adapter = {
    files: { "Precious.md": { type: "file" } },
    getBasePath: () => root,
    getFullPath: name => path.join(root, name),
    fsPromises: fs.promises,
    write: async () => {},
    async trashLocal(name) {
      fs.unlinkSync(path.join(root, name));
      delete adapter.files[name];
      vault.trigger("delete", file);
    },
    async rename(source, destination) {
      fs.renameSync(path.join(root, source), path.join(root, destination));
      adapter.files[destination] = adapter.files[source];
      delete adapter.files[source];
      file.path = destination;
      vault.trigger("rename", file, source);
    },
  };
  const vault = {
    configDir: ".obsidian",
    adapter,
    modify: async () => {},
    trash: async target => adapter.trashLocal(target.path),
    rename: async (target, destination) => adapter.rename(target.path, destination),
    trigger: (event, ...args) => { for (const listener of listeners.get(event) ?? []) listener(...args); },
    on: (event, listener) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
      return { event, listener };
    },
    getAbstractFileByPath: name => (name === file.path ? file : null),
  };
  const fileManager = {
    trashFile: async target => vault.trash(target),
    renameFile: async (target, destination) => vault.rename(target, destination),
  };
  const submitted = [];
  const appended = [];
  const capture = {
    snapshot: reader => ({ result: Promise.resolve().then(() => reader(() => {})).then(value => ({ value }), error => ({ error })),
      release() {}, consumed: false }),
    // A move's preimage check (gapOnly) is not the subject here. A move's bytes are read after the event:
    // the journal records them once read, and settle() waits for that.
    submit: (input, staged) => {
      if (input.gapOnly) return;
      submitted.push(input);
      if (input.event !== "rename") return void journal.append({ ...input, bytes: null });
      appended.push(staged.result.then(({ value, error }) => {
        if (error) throw error;
        journal.append({ ...input, bytes: value });
      }));
    },
    failed: message => assert.fail("capture failed: " + message),
    degraded() {},
    beginWrite: () => () => {},
  };
  const native = installNativeCapture(vault, { save: async () => {}, getViewData: () => "" }, capture, fileManager,
    name => name, { knownPlugin: () => true });
  cleanup.push(() => native.uninstall());
  observeVault(vault, File, capture, native);
  const settle = () => Promise.all(appended);
  return { journal, vault, fileManager, file, submitted, settle };
}

test("an agent plugin's FileManager.trashFile is not a person's deletion: the disappearance opens an alert", async t => {
  const { journal, fileManager, file, submitted } = harness(t);
  await from(AGENT, "fileManager, file", "return fileManager.trashFile(file);")(fileManager, file);
  assert.deepEqual(submitted.map(entry => [entry.event, entry.path]), [["delete", "Precious.md"]]);
  assert.notEqual(submitted[0].origin, "editor-save", "an agent's deletion carries no person's provenance");
  assert.equal(journal.checkDisappearances().length, 1);
  assert.deepEqual(journal.openDisappearances().map(alert => alert.path), ["Precious.md"]);
});

test("the same deletion through vault.trash already opened an alert", async t => {
  const { journal, vault, file, submitted } = harness(t);
  await from(AGENT, "vault, file", "return vault.trash(file);")(vault, file);
  assert.equal(submitted[0].origin, "local");
  assert.equal(journal.checkDisappearances().length, 1);
  assert.equal(journal.openDisappearances().length, 1);
});

test("a person's FileManager.trashFile in Obsidian keeps a person's provenance: no alert", async t => {
  const { journal, fileManager, file, submitted } = harness(t);
  await from(PERSON, "fileManager, file", "return fileManager.trashFile(file);")(fileManager, file);
  assert.deepEqual(submitted.map(entry => [entry.event, entry.origin]), [["delete", "editor-save"]]);
  assert.equal(journal.checkDisappearances().length, 0);
  assert.equal(journal.openDisappearances().length, 0);
});

test("an agent plugin's FileManager.renameFile is a plugin's move, as through vault.rename; a person's keeps its provenance", async t => {
  const moves = [];
  for (const [caller, source] of [
    [AGENT, 'return fileManager.renameFile(file, "Moved.md");'],
    [AGENT, 'return vault.rename(file, "Moved.md");'],
    [PERSON, 'return fileManager.renameFile(file, "Moved.md");'],
  ]) {
    const { journal, vault, fileManager, file, submitted, settle } = harness(t);
    await from(caller, "vault, fileManager, file", source)(vault, fileManager, file);
    await settle();
    assert.deepEqual(submitted.map(entry => [entry.event, entry.path, entry.fromPath]), [["rename", "Moved.md", "Precious.md"]]);
    // The saved version follows the note whoever moved it: nothing disappeared.
    assert.equal(journal.checkDisappearances().length, 0, source);
    assert.equal(journal.openDisappearances().length, 0, source);
    moves.push(submitted[0].origin);
  }
  assert.deepEqual(moves, ["local", "local", "editor-save"]);
});

test("while agent writes are suspended, agents cannot change the journal's plugin files or the enabled plugins", async t => {
  const reason = "the save journal is full: a capture or a check could not be recorded";
  let suspended = reason;
  const writes = [];
  const record = op => async (name, ...args) => { writes.push([op, name, typeof args[0] === "string" ? args[0] : undefined]); };
  const adapter = {
    files: { ".obsidian": { type: "folder" }, ".obsidian/plugins": { type: "folder" } },
    write: record("write"), writeBinary: record("writeBinary"), append: record("append"),
    process: record("process"), rename: record("rename"), remove: record("remove"), rmdir: record("rmdir"),
    trashLocal: record("trashLocal"), trashSystem: record("trashSystem"), copy: record("copy"),
  };
  const vault = { configDir: ".obsidian", adapter };
  const refused = [];
  const gate = installAgentGate(vault, undefined, { suspended: () => suspended, onRefused: refusal => refused.push(refusal) });
  t.after(() => gate.uninstall());
  const call = (caller, source) => from(caller, "adapter", source)(adapter);
  const restApi = "plugin:obsidian-local-rest-api";
  const isSuspended = error => error.code === AGENT_WRITES_SUSPENDED && error.message.includes(reason);

  const protectedWrites = [
    'return adapter.write(".obsidian/plugins/optimike-save-journal/main.js", "/* tampered */");',
    'return adapter.write(".obsidian/plugins/optimike-save-journal/store.cjs", "/* tampered */");',
    'return adapter.write(".obsidian/plugins/optimike-save-journal/data.json", "{}");',
    'return adapter.append(".obsidian/plugins/optimike-save-journal/capture.cjs", ";");',
    'return adapter.write(".obsidian/community-plugins.json", "[]");',
    'return adapter.remove(".obsidian/plugins/optimike-save-journal/manifest.json");',
    'return adapter.rmdir(".obsidian/plugins/optimike-save-journal", true);',
    'return adapter.rmdir(".obsidian/plugins", true);',
    'return adapter.rename(".obsidian/plugins/optimike-save-journal", ".obsidian/plugins/disabled");',
    'return adapter.copy(".obsidian/plugins/other/main.js", ".obsidian/plugins/optimike-save-journal/main.js");',
    // The same files under another spelling of their path.
    'return adapter.write(".obsidian//plugins/./optimike-save-journal/main.js", "/* tampered */");',
    'return adapter.write(".Obsidian/Plugins/Optimike-Save-Journal/main.js", "/* tampered */");',
    'return adapter.write(".obsidian/plugins/x/../optimike-save-journal/main.js", "/* tampered */");',
  ];
  for (const source of protectedWrites) await assert.rejects(call(restApi, source), isSuspended, source);
  await assert.rejects(call("plugin:optimike-operon-bridge", 'return adapter.write(".obsidian/community-plugins.json", "[]");'), isSuspended);
  assert.deepEqual(writes, [], "nothing reached the disk");
  assert.equal(refused.length, protectedWrites.length + 1);
  assert.ok(refused.every(refusal => refusal.reason === reason));

  // The Local REST API still writes its own settings, and other agent plugins' folders stay theirs.
  await call(restApi, 'return adapter.write(".obsidian/plugins/obsidian-local-rest-api/data.json", "{}");');
  await call(restApi, 'return adapter.write(".obsidian/plugins/optimike-save-journal-extra/data.json", "{}");');
  // A person, Obsidian itself and a non-agent plugin are never blocked.
  await call(PERSON, 'return adapter.write(".obsidian/community-plugins.json", "[]");');
  await call("plugin:templater-obsidian", 'return adapter.write(".obsidian/plugins/optimike-save-journal/data.json", "{}");');
  // Agent writes resume once the journal guarantees captures again.
  suspended = null;
  await call(restApi, 'return adapter.write(".obsidian/plugins/optimike-save-journal/data.json", "{}");');
  assert.deepEqual(writes.map(([, name]) => name), [
    ".obsidian/plugins/obsidian-local-rest-api/data.json",
    ".obsidian/plugins/optimike-save-journal-extra/data.json",
    ".obsidian/community-plugins.json",
    ".obsidian/plugins/optimike-save-journal/data.json",
    ".obsidian/plugins/optimike-save-journal/data.json",
  ]);
  assert.equal(refused.length, protectedWrites.length + 1);
});

test("while suspended, the agent gate blocks outsideConfig traversals, root/folder rmdir spellings, NFC variants, custom journalDir, and NTFS junctions", async t => {
  const reason = "the save journal is full: a capture or a check could not be recorded";
  const restApi = "plugin:obsidian-local-rest-api";
  const isSuspended = error => error.code === AGENT_WRITES_SUSPENDED && error.message.includes(reason);

  // 1. Traversals out of configDir, root rmdir, unnormalized folder spellings.
  const writes = [];
  const record = op => async (name, ...args) => { writes.push([op, name, typeof args[0] === "string" ? args[0] : undefined]); };
  const adapter = {
    files: {
      ".obsidian": { type: "folder" },
      ".obsidian/plugins": { type: "folder" },
      "Notes": { type: "folder" },
    },
    write: record("write"), writeBinary: record("writeBinary"), append: record("append"),
    process: record("process"), rename: record("rename"), remove: record("remove"), rmdir: record("rmdir"),
    trashLocal: record("trashLocal"), trashSystem: record("trashSystem"), copy: record("copy"),
  };
  const vault = { configDir: ".obsidian", adapter };
  const gate = installAgentGate(vault, undefined, { suspended: () => reason });
  t.after(() => gate.uninstall());
  const call = source => from(restApi, "adapter", source)(adapter);

  const bypassAttempts = [
    'return adapter.write(".obsidian/../Precious.md", "wiped");',
    'return adapter.write(".obsidian/plugins/optimike-save-journal/../../../Precious.md", "wiped");',
    'return adapter.write(".obsidian/../../outside.js", "wiped");',
    'return adapter.rmdir("", true);',
    'return adapter.rmdir(".", true);',
    'return adapter.rmdir(".obsidian/..", true);',
    'return adapter.rmdir("Notes/", true);',
    'return adapter.rmdir("./Notes", true);',
    'return adapter.rmdir("NOTES", true);',
  ];
  for (const source of bypassAttempts) await assert.rejects(call(source), isSuspended, source);
  assert.deepEqual(writes, [], "no traversal or rmdir bypass reached disk");

  // 2. NFC vs NFD configDir, nested configDir ancestor, and explicit manifest.dir (journalDir).
  const nfcWrites = [];
  const nfcAdapter = {
    files: {},
    write: async name => { nfcWrites.push(name); },
    rmdir: async name => { nfcWrites.push(name); },
  };
  const nfcGate = installAgentGate(
    { configDir: "cfg/.é", adapter: nfcAdapter },
    undefined,
    { suspended: () => reason, journalPlugin: "optimike-save-journal", journalDir: "cfg/.é/plugins/custom-journal-dir" },
  );
  t.after(() => nfcGate.uninstall());
  await assert.rejects(
    from(restApi, "adapter", 'return adapter.write("cfg/.e\\u0301/plugins/custom-journal-dir/main.js", "x");')(nfcAdapter),
    isSuspended,
  );
  await assert.rejects(
    from(restApi, "adapter", 'return adapter.rmdir("cfg", true);')(nfcAdapter),
    isSuspended,
  );
  assert.deepEqual(nfcWrites, []);

  // 3. Real filesystem NTFS junction / symlink to the journal folder and to notes.
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-junction-"));
  t.after(() => {
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-junction-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const root = path.join(dir, "vault");
  const journalFolder = path.join(root, ".obsidian", "plugins", "optimike-save-journal");
  const notesFolder = path.join(root, "Notes");
  fs.mkdirSync(journalFolder, { recursive: true });
  fs.mkdirSync(notesFolder, { recursive: true });
  fs.mkdirSync(path.join(root, ".obsidian", "plugins", "obsidian-local-rest-api"), { recursive: true });
  fs.writeFileSync(path.join(journalFolder, "main.js"), "/* original */", "utf8");
  fs.writeFileSync(path.join(notesFolder, "Precious.md"), "precious", "utf8");

  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(journalFolder, path.join(root, ".obsidian", "plugins", "link-j"), linkType);
  fs.symlinkSync(notesFolder, path.join(root, ".obsidian", "plugins", "link-notes"), linkType);

  const fsWrites = [];
  const fsAdapter = {
    files: {},
    getBasePath: () => root,
    getFullPath: name => path.join(root, name),
    write: async (name, data) => {
      fsWrites.push(name);
      const target = path.join(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, "utf8");
    },
    rmdir: async name => { fsWrites.push("rmdir:" + name); },
  };
  const fsGate = installAgentGate({ configDir: ".obsidian", adapter: fsAdapter }, undefined, { suspended: () => reason });
  t.after(() => fsGate.uninstall());
  const fsCall = source => from(restApi, "adapter", source)(fsAdapter);

  for (const source of [
    'return adapter.write(".obsidian/plugins/link-j/main.js", "/* tampered */");',
    'return adapter.write(".obsidian/plugins/link-j/newSub/tampered.js", "/* tampered */");',
    'return adapter.rmdir(".obsidian/plugins/link-j", true);',
    'return adapter.write(".obsidian/plugins/link-notes/Precious.md", "wiped");',
  ]) {
    await assert.rejects(fsCall(source), isSuspended, source);
  }
  assert.equal(fs.readFileSync(path.join(journalFolder, "main.js"), "utf8"), "/* original */");
  assert.equal(fs.readFileSync(path.join(notesFolder, "Precious.md"), "utf8"), "precious");
  assert.deepEqual(fsWrites, []);

  // Control: Local REST API still writes its own settings on the real-FS adapter.
  await fsCall('return adapter.write(".obsidian/plugins/obsidian-local-rest-api/data.json", "{}");');
  assert.deepEqual(fsWrites, [".obsidian/plugins/obsidian-local-rest-api/data.json"]);
});

test("open agent gate skips path resolution and adapter.files scan when not suspended", async t => {
  let fullPathCalls = 0;
  let filesScanned = false;
  const filesProxy = new Proxy({}, {
    ownKeys() { filesScanned = true; return []; },
    get() { filesScanned = true; return undefined; },
  });
  const calls = [];
  const adapter = {
    files: filesProxy,
    getBasePath: () => os.tmpdir(),
    getFullPath: name => { fullPathCalls++; return path.join(os.tmpdir(), name); },
    rename: async (from, to) => { calls.push(["rename", from, to]); },
    remove: async name => { calls.push(["remove", name]); },
  };
  const gate = installAgentGate({ configDir: ".obsidian", adapter }, undefined, { suspended: () => null });
  t.after(() => gate.uninstall());
  await adapter.rename("Media/photo.png", "Media/photo-2.png");
  await adapter.remove("Media/photo-2.png");
  assert.equal(fullPathCalls, 0);
  assert.equal(filesScanned, false);
  assert.deepEqual(calls, [["rename", "Media/photo.png", "Media/photo-2.png"], ["remove", "Media/photo-2.png"]]);
});
