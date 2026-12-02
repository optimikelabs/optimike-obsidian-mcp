const { AsyncLocalStorage } = require("node:async_hooks");
const { open, realpath } = require("node:fs/promises");
const path = require("node:path");
const { inside, isNote, notePath } = require("./paths.cjs");

const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;

async function readSnapshot(filename, reserve) {
  const file = await open(filename, "r");
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_CAPTURE_BYTES)) {
      throw new Error("Cannot snapshot this Markdown file within the capture limit");
    }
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
        before.ctimeNs !== after.ctimeNs) {
      throw new Error("Markdown changed during snapshot");
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function readReconciliationSnapshot(vault, name) {
  const resolvedVault = await realpath(vault);
  try {
    const filename = await realpath(path.join(resolvedVault, notePath(name)));
    if (!inside(resolvedVault, filename)) throw new Error("Markdown path leaves the vault");
    return await readSnapshot(filename, () => {});
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function installNativeCapture(vault, markdownPrototype, capture, fileManager,
  normalizePath = name => name, knownPlugin = () => false) {
  const adapter = vault.adapter;
  const nativeFs = adapter.fsPromises;
  if (!nativeFs || !adapter.files || typeof nativeFs.writeFile !== "function" ||
      typeof vault.modify !== "function" || typeof adapter.write !== "function" ||
      typeof markdownPrototype.save !== "function" || typeof markdownPrototype.getViewData !== "function") {
    return null;
  }

  const editor = new AsyncLocalStorage();
  const operation = new AsyncLocalStorage();
  const localCall = new AsyncLocalStorage();
  const fileAction = new AsyncLocalStorage();
  const restore = [];
  let dispatchedScope;
  const hasTrigger = typeof vault.trigger === "function";
  const watchedEvents = new Set(["create", "modify", "delete", "rename"]);

  function knownLocalCaller(wrapper, method) {
    const trace = {};
    Error.captureStackTrace(trace, wrapper);
    const frame = (trace.stack ?? "").split("\n", 2)[1] ?? "";
    if (/^\s*at async |\b(?:syncFileDown|syncFile|runSync|syncLoop)\b/.test(frame)) return false;
    const plugin = /(?:^|[ (])plugin:([\w-]+):\d+:\d+\)?$/.exec(frame);
    if (plugin) return knownPlugin(plugin[1]);
    return /\bapp\.js:\d+:\d+\)?$/.test(frame) && (
      (method === "process" && /\b(?:processFrontMatter|updateInternalLinks)\b/.test(frame)) ||
      (method === "create" && /\bcreateNewFile\b/.test(frame))
    );
  }

  function consumeCall(method, name, data) {
    const call = localCall.getStore();
    if (!call || call.used || call.method !== method || call.path !== name) return false;
    if (method !== "delete" && call.data !== data) return false;
    call.used = true;
    return true;
  }
  function replace(target, key, replacement) {
    const own = Object.getOwnPropertyDescriptor(target, key);
    target[key] = replacement;
    restore.unshift(() => {
      if (target[key] !== replacement) return;
      if (own) Object.defineProperty(target, key, own);
      else delete target[key];
    });
  }

  function uninstall() {
    for (const restoreOne of restore) restoreOne();
  }

  try {
    if (hasTrigger) {
      const trigger = vault.trigger;
      replace(vault, "trigger", function (event, ...args) {
        if (!watchedEvents.has(event)) return trigger.call(this, event, ...args);
        const prior = dispatchedScope;
        dispatchedScope = { scope: operation.getStore(), action: fileAction.getStore() };
        try {
          // Listeners may start their own I/O. Only the synchronous journal
          // observer can read this event's attribution, never that later I/O.
          return operation.exit(() => localCall.exit(() => editor.exit(() =>
            fileAction.exit(() => trigger.call(this, event, ...args)))));
        } finally {
          dispatchedScope = prior;
        }
      });
    }
    const save = markdownPrototype.save;
    const getViewData = markdownPrototype.getViewData;
    const modify = vault.modify;
    replace(markdownPrototype, "save", function (...args) {
      if (this.app.vault !== vault || !this.file) return save.apply(this, args);
      return editor.run({ view: this, file: this.file }, () => save.apply(this, args));
    });
    replace(markdownPrototype, "getViewData", function (...args) {
      const data = getViewData.apply(this, args);
      const token = editor.getStore();
      if (token?.view === this && !token.used) token.data = data;
      return data;
    });
    replace(vault, "modify", function modifyWithProvenance(file, data, ...args) {
      const token = editor.getStore();
      if (token?.file !== file || token.data !== data || token.used) {
        const claim = knownLocalCaller(modifyWithProvenance, "modify")
          ? { method: "write", path: file?.path, data } : null;
        return localCall.run(claim, () => modify.call(this, file, data, ...args));
      }
      token.used = true;
      const trace = { editorPath: file.path, editorData: data, reachedWrite: false };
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
      replace(vault, method, function vaultWithProvenance(file, data, ...args) {
        const name = typeof file === "string" ? file : file?.path;
        const claim = knownLocalCaller(vaultWithProvenance, method)
          ? { method: target, path: name === undefined ? undefined : normalizePath(name),
            data: target === "rename" && typeof data === "string" ? normalizePath(data) : data } : null;
        return localCall.run(claim, () => original.call(this, file, data, ...args));
      });
    }

    // Scope interception to this Desktop adapter. Node's shared fs APIs stay untouched.
    const fs = Object.create(nativeFs);
    const vaultPath = adapter.getBasePath();
    fs.writeFile = async function (filename, data, options) {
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
      if (tracked && scope.local) {
        await capture.beforeLocalWrite?.();
        if (capture.beforeLocalWrite && scope.event === "modify") {
          const snapshot = capture.snapshot(reserve => readSnapshot(filename, reserve).catch(error => {
            if (error.code === "ENOENT") return null;
            throw error;
          }));
          const { value, error } = await snapshot.result;
          if (error) {
            snapshot.release();
            capture.failed("Could not check the preimage of " + relative + ". " + error.message);
          } else {
            capture.submit({ path: relative, event: value === null ? "delete" : "modify",
              origin: "external", gapOnly: true, observedMs: Date.now() }, snapshot);
          }
        }
      }
      const result = await nativeFs.writeFile.call(nativeFs, filename, data, options);
      if (tracked) {
        if (scope.trace) scope.trace.reachedWrite = true;
        if (bytes === null) capture.failed("Markdown save exceeds the capture limit");
        else {
          scope.written = bytes;
          capture.submit({
            path: relative,
            origin: scope.editorData !== undefined && scope.editorData === data ? "editor-save"
              : scope.local ? "local" : "external",
            event: scope.event,
            observedMs: Date.now(),
          }, bytes);
        }
      }
      return result;
    };
    replace(adapter, "fsPromises", fs);

    for (const method of ["write", "writeBinary", "process", "append"]) {
      const original = adapter[method];
      if (typeof original !== "function") continue;
      replace(adapter, method, function (name, ...args) {
        if (!isNote(name)) return original.call(this, name, ...args);
        const context = operation.getStore();
        const editorData = context?.editorPath === name && method === "write" && context.editorData === args[0]
          ? context.editorData : undefined;
        const event = method === "append" || Object.hasOwn(adapter.files, name) || editorData !== undefined ? "modify" : "create";
        const trace = editorData === undefined ? undefined : context;
        const local = editorData !== undefined || consumeCall(method, name, args[0]);
        return operation.run({ path: name, event, editorData, trace, local }, () => original.call(this, name, ...args));
      });
    }

    // A file-manager call is an explicit local action. Vault/adapter calls and
    // filesystem watcher callbacks alone carry no author. Match both paths
    // before passing that provenance into the adapter operation's async scope.
    for (const [method, event] of [["renameFile", "rename"], ["trashFile", "delete"]]) {
      const original = fileManager?.[method];
      if (typeof original !== "function") continue;
      replace(fileManager, method, function (file, ...args) {
        if (this !== fileManager || !file || typeof file.path !== "string" ||
            (event === "rename" && typeof args[0] !== "string")) {
          return original.call(this, file, ...args);
        }
        const action = {
          event, file, source: file.path,
          destination: event === "rename" ? normalizePath(args[0]) : undefined,
        };
        if (event === "rename" && Array.isArray(file.children)) {
          action.children = new Map();
          const pending = [...file.children];
          for (const child of pending) {
            if (Array.isArray(child.children)) pending.push(...child.children);
            else if (isNote(child.path)) action.children.set(child.path, child);
          }
        }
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
      if (action?.event === event && !action.finished &&
          action.source === source && action.destination === destination) {
        action.adapterMatched = true;
        return action;
      }
    }

    const rename = adapter.rename;
    if (typeof rename === "function") {
      replace(adapter, "rename", function (source, destination, ...args) {
        const action = matchingAction("rename", source, destination);
        const localRename = consumeCall("rename", source, destination) ? { source, destination } : null;
        if (!action && !localRename) return rename.call(this, source, destination, ...args);
        return operation.run({ action, localRename }, async () => {
          await capture.beforeLocalWrite?.();
          return rename.call(this, source, destination, ...args);
        });
      });
    }

    async function snapshotDeletion(name, deleted) {
      // The adapter serializes saves and destructive work on the same queue.
      // Read inside that queue, after prior writes and before the destructive call.
      const names = adapter.files[name]?.type === "folder"
        ? Object.keys(adapter.files).filter(child => child.startsWith(name + "/") &&
            adapter.files[child]?.type === "file" && isNote(child))
        : isNote(name) ? [name] : [];
      for (const child of names) {
        const snapshot = capture.snapshot(async reserve => readSnapshot(adapter.getFullPath(child), reserve));
        deleted.set(child, snapshot);
        await snapshot.result;
      }
    }

    const queue = adapter.queue;
    if (typeof queue === "function") {
      replace(adapter, "queue", function (run, ...args) {
        const scope = operation.getStore();
        if (!scope?.prepareDelete) return queue.call(this, run, ...args);
        const prepare = scope.prepareDelete;
        scope.prepareDelete = null;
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
      replace(adapter, method, function (name, ...args) {
        if (!isNote(name) && adapter.files[name]?.type !== "folder") {
          return original.call(this, name, ...args);
        }
        const deleted = new Map();
        const prepareDelete = () => snapshotDeletion(name, deleted);
        const action = matchingAction("delete", name);
        const localDelete = consumeCall("delete", name);
        return operation.run({ deleted, action, prepareDelete, localDelete }, async () => {
          if (action || localDelete) await capture.beforeLocalWrite?.();
          try {
            if (typeof queue !== "function") await prepareDelete();
            return await original.call(this, name, ...args);
          } finally {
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

  return { uninstall, duringEvent: (name, event, file, oldName) => {
    const scope = hasTrigger ? dispatchedScope?.scope : operation.getStore();
    const action = scope?.action ?? dispatchedScope?.action;
    if (event === "rename" && action?.event === "rename" && action.adapterMatched && !action.finished &&
        action.children?.get(oldName) === file &&
        name === action.destination + oldName.slice(action.source.length)) {
      action.children.delete(oldName);
      return { ...scope, local: true, explicit: true };
    }
    const local = action?.event === event && !action.finished && !action.recorded && action.file === file &&
      (event === "rename" ? action.source === oldName && action.destination === name : action.source === name);
    if (local) {
      action.recorded = true;
      return { ...scope, local: true, explicit: true };
    }
    if (event === "delete" && scope?.deleted?.has(name) &&
        (action?.source !== name || action.file === file)) {
      // The adapter already matched the explicit file-manager action for the
      // folder, and this note was in the pre-delete snapshot of that action.
      return action && !action.finished && name.startsWith(action.source + "/")
        ? { ...scope, local: true, explicit: true } : scope;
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
      const bytes = event === "delete" ? scope?.deleted?.get(name) ?? null
        : capture.snapshot(reserve => readSnapshot(adapter.getFullPath(name), reserve));
      // Compare exact bytes: an external write can beat even the first stat after writeFile.
      capture.submit({
        path: notePath(name),
        origin: scope?.explicit ? "editor-save" :
          scope?.localDelete || (scope?.local && (scope?.event !== event || scope.written === undefined)) ? "local" : "external",
        event,
        observedMs,
        skipIfSame: event === "modify" || event === "create",
        ...(oldName !== undefined ? { fromPath: notePath(oldName) } : {}),
      }, bytes, scope?.event === event ? scope.written : undefined);
    } catch (error) {
      capture.failed(error.message);
    }
  }

  return [
    ...["create", "modify", "delete"].map(event => vault.on(event, file => observe(event, file))),
    vault.on("rename", (file, oldName) => observe("rename", file, oldName)),
  ];
}

module.exports = { MAX_CAPTURE_BYTES, installNativeCapture, observeVault, readReconciliationSnapshot };
