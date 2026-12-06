import assert from "node:assert/strict";
import { test } from "node:test";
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

test("live: the global deadline marks an interrupted file scan as partial", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const secondReadStarted = Promise.withResolvers();
  const secondRead = Promise.withResolvers();
  let reads = 0;
  const resultPromise = processObsidianGlobalSearch(
    schema.parse({ query: "needle" }), context, {
      async searchSimple() { return largeVault; },
      async getFileContent() {
        if (++reads !== 2) return syntheticNote;
        secondReadStarted.resolve();
        return secondRead.promise;
      },
    }, undefined, undefined, 250,
  );
  await secondReadStarted.promise;
  t.mock.timers.tick(250);
  secondRead.resolve(syntheticNote);
  const result = await resultPromise;
  t.diagnostic(JSON.stringify({ reads, files: result.totalFilesFound, coverage: result.coverage }));
  assert.equal(result.coverage?.partial, true);
  assert.equal(result.coverage.reason, "time_budget");
  assert.equal(result.coverage.candidatesScanned, 1);
  assert.equal(result.coverage.candidatesKnown, 1_200);
  assert.equal(result.totalFilesFound, 1);
  assert.equal(result.totalMatchesFound, 2);
  assert.equal(reads, 2);
  assert.match(result.message, /Partial results/);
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
