import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

class TFile { stat = { mtime: 1 }; constructor(public path: string) {} }
class TFolder { constructor(public path: string) {} }

/** The real routes over `A.md` and the Canvas that shows it, on disk; Obsidian is faked. */
async function bridge(notes: Record<string, { text?: string; links?: string[]; to?: Record<string, string> }> = {}) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL("./nativeNoteMoveRoutes.ts", import.meta.url))], bundle: true, format: "cjs",
    platform: "node", target: "node22", external: ["obsidian"], write: false, logLevel: "silent" });
  const loaded = { exports: {} as any }, load = createRequire(import.meta.url);
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(loaded, loaded.exports, (id: string) => id !== "obsidian" ? load(id)
    : { TFile, TFolder, parseLinktext: (link: string) => ({ path: link, subpath: "" }), resolveSubpath: () => null });
  const root = mkdtempSync(path.join(os.tmpdir(), "native-move-")), at = (name: string) => path.join(root, name);
  const entries = new Map<string, TFile | TFolder>([["A.md", new TFile("A.md")], ["Board.canvas", new TFile("Board.canvas")]]);
  writeFileSync(at("A.md"), "a\n");
  writeFileSync(at("Board.canvas"), JSON.stringify({ nodes: [{ id: "1", type: "file", file: "A.md" }], edges: [] }));
  for (const [name, { text }] of Object.entries(notes)) { mkdirSync(path.dirname(at(name)), { recursive: true }); writeFileSync(at(name), text ?? "x\n"); entries.set(name, new TFile(name)); }
  const refs = (name: string) => (notes[name]?.links ?? []).map((link) => ({ link, original: `[[${link}]]` }));
  const leads = (link: string, name: string) => notes[name]?.to?.[link] ?? null;
  const card = (): string => JSON.parse(readFileSync(at("Board.canvas"), "utf8")).nodes[0].file;
  const obsidian = { leaves: [] as unknown[], updatesCards: true, renames: true, updatesLinks: true };
  let resolved = () => {};
  const app = {
    vault: {
      adapter: { getBasePath: () => root, exists: async (name: string) => existsSync(at(name)), rmdir: async (name: string) => { rmdirSync(at(name)); entries.delete(name); } },
      getConfig: () => obsidian.updatesLinks, getAbstractFileByPath: (name: string) => entries.get(name) ?? null,
      getMarkdownFiles: () => [...entries.values()].filter((entry) => entry instanceof TFile && entry.path.endsWith(".md")), read: async (file: TFile) => readFileSync(at(file.path), "utf8"),
      createFolder: async (name: string) => { mkdirSync(at(name)); entries.set(name, new TFolder(name)); },
    },
    metadataCache: { on: (_: string, done: () => void) => { resolved = done; return {}; }, getFileCache: (file: TFile) => file.path.endsWith(".md") ? { links: refs(file.path) } : {},
      getFirstLinkpathDest: (link: string, name: string) => entries.get(leads(link, name) ?? "") ?? null, iterateRefsForFile: (file: TFile, visit: (ref: unknown) => void) => refs(file.path).forEach(visit),
      get unresolvedLinks() { return Object.fromEntries(Object.entries(notes).map(([name, { links, to }]) => [name, Object.fromEntries((links ?? []).filter((link) => !to?.[link]).map((link) => [link, 1]))])); }, get resolvedLinks() { return { "Board.canvas": { [card()]: 1 }, ...Object.fromEntries(Object.entries(notes).map(([name, { to }]) => [name, Object.fromEntries(Object.values(to ?? {}).map((target) => [target, 1]))])) }; } },
    workspace: { iterateAllLeaves: (visit: (leaf: unknown) => void) => obsidian.leaves.forEach(visit) },
    fileManager: { renameFile: async (file: TFile, next: string) => {
      if (!obsidian.renames) throw new Error("EPERM");
      const before = file.path;
      renameSync(at(before), at(next)); entries.delete(before); file.path = next; entries.set(next, file);
      setTimeout(() => { if (obsidian.updatesCards) writeFileSync(at("Board.canvas"), readFileSync(at("Board.canvas"), "utf8").replace(before, next)); resolved(); }, 100);
    } },
  };
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  loaded.exports.createNativeNoteMoveRoutes(app, { binding: () => "a".repeat(64), enabled: () => true, registerEvent: () => {} })
    .mount({ addRoute: (url: string) => ({ post: (handler: any) => { handlers.set(url.split("/").at(-1)!, handler); } }) });
  const call = async (route: string, body: object) => {
    let result: any;
    await handlers.get(route)!({ body: { contractVersion: 1, ...body } }, { status: () => ({ json: (value: unknown) => { result = value; } }) });
    return result;
  };
  const plan = (destinationPath: string, sourcePath = "A.md", more = {}) => call("preflight", { sourcePath, destinationPath, ...more });
  const move = async (destinationPath: string, sourcePath = "A.md") => {
    const { preconditionDigest, bindingFingerprint } = await plan(destinationPath, sourcePath), operation = { operationId: randomUUID(), preconditionDigest };
    const result = await call("apply", { ...operation, sourcePath, destinationPath, bindingFingerprint });
    return { result, status: () => call("status", operation) };
  };
  const apply = (body: object) => call("apply", { operationId: randomUUID(), ...body });
  const waiting = (destinationPath: string) => call("waiting", { destinationPath });
  return { obsidian, plan, apply, move, waiting, card, writeCanvas: (content: string) => writeFileSync(at("Board.canvas"), content), exists: (name: string) => existsSync(at(name)), close: () => rmSync(root, { recursive: true, force: true }) };
}

test("a rename that fails leaves none of the folders created for it", async () => {
  const b = await bridge();
  try {
    b.obsidian.renames = false;
    assert.equal((await b.move("New/Sub/A.md")).result.outcome, "outcome_unknown");
    assert.deepEqual([b.exists("A.md"), b.exists("New/Sub"), b.exists("New")], [true, false, false]);
    b.obsidian.renames = true;
    assert.equal((await b.move("New/Sub/A.md")).result.outcome, "committed");
    assert.equal(b.card(), "New/Sub/A.md", "the answer waited for the card");
  } finally { b.close(); }
});
test("a card that Obsidian never updates is reported, not announced as repaired", async () => {
  const b = await bridge();
  try {
    b.obsidian.updatesCards = false;
    const { result, status } = await b.move("B.md");
    assert.deepEqual([result.outcome, b.card(), (await status()).graphPostflight], ["committed", "A.md", "failed"]);
  } finally { b.close(); }
});
test("a Canvas too large to be checked is named", async () => {
  const b = await bridge();
  try {
    const cards = (count: number, text = "") => JSON.stringify({ nodes: [...Array(count).keys()].map((i) => ({ id: String(i), type: "file", file: i ? `N${i}.md` : "A.md" })).concat({ id: "t", type: "text", text } as never), edges: [] });
    for (const [content, refused] of [[cards(200), false], [cards(201), true], [cards(1, "x".repeat(5 * 1024 * 1024)), true]] as const) {
      b.writeCanvas(content);
      const { error } = await b.plan("B.md");
      assert.deepEqual([error?.reasonCode, error?.blockingPath], refused ? ["citing_file_unsupported", "Board.canvas"] : [undefined, undefined]);
    }
  } finally { b.close(); }
});
test("a Canvas with unsaved changes, or in front of the person, stops the move and is named", async () => {
  const b = await bridge();
  try {
    for (const [dirty, shown, focused, refused] of [[true, false, false, true], [false, true, true, true], [false, true, false, false], [false, false, true, false]]) {
      b.obsidian.leaves = [{ view: { file: { path: "Board.canvas" }, dirty, containerEl: { isShown: () => shown, ownerDocument: { hasFocus: () => focused } } } }];
      assert.equal((await b.plan("B.md")).error?.blockingPath, refused ? "Board.canvas" : undefined);
    }
  } finally { b.close(); }
});
test("the notes that cite another note of the name this one takes or leaves are announced, and only they", async () => {
  const to = (link: string, target: string) => ({ links: [link], to: { [link]: target } });
  const b = await bridge({
    "Far/Sheet.md": {}, "Short.md": to("sheet", "Far/Sheet.md"), "Whole.md": to("Far/Sheet", "Far/Sheet.md"), "Else.md": to("Far/Other", "Far/Other.md"), "Far/Other.md": {},
    "Far/Tab.md": {}, "Near/Tab.md": {}, "Same.md": to("Tab", "Far/Tab.md"), "Lower.md": to("tab", "Far/Tab.md"),
    "Cards.canvas": { ...to("Sheet", "Far/Sheet.md"), text: '{"nodes":[{"id":"1","type":"text","text":"[[Sheet]]"}],"edges":[]}' },
    "Shown.canvas": { ...to("Far/Sheet.md", "Far/Sheet.md"), text: '{"nodes":[{"id":"1","type":"file","file":"Far/Sheet.md"}],"edges":[]}' },
  });
  const announced = async (destination: string) => (await b.plan(destination)).notes?.map((note: { path: string }) => note.path).sort();
  try {
    assert.deepEqual(await announced("Sheet.md"), ["A.md", "Board.canvas", "Cards.canvas", "Short.md"]);
    assert.deepEqual(await announced("Free.md"), ["A.md", "Board.canvas"], "a name nobody carries changes nothing");
    // Undoing this move takes the name again: both texts must have been kept.
    assert.deepEqual((await b.plan("Old.md", "Near/Tab.md")).notes?.map((note: { path: string }) => note.path).sort(), ["Lower.md", "Near/Tab.md", "Same.md"]);
    b.obsidian.leaves = [{ view: { file: { path: "Short.md" }, dirty: true } }];
    assert.equal((await b.plan("Sheet.md")).error?.blockingPath, "Short.md", "someone is typing in it");
    b.obsidian.leaves = [];
    b.obsidian.updatesLinks = false;
    assert.equal((await b.plan("Sheet.md")).error?.reasonCode, "update_links_disabled_for_linked_note");
  } finally { b.close(); }
});
test("too many notes cite another note of that name: refused with the existing limit", async () => {
  const many = Object.fromEntries([...Array(16).keys()].map((i) => [`N${i}.md`, { links: ["Sheet"], to: { Sheet: "Far/Sheet.md" } }]));
  const b = await bridge({ "Far/Sheet.md": {}, ...many });
  try {
    assert.equal((await b.plan("Sheet.md")).error?.reasonCode, "move_neighborhood_limit");
    assert.equal((await b.plan("Free.md")).error, undefined);
  } finally { b.close(); }
});
test("two hundred notes may cite the moved one, its link to itself apart; one more is refused for what it is", async () => {
  const cites = { links: ["Hub"], to: { Hub: "Hub.md" } }, crowd = (count: number) => Object.fromEntries([...Array(count).keys()].map((i) => [`N${i}.md`, cites]));
  for (const [count, reason] of [[200, undefined], [201, "move_neighborhood_limit"]] as const) {
    const b = await bridge({ "Hub.md": cites, ...crowd(count) });
    try {
      const wide = await b.plan("Free.md", "Hub.md", { maxNeighbors: 200 });
      assert.deepEqual([wide.error?.reasonCode, wide.notes?.length], [reason, reason ? undefined : 201]);
      assert.equal((await b.plan("Free.md", "Hub.md")).error?.reasonCode, "move_neighborhood_limit", "an older server names no limit");
      for (const maxNeighbors of ["200", null, 1.5]) assert.equal((await b.plan("Free.md", "Hub.md", { maxNeighbors })).error?.reasonCode, "invalid_native_request");
    } finally { b.close(); }
  }
});
test("a note may hold two thousand links, for a server that asks for it; one more is refused and named", async () => {
  const index = (count: number) => ({ links: ["Hub", ...Array(count - 1).fill("Else")], to: { Hub: "Hub.md", Else: "A.md" } });
  for (const [count, old, wide] of [[200, undefined, undefined], [201, "move_reference_limit", undefined], [2000, "move_reference_limit", undefined], [2001, "move_reference_limit", "move_reference_limit"]] as const) {
    const b = await bridge({ "Hub.md": {}, "Index.md": index(count) });
    try {
      for (const source of ["Hub.md", "Index.md"]) for (const [more, reason] of [[{}, old], [{ maxNeighbors: 200 }, wide]] as const) {
        const { error } = await b.plan("Free.md", source, more);
        assert.deepEqual([error?.reasonCode, error?.blockingPath], reason ? [reason, "Index.md"] : [undefined, undefined], `${count} ${source}`);
      }
      if (wide) continue;
      const { preconditionDigest, bindingFingerprint } = await b.plan("Free.md", "Hub.md", { maxNeighbors: 200 });
      assert.equal((await b.apply({ sourcePath: "Hub.md", destinationPath: "Free.md", preconditionDigest, bindingFingerprint })).outcome, "committed", String(count));
      await new Promise((resolve) => setTimeout(resolve, 150)); // Obsidian indexes the links after the answer.
    } finally { b.close(); }
  }
});
test("beside a plan that keeps no link, every path its notes cite or that cites them is told, outside what is sealed", async () => {
  const cites = (...targets: string[]) => ({ links: targets, to: Object.fromEntries(targets.map((target) => [target, `${target}.md`])) });
  const crowd = (count: number) => Object.fromEntries([...Array(count).keys()].map((i) => [`N${i}.md`, cites("Hub")]));
  for (const count of [15, 16]) {
    const b = await bridge({ "Hub.md": {}, ...crowd(count), "N3.md": cites("Hub", "Cited"), "Cited.md": {}, "Citing.md": cites("N4"), "Far/Free.md": {}, "Short.md": { links: ["Free"], to: { Free: "Far/Free.md" } }, "Else.md": cites("Cited") });
    try {
      const plan = await b.plan("New.md", "Hub.md", { maxNeighbors: 200 });
      assert.equal("linked" in plan, false, "the links are in the plan");
      // The name of another note is taken: one more file, which does not cite the moved one.
      const { linked, ...taken } = await b.plan("Free.md", "Hub.md", { maxNeighbors: 200 });
      assert.deepEqual([linked?.sort(), taken.attracted], count === 16 ? [["Cited.md", "Citing.md", "Far/Free.md"], ["Short.md"]] : [undefined, undefined]);
      const { preconditionDigest, bindingFingerprint } = taken;
      assert.equal((await b.apply({ sourcePath: "Hub.md", destinationPath: "Free.md", preconditionDigest, bindingFingerprint })).outcome, "committed");
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally { b.close(); }
  }
});
test("files that wait for the name are told by their own route, and never stop or enter the move", async () => {
  // More than sixteen of them, one someone types in, an unreadable Canvas, and the repair of links switched off.
  const many = Object.fromEntries([...Array(17).keys()].map((i) => [`W${i}.md`, { links: ["Sheet"] }]));
  const b = await bridge({ "Free.md": {}, ...many, "Broken.canvas": { links: ["Sheet"], text: "{" } });
  try {
    b.obsidian.updatesLinks = false;
    b.obsidian.leaves = [{ view: { file: { path: "W0.md" }, dirty: true } }];
    assert.deepEqual(await b.waiting("Far/Sheet.md"), { contractVersion: 1, links: [...Object.keys(many), "Broken.canvas"].map((path) => ({ path, asked: "sheet.md" })) });
    assert.deepEqual((await b.waiting("Other.md")).links, []);
    assert.deepEqual((await b.plan("Sheet.md", "Free.md")).notes?.map((note: { path: string }) => note.path), ["Free.md"]);
    assert.equal((await b.move("Sheet.md", "Free.md")).result.outcome, "committed");
    await new Promise((resolve) => setTimeout(resolve, 150)); // No card to wait for: the links are indexed after the answer.
  } finally { b.close(); }
});
