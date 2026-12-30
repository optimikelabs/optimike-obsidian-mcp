// A first installation usually fails in one of three ways: Local REST API does
// not answer, it refuses the key, or a Bridge is missing. Real calls through the
// built server must then name what to check, without private details and without
// hiding that a write may have happened.
import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const API_KEY = "fixture-secret-key";
const NOTE = "Private/Client.md";
let setup = "bridge missing";
const received = [];
const server = http.createServer((request, response) => {
  request.resume();
  const send = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (setup === "connection dropped") return request.socket.destroy();
  // Another program on this port: its refusals say nothing about Obsidian.
  if (setup.startsWith("another server")) {
    response.writeHead(setup.endsWith("401") ? 401 : 404, { "content-type": "text/html", connection: "close" });
    return response.end("<h1>proxy</h1>");
  }
  if (setup === "write reply lost" && request.url.startsWith("/vault/")) {
    if (request.method === "PUT") return request.on("end", () => { received.push(request.url); request.socket.destroy(); });
    if (!String(request.headers.accept).includes("note+json")) {
      response.writeHead(200, { "content-type": "text/markdown" });
      return response.end("before\n");
    }
    return send(200, { path: NOTE, content: "before\n", frontmatter: {}, tags: [], stat: { ctime: 1, mtime: 1, size: 7 } });
  }
  if (request.url === "/")
    return send(200, { service: "Obsidian Local REST API", authenticated: setup !== "key refused", versions: { obsidian: "1.13.0", self: "5.3.0" } });
  if (setup === "key refused") return send(401, { errorCode: 40101, message: "Authorization required." });
  return send(404, { errorCode: 40400, message: "Not Found" });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const vault = path.join(isolatedStateDirectory, "vault");
mkdirSync(vault);

const client = new Client({ name: "connection-refusals", version: "0" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  cwd: process.cwd(),
  stderr: "ignore",
  env: {
    ...process.env,
    ...isolatedStateEnv(),
    OBSIDIAN_RUNTIME_MODE: "live",
    OBSIDIAN_VAULT: vault,
    OBSIDIAN_API_KEY: API_KEY,
    OBSIDIAN_BASE_URL: `http://127.0.0.1:${port}`,
    OBSIDIAN_ENABLE_CACHE: "false",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_TRANSPORT_TYPE: "stdio",
    MCP_TOOL_PROFILE: "full",
    MCP_LOG_LEVEL: "error",
    MCP_WRITE_MODE: "full",
    OPERON_MUTATIONS_ENABLED: "true",
  },
}));

let keys = 0;
const idempotencyKey = () => `connection-refusal-${keys++}`;
const createTask = (dryRun) => () => ["operon_create_task", {
  task: { source: "inline", description: "fixture", targetPath: NOTE }, dryRun, idempotencyKey: idempotencyKey(),
}];
const CALLS = {
  "read a note": () => ["obsidian_read_note", { filePath: NOTE }],
  "list Bases": () => ["bases_list", {}],
  "plan a new note": () => ["obsidian_note_create_plan", { path: NOTE, content: "text\n", idempotencyKey: idempotencyKey() }],
  "read a task": () => ["operon_get_task", { operonId: "fixture" }],
  "preview a task": createTask(true),
  "create a task": createTask(false),
  "append to a note": () => ["obsidian_update_note", {
    targetType: "filePath", targetIdentifier: NOTE, modificationType: "wholeFile", wholeFileMode: "append", content: "text",
  }],
};
const MAY_WRITE = new Set(["create a task", "append to a note"]);

async function refusal(call) {
  const [name, args] = CALLS[call]();
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${setup}: ${call}`);
  const text = result.content.map((item) => item.text).join("");
  for (const secret of [API_KEY, String(port), "127.0.0.1", "Client.md", vault, "/extensions/"])
    assert.ok(!text.includes(secret), `${setup}: ${call} must not reveal ${secret}`);
  return JSON.parse(text).error;
}

/** `codes` pins the error codes callers already receive. */
async function expectReason({ reasonCode, message, nextAction, codes }) {
  for (const [call, code] of Object.entries(codes)) {
    const label = `${setup}: ${call}`;
    const error = await refusal(call);
    const mayWrite = MAY_WRITE.has(call);
    assert.equal(error.code, code, label);
    assert.equal(error.details.reasonCode, reasonCode, label);
    for (const pattern of message) assert.match(error.message, pattern, label);
    assert.equal(error.details.mutationMayHaveApplied, mayWrite, label);
    assert.equal(error.details.nextAction, nextAction(mayWrite), label);
    assert.equal(error.details.retryable, nextAction(mayWrite) === "retry", label);
    if (mayWrite) assert.doesNotMatch(error.message, /retry later|nothing was (?:written|changed)/iu, label);
  }
}

try {
  await expectReason({
    reasonCode: "bridge_unavailable",
    message: [/installed, enabled and up to date/u, /Atomic Write Bridge/u, /Bases Bridge/u, /Operon Bridge/u],
    nextAction: () => "ask_person",
    codes: {
      "list Bases": "NOT_FOUND", "plan a new note": "NOT_FOUND", "read a task": "SERVICE_UNAVAILABLE",
      "preview a task": "INTERNAL_ERROR", "create a task": "INTERNAL_ERROR",
    },
  });
  // A missing note is not a missing Bridge.
  const missingNote = await refusal("read a note");
  assert.equal(missingNote.code, "NOT_FOUND");
  assert.equal(missingNote.details.reasonCode, undefined);

  setup = "key refused";
  await expectReason({
    reasonCode: "local_rest_unauthorized",
    message: [/refused the API key/u, /OBSIDIAN_API_KEY/u, /restart this MCP server/u],
    nextAction: () => "ask_person",
    codes: {
      "read a note": "UNAUTHORIZED", "list Bases": "UNAUTHORIZED", "plan a new note": "UNAUTHORIZED",
      "read a task": "SERVICE_UNAVAILABLE", "preview a task": "INTERNAL_ERROR",
      "create a task": "INTERNAL_ERROR", "append to a note": "UNAUTHORIZED",
    },
  });

  // The request may have reached Obsidian: no claim about the connection.
  setup = "connection dropped";
  for (const call of ["plan a new note", "append to a note"]) {
    const error = await refusal(call);
    assert.equal(error.details.reasonCode, undefined, `${setup}: ${call}`);
    assert.equal(error.details.mutationMayHaveApplied, MAY_WRITE.has(call), `${setup}: ${call}`);
  }

  setup = "write reply lost";
  const lost = await refusal("append to a note");
  assert.equal(received.length, 1, "the write reached the server once");
  assert.equal(lost.code, "SERVICE_UNAVAILABLE");
  assert.deepEqual(
    [lost.details.reasonCode, lost.details.mutationMayHaveApplied, lost.details.nextAction, lost.details.retryable],
    [undefined, true, "reread_state", false],
  );
  assert.doesNotMatch(lost.message, /retry later|nothing was (?:written|changed)/iu);

  for (setup of ["another server 401", "another server 404"])
    for (const call of ["list Bases", "plan a new note", "read a task"])
      assert.equal((await refusal(call)).details.reasonCode, undefined, `${setup}: ${call}`);

  setup = "Obsidian closed";
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await expectReason({
    reasonCode: "local_rest_unreachable",
    message: [/Obsidian is open on this vault/u, /Local REST API plugin is enabled/u, /\(HTTP\) server is turned on/u, /OBSIDIAN_BASE_URL/u],
    nextAction: (mayWrite) => (mayWrite ? "reread_state" : "retry"),
    codes: {
      "read a note": "SERVICE_UNAVAILABLE", "list Bases": "SERVICE_UNAVAILABLE", "plan a new note": "SERVICE_UNAVAILABLE",
      "read a task": "SERVICE_UNAVAILABLE", "preview a task": "INTERNAL_ERROR",
      "create a task": "INTERNAL_ERROR", "append to a note": "SERVICE_UNAVAILABLE",
    },
  });
} finally {
  await client.close();
  server.closeAllConnections();
  server.close();
}
console.log("PASS: a closed Obsidian, a refused key and a missing Bridge each say what to check");
