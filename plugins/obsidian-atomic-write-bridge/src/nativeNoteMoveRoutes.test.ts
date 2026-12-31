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
async function bridge() {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL("./nativeNoteMoveRoutes.ts", import.meta.url))], bundle: true, format: "cjs",
    platform: "node", target: "node22", external: ["obsidian"], write: false, logLevel: "silent" });
  const loaded = { exports: {} as any }, load = createRequire(import.meta.url);
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(loaded, loaded.exports, (id: string) => id !== "obsidian" ? load(id)
    : { TFile, TFolder, parseLinktext: (link: string) => ({ path: link, subpath: "" }), resolveSubpath: () => null });
  const root = mkdtempSync(path.join(os.tmpdir(), "native-move-")), at = (name: string) => path.join(root, name);
  const entries = new Map<string, TFile | TFolder>([["A.md", new TFile("A.md")], ["Board.canvas", new TFile("Board.canvas")]]);
  writeFileSync(at("A.md"), "a\n");
  writeFileSync(at("Board.canvas"), JSON.stringify({ nodes: [{ id: "1", type: "file", file: "A.md" }], edges: [] }));
  const card = (): string => JSON.parse(readFileSync(at("Board.canvas"), "utf8")).nodes[0].file;
  const obsidian = { leaves: [] as unknown[], updatesCards: true, renames: true };
  let resolved = () => {};
  const app = {
    vault: {
      adapter: { getBasePath: () => root, exists: async (name: string) => existsSync(at(name)), rmdir: async (name: string) => { rmdirSync(at(name)); entries.delete(name); } },
      getConfig: () => true, getAbstractFileByPath: (name: string) => entries.get(name) ?? null, read: async (file: TFile) => readFileSync(at(file.path), "utf8"),
      createFolder: async (name: string) => { mkdirSync(at(name)); entries.set(name, new TFolder(name)); },
    },
    metadataCache: { on: (_: string, done: () => void) => { resolved = done; return {}; }, getFileCache: () => ({}), getFirstLinkpathDest: () => null,
      unresolvedLinks: {}, get resolvedLinks() { return { "Board.canvas": { [card()]: 1 } }; } },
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
  const plan = (destinationPath: string) => call("preflight", { sourcePath: "A.md", destinationPath });
  const move = async (destinationPath: string) => {
    const { preconditionDigest, bindingFingerprint } = await plan(destinationPath), operation = { operationId: randomUUID(), preconditionDigest };
    const result = await call("apply", { ...operation, sourcePath: "A.md", destinationPath, bindingFingerprint });
    return { result, status: () => call("status", operation) };
  };
  return { obsidian, plan, move, card, writeCanvas: (content: string) => writeFileSync(at("Board.canvas"), content), exists: (name: string) => existsSync(at(name)), close: () => rmSync(root, { recursive: true, force: true }) };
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
