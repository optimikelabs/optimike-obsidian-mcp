import { createHash } from "node:crypto";
import http from "node:http";
import { parse, stringify } from "yaml";
import { sealNativeMove } from "../../dist/services/nativeNoteMoveContract.js";
import { sealNoteDelete } from "../../dist/services/noteDeleteContract.js";
import { createPolicyDigest } from "../../dist/services/noteCreateContract.js";

const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const WRITE = "/extensions/obsidian-atomic-write-bridge";
const BASES = "/extensions/obsidian-bases-bridge/atomic";

/**
 * Both Bridges, each write permission being one switch of `on`. The answers to a
 * switch that is off are the ones of the plugins. An effect request is counted
 * and answered 500: these tests stop where the vault would start to change.
 */
export class WriteSwitchBridge {
  on = {
    editNote: true, createNote: true, createBase: true, createCanvas: true,
    move: true, delete: true, editCanvas: true, editBase: true,
  };
  effects = [];
  binding = sha256("write-switch-bridge");
  files = {
    "Notes/Plan.md": "---\nstatus: open\n---\nFirst line\n",
    "Notes/Undated.md": "First line\n",
    "Flow.canvas": JSON.stringify({ nodes: [{ id: "a", type: "text", text: "Before", x: 0, y: 0, width: 200, height: 60 }], edges: [] }),
    "Books.base": "formulas:\n  score: old\nviews:\n  - type: table\n    name: All\n",
  };
  /** Runs once, before the next status is answered. */
  beforeStatus;
  /** Name of the creation property a date plugin manages, if any. */
  createdProperty;

  async listen() {
    this.server = http.createServer((req, res) => {
      const send = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      this.answer(req, send).catch((error) => send(500, { error: String(error) }));
    });
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.baseUrl = `http://127.0.0.1:${this.server.address().port}`;
  }

  async close() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  status() {
    const grant = (enabled) => ({ supported: true, enabled, bindingFingerprint: this.binding });
    const integration = { pluginId: "frontmatter-date-manager", createdPropertyName: this.createdProperty };
    return {
      ok: true, contractVersion: 1, plugin: { id: "obsidian-atomic-write-bridge", version: "0.11.0" },
      frontmatterFormat: { contractVersion: 1, supported: true },
      noteCreate: grant(this.on.createNote), baseCreate: grant(this.on.createBase), canvasCreate: grant(this.on.createCanvas),
      nativeMove: grant(this.on.move), noteDelete: grant(this.on.delete),
      backend: {
        kind: "obsidian-vault-process", bindingFingerprint: this.binding, atomicCas: true, writeEnabled: this.on.editNote,
        canvasAtomicCas: true, canvasWriteEnabled: this.on.editCanvas,
      },
      limits: { markdownOnly: true },
      ...(this.createdProperty ? {
        datePreparation: { contractVersion: 1, supported: true },
        protection: { contractVersion: 1, frontmatterDateProperties: { integrations: [integration], unsupportedIntegrations: [] } },
        settlement: { contractVersion: 1, modifiedTimeFrontmatter: { integrations: [], utcOffsetMinutes: 0 } },
      } : {}),
    };
  }

  async answer(req, send) {
    const { pathname } = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (pathname.endsWith("/status") && this.beforeStatus) {
      const hook = this.beforeStatus;
      this.beforeStatus = undefined;
      await hook();
    }
    const common = { ok: true, contractVersion: 1, bindingFingerprint: this.binding };
    const refuse = (status, reasonCode) => send(status, { ok: false, contractVersion: 1, error: { code: reasonCode, reasonCode, message: "PRIVATE" } });
    const read = (name) => {
      const content = this.files[body.path];
      return content === undefined ? refuse(404, "resource_not_found")
        : send(200, { ...common, path: body.path, [name]: content, sha256: sha256(content), size: Buffer.byteLength(content) });
    };
    const effect = (name) => { this.effects.push(name); return send(500, { error: name }); };
    const create = (kind, allowed, disabled) => allowed
      ? send(200, { contractVersion: 1, path: body.path, bindingFingerprint: this.binding, absent: true, enabled: true, ...kind })
      : refuse(403, disabled);
    const note = { path: body.sourcePath ?? body.path, sha256: sha256(this.files[body.sourcePath ?? body.path] ?? "") };

    switch (pathname) {
      case "/": return send(200, { service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "5.0.2" } });
      case `${WRITE}/status`: return send(200, this.status());
      case `${WRITE}/notes/read`: case `${WRITE}/canvas/read`: return read("content");
      case `${WRITE}/frontmatter/format`: return send(200, { ...common, warnings: [],
        canonicalYaml: stringify(body.yaml.trim() ? parse(body.yaml) : {}, null, { nullStr: "", lineWidth: 0, aliasDuplicateObjects: false }) });
      case `${WRITE}/note-create/preflight`: {
        const policy = { version: 1, utcOffsetMinutes: 0, fields: [] };
        return create({ policy, policyDigest: createPolicyDigest(policy) }, this.on.createNote, "note_create_disabled");
      }
      case `${WRITE}/base-create/preflight`: return create({ kind: "base" }, this.on.createBase, "file_create_disabled");
      case `${WRITE}/canvas-create/preflight`: return create({ kind: "canvas" }, this.on.createCanvas, "file_create_disabled");
      case `${WRITE}/native-note-move/preflight`: return this.on.move
        ? send(200, sealNativeMove({ bindingFingerprint: this.binding, sourcePath: body.sourcePath, destinationPath: body.destinationPath,
          updateLinks: true, notes: [{ ...note, references: [], backlinks: [], unresolved: [] }] }))
        : refuse(400, "native_moves_disabled");
      case `${WRITE}/note-delete/preflight`: return this.on.delete
        ? send(200, sealNoteDelete({ ...note, bindingFingerprint: this.binding, byteLength: Buffer.byteLength(this.files[body.path] ?? ""), backlinks: [], acknowledgeBacklinks: body.acknowledgeBacklinks, trashOption: "local" }))
        : refuse(400, "note_delete_disabled");
      case `${BASES}/status`: return send(200, {
        ...common, plugin: { id: "obsidian-bases-bridge", version: "1.4.0" },
        backend: { kind: "obsidian-vault-process-base", bindingFingerprint: this.binding, atomicCas: true, writeEnabled: this.on.editBase },
        limits: { baseOnly: true, sourcePreservingCompilerRequired: true }, migration: { legacyConfigWritesEnabled: false },
      });
      case `${BASES}/bases/read`: return read("yaml");
      case `${WRITE}/notes/cas`: case `${WRITE}/canvas/cas`: case `${BASES}/bases/cas`:
      case `${WRITE}/note-create/apply`: case `${WRITE}/base-create/apply`: case `${WRITE}/canvas-create/apply`:
      case `${WRITE}/native-note-move/apply`: case `${WRITE}/note-delete/apply`: return effect(pathname);
      default: return send(404, { error: "fixture route not found" });
    }
  }
}
