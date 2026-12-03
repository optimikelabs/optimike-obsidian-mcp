import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createMcpServerInstance } from "../../mcp-server/server.js";
import { resolveToolProfile } from "../../mcp-server/toolProfileRuntime.js";
import { createReadCache, startReadCache } from "../obsidianRestAPI/vaultCache/index.js";
import { shadowTools } from "./contract.js";
import { listedTools, toolsFingerprint } from "./qualification.js";
import { runningReadFingerprint } from "./target.js";

export async function createReplayTarget() {
  const cache = createReadCache(undefined, true);
  const server = await createMcpServerInstance(undefined, cache, undefined, undefined, undefined, undefined, shadowTools);
  const client = new Client({ name: "shadow-reader", version: "1" });
  const [reader, service] = InMemoryTransport.createLinkedPair();
  await server.connect(service);
  await client.connect(reader);
  if (cache) void startReadCache(cache).catch(() => undefined);
  const catalog = await listedTools(client);
  const catalogFingerprint = toolsFingerprint(catalog);
  const configurationFingerprint = runningReadFingerprint(resolveToolProfile(), false, Boolean(cache));
  return { client, catalog, cache, catalogFingerprint, configurationFingerprint };
}
