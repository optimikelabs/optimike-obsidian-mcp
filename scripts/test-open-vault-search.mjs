import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { renameSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";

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
let proofs = 0; // Folder searches in progress, and the most there were at once.
let mostProofs = 0;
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
    mostProofs = Math.max(mostProofs, ++proofs);
    res.once("close", () => proofs--);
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
const { scanOpenVaultFolder } = await import("../dist/services/vaultFolderScan.js");
const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
const { config } = await import("../dist/config/index.js");
const { z } = await import("zod/v3");
const schema = z.object(ObsidianGlobalSearchInputSchemaShape);
const api = new ObsidianRestApiService();

async function search(params, { budgetMs, signal } = {}) {
  const before = simpleSearches;
  const { message, ...result } = await processObsidianGlobalSearch(
    schema.parse({ responseMode: "detailed", ...params }), { requestId: "open-vault", timestamp: "" }, api, undefined, signal, budgetMs);
  return { result, usedObsidian: simpleSearches > before || message.includes("API search successful") };
}
const paths = ({ result }) => result.results.map((note) => note.path).sort();

beforeEach(async () => {
  mounted = config.obsidianVaultPath = vault;
  bridge = true;
  for (const folder of [vault, other]) {
    await Promise.all((await readdir(folder)).map((name) => rm(path.join(folder, name), { recursive: true, force: true })));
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
    ["Kelvin.md", "il fait 5 \u212A dehors"],
    ["Istanbul.md", "ville \u0130stanbul loin"],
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
    { query: "^zyglo", useRegex: true, searchInPath: "Accents" }, { query: "alpha bravo" }, { query: "ΟΔΟΣ" },
    { query: "caf\uFFFD" }, { query: "é" }, { query: "introuvable" }, { query: "un\r\nzyglo" }, { query: "été" },
    { query: "5 \u212A" }, { query: "\u0130stanbul loin" },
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

test("letters that share a capital are found from the folder as without Obsidian", async () => {
  await write("Clavier.md", "5 \u00B5m");
  await write("Grec.md", "5 \u03BCm");
  await write("Sigma.md", "\u039F\u0394\u039F\u03A3\u0391");
  for (const [query, expected] of [["5 \u00B5m", ["Clavier.md", "Grec.md"]], ["\u03BCm", ["Clavier.md", "Grec.md"]], ["\u039F\u0394\u039F\u03A3", ["Sigma.md"]]]) {
    const direct = await search({ query });
    assert.equal(direct.usedObsidian, false);
    assert.deepEqual(paths(direct), expected, query);
    const headless = await searchHeadless(schema.parse({ query }), { sinceDate: null, untilDate: null });
    assert.deepEqual(headless.results.map((note) => note.path).sort(), expected, query);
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

test("a vault reached through a link or a Windows short name is searched through Obsidian, with the same answer", async () => {
  await write("Note.md", "zyglomètre");
  const link = path.join(root, "lien"), parent = path.join(root, "parent");
  await symlink(vault, link, "junction");
  await symlink(root, parent, "junction");
  const places = [link, path.join(parent, "vault")];
  if (process.platform === "win32") {
    const short = execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${vault}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).trim();
    if (short.toLowerCase() !== vault.toLowerCase()) places.push(short); // Short names can be turned off for a disk.
  }
  const expected = await search({ query: "zyglomètre" });
  assert.equal(expected.usedObsidian, false);
  for (const place of places) {
    config.obsidianVaultPath = place;
    const found = await search({ query: "zyglomètre" });
    assert.equal(found.usedObsidian, true, place);
    assert.deepEqual(found.result, expected.result, place);
  }
});

test("a vault in Documents, or in the iCloud folder of Obsidian, is read from its folder", async (t) => {
  // The folders of the account on the Mac of the CI, and the same names under the folder of this test elsewhere.
  const home = process.platform === "darwin" && process.env.CI ? os.homedir() : path.join(root, "home");
  for (const place of ["Documents", "Library/Mobile Documents/iCloud~md~obsidian/Documents"]) {
    const folder = path.join(home, place, `Mes notes ${process.pid}`);
    const created = await mkdir(folder, { recursive: true });
    t.after(() => rm(created, { recursive: true, force: true }));
    await write("Accentuée.md", "zyglomètre", folder);
    mounted = config.obsidianVaultPath = folder;
    const found = await search({ query: "zyglomètre" });
    assert.equal(found.usedObsidian, false, place);
    assert.deepEqual(paths(found), ["Accentuée.md"], place);
  }
});

test("above a thousand notes the folder gives every result, and a search through Obsidian still says it is partial", async () => {
  await Promise.all(Array.from({ length: 1_203 }, async (_, i) => {
    const file = await write(`${i}.md`, i % 4 ? "alpha bravo" : "alpha puis bravo");
    await utimes(file, 1_700_000_000 + i % 300, 1_700_000_000 + i % 300);
  }));
  const byNewest = Array.from({ length: 1_203 }, (_, i) => i).sort((a, b) => b % 300 - a % 300 || (`${a}.md` < `${b}.md` ? -1 : 1));
  for (const params of [{ query: "alpha" }, { query: "alpha", caseSensitive: true }, { query: "^alpha", useRegex: true, responseMode: "compact" }]) {
    const seen = [];
    for (let page = 1; page <= 2; page++) {
      const { result, usedObsidian } = await search({ ...params, page, pageSize: 1_000 });
      assert.deepEqual([usedObsidian, result.coverage, result.totalFilesFound, result.totalMatchesFound, result.hasMore],
        [false, undefined, 1_203, 1_203, page < 2], JSON.stringify(params));
      if (params.responseMode !== "compact") assert.ok(result.results.every((note) => note.matches[0].matchText === "alpha"));
      seen.push(...result.results.map((note) => note.path));
    }
    assert.deepEqual(seen, byNewest.map((i) => `${i}.md`), JSON.stringify(params));
  }
  bridge = false;
  const { result, usedObsidian } = await search({ query: "alpha" });
  assert.equal(usedObsidian, true);
  assert.equal(result.coverage.reason, "candidate_limit");
  assert.equal(result.totalFilesFound, 1_000);
});

test("a search that reaches the time limit returns what it found as partial, and never starts again through Obsidian", async () => {
  await write("Sans fin.md", `${"a".repeat(60)}!`);
  const endless = { query: "mot|^(a+)+$", useRegex: true };
  await assert.rejects(search(endless, { budgetMs: 2_000 }), { code: "TIMEOUT" });

  await Promise.all(Array.from({ length: 600 }, async (_, i) => utimes(await write(`${i}.md`, "mot"), 1_700_000_000, 1_700_000_000)));
  // Longer than the delay to obtain the proof of the vault, which must outlive it.
  const { result, usedObsidian } = await search(endless, { budgetMs: 12_000 });
  assert.equal(usedObsidian, false);
  assert.equal(result.coverage.reason, "time_budget");
  assert.equal(result.coverage.candidatesKnown, 601);
  assert.ok(result.coverage.candidatesScanned < 601);
  assert.ok(result.totalFilesFound > 0);
  assert.equal(result.totalFilesFound, result.coverage.candidatesScanned);
});

test("endless regexes, from the folder or through Obsidian, leave the server responsive and the other searches complete", async () => {
  await write("Sans fin.md", `${"a".repeat(60)}!`);
  const endless = { query: "^(a+)+$", useRegex: true };
  for (const fromFolder of [true, false]) {
    bridge = fromFolder;
    mostProofs = proofs;
    let beats = 0;
    const heart = setInterval(() => beats++, 50);
    const cancel = new AbortController();
    const running = Array.from({ length: 2 }, () => search(endless, { budgetMs: 5_000 }));
    const cancelled = assert.rejects(search(endless, { budgetMs: 60_000, signal: cancel.signal }), { code: "SERVICE_UNAVAILABLE" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    cancel.abort();
    await cancelled;
    // The last one waits longer than it may read, and its time to read only starts then.
    const patient = search({ query: "aaa" }, { budgetMs: 4_500 });
    await Promise.all(running.map((one) => assert.rejects(one, { code: "TIMEOUT" })));
    const { result, usedObsidian } = await patient;
    clearInterval(heart);
    assert.equal(result.totalFilesFound, 1);
    if (fromFolder) assert.equal(usedObsidian, false);
    if (fromFolder) assert.equal(mostProofs, 2);
    assert.ok(beats > 20, `${beats} beats`);
  }
});

test("snippets that the page does not show are not kept, and a page too large for the memory limit is partial", async () => {
  // Each note gives about 1 MB of snippets, against a limit of 16 MB.
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const file = await write(`${i}.md`, `${"mot ".repeat(5)}${"x".repeat(100_000)}`);
    await utimes(file, 1_700_000_000 + i, 1_700_000_000 + i);
  }));
  const params = { query: "mot", contextLength: 1_000_000 };
  const small = { ...params, page: 2, pageSize: 2 };
  const direct = await search(small);
  assert.equal(direct.usedObsidian, false);
  assert.equal(direct.result.coverage, undefined);
  assert.deepEqual(direct.result.results.map(({ path, matches }) => [path, matches.length]), [["37.md", 5], ["36.md", 5]]);
  bridge = false;
  assert.deepEqual(direct.result, (await search(small)).result);
  bridge = true;
  assert.equal((await search(params)).result.coverage.reason, "memory_limit");
  await write("Une seule.md", "mot ".repeat(100_000));
  // Little text, but as many objects as matches.
  const alone = { ...params, contextLength: 1, modified_since: "2024-01-01" };
  const many = await search({ ...alone, maxMatchesPerFile: 100_000 });
  assert.equal(many.usedObsidian, false);
  assert.equal(many.result.coverage.reason, "memory_limit");
  // Contexts that would not even fit in a message between threads.
  const long = await search({ ...alone, contextLength: 1_000_000, maxMatchesPerFile: 100_000 });
  assert.equal(long.usedObsidian, false);
  assert.equal(long.result.coverage.reason, "memory_limit");
  const fewer = await search({ ...alone, maxMatchesPerFile: 20_000 });
  assert.equal(fewer.result.coverage, undefined);
  assert.equal(fewer.result.results[0].matches.length, 20_000);
});

test("the threads wait when the server receives their snippets too slowly", async () => {
  const files = await Promise.all(Array.from({ length: 40 }, async (_, i) => ({
    path: `${i}.md`, diskPath: await write(`${i}.md`, "mot ".repeat(500)),
  })));
  const counter = () => new Int32Array(new SharedArrayBuffer(4));
  const inFlight = counter();
  // About 100 KB per note.
  const maxSnippetBytes = 1_000_000;
  const worker = new Worker(new URL("../dist/services/vaultFolderScanWorker.js", import.meta.url), { workerData: {
    files, pattern: "mot", flags: "g", literal: "mot", snippets: 500, contextLength: 0, maxSnippetBytes, next: counter(), inFlight,
  } });
  const batches = [];
  worker.on("message", (batch) => batches.push(batch));
  while (inFlight[0] <= maxSnippetBytes / 4) await sleep(10);
  await sleep(200);
  assert.ok(inFlight[0] < maxSnippetBytes / 2, `${inFlight[0]} bytes`);
  worker.on("message", (batch) => {
    Atomics.sub(inFlight, 0, batch.snippetBytes);
    Atomics.notify(inFlight, 0);
  });
  Atomics.store(inFlight, 0, 0);
  Atomics.notify(inFlight, 0);
  await once(worker, "exit");
  assert.equal(batches.flatMap(({ notes }) => notes).length, 40);
});

test("a note renamed after the folder was listed is found under its new name", async () => {
  const file = await write("Avant.md", "mot");
  let renamed;
  const scan = {
    entersDirectory: () => true, pattern: "mot", flags: "g", literal: "mot", emptyIsAnswer: true,
    snippets: 1, contextLength: 5, keeps: () => true, order: () => 0, shown: 50, timeLimitMs: () => 10_000,
  };
  scan.accepts = (notePath) => {
    if (!renamed) renameSync(file, path.join(vault, "Après.md"));
    renamed = true;
    return notePath.endsWith(".md");
  };
  const { notes } = await scanOpenVaultFolder(api, vault, scan, new AbortController().signal);
  assert.deepEqual(notes.map((note) => note.path), ["Après.md"]);
});
