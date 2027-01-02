#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

process.env.OBSIDIAN_RUNTIME_MODE = "hybrid";
process.env.OBSIDIAN_VAULT = process.cwd();
process.env.MCP_TOOL_PROFILE = "tasks";
process.env.SEMANTIC_SEARCH_PREWARM = "false";

const { registerRuntimeTools } = await import(
  "../dist/mcp-server/tools/runtimeTools/registration.js"
);
const { installToolProfileRegistrationGate } = await import(
  "../dist/mcp-server/toolProfileRuntime.js"
);

const privateMarker = "P2-MCP-PRIVATE-MARKER-6c92";
const atomicStatus = {
  ok: true,
  contractVersion: 1,
  plugin: { id: "atomic", version: "1" },
  backend: {
    kind: "obsidian-vault-process",
    bindingFingerprint: privateMarker,
    atomicCas: true,
    writeEnabled: true,
    canvasAtomicCas: true,
    canvasWriteEnabled: true,
  },
  limits: { markdownOnly: true },
};
const baseStatus = {
  ok: true,
  contractVersion: 1,
  plugin: { id: "bases", version: "1" },
  backend: {
    kind: "obsidian-vault-process-base",
    bindingFingerprint: privateMarker,
    atomicCas: true,
    writeEnabled: true,
  },
  limits: { baseOnly: true, sourcePreservingCompilerRequired: true },
  migration: { legacyConfigWritesEnabled: false },
};
const operonStatus = {
  ok: true,
  source: "operon-live",
  stale: false,
  live: {
    ok: true,
    bridge: { mode: "read-only", mutationsEnabled: false },
    operon: { present: true, compatible: true },
    index: { ready: true, duplicateConflictCount: 0 },
    capabilities: {
      list: true,
      query: true,
      create: true,
      update: true,
      transition: true,
      recovery: true,
    },
    privateMarker,
  },
};

const server = new McpServer({ name: "capability-doctor-test", version: "1" });
installToolProfileRegistrationGate(server, "tasks");
await registerRuntimeTools(
  server,
  {},
  undefined,
  undefined,
  undefined,
  undefined,
  {
    localRest: async () => ({ authenticated: true }),
    atomicWrite: async () => atomicStatus,
    baseAtomicWrite: async () => baseStatus,
    operon: async () => operonStatus,
  },
);

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client(
  { name: "capability-doctor-client", version: "1" },
  { capabilities: {} },
);

try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = await client.listTools();
  assert.ok(
    listed.tools.some((tool) => tool.name === "obsidian_runtime_status"),
    "the canonical doctor must remain visible in the tasks profile",
  );
  const result = await client.callTool({
    name: "obsidian_runtime_status",
    arguments: {},
  });
  assert.notEqual(result.isError, true);
  const text = result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const payload = JSON.parse(text);
  assert.equal(payload.capabilityManifest.contractVersion, 1);
  assert.equal(payload.capabilityManifest.profile, "tasks");
  assert.equal(payload.capabilityManifest.registrationMode, "hybrid-live");
  const write = payload.capabilityManifest.capabilities.find(
    (item) => item.id === "operon-write",
  );
  assert.deepEqual(
    {
      discoverable: write.discoverable,
      available: write.available,
      authorized: write.authorized,
      state: write.state,
      reasonCode: write.reasonCode,
      nextAction: write.nextAction,
    },
    {
      discoverable: true,
      available: true,
      authorized: false,
      state: "blocked",
      reasonCode: "operon_mutations_disabled",
      nextAction: "enable_operon_mutations",
    },
  );
  assert.equal(write.operations.length, 13);
  for (const [id, tool] of [
    ["pinned", "operon_set_pinned"],
    ["update-batch", "operon_update_tasks"],
  ]) {
    assert.equal(write.operations.find((operation) => operation.id === id)?.tool, tool);
  }
  assert.ok(
    write.operations.every(
      (operation) => operation.reasonCode === "operon_mutations_disabled",
    ),
  );
  assert.equal(text.includes(privateMarker), false);

  // A Bridge older than the one this package delivers is said, with what to do. The expected versions come from the package.
  const delivered = (name) => JSON.parse(readFileSync(new URL(`../plugins/${name}/manifest.json`, import.meta.url), "utf8")).version;
  const shift = (version, by) => version.replace(/\d+/u, (major) => String(Number(major) + by));
  const previous = (version) => version.replace(/\d+$/u, (patch) => String(Number(patch) - 1));
  const updates = async (atomic, bases, operon) => {
    atomicStatus.plugin.version = atomic;
    baseStatus.plugin.version = bases;
    operonStatus.live.bridge.version = operon;
    const answer = await client.callTool({ name: "obsidian_runtime_status", arguments: {} });
    return JSON.parse(answer.content[0].text).capabilityManifest.bridgeUpdates;
  };
  const [atomic, bases, operon] = ["obsidian-atomic-write-bridge", "obsidian-bases-bridge", "obsidian-operon-bridge"].map(delivered);
  assert.equal(payload.capabilityManifest.bridgeUpdates, undefined, "an unreadable version says nothing");
  assert.equal(await updates(atomic, bases, operon), undefined, "the delivered versions");
  assert.equal(await updates(shift(atomic, 1), shift(bases, 1), shift(operon, 1)), undefined, "a newer Bridge is not a fault");
  const late = await updates(atomic, previous(bases), previous(operon));
  assert.deepEqual(late?.bridges, [{ id: "obsidian-bases-bridge", running: previous(bases), delivered: bases },
    { id: "optimike-operon-bridge", running: previous(operon), delivered: operon }]);
  assert.match(late.message, /install again the three Bridge plugins/u);
  process.env.MCP_BACKEND_PID_FILE = "/home/a/optimike-obsidian-mcp/install/backend.json";
  assert.match((await updates("0.9.99", bases, operon)).message, /npx -y optimike-obsidian-mcp@latest update$/u, "installed by the command");
  delete process.env.MCP_BACKEND_PID_FILE;
} finally {
  await client.close().catch(() => undefined);
  await server.close().catch(() => undefined);
}

console.log("Capability doctor MCP contract passed.");
