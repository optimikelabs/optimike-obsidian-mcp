// A disposable vault behind the REST routes the governed note tools use, and an MCP server over it.
// Links follow Obsidian's rule: rewriting on rename uses the format chosen by `linkFormat`.
import "../test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse, stringify } from "yaml";
import { nativeFormatFixture } from "../fixtures/native-frontmatter-format.mjs";
import { isolatedStateDirectory, isolatedStateEnv } from "./isolated-state.mjs";
import { choiceChanges, waitingLinks } from "../../plugins/obsidian-atomic-write-bridge/src/attractedLinks.ts";
import { EffectFence, EffectFenceRefused } from "../../plugins/obsidian-atomic-write-bridge/src/effectFence.ts";
const { sealNativeMove, nativeGraphDigest } = await import("../../dist/services/nativeNoteMoveContract.js");
const { sealNoteDelete } = await import("../../dist/services/noteDeleteContract.js");
const { createPolicyDigest } = await import("../../dist/services/noteCreateContract.js");

export const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const PREFIX = "/extensions/obsidian-atomic-write-bridge";
const BASES = "/extensions/obsidian-bases-bridge/atomic";
const LINK = /\[\[([^\[\]|#\n]+)((?:#[^\[\]|\n]*)?)((?:\|[^\[\]\n]*)?)\]\]/gu;
/** `Vault.read`, which deletions and moves hash, drops one leading BOM; `/notes/read` keeps it. */
const decoded = (text) => text.replace(/^\uFEFF/u, "");
const bare = (note) => note.replace(/\.md$/u, "");
const HEADER = /^(\uFEFF?---\r?\n)([\s\S]*?\n)(?=---)/u;
const header = (text) => HEADER.exec(text)?.[2];
const written = (text) => text.replace(HEADER, (all, open, yaml) => open + stringify(parse(yaml), null, { nullStr: "", lineWidth: 0, aliasDuplicateObjects: false }));
const refuse = (status, code, reasonCode = code, blockingPath = undefined) => { throw Object.assign(new Error(code), { status, code, reasonCode, blockingPath }); };

export class UndoVault {
  notes = new Map();
  folders = new Set([""]);
  trash = [];
  /** Canvas files: text, and the links that lead nowhere that Obsidian counts in them. They only wait for a name. */
  canvases = new Map();
  /** Base files, behind their own Bridge and its own setting (`allow.base`). */
  bases = new Map();
  binding = sha256("undo-fixture-vault");
  allow = { edit: true, create: true, move: true, delete: true, base: true };
  trashOption = "local";
  linkFormat = "shortest";
  bridgeVersion = "0.12.0";
  /** How many files may cite a moved note. `undefined`: a Bridge from before it said so, which allows sixteen. */
  maxNeighbors = 200;
  /** A Bridge that creates the missing folders of a destination itself. */
  createsFolders = false;
  /** Date plugin: `{ created, modified }` property names, applied by the plugin after each write. */
  dates = undefined;
  tick = 0;
  receipts = new Map();
  fence = new EffectFence({ requireFence: () => false });
  /** Hooks awaited around each effect: `(route, body) => void`; `drop` cuts the connection, before or after it. */
  before = undefined;
  after = undefined;
  effects = [];
  requests = [];

  /** Obsidian was closed and opened again: receipts and fence start over. `closed` cuts every request. */
  restart() { this.receipts.clear(); this.fence.dispose(); this.fence = new EffectFence({ requireFence: () => false, registry: { epochs: [] } }); }

  set(note, content) {
    this.notes.set(note, content);
    const parts = note.split("/").slice(0, -1);
    parts.forEach((_, i) => this.folders.add(parts.slice(0, i + 1).join("/")));
  }
  bytes() { return Object.fromEntries([...this.notes, ...this.bases].sort()); }

  resolve(target, source) {
    if (/^\.\.?\//u.test(target)) target = path.posix.join(path.posix.dirname(source ?? "x"), target);
    const wanted = bare(target.replace(/^\/+/u, "")).toLowerCase();
    const all = [...this.notes.keys()];
    const near = this.resolveNear && source && all.find((note) => path.posix.dirname(note) === path.posix.dirname(source) && bare(note.split("/").at(-1)).toLowerCase() === wanted);
    return near || (all.find((note) => bare(note).toLowerCase() === wanted) ??
      all.filter((note) => bare(note).toLowerCase().endsWith("/" + wanted)).sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0] ?? null);
  }
  links(note) { return [...this.notes.get(note).matchAll(LINK)].map(([, target, subpath]) => ({ target, subpath, to: this.resolve(target, note) })); }
  backlinks(note) {
    const found = [];
    for (const source of this.notes.keys()) {
      const count = source === note ? 0 : this.links(source).filter((link) => link.to === note).length;
      if (count) found.push({ sourcePath: source, count });
    }
    return found;
  }
  semantic(note) {
    const links = this.links(note), unresolved = new Map();
    for (const link of links) if (!link.to) unresolved.set(link.target, (unresolved.get(link.target) ?? 0) + 1);
    return { path: note, sha256: sha256(decoded(this.notes.get(note))), backlinks: this.backlinks(note),
      references: links.map((link) => ({ kind: "link", targetPath: link.to, unresolvedPath: link.to ? null : link.target, subpath: link.subpath,
        anchor: link.subpath ? "valid:heading" : "not_requested" })),
      unresolved: [...unresolved].map(([linkText, count]) => ({ linkText, count })) };
  }
  neighborhood(source, destination, limit = 16) {
    const attracted = [...this.notes.keys()].filter((note) => this.links(note).some(({ target, to }) => to && to !== source && choiceChanges(target, note, to, [source, destination])));
    const paths = new Set([source, ...this.backlinks(source).map((link) => link.sourcePath), ...attracted, ...this.links(source).map((link) => link.to).filter(Boolean)]);
    if (paths.size > limit + 1) refuse(400, "move_neighborhood_limit");
    return [...paths].map((note) => {
      const seen = this.semantic(note);
      if (seen.references.length > (limit > 16 ? 2000 : 200)) refuse(400, "move_reference_limit", "move_reference_limit", limit > 16 ? note : undefined);
      return seen;
    });
  }
  preflightMove(sourcePath, destinationPath, limit) {
    if (!this.allow.move) refuse(400, "native_moves_disabled");
    if (!this.notes.has(sourcePath)) refuse(400, "metadata_snapshot_unavailable");
    if ([...this.notes.keys()].some((note) => note.toLowerCase() === destinationPath.toLowerCase())) refuse(400, "destination_not_free");
    const folders = destinationPath.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/")).filter((folder) => !this.folders.has(folder));
    if (folders.length && !this.createsFolders) refuse(400, "destination_not_free");
    const notes = this.neighborhood(sourcePath, destinationPath, limit), known = new Set(notes.map((note) => note.path));
    const seal = sealNativeMove({ ...(folders.length ? { createsFolders: folders } : {}), bindingFingerprint: sha256(this.binding + "move"), sourcePath, destinationPath, updateLinks: this.updateLinks !== false, notes,
      attracted: notes.filter((note) => note.path !== sourcePath && !note.references.some((link) => link.targetPath === sourcePath)).map((note) => note.path) });
    // Beside a seal that keeps no link: every path these notes cite, or that cites them.
    return seal.notes[0].references || this.hidesLinked ? seal : { ...seal, linked: [...new Set(notes.flatMap((note) => [...note.references.flatMap((link) => link.targetPath ?? []), ...note.backlinks.map((link) => link.sourcePath)]))].filter((path) => !known.has(path)) };
  }
  form(note, source) {
    if (this.linkFormat === "absolute") return bare(note);
    if (this.linkFormat === "relative") return bare(path.posix.relative(path.posix.dirname(source), note));
    const name = bare(note.split("/").at(-1));
    return [...this.notes.keys()].filter((other) => bare(other.split("/").at(-1)).toLowerCase() === name.toLowerCase()).length > 1 ? bare(note) : name;
  }
  rename(from, to) {
    const headers = new Map([...this.notes].map(([note, text]) => [note === from ? to : note, header(text)]));
    this.repair(from, to);
    // A link repaired in the properties: Obsidian writes the whole header again, in its own format and with LF.
    for (const [note, before] of headers) if (before !== header(this.notes.get(note))) this.notes.set(note, written(this.notes.get(note)));
  }
  repair(from, to) {
    const sources = [...this.notes.keys()].filter((note) => this.links(note).some((link) => link.to === from));
    const linked = new Map(sources.map((note) => [note, this.links(note).map((link) => link.to === from)]));
    // The relative links of the note that moves, and the links another note would now catch, keep their target too.
    const kept = new Map([...this.notes.keys()].map((note) => [note, this.links(note).map((link) => link.to)]));
    const content = this.notes.get(from);
    this.notes.delete(from);
    this.set(to, content);
    for (const [source, hits] of linked) {
      const at = source === from ? to : source;
      let index = 0;
      this.notes.set(at, this.notes.get(at).replace(LINK, (all, target, subpath, alias) =>
        hits[index++] ? `[[${this.form(to, at)}${subpath}${alias}]]` : all));
    }
    for (const [source, targets] of kept) {
      const at = source === from ? to : source;
      let index = 0;
      this.notes.set(at, this.notes.get(at).replace(LINK, (all, target, subpath, alias) => {
        const wanted = targets[index++] === from ? to : targets[index - 1];
        return !wanted || this.resolve(target, at) === wanted ? all : `[[${this.form(wanted, at)}${subpath}${alias}]]`;
      }));
    }
  }
  stamp(note) {
    if (!this.dates || !this.notes.has(note)) return;
    const value = `2026-12-31T10:00:${String(this.tick++ % 60).padStart(2, "0")}`, text = this.notes.get(note), key = this.dates.modified;
    if (!/^\uFEFF?---\r?\n/u.test(text)) { this.notes.set(note, `---\n${key}: ${value}\n---\n${text}`); return; }
    this.notes.set(note, new RegExp(`^${key}:`, "mu").test(text) ? text.replace(new RegExp(`^${key}:[^\\r\\n]*`, "mu"), `${key}: ${value}`)
      : text.replace(/^(\uFEFF?---\r?\n)/u, `$1${key}: ${value}\n`));
    // A real plugin saves its date through Obsidian, which writes the whole header again: comments and spelling go.
    if (this.dates.rewrites) this.notes.set(note, written(this.notes.get(note)));
  }

  status() {
    const createBinding = sha256(this.binding + "create");
    return { ok: true, contractVersion: 1, plugin: { id: "obsidian-atomic-write-bridge", version: this.bridgeVersion },
      frontmatterFormat: { contractVersion: 1, supported: true }, taskToggle: { contractVersion: 1, supported: true },
      backend: { kind: "obsidian-vault-process", bindingFingerprint: this.binding, atomicCas: true, writeEnabled: this.allow.edit },
      limits: { markdownOnly: true }, effectFence: this.fence.capability(), ...(this.oldBridge ? {} : { noteLinks: { resolve: true } }),
      noteCreate: { supported: true, enabled: this.allow.create, exclusiveCreate: true, bindingFingerprint: createBinding, ...(this.oldBridge ? {} : { restore: true }) },
      nativeMove: { supported: true, enabled: this.allow.move, bindingFingerprint: sha256(this.binding + "move"), ...(this.oldBridge ? {} : { waitingLinks: true }), ...(this.maxNeighbors ? { maxNeighbors: this.maxNeighbors } : {}) },
      noteDelete: { supported: true, enabled: this.allow.delete, bindingFingerprint: sha256(this.binding + "delete") },
      ...(this.dates ? {
        protection: { contractVersion: 1, frontmatterDateProperties: { integrations: [{ pluginId: "update-time-on-edit", modifiedPropertyName: this.dates.modified,
          ...(this.dates.created ? { createdPropertyName: this.dates.created } : {}) }] } },
        settlement: { contractVersion: 1, modifiedTimeFrontmatter: { integrations: [{ pluginId: "update-time-on-edit", propertyName: this.dates.modified,
          settlementObservationDelayMs: 50 }], utcOffsetMinutes: 0 } } } : {}) };
  }

  async effect(route, body, work) {
    if (await this.before?.(route, body) === "drop") return "drop";
    let settle;
    try { settle = this.fence.enter(body?.fence); }
    catch (error) { if (error instanceof EffectFenceRefused) refuse(409, "effect_fence_refused"); throw error; }
    let result;
    try { result = work(); } finally { settle(); }
    this.effects.push({ route, body });
    if (await this.after?.(route, body) === "drop") return "drop";
    return result;
  }

  baseRoute(route, body) {
    const common = { ok: true, contractVersion: 1, bindingFingerprint: this.binding };
    if (route === "/status") return { ...common, plugin: { id: "obsidian-bases-bridge", version: "1.3.5" },
      backend: { kind: "obsidian-vault-process-base", bindingFingerprint: this.binding, atomicCas: true, writeEnabled: this.allow.base === true },
      limits: { baseOnly: true, sourcePreservingCompilerRequired: true }, migration: { legacyConfigWritesEnabled: false } };
    const yaml = this.bases.get(body?.path);
    if (yaml === undefined) refuse(404, "base_not_found");
    if (route === "/bases/read") return { ...common, path: body.path, yaml, sha256: sha256(yaml), size: Buffer.byteLength(yaml) };
    if (route !== "/bases/cas") refuse(404, "fixture_route_not_found");
    return this.effect("/bases/cas", body, () => {
      if (!this.allow.base) refuse(403, "base_writes_disabled");
      if (sha256(yaml) !== body.expectedSha256) refuse(409, "hash_conflict");
      this.bases.set(body.path, body.nextYaml);
      return { ...common, path: body.path, beforeSha256: body.expectedSha256, afterSha256: sha256(body.nextYaml), size: Buffer.byteLength(body.nextYaml) };
    });
  }

  async route(method, url, body) {
    if (url.pathname.startsWith(BASES)) return this.baseRoute(url.pathname.slice(BASES.length), body);
    const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : undefined;
    if (route) this.requests.push(route);
    if (route === "/status") return this.status();
    if (route === "/frontmatter/format") return nativeFormatFixture(this.binding).inspectFrontmatterFormat(body.yaml);
    if (route === "/notes/read") {
      const content = this.notes.get(body.path);
      if (content === undefined) refuse(404, "note_not_found");
      return { ok: true, contractVersion: 1, path: body.path, content, sha256: sha256(content), size: Buffer.byteLength(content), bindingFingerprint: this.binding };
    }
    if (route === "/notes/links") {
      const all = this.links(body.path), part = (items) => ({ available: true, total: items.length, returned: Math.min(items.length, body.limit), truncated: items.length > body.limit });
      const first = (items) => items.slice(0, body.limit);
      return { outgoing: first(all).map(({ target, subpath, to }) => ({ linkPath: target, subpath, resolution: to ? { status: "resolved", targetPath: to } : { status: "unresolved" } })),
        unresolved: first(this.semantic(body.path).unresolved), backlinks: first(this.backlinks(body.path)), coverage: { outgoing: part(all), unresolved: part(this.semantic(body.path).unresolved), backlinks: part(this.backlinks(body.path)) } };
    }
    if (route === "/canvas/read") {
      const canvas = this.canvases.get(body.path);
      if (!canvas) refuse(404, "canvas_not_found", "resource_not_found");
      if (Buffer.byteLength(canvas.content) > 5 * 1024 * 1024) refuse(500, "read_error", "read_failed");
      return { ok: true, contractVersion: 1, path: body.path, content: canvas.content, sha256: sha256(canvas.content), size: Buffer.byteLength(canvas.content), bindingFingerprint: this.binding };
    }
    if (route === "/notes/cas") return this.effect(route, body, () => {
      if (!this.allow.edit) refuse(403, "writes_disabled");
      const content = this.notes.get(body.path);
      if (content === undefined) refuse(404, "note_not_found");
      if (sha256(content) !== body.expectedSha256) refuse(409, "hash_conflict");
      this.notes.set(body.path, body.nextContent);
      if (this.dates) setTimeout(() => this.stamp(body.path), 10);
      return { ok: true, contractVersion: 1, path: body.path, beforeSha256: body.expectedSha256, afterSha256: sha256(body.nextContent),
        size: Buffer.byteLength(body.nextContent), bindingFingerprint: this.binding };
    });
    if (route === "/effect-fence/resolve") return { ok: true, contractVersion: 1, bindingFingerprint: this.binding, epoch: this.fence.epoch, mode: body.mode,
      results: body.attempts.map((attempt) => ({ ...attempt, ...this.fence.resolve(attempt, body.mode) })), ...(body.includeLegacy ? { legacy: this.fence.legacy() } : {}) };
    if (route === "/tasks/toggle-preview") return { contractVersion: 1, bindingFingerprint: this.binding, lines: [body.line.replace("[ ]", "[x]")] };
    if (route === "/notes/links/resolve" && !this.oldBridge) return { ok: true, contractVersion: 1, path: body.path, targets: body.links.map((link) => this.resolve(link, body.path)) };
    if (route === "/note-create/preflight") {
      if (!this.allow.create) refuse(403, "note_create_disabled");
      if (body.restore && this.oldBridge) refuse(400, "note_create_request_invalid");
      if (this.notes.has(body.path)) refuse(409, "note_create_target_exists");
      if (!this.folders.has(body.path.split("/").slice(0, -1).join("/"))) refuse(body.restore ? 409 : 500, body.restore ? "note_create_parent_missing" : "note_create_failed");
      const fields = this.dates && !body.restore ? [{ pluginId: "update-time-on-edit", propertyName: this.dates.modified, role: "modified", delayMs: 50 }] : [];
      const policy = { version: 1, utcOffsetMinutes: 0, fields };
      return { contractVersion: 1, path: body.path, bindingFingerprint: sha256(this.binding + "create"), absent: true, enabled: true, policy, policyDigest: createPolicyDigest(policy) };
    }
    if (route === "/note-create/inspect") {
      const content = this.notes.get(body.path);
      return { contractVersion: 1, path: body.path, bindingFingerprint: sha256(this.binding + "create"),
        ...(content === undefined ? { exists: false } : { exists: true, content, sha256: sha256(content) }) };
    }
    if (route === "/note-create/apply") return this.effect(route, body, () => {
      const common = { contractVersion: 1, operationId: body.operationId, path: body.path, bindingFingerprint: body.bindingFingerprint,
        policyDigest: body.policyDigest, contentSha256: body.contentSha256 };
      if (!this.allow.create || this.notes.has(body.path)) return { ...common, outcome: "conflict", reason: "create_precondition_failed" };
      this.set(body.path, body.content);
      if (this.dates) setTimeout(() => this.stamp(body.path), 10);
      return { ...common, outcome: "created", reason: "exclusive_create_fsynced" };
    });
    if (route === "/note-delete/preflight") {
      if (!this.allow.delete) refuse(400, "note_deletes_disabled", "note_delete_disabled");
      if (!this.notes.has(body.path)) refuse(400, "note_not_found");
      const content = decoded(this.notes.get(body.path));
      try {
        return sealNoteDelete({ bindingFingerprint: sha256(this.binding + "delete"), path: body.path, sha256: sha256(content), byteLength: Buffer.byteLength(content),
          backlinks: this.backlinks(body.path), acknowledgeBacklinks: body.acknowledgeBacklinks, trashOption: this.trashOption });
      } catch (error) { refuse(400, error.message); }
    }
    if (route === "/note-delete/apply" || route === "/native-note-move/apply") return this.effect(route, body, () => {
      const move = route.startsWith("/native"), common = { contractVersion: 1, operationId: body.operationId, bindingFingerprint: body.bindingFingerprint,
        preconditionDigest: body.preconditionDigest, replayAllowed: false };
      const seal = () => move ? this.preflightMove(body.sourcePath, body.destinationPath, this.maxNeighbors)
        : sealNoteDelete({ bindingFingerprint: body.bindingFingerprint, path: body.path, sha256: sha256(decoded(this.notes.get(body.path))),
          byteLength: Buffer.byteLength(decoded(this.notes.get(body.path))), backlinks: this.backlinks(body.path), acknowledgeBacklinks: true, trashOption: this.trashOption });
      let plan;
      try { plan = seal(); } catch { /* below */ }
      if (!plan || (move && plan.preconditionDigest !== body.preconditionDigest) || (!move && !this.allow.delete)) {
        const refused = move ? { ...common, outcome: "conflict", reason: "precondition_changed", graphPostflight: "indeterminate", scope: "sealed_neighborhood_only" }
          : { ...common, outcome: "conflict", reason: "precondition_changed", trashOption: this.trashOption, trashPostflight: "indeterminate" };
        this.receipts.set(body.operationId, refused);
        return refused;
      }
      let result;
      if (move) {
        this.rename(body.sourcePath, body.destinationPath);
        result = { ...common, outcome: "committed", reason: "native_rename_returned", afterSha256: sha256(decoded(this.notes.get(body.destinationPath))),
          graphPostflight: "verified", observedGraphDigest: plan.expectedGraphDigest, scope: "sealed_neighborhood_only" };
      } else {
        this.trash.push({ path: body.path, content: this.notes.get(body.path) });
        this.notes.delete(body.path);
        result = { ...common, outcome: "committed", reason: "native_trash_returned", trashOption: this.trashOption, trashPostflight: this.trashOption === "local" ? "verified" : "path_absent_only" };
      }
      this.receipts.set(body.operationId, result);
      return result;
    });
    if (route === "/native-note-move/waiting" && !this.oldBridge) return { contractVersion: 1,
      links: waitingLinks(Object.fromEntries([...[...this.notes.keys()].map((note) => [note, Object.fromEntries(this.semantic(note).unresolved.map((link) => [link.linkText, link.count]))]),
        ...[...this.canvases].map(([canvas, { waits }]) => [canvas, { [waits]: 1 }])]), body.destinationPath) };
    if (route === "/native-note-move/preflight") {
      if (!this.maxNeighbors && "maxNeighbors" in body) refuse(400, "invalid_native_request");
      return this.preflightMove(body.sourcePath, body.destinationPath, body.maxNeighbors);
    }
    if (route === "/note-delete/status" || route === "/native-note-move/status") {
      const known = this.receipts.get(body.operationId);
      if (known) return known;
      const common = { contractVersion: 1, operationId: body.operationId, preconditionDigest: body.preconditionDigest, outcome: "outcome_unknown",
        reason: "backend_receipt_unavailable", replayAllowed: false };
      return route.startsWith("/native") ? { ...common, bindingFingerprint: sha256(this.binding + "move"), graphPostflight: "indeterminate", scope: "sealed_neighborhood_only" }
        : { ...common, bindingFingerprint: sha256(this.binding + "delete"), trashOption: this.trashOption, trashPostflight: "indeterminate" };
    }
    if (url.pathname === "/") return { service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "5.0.2" } };
    if (url.pathname.startsWith("/vault/")) {
      const name = decodeURIComponent(url.pathname.slice("/vault/".length));
      if (method === "GET" && (name === "" || name.endsWith("/"))) {
        const folder = name.replace(/\/$/u, "");
        if (!this.folders.has(folder)) refuse(404, "not_found");
        return { files: [...this.notes.keys()].filter((note) => note.split("/").slice(0, -1).join("/") === folder).map((note) => note.split("/").at(-1)) };
      }
      if (method === "GET") {
        if (!this.notes.has(name)) refuse(404, "not_found");
        return { raw: this.notes.get(name), note: name };
      }
      if (method === "PUT") { this.set(name, body); this.effects.push({ route: "PUT", body: name }); return this.losePut ? "drop" : null; }
      if (method === "POST") { this.set(name, (this.notes.get(name) ?? "") + body); this.effects.push({ route: "POST", body: name }); return null; }
    }
    refuse(404, "fixture_not_found");
  }

  async listen() {
    this.server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (this.closed) return req.socket.destroy();
      try {
        const json = /json/u.test(req.headers["content-type"] ?? "");
        const result = await this.route(req.method, new URL(req.url, "http://127.0.0.1"), text && json ? JSON.parse(text) : text);
        if (result === "drop") return req.socket.destroy();
        if (result === null) { res.writeHead(204); return res.end(); }
        if (result.raw !== undefined && !/note\+json/u.test(req.headers.accept ?? "")) {
          res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
          return res.end(Buffer.from(result.raw, "utf8"));
        }
        return send(200, result.raw === undefined ? result
          : { content: result.raw, frontmatter: {}, path: result.note, stat: { ctime: 1, mtime: 1, size: Buffer.byteLength(result.raw) }, tags: [] });
      } catch (error) {
        send(error.status ?? 500, { ok: false, contractVersion: 1, error: { code: error.code ?? "fixture_error", reasonCode: error.reasonCode, blockingPath: error.blockingPath, message: error.message } });
      }
    });
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }
  async close() { this.server.closeAllConnections(); await new Promise((resolve) => this.server.close(resolve)); }
}

/** One stdio server on the vault. `kill()` cuts it without warning; the same `name` reuses its files. */
export async function startServer(vault, { name = "undo", env = {}, entry = path.resolve("dist/index.js") } = {}) {
  const journal = path.join(isolatedStateDirectory, `${name}.sqlite`);
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], stderr: "pipe", env: {
    ...isolatedStateEnv(), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "", OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: vault.url,
    OBSIDIAN_VERIFY_SSL: "false", OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_RUNTIME_MODE: "live", MCP_TRANSPORT_TYPE: "stdio", MCP_WRITE_MODE: "full",
    MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error", MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: journal, ...env } });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += chunk; });
  const client = new Client({ name: "undo-test", version: "1.0.0" });
  try { await client.connect(transport); } catch (error) { throw new Error(`The server did not start: ${stderr.slice(-2000)}`, { cause: error }); }
  const call = async (tool, args) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const text = result.content?.[0]?.text ?? "";
    let value;
    try { value = JSON.parse(text); } catch { value = { text }; }
    return Object.assign(value, { isError: result.isError === true });
  };
  /** Plan then apply; returns the final receipt and its planRef. */
  const write = async (family, args, key = randomUUID()) => {
    const planned = await call(`${family}_plan`, { ...args, idempotencyKey: key });
    assert.equal(planned.isError, false, `${family}_plan: ${JSON.stringify(planned)}`);
    const receipt = await call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key });
    return Object.assign(receipt, { planRef: planned.planRef, key });
  };
  return { client, call, write, journal, undoFile: path.join(isolatedStateDirectory, `${name}-undo.sqlite`), pid: transport.pid, stderr: () => stderr,
    close: () => client.close(),
    async kill() { const gone = new Promise((resolve) => { transport.onclose = resolve; }); process.kill(transport.pid, "SIGKILL"); await gone; } };
}
