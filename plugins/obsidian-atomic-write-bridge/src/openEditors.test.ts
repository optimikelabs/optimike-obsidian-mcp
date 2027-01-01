import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { fileBeingEdited, finishEditorSaves } from "../../shared/openEditors.js";
import { sha256 } from "./contract.js";

const BINDING = "b".repeat(64), AUTOSAVE_MS = 120;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
class TFile { extension: string; stat = { mtime: 1 }; constructor(public path: string) { this.extension = path.split(".").at(-1)!; } }

/** One file and its queue, as `Vault.process` and `Vault.modify` share it: each write waits for the previous one. */
class Disk {
  queue: Promise<unknown> = Promise.resolve();
  onModify: (() => void)[] = [];
  constructor(public content: string) {}
  process(change: (current: string) => string) {
    const run = this.queue.then(async () => { await pause(2); const next = change(this.content); await pause(2); this.content = next; this.onModify.forEach((tell) => tell()); return next; });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
/** Obsidian 1.16's own saving: a timer started by the first change, then a write that compares nothing. */
class Editor {
  file: TFile; text: string; saved: string; dirty = false; savePromise: Promise<unknown> | null = null; saves = 0; timer?: NodeJS.Timeout;
  _pendingSave = { cancel: () => { clearTimeout(this.timer); this.timer = undefined; } };
  constructor(name: string, private disk: Disk) {
    this.file = new TFile(name); this.text = this.saved = disk.content;
    this.isPlaintext = name.endsWith(".md");
    disk.onModify.push(() => void this.reload());
  }
  isPlaintext: boolean;
  get lastSavedData() { return this.saved; }
  set lastSavedData(value: string) { this.saved = value; }
  setData(text: string) { this.text = text; }
  /** A note merges what is typed (here: appended); a Canvas or a Base is replaced. */
  async reload() {
    if (this.savePromise) return;
    const read = this.disk.content; await pause(4);
    const last = this.saved; this.saved = read;
    if (last === read) return;
    this.setData(this.dirty && this.isPlaintext ? read + this.text.slice(last.length) : read);
  }
  type(text: string) { this.text += text; this.dirty = true; this.timer ??= setTimeout(() => { this.timer = undefined; void this.save(); }, AUTOSAVE_MS); }
  async save() {
    this.saves++; this.dirty = false;
    while (this.savePromise) await this.savePromise;
    if (this.text === this.saved) return;
    const text = this.saved = this.text;
    this.savePromise = this.disk.process(() => text);
    try { await this.savePromise; } finally { this.savePromise = null; }
  }
}
const workspace = (...editors: unknown[]) => ({ iterateAllLeaves: (visit: (leaf: unknown) => void) => editors.forEach((view) => visit({ view })), onLayoutReady: (run: () => void) => run() });

async function load(entry: string) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, format: "cjs", platform: "node", target: "node22", external: ["obsidian"], write: false, logLevel: "silent" });
  const loaded = { exports: {} as any }, native = createRequire(import.meta.url);
  const obsidian = { Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Modal: class {}, Notice: class {}, TFile, parseYaml: () => ({ views: [] }), stringifyYaml: () => "" };
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(loaded, loaded.exports, (id: string) => id === "obsidian" ? obsidian : native(id));
  return loaded.exports;
}
/** The real write routes of the two Bridges over one open file. */
const ROUTES = [
  { name: "Note.md", entry: "./main.ts", url: "/obsidian-atomic-write-bridge/notes/cas", next: "nextContent" },
  { name: "Board.canvas", entry: "./main.ts", url: "/obsidian-atomic-write-bridge/canvas/cas", next: "nextContent" },
  { name: "List.base", entry: "../../obsidian-bases-bridge/src/main.ts", url: "/obsidian-bases-bridge/atomic/bases/cas", next: "nextYaml" },
];
async function opened(route: (typeof ROUTES)[number]) {
  const text = (value: string) => route.name.endsWith(".canvas") ? JSON.stringify({ nodes: [], edges: [], value }) : value + "\n";
  const disk = new Disk(text("before")), editor = new Editor(route.name, disk), handlers = new Map<string, Function>();
  const api = { addRoute: (url: string) => { const r: any = {}; for (const verb of ["get", "post", "put", "delete", "patch"]) r[verb] = (handler: Function) => { handlers.set(verb + url, handler); return r; }; return r; }, unregister: () => undefined };
  const bridge = new (await load(route.entry)).default();
  Object.assign(bridge, { register: () => undefined, manifest: { id: "test", version: "test" }, allowWrites: true, allowCanvasWrites: true, bindingFingerprint: BINDING, settings: { allowAtomicBaseWrites: true },
    app: { workspace: workspace(editor), plugins: { plugins: { "obsidian-local-rest-api": { getPublicApi: () => api } }, getPlugin: () => null },
      vault: { getAbstractFileByPath: () => editor.file, process: (_: unknown, change: (current: string) => string) => disk.process(change) } } });
  await bridge.registerRestExtension();
  bridge.restLifecycle.probeNow();
  const write = async () => {
    let code = 200, payload: any;
    const res = { status(value: number) { code = value; return res; }, json(value: unknown) { payload = value; } };
    await handlers.get("post/extensions" + route.url)!({ body: { contractVersion: 1, path: route.name, bindingFingerprint: BINDING, expectedSha256: sha256(text("before")), [route.next]: text("server") } }, res);
    return [code, payload.error?.code ?? "written"];
  };
  return { disk, editor, write, text, stop: () => bridge.restLifecycle.stop?.() };
}

for (const route of ROUTES) test(`${route.name}: what someone is typing is saved first, and the write refused without effect`, async () => {
  // Every moment around Obsidian's own save, including a save queued behind the write.
  for (const delay of [0, AUTOSAVE_MS / 2, AUTOSAVE_MS - 6, AUTOSAVE_MS - 3, AUTOSAVE_MS, AUTOSAVE_MS + 3]) {
    const o = await opened(route);
    try {
      o.editor.type("typed");
      await pause(delay);
      assert.deepEqual(await o.write(), [409, "hash_conflict"], `${delay} ms`);
      await pause(AUTOSAVE_MS * 1.5);
      assert.equal(o.disk.content, o.text("before") + "typed", `${delay} ms`);
      assert.equal(o.editor.text, o.disk.content);
    } finally { o.stop(); }
  }
});
for (const route of ROUTES) test(`${route.name}: a change made after the last check still refuses the write; a file at rest is written at once`, async () => {
  const o = await opened(route);
  try {
    const answer = o.write();
    o.editor.type("typed"); // The write is queued already: only the check made together with it can see this.
    assert.deepEqual(await answer, [409, "hash_conflict"]);
    await pause(AUTOSAVE_MS * 1.5);
    assert.equal(o.disk.content, o.text("before") + "typed");
  } finally { o.stop(); }
  const idle = await opened(route);
  try {
    // A save asked for by hand leaves its timer running: it must not fire on the next key.
    idle.editor.timer = setTimeout(() => void idle.editor.save(), 30);
    assert.deepEqual(await idle.write(), [200, "written"]);
    idle.editor.type("typed");
    await pause(45);
    assert.deepEqual([idle.editor.saves, idle.disk.content], [0, idle.text("server")]);
  } finally { idle.editor._pendingSave.cancel(); idle.stop(); }
});

for (const route of ROUTES) test(`${route.name}: a change made while the write lands is kept, and a failed write is not shown`, async () => {
  for (const delay of [5, 8]) {
    const o = await opened(route);
    try {
      const answer = o.write();
      await pause(delay); o.editor.type("typed");
      const [code] = await answer;
      await pause(AUTOSAVE_MS * 1.5);
      assert.equal(o.disk.content, o.text(code === 200 ? "server" : "before") + "typed");
      assert.equal(o.editor.text, o.disk.content);
    } finally { o.stop(); }
  }
  const failed = await opened(route);
  try {
    failed.disk.process = async (change) => { change(failed.disk.content); throw new Error("EPERM"); };
    assert.equal((await failed.write())[0], 500);
    assert.deepEqual([failed.editor.text, failed.editor.saved], [failed.disk.content, failed.disk.content]);
  } finally { failed.stop(); }
});

test("the trash waits for the typed text, then refuses a note that changed", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "typed-trash-"));
  try {
    writeFileSync(path.join(root, "Note.md"), "x");
    const disk = new Disk("before\n"), editor = new Editor("Note.md", disk), handlers = new Map<string, Function>();
    let trashed = 0, late: (() => void) | undefined;
    const app = { workspace: workspace(editor), metadataCache: { on: () => ({}), getFileCache: () => { late?.(); return {}; }, resolvedLinks: {} }, fileManager: { trashFile: async () => { trashed++; } },
      vault: { adapter: { getBasePath: () => root, exists: async () => true, list: async () => ({ files: [], folders: [] }), read: async () => "" }, getConfig: () => "local", getAbstractFileByPath: () => editor.file, read: async () => disk.content } };
    (await load("./noteDeleteRoutes.ts")).createNoteDeleteRoutes(app, { binding: () => BINDING, enabled: () => true, registerEvent: () => undefined })
      .mount({ addRoute: (url: string) => ({ post: (handler: Function) => { handlers.set(url.split("/").at(-1)!, handler); } }) });
    const call = async (route: string, body: object) => { let result: any; await handlers.get(route)!({ body: { contractVersion: 1, path: "Note.md", ...body } }, { status: () => ({ json: (value: unknown) => { result = value; } }) }); return result; };
    for (const typed of ["before the request", "during the check"]) {
      const { preconditionDigest, bindingFingerprint } = await call("preflight", { acknowledgeBacklinks: false });
      if (typed === "before the request") editor.type(typed); else { let reads = 0; late = () => { if (++reads === 2) editor.type(typed); }; }
      const operationId = typed === "before the request" ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222";
      const result = await call("apply", { operationId, preconditionDigest, bindingFingerprint });
      assert.deepEqual([result.outcome, trashed], ["conflict", 0], typed + JSON.stringify(result));
      late = undefined; await editor.save(); editor._pendingSave.cancel();
      assert.match(disk.content, new RegExp(typed));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the wait is bounded, and two panes with their own changes are never saved over each other", async () => {
  const stuck = { file: { path: "A.md" }, dirty: true, save: () => new Promise(() => undefined) };
  const started = Date.now();
  await finishEditorSaves({ workspace: workspace(stuck) }, ["A.md"], 100);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(fileBeingEdited({ workspace: workspace(stuck) }, ["A.md"]), "A.md");
  assert.equal(fileBeingEdited({ workspace: workspace(stuck) }, ["B.md"]), null);
  const disk = new Disk("x"), left = new Editor("A.md", disk), right = new Editor("A.md", disk);
  left.dirty = right.dirty = true;
  await finishEditorSaves({ workspace: workspace(left, right) }, ["A.md"], 60);
  assert.deepEqual([left.saves, right.saves], [0, 0]);
  // A note edited inside a Canvas card is not a leaf: only `activeEditor` shows it.
  const card: any = { file: { path: "A.md" }, dirty: true, requestSave: { run: () => { card.dirty = false; } } };
  await finishEditorSaves({ workspace: { ...workspace(), activeEditor: card } }, ["A.md"]);
  assert.equal(card.dirty, false);
});
