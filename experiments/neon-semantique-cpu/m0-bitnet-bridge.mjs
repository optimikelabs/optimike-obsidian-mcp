// M0 Conventional Reference: CPU HTTP bridge speaking the BitNet protocol (+ Ollama /api/embed)
// backed by @huggingface/transformers ONNX model, bound strictly to 127.0.0.1.
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { createOnnxEncoder, readProcMem, sha256Text } from "./onnx-encoder.mjs";

const modelId = process.argv[2] || "Xenova/multilingual-e5-small";
const portFile = process.argv[3];
const advertisedModel = process.argv[4] || modelId; // allows F3 mutant where model name is forged or differs

const encoder = await createOnnxEncoder({ modelId, offline: true });
const p = encoder.profile;

const health = {
  model: advertisedModel,
  model_sha256: p.weightsSha256,
  dims: p.dims,
  max_tokens: p.maxTokens,
  query_context: p.maxTokens,
  document_device: "cpu",
  query_device: "cpu",
  runtime: "onnxruntime-node",
  backend: "transformers.js-q8",
  runtime_sha256: p.runtimeSha256,
};

let encodeCalls = 0;

const server = createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  try {
    if (req.method === "GET" && req.url === "/health") {
      return res.end(JSON.stringify(health));
    }
    if (req.method === "GET" && req.url === "/__metrics") {
      return res.end(JSON.stringify({ pid: process.pid, encodeCalls, mem: readProcMem(), health }));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    // Ollama /api/embed route (used by unmodified headlessHybridSearchWorker.ts via ollama.ts)
    if (req.method === "POST" && req.url === "/api/embed") {
      encodeCalls++;
      const text = Array.isArray(body.input) ? body.input[0] : body.input;
      const r = await encoder.encodeQuery(String(text ?? ""));
      if (r.truncated || !r.vector) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: `context limit: ${r.tokens} tokens` }));
      }
      return res.end(JSON.stringify({ model: advertisedModel, embeddings: [r.vector] }));
    }

    // BitNet /bitnet/embed route (used by unmodified scripts/semantic-index-producer.mjs and src/adapters/embed/bitnet.ts)
    if (req.method === "POST" && req.url === "/bitnet/embed") {
      encodeCalls++;
      if (body.model !== advertisedModel) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: "model mismatch" }));
      }
      const input = String(body.input ?? "");
      const isDoc = body.purpose === "document";
      // Note: bitnet.ts prepends BitNet Gemma query prefix before sending; for document purpose, input is raw breadcrumb+markdown.
      const r = isDoc ? await encoder.encodeDocument(input) : await encoder.encodeExact(input);
      if (r.truncated || !r.vector) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: `context limit: ${r.tokens} tokens` }));
      }
      const row = {
        vector: r.vector,
        tokens: r.tokens,
        truncated: false,
        prefix_applied: false,
        device: "cpu",
        input_sha256: sha256Text(input),
      };
      return res.end(JSON.stringify({ model: advertisedModel, results: [row], embeddings: [r.vector] }));
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  } catch (err) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: err.message }));
  }
});

server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  const info = { pid: process.pid, port, endpoint: `http://127.0.0.1:${port}`, health, mem: readProcMem() };
  if (portFile) await writeFile(portFile, JSON.stringify(info, null, 2), "utf8");
  console.log(JSON.stringify(info));
});

const shutdown = async () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
