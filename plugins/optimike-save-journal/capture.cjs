const fs = require("node:fs");
const { open, realpath, stat } = require("node:fs/promises");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { inside, isNote, notePath } = require("./paths.cjs");

const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const PREIMAGE_BUDGET_MS = 100;
const FOLDER_READS_MS = 1_000;
// The note files being read now, by the promise that settles once each one is closed.
const openReads = new Map();
const JOURNAL_HOOKS = new WeakSet();
const USER_EDIT_EVENTS = ["input", "delete", "move", "undo", "redo"];
// The method each installed layer (capture hook or agent gate) calls, to walk down a chain of layers.
const BELOW = new WeakMap();
const SYNC_PLUGINS = new Set(["obsidian-livesync", "remotely-save", "remotely-save-pro"]);
const SYNC_METHODS = ["_sync", "syncFileDown", "restoreVersion"];
const PLUGIN_FRAME = /\bplugin:([\w-]+):\d+:\d+|app:\/\/obsidian\.md\/_plugin\/[^\s()]+\?id=([\w-]+):\d+:\d+/g;
const CORE_WRITES = {
  process: /\b(?:processFrontMatter|updateInternalLinks|renameProperty|renameTagInFile|saveFrontmatter|insertIntoFile|mergeInto)\b/,
  // Obsidian 1.16 creates every new note from createFileAtPath.
  create: /\b(?:createNewFile|createFileAtPath)\b/,
  modify: /\bselectSuggestion\b/,
};

function diskVersion({ size, mtimeNs, ctimeNs, ino }) {
  return [size, mtimeNs, ctimeNs, ino].join(":");
}

function readSnapshot(filename, ...args) {
  const read = readOpenFile(filename, ...args);
  const closed = read.then(() => {}, () => {}).finally(() => openReads.delete(closed));
  openReads.set(closed, filename);
  return read;
}

// Windows refuses to rename or delete a folder while a file below it is open. A read of ours that outlives
// its budget would make the person's own operation fail (EPERM): let it close first. A read stuck longer
// than this limit no longer holds Obsidian's queue; the operation then goes on, as without this wait.
async function folderReadsClosed(folder) {
  const reads = [...openReads].filter(([, name]) => name.startsWith(folder + path.sep)).map(([closed]) => closed);
  if (!reads.length) return;
  let timer;
  await Promise.race([Promise.all(reads), new Promise(resolve => { timer = setTimeout(resolve, FOLDER_READS_MS); })]);
  clearTimeout(timer);
}

async function readOpenFile(filename, reserve, includeMetadata = false, observe) {
  const file = await open(filename, "r");
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_CAPTURE_BYTES)) {
      throw new Error("Cannot snapshot this Markdown file within the capture limit");
    }
    observe?.(diskVersion(before));
    reserve(Number(before.size));
    const bytes = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (offset !== bytes.length || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || before.ino !== after.ino) {
      throw new Error("Markdown changed during snapshot");
    }
    return includeMetadata ? { bytes, version: diskVersion(after) } : bytes;
  } finally {
    await file.close();
  }
}

async function readReconciliationSnapshot(vault, name, mode, { root, reserve = () => {} } = {}) {
  const filename = path.join(vault, notePath(name));
  try {
    if (mode === "metadata") return diskVersion(await stat(filename, { bigint: true }));
    const resolvedVault = await (root ?? realpath(vault));
    const resolvedFile = await realpath(filename);
    if (!inside(resolvedVault, resolvedFile)) throw new Error("Markdown path leaves the vault");
    return await readSnapshot(resolvedFile, reserve, mode === "snapshot");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// The adapter can wait for its own queue. Its journal work gets a single
// budget once that queue starts the operation, regardless of folder size.
async function boundedPreimages(capture, prepare, warn, folder) {
  const controller = new AbortController();
  const { signal } = controller;
  const expiresAt = performance.now() + PREIMAGE_BUDGET_MS;
  const expired = () => {
    if (!signal.aborted && performance.now() >= expiresAt) controller.abort();
    return signal.aborted;
  };
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(false);
    }, PREIMAGE_BUDGET_MS);
  });
  const snapshot = async read => {
    if (expired()) return null;
    const staged = capture.snapshot(read);
    const release = () => staged.release();
    signal.addEventListener("abort", release, { once: true });
    try {
      await staged.result;
      return expired() ? null : staged;
    } finally { signal.removeEventListener("abort", release); }
  };
  try {
    const complete = await Promise.race([prepare(snapshot, signal), deadline]);
    if (expired()) {
      warn?.("Pre-write journal check timed out");
      return false;
    }
    return complete !== false;
  } catch (error) {
    warn?.("Could not check the preimage. " + error.message);
    return false;
  } finally {
    clearTimeout(timer);
    if (folder) await folderReadsClosed(folder);
  }
}

// The calls in progress of one kind. The extension runs in Obsidian's renderer, where a Node
// AsyncLocalStorage must never be used: once V8 has compiled a frequently called getStore(), the next
// read made during a person's click never returns, and Obsidian freezes until it is killed (Electron
// 43.8.3, 43.8.9 and 45.3.4). A call is therefore recorded here while its promise is pending, and the
// layers below recognize it by its note and data.
class OpenCalls {
  #open = new Map();
  run(entry, call) {
    this.#open.set(entry, (this.#open.get(entry) ?? 0) + 1);
    let result;
    try {
      result = call();
    } catch (error) {
      this.#close(entry);
      throw error;
    }
    if (typeof result?.then !== "function") {
      this.#close(entry);
      return result;
    }
    return this.#settled(entry, result);
  }
  // Awaited here, a failure still reaches the caller, and only the caller.
  async #settled(entry, result) {
    try { return await result; } finally { this.#close(entry); }
  }
  #close(entry) {
    const count = this.#open.get(entry) - 1;
    if (count) this.#open.set(entry, count);
    else this.#open.delete(entry);
  }
  // Most recent first.
  all(match = () => true) { return [...this.#open.keys()].reverse().filter(match); }
  find(match) { return this.all(match)[0]; }
}

// V8 keeps the awaiting functions in the stack ("at async ..."): this name marks everything Sync awaits.
async function saveJournalSyncCall(call) { return await call(); }
const SYNC_FRAME = /\bsaveJournalSyncCall\b|\b(?:syncFileDown|_sync|syncFile|runSync|syncLoop|restoreVersion)\b.*\bapp\.js:\d+:\d+/;

function* chain(method) {
  for (let current = method; current; current = BELOW.get(current)) yield current;
}

function installNativeCapture(vault, markdownPrototype, capture, fileManager,
  normalizePath = name => name, { knownPlugin = () => false, sync, recovery, composer,
    modalPrototype, buttonPrototype, onSyncDownload, scriptSettings = () => ({}), openViews = () => [],
    agentPlugins = AGENT_PLUGINS } = {}) {
  const adapter = vault.adapter;
  const nativeFs = adapter.fsPromises;
  if (!nativeFs || !adapter.files || typeof nativeFs.writeFile !== "function" ||
      typeof vault.modify !== "function" || typeof adapter.write !== "function" ||
      typeof markdownPrototype.save !== "function" || typeof markdownPrototype.getViewData !== "function") {
    return null;
  }

  // Editor saves, their Vault calls, Vault calls with a known local caller, file-manager actions, File
  // Recovery restores, Note Composer extractions, and the adapter operations all of them lead to.
  const editors = new OpenCalls();
  const traces = new OpenCalls();
  const localCalls = new OpenCalls();
  const fileActions = new OpenCalls();
  const recoveries = new OpenCalls();
  const extractions = new OpenCalls();
  const operations = new OpenCalls();
  // Bytes received from Sync: a plugin can pass them on later, from a timer, with no Sync frame left.
  const syncedData = new WeakSet();
  const watchedServers = new WeakSet();
  const editorStates = new WeakMap();
  const editorViews = new WeakMap();
  const wrappedEditors = new WeakSet();
  const codeMirrorViews = new WeakMap();
  const wrappedCodeMirror = new WeakSet();
  const restore = [];
  const installed = [];
  const hookFor = new WeakMap();
  let enabled = true;
  // The adapter operation being called, for the synchronous part of the call only.
  let entering;
  let dispatched;
  const hasTrigger = typeof vault.trigger === "function";
  const watchedEvents = new Set(["create", "modify", "delete", "rename"]);
  const agents = new Set(agentPlugins);

  async function* notesIn(folder, signal, turn = { until: performance.now() + 5 }) {
    if (!Array.isArray(folder?.children)) return;
    // The Vault can remove or insert siblings while a read yields.
    for (const child of folder.children.slice()) {
      if (signal.aborted) return;
      if (performance.now() >= turn.until) {
        await new Promise(resolve => setImmediate(resolve));
        turn.until = performance.now() + 5;
        if (signal.aborted) return;
      }
      if (Array.isArray(child.children)) yield* notesIn(child, signal, turn);
      else if (isNote(child.path)) yield child;
    }
  }

  async function* folderNotes(folder, source, signal) {
    const visited = new Map();
    const prefix = source + "/";
    let found;
    do {
      found = false;
      for await (const file of notesIn(folder, signal)) {
        const name = file.path;
        if (!name.startsWith(prefix) || visited.get(file) === name) continue;
        visited.set(file, name);
        found = true;
        yield name;
      }
      // A new child or a replacement at a previously read path can arrive
      // during a read. Recheck within the same operation deadline.
    } while (found && !signal.aborted);
  }

  function belongsTo(file, folder) {
    for (let parent = file.parent; parent; parent = parent.parent) {
      if (parent === folder) return true;
    }
    return false;
  }

  function stackFrames(wrapper) {
    const savedLimit = Error.stackTraceLimit;
    const limit = 48;
    const trace = {};
    try {
      Error.stackTraceLimit = limit;
      Error.captureStackTrace(trace, hookFor.get(wrapper) ?? wrapper);
      const frames = typeof trace.stack === "string" ? trace.stack.split("\n").slice(1) : [];
      return frames.length === limit ? [] : frames;
    } finally {
      Error.stackTraceLimit = savedLimit;
    }
  }

  function isRemote(frames, data) {
    return (typeof data === "object" && data !== null && syncedData.has(data)) ||
      frames.some(frame => SYNC_FRAME.test(frame) ||
        [...frame.matchAll(PLUGIN_FRAME)].some(match => SYNC_PLUGINS.has(match[1] ?? match[2])));
  }

  // Obsidian's adapter runs one queued operation at a time: an operation still waiting in that queue is
  // not the one that is writing or announcing a change now.
  function operate(scope, call) {
    return operations.run(scope, () => {
      const prior = entering;
      entering = scope;
      try { return call(); }
      finally {
        entering = prior;
        // A layer below went asynchronous before it reached the queue.
        if (!scope.queued) scope.adrift = true;
      }
    });
  }

  function operationFor(event, name, oldName) {
    return operations.find(scope => !scope.waiting && (scope.path === name ||
      (event === "delete" && scope.deletionRoot !== undefined && (scope.deletionRoot === name ||
        (scope.deletionRoot.endsWith("/") && name?.startsWith(scope.deletionRoot)))) ||
      (event === "rename" && scope.renamed !== undefined &&
        (scope.renamed === oldName || oldName?.startsWith(scope.renamed + "/")))));
  }

  function writingTo(name, data) {
    const scopes = operations.all(scope => !scope.waiting && scope.path === name);
    return scopes.find(scope => scope.data === data) ?? scopes[0];
  }

  function knownLocalCaller(wrapper, method, name, data) {
    const frames = stackFrames(wrapper);
    if (!frames.length || isRemote(frames, data)) return false;
    const frame = frames[0];
    const plugins = [...frame.matchAll(PLUGIN_FRAME)];
    const { templaterFolder, customFolder, customFiles = [] } = scriptSettings();
    // Templater gives files from its configured scripts folder blob URLs. Its
    // loader marks exported functions and the evaluation frame identifies it.
    if (templaterFolder && frames.some(frame => /\bblob:app:\/\/obsidian\.md\//.test(frame)) &&
        frames.some(frame => [...frame.matchAll(PLUGIN_FRAME)]
          .some(match => (match[1] ?? match[2]) === "templater-obsidian"))) return true;
    if (plugins.length) return plugins.every(match => knownPlugin(match[1] ?? match[2]));
    if (frames.some(frame => {
      const script = /(?:\(|^\s*at )([^():]+\.js):\d+:\d+\)?$/.exec(frame)?.[1];
      return script && !script.includes("\\") && !script.startsWith("/") && !script.split("/").includes("..") &&
        ([templaterFolder, customFolder].some(folder => folder && script.startsWith(folder + "/")) ||
          customFiles.includes(script)) && vault.getFileByPath?.(script);
    })) return true;
    const section = extractions.find(item => item.path === name && !item.used);
    // As for the core gestures below, a plugin frame anywhere in the stack makes it a plugin write.
    if (method === "process" && section &&
        /\bapp\.js:\d+:\d+\)?$/.test(frame) && !frames.some(item => [...item.matchAll(PLUGIN_FRAME)].length)) {
      section.used = true;
      return "intentional";
    }
    if (!CORE_WRITES[method]?.test(frame) || !/\bapp\.js:\d+:\d+\)?$/.test(frame)) return false;
    const coreGesture = method === "modify" ||
      (method === "process" && /\b(?:updateInternalLinks|renameProperty|renameTagInFile|saveFrontmatter)\b/.test(frame));
    if (coreGesture && !frames.some(item => [...item.matchAll(PLUGIN_FRAME)].length)) return "intentional";
    return true;
  }

  function consumeCall(method, name, data) {
    const call = localCalls.find(item => !item.used && item.method === method && item.path === name &&
      (method === "delete" || item.data === data));
    if (call) call.used = true;
    return call ?? false;
  }

  // One layer calls the method it was put over, and only that one. A repair puts a new layer over what is
  // there now instead of pointing the old layer at it: a wrapper that still calls the old layer goes down
  // to the method below, never back up, so no repair can create a loop. A call an upper layer already
  // accounts for passes once through each lower layer untouched; any other call that reaches a lower
  // layer (a wrapper's own write to another note, a second write) is a new call with its own capture.
  function replace(target, key, factory) {
    const layers = [];
    const calls = new OpenCalls();
    let own;
    let missed;
    function install() {
      own = Object.getOwnPropertyDescriptor(target, key);
      const current = target[key];
      const top = layers.at(-1);
      if (top && (typeof factory !== "function" || current === top.original)) {
        target[key] = top.hook;
        return;
      }
      const layer = { depth: layers.length, original: current };
      if (typeof factory !== "function") layer.hook = factory;
      else {
        const replacement = factory(function (...args) { return current.apply(this, args); });
        layer.hook = function guardedHook(...args) {
          if (!enabled) return current.apply(this, args);
          if (layers.length === 1) return replacement.apply(this, args);
          const above = calls.find(call => call.depth > layer.depth && !call.passed.has(layer) &&
            call.self === this && call.first === args[0]);
          if (above) {
            above.passed.add(layer);
            return current.apply(this, args);
          }
          return calls.run({ depth: layer.depth, self: this, first: args[0], passed: new Set() },
            () => replacement.apply(this, args));
        };
        hookFor.set(replacement, layer.hook);
      }
      JOURNAL_HOOKS.add(layer.hook);
      BELOW.set(layer.hook, current);
      layers.push(layer);
      target[key] = layer.hook;
    }
    install();
    // The hook is off when the method is one that lay below any of its layers (the native one included,
    // under the agent gate), or a gate or capture layer. Any other method is a wrapper over the hook.
    const detached = () => {
      const current = target[key];
      // A wrapper that is removed puts back the layer it was put over: that layer captures, the later ones are gone.
      const back = layers.find(layer => layer.hook === current);
      if (back) layers.length = back.depth + 1;
      return !back && (current === missed || JOURNAL_HOOKS.has(current) ||
        AGENT_GATE_HOOKS.has(current) ||
        layers.some(layer => [...chain(layer.original)].includes(current)));
    };
    installed.push({ detached, repair() {
      if (!detached()) return false;
      missed = undefined;
      install();
      return true;
    } });
    restore.unshift(() => {
      if (target[key] !== layers.at(-1).hook) return;
      if (own) Object.defineProperty(target, key, own);
      else delete target[key];
    });
    return () => { if (target[key] !== layers.at(-1).hook) missed = target[key]; };
  }

  function uninstall() {
    enabled = false;
    for (const restoreOne of restore) restoreOne();
  }

  // Sync passes the bytes it pulled to the Vault. Recognize them however late a plugin forwards them.
  function watchPulls(server) {
    if (typeof server?.pull !== "function" || watchedServers.has(server)) return;
    const own = Object.getOwnPropertyDescriptor(server, "pull");
    const pull = server.pull;
    async function watchedPull(...args) {
      const data = await pull.apply(this, args);
      if (enabled && typeof data === "object" && data !== null) syncedData.add(data);
      return data;
    }
    try {
      server.pull = watchedPull;
      watchedServers.add(server);
    } catch { return; /* A sealed server object: its Sync frames still identify it. */ }
    // Sync makes a server object per connection: waiting for uninstall must not keep the old ones alive.
    const watched = new WeakRef(server);
    restore.push(() => {
      const target = watched.deref();
      if (target?.pull !== watchedPull) return;
      if (own) Object.defineProperty(target, "pull", own);
      else delete target.pull;
    });
  }

  try {
    for (const method of SYNC_METHODS) {
      if (typeof sync?.[method] !== "function") continue;
      replace(sync, method, original => function (...args) {
        if (method !== "syncFileDown") return saveJournalSyncCall(() => original.apply(this, args));
        watchPulls(args[0]);
        return saveJournalSyncCall(async () => {
          onSyncDownload?.();
          try { return await original.apply(this, args); }
          finally { onSyncDownload?.(); }
        });
      });
    }

    if (typeof composer?.extractSection === "function" && typeof fileManager?.runAsyncLinkUpdate === "function") {
      replace(composer, "extractSection", extractSection => function (source, ...args) {
        return extractions.run({ path: source?.path }, () => extractSection.call(this, source, ...args));
      });
      // Behind another link update, Obsidian runs the callback after extractSection has returned.
      replace(fileManager, "runAsyncLinkUpdate", runAsyncLinkUpdate => function linkUpdate(callback) {
        const sections = extractions.all();
        if (!sections.length || !stackFrames(linkUpdate).some(frame => /\bextractSection\b/.test(frame))) {
          return runAsyncLinkUpdate.call(this, callback);
        }
        return runAsyncLinkUpdate.call(this, sections.reduce((run, section) =>
          (...args) => extractions.run(section, () => run(...args)), callback));
      });
    }

    if (typeof recovery?.openModal === "function" && modalPrototype && buttonPrototype) {
      replace(recovery, "openModal", openModal => function (...args) {
        // File Recovery registers an anonymous Restore callback. Bind only the
        // button built by its history modal, and match the selected version.
        const open = modalPrototype.open;
        const onClick = buttonPrototype.onClick;
        let modal;
        modalPrototype.open = function (...openArgs) {
          if (this.plugin === recovery && this.textareaEl?.classList.contains("file-recovery-text")) modal = this;
          return open.apply(this, openArgs);
        };
        buttonPrototype.onClick = function (callback) {
          const button = this;
          const actions = this.buttonEl?.parentElement;
          if (!actions?.classList.contains("modal-setting-titlebar-actions") ||
              actions.querySelectorAll("button").length !== 2) return onClick.call(this, callback);
          return onClick.call(this, function restoreClick(event) {
            const version = modal?.currentVersion;
            // Only a person's click is a restore: the browser marks scripted clicks untrusted, and a
            // plugin calling this callback with its own event object leaves its frame on the stack.
            if (!version || !modal.modalEl.isConnected || !modal.modalEl.contains(button.buttonEl) || !isNote(version.path) ||
                typeof version.data !== "string" || event?.isTrusted !== true || pluginEdit(restoreClick)) return callback(event);
            return recoveries.run({ path: version.path, data: version.data }, () => callback(event));
          });
        };
        try {
          return openModal.apply(this, args);
        } finally {
          modalPrototype.open = open;
          buttonPrototype.onClick = onClick;
        }
      });
    }

    if (hasTrigger) {
      replace(vault, "trigger", trigger => function (event, ...args) {
        if (!watchedEvents.has(event)) return trigger.call(this, event, ...args);
        const prior = dispatched;
        const outer = entering;
        dispatched = { scope: operationFor(event, args[0]?.path, args[1]) };
        // Listeners may start their own I/O: it does not belong to this operation.
        entering = undefined;
        try {
          return trigger.call(this, event, ...args);
        } finally {
          dispatched = prior;
          entering = outer;
        }
      });
    }
    function pluginEdit(wrapper) {
      return stackFrames(wrapper).some(frame => /\bblob:app:\/\/obsidian\.md\//.test(frame) ||
        [...frame.matchAll(PLUGIN_FRAME)].length > 0);
    }

    function trackCodeMirror(view) {
      const cm = view.editor?.cm;
      if (typeof cm?.update !== "function") return;
      codeMirrorViews.set(cm, view);
      const prototype = Object.getPrototypeOf(cm);
      if (wrappedCodeMirror.has(prototype)) return;
      wrappedCodeMirror.add(prototype);
      replace(prototype, "update", update => function codeMirrorUpdate(transactions) {
        const current = editorStates.get(codeMirrorViews.get(this));
        if (current && !current.programmatic) {
          const changes = transactions.filter(transaction => transaction.docChanged);
          if (changes.length && (changes.some(transaction =>
            !USER_EDIT_EVENTS.some(event => transaction.isUserEvent?.(event))) || pluginEdit(codeMirrorUpdate))) {
            current.programmatic = true;
          }
        }
        return update.call(this, transactions);
      });
    }

    function trackView(view, text) {
      const state = { file: view.file, text, programmatic: false };
      editorStates.set(view, state);
      if (!view.editor) return;
      trackCodeMirror(view);
      editorViews.set(view.editor, view);
      const prototype = Object.getPrototypeOf(view.editor);
      if (wrappedEditors.has(prototype)) return;
      wrappedEditors.add(prototype);
      for (const method of ["setValue", "replaceRange", "replaceSelection", "transaction"]) {
        if (typeof prototype[method] !== "function") continue;
        replace(prototype, method, edit => function editorEdit(...args) {
          const current = editorStates.get(editorViews.get(this));
          if (current && !current.programmatic && pluginEdit(editorEdit)) current.programmatic = true;
          return edit.apply(this, args);
        });
      }
    }

    if (typeof markdownPrototype.setViewData === "function") {
      replace(markdownPrototype, "setViewData", setViewData => function loadEditor(data, ...args) {
        const result = setViewData.call(this, data, ...args);
        if (this.app.vault === vault && this.file && typeof data === "string") {
          if (!pluginEdit(loadEditor)) trackView(this, data);
          else {
            // A plugin replaced the displayed text: the next save cannot prove what the person saw.
            const current = editorStates.get(this);
            if (current) current.programmatic = true;
          }
        }
        return result;
      });
    }
    for (const view of openViews()) {
      if (view.file && typeof view.data === "string") trackView(view, view.data);
    }
    replace(markdownPrototype, "save", save => function saveEditor(...args) {
      if (this.app.vault !== vault || !this.file) return save.apply(this, args);
      if (capture.repairHooks?.()) return markdownPrototype.save.apply(this, args);
      const state = editorStates.get(this);
      const editorBase = state?.file === this.file && !state.programmatic && !pluginEdit(saveEditor) ? state : undefined;
      return editors.run({ view: this, file: this.file, state, editorBase, versions: [] }, () => save.apply(this, args));
    });
    replace(markdownPrototype, "getViewData", getViewData => function (...args) {
      const data = getViewData.apply(this, args);
      const token = editors.find(item => item.view === this && !item.used);
      if (token && typeof data === "string" && !token.versions.includes(data)) token.versions.push(data);
      return data;
    });
    const modifyHook = replace(vault, "modify", modify => function modifyWithProvenance(file, data, ...args) {
      const token = typeof data === "string" ? editors.find(item =>
        !item.used && item.file === file && item.versions.includes(data)) : undefined;
      if (!token || isRemote(stackFrames(modifyWithProvenance), data)) {
        const provenance = knownLocalCaller(modifyWithProvenance, "modify", file?.path, data);
        const write = () => modify.call(this, file, data, ...args);
        return provenance ? localCalls.run({ method: "write", path: file?.path, data,
          intentional: provenance === "intentional" }, write) : write();
      }
      token.used = true;
      const trace = { editorPath: file.path, editorData: data, editorToken: token, reachedWrite: false };
      return traces.run(trace, async () => {
        const result = await modify.call(this, file, data, ...args);
        if (!trace.reachedWrite) capture.degraded();
        return result;
      });
    });

    for (const [method, target] of [
      ["create", "write"], ["createBinary", "writeBinary"], ["modifyBinary", "writeBinary"],
      ["append", "append"], ["process", "process"], ["rename", "rename"], ["delete", "delete"], ["trash", "delete"],
    ]) {
      const original = vault[method];
      if (typeof original !== "function") continue;
      replace(vault, method, original => function vaultWithProvenance(file, data, ...args) {
        const name = typeof file === "string" ? file : file?.path;
        const provenance = knownLocalCaller(vaultWithProvenance, method, name, data);
        const run = () => original.call(this, file, data, ...args);
        return provenance ? localCalls.run({ method: target, intentional: provenance === "intentional",
          path: name === undefined ? undefined : normalizePath(name),
          data: target === "rename" && typeof data === "string" ? normalizePath(data) : data }, run) : run();
      });
    }

    // Scope interception to this Desktop adapter. Node's shared fs APIs stay untouched.
    const fs = Object.create(nativeFs);
    const vaultPath = adapter.getBasePath();
    fs.writeFile = async function (filename, data, options) {
      const started = performance.now();
      const expiresAt = started + PREIMAGE_BUDGET_MS;
      const relative = typeof filename === "string" && inside(vaultPath, filename)
        ? path.relative(vaultPath, filename).split(path.sep).join("/") : null;
      // A note written with no operation in progress went around the adapter hooks: capture its bytes here
      // as an external write, and put the hooks back now rather than at the next periodic check.
      const scope = isNote(relative) ? writingTo(relative, data) ??
        { path: relative, event: Object.hasOwn(adapter.files, relative) ? "modify" : "create", bypassed: true } : undefined;
      if (scope?.bypassed) capture.repairHooks?.();
      const tracked = scope &&
        ((typeof data === "string" && (options === "utf8" || options === undefined)) ||
          (ArrayBuffer.isView(data) && data.BYTES_PER_ELEMENT === 1));
      const size = tracked ? typeof data === "string" ? Buffer.byteLength(data) : data.byteLength : 0;
      // Strings are immutable; copy mutable bytes before Obsidian yields to I/O.
      const bytes = tracked && size <= MAX_CAPTURE_BYTES
        ? typeof data === "string" ? data : Buffer.from(data)
        : null;
      const finish = tracked ? capture.beginWrite?.(relative) : undefined;
      try {
        const { preimageCaptureId, latePreimage } = tracked ? await prepareWritePreimage(relative, filename, expiresAt) : {};
        let result;
        try {
          if (tracked) capture.nativeWait?.(performance.now() - started, PREIMAGE_BUDGET_MS);
          result = await nativeFs.writeFile.call(nativeFs, filename, data, options);
        } catch (error) {
          latePreimage?.release();
          throw error;
        }
        if (tracked) {
          latePreimage?.written();
          if (scope.trace) scope.trace.reachedWrite = true;
          if (bytes === null) {
            latePreimage?.release();
            capture.failed("Markdown save exceeds the capture limit");
          } else {
            scope.written = bytes;
            const fromEditor = scope.editorData !== undefined && scope.editorData === data;
            const token = fromEditor ? scope.editorToken : undefined;
            scope.writtenCapture = capture.submit({
              path: relative,
              origin: fromEditor ? "editor-save" : scope.local ? "local" : "external",
              ...(fromEditor && !token?.editorBase ? { unattestedEditor: true } : {}),
              ...(scope.intentionalLocal ? { intentionalLocal: true } : {}),
              ...(scope.restore ? { personAction: "restore" } : {}),
              event: scope.event,
              ...(latePreimage ? { preimageUnknown: true } : {}),
              ...(preimageCaptureId ? { preimageCaptureId } : {}),
              observedMs: Date.now(),
            }, bytes, undefined, { latePreimage, editorBase: token?.editorBase });
            if (token && token.view.file === token.file && editorStates.get(token.view) === token.state) {
              trackView(token.view, data);
            }
          }
        }
        return result;
      } finally {
        finish?.();
      }
    };
    replace(adapter, "fsPromises", fs);

    for (const method of ["write", "writeBinary", "process", "append"]) {
      const original = adapter[method];
      if (typeof original !== "function") continue;
      replace(adapter, method, original => function adapterWrite(name, ...args) {
        if (!isNote(name)) return original.call(this, name, ...args);
        const data = args[0];
        const remote = isRemote(stackFrames(adapterWrite), data);
        const editable = !remote && method === "write" && typeof data === "string";
        const trace = editable ? traces.find(item =>
          !item.claimed && item.editorPath === name && item.editorData === data) : undefined;
        const direct = editable && !trace ? editors.find(item =>
          !item.used && item.file?.path === name && item.versions.includes(data)) : undefined;
        const editorData = trace || direct ? data : undefined;
        if (trace) trace.claimed = true;
        if (direct) {
          direct.used = true;
          modifyHook();
        }
        const event = method === "append" || Object.hasOwn(adapter.files, name) || editorData !== undefined ? "modify" : "create";
        const recovered = editable && recoveries.find(item => !item.used && item.path === name && item.data === data);
        if (recovered) recovered.used = true;
        const call = !remote && !recovered && editorData === undefined && consumeCall(method, name, data);
        const local = editorData !== undefined || Boolean(recovered) || Boolean(call);
        return operate({ path: name, data, event, editorData, editorToken: trace ? trace.editorToken : direct, trace,
          local, intentionalLocal: Boolean(recovered) || call?.intentional, restore: Boolean(recovered) },
          () => original.call(this, name, ...args));
      });
    }

    // A file-manager call is an explicit local action. Vault/adapter calls and
    // filesystem watcher callbacks alone carry no author. Match both paths
    // before passing that provenance into the adapter operation's async scope.
    // An agent plugin's call (the bridge's governed delete and move), found as
    // the agent gate finds it, is no person's gesture: it is a plugin's local
    // write, as through vault.rename or vault.trash.
    for (const [method, event] of [["renameFile", "rename"], ["trashFile", "delete"]]) {
      const original = fileManager?.[method];
      if (typeof original !== "function") continue;
      replace(fileManager, method, original => function managerWithProvenance(file, ...args) {
        if (this !== fileManager || !file || typeof file.path !== "string" ||
            (event === "rename" && typeof args[0] !== "string") ||
            isRemote(stackFrames(managerWithProvenance))) {
          return original.call(this, file, ...args);
        }
        const action = {
          event, file, source: file.path,
          destination: event === "rename" ? normalizePath(args[0]) : undefined,
          agent: Boolean(agentCaller(hookFor.get(managerWithProvenance) ?? managerWithProvenance, agents)),
        };
        return fileActions.run(action, async () => {
          try {
            return await original.call(this, file, ...args);
          } finally {
            action.finished = true;
          }
        });
      });
    }

    // An agent's frame at the adapter, or an agent's own action on the same note, takes the person's
    // provenance away: two actions in progress on one note are told apart on the careful side.
    function matchingAction(hook, event, source, destination) {
      if (isRemote(stackFrames(hook))) return;
      const matches = fileActions.all(action => action.event === event && !action.finished &&
        action.source === source && action.destination === destination);
      const action = matches.find(item => item.agent) ?? matches[0];
      if (!action) return;
      if (agentCaller(hookFor.get(hook) ?? hook, agents)) action.agent = true;
      action.adapterMatched = true;
      return action;
    }

    async function prepareWritePreimage(name, filename, expiresAt) {
      let writing = false;
      let version;
      let readStartedBeforeWrite = false;
      const readVersion = () => stat(filename, { bigint: true }).then(state =>
        state.isFile() ? diskVersion(state) : undefined, error => error.code === "ENOENT" ? null : undefined);
      const before = readVersion().then(state => {
        if (!writing && version === undefined) version = state;
        return state;
      });
      const staged = capture.snapshot(reserve => readSnapshot(filename, reserve, false, state => {
        if (writing) return;
        readStartedBeforeWrite = true;
        version = state;
      }).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      }));
      let timer;
      const remaining = expiresAt - performance.now();
      const result = remaining <= 0 ? null : await Promise.race([staged.result,
        new Promise(resolve => { timer = setTimeout(resolve, remaining, null); })]);
      clearTimeout(timer);
      if (result && !result.error && performance.now() < expiresAt) {
        const present = result.value !== null;
        const id = capture.submit({ path: notePath(name), event: present ? "modify" : "delete",
          origin: "external", gapOnly: true, ...(present ? { retainFirstPreimage: true } : {}), observedMs: Date.now() }, staged);
        return { preimageCaptureId: present ? id : undefined };
      }

      // A late read cannot become an external entry. Only use it to identify
      // bytes that came from before the write, or the pre-write disk version.
      writing = true;
      const after = Promise.withResolvers();
      const proofVersion = version === undefined
        ? Promise.all([before, after.promise]).then(([pending, written]) =>
          // The stat was requested before the write, although its callback
          // missed the deadline. Exclude the state of the completed write.
          pending && written && pending !== written ? pending : undefined)
        : Promise.resolve(version);
      return {
        latePreimage: {
          version,
          written() { after.resolve(version === undefined ? readVersion() : undefined); },
          result: Promise.all([staged.result, proofVersion]).then(([{ value, error }, checkedVersion]) => ({
            bytes: readStartedBeforeWrite && !error ? value ?? undefined : undefined,
            version: checkedVersion,
          })),
          release: staged.release,
        },
      };
    }

    async function submitPreimage(name, filename, snapshot) {
      const staged = await snapshot(reserve => readSnapshot(filename, reserve).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      }));
      if (!staged) return false;
      const { value, error } = await staged.result;
      if (error) {
        staged.release();
        throw error;
      }
      capture.submit({ path: notePath(name), event: value === null ? "delete" : "modify",
        origin: "external", gapOnly: true, observedMs: Date.now() }, staged);
      return true;
    }

    if (typeof adapter.rename === "function") {
      replace(adapter, "rename", rename => function adapterRename(source, destination, ...args) {
        const action = matchingAction(adapterRename, "rename", source, destination);
        const localRename = !isRemote(stackFrames(adapterRename)) && consumeCall("rename", source, destination)
          ? { source, destination } : null;
        if (!action && !localRename) return rename.call(this, source, destination, ...args);
        const folder = adapter.files[source]?.type === "folder";
        const prepare = () => boundedPreimages(capture, async (snapshot, signal) => {
          const sources = folder ? folderNotes(action?.file ?? vault.getAbstractFileByPath?.(source), source, signal)
            : isNote(source) ? [source] : [];
          for await (const name of sources) {
            try {
              if (signal.aborted || !await submitPreimage(name, adapter.getFullPath(name), snapshot)) break;
            } catch (error) {
              capture.failed("Could not check the preimage of " + name + ". " + error.message);
            }
          }
        }, message => capture.failed(message + ": " + source), folder && adapter.getFullPath(source));
        return operate({ action, localRename, prepare, renamed: source }, async () => {
          const finishSource = capture.beginWrite?.(folder ? source + "/" : source);
          const finishDestination = capture.beginWrite?.(folder ? destination + "/" : destination);
          try {
            if (typeof adapter.queue !== "function") await prepare();
            return await rename.call(this, source, destination, ...args);
          } finally {
            finishSource?.();
            finishDestination?.();
          }
        });
      });
    }

    // Bind the operation to its turn in the adapter's queue: its preimages are read there, and until
    // then it owns neither the writes nor the events of the operations before it.
    if (typeof adapter.queue === "function") {
      replace(adapter, "queue", queue => function (run, ...args) {
        const scope = entering ?? operations.find(item => item.adrift && item.prepare && !item.queued);
        if (!scope || scope.queued) return queue.call(this, run, ...args);
        scope.queued = scope.waiting = true;
        return queue.call(this, function (...queuedArgs) {
          scope.waiting = false;
          return operations.run(scope, () => {
            const { prepare } = scope;
            if (!prepare) return run.apply(this, queuedArgs);
            scope.prepare = null;
            return prepare().then(() => run.apply(this, queuedArgs));
          });
        }, ...args);
      });
    }

    for (const method of ["remove", "rmdir", "trashLocal", "trashSystem"]) {
      const original = adapter[method];
      if (typeof original !== "function") continue;
      replace(adapter, method, original => function adapterDelete(name, ...args) {
        if (!isNote(name) && adapter.files[name]?.type !== "folder") {
          return original.call(this, name, ...args);
        }
        const deleted = new Map();
        const folder = adapter.files[name]?.type === "folder";
        const action = matchingAction(adapterDelete, "delete", name);
        const prepare = () => boundedPreimages(capture, async (snapshot, signal) => {
          const names = folder ? folderNotes(action?.file ?? vault.getAbstractFileByPath?.(name), name, signal) : [name];
          for await (const child of names) {
            if (signal.aborted) break;
            const staged = await snapshot(reserve => readSnapshot(adapter.getFullPath(child), reserve));
            if (staged) {
              deleted.get(child)?.release();
              deleted.set(child, staged);
            }
          }
        }, message => capture.failed(message + ": " + name), folder && adapter.getFullPath(name));
        const localDelete = !isRemote(stackFrames(adapterDelete)) && consumeCall("delete", name);
        return operate({ deleted, action, prepare, localDelete, deletionRoot: folder ? name + "/" : name },
          async () => {
          const finish = capture.beginWrite?.(folder ? name + "/" : name);
          try {
            if (typeof adapter.queue !== "function") await prepare();
            return await original.call(this, name, ...args);
          } finally {
            finish?.();
            for (const snapshot of deleted.values()) {
              if (!snapshot.consumed) snapshot.release();
            }
          }
        });
      });
    }
  } catch (error) {
    uninstall();
    throw error;
  }

  return { uninstall, healthy: () => installed.every(hook => !hook.detached()),
    repair: () => installed.map(hook => hook.repair()).some(Boolean),
    duringEvent: (name, event, file, oldName) => {
    const scope = hasTrigger ? dispatched?.scope : operationFor(event, name, oldName);
    const action = scope?.action;
    if (event === "rename" && action?.event === "rename" && action.adapterMatched && !action.finished &&
        !action.recordedChildren?.has(file) && oldName.startsWith(action.source + "/") &&
        belongsTo(file, action.file) && name === action.destination + oldName.slice(action.source.length)) {
      (action.recordedChildren ??= new WeakSet()).add(file);
      return { ...scope, local: true, explicit: !action.agent };
    }
    const local = action?.event === event && !action.finished && !action.recorded && action.file === file &&
      (event === "rename" ? action.source === oldName && action.destination === name : action.source === name);
    if (local) {
      action.recorded = true;
      return { ...scope, local: true, explicit: !action.agent };
    }
    const deletionRoot = scope?.deletionRoot;
    if (event === "delete" && deletionRoot &&
        (deletionRoot === name || (deletionRoot.endsWith("/") && name.startsWith(deletionRoot))) &&
        (action?.source !== name || action.file === file)) {
      // The adapter matched this delete, even if its snapshot timed out.
      return action && !action.finished && name.startsWith(action.source + "/")
        ? { ...scope, local: true, explicit: !action.agent } : scope;
    }
    if (event === "rename" && scope?.localRename && scope.localRename.source === oldName && scope.localRename.destination === name) {
      return { ...scope, local: true };
    }
    return scope?.path === name ? scope : undefined;
  } };
}

function observeVault(vault, TFile, capture, native) {
  const adapter = vault.adapter;
  function observe(event, file, oldName) {
    const name = file.path;
    if (!(file instanceof TFile) || (!isNote(name) && !isNote(oldName))) return;
    try {
      const observedMs = Date.now();
      const scope = native?.duringEvent(name, event, file, oldName);
      const nativeCaptureId = scope?.event === event ? scope.writtenCapture : undefined;
      const bytes = event === "delete" ? scope?.deleted?.get(name) ?? null
        : capture.snapshot(reserve => readSnapshot(adapter.getFullPath(name), reserve, !!nativeCaptureId));
      // Compare exact bytes: an external write can beat even the first stat after writeFile.
      capture.submit({
        path: notePath(name),
        origin: scope?.explicit ? "editor-save" :
          scope?.localDelete || (scope?.local && (scope?.event !== event || scope.written === undefined)) ? "local" : "external",
        event,
        observedMs,
        skipIfSame: event === "modify" || event === "create",
        ...(oldName !== undefined ? { fromPath: notePath(oldName) } : {}),
      }, bytes, scope?.event === event ? scope.written : undefined, { nativeCaptureId });
    } catch (error) {
      capture.failed(error.message);
    }
  }

  return [
    ...["create", "modify", "delete"].map(event => vault.on(event, file => observe(event, file))),
    vault.on("rename", (file, oldName) => observe("rename", file, oldName)),
  ];
}

// Plugins through which agents write: the Local REST API the MCP server uses in live mode, and the
// bridges this repository ships. While the journal cannot guarantee its captures, their writes to
// notes are refused. Every other writer is untouched, and a human save never waits on this gate.
const AGENT_PLUGINS = ["obsidian-local-rest-api", "obsidian-atomic-write-bridge", "obsidian-bases-bridge", "optimike-operon-bridge"];
const AGENT_WRITES_SUSPENDED = "SAVE_JOURNAL_AGENT_WRITES_SUSPENDED";
const AGENT_GATED = {
  vault: ["create", "createBinary", "modify", "modifyBinary", "append", "process", "rename", "delete", "trash", "copy"],
  adapter: ["write", "writeBinary", "append", "process", "rename", "remove", "rmdir", "trashLocal", "trashSystem", "copy"],
  fileManager: ["renameFile", "trashFile", "processFrontMatter"],
};
const AGENT_GATE_HOOKS = new WeakSet();

// The first agent plugin with a frame on the stack above `hook`, or null.
function agentCaller(hook, agents) {
  const savedLimit = Error.stackTraceLimit;
  const trace = {};
  try {
    Error.stackTraceLimit = 64;
    Error.captureStackTrace(trace, hook);
  } finally {
    Error.stackTraceLimit = savedLimit;
  }
  for (const frame of typeof trace.stack === "string" ? trace.stack.split("\n").slice(1) : []) {
    for (const match of frame.matchAll(PLUGIN_FRAME)) {
      const id = match[1] ?? match[2];
      if (agents.has(id)) return id;
    }
  }
  return null;
}

// A vault-relative path compared as the disk sees it: NFC, one separator, no dot segment, any case.
function normalizedRelative(name) {
  const normalized = path.posix.normalize(name.normalize("NFC").replace(/\\/g, "/")).replace(/^(?:\.\/|\/)+|\/+$/g, "");
  return normalized === "." ? "" : normalized;
}
function configKey(name) {
  return normalizedRelative(name).toLowerCase();
}

function resolveExisting(fullPath) {
  const tail = [];
  for (let current = path.resolve(fullPath); ; ) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

const FOLDER_METHODS = new Set(["rmdir", "rename", "remove", "trashLocal", "trashSystem", "copy"]);

function agentWriteError(reason, agent) {
  return Object.assign(new Error("Save journal suspended agent writes: " + reason +
    ". Human saves in Obsidian continue. Retry when the journal can capture again."),
  { code: AGENT_WRITES_SUSPENDED, agent, reason });
}

// Installed apart from the capture hooks, so it stays active when they fall back to events.
// suspended() returns the reason agent writes are refused, or null.
// The configuration folder stays open to agents (the Local REST API writes its own settings there), except
// what keeps the journal running: its own plugin folder, the list of enabled plugins, and the folders above them.
function installAgentGate(vault, fileManager, { suspended, onRefused = () => {}, agentPlugins = AGENT_PLUGINS,
  journalPlugin = "optimike-save-journal", journalDir: explicitJournalDir } = {}) {
  const adapter = vault?.adapter;
  if (!adapter || typeof suspended !== "function") return null;
  const agents = new Set(agentPlugins);
  const configDir = typeof vault.configDir === "string" && vault.configDir ? vault.configDir : null;
  const basePath = typeof adapter.getBasePath === "function"
    ? adapter.getBasePath()
    : typeof adapter.getFullPath === "function" ? adapter.getFullPath("") : null;
  const realBase = (() => {
    if (typeof basePath !== "string" || !basePath) return null;
    try { return fs.realpathSync.native(basePath); } catch { return null; }
  })();
  const physicalKey = name => {
    if (!realBase) return null;
    const full = typeof adapter.getFullPath === "function" ? adapter.getFullPath(name) : path.join(realBase, name);
    const resolved = resolveExisting(full);
    if (!resolved) return null;
    const relative = path.relative(realBase, resolved);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
    return configKey(relative);
  };
  const keysFor = name => {
    const lexical = configKey(name);
    const physical = physicalKey(name);
    return physical !== null && physical !== lexical ? [lexical, physical] : [lexical];
  };
  const config = configDir && configKey(configDir);
  const journalDir = typeof explicitJournalDir === "string" && explicitJournalDir
    ? configKey(explicitJournalDir)
    : config && config + "/plugins/" + configKey(journalPlugin);
  const outsideConfig = key => !config || (key !== config && !key.startsWith(config + "/"));
  const journalFiles = key => {
    if (!config && !journalDir) return false;
    if (key === "" || key === ".." || key.startsWith("../")) return true;
    if (config && (key === config || key === config + "/community-plugins.json" || config.startsWith(key + "/"))) return true;
    if (journalDir && (key === journalDir || key.startsWith(journalDir + "/") || journalDir.startsWith(key + "/"))) return true;
    return false;
  };
  const isFolderTarget = (name, key, method) => {
    if (method === "rmdir") return true;
    const raw = normalizedRelative(name);
    if (adapter.files?.[name]?.type === "folder" || adapter.files?.[raw]?.type === "folder") return true;
    if (!FOLDER_METHODS.has(method)) return false;
    if (realBase) {
      try {
        const full = typeof adapter.getFullPath === "function" ? adapter.getFullPath(name) : path.join(realBase, name);
        if (fs.statSync(full).isDirectory()) return true;
      } catch { /* missing or inaccessible */ }
    }
    if (adapter.files && typeof adapter.files === "object") {
      for (const [entry, info] of Object.entries(adapter.files)) {
        if (info?.type === "folder" && configKey(entry) === key) return true;
      }
    }
    return false;
  };
  const guarded = (name, method) => typeof name === "string" && keysFor(name).some(key =>
    (outsideConfig(key) && (isNote(key) || isFolderTarget(name, key, method))) || journalFiles(key));
  const nameOf = file => typeof file === "string" ? file : file?.path;

  const hooks = [];
  let enabled = true;
  // One gate layer calls the method it was put over, and only that one. A repair adds a new layer over
  // a wrapper instead of pointing the old layer at it: a wrapper that still calls the old layer then
  // goes down to the method below it, never back up to the wrapper.
  function layer(entry, original) {
    const hook = function agentWriteGate(file, ...args) {
      if (!enabled) return original.call(this, file, ...args);
      const reason = suspended();
      if (!reason) return original.call(this, file, ...args);
      const method = entry.method;
      const targets = [nameOf(file), typeof args[0] === "string" && /rename|copy/i.test(method) ? args[0] : undefined];
      const blockedTarget = targets.find(target => guarded(target, method));
      if (blockedTarget !== undefined) {
        const agent = agentCaller(hook, agents);
        if (agent) {
          const error = agentWriteError(reason, agent);
          try { onRefused({ agent, method, path: blockedTarget, reason }); } catch { /* the refusal stands */ }
          return Promise.reject(error);
        }
      }
      return original.call(this, file, ...args);
    };
    AGENT_GATE_HOOKS.add(hook);
    BELOW.set(hook, original);
    entry.original = original;
    entry.layers.add(hook);
    entry.hook = hook;
    return hook;
  }
  function guard(target, method) {
    if (typeof target?.[method] !== "function") return;
    const entry = { target, method, own: Object.hasOwn(target, method), layers: new WeakSet() };
    target[method] = layer(entry, target[method]);
    hooks.push(entry);
  }
  for (const method of AGENT_GATED.vault) guard(vault, method);
  for (const method of AGENT_GATED.adapter) guard(adapter, method);
  for (const method of AGENT_GATED.fileManager) guard(fileManager, method);

  return {
    agents: () => [...agents],
    // Another plugin may replace a method after the gate: wrap the replacement again. A capture hook put
    // over the gate calls through it; one put over anything else has no gate below, and gets one on top.
    repair() {
      let repaired = false;
      for (const entry of hooks) {
        const current = entry.target[entry.method];
        if ([...chain(current)].some(method => entry.layers.has(method))) continue;
        if (typeof current !== "function") continue;
        entry.own = Object.hasOwn(entry.target, entry.method);
        entry.target[entry.method] = layer(entry, current);
        repaired = true;
      }
      return repaired;
    },
    // A wrapper another plugin put over the gate keeps calling it; disabled, it only passes through.
    uninstall() {
      enabled = false;
      for (const entry of hooks) {
        if (entry.target[entry.method] !== entry.hook) continue;
        if (entry.own) entry.target[entry.method] = entry.original;
        else delete entry.target[entry.method];
      }
    },
  };
}

module.exports = { MAX_CAPTURE_BYTES, installNativeCapture, observeVault, readReconciliationSnapshot,
  installAgentGate, AGENT_PLUGINS, AGENT_WRITES_SUSPENDED };
