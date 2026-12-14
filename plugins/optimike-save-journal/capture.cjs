const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs");
const { open, realpath, stat } = require("node:fs/promises");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { inside, isNote, notePath } = require("./paths.cjs");

const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const PREIMAGE_BUDGET_MS = 100;
const JOURNAL_HOOKS = new WeakSet();
const USER_EDIT_EVENTS = ["input", "delete", "move", "undo", "redo"];
const RENDERER_CONTEXTS = new WeakMap();
const SYNC_PLUGINS = new Set(["obsidian-livesync", "remotely-save", "remotely-save-pro"]);
const SYNC_METHODS = ["_sync", "syncFileDown", "restoreVersion"];
const PLUGIN_FRAME = /\bplugin:([\w-]+):\d+:\d+|app:\/\/obsidian\.md\/_plugin\/[^\s()]+\?id=([\w-]+):\d+:\d+/g;
const CORE_WRITES = {
  process: /\b(?:processFrontMatter|updateInternalLinks|renameProperty|saveFrontmatter|insertIntoFile)\b/,
  create: /\bcreateNewFile\b/,
  modify: /\bselectSuggestion\b/,
};

function diskVersion({ size, mtimeNs, ctimeNs, ino }) {
  return [size, mtimeNs, ctimeNs, ino].join(":");
}

async function readSnapshot(filename, reserve, includeMetadata = false, observe) {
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
async function boundedPreimages(capture, prepare, warn) {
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
  } finally { clearTimeout(timer); }
}

function bindChannelMessages({ port1, port2 }, context) {
  for (const [sender, receiver] of [[port1, port2], [port2, port1]]) {
    const handler = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(receiver), "onmessage");
    if (!handler?.get || !handler.set) continue;
    const pending = new Map();
    let sent = 0;
    let received = 0;
    const contexts = new WeakMap();
    const listeners = new WeakMap();
    const post = sender.postMessage;
    sender.postMessage = function (...args) {
      const result = post.apply(this, args);
      const run = context();
      sent++;
      if (run) {
        if (pending.size === 64) pending.delete(pending.keys().next().value);
        pending.set(sent, run);
      }
      return result;
    };
    const add = receiver.addEventListener;
    const remove = receiver.removeEventListener;
    add.call(receiver, "message", event => {
      const run = pending.get(++received);
      if (run) {
        contexts.set(event, run);
        pending.delete(received);
      }
    }, true);
    function wrap(listener) {
      if (!listeners.has(listener)) {
        listeners.set(listener, function (event) {
          const run = contexts.get(event);
          const invoke = () => typeof listener === "function" ? listener.call(this, event) : listener.handleEvent(event);
          return run ? run(invoke) : invoke();
        });
      }
      return listeners.get(listener);
    }
    let onmessage = handler.get.call(receiver);
    Object.defineProperty(receiver, "onmessage", {
      configurable: true,
      get() { return onmessage; },
      set(listener) {
        onmessage = typeof listener === "function" ? listener : null;
        handler.set.call(this, onmessage && wrap(onmessage));
      },
    });
    receiver.addEventListener = function (event, listener, options) {
      return add.call(this, event, event === "message" && listener ? wrap(listener) : listener, options);
    };
    receiver.removeEventListener = function (event, listener, options) {
      return remove.call(this, event, event === "message" ? listeners.get(listener) ?? listener : listener, options);
    };
  }
}

function installNativeCapture(vault, markdownPrototype, capture, fileManager,
  normalizePath = name => name, { knownPlugin = () => false, sync, recovery, composer,
    modalPrototype, buttonPrototype, renderer, onSyncDownload, scriptSettings = () => ({}), openViews = () => [],
    agentPlugins = AGENT_PLUGINS } = {}) {
  const adapter = vault.adapter;
  const nativeFs = adapter.fsPromises;
  if (!nativeFs || !adapter.files || typeof nativeFs.writeFile !== "function" ||
      typeof vault.modify !== "function" || typeof adapter.write !== "function" ||
      typeof markdownPrototype.save !== "function" || typeof markdownPrototype.getViewData !== "function") {
    return null;
  }

  const editor = new AsyncLocalStorage();
  const editorStates = new WeakMap();
  const editorViews = new WeakMap();
  const wrappedEditors = new WeakSet();
  const codeMirrorViews = new WeakMap();
  const wrappedCodeMirror = new WeakSet();
  const operation = new AsyncLocalStorage();
  const localCall = new AsyncLocalStorage();
  const fileAction = new AsyncLocalStorage();
  const remoteWrite = new AsyncLocalStorage();
  const recoveryWrite = new AsyncLocalStorage();
  const extraction = new AsyncLocalStorage();
  const restore = [];
  const installed = [];
  const hookFor = new WeakMap();
  let enabled = true;
  let dispatchedScope;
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

  function isRemote(frames = []) {
    return remoteWrite.getStore() === true ||
      frames.some(frame => /\b(?:syncFileDown|_sync|syncFile|runSync|syncLoop|restoreVersion)\b.*\bapp\.js:\d+:\d+/.test(frame) ||
        [...frame.matchAll(PLUGIN_FRAME)].some(match => SYNC_PLUGINS.has(match[1] ?? match[2])));
  }

  function knownLocalCaller(wrapper, method, name) {
    const frames = stackFrames(wrapper);
    if (!frames.length || isRemote(frames)) return false;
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
    const section = extraction.getStore();
    // As for the core gestures below, a plugin frame anywhere in the stack makes it a plugin write.
    if (method === "process" && section?.path === name && !section.used &&
        /\bapp\.js:\d+:\d+\)?$/.test(frame) && !frames.some(item => [...item.matchAll(PLUGIN_FRAME)].length)) {
      section.used = true;
      return "intentional";
    }
    if (!CORE_WRITES[method]?.test(frame) || !/\bapp\.js:\d+:\d+\)?$/.test(frame)) return false;
    const coreGesture = method === "modify" ||
      (method === "process" && /\b(?:updateInternalLinks|renameProperty|saveFrontmatter)\b/.test(frame));
    if (coreGesture && !frames.some(item => [...item.matchAll(PLUGIN_FRAME)].length)) return "intentional";
    return true;
  }

  function consumeCall(method, name, data) {
    const call = localCall.getStore();
    if (!call || call.used || call.method !== method || call.path !== name || isRemote()) return false;
    if (method !== "delete" && call.data !== data) return false;
    call.used = true;
    return call;
  }
  function replace(target, key, factory) {
    let own = Object.getOwnPropertyDescriptor(target, key);
    let original = target[key];
    let missed;
    // The methods a repair moved this hook off, oldest first. A wrapper that still calls this hook can
    // sit under the method it was repaired over: the same call coming back into the hook then goes on
    // to the method that was under it at that point, not back up through the wrapper.
    const below = [];
    const entered = new AsyncLocalStorage();
    const replacement = typeof factory === "function" ? factory(function (...args) {
      return new.target ? Reflect.construct(original, args) : original.apply(this, args);
    }) : factory;
    const hook = typeof replacement === "function" ? function guardedHook(...args) {
      const outer = below.length ? entered.getStore() : undefined;
      // The same call: same receiver and same first argument (the note), once. A wrapper may add options.
      if (outer && !outer.used && outer.depth < below.length && outer.self === this && outer.first === args[0]) {
        outer.used = true;
        const next = below[below.length - 1 - outer.depth];
        return entered.run({ self: this, first: args[0], depth: outer.depth + 1, used: false }, () =>
          new.target ? Reflect.construct(next, args, new.target) : next.apply(this, args));
      }
      const implementation = enabled ? replacement : original;
      const call = () => new.target ? Reflect.construct(implementation, args, new.target) : implementation.apply(this, args);
      return below.length ? entered.run({ self: this, first: args[0], depth: 0, used: false }, call) : call();
    } : replacement;
    if (key === "MessageChannel") hook.prototype = original.prototype;
    if (typeof hook === "function") hookFor.set(replacement, hook);
    JOURNAL_HOOKS.add(hook);
    target[key] = hook;
    // An agent gate layer on top means the gate repaired over a replacement that may no longer call
    // this hook: go back on top of it.
    const detached = () => {
      const current = target[key];
      return current !== hook && (current === original || current === missed || JOURNAL_HOOKS.has(current) ||
        AGENT_GATE_HOOKS.has(current));
    };
    installed.push({ detached, repair() {
      if (!detached()) return false;
      own = Object.getOwnPropertyDescriptor(target, key);
      if (target[key] !== original) below.push(original);
      original = target[key];
      missed = undefined;
      target[key] = hook;
      return true;
    } });
    restore.unshift(() => {
      if (target[key] !== hook) return;
      if (own) Object.defineProperty(target, key, own);
      else delete target[key];
    });
    return () => { if (target[key] !== hook) missed = target[key]; };
  }

  function uninstall() {
    enabled = false;
    if (renderer && RENDERER_CONTEXTS.get(renderer) === scheduledContext) RENDERER_CONTEXTS.delete(renderer);
    for (const restoreOne of restore) restoreOne();
  }

  function scheduledContext() {
    const remote = remoteWrite.getStore();
    const edit = editor.getStore();
    const write = operation.getStore();
    const call = localCall.getStore();
    if (!remote && !edit && !write && !call) return;
    return callback => remoteWrite.run(remote, () => editor.run(edit, () =>
      operation.run(write, () => localCall.run(call, callback))));
  }

  try {
    // Browser timers drop Node async context. Bind only the context of the
    // originating operation to its callback, even when the caller returned.
    for (const method of ["setTimeout", "setInterval"]) {
      if (typeof renderer?.[method] !== "function") continue;
      replace(renderer, method, schedule => function (callback, delay, ...args) {
        let run = scheduledContext();
        if (typeof callback !== "function" || !run) {
          return schedule.call(this, callback, delay, ...args);
        }
        return schedule.call(this, function (...values) {
          const current = run;
          run = undefined;
          const invoke = () => callback.apply(this, values);
          return current ? current(invoke) : invoke();
        }, delay, ...args);
      });
    }

    if (typeof renderer?.MessageChannel === "function") {
      RENDERER_CONTEXTS.set(renderer, scheduledContext);
      replace(renderer, "MessageChannel", Channel => function (...args) {
        if (!new.target) return Channel.apply(this, args);
        const channel = new Channel(...args);
        bindChannelMessages(channel, () => RENDERER_CONTEXTS.get(renderer)?.());
        return channel;
      });
    }

    for (const method of SYNC_METHODS) {
      const original = sync?.[method];
      if (typeof original !== "function") continue;
      replace(sync, method, original => function (...args) {
        if (method === "syncFileDown" && onSyncDownload) {
          return remoteWrite.run(true, async () => {
            onSyncDownload();
            try { return await original.apply(this, args); }
            finally { onSyncDownload(); }
          });
        }
        return remoteWrite.run(true, () => original.apply(this, args));
      });
    }

    if (typeof composer?.extractSection === "function" && typeof fileManager?.runAsyncLinkUpdate === "function") {
      replace(composer, "extractSection", extractSection => function (source, ...args) {
        return extraction.run({ path: source?.path }, () => extractSection.call(this, source, ...args));
      });
      replace(fileManager, "runAsyncLinkUpdate", runAsyncLinkUpdate => function (callback) {
        const section = extraction.getStore();
        return runAsyncLinkUpdate.call(this, section ? (...args) =>
          extraction.run(section, () => callback(...args)) : callback);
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
            return recoveryWrite.run({ path: version.path, data: version.data }, () => callback(event));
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
        const prior = dispatchedScope;
        dispatchedScope = { scope: operation.getStore(), action: fileAction.getStore() };
        try {
          // Listeners may start their own I/O. Only the synchronous journal
          // observer can read this event's attribution, never that later I/O.
          return remoteWrite.exit(() => operation.exit(() => localCall.exit(() => editor.exit(() =>
            fileAction.exit(() => trigger.call(this, event, ...args))))));
        } finally {
          dispatchedScope = prior;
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
      return editor.run({ view: this, file: this.file, state, editorBase }, () => save.apply(this, args));
    });
    replace(markdownPrototype, "getViewData", getViewData => function (...args) {
      const data = getViewData.apply(this, args);
      const token = editor.getStore();
      if (token?.view === this && !token.used) token.data = data;
      return data;
    });
    const modifyHook = replace(vault, "modify", modify => function modifyWithProvenance(file, data, ...args) {
      const token = editor.getStore();
      if (!token || token.file !== file || token.data !== data || token.used || isRemote()) {
        const provenance = knownLocalCaller(modifyWithProvenance, "modify", file?.path);
        const claim = provenance
          ? { method: "write", path: file?.path, data, intentional: provenance === "intentional" } : null;
        return localCall.run(claim, () => modify.call(this, file, data, ...args));
      }
      token.used = true;
      const trace = { editorPath: file.path, editorData: data, editorToken: token, reachedWrite: false };
      return operation.run(trace, async () => {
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
        const provenance = knownLocalCaller(vaultWithProvenance, method, name);
        const claim = provenance
          ? { method: target, intentional: provenance === "intentional", path: name === undefined ? undefined : normalizePath(name),
            data: target === "rename" && typeof data === "string" ? normalizePath(data) : data } : null;
        return localCall.run(claim, () => original.call(this, file, data, ...args));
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
      const scope = operation.getStore();
      const tracked = isNote(relative) && scope && scope.path === relative &&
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
      replace(adapter, method, original => function (name, ...args) {
        if (!isNote(name)) return original.call(this, name, ...args);
        const context = operation.getStore();
        const remote = isRemote();
        const token = editor.getStore();
        const traced = context?.editorPath === name && context.editorData === args[0];
        const direct = token && !token.used && token.file?.path === name && token.data === args[0];
        const editorData = !remote && method === "write" && (traced || direct) ? args[0] : undefined;
        if (editorData !== undefined && direct) {
          token.used = true;
          modifyHook();
        }
        const event = method === "append" || Object.hasOwn(adapter.files, name) || editorData !== undefined ? "modify" : "create";
        const trace = editorData !== undefined && traced ? context : undefined;
        const recovery = recoveryWrite.getStore();
        const recovered = !remote && method === "write" && recovery?.path === name &&
          recovery.data === args[0] && !recovery.used;
        if (recovered) recovery.used = true;
        const call = !recovered && editorData === undefined && consumeCall(method, name, args[0]);
        const local = editorData !== undefined || recovered || Boolean(call);
        return operation.run({ path: name, event, editorData, editorToken: traced ? trace?.editorToken : token, trace,
          local, intentionalLocal: recovered || call?.intentional, restore: recovered },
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
        return fileAction.run(action, async () => {
          try {
            return await original.call(this, file, ...args);
          } finally {
            action.finished = true;
          }
        });
      });
    }

    function matchingAction(event, source, destination) {
      const action = fileAction.getStore();
      if (!isRemote() && action?.event === event && !action.finished &&
          action.source === source && action.destination === destination) {
        action.adapterMatched = true;
        return action;
      }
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
      replace(adapter, "rename", rename => function (source, destination, ...args) {
        const action = matchingAction("rename", source, destination);
        const localRename = consumeCall("rename", source, destination) ? { source, destination } : null;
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
        }, message => capture.failed(message + ": " + source));
        return operation.run({ action, localRename, prepare }, async () => {
          const finishSource = capture.beginWrite?.(folder ? source + "/" : source);
          const finishDestination = capture.beginWrite?.(folder ? destination + "/" : destination);
          try {
            if (typeof queue !== "function") await prepare();
            return await rename.call(this, source, destination, ...args);
          } finally {
            finishSource?.();
            finishDestination?.();
          }
        });
      });
    }

    const queue = adapter.queue;
    if (typeof queue === "function") {
      replace(adapter, "queue", queue => function (run, ...args) {
        const scope = operation.getStore();
        if (!scope?.prepare) return queue.call(this, run, ...args);
        const prepare = scope.prepare;
        scope.prepare = null;
        return queue.call(this, function (...queuedArgs) {
          return operation.run(scope, async () => {
            await prepare();
            return run.apply(this, queuedArgs);
          });
        }, ...args);
      });
    }

    for (const method of ["remove", "rmdir", "trashLocal", "trashSystem"]) {
      const original = adapter[method];
      if (typeof original !== "function") continue;
      replace(adapter, method, original => function (name, ...args) {
        if (!isNote(name) && adapter.files[name]?.type !== "folder") {
          return original.call(this, name, ...args);
        }
        const deleted = new Map();
        const folder = adapter.files[name]?.type === "folder";
        const action = matchingAction("delete", name);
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
        }, message => capture.failed(message + ": " + name));
        const localDelete = consumeCall("delete", name);
        return operation.run({ deleted, action, prepare, localDelete, deletionRoot: folder ? name + "/" : name },
          async () => {
          const finish = capture.beginWrite?.(folder ? name + "/" : name);
          try {
            if (typeof queue !== "function") await prepare();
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
    const scope = hasTrigger ? dispatchedScope?.scope : operation.getStore();
    const action = scope?.action ?? dispatchedScope?.action;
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
    entry.original = original;
    entry.hook = hook;
    return hook;
  }
  function guard(target, method) {
    if (typeof target?.[method] !== "function") return;
    const entry = { target, method, own: Object.hasOwn(target, method) };
    target[method] = layer(entry, target[method]);
    hooks.push(entry);
  }
  for (const method of AGENT_GATED.vault) guard(vault, method);
  for (const method of AGENT_GATED.adapter) guard(adapter, method);
  for (const method of AGENT_GATED.fileManager) guard(fileManager, method);

  return {
    agents: () => [...agents],
    // Another plugin may replace a method after the gate: wrap the replacement again. A capture hook
    // installed later calls through the gate, so it needs nothing.
    repair() {
      let repaired = false;
      for (const entry of hooks) {
        const current = entry.target[entry.method];
        if (current === entry.hook || JOURNAL_HOOKS.has(current) || AGENT_GATE_HOOKS.has(current)) continue;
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
