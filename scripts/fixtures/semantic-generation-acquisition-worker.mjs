import assert from "node:assert/strict";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MessageChannel, parentPort, workerData } from "node:worker_threads";
import { SemanticGenerationAcquisition } from "../../dist/services/semanticGenerationAcquisition.js";
import { readProducedSemanticSnapshot } from "../../dist/services/producedSemanticSnapshot.js";

async function pause(id) {
  const { port1, port2 } = new MessageChannel();
  parentPort.postMessage({ id, port: port2 }, [port2]);
  await once(port1, "message");
  port1.close();
}

if (workerData.pauseManifest) {
  const readFile = fs.readFile;
  fs.readFile = async (file, ...args) => {
    if (path.basename(file) === "generation.json" && path.basename(path.dirname(file)) === workerData.pauseManifest) {
      fs.readFile = readFile;
      await pause(workerData.pauseManifest);
    }
    return readFile(file, ...args);
  };
}

const loads = new Map();
const store = new SemanticGenerationAcquisition(async generation => {
  const { id } = generation;
  loads.set(id, (loads.get(id) ?? 0) + 1);
  if (loads.get(id) === 1 && workerData.pauseLoads.includes(id)) await pause(id);
  return readProducedSemanticSnapshot(generation);
});

parentPort.on("message", async ({ port, hold, checkImmutable, now, nowAfterUse, requireFresh, readError, minCoverage, maxRows, announce }) => {
  if (now !== undefined) Date.now = () => now;
  if (minCoverage !== undefined) process.env.SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT = String(minCoverage);
  if (maxRows !== undefined) process.env.SMART_ENV_GENERATION_MAX_ROWS = String(maxRows);
  const readFile = fs.readFile;
  if (readError) {
    fs.readFile = async (file, ...args) => {
      if (path.basename(file) === "generation.json") {
        throw Object.assign(new Error("Injected filesystem failure"), readError);
      }
      return readFile(file, ...args);
    };
  }
  try {
    const acquisition = store.withSnapshot(async snapshot => {
      if (hold) {
        port.postMessage({ pinned: snapshot.id });
        await once(port, "message");
      }
      const first = snapshot.notes[0];
      const vector = snapshot.noteVector(first.row);
      assert.ok(vector instanceof Float32Array);
      if (checkImmutable) {
        const original = vector[0];
        vector[0] = NaN;
        assert.equal(snapshot.noteVector(first.row)[0], original);
        assert.throws(() => first.tags.push("changed"), TypeError);
        assert.throws(() => { snapshot.registry.model.dimensions++; }, TypeError);
        assert.throws(() => { snapshot.sourceProofs[first.notePath].note.row++; }, TypeError);
        assert.throws(() => { snapshot.manifest.coverage.candidateNotes++; }, TypeError);
        if (snapshot.blocks.length) {
          const block = snapshot.sectionVector(0);
          assert.ok(block instanceof Float32Array);
          block.fill(NaN);
          assert.ok(snapshot.sectionVector(0).every(Number.isFinite));
          assert.throws(() => { snapshot.blocks[0].lineStart++; }, TypeError);
        }
      }
      if (nowAfterUse !== undefined) Date.now = () => nowAfterUse;
      return { id: snapshot.id, key: snapshot.cacheKey, notes: snapshot.notes.length, blocks: snapshot.blocks.length,
        first: first.notePath, tags: first.tags, loads: loads.get(snapshot.id) };
    }, { requireFresh });
    if (announce) parentPort.postMessage({ requested: true });
    const { result, checkedAt, ageSeconds } = await acquisition;
    port.postMessage({ result: { ...result, checkedAt, ageSeconds } });
  } catch (error) {
    port.postMessage({ error: { message: error.message, reasonCode: error.reasonCode, retryable: error.retryable } });
  } finally {
    if (readError) fs.readFile = readFile;
    port.close();
  }
});
