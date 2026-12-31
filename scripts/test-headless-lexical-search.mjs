import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, watch } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let scratch, vault, rest, restUrl;
const fixtures = new Map([
  ["Regex/Team\u00a0Note.md", "prefix\r\nMarker\r\nfirst\r\nsecond\r\nmarker\r\nsuffix"],
  ["Rank/A.md", "---\naliases: [Éclair]\n---\nNeutral text."],
  ["Rank/Body.md", "Éclair neutral context."],
  ["Rank/Unicode.md", "# E\u0301cole\nπορτοκάλι　漢字"],
  ["Rank/Heading.md", "# Éclair\nNeutral text."],
  ["Page/A.md", "tiephrase"],
  ["Page/Z.md", "tiephrase"],
  ["Path/Note.md", "scopeword"],
  ["Path/Deep/Nested.md", "nestedword"],
  ["PathSibling/Note.md", "scopeword"],
  ["Budget/Backtrack.md", "preface\n" + "a".repeat(128) + "!\nafter"],
  ["Search.md", "sourceword own vault marker"],
  [".hidden/Hidden.md", "sourceword hidden marker"],
  ["Excluded/Hidden.md", "sourceword excluded marker"],
]);

before(async () => {
  scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "headless-search-")));
  vault = path.join(scratch, "vault");
  for (const [file, text] of fixtures) {
    await mkdir(path.dirname(path.join(vault, file)), { recursive: true });
    await writeFile(path.join(vault, file), text, "utf8");
    const day = file === "Rank/Body.md" ? "2025-02-01" : "2025-01-01";
    await utimes(path.join(vault, file), new Date(day), new Date(day));
  }
  await writeFile(path.join(scratch, "Outside.md"), "sourceword outside marker", "utf8");
  await symlink(scratch, path.join(vault, "Alias"), process.platform === "win32" ? "junction" : "dir");
  rest = createServer((request, response) => {
    const reply = (data) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(data));
    };
    if (request.url === "/") {
      return reply({ service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "3.5.1" } });
    }
    if (request.url?.startsWith("/search/simple/")) {
      return reply([{ filename: "Desktop.md", matches: [{ context: "sourceword" }] }]);
    }
    if (request.url === "/vault/") {
      return reply({ files: ["Desktop.md"] });
    }
    if (request.url === "/vault/Desktop.md") {
      const content = "sourceword\nMarker\nend";
      return reply({ content, frontmatter: {}, path: "Desktop.md",
        stat: { ctime: 1735689600000, mtime: 1735689600000, size: Buffer.byteLength(content) }, tags: [] });
    }
    if (request.url === "/search-worker-exited") {
      rest.emit("search-worker-exited");
      return reply({});
    }
    response.writeHead(404).end();
  });
  rest.listen(0, "127.0.0.1");
  await once(rest, "listening");
  restUrl = `http://127.0.0.1:${rest.address().port}`;
});

after(async () => {
  if (rest) await new Promise(resolve => rest.close(resolve));
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function withClient(run, { mode = "headless-readonly", enabled = true, cacheEnabled, apiAvailable = true, preload, env = {}, vaultPath = vault } = {}) {
  const client = new Client({ name: "headless-search-fixture", version: "1" });
  const usingRest = apiAvailable && (mode === "live" || mode === "hybrid");
  const { OBSIDIAN_HEADLESS_SEARCH: _search, OBSIDIAN_HEADLESS_DIRECT_READS: _reader, ...environment } = process.env;
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [...[preload ?? []].flat().flatMap(file => ["--import", pathToFileURL(file).href]), "dist/index.js"],
      env: {
        ...environment,
        ...env,
        OBSIDIAN_RUNTIME_MODE: mode,
        OBSIDIAN_VAULT: vaultPath,
        OBSIDIAN_API_KEY: usingRest ? "fixture" : "",
        OBSIDIAN_BASE_URL: usingRest ? restUrl : "http://127.0.0.1:1",
        OBSIDIAN_ENABLE_CACHE: String(cacheEnabled ?? usingRest),
        OBSIDIAN_CACHE_SOURCE: "filesystem",
        OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(scratch, "cache.sqlite"),
        OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Excluded/",
        OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(scratch, "missing-receipt.json"),
        SEMANTIC_SEARCH_PREWARM: "false",
        MCP_TRANSPORT_TYPE: "stdio",
        MCP_PROTOCOL_MODE: "legacy",
        MCP_WRITE_MODE: "readonly",
        MCP_TOOL_PROFILE: env.MCP_TOOL_PROFILE ?? "full",
        MCP_LOG_LEVEL: "error",
        ...(enabled && { OBSIDIAN_HEADLESS_SEARCH: "true" }),
      },
    }));
    return await run(client);
  } finally {
    await client.close();
  }
}

async function search(client, args, signal) {
  const result = await client.callTool({ name: "obsidian_global_search", arguments: args }, undefined, { timeout: 20_000, signal });
  return { failed: Boolean(result.isError), payload: JSON.parse(result.content[0].text) };
}

async function good(client, args) {
  const { failed, payload } = await search(client, args);
  assert.equal(failed, false, JSON.stringify(payload));
  return payload;
}

async function refused(client, args, code, reasonCode) {
  const { failed, payload } = await search(client, args);
  assert.equal(failed, true, "Expected a refusal, found " + payload.totalFilesFound + " files");
  assert.equal(payload.error.code, code, JSON.stringify(payload.error));
  assert.equal(payload.error.details.reasonCode, reasonCode);
  assert.match(payload.error.message, /local filesystem search/i);
  assert.equal(payload.results, undefined);
}

test("opt-in is inert by default in five modes and ignored outside headless-readonly", async () => {
  const modes = ["live", "hybrid", "headless-readonly", "headless-guarded", "headless-filesystem"];
  const observe = (mode, enabled) => withClient(async client => {
    const searchTool = (await client.listTools()).tools.find(tool => tool.name === "obsidian_global_search");
    if (mode.startsWith("headless")) {
      assert.equal(searchTool, undefined, mode);
      return;
    }
    assert.ok(searchTool);
    if (mode === "live") assert.equal(searchTool.inputSchema.properties.mode, undefined, mode);
    else assert.deepEqual(searchTool.inputSchema.properties.mode.enum, ["exact", "ranked"]);
    const response = await search(client, { query: "sourceword" });
    assert.equal(response.payload.headlessRead, undefined, mode);
    assert.equal(response.failed, false, JSON.stringify(response));
    assert.deepEqual(response.payload.results.map(hit => hit.path), ["Desktop.md"]);
    return { searchTool, response };
  }, { mode, enabled });
  for (const mode of modes) {
    const baseline = await observe(mode, false);
    if (mode !== "headless-readonly") assert.deepEqual(await observe(mode, true), baseline);
  }
  if (process.env.HEADLESS_SEARCH_BASELINE_ONLY !== "true") {
    await withClient(async client => {
      const searchTool = (await client.listTools()).tools.find(tool => tool.name === "obsidian_global_search");
      assert.deepEqual(searchTool.inputSchema.properties.mode.enum, ["exact", "ranked"]);
      assert.equal(searchTool.annotations.readOnlyHint, true);
      const status = await client.callTool({ name: "obsidian_runtime_status", arguments: {} });
      assert.equal(Boolean(status.isError), false);
      const diagnostics = JSON.parse(status.content[0].text);
      assert.deepEqual(diagnostics.headlessSearch, { source: "filesystem-direct", available: true });
      const readCapability = diagnostics.capabilityManifest.capabilities.find(({ id }) => id === "vault-read");
      assert.equal(readCapability.available, true);
      assert.deepEqual(readCapability.preferredTools, ["obsidian_global_search"]);
    });
    await withClient(async client => {
      const status = await client.callTool({ name: "obsidian_runtime_status", arguments: {} });
      const { headlessSearch, semanticCache } = JSON.parse(status.content[0].text);
      assert.equal(semanticCache.enabled, false);
      assert.equal(headlessSearch.semanticIndex.configured, true);
      assert.equal(status.content[0].text.includes("private-index-pointer"), false);
    }, { env: { OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
      SMART_ENV_GENERATION_POINTER: path.resolve("private-index-pointer") } });
  }
});

test("headless cache refuses ranked search without claiming hybrid results", async t => {
  for (const mode of ["headless-filesystem", "headless-guarded", "headless-readonly"]) {
    await t.test(mode, () => withClient(async client => {
      const exact = await good(client, { query: "sourceword" });
      assert.ok(exact.results.some(hit => hit.path.replace(/^\//u, "") === "Search.md"));
      await refused(client, { query: "sourceword", mode: "ranked" },
        "SERVICE_UNAVAILABLE", "headless_search_ranked_unavailable");
    }, { mode, enabled: mode !== "headless-readonly", cacheEnabled: true,
      env: { OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true" } }));
  }
});

test("cache search preserves requested semantics through MCP dispatch", async t => {
  const options = { mode: "headless-readonly", enabled: false, cacheEnabled: true,
    env: { OBSIDIAN_HEADLESS_HYBRID_SEARCH: "false" } };
  const ranked = { query: "tiephrase", mode: "ranked", searchInPath: "Page", page: 2, pageSize: 1 };
  for (const mode of ["headless-readonly", "hybrid"]) {
    await t.test("ranked without hybrid fusion in " + mode, () =>
      withClient(client => refused(client, ranked, "SERVICE_UNAVAILABLE", "headless_search_ranked_unavailable"),
        { ...options, mode, apiAvailable: false }));
  }
  await withClient(async client => {
    await t.test("freshRead after replacement", async () => {
      const file = path.join(vault, "Search.md");
      assert.ok((await good(client, { query: "sourceword" })).totalFilesFound > 0);
      try {
        await writeFile(file, "replacementword");
        await refused(client, { query: "replacementword", freshRead: true },
          "SERVICE_UNAVAILABLE", "headless_search_fresh_read_unavailable");
      } finally {
        await writeFile(file, fixtures.get("Search.md"));
      }
    });
    await t.test("line anchors", async () => {
      const result = await good(client, { query: "^Marker$", useRegex: true, searchInPath: "Regex" });
      assert.equal(result.totalFilesFound, 1);
      assert.equal(result.totalMatchesFound, 2);
    });
    await t.test("invalid date", () => refused(client, { query: "sourceword", modified_since: "not a date" },
      "VALIDATION_ERROR", "headless_search_invalid_input"));
  }, options);
});

test("live REST search preserves regex anchors and unparseable dates", t => withClient(async client => {
  await t.test("anchors match note boundaries", async () => {
    const result = await good(client, { query: "^Marker$", useRegex: true });
    assert.equal(result.success, true);
    assert.match(result.message, /API search successful, returned 1 potential files/);
    assert.equal(result.totalMatchesFound, 0);
    assert.deepEqual(result.results, []);
  });
  await t.test("an unparseable date leaves results unfiltered", async () => {
    const result = await good(client, { query: "sourceword", modified_since: "invalid-date-abcd" });
    assert.equal(result.success, true);
    assert.equal(result.totalMatchesFound, 1);
    assert.deepEqual(result.results.map(hit => hit.path), ["Desktop.md"]);
  });
}, { mode: "live", enabled: false }));

test("regex anchors match each line and explicit patterns can span lines", () => withClient(async client => {
  const options = { searchInPath: "Regex", useRegex: true, responseMode: "detailed", maxMatchesPerFile: 1 };
  const perLine = await good(client, { ...options, query: "^Marker$" });
  assert.equal(perLine.totalMatchesFound, 2);
  assert.equal(perLine.results[0].returnedMatchCount, 1);
  assert.equal(perLine.results[0].matches[0].matchText, "Marker");
  assert.equal(perLine.results[0].diskPath, "Regex/Team\u00a0Note.md");
  assert.equal(perLine.results[0].path, "Regex/Team Note.md");
  const crossLine = await good(client, { ...options, query: "^first\\r?\\nsecond$" });
  assert.equal(crossLine.results[0].matches[0].matchText, "first\r\nsecond");
  assert.equal((await good(client, { ...options, query: "^" })).totalMatchesFound, 11);
}));

test("exact search respects case for regex and literal input", () => withClient(async client => {
  for (const useRegex of [false, true]) {
    const query = useRegex ? "^Marker$" : "Marker";
    const args = { query, useRegex, searchInPath: "Regex" };
    assert.equal((await good(client, args)).totalMatchesFound, 2);
    assert.equal((await good(client, { ...args, caseSensitive: true })).totalMatchesFound, 1);
  }
}));

test("BM25F ranks aliases and headings, folds accents, and applies date filters", () => withClient(async client => {
  const args = { query: "ECLAIR", mode: "ranked", searchInPath: "Rank" };
  const ranked = await good(client, args);
  assert.deepEqual(ranked.results.map(hit => hit.path), ["Rank/A.md", "Rank/Heading.md", "Rank/Body.md"]);
  assert.ok(ranked.results[0].score > ranked.results[1].score && ranked.results[1].score > ranked.results[2].score);
  assert.equal(ranked.mode, "ranked");
  for (const query of ["ECOLE", "πορτοκάλι", "漢字"]) {
    assert.deepEqual((await good(client, { ...args, query })).results.map(hit => hit.path), ["Rank/Unicode.md"]);
  }
  assert.deepEqual((await good(client, { ...args, modified_since: "2025-01-15" })).results.map(hit => hit.path), ["Rank/Body.md"]);
  assert.deepEqual((await good(client, { ...args, modified_until: "2025-01-15" })).results.map(hit => hit.path),
    ["Rank/A.md", "Rank/Heading.md"]);
  await refused(client, { ...args, modified_since: "not a date" }, "VALIDATION_ERROR", "headless_search_invalid_input");
  await refused(client, { ...args, caseSensitive: true }, "VALIDATION_ERROR", "headless_search_invalid_input");
}));

test("ties use stable paths across pages for exact and ranked results", () => withClient(async client => {
  for (const mode of ["exact", "ranked"]) {
    const args = { query: "tiephrase", mode, searchInPath: "Page", pageSize: 1, responseMode: "detailed" };
    const first = await good(client, args);
    assert.equal(first.hasMore, true);
    assert.equal(first.results[0].path, "Page/A.md");
    assert.deepEqual(first.alsoFoundInFiles, ["Page/Z.md"]);
    assert.equal(first.totalMatchesFound, 2);
    const second = await good(client, { ...args, page: first.nextPage });
    assert.equal(second.results[0].path, "Page/Z.md");
    assert.equal(second.hasMore, false);
    assert.equal(second.totalMatchesFound, first.totalMatchesFound);
    assert.equal((await good(client, { ...args, page: 3 })).results.length, 0);
  }
}));

test("directory scope cannot leak siblings, hidden notes, exclusions or links", () => withClient(async client => {
  assert.deepEqual((await good(client, { query: "scopeword", searchInPath: "Path" })).results.map(hit => hit.path), ["Path/Note.md"]);
  const visible = await good(client, { query: "sourceword", responseMode: "detailed" });
  assert.deepEqual(visible.results.map(hit => hit.path), ["Search.md"]);
  const nested = await good(client, { query: "nestedword", mode: "ranked" });
  assert.deepEqual(nested.results.map(hit => hit.path), ["Path/Deep/Nested.md"]);
  for (const searchInPath of [".hidden", "Excluded"]) {
    await refused(client, { query: "sourceword", searchInPath }, "NOT_FOUND", "headless_search_scope_unavailable");
  }
  await refused(client, { query: "sourceword", searchInPath: ".." }, "VALIDATION_ERROR", "headless_search_invalid_input");
  for (const [file, content] of fixtures) assert.equal(await readFile(path.join(vault, file), "utf8"), content);
}));

test("unknown operators and unsupported query syntax are refused", () => withClient(async client => {
  for (const query of ["invented:sourceword", "tag:#topic", "sourceword OR own", '"sourceword"', "/sourceword/", "[prop:sourceword]"]) {
    await refused(client, { query }, "VALIDATION_ERROR", "headless_search_unsupported_query");
  }
  await refused(client, { query: "[" , useRegex: true }, "VALIDATION_ERROR", "headless_search_invalid_regex");
  await refused(client, { query: "x".repeat(1025), useRegex: true }, "VALIDATION_ERROR", "headless_search_budget");
  await refused(client, { query: "sourceword", pageSize: 501 }, "VALIDATION_ERROR", "headless_search_budget");
  const terms = Array.from({ length: 65 }, (_, i) => "term" + i).join(" ");
  await refused(client, { query: terms, mode: "ranked" }, "VALIDATION_ERROR", "headless_search_budget");
  for (const query of ["le la les", "a b c"]) {
    await refused(client, { query, mode: "ranked" }, "VALIDATION_ERROR", "headless_search_no_indexable_terms");
  }
}));

test("ranked search reads sentence punctuation as spaces and still refuses every operator form", () => withClient(async client => {
  const plain = { query: "éclair context", mode: "ranked", searchInPath: "Rank", responseMode: "detailed" };
  const expected = (await good(client, plain)).results;
  assert.deepEqual(expected.map(hit => hit.path), ["Rank/Body.md", "Rank/A.md", "Rank/Heading.md"]);
  for (const query of ["Éclair, context?", "«\u00a0Éclair\u00a0» ; “context”… ‘éclair’ !\u202f.", "Context éclair.",
    "E\u0301clair, context ?"]) {
    assert.deepEqual((await good(client, { ...plain, query })).results, expected, query);
  }
  for (const query of ["?", "« … » , ; . ! ?", "“ ” ‘ ’", "Le, la ? Les !"]) {
    await refused(client, { ...plain, query }, "VALIDATION_ERROR", "headless_search_no_indexable_terms");
  }
  // Exact mode keeps searching the literal text, punctuation included.
  assert.equal((await good(client, { query: "Éclair neutral context.", searchInPath: "Rank" })).totalFilesFound, 1);
  assert.equal((await good(client, { query: "Éclair, neutral", searchInPath: "Rank" })).totalFilesFound, 0);
  const operators = ["tag:éclair", "« tag:éclair »", "éclair (neutral)", "[neutral]", "\"éclair\"", "éclair/neutral",
    "éclair\\neutral", "-éclair", "neutral, -éclair", "éclair OR neutral", "éclair AND neutral", "NOT éclair",
    "éclair, OR neutral ?", "/éclair/"];
  for (const query of operators) {
    for (const mode of ["exact", "ranked"]) {
      await refused(client, { query, mode, searchInPath: "Rank" }, "VALIDATION_ERROR", "headless_search_unsupported_query");
    }
  }
  // In ranked mode an operator next to sentence punctuation is still an operator; other symbols, which a
  // reader could take for a tag, a wildcard or a link, stay refused.
  for (const query of ["“-éclair”", "éclair,-neutral", "éclair OR?", "«NOT» éclair", "#éclair", "éclair*",
    "éclair & neutral", "éclair | neutral", "¿éclair?", "éclair @neutral",
    // An apostrophe at the edge of a word is a quotation mark, not part of the operator.
    "‘NOT’ éclair", "éclair ‘OR’ neutral", "éclair ‘AND’ neutral", "‘NOT’", "éclair OR’", "’-éclair",
    "éclair,’-neutral", "'NOT' éclair", "éclair 'OR' neutral", "'-éclair"]) {
    await refused(client, { ...plain, query }, "VALIDATION_ERROR", "headless_search_unsupported_query");
  }
  // An apostrophe inside a word stays part of it.
  for (const query of ["l’éclair context", "L’OR éclair", "d'éclair context"]) {
    await good(client, { ...plain, query });
  }
}));

// BM25F as it was written before the postings: one scan of every index per query term.
function referenceRank(documents, indexes, query) {
  const weights = [1, 3, 3, 2];
  const lengthNormalization = [0.75, 0.3, 0.3, 0.5];
  const count = documents.length;
  if (!count) return [];
  const averages = weights.map((_, field) => indexes.reduce((total, index) => total + index[field].length, 0) / count || 1);
  const scores = new Float64Array(count);
  const matchCounts = new Uint32Array(count);
  const frequencies = new Float64Array(count);
  for (const term of query) {
    const touched = [];
    for (const [id, index] of indexes.entries()) {
      for (const [field, { length, frequencies: terms }] of index.entries()) {
        const raw = terms.get(term);
        if (raw === undefined) continue;
        if (!frequencies[id]) touched.push(id);
        const b = lengthNormalization[field];
        matchCounts[id] += raw;
        frequencies[id] += raw * weights[field] / (1 - b + b * length / averages[field]);
      }
    }
    const idf = Math.log1p((count - touched.length + 0.5) / (touched.length + 0.5));
    for (const id of touched) {
      scores[id] += idf * 2.2 * frequencies[id] / (1.2 + frequencies[id]);
      frequencies[id] = 0;
    }
  }
  const hits = [];
  for (const [id, document] of documents.entries()) {
    if (matchCounts[id]) hits.push({ document, matchCount: matchCounts[id], score: scores[id] });
  }
  return hits.sort((a, b) => b.score - a.score || (a.document.path < b.document.path ? -1 : a.document.path > b.document.path ? 1 : 0));
}

test("ranked postings score bit for bit like the per-term scan, ties and sentence punctuation included", async () => {
  const { indexLexicalNote, queryTerms, rankLexical } = await import("../dist/services/rankedVaultSearch.js");
  let seed = 306;
  const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  const words = ["Éclair", "éclair", "ECLAIR", "École", "ecole", "context", "Context", "neutral", "cœur", "Cafés",
    "bateaux", "ships", "phrase", "common", "漢字", "πορτοκάλι", "l’éclair", "d'école", "x"];
  const sentence = () => Array.from({ length: 2 + Math.floor(random() * 12) }, () => words[Math.floor(random() * words.length)]).join(" ");
  const documents = [];
  for (let i = 0; i < 300; i++) {
    const body = Array.from({ length: 1 + Math.floor(random() * 5) }, sentence).join(".\n") + ` mot${i % 97}`;
    const content = random() < 0.3
      ? `---\naliases: [${sentence()}]\n---\n# ${sentence()}\n${body}\n## ${sentence()}\n${body}`
      : `# ${sentence()}\n${body}`;
    documents.push({ path: `Rank/${String(i).padStart(3, "0")}.md`, content });
    // Identical notes under other names: equal scores, ordered by path.
    if (i % 25 === 0) documents.push({ path: `Rank/${String(i).padStart(3, "0")}-copy.md`, content });
  }
  const indexes = documents.map(doc => indexLexicalNote(doc.content, doc.path));
  const queries = ["éclair context", "Éclair, context?", "« Éclair » ; “context”… ‘éclair’ ! .",
    "Éclair, context ?", "ECOLE coeur bateaux", "l’éclair d'école", "common phrase phrase", "漢字 πορτοκάλι", "absent"];
  for (const query of queries) {
    const terms = queryTerms(query);
    const expected = referenceRank(documents, indexes, terms).map(hit => [hit.document.path, hit.matchCount, hit.score]);
    const ranked = () => rankLexical(documents, indexes, terms).map(hit => [hit.document.path, hit.matchCount, hit.score]);
    // deepEqual compares numbers with Object.is: every score is the same double.
    assert.deepEqual(ranked(), expected, query);
    assert.deepEqual(ranked(), expected, query + " (cached postings)");
  }
  // Sentence punctuation (#417) yields the same terms as the bare words.
  assert.deepEqual(queryTerms("Éclair, context?"), queryTerms("éclair context"));
  assert.deepEqual(queryTerms("« Common, phrase ? »"), queryTerms("common phrase"));
  // ASCII words fold without Unicode normalization to the same terms.
  assert.deepEqual(queryTerms("ECOLE Ships CONTEXT"), queryTerms("école ships context"));
  const ties = rankLexical(documents, indexes, queryTerms("éclair"));
  assert.ok(ties.some((hit, i) => i && hit.score === ties[i - 1].score), "the corpus has equal scores");

  // More distinct terms than the bounded postings cache: evicted terms are scanned again, identically.
  const many = [...new Set(indexes.flatMap(index => index.flatMap(field => [...field.frequencies.keys()])))].slice(0, 90);
  for (const round of [0, 1]) {
    for (const term of many) {
      const one = new Set([term]);
      assert.deepEqual(rankLexical(documents, indexes, one).map(hit => [hit.document.path, hit.matchCount, hit.score]),
        referenceRank(documents, indexes, one).map(hit => [hit.document.path, hit.matchCount, hit.score]), `${term} (round ${round})`);
    }
  }
  assert.ok(many.length > 64, "the sequence exceeds the cached terms");

  // Postings belong to one array: another array, even with one index replaced, is ranked from its own indexes.
  const replaced = indexes.slice();
  replaced[0] = indexLexicalNote("éclair éclair éclair", documents[0].path);
  const terms = queryTerms("éclair");
  assert.deepEqual(rankLexical(documents, replaced, terms).map(hit => [hit.document.path, hit.score]),
    referenceRank(documents, replaced, terms).map(hit => [hit.document.path, hit.score]));
});

test("filesystem source is reported on both hits and empty results", () => withClient(async client => {
  for (const query of ["sourceword", "nohitkeyword"]) {
    const response = await good(client, { query, freshRead: true });
    assert.equal(response.headlessRead.source, "filesystem-direct");
    assert.equal(response.headlessRead.freshness, "local-disk");
    assert.equal(response.headlessRead.upstreamSync, "unknown");
    assert.ok(Number.isFinite(response.scanStartedAt));
  }
}));

test("catastrophic multiline expression times out and releases the server", () => withClient(async client => {
  await refused(client, { query: "^(a+)+$", useRegex: true, searchInPath: "Budget" }, "TIMEOUT", "headless_search_regex_timeout");
  assert.equal((await good(client, { query: "^after$", useRegex: true, searchInPath: "Budget" })).totalMatchesFound, 1);
}));

async function withScope(name, run) {
  const directory = path.join(vault, name);
  await mkdir(directory);
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("literal and regex search serve a scope containing NUL in Markdown", () => withScope("EmbeddedNul", async directory => {
  await writeFile(path.join(directory, "WithNul.md"), "\0Préface\r\nneedle\r\n\0");
  await writeFile(path.join(directory, "Plain.md"), "needle");
  await withClient(async client => {
    for (const [query, useRegex] of [["needle", false], ["^needle$", true]]) {
      const { results } = await good(client, { query, useRegex, searchInPath: "EmbeddedNul" });
      assert.deepEqual(results.map(hit => hit.path).sort(), ["EmbeddedNul/Plain.md", "EmbeddedNul/WithNul.md"]);
    }
  });
}));

test("scope size is refused before a Markdown file is read", () => withScope("TooLarge", async directory => {
  for (let i = 0; i < 9; i++) {
    const file = path.join(directory, i + ".md");
    await writeFile(file, "");
    await truncate(file, 16 * 1024 * 1024);
  }
  await withClient(client => refused(client, { query: "needle", searchInPath: "TooLarge" },
    "VALIDATION_ERROR", "headless_search_budget"));
}));

test("too many empty Markdown notes exceed the entry budget", () => withScope("TooMany", async directory => {
  for (let offset = 0; offset < 12_001; offset += 64) {
    await Promise.all(Array.from({ length: Math.min(64, 12_001 - offset) }, (_, index) =>
      writeFile(path.join(directory, (offset + index) + ".md"), "")));
  }
  const limitsHook = path.resolve("scripts/test-support/lexical-worker-limits.mjs");
  await withClient(client => refused(client, { query: "needle", searchInPath: "TooMany" },
    "VALIDATION_ERROR", "headless_search_budget"), {
    preload: limitsHook,
    env: { LEXICAL_MAX_ENTRIES_TEST: "12000" },
  });
}));

test("detailed responses refuse excessive combined snippet text", () => withScope("Snippets", async directory => {
  for (let i = 0; i < 16; i++) {
    await writeFile(path.join(directory, i + ".md"), "needle ".repeat(600));
  }
  await withClient(async client => {
    const args = { query: "needle", searchInPath: "Snippets", maxMatchesPerFile: 20, contextLength: 1000 };
    assert.equal((await good(client, args)).totalFilesFound, 16);
    await refused(client, { ...args, responseMode: "detailed" }, "VALIDATION_ERROR", "headless_search_budget");
  });
}));

test("ambiguous note names and unreadable notes identify the failure without a path", async () => {
  await withScope("Ambiguous", async directory => {
    await writeFile(path.join(directory, "Team Note.md"), "needle");
    await writeFile(path.join(directory, "Team\u00a0Note.md"), "needle");
    await withClient(client => refused(client, { query: "needle", searchInPath: "Ambiguous" },
      "CONFLICT", "headless_search_scope_ambiguous"));
  });
  await withScope("Unreadable", async directory => {
    const file = path.join(directory, "invalid.md");
    await writeFile(file, Buffer.from([255, 254]));
    await withClient(async client => {
      const args = { query: "needle", searchInPath: "Unreadable" };
      await refused(client, args, "SERVICE_UNAVAILABLE", "headless_search_scope_unreadable_note");
      await writeFile(file, "needle");
      const copy = path.join(directory, "hardlink.md");
      await link(file, copy);
      await refused(client, args, "SERVICE_UNAVAILABLE", "headless_search_scope_unreadable_note");
    });
  });
});

async function preloadScript(name, code) {
  const file = path.join(scratch, name + ".mjs");
  await writeFile(file, code);
  return file;
}

const stableClock = `
  const now = Date.now;
  Date.now = () => now() + 10_000;
`;

const directStatsEnv = {
  OBSIDIAN_HEADLESS_DIRECT_READS: "true",
  OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE: "false",
};

async function directStats(client, filePath) {
  const result = await client.callTool({
    name: "obsidian_read_note",
    arguments: { filePath, format: "markdown", includeStat: true },
  });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(Boolean(result.isError), false, JSON.stringify(payload));
  return payload.stats;
}

function timestampPreload(file, overrides) {
  return preloadScript("timestamps", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { isMainThread } from "node:worker_threads";
    if (!isMainThread) { ${stableClock} }
    const target = ${JSON.stringify(file)};
    const apply = (entry, options, stats) => {
      if (entry === target && options?.bigint) { ${overrides} }
      return stats;
    };
    const open = fs.promises.open;
    fs.promises.open = async (entry, ...args) => {
      const handle = await open(entry, ...args);
      if (entry === target) {
        const stat = handle.stat.bind(handle);
        handle.stat = async options => apply(entry, options, await stat(options));
      }
      return handle;
    };
    const lstat = fs.promises.lstat;
    fs.promises.lstat = async (entry, options) => apply(entry, options, await lstat(entry, options));
    const lstatSync = fs.lstatSync;
    fs.lstatSync = (entry, options) => apply(entry, options, lstatSync(entry, options));
    syncBuiltinESMExports();
  `);
}

test("search reports the same filesystem creation time as a direct note read", async t => {
  const { formatVaultTimestamp } = await import("../dist/utils/obsidian/timestampFormat.js");
  const file = path.join(vault, "Path", "Note.md");
  // This ctime is close enough to a half-millisecond that casting the epoch
  // nanoseconds to Number before dividing changes the displayed second.
  const ctime = 1_577_966_400_999_499_878n;
  const birthtime = Date.UTC(2020, 0, 2, 12);
  const copiedBirthtime = Date.UTC(2025, 5, 1, 8);
  assert.ok(copiedBirthtime > (await lstat(file)).mtimeMs, "fixture models a copy with preserved mtime");
  const cases = [
    { name: "reported birthtime", birthtime, expected: birthtime },
    { name: "birthtime newer than mtime, as after a copy", birthtime: copiedBirthtime, expected: copiedBirthtime },
    {
      name: process.platform === "win32" ? "Windows epoch birthtime" : "missing birthtime",
      birthtime: 0,
      expected: process.platform === "win32" ? 0 : Math.round(Number(ctime / 1_000_000_000n) * 1_000 + Number(ctime % 1_000_000_000n) / 1_000_000),
    },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const preload = await timestampPreload(file, `
        stats.birthtimeNs = ${BigInt(fixture.birthtime) * 1_000_000n}n;
        stats.ctimeNs = ${ctime}n;
      `);
      await withClient(async client => {
        const stats = await directStats(client, "Path/Note.md");
        assert.equal(stats.createdTime, formatVaultTimestamp(fixture.expected), "fixture creation time");
        const args = { query: "scopeword", searchInPath: "Path", responseMode: "detailed" };
        const cold = await good(client, args);
        const warm = await good(client, args);
        assert.equal(cold.headlessRead.freshness, "local-disk");
        assert.equal(warm.headlessRead.freshness, "cached");
        for (const result of [cold, warm]) {
          assert.deepEqual(result.results.map(hit => hit.path), ["Path/Note.md"]);
          assert.equal(result.results[0].createdTime, stats.createdTime, "search creation time");
          assert.equal(result.results[0].modifiedTime, stats.modifiedTime, "search modification time");
        }
      }, { preload, env: directStatsEnv });
    });
  }
});

test("out-of-range filesystem timestamps leave the other search results intact", async t => {
  for (const field of ["birthtimeNs", "mtimeNs"]) {
    await t.test(field, () => withScope("InvalidDates", async directory => {
      const file = path.join(directory, "Invalid.md");
      await writeFile(file, "timestampword");
      await writeFile(path.join(directory, "Healthy.md"), "timestampword");
      const preload = await timestampPreload(file, `stats.${field} = 9_000_000_000_000_000_000_000n;`);
      await withClient(async client => {
        const stats = await directStats(client, "InvalidDates/Invalid.md");
        assert.equal(stats.createdTime, "N/A");
        assert.equal(stats.modifiedTime, "N/A");
        const result = await good(client, { query: "timestampword", searchInPath: "InvalidDates" });
        assert.equal(result.totalFilesFound, 2);
        const invalid = result.results.find(hit => hit.path === "InvalidDates/Invalid.md");
        const healthy = result.results.find(hit => hit.path === "InvalidDates/Healthy.md");
        assert.equal(invalid.createdTime, stats.createdTime);
        assert.equal(invalid.modifiedTime, stats.modifiedTime);
        const healthyStats = await directStats(client, "InvalidDates/Healthy.md");
        assert.notEqual(healthyStats.createdTime, "N/A");
        assert.notEqual(healthyStats.modifiedTime, "N/A");
        assert.equal(healthy.createdTime, healthyStats.createdTime);
        assert.equal(healthy.modifiedTime, healthyStats.modifiedTime);
      }, { preload, env: directStatsEnv });
    }));
  }
});

test("cached search refreshes when only the filesystem birthtime changes", () =>
  withScope("BirthtimeChange", async directory => {
    const file = path.join(directory, "Note.md");
    const flag = path.join(scratch, "birthtime.txt");
    await writeFile(file, "timestampword");
    await writeFile(flag, String(BigInt(Date.UTC(2020, 0, 2, 12)) * 1_000_000n));
    const preload = await timestampPreload(file,
      `stats.birthtimeNs = BigInt(fs.readFileSync(${JSON.stringify(flag)}, "utf8"));`);
    await withClient(async client => {
      const args = { query: "timestampword", searchInPath: "BirthtimeChange" };
      const cold = await good(client, args);
      const warm = await good(client, args);
      assert.equal(cold.headlessRead.freshness, "local-disk");
      assert.equal(warm.headlessRead.freshness, "cached");
      assert.equal(warm.results[0].createdTime, cold.results[0].createdTime);

      await writeFile(flag, String(BigInt(Date.UTC(2022, 4, 5, 12)) * 1_000_000n));
      const stats = await directStats(client, "BirthtimeChange/Note.md");
      assert.notEqual(stats.createdTime, warm.results[0].createdTime);
      const changed = await good(client, args);
      assert.equal(changed.results[0].createdTime, stats.createdTime);
      assert.equal(changed.headlessRead.freshness, "local-disk");
    }, { preload, env: directStatsEnv });
  }));

test("warm ranked and exact search observe edits, replacements and new names", () => withScope("Changes", async directory => {
  const file = path.join(directory, "Version.md");
  const fixedTime = new Date("2025-01-01");
  const update = async (target, content) => {
    await writeFile(target, content);
    await utimes(target, fixedTime, fixedTime);
  };
  await update(file, "before");
  const preload = await preloadScript("stable-clock", `
    import { isMainThread } from "node:worker_threads";
    if (!isMainThread) { ${stableClock} }
  `);
  await withClient(async client => {
    const args = { query: "before", searchInPath: "Changes" };
    assert.equal((await good(client, { ...args, mode: "ranked" })).totalFilesFound, 1);
    await update(file, "middle");
    assert.equal((await good(client, { ...args, mode: "ranked" })).totalFilesFound, 0);
    assert.equal((await good(client, { ...args, query: "middle" })).totalFilesFound, 1);
    const replacement = path.join(directory, "Replacement.md");
    await update(replacement, "latest");
    await rename(replacement, file);
    assert.equal((await good(client, { ...args, query: "latest", mode: "ranked" })).totalFilesFound, 1);
    await rename(file, path.join(directory, "Renamed.md"));
    assert.deepEqual((await good(client, { ...args, query: "latest", mode: "ranked" })).results.map(hit => hit.path),
      ["Changes/Renamed.md"]);
    assert.equal((await good(client, { ...args, query: "middle" })).totalFilesFound, 0);
  }, { preload });
}));

test("a change after reading is answered from a new scan instead of returning stale text", () =>
  withScope("DuringSearch", async directory => {
    const file = path.join(directory, "Changing.md");
    const preload = path.join(scratch, "change-during-search.mjs");
    await writeFile(file, "earlier");
    await writeFile(preload, [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { isMainThread } from "node:worker_threads";',
      'if (!isMainThread) {',
      stableClock,
      '  const original = fs.lstatSync;',
      '  let observations = 0;',
      '  fs.lstatSync = (entry, options) => {',
      '    if (entry === process.env.SEARCH_CHANGE_FIXTURE && ++observations === 2) {',
      '      fs.writeFileSync(entry, "updated text");',
      '    }',
      '    return original(entry, options);',
      '  };',
      '  syncBuiltinESMExports();',
      '}',
    ].join("\n"));
    await withClient(async client => {
      const args = { query: "earlier", searchInPath: "DuringSearch" };
      assert.equal((await good(client, args)).totalFilesFound, 0);
      assert.equal((await good(client, { ...args, query: "updated" })).totalFilesFound, 1);
    }, { preload, env: { SEARCH_CHANGE_FIXTURE: file } });
  }));

test("a vault root date that moves during a search is retried once, within the same deadline and cancellation", async t => {
  const root = path.join(scratch, "moving-root");
  const file = path.join(root, "Note.md");
  const plan = path.join(scratch, "moving-root-plan.json");
  const log = path.join(scratch, "moving-root.log");
  const clockFile = path.join(scratch, "moving-root-clock.txt");
  await mkdir(root);
  await writeFile(file, "rootneedle");
  await writeFile(log, "");
  // Obsidian Sync does this: the root folder's date moves and no note changes. In each of the first `moves` passes
  // of a request, the date moves after the root was listed. Pass `hold` then waits until its request is stopped.
  const preload = await preloadScript("moving-root", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { isMainThread, parentPort } from "node:worker_threads";
    if (!isMainThread) {
      ${stableClock}
      const { MOVING_ROOT: root, MOVING_NOTE: note, MOVING_PLAN: plan, MOVING_LOG: log } = process.env;
      let stop, moves, hold, pass, moved;
      let date = Date.UTC(2020, 0, 1) / 1000;
      parentPort.on("message", job => {
        stop = job.stop;
        ({ moves, hold } = JSON.parse(fs.readFileSync(plan, "utf8")));
        pass = 0;
      });
      const readdir = fs.readdirSync;
      fs.readdirSync = (directory, options) => {
        if (directory === root) {
          pass++;
          moved = false;
          fs.appendFileSync(log, "pass\\n");
        }
        return readdir(directory, options);
      };
      const lstat = fs.lstatSync;
      fs.lstatSync = (entry, options) => {
        if (entry === note && !moved && pass <= moves) {
          moved = true;
          fs.utimesSync(root, ++date, date);
          if (pass === hold) {
            fs.appendFileSync(log, "held\\n");
            // The supervisor sets this flag without a notification.
            while (!Atomics.load(stop, 0)) Atomics.wait(stop, 0, 0, 5);
          }
        }
        return lstat(entry, options);
      };
      syncBuiltinESMExports();
    }
  `);
  const passes = async () => (await readFile(log, "utf8")).split("\n").filter(line => line === "pass").length;
  const arrange = async (moves, hold) => {
    await writeFile(plan, JSON.stringify({ moves, hold }));
    await writeFile(log, "");
  };
  await withClient(async client => {
    const call = workerControl(clockFile);
    const args = { query: "rootneedle" };
    const fresh = { ...args, freshRead: true };
    // Starts a search and answers once its pass `hold` waits.
    const held = async (hold, signal) => {
      await arrange(hold, hold);
      const watching = new AbortController();
      const reached = new Promise((resolve, reject) => {
        watch(log, { signal: watching.signal }, () => {
          if (readFileSync(log, "utf8").includes("held")) resolve();
        }).on("error", reject);
      });
      const pending = search(client, fresh, signal);
      try {
        await Promise.race([reached, pending.then(({ payload }) =>
          assert.fail(`the search ended before pass ${hold}: ${JSON.stringify(payload.error)}`))]);
      } finally {
        watching.abort();
      }
      return { pending };
    };

    await t.test("one move: the retry answers", async () => {
      await arrange(1);
      const cold = await good(client, args);
      assert.deepEqual(cold.results.map(hit => hit.path), ["Note.md"]);
      assert.equal(cold.headlessRead.freshness, "local-disk");
      assert.equal(await passes(), 2);
    });

    await t.test("a move in every pass: the same refusal, after one retry", async () => {
      await arrange(99);
      await refused(client, fresh, "CONFLICT", "headless_search_snapshot_changed");
      assert.equal(await passes(), 2);
    });

    // A warm search first tries its cached text. When that fails, its first full scan still has its one retry.
    await t.test("a warm search retries its full scan once", async () => {
      await arrange(0);
      await good(client, args);
      await arrange(2);
      assert.equal((await good(client, args)).totalFilesFound, 1);
      assert.equal(await passes(), 3);
      await arrange(99);
      await refused(client, args, "CONFLICT", "headless_search_snapshot_changed");
      assert.equal(await passes(), 3);
    });

    for (const [hold, name] of [[1, "cancelled in its first pass: no retry"], [2, "cancelled in its retry: it stops there"]]) {
      await t.test(name, async () => {
        const cancel = new AbortController();
        const { pending } = await held(hold, cancel.signal);
        cancel.abort();
        await assert.rejects(pending);
        await writeFile(plan, JSON.stringify({ moves: 0 }));
        assert.equal((await good(client, fresh)).totalFilesFound, 1);
        assert.equal(await passes(), hold + 1, "only the next search scanned again");
      });
    }

    await t.test("the retry ends with the 30 seconds of its request", async () => {
      await call("virtual", { names: "expireIdleSearchWorker,expireIdleSemanticWorker,expireSearchDeadline" });
      const { pending } = await held(2);
      const stops = workers => workers.filter(worker => !worker.exited).map(worker => worker.stop);
      assert.deepEqual(stops((await call("advance", { ms: 29_999 })).workers), [0]);
      assert.deepEqual(stops((await call("advance", { ms: 1 })).workers), [2]);
      const { failed, payload } = await pending;
      assert.equal(failed, true);
      assert.equal(payload.error.details.reasonCode, "headless_search_scan_timeout");
    });
  }, { vaultPath: root, preload: [preload, workerClock], env: {
    LEXICAL_CLOCK_FILE: clockFile, MOVING_ROOT: root, MOVING_NOTE: file, MOVING_PLAN: plan, MOVING_LOG: log,
  } });
});

test("a warm detailed search renders cached text, then verifies it or falls back to a fresh scan", () =>
  withScope("DetailedWarm", async directory => {
    const file = path.join(directory, "Note.md");
    await writeFile(file, "needle earlier text\n" + "filler ".repeat(40));
    for (let i = 0; i < 16; i++) await writeFile(path.join(directory, `Big ${i}.md`), "bigword ".repeat(600));
    const counts = path.join(scratch, "detailed-warm-lstat.txt");
    // Counts the observations of Note.md in each request and edits it during the fourth.
    const preload = await preloadScript("detailed-warm", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread, parentPort } from "node:worker_threads";
      if (!isMainThread) {
        ${stableClock}
        let request = 0;
        let observed = 0;
        parentPort.on("message", () => { request++; observed = 0; });
        const original = fs.lstatSync;
        fs.lstatSync = (entry, options) => {
          if (entry === process.env.SEARCH_CHANGE_FIXTURE) {
            if (request === 4 && observed === 0) {
              fs.writeFileSync(entry, "needle updated text\\n");
              fs.utimesSync(entry, new Date("2021-01-01"), new Date("2021-01-01"));
            }
            fs.writeFileSync(process.env.SEARCH_COUNT_FIXTURE, String(++observed));
          }
          return original(entry, options);
        };
        syncBuiltinESMExports();
      }
    `);
    const observations = async () => Number(await readFile(counts, "utf8").catch(() => "0"));
    await withClient(async client => {
      const args = { query: "needle", searchInPath: "DetailedWarm", responseMode: "detailed", maxMatchesPerFile: 1 };
      const cold = await good(client, args);
      assert.equal(cold.headlessRead.freshness, "local-disk");
      assert.match(cold.results[0].matches[0].context, /earlier/);
      // Warm: no metadata pass before matching, only the postflight confirmation of the cached version.
      await writeFile(counts, "0");
      const warm = await good(client, args);
      assert.equal(warm.headlessRead.freshness, "cached");
      assert.deepEqual(warm.results, cold.results);
      assert.equal(await observations(), 1, "a warm detailed search took a metadata pass before matching");
      // Snippets above the budget on the optimistic pass (no observation yet): the error is not
      // returned from cached versions; a fresh scan observes the notes again and refuses.
      await writeFile(counts, "0");
      await refused(client, { ...args, query: "bigword", maxMatchesPerFile: 20, contextLength: 1000 },
        "VALIDATION_ERROR", "headless_search_budget");
      assert.equal(await observations(), 1, "the budget refusal did not come from a fresh scan");
      // The note changes after the cached text was matched: the postflight sees it and the fresh scan answers.
      await writeFile(counts, "0");
      const changed = await good(client, args);
      assert.equal(changed.results.length, 1);
      assert.match(changed.results[0].matches[0].context, /updated/);
      assert.doesNotMatch(JSON.stringify(changed.results), /earlier/);
      assert.ok(await observations() >= 3, "the changed note was observed again by a fresh scan");
    }, { preload, env: { SEARCH_CHANGE_FIXTURE: file, SEARCH_COUNT_FIXTURE: counts } });
  }));

test("a new note during a warm search invalidates the directory inventory", () =>
  withScope("Growing", async directory => {
    const file = path.join(directory, "First.md");
    const newcomer = path.join(directory, "Second.md");
    await writeFile(file, "growing needle");
    const preload = await preloadScript("grow-inventory", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread, parentPort } from "node:worker_threads";
      if (!isMainThread) {
        ${stableClock}
        let request = 0;
        parentPort.on("message", () => { request++; });
        const original = fs.lstatSync;
        fs.lstatSync = (entry, options) => {
          if (request === 2 && entry === process.env.SEARCH_CHANGE_FIXTURE &&
              !fs.existsSync(process.env.SEARCH_SECOND_FIXTURE)) {
            fs.writeFileSync(process.env.SEARCH_SECOND_FIXTURE, "growing needle");
            const changed = new Date("2020-01-01");
            fs.utimesSync(process.env.SEARCH_SCOPE_FIXTURE, changed, changed);
          }
          return original(entry, options);
        };
        syncBuiltinESMExports();
      }
    `);
    await withClient(async client => {
      const args = { query: "needle", searchInPath: "Growing", responseMode: "compact" };
      assert.equal((await good(client, args)).totalFilesFound, 1);
      assert.equal((await good(client, args)).totalFilesFound, 2);
      assert.equal((await good(client, args)).totalFilesFound, 2);
    }, { preload, env: { SEARCH_CHANGE_FIXTURE: file, SEARCH_SECOND_FIXTURE: newcomer, SEARCH_SCOPE_FIXTURE: directory } });
  }));

test("retargeting the vault alias during a read invalidates the old scope", () =>
  withScope("OldRoot", async directory => withScope("NewRoot", async replacement => {
    const alias = path.join(scratch, "vault-alias");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(directory, alias, linkType);
    const file = path.join(directory, "Before.md");
    await writeFile(file, "pivot needle");
    await writeFile(path.join(replacement, "After.md"), "pivot needle");
    const preload = await preloadScript("retarget-scope", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread } from "node:worker_threads";
      if (!isMainThread) {
        ${stableClock}
        let calls = 0;
        const original = fs.lstatSync;
        fs.lstatSync = (entry, options) => {
          if (entry === process.env.SEARCH_CHANGE_FIXTURE && ++calls === 2) {
            fs.unlinkSync(process.env.SEARCH_ALIAS_FIXTURE);
            fs.symlinkSync(process.env.SEARCH_NEW_ROOT, process.env.SEARCH_ALIAS_FIXTURE, ${JSON.stringify(linkType)});
          }
          return original(entry, options);
        };
        syncBuiltinESMExports();
      }
    `);
    await withClient(async client => {
      const { results } = await good(client, { query: "needle", responseMode: "detailed" });
      assert.deepEqual(results.map(hit => hit.path), ["After.md"]);
    }, { vaultPath: alias, preload, env: {
      SEARCH_ALIAS_FIXTURE: alias, SEARCH_NEW_ROOT: replacement, SEARCH_CHANGE_FIXTURE: file,
    } });
  })));

test("the link count invalidates a snapshot even when its dates do not change", async () => {
  const { sameVersion } = await import("../dist/services/headlessVaultFilesystem.js");
  const { lstat } = await import("node:fs/promises");
  const file = path.join(scratch, "original.md");
  const alias = path.join(scratch, "extra-link.md");
  await writeFile(file, "needle");
  const before = await lstat(file, { bigint: true });
  await link(file, alias);
  const linked = await lstat(file, { bigint: true });
  // Isolate nlink from the independent ctime defense. An ordinary link()
  // updates both on some systems, making a filesystem-only test ambiguous.
  assert.equal(sameVersion(before, { ...linked, ctimeNs: before.ctimeNs }), false);
  await rm(alias);
  const unlinked = await lstat(file, { bigint: true });
  assert.equal(sameVersion(before, { ...unlinked, ctimeNs: before.ctimeNs }), true);
});

test("recent and expired cache entries re-read text when the fingerprint is unchanged", () =>
  withScope("Frozen", async directory => {
    const file = path.join(directory, "Note.md");
    const clock = path.join(scratch, "cache-clock.txt");
    const preload = await preloadScript("freeze-fingerprint", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread } from "node:worker_threads";
      if (!isMainThread) {
        const file = process.env.SEARCH_CHANGE_FIXTURE;
        const lstat = fs.lstatSync;
        const before = lstat(file, { bigint: true });
        function freeze(stat) {
          stat.mtimeNs = before.mtimeNs;
          stat.ctimeNs = before.ctimeNs;
          return stat;
        }
        Date.now = () => Number(before.ctimeNs / 1_000_000n) +
          Number(fs.readFileSync(process.env.SEARCH_CLOCK_FIXTURE, "utf8"));
        fs.lstatSync = (entry, options) => {
          const stat = lstat(entry, options);
          return entry === file && options?.bigint ? freeze(stat) : stat;
        };
        const open = fs.promises.open;
        fs.promises.open = async (entry, ...args) => {
          const handle = await open(entry, ...args);
          if (entry === file) {
            const stat = handle.stat.bind(handle);
            handle.stat = async options => freeze(await stat(options));
          }
          return handle;
        };
        syncBuiltinESMExports();
      }
    `);
    for (const provenance of [false, true]) {
      await writeFile(file, "alpha");
      await writeFile(clock, "0");
      const readTime = Number((await lstat(file, { bigint: true })).ctimeNs / 1_000_000n);
      await withClient(async client => {
        const hits = async (query, expected, options = {}) => {
          const result = await good(client, {
            query, searchInPath: "Frozen", mode: "ranked", responseMode: "compact", ...options,
          });
          assert.equal(result.totalFilesFound, expected);
          return result;
        };
        const assertReread = result => {
          assert.equal(result.headlessRead.freshness, "local-disk");
          assert.equal(result.headlessRead.maxCacheAgeSeconds, undefined);
          if (provenance) {
            assert.equal(result.provenance.source, "filesystem");
            assert.equal(result.provenance.partial, false);
            assert.equal(result.provenance.observedAt, undefined);
          }
        };
        assertReread(await hits("alpha", 1));
        await writeFile(file, "omega");
        assertReread(await hits("omega", 1));
        await hits("alpha", 0);
        await writeFile(clock, "10000");
        assertReread(await hits("omega", 1));
        await writeFile(clock, "13000");
        await writeFile(file, "sigma");
        const cached = await hits("omega", 1);
        assert.equal(cached.headlessRead.freshness, "cached");
        assert.equal(cached.headlessRead.maxCacheAgeSeconds, 3);
        if (provenance) {
          assert.equal(cached.provenance.source, "filesystem");
          assert.equal(cached.provenance.partial, true);
          assert.equal(cached.provenance.observedAt, readTime + 10_000);
        } else {
          assert.equal(cached.provenance, undefined);
        }
        assert.equal((await hits("sigma", 0)).headlessRead.freshness, "cached");
        assertReread(await hits("sigma", 1, { mode: "exact", freshRead: true }));
        await writeFile(file, "delta");
        await writeFile(clock, "74000");
        assertReread(await hits("delta", 1));
      }, { preload, env: {
        SEARCH_CHANGE_FIXTURE: file, SEARCH_CLOCK_FIXTURE: clock,
        OBSIDIAN_HEADLESS_READ_PROVENANCE: String(provenance),
      } });
    }
  }));

test("a timed-out build retains completed reads for an immediate retry", () =>
  withScope("Progress", async directory => {
    await Promise.all(Array.from({ length: 49 }, (_, i) => writeFile(path.join(directory, i + ".md"), "needle")));
    const log = path.join(scratch, "progress-reads.log");
    const preload = await preloadScript("limit-cold-reads", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread, parentPort } from "node:worker_threads";
      if (!isMainThread) {
        ${stableClock}
        let stop, opens;
        parentPort.on("message", job => { stop = job.stop; opens = 0; });
        const original = fs.promises.open;
        fs.promises.open = async (...args) => {
          const handle = await original(...args);
          fs.appendFileSync(process.env.SEARCH_READ_LOG, ".");
          // Trigger the same deadline signal as the parent after an I/O quota,
          // without relying on the speed of a particular CI runner.
          if (++opens === 12) Atomics.store(stop, 0, 2);
          return handle;
        };
        syncBuiltinESMExports();
      }
    `);
    await withClient(async client => {
      const args = { query: "needle", searchInPath: "Progress" };
      await refused(client, args, "TIMEOUT", "headless_search_scan_timeout");
      const partial = (await readFile(log, "utf8")).length;
      assert.ok(partial > 0 && partial < 49, "deadline should stop additional I/O");
      for (let attempts = 0; attempts < 5; attempts++) {
        const { failed, payload } = await search(client, args);
        if (!failed) {
          assert.equal(payload.totalFilesFound, 49);
          return;
        }
        assert.equal(payload.error.details.reasonCode, "headless_search_scan_timeout");
      }
      assert.fail("Retries did not finish building the cache");
    }, { preload, env: { SEARCH_READ_LOG: log } });
  }));

test("cache text is evicted across scopes when their total exceeds the budget", () =>
  withScope("EvictA", async first => withScope("EvictB", async second => {
    // Each search is within its own corpus limit. Their combined size is not.
    const size = 14 * 1024 * 1024;
    const text = "needle " + "x".repeat(size - 7);
    for (const dir of [first, second]) {
      for (let i = 0; i < 5; i++) await writeFile(path.join(dir, i + ".md"), text);
    }
    const log = path.join(scratch, "opened-notes.log");
    const preload = await preloadScript("count-cache-reads", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread } from "node:worker_threads";
      if (!isMainThread) {
        ${stableClock}
        const original = fs.promises.open;
        fs.promises.open = (file, ...args) => {
          if (typeof file === "string" && file.endsWith(".md"))
            fs.appendFileSync(process.env.SEARCH_READ_LOG, file + "\\n");
          return original(file, ...args);
        };
        syncBuiltinESMExports();
      }
    `);
    await withClient(async client => {
      const check = async searchInPath => assert.equal(
        (await good(client, { query: "needle", searchInPath })).totalFilesFound, 5);
      await check("EvictA");
      await check("EvictA");
      assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 5);
      await check("EvictB");
      await check("EvictA");
      assert.ok((await readFile(log, "utf8")).trim().split("\n").length > 10, "Evicted text should be re-read");
    }, { preload, env: { SEARCH_READ_LOG: log } });
  })));

test("two searches can run at once, excess work is refused and cancellation stops a blocked worker", () =>
  withScope("Held", async directory => {
    const file = path.join(directory, "Slow.md");
    const entered = path.join(scratch, "blocked-workers.log");
    await writeFile(entered, "");
    await writeFile(file, "held needle");
    const preload = await preloadScript("hold-search-worker", `
      import fs from "node:fs";
      import { get } from "node:http";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread, Worker } from "node:worker_threads";
      if (isMainThread) {
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(job, ...args) {
          if (job?.scope === "Held") this.once("exit", () => {
            get(process.env.SEARCH_EXIT_URL, response => response.resume()).on("error", () => {});
          });
          return post.call(this, job, ...args);
        };
      } else {
        const original = fs.lstatSync;
        fs.lstatSync = (entry, options) => {
          if (entry === process.env.SEARCH_HOLD_FIXTURE) {
            fs.appendFileSync(process.env.SEARCH_ENTER_LOG, ".");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 9000);
          }
          return original(entry, options);
        };
        syncBuiltinESMExports();
      }
    `);
    await withClient(async client => {
      const fast = { query: "scopeword", searchInPath: "Path" };
      await Promise.all([good(client, fast), good(client, fast)]);
      const slow = { query: "needle", searchInPath: "Held" };
      const firstCancel = new AbortController();
      const secondCancel = new AbortController();
      const watchdog = new AbortController();
      const enteredBoth = new Promise((resolve, reject) => {
        watch(entered, { signal: watchdog.signal }, () => {
          if (readFileSync(entered).length >= 2) resolve();
        }).on("error", reject);
      });
      const first = search(client, slow, firstCancel.signal);
      let secondSettled = false;
      const second = search(client, slow, secondCancel.signal).finally(() => { secondSettled = true; });
      const outcomes = Promise.allSettled([first, second]);
      try {
        await Promise.race([
          enteredBoth,
          delay(7000, undefined, { signal: watchdog.signal }).then(() => assert.fail("Workers did not reach the blocked read")),
        ]);
        await refused(client, fast, "RATE_LIMITED", "headless_search_busy");
        const exited = once(rest, "search-worker-exited", { signal: watchdog.signal });
        firstCancel.abort();
        await Promise.race([
          exited,
          delay(7000, undefined, { signal: watchdog.signal }).then(() => assert.fail("Blocked worker did not exit")),
        ]);
        assert.equal(secondSettled, false, "cancellation must release a slot while the other search is active");
        assert.equal((await good(client, fast)).totalFilesFound, 1);
      } finally {
        watchdog.abort();
        firstCancel.abort();
        secondCancel.abort();
        await outcomes;
      }
    }, { preload, env: {
      SEARCH_HOLD_FIXTURE: file, SEARCH_ENTER_LOG: entered, SEARCH_EXIT_URL: restUrl + "/search-worker-exited",
    } });
  }));

test("ranked search requires explicit hybrid opt-in and reports semantic fallback", {
  skip: process.env.HEADLESS_SEARCH_BASELINE_ONLY === "true",
}, async () => {
  const args = { query: "eclair", mode: "ranked", searchInPath: "Rank", freshRead: true };
  const lexical = await withClient(client => good(client, args));
  assert.equal(lexical.hybridSearch, undefined);
  const optedIn = await withClient(async client => {
    let result;
    for (let attempt = 0; attempt < 20; attempt++) {
      result = await good(client, args);
      if (result.hybridSearch?.semanticStatus === "unavailable") break;
      await delay(50);
    }
    const exact = await good(client, { query: "eclair", searchInPath: "Rank" });
    assert.equal(exact.hybridSearch, undefined);
    return result;
  }, { env: { OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true", ENABLE_QUERY_EMBEDDING: "false" } });
  assert.equal(optedIn.hybridSearch.mode, "lexical");
  assert.equal(optedIn.hybridSearch.semanticStatus, "unavailable");
  assert.match(optedIn.hybridSearch.reason, /disabled/i);
  assert.deepEqual(optedIn.results, lexical.results);
  assert.equal(optedIn.headlessRead.freshness, lexical.headlessRead.freshness);
});

test("hybrid ranking is absent from all five tool profiles without a positive setting", async () => {
  for (const profile of ["standard", "authoring", "tasks", "operational", "full"]) {
    await withClient(async client => {
      const result = await good(client, { query: "eclair", mode: "ranked", searchInPath: "Rank" });
      assert.equal(result.hybridSearch, undefined, profile);
      assert.deepEqual(result.results.map(hit => hit.path), ["Rank/A.md", "Rank/Heading.md", "Rank/Body.md"], profile);
    }, { env: { MCP_TOOL_PROFILE: profile, OBSIDIAN_HEADLESS_HYBRID_SEARCH: "false" } });
  }
});

const tokenizeCounter = path.resolve("scripts/test-support/lexical-tokenize-counter.mjs");
const indexBudgetHook = path.resolve("scripts/test-support/lexical-index-budget.mjs");

// Notes of `words` unique terms, with "budgetword" repeated so scores differ.
async function writeIndexCorpus(root, folders, notes, words) {
  for (const folder of folders) {
    await mkdir(path.join(root, folder), { recursive: true });
    for (let note = 0; note < notes; note++) {
      const terms = Array.from({ length: words }, (_, word) => `${folder}${note}w${word}`);
      const text = `${"budgetword ".repeat(1 + note % 4)}${note % 3 ? "sharedword " : ""}${terms.join(" ")}\n`;
      await writeFile(path.join(root, folder, `Note ${note}.md`), text, "utf8");
    }
  }
}

// Lexical tokenizations per server thread, counted by the preloaded counter.
function tokenizationsByThread(counters) {
  return new Map(readdirSync(counters).map(file => [file, Number(readFileSync(path.join(counters, file), "utf8"))]));
}

function tokenizedSince(counters, before) {
  let total = 0;
  for (const [file, count] of tokenizationsByThread(counters)) total += count - (before.get(file) ?? 0);
  return total;
}

function fingerprint(payload) {
  return JSON.stringify([payload.totalFilesFound, payload.totalMatchesFound,
    payload.results.map(hit => [hit.path, hit.score, hit.matchCount])]);
}

const workerClock = path.resolve("scripts/test-support/lexical-worker-clock.mjs");

function workerControl(clockFile) {
  const control = readFileSync(clockFile, "utf8");
  // The idle delays run on the fixture's virtual clock; the watchdog only fails a hung fixture.
  return async (route, query = {}) => (await fetch(`${control}/${route}?${new URLSearchParams(query)}`,
    { signal: AbortSignal.timeout(15_000) })).json();
}

test("the primary search worker keeps a corpus above 16 MiB warm while the overflow worker keeps 16 MiB", async () => {
  // About 20 MiB of compact indexes: the 16 MiB overflow budget keeps most of
  // them and retokenizes the rest on every search.
  const corpus = path.join(scratch, "index-budget");
  const counters = path.join(scratch, "index-budget-counters");
  const clockFile = path.join(scratch, "index-budget-clock.txt");
  await mkdir(counters, { recursive: true });
  const notes = 450;
  await writeIndexCorpus(corpus, ["Budget"], notes, 2200);
  for (const round of [0, 1]) {
    const folder = path.join(corpus, "Held", String(round));
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "Note.md"), "heldword\n", "utf8");
  }
  await withClient(async client => {
    const call = workerControl(clockFile);
    const args = { query: "budgetword", mode: "ranked", pageSize: 5, searchInPath: "Budget" };
    const first = await good(client, args);
    assert.equal(first.totalFilesFound, notes);
    // Each note has four indexed fields; every one is tokenized once.
    assert.equal(tokenizedSince(counters, new Map()), notes * 4);
    let before = tokenizationsByThread(counters);
    assert.equal(fingerprint(await good(client, args)), fingerprint(first));
    assert.equal(tokenizedSince(counters, before), 0, "a warm ranked search retokenized cached notes");

    // Overlapping searches take both workers: the overflow worker starts cold,
    // then retokenizes what its smaller budget could not keep.
    for (let round = 0; round < 2; round++) {
      before = tokenizationsByThread(counters);
      // Block a fresh read on the primary so even a fast stdio client cannot serialize the searches.
      const holding = good(client, { query: "heldword", searchInPath: `Held/${round}` });
      holding.catch(() => {});
      const { threads: [primary] } = await call("gated");
      try {
        assert.equal(fingerprint(await good(client, args)), fingerprint(first));
      } finally {
        await call("release", { thread: primary });
        await holding;
      }
      assert.equal(fingerprint(await good(client, args)), fingerprint(first));
      const deltas = [...tokenizationsByThread(counters)]
        .map(([file, count]) => count - (before.get(file) ?? 0)).sort((a, b) => a - b);
      assert.equal(deltas.length, 2, "two overlapping searches did not use two workers");
      assert.equal(deltas[0], 0, "the primary worker retokenized cached notes");
      if (round === 0) assert.equal(deltas[1], notes * 4);
      else assert.ok(deltas[1] > 0 && deltas[1] < notes * 4, `overflow worker retokenized ${deltas[1]} fields`);
    }
  }, {
    vaultPath: corpus,
    preload: [tokenizeCounter, workerClock],
    env: { LEXICAL_TOKENIZE_COUNTER_DIR: counters, LEXICAL_CLOCK_FILE: clockFile, LEXICAL_GATE_DIR: path.join(corpus, "Held") },
  });
});

test("an idle primary worker stays warm for a minute, the overflow worker for ten seconds, and neither stops while a search runs", async () => {
  const corpus = path.join(scratch, "worker-idle");
  const counters = path.join(scratch, "worker-idle-counters");
  const clockFile = path.join(scratch, "worker-idle-clock.txt");
  await mkdir(counters, { recursive: true });
  const notes = 20;
  await writeIndexCorpus(corpus, ["Warm"], notes, 50);
  await mkdir(path.join(corpus, "Held"), { recursive: true });
  await writeFile(path.join(corpus, "Held", "Note.md"), "heldword\n", "utf8");
  await withClient(async client => {
    const call = workerControl(clockFile);
    const advance = async ms => (await call("advance", { ms })).workers;
    const stopped = workers => workers.filter(worker => worker.stopRequested).map(worker => worker.thread);
    const warm = { query: "budgetword", mode: "ranked", searchInPath: "Warm" };
    const held = { query: "heldword", searchInPath: "Held" };
    // Fields tokenized by each lexical worker thread during one search.
    const tokenized = async args => {
      const before = tokenizationsByThread(counters);
      const result = await good(client, args);
      const threads = new Map();
      for (const [file, count] of tokenizationsByThread(counters)) {
        const delta = count - (before.get(file) ?? 0);
        if (delta) threads.set(Number(file.match(/-(\d+)\.txt$/u)[1]), delta);
      }
      return { result, threads };
    };

    const cold = await good(client, warm);
    const [{ thread: primary }] = (await call("workers")).workers;
    // The primary worker answers its search while the overflow worker still runs one.
    const onPrimary = good(client, held);
    await call("gated", { thread: primary });
    const onOverflow = good(client, held);
    // Both are awaited below; this only keeps a failed assertion from leaving them unhandled.
    for (const pending of [onPrimary, onOverflow]) pending.catch(() => {});
    const overflow = (await call("gated", { count: 2 })).threads.find(thread => thread !== primary);
    await call("release", { thread: primary });
    assert.equal((await onPrimary).totalFilesFound, 1);
    assert.deepEqual(stopped(await advance(60_000)), [], "an idle worker stopped while a search was running");
    // Its minute has passed: the primary worker leaves once no search runs.
    await call("release", { thread: overflow });
    assert.equal((await onOverflow).totalFilesFound, 1);
    assert.deepEqual(stopped((await call("workers")).workers), [primary], "an expired worker outlived the last search");
    await call("exit", { thread: primary });

    const restarted = await tokenized(warm);
    assert.equal(fingerprint(restarted.result), fingerprint(cold));
    const [[next, fields]] = restarted.threads;
    assert.ok(next !== primary && next !== overflow && fields === notes * 4, JSON.stringify([...restarted.threads]));
    // Hold the new primary while the overflow worker's ten-second delay expires.
    // Reusing the overflow worker must cancel the deferred stop and give it a new delay.
    const holding = good(client, held);
    holding.catch(() => {});
    await call("gated", { thread: next });
    try {
      const loaded = await tokenized(warm);
      assert.deepEqual([...loaded.threads], [[overflow, notes * 4]]);
      assert.deepEqual(stopped(await advance(10_000)), [primary], "overflow stopped during a primary search");
      const reused = await tokenized(warm);
      assert.equal(fingerprint(reused.result), fingerprint(cold));
      assert.deepEqual([...reused.threads], [], "overflow lost its indexes while its stop was deferred");
    } finally {
      await call("release", { thread: next });
      await holding;
    }
    assert.deepEqual(stopped(await advance(9_999)), [primary], "reused overflow kept its expired deadline");
    assert.deepEqual(stopped(await advance(1)), [primary, overflow]);
    await call("exit", { thread: overflow });
    assert.deepEqual(stopped(await advance(49_999)), [primary, overflow]);
    const kept = await tokenized(warm);
    assert.equal(fingerprint(kept.result), fingerprint(cold));
    assert.deepEqual([...kept.threads], [], "the primary worker lost its indexes within a minute");
    assert.deepEqual(stopped(await advance(60_000)), [primary, overflow, next]);
    await call("exit", { thread: next });
  }, {
    vaultPath: corpus,
    preload: [tokenizeCounter, workerClock],
    env: { LEXICAL_TOKENIZE_COUNTER_DIR: counters, LEXICAL_CLOCK_FILE: clockFile, LEXICAL_GATE_DIR: path.join(corpus, "Held") },
  });
});

test("a search waits for the busy primary worker 4 seconds when warm and 20 seconds when cold, and its 30-second deadline counts the wait", async () => {
  const corpus = path.join(scratch, "search-deadline");
  const clockFile = path.join(scratch, "search-deadline-clock.txt");
  for (const round of ["0", "1"]) {
    for (const side of ["Primary", "Overflow"]) {
      await mkdir(path.join(corpus, "Held", round, side), { recursive: true });
      await writeFile(path.join(corpus, "Held", round, side, "Note.md"), "heldword\n", "utf8");
    }
  }
  await withClient(async client => {
    const call = workerControl(clockFile);
    const jobs = workers => workers.reduce((sum, worker) => sum + worker.jobs, 0);
    const idle = "expireIdleSearchWorker,expireIdleSemanticWorker";
    // Round 0 waits behind the first search of a new primary worker, round 1 behind a warm one.
    for (const [round, wait] of [["0", 20_000], ["1", 4_000]]) {
      // The held search keeps a real-time deadline; only the waiting search runs on the virtual clock.
      await call("virtual", { names: idle + ",stopWaitingForPrimary" });
      const onPrimary = good(client, { query: "heldword", searchInPath: `Held/${round}/Primary` });
      onPrimary.catch(() => {});
      const { threads: [primary] } = await call("gated");
      await call("virtual", { names: idle + ",stopWaitingForPrimary,expireSearchDeadline" });
      const { armed } = await call("timer", { name: "stopWaitingForPrimary" });
      const before = jobs((await call("workers")).workers);
      const waiting = search(client, { query: "heldword", searchInPath: `Held/${round}/Overflow` });
      waiting.catch(() => {});
      let overflow;
      try {
        await call("timer", { name: "stopWaitingForPrimary", armed: armed + 1 });
        await call("advance", { ms: wait - 1 });
        assert.equal(jobs((await call("workers")).workers), before, `round ${round}: the overflow worker started before the wait ended`);
        await call("advance", { ms: 1 });
        overflow = (await call("gated", { count: 2 })).threads.find(thread => thread !== primary);
        const stop = workers => workers.find(worker => worker.thread === overflow).stop;
        assert.equal(stop((await call("advance", { ms: 30_000 - wait - 1 })).workers), 0, `round ${round}: deadline before 30 s`);
        assert.equal(stop((await call("advance", { ms: 1 })).workers), 2, `round ${round}: the wait was added to the 30-second deadline`);
        await call("release", { thread: overflow });
        const { failed, payload } = await waiting;
        assert.equal(failed, true, `round ${round}: a search answered after its deadline`);
        assert.equal(payload.error.details.reasonCode, "headless_search_scan_timeout");
      } finally {
        await call("release", { thread: primary });
        if (overflow) await call("release", { thread: overflow });
        await waiting.catch(() => {});
      }
      assert.equal((await onPrimary).totalFilesFound, 1);
    }
  }, {
    vaultPath: corpus,
    preload: workerClock,
    env: { LEXICAL_CLOCK_FILE: clockFile, LEXICAL_GATE_DIR: path.join(corpus, "Held") },
  });
});

test("a reply or the end of a wait that a blocked event loop handles after the 30-second deadline is a timeout", async () => {
  // Real clocks and timers: the deadline timer may run after a worker reply or a wait timer that were due during
  // the pause. Both scenarios run at once, each in its own process.
  const probe = async (name, pauseAt, pauseMs) => {
    const dir = path.join(scratch, "deadline-pause-" + name);
    await mkdir(path.join(dir, "vault"), { recursive: true });
    await writeFile(path.join(dir, "vault", "One.md"), "heldword\n", "utf8");
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", pathToFileURL(path.resolve("scripts/test-support/search-deadline-pause.mjs")).href,
      path.resolve("scripts/test-support/search-deadline-pause-probe.mjs"),
    ], {
      timeout: 120_000,
      env: { ...process.env, OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_HEADLESS_SEARCH: "true",
        OBSIDIAN_HEADLESS_HYBRID_SEARCH: "false", OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: "600",
        OBSIDIAN_VAULT: path.join(dir, "vault"), MCP_WRITE_MODE: "readonly",
        SEARCH_MODULE: pathToFileURL(path.resolve("dist/services/headlessVaultSearch.js")).href,
        SEARCH_PAUSE_LOG: path.join(dir, "workers.log"), SEARCH_PAUSE_HOLD_MS: "30090",
        SEARCH_PAUSE_AT: String(pauseAt), SEARCH_PAUSE_MS: String(pauseMs) },
    });
    return JSON.parse(stdout.trim().split("\n").at(-1));
  };
  // Both workers answer at 30.09 s, during a pause from 29.9 s; in the other run the 20-second wait for the cold
  // primary worker ends during a pause from 19.9 s to 30.4 s.
  const [reply, wait] = await Promise.all([probe("reply", 29_900, 450), probe("wait", 19_900, 10_500)]);
  for (const [name, run] of [["reply", reply], ["wait", wait]]) {
    assert.deepEqual(run.results.map(result => result.reason), ["headless_search_scan_timeout", "headless_search_scan_timeout"],
      `${name}: a search answered after its deadline: ${JSON.stringify(run)}`);
  }
  assert.deepEqual(reply.workers.filter(step => step.event === "received").map(step => step.name).sort(), ["overflow", "primary"],
    JSON.stringify(reply));
  assert.deepEqual(wait.workers.filter(step => step.name === "overflow"), [],
    `the overflow worker took a search after its deadline: ${JSON.stringify(wait)}`);
});

test("a search handed the primary worker, or cancelled while it waits, keeps the overflow worker's delay from its last search", async () => {
  const corpus = path.join(scratch, "overflow-reservation");
  const clockFile = path.join(scratch, "overflow-reservation-clock.txt");
  await writeIndexCorpus(corpus, ["Warm"], 4, 10);
  for (const round of ["0", "1", "2"]) {
    await mkdir(path.join(corpus, "Held", round), { recursive: true });
    await writeFile(path.join(corpus, "Held", round, "Note.md"), "heldword\n", "utf8");
  }
  await withClient(async client => {
    const call = workerControl(clockFile);
    const idle = "expireIdleSearchWorker,expireIdleSemanticWorker";
    const warm = { query: "budgetword", mode: "ranked", searchInPath: "Warm" };
    const hold = async round => {
      const holding = good(client, { query: "heldword", searchInPath: `Held/${round}` });
      holding.catch(() => {});
      const { threads: [thread] } = await call("gated");
      return async () => {
        await call("release", { thread });
        assert.equal((await holding).totalFilesFound, 1);
      };
    };
    // The search armed after `armed` timers of that name waits for the primary worker.
    const waited = async armed => (await call("timer", { name: "stopWaitingForPrimary", armed: armed + 1 })).armed;
    await good(client, warm);
    const [{ thread: primary }] = (await call("workers")).workers;

    // The overflow worker runs one search, then has nothing to do from virtual time 4 s: it should leave at 14 s.
    await call("virtual", { names: idle + ",stopWaitingForPrimary" });
    let release = await hold("0");
    let armed = (await call("timer", { name: "stopWaitingForPrimary" })).armed;
    const onOverflow = good(client, warm);
    armed = await waited(armed);
    await call("advance", { ms: 4_000 });
    await onOverflow;
    await release();
    const overflow = (await call("workers")).workers.find(worker => worker.thread !== primary).thread;
    const record = async thread => (await call("workers")).workers.find(worker => worker.thread === thread);
    assert.equal((await record(overflow)).jobs, 1);
    assert.equal((await call("advance", { ms: 6_000 })).workers.some(worker => worker.stopRequested), false);

    // A primary worker that answers before the 4-second virtual wait expires takes the waiting search.
    release = await hold("1");
    const primaryJobs = (await record(primary)).jobs;
    const handed = good(client, warm);
    handed.catch(() => {});
    armed = await waited(armed);
    // Past the old 2-second wait (virtual time 13 s), still before the 4-second wait and the 14 s overflow expiry.
    assert.equal((await call("advance", { ms: 3_000 })).workers.some(worker => worker.stopRequested), false);
    await release();
    await handed;
    assert.equal((await record(overflow)).jobs, 1, "the search did not wait for the primary worker");
    assert.equal((await record(primary)).jobs, primaryJobs + 1);

    // A search cancelled while it waits on the overflow slot; the overflow delay ends during that wait (at 14 s).
    release = await hold("2");
    const { cleared } = await call("timer", { name: "stopWaitingForPrimary" });
    const cancel = new AbortController();
    const cancelled = search(client, warm, cancel.signal);
    cancelled.catch(() => {});
    armed = await waited(armed);
    assert.equal((await call("advance", { ms: 999 })).workers.some(worker => worker.stopRequested), false);
    assert.equal((await call("advance", { ms: 1 })).workers.some(worker => worker.stopRequested), false,
      "a worker stopped while a search was running");
    cancel.abort();
    await call("timer", { name: "stopWaitingForPrimary", cleared: cleared + 1 });
    await release();
    const workers = (await call("workers")).workers;
    assert.deepEqual(workers.filter(worker => worker.stopRequested).map(worker => worker.thread), [overflow],
      "a reservation without work restarted the overflow worker's delay");
    assert.equal((await record(overflow)).jobs, 1);
    await call("exit", { thread: overflow });
  }, {
    vaultPath: corpus,
    preload: workerClock,
    env: { LEXICAL_CLOCK_FILE: clockFile, LEXICAL_GATE_DIR: path.join(corpus, "Held") },
  });
});

test("OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS accepts 60 to 3600 and keeps the primary lexical and the semantic worker that long", async () => {
  const { OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: _unset, ...environment } = process.env;
  const idleMs = value => promisify(execFile)(process.execPath, ["--input-type=module", "--eval",
    'const { config } = await import("./dist/config/index.js"); console.log(config.obsidianHeadlessSearchIdleMs);'],
  { env: { ...environment, OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_VAULT: vault,
    ...(value !== undefined && { OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: value }) } })
    .then(({ stdout }) => Number(stdout.trim()), error => error);
  const accepted = [[undefined, 60_000], ["60", 60_000], ["0600", 600_000], ["600", 600_000], ["3600", 3_600_000]];
  const refused = ["59", "3601", "9999", "0", "-60", "+600", "60.5", "1e3", " 600", "600 ", "", "00600", "sixty"];
  const outcomes = await Promise.all([...accepted.map(([value]) => value), ...refused].map(idleMs));
  accepted.forEach(([value, ms], at) => assert.equal(outcomes[at], ms, String(value)));
  refused.forEach((value, at) => {
    const error = outcomes[accepted.length + at];
    assert.equal(error?.code, 1, JSON.stringify(value));
    assert.match(error.stderr, /headless_search_idle_invalid: OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS must be an integer from 60 to 3600\./u);
  });
  assert.equal(outcomes[accepted.length + refused.indexOf("9999")].stderr.includes("9999"), false, "the refused value is echoed");

  const corpus = path.join(scratch, "idle-seconds");
  const clockFile = path.join(scratch, "idle-seconds-clock.txt");
  await writeIndexCorpus(corpus, ["Warm"], 4, 10);
  await withClient(async client => {
    const call = workerControl(clockFile);
    const result = await good(client, { query: "budgetword", mode: "ranked", searchInPath: "Warm" });
    assert.equal(result.hybridSearch?.mode, "lexical", "the hybrid search did not reach the semantic worker");
    const stopped = ({ workers, semantic }) => [workers, semantic].map(list => list.map(worker => worker.stopRequested));
    assert.deepEqual(stopped(await call("workers")), [[false], [false]]);
    assert.deepEqual(stopped(await call("advance", { ms: 599_999 })), [[false], [false]], "a worker left before 600 seconds");
    assert.deepEqual(stopped(await call("advance", { ms: 1 })), [[true], [true]], "a worker outlived 600 seconds");
  }, {
    vaultPath: corpus,
    preload: workerClock,
    env: { LEXICAL_CLOCK_FILE: clockFile, OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: "600", OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true" },
  });
});

test("OBSIDIAN_HEADLESS_SEARCH_KEEP_WARM_SECONDS starts the workers without a client and renews them before they idle out", async t => {
  const { OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: _idle, OBSIDIAN_HEADLESS_SEARCH_KEEP_WARM_SECONDS: _warm, ...environment } = process.env;
  const warmMs = ([warm, idle]) => promisify(execFile)(process.execPath, ["--input-type=module", "--eval",
    'const { config } = await import("./dist/config/index.js"); console.log(config.obsidianHeadlessSearchKeepWarmMs);'],
  { env: { ...environment, OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_VAULT: vault,
    ...(warm !== undefined && { OBSIDIAN_HEADLESS_SEARCH_KEEP_WARM_SECONDS: warm }),
    ...(idle !== undefined && { OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: idle }) } })
    .then(({ stdout }) => Number(stdout.trim()), error => error);
  const accepted = [[[undefined], 0], [["30"], 30_000], [["59"], 59_000], [["599", "600"], 599_000]];
  // A period that reaches the idle delay would let the workers stop between two searches.
  const refused = [["29"], ["60"], ["600", "600"], ["77.5", "600"], [""]];
  const outcomes = await Promise.all([...accepted.map(([values]) => values), ...refused].map(warmMs));
  accepted.forEach(([values, ms], at) => assert.equal(outcomes[at], ms, String(values)));
  refused.forEach((values, at) => assert.match(outcomes[accepted.length + at].stderr ?? "", /headless_search_keep_warm_invalid: /u, String(values)));
  assert.equal(outcomes[accepted.length + 3].stderr.includes("77.5"), false, "the refused value is echoed");
  await t.test("the commented example starts on its own", async () => {
    const [, example] = (await readFile(".env.server.example", "utf8")).match(/^# OBSIDIAN_HEADLESS_SEARCH_KEEP_WARM_SECONDS=(.*)$/mu);
    assert.equal(await warmMs([example]), Number(example) * 1000);
  });

  const corpus = path.join(scratch, "keep-warm");
  const clockFile = path.join(scratch, "keep-warm-clock.txt");
  await writeIndexCorpus(corpus, ["Warm"], 4, 10);
  await mkdir(path.join(corpus, "Held"));
  await writeFile(path.join(corpus, "Held", "Note.md"), "heldword\n");
  const options = {
    vaultPath: corpus,
    preload: workerClock,
    env: { LEXICAL_CLOCK_FILE: clockFile, LEXICAL_GATE_DIR: path.join(corpus, "Held"), OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true",
      OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: "60", OBSIDIAN_HEADLESS_SEARCH_KEEP_WARM_SECONDS: "59" },
  };
  await t.test("the semantic worker outlives the gap between two maintenance searches", async () => {
    await withClient(async () => {
      const call = workerControl(clockFile);
      const { threads: [thread] } = await call("gated");
      // The first maintenance search takes 2 seconds: the next one comes 61 seconds after the semantic job was sent.
      await call("advance", { ms: 2_000 });
      await call("release", { thread });
      for (let round = 1; round <= 3; round++) {
        await call("timer", { name: "warmHeadlessSearch", armed: round });
        const { workers, semantic } = await call("workers");
        assert.deepEqual(workers.map(({ jobs, stopRequested }) => ({ jobs, stopRequested })), [{ jobs: round, stopRequested: false }]);
        assert.deepEqual(semantic.map(({ stopRequested }) => stopRequested), [false], "the semantic worker stopped between two maintenance searches");
        await call("advance", { ms: 59_000 });
      }
    }, options);
  });

  await t.test("two clients that arrive during the maintenance search go first and keep its worker", async () => {
    await withClient(async client => {
      const call = workerControl(clockFile);
      const { threads: [thread] } = await call("gated");
      const clients = Promise.all([1, 2].map(() => good(client, { query: "budgetword", mode: "ranked", searchInPath: "Warm" })));
      // The maintenance search and both clients have started; its read is still held.
      await Promise.race([call("timer", { name: "expireSearchDeadline", armed: 3 }), clients]);
      const { workers: [maintenance] } = await call("workers");
      assert.equal(maintenance.stop, 1, "the maintenance search was not cancelled");
      await call("release", { thread });
      for (const { totalFilesFound } of await clients) assert.equal(totalFilesFound, 4);
      const { workers: [kept] } = await call("workers");
      assert.deepEqual([kept.thread, kept.stopRequested], [thread, false], "the maintenance worker was lost");
    }, options);
  });
});

test("a ranked index above the budget evicts the least recently used indexes of other notes without changing results", async () => {
  // Each folder's estimated indexes fit the test budget alone, not together.
  const corpus = path.join(scratch, "index-eviction");
  const counters = path.join(scratch, "index-eviction-counters");
  await mkdir(counters, { recursive: true });
  const notes = 40;
  await writeIndexCorpus(corpus, ["Alpha", "Beta"], notes, 300);
  const queries = [
    { query: "budgetword sharedword", mode: "ranked", pageSize: 100, searchInPath: "Alpha" },
    { query: "budgetword sharedword", mode: "ranked", pageSize: 100, searchInPath: "Beta" },
    { query: "budgetword sharedword", mode: "ranked", pageSize: 100 },
  ];
  // Reference: a worker that caches no index ranks every note from scratch.
  const expected = await withClient(async client => {
    const prints = [];
    for (const args of queries) prints.push(fingerprint(await good(client, args)));
    return prints;
  }, { vaultPath: corpus, preload: indexBudgetHook, env: { LEXICAL_INDEX_BUDGET_TEST_BYTES: "0" } });
  await withClient(async client => {
    const [alpha, beta, global] = queries;
    const run = async (args, retokenized, message) => {
      const before = tokenizationsByThread(counters);
      const result = await good(client, args);
      assert.equal(fingerprint(result), expected[queries.indexOf(args)], JSON.stringify(args));
      const count = tokenizedSince(counters, before);
      if (retokenized !== undefined) assert.equal(count, retokenized, message);
      return count;
    };
    await run(alpha, notes * 4);
    await run(beta, notes * 4);
    await run(beta, 0, "the indexes of the previous folder stayed pinned");
    await run(alpha);
    await run(alpha, 0, "a folder was not reused after its first read");

    // A scope above the budget keeps its cached part instead of cycling.
    await run(global);
    const warm = await run(global);
    assert.ok(warm > 0 && warm < notes * 8, `a warm global search retokenized ${warm} fields`);
    assert.equal(await run(global), warm);

    // An edited note loses its cached index; only that note is retokenized.
    await run(beta);
    await run(beta, 0);
    const original = (await good(client, beta)).results.find(hit => hit.path === "Beta/Note 1.md");
    const edited = path.join(corpus, "Beta", "Note 1.md");
    const text = await readFile(edited, "utf8");
    await writeFile(edited, text.replace("sharedword", "editedword"), "utf8");
    await utimes(edited, new Date("2025-03-01"), new Date("2025-03-01"));
    const before = tokenizationsByThread(counters);
    const changed = await good(client, { ...beta, query: "editedword" });
    assert.deepEqual(changed.results.map(hit => hit.path), ["Beta/Note 1.md"]);
    assert.equal(tokenizedSince(counters, before), 4);
    const shared = (await good(client, beta)).results.find(hit => hit.path === "Beta/Note 1.md");
    assert.ok(shared.matchCount < original.matchCount, JSON.stringify([shared, original]));

    // Overlapping searches rank exactly as sequential ones.
    await writeFile(edited, text, "utf8");
    await utimes(edited, new Date("2025-04-01"), new Date("2025-04-01"));
    const pair = await Promise.all([good(client, global), good(client, alpha)]);
    assert.deepEqual(pair.map(fingerprint), [expected[2], expected[0]]);
  }, {
    vaultPath: corpus,
    preload: [tokenizeCounter, indexBudgetHook],
    env: { LEXICAL_TOKENIZE_COUNTER_DIR: counters, LEXICAL_INDEX_BUDGET_TEST_BYTES: String(320 * 1024) },
  });
});

test("an index whose note becomes unreadable is not retained by the ranked index array", async () => {
  // #421: after a failed read the cache forgot 16 notes of 32,000 terms, but the
  // index array of the last ranked search still pinned their indexes. (Keeping
  // 16 notes matches FILE_READ_CONCURRENCY so one failed round forgets all 16,
  // while 32,000 terms keeps compact indexes + text well above the 12 MiB bar.)
  const corpus = path.join(scratch, "index-release");
  const probes = path.join(scratch, "index-release-heap.txt");
  const notes = 16;
  await writeIndexCorpus(corpus, ["Pinned"], notes, 32_000);
  await mkdir(path.join(corpus, "Elsewhere"), { recursive: true });
  await writeFile(path.join(corpus, "Elsewhere", "Note.md"), "heldword\n", "utf8");
  await utimes(path.join(corpus, "Elsewhere", "Note.md"), new Date("2025-04-01"), new Date("2025-04-01"));
  // Heap of each search worker after a full GC, taken when the next job arrives.
  const preload = await preloadScript("index-release-heap", `
    import { appendFileSync } from "node:fs";
    import v8 from "node:v8";
    import vm from "node:vm";
    import { isMainThread, parentPort, threadId, workerData } from "node:worker_threads";
    if (!isMainThread && typeof workerData?.indexBudgetBytes === "number") {
      v8.setFlagsFromString("--expose-gc");
      const gc = vm.runInNewContext("gc");
      parentPort.on("message", () => {
        for (let i = 0; i < 4; i++) gc();
        const stats = v8.getHeapStatistics();
        appendFileSync(process.env.INDEX_RELEASE_HEAP_FILE, threadId + " " + (stats.used_heap_size + stats.external_memory) + "\\n");
      });
    }
  `);
  const heaps = async () => (await readFile(probes, "utf8")).trim().split("\n").map(line => line.split(" ").map(Number));
  await withClient(async client => {
    const ranked = { query: "budgetword", mode: "ranked", searchInPath: "Pinned", freshRead: true };
    const exact = { query: "heldword", searchInPath: "Elsewhere" };
    // The exact search is warm before the failure: its later runs read nothing new.
    // A ranked search of that note runs the ranked code once before the baseline.
    assert.equal((await good(client, exact)).totalFilesFound, 1);
    assert.equal((await good(client, { ...exact, mode: "ranked" })).totalFilesFound, 1);
    assert.equal((await good(client, ranked)).totalFilesFound, notes);
    assert.equal((await good(client, ranked)).totalFilesFound, notes);
    for (let note = 0; note < notes; note++) {
      const file = path.join(corpus, "Pinned", `Note ${note}.md`);
      await writeFile(file, Buffer.from([255, 254]));
      await utimes(file, new Date("2025-05-01"), new Date("2025-05-01"));
    }
    await refused(client, ranked, "SERVICE_UNAVAILABLE", "headless_search_scope_unreadable_note");
    // Warm exact searches elsewhere do not touch the ranked index array.
    for (let i = 0; i < 3; i++) assert.equal((await good(client, exact)).totalFilesFound, 1);
  }, { vaultPath: corpus, preload, env: { INDEX_RELEASE_HEAP_FILE: probes } });
  const samples = await heaps();
  assert.equal(new Set(samples.map(([thread]) => thread)).size, 1, "every search ran on the primary worker");
  // Heaps when each job arrives: exact, ranked elsewhere, ranked, ranked, failed ranked, then three exact.
  assert.equal(samples.length, 8);
  const [, , before, , indexed, , , last] = samples.map(([, heap]) => heap);
  const MiB = bytes => (bytes / 1024 / 1024).toFixed(2) + " MiB";
  assert.ok(indexed - before > 12 * 1024 * 1024, "the indexes were not built: " + MiB(indexed - before));
  // About 3.7 MiB stay after the first large read whatever the number of terms (4,000 to 32,000): not indexes.
  assert.ok(last - before < Math.min(6 * 1024 * 1024, (indexed - before) / 3),
    "the forgotten indexes are still retained: " + MiB(last - before) + " of " + MiB(indexed - before));
});
