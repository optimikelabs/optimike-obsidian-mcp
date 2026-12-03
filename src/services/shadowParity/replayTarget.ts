import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { config } from "../../config/index.js";
import { registerVaultReads } from "../../mcp-server/registerVaultReads.js";
import { installToolProfileRegistrationGate } from "../../mcp-server/toolProfileRuntime.js";
import { installLegacyToolCatalog } from "../../mcp-server/legacyToolCatalog.js";
import { installToolSearchHints } from "../../mcp-server/toolSearchHints.js";
import { installMcpSdkToolErrorPrivacyBoundary, installMcpToolPublicErrorBoundary } from "../../mcp-server/toolErrorBoundary.js";
import { installVaultInstructionsGate } from "../../mcp-server/vaultInstructionsGate.js";
import { defaultVaultInstructionsRuntime } from "../../mcp-server/vaultInstructionsRuntime.js";
import { createReadCache, startReadCache } from "../obsidianRestAPI/vaultCache/index.js";
import { fingerprint } from "./fingerprint.js";
import { shadowTools } from "./contract.js";

export async function createReplayTarget() {
  const cache = createReadCache(undefined, true);
  const server = new McpServer({ name: config.mcpServerName, version: config.mcpServerVersion });
  installLegacyToolCatalog(server.server);
  installToolSearchHints(server);
  installMcpSdkToolErrorPrivacyBoundary(server);
  installMcpToolPublicErrorBoundary(server);
  installVaultInstructionsGate(server, defaultVaultInstructionsRuntime(undefined, cache));
  installToolProfileRegistrationGate(server);
  const register = server.registerTool.bind(server) as (name: string, ...args: unknown[]) => unknown;
  server.registerTool = ((name: string, ...args: unknown[]) =>
    shadowTools.has(name) ? register(name, ...args) : undefined) as typeof server.registerTool;
  await registerVaultReads(server, undefined, cache);
  const client = new Client({ name: "shadow-reader", version: "1" });
  const [reader, service] = InMemoryTransport.createLinkedPair();
  await server.connect(service);
  await client.connect(reader);
  // Same startup and refresh cadence as the stdio target.
  if (cache) void startReadCache(cache).catch(() => undefined);
  const catalog = (await client.listTools()).tools;
  const catalogFingerprint = fingerprint(catalog.map(({ name, inputSchema, outputSchema, description, annotations, _meta }) =>
    ({ name, inputSchema, outputSchema, description, annotations, _meta }))
    .sort((a, b) => a.name.localeCompare(b.name)));
  return { client, catalog, cache, catalogFingerprint };
}
