import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);
const limitsHook = path.resolve("scripts/test-support/lexical-worker-limits.mjs");

let scratch;
before(async () => {
  scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "compact-lexicon-")));
});

after(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function legacyEstimatedBytes(index) {
  let bytes = 64;
  for (const field of index) {
    bytes += 128;
    for (const term of field.frequencies.keys()) bytes += 64 + term.length * 2;
  }
  return bytes;
}

async function withServer(vaultPath, run, { env = {}, preload } = {}) {
  const client = new Client({ name: "compact-lexicon-test", version: "1" });
  const { OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB: _budget, ...baseEnv } = process.env;
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [...[preload ?? []].flat().flatMap(file => ["--import", pathToFileURL(file).href]), "dist/index.js"],
      env: {
        ...baseEnv,
        ...env,
        OBSIDIAN_RUNTIME_MODE: "headless-readonly",
        OBSIDIAN_HEADLESS_SEARCH: "true",
        OBSIDIAN_VAULT: vaultPath,
        OBSIDIAN_API_KEY: "",
        OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
        OBSIDIAN_ENABLE_CACHE: "false",
        OBSIDIAN_CACHE_SOURCE: "filesystem",
        OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(scratch, "cache.sqlite"),
        OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Excluded/",
        OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(scratch, "missing-receipt.json"),
        MCP_TRANSPORT_TYPE: "stdio",
        MCP_LOG_LEVEL: "error",
      },
      stderr: "pipe",
    }));
    return await run(client);
  } finally {
    await client.close();
  }
}

async function callSearch(client, args) {
  const result = await client.callTool({ name: "obsidian_global_search", arguments: args });
  return JSON.parse(result.content[0].text);
}

test("compact lexical index matches rankLexical identically across Unicode, aliases, headings and >64 queries", async () => {
  const { indexLexicalNote, queryTerms, rankLexical } = await import("../dist/services/rankedVaultSearch.js");
  const {
    EMPTY_COMPACT_LEXICAL_INDEX,
    compactIndexFieldLength,
    compactIndexFromLexical,
    compactIndexLookupTerm,
    compactIndexTermCount,
    compactLexicalIndexBytes,
    indexCompactLexicalNote,
    rankCompactLexical,
  } = await import("../dist/services/compactLexicalIndex.js");

  const documents = [
    { path: "a.md", content: "" },
    { path: "the.md", content: "le la les de des and the of" },
    { path: "Aliases.md", content: "---\naliases: [Éclair, Œuvre]\n---\nContenu neutre." },
    { path: "Headings.md", content: "# Éclair\n## Architecture\n```md\n# IgnoredHeading\n```\nTexte sur la recherche." },
    { path: "Body.md", content: "Éclair éclair recherche compacte lexicale architecture oeuvre." },
    // Supplementary plane characters (U+1D400, U+20000) differ between UTF-16 and UTF-8 sort order vs U+FF21.
    { path: "Unicode.md", content: "# E\u0301cole\nπορτοκάλι　漢字 \u{20000}word \uFF21word \u{1D400}alpha \uE000beta" },
    { path: "TieA.md", content: "égalité lexicale" },
    { path: "TieZ.md", content: "égalité lexicale" },
    { path: "ManyTerms.md", content: Array.from({ length: 120 }, (_, i) => `term${String(i).padStart(3, "0")}`).join(" ") },
    { path: "Dense.md", content: "alpha beta gamma ".repeat(150) + "unique999" },
  ];

  const legacy = documents.map(doc => indexLexicalNote(doc.content, doc.path));
  const compact = documents.map(doc => indexCompactLexicalNote(doc.content, doc.path));

  // Empty notes share the zero-allocation singleton.
  assert.strictEqual(compact[0], EMPTY_COMPACT_LEXICAL_INDEX);
  assert.strictEqual(compact[1], EMPTY_COMPACT_LEXICAL_INDEX);
  assert.equal(compactLexicalIndexBytes(compact[0]), 0);

  // Every field length, term count, and raw term frequency matches exactly.
  for (let i = 0; i < documents.length; i++) {
    for (let f = 0; f < 4; f++) {
      assert.equal(compactIndexFieldLength(compact[i], f), legacy[i][f].length);
      assert.equal(compactIndexTermCount(compact[i], f), legacy[i][f].frequencies.size);
      for (const [term, count] of legacy[i][f].frequencies) {
        assert.equal(compactIndexLookupTerm(compact[i], f, term), count);
      }
      assert.equal(compactIndexLookupTerm(compact[i], f, "absent\u0000key"), 0);
    }
    const rebuilt = compactIndexFromLexical(legacy[i]);
    assert.deepEqual(rebuilt.bytes, compact[i].bytes);
    assert.equal(rebuilt.termCount, compact[i].termCount);
  }

  // Exact byte savings on a term-heavy note (ManyTerms.md, 120 unique terms).
  const denseLegacyBytes = legacyEstimatedBytes(legacy[8]);
  const denseCompactBytes = compactLexicalIndexBytes(compact[8]);
  assert.ok(denseCompactBytes < denseLegacyBytes / 2,
    `expected compact (${denseCompactBytes}) to be under half of legacy (${denseLegacyBytes})`);

  // Exact parity for multi-term, accented, punctuation, tie-break and >64 queries.
  const queries = [
    "éclair",
    "œuvre",
    "L’éclair, architecture… «recherche» ?",
    "égalité lexicale",
    "école πορτοκάλι 漢字",
    "\u{20000}word \uFF21word \u{1D400}alpha",
    "unique999",
    "inexistant",
    ...Array.from({ length: 80 }, (_, i) => `term${String(i).padStart(3, "0")}`),
  ];
  for (const raw of queries) {
    const terms = queryTerms(raw);
    const expected = rankLexical(documents, legacy, terms).map(h => [h.document.path, h.matchCount, h.score]);
    const actual = rankCompactLexical(documents, compact, terms).map(h => [h.document.path, h.matchCount, h.score]);
    assert.deepEqual(actual, expected, `mismatch for query: ${raw}`);
  }
});

test("compactIndexFromLexical rejects malformed field arrays", async () => {
  const { compactIndexFromLexical } = await import("../dist/services/compactLexicalIndex.js");
  assert.throws(() => compactIndexFromLexical([]), RangeError);
});

test("OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB validates bounds without echoing invalid values", async () => {
  const probe = path.join(scratch, "config-probe");
  await mkdir(probe, { recursive: true });
  const envBase = {
    ...process.env,
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: probe,
    OBSIDIAN_API_KEY: "",
    OBSIDIAN_ENABLE_CACHE: "false",
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(scratch, "cfg.sqlite"),
  };
  for (const invalid of ["0", "15", "1025", "-32", "256.5", "00016", "secret_bad_value"]) {
    let failed = false;
    let stderr = "";
    try {
      await execFileAsync(process.execPath, [
        "--input-type=module",
        "-e",
        'await import("./dist/config/index.js");',
      ], { env: { ...envBase, OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB: invalid } });
    } catch (error) {
      failed = true;
      stderr = error.stderr ?? "";
    }
    assert.ok(failed, `expected startup refusal for invalid value`);
    assert.match(stderr, /lexical_cache_budget_invalid/u);
    assert.ok(!stderr.includes(invalid) || /^[0-9]+$/.test(invalid) && invalid.length <= 2,
      `stderr must not echo arbitrary rejected value: ${stderr}`);
  }
  for (const valid of ["16", "256", "1024"]) {
    const { stdout } = await execFileAsync(process.execPath, [
      "--input-type=module",
      "-e",
      'const { config } = await import("./dist/config/index.js"); console.log(config.obsidianHeadlessLexicalCacheMaxMb);',
    ], { env: { ...envBase, OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB: valid } });
    assert.equal(stdout.trim(), valid);
  }
});

test("headless search exceeds the former 12,000-entry ceiling and preserves exclusions", async () => {
  const vault = path.join(scratch, "vault-12500");
  const excluded = path.join(vault, "Excluded");
  await mkdir(excluded, { recursive: true });
  await writeFile(path.join(excluded, "Secret.md"), "needleword secret", "utf8");
  const total = 12_500;
  for (let offset = 0; offset < total; offset += 250) {
    const batch = Math.min(250, total - offset);
    await Promise.all(Array.from({ length: batch }, (_, j) => {
      const id = offset + j;
      const body = id === 12_499 ? "needleword tailmarker" : "";
      return writeFile(path.join(vault, `n${id}.md`), body, "utf8");
    }));
  }
  await withServer(vault, async client => {
    const ranked = await callSearch(client, { query: "needleword, tailmarker!", mode: "ranked" });
    assert.equal(ranked.mode, "ranked");
    assert.equal(ranked.totalFilesFound, 1);
    assert.equal(ranked.results[0].path, "n12499.md");
    assert.equal(ranked.headlessRead.source, "filesystem-direct");

    const exact = await callSearch(client, { query: "needleword" });
    assert.equal(exact.totalFilesFound, 1);
    assert.equal(exact.results[0].path, "n12499.md");
  });
});

test("entry ceiling and per-request compact index guard fail closed with headless_search_budget", async () => {
  const vault = path.join(scratch, "vault-guards");
  await mkdir(vault, { recursive: true });
  for (let i = 0; i < 12; i++) {
    const words = Array.from({ length: 150 }, (_, w) => `guard${i}w${w}`).join(" ");
    await writeFile(path.join(vault, `g${i}.md`), `guardword ${words}\n`, "utf8");
  }

  // Entry ceiling boundary: 12 notes pass at maxEntries=12, fail closed at maxEntries=11.
  await withServer(vault, async client => {
    const ok = await callSearch(client, { query: "guardword", mode: "ranked" });
    assert.equal(ok.totalFilesFound, 12);
  }, { preload: limitsHook, env: { LEXICAL_MAX_ENTRIES_TEST: "12" } });

  await withServer(vault, async client => {
    const err = await callSearch(client, { query: "guardword", mode: "ranked" });
    assert.equal(err.error.code, "VALIDATION_ERROR");
    assert.equal(err.error.details.reasonCode, "headless_search_budget");
  }, { preload: limitsHook, env: { LEXICAL_MAX_ENTRIES_TEST: "11" } });

  // Per-request compact index memory guard: fails closed instead of risking OOM.
  await withServer(vault, async client => {
    const err = await callSearch(client, { query: "guardword", mode: "ranked" });
    assert.equal(err.error.code, "VALIDATION_ERROR");
    assert.equal(err.error.details.reasonCode, "headless_search_budget");
  }, { preload: limitsHook, env: { LEXICAL_MAX_REQUEST_INDEX_BYTES_TEST: "1024" } });
});
