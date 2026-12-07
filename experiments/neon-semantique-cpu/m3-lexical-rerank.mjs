// M3: Lexical BM25F first (repo rankedVaultSearch.js) -> On-the-fly ONNX semantic rerank of top-K candidates.
// ZERO persistent vector index, ZERO producer, ZERO HTTP bridge, strict D8.
import { realpath } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import { indexLexicalNote, queryTerms, rankLexical } from "../repo/dist/services/rankedVaultSearch.js";
import { inventory, readSource } from "../repo/scripts/semantic-index/vault.mjs";
import { readProcMem } from "./onnx-encoder.mjs";

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d ? dot / d : 0;
}

export async function runLexicalRerank({ vaultDir, encoder, query, candidateK = 30, topK = 5 }) {
  const t0 = performance.now();
  const canonVault = await realpath(vaultDir);
  const scan = await inventory(canonVault, [], () => false);
  const docs = [];
  for (const [rel, stamp] of scan.files) {
    const bytes = await readSource(canonVault, rel, stamp);
    docs.push({ path: rel, content: bytes.toString("utf8") });
  }
  const scanMs = +(performance.now() - t0).toFixed(1);

  const tLex = performance.now();
  const terms = queryTerms(query);
  const indexes = docs.map(d => indexLexicalNote(d.content, d.path));
  const lexHits = terms.size ? rankLexical(docs, indexes, terms) : [];
  const candidates = lexHits.slice(0, candidateK);
  const lexMs = +(performance.now() - tLex).toFixed(1);

  const tEnc = performance.now();
  const qEnc = await encoder.encodeQuery(query);
  const reranked = [];
  for (const hit of candidates) {
    const breadcrumb = hit.document.path.split("/").join(" > ").replace(/\.md$/u, "");
    const dEnc = await encoder.encodeDocument(breadcrumb + ":\n" + hit.document.content);
    if (dEnc.vector && qEnc.vector) {
      reranked.push({
        path: hit.document.path,
        semanticScore: +cosine(qEnc.vector, dEnc.vector).toFixed(4),
        lexicalScore: +hit.score.toFixed(4),
        provenance: { source: "live_disk_lexical_rerank", freshness: "exact_live_disk" },
      });
    }
  }
  reranked.sort((a, b) => b.semanticScore - a.semanticScore || a.path.localeCompare(b.path));
  const encMs = +(performance.now() - tEnc).toFixed(1);

  return {
    ok: true,
    mechanism: "M3",
    freshness: "exact_live_disk",
    compatibilityBasis: "single_process_ephemeral_same_encoder",
    lexicalTotal: lexHits.length,
    candidatesReranked: reranked.length,
    timingsMs: { scan: scanMs, lexical: lexMs, encodeRerank: encMs, total: +(performance.now() - t0).toFixed(1) },
    mem: readProcMem(),
    results: reranked.slice(0, topK),
  };
}
