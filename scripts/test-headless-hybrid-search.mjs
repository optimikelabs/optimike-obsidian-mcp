import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { sealGeneration, sourceLine, vectorFiles } from "./semantic-index/generation.mjs";
import { semanticVaultBinding } from "../dist/services/semanticVaultBinding.js";
import { smartModelFingerprint, smartTextHash } from "../dist/services/smartEnvV3.js";
import { beginHybridSearch, fuseHybrid, hybridGenerationStillCurrent } from "../dist/services/headlessHybridSearch.js";

test("validated external vectors fuse with visible lexical hits and preserve generation evidence", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "headless-fusion-")));
  const benchmark = process.env.HEADLESS_HYBRID_BENCH === "true";
  const dimensions = benchmark ? 384 : 2;
  const queryVector = [1, ...Array(dimensions - 1).fill(0)];
  const model = { provider_key: "ollama", model_key: "synthetic", dimensions };
  const fingerprint = smartModelFingerprint(model);
  const pointer = path.join(root, "CURRENT");
  const docs = Array.from({ length: benchmark ? 8800 : 130 }, (_, i) => ({
    path: `Note-${String(i).padStart(3, "0")}.md`, content: `Synthetic body ${i}.`,
  }));
  const hidden = { path: ".hidden/Note.md", content: "Hidden" };
  const masked = { path: "Excluded/Note.md", content: "Excluded" };
  let release;
  let replyVector = queryVector;
  let received;
  let beforeReply;
  const encoder = createServer(async (_req, res) => {
    received?.();
    if (release) await new Promise(resolve => { release = resolve; });
    await beforeReply?.();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ embeddings: [replyVector] }));
  });
  encoder.listen(0, "127.0.0.1");
  await once(encoder, "listening");
  try {
    const vault = path.join(root, "vault");
    await mkdir(vault);
    const directory = path.join(root, "generations", "fixture");
    for (const folder of ["smart_sources", "smart_blocks", "embedding_models"]) {
      await mkdir(path.join(directory, folder), { recursive: true });
    }
    const indexed = [hidden, masked, ...docs];
    const vectors = Buffer.alloc(indexed.length * dimensions * 4);
    const sectionVector = Buffer.alloc(dimensions * 4);
    sectionVector.writeFloatLE(1);
    const section = docs[128];
    const source = indexed.map(({ path, content }, row) => {
      vectors.writeFloatLE(1, row * dimensions * 4);
      return sourceLine(path, { note: { row, readHash: smartTextHash(content) }, blocks: path === section.path
        ? { "#Body": { row: 0, lines: [1, 1], readHash: smartTextHash(content) } }
        : {} }, fingerprint);
    });
    const files = vectorFiles(fingerprint);
    await writeFile(path.join(directory, files.notes), vectors);
    await writeFile(path.join(directory, files.sections), sectionVector);
    await writeFile(path.join(directory, "smart_sources/smart_sources.ajson"), source.join(""));
    await sealGeneration(directory, {
      model, fingerprint, builtAt: new Date().toISOString(), generation: "fixture",
      vaultBinding: semanticVaultBinding(vault, await lstat(vault, { bigint: true })),
      stats: { notes: indexed.length, sections: 1 },
      coverage: { indexedNotes: indexed.length, indexedSections: 1, candidateNotes: indexed.length },
    });
    await writeFile(pointer, "fixture\n");
    Object.assign(process.env, {
      OBSIDIAN_VAULT: vault, SMART_ENV_GENERATION_POINTER: pointer,
      SMART_ENV_QUERY_FINGERPRINT: fingerprint, QUERY_EMBEDDER: "ollama",
      QUERY_EMBEDDER_MODEL: model.model_key, ENABLE_QUERY_EMBEDDING: "true",
      OLLAMA_BASE_URL: `http://127.0.0.1:${encoder.address().port}`,
    });
    if (benchmark) {
      for (let i = 0; i < docs.length; i += 32) {
        await Promise.all(docs.slice(i, i + 32).map(doc =>
          writeFile(path.join(vault, doc.path), doc.content)));
      }
      await delay(2_100);
      process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
      process.env.OBSIDIAN_HEADLESS_SEARCH = "true";
      const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
      const params = {
        query: "synthetic", mode: "ranked", responseMode: "compact", page: 1, pageSize: 50,
        maxMatchesPerFile: 3, contextLength: 100,
      };
      for (const enabled of ["false", "true"]) {
        process.env.OBSIDIAN_HEADLESS_HYBRID_SEARCH = enabled;
        const measurements = [];
        for (let i = 0; i < 6; i++) {
          const start = performance.now();
          const response = await searchHeadless(params, { sinceDate: null, untilDate: null });
          measurements.push({ ms: Math.round(performance.now() - start),
            mode: response.hybridSearch?.mode ?? "lexical", status: response.hybridSearch?.semanticStatus });
        }
        const retainedMiB = Math.round(process.memoryUsage.rss() / 2 ** 20);
        await delay(11_000);
        console.log(JSON.stringify({ enabled, measurements, retainedMiB,
          idleMiB: Math.round(process.memoryUsage.rss() / 2 ** 20) }));
        if (enabled === "true") assert.ok(measurements.slice(1).some(result => result.mode === "hybrid"));
      }
      return;
    }
    const settled = async read => {
      for (let i = 0; i < 200; i++) {
        const value = read.peek();
        if (value.semanticStatus !== "slow") return value;
        await delay(10);
      }
      assert.fail("Semantic preparation never settled");
    };
    release = () => {};
    const requested = new Promise(resolve => { received = resolve; });
    const read = beginHybridSearch("synthetic");
    await Promise.race([requested, delay(2_000).then(() => assert.fail("No fixture embedding request"))]);
    const loading = await read.finish();
    const complete = release;
    release = undefined;
    complete();
    let prepared;
    for (let i = 0; i < 200; i++) {
      prepared = read.peek();
      if ("generation" in prepared) break;
      await delay(10);
    }
    assert.equal(loading.semanticStatus, "slow");
    assert.match(loading.reason, /loading/);
    assert.ok(prepared.generation, JSON.stringify(prepared));
    assert.equal(await hybridGenerationStillCurrent(prepared.generation), true);
    const lexical = [{ document: docs[129], matchCount: 3, score: 11 }];
    const ranked = fuseHybrid(docs, lexical, prepared, () => {});
    assert.equal(ranked.hits.length, 130);
    assert.deepEqual(ranked.hits.slice(0, 2).map(hit => hit.document.path), [docs[128].path, docs[129].path]);
    assert.deepEqual(ranked.hits.slice(0, 2).map(hit => hit.matchCount), [0, 3]);
    assert.deepEqual(ranked.hits.slice(2).map(hit => hit.document.path), docs.slice(0, -2).map(doc => doc.path));
    assert.equal(ranked.hits[0].score, 1 / 149 + 1 / 21);
    assert.equal(ranked.provenance.semanticStatus, "ready");
    assert.equal(ranked.provenance.generationId, "fixture");
    const changed = { ...docs[129], content: "Edited since indexing." };
    const stale = fuseHybrid([changed], [], prepared, () => {});
    assert.deepEqual(stale.hits, []);
    assert.equal(stale.provenance.semanticStatus, "stale");
    assert.equal(fuseHybrid([], [], prepared, () => {}).provenance.semanticStatus, "empty");
    const partial = fuseHybrid([docs[0], changed], lexical.slice(0, 0), prepared, () => {});
    assert.equal(partial.provenance.semanticStatus, "partial");
    assert.equal(partial.provenance.staleNotes, 1);
    assert.deepEqual(partial.hits.map(hit => hit.document.path), [docs[0].path]);
    replyVector = [1];
    const incompatible = await settled(beginHybridSearch("synthetic"));
    assert.equal(incompatible.semanticStatus, "unavailable");
    assert.match(incompatible.reason, /incompatible/);
    replyVector = queryVector;
    process.env.SMART_ENV_QUERY_FINGERPRINT = "mf_incompatible";
    assert.equal((await settled(beginHybridSearch("synthetic"))).semanticStatus, "unavailable");
    process.env.SMART_ENV_QUERY_FINGERPRINT = fingerprint;
    for (const doc of [docs[0], docs[128], hidden, masked]) {
      const file = path.join(vault, doc.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, doc.content);
    }
    Object.assign(process.env, {
      OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_HEADLESS_SEARCH: "true",
      OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true", OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Excluded/",
    });
    const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
    const run = () => searchHeadless({
      query: "synthetic", mode: "ranked", responseMode: "compact", page: 1, pageSize: 50,
      maxMatchesPerFile: 3, contextLength: 100, freshRead: true,
    }, { sinceDate: null, untilDate: null });
    let outcome;
    for (let attempt = 0; attempt < 20; attempt++) {
      outcome = await run();
      if (outcome.hybridSearch?.semanticStatus !== "slow") break;
      await delay(50);
    }
    assert.equal(outcome.hybridSearch.mode, "hybrid");
    assert.deepEqual(outcome.results.map(hit => hit.path).sort(), [docs[0].path, docs[128].path]);
    beforeReply = () => writeFile(pointer, "replacement\n");
    const replaced = await run();
    beforeReply = undefined;
    assert.equal(replaced.hybridSearch.mode, "lexical");
    assert.equal(replaced.hybridSearch.semanticStatus, "stale");
    assert.match(replaced.hybridSearch.reason, /changed/);
    assert.equal(await hybridGenerationStillCurrent(prepared.generation), false);
    assert.equal(replaced.headlessRead.freshness, outcome.headlessRead.freshness);
    await writeFile(pointer, "fixture\n");
    vectors.writeFloatLE(0.5);
    await writeFile(path.join(directory, files.notes), vectors);
    const corrupt = await settled(beginHybridSearch("synthetic"));
    assert.equal(corrupt.semanticStatus, "unavailable");
    assert.match(corrupt.reason, /validation/);
  } finally {
    release?.();
    encoder.closeAllConnections();
    await new Promise(resolve => encoder.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
