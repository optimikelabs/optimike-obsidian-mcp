import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { appendFile, copyFile, link, mkdir, mkdtemp, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

// Synthetic vault and Smart Connections v3 index with block (section) vectors.
const root = await mkdtemp(path.join(os.tmpdir(), "semantic-sections-"));
const source = path.join(root, ".smart-env");
const dbPath = path.join(root, "cache.sqlite");
let embedRequests = 0;
const http = createServer(async (req, res) => {
  for await (const chunk of req) void chunk;
  embedRequests += 1;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ embeddings: [[1, 0, 0, 0]] }));
});
await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
Object.assign(process.env, {
  NODE_ENV: "test",
  OBSIDIAN_RUNTIME_MODE: process.env.TEST_SEMANTIC_RUNTIME_MODE ?? "headless-readonly",
  OBSIDIAN_VAULT: root,
  SMART_ENV_DIR: source,
  OBSIDIAN_SHARED_CACHE_DB_PATH: dbPath,
  SMART_ENV_CACHE_TTL_MS: "0",
  SEMANTIC_SEARCH_PREWARM: "false",
  ENABLE_QUERY_EMBEDDING: "true",
  MCP_LOG_LEVEL: "error",
  QUERY_EMBEDDER: "auto",
  OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Explicit/**",
});
delete process.env.QUERY_EMBEDDER_MODEL;
delete process.env.OLLAMA_BASE_URL;

const { MAX_NOTE_BYTES } = await import("../dist/services/headlessVaultFilesystem.js");
const { smartTextHash } = await import("../dist/services/smartEnvV3.js");
const { SemanticCacheService, getSemanticCacheService } = await import(
  "../dist/services/semanticCache.js"
);
const { registerSemanticSearchTool } = await import(
  "../dist/mcp-server/tools/semanticSearchTool/registration.js"
);

const model = { provider_key: "ollama", model_key: "fixture-embed", dims: 4 };
const fingerprint = `mf_${smartTextHash(
  JSON.stringify({ provider_key: "ollama", model_key: "fixture-embed", dimensions: 4, max_tokens: 0 }),
)}`;
const alpha = [
  "---",
  "tags: [keep]",
  "---",
  "# Alpha",
  "Intro paragraph.",
  "",
  "## Target",
  "The answer is in this paragraph.",
  "It spans two lines.",
].join("\n");
const beta = ["# Beta", "Close, in another folder."].join("\n");
const vectorTime = Date.UTC(2025, 0, 1);
const span = (text, start, end) => text.split("\n").slice(start - 1, end).join("\n");
const block = (text, start, end, fileIndex) => ({
  lines: [start, end],
  last_read: { hash: smartTextHash(span(text, start, end)) },
  embedding: {
    default: {
      [fingerprint]: {
        file: fingerprint,
        file_i: fileIndex,
        at: vectorTime + 500,
        read_hash: smartTextHash(span(text, start, end)),
      },
    },
  },
});
const record = (notePath, text, fileIndex, tags, blocks_data) =>
  `"smart_sources:${notePath}": ` +
  JSON.stringify({
    path: notePath,
    last_read: { hash: smartTextHash(text) },
    metadata: tags ? { tags } : {},
    embedding: { default: { [fingerprint]: { file: fingerprint, file_i: fileIndex, at: vectorTime, read_hash: smartTextHash(text) } } },
    blocks_data,
  });
const floats = (rows) => {
  const buffer = Buffer.alloc(rows.length * 16);
  rows.flat().forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
};

await mkdir(path.join(root, "Notes"), { recursive: true });
await mkdir(path.join(root, "Other"));
await mkdir(path.join(source, "embedding_models"), { recursive: true });
await mkdir(path.join(source, "smart_sources"));
await mkdir(path.join(source, "smart_blocks"));
await writeFile(path.join(root, "Notes", "Alpha.md"), alpha, "utf8");
await writeFile(path.join(root, "Other", "Beta.md"), beta, "utf8");
for (const file of ["Notes/Alpha.md", "Other/Beta.md"])
  await utimes(path.join(root, file), vectorTime / 1000, vectorTime / 1000);
await writeFile(
  path.join(source, "smart_env.json"),
  JSON.stringify({ embedding_models: { default_model_key: "ollama#fixture" } }),
  "utf8",
);
await writeFile(
  path.join(source, "embedding_models", "embedding_models.ajson"),
  '"embedding_models:ollama#fixture": ' +
    JSON.stringify({ ...model, host: `http://127.0.0.1:${http.address().port}` }),
  "utf8",
);
await writeFile(
  path.join(source, "smart_sources", "smart_sources.ajson"),
  [
    record("Notes/Alpha.md", alpha, 0, ["#keep"], {
      "#---frontmatter---": block(alpha, 1, 3, 0),
      "#Alpha": block(alpha, 4, 6, 1),
      "#Alpha##Target": block(alpha, 7, 9, 2),
    }),
    record("Other/Beta.md", beta, 1, undefined, { "#Beta": block(beta, 1, 2, 3) }),
  ].join(",\n"),
  "utf8",
);
await writeFile(
  path.join(source, "smart_sources", fingerprint),
  floats([[0.6, 0.8, 0, 0], [0, 0, 1, 0]]),
);
const blockFile = path.join(source, "smart_blocks", fingerprint);
await writeFile(
  blockFile,
  floats([[1, 1, 1, 1], [0, 1, 0, 0], [1, 0, 0, 0], [0.8, 0.6, 0, 0]]),
);

const server = new McpServer({ name: "sections", version: "1" });
const client = new Client({ name: "sections-test", version: "1" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const search = async (args) => {
  const response = await client.callTool({
    name: "smart_semantic_search",
    arguments: { query: "where is the answer", top_k: 5, ...args },
  });
  return { isError: response.isError, value: JSON.parse(response.content[0].text) };
};

try {
  // One cold read publishes both caches: sections first, then notes.
  const fresh = new SemanticCacheService(source, dbPath, 0);
  const firstSections = await fresh.getSectionSnapshot();
  assert.equal(firstSections.refs.length, 3, "frontmatter blocks are not searchable sections");
  assert.equal(
    fresh.getStats().manifest?.vectorCount,
    2,
    "the section read also published the note snapshot of the same files",
  );
  const reopened = new SemanticCacheService(source, dbPath, 0);
  const cachedSections = await reopened.getSectionSnapshot();
  assert.equal(
    cachedSections.refreshedAt,
    firstSections.refreshedAt,
    "a new process reuses the persisted section references",
  );
  assert.equal(cachedSections.fingerprint, firstSections.fingerprint);
  assert.deepEqual([...cachedSections.vectors], [...firstSections.vectors]);
  fresh.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  // An existing dedicated cache from before the freshness columns must
  // recover metadata from the store (including a block's independent time).
  const upgradePath = path.join(root, "upgrade.sqlite");
  await copyFile(fresh.dbPath, upgradePath + ".semantic.sqlite");
  const upgrade = new SemanticCacheService(source, upgradePath, 0);
  try {
    upgrade.db.exec(`
      ALTER TABLE semantic_vectors DROP COLUMN model_fingerprint;
      ALTER TABLE semantic_vectors DROP COLUMN vector_file;
      ALTER TABLE semantic_vectors DROP COLUMN read_hash;
      ALTER TABLE semantic_vectors DROP COLUMN encoded_at;
      ALTER TABLE semantic_sections DROP COLUMN encoded_at;
      UPDATE semantic_manifest SET source_signature = 'previous-reader';
      UPDATE semantic_section_manifest SET source_signature = 'previous-reader';
    `);
    const upgraded = await upgrade.getSectionSnapshot();
    assert.equal(upgraded.refs[0].encodedAt, vectorTime + 500);
    const restored = (await upgrade.getSnapshot()).items[0];
    assert.equal(restored.readHash, smartTextHash(alpha));
    assert.equal(restored.vectorFile, `smart_sources/${fingerprint}`);
    assert.equal(restored.modelFingerprint, fingerprint);
  } finally {
    upgrade.db.close();
  }
  const legacyPath = path.join(root, "legacy.sqlite");
  await copyFile(fresh.dbPath, legacyPath);
  const legacy = new DatabaseSync(legacyPath);
  const migrated = new SemanticCacheService(source, legacyPath, 60_000);
  try {
    legacy.exec("PRAGMA user_version = 0; CREATE TABLE legacy_vault_cache (id INTEGER)");
    // A legacy WAL writer can remain active throughout the import.
    legacy.exec("BEGIN IMMEDIATE; INSERT INTO legacy_vault_cache VALUES (1)");
    assert.equal((await migrated.probeReadiness()).vectorCount, 2);
    assert.equal(migrated.getStats().manifest, null, "readiness must not import legacy rows");
    const noteBefore = fresh.getStats().manifest;
    // Both calls must use migrated content, including the original receipts.
    migrated.loadSource = () => { throw new Error("unexpected note rebuild"); };
    migrated.loadSectionSource = () => { throw new Error("unexpected section rebuild"); };
    const [notesAfter, sectionsAfter] = await Promise.all([
      migrated.getSnapshot(),
      migrated.getSectionSnapshot(),
    ]);
    assert.deepEqual(migrated.getStats().manifest, noteBefore);
    assert.deepEqual(sectionsAfter, firstSections);
    assert.equal(notesAfter.vectorCount, 2);
    assert.deepEqual(
      migrated.db.prepare("SELECT note_path, vec_json FROM semantic_vectors ORDER BY rowid").all(),
      legacy.prepare("SELECT note_path, vec_json FROM semantic_vectors ORDER BY rowid").all(),
    );
    assert.equal(migrated.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'legacy_vault_cache'").get(), undefined);
    assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, 0,
      "the read-only migration leaves the old shared file and rollback path intact");
  } finally {
    migrated.db.close();
    legacy.close();
  }

  const sectionOnly = new SemanticCacheService(source, path.join(root, "section-only.sqlite"), 60_000);
  try {
    sectionOnly.persistSnapshot = async () => { throw new Error("synthetic note-cache failure"); };
    const independent = await sectionOnly.getSectionSnapshot();
    assert.deepEqual(independent.refs, firstSections.refs);
    assert.equal(sectionOnly.getStats().manifest, null);
  } finally {
    sectionOnly.db.close();
  }
  fresh.db.close();
  reopened.db.close();

  await registerSemanticSearchTool(server);
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const notes = await search({});
  assert.equal(notes.isError, false);
  assert.equal(notes.value.results[0].kind, undefined);
  assert.equal(notes.value.results[0].vector_at, new Date(vectorTime).toISOString());
  assert.equal(notes.value.results[0].changed_since_vector, false);
  assert.equal(notes.value.results[0].change_method, "read_hash");
  assert.equal(notes.value.indexFreshness.latestVectorAt, new Date(vectorTime).toISOString());
  assert.equal(notes.value.indexFreshness.staleNotes, 0);
  assert.equal(notes.value.section_count, undefined);

  const alphaFile = path.join(root, "Notes", "Alpha.md");
  // The text changes while the legacy hash (the low byte of each UTF-16
  // code unit) still matches. Neither the note nor the affected block is fresh.
  const collision = alpha.replace("this paragraph", "thũs paragraph");
  assert.notEqual(collision, alpha);
  assert.equal(smartTextHash(collision), smartTextHash(alpha));
  await writeFile(alphaFile, collision);
  await utimes(alphaFile, vectorTime / 1000, vectorTime / 1000 + 2);
  getSemanticCacheService().forceRefresh();
  const collided = await search({ granularity: "both", folders: ["Notes/"] });
  for (const hit of collided.value.results.filter(
    (hit) => hit.kind === "note" || hit.block_key === "#Alpha##Target",
  )) {
    assert.equal(hit.changed_since_vector, null, "a newer file with a colliding hash is inconclusive");
    assert.equal(hit.change_method, "read_hash_match_mtime_newer");
    assert.equal(hit.vector_freshness, "unknown");
    assert.match(hit.snippet, /thũs paragraph/);
  }
  assert.equal(collided.value.indexFreshness.staleNotes, 1);
  assert.equal(collided.value.indexFreshness.staleNotesBasis, "mtime_lower_bound");
  assert.ok(collided.value.timings_ms.index_freshness >= 0);

  await truncate(alphaFile, MAX_NOTE_BYTES + 1);
  const unread = await search({ granularity: "both", folders: ["Notes/"], with_snippets: false });
  for (const hit of unread.value.results) {
    assert.equal(hit.changed_since_vector, null);
    assert.equal(hit.change_method, "unavailable");
    assert.equal(hit.snippet, undefined);
  }
  assert.ok(unread.value.results.filter((hit) => hit.kind === "section")
    .every((hit) => !hit.lines_verified));

  await writeFile(alphaFile, alpha);
  await utimes(alphaFile, vectorTime / 1000, vectorTime / 1000);
  const hardTwin = path.join(root, "HardTwin.md");
  await link(alphaFile, hardTwin);
  const linked = await search({ granularity: "both", folders: ["Notes/"] });
  // A direct read refuses a note with several hard links, in every mode: so
  // does semantic search, for the note and its sections.
  assert.deepEqual(linked.value.results, []);
  assert.equal("excluded_results" in linked.value, false);
  await rm(hardTwin);
  getSemanticCacheService().forceRefresh();
  const restored = await search({});


  const sections = await search({ granularity: "sections" });
  assert.equal(sections.isError, false);
  const [top, second] = sections.value.results;
  assert.deepEqual(
    {
      kind: top.kind,
      path: top.path,
      score: top.score,
      block_key: top.block_key,
      headings: top.headings,
      lines: top.lines,
      lines_verified: top.lines_verified,
      snippet: top.snippet,
    },
    {
      kind: "section",
      path: "Notes/Alpha.md",
      score: 1,
      block_key: "#Alpha##Target",
      headings: ["Alpha", "Target"],
      lines: [7, 9],
      lines_verified: true,
      snippet: span(alpha, 7, 9),
    },
  );
  assert.equal(second.path, "Other/Beta.md");
  assert.equal(sections.value.section_count, 3);
  assert.ok(sections.value.results.every((result) => result.kind === "section"));

  const inFolder = await search({ granularity: "sections", folders: ["Notes/"] });
  assert.deepEqual(
    inFolder.value.results.map((result) => result.block_key),
    ["#Alpha##Target", "#Alpha"],
    "the folder filter applies to sections",
  );
  const tagged = await search({ granularity: "sections", tags: ["#keep"] });
  assert.ok(
    tagged.value.results.every((result) => result.path === "Notes/Alpha.md"),
    "the tag filter applies to sections",
  );

  const both = await search({ granularity: "both" });
  assert.deepEqual(
    both.value.results.map((result) => [result.kind, result.score]),
    [...both.value.results]
      .sort((left, right) => right.score - left.score)
      .map((result) => [result.kind, result.score]),
  );
  // Exact baseline from main, including float32 scores and the zero-score tie.
  const baselineRanking = [
    ["section", "Notes/Alpha.md", "#Alpha##Target", 1],
    ["section", "Other/Beta.md", "#Beta", 0.800000011920929],
    ["note", "Notes/Alpha.md", null, 0.6000000095367428],
    ["note", "Other/Beta.md", null, 0],
    ["section", "Notes/Alpha.md", "#Alpha", 0],
  ];
  const ranking = response => response.value.results.map(r => [r.kind, r.path, r.block_key ?? null, r.score]);
  assert.deepEqual(ranking(both), baselineRanking);
  assert.equal(both.value.indexFreshness.latestVectorAt, new Date(vectorTime + 500).toISOString());
  assert.ok(new Set(both.value.results.map((result) => result.kind)).size === 2);

  // Edited after indexing: a shifted section is found again; a rewritten one
  // keeps its indexed lines but is reported unverified, without a snippet.
  await writeFile(
    path.join(root, "Notes", "Alpha.md"),
    alpha.replace("# Alpha\nIntro paragraph.", "# Alpha\nAdded.\nLines.\nIntro rewritten."),
    "utf8",
  );
  // Preserving/restoring the indexed timestamp must not conceal a text edit.
  await utimes(path.join(root, "Notes", "Alpha.md"), vectorTime / 1000, vectorTime / 1000);
  const beforeRecount = await search({ with_snippets: false });
  assert.equal(beforeRecount.value.indexFreshness.countedAt, restored.value.indexFreshness.countedAt);
  assert.equal(beforeRecount.value.indexFreshness.staleNotes, 0);
  assert.equal(beforeRecount.value.results[0].changed_since_vector, true);
  assert.equal(beforeRecount.value.results[0].snippet, undefined);
  // A file touched exactly at the tolerance boundary stays out of the count.
  await utimes(path.join(root, "Other", "Beta.md"), vectorTime / 1000, vectorTime / 1000 + 1);
  await utimes(path.join(root, "Notes", "Alpha.md"), vectorTime / 1000, vectorTime / 1000 + 2);
  getSemanticCacheService().forceRefresh();
  const changedNote = await search({});
  assert.equal(changedNote.value.indexFreshness?.staleNotes, 1, "one indexed file is newer than its vector");
  assert.equal(changedNote.value.results[0].snippet_freshness, "current_text_changed_since_vector");
  assert.match(changedNote.value.results[0].snippet, /Intro rewritten/);
  assert.deepEqual(ranking(await search({ granularity: "both" })), baselineRanking);
  const edited = await search({ granularity: "sections", folders: ["Notes/"] });
  const moved = edited.value.results.find((result) => result.block_key === "#Alpha##Target");
  assert.deepEqual([moved.lines, moved.lines_verified], [[9, 11], true]);
  assert.equal(moved.vector_at, new Date(vectorTime + 500).toISOString());
  assert.equal(moved.changed_since_vector, null);
  assert.equal(moved.change_method, "read_hash_match_mtime_newer");
  assert.equal(moved.note_changed_since_vector, true);
  assert.equal(moved.note_change_method, "read_hash");
  assert.equal(moved.snippet, span(alpha, 7, 9));
  const rewritten = edited.value.results.find((result) => result.block_key === "#Alpha");
  assert.equal(rewritten.changed_since_vector, true);
  assert.deepEqual(
    [rewritten.lines, rewritten.lines_verified, rewritten.snippet],
    [[4, 6], false, undefined],
  );
  const withoutSnippets = await search({ granularity: "sections", with_snippets: false });
  assert.deepEqual(
    [withoutSnippets.value.results[0].lines, withoutSnippets.value.results[0].snippet],
    [[9, 11], undefined],
    "lines are verified even without snippets",
  );

  await rm(path.join(root, "Other", "Beta.md"));
  getSemanticCacheService().forceRefresh();
  const deleted = await search({ granularity: "both" });
  // A deleted note no longer ranks; the index summary still counts it.
  assert.deepEqual(ranking(deleted), baselineRanking.filter(([, notePath]) => notePath !== "Other/Beta.md"));
  assert.equal("excluded_results" in deleted.value, false);
  assert.equal(deleted.value.indexFreshness.staleNotes, 1);
  assert.equal(deleted.value.indexFreshness.missingNotes, 1);

  // Once the TTL has elapsed, a block vector file rewritten without any source
  // record change (other size) is not served from the in-memory snapshot.
  const timed = new SemanticCacheService(source, dbPath, 60_000);
  const before = await timed.getSectionSnapshot();
  await writeFile(
    blockFile,
    floats([[1, 1, 1, 1], [1, 0, 0, 0], [0, 1, 0, 0], [0.8, 0.6, 0, 0], [0, 0, 0, 1]]),
  );
  timed.sectionSnapshotLoadedAt = 0; // the TTL elapsed
  const after = await timed.getSectionSnapshot();
  assert.notEqual(after.sourceSignature, before.sourceSignature);
  assert.deepEqual(
    [...after.vectors.subarray(0, 4)],
    [1, 0, 0, 0],
    "the rewritten block vectors are read",
  );
  timed.db.close();

  // A section read that started before a newer note snapshot was published
  // never replaces it with its older notes.
  const racing = new SemanticCacheService(source, dbPath, 60_000);
  racing.db.prepare("DELETE FROM semantic_section_manifest").run();
  const readSections = racing.loadSectionSource.bind(racing);
  let readDone;
  let release;
  const sectionRead = new Promise((resolve) => (readDone = resolve));
  const gate = new Promise((resolve) => (release = resolve));
  racing.loadSectionSource = async (...args) => {
    const index = await readSections(...args);
    readDone();
    await gate;
    return index;
  };
  const pendingSections = racing.getSectionSnapshot();
  await sectionRead;
  await appendFile(
    path.join(source, "smart_sources", "smart_sources.ajson"),
    ',\n"smart_sources:Other/Beta.md": null',
    "utf8",
  );
  const newer = await racing.getSnapshot();
  assert.deepEqual(newer.items.map((item) => item.notePath), ["Notes/Alpha.md"]);
  release();
  await pendingSections;
  assert.deepEqual(
    (await racing.getSnapshot()).items.map((item) => item.notePath),
    ["Notes/Alpha.md"],
    "an older section read does not overwrite a newer note snapshot",
  );
  racing.db.close();

  // A section indexed far past the end of its note is reported unverified
  // without walking every line number up to it (it used to block the process).
  const gamma = ["# Gamma", "Short note."].join("\n");
  const far = 1_000_000_000_000;
  await writeFile(path.join(root, "Notes", "Gamma.md"), gamma, "utf8");
  await appendFile(
    path.join(source, "smart_sources", "smart_sources.ajson"),
    ",\n" +
      record("Notes/Gamma.md", gamma, 1, undefined, {
        "#Far": { ...block("Text no longer\nin the note.", 1, 2, 4), lines: [far, far + 1] },
      }),
    "utf8",
  );
  // The old loop was synchronous, so an in-process timer could never fire:
  // run this search in a child process bounded by a watchdog.
  const child = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { McpServer, InMemoryTransport } = await import("@modelcontextprotocol/server");
       const { Client } = await import("@modelcontextprotocol/client");
       const { registerSemanticSearchTool } = await import(${JSON.stringify(
         pathToFileURL(path.resolve("dist/mcp-server/tools/semanticSearchTool/registration.js")).href,
       )});
       const server = new McpServer({ name: "far", version: "1" });
       const client = new Client({ name: "far", version: "1" });
       const [c, s] = InMemoryTransport.createLinkedPair();
       await registerSemanticSearchTool(server);
       await server.connect(s);
       await client.connect(c);
       const r = await client.callTool({ name: "smart_semantic_search", arguments: { query: "far", granularity: "sections", folders: ["Notes"], top_k: 5 } });
       console.log(r.content[0].text.replace(/\\s+/g, " "));
       await client.close();`,
    ],
    { cwd: process.cwd(), env: { ...process.env, OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "far.sqlite") }, encoding: "utf8", timeout: 60_000 },
  ).catch((error) => assert.fail(`the relocation search did not finish within the watchdog: ${error.killed ? "killed" : error.code}`));
  const farResult = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.deepEqual(
    farResult.results
      .filter((result) => result.path === "Notes/Gamma.md")
      .map((result) => [result.block_key, result.lines, result.lines_verified]),
    [["#Far", [far, far + 1], false]],
  );

  // Without block vectors for the active model, sections are refused before
  // the query is embedded; notes still work.
  await rm(blockFile);
  getSemanticCacheService().forceRefresh();
  const requestsBefore = embedRequests;
  const unavailable = await search({ granularity: "sections" });
  assert.equal(unavailable.isError, true);
  assert.equal(unavailable.value.error.details.reasonCode, "semantic_sections_unavailable");
  assert.equal(embedRequests, requestsBefore, "the query is not embedded for a refused section search");
  assert.equal((await search({})).isError, false);

  await writeFile(path.join(source, "smart_sources", "smart_sources.ajson"), "");
  getSemanticCacheService().forceRefresh();
  const empty = await search({});
  assert.equal(empty.isError, true);
  assert.equal(empty.value.indexFreshness.freshness, "unavailable");
  assert.equal(empty.value.error.details.indexFreshness.status, "unavailable");
  assert.equal(empty.value.error.details.reasonCode, "semantic_index_unavailable");
  assert.equal((await search({ query: "  " })).value.indexFreshness.freshness, "not_queried");

  // Indexed paths the direct read policy refuses rank above every readable
  // note. None may surface, not even by path: dot-prefixed, MCP-excluded
  // (explicit and default), a junction, a hard link, a relative path out of
  // the vault, a deleted note, a historical "file:" path, an absolute path and
  // a Canvas file.
  const outside = await mkdtemp(path.join(os.tmpdir(), "semantic-outside-"));
  const sentinel = "SENTINEL-OUT-OF-POLICY";
  await writeFile(path.join(outside, "Note.md"), sentinel, "utf8");
  const write = async (notePath, text) => {
    await mkdir(path.dirname(path.join(root, notePath)), { recursive: true });
    await writeFile(path.join(root, notePath), text, "utf8");
  };
  for (const notePath of [".SemHidden/Note.md", "Explicit/Note.md", "DefaultIgnored/tmp/Note.md", "Notes/Board.canvas"])
    await write(notePath, sentinel);
  await write("Distinction/Note.md", "# Distinction");
  await write("DistinctionLongue/Note.md", "# Longer");
  await symlink(outside, path.join(root, "Junction"), "junction");
  await mkdir(path.join(root, "Hardlink"));
  await link(path.join(outside, "Note.md"), path.join(root, "Hardlink", "Note.md"));
  const outsidePath = outside.split(path.sep).join("/") + "/Note.md";
  const refused = [
    ".SemHidden/Note.md",
    "Explicit/Note.md",
    "DefaultIgnored/tmp/Note.md",
    "Junction/Note.md",
    "Hardlink/Note.md",
    `../${path.basename(outside)}/Note.md`,
    "Suppressed/Note.md",
    `file:${outsidePath}`,
    outsidePath,
    "Notes/Board.canvas",
  ];
  await writeFile(
    path.join(source, "smart_sources", "smart_sources.ajson"),
    [
      ...refused.map((notePath, index) =>
        record(notePath, sentinel, 0, undefined, index ? undefined : { "#Hidden": block(sentinel, 1, 1, 0) })),
      record("Distinction/Note.md", "# Distinction", 1),
      record("DistinctionLongue/Note.md", "# Longer", 2),
      record("Notes/Alpha.md", alpha, 3, undefined, { "#Alpha##Target": block(alpha, 7, 9, 1) }),
    ].join(",\n"),
    "utf8",
  );
  await writeFile(
    path.join(source, "smart_sources", fingerprint),
    floats([[1, 0, 0, 0], [0.9, 0.1, 0, 0], [0.8, 0.2, 0, 0], [0.6, 0.8, 0, 0]]),
  );
  await writeFile(blockFile, floats([[1, 0, 0, 0], [0, 1, 0, 0]]));
  getSemanticCacheService().forceRefresh();
  const guarded = await search({ granularity: "both", top_k: 20 });
  assert.equal(guarded.isError, false);
  assert.deepEqual(
    guarded.value.results.map((result) => [result.kind, result.path]),
    [
      ["note", "Distinction/Note.md"],
      ["note", "DistinctionLongue/Note.md"],
      ["note", "Notes/Alpha.md"],
      ["section", "Notes/Alpha.md"],
    ],
  );
  assert.equal("excluded_results" in guarded.value, false);
  const raw = JSON.stringify(guarded.value);
  for (const leak of [sentinel, path.basename(outside), "SemHidden", "Explicit", "DefaultIgnored", "Junction", "Hardlink", "Suppressed", "Board"])
    assert.ok(!raw.includes(leak), `a refused identity surfaced: ${leak}`);
  // Refused candidates free their ranks for readable notes below them.
  const first = await search({ top_k: 1 });
  assert.deepEqual(first.value.results.map((result) => result.path), ["Distinction/Note.md"]);
  assert.equal("excluded_results" in first.value, false);
  // A folder filter compares whole segments, not a string prefix.
  for (const folder of ["Distinction", "Distinction/"]) {
    const scoped = await search({ folders: [folder] });
    assert.deepEqual(scoped.value.results.map((result) => result.path), ["Distinction/Note.md"], folder);
  }
  await rm(outside, { recursive: true, force: true });

  console.log(
    "PASS semantic section search: block selection, one cold read for both caches, persisted references, filters, merged ranking, line verification and relocation, relocation bounded by the note length, refresh on block file change, refusal without block vectors, read-policy identities and segment folder filter",
  );
} finally {
  await client.close().catch(() => undefined);
  http.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
}
