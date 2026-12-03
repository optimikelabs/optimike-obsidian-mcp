"use strict";
var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};

// journal.cjs
var require_journal = __commonJS({
  "journal.cjs"(exports2, module2) {
    "use strict";
    var FILE_LIMIT2 = 1024 * 1024;
    var BYTE_LIMIT2 = 8 * FILE_LIMIT2;
    var ROW_LIMIT2 = 2048;
    function openJournal2(key) {
      return new Promise((resolve, reject) => {
        const request = indexedDB.open("save-journal-mobile-probe:" + key, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("versions", { keyPath: "id", autoIncrement: true });
          request.result.createObjectStore("usage");
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
    }
    async function hash2(bytes) {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join("");
    }
    function append2(db, row) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(["versions", "usage"], "readwrite", { durability: "strict" });
        const usage = tx.objectStore("usage");
        const previous = usage.get("totals");
        let full = false;
        previous.onsuccess = () => {
          const { count, size } = previous.result ?? { count: 0, size: 0 };
          if (count >= ROW_LIMIT2 || size + row.size > BYTE_LIMIT2) {
            full = true;
            tx.abort();
            return;
          }
          tx.objectStore("versions").add(row);
          usage.put({ count: count + 1, size: size + row.size }, "totals");
        };
        tx.oncomplete = () => resolve(tx.durability ?? null);
        tx.onabort = () => reject(full ? new Error("LimiteSonde") : tx.error ?? new Error("TransactionAbandonnee"));
      });
    }
    async function verifiedRows2(db) {
      const versions = await new Promise((resolve, reject) => {
        const tx = db.transaction("versions");
        const request = tx.objectStore("versions").getAll();
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error ?? new Error("LectureAbandonnee"));
      });
      const result = [];
      for (const { bytes, ...row } of versions) {
        const valid = row.size === bytes.byteLength && row.sha256 === await hash2(bytes);
        result.push({ ...row, valid });
      }
      return result;
    }
    module2.exports = { openJournal: openJournal2, hash: hash2, append: append2, verifiedRows: verifiedRows2, FILE_LIMIT: FILE_LIMIT2, BYTE_LIMIT: BYTE_LIMIT2, ROW_LIMIT: ROW_LIMIT2 };
  }
});

// intercept.cjs
var require_intercept = __commonJS({
  "intercept.cjs"(exports2, module2) {
    "use strict";
    var { FILE_LIMIT: FILE_LIMIT2, hash: hash2 } = require_journal();
    function install2(plugin, record) {
      const vault = plugin.app.vault;
      const undo = [];
      let active = true;
      let queued = 0;
      let tail = Promise.resolve();
      function stop() {
        active = false;
        for (const restore of undo.reverse()) restore();
      }
      function patch(target, layer, method) {
        const original = target[method];
        if (typeof original !== "function") throw new Error("M\xE9thode absente \xB7 " + layer + "." + method);
        const descriptor = Object.getOwnPropertyDescriptor(target, method);
        async function wrapped(file, value, ...options) {
          const path = layer === "vault" ? file.path : file;
          if (!active || !/\.md$/i.test(path)) return original.call(this, file, value, ...options);
          if (queued >= 8) {
            const error = new Error("FileInterceptionPleine");
            plugin.failed(error);
            throw error;
          }
          queued++;
          const observedAt = (/* @__PURE__ */ new Date()).toISOString();
          const order = ++plugin.sequence;
          const start = performance.now();
          try {
            if (typeof value !== "function" && (value.byteLength ?? value.length) > FILE_LIMIT2)
              throw new Error("FichierTropGrand");
            let argument = method === "writeBinary" ? value.slice(0) : value;
            const prepare = tail.then(async () => {
              let text = argument;
              if (method === "process") {
                const previous = await target.read(file);
                if (previous.length > FILE_LIMIT2) throw new Error("FichierTropGrand");
                text = value(previous);
                if (typeof text !== "string") throw new Error("CallbackNonTextuel");
                argument = (current) => {
                  if (current !== previous) throw new Error("ConflitProcess");
                  return text;
                };
              }
              if (typeof text === "string" && text.length > FILE_LIMIT2) throw new Error("FichierTropGrand");
              let bytes = method === "writeBinary" ? argument : new TextEncoder().encode(text).buffer;
              if (bytes.byteLength > FILE_LIMIT2) throw new Error("FichierTropGrand");
              const row = {
                path,
                order,
                observedAt,
                event: layer + "." + method,
                mode: "interception",
                kind: "intent"
              };
              if (method === "append") {
                const info = await target.stat(path);
                if ((info?.size ?? 0) + bytes.byteLength > FILE_LIMIT2) throw new Error("FichierTropGrand");
                const prefix = info ? new Uint8Array(await target.readBinary(path)) : new Uint8Array();
                if (prefix.length + bytes.byteLength > FILE_LIMIT2) throw new Error("FichierTropGrand");
                const combined = new Uint8Array(prefix.length + bytes.byteLength);
                combined.set(prefix);
                combined.set(new Uint8Array(bytes), prefix.length);
                row.kind = "append-candidate";
                row.prefixBytes = prefix.length;
                row.suffixSha256 = await hash2(bytes);
                bytes = combined.buffer;
              }
              await record(row, bytes);
              if (layer === "vault" && path !== file.path) throw new Error("CheminModifi\xE9");
              plugin.maxGateMs = Math.max(plugin.maxGateMs, performance.now() - start);
              return { result: original.call(this, file, argument, ...options) };
            });
            tail = prepare.then(() => {
            }, () => {
            });
            const { result } = await prepare;
            return await result;
          } catch (error) {
            plugin.failed(error);
            throw error;
          } finally {
            queued--;
          }
        }
        target[method] = wrapped;
        undo.push(() => {
          if (target[method] !== wrapped) return;
          if (descriptor) Object.defineProperty(target, method, descriptor);
          else delete target[method];
        });
      }
      try {
        for (const method of ["write", "writeBinary", "append", "process"]) patch(vault.adapter, "adapter", method);
        for (const method of ["modify", "process"]) patch(vault, "vault", method);
        return { stop, drain: () => tail };
      } catch (error) {
        stop();
        throw error;
      }
    }
    module2.exports = { install: install2 };
  }
});

// main.cjs
var { Notice, Modal, Platform, Plugin, TFile } = require("obsidian");
var { openJournal, hash, append, verifiedRows, FILE_LIMIT, BYTE_LIMIT, ROW_LIMIT } = require_journal();
var { install } = require_intercept();
function randomId() {
  const words = crypto.getRandomValues(new Uint32Array(4));
  return Array.from(words, (n) => n.toString(16).padStart(8, "0")).join("");
}
function marker(bytes) {
  if (bytes.byteLength > 5) return null;
  const text = new TextDecoder().decode(bytes);
  const match = /^(P(?:0[1-9]|10))(?:\r?\n)?$/.exec(text);
  return match?.[1] ?? null;
}
function code(error) {
  return error?.name === "Error" ? error.message : error?.name ?? "ErreurInconnue";
}
async function optional(read) {
  try {
    return await read() ?? null;
  } catch {
    return null;
  }
}
module.exports = class MobileProbe extends Plugin {
  onload() {
    const vault = this.app.vault;
    if (vault.getName() !== "optimike-sync-test") {
      new Notice("Sonde inactive hors du coffre optimike-sync-test.");
      return;
    }
    this.session = randomId();
    this.tail = Promise.resolve();
    this.pending = 0;
    this.sequence = 0;
    this.maxGateMs = 0;
    this.failures = 0;
    this.latestFailure = null;
    this.maxCommitMs = null;
    this.durability = null;
    this.editorChanges = 0;
    const storageKey = "save-journal-mobile-probe-db";
    let key = this.app.loadLocalStorage(storageKey);
    if (!key) {
      key = randomId();
      this.app.saveLocalStorage(storageKey, key);
    }
    this.db = openJournal(key);
    this.db.catch((error) => this.failed(error));
    this.app.workspace.onLayoutReady(() => {
      if (this.closed) return;
      for (const event of ["create", "modify"]) {
        this.registerEvent(vault.on(event, (file) => this.observe(event, file)));
      }
      this.registerEvent(this.app.workspace.on("editor-change", () => {
        this.editorChanges++;
      }));
    });
    this.addCommand({ id: "toggle", name: "Basculer \xE9v\xE9nement seul / interception", callback: () => {
      try {
        if (this.hooks) {
          this.hooks.stop();
          this.hooks = null;
        } else {
          this.hooks = install(this, async (row, bytes) => {
            this.durability = await append(await this.db, {
              ...row,
              session: this.session,
              size: bytes.byteLength,
              sha256: await hash(bytes),
              step: marker(bytes),
              bytes
            });
          });
        }
        new Notice(this.hooks ? "Interception active" : "\xC9v\xE9nement seul");
      } catch (error) {
        this.failed(error);
      }
    } });
    this.addCommand({ id: "export", name: "Exporter le rapport", callback: async () => {
      try {
        this.showReport(await this.report());
      } catch (error) {
        new Notice("Export impossible \xB7 " + code(error), 0);
      }
    } });
  }
  failed(error) {
    this.failures++;
    this.latestFailure = code(error);
    new Notice("Capture non confirm\xE9e \xB7 " + this.latestFailure, 0);
  }
  observe(event, file) {
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") return;
    const order = ++this.sequence;
    const path = file.path;
    const mode = this.hooks ? "interception" : "event";
    const observedAt = (/* @__PURE__ */ new Date()).toISOString();
    const start = performance.now();
    if (file.stat.size > FILE_LIMIT || this.pending >= 8) {
      this.failed(new Error("FichierOuFileAttenteTropGrand"));
      return;
    }
    this.pending++;
    let read;
    try {
      read = this.app.vault.readBinary(file).then((bytes) => ({ bytes }), (error) => ({ error }));
    } catch (error) {
      this.pending--;
      this.failed(error);
      return;
    }
    this.tail = this.tail.then(async () => {
      const snapshot = await read;
      if ("error" in snapshot) throw snapshot.error;
      const bytes = snapshot.bytes;
      if (bytes.byteLength > FILE_LIMIT) throw new Error("FichierTropGrand");
      const sha256 = await hash(bytes);
      const step = marker(bytes);
      this.durability = await append(await this.db, {
        kind: "observation",
        mode,
        session: this.session,
        order,
        event,
        path,
        observedAt,
        size: bytes.byteLength,
        sha256,
        step,
        bytes
      });
      this.maxCommitMs = Math.max(this.maxCommitMs ?? 0, Math.round(performance.now() - start));
      if (step && !this.closed) new Notice(step + " enregistr\xE9 dans le journal.", 1800);
    }).catch((error) => this.failed(error)).finally(() => {
      this.pending--;
    });
  }
  async report() {
    await this.hooks?.drain();
    await this.tail;
    const rows = await verifiedRows(await this.db);
    const storage = globalThis.navigator?.storage;
    const estimate = await optional(() => storage?.estimate());
    return {
      format: 2,
      mode: this.hooks ? "interception" : "event",
      maxGateMs: this.maxGateMs,
      session: this.session,
      os: Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : "autre",
      rows,
      verified: rows.filter((row) => row.valid).length,
      storedPayloadBytes: rows.reduce((sum, row) => sum + row.size, 0),
      sessionErrors: this.failures,
      lastSessionError: this.latestFailure,
      sessionEditorChanges: this.editorChanges,
      sessionMaxEventToCommitMs: this.maxCommitMs,
      lastTransactionDurability: this.durability,
      originUsage: estimate?.usage ?? null,
      originQuota: estimate?.quota ?? null,
      originPersistent: await optional(() => storage?.persisted()),
      fileLimit: FILE_LIMIT,
      payloadLimit: BYTE_LIMIT,
      receiptLimit: ROW_LIMIT
    };
  }
  showReport(report) {
    const modal = new Modal(this.app);
    modal.setTitle("Rapport de la sonde");
    const text = JSON.stringify(report, null, 2);
    const field = modal.contentEl.createEl("textarea", { attr: { "aria-label": "Rapport JSON", rows: "12", readonly: "" } });
    field.value = text;
    modal.contentEl.createEl("button", { text: "Copier le JSON" }).onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        new Notice("Rapport copi\xE9.");
      } catch {
        field.focus();
        field.select();
        new Notice("Utilisez Copier dans le menu de s\xE9lection.");
      }
    };
    modal.open();
  }
  onunload() {
    this.closed = true;
    this.hooks?.stop();
    if (this.db) this.tail.then(() => this.db).then((db) => db.close()).catch(() => {
    });
  }
};
