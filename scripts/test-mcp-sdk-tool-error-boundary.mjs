#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { z } from "zod/v3";
import { mcpSchema } from "../dist/mcp-server/mcpSchema.js";

process.env.OBSIDIAN_RUNTIME_MODE = "hybrid";
process.env.OBSIDIAN_VAULT = process.cwd();
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
assert.equal(
  packageJson.dependencies["@modelcontextprotocol/server"],
  "2.3.1",
  "the public boundary is qualified against the exact SDK release",
);

const {
  installMcpSdkToolErrorPrivacyBoundary,
  installMcpToolPublicErrorBoundary,
  reportOpaqueServerFailure,
} = await import("../dist/mcp-server/server.js");

// Startup/background reporting must not inspect `instanceof`, `.message`, or
// `.stack` itself. A revoked Proxy and throwing Error accessors are therefore
// safe to send through the exact server-lifecycle reporter used by both paths.
const { proxy: revokedStartupFailure, revoke: revokeStartupFailure } =
  Proxy.revocable({}, {});
revokeStartupFailure();
assert.doesNotThrow(() =>
  reportOpaqueServerFailure(revokedStartupFailure, {
    operation: "testRevokedStartupFailure",
    context: { requestId: "startup-hostile-request" },
  }),
);
const throwingAccessorFailure = new Error("private startup failure");
for (const field of ["message", "stack"]) {
  Object.defineProperty(throwingAccessorFailure, field, {
    get() {
      throw new Error("must not escape server error reporting");
    },
  });
}
assert.doesNotThrow(() =>
  reportOpaqueServerFailure(throwingAccessorFailure, {
    operation: "testThrowingStartupAccessors",
    context: { requestId: "startup-accessor-request" },
  }),
);

const unsupportedSdkServer = new McpServer({
  name: "mcp-sdk-privacy-unsupported-test",
  version: "1",
});
Object.defineProperty(
  unsupportedSdkServer.server,
  "assertCanSetRequestHandler",
  {
    value: undefined,
  },
);
assert.throws(
  () => installMcpSdkToolErrorPrivacyBoundary(unsupportedSdkServer),
  /Unsupported MCP SDK public request-handler boundary/u,
  "startup must fail rather than run without the audited SDK public API",
);

const lateServer = new McpServer({ name: "late-boundary", version: "1" });
lateServer.registerTool("already_registered", {}, async () => ({
  content: [],
}));
assert.throws(
  () => installMcpSdkToolErrorPrivacyBoundary(lateServer),
  /already/u,
);
const callerMarker = "P0-SDK-CALLER-MARKER-1c3f";
const backendMarker = "P0-SDK-BACKEND-MARKER-7a92";
const server = new McpServer({ name: "mcp-sdk-privacy-test", version: "1" });
installMcpSdkToolErrorPrivacyBoundary(server);
installMcpToolPublicErrorBoundary(server);

server.registerTool(
  "throws_raw_error",
  { inputSchema: mcpSchema(z.object({ caller: z.string() })) },
  async () => {
    throw new Error(`backend=${backendMarker}; caller=${callerMarker}`);
  },
);
server.registerTool("throws_conflict", {}, async () => {
  const { BaseErrorCode, McpError } = await import(
    "../dist/types-global/errors.js"
  );
  throw new McpError(BaseErrorCode.CONFLICT, backendMarker, {
    retryable: false,
    recoveryAllowed: true,
    recoveryRef: "dvr1_0123456789abcdef0123456789abcdef0123456789abcdef",
    rawMarker: backendMarker,
  });
});
server.registerTool("throws_timeout", {}, async () => {
  const { BaseErrorCode, McpError } = await import(
    "../dist/types-global/errors.js"
  );
  throw new McpError(BaseErrorCode.TIMEOUT, backendMarker, {
    retryable: true,
    mutationMayHaveApplied: true,
    recoveryAllowed: true,
    recoveryRef: "dvr1_0123456789abcdef0123456789abcdef0123456789abcdef",
  });
});
server.registerTool("throws_recoverable_unavailable", {}, async () => {
  const { BaseErrorCode, McpError } = await import(
    "../dist/types-global/errors.js"
  );
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, backendMarker, {
    retryable: true,
    recoveryAllowed: true,
    recoveryRef: "dvr1_0123456789abcdef0123456789abcdef0123456789abcdef",
    phase: "recovering",
    outcome: "outcome_unknown",
    rawMarker: backendMarker,
  });
});
server.registerTool(
  "refuses_final",
  { inputSchema: mcpSchema(z.object({ caller: z.string(), long: z.string() })) },
  async () => {
    const { BaseErrorCode, McpError } = await import(
      "../dist/types-global/errors.js"
    );
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, backendMarker, {
      reasonCode: "operon_filesystem_desktop_required",
      retryable: false,
    });
  },
);
server.registerTool("refuses_final_bare", {}, async () => {
  const { BaseErrorCode, McpError } = await import(
    "../dist/types-global/errors.js"
  );
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, backendMarker, {
    retryable: false,
  });
});
server.registerTool(
  "validates_input",
  { inputSchema: mcpSchema(z.object({ expected: z.literal("expected") })) },
  async () => ({
    content: [{ type: "text", text: "validated" }],
  }),
);
server.registerTool("voluntary_error", {}, async () => ({
  content: [{ type: "text", text: "voluntary client feedback" }],
  isError: true,
}));

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client(
  { name: "mcp-sdk-privacy-client", version: "1" },
  { capabilities: {} },
);

function text(result) {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function assertBoundaryResult(result, label) {
  assert.equal(result.isError, true, `${label} must remain an MCP error`);
  const serialized = text(result);
  assert.doesNotMatch(serialized, new RegExp(callerMarker, "u"), label);
  assert.doesNotMatch(serialized, new RegExp(backendMarker, "u"), label);
  const payload = JSON.parse(serialized);
  assert.equal(payload.ok, false, `${label} must use the public envelope`);
  assert.match(
    payload.requestId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
    `${label} must expose a usable public request id`,
  );
  assert.equal(
    payload.error.details.requestId,
    payload.requestId,
    `${label} must expose the same request id in the canonical error details`,
  );
  assert.equal(
    payload.error.message,
    "The request could not be completed. Use the request id to inspect server diagnostics.",
    `${label} must not reflect the SDK error message`,
  );
}

try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  assertBoundaryResult(
    await client.callTool({
      name: "throws_raw_error",
      arguments: { caller: callerMarker },
    }),
    "callback error",
  );
  const conflict = await client.callTool({
    name: "throws_conflict",
    arguments: {},
  });
  assert.equal(conflict.isError, true);
  const conflictPayload = JSON.parse(text(conflict));
  assert.equal(conflictPayload.error.code, "CONFLICT");
  assert.equal(conflictPayload.error.details.retryable, false);
  assert.equal(conflictPayload.error.details.recoveryAllowed, true);
  assert.equal(
    conflictPayload.error.details.recoveryRef,
    "dvr1_0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  assert.equal(JSON.stringify(conflictPayload).includes(backendMarker), false);

  const timeout = await client.callTool({
    name: "throws_timeout",
    arguments: {},
  });
  assert.equal(timeout.isError, true);
  const timeoutPayload = JSON.parse(text(timeout));
  assert.equal(timeoutPayload.error.code, "TIMEOUT");
  assert.equal(timeoutPayload.error.details.retryable, true);
  assert.equal(timeoutPayload.error.details.mutationMayHaveApplied, true);
  assert.equal(timeoutPayload.error.details.recoveryAllowed, true);
  const unavailable = await client.callTool({
    name: "throws_recoverable_unavailable",
    arguments: {},
  });
  assert.equal(unavailable.isError, true);
  const unavailablePayload = JSON.parse(text(unavailable));
  assert.equal(unavailablePayload.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(unavailablePayload.error.details.retryable, true);
  assert.equal(unavailablePayload.error.details.recoveryAllowed, true);
  assert.equal(unavailablePayload.error.details.phase, "recovering");
  assert.equal(unavailablePayload.error.details.outcome, "outcome_unknown");
  assert.equal(
    unavailablePayload.error.details.recoveryRef,
    "dvr1_0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  assert.equal(
    JSON.stringify(unavailablePayload).includes(backendMarker),
    false,
  );
  // Invalid or missing arguments name the field without echoing the value.
  for (const [label, args] of [["invalid argument", { expected: callerMarker }], ["missing argument", {}]]) {
    const invalid = await client.callTool({ name: "validates_input", arguments: args });
    assert.equal(invalid.isError, true, label);
    assert.doesNotMatch(text(invalid), new RegExp(callerMarker, "u"), label);
    const invalidPayload = JSON.parse(text(invalid));
    assert.equal(invalidPayload.error.code, "VALIDATION_ERROR", label);
    assert.equal(invalidPayload.error.details.reasonCode, "invalid_tool_arguments", label);
    assert.deepEqual(invalidPayload.error.details.validationIssues, [
      { path: "expected", message: "Invalid value for this field." },
    ], label);
  }
  // A long argument exhausts the caller-string scan. Server-owned reason codes
  // survive it, caller strings stay redacted, and a final refusal never says
  // "Retry later".
  const longArgument = "L".repeat(4097);
  const finalRefusal = await client.callTool({
    name: "refuses_final",
    arguments: { caller: callerMarker, long: longArgument },
  });
  assert.equal(finalRefusal.isError, true);
  assert.doesNotMatch(text(finalRefusal), new RegExp(`${callerMarker}|${backendMarker}|LLLL`, "u"));
  const finalPayload = JSON.parse(text(finalRefusal));
  assert.equal(finalPayload.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(finalPayload.error.details.reasonCode, "operon_filesystem_desktop_required");
  assert.equal(finalPayload.error.details.retryable, false);
  assert.equal(finalPayload.requestId, finalPayload.error.details.requestId);
  assert.doesNotMatch(finalPayload.error.message, /retry later/iu);
  const bareFinal = JSON.parse(text(await client.callTool({ name: "refuses_final_bare", arguments: {} })));
  assert.equal(bareFinal.error.details.retryable, false);
  assert.doesNotMatch(bareFinal.error.message, /retry later/iu, "retryable=false never says Retry later");
  const longInvalid = await client.callTool({
    name: "validates_input",
    arguments: { expected: callerMarker, padding: longArgument },
  });
  assert.doesNotMatch(text(longInvalid), new RegExp(`${callerMarker}|LLLL`, "u"));
  const longInvalidPayload = JSON.parse(text(longInvalid));
  assert.equal(longInvalidPayload.error.details.reasonCode, "invalid_tool_arguments", "long argument keeps reasonCode");
  assert.deepEqual(longInvalidPayload.error.details.validationIssues, [
    { path: "expected", message: "Invalid value for this field." },
  ]);
  assertBoundaryResult(
    await client.callTool({ name: `unknown_${callerMarker}`, arguments: {} }),
    "unknown tool error",
  );

  const voluntary = await client.callTool({
    name: "voluntary_error",
    arguments: {},
  });
  assert.equal(voluntary.isError, true);
  assert.equal(text(voluntary), "voluntary client feedback");
} finally {
  await client.close().catch(() => undefined);
  await server.close().catch(() => undefined);
}

console.log("MCP SDK tool error privacy boundary passed.");
