"use strict";
const { FILE_LIMIT, hash } = require("./journal.cjs");

function install(plugin, record) {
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
    if (typeof original !== "function") throw new Error("Méthode absente · " + layer + "." + method);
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
      const observedAt = new Date().toISOString();
      const order = ++plugin.sequence;
      const start = performance.now();
      try {
        if (typeof value !== "function" && (value.byteLength ?? value.length) > FILE_LIMIT)
          throw new Error("FichierTropGrand");
        // Copy a caller-owned binary buffer before the first await.
        let argument = method === "writeBinary" ? value.slice(0) : value;
        const prepare = tail.then(async () => {
          let text = argument;
          if (method === "process") {
            const previous = await target.read(file);
            if (previous.length > FILE_LIMIT) throw new Error("FichierTropGrand");
            text = value(previous);
            if (typeof text !== "string") throw new Error("CallbackNonTextuel");
            argument = current => {
              if (current !== previous) throw new Error("ConflitProcess");
              return text;
            };
          }
          if (typeof text === "string" && text.length > FILE_LIMIT) throw new Error("FichierTropGrand");
          let bytes = method === "writeBinary" ? argument : new TextEncoder().encode(text).buffer;
          if (bytes.byteLength > FILE_LIMIT) throw new Error("FichierTropGrand");
          const row = { path, order, observedAt, event: layer + "." + method, mode: "interception",
            kind: "intent" };
          if (method === "append") {
            const info = await target.stat(path);
            if ((info?.size ?? 0) + bytes.byteLength > FILE_LIMIT) throw new Error("FichierTropGrand");
            const prefix = info ? new Uint8Array(await target.readBinary(path)) : new Uint8Array();
            if (prefix.length + bytes.byteLength > FILE_LIMIT) throw new Error("FichierTropGrand");
            const combined = new Uint8Array(prefix.length + bytes.byteLength);
            combined.set(prefix);
            combined.set(new Uint8Array(bytes), prefix.length);
            row.kind = "append-candidate";
            row.prefixBytes = prefix.length;
            row.suffixSha256 = await hash(bytes);
            bytes = combined.buffer;
          }
          await record(row, bytes);
          if (layer === "vault" && path !== file.path) throw new Error("CheminModifié");
          plugin.maxGateMs = Math.max(plugin.maxGateMs, performance.now() - start);
          // Dispatch in receipt order; never hold the gate while awaiting a
          // method which may itself dispatch through another patched method.
          return { result: original.call(this, file, argument, ...options) };
        });
        tail = prepare.then(() => {}, () => {});
        const { result } = await prepare;
        return await result;
      } catch (error) {
        plugin.failed(error);
        throw error;
      } finally { queued--; }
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
  } catch (error) { stop(); throw error; }
}
module.exports = { install };
