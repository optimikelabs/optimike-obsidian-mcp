// Run after npm run build. A fresh process measures the reader after fixture creation exits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { activateGeneration } from "./fixtures/semantic-generation-pointer.mjs";
import { SemanticGenerationAcquisition } from "../dist/services/semanticGenerationAcquisition.js";
import { semanticVaultBinding } from "../dist/services/semanticVaultBinding.js";
import { smartModelFingerprint } from "../dist/services/smartEnvV3.js";
import { sealGeneration, sourceLine, vectorFiles } from "./semantic-index/generation.mjs";

const notes = 7_300;
const sections = 46_000;
const dimensions = 640;
const model = { provider_key: "ollama", model_key: "synthetic-bench", dimensions };
const fingerprint = smartModelFingerprint(model);
const sha = value => createHash("sha256").update(value).digest("hex");
const mib = bytes => +(bytes / 2 ** 20).toFixed(2);

async function generate(root, id) {
  const dir = path.join(root, "generations", id);
  for (const sub of ["smart_sources", "smart_blocks", "embedding_models"]) await mkdir(path.join(dir, sub), { recursive: true });
  const vectors = vectorFiles(fingerprint);
  const batch = Buffer.alloc(dimensions * 4 * 512);
  for (let i = 0; i < 512; i++) batch.writeFloatLE(id === "a" ? 1 : -1, i * dimensions * 4);
  for (const [file, count] of [[vectors.notes, notes], [vectors.sections, sections]]) {
    const handle = await open(path.join(dir, file), "wx");
    try {
      for (let i = 0; i < count; i += 512) await handle.writeFile(batch.subarray(0, Math.min(512, count - i) * dimensions * 4));
    } finally { await handle.close(); }
  }
  const sources = {};
  const records = await open(path.join(dir, "smart_sources/smart_sources.ajson"), "wx");
  try {
    let next = 0;
    for (let i = 0; i < notes; i++) {
      const file = "Notes/Synthetic-" + i + ".md";
      const part = (row, key) => ({ row, readHash: (row + 1).toString(36), inputSha256: sha(file + key + id) });
      const blocks = {};
      for (let j = 0; next < Math.floor((i + 1) * sections / notes); j++, next++) {
        blocks["#Heading" + j] = { ...part(next, "#Heading" + j), lines: [2 * j + 1, 2 * j + 2] };
      }
      sources[file] = { sha256: sha(file + id), tags: ["bench"], note: part(i, ""), blocks };
      await records.writeFile(sourceLine(file, sources[file], fingerprint));
    }
  } finally { await records.close(); }
  const profile = { model, identity: { revision: "synthetic" }, chunking: { version: "synthetic" } };
  const vault = path.join(root, "vault");
  await sealGeneration(dir, {
    version: 1, generation: id, builtAt: new Date().toISOString(), ...profile,
    lockHash: sha(JSON.stringify(profile)), vaultBinding: semanticVaultBinding(vault, await lstat(vault, { bigint: true })),
    sources, fingerprint, stats: { notes, sections, encoded: notes + sections, reused: 0 },
    coverage: { indexedNotes: notes, indexedSections: sections, candidateNotes: notes },
    inventoryHashes: Object.fromEntries(Object.entries(sources).map(([file, proof]) => [file, proof.sha256])),
    inventoryStamps: Object.fromEntries(Object.keys(sources).map(file => [file, "synthetic"])),
  });
}

async function measure() {
  const pointer = process.env.SMART_ENV_GENERATION_POINTER;
  const store = new SemanticGenerationAcquisition();
  const baseline = process.memoryUsage();
  const pinned = Promise.withResolvers();
  const release = Promise.withResolvers();
  const a = store.withSnapshot(async snapshot => {
    pinned.resolve();
    await release.promise;
    assert.equal(snapshot.noteVector(0)[0], 1);
  });
  await Promise.race([pinned.promise, a]);
  try {
    await activateGeneration(pointer, "b");
    const { result } = await store.withSnapshot(snapshot => {
      assert.equal(snapshot.sectionVector(sections - 1)[0], -1);
      const both = process.memoryUsage();
      return { notes, sections, dimensions, rawMiBPerGeneration: mib((notes + sections) * dimensions * 4),
        baselineRssMiB: mib(baseline.rss), bothRssMiB: mib(both.rss),
        peakRssMiB: mib(process.resourceUsage().maxRSS * 1024), bothWorkerArrayBuffersMiB: mib(both.arrayBuffers) };
    });
    return result;
  } finally { release.resolve(); await a; }
}

const self = fileURLToPath(import.meta.url);
if (!isMainThread) {
  parentPort.postMessage(await measure());
} else if (process.argv[2] === "--generate") {
  await mkdir(path.join(process.argv[3], "vault"));
  for (const id of ["a", "b"]) await generate(process.argv[3], id);
} else {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "semantic-generation-bench-")));
  try {
    execFileSync(process.execPath, [self, "--generate", root], { stdio: "inherit" });
    const pointer = path.join(root, "CURRENT");
    await writeFile(pointer, "a\n");
    const worker = new Worker(new URL(import.meta.url), { env: { ...process.env,
      OBSIDIAN_VAULT: path.join(root, "vault"), SMART_ENV_GENERATION_POINTER: pointer,
      SMART_ENV_QUERY_FINGERPRINT: fingerprint, QUERY_EMBEDDER: "ollama", QUERY_EMBEDDER_MODEL: model.model_key,
      SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT: "90", SMART_ENV_GENERATION_MAX_AGE_SECONDS: "86400",
    } });
    worker.on("message", result => console.log(JSON.stringify(result)));
    await new Promise((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", code => code ? reject(Error("Measurement worker failed")) : resolve());
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}
