import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadSmartEnv } from "../dist/services/smartEnv.js";
import {
  detectSmartEnvQueryProvider,
  readSmartEnvV3,
} from "../dist/services/smartEnvV3.js";
import { getQueryEmbedder } from "../dist/adapters/embed/index.js";

const root = await mkdtemp(path.join(os.tmpdir(), "smart-env-v3-"));
try {
  await mkdir(path.join(root, "embedding_models"));
  await mkdir(path.join(root, "smart_sources"));
  await writeFile(
    path.join(root, "smart_env.json"),
    JSON.stringify({ embedding_models: { default_model_key: "ollama#qwen" } }),
    "utf8",
  );
  await writeFile(
    path.join(root, "embedding_models", "embedding_models.ajson"),
    '"embedding_models:ollama#qwen": ' +
      JSON.stringify({
        provider_key: "ollama",
        model_key: "qwen3-embedding:0.6b",
        dims: 1024,
        max_tokens: 32768,
      }),
    "utf8",
  );
  const fingerprint = "mf_1dq06jj";
  const record = (name, hash, readHash, index, lastRead) =>
    `"smart_sources:Notes/${name}.md": ` +
    JSON.stringify({
      path: `Notes/${name}.md`,
      last_import: { hash },
      last_read: lastRead === undefined ? undefined : { hash: lastRead },
      embedding: {
        default: {
          [fingerprint]: { file: fingerprint, file_i: index, read_hash: readHash },
        },
      },
    });
  await writeFile(
    path.join(root, "smart_sources", "smart_sources.ajson"),
    [record("Current", "same", "same", 0), record("Stale", "new", "old", 1)].join(",\n"),
    "utf8",
  );
  const binary = Buffer.alloc(2 * 1024 * 4);
  binary.writeFloatLE(0.25, 0);
  binary.writeFloatLE(0.75, 1024 * 4);
  await writeFile(path.join(root, "smart_sources", fingerprint), binary);
  await writeFile(
    path.join(root, "vectors.json"),
    JSON.stringify([{ path: "Legacy.md", embedding: [1, 0] }]),
    "utf8",
  );
  const vectors = await loadSmartEnv(root);
  assert.equal(vectors.length, 1, "current v3 sources supersede stale legacy data");
  assert.equal(vectors[0].notePath, "Notes/Current.md");
  assert.equal(vectors[0].vec.length, 1024);
  assert.equal(vectors[0].vec[0], 0.25);
  assert.equal(vectors[0].model, "qwen3-embedding:0.6b");
  assert.equal(await detectSmartEnvQueryProvider(root, vectors[0].model), "ollama");

  // A concurrent Smart Connections append can leave a partial source row.
  const sourceFile = path.join(root, "smart_sources", "smart_sources.ajson");
  const baseline = await Promise.all([false, true].map(blocks => readSmartEnvV3(root, { blocks })));
  assert.equal(baseline[0].notes.length, 1);
  await writeFile(sourceFile, [
    '"other:Ignored.md": {}',
    '"smart_sources:Notes/Broken.md": {',
    record("Current", "same", "same", 0),
    record("Stale", "new", "old", 1),
  ].join(",\n"), "utf8");
  assert.deepEqual(
    await Promise.all([false, true].map(blocks => readSmartEnvV3(root, { blocks }))),
    baseline,
    "legacy note and section results survive foreign and truncated source rows",
  );

  // Re-embedding can refresh last_read without re-importing source metadata.
  await writeFile(
    path.join(root, "smart_sources", "smart_sources.ajson"),
    [
      record("Refreshed", "old-import", "current-read", 0, "current-read"),
      record("StaleRead", "old-import", "old-import", 1, "current-read"),
      record("MissingHash", undefined, undefined, 0),
      record("EmptyHash", "old-import", "old-import", 0, ""),
      record("LegacyImport", "same", "same", 1),
    ].join(",\n"),
    "utf8",
  );
  const refreshed = await loadSmartEnv(root);
  assert.deepEqual(
    refreshed.map((item) => item.notePath),
    ["Notes/Refreshed.md", "Notes/LegacyImport.md"],
    "last_read is authoritative; legacy import-only records remain supported; missing or stale hashes are rejected",
  );

  // A deleted note is appended as `"smart_sources:<path>": null`; it must leave the index.
  await writeFile(
    path.join(root, "smart_sources", "smart_sources.ajson"),
    [
      record("Current", "same", "same", 0),
      record("Deleted", "same", "same", 1),
      '"smart_sources:Notes/Deleted.md": null',
    ].join(",\n"),
    "utf8",
  );
  assert.deepEqual(
    (await loadSmartEnv(root)).map((item) => item.notePath),
    ["Notes/Current.md"],
    "a null tombstone removes the deleted note",
  );
  await writeFile(
    path.join(root, "smart_sources", "smart_sources.ajson"),
    [
      '"smart_sources:Notes/Deleted.md": null',
      record("Deleted", "same", "same", 1),
    ].join(",\n"),
    "utf8",
  );
  assert.deepEqual(
    (await loadSmartEnv(root)).map((item) => item.notePath),
    ["Notes/Deleted.md"],
    "a note re-created after its tombstone is indexed again",
  );

  // Section (block) vectors come from the same source records, in one pass,
  // but from their own file `smart_blocks/<fingerprint>`.
  const block = (lines, readHash, lastRead, fileIndex, file = fingerprint) => ({
    lines,
    should_embed: true,
    last_read: { hash: lastRead },
    embedding: { default: { [file]: { file, file_i: fileIndex, read_hash: readHash } } },
  });
  const withBlocks = (name, blocks_data) =>
    `"smart_sources:Notes/${name}.md": ` +
    JSON.stringify({
      path: `Notes/${name}.md`,
      last_read: { hash: "same" },
      metadata: { tags: ["#keep"] },
      embedding: { default: { [fingerprint]: { file: fingerprint, file_i: 0, read_hash: "same" } } },
      blocks_data,
    });
  await writeFile(
    path.join(root, "smart_sources", "smart_sources.ajson"),
    [
      withBlocks("Sections", {
        "#---frontmatter---": block([1, 3], "fm", "fm", 0),
        "#Current": block([4, 6], "h1", "h1", 1),
        "#Current#{1}": block([5, 6], "h2", "h2", 2),
        "#Stale": block([7, 8], "old", "new", 3),
        "#NotFinite": block([9, 9], "h3", "h3", 4),
        "#OtherModel": block([10, 10], "h4", "h4", 1, "mf_other"),
        "#OutOfBounds": block([11, 11], "h5", "h5", 9),
        "#Absurd": block([13, 13], "h6", "h6", Number.MAX_SAFE_INTEGER),
        "#NoVector": { lines: [12, 12], last_read: { hash: "x" } },
      }),
      withBlocks("Deleted", { "#Gone": block([1, 1], "g", "g", 5) }),
      '"smart_sources:Notes/Deleted.md": null',
    ].join(",\n"),
    "utf8",
  );
  await mkdir(path.join(root, "smart_blocks"));
  const blockRows = Buffer.alloc(6 * 1024 * 4);
  for (let row = 0; row < 6; row++) blockRows.writeFloatLE(10 + row, row * 1024 * 4);
  blockRows.writeFloatLE(Number.NaN, 4 * 1024 * 4 + 8);
  await writeFile(path.join(root, "smart_blocks", fingerprint), blockRows);
  const index = await readSmartEnvV3(root, { blocks: true });
  assert.deepEqual(
    index.notes.map((item) => item.notePath),
    ["Notes/Sections.md"],
    "the same pass still yields the note vectors",
  );
  assert.deepEqual(
    index.blocks.refs.map((ref) => [ref.blockKey, ref.lineStart, ref.lineEnd, ref.readHash]),
    [["#Current", 4, 6, "h1"], ["#Current#{1}", 5, 6, "h2"]],
    "only current-model, fresh, finite, in-bounds, non-frontmatter blocks of live notes are kept; an absurd row index does not drop the others",
  );
  assert.equal(index.blocks.vectors.length, 2 * 1024);
  assert.deepEqual(
    [index.blocks.vectors[0], index.blocks.vectors[1024]],
    [11, 12],
    "block rows are read from smart_blocks/<fingerprint>, not from the source vector file",
  );
  assert.equal(index.blocks.norms[0], 11);
  assert.deepEqual(index.blocks.tagsByNote.get("Notes/Sections.md"), ["#keep"]);
  assert.equal(
    (await readSmartEnvV3(root, { blocks: false })).blocks,
    undefined,
    "a notes-only read never loads block vectors",
  );
  await rm(path.join(root, "smart_blocks"), { recursive: true });

  await writeFile(
    path.join(root, "smart_sources", "smart_sources.ajson"),
    [record("Current", "same", "same", 0), record("Stale", "new", "old", 1)].join(",\n"),
    "utf8",
  );

  // Smart Connections registry is append-only: the latest matching key is authoritative
  // for both provider routing and the model fingerprint used to locate current vectors.
  await writeFile(
    path.join(root, "embedding_models", "embedding_models.ajson"),
    [
      '"embedding_models:ollama#qwen": ' + JSON.stringify({
        provider_key: "transformers",
        model_key: "qwen3-embedding:0.6b",
        dims: 384,
        max_tokens: 1024,
      }),
      '"embedding_models:ollama#qwen": ' + JSON.stringify({
        provider_key: "ollama",
        model_key: "qwen3-embedding:0.6b",
        dims: 1024,
        max_tokens: 32768,
      }),
      // The legacy reader skips null and malformed appends for the active model.
      '"embedding_models:ollama#qwen": null',
      '"embedding_models:ollama#qwen":',
    ].join(",\n"),
    "utf8",
  );
  assert.equal(
    await detectSmartEnvQueryProvider(root, vectors[0].model),
    "ollama",
    "latest append-only registry provider must win for the selected key",
  );
  const duplicateVectors = await loadSmartEnv(root);
  assert.equal(
    duplicateVectors.length,
    1,
    "latest append-only registry dimensions must drive the current vector fingerprint",
  );
  assert.equal(duplicateVectors[0].vec.length, 1024);

  await writeFile(
    path.join(root, "embedding_models", "embedding_models.ajson"),
    [
      '"embedding_models:ollama#bge": ' + JSON.stringify({
        provider_key: "ollama", model_key: "TaylorAI/bge-micro-v2", dims: 384,
      }),
      '"embedding_models:transformers#bge": ' + JSON.stringify({
        provider_key: "transformers", model_key: "TaylorAI/bge-micro-v2", dims: 384,
      }),
    ].join(",\n"),
    "utf8",
  );
  await writeFile(
    path.join(root, "smart_env.json"),
    JSON.stringify({ embedding_models: { default_model_key: "ollama#bge" } }),
    "utf8",
  );
  const bgeModel = "TaylorAI/bge-micro-v2";
  const bgeProvider = await detectSmartEnvQueryProvider(root, bgeModel);
  assert.equal(bgeProvider, "ollama", "selected registry entry wins over the model name");
  const bgeSelection = await getQueryEmbedder({
    provider: "auto", vaultProvider: bgeProvider, vaultModel: bgeModel,
  });
  assert.equal(bgeSelection.provider, "ollama");
  assert.equal(bgeSelection.model, bgeModel);
  await writeFile(
    path.join(root, "smart_env.json"),
    JSON.stringify({ embedding_models: { default_model_key: "transformers#bge" } }),
    "utf8",
  );
  assert.equal(await detectSmartEnvQueryProvider(root, bgeModel), "transformers");
  // @huggingface/transformers is an optional peer: cover whichever branch this install exercises.
  const transformersInstalled = (() => {
    try {
      import.meta.resolve("@huggingface/transformers");
      return true;
    } catch {
      return false;
    }
  })();
  const builtInSelection = getQueryEmbedder({
    provider: "auto", vaultProvider: "transformers", vaultModel: bgeModel,
  });
  if (transformersInstalled) {
    const selected = await builtInSelection;
    assert.equal(selected.provider, "transformers", "a Transformers index is queried with Transformers");
    assert.equal(selected.model, bgeModel);
  } else {
    await assert.rejects(
      builtInSelection,
      /needs the optional package @huggingface\/transformers/u,
      "a Transformers index without the optional package must name the package, not fall back to another provider",
    );
  }
  await assert.rejects(
    getQueryEmbedder({
      provider: "auto", vaultProvider: "transformers", vaultModel: "sentence-transformers/all-MiniLM-L6-v2",
    }),
    /Unsupported Smart Connections built-in model/u,
    "a built-in model without a known query profile must be refused",
  );
  await assert.rejects(
    getQueryEmbedder({
      provider: "auto", vaultProvider: "unsupported-provider", vaultModel: bgeModel,
    }),
    /Unsupported Smart Connections query provider/u,
    "an unknown provider must not silently fall back to Ollama",
  );
  await rm(path.join(root, "smart_sources", fingerprint));
  await assert.rejects(
    loadSmartEnv(root),
    /No current Smart Environment v3 embeddings/,
    "an absent current-model index must not silently use legacy vectors",
  );
  await rm(path.join(root, "smart_sources"), { recursive: true });
  const legacy = await loadSmartEnv(root);
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].notePath, "Legacy.md");
  console.log("PASS: current Smart Environment v3 vectors and legacy fallback");
} finally {
  await rm(root, { recursive: true, force: true });
}
