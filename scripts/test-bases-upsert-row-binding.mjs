#!/usr/bin/env node

import assert from "node:assert/strict";

process.env.OBSIDIAN_RUNTIME_MODE = "hybrid";
process.env.OBSIDIAN_VAULT = process.cwd();
process.env.MCP_WRITE_MODE = "full";
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const { processBasesUpsertRows } = await import(
  "../dist/mcp-server/tools/basesUpsertRowsTool/logic.js"
);
const { requestContextService } = await import("../dist/utils/index.js");

const requested = ["Private/A.md", "Private/B.md"];
const service = {
  async checkStatus() {
    return { authenticated: true };
  },
  async listBases() {
    return { bases: [{ id: "Test.base" }] };
  },
  async upsertBaseRows() {
    // A hostile Bridge must not be able to replace the already validated
    // vault-relative request path with an absolute/backend-derived path.
    return {
      ok: false,
      results: [
        {
          file: "C:\\private\\bridge-path.md",
          mtime: 0,
          error: { code: "not_found", message: "private bridge detail" },
        },
        {
          file: "/srv/private/bridge-path.md",
          mtime: 7,
          changed: { keys: ["safe"] },
        },
      ],
    };
  },
};

const result = await processBasesUpsertRows(
  {
    base_id: "Test.base",
    operations: requested.map((file) => ({ file, set: { safe: true } })),
    continueOnError: true,
    chunkSize: 2,
    delayMs: 0,
    maxRetries: 0,
    retryBackoffMs: 0,
    requestTimeoutMs: 10_000,
    dryRun: false,
  },
  requestContextService.createRequestContext({
    operation: "testBasesUpsertRowBinding",
  }),
  service,
);

assert.equal(result.ok, false);
assert.equal(result.results.length, requested.length);
assert.deepEqual(
  result.results.map((entry) => entry.file),
  requested,
  "MCP binds every positional bridge result to its request operation",
);
assert.equal(result.results[0].error?.code, "not_found");
assert.equal(
  result.results[0].error?.message,
  "The Bases row operation could not be completed. Inspect the stable error code before retrying.",
);
assert.equal(result.results[1].changed?.keys[0], "safe");
assert.equal(
  JSON.stringify(result).includes("C:\\private\\bridge-path.md"),
  false,
);
assert.equal(
  JSON.stringify(result).includes("/srv/private/bridge-path.md"),
  false,
);
assert.equal(JSON.stringify(result).includes("private bridge detail"), false);

// The first request writes the note, then its answer is lost. The automatic retry
// meets the new mtime: this conflict must not read as "nothing changed".
const { McpError } = await import("../dist/types-global/errors.js");
const lostReply = new McpError("SERVICE_UNAVAILABLE", "fixture");
const neverSent = new McpError("SERVICE_UNAVAILABLE", "fixture", { reasonCode: "local_rest_unreachable" });
const conflict = { ok: false, results: [{ file: "", mtime: 2, error: { code: "mtime_conflict", message: "fixture" } }] };
const timedOut = { ok: false, results: [{ file: "", mtime: 1, error: { code: "write_timeout", message: "fixture" } }] };
async function upsert(answers, options = {}) {
  let sent = 0;
  const outcome = await processBasesUpsertRows(
    {
      base_id: "Test.base", operations: [{ file: "Private/A.md", set: { safe: true }, expected_mtime: 1 }],
      continueOnError: true, chunkSize: 1, delayMs: 0, maxRetries: 1, retryBackoffMs: 0, requestTimeoutMs: 10_000, dryRun: false, ...options,
    },
    requestContextService.createRequestContext({ operation: "testBasesUpsertLostReply" }),
    { ...service, async upsertBaseRows() { const answer = answers[sent++]; if (answer instanceof Error) throw answer; return answer; } },
  );
  assert.equal(sent, answers.length);
  assert.equal(outcome.ok, false);
  // "Retry" is only general advice when no row may already be written.
  const uncertain = outcome.results.some(({ error }) => error?.code.endsWith("outcome_unknown"));
  assert.equal(/Reread the notes/u.test(outcome.diagnostics.recommendation), uncertain);
  assert.equal(/Retry failed operations/u.test(outcome.diagnostics.recommendation + outcome.diagnostics.message), !uncertain && outcome.results.some(({ error }) => error?.code === "write_timeout"));
  return outcome.results.map(({ error }) => error?.code ?? "written").join();
}
for (const continueOnError of [true, false]) {
  for (const first of [lostReply, timedOut, { ok: true, results: [] }])
    assert.equal(await upsert([first, conflict], { continueOnError }), "request_failed_outcome_unknown");
  assert.equal(await upsert([neverSent, conflict], { continueOnError }), "mtime_conflict", "nothing was sent before this conflict");
  assert.equal(await upsert([conflict], { continueOnError }), "mtime_conflict");
  assert.equal(await upsert([timedOut, timedOut], { continueOnError }), "write_timeout");
  assert.equal(await upsert([lostReply, conflict], { continueOnError, dryRun: true }), "mtime_conflict", "a dry run never writes");
}
const rows = ["A", "B", "C"].map((name) => ({ file: `Private/${name}.md`, set: { safe: true }, expected_mtime: 1 }));
assert.equal(
  await upsert([lostReply, conflict, timedOut, { ok: true, results: [{ file: "", mtime: 2, changed: { keys: ["safe"] } }] }], { operations: rows, chunkSize: 3 }),
  "request_failed_outcome_unknown,write_timeout,written",
);

console.log(
  "PASS: Bases legacy 2xx failures preserve cardinality/order while binding result paths to validated MCP request operations.",
);
