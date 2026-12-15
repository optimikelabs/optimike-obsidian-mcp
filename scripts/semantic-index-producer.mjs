#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { modelFingerprint, smartTextHash } from "../dist/services/smartEnvV3.js";
import { transformersOverLength } from "../dist/services/semanticEncoderProfile.js";
import { fitsSemanticGenerationBudget } from "../dist/services/externalSemanticGeneration.js";
import { MAX_SEMANTIC_GENERATION_MAX_ROWS, semanticGenerationBudget } from "../dist/services/semanticGenerationBudget.js";
import { bitnetClient, isSha256 } from "./semantic-index/bitnet.mjs";
import { transformersClient } from "./semantic-index/transformers.mjs";
import { defaultSampleLimit, maxSampleLimit, scanBootstrap, verifyBootstrap } from "./semantic-index/bootstrap.mjs";
import { exclusionMatcher, readSmartEnvSelection } from "./semantic-index/smart-env-selection.mjs";
import {
  currentFile, jsonLine, readActiveGeneration, readManifest, readVector, readerFootprint, sealGeneration, sourceFile,
  sourceLine, syncDirectory, validateGeneration, vectorFiles, writeSynced,
} from "./semantic-index/generation.mjs";
import { inventory, lineWindows, parserRevision, readSource, readSourceParts, resolveRoots, sha256, verifyIncludedSources, verifySources } from "./semantic-index/vault.mjs";
import { createVectorCache, runIndexService } from "./semantic-index/service.mjs";
import { withProducerLease } from "./semantic-index/producer-lease.mjs";

// Recorded in each generation: a note is resumed from a generation built by the same producer version only.
const producerVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;

const help = `Usage: optimike-semantic-index --enable --vault DIR --index DIR --endpoint ORIGIN
       --model ID --revision REV --model-sha256 SHA256 [--rebuild]
       [--exclude-path RELATIVE/PATH]... [--exclude-heading TITLE]...
       [--min-note-chars N] [--min-block-chars N] [--long-note-windows]
       [--max-deletion-percent 10] [--max-deletions 50]
       [--allow-deletions] [--allow-insecure-http]

       --backend transformers replaces --endpoint with --model-dir DIR: a local
       directory holding MODEL/ files of a sealed Transformers.js model, encoded
       in process without download.

       --long-note-windows (transformers only, off by default) encodes a note
       over the model context as consecutive line windows that each fit it:
       the windows become its sections and their normalized mean its note row;
       a single line over the context is split into windows of that line.

       Before publishing, a generation that would take a CURRENT the reader
       admits over SMART_ENV_GENERATION_MAX_ROWS (read like the reader reads
       it) is refused and CURRENT is kept.

       optimike-semantic-index service --enable <same options, except --rebuild and --allow-deletions>
       [--poll-ms 15000] [--debounce-ms 5000]
       [--keep-generations 2] [--max-generations 4] [--reader-grace-seconds 60]

       optimike-semantic-index bootstrap --enable --from-smart-env DIR --vault DIR
       --index DIR --endpoint ORIGIN --model ID --revision REV
       --model-sha256 SHA256 [--verify-only] [--max-samples 20..500]
       [--allow-selection-mismatch]
       [--exclude-path RELATIVE/PATH]... [--exclude-heading TITLE]...
       [--min-note-chars N] [--min-block-chars N]

Build and publish a Smart Environment v3 document index outside the vault.
Bootstrap requires an index without CURRENT and adopts the source's Smart
Environment selection settings. --verify-only reports coverage and sample
agreement without encoding the remaining rows or publishing.
`;

async function withFiles(callback) {
  const handles = [];
  try {
    return await callback(async (...options) => {
      const handle = await open(...options);
      handles.push(handle);
      return handle;
    });
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}

function previousRows(manifest) {
  const rows = new Map();
  if (manifest) {
    for (const source of Object.values(manifest.sources)) {
      rows.set(source.note.inputSha256, { kind: "notes", row: source.note.row, provenance: source.note.provenance });
      for (const block of Object.values(source.blocks)) {
        rows.set(block.inputSha256, { kind: "sections", row: block.row, provenance: block.provenance });
      }
    }
  }
  return rows;
}

async function populate(staging, vault, scan, client, manifest, previous, hashes, imported, signal, deferred, vectorCache) {
  const { fingerprint, stats, sources, chunking, model, skipped } = manifest;
  const files = vectorFiles(fingerprint);
  const digests = { notes: createHash("sha256"), sections: createHash("sha256") };
  await withFiles(async openFile => {
    const output = {
      notes: await openFile(path.join(staging, files.notes), "wx", 0o600),
      sections: await openFile(path.join(staging, files.sections), "wx", 0o600),
    };
    const metadata = await openFile(path.join(staging, sourceFile), "wx", 0o600);
    const cached = previousRows(previous?.manifest);
    const input = previous && {
      notes: await openFile(path.join(previous.directory, files.notes), "r"),
      sections: await openFile(path.join(previous.directory, files.sections), "r"),
    };
    const batchSize = manifest.identity.documentDevice === "cuda" ? 4 : 1;
    // Section refusals of the previous generation, kept with the note they belong to when it is reused.
    const refusedSections = new Map();
    for (const entry of previous?.manifest.skipped ?? []) {
      if (entry.blockKey === undefined) continue;
      if (!refusedSections.has(entry.path)) refusedSections.set(entry.path, []);
      refusedSections.get(entry.path).push(entry);
    }
    // A note whose path and file SHA-256 are unchanged, under the same encoding profile and producer version, is
    // resumed: its note, section or window parts and its section refusals come from the previous generation without
    // parsing or tokenizing it, and its rows are then reused like any other unchanged input.
    const resumable = previous && previous.manifest.lockHash === manifest.lockHash &&
      previous.manifest.producerVersion === producerVersion ? previous.manifest.sources : undefined;
    const resumedPart = (ref, key) => ({ ...(key && { key, range: ref.lines }), inputSha256: ref.inputSha256, readHash: ref.readHash });
    const prepare = (entry, part) => ({ ...part, relative: entry.relative, source: entry.source,
      inputSha256: part.input === undefined ? part.inputSha256 : sha256(part.input) });
    // --long-note-windows: rows encoded once for a long note's windows, reused
    // for its note row (normalized mean) and its section rows.
    const windowRows = new Map();
    const prefixed = input => manifest.identity.documentPrefix + input;
    async function meanOfWindows(part) {
      const windows = part.windows.map(window => prepare(part, window));
      const misses = windows.filter(window => !windowRows.has(window.inputSha256));
      const rows = misses.length ? await client.encode(misses, manifest) : [];
      misses.forEach((window, i) => windowRows.set(window.inputSha256, rows[i]));
      const sum = new Float64Array(model.dimensions);
      for (const window of windows) {
        const row = windowRows.get(window.inputSha256);
        if (row === null) return null;
        for (let i = 0; i < sum.length; i++) sum[i] += row.readFloatLE(i * 4);
      }
      const norm = Math.hypot(...sum);
      const mean = Buffer.allocUnsafe(sum.length * 4);
      sum.forEach((value, i) => mean.writeFloatLE(value / norm, i * 4));
      return mean;
    }
    const cacheKey = part => manifest.lockHash + ":" + part.inputSha256;
    async function appendVector(row, kind) {
      await output[kind].writeFile(row);
      digests[kind].update(row);
      return stats[kind]++;
    }
    async function writeParts(parts, kind) {
      const importedRowFor = part => imported?.get(part.relative)?.get(part.key);
      for (let start = 0; start < parts.length; start += batchSize) {
        signal.throwIfAborted();
        const batch = parts.slice(start, start + batchSize);
        const reused = new Map(batch.map(part => [part.inputSha256, vectorCache?.get(cacheKey(part))]));
        for (const part of batch) {
          if (part.windows && !importedRowFor(part) && !cached.has(part.inputSha256) &&
              reused.get(part.inputSha256) === undefined) windowRows.set(part.inputSha256, await meanOfWindows(part));
        }
        const misses = [...new Map(batch.filter(part => !part.refused && !importedRowFor(part) && !cached.has(part.inputSha256) &&
          !windowRows.has(part.inputSha256) &&
          reused.get(part.inputSha256) === undefined).map(part => [part.inputSha256, part])).values()];
        if (misses.some(part => part.input === undefined)) throw Error("A resumed input has no row in the previous generation");
        const encoded = misses.length ? await client.encode(misses, manifest) : [];
        const fresh = new Map(misses.map((part, index) => {
          vectorCache?.set(cacheKey(part), encoded[index]);
          return [part.inputSha256, encoded[index]];
        }));
        for (const part of batch) {
          if (part.refused) {
            skipped.push(part.refused);
            continue;
          }
          const existing = cached.get(part.inputSha256);
          const importedRow = importedRowFor(part);
          if (importedRow && importedRow.inputSha256 !== part.inputSha256) {
            throw Error("Imported input changed during bootstrap");
          }
          const reusedRow = reused.get(part.inputSha256);
          const row = importedRow?.vector ?? (existing
            ? await readVector(input[existing.kind], existing.row, model.dimensions)
            : reusedRow === undefined ? (windowRows.has(part.inputSha256) ? windowRows : fresh).get(part.inputSha256) : reusedRow);
          if (row === null) {
            skipped.push({ path: part.relative, reason: "document_too_long", ...(part.key && { blockKey: part.key }) });
            continue;
          }
          const provenance = importedRow ? "sc-hash32" : existing?.provenance;
          const ref = { row: await appendVector(row, kind), readHash: part.readHash ?? smartTextHash(part.text), inputSha256: part.inputSha256,
            ...(provenance && { provenance }) };
          if (part.key) part.source.blocks[part.key] = { ...ref, lines: part.range };
          else part.source.note = ref;
          const disposition = importedRow ? "imported" : existing || reusedRow !== undefined ? "reused" : "encoded";
          stats[disposition]++;
          if (manifest.bootstrap && disposition !== "reused") manifest.bootstrap[disposition][kind]++;
        }
      }
    }
    // Encode notes across files first, so a refused note never leaves orphan
    // block rows. Keep only a bounded window of parsed notes in memory.
    async function writeWindow(entries) {
      for (const entry of chunking.longNotes ? entries : []) {
        if (entry.resumed || await client.tokens(prefixed(entry.note.input)) <= model.max_tokens) continue;
        const { windows, overLength } = await lineWindows(entry.relative, entry.note.text, model.max_tokens,
          input => client.tokens(prefixed(input)));
        for (const line of overLength) skipped.push({ path: entry.relative, reason: "document_too_long", lines: [line, line] });
        if (overLength.length || !windows.length) continue;
        entry.note = { ...entry.note, windows };
        entry.blocks = windows;
      }
      await writeParts(entries.map(entry => prepare(entry, entry.note)), "notes");
      const accepted = entries.filter(entry => entry.source.note);
      await writeParts(accepted.flatMap(entry => entry.blocks.map(part => prepare(entry, part))), "sections");
      windowRows.clear();
      for (const { relative, source } of accepted) {
        sources[relative] = source;
        await metadata.writeFile(sourceLine(relative, source, fingerprint));
      }
    }
    let window = [];
    for (const [relative, expected] of scan.files) {
      signal.throwIfAborted();
      let sourceParts;
      if (!deferred?.has(relative)) {
        try {
          sourceParts = await readSourceParts(vault, relative, expected, chunking,
            digest => resumable?.[relative]?.sha256 === digest);
        } catch (error) {
          if (!deferred || !["ENOENT", "SOURCE_DRIFT"].includes(error.code)) throw error;
          deferred.add(relative);
        }
      }
      if (!sourceParts) {
        await writeWindow(window);
        window = [];
        const old = previous?.manifest.sources[relative];
        if (!old) {
          delete manifest.inventoryStamps[relative];
          continue;
        }
        const copyPart = async (part, kind) => {
          const row = await readVector(input[kind], part.row, model.dimensions);
          stats.reused++;
          return { ...part, row: await appendVector(row, kind) };
        };
        const source = { ...old, note: await copyPart(old.note, "notes"), blocks: Object.create(null) };
        for (const [key, part] of Object.entries(old.blocks)) source.blocks[key] = await copyPart(part, "sections");
        skipped.push(...refusedSections.get(relative) ?? []);
        // Parts chunked by another producer version: this generation records no version, so none is resumed from it.
        if (previous.manifest.producerVersion !== producerVersion) delete manifest.producerVersion;
        sources[relative] = source;
        hashes.set(relative, old.sha256);
        manifest.inventoryStamps[relative] = previous.manifest.inventoryStamps?.[relative] ?? "";
        await metadata.writeFile(sourceLine(relative, source, fingerprint));
        continue;
      }
      const { digest, parts, reason, resumed } = sourceParts;
      hashes.set(relative, digest);
      if (resumed) {
        const { tags, note, blocks } = resumable[relative];
        // A refused section has no row; it is reported again at its place among the parts.
        window.push({ relative, source: { sha256: digest, tags, note: null, blocks: Object.create(null) }, resumed,
          note: resumedPart(note), blocks: [...Object.entries(blocks).map(([key, ref]) => resumedPart(ref, key)),
            ...(refusedSections.get(relative) ?? []).map(entry => ({ key: entry.blockKey, refused: entry }))] });
      } else if (parts) {
        const { tags, note, blocks } = parts;
        window.push({ relative, source: { sha256: digest, tags, note: null, blocks: Object.create(null) }, note, blocks });
      } else {
        skipped.push({ path: relative, reason });
        continue;
      }
      if (window.length === batchSize) {
        await writeWindow(window);
        window = [];
      }
    }
    await writeWindow(window);
    await Promise.all([metadata.sync(), output.notes.sync(), output.sections.sync()]);
  });
  return Object.fromEntries(Object.entries(digests).map(([kind, hash]) => [kind, hash.digest("hex")]));
}

async function deletionMarker(index, generation) {
  if (!generation) return false;
  const filename = path.join(index, "ALLOW_DELETIONS");
  try {
    const stat = await lstat(filename);
    return stat.isFile() && stat.size <= 80 && await readFile(filename, "utf8") === generation + "\n";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

async function consumeDeletionMarker(index, generation) {
  if (!await deletionMarker(index, generation)) return false;
  const claimed = path.join(index, ".ALLOW_DELETIONS-" + randomUUID());
  try {
    await rename(path.join(index, "ALLOW_DELETIONS"), claimed);
    const stat = await lstat(claimed);
    return stat.isFile() && stat.size <= 80 && await readFile(claimed, "utf8") === generation + "\n";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  } finally {
    await rm(claimed, { force: true });
  }
}

function countDeletions(missing, previousSources, addedHashes) {
  const additions = new Map();
  for (const hash of addedHashes) additions.set(hash, (additions.get(hash) ?? 0) + 1);
  let deletions = 0;
  for (const relative of missing) {
    const hash = previousSources[relative].sha256;
    const available = additions.get(hash);
    if (available) additions.set(hash, available - 1);
    else deletions++;
  }
  return deletions;
}

// The reader refuses a generation over its memory budget, and hybrid search falls back to lexical results. A
// generation that would replace a CURRENT the reader admits by one it refuses is not published: CURRENT and its
// generation stay as they are, nothing is truncated or dropped to fit, and no budget is raised. Without CURRENT, or
// with a CURRENT already over the budget, there is no readable generation to keep, and the build publishes.
async function guardReaderBudget(previous, staging, persisted, budget) {
  if (!previous || !fitsSemanticGenerationBudget(await readerFootprint(previous.directory, previous.manifest), budget)) return;
  const footprint = await readerFootprint(staging, persisted);
  if (fitsSemanticGenerationBudget(footprint, budget)) return;
  const { model: { dimensions }, vectors } = persisted;
  const rows = vectors.notes.count + vectors.sections.count;
  const causes = [
    rows > budget.maxRows && `${rows} vector rows for at most ${budget.maxRows}`,
    dimensions > 4096 && `${dimensions} dimensions for at most 4096`,
    rows * dimensions * 4 > 160 * 1024 * 1024 && `${rows * dimensions * 4} vector bytes for at most ${160 * 1024 * 1024}`,
    footprint.metadataBytes > 48n * 1024n * 1024n && `${footprint.metadataBytes} metadata bytes for at most ${48 * 1024 * 1024}`,
  ].filter(Boolean);
  const advice = rows > budget.maxRows && rows <= MAX_SEMANTIC_GENERATION_MAX_ROWS
    ? "Raise SMART_ENV_GENERATION_MAX_ROWS for the reader and the producer, or index fewer notes"
    : "Index fewer notes";
  throw Object.assign(Error(`The generation exceeds the reader memory budget (${causes.join(", ")}); CURRENT was preserved. ${advice}`),
    { code: "READER_BUDGET" });
}

async function build(options, vault, index, client, smartEnv, { service, signal, vectorCache }) {
  signal.throwIfAborted();
  const id = "g-" + randomUUID();
  const generations = path.join(index, "generations");
  const staging = path.join(index, ".staging-" + id);
  const pending = path.join(index, ".CURRENT-" + id);
  const target = path.join(generations, id);
  const previous = await readActiveGeneration(index);
  if (smartEnv && previous) throw Error("Bootstrap requires an index without CURRENT");
  const smartEnvSelection = smartEnv ? await readSmartEnvSelection(smartEnv)
    : previous?.manifest.chunking.smartEnvSelection;
  const excludedByProfile = exclusionMatcher(smartEnvSelection);
  const scan = await inventory(vault, options["exclude-path"], excludedByProfile);
  if (previous && previous.manifest.vaultBinding !== scan.binding) {
    throw Error("Vault root or volume differs from the active generation");
  }
  const skipped = [...scan.unsafePaths.keys()].map(relative => ({ path: relative, reason: "invalid_note_path" }));
  function requireNotes(count) {
    if (!count) {
      const summary = skipped.length ? ` Skipped: ${JSON.stringify(skipped)}` : "";
      throw Error("An external semantic generation requires at least one Markdown note." + summary);
    }
  }
  requireNotes(scan.files.size);
  const previousSources = previous?.manifest.sources ?? {};
  const activePaths = Object.keys(previousSources);
  let deletionOverride = options["allow-deletions"];
  const exceedsLimit = count => count > options["max-deletions"] ||
    count * 100 > activePaths.length * options["max-deletion-percent"];
  async function guardDeletions(count, detail) {
    if (deletionOverride || !exceedsLimit(count)) return;
    signal.throwIfAborted();
    if (service && await consumeDeletionMarker(index, previous?.manifest.generation)) {
      deletionOverride = true;
      return;
    }
    const option = service ? "creating the generation-bound ALLOW_DELETIONS marker" : "using --allow-deletions";
    throw Object.assign(Error(`Deletion limit exceeded (${count} of ${activePaths.length} active notes ${detail}). Verify the vault before ${option}`),
      { code: "DELETION_GUARD" });
  }
  const missing = activePaths.filter(relative => !scan.files.has(relative));
  const added = [];
  if (service && exceedsLimit(missing.length)) {
    for (const [relative, stamp] of scan.files) {
      signal.throwIfAborted();
      if (!Object.hasOwn(previousSources, relative)) added.push(sha256(await readSource(vault, relative, stamp)));
    }
  }
  await guardDeletions(countDeletions(missing, previousSources, added), "missing or reader-incompatible");
  const profile = await client.profile();
  const chunking = {
    version: smartEnvSelection ? "smart-env-v3-selection-v2" : "bitnet-markdown-v3",
    jsbrains: parserRevision,
    notes: "breadcrumb + full Markdown, removing excluded heading lines",
    minNoteChars: (options["min-note-chars"] ?? smartEnvSelection?.minNoteChars) || 300,
    sections: smartEnvSelection ? "Smart Environment v3 range selection outside frontmatter and excluded headings"
      : "SmartBlock.should_embed selection outside frontmatter and excluded heading ranges",
    minBlockChars: options["min-block-chars"] ?? smartEnvSelection?.minBlockChars ?? 300,
    overLength: profile.model.provider_key === "transformers" ? transformersOverLength
      : "skip inputs that exceed the BitNet context",
    excludedPaths: [...new Set(options["exclude-path"])].sort(),
    excludedHeadings: [...new Set([...(smartEnvSelection?.headings ?? []), ...options["exclude-heading"]])].sort(),
    ...(smartEnvSelection && { smartEnvSelection, blockMaxTokens: profile.model.max_tokens }),
    ...(options["long-note-windows"] && {
      longNotes: "over-context note: consecutive line windows from line 1 within max_tokens as sections, note row = L2-normalized mean of window rows",
    }),
  };
  if (chunking.longNotes && (!client.tokens || chunking.excludedHeadings.length)) {
    throw Error("--long-note-windows requires --backend transformers and no excluded headings");
  }
  const lockHash = sha256(JSON.stringify({ ...profile, chunking }));
  const fingerprint = modelFingerprint(profile.model);
  if (previous && !options.rebuild && (previous.manifest.lockHash !== lockHash ||
      previous.manifest.fingerprint !== fingerprint)) {
    throw Error("Encoding profile changed. Use --rebuild to encode every document under the new profile");
  }
  const reusable = options.rebuild ? null : previous;
  if (reusable) await validateGeneration(reusable.directory, reusable.manifest);

  const manifest = {
    version: 1,
    generation: id,
    createdAt: new Date().toISOString(),
    inventoryStamps: Object.fromEntries([...scan.files, ...scan.unsafePaths]),
    ...profile,
    chunking,
    vaultBinding: scan.binding,
    fingerprint,
    lockHash,
    producerVersion,
    sources: Object.create(null),
    skipped,
    stats: { notes: 0, sections: 0, encoded: 0, reused: 0 },
  };
  const hashes = new Map();
  async function verifyProfile() {
    if (sha256(JSON.stringify({ ...await client.profile(), chunking })) !== lockHash) {
      throw Error("BitNet identity changed during build");
    }
    if (smartEnv && JSON.stringify(await readSmartEnvSelection(smartEnv)) !== JSON.stringify(smartEnvSelection)) {
      throw Error("Smart Environment selection settings changed during build");
    }
  }
  let imported;
  if (smartEnv) {
    const bootstrap = await scanBootstrap(smartEnv, vault, scan, manifest);
    const { sectionsWithRuleMismatch } = bootstrap.report;
    if (sectionsWithRuleMismatch && !options["verify-only"] && !options["allow-selection-mismatch"]) {
      throw Error(`Smart Environment selection rule mismatch for ${sectionsWithRuleMismatch} section(s). Use --verify-only to inspect the scan or --allow-selection-mismatch to re-encode those sections`);
    }
    try {
      await verifyBootstrap(bootstrap, vault, scan, client, manifest, Number(options["max-samples"] ?? defaultSampleLimit));
      await verifyProfile();
    } catch (error) {
      if (options["verify-only"]) console.log(JSON.stringify(bootstrap.report));
      throw error;
    }
    if (options["verify-only"]) return { receipt: bootstrap.report };
    imported = bootstrap.rows;
    const { source, modelMatched, verification, sectionSelection } = bootstrap.report;
    manifest.bootstrap = {
      source, modelMatched, imported: { notes: 0, sections: 0 }, encoded: { notes: 0, sections: 0 },
      verification, sectionSelection, sectionsWithRuleMismatch,
    };
    manifest.stats.imported = 0;
  }
  const directories = ["smart_sources", "smart_blocks", "embedding_models"];
  const deferred = service ? new Set() : undefined;
  const initialStamps = { ...manifest.inventoryStamps };
  const initialSkipped = [...skipped];
  const initialStats = { ...manifest.stats };
  const previousHashes = previous?.manifest.inventoryHashes ??
    Object.fromEntries(Object.entries(previousSources).map(([relative, source]) => [relative, source.sha256]));

  for (;;) {
    manifest.inventoryStamps = { ...initialStamps };
    manifest.producerVersion = producerVersion;
    manifest.sources = Object.create(null);
    manifest.skipped = [...initialSkipped];
    manifest.stats = { ...initialStats };
    hashes.clear();
    await mkdir(staging, { mode: 0o700 });
    let sealed = false;
    let published = false;
    try {
      for (const directory of directories) await mkdir(path.join(staging, directory), { mode: 0o700 });
      const digests = await populate(staging, vault, scan, client, manifest, reusable, hashes, imported, signal, deferred, vectorCache);
      manifest.inventoryHashes = Object.fromEntries(hashes);
      if (deferred?.size && (!manifest.stats.notes || (previous && hashes.size === Object.keys(previousHashes).length &&
          [...hashes].every(([relative, digest]) => previousHashes[relative] === digest)))) {
        throw Object.assign(Error("Waiting for a stable Markdown source"), { code: "SOURCE_DRIFT" });
      }
      const belowMinimum = new Set(manifest.skipped.filter(item => item.reason === "note_below_min_size").map(item => item.path));
      const lost = activePaths.filter(relative => !manifest.sources[relative] && !belowMinimum.has(relative));
      const newHashes = service ? Object.entries(manifest.sources)
        .filter(([relative]) => !Object.hasOwn(previousSources, relative)).map(([, source]) => source.sha256) : [];
      const deletions = countDeletions(lost, previousSources, newHashes);
      await guardDeletions(deletions, "not publishable");
      requireNotes(manifest.stats.notes);
      manifest.builtAt = new Date().toISOString();
      manifest.coverage = { indexedNotes: manifest.stats.notes, candidateNotes: scan.files.size + scan.unsafePaths.size,
        indexedSections: manifest.stats.sections };
      await sealGeneration(staging, manifest);
      const persisted = await readManifest(staging, id);
      if (persisted.vectors.notes.sha256 !== digests.notes || persisted.vectors.sections.sha256 !== digests.sections) {
        throw Error("Persisted vectors do not match encoded rows");
      }
      await validateGeneration(staging, persisted);
      await guardReaderBudget(previous, staging, persisted, options.readerBudget);
      for (const directory of directories) await syncDirectory(path.join(staging, directory));
      await syncDirectory(staging);
      await rename(staging, target);
      sealed = true;
      await syncDirectory(generations);

      await writeSynced(pending, id + "\n");
      await verifyProfile();
      if (service) {
        const included = Object.entries(manifest.sources)
          .filter(([relative]) => !deferred.has(relative)).map(([relative, source]) => [relative, source.sha256]);
        const drifted = await verifyIncludedSources(vault, scan.binding, included, signal);
        if (drifted.size) {
          for (const relative of drifted) deferred.add(relative);
          continue;
        }
      } else {
        await verifySources(vault, options["exclude-path"], scan, hashes, excludedByProfile);
      }
      signal.throwIfAborted();
      try {
        await rename(pending, path.join(index, currentFile));
        published = true;
      } catch (error) {
        throw Error(`CURRENT replacement failed (${error.code}); the previous pointer was preserved`);
      }
      try {
        await syncDirectory(index);
      } catch (error) {
        console.error("CURRENT was replaced, but syncing its directory failed:", error.code);
        process.exitCode = 1;
      }
      return {
        publication: { directory: target, manifest },
        receipt: { generation: id, ...manifest.stats, deletions, skipped: manifest.skipped },
      };
    } finally {
      if (sealed && !published) await rm(target, { recursive: true, force: true });
      await rm(staging, { recursive: true, force: true });
      await rm(pending, { force: true });
    }
  }
}

async function main() {
  const { values: options, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean", short: "h" },
    enable: { type: "boolean" },
    vault: { type: "string" },
    index: { type: "string" },
    endpoint: { type: "string" },
    backend: { type: "string", default: "bitnet" },
    "model-dir": { type: "string" },
    model: { type: "string" },
    revision: { type: "string" },
    "model-sha256": { type: "string" },
    "allow-insecure-http": { type: "boolean" },
    rebuild: { type: "boolean" },
    "allow-deletions": { type: "boolean" },
    "max-deletions": { type: "string", default: "50" },
    "max-deletion-percent": { type: "string", default: "10" },
    "min-note-chars": { type: "string" },
    "min-block-chars": { type: "string" },
    "long-note-windows": { type: "boolean" },
    "from-smart-env": { type: "string" },
    "verify-only": { type: "boolean" },
    "max-samples": { type: "string" },
    "allow-selection-mismatch": { type: "boolean" },
    "poll-ms": { type: "string" },
    "debounce-ms": { type: "string" },
    "keep-generations": { type: "string" },
    "max-generations": { type: "string" },
    "reader-grace-seconds": { type: "string" },
    "exclude-path": { type: "string", multiple: true, default: [] },
    "exclude-heading": { type: "string", multiple: true, default: [] },
  } });
  if (options.help) {
    console.log(help);
    return;
  }
  if (!options.enable) throw Error("Semantic index production requires --enable");
  const bootstrap = positionals.length === 1 && positionals[0] === "bootstrap";
  const service = positionals.length === 1 && positionals[0] === "service";
  if (bootstrap ? !options["from-smart-env"]?.trim() || options.rebuild
    : (!service && positionals.length) || (service && options.rebuild) ||
      options["from-smart-env"] !== undefined || options["verify-only"] ||
      options["allow-selection-mismatch"]) {
    throw Error("Invalid bootstrap options. Run with --help");
  }
  if (service && options["allow-deletions"]) throw Error("Service mode requires a one-use ALLOW_DELETIONS marker");
  for (const [name, fallback, minimum, maximum] of [
    ["poll-ms", "15000", 50, 300_000], ["debounce-ms", "5000", 0, 300_000],
    ["keep-generations", "2", 0, 1000], ["max-generations", "4", 2, 1002],
    ["reader-grace-seconds", "60", 1, 604_800],
  ]) {
    const raw = options[name];
    if (!service && raw !== undefined) throw Error(`--${name} requires service mode`);
    const value = Number(raw ?? fallback);
    if (!/^\d+$/u.test(raw ?? fallback) || value < minimum || value > maximum) {
      throw Error(`--${name} must be an integer from ${minimum} to ${maximum}`);
    }
    options[name] = value;
  }
  if (options["keep-generations"] > options["max-generations"] - 2) {
    throw Error("--keep-generations must leave room for CURRENT and its next generation");
  }
  if (options["max-samples"] !== undefined && (!bootstrap || !/^\d{2,3}$/u.test(options["max-samples"]) ||
      Number(options["max-samples"]) < 20 || Number(options["max-samples"]) > maxSampleLimit)) {
    throw Error(`--max-samples requires bootstrap and an integer from 20 to ${maxSampleLimit}`);
  }
  const local = options.backend === "transformers";
  if (!["bitnet", "transformers"].includes(options.backend) ||
      ["vault", "index", local ? "model-dir" : "endpoint", "model", "revision"].some(key => !options[key]?.trim()) ||
      options[local ? "endpoint" : "model-dir"] !== undefined ||
      !isSha256(options["model-sha256"])) throw Error("Missing or invalid required option. Run with --help");
  if (options["exclude-path"].some(relative => relative.includes("\\") ||
      relative.split("/").some(part => !part || part === "." || part === ".."))) {
    throw Error("Exclusions must be vault-relative paths with forward slashes");
  }
  if (options["exclude-heading"].some(title => !title.trim())) throw Error("Heading exclusions must be nonempty");
  for (const [key, max] of [["max-deletions", Number.MAX_SAFE_INTEGER], ["max-deletion-percent", 100],
    ["min-note-chars", Number.MAX_SAFE_INTEGER], ["min-block-chars", Number.MAX_SAFE_INTEGER]]) {
    if (options[key] === undefined) continue;
    const value = Number(options[key]);
    if (!/^\d+$/u.test(options[key]) || !Number.isSafeInteger(value) || value > max) {
      throw Error(`--${key} must be an integer from 0 to ${max}`);
    }
    options[key] = value;
  }
  // The reader's own budget settings and validation (SMART_ENV_GENERATION_MAX_ROWS and the worker heap): an invalid
  // value or combination is refused before anything is encoded.
  options.readerBudget = semanticGenerationBudget();
  const controller = new AbortController();
  const client = local
    ? transformersClient(options["model-dir"], options.model, options.revision, options["model-sha256"])
    : bitnetClient(
      options.endpoint, options.model, options.revision, options["model-sha256"], controller.signal, options["allow-insecure-http"],
    );
  const { vault, index } = await resolveRoots(options.vault, options.index);
  const smartEnv = bootstrap ? (await resolveRoots(options["from-smart-env"], index)).vault : undefined;
  await mkdir(index, { recursive: true, mode: 0o700 });
  if (await realpath(index) !== index) throw Error("Index path changed during setup");
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await withProducerLease(index, controller, async () => {
      const generations = path.join(index, "generations");
      await mkdir(generations, { recursive: true, mode: 0o700 });
      if (!(await lstat(generations)).isDirectory() || await realpath(generations) !== generations) {
        throw Error("Generations path must be a regular directory under the index root");
      }
      for (const entry of await readdir(index)) {
        if (/^\.(?:(?:staging|CURRENT)-g-|(?:SERVICE|RETIREMENTS)\.json-|ALLOW_DELETIONS-|producer\.lock\.)[a-f0-9-]{36}$/u.test(entry)) {
          await rm(path.join(index, entry), { recursive: true, force: true });
        }
      }
      const signal = controller.signal;
      if (service) {
        const vectorCache = createVectorCache();
        await runIndexService({
          index, vault, active: await readActiveGeneration(index),
          scan: active => inventory(vault, options["exclude-path"],
            exclusionMatcher(active?.manifest.chunking.smartEnvSelection)),
          build: async () => (await build(options, vault, index, client, undefined, { service, signal, vectorCache })).publication,
          allowDeletions: active => deletionMarker(index, active?.manifest.generation),
          pollMs: options["poll-ms"], debounceMs: options["debounce-ms"],
          keep: options["keep-generations"], maxGenerations: options["max-generations"],
          graceMs: options["reader-grace-seconds"] * 1000, controller,
        });
      } else {
        console.log(JSON.stringify((await build(options, vault, index, client, smartEnv, { service, signal })).receipt));
      }
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

main().catch(error => {
  // Filesystem errors include local paths. Emit only their code.
  console.error("Semantic index producer:", /^(EMBEDDING_|SOURCE_DRIFT$|DELETION_GUARD$|READER_BUDGET$)/u.test(error.code ?? "") ? error.message : error.code ?? error.message);
  process.exitCode = 1;
});
