// M1 / M2 Search Engine (Read-only, strict D8 — zero writes to vault or index).
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { readSmartEnvV3 } from "../repo/dist/services/smartEnvV3.js";
import { semanticVaultBinding } from "../repo/dist/services/semanticVaultBinding.js";
import { indexLexicalNote, queryTerms, rankLexical } from "../repo/dist/services/rankedVaultSearch.js";
import { inventory, readSource } from "../repo/scripts/semantic-index/vault.mjs";
import { canonicalProfileDigest, readProcMem } from "./onnx-encoder.mjs";

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d ? dot / d : 0;
}

export async function inspectServiceHealth(indexDir, generationId) {
  try {
    const raw = JSON.parse(await readFile(path.join(indexDir, "SERVICE.json"), "utf8"));
    const now = Date.now();
    const alive = typeof raw.validUntil === "number" && raw.validUntil >= now;
    return {
      status: alive ? (raw.pendingChanges > 0 ? "lagging" : "active") : "stopped_or_stale",
      observedAt: raw.observedAt,
      validUntil: raw.validUntil,
      expiredMs: alive ? 0 : now - (raw.validUntil || 0),
      pendingChanges: raw.pendingChanges,
      serviceGeneration: raw.generation,
      generationMatchesCurrent: raw.generation === generationId,
      lastError: raw.lastError ?? null,
    };
  } catch (e) {
    return { status: e.code === "ENOENT" ? "no_service_heartbeat" : "unreadable" };
  }
}

export async function loadAndVerifyGeneration({ indexDir, vaultDir, encoder, maxAgeSeconds = 86400, verifyCanary = false }) {
  let rawPointer;
  try {
    rawPointer = await readFile(path.join(indexDir, "CURRENT"), "utf8");
  } catch {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "semantic_index_unavailable", retryable: false, message: "CURRENT pointer is missing" };
  }
  const generationId = rawPointer.trim();
  const genDir = path.join(indexDir, "generations", generationId);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(genDir, "generation.json"), "utf8"));
  } catch {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "semantic_publication_invalid", retryable: false, message: "Generation manifest unreadable" };
  }

  const canonVault = await realpath(vaultDir);
  const vStat = await lstat(canonVault, { bigint: true });
  if (semanticVaultBinding(canonVault, vStat) !== manifest.vaultBinding) {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "semantic_vault_binding_mismatch", retryable: false, message: "Vault binding mismatch" };
  }

  const ageSeconds = (Date.now() - Date.parse(manifest.builtAt)) / 1000;
  if (!Number.isFinite(ageSeconds) || ageSeconds < -5) {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "semantic_publication_invalid", retryable: false, message: "Invalid builtAt timestamp" };
  }
  if (ageSeconds > maxAgeSeconds) {
    return {
      ok: false,
      errorCode: "SERVICE_UNAVAILABLE",
      reasonCode: "semantic_generation_too_old",
      retryable: true,
      ageSeconds: +ageSeconds.toFixed(1),
      maxAgeSeconds,
      message: `Semantic generation is ${ageSeconds.toFixed(1)}s old (limit ${maxAgeSeconds}s)`,
    };
  }

  const sealedProfile = manifest.onnxEncoderProfile;
  if (!sealedProfile) {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "generation_encoder_profile_unknown", retryable: false, message: "Generation lacks sealed ONNX encoder profile" };
  }
  const expectedLock = createHash("sha256").update(JSON.stringify({
    model: manifest.model, onnxEncoderProfile: sealedProfile, chunking: manifest.chunking,
  })).digest("hex");
  if (expectedLock !== manifest.lockHash) {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "semantic_publication_invalid", retryable: false, message: "Generation lockHash verification failed" };
  }
  const genProfileDigest = canonicalProfileDigest(sealedProfile);
  const queryProfileDigest = canonicalProfileDigest(encoder.profile);
  if (genProfileDigest !== queryProfileDigest) {
    const diffs = [];
    for (const k of ["provider", "model", "revision", "dtype", "dims", "maxTokens", "pooling", "normalize", "queryPrefix", "documentPrefix", "weightsSha256", "tokenizerSha256", "runtimeSha256"]) {
      if (sealedProfile[k] !== encoder.profile[k]) diffs.push(`${k}: index=${JSON.stringify(sealedProfile[k])} vs query=${JSON.stringify(encoder.profile[k])}`);
    }
    return {
      ok: false,
      errorCode: "SERVICE_UNAVAILABLE",
      reasonCode: "query_encoder_profile_mismatch",
      retryable: false,
      compatibilityBasis: "sealed_onnx_profile_mismatch",
      diffs,
      message: "Query encoder profile does not match the sealed generation profile",
    };
  }

  const v3 = await readSmartEnvV3(genDir, { blocks: true, compactNotes: true });
  if (!v3 || !v3.notes.length) {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "semantic_index_unavailable", retryable: false, message: "No note vectors in generation" };
  }

  let compatibilityBasis = "sealed_onnx_profile_sha256";
  let canaryCosine = null;
  if (verifyCanary) {
    for (const item of v3.notes) {
      const proof = manifest.sources[item.notePath];
      if (!proof) continue;
      const fullPath = path.join(canonVault, item.notePath);
      const bytes = await readFile(fullPath).catch(() => null);
      if (!bytes) continue;
      if (createHash("sha256").update(bytes).digest("hex") !== proof.sha256) continue;
      const breadcrumb = item.notePath.split("/").join(" > ").replace(/\.md$/u, "");
      const docInput = breadcrumb + ":\n" + bytes.toString("utf8");
      const re = await encoder.encodeDocument(docInput);
      if (!re.vector) continue;
      canaryCosine = +cosine(re.vector, item.vec).toFixed(6);
      if (canaryCosine < 0.995) {
        return {
          ok: false,
          errorCode: "SERVICE_UNAVAILABLE",
          reasonCode: "canary_vector_mismatch",
          retryable: false,
          compatibilityBasis: "canary_vector_mismatch",
          canaryCosine,
          message: `Canary cosine ${canaryCosine} < 0.995`,
        };
      }
      compatibilityBasis = "canary_vector_match";
      break;
    }
  }

  return {
    ok: true,
    generationId,
    genDir,
    manifest,
    v3,
    ageSeconds: +ageSeconds.toFixed(1),
    compatibilityBasis,
    canaryCosine,
  };
}

export async function runSearch({
  indexDir,
  vaultDir,
  encoder,
  query,
  topK = 5,
  mode = "semantic",
  deltaBudget = 0,
  deltaTimeBudgetMs = 2500,
  maxAgeSeconds = 86400,
  verifyCanary = false,
  requireLiveIndexer = false,
}) {
  const tStart = performance.now();
  const loaded = await loadAndVerifyGeneration({ indexDir, vaultDir, encoder, maxAgeSeconds, verifyCanary });
  if (!loaded.ok) return { ...loaded, totalMs: +(performance.now() - tStart).toFixed(1) };

  const { generationId, manifest, v3, ageSeconds, compatibilityBasis, canaryCosine } = loaded;
  const indexerHealth = await inspectServiceHealth(indexDir, generationId);
  if (requireLiveIndexer && indexerHealth.status !== "active") {
    return {
      ok: false,
      errorCode: "SERVICE_UNAVAILABLE",
      reasonCode: "semantic_indexer_not_active",
      retryable: true,
      indexerHealth,
      generationId,
      totalMs: +(performance.now() - tStart).toFixed(1),
    };
  }

  const tScan = performance.now();
  const canonVault = await realpath(vaultDir);
  const scan = await inventory(canonVault, [], () => false);
  const currentDocs = new Map();
  const changedPaths = [];
  const addedPaths = [];
  const deletedPaths = [];

  for (const [rel, stamp] of scan.files) {
    const proof = manifest.sources[rel];
    const bytes = await readSource(canonVault, rel, stamp);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const text = bytes.toString("utf8");
    currentDocs.set(rel, { path: rel, content: text, sha256: digest, bytesLen: bytes.length });
    if (!proof) {
      if (bytes.length > (manifest.chunking.minNoteChars ?? 300)) addedPaths.push(rel);
    } else if (proof.sha256 !== digest) {
      changedPaths.push(rel);
    }
  }
  for (const rel of Object.keys(manifest.sources)) {
    if (!currentDocs.has(rel)) deletedPaths.push(rel);
  }
  const scanMs = +(performance.now() - tScan).toFixed(1);

  const tQuery = performance.now();
  const qEnc = await encoder.encodeQuery(query);
  if (qEnc.truncated || !qEnc.vector) {
    return { ok: false, errorCode: "SERVICE_UNAVAILABLE", reasonCode: "query_encoder_truncated", retryable: false };
  }
  const queryEncodeMs = +(performance.now() - tQuery).toFixed(1);

  const deltaTargets = [...changedPaths, ...addedPaths];
  const deltaSet = new Set(deltaTargets);
  const deletedSet = new Set(deletedPaths);
  const ephemeralVectors = new Map();
  let deltaBudgetExceeded = false;
  let deltaTimeExceeded = false;
  let deltaEncodeMs = 0;

  if (deltaBudget > 0 && deltaTargets.length > 0) {
    if (deltaTargets.length > deltaBudget) {
      deltaBudgetExceeded = true;
    } else {
      const tDelta = performance.now();
      for (const rel of deltaTargets) {
        if (performance.now() - tDelta > deltaTimeBudgetMs) {
          deltaTimeExceeded = true;
          break;
        }
        const doc = currentDocs.get(rel);
        const breadcrumb = rel.split("/").join(" > ").replace(/\.md$/u, "");
        const enc = await encoder.encodeDocument(breadcrumb + ":\n" + doc.content);
        if (enc.vector) ephemeralVectors.set(rel, enc.vector);
      }
      deltaEncodeMs = +(performance.now() - tDelta).toFixed(1);
    }
  }

  const semanticScored = [];
  let excludedStaleCount = 0;
  for (const item of v3.notes) {
    if (deletedSet.has(item.notePath)) continue;
    if (deltaSet.has(item.notePath)) {
      if (!ephemeralVectors.has(item.notePath)) excludedStaleCount++;
      continue;
    }
    semanticScored.push({
      path: item.notePath,
      score: cosine(qEnc.vector, item.vec),
      provenance: { source: "generation", generationId, freshness: "exact_sha256" },
    });
  }
  for (const [rel, vec] of ephemeralVectors) {
    semanticScored.push({
      path: rel,
      score: cosine(qEnc.vector, vec),
      provenance: { source: "ephemeral_live_delta", generationId, freshness: "exact_live_reencoded" },
    });
  }
  semanticScored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  let finalHits = semanticScored.slice(0, topK);
  let lexicalTotal = null;

  if (mode === "hybrid") {
    const terms = queryTerms(query);
    if (terms.size) {
      const docsArr = [...currentDocs.values()].map(d => ({ path: d.path, content: d.content }));
      const indexes = docsArr.map(d => indexLexicalNote(d.content, d.path));
      const lexHits = rankLexical(docsArr, indexes, terms);
      lexicalTotal = lexHits.length;
      const rrf = new Map();
      const add = (p, rank) => rrf.set(p, (rrf.get(p) ?? 0) + 1 / (20 + rank + 1));
      lexHits.slice(0, 100).forEach((h, r) => add(h.document.path, r));
      semanticScored.slice(0, 100).forEach((h, r) => add(h.path, r));
      const semByPath = new Map(semanticScored.map(h => [h.path, h]));
      finalHits = [...rrf.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, topK)
        .map(([p, score]) => ({
          path: p,
          score: +score.toFixed(6),
          semanticScore: semByPath.get(p)?.score ? +semByPath.get(p).score.toFixed(4) : null,
          provenance: semByPath.get(p)?.provenance ?? { source: "lexical_only", generationId, freshness: "live_disk" },
        }));
    }
  } else {
    finalHits = finalHits.map(h => ({ ...h, score: +h.score.toFixed(4) }));
  }

  const unindexedNewCount = addedPaths.filter(p => !ephemeralVectors.has(p)).length;
  const unresolvedDelta = excludedStaleCount + unindexedNewCount;
  let freshness;
  let warning = null;
  if (unresolvedDelta > 0) {
    freshness = "stale_partial";
    warning = deltaBudgetExceeded
      ? `Delta budget exceeded (${deltaTargets.length} > ${deltaBudget}); ${excludedStaleCount} stale vector(s) excluded and ${unindexedNewCount} new note(s) unindexed.`
      : `${excludedStaleCount} modified note(s) excluded as stale and ${unindexedNewCount} new note(s) not yet indexed.`;
  } else if (ephemeralVectors.size > 0) {
    freshness = "exact_with_live_delta";
    if (indexerHealth.status !== "active") {
      warning = `Results are fresh via bounded in-memory delta (${ephemeralVectors.size} note(s)), but background indexer reports status=${indexerHealth.status}.`;
    }
  } else {
    freshness = "exact_sha256";
  }

  return {
    ok: true,
    mechanism: deltaBudget > 0 ? "M2" : "M1",
    mode,
    generationId,
    generationAgeSeconds: ageSeconds,
    compatibilityBasis,
    canaryCosine,
    freshness,
    indexerHealth,
    delta: {
      budget: deltaBudget,
      changedNotes: changedPaths.length,
      addedNotes: addedPaths.length,
      deletedNotes: deletedPaths.length,
      reencodedInMemory: ephemeralVectors.size,
      staleExcluded: excludedStaleCount,
      unindexedNew: unindexedNewCount,
      budgetExceeded: deltaBudgetExceeded,
      timeExceeded: deltaTimeExceeded,
    },
    ...(warning && { warning }),
    ...(lexicalTotal !== null && { lexicalTotal }),
    timingsMs: {
      scan: scanMs,
      queryEncode: queryEncodeMs,
      deltaEncode: deltaEncodeMs,
      total: +(performance.now() - tStart).toFixed(1),
    },
    mem: readProcMem(),
    results: finalHits,
  };
}
