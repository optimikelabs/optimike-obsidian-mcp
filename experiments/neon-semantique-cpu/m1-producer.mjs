// M1/M2 Producer: In-process ONNX encoder (ZERO HTTP bridge, ZERO BitNet protocol).
// Reuses the repository's exact vault scanner, jsbrains chunker, lease, service loop, and Smart Env v3 layout.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";

import { modelFingerprint, smartTextHash } from "../repo/dist/services/smartEnvV3.js";
import { sourceLine } from "../repo/dist/services/producedSemanticSource.js";
import { inventory, parserRevision, readSourceParts, resolveRoots, sha256, verifyIncludedSources, verifySources } from "../repo/scripts/semantic-index/vault.mjs";
import { createVectorCache, runIndexService } from "../repo/scripts/semantic-index/service.mjs";
import { withProducerLease } from "../repo/scripts/semantic-index/producer-lease.mjs";
import { createOnnxEncoder, readProcMem } from "./onnx-encoder.mjs";

const currentFile = "CURRENT";
const manifestFile = "generation.json";
const sourceFile = "smart_sources/smart_sources.ajson";
const settingsFile = "smart_env.json";
const modelFile = "embedding_models/embedding_models.ajson";
const modelEntry = "transformers#producer";
const jsonLine = (v) => JSON.stringify(v) + "\n";
const ajson = (k, v) => JSON.stringify(k) + ": " + JSON.stringify(v) + ",\n";
const vectorFiles = (fp) => ({ notes: `smart_sources/${fp}`, sections: `smart_blocks/${fp}` });

async function writeSynced(filename, data) {
  const h = await open(filename, "wx", 0o600);
  try { await h.writeFile(data); await h.sync(); } finally { await h.close(); }
}
async function syncDir(dir) {
  const h = await open(dir, "r");
  try { await h.sync(); } finally { await h.close(); }
}
async function describeArtifact(filename) {
  const h = createHash("sha256");
  let size = 0;
  for await (const b of createReadStream(filename)) { h.update(b); size += b.length; }
  return { size, sha256: h.digest("hex") };
}
async function readActive(index) {
  let raw;
  try { raw = await readFile(path.join(index, currentFile), "utf8"); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
  const id = raw.trim();
  const directory = path.join(index, "generations", id);
  const manifest = JSON.parse(await readFile(path.join(directory, manifestFile), "utf8"));
  return { directory, manifest };
}
async function readVectorRow(handle, row, dims) {
  const bytes = Buffer.allocUnsafe(dims * 4);
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, row * bytes.length);
  if (bytesRead !== bytes.length) throw new Error("Incomplete cached vector row");
  return bytes;
}

async function buildOnce({ vault, index, encoder, options, signal, vectorCache }) {
  const t0 = performance.now();
  const id = "g-" + randomUUID();
  const generations = path.join(index, "generations");
  const staging = path.join(index, ".staging-" + id);
  const pending = path.join(index, ".CURRENT-" + id);
  const target = path.join(generations, id);

  const previous = await readActive(index);
  const scan = await inventory(vault, [], () => false);
  const p = encoder.profile;
  const model = {
    provider_key: "transformers",
    model_key: p.model,
    dimensions: p.dims,
    max_tokens: p.maxTokens,
  };
  const chunking = {
    version: "transformers-markdown-v1",
    jsbrains: parserRevision,
    minNoteChars: options["min-note-chars"] ?? 300,
    minBlockChars: options["min-block-chars"] ?? 300,
    overLength: "skip inputs that exceed model max_tokens",
    excludedPaths: [],
    excludedHeadings: [],
  };
  const lockHash = sha256(JSON.stringify({ model, onnxEncoderProfile: p, chunking }));
  const fingerprint = modelFingerprint(model);
  const reusable = previous && previous.manifest.lockHash === lockHash ? previous : null;

  const prevRows = new Map();
  if (reusable) {
    for (const s of Object.values(reusable.manifest.sources)) {
      prevRows.set(s.note.inputSha256, { kind: "notes", row: s.note.row });
      for (const b of Object.values(s.blocks)) {
        prevRows.set(b.inputSha256, { kind: "sections", row: b.row });
      }
    }
  }

  const dirs = ["smart_sources", "smart_blocks", "embedding_models"];
  await mkdir(staging, { mode: 0o700 });
  for (const d of dirs) await mkdir(path.join(staging, d), { mode: 0o700 });

  const files = vectorFiles(fingerprint);
  const manifest = {
    version: 1,
    generation: id,
    createdAt: new Date().toISOString(),
    inventoryStamps: Object.fromEntries(scan.files),
    inventoryHashes: {},
    model,
    onnxEncoderProfile: p,
    chunking,
    vaultBinding: scan.binding,
    fingerprint,
    lockHash,
    sources: Object.create(null),
    skipped: [],
    stats: { notes: 0, sections: 0, encoded: 0, reused: 0 },
  };

  let published = false;
  let sealed = false;
  const hashes = new Map();
  try {
    const outNotes = await open(path.join(staging, files.notes), "wx", 0o600);
    const outSections = await open(path.join(staging, files.sections), "wx", 0o600);
    const metaHandle = await open(path.join(staging, sourceFile), "wx", 0o600);
    const inNotes = reusable ? await open(path.join(reusable.directory, files.notes), "r") : null;
    const inSections = reusable ? await open(path.join(reusable.directory, files.sections), "r") : null;
    const handles = [outNotes, outSections, metaHandle, inNotes, inSections].filter(Boolean);

    try {
      const outMap = { notes: outNotes, sections: outSections };
      const inMap = { notes: inNotes, sections: inSections };

      async function getOrEncode(part) {
        const inputSha256 = sha256(part.input);
        const existing = prevRows.get(inputSha256);
        if (existing) {
          const bytes = await readVectorRow(inMap[existing.kind], existing.row, p.dims);
          manifest.stats.reused++;
          return { bytes, inputSha256 };
        }
        const ck = lockHash + ":" + inputSha256;
        const cached = vectorCache?.get(ck);
        if (cached !== undefined) {
          manifest.stats.reused++;
          return { bytes: cached, inputSha256 };
        }
        const enc = await encoder.encodeDocument(part.input);
        if (enc.truncated || !enc.vector) return { bytes: null, inputSha256 };
        const bytes = Buffer.allocUnsafe(p.dims * 4);
        for (let i = 0; i < p.dims; i++) bytes.writeFloatLE(enc.vector[i], i * 4);
        vectorCache?.set(ck, bytes);
        manifest.stats.encoded++;
        return { bytes, inputSha256 };
      }

      for (const [relative, expected] of scan.files) {
        signal?.throwIfAborted();
        const { digest, parts, reason } = await readSourceParts(vault, relative, expected, chunking);
        hashes.set(relative, digest);
        if (!parts) {
          manifest.skipped.push({ path: relative, reason });
          continue;
        }
        const noteRes = await getOrEncode(parts.note);
        if (!noteRes.bytes) {
          manifest.skipped.push({ path: relative, reason: "document_too_long" });
          continue;
        }
        const noteRow = manifest.stats.notes++;
        await outMap.notes.writeFile(noteRes.bytes);
        const source = {
          sha256: digest,
          tags: parts.tags,
          note: { row: noteRow, readHash: smartTextHash(parts.note.text), inputSha256: noteRes.inputSha256 },
          blocks: Object.create(null),
        };
        for (const blk of parts.blocks) {
          const bRes = await getOrEncode(blk);
          if (!bRes.bytes) {
            manifest.skipped.push({ path: relative, blockKey: blk.key, reason: "document_too_long" });
            continue;
          }
          const blkRow = manifest.stats.sections++;
          await outMap.sections.writeFile(bRes.bytes);
          source.blocks[blk.key] = {
            row: blkRow,
            readHash: smartTextHash(blk.text),
            inputSha256: bRes.inputSha256,
            lines: blk.range,
          };
        }
        manifest.sources[relative] = source;
        await metaHandle.writeFile(sourceLine(relative, source, fingerprint));
      }
      await Promise.all([metaHandle.sync(), outNotes.sync(), outSections.sync()]);
    } finally {
      await Promise.all(handles.map(h => h.close()));
    }

    manifest.inventoryHashes = Object.fromEntries(hashes);
    manifest.builtAt = new Date().toISOString();
    manifest.coverage = {
      indexedNotes: manifest.stats.notes,
      candidateNotes: scan.files.size + scan.unsafePaths.size,
      indexedSections: manifest.stats.sections,
    };

    await writeSynced(path.join(staging, settingsFile), jsonLine({ embedding_models: { default_model_key: modelEntry } }));
    await writeSynced(path.join(staging, modelFile), ajson("embedding_models:" + modelEntry, model));
    manifest.artifacts = {};
    for (const f of [sourceFile, settingsFile, modelFile, files.notes, files.sections]) {
      manifest.artifacts[f] = await describeArtifact(path.join(staging, f));
    }
    manifest.vectors = {
      encoding: "float32le",
      notes: { count: manifest.stats.notes, sha256: manifest.artifacts[files.notes].sha256 },
      sections: { count: manifest.stats.sections, sha256: manifest.artifacts[files.sections].sha256 },
    };
    await writeSynced(path.join(staging, manifestFile), jsonLine(manifest));
    for (const d of dirs) await syncDir(path.join(staging, d));
    await syncDir(staging);

    await rename(staging, target);
    sealed = true;
    await syncDir(generations);
    await writeSynced(pending, id + "\n");

    if (options.service) {
      const included = Object.entries(manifest.sources).map(([r, s]) => [r, s.sha256]);
      const drifted = await verifyIncludedSources(vault, scan.binding, included, signal);
      if (drifted.size) throw Object.assign(new Error("Source drift"), { code: "SOURCE_DRIFT" });
    } else {
      await verifySources(vault, [], scan, hashes, () => false);
    }

    await rename(pending, path.join(index, currentFile));
    published = true;
    await syncDir(index);

    const buildMs = +(performance.now() - t0).toFixed(1);
    return {
      publication: { directory: target, manifest },
      receipt: {
        generation: id,
        fingerprint,
        profileSha256: p.profileSha256,
        buildMs,
        ...manifest.stats,
        skippedCount: manifest.skipped.length,
        mem: readProcMem(),
      },
    };
  } finally {
    if (sealed && !published) await rm(target, { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
    await rm(pending, { force: true });
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      vault: { type: "string" },
      index: { type: "string" },
      model: { type: "string", default: "Xenova/multilingual-e5-small" },
      "poll-ms": { type: "string", default: "2000" },
      "debounce-ms": { type: "string", default: "500" },
      "min-note-chars": { type: "string", default: "300" },
      "min-block-chars": { type: "string", default: "300" },
    },
  });
  const service = positionals[0] === "service";
  const { vault, index } = await resolveRoots(values.vault, values.index);
  await mkdir(path.join(index, "generations"), { recursive: true, mode: 0o700 });

  const tLoad = performance.now();
  const encoder = await createOnnxEncoder({ modelId: values.model, offline: true });
  const modelLoadMs = +(performance.now() - tLoad).toFixed(1);

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const opts = {
    service,
    "min-note-chars": Number(values["min-note-chars"]),
    "min-block-chars": Number(values["min-block-chars"]),
  };

  try {
    await withProducerLease(index, controller, async () => {
      if (service) {
        const vectorCache = createVectorCache();
        console.log(JSON.stringify({ event: "service_started", pid: process.pid, modelLoadMs, mem: readProcMem() }));
        await runIndexService({
          index,
          vault,
          active: await readActive(index),
          scan: () => inventory(vault, [], () => false),
          build: async (sig) => {
            const r = await buildOnce({ vault, index, encoder, options: opts, signal: sig, vectorCache });
            console.log(JSON.stringify({ event: "published", ...r.receipt }));
            return r.publication;
          },
          allowDeletions: async () => false,
          pollMs: Number(values["poll-ms"]),
          debounceMs: Number(values["debounce-ms"]),
          keep: 2,
          graceMs: 5000,
          maxGenerations: 4,
          controller,
        });
      } else {
        const r = await buildOnce({ vault, index, encoder, options: opts, signal: controller.signal });
        console.log(JSON.stringify({ pid: process.pid, modelLoadMs, ...r.receipt }));
      }
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
