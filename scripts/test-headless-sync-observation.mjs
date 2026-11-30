#!/usr/bin/env node

import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";

const root = await mkdtemp(path.join(os.tmpdir(), "headless-sync-observation-"));
const vault = path.join(root, "vault");
const heartbeatPath = path.join(root, "heartbeat.json");
let client;
let server;
try {
  await mkdir(vault);
  process.env.OBSIDIAN_VAULT = vault;
  process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
  process.env.OBSIDIAN_SYNC_HEARTBEAT_FILE = heartbeatPath;
  process.env.OBSIDIAN_SYNC_CURRENT_SECONDS = "180";
  process.env.OBSIDIAN_SYNC_STALL_SECONDS = "600";
  const { installMcpSdkToolErrorPrivacyBoundary } = await import("../dist/mcp-server/toolErrorBoundary.js");
  const vaultBinding = await syncVaultBinding(vault);
  const publish = async (age) => {
    const heartbeatAt = new Date().toISOString();
    const pull = new Date(Date.parse(heartbeatAt) - age * 1000).toISOString();
    await writeFile(heartbeatPath, JSON.stringify({
      version: 2, vaultBinding, heartbeatAt, state: "ok",
      lastSuccessfulPull: { startedAt: pull, completedAt: pull },
    }));
    return pull;
  };

  const oldPull = await publish(300);
  let newPull;
  server = new McpServer({ name: "sync-observation-fixture", version: "1" });
  installMcpSdkToolErrorPrivacyBoundary(server);
  server.registerTool("read_sample", {}, async () => {
    const data = { value: "sampled before the pull completed" };
    newPull ??= await publish(0);
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "sync-observation-test", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const read = async () => {
    const result = await client.callTool({ name: "read_sample", arguments: {} });
    assert.equal(Boolean(result.isError), false);
    const text = result.content[0].text;
    const parsed = JSON.parse(text);
    assert.equal(text, JSON.stringify(parsed), "compact JSON stays compact");
    return parsed.provenance;
  };
  const before = await read();
  assert.equal(before.lastSuccessfulPullAt, oldPull);
  assert.equal(before.upstreamSync, "lagging");
  assert.ok(before.lagSecondsUpperBound >= 300);
  const next = await read();
  assert.equal(next.lastSuccessfulPullAt, newPull);
  assert.equal(next.upstreamSync, "current");
  console.log("PASS: tool results retain the Sync receipt captured before dispatch and preserve compact JSON.");
} finally {
  await client?.close();
  await server?.close();
  await rm(root, { recursive: true, force: true });
}
