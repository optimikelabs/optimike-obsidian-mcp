import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
process.env.NODE_ENV = "test";
process.env.MCP_LOG_LEVEL = "error";
process.env.OBSIDIAN_RUNTIME_MODE = "live";
process.env.OBSIDIAN_API_KEY = "hermetic-fixture";
process.env.OBSIDIAN_BASE_URL = "http://127.0.0.1:1";
process.env.OBSIDIAN_API_SEARCH_TIMEOUT_MS = "100";
const { processObsidianListNotes, ObsidianListNotesInputSchema } = await import(
  "../dist/mcp-server/tools/obsidianListNotesTool/logic.js"
);
const { processObsidianGlobalSearch, ObsidianGlobalSearchInputSchemaShape } =
  await import("../dist/mcp-server/tools/obsidianGlobalSearchTool/logic.js");
const { registerObsidianGlobalSearchTool } =
  await import("../dist/mcp-server/tools/obsidianGlobalSearchTool/registration.js");
const { installMcpToolPublicErrorBoundary } =
  await import("../dist/mcp-server/toolErrorBoundary.js");
const { BackendVaultAdapter } =
  await import("../dist/services/externalReferences/backendVaultAdapter.js");
const { z } = await import("zod/v3");
const schema = z.object(ObsidianGlobalSearchInputSchemaShape);
const context = {
  requestId: "reliability-retrieval",
  timestamp: new Date().toISOString(),
};
const files = new Map([
  ["Parent/Child/VNext.md", "VNext VNext vnext\nLiteral [term]"],
  ["Other/VNext.md", "VNext\n"],
  ["Parent/NoHit.md", "nothing"],
  ["ParentSibling/VNext.md", "VNext"],
]);
const entries = [...files].map(([path, content]) => ({
  path,
  content,
  mtime: 1700000000000,
  ctime: 1700000000000,
}));
const clean = (value) => value.replace(/^\/+|\/+$/g, "");
const live = {
  async listFiles(dir) {
    const prefix = clean(dir) ? clean(dir) + "/" : "";
    return [
      ...new Set(
        [...files.keys()]
          .filter((p) => p.startsWith(prefix))
          .map((p) => {
            const parts = p.slice(prefix.length).split("/");
            return parts.length > 1 ? parts[0] + "/" : parts[0];
          }),
      ),
    ];
  },
  async searchSimple(query) {
    return [...files]
      .filter(([, text]) => text.toLowerCase().includes(query.toLowerCase()))
      .map(([filename]) => ({
        filename,
        matches: [{ context: "API candidate" }],
      }));
  },
  async getFileContent(p) {
    return {
      content: files.get(clean(p)),
      stat: { mtime: 1700000000000, ctime: 1700000000000 },
    };
  },
};
const cache = {
  isReady: () => true,
  getEntriesByPrefix(prefix) {
    const p = clean(prefix);
    return entries.filter(
      (e) => !p || e.path.startsWith(p + "/") || e.path === p,
    );
  },
  async getEntry(p) {
    return entries.find((e) => e.path === clean(p));
  },
};
for (const mode of ["live", "cache"]) {
  test(`${mode}: F1 filtered recursion reaches descendants and respects depth/extensions`, async () => {
    const list = (opts) =>
      processObsidianListNotes(
        ObsidianListNotesInputSchema.parse({
          dirPath: "/",
          responseMode: "compact",
          nameRegexFilter: "VNext",
          ...opts,
        }),
        context,
        mode === "live" ? live : undefined,
        cache,
      );
    assert.deepEqual(
      (await list({})).entries
        .filter((e) => e.type === "file")
        .map((e) => e.path)
        .sort(),
      [...files.keys()].filter((p) => p.endsWith("VNext.md")).sort(),
    );
    assert.equal((await list({ recursionDepth: 0 })).totalEntries, 0);
    assert.equal(
      (await list({ fileExtensionFilter: [".txt"] })).totalEntries,
      0,
    );
    const limited = await list({ dirPath: "Parent", recursionDepth: 1 });
    assert.deepEqual(
      limited.entries.filter((e) => e.type === "file").map((e) => e.path),
      ["Parent/Child/VNext.md"],
    );
  });
  test(`${mode}: F2 regex, literal, case and path semantics`, async () => {
    const search = (opts) =>
      processObsidianGlobalSearch(
        schema.parse({
          query: "V[N]ext",
          useRegex: true,
          searchInPath: "Parent",
          ...opts,
        }),
        context,
        mode === "live" ? live : undefined,
        cache,
      );
    const regex = await search({});
    assert.equal(regex.totalFilesFound, 1);
    assert.equal(regex.totalMatchesFound, 3);
    assert.equal((await search({ caseSensitive: true })).totalMatchesFound, 2);
    assert.equal(
      (await search({ query: "[term]", useRegex: false })).totalMatchesFound,
      1,
    );
    assert.equal(
      (await search({ query: "vnext", useRegex: false, caseSensitive: true }))
        .totalMatchesFound,
      1,
    );
    await assert.rejects(
      search({ query: "[" }),
      (e) => e.code === "VALIDATION_ERROR",
    );
  });
}

for (const mode of ["live", "cache"]) {
  test(`${mode}: F3 compact counts are independent of snippets and off-page payload is bounded`, async () => {
    const search = (opts) =>
      processObsidianGlobalSearch(
        schema.parse({
          query: "VNext",
          pageSize: 1,
          page: 2,
          responseMode: "compact",
          ...opts,
        }),
        context,
        mode === "live" ? live : undefined,
        cache,
      );
    const one = await search({ maxMatchesPerFile: 1 });
    const many = await search({ maxMatchesPerFile: 20 });
    assert.equal(one.results[0].matchCount, 3);
    assert.deepEqual(one.results, many.results);
    assert.equal(one.alsoFoundInFiles, undefined);
    assert.equal(one.hasMore, true);
    assert.equal(one.nextPage, 3);
    const detailed = await search({
      responseMode: "detailed",
      maxMatchesPerFile: 1,
    });
    assert.equal(detailed.results[0].matchCount, 3);
    assert.equal(detailed.results[0].returnedMatchCount, 1);
    assert.ok(detailed.alsoFoundInFiles.every((p) => p.includes("/")));
    assert.equal((await search({ page: 4 })).hasMore, false);
  });
}

test("live: an empty regex search explains that ^ and $ match the whole note, and how to match lines", async () => {
  const search = (query, { useRegex = true, api = live } = {}) =>
    processObsidianGlobalSearch(schema.parse({ query, useRegex }), context, api, cache);
  const hint = /not of each line/;
  for (const query of ["^Literal", "vnext vnext$", "(absent|^Literal)"]) {
    const result = await search(query);
    assert.equal(result.totalMatchesFound, 0, query);
    assert.deepEqual(result.results, [], query);
    assert.match(result.message, hint, query);
  }
  const [, start, end] = (await search("^Literal")).message.match(/write (\S+) instead of \^ and (\S+) instead of \$/);
  assert.equal((await search(`${start}Literal`)).totalMatchesFound, 1);
  assert.equal((await search(`vnext vnext${end}`)).totalMatchesFound, 1);

  for (const query of ["^VNext", "[^a-z]absent", "absent\\$", "absent", `${start}absent${end}`]) {
    assert.doesNotMatch((await search(query)).message, hint, query);
  }
  assert.doesNotMatch((await search("^Literal", { useRegex: false })).message, hint);
  // The cache matches the anchors at each line.
  assert.equal((await search("^Literal", { api: null })).totalMatchesFound, 1);
  assert.doesNotMatch((await search("^absent", { api: null })).message, hint);
});

for (const options of [
  { useRegex: true, query: "V[N]ext" },
  { caseSensitive: true, query: "VNext" },
]) {
  test(
    "stalled live enumeration falls back within the search deadline: " +
      JSON.stringify(options),
    { timeout: 6000 },
    async () => {
      const pending = [];
      let calls = 0;
      const stalled = {
        ...live,
        listFiles() {
          calls++;
          return new Promise((resolve) => pending.push(resolve));
        },
        async getFileContent() {
          assert.fail("expired live enumeration must not read files");
        },
      };
      const started = performance.now();
      const result = await processObsidianGlobalSearch(
        schema.parse({ ...options, searchInPath: "Parent" }),
        context,
        stalled,
        cache,
      );
      assert.equal(result.totalFilesFound, 1);
      assert.ok(performance.now() - started < 5000);
      assert.equal(calls, 2);
      for (const resolve of pending) resolve(["LateDirectory/"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(
        calls,
        2,
        "expired attempts must not continue traversing late replies",
      );
    },
  );
}

const largeVault = Array.from({ length: 1_200 }, (_, i) => ({
  filename: `Synthetic/Note-${String(i).padStart(4, "0")}.md`,
}));
const syntheticNote = {
  content: "synthetic needle, then another needle",
  stat: { mtime: 1700000000000, ctime: 1700000000000 },
};

// Lets every pending promise continuation run; setImmediate is never mocked here.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("live: the global deadline keeps partial live results even when a cache is ready", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const secondReadStarted = Promise.withResolvers();
  const secondRead = Promise.withResolvers();
  let reads = 0;
  const resultPromise = processObsidianGlobalSearch(
    schema.parse({ query: "needle" }), context, {
      async searchSimple() { return largeVault; },
      async getFileContent() {
        // Notes are read in parallel: only the first one is delivered in time.
        if (++reads === 1) return syntheticNote;
        secondReadStarted.resolve();
        return secondRead.promise;
      },
    }, syntheticCache(5, () => "needle"), undefined, 250,
  );
  await secondReadStarted.promise;
  await settle();
  t.mock.timers.tick(200);
  await settle();
  const started = reads;
  t.mock.timers.tick(50);
  secondRead.resolve(syntheticNote);
  const result = await resultPromise;
  t.diagnostic(JSON.stringify({ reads, files: result.totalFilesFound, coverage: result.coverage }));
  assert.equal(result.source, "live");
  assert.equal(result.coverage?.partial, true);
  assert.equal(result.coverage.reason, "time_budget");
  assert.equal(result.coverage.candidatesScanned, 1);
  assert.equal(result.coverage.candidatesKnown, 1_200);
  assert.equal(result.totalFilesFound, 1);
  assert.equal(result.totalMatchesFound, 2);
  assert.equal(reads, started, "no read may start after the deadline");
  assert.match(result.message, /Partial results/);
});

const never = () => new Promise(() => {});
for (const [stall, service] of [
  ["candidate discovery", { searchSimple: never, getFileContent: never }],
  ["the first note read", { searchSimple: async () => largeVault, getFileContent: never }],
]) {
  test(`live: a stall in ${stall} leaves time to search a ready cache`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const search = processObsidianGlobalSearch(
      schema.parse({ query: "needle" }), context, service,
      syntheticCache(3, (i) => i === 2 ? "needle" : "other"), undefined, 400,
    );
    await settle();
    // Three quarters of the budget, then the rest: the cache must answer in between.
    t.mock.timers.tick(300);
    await settle();
    t.mock.timers.tick(100);
    const result = await search;
    assert.equal(result.source, "shared-cache");
    assert.equal(result.coverage, undefined);
    assert.deepEqual(result.results.map(({ path }) => path), ["Synthetic/Note-2.md"]);
  });
}

test("live: distinguish an unreadable result set from a complete search with no candidates", async () => {
  const params = schema.parse({ query: "needle" });
  const service = {
    async searchSimple() { return [{ filename: "Gone.md" }]; },
    async getFileContent() { throw new Error("unreadable"); },
  };
  await assert.rejects(processObsidianGlobalSearch(params, context, service), {
    code: "SERVICE_UNAVAILABLE",
  });
  const empty = await processObsidianGlobalSearch(params, context, live);
  assert.equal(empty.success, true);
  assert.equal(empty.totalFilesFound, 0);
  assert.equal(empty.coverage, undefined);
});

test("live: a first read delivered after the live window goes to the cache even if the timer has not fired", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let reads = 0;
  const result = await processObsidianGlobalSearch(
    schema.parse({ query: "needle" }), context, {
      async searchSimple() { return largeVault; },
      async getFileContent() {
        assert.equal(++reads, 1, "no live read may start once the window is over");
        now = 30_500; // the event loop was blocked past the window
        return { ...syntheticNote, content: "other" };
      },
    }, syntheticCache(3, (i) => i === 2 ? "needle" : "other"),
  );
  assert.equal(result.source, "shared-cache");
  assert.equal(result.coverage, undefined);
  assert.deepEqual(result.results.map(({ path }) => path), ["Synthetic/Note-2.md"]);
});

for (const mode of ["live", "cache"]) {
  test(`${mode}: a note excluded by date does not count as examined`, async () => {
    const old = { path: "Old.md", content: "needle", mtime: 1_000, ctime: 1_000 };
    const recent = { path: "Recent.md", content: "needle", mtime: 1_700_000_000_000, ctime: 1_700_000_000_000 };
    const search = (notes) => processObsidianGlobalSearch(
      schema.parse({ query: "needle", modified_since: "2020-01-01T00:00:00Z" }), context,
      mode === "live" ? {
        async searchSimple() { return notes.map(({ path }) => ({ filename: path })); },
        async getFileContent(path) {
          if (path === recent.path) throw new Error("unreadable");
          return { content: old.content, stat: old };
        },
      } : undefined,
      mode === "live" ? undefined : {
        isReady: () => true,
        getEntriesByPrefix: () => notes,
        async getEntry(path) { return path === recent.path ? undefined : old; },
      },
    );
    await assert.rejects(search([old, recent]), { code: "SERVICE_UNAVAILABLE" });
    const allExcluded = await search([old]);
    assert.equal(allExcluded.totalFilesFound, 0);
    assert.equal(allExcluded.coverage, undefined, "a filter that excludes every note is a complete search");
  });
}

test("live: a deadline reached with only unreadable candidates is an error, not an empty result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const search = processObsidianGlobalSearch(
    schema.parse({ query: "needle" }), context, {
      async searchSimple() { return largeVault; },
      async getFileContent() {
        if (++reads === 1) throw new Error("unreadable");
        return never();
      },
    }, undefined, undefined, 250,
  );
  const refused = assert.rejects(search, { code: "TIMEOUT" });
  await settle();
  assert.ok(reads > 1);
  t.mock.timers.tick(250);
  await refused;
});

test("MCP: a search that expires before examining a note returns a public timeout error", async (t) => {
  const server = new McpServer({ name: "search-deadline-fixture", version: "1" });
  installMcpToolPublicErrorBoundary(server);
  const started = Promise.withResolvers();
  await registerObsidianGlobalSearchTool(server, {
    searchSimple() { started.resolve(); return never(); },
  }, undefined);
  const client = new Client({ name: "search-deadline-fixture", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const call = client.callTool({ name: "obsidian_global_search", arguments: { query: "needle" } });
    await started.promise;
    t.mock.timers.tick(40_000);
    const result = await call;
    assert.equal(result.isError, true);
    const { error } = JSON.parse(result.content[0].text);
    assert.equal(error.code, "TIMEOUT");
    assert.equal(error.details.reasonCode, "global_search_timeout");
    assert.match(error.message, /no note was examined/i);
  } finally {
    t.mock.timers.reset();
    await client.close();
    await server.close();
  }
});

test("live: a broad query reports the candidate ceiling while a narrow query stays complete", async (t) => {
  let reads = 0;
  const search = (searchInPath) => processObsidianGlobalSearch(
    schema.parse({ query: "needle", searchInPath }), context, {
      async searchSimple() {
        return [...largeVault, { filename: "Narrow/A.md" }, { filename: "Narrow/B.md" }];
      },
      async getFileContent() { reads++; return syntheticNote; },
    }, undefined,
  );
  const complete = await search("Narrow");
  assert.equal(complete.coverage, undefined);
  assert.deepEqual(complete.results.map(({ path, matchCount }) => [path, matchCount]),
    [["Narrow/A.md", 2], ["Narrow/B.md", 2]]);
  assert.equal(complete.totalMatchesFound, 4);
  assert.equal(reads, 2);
  reads = 0;
  const broad = await search();
  t.diagnostic(JSON.stringify({ reads, files: broad.totalFilesFound, coverage: broad.coverage }));
  assert.equal(broad.coverage?.partial, true);
  assert.equal(broad.coverage.reason, "candidate_limit");
  assert.equal(broad.coverage.candidatesScanned, 1_000);
  assert.equal(broad.coverage.candidatesKnown, 1_202);
  assert.equal(reads, 1_000);
  assert.equal(broad.totalFilesFound, 1_000);
});

test("live: notes are read in parallel within a bound, and results do not depend on the order of the answers", async () => {
  const notes = Array.from({ length: 40 }, (_, i) => ({ filename: `Note-${i}.md`, stat: { mtime: i % 7, ctime: 0 } }));
  let active = 0;
  let most = 0;
  const pending = [];
  const search = processObsidianGlobalSearch(schema.parse({ query: "needle" }), context, {
    async searchSimple() { return notes; },
    async getFileContent(path) {
      most = Math.max(most, ++active);
      const { promise, resolve } = Promise.withResolvers();
      pending.push(resolve);
      await promise;
      active--;
      return { content: "needle", stat: notes.find(({ filename }) => filename === path).stat };
    },
  });
  // Always answer the latest request first.
  for (let answered = 0; answered < notes.length; answered++) {
    await settle();
    pending.pop()();
  }
  const { results } = await search;
  assert.ok(most > 1 && most <= 8, `${most} reads at once`);
  assert.deepEqual(results.map(({ path }) => path), notes
    .toSorted((a, b) => b.stat.mtime - a.stat.mtime || (a.filename < b.filename ? -1 : 1))
    .map(({ filename }) => filename));
});

function syntheticCache(size, contentFor) {
  const entries = Array.from({ length: size }, (_, i) => ({
    path: `Synthetic/Note-${i}.md`,
    ...syntheticNote.stat,
    content: contentFor(i),
  }));
  const byPath = new Map(entries.map(entry => [entry.path, entry]));
  return {
    isReady: () => true,
    getEntriesByPrefix: () => entries,
    async getEntry(path) { return byPath.get(path); },
  };
}

function inventoryAdapter(runtimeMode, obsidianService, cacheService) {
  return new BackendVaultAdapter(async (name, args) => {
    let response;
    switch (name) {
      case "obsidian_runtime_status":
        response = { runtimeMode };
        break;
      case "obsidian_runtime_maintenance":
        response = { sharedCache: { status: "ready" } };
        break;
      case "obsidian_global_search":
        response = await processObsidianGlobalSearch(
          schema.parse(args), context, obsidianService, cacheService,
        );
        break;
      default:
        assert.fail(`unexpected inventory request: ${name}`);
    }
    return { content: [{ type: "text", text: JSON.stringify(response) }] };
  });
}

test("external move: a partial shared-cache page cannot authorize an inventory", async () => {
  const backend = inventoryAdapter("headless-filesystem", undefined,
    syntheticCache(1_200, () => "link to file:///ext/source.pdf"));
  await backend.refreshInventory();
  await assert.rejects(backend.searchPaths("file:///ext/source.pdf", "", false),
    /external-move inventory.*partial/i);
});

test("external move: complete shared-cache results use vault-relative paths", async () => {
  const cachedNote = {
    path: "/Synthetic/Reference.md",
    ...syntheticNote.stat,
    content: "link to file:///ext/source.pdf",
  };
  const backend = inventoryAdapter("headless-filesystem", undefined, {
    isReady: () => true,
    getEntriesByPrefix: () => [cachedNote],
    async getEntry(path) { return path === cachedNote.path ? cachedNote : undefined; },
  });
  await backend.refreshInventory();
  assert.deepEqual(await backend.searchPaths("file:///ext/source.pdf", "", false),
    ["Synthetic/Reference.md"]);
});

for (const size of [1, 2]) {
  test(`external move: one unreadable note blocks an inventory of ${size}`, async () => {
    const fixture = syntheticCache(size, () => "link to file:///ext/source.pdf");
    const backend = inventoryAdapter("headless-filesystem", undefined, {
      ...fixture,
      async getEntry(path) {
        return path === "Synthetic/Note-0.md" ? undefined : fixture.getEntry(path);
      },
    });
    await backend.refreshInventory();
    await assert.rejects(backend.searchPaths("file:///ext/source.pdf", "", false),
      size === 1 ? { code: "SERVICE_UNAVAILABLE" } : /external-move inventory.*partial/i);
  });
}

test("external move: live inventory accepts complete REST results and refuses cache results", async () => {
  const fixture = syntheticCache(101, () => "link to file:///ext/source.pdf");
  const search = "file:///ext/source.pdf";
  const rest = {
    async searchSimple() {
      return fixture.getEntriesByPrefix().map(({ path }) => ({ filename: path }));
    },
    async getFileContent(path) {
      return { content: (await fixture.getEntry(path)).content, stat: syntheticNote.stat };
    },
  };
  const backend = inventoryAdapter("live", rest);
  await backend.refreshInventory();
  assert.deepEqual(await backend.searchPaths(search, "", false),
    fixture.getEntriesByPrefix().map(({ path }) => path).sort((a, b) => a.localeCompare(b)));

  const fallback = inventoryAdapter("live", {
    ...rest,
    async searchSimple() { throw new Error("REST unavailable"); },
  }, fixture);
  await fallback.refreshInventory();
  await assert.rejects(fallback.searchPaths(search, "", false), /requires the live Obsidian API/);
});

test("cache: sparse regex and case-sensitive matches beyond the first thousand are complete", async () => {
  const fixture = syntheticCache(5_001, i => i === 5_000 ? "Rare needle" : "rare needle");
  for (const options of [{ useRegex: true, query: "Rare n[e]edle" }, { query: "Rare needle" }]) {
    const result = await processObsidianGlobalSearch(
      schema.parse({ ...options, caseSensitive: true }), context, undefined, fixture,
    );
    assert.equal(result.coverage, undefined);
    assert.deepEqual(result.results.map(({ path }) => path), ["Synthetic/Note-5000.md"]);
    assert.equal(result.totalMatchesFound, 1);
  }
});

test("cache: an empty or failed cache can rebuild on the next search", async () => {
  for (const status of ["empty", "error"]) {
    let ready = false;
    const fixture = {
      ...syntheticCache(1, () => "recovered needle"),
      isReady: () => ready,
      getReadinessStatus: () => ready ? "ready" : status,
      getStats: () => ({ status }),
      async buildVaultCache() { ready = true; },
      async waitUntilReady() { return ready; },
    };
    const result = await processObsidianGlobalSearch(
      schema.parse({ query: "needle" }), context, undefined, fixture,
    );
    assert.equal(result.coverage, undefined);
    assert.deepEqual(result.results.map(({ path }) => path), ["Synthetic/Note-0.md"]);
  }
});

test("cache: a stalled rebuild does not keep a search past its deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const buildStarted = Promise.withResolvers();
  const build = Promise.withResolvers();
  const fixture = {
    isReady: () => false,
    getReadinessStatus: () => "empty",
    buildVaultCache() {
      buildStarted.resolve();
      return build.promise;
    },
  };
  const search = processObsidianGlobalSearch(
    schema.parse({ query: "needle" }), context, undefined, fixture, undefined, 250,
  );
  await Promise.race([buildStarted.promise, search]);
  t.mock.timers.tick(250);
  try {
    await assert.rejects(search, { code: "TIMEOUT" });
  } finally {
    build.resolve();
  }
});
