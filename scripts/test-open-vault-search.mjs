import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

// The REST service is the only substitute: it serves the fixture folder the way
// Local REST API and the Atomic Write Bridge serve the vault open in Obsidian.
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "open-vault-search-")));
const vault = path.join(root, "vault");
const other = path.join(root, "other");
await mkdir(vault);
await mkdir(other);

let mounted = vault; // The folder of the vault open in Obsidian.
let bridge = true;
let simpleSearches = 0;
let files = []; // As listed by the last search or directory request.

async function markdownFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const relative = path.relative(folder, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/");
    if (relative.split("/").some((part) => part.startsWith("."))) continue;
    if (!entry.isDirectory() && relative.toLowerCase().endsWith(".md")) files.push(relative);
  }
  return files;
}
const vaultPath = (diskPath) => diskPath.normalize("NFC");
const decode = (bytes) => new TextDecoder().decode(bytes);

const rest = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (url.pathname.endsWith("/obsidian-atomic-write-bridge/status")) {
    if (!bridge) return res.writeHead(404).end();
    const { path: canonical, stat: directory } = await inspectInstructionsRoot(mounted);
    res.setHeader("X-Optimike-Instructions-Proof", instructionsRootProof(
      req.headers["x-optimike-instructions-challenge"], canonical, directory, req.socket.remotePort, req.socket.localPort));
    return res.flushHeaders();
  }
  if (url.pathname === "/search/simple/") {
    simpleSearches++;
    files = await markdownFiles(mounted);
    const words = url.searchParams.get("query").toLowerCase().split(" ");
    const found = [];
    for (const file of files) {
      const text = `${path.posix.basename(file, ".md")}\n\n${decode(await readFile(path.join(mounted, file)))}`.toLowerCase();
      if (words.every((word) => text.includes(word))) found.push({ filename: vaultPath(file), matches: [], score: 0 });
    }
    return json(found);
  }
  const requested = decodeURIComponent(url.pathname.slice("/vault/".length));
  if (!requested || requested.endsWith("/")) {
    files = await markdownFiles(mounted);
    const names = files.map(vaultPath).filter((file) => file.startsWith(requested)).map((file) => {
      const [name, ...rest] = file.slice(requested.length).split("/");
      return rest.length ? `${name}/` : name;
    });
    return names.length ? json({ files: [...new Set(names)] }) : res.writeHead(404).end();
  }
  const file = path.join(mounted, files.find((candidate) => vaultPath(candidate) === requested));
  const { mtimeMs, birthtimeMs, size } = await stat(file);
  json({ content: decode(await readFile(file)), path: requested,
    stat: { mtime: Math.round(mtimeMs), ctime: Math.round(birthtimeMs), size } });
});
rest.listen(0, "127.0.0.1");
await once(rest, "listening");
after(async () => {
  rest.closeAllConnections();
  await new Promise((resolve) => rest.close(resolve));
  await rm(root, { recursive: true, force: true });
});

Object.assign(process.env, {
  NODE_ENV: "test",
  MCP_LOG_LEVEL: "error",
  OBSIDIAN_RUNTIME_MODE: "live",
  OBSIDIAN_VAULT: vault,
  OBSIDIAN_API_KEY: "fixture-only-rest-key",
  OBSIDIAN_BASE_URL: `http://127.0.0.1:${rest.address().port}`,
  OBSIDIAN_ENABLE_CACHE: "false",
  OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
  OBSIDIAN_CACHE_SOURCE: "rest",
  NO_PROXY: "*",
});
const { inspectInstructionsRoot, instructionsRootProof } = await import("../dist/services/vaultInstructionsRoot.js");
const { ObsidianRestApiService } = await import("../dist/services/obsidianRestAPI/service.js");
const { processObsidianGlobalSearch, ObsidianGlobalSearchInputSchemaShape } =
  await import("../dist/mcp-server/tools/obsidianGlobalSearchTool/logic.js");
const { VaultCacheService } = await import("../dist/services/obsidianRestAPI/vaultCache/service.js");
const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
const { z } = await import("zod/v3");
const schema = z.object(ObsidianGlobalSearchInputSchemaShape);
const api = new ObsidianRestApiService();

async function search(params) {
  const before = simpleSearches;
  const { message, ...result } = await processObsidianGlobalSearch(
    schema.parse({ responseMode: "detailed", ...params }), { requestId: "open-vault", timestamp: "" }, api, undefined);
  return { result, usedObsidian: simpleSearches > before || message.includes("API search successful") };
}
const paths = ({ result }) => result.results.map((note) => note.path).sort();

beforeEach(async () => {
  mounted = vault;
  bridge = true;
  for (const folder of [vault, other]) {
    for (const name of await readdir(folder)) await rm(path.join(folder, name), { recursive: true, force: true });
  }
});
async function write(relative, content, folder = vault) {
  const file = path.join(folder, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

test("reading the open vault folder gives exactly what a search through Obsidian gives", async () => {
  const notes = [
    ["Accents/composé.md", "Zyglomètre puis ZYGLOMÈTRE."],
    ["Accents/décomposé.md".normalize("NFD"), "zyglome\u0300tre"],
    ["CRLF.md", "un\r\nzyglomètre\r\ndeux"],
    ["BOM.md", "\uFEFFzyglomètre"],
    ["Latin1.md", Buffer.from("zyglom\xE8tre caf\xE9", "latin1")],
    ["Tronqué.md", Buffer.concat([Buffer.from("zyglomètre "), Buffer.from([0xf0, 0x9f])])],
    ["Longue.md", "é".repeat(400_000) + " zyglomètre " + "x".repeat(400_000)],
    ["Mots/séparés.md", "alpha loin de bravo"],
    ["Mots/ensemble.md", "alpha bravo, Alpha Bravo"],
    ["Grec.md", "οδος ΟΔΟΣ µ"],
    ["MAJUSCULE.MD", "zyglomètre"],
    ["zyglomètre.md", "seulement dans le nom"],
    ["dist/exclue du cache.md", "zyglomètre"],
    [".cachée/note.md", "zyglomètre"],
    ["texte.txt", "zyglomètre"],
    ["Vide.md", ""],
  ];
  for (const [i, [name, content]] of notes.entries()) {
    const file = await write(name, content);
    await utimes(file, 1_700_000_000 + (i % 5) * 86_400, 1_700_000_000 + (i % 5) * 86_400);
  }
  for (const params of [
    { query: "zyglomètre" }, { query: "zyglomètre", page: 2, pageSize: 3 }, { query: "zyglomètre", responseMode: "compact" },
    { query: "zyglomètre", contextLength: 4, maxMatchesPerFile: 1 }, { query: "ZYGLOMÈTRE".normalize("NFD") },
    { query: "zyglomètre", searchInPath: "Accents" }, { query: "zyglomètre", searchInPath: "/dist/" },
    { query: "zyglomètre", modified_since: "2023-11-16", modified_until: "2023-11-18" },
    { query: "zyglomètre", caseSensitive: true }, { query: "zyglom.tre\\b", useRegex: true },
    { query: "^zyglo", useRegex: true, searchInPath: "Accents" }, { query: "alpha bravo" }, { query: "ΟΔΟΣ" }, { query: "μ" },
    { query: "caf\uFFFD" }, { query: "é" }, { query: "introuvable" }, { query: "un\r\nzyglo" },
  ]) {
    bridge = true;
    const direct = await search(params);
    bridge = false;
    const throughObsidian = await search(params);
    assert.deepEqual(direct.result, throughObsidian.result, JSON.stringify(params));
    assert.equal(direct.usedObsidian, false, JSON.stringify(params));
    assert.equal(throughObsidian.usedObsidian, true, JSON.stringify(params));
  }
});

test("a regex gives the same matches from the folder, through Obsidian, from the cache and without Obsidian", async (t) => {
  await write("CRLF.md", "---\r\ntitle: Un\r\n---\r\n\r\n# Titre\r\nmot fin\r\nmot");
  await write("LF.md", "---\ntitle: Deux\n---\n\n# Titre\nmot fin\n\nmot\n");
  await write("Une ligne.md", "mot");
  await write("Vide.md", "");
  await write("Accents.md", "été\nl’été fini\u2028mot\n\n\n");
  const cache = new VaultCacheService(api);
  t.after(() => cache.close());
  await cache.buildVaultCache();
  const context = { requestId: "open-vault", timestamp: "" };
  const dates = { sinceDate: null, untilDate: null };
  const expected = { "^mot$": 4, "^---$": 4, "^title: .+$": 2, "fin$": 2 };
  for (const query of ["^mot$", "^", "$", "^$", "^---$", "^title: .+$", "fin$", "\\bmot\\b", "\\bété\\b", "^# Titre\\r?\\nmot",
    "fin\\r\\n", "\\n\\n", "^---\\r?\\n[\\s\\S]*?^---$", "(?<![\\s\\S])mot", "mot(?![\\s\\S])", "^MOT"]) {
    const params = schema.parse({ query, useRegex: true, responseMode: "detailed", maxMatchesPerFile: 20, contextLength: 5 });
    const matches = ({ results, totalMatchesFound }) => ({ totalMatchesFound,
      notes: results.map((note) => [note.path, note.matchCount, note.modifiedTime, note.matches]).sort(([a], [b]) => a < b ? -1 : 1) });
    bridge = true;
    const direct = await search(params);
    bridge = false;
    const throughObsidian = await search(params);
    assert.deepEqual([direct.usedObsidian, throughObsidian.usedObsidian], [false, true]);
    const cached = await processObsidianGlobalSearch(params, context, undefined, cache);
    assert.equal(cached.source, "shared-cache");
    const answers = { throughObsidian: throughObsidian.result, cached, headless: await searchHeadless(params, dates) };
    for (const [mode, answer] of Object.entries(answers)) assert.deepEqual(matches(answer), matches(direct.result), `${query} ${mode}`);
    if (query in expected) assert.equal(direct.result.totalMatchesFound, expected[query], query);
  }
});

test("a search sees every change made just before it, even when size and date do not move", async () => {
  const file = await write("Note.md", "ancien mot");
  await write("Autre.md", "ancien mot");
  assert.deepEqual(paths(await search({ query: "ancien" })), ["Autre.md", "Note.md"]);
  const { atime, mtime } = await stat(file);
  await writeFile(file, "récent mo");
  await utimes(file, atime, mtime);
  assert.deepEqual(paths(await search({ query: "ancien" })), ["Autre.md"]);
  const { result, usedObsidian } = await search({ query: "récent" });
  assert.equal(result.results[0].matches[0].context, "récent mo");
  assert.equal(usedObsidian, false);
  await unlink(path.join(vault, "Autre.md"));
  await write("Nouvelle.md", "ancien mot");
  assert.deepEqual(paths(await search({ query: "ancien" })), ["Nouvelle.md"]);
});

test("a folder that is not the vault open in Obsidian is never searched", async () => {
  await write("Copie.md", "zyglomètre");
  await write("Ouverte.md", "zyglomètre", other);
  mounted = other;
  const found = await search({ query: "zyglomètre" });
  assert.deepEqual(paths(found), ["Ouverte.md"]);
  assert.equal(found.usedObsidian, true);
});

test("a vault with a linked folder is searched through Obsidian", async () => {
  await write("Note.md", "zyglomètre");
  await write("Liée.md", "zyglomètre", other);
  await symlink(other, path.join(vault, "Lien"), "junction");
  assert.equal((await search({ query: "zyglomètre" })).usedObsidian, true);
});

test("above a thousand candidates the partial answer of a search through Obsidian is kept", async () => {
  await Promise.all(Array.from({ length: 1_001 }, (_, i) => write(`${i}.md`, i ? "alpha puis bravo" : "alpha bravo")));
  for (const params of [{ query: "alpha bravo" }, { query: "alpha", caseSensitive: true }]) {
    const { result, usedObsidian } = await search(params);
    assert.equal(usedObsidian, true, JSON.stringify(params));
    assert.equal(result.coverage?.reason, "candidate_limit", JSON.stringify(params));
  }
});
